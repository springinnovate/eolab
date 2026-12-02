"""Prove Catalog preparation references survive storage and job-history cleanup."""

import asyncio
from collections.abc import Iterator
from concurrent.futures import ThreadPoolExecutor
from functools import partial
from pathlib import Path
import random
import string
from typing import Any
from unittest.mock import AsyncMock
from uuid import uuid4

import psycopg
import httpx2
from psycopg.types.json import Jsonb
import pytest

from eolab_app.catalog_selection import CatalogSelection, ResolvedCatalogSelection
from eolab_app.main import create_app
from eolab_app.processing.habitat_earth_engine import (
    HabitatCacheConfiguration,
    load_habitat_stack,
    nearest_habitat_interpolation,
)
from eolab_app.processing.habitat_preparation_selections import (
    PostgresHabitatPreparationSelections,
    import_retained_habitat_preparation_selections,
)
from eolab_app.processing.habitat_preparation_models import (
    HABITAT_PREPARATION_OWNER,
    OPERATION,
    HabitatInputPreparationInputs,
    HabitatInputPreparationSpec,
)
from eolab_app.processing.job_store import PostgresJobStore
from eolab_app.processing.model_definitions import ModelRegistry
from eolab_app.processing.models import PreparedJobPlan, ProcessingError
from eolab_app.vector.sampling import VectorSamplingService
from test_habitat_admin import ADMIN_HEADERS, PASSWORD, source
from test_habitat_preparation_selection_admission import _request
from test_habitat_preparation_selection_routes import BASE, COVERAGE
from test_habitat_preparation_selections import make_selection
from test_processing_concurrency import _hold_native_clip
from test_processing_jobs import HEADERS, boundary, clip_inputs, store, submitted

@pytest.fixture
def preparation_selections(
    store: PostgresJobStore,
) -> Iterator[PostgresHabitatPreparationSelections]:
    """Open the Habitat adapter against the existing guarded disposable database.

    Args:
        store: Migrated Processing store with empty test tables.

    Yields:
        Real preparation references with composition-owned pool cleanup.
    """
    result = PostgresHabitatPreparationSelections(store.conninfo)
    result.open()
    try:
        yield result
    finally:
        result.close()


def test_cache_inspections_wait_for_a_clip_and_return_partial_coverage(
    store: PostgresJobStore,
    preparation_selections: PostgresHabitatPreparationSelections,
    boundary: Any,
    source: ResolvedCatalogSelection,
    configured_environment: None,
    version_file_path: Path,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Queue real coverage and inventory reads behind a native clip on one worker.

    Args:
        store: Disposable single-worker PostgreSQL queue.
        preparation_selections: Durable references shared by model setup and submission.
        boundary: Processing HTTP client, native clip worker and artifact storage.
        source: Two disjoint polygons intersecting distinct acquisition tiles.
        configured_environment: Application configuration isolated from the host deployment.
        version_file_path: Build identity for the production application factory.
        tmp_path: Native clip coordination files and the partial Habitat tile cache.
        monkeypatch: Point the application at fixture storage and its authorized source.
    """
    client, worker, *_ = boundary
    for key, value in psycopg.conninfo.conninfo_to_dict(store.conninfo).items():
        if key in {"host", "port", "dbname", "user", "password"}:
            monkeypatch.setenv(
                "PG" + ("DATABASE" if key == "dbname" else key.upper()), value
            )
    monkeypatch.setenv("PROCESSING_WORKER_COUNT", "1")
    monkeypatch.setenv("PROCESSING_DATA_PATH", str(tmp_path))
    monkeypatch.setenv("ADMIN_PASSWORD", PASSWORD)
    monkeypatch.setattr(
        VectorSamplingService, "resolve_for_sampling", AsyncMock(return_value=source)
    )
    preparation_selections.record(source.selection)
    methods = nearest_habitat_interpolation()
    identity = load_habitat_stack(2018, methods).raster_configuration_sha256
    tile = tmp_path / "habitat-cache" / identity / "0_0"
    tile.mkdir(parents=True)
    (tile.parent / "configuration.json").write_text(
        HabitatCacheConfiguration(
            configuration_sha256=identity, year=2018, interpolation=methods
        ).model_dump_json(),
        encoding="utf-8",
    )
    (tile / "tile.tif").write_bytes(b"published bytes")
    checkpoint, resume = tmp_path / "clip-started", tmp_path / "resume-clip"
    monkeypatch.setattr(
        "eolab_app.processing.raster_operations.clip_process_target",
        partial(_hold_native_clip, checkpoint, resume),
    )
    clip = submitted(client, clip_inputs(client))
    app = create_app(version_file_path)
    selection = source.selection.model_dump(mode="json", by_alias=True)
    payload = {"selection": selection, "year": 2018}
    model = _request(
        ModelRegistry.load_installed(),
        area={"kind": "catalogSelection", "selection": selection},
        references={"kind": "vector", "selection": selection},
    ).model_dump(mode="json")
    auth = ("admin", PASSWORD)
    inventory_url = "/api/admin/habitat/cache-inventory"

    async def inspect() -> None:
        """Check lightweight routes while native reads wait, then verify counts and admission."""
        async with (
            app.router.lifespan_context(app),
            httpx2.AsyncClient(
                transport=httpx2.ASGITransport(app), base_url="https://testserver"
            ) as http,
            asyncio.timeout(60),
        ):
            running = asyncio.create_task(worker.run_once())
            pending = []
            try:
                while not checkpoint.exists():
                    assert not running.done(), "Clip exited before its native read"
                    await asyncio.sleep(0.02)
                assert (await http.get(inventory_url)).status_code == 401
                rejected = await http.post(
                    COVERAGE,
                    json={
                        **payload,
                        "selection": make_selection().model_dump(
                            mode="json", by_alias=True
                        ),
                    },
                )
                assert rejected.status_code == 409, rejected.text
                listed = await http.get(BASE)
                assert (
                    listed.status_code == 200
                    and selection in listed.json()["selections"]
                )
                pending = [
                    asyncio.create_task(
                        http.post(
                            "/api/admin/habitat/cache-coverage",
                            json={**payload, "interpolation": methods},
                            auth=auth,
                            headers=ADMIN_HEADERS,
                        )
                    ),
                    asyncio.create_task(http.get(inventory_url, auth=auth)),
                    asyncio.create_task(http.post(COVERAGE, json=payload)),
                    asyncio.create_task(
                        http.post(
                            "/api/processing/model-runs", json=model, headers=HEADERS
                        )
                    ),
                ]
                with psycopg.connect(store.conninfo, autocommit=True) as db:
                    while db.execute(
                        "SELECT j.operation, s.urgency FROM processing.jobs j "
                        "JOIN processing.job_subscribers s ON s.job_id=j.id "
                        "WHERE j.status='queued' ORDER BY j.operation"
                    ).fetchall() != [
                        (
                            "habitat.cache-coverage.v1",
                            0,
                        ),  # Admin exact-stack inspection.
                        (
                            "habitat.cache-coverage.v1",
                            0,
                        ),  # Area planner shared by setup and submission.
                        ("habitat.cache-inventory.v1", 0),
                    ]:
                        for request in pending:
                            if request.done():
                                pytest.fail(
                                    f"Cache inspection finished while the clip was running: {request.result().text}"
                                )
                        await asyncio.sleep(0.02)
                    assert db.execute(
                        "SELECT id FROM processing.jobs WHERE status='running'"
                    ).fetchall() == [(clip["jobId"],)]
                resume.touch()
                admin, inventory, setup, submission = await asyncio.gather(*pending)
                counts = {
                    "year": 2018,
                    "requiredTiles": 2,
                    "cachedTiles": 1,
                    "missingTiles": 1,
                }
                assert (
                    admin.status_code
                    == inventory.status_code
                    == setup.status_code
                    == 200
                )
                assert admin.json() == {**counts, "configurationSha256": identity}
                assert setup.json() == counts
                assert submission.status_code == 202, submission.text
                assert submission.json()["status"] == "queued"
                assert inventory.json()["configurations"] == [
                    {
                        "configurationSha256": identity,
                        "year": 2018,
                        "cachedTiles": 1,
                        "storedBytes": len(b"published bytes"),
                    }
                ]
            finally:
                resume.touch()
                await running
                for request in pending:
                    if not request.done():
                        request.cancel()
                await asyncio.gather(*pending, return_exceptions=True)

    asyncio.run(inspect())
    assert (
        client.get(f"/api/processing/jobs/{clip['jobId']}").json()["result"][
            "validPixels"
        ]
        == 6400
    )


def test_preparation_references_use_jsonb_numeric_equality(
    store: PostgresJobStore,
    preparation_selections: PostgresHabitatPreparationSelections,
) -> None:
    """Preserve browser numeric round trips without merging strings or booleans.

    Args:
        store: Real migrated database and connection metadata.
        preparation_selections: Real preparation-reference adapter.
    """
    retained = make_selection(1.0)
    preparation_selections.record(retained)
    public = preparation_selections.list()[0].model_dump(mode="json", by_alias=True)
    public["filter"]["rules"][0]["value"] = 1
    browser_selection = CatalogSelection.model_validate(public)
    assert preparation_selections.contains(browser_selection)
    preparation_selections.record(browser_selection)
    assert len(preparation_selections.list()) == 1
    assert type(preparation_selections.list()[0].filter.rules[0].value) is float
    assert not preparation_selections.contains(make_selection(True))
    assert not preparation_selections.contains(make_selection("1"))
    preparation_selections.record(make_selection(True))
    preparation_selections.record(make_selection("1"))
    assert len(preparation_selections.list()) == 3
    assert {
        type(item.filter.rules[0].value) for item in preparation_selections.list()
    } == {float, bool, str}
    preparation_selections.record(make_selection(-0.0))
    assert preparation_selections.contains(make_selection(0))
    preparation_selections.record(make_selection(0))
    assert len(preparation_selections.list()) == 4
    assert not preparation_selections.contains(
        retained.model_copy(update={"layerName": "other-polygons"})
    )
    assert not preparation_selections.contains(make_selection("unknown' OR 1=1 --"))
    store.migrate()
    reopened = PostgresHabitatPreparationSelections(store.conninfo)
    reopened.open()
    try:
        assert reopened.contains(browser_selection)
        assert len(reopened.list()) == 4
    finally:
        reopened.close()


def test_full_length_filters_are_stored_and_compared_exactly(
    store: PostgresJobStore,
    preparation_selections: PostgresHabitatPreparationSelections,
) -> None:
    """Accept the existing twelve-rule contract without a full-document B-tree key.

    Args:
        store: Real database used to inspect the long persisted reference.
        preparation_selections: Reference writer and exact membership reader.
    """
    generator = random.Random(1176)
    alphabet = string.ascii_letters + string.digits
    payload = make_selection().model_dump(mode="json", by_alias=True)
    payload["filter"]["rules"] = [
        {
            "field": "".join(generator.choices(alphabet, k=256)),
            "operator": "eq",
            "value": "".join(generator.choices(alphabet, k=256)),
        }
        for _ in range(12)
    ]
    original = CatalogSelection.model_validate(payload)
    preparation_selections.record(original)
    assert preparation_selections.contains(original)
    assert preparation_selections.list() == (original,)
    with psycopg.connect(store.conninfo) as connection:
        assert (
            connection.execute(
                "SELECT octet_length(selection::text) FROM processing.habitat_preparation_selections"
            ).fetchone()[0]
            > 6000
        )
    payload["filter"]["rules"].reverse()
    assert not preparation_selections.contains(CatalogSelection.model_validate(payload))
    payload["filter"]["rules"] = payload["filter"]["rules"][:1]
    assert not preparation_selections.contains(CatalogSelection.model_validate(payload))


def test_concurrent_preparations_record_one_exact_reference(
    store: PostgresJobStore,
    preparation_selections: PostgresHabitatPreparationSelections,
) -> None:
    """Serialize deduplication while concurrent preparation requests share a selection.

    Args:
        store: Real disposable store required by the owning database lane.
        preparation_selections: Adapter whose pool serves simultaneous records.
    """
    selection = make_selection()
    with ThreadPoolExecutor(max_workers=8) as executor:
        tuple(executor.map(preparation_selections.record, [selection] * 12))
    assert preparation_selections.list() == (selection,)
    with psycopg.connect(store.conninfo) as connection:
        assert connection.execute(
            "SELECT count(*) FROM processing.habitat_preparation_selections"
        ).fetchone() == (1,)


def _save_retained_preparation(
    store: PostgresJobStore,
    name: str,
    selection: CatalogSelection,
    *,
    owner: str = HABITAT_PREPARATION_OWNER,
    operation: str = OPERATION,
) -> dict[str, Any]:
    """Persist existing typed preparation history without reading sources or settings.

    Args:
        store: Real disposable Processing adapter.
        name: Existing preparation-job label, not a preparation-reference identity.
        selection: Original path-free Catalog selection.
        owner: Job-history owner, varied to prove import isolation.
        operation: Operation discriminator, varied to prove filtering.

    Returns:
        Admitted subscriber record with its validated retained preparation inputs.
    """
    inputs = HabitatInputPreparationInputs(
        name=name, selection=selection, year=2018, configurationSha256="a" * 64
    )
    spec = HabitatInputPreparationSpec(inputs=inputs).model_dump(
        mode="json", by_alias=True
    )
    key = uuid4().hex
    return store.submit(
        owner,
        key,
        PreparedJobPlan(
            specification=spec,
            summary=inputs.model_dump(mode="json", by_alias=True),
            operation=operation,
            retained_metadata=spec,
        ),
        key,
    )


def test_retained_preparation_import_pages_and_outlives_job_cleanup(
    store: PostgresJobStore,
    preparation_selections: PostgresHabitatPreparationSelections,
) -> None:
    """Keep preparation references after history expiry without retaining labels or geometry.

    Args:
        store: Real history owner exercising pagination, expiry and cleanup.
        preparation_selections: References whose lifetime is independent of jobs.
    """
    oldest = _save_retained_preparation(store, "Older label", make_selection())
    for index in range(101):
        _save_retained_preparation(
            store, f"Area {index:03}", make_selection(f"Region {index}")
        )
    _save_retained_preparation(store, "Different label", make_selection())
    expired = _save_retained_preparation(store, "Expired", make_selection("Expired"))
    missing = _save_retained_preparation(store, "Missing", make_selection("Missing"))
    _save_retained_preparation(
        store, "Other owner", make_selection("Foreign"), owner="f" * 64
    )
    _save_retained_preparation(
        store,
        "Other operation",
        make_selection("Other operation"),
        operation="another.operation.v1",
    )
    with psycopg.connect(store.conninfo) as connection:
        connection.execute(
            "UPDATE processing.jobs SET created_at='2000-01-01T00:00:00Z' WHERE id=%s",
            (oldest["job_id"],),
        )
        connection.execute(
            "UPDATE processing.jobs SET metadata_expires_at=now()-interval '1 day' WHERE id=%s",
            (expired["job_id"],),
        )
        connection.execute(
            "UPDATE processing.jobs SET retained_metadata=NULL WHERE id=%s",
            (missing["job_id"],),
        )
    asyncio.run(
        import_retained_habitat_preparation_selections(store, preparation_selections)
    )
    assert len(preparation_selections.list()) == 102
    assert preparation_selections.contains(make_selection())
    for value in ("Expired", "Missing", "Foreign", "Other operation"):
        assert not preparation_selections.contains(make_selection(value))
    expected = preparation_selections.list()
    asyncio.run(
        import_retained_habitat_preparation_selections(store, preparation_selections)
    )
    assert preparation_selections.list() == expected
    with psycopg.connect(store.conninfo) as connection:
        connection.execute(
            "UPDATE processing.jobs SET status='failed',spec=NULL,reserved_bytes=0,metadata_expires_at=now()-interval '9 days',updated_at=now()-interval '9 days'"
        )
    store.cleanup_candidates()
    store.migrate()
    with psycopg.connect(store.conninfo) as connection:
        assert connection.execute(
            "SELECT count(*) FROM processing.jobs"
        ).fetchone() == (0,)
    asyncio.run(
        import_retained_habitat_preparation_selections(store, preparation_selections)
    )
    assert preparation_selections.list() == expected


def test_invalid_persisted_selection_is_not_published(
    store: PostgresJobStore,
    preparation_selections: PostgresHabitatPreparationSelections,
) -> None:
    """Validate database references before exposing them as eligible Catalog selections.

    Args:
        store: Real database used to simulate malformed persisted external metadata.
        preparation_selections: Reader validating the existing CatalogSelection contract.
    """
    selection = make_selection()
    preparation_selections.record(selection)
    invalid = selection.model_dump(mode="json", by_alias=True)
    invalid["path"] = "/private/source.gpkg"
    with psycopg.connect(store.conninfo) as connection:
        connection.execute(
            "UPDATE processing.habitat_preparation_selections SET selection=%s",
            (Jsonb(invalid),),
        )
    assert not preparation_selections.contains(selection)
    with pytest.raises(ProcessingError) as caught:
        preparation_selections.list()
    assert caught.value.code == "habitat_preparation_selections_unavailable"
    assert caught.value.status == 503
    assert "/private" not in caught.value.detail

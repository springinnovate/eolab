"""Prove Catalog preparation references survive storage and job-history cleanup."""

import asyncio
from collections.abc import Iterator
from concurrent.futures import ThreadPoolExecutor
from functools import partial
import json
from pathlib import Path
import random
import string
from typing import Any
from unittest.mock import AsyncMock
from uuid import uuid4

import httpx2
import psycopg
from fastapi.testclient import TestClient
from psycopg.types.json import Jsonb
import pytest
from shapely.geometry import box, mapping

from eolab_app.catalog.vector import VECTOR_SOURCE_METADATA_KEY
from eolab_app.catalog_keys import CatalogKeyStore, KeyRequest, SESSION_COOKIE
from eolab_app.catalog_selection import (
    CatalogSelection,
    ResolvedCatalogSelection,
    VectorFilter,
)
from eolab_app.main import create_app
from eolab_app.processing.habitat_earth_engine import (
    HabitatCacheConfiguration,
    load_habitat_stack,
    nearest_habitat_interpolation,
)
from eolab_app.processing.habitat_preparation_selections import (
    PostgresHabitatPreparationSelections,
)
from eolab_app.processing.job_store import PostgresJobStore
from eolab_app.processing.model_definitions import ModelRegistry
from eolab_app.processing.models import ProcessingError
from eolab_app.vector.geometry import build_outline
from eolab_app.vector.sampling import VectorSamplingService
from eolab_jobs.client import JobResult, JobsClient
from test_habitat_admin import ADMIN_HEADERS, PASSWORD, habitat_areas, source
from test_habitat_preparation_selection_admission import _request
from test_habitat_preparation_selection_routes import BASE, COVERAGE
from test_habitat_preparation_selections import make_selection
from test_processing_concurrency import _hold_native_clip
from test_processing_jobs import HEADERS, boundary, clip_inputs, store, submitted
from tests.catalog_support import RecordingCatalogWriter
from test_catalog_descriptors import scan
from test_catalog_folder_access import CHILD, ROOT
from test_catalog_geopackage import write_geopackage_layer
from test_catalog_regressions import write_shapefile


def _prepared_area(item: dict[str, Any]) -> CatalogSelection:
    """Build the model's all-features selection from a scanned workshop item.

    Args:
        item: GeoPackage layer or single-layer shapefile returned by the scanner.

    Returns:
        Exact catalog selection an administrator would record for this area.
    """
    source = item["properties"][VECTOR_SOURCE_METADATA_KEY]
    return CatalogSelection(
        collectionId=item["collection"],
        itemId=item["id"],
        assetKey=source["asset_key"],
        layerName=source["layer_name"] or Path(item["properties"]["title"]).stem,
        filter={},
    )


@pytest.fixture
def catalog_items(store: PostgresJobStore) -> Iterator[psycopg.Connection]:
    """Expose current catalog identities and the version 32 layout to the upgrade.

    Args:
        store: Guarded disposable Processing database.

    Yields:
        Connection with the two catalog columns read by the migration.
    """

    with psycopg.connect(store.conninfo, autocommit=True) as db:
        db.execute("CREATE SCHEMA IF NOT EXISTS pgstac")
        db.execute(
            "CREATE TABLE pgstac.items (collection text, id text, PRIMARY KEY (collection, id))"
        )
        db.execute("ALTER TABLE processing.transfers ADD COLUMN catalog_output text")
        db.execute("DELETE FROM processing.schema_version WHERE version >= 33")
        try:
            yield db
        finally:
            db.execute("DROP TABLE pgstac.items")


def test_licensing_repair_requires_a_retired_item_and_an_admitted_replacement(
    store: PostgresJobStore,
    preparation_selections: PostgresHabitatPreparationSelections,
    catalog_items: psycopg.Connection,
) -> None:
    """Keep prepared areas when the catalog still has the original or lacks the replacement.

    Args:
        store: Processing store upgraded from the previous version.
        preparation_selections: Registry shared with the upgrade.
        catalog_items: Catalog with both KAZA identities and a different collection's Sabah item.
    """
    kaza = make_selection().model_copy(
        update={"item_id": "geopackage-4222db31062b3cae4479e722"}
    )
    sabah = make_selection().model_copy(
        update={"item_id": "geopackage-fe4b7b5282fc41372303a44e"}
    )
    for area in (kaza, sabah):
        preparation_selections.record(area)
    with catalog_items.cursor() as cursor:
        cursor.executemany(
            "INSERT INTO pgstac.items VALUES (%s, %s)",
            [
                (kaza.collection_id, kaza.item_id),
                (kaza.collection_id, "geopackage-e4fed4786fa9242e389a70f0"),
                ("other-collection", "geopackage-346da34d9b400538c0b13f59"),
            ],
        )
    store.migrate()
    assert set(area.item_id for area in preparation_selections.list()) == {
        kaza.item_id,
        sabah.item_id,
    }


def _write_workshop_polygons(mount: Path) -> None:
    """Create the 18 original files, placing KAZA within Habitat acquisition tile (40, 40).

    Args:
        mount: Disposable scanner root containing the former workshop and corridor folders.
    """
    workshop = mount / "nhi_es_integrity_workshop"
    corridor = mount / "corridor_precontext_resistance_shapefiles"
    grid = load_habitat_stack(2018).grid
    span = grid.pixel_size_meters * grid.tile_size_pixels
    polygon = mapping(
        box(
            grid.origin_x + 40.25 * span,
            grid.origin_y - 40.75 * span,
            grid.origin_x + 40.75 * span,
            grid.origin_y - 40.25 * span,
        )
    )
    for name in (
        "adirondacks_large_extent",
        "bukit_barisan_selatan",
        "east_leuser",
        "guatemala_extent",
        "kakadu",
        "lamington",
        "upper_midwest_extent",
        "west_leuser",
    ):
        write_geopackage_layer(workshop / f"{name}.gpkg", "aoi")
    for name in (
        "carpathian",
        "central_india_boundary",
        "central_india_hull",
        "kaza",
        "nepal_tal",
        "pacha",
        "sabah",
        "seka",
        "soknot",
    ):
        write_geopackage_layer(
            workshop / f"{name}.gpkg", name, crs=grid.crs, geometry=polygon
        )
    write_shapefile(corridor / "SOKNOT_corridor_precontext_resistance.shp")


def test_licensed_folder_move_restores_prepared_areas(
    store: PostgresJobStore,
    preparation_selections: PostgresHabitatPreparationSelections,
    catalog_items: psycopg.Connection,
    configured_environment: None,
    version_file_path: Path,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Recover the moved selections and use licensed KAZA through the model's HTTP routes.

    Args:
        store: Disposable Processing database used for the upgrade and model admission.
        preparation_selections: Real registry populated before the licensing move.
        catalog_items: Disposable catalog table for the scanner's post-move inventory.
        configured_environment: Application settings isolated from the deployment.
        version_file_path: Build identity for the application factory.
        tmp_path: Disposable mount, cache and output storage.
        monkeypatch: Connect the application to local test storage and run outline Jobs in process.
    """
    mount = tmp_path / "mount"
    _write_workshop_polygons(mount)
    writer = RecordingCatalogWriter()
    assert scan(mount, writer)["failed"] == 0
    items = writer.write_session.items
    old = [_prepared_area(item) for item in items.values()]
    assert len(old) == 18
    for area in old:
        preparation_selections.record(area)
    old_kaza = next(area for area in old if area.layerName == "kaza")
    filtered = old_kaza.model_copy(
        update={
            "filter": VectorFilter.model_validate(
                {"rules": [{"field": "rank", "operator": "eq", "value": 1}]}
            )
        }
    )
    preparation_selections.record(filtered)
    unrelated = make_selection("Australia")
    preparation_selections.record(unrelated)

    # The tile was already cached while KAZA still had its original identity.
    data_path = tmp_path / "processing"
    digest = load_habitat_stack(
        2018, nearest_habitat_interpolation()
    ).raster_configuration_sha256
    tile = data_path / "habitat-cache" / digest / "40_40"
    tile.mkdir(parents=True)
    (tile / "tile.tif").write_bytes(b"published tile")

    restricted = mount / "restricted_by_license"
    restricted.mkdir()
    (restricted / "eolab-access.yaml").write_text(ROOT, encoding="utf-8")
    for former, provider in [
        ("nhi_es_integrity_workshop", "nhi_workshop_boundaries"),
        ("corridor_precontext_resistance_shapefiles", "wwf_corridor_resistance"),
    ]:
        moved = (mount / former).rename(restricted / provider)
        (moved / "eolab-access.yaml").write_text(CHILD, encoding="utf-8")
    assert scan(mount, writer)["failed"] == 0
    current = [_prepared_area(item) for item in items.values()]
    kaza = next(area for area in current if area.layerName == "kaza")
    preparation_selections.record(
        kaza
    )  # An administrator already re-prepared this area.
    assert len(current) == 18 and not any(area in old for area in current)

    with catalog_items.cursor() as cursor:
        cursor.executemany("INSERT INTO pgstac.items VALUES (%s, %s)", list(items))
    store.migrate()
    store.migrate()
    expected = [
        *current,
        filtered.model_copy(update={"item_id": kaza.item_id}),
        unrelated,
    ]
    assert len(preparation_selections.list()) == len(expected)
    assert all(preparation_selections.contains(area) for area in expected)
    assert not any(preparation_selections.contains(area) for area in old)

    for key, value in psycopg.conninfo.conninfo_to_dict(store.conninfo).items():
        if key in {"host", "port", "dbname", "user", "password"}:
            monkeypatch.setenv(
                "PG" + ("DATABASE" if key == "dbname" else key.upper()), value
            )
    monkeypatch.setenv("SCAN_MOUNT_PATH", str(mount))
    monkeypatch.setenv("PROCESSING_DATA_PATH", str(data_path))
    keys = CatalogKeyStore(store.conninfo)
    with keys.transaction() as cursor:
        cursor.execute(
            (
                Path(__file__).parents[1]
                / "catalog/migrations/0010_catalog_access_keys.sql"
            ).read_text()
        )
    key = keys.issue(KeyRequest(group_name="group-one", recipient="Workshop test"))
    holder, _ = keys.redeem(key.block, None)
    catalog_pages = {
        f"/collections/{collection}/items/{item_id}": item
        for (collection, item_id), item in items.items()
    }
    app = create_app(
        version_file_path,
        catalog_transport=httpx2.MockTransport(
            lambda request: (
                httpx2.Response(200, json=catalog_pages[request.url.path])
                if request.url.path in catalog_pages
                else httpx2.Response(404)
            )
        ),
    )
    selection = kaza.model_dump(mode="json", by_alias=True)

    def run_outline(job: dict[str, Any], **options: Any) -> JobResult:
        """Draw the authorized KAZA source using the display settings sent to Jobs.

        Args:
            job: Operation and display inputs submitted by the outline route.
            **options: Jobs transport options unused by the in-process runner.

        Returns:
            Native display geometry and bounds from the moved GeoPackage.
        """
        assert job["operation"] == "vector.outline.v1"
        assert job["inputs"]["selection"] == selection
        original = ResolvedCatalogSelection(
            kaza, restricted / "nhi_workshop_boundaries" / "kaza.gpkg", "GPKG", None
        )
        value = build_outline(original, locations_only=job["inputs"]["locationsOnly"])
        return JobResult.model_validate_json(
            json.dumps({"jobId": str(uuid4()), "value": value})
        )

    monkeypatch.setattr(JobsClient, "run", AsyncMock(side_effect=run_outline))
    payload = {"year": 2018, "selection": selection}
    model = _request(
        ModelRegistry.load_installed(),
        area={"kind": "catalogSelection", "selection": selection},
        references={"kind": "vector", "selection": selection},
    ).model_dump(mode="json")

    with TestClient(app, base_url="https://testserver") as http:
        http.cookies.set(SESSION_COOKIE, holder)
        assert selection in http.get(BASE).json()["selections"]
        labels = []
        for area in current:
            title = http.get(
                f"/stac/collections/{area.collection_id}/items/{area.item_id}"
            ).json()["properties"]["title"]
            if area.layerName == "aoi":
                labels.append(title)
            if area == kaza:
                assert title.endswith("kaza.gpkg — kaza")
        assert len(set(labels)) == 8 and all(
            label.endswith(".gpkg — aoi") for label in labels
        )
        outline_url = "/api/vector-sampling/outline"
        drawn = http.post(outline_url, json=selection)
        assert drawn.status_code == 200, drawn.text
        assert [
            feature["geometry"]["type"]
            for feature in drawn.json()["geometry"]["features"]
        ] == ["Point"]
        coverage = http.post(COVERAGE, json=payload)
        assert coverage.json() == {
            "year": 2018,
            "requiredTiles": 1,
            "cachedTiles": 1,
            "missingTiles": 0,
        }
        cold = http.post(COVERAGE, json={**payload, "year": 2019})
        assert cold.json() == {
            "year": 2019,
            "requiredTiles": 1,
            "cachedTiles": 0,
            "missingTiles": 1,
        }
        accepted = http.post("/api/processing/model-runs", json=model, headers=HEADERS)
        assert accepted.status_code == 202, accepted.text
        keys.revoke(key.key.id)
        assert http.post(outline_url, json=selection).status_code == 403
        assert http.post(COVERAGE, json=payload).status_code == 403
        assert (
            http.post(
                "/api/processing/model-runs",
                json={**model, "requestId": uuid4().hex},
                headers=HEADERS,
            ).status_code
            == 403
        )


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
    monkeypatch.setenv("EOLAB_WORKER_COUNT", "1")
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
    selection = source.selection.model_dump(mode="json", by_alias=True)
    item = {
        "collection": selection["collectionId"],
        "id": selection["itemId"],
        "properties": {},
        "assets": {selection["assetKey"]: {}},
    }
    item_url = f"/collections/{item['collection']}/items/{item['id']}"
    app = create_app(
        version_file_path,
        catalog_transport=httpx2.MockTransport(
            lambda request: (
                httpx2.Response(200, json=item)
                if request.url.path == item_url
                else httpx2.Response(404)
            )
        ),
    )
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

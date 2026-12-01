"""Check Catalog native work against actual Processing and interactive claims."""

import asyncio
from dataclasses import replace
from functools import partial
from pathlib import Path
from time import monotonic, sleep
from typing import Any
from unittest.mock import AsyncMock, Mock

import httpx2
import psycopg
import pytest
from app_support import post_until_disconnect

from eolab_app.catalog.geopackage import build_stac_items
from eolab_app.catalog.handlers import (
    DatasetHandlerRegistry,
    create_default_dataset_handler_registry,
)
from eolab_app.catalog.models import DatasetCandidate
from eolab_app.main import create_app
from eolab_app.processing.job_store import PostgresJobStore
from eolab_app.processing.models import ProcessingLimits
from tests.catalog_support import RecordingCatalogDatabase, RecordingCatalogWriter
from test_processing_concurrency import _hold_native_clip
from test_processing_jobs import boundary, clip_inputs, store, submitted
from tests.test_vector_assessment import (
    MemoryVectorCatalog,
    RecordingVectorAssessor,
    compatible_reader,
    write_geopackage,
)


def hold_candidate(
    source_root: Path, candidate: DatasetCandidate
) -> tuple[dict[str, Any], ...]:
    """Signal native entry, then build the real mounted GeoPackage after release.

    Args:
        source_root: Scan mount with lifecycle checkpoint files in its parent.
        candidate: Discovered vector dataset and its installed handler name.

    Returns:
        Actual STAC Items extracted from the original GeoPackage.

    Raises:
        TimeoutError: If the test never permits the worker to finish.
    """
    (source_root.parent / "metadata-started").touch()
    deadline = monotonic() + 60
    while not (source_root.parent / "metadata-release").exists():
        if monotonic() >= deadline:
            raise TimeoutError("Test did not release the native metadata read")
        sleep(0.01)
    return create_default_dataset_handler_registry().build_items(source_root, candidate)


@pytest.mark.parametrize(
    "store",
    [ProcessingLimits(worker_count=n) for n in (1, 2)],
    indirect=True,
    ids=["one-slot", "two-slots"],
)
def test_scan_and_selected_rebuild_share_workers_with_clip(
    boundary: Any,
    store: PostgresJobStore,
    tmp_path: Path,
    configured_environment: None,
    version_file_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Keep native discovery and extraction in background and protect an interactive turn.

    Args:
        boundary: Real Processing HTTP client and native raster-clip worker.
        store: Shared one- or two-worker PostgreSQL database.
        tmp_path: Immutable test dataset and lifecycle markers.
        configured_environment: Isolated app settings.
        version_file_path: Application build identity.
        monkeypatch: Supply external catalog/GeoServer ports and pause real native work.
    """
    for key, value in psycopg.conninfo.conninfo_to_dict(store.conninfo).items():
        if key in {"host", "port", "dbname", "user", "password"}:
            monkeypatch.setenv(
                "PG" + ("DATABASE" if key == "dbname" else key.upper()), value
            )
    monkeypatch.setenv("PROCESSING_WORKER_COUNT", str(store.limits.worker_count))
    mount = tmp_path / "catalog"
    path = mount / "marsh.gpkg"
    write_geopackage(path, "marsh")
    (item,) = build_stac_items(mount, path)
    source = {"collectionId": item["collection"], "itemId": item["id"]}
    writer = RecordingCatalogWriter()
    catalog = MemoryVectorCatalog(item)
    assessor = RecordingVectorAssessor(compatible_reader("polygon"))
    monkeypatch.setenv("SCAN_MOUNT_PATH", str(mount))
    database = Mock(
        wraps=RecordingCatalogDatabase(writer),
        random_matching_item=AsyncMock(),
        get_vector_field_values=AsyncMock(),
    )
    monkeypatch.setattr("eolab_app.main.PgStacCatalogDatabase", lambda: database)
    monkeypatch.setattr("eolab_app.main.StacApiWriter", lambda *args, **kwargs: writer)
    monkeypatch.setattr("eolab_app.main.StacVectorCatalog", lambda *args: catalog)
    monkeypatch.setattr(
        "eolab_app.main.GeoServerVectorReaderAssessor", lambda *args: assessor
    )
    handlers = create_default_dataset_handler_registry()
    registry = DatasetHandlerRegistry(
        handlers=tuple(
            (
                replace(handler, build_items=hold_candidate)
                if handler.name == "geopackage"
                else handler
            )
            for handler in handlers.handlers
        )
    )
    monkeypatch.setattr(
        "eolab_app.catalog.scanner.create_default_dataset_handler_registry",
        lambda: registry,
    )
    app = create_app(version_file_path)
    client, worker, _, _, _ = boundary
    clip_started, clip_release = tmp_path / "clip-started", tmp_path / "clip-release"
    monkeypatch.setattr(
        "eolab_app.processing.raster_operations.clip_process_target",
        partial(_hold_native_clip, clip_started, clip_release),
    )
    tickets = (
        "SELECT j.operation,j.status,s.urgency,s.scheduling_group FROM processing.jobs j "
        "JOIN processing.job_subscribers s ON s.job_id=j.id WHERE j.operation LIKE 'catalog.%' "
        "ORDER BY j.operation"
    )

    async def exercise() -> None:
        """Observe every native ticket and both user-visible results across the clip."""
        async with (
            asyncio.timeout(90),
            app.router.lifespan_context(app),
            httpx2.AsyncClient(
                transport=httpx2.ASGITransport(app), base_url="https://testserver"
            ) as http,
            asyncio.TaskGroup() as tasks,
        ):
            clip = submitted(client, clip_inputs(client))
            running = tasks.create_task(worker.run_once())
            try:
                while not clip_started.exists():
                    await asyncio.sleep(0.02)
                start = await http.post("/api/scans")
                assert start.status_code == 202
                with psycopg.connect(store.conninfo, autocommit=True) as db:
                    while not (rows := db.execute(tickets).fetchall()):
                        status = (await http.get("/api/scans/current")).json()
                        assert (
                            status["state"] == "discovering"
                        ), "Catalog discovery bypassed the occupied general worker"
                        await asyncio.sleep(0.02)
                    assert rows == [
                        ("catalog.discovery.v1", "queued", 2, "system:catalog")
                    ]
                    assert (await http.post("/api/scans")).status_code == 409
                    if store.limits.worker_count == 1:
                        disconnect = asyncio.Event()
                        abandoned = tasks.create_task(
                            post_until_disconnect(
                                app,
                                "/api/vector-rendering/assessments",
                                source,
                                disconnect,
                            )
                        )
                        while len(db.execute(tickets).fetchall()) < 2:
                            assert not abandoned.done()
                            await asyncio.sleep(0.02)
                        disconnect.set()
                        assert await abandoned == 499
                        assert db.execute(tickets).fetchall() == rows
                    rebuild = tasks.create_task(
                        http.post("/api/vector-rendering/assessments", json=source)
                    )
                    if store.limits.worker_count == 1:
                        while len(rows := db.execute(tickets).fetchall()) < 2:
                            assert (
                                not rebuild.done()
                            ), "Selected-item rebuild bypassed the occupied worker"
                            await asyncio.sleep(0.02)
                        assert rows[1][:3] == (
                            "catalog.rebuild-vector-item.v1",
                            "queued",
                            0,
                        )
                        assert rows[1][3].startswith("browser:")
                    else:
                        assert (await rebuild).status_code == 200
                        assert (
                            client.get(f"/api/processing/jobs/{clip['jobId']}").json()[
                                "status"
                            ]
                            == "running"
                        )
                        assert db.execute(tickets).fetchall() == rows
                    clip_release.touch()
                    while not (tmp_path / "metadata-started").exists():
                        await asyncio.sleep(0.02)
                    assert (
                        "catalog.metadata.v1",
                        "running",
                        2,
                        "system:catalog",
                    ) in db.execute(tickets).fetchall()
                    (tmp_path / "metadata-release").touch()
                    assessed = await rebuild
                    assessed.raise_for_status()
                    assert assessed.json()["id"] == item["id"]
                    assert assessed.json()["properties"]["table:row_count"] == 1
                    while (status := (await http.get("/api/scans/current")).json())[
                        "state"
                    ] in {"discovering", "scanning"}:
                        await asyncio.sleep(0.02)
                    assert status["state"] == "completed", status
                    assert status["catalogItemsWritten"] == 1 and status["failed"] == 0
                    published = writer.write_session.items[
                        item["collection"], item["id"]
                    ]
                    assert published["bbox"] == [0, 0, 2, 2]
                    assert published["properties"]["proj:epsg"] == 4326
                    assert db.execute(tickets).fetchall() == []
            finally:
                clip_release.touch()
                (tmp_path / "metadata-release").touch()
                await running
            assert (
                client.get(f"/api/processing/jobs/{clip['jobId']}").json()["result"][
                    "validPixels"
                ]
                == 6400
            )

    asyncio.run(exercise())

"""Exercise private polygon reads and revisions alongside a real Processing clip."""

import asyncio
from functools import partial
import hashlib
import os
from pathlib import Path
from queue import SimpleQueue
import time
from typing import Any
from uuid import uuid4

from fastapi import FastAPI
import httpx2
from osgeo import gdal
import psutil
import psycopg
import pytest

from app_support import send_until_disconnect
from eolab_app.catalog_selection import ResolvedCatalogSelection
from eolab_app.execution.bounded_process import ProcessResultWriter
from eolab_app.processing.job_store import PostgresJobStore
from eolab_app.routes.browser_identity import COOKIE
from eolab_app.vector.geometry_edit import SavePolygonEdit, _write_edit_worker
from test_processing_concurrency import _hold_native_clip
from test_processing_jobs import boundary, clip_inputs, store, submitted
from test_raster_upload_scheduling_postgres import upload_app
from test_vector_geometry_edit import _write_parcels
from test_vector_uploads import HEADERS

_READ = "/api/vector-edits/feature"
_SAVE = "/api/vector-edits/save"
_TICKETS = (
    "SELECT j.operation,j.status,s.urgency,s.scheduling_group "
    "FROM processing.jobs j JOIN processing.job_subscribers s ON j.id=s.job_id "
    "WHERE j.operation LIKE 'vector.%'"
)


def test_polygon_read_and_save_wait_for_a_clip(
    boundary: Any,
    store: PostgresJobStore,
    upload_app: FastAPI,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Read and edit the right parcel after a clip frees the only worker.

    Args:
        boundary: Processing API client and real native worker.
        store: One-slot PostgreSQL scheduler shared with the editor.
        upload_app: Production routes and private upload storage.
        tmp_path: Original GeoPackage, upload volume and clip checkpoints.
        monkeypatch: Hold the clip after its native process starts.
    """
    client, worker, _, _, _ = boundary
    checkpoint, resume = tmp_path / "clip-started", tmp_path / "resume"
    monkeypatch.setattr(
        "eolab_app.processing.raster_operations.clip_process_target",
        partial(_hold_native_clip, checkpoint, resume),
    )
    original = tmp_path / "parcels.gpkg"
    fid = 9_007_199_254_740_995
    _write_parcels(original, fid)

    async def exercise() -> None:
        """Keep a completed retry available and withdraw an unpublished revision."""
        async with (
            asyncio.timeout(90),
            upload_app.router.lifespan_context(upload_app),
            httpx2.AsyncClient(
                transport=httpx2.ASGITransport(upload_app),
                base_url="https://testserver",
            ) as http,
            asyncio.TaskGroup() as tasks,
        ):
            uploaded = await http.post(
                "/api/vector-uploads?name=Parcels",
                headers=HEADERS,
                content=original.read_bytes(),
            )
            uploaded.raise_for_status()
            owner = hashlib.sha256(http.cookies[COOKIE].encode()).hexdigest()
            directory = tmp_path / "vector-uploads" / owner
            source = {
                "uploadId": uploaded.json()["id"],
                "layerName": "parcels",
                "filter": {
                    "rules": [{"field": "district", "operator": "eq", "value": "keep"}]
                },
            }
            pick = {"source": source, "target": {"featureId": str(fid)}}
            draft = {
                "source": source,
                "featureId": str(fid),
                "saveId": str(uuid4()),
                "name": "Parcel revision",
                "parts": [[[[-1, -1], 1, 2, 3], [0, 1, 2, 3]], [[0, 1, 2, 3]]],
            }
            prior = await http.post(_SAVE, headers=HEADERS, json=draft)
            prior.raise_for_status()
            fresh = {**draft, "saveId": str(uuid4())}
            clip = submitted(client, clip_inputs(client))
            running = tasks.create_task(worker.run_once())
            disconnect = asyncio.Event()
            try:
                while not checkpoint.exists():
                    await asyncio.sleep(0.02)
                retry = await http.post(_SAVE, headers=HEADERS, json=draft)
                assert retry.json()["id"] == prior.json()["id"]
                read = tasks.create_task(http.post(_READ, headers=HEADERS, json=pick))
                abandoned = tasks.create_task(
                    send_until_disconnect(
                        upload_app,
                        http.build_request("POST", _SAVE, headers=HEADERS, json=fresh),
                        disconnect,
                    )
                )
                with psycopg.connect(store.conninfo, autocommit=True) as db:

                    async def wait_for_edits(save: asyncio.Task[Any]) -> None:
                        """Observe both queued requests before either native edit starts.

                        Args:
                            save: The current request to create a new revision.
                        """
                        while len(rows := db.execute(_TICKETS).fetchall()) < 2:
                            assert (
                                not read.done()
                            ), "Polygon feature returned while the clip held the only worker"
                            assert (
                                not save.done()
                            ), "Polygon save finished while the clip held the only worker"
                            assert not list(
                                directory.glob(".pending-*/source.gpkg")
                            ), "Polygon writer ran while the clip held the only worker"
                            await asyncio.sleep(0.02)
                        assert {r[0] for r in rows} == {
                            "vector.polygon-edit-read.v1",
                            "vector.polygon-edit-write.v1",
                        }
                        assert all(
                            r[1:] == ("queued", 0, "browser:" + owner) for r in rows
                        )

                    await wait_for_edits(abandoned)
                    disconnect.set()
                    assert await abandoned == 499
                    assert not list(directory.glob(".pending-*"))
                    assert len((await http.get("/api/vector-uploads")).json()) == 2
                    saved = tasks.create_task(
                        http.post(_SAVE, headers=HEADERS, json=fresh)
                    )
                    await wait_for_edits(saved)
                    resume.touch()
                    vertices, revision = await asyncio.gather(read, saved)
                    vertices.raise_for_status()
                    revision.raise_for_status()
                    assert db.execute(_TICKETS).fetchall() == []
                assert vertices.json()["featureIds"] == [str(fid)]
                original_parts = vertices.json()["feature"]["parts"]
                assert original_parts[0][0][0] == [0, 0]
                revised_source = {**source, "uploadId": revision.json()["id"]}
                reopened = await http.post(
                    _READ, headers=HEADERS, json={**pick, "source": revised_source}
                )
                reopened.raise_for_status()
                revised_parts = reopened.json()["feature"]["parts"]
                assert revised_parts[0][0][0] == pytest.approx([-1, -1])
                assert revised_parts[0][1] == original_parts[0][1]
                assert revised_parts[1] == original_parts[1]
                assert revision.json()["fields"] == {"district": "str"}
                assert (
                    directory / source["uploadId"] / "source.gpkg"
                ).read_bytes() == original.read_bytes()
            finally:
                disconnect.set()
                resume.touch()
                await running
            result = client.get(f"/api/processing/jobs/{clip['jobId']}").json()[
                "result"
            ]
            assert result["validPixels"] == 6400

    asyncio.run(exercise())


def _hold_staged_revision(
    started: Path,
    channel: ProcessResultWriter,
    source: ResolvedCatalogSelection,
    draft: SavePolygonEdit,
    path: Path,
    limit: int,
) -> None:
    """Write the real revision and keep its native file open until cancellation.

    Args:
        started: Atomic checkpoint containing the child PID after the copy succeeds.
        channel: Supervisor pipe whose completion is withheld while the file is open.
        source: Authorized original parcel and its applied predicate.
        draft: Requested changes to the parcel's vertices.
        path: Private staging file for the revision.
        limit: Staging byte budget for the real writer.
    """
    written = SimpleQueue()
    _write_edit_worker(written, source, draft, path, limit)
    if (failure := written.get()) is not None:
        channel.put(failure)
        return
    with gdal.OpenEx(str(path), gdal.OF_VECTOR | gdal.OF_UPDATE) as dataset:
        assert dataset.GetLayerByName("parcels").GetFeatureCount() == 2
        marker = started.with_suffix(".tmp")
        marker.write_text(str(os.getpid()), encoding="ascii")
        marker.replace(started)
        time.sleep(60)


def test_disconnect_stops_running_polygon_writer(
    upload_app: FastAPI,
    store: PostgresJobStore,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Release the active writer and its files without publishing a disconnected save.

    Args:
        upload_app: Production polygon edit routes and private upload storage.
        store: Real one-slot PostgreSQL scheduler.
        tmp_path: Original parcels, upload volume and native checkpoint.
        monkeypatch: Hold the completed native copy before reporting its result.
    """
    started, original = tmp_path / "writer-pid", tmp_path / "parcels.gpkg"
    fid = 9_007_199_254_740_995
    _write_parcels(original, fid)
    monkeypatch.setattr(
        "eolab_app.vector.geometry_edit._write_edit_worker",
        partial(_hold_staged_revision, started),
    )

    async def exercise() -> None:
        """Observe the revised GeoPackage and source lease on both sides of disconnect."""
        async with (
            asyncio.timeout(60),
            upload_app.router.lifespan_context(upload_app),
            httpx2.AsyncClient(
                transport=httpx2.ASGITransport(upload_app),
                base_url="https://testserver",
            ) as http,
            asyncio.TaskGroup() as tasks,
        ):
            uploaded = await http.post(
                "/api/vector-uploads?name=Parcels",
                headers=HEADERS,
                content=original.read_bytes(),
            )
            uploaded.raise_for_status()
            identifier = uploaded.json()["id"]
            owner = hashlib.sha256(http.cookies[COOKIE].encode()).hexdigest()
            volume = tmp_path / "vector-uploads"
            directory = volume / owner
            draft = {
                "source": {
                    "uploadId": identifier,
                    "layerName": "parcels",
                    "filter": {},
                },
                "featureId": str(fid),
                "saveId": str(uuid4()),
                "name": "Abandoned revision",
                "parts": [[[[-1, -1], 1, 2, 3], [0, 1, 2, 3]], [[0, 1, 2, 3]]],
            }
            disconnect = asyncio.Event()
            request = http.build_request("POST", _SAVE, headers=HEADERS, json=draft)
            save = tasks.create_task(
                send_until_disconnect(upload_app, request, disconnect)
            )
            try:
                while not started.exists():
                    if save.done():
                        pytest.fail(f"Save ended before staging: HTTP {save.result()}")
                    await asyncio.sleep(0.02)
                pid = int(started.read_text(encoding="ascii"))
                assert psutil.pid_exists(pid)
                assert len(list(directory.glob(".pending-*/source.gpkg"))) == 1
                (link,) = (volume / ".reading").glob("*.gpkg")
                assert link.samefile(directory / identifier / "source.gpkg")
                with psycopg.connect(store.conninfo, autocommit=True) as db:
                    assert db.execute(_TICKETS).fetchall() == [
                        (
                            "vector.polygon-edit-write.v1",
                            "running",
                            0,
                            "browser:" + owner,
                        )
                    ]
                    disconnect.set()
                    assert await save == 499
                    assert not psutil.pid_exists(pid)
                    assert db.execute(_TICKETS).fetchall() == []
                assert not list(directory.glob(".pending-*"))
                assert not list((volume / ".reading").iterdir())
                assert [
                    row["id"] for row in (await http.get("/api/vector-uploads")).json()
                ] == [identifier]
            finally:
                disconnect.set()

    asyncio.run(exercise())

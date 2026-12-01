"""Check streamed GeoTIFF admission against a real one-slot Processing worker."""

import asyncio
from collections.abc import AsyncIterator
from functools import partial
import hashlib
import os
from pathlib import Path
import time
from typing import Any

from fastapi import FastAPI
import httpx2
import psutil
import psycopg
import pytest
import rasterio
from rasterio.crs import CRS

from app_support import send_until_disconnect
from eolab_app.execution.bounded_process import ProcessResultWriter
from eolab_app.main import create_app
from eolab_app.processing.job_store import PostgresJobStore
from eolab_app.routes.browser_identity import COOKIE
from test_processing_concurrency import _hold_native_clip
from test_processing_jobs import boundary, clip_inputs, store, submitted
from test_raster_uploads import mask_bytes
from test_vector_uploads import HEADERS

_MASK_TICKETS = (
    "SELECT j.status,s.urgency,s.scheduling_group FROM processing.jobs j "
    "JOIN processing.job_subscribers s ON s.job_id=j.id "
    "WHERE j.operation='raster.mask-inspection'"
)


@pytest.fixture
def upload_app(
    store: PostgresJobStore,
    configured_environment: None,
    version_file_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> FastAPI:
    """Compose the private upload API with the Processing fixture's scheduler.

    Args:
        store: Shared one-slot PostgreSQL scheduler.
        configured_environment: Production application settings with isolated storage.
        version_file_path: Application build identity.
        monkeypatch: Point the application at the fixture's database.

    Returns:
        Application with the real upload storage and request-slot providers.
    """
    for key, value in psycopg.conninfo.conninfo_to_dict(store.conninfo).items():
        if key in {"host", "port", "dbname", "user", "password"}:
            monkeypatch.setenv(
                "PG" + ("DATABASE" if key == "dbname" else key.upper()), value
            )
    monkeypatch.setenv("PROCESSING_WORKER_COUNT", "1")
    return create_app(version_file_path)


def test_clip_and_uploaded_mask_share_one_slot(
    boundary: Any,
    store: PostgresJobStore,
    upload_app: FastAPI,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Withdraw a disconnected mask and finish another after a real clip exits.

    Args:
        boundary: Public Processing API and native clip worker.
        store: Shared one-slot PostgreSQL scheduler.
        upload_app: Production raster upload API backed by the same database.
        tmp_path: Directory for the mask, uploads and native clip checkpoint.
        monkeypatch: Hold the clip's native child until the test releases it.
    """
    path = "/api/raster-uploads?name=Reference"
    body = mask_bytes(tmp_path / "reference.tif")
    client, worker, _, _, _ = boundary
    checkpoint, resume = tmp_path / "clip-started", tmp_path / "resume"
    monkeypatch.setattr(
        "eolab_app.processing.raster_operations.clip_process_target",
        partial(_hold_native_clip, checkpoint, resume),
    )

    async def exercise() -> None:
        """Compare the streamed body, queued ticket, private inventory and clip result."""
        async with (
            asyncio.timeout(90),
            upload_app.router.lifespan_context(upload_app),
            httpx2.AsyncClient(
                transport=httpx2.ASGITransport(upload_app),
                base_url="https://testserver",
            ) as http,
        ):
            (await http.get("/api/uploads")).raise_for_status()
            cookie = http.cookies[COOKIE]
            owner = hashlib.sha256(cookie.encode()).hexdigest()
            directory = tmp_path / "vector-uploads" / owner
            clip = submitted(client, clip_inputs(client))
            running = asyncio.create_task(worker.run_once())
            disconnect = asyncio.Event()
            try:
                while not checkpoint.exists():
                    await asyncio.sleep(0.01)
                with psycopg.connect(store.conninfo, autocommit=True) as db:

                    async def wait_for_mask(request: asyncio.Task[Any]) -> None:
                        """Check the browser's queued interactive ticket while the clip runs.

                        Args:
                            request: Upload which must still be awaiting inspection.
                        """
                        while (row := db.execute(_MASK_TICKETS).fetchone()) is None:
                            if request.done():
                                pytest.fail(
                                    f"Mask finished while the clip held the only slot: "
                                    f"{request.result()}"
                                )
                            await asyncio.sleep(0.01)
                        assert row == ("queued", 0, "browser:" + owner)
                        assert len(list(directory.glob(".pending-*/source.tif"))) == 1

                    abandoned = asyncio.create_task(
                        send_until_disconnect(
                            upload_app,
                            http.build_request(
                                "POST", path, headers=HEADERS, content=body
                            ),
                            disconnect,
                        )
                    )
                    await wait_for_mask(abandoned)
                    disconnect.set()
                    assert await abandoned == 499
                    assert db.execute(_MASK_TICKETS).fetchall() == []
                    assert list(directory.iterdir()) == []
                    assert (await http.get("/api/uploads")).json()["uploads"] == []

                    async def chunks() -> AsyncIterator[bytes]:
                        """Send the real mask in two chunks before native admission.

                        Yields:
                            GeoTIFF header and remaining bytes in original order.
                        """
                        yield body[:16]
                        assert db.execute(_MASK_TICKETS).fetchall() == []
                        yield body[16:]

                    pending = asyncio.create_task(
                        http.post(path, headers=HEADERS, content=chunks())
                    )
                    await wait_for_mask(pending)
                    resume.touch()
                    result = await pending
                    assert result.status_code == 201, result.text
                    mask = result.json()
                    assert (mask["width"], mask["height"], mask["reference_cells"]) == (
                        4,
                        4,
                        1,
                    )
                    assert CRS.from_wkt(mask["crs_wkt"]) == CRS.from_epsg(4326)
                    assert mask["bounds"] == [-4, 0, 0, 4]
                    assert mask["sha256"] == hashlib.sha256(body).hexdigest()
                    original = directory / mask["id"] / "source.tif"
                    assert original.read_bytes() == body
                    with rasterio.open(original) as dataset:
                        cells = dataset.read(1, masked=True)
                        assert cells[0, 0] == 1 and cells[0, 1] == 0
                        assert cells.mask[1, 1] and cells.sum() == 1
                    assert db.execute(_MASK_TICKETS).fetchall() == []
            finally:
                resume.touch()
                disconnect.set()
                await running
            result = client.get(f"/api/processing/jobs/{clip['jobId']}").json()[
                "result"
            ]
            assert result["validPixels"] == 6400

    asyncio.run(exercise())


def _hold_mask_inspector(
    started: Path, result: ProcessResultWriter, path: Path, decoded: int, block: int
) -> None:
    """Report the real child PID and keep it alive until its browser disconnects.

    Args:
        started: Checkpoint published once the child PID can be inspected.
        result: Native inspector's result pipe.
        path: Closed mask original in the upload staging directory.
        decoded: Configured size limit for the decoded mask.
        block: Configured size limit for native blocks.
    """
    with rasterio.open(path) as dataset:
        assert dataset.read(1)[0, 0] == 1
        marker = started.with_suffix(".tmp")
        marker.write_text(str(os.getpid()), encoding="ascii")
        marker.replace(started)
        time.sleep(60)


def test_disconnect_stops_active_mask_inspection(
    upload_app: FastAPI,
    store: PostgresJobStore,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Stop the native inspector and remove its ticket and original on disconnect.

    Args:
        upload_app: Private raster upload API using the real database.
        store: Shared scheduler with one native slot.
        tmp_path: Directory for the mask, staging and child PID checkpoint.
        monkeypatch: Pause the inspector to disconnect while it still owns the slot.
    """
    started = tmp_path / "inspector-pid"
    monkeypatch.setattr(
        "eolab_app.raster_uploads.inspect_raster_mask",
        partial(_hold_mask_inspector, started),
    )

    async def exercise() -> None:
        """Inspect the OS child, scheduling row and private storage before and after cancellation."""
        async with (
            asyncio.timeout(60),
            upload_app.router.lifespan_context(upload_app),
            httpx2.AsyncClient(
                transport=httpx2.ASGITransport(upload_app),
                base_url="https://testserver",
            ) as http,
        ):
            disconnect = asyncio.Event()
            request = http.build_request(
                "POST",
                "/api/raster-uploads?name=Mask",
                headers=HEADERS,
                content=mask_bytes(tmp_path / "mask.tif"),
            )
            async with asyncio.TaskGroup() as tasks:
                upload = tasks.create_task(
                    send_until_disconnect(upload_app, request, disconnect)
                )
                try:
                    while not started.exists():
                        await asyncio.sleep(0.01)
                    pid = int(started.read_text(encoding="ascii"))
                    with psycopg.connect(store.conninfo, autocommit=True) as db:
                        assert db.execute(_MASK_TICKETS).fetchone()[:2] == (
                            "running",
                            0,
                        )
                        assert psutil.pid_exists(pid)
                        disconnect.set()
                        assert await upload == 499
                        assert not psutil.pid_exists(pid)
                        assert db.execute(_MASK_TICKETS).fetchall() == []
                    assert list((tmp_path / "vector-uploads").glob("*/*")) == []
                finally:
                    disconnect.set()

    asyncio.run(exercise())

"""Exercise real raster pixel requests and Processing clips sharing a single worker."""

import asyncio
from functools import partial
import json
from pathlib import Path
from threading import Event
from typing import Any

from fastapi import FastAPI
import httpx2
import numpy
import psycopg
import pytest
from rasterio.transform import from_origin
from rasterio.windows import Window
from starlette.types import Message, Scope

from app_support import mounted_geotiff_item
from eolab_app.main import create_app
from eolab_app.processing.job_store import PostgresJobStore
from eolab_app.raster.reader import RasterDataset
from eolab_app.raster.source_contract import read_native_raster_window
from raster_fixture_support import write_source
from raster_source_support import SOURCE
from test_processing_concurrency import _hold_native_clip
from test_processing_jobs import boundary, clip_inputs, store, submitted

_PIXELS = "/api/raster-analysis/pixels"
_PICK = {**SOURCE, "longitude": 1.5, "latitude": 0.5}
_TICKET = (
    "SELECT j.status, s.urgency, j.expires_at IS NULL, s.scheduling_group "
    "FROM processing.jobs j JOIN processing.job_subscribers s ON s.job_id=j.id "
    "WHERE j.operation='raster.pixel.v1'"
)


@pytest.fixture
def pixel_app(
    store: PostgresJobStore,
    configured_environment: None,
    version_file_path: Path,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> FastAPI:
    """Create the production HTTP app over the clip's queue and a known pixel grid.

    Args:
        store: Real disposable queue used by the Processing worker.
        configured_environment: Isolated deployment settings.
        version_file_path: App build identity.
        tmp_path: Mounted GeoTIFF directory.
        monkeypatch: Point the application at the fixture database and source.

    Returns:
        Composed application with a scanner-signed Catalog item for the 4 by 3 grid.
    """
    for key, value in psycopg.conninfo.conninfo_to_dict(store.conninfo).items():
        if key in {"host", "port", "dbname", "user", "password"}:
            monkeypatch.setenv(
                "PG" + ("DATABASE" if key == "dbname" else key.upper()), value
            )
    monkeypatch.setenv("PROCESSING_WORKER_COUNT", "1")
    monkeypatch.setenv("SCAN_MOUNT_PATH", str(tmp_path))
    path = write_source(
        tmp_path / "pixels.tif",
        numpy.array(
            [[4, 12, 19, 36], [44, 57, -9999, 76], [80, 91, 108, 121]], dtype="int16"
        ),
        nodata=-9999,
        transform=from_origin(0, 3, 1, 1),
    )
    item = {**mounted_geotiff_item(path.as_uri()), "id": SOURCE["itemId"]}
    return create_app(
        version_file_path,
        catalog_transport=httpx2.MockTransport(
            lambda request: httpx2.Response(200, json=item)
        ),
    )


async def _disconnectable_pick(app: FastAPI, disconnect: asyncio.Event) -> int:
    """Post the known cell and deliver an actual ASGI disconnect when signaled.

    Args:
        app: Production application serving the request.
        disconnect: Signal to close the browser connection.

    Returns:
        The final HTTP status emitted by the pixel route.
    """
    body = json.dumps(_PICK).encode()
    messages: asyncio.Queue[Message] = asyncio.Queue()
    messages.put_nowait({"type": "http.request", "body": body, "more_body": False})
    status = 0

    async def receive() -> Message:
        """Return the request body first, then the signaled client disconnect."""
        if not messages.empty():
            return messages.get_nowait()
        await disconnect.wait()
        return {"type": "http.disconnect"}

    async def send(message: Message) -> None:
        """Record the HTTP status returned to the disconnecting client.

        Args:
            message: Outgoing ASGI response message.
        """
        nonlocal status
        if message["type"] == "http.response.start":
            status = message["status"]

    scope: Scope = {
        "type": "http",
        "asgi": {"version": "3.0"},
        "http_version": "1.1",
        "scheme": "https",
        "method": "POST",
        "path": _PIXELS,
        "query_string": b"",
        "headers": [(b"host", b"testserver"), (b"content-type", b"application/json")],
    }
    await app(scope, receive, send)
    return status


def test_clip_holds_only_slot_before_pixel_value_nodata_and_outside(
    pixel_app: FastAPI,
    boundary: Any,
    store: PostgresJobStore,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Withdraw a queued pick and return known cells when the real clip exits.

    Args:
        pixel_app: Native pixel HTTP application.
        boundary: Real Processing HTTP client and clip worker.
        store: One-slot database.
        tmp_path: Native clip checkpoint.
        monkeypatch: Pause the clip at native execution.
    """
    client, worker, _, _, _ = boundary
    started, resume = tmp_path / "clip-started", tmp_path / "resume-clip"
    monkeypatch.setattr(
        "eolab_app.processing.raster_operations.clip_process_target",
        partial(_hold_native_clip, started, resume),
    )
    clip = submitted(client, clip_inputs(client))

    async def exercise() -> None:
        """Observe durable admission through cancellation and a second successful wait."""
        async with (
            pixel_app.router.lifespan_context(pixel_app),
            httpx2.AsyncClient(
                transport=httpx2.ASGITransport(pixel_app), base_url="https://testserver"
            ) as http,
            asyncio.timeout(60),
        ):
            running = asyncio.create_task(worker.run_once())
            disconnect = asyncio.Event()
            try:
                while not started.exists():
                    await asyncio.sleep(0.01)
                with psycopg.connect(store.conninfo, autocommit=True) as db:

                    async def wait_for_ticket(pick: asyncio.Task[Any]) -> None:
                        """Wait for this live request's interactive ticket with no expiry.

                        Args:
                            pick: Pixel request that must stay pending behind the clip.
                        """
                        while (row := db.execute(_TICKET).fetchone()) is None:
                            if pick.done():
                                pytest.fail(
                                    f"Pixel finished while the clip held the only slot: {pick.result()}"
                                )
                            await asyncio.sleep(0.01)
                        assert row[:3] == ("queued", 0, True)
                        assert row[3].startswith("browser:")
                        assert db.execute(
                            "SELECT count(*) FROM processing.jobs WHERE status='running'"
                        ).fetchone() == (1,)

                    abandoned = asyncio.create_task(
                        _disconnectable_pick(pixel_app, disconnect)
                    )
                    await wait_for_ticket(abandoned)
                    disconnect.set()
                    assert await abandoned == 499
                    assert db.execute(_TICKET).fetchall() == []
                    pick = asyncio.create_task(http.post(_PIXELS, json=_PICK))
                    await wait_for_ticket(pick)
                    resume.touch()
                    response = await pick
                    response.raise_for_status()
                    assert response.json() == {
                        "longitude": 1.5,
                        "latitude": 0.5,
                        "row": 2,
                        "column": 1,
                        "inBounds": True,
                        "value": 91,
                    }
                    for lon, lat, expected in [
                        (2.5, 1.5, (1, 2, True, None)),
                        (-0.5, 0.5, (None, None, False, None)),
                    ]:
                        response = await http.post(
                            _PIXELS, json={**SOURCE, "longitude": lon, "latitude": lat}
                        )
                        response.raise_for_status()
                        assert (
                            tuple(
                                response.json()[k]
                                for k in ("row", "column", "inBounds", "value")
                            )
                            == expected
                        )
                    assert db.execute(_TICKET).fetchall() == []
            finally:
                disconnect.set()
                resume.touch()
                await running
            result = client.get(f"/api/processing/jobs/{clip['jobId']}").json()
            assert result["result"]["validPixels"] == 6400

    asyncio.run(exercise())


def test_disconnected_pixel_holds_only_slot_until_native_exit(
    pixel_app: FastAPI,
    boundary: Any,
    store: PostgresJobStore,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Hold an opened pixel dataset across a disconnect and start the clip only after exit.

    Args:
        pixel_app: Production pixel HTTP route.
        boundary: Real Processing HTTP client and clip worker.
        store: Shared PostgreSQL execution and source-transfer ledger.
        monkeypatch: Pause the native pixel reader at the source window.
    """
    client, worker, _, _, _ = boundary
    entered, release = Event(), Event()

    def held_window(dataset: RasterDataset, window: Window) -> numpy.ma.MaskedArray:
        """Read the original cell after the test observes the waiting Processing job.

        Args:
            dataset: Open native raster.
            window: Requested source pixel.

        Returns:
            The production reader's masked cell.
        """
        entered.set()
        if not release.wait(40):
            raise TimeoutError("Pixel reader was never released")
        return read_native_raster_window(dataset, window)

    monkeypatch.setattr("eolab_app.raster.pixel.read_native_raster_window", held_window)

    async def exercise() -> None:
        """Disconnect the actual browser before allowing its native thread to exit."""
        async with pixel_app.router.lifespan_context(pixel_app), asyncio.timeout(60):
            disconnect = asyncio.Event()
            pick = asyncio.create_task(_disconnectable_pick(pixel_app, disconnect))
            try:
                assert await asyncio.to_thread(entered.wait, 10)
                clip = submitted(client, clip_inputs(client))
                assert (
                    not await worker.run_once()
                ), "Processing started while the native pixel reader held the slot"
                disconnect.set()
                assert await asyncio.wait_for(pick, 5) == 499
                with psycopg.connect(store.conninfo, autocommit=True) as db:
                    assert db.execute(_TICKET).fetchone()[:3] == ("running", 0, True)
                    assert not await worker.run_once()
                    release.set()
                    while db.execute(_TICKET).fetchone() is not None:
                        await asyncio.sleep(0.01)
                assert await worker.run_once()
                result = client.get(f"/api/processing/jobs/{clip['jobId']}").json()
                assert result["result"]["validPixels"] == 6400
            finally:
                disconnect.set()
                release.set()
                await pick

    asyncio.run(exercise())

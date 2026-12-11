"""Exercise histogram hits and native misses through the HTTP app and shared queue."""

import asyncio
from datetime import datetime, timedelta, timezone
import hashlib
from functools import partial
from pathlib import Path
from threading import Event
import time
from typing import Any
from uuid import uuid4

import httpx2
import numpy
import psycopg
from psycopg.rows import dict_row
import pytest
from rasterio.transform import from_origin

from app_support import mounted_geotiff_item
from eolab_app.main import create_app
from eolab_app.processing.job_store import PostgresJobStore
from eolab_app.processing.models import PreparedJobPlan, ProcessingLimits
from eolab_app.raster.errors import RasterUpstreamError
from eolab_app.raster.models import CatalogPixelRequest, CatalogRasterRequest
from eolab_app.raster.pixel_service import RasterPixelService
from eolab_app.raster.source_access import RasterSourceAccess
from eolab_app.raster.statistics_service import RasterStatisticsService
from eolab_app.routes.browser_identity import COOKIE
from eolab_jobs.executor_tickets import ExecutorTickets
from eolab_jobs.worker_claim import claim_next_job, lock_job_queue
from raster_fixture_support import write_source
from raster_source_support import SOURCE
from test_processing_concurrency import _hold_native_clip
from test_processing_jobs import boundary, clip_inputs, store, submitted
from test_raster_statistics_queue import (
    ControlledReaders,
    ordinary_request,
    paired_request,
)
from test_raster_statistics_service import _PairSourceAuthorizer


def test_histogram_hits_and_misses_while_processing_owns_the_only_slot(
    store: PostgresJobStore,
    boundary: Any,
    configured_environment: None,
    version_file_path: Path,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Read cached distributions during a real clip and check both waiting results.

    Args:
        store: Migrated disposable one-slot PostgreSQL queue.
        boundary: Processing HTTP API and native raster worker.
        configured_environment: Isolated application settings.
        version_file_path: Application build identity.
        tmp_path: Private GeoTIFFs and the native worker's checkpoint.
        monkeypatch: Point application connections at the same queue and data.
    """
    settings = psycopg.conninfo.conninfo_to_dict(store.conninfo)
    for key in ("host", "port", "dbname", "user", "password"):
        if key in settings:
            monkeypatch.setenv(
                "PG" + ("DATABASE" if key == "dbname" else key.upper()), settings[key]
            )
    monkeypatch.setenv("EOLAB_WORKER_COUNT", "1")
    monkeypatch.setenv("SCAN_MOUNT_PATH", str(tmp_path))
    other = {**SOURCE, "itemId": "geotiff-abcdef0123456789abcdef01"}
    items = {}
    for ref, rows in (
        (SOURCE, [[0, 0, 64], [64, 0, 64], [64, 64, 64]]),
        (other, [[0, 32, 0], [32, 32, 0], [0, 32, 32]]),
    ):
        item_id = ref["itemId"]
        path = write_source(
            tmp_path / f"{item_id}.tif",
            numpy.array(rows, dtype="int16"),
            transform=from_origin(0, 3, 1, 1),
        )
        items[item_id] = {**mounted_geotiff_item(path.as_uri()), "id": item_id}

    def catalog(request: httpx2.Request) -> httpx2.Response:
        """Return the admitted item for the source named by the catalog request.

        Args:
            request: Authorizer's STAC item lookup.

        Returns:
            The catalog document for one of the two real rasters.
        """
        return httpx2.Response(200, json=items[request.url.path.rsplit("/", 1)[-1]])

    app = create_app(version_file_path, catalog_transport=httpx2.MockTransport(catalog))
    client, worker, _, _, _ = boundary
    checkpoint, resume = tmp_path / "native-started", tmp_path / "resume"
    monkeypatch.setattr(
        "eolab_app.processing.raster_operations.clip_process_target",
        partial(_hold_native_clip, checkpoint, resume),
    )
    ordinary = "/api/raster-analysis/statistics"
    paired = "/api/raster-analysis/paired-statistics"

    async def exercise() -> None:
        """Hold the native slot until both cache hits return and both misses are queued."""
        async with (
            app.router.lifespan_context(app),
            httpx2.AsyncClient(
                transport=httpx2.ASGITransport(app), base_url="https://test"
            ) as http,
            asyncio.timeout(60),
        ):

            async def histogram(url: str, payload: dict[str, Any]) -> dict[str, Any]:
                """Read the histogram document from one public analysis request.

                Args:
                    url: Ordinary or paired statistics endpoint.
                    payload: Catalog raster identities for one request.

                Returns:
                    The HTTP response's histogram, including edges and counts.
                """
                response = await http.post(url, json=payload)
                assert response.status_code == 200, response.text
                return response.json()["histogram"]

            xy = {"xRaster": SOURCE, "yRaster": other}
            warm = await histogram(ordinary, SOURCE), await histogram(paired, xy)
            clip = submitted(client, clip_inputs(client))
            running = asyncio.create_task(worker.run_once())
            misses = []
            try:
                while not checkpoint.exists():
                    await asyncio.sleep(0.02)
                misses = [
                    asyncio.create_task(histogram(ordinary, other)),
                    asyncio.create_task(
                        histogram(paired, {"xRaster": other, "yRaster": SOURCE})
                    ),
                ]
                with psycopg.connect(store.conninfo, autocommit=True) as db:
                    while (
                        db.execute(
                            "SELECT count(*) FROM processing.jobs WHERE status='queued' AND executor_scope IS NOT NULL"
                        ).fetchone()[0]
                        != 2
                    ):
                        for miss in misses:
                            if miss.done():
                                await miss
                                pytest.fail(
                                    "An uncached histogram finished while Processing held the only slot"
                                )
                        await asyncio.sleep(0.02)
                    assert await histogram(ordinary, SOURCE) == warm[0]
                    assert await histogram(paired, xy) == warm[1]
                    assert not any(miss.done() for miss in misses)
                    assert db.execute(
                        "SELECT count(*) FROM processing.jobs WHERE status='running'"
                    ).fetchone() == (1,)
                    group = (
                        "browser:"
                        + hashlib.sha256(http.cookies[COOKIE].encode()).hexdigest()
                    )
                    assert db.execute(
                        "SELECT DISTINCT s.urgency,s.scheduling_group FROM processing.job_subscribers s "
                        "JOIN processing.jobs j ON j.id=s.job_id WHERE j.status='queued'"
                    ).fetchall() == [(0, group)]
            finally:
                resume.touch()
                await running
                results = await asyncio.gather(*misses)
            assert (
                client.get(f"/api/processing/jobs/{clip['jobId']}").json()["result"][
                    "validPixels"
                ]
                == 6400
            )
            for data, low_count, high_count, maximum, bin_width in (
                (warm[0], 3, 6, 64, 2),
                (results[0], 4, 5, 32, 1),
            ):
                assert data["integerBinWidth"] == bin_width
                assert data["counts"] == [low_count, *([0] * 31), high_count]
                assert data["edges"] == [
                    *(value - 0.5 for value in range(0, maximum + 1, bin_width)),
                    maximum + 0.5,
                ]
            for data, corners, x_max, y_max in (
                (warm[1], (1, 3, 2, 3), 64, 32),
                (results[1], (1, 2, 3, 3), 32, 64),
            ):
                a, b, c, d = corners
                expected = [[0] * 32 for _ in range(32)]
                expected[0][0], expected[0][-1], expected[-1][0], expected[-1][-1] = (
                    corners
                )
                assert data["counts"] == expected
                assert data["xMarginalCounts"] == [a + c, *([0] * 30), b + d]
                assert data["yMarginalCounts"] == [a + b, *([0] * 30), c + d]
                assert data["xEdges"] == [i * x_max / 32 for i in range(33)]
                assert data["yEdges"] == [i * y_max / 32 for i in range(33)]

    asyncio.run(exercise())


def test_unacknowledged_native_exit_retries_without_publishing_the_result(
    store: PostgresJobStore, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Recover a failed stop acknowledgement without caching an unfenced result.

    Args:
        store: Durable one-slot queue.
        tmp_path: Authorized test identities.
        monkeypatch: Fail only the transaction confirming native exit.
    """
    slots = store.request_slots()
    readers = ControlledReaders()
    readers.release.set()
    service = RasterStatisticsService(
        RasterSourceAccess(_PairSourceAuthorizer(tmp_path)),
        slots,
        4,
        statistics_reader=readers.read,
    )
    allow_release = Event()
    release = slots._release

    def release_after_recovery(ticket: Any, cursor: psycopg.Cursor) -> bool:
        """Reject terminal writes during the simulated database outage."""
        if not allow_release.is_set():
            raise psycopg.OperationalError("test terminal write outage")
        return release(ticket, cursor)

    monkeypatch.setattr(slots, "_release", release_after_recovery)

    async def exercise() -> None:
        """Observe the durable running row until the independent retry succeeds."""
        try:
            with pytest.raises(RasterUpstreamError):
                await service.get(ordinary_request())
            with psycopg.connect(store.conninfo, autocommit=True) as db:
                reads = "SELECT status FROM processing.jobs WHERE executor_scope IS NOT NULL"
                assert db.execute(reads).fetchall() == [("running",)]
                job = store.submit(
                    "owner", "waiting", PreparedJobPlan({}, {}, "test.v1"), "waiting"
                )
                assert store.claim_next_job() is None
                allow_release.set()
                async with asyncio.timeout(5):
                    while db.execute(reads).fetchall():
                        await asyncio.sleep(0.02)
                claimed = store.claim_next_job()
                assert claimed["id"] == job["job_id"]
                assert store.finish(claimed["id"], claimed["attempt_id"], None)
                await service.get(ordinary_request())
                assert readers.calls == ["ordinary", "ordinary"]
        finally:
            allow_release.set()
            await service.close()
            await slots.close()

    asyncio.run(exercise())


@pytest.mark.parametrize("stop", ["disconnect", "lost-lease"])
def test_stopping_read_holds_capacity_until_native_exit(
    store: PostgresJobStore, tmp_path: Path, stop: str
) -> None:
    """Withdraw a queued read but keep a stopping native thread counted until it exits.

    Args:
        store: Real one-slot PostgreSQL scheduler.
        tmp_path: Inert authorized fixture sources for the controlled reader.
        stop: Disconnect the active browser or expire the worker's fenced lease.
    """
    slots = store.request_slots()
    slots.lease_seconds = 2
    readers = ControlledReaders()
    stopping = Event()

    def hold_reader(*args: Any) -> Any:
        """Observe cooperative cancellation, then wait to simulate a final native block."""
        readers.started.set()
        deadline = time.monotonic() + 10
        while not args[-1]():
            if time.monotonic() > deadline:
                raise TimeoutError("The raster thread did not receive cancellation")
            time.sleep(0.01)
        stopping.set()
        return readers.read(*args)

    service = RasterStatisticsService(
        RasterSourceAccess(_PairSourceAuthorizer(tmp_path)),
        slots,
        4,
        statistics_reader=hold_reader,
        paired_statistics_reader=readers.read,
    )

    async def exercise() -> None:
        """Disconnect both callers and admit Processing only after native return."""
        async with asyncio.timeout(15):
            active = asyncio.create_task(service.get(ordinary_request()))
            try:
                assert await asyncio.to_thread(readers.started.wait, 3)
                queued = asyncio.create_task(service.get_paired(paired_request()))
                with psycopg.connect(store.conninfo, autocommit=True) as db:
                    query = "SELECT status FROM processing.jobs WHERE executor_scope IS NOT NULL ORDER BY status"
                    while db.execute(query).fetchall() != [("queued",), ("running",)]:
                        await asyncio.sleep(0.01)
                    queued.cancel()
                    with pytest.raises(asyncio.CancelledError):
                        await queued
                    if stop == "disconnect":
                        active.cancel()
                        with pytest.raises(asyncio.CancelledError):
                            await active
                    else:
                        db.execute(
                            "UPDATE processing.jobs SET lease_until=now() WHERE status='running'"
                        )
                    assert await asyncio.to_thread(stopping.wait, 3)
                    job = store.submit(
                        "owner",
                        "waiting",
                        PreparedJobPlan({}, {}, "test.v1"),
                        "waiting",
                    )
                    assert db.execute(query).fetchall() == [("running",)]
                    assert store.claim_next_job() is None
                    readers.release.set()
                    if stop == "lost-lease":
                        with pytest.raises(
                            RasterUpstreamError, match="scheduler is unavailable"
                        ):
                            await active
                    while db.execute(query).fetchall():
                        await asyncio.sleep(0.01)
                    assert store.claim_next_job()["id"] == job["job_id"]
                    assert readers.calls == ["ordinary"]
            finally:
                readers.release.set()
                await service.close()
                await slots.close()

    asyncio.run(exercise())


def test_scheduler_outage_serves_cached_results_and_rejects_misses(
    store: PostgresJobStore, tmp_path: Path
) -> None:
    """Serve a cached histogram during a PostgreSQL outage and reject new native reads.

    Args:
        store: Queue whose real connection pool can be taken offline after warming the cache.
        tmp_path: Inert source identities supplied to the controlled numerical readers.
    """
    readers = ControlledReaders()
    readers.release.set()
    slots = store.request_slots()
    sources = RasterSourceAccess(_PairSourceAuthorizer(tmp_path))
    pixels = RasterPixelService(sources, slots)
    service = RasterStatisticsService(
        sources,
        slots,
        4,
        statistics_reader=readers.read,
        paired_statistics_reader=readers.read,
    )

    async def exercise() -> None:
        """Lose the actual database pool after the first histogram has been cached."""
        try:
            warm = await service.get(ordinary_request())
            store.close()
            assert await service.get(ordinary_request()) is warm
            with pytest.raises(RasterUpstreamError, match="scheduler is unavailable"):
                await service.get_paired(paired_request())
            with pytest.raises(RasterUpstreamError, match="scheduler is unavailable"):
                await sources.describe(slots, CatalogRasterRequest(**SOURCE))
            with pytest.raises(RasterUpstreamError, match="scheduler is unavailable"):
                await pixels.get(
                    CatalogPixelRequest(**SOURCE, longitude=1.5, latitude=0.5)
                )
            assert readers.calls == ["ordinary"]
        finally:
            await pixels.close()
            await service.close()
            await slots.close()

    asyncio.run(exercise())


@pytest.mark.parametrize("store", [ProcessingLimits(worker_count=2)], indirect=True)
def test_replacing_stopped_app_recovers_its_read_and_preserves_a_processing_attempt(
    store: PostgresJobStore,
) -> None:
    """Recover a stopped app's orphaned native ticket alongside a live Processing job.

    Args:
        store: Real shared ledger with two worker slots.
    """
    store.submit("owner", "long", PreparedJobPlan({}, {}, "long.v1"), "long")
    peer = store.claim_next_job()
    old = uuid4()
    queued_scan = uuid4()
    scope = "app-request:" + str(old)
    operation = "raster.statistics.v1"
    now = datetime.now(timezone.utc)
    with (
        psycopg.connect(store.conninfo, row_factory=dict_row) as db,
        db.cursor() as cursor,
    ):
        lock_job_queue(cursor)
        ExecutorTickets(cursor, scope, (operation,), 2, 20).admit(
            old, operation, now, now + timedelta(minutes=1), "browser:old", 0
        )
        assert claim_next_job(
            cursor,
            worker_count=2,
            lease_seconds=20,
            supported_operations=[operation],
            executor_scope=scope,
        )["id"] == str(old)
        ExecutorTickets(
            cursor, "app-request:" + str(queued_scan), ("catalog.discovery.v1",), 2, 20
        ).admit(
            queued_scan, "catalog.discovery.v1", now, None, "system:catalog", 2
        )

    async def replace() -> None:
        """Start a new app after the old reader exited before acknowledging its slot."""
        slots = store.request_slots()
        try:
            async with slots.acquire(operation, 5):
                with psycopg.connect(store.conninfo) as db:
                    assert db.execute(
                        "SELECT count(*) FROM processing.jobs WHERE status='running'"
                    ).fetchone() == (2,)
                    assert not db.execute(
                        "SELECT FROM processing.jobs WHERE id IN (%s, %s)",
                        (str(old), str(queued_scan)),
                    ).fetchone()
                    assert db.execute(
                        "SELECT attempt_id FROM processing.jobs WHERE id=%s AND status='running'",
                        (peer["id"],),
                    ).fetchone() == (peer["attempt_id"],)
        finally:
            await slots.close()

    asyncio.run(replace())

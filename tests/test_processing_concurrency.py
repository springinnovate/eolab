"""Concurrent workers share durable admission without sharing native processes."""

import asyncio
from collections.abc import AsyncIterator
from concurrent.futures import ProcessPoolExecutor, ThreadPoolExecutor
from dataclasses import replace
from datetime import timedelta
from functools import partial
import hashlib
import json
from multiprocessing import active_children, get_context
import os
from pathlib import Path
from threading import Event
import time
from typing import Any, Literal
from uuid import uuid4

import numpy
import rasterio
from rasterio.io import MemoryFile
import psycopg
import httpx2
from fastapi import FastAPI
from psycopg.rows import dict_row
import pytest

from eolab_app.calculated_fields import CalculatedField
from eolab_app.execution.bounded_process import ProcessResultWriter
from eolab_app.processing.raster_clip import clip_process_target
from eolab_app.vector_uploads import VectorUploadStore
from eolab_app.processing.job_store import PostgresJobStore
from eolab_jobs.job_notifications import PostgresJobWakeup
from eolab_jobs.client import JobsClient
from eolab_jobs.scheduling import Urgency
from scheduled_jobs_support import (
    SCHEDULER_TOKEN,
    ScheduledJobsApp,
    scheduled_jobs_app,
    scheduler_api,
)
from job_service.configuration import Settings as JobsSettings
from eolab_app.processing.models import (
    Artifact,
    PreparedJobPlan,
    ProcessingLimits,
    ProcessingError,
)
from eolab_app.processing.native_processes import create_native_process
from eolab_app.processing.worker import ProcessingWorker
from eolab_app.routes.processing import COOKIE
from eolab_app.execution.reusable_process import ReusableProcess
from eolab_jobs.worker_claim import (
    acknowledge_stopped_attempt,
    claim_next_job,
    renew_job_lease,
)
from raster_source_support import SOURCE
from test_processing_jobs import (
    boundary,
    store,
    AREA,
    HEADERS,
    _paused_clip,
    clip_inputs,
    submitted,
)
from test_processing_calculations import ENDPOINT, request_body
from test_model_runs_postgres import (
    model_boundary,
    model_request,
    submit as submit_model,
)

def claim_from_process(
    arguments: tuple[str, ProcessingLimits, bool],
) -> dict[str, Any] | None:
    """Claim through an independent Python process and database connection.

    Args:
        arguments: Database address, shared limits and whether to call the shared
            claim directly instead of using the Processing adapter.

    Returns:
        The claimed row, or None when other processes consumed capacity.
    """
    dsn, limits, direct = arguments
    if direct:
        with psycopg.connect(dsn, autocommit=True, row_factory=dict_row) as connection:
            with connection.cursor() as cursor:
                return claim_next_job(
                    cursor,
                    worker_count=limits.worker_count,
                    lease_seconds=limits.lease_seconds,
                    supported_operations=["test.v1"],
                )
    jobs = PostgresJobStore(limits, dsn)
    try:
        jobs.open()
        return jobs.claim_next_job(supported_operations=["test.v1"])
    finally:
        jobs.close()


def test_cross_process_claims_bound_worker_count_and_preserve_fairness(
    store: PostgresJobStore,
) -> None:
    """Independent claimers cannot overfill worker slots; new owners get a turn.

    Args:
        store: Disposable PostgreSQL queue.
    """
    store.limits = replace(store.limits, worker_count=2)
    plan = PreparedJobPlan({}, {}, operation="test.v1", urgency=Urgency.INTERACTIVE)
    for index in range(6):
        store.submit("stack", str(index), plan, str(index))
    visitor = store.submit("visitor", "first", plan, "visitor")
    with ProcessPoolExecutor(max_workers=4, mp_context=get_context("spawn")) as workers:
        claims = list(
            workers.map(
                claim_from_process,
                [
                    (store.conninfo, store.limits, direct)
                    for direct in (True, False) * 4
                ],
            )
        )
    active = [row for row in claims if row]
    assert len(active) == 2
    assert {row["owner"] for row in active} == {"stack", "visitor"}
    assert visitor["job_id"] in {row["id"] for row in active}
    # A full pool can answer even while the subscriber table is unavailable.
    with psycopg.connect(store.conninfo) as connection:
        connection.execute(
            "LOCK TABLE processing.job_subscribers IN ACCESS EXCLUSIVE MODE"
        )
        assert store.claim_next_job() is None
    # Cancellation and an expired heartbeat do not release native capacity.
    row = active[0]
    store.cancel(row["id"], row["owner"])
    with psycopg.connect(store.conninfo) as connection:
        connection.execute(
            "UPDATE processing.jobs SET lease_until=now()-interval '1 second' WHERE id=%s",
            (row["id"],),
        )
    assert store.claim_next_job() is None
    assert store.finish(row["id"], row["attempt_id"], None)
    assert store.claim_next_job() is not None


def test_rolled_back_shared_claim_is_available_to_processing(
    store: PostgresJobStore,
) -> None:
    """Release the slot and fair turn when a caller rolls back its outer transaction.

    Args:
        store: Disposable PostgreSQL queue shared by both claim paths.
    """
    queued = store.submit(
        "owner", "request", PreparedJobPlan({}, {}, operation="test.v1"), "hash"
    )
    with psycopg.connect(
        store.conninfo, autocommit=True, row_factory=dict_row
    ) as connection:
        with connection.transaction(force_rollback=True), connection.cursor() as cursor:
            claim = claim_next_job(
                cursor,
                worker_count=1,
                lease_seconds=20,
                supported_operations=["test.v1"],
            )
            assert claim["id"] == queued["job_id"]
            assert renew_job_lease(
                cursor,
                job_id=claim["id"],
                attempt_id=claim["attempt_id"],
                lease_seconds=20,
                progress={"phase": "reading"},
            )
            # Earlier worker releases use this same database-wide lock key.
            with psycopg.connect(store.conninfo) as observer:
                assert observer.execute(
                    "SELECT pg_try_advisory_xact_lock(7610329)"
                ).fetchone() == (False,)
        turns = connection.execute(
            "SELECT scheduling_group FROM processing.job_turns"
        ).fetchall()
        assert turns == []
    retried = store.claim_next_job()
    assert retried["id"] == claim["id"] and retried["attempt_id"] != claim["attempt_id"]
    assert retried["progress"] == {}


def test_workers_claim_compatible_requests_under_one_slot_limit(
    boundary: Any, store: PostgresJobStore
) -> None:
    """Share one slot between a native clip worker and an independent Jobs claimant.

    Args:
        boundary: Processing HTTP client and real native clip worker.
        store: Disposable PostgreSQL queue with one global slot.
    """
    client, worker, _, _, _ = boundary
    client.get("/api/processing/jobs").raise_for_status()
    owner = hashlib.sha256(client.cookies.get(COOKIE).encode()).hexdigest()
    operation = "diagnostic.v1"
    plan = PreparedJobPlan(
        {"operation": operation, "inputs": {}}, {}, operation=operation
    )
    diagnostic = store.submit(owner, "diagnostic", plan, "hash")
    clip = submitted(client, clip_inputs(client))
    assert asyncio.run(worker.run_once())
    result = client.get(f"/api/processing/jobs/{clip['jobId']}").json()
    assert result["status"] == "ready", result
    assert result["result"]["validPixels"] == 6_400
    assert store.get(diagnostic["id"], owner)["status"] == "queued"
    assert not asyncio.run(worker.run_once())
    assert store.claim_next_job(supported_operations=[]) is None

    progress = {"phase": "checking"}
    with psycopg.connect(
        store.conninfo, autocommit=True, row_factory=dict_row
    ) as connection:
        with connection.cursor() as cursor:
            active = claim_next_job(
                cursor,
                worker_count=1,
                lease_seconds=20,
                supported_operations=[operation],
            )
            assert active["id"] == diagnostic["job_id"]
            assert renew_job_lease(
                cursor,
                job_id=active["id"],
                attempt_id=active["attempt_id"],
                lease_seconds=20,
                progress=progress,
            )
    assert store.heartbeat(active["id"], active["attempt_id"], {})
    assert store.get(diagnostic["id"], owner)["progress"] == progress
    next_clip = submitted(client, {**SOURCE, "wholeRaster": True})
    assert not asyncio.run(worker.run_once())
    assert store.cancel(diagnostic["id"], owner)["status"] == "cancelling"
    assert not store.heartbeat(active["id"], active["attempt_id"], {})
    assert not store.finish(active["id"], "stale-token", None)
    assert not asyncio.run(worker.run_once())
    with psycopg.connect(store.conninfo, autocommit=True) as connection:
        with connection.cursor() as cursor:
            assert acknowledge_stopped_attempt(
                cursor,
                job_id=active["id"],
                attempt_id=active["attempt_id"],
                error={"code": "interrupted", "detail": "Worker stopped."},
            )
            # A cancelled subscriber sees "cancelled" for any terminal job outcome.
            assert cursor.execute(
                "SELECT status FROM processing.jobs WHERE id=%s", (active["id"],)
            ).fetchone() == ("cancelled",)
    assert store.get(diagnostic["id"], owner)["status"] == "cancelled"
    assert not store.finish(active["id"], active["attempt_id"], None)
    assert store.claim_next_job(supported_operations=[operation]) is None
    assert asyncio.run(worker.run_once())
    result = client.get(f"/api/processing/jobs/{next_clip['jobId']}").json()
    assert result["status"] == "ready", result
    assert result["result"]["validPixels"] == 10_000


def test_jobs_diagnostic_holds_the_processing_slot_until_native_exit(
    boundary: Any,
    store: PostgresJobStore,
    scheduled_jobs_app: ScheduledJobsApp,
    scheduler_api: FastAPI,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Queue a real clip behind a diagnostic submitted through the Jobs client.

    Args:
        boundary: Processing HTTP client and native raster worker.
        store: The shared disposable PostgreSQL queue.
        scheduled_jobs_app: Jobs service using the private scheduler.
        scheduler_api: Actual private endpoint for simulating lost committed replies.
        monkeypatch: Observe native process exit at the release boundary.
    """
    client, worker, *_ = boundary
    token = "diagnostic-test-" + "a" * 40
    settings = JobsSettings(
        callers={"caller": hashlib.sha256(token.encode()).hexdigest()}
    )
    private_http = httpx2.ASGITransport(app=scheduler_api)
    lost: set[str] = set()
    children: list[asyncio.subprocess.Process] = []
    spawn = asyncio.create_subprocess_exec

    async def observe_child(*args: Any, **kwargs: Any) -> asyncio.subprocess.Process:
        """Record the OS handle at native launch.

        Args:
            args: Executable and arguments.
            kwargs: Launch settings from the production executor.

        Returns:
            The original live subprocess handle.
        """
        child = await spawn(*args, **kwargs)
        children.append(child)
        return child

    async def lose_committed_replies(request: httpx2.Request) -> httpx2.Response:
        """Drop the first successful claim and stop replies after their database commits.

        Args:
            request: Unmodified private scheduler request.

        Returns:
            Actual scheduler response when delivered.

        Raises:
            httpx2.ReadError: On the first committed claim and first confirmed stop.
        """
        response = await private_http.handle_async_request(request)
        await response.aread()
        if request.url.path.endswith("/claim") and response.json():
            action = "claim"
        elif request.method == "DELETE" and "/attempts/" in request.url.path:
            assert len(children) == 1 and children[0].returncode is not None
            action = "stop"
        else:
            return response
        if action not in lost:
            lost.add(action)
            raise httpx2.ReadError("Reply lost after commit", request=request)
        return response

    monkeypatch.setattr(asyncio, "create_subprocess_exec", observe_child)
    service = scheduled_jobs_app(
        settings, transport=httpx2.MockTransport(lose_committed_replies)
    )

    async def exercise() -> None:
        """Cancel a running diagnostic and verify the waiting clip's pixel count."""
        async with (
            service.router.lifespan_context(service),
            httpx2.AsyncClient(transport=httpx2.ASGITransport(app=service)) as http,
        ):
            jobs = JobsClient(http, token)
            receipt = await jobs.submit(
                {
                    "operation": "diagnostic.v1",
                    "inputs": {"mode": "delay", "seconds": 30},
                },
                idempotency_key="shared-slot",
            )
            identifier = receipt.jobId
            async with asyncio.timeout(10):
                while (await jobs.status(identifier)).status != "running":
                    await asyncio.sleep(0.02)
            assert store.interrupt_unfinished_jobs_on_restart() == 0
            clip = submitted(client, clip_inputs(client))
            history = client.get("/api/processing/jobs").json()["jobs"]
            assert [row["jobId"] for row in history] == [clip["jobId"]]
            assert (
                not await worker.run_once()
            ), "Processing started while the diagnostic held the only slot"
            await jobs.cancel(identifier)
            async with asyncio.timeout(10):
                while (await jobs.status(identifier)).status != "cancelled":
                    await asyncio.sleep(0.02)
            assert await worker.run_once()
            result = client.get(f"/api/processing/jobs/{clip['jobId']}").json()
            assert result["result"]["validPixels"] == 6_400
            assert lost == {"claim", "stop"} and len(children) == 1

    asyncio.run(exercise())


def test_processing_clip_holds_the_slot_before_a_jobs_diagnostic(
    boundary: Any,
    store: PostgresJobStore,
    scheduled_jobs_app: ScheduledJobsApp,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Keep an admitted diagnostic queued behind a real clip, then return its exact inline value.

    Args:
        boundary: Running Processing HTTP and native raster worker.
        store: Shared one-slot database.
        scheduled_jobs_app: Real Jobs API and restricted child executor.
        monkeypatch: Pause the clip after its child opens the attempt directory.
    """
    client, worker, _, artifacts, _ = boundary
    monkeypatch.setattr(
        "eolab_app.processing.raster_operations.clip_process_target", _paused_clip
    )
    token = "diagnostic-first-clip-" + "a" * 40
    service = scheduled_jobs_app(
        JobsSettings(callers={"test": hashlib.sha256(token.encode()).hexdigest()})
    )
    clip = submitted(client, clip_inputs(client))
    value = {"units": "ha", "values": [0, None, 2.5]}

    async def exercise() -> None:
        """Check the public queue deadline, the shared ledger and both completed values."""
        clip_task = asyncio.create_task(worker.run_once())
        try:
            async with asyncio.timeout(20):
                while not list((artifacts.root / "attempts").glob("*/checkpoint")):
                    await asyncio.sleep(0.02)
            async with (
                service.router.lifespan_context(service),
                httpx2.AsyncClient(transport=httpx2.ASGITransport(app=service)) as http,
            ):
                jobs = JobsClient(http, token)
                payload = {"operation": "diagnostic.v1", "inputs": {"value": value}}
                queued = await jobs.submit(payload, idempotency_key="after-clip")
                expiring = await jobs.submit(
                    {**payload, "queueTimeoutSeconds": 1}, idempotency_key="expires"
                )
                async with asyncio.timeout(5):
                    while (await jobs.status(expiring.jobId)).status == "queued":
                        await asyncio.sleep(0.02)
                assert (await jobs.status(expiring.jobId)).status == "expired"
                assert (await jobs.status(queued.jobId)).status == "queued"
                with psycopg.connect(store.conninfo) as reader:
                    assert reader.execute(
                        "SELECT status FROM processing.jobs WHERE id=%s",
                        (str(queued.jobId),),
                    ).fetchone() == ("queued",)
                assert not clip_task.done()
                (artifacts.root / "resume-clip").touch()
                assert await clip_task
                assert (
                    client.get(f"/api/processing/jobs/{clip['jobId']}").json()[
                        "result"
                    ]["validPixels"]
                    == 6_400
                )
                async with asyncio.timeout(10):
                    while (await jobs.status(queued.jobId)).status != "succeeded":
                        await asyncio.sleep(0.02)
                assert (await jobs.result(queued.jobId)).value == {"value": value}
                assert [
                    job["jobId"]
                    for job in client.get("/api/processing/jobs").json()["jobs"]
                ] == [clip["jobId"]]
        finally:
            clip_task.cancel()
            await asyncio.gather(clip_task, return_exceptions=True)

    asyncio.run(exercise())


def _hold_native_clip(
    checkpoint: Path,
    resume: Path,
    queue: ProcessResultWriter,
    operation: Literal["plan", "clip"],
    arguments: tuple[Any, ...],
) -> None:
    """Pause the admitted clip inside its native process until the test releases it.

    Args:
        checkpoint: File that tells the test the native clip owns the slot.
        resume: File the test creates after observing the waiting Jobs operation.
        queue: Result channel for the original native target.
        operation: Planning runs immediately, clipping waits at the checkpoint.
        arguments: Original inputs for the native plan or clip.
    """
    if operation == "clip":
        checkpoint.touch()
        while not resume.exists():
            time.sleep(0.02)
    clip_process_target(queue, operation, arguments)


@pytest.mark.parametrize("store", [ProcessingLimits(worker_count=2)], indirect=True)
def test_interactive_jobs_result_while_a_background_model_is_running(
    store: PostgresJobStore,
    model_boundary: Any,
    scheduled_jobs_app: ScheduledJobsApp,
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    """Run an interactive Jobs child alongside a retained model and finish a queued model.

    Args:
        store: Real PostgreSQL ledger configured before either executor starts.
        model_boundary: Models HTTP API and Processing raster worker.
        scheduled_jobs_app: Restricted Jobs supervisor with its production scheduler client.
        monkeypatch: Hold a native clip at a deterministic checkpoint.
        tmp_path: Private checkpoint and release files.
    """
    client, worker, _ = model_boundary
    first = submit_model(client, model_request(client, "raster-clip"))
    first_url = f"/api/processing/jobs/{first['jobId']}"
    checkpoint, resume = tmp_path / "clipping", tmp_path / "resume"
    monkeypatch.setattr(
        "eolab_app.processing.raster_operations.clip_process_target",
        partial(_hold_native_clip, checkpoint, resume),
    )
    token = "reservation-test-" + "a" * 40
    service = scheduled_jobs_app(
        JobsSettings(callers={"app": hashlib.sha256(token.encode()).hexdigest()})
    )

    async def exercise() -> None:
        """Observe the inline result before releasing the native model worker."""
        async with (
            service.router.lifespan_context(service),
            httpx2.AsyncClient(transport=httpx2.ASGITransport(app=service)) as http,
            asyncio.timeout(60),
        ):
            running = asyncio.create_task(worker.run_once())
            try:
                while not checkpoint.exists():
                    await asyncio.sleep(0.02)
                second = submit_model(
                    client,
                    model_request(
                        client,
                        "raster-clip",
                        inputs={
                            "raster": SOURCE,
                            "area": {
                                "kind": "selectedArea",
                                "selectedBounds": {**AREA, "east": 0.5},
                            },
                        },
                    ),
                )
                second_url = f"/api/processing/jobs/{second['jobId']}"
                assert (
                    store.claim_next_job(supported_operations=["model.run.v1"]) is None
                ), "The second background model took the reserved slot"
                jobs = JobsClient(
                    http,
                    token,
                    scheduler_token=SCHEDULER_TOKEN,
                    urgency=Urgency.INTERACTIVE,
                )
                result = await jobs.run(
                    {"operation": "diagnostic.v1", "inputs": {"value": "observed"}},
                    timeout_seconds=20,
                    delete_on_completion=False,
                )
                assert result.value == {"value": "observed"}
                assert client.get(first_url).json()["status"] == "running"
                assert client.get(second_url).json()["status"] == "queued"
            finally:
                resume.touch()
                await running
            assert await worker.run_once()
            for url, pixels in ((first_url, 6400), (second_url, 3200)):
                snapshot = client.get(url).json()
                assert snapshot["status"] == "ready", snapshot
                assert snapshot["result"]["validPixels"] == pixels

    asyncio.run(exercise())


@pytest.mark.parametrize(
    "operation", ["vector.field-calculation.v1", "vector.selection-extent.v1"]
)
@pytest.mark.parametrize("jobs_first", [True, False], ids=["jobs-first", "clip-first"])
def test_vector_job_shares_one_slot_with_a_processing_clip(
    boundary: Any,
    store: PostgresJobStore,
    scheduled_jobs_app: ScheduledJobsApp,
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    operation: str,
    jobs_first: bool,
) -> None:
    """Return the expected vector result and clipped pixels in either contention order.

    Args:
        boundary: Processing HTTP client, native clip worker and original GeoTIFF.
        store: Disposable PostgreSQL capacity ledger.
        scheduled_jobs_app: Jobs service with its real scheduler client and child runner.
        monkeypatch: Mount the fixture upload in the child and pause the first worker.
        tmp_path: Isolated upload volume and process checkpoints.
        operation: Installed vector operation to run against the uploaded polygons.
        jobs_first: Hold the Jobs child in its slot first, otherwise hold the clip.
    """
    client, worker, source, *_ = boundary
    assert store.limits.worker_count == 1
    uploads = VectorUploadStore(tmp_path / "uploads", max_bytes=None)
    uploads.initialize()
    checkpoint = tmp_path / "native-checkpoint"
    resume = tmp_path / "resume-native-worker"
    if not jobs_first:
        monkeypatch.setattr(
            "eolab_app.processing.raster_operations.clip_process_target",
            partial(_hold_native_clip, checkpoint, resume),
        )

    # Keep the production runner, its restricted environment and its binary I/O.
    # Only the simulated mount and the checkpoint before OS exit are test-specific.
    bootstrap = """
import sys
import time
from pathlib import Path
from eolab_app.vector import extent_operation, field_calculation_operation
from job_service.runner import main
mount, finished, resume = map(Path, sys.argv[1:])
field_calculation_operation.UPLOAD_MOUNT = mount
extent_operation.UPLOAD_MOUNT = mount
main()
finished.touch()
while not resume.exists():
    time.sleep(0.02)
"""
    spawn = asyncio.create_subprocess_exec

    async def start_child(
        program: str, *args: str, **options: Any
    ) -> asyncio.subprocess.Process:
        """Launch the native Jobs child with its temporary upload mount.

        Args:
            program: Production interpreter path.
            args: Module invocation selected by the executor.
            options: Production environment, working directory and pipe settings.

        Returns:
            Real process handle observed by the supervisor.
        """
        if args == ("-m", "job_service.runner"):
            args = (
                "-c",
                bootstrap,
                str(uploads.root),
                str(checkpoint),
                str(resume),
            )
        return await spawn(program, *args, **options)

    monkeypatch.setattr(asyncio, "create_subprocess_exec", start_child)
    token = "vector-test-" + "a" * 40
    service = scheduled_jobs_app(
        JobsSettings(callers={"app": hashlib.sha256(token.encode()).hexdigest()})
    )

    async def polygons() -> AsyncIterator[bytes]:
        """Yield three polygons whose scores double to 14, zero and missing."""
        yield json.dumps(
            {
                "type": "FeatureCollection",
                "features": [
                    {
                        "type": "Feature",
                        "properties": {"score": score},
                        "geometry": {
                            "type": "Polygon",
                            "coordinates": [[[i, 0], [i + 1, 0], [i, 1], [i, 0]]],
                        },
                    }
                    for i, score in enumerate((7.0, 0.0, None))
                ],
            }
        ).encode()

    async def exercise() -> None:
        """Verify the queued peer, both final results and the private Jobs boundary."""
        owner = "a" * 64
        slots = store.request_slots()
        try:
            upload = await uploads.create(
                owner, "Scores", polygons(), slots=slots, source_format="geojson"
            )
        finally:
            await slots.close()
        if operation == "vector.selection-extent.v1":
            inputs = {
                "selection": {
                    "uploadId": str(upload.id),
                    "layerName": upload.layer_name,
                    "filter": {
                        "rules": [{"field": "score", "operator": "eq", "value": 0}]
                    },
                },
                "uploadOwner": owner,
            }
            expected = {"error": None, "extent": {"matched": 1, "bbox": [1, 0, 2, 1]}}
        else:
            definitions = [
                CalculatedField(name="Doubled", expression="'score' * 2"),
                CalculatedField(
                    name="InverseDifference", expression="1 / ('Doubled' - 14)"
                ),
            ]
            inputs = {
                "source": {"uploadId": str(upload.id)},
                "uploadOwner": owner,
                "calculatedFields": [field.model_dump() for field in definitions],
            }
            expected = {
                "error": None,
                "result": {
                    "calculatedFields": inputs["calculatedFields"],
                    "fields": {
                        **upload.fields,
                        "Doubled": "float",
                        "InverseDifference": "float",
                    },
                    "featureCount": 3,
                    "missingCounts": {"Doubled": 1, "InverseDifference": 2},
                },
            }
        payload = {"operation": operation, "inputs": inputs}
        async with (
            service.router.lifespan_context(service),
            httpx2.AsyncClient(transport=httpx2.ASGITransport(app=service)) as http,
            asyncio.timeout(30),
        ):
            jobs = JobsClient(http, token)
            clip_task = None
            try:
                if jobs_first:
                    vector = await jobs.submit(payload, idempotency_key="vector")
                    while not checkpoint.exists():
                        await asyncio.sleep(0.02)
                    clip = submitted(client, clip_inputs(client))
                    assert (
                        not await worker.run_once()
                    ), "Clip started before the vector child exited"
                else:
                    clip = submitted(client, clip_inputs(client))
                    clip_task = asyncio.create_task(worker.run_once())
                    while not checkpoint.exists():
                        await asyncio.sleep(0.02)
                    vector = await jobs.submit(payload, idempotency_key="vector")
                    assert (await jobs.status(vector.jobId)).status == "queued"
                with psycopg.connect(store.conninfo) as reader:
                    assert reader.execute(
                        "SELECT operation, status FROM processing.jobs WHERE id=%s",
                        (str(vector.jobId),),
                    ).fetchone() == (
                        operation,
                        "running" if jobs_first else "queued",
                    )
                    assert reader.execute(
                        "SELECT count(*) FROM processing.jobs WHERE status IN ('running','cancelling')"
                    ).fetchone() == (1,)
                resume.touch()
                if clip_task is not None:
                    assert await clip_task
                while (snapshot := await jobs.status(vector.jobId)).status in (
                    "queued",
                    "running",
                ):
                    await asyncio.sleep(0.02)
                assert snapshot.status == "succeeded"
                assert (await jobs.result(vector.jobId)).value == expected
                if jobs_first:
                    assert await worker.run_once()
                ready = client.get(f"/api/processing/jobs/{clip['jobId']}").json()
                assert (
                    ready["status"] == "ready"
                    and ready["result"]["validPixels"] == 6_400
                )
                download = client.get(ready["result"]["url"])
                assert download.status_code == 200
                with (
                    MemoryFile(download.content) as data,
                    data.open() as clipped,
                    rasterio.open(source) as original,
                ):
                    # The clip window includes masked border cells around the requested area.
                    numpy.testing.assert_array_equal(
                        clipped.read(1, masked=True).compressed(),
                        original.read(1)[10:90, 10:90].ravel(),
                    )
                assert [
                    job["jobId"]
                    for job in client.get("/api/processing/jobs").json()["jobs"]
                ] == [clip["jobId"]]
            finally:
                resume.touch()
                if clip_task is not None:
                    await asyncio.gather(clip_task, return_exceptions=True)

    asyncio.run(exercise())


def test_diagnostic_result_requires_a_live_fenced_attempt(
    store: PostgresJobStore,
    scheduler_api: FastAPI,
    scheduled_jobs_app: ScheduledJobsApp,
) -> None:
    """Refuse a successful child's inline value if its lease expired before acknowledgement.

    Args:
        store: Shared disposable queue used to expire the live claim.
        scheduler_api: Private scheduler receiving the release after native exit.
        scheduled_jobs_app: Public Jobs app with its real child executor.
    """
    token = "public-diagnostic-caller-" + "b" * 40
    settings = JobsSettings(
        callers={"test": hashlib.sha256(token.encode()).hexdigest()}
    )
    private_http = httpx2.ASGITransport(app=scheduler_api)

    last_claim: httpx2.Request | None = None

    async def expire_before_release(request: httpx2.Request) -> httpx2.Response:
        """Expire the named attempt in PostgreSQL just before accepting its native result.

        Args:
            request: Jobs supervisor's authenticated private request.

        Returns:
            Response from the real shared scheduler.
        """
        nonlocal last_claim
        if request.url.path.endswith("/claim"):
            last_claim = request
        if request.method == "DELETE":
            with psycopg.connect(store.conninfo) as database:
                database.execute(
                    "UPDATE processing.jobs SET lease_until=now()-interval '1 second' "
                    "WHERE executor_scope='jobs' AND status='running'"
                )
            assert last_claim is not None
            replay = await private_http.handle_async_request(last_claim)
            await replay.aread()
            assert replay.json()["may_start"] is False
            with psycopg.connect(store.conninfo) as database:
                assert database.execute(
                    "SELECT count(*) FROM processing.jobs WHERE status='running'"
                ).fetchone() == (1,)
        return await private_http.handle_async_request(request)

    async def exercise() -> None:
        """Check the private credential boundary, public terminal state and result access."""
        async with httpx2.AsyncClient(
            transport=private_http, base_url="http://app"
        ) as api:
            denied = await api.get(
                "/_internal/jobs/executor/session",
                headers={"Authorization": f"Bearer {token}"},
            )
            assert denied.status_code == 403
        service = scheduled_jobs_app(
            settings, transport=httpx2.MockTransport(expire_before_release)
        )
        async with (
            service.router.lifespan_context(service),
            httpx2.AsyncClient(transport=httpx2.ASGITransport(app=service)) as http,
        ):
            jobs = JobsClient(http, token)
            submitted_job = await jobs.submit(
                {"operation": "diagnostic.v1", "inputs": {"value": "stale"}},
                idempotency_key="expired-at-stop",
            )
            async with asyncio.timeout(10):
                while (await jobs.status(submitted_job.jobId)).status != "failed":
                    await asyncio.sleep(0.02)
            with pytest.raises(httpx2.HTTPStatusError) as refused:
                await jobs.result(submitted_job.jobId)
            assert refused.value.response.status_code == 409
            with psycopg.connect(store.conninfo) as database:
                assert database.execute(
                    "SELECT count(*) FROM processing.jobs WHERE executor_scope='jobs'"
                ).fetchone() == (0,)

    asyncio.run(exercise())


@pytest.mark.parametrize("expires", [False, True], ids=["live", "expired"])
def test_heartbeat_checks_the_lease_after_waiting_for_its_job(
    store: PostgresJobStore, expires: bool
) -> None:
    """Check the full renewal or rejection after a competing writer releases the row.

    Args:
        store: Disposable PostgreSQL queue in which to claim an attempt.
        expires: End the lease while the heartbeat is blocked on the job.
    """
    store.submit(
        "owner", "request", PreparedJobPlan({}, {}, operation="test.v1"), "hash"
    )
    job = store.claim_next_job()
    progress = {"phase": "reading"}
    with ThreadPoolExecutor(max_workers=1) as worker:
        with psycopg.connect(store.conninfo) as blocker:
            blocker.execute(
                "SELECT id FROM processing.jobs WHERE id=%s FOR UPDATE", (job["id"],)
            )
            renewal = worker.submit(
                store.heartbeat, job["id"], job["attempt_id"], progress
            )
            deadline = time.monotonic() + 5
            while not blocker.execute(
                "SELECT EXISTS (SELECT FROM pg_locks WHERE NOT granted "
                "AND pg_backend_pid()=ANY(pg_blocking_pids(pid)))"
            ).fetchone()[0]:
                assert time.monotonic() < deadline, "Heartbeat never waited on the job"
                time.sleep(0.01)
            before_release = blocker.execute("SELECT clock_timestamp()").fetchone()[0]
            if expires:
                blocker.execute(
                    "UPDATE processing.jobs SET lease_until=%s WHERE id=%s",
                    (before_release, job["id"]),
                )
        assert renewal.result(timeout=5) is (not expires)
    with psycopg.connect(store.conninfo) as reader:
        updated, lease_until, saved = reader.execute(
            "SELECT updated_at,lease_until,progress FROM processing.jobs WHERE id=%s",
            (job["id"],),
        ).fetchone()
    if expires:
        assert (updated, lease_until, saved) == (
            job["updated_at"],
            before_release,
            job["progress"],
        )
    else:
        assert updated >= before_release
        assert lease_until == updated + timedelta(seconds=store.limits.lease_seconds)
        assert saved == progress


def test_prepared_job_keeps_its_attempt_without_disk_admission(
    store: PostgresJobStore,
) -> None:
    """Preparation keeps its running attempt until the worker publishes the result.

    Args:
        store: Disposable PostgreSQL queue with two general slots.
    """
    store.limits = replace(store.limits, worker_count=3)
    for owner in ("first", "second"):
        store.submit(
            owner, "request", PreparedJobPlan({}, {}, operation="test.v1"), "hash"
        )
    first, second = store.claim_next_job(), store.claim_next_job()
    saved = store.save_prepared_job(
        second["id"],
        second["attempt_id"],
        PreparedJobPlan({"prepared": True}, {}, operation="test.v1"),
    )
    assert saved["status"] == "running" and saved["attempt_id"] == second["attempt_id"]
    assert saved["reserved_bytes"] == 0
    assert store.finish(
        first["id"], first["attempt_id"], Artifact(80, "0" * 64, "result")
    )
    assert store.finish(
        second["id"], second["attempt_id"], Artifact(90, "1" * 64, "result")
    )


def test_release_wakes_idle_workers_before_fallback(store: PostgresJobStore) -> None:
    """A committed completion wakes an already waiting worker immediately.

    Args:
        store: Disposable PostgreSQL queue.
    """
    store.submit("one", "one", PreparedJobPlan({}, {}, operation="test.v1"), "one")
    active = store.claim_next_job()
    store.submit("two", "two", PreparedJobPlan({}, {}, operation="test.v1"), "two")

    async def scenario() -> None:
        """Register, check occupied capacity, then await a real PostgreSQL hint."""
        wakeup = PostgresJobWakeup(store.conninfo)
        try:
            await wakeup.arm()
            assert store.claim_next_job() is None
            waiter = asyncio.create_task(wakeup.wait(10))
            error = {"code": "read_failed", "detail": "The input could not be read."}
            with psycopg.connect(store.conninfo) as connection:
                with connection.cursor() as cursor:
                    assert acknowledge_stopped_attempt(
                        cursor,
                        job_id=active["id"],
                        attempt_id=active["attempt_id"],
                        error=error,
                    )
                connection.rollback()
            assert store.get(active["id"], "one")["status"] == "running"
            assert store.claim_next_job() is None
            assert await asyncio.to_thread(
                store.finish, active["id"], active["attempt_id"], None, error
            )
            assert await asyncio.wait_for(waiter, 1)
            failed = store.get(active["id"], "one")
            assert (failed["status"], failed["error"]) == ("failed", error)
            assert store.claim_next_job() is not None
        finally:
            await wakeup.close()

    with asyncio.Runner(loop_factory=asyncio.SelectorEventLoop) as runner:
        runner.run(scenario())


@pytest.mark.parametrize("batch", [False, True])
def test_two_real_native_workers_execute_and_deduplicate(
    boundary: Any, store: PostgresJobStore, batch: bool
) -> None:
    """Distinct jobs use separate native children; matching requests use one job.

    Args:
        boundary: Real HTTP service, raster source and Processing worker dependencies.
        batch: Use one batch admission or independent legacy HTTP submissions.
        store: Disposable PostgreSQL queue.
    """
    client, template, _, _, _ = boundary
    # Batch submissions need two general slots. Individual summaries can use both slots.
    store.limits = replace(store.limits, worker_count=3 if batch else 2)
    payload = request_body()
    inputs = [
        {**payload, "requestId": uuid4().hex},
        {**payload, "requestId": uuid4().hex},
        {**request_body(wholeRaster=True), "requestId": uuid4().hex},
    ]
    if batch:
        response = client.post(
            ENDPOINT + "/batch", json={"items": inputs}, headers=HEADERS
        )
        assert response.status_code == 200, response.text
        first, duplicate, second = [item["job"] for item in response.json()["items"]]
    else:
        first, duplicate, second = [
            client.post(ENDPOINT, json=item, headers=HEADERS).json() for item in inputs
        ]

    async def scenario() -> None:
        """Use two native processes and inspect simultaneous durable claims."""
        natives = [create_native_process(store.limits) for _ in range(2)]
        workers = [
            ProcessingWorker(
                template.authorizer,
                store,
                template.artifacts,
                store.limits,
                native=native,
                areas=template.areas,
            )
            for native in natives
        ]
        try:
            for native in natives:
                native.warm()
            rows = [store.claim_next_job(), store.claim_next_job()]
            assert all(rows)
            assert store.claim_next_job() is None
            assert len({native.child.process.pid for native in natives}) == 2
            artifacts = await asyncio.gather(
                *(worker._execute(row) for worker, row in zip(workers, rows))
            )
            for row, artifact in zip(rows, artifacts):
                assert artifact is not None
                assert store.finish(row["id"], row["attempt_id"], artifact)
        finally:
            await asyncio.gather(*(native.close() for native in natives))

    asyncio.run(scenario())
    results = [
        client.get("/api/processing/jobs/" + job["jobId"]).json()
        for job in (first, duplicate, second)
    ]
    assert all(job["status"] == "ready" for job in results)
    assert results[0]["result"]["rows"] == results[1]["result"]["rows"]
    with psycopg.connect(store.conninfo) as connection:
        assert connection.execute(
            "SELECT count(*) FROM processing.jobs"
        ).fetchone() == (2,)


@pytest.mark.parametrize("stop", ["cancel", "kill"])
def test_stopping_one_native_child_does_not_stop_other_jobs(
    boundary: Any, store: PostgresJobStore, monkeypatch: pytest.MonkeyPatch, stop: str
) -> None:
    """Cancellation or child death affects one attempt while its peer completes.

    Args:
        boundary: Real HTTP, source and artifact providers.
        store: Disposable PostgreSQL queue.
        monkeypatch: Substitute a real clip target with a controlled pause.
        stop: Either cancel through HTTP or terminate one native child.
    """
    import eolab_app.processing.worker as worker_module

    client, template, _, artifacts, _ = boundary
    store.limits = replace(store.limits, worker_count=3)  # Two general slots for clips.
    monkeypatch.setattr(
        "eolab_app.processing.raster_operations.clip_process_target", _paused_clip
    )
    payload = clip_inputs(client)
    jobs = [
        client.post(
            "/api/processing/raster-clips",
            json={
                **payload,
                "selectedBounds": {**payload["selectedBounds"], "west": west},
                "requestId": uuid4().hex,
            },
            headers=HEADERS,
        ).json()
        for west in (0.1, 0.2)
    ]

    async def scenario() -> None:
        """Stop one process only after both have started writing private output."""
        natives = [ReusableProcess((_paused_clip,)) for _ in range(2)]
        workers = [
            ProcessingWorker(
                template.authorizer,
                store,
                artifacts,
                store.limits,
                native=native,
                areas=template.areas,
            )
            for native in natives
        ]
        tasks = [asyncio.create_task(worker.run_once()) for worker in workers]
        try:
            async with asyncio.timeout(20):
                while len(list((artifacts.root / "attempts").glob("*/checkpoint"))) < 2:
                    await asyncio.sleep(0.02)
            if stop == "cancel":
                client.post(
                    f"/api/processing/jobs/{jobs[0]['jobId']}/cancel", headers=HEADERS
                )
            else:
                natives[0].child.process.kill()
            done, pending = await asyncio.wait(
                tasks, timeout=20, return_when=asyncio.FIRST_COMPLETED
            )
            assert len(done) == len(pending) == 1
            (artifacts.root / "resume-clip").touch()
            assert all(await asyncio.gather(*tasks))
            states = [
                client.get(f"/api/processing/jobs/{job['jobId']}").json()["status"]
                for job in jobs
            ]
            assert states.count("ready") == 1
            assert states.count("cancelled" if stop == "cancel" else "failed") == 1
            assert len(list((artifacts.root / "results").iterdir())) == 1
            assert store.claim_next_job() is None
        finally:
            for task in tasks:
                task.cancel()
            await asyncio.gather(*tasks, return_exceptions=True)
            await asyncio.gather(*(native.close() for native in natives))

    asyncio.run(scenario())


def _wait_for_worker_cancellation(
    queue: Any, operation: str, arguments: tuple[Any, ...]
) -> None:
    """Keep a native clip alive until production supervision stops its process.

    Args:
        queue: Native result writer used for preparation requests.
        operation: Clip or preparation action selected by the operation adapter.
        arguments: Native source, specification, output directory and limits.
    """
    if operation == "plan":
        from eolab_app.processing.raster_clip import clip_process_target

        clip_process_target(queue, operation, arguments)
        return
    _, _, directory, _ = arguments
    (directory / "checkpoint").write_text(str(os.getpid()))
    while True:
        time.sleep(0.01)


@pytest.mark.parametrize(
    "pending_state", ["running", "cancelled", "committed", "replaced"]
)
def test_worker_retries_stopped_attempt_after_storage_recovers(
    boundary: Any,
    store: PostgresJobStore,
    monkeypatch: pytest.MonkeyPatch,
    pending_state: str,
) -> None:
    """Recover a stopped native job without reclaiming live or superseded attempts.

    Args:
        boundary: Real HTTP, source, artifact and worker providers.
        store: Disposable PostgreSQL queue with one execution slot.
        monkeypatch: Inject only native waiting and transient storage-call failures.
        pending_state: Keep the attempt running, cancel it, lose a committed write's
            response, or replace its token before retrying the acknowledgement.
    """
    import eolab_app.processing.raster_operations as operations

    client, worker, _, artifacts, _ = boundary
    original_target = operations.clip_process_target
    monkeypatch.setattr(
        operations, "clip_process_target", _wait_for_worker_cancellation
    )
    payload = clip_inputs(client)
    jobs = []
    for west in (0.1, 0.2):
        response = client.post(
            "/api/processing/raster-clips",
            json={
                **payload,
                "selectedBounds": {**payload["selectedBounds"], "west": west},
                "requestId": uuid4().hex,
            },
            headers=HEADERS,
        )
        assert response.status_code == 202, response.text
        jobs.append(response.json())
    heartbeat, finish = store.heartbeat, store.finish
    unavailable = Event()
    allow_heartbeat_failure = Event()
    finish_calls: list[tuple[str, str]] = []

    def fail_heartbeat(identifier: str, attempt: str, progress: dict[str, Any]) -> bool:
        """Fail heartbeats after the test has observed a live native child.

        Args:
            identifier: Claimed computation ID.
            attempt: Current execution token.
            progress: Operation-owned progress snapshot.

        Returns:
            Whether the real database still permits execution.

        Raises:
            ProcessingError: While the injected storage outage is active.
            TimeoutError: If the test does not release the controlled heartbeat.
        """
        if unavailable.is_set():
            if not allow_heartbeat_failure.wait(30):
                raise TimeoutError("Test did not release the heartbeat failure")
            raise ProcessingError(
                "processing_unavailable", "Temporary storage failure", 503
            )
        return heartbeat(identifier, attempt, progress)

    def fail_finish(
        identifier: str,
        attempt: str,
        artifact: Artifact | None,
        error: dict[str, str] | None = None,
        reusable_results: dict[str, dict[str, object]] | None = None,
    ) -> bool:
        """Fail terminal writes until recovery, optionally losing a committed response.

        Args:
            identifier: Stopped computation ID.
            attempt: Exact execution token whose exit is being acknowledged.
            artifact: Completed result, or None for the stopped operation.
            error: Sanitized failure supplied by production supervision.
            reusable_results: Optional scalar results to publish atomically.

        Returns:
            The real database's fenced transition result after recovery.

        Raises:
            ProcessingError: While the injected storage outage is active.
        """
        finish_calls.append((identifier, attempt))
        if unavailable.is_set():
            if pending_state == "committed" and len(finish_calls) == 1:
                assert finish(identifier, attempt, artifact, error, reusable_results)
            raise ProcessingError(
                "processing_unavailable", "Temporary storage failure", 503
            )
        return finish(identifier, attempt, artifact, error, reusable_results)

    monkeypatch.setattr(store, "heartbeat", fail_heartbeat)
    monkeypatch.setattr(store, "finish", fail_finish)

    async def scenario() -> None:
        """Observe native exit, durable retention, repeated failure and fenced recovery."""
        task = asyncio.create_task(worker.run_once())
        try:
            async with asyncio.timeout(30):
                while not list((artifacts.root / "attempts").glob("*/checkpoint")):
                    if task.done():
                        await task
                        pytest.fail("Worker stopped before the native checkpoint")
                    await asyncio.sleep(0.02)
            checkpoint = next((artifacts.root / "attempts").glob("*/checkpoint"))
            native_pid = int(checkpoint.read_text())
            assert native_pid in {child.pid for child in active_children()}
            assert store.claim_next_job() is None
            # Hold the failing heartbeat until the live-child checks are complete.
            unavailable.set()
            # Expired leases and cleanup cannot release an executing native child.
            with psycopg.connect(store.conninfo) as connection:
                connection.execute(
                    "UPDATE processing.jobs SET lease_until=now()-interval '1 minute' "
                    "WHERE attempt_id=%s",
                    (checkpoint.parent.name,),
                )
            await worker.cleanup()
            assert checkpoint.exists()
            assert store.recover_unstarted_claim(uuid4().hex) is None
            assert native_pid in {child.pid for child in active_children()}
            assert store.claim_next_job() is None
            allow_heartbeat_failure.set()
            with pytest.raises(ProcessingError, match="Temporary storage failure"):
                await asyncio.wait_for(task, 30)
            assert native_pid not in {child.pid for child in active_children()}
            assert len(finish_calls) == 2
            identifier, attempt = finish_calls[0]
            assert finish_calls[1] == (identifier, attempt)
            assert attempt == checkpoint.parent.name
            if pending_state == "cancelled":
                response = client.post(
                    f"/api/processing/jobs/{jobs[0]['jobId']}/cancel", headers=HEADERS
                )
                assert response.json()["status"] == "cancelling"
            elif pending_state == "replaced":
                replacement_attempt = uuid4().hex
                with psycopg.connect(store.conninfo) as connection:
                    connection.execute(
                        "UPDATE processing.jobs SET attempt_id=%s WHERE id=%s",
                        (replacement_attempt, identifier),
                    )
            # More than the two immediate writes can fail without losing the retry.
            with pytest.raises(ProcessingError, match="Temporary storage failure"):
                await worker.run_once()
            assert len(finish_calls) == 3
            if pending_state in {"running", "cancelled"}:
                await worker.cleanup()
                assert checkpoint.exists()
                assert store.claim_next_job() is None
            assert (
                client.get(f"/api/processing/jobs/{jobs[1]['jobId']}").json()["status"]
                == "queued"
            )
            unavailable.clear()
            monkeypatch.setattr(operations, "clip_process_target", original_target)
            if pending_state == "replaced":
                assert not await worker.run_once()
                with psycopg.connect(store.conninfo) as connection:
                    assert connection.execute(
                        "SELECT status,attempt_id FROM processing.jobs WHERE id=%s",
                        (identifier,),
                    ).fetchone() == ("running", replacement_attempt)
                assert finish(identifier, replacement_attempt, None)
            assert await worker.run_once()
            statuses = [
                client.get(f"/api/processing/jobs/{job['jobId']}").json()["status"]
                for job in jobs
            ]
            expected = {
                "running": "interrupted",
                "cancelled": "cancelled",
                "committed": "failed",
                "replaced": "failed",
            }
            assert statuses == [expected[pending_state], "ready"]
            assert finish_calls[:4] == [(identifier, attempt)] * 4
            completed_calls = len(finish_calls)
            if pending_state == "replaced":
                # Superseded files use the existing orphan-cleanup grace period.
                os.utime(checkpoint.parent, (0, 0))
            await worker.cleanup()
            assert not checkpoint.exists()
            assert not await worker.run_once()
            assert len(finish_calls) == completed_calls
        finally:
            allow_heartbeat_failure.set()
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)

    asyncio.run(scenario())

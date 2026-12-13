"""Real API/process tests for the first standalone execution lifecycle."""

import asyncio
import hashlib
import json
import time
from collections.abc import Iterator
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any
from unittest.mock import AsyncMock, Mock
from uuid import UUID, uuid4

import httpx2
import psycopg
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from eolab_app.processing.job_store import PostgresJobStore
from eolab_app.routes.catalog_permissions import create_jobs_catalog_router
from eolab_jobs_protocol.catalog import JobCatalogAccess, encode_catalog_request
from eolab_app.rendering.artifact_preview import (
    ArtifactPreviewError,
    ArtifactPreviewService,
)
from eolab_jobs.client import JobsClient, JobSnapshot
from job_service.app import create_app
from job_service.configuration import Settings, load_settings
from job_service.executor import run_job
from scheduled_jobs_support import (
    SCHEDULER_TOKEN,
    ScheduledJobsApp,
    scheduled_jobs_app,
    scheduler_api,
)
from test_artifact_previews import LeasedFile, preview_sources, write_preview_vector
from test_processing_jobs import boundary, clip_inputs, store, submitted

BASE = "/api/jobs"
ALICE = {"Authorization": "Bearer " + "a" * 48}
BOB = {"Authorization": "Bearer " + "b" * 48}
CALLERS = {
    name: hashlib.sha256((letter * 48).encode()).hexdigest()
    for name, letter in (("alice", "a"), ("bob", "b"))
}


@pytest.fixture
def client(scheduled_jobs_app: ScheduledJobsApp) -> Iterator[TestClient]:
    """Provide an isolated running service with two authenticated callers.

    Args:
        scheduled_jobs_app: Factory using the shared PostgreSQL scheduler.

    Yields:
        Test client whose shutdown also reaps running work.
    """
    with TestClient(scheduled_jobs_app(Settings(callers=CALLERS))) as browser:
        yield browser


def submit(
    client: TestClient, key: str, mode: str = "normal", **options: object
) -> str:
    """Submit a diagnostic request and require successful admission.

    Args:
        client: Running service client.
        key: Unique idempotency identity.
        mode: Diagnostic mode.
        options: Submission overrides, including optional seconds for delay.

    Returns:
        Job identity.
    """
    inputs = {"mode": mode, "value": key}
    if mode == "delay":
        inputs["seconds"] = options.pop("seconds", 20)
    response = client.post(
        BASE,
        headers={**ALICE, "Idempotency-Key": key},
        json={"operation": "diagnostic.v1", "inputs": inputs, **options},
    )
    assert response.status_code == 202, response.text
    return response.json()["jobId"]


def wait(client: TestClient, job: str, status: str) -> dict:
    """Observe a state using bounded polling of the public API.

    Args:
        client: Running service client.
        job: Job identity.
        status: Desired state.

    Returns:
        Authoritative matching snapshot.

    Raises:
        AssertionError: If the state is not observed within ten seconds.
    """
    deadline = time.monotonic() + 10
    while time.monotonic() < deadline:
        response = client.get(f"{BASE}/{job}", headers=ALICE)
        assert response.status_code == 200, response.text
        snapshot = response.json()
        if snapshot["status"] == status:
            return snapshot
        time.sleep(0.02)
    raise AssertionError(snapshot)


@pytest.mark.parametrize(
    "tie_timestamps", [False, True], ids=["ordinary", "equal-timestamps"]
)
def test_priority_fifo_updates_and_cancelled_queue(
    client: TestClient, monkeypatch: pytest.MonkeyPatch, tie_timestamps: bool
) -> None:
    """Cancel a blocker, then execute updated priorities/FIFO with one lane.

    Args:
        client: Isolated service.
        monkeypatch: Limit the controlled clock and IDs to the two equal-priority arrivals.
        tie_timestamps: Give both requests the same time and reverse-sorted UUIDs.
    """
    blocker = submit(client, "blocker", "delay")
    wait(client, blocker, "running")
    low = submit(client, "low", priority=-10)
    with monkeypatch.context() as arrivals:
        if tie_timestamps:
            clock = Mock(wraps=datetime)
            clock.now.return_value = datetime.now(timezone.utc)
            arrivals.setattr("job_service.manager.datetime", clock)
            arrivals.setattr(
                "job_service.manager.uuid4", iter((UUID(int=2), UUID(int=1))).__next__
            )
        first = submit(client, "first", priority=5)
        second = submit(client, "second", priority=5)
    removed = submit(client, "removed", priority=1000)
    assert (
        client.patch(f"{BASE}/{low}", headers=ALICE, json={"priority": 10}).status_code
        == 200
    )
    assert (
        client.patch(
            f"{BASE}/{blocker}", headers=ALICE, json={"priority": 10}
        ).status_code
        == 409
    )
    assert client.delete(f"{BASE}/{blocker}", headers=ALICE).status_code == 409
    assert (
        client.post(f"{BASE}/{removed}/cancel", headers=ALICE).json()["status"]
        == "cancelled"
    )
    assert client.get(f"{BASE}/{removed}", headers=ALICE).json()["startedAt"] is None
    assert (
        client.post(f"{BASE}/{blocker}/cancel", headers=ALICE).json()["status"]
        == "cancelling"
    )
    cancelled = wait(client, blocker, "cancelled")
    results = [wait(client, job, "succeeded") for job in (low, first, second)]
    assert cancelled["finishedAt"] <= results[0]["startedAt"]
    assert results[0]["finishedAt"] <= results[1]["startedAt"]
    assert results[1]["finishedAt"] <= results[2]["startedAt"]
    assert (
        client.post(f"{BASE}/{second}/cancel", headers=ALICE).json()["status"]
        == "succeeded"
    )


def test_execution_timeout_exception_and_recovery(client: TestClient) -> None:
    """A timed-out or failing child never poisons the next invocation.

    Args:
        client: Isolated service.
    """
    delayed = submit(client, "deadline", "delay", executionTimeoutSeconds=1)
    timed = wait(client, delayed, "timed_out")
    assert timed["error"]["code"] == "timed_out"
    failed = submit(client, "failure", "exception")
    failure = wait(client, failed, "failed")
    assert failure["error"] == {"code": "failed", "message": "Operation failed"}
    assert "Traceback" not in str(failure)
    assert client.get(f"{BASE}/{failed}/result", headers=ALICE).status_code == 409
    normal = submit(client, "recovery")
    wait(client, normal, "succeeded")
    delay_success = submit(client, "short-delay", "delay", seconds=0.05)
    wait(client, delay_success, "succeeded")


def test_queue_expiry_and_capacity(scheduled_jobs_app: ScheduledJobsApp) -> None:
    """Bound waiting requests and expire them while another job is running.

    Args:
        scheduled_jobs_app: Factory using the shared PostgreSQL scheduler.
    """
    with TestClient(
        scheduled_jobs_app(
            Settings(callers=CALLERS, queue_capacity=1, record_capacity=4)
        )
    ) as client:
        blocker = submit(client, "blocker", "delay")
        wait(client, blocker, "running")
        pending = submit(client, "pending", queueTimeoutSeconds=1)
        full = client.post(
            BASE,
            headers={**ALICE, "Idempotency-Key": "overflow"},
            json={"operation": "diagnostic.v1", "inputs": {}},
        )
        assert full.status_code == 503 and full.headers["retry-after"] == "1"
        expired = wait(client, pending, "expired")
        assert expired["startedAt"] is None
        assert client.post(f"{BASE}/{blocker}/cancel", headers=ALICE).status_code == 200
        recovery = submit(client, "after-expiry")
        wait(client, recovery, "succeeded")


def test_owner_isolation(client: TestClient) -> None:
    """Hide one private job from every operation by a different caller.

    Args:
        client: Isolated service with two authenticated callers.
    """
    job = submit(client, "private", "delay")
    for method, suffix, body in (
        ("GET", "", None),
        ("PATCH", "", {"priority": 1}),
        ("POST", "/cancel", None),
        ("GET", "/result", None),
        ("GET", "/events", None),
        ("GET", "/artifacts/00000000-0000-4000-8000-000000000001", None),
        ("DELETE", "", None),
    ):
        response = client.request(
            method, f"{BASE}/{job}{suffix}", headers=BOB, json=body
        )
        assert response.status_code == 404, (method, suffix)
        owned = client.get(f"{BASE}/{job}", headers=ALICE)
        assert owned.status_code == 200, (method, suffix)
        snapshot = owned.json()
        assert snapshot["jobId"] == job and snapshot["priority"] == 0, (method, suffix)
        assert snapshot["status"] in {"queued", "running", "succeeded"}, (
            method,
            suffix,
        )
    assert client.get(BASE, headers=BOB).json()["jobs"] == []
    assert client.get(BASE, headers=BOB, params={"cursor": job}).status_code == 422


CATALOG_POLYGONS = {
    "collectionId": "eolab-mounted-vectors",
    "itemId": "areas",
    "assetKey": "data",
    "layerName": "regions",
    "filter": {},
}
PARCEL_INPUTS = {"selection": CATALOG_POLYGONS, "idField": "parcel"}
# A missing upload yields a terminal extent error without an external Catalog.
EXTENT_REQUEST = {
    "operation": "vector.selection-extent.v1",
    "inputs": {
        "selection": {
            "uploadId": "00000000-0000-4000-8000-000000000001",
            "layerName": "regions",
            "filter": {},
        },
        "uploadOwner": "a" * 64,
    },
}
JOB_INPUTS = {
    "diagnostic.v1": {"value": "private"},
    "vector.field-calculation.v1": {
        "source": {"collectionId": "eolab-mounted-vectors", "itemId": "areas"},
        "calculatedFields": [],
    },
    "vector.outline.v1": {"selection": CATALOG_POLYGONS},
    "vector.selection-extent.v1": EXTENT_REQUEST["inputs"],
    "vector.selection-measurement.v1": {"selection": CATALOG_POLYGONS},
    "vector.layer-statistics.v1": {
        "request": {"source": CATALOG_POLYGONS, "fields": ["area"]}
    },
    "vector.intersection.v1": {"spatialRead": "b" * 64},
    "vector.parcel-id-validation.v1": PARCEL_INPUTS,
    "vector.parcel-rows.v1": PARCEL_INPUTS,
    "vector.parcel-lookup.v1": {
        **PARCEL_INPUTS,
        "parcelId": {"type": "string", "value": "west"},
    },
}


@pytest.mark.parametrize("operation", JOB_INPUTS)
def test_shared_job_without_scheduler_cannot_run_locally(
    operation: str,
) -> None:
    """Return a retryable error without admitting a job locally when its scheduler is missing.

    Args:
        operation: Installed operation to submit without scheduler credentials.
    """
    with TestClient(create_app(Settings(callers=CALLERS))) as browser:
        response = browser.post(
            BASE,
            headers={**ALICE, "Idempotency-Key": "no-scheduler"},
            json={"operation": operation, "inputs": JOB_INPUTS[operation]},
        )
        assert response.status_code == 503 and response.headers["retry-after"] == "1"
        assert browser.get(BASE, headers=ALICE).json()["jobs"] == []


def test_all_installed_jobs_wait_for_a_processing_slot(
    boundary: Any, client: TestClient, store: PostgresJobStore, scheduler_api: FastAPI
) -> None:
    """Admit every installed operation to PostgreSQL while a clip owns the only slot.

    Args:
        boundary: Processing API and the fixture raster used for the clip.
        client: Running Jobs supervisor connected to the same scheduler.
        store: Disposable PostgreSQL queue with one worker slot.
        scheduler_api: Private service that checks the catalog inputs of each queued job.
    """
    area = {
        "collection": CATALOG_POLYGONS["collectionId"],
        "id": CATALOG_POLYGONS["itemId"],
        "properties": {},
        "assets": {"data": {}},
    }
    lookup = AsyncMock(return_value=area)
    scheduler_api.include_router(
        create_jobs_catalog_router(
            SCHEDULER_TOKEN, lookup, lambda _: AsyncMock(return_value=False)
        )
    )
    processing, *_ = boundary
    clip = submitted(processing, clip_inputs(processing))
    assert store.limits.worker_count == 1
    claim = store.claim_next_job()
    assert claim is not None and claim["id"] == clip["jobId"]
    operations = client.get(f"{BASE}/operations", headers=ALICE).json()["operations"]
    assert {op["name"] for op in operations} == JOB_INPUTS.keys()
    expected = set()
    for operation, inputs in JOB_INPUTS.items():
        request = client.build_request(
            "POST",
            BASE,
            headers={**ALICE, "Idempotency-Key": operation},
            json={"operation": operation, "inputs": inputs},
        )
        if "spatialRead" in inputs:
            request.headers["X-EOLab-Catalog"] = encode_catalog_request(
                SCHEDULER_TOKEN,
                "POST",
                BASE,
                request.content,
                JobCatalogAccess(handoff=True),
            )
        reply = client.send(request)
        assert reply.status_code == 202, reply.text
        expected.add((reply.json()["jobId"], operation, "queued"))
    assert lookup.await_count and all(
        call.args == (area["collection"], area["id"]) for call in lookup.await_args_list
    )
    with psycopg.connect(store.conninfo) as connection:
        assert (
            set(
                connection.execute(
                    "SELECT id, operation, status FROM processing.jobs WHERE executor_scope='jobs'"
                ).fetchall()
            )
            == expected
        )
    assert all(
        job["status"] == "queued"
        for job in client.get(BASE, headers=ALICE).json()["jobs"]
    )


def test_executor_refuses_an_operation_outside_its_shared_queue(
    scheduler_api: FastAPI, store: PostgresJobStore
) -> None:
    """Reject an uninstalled operation before it enters the shared queue.

    Args:
        scheduler_api: Private service configured with the deployed Jobs operations.
        store: The same PostgreSQL queue read by Processing workers.
    """
    instance, job_id = uuid4(), uuid4()
    headers = {"Authorization": f"Bearer {SCHEDULER_TOKEN}"}
    prefix = "/_internal/jobs/executor"
    api = TestClient(scheduler_api, headers=headers)
    previous = api.get(f"{prefix}/session").json()
    assert (
        api.put(f"{prefix}/session/{instance}", json={"previous": previous}).status_code
        == 204
    )
    submitted = datetime.now(timezone.utc)
    response = api.put(
        f"{prefix}/{instance}/tickets/{job_id}",
        json={
            "operation": "uninstalled.v1",
            "urgency": 1,
            "scheduling_group": "service:alice",
            "submitted_at": submitted.isoformat(),
            "expires_at": (submitted + timedelta(minutes=1)).isoformat(),
        },
    )
    assert response.status_code == 422
    with psycopg.connect(store.conninfo) as database:
        assert (
            database.execute(
                "SELECT id FROM processing.jobs WHERE id=%s", (str(job_id),)
            ).fetchone()
            is None
        )


def test_authentication_and_fail_closed(monkeypatch: pytest.MonkeyPatch) -> None:
    """Missing/unknown credentials cannot admit or observe work.

    Args:
        monkeypatch: Isolated deployment environment.
    """
    with TestClient(create_app(Settings(callers=CALLERS))) as client:
        for headers in (
            {},
            {"Authorization": "Bearer invalid"},
            {"X-Owner": "alice"},
            {"Authorization": "Basic abc"},
        ):
            response = client.get(BASE, headers=headers)
            assert response.status_code == 401
            assert response.headers["www-authenticate"] == "Bearer"
        assert not client.get(f"{BASE}/health").json()["acceptsJobs"]
    monkeypatch.delenv("JOBS_CALLERS", raising=False)
    with TestClient(create_app()) as client:
        assert not client.get(f"{BASE}/health").json()["acceptsJobs"]
        assert client.get(BASE, headers=ALICE).status_code == 503


@pytest.mark.parametrize(
    "raw",
    ["not-json", "[]", '{"owner":"short"}', json.dumps({"a": "x" * 32, "b": "x" * 32})],
)
def test_configuration_errors_hide_tokens(
    monkeypatch: pytest.MonkeyPatch, raw: str
) -> None:
    """Reject malformed credential configuration without echoing it.

    Args:
        monkeypatch: Environment isolation.
        raw: Invalid credential map.
    """
    monkeypatch.setenv("JOBS_CALLERS", raw)
    with pytest.raises(ValueError, match="Invalid JOBS_CALLERS") as error:
        load_settings()
    assert raw not in str(error.value)


def test_idempotency_pagination_deletion_and_retention(
    scheduled_jobs_app: ScheduledJobsApp,
) -> None:
    """Bound records, isolate retry keys and release capacity on delete/TTL.

    Args:
        scheduled_jobs_app: Factory using the shared PostgreSQL scheduler.
    """
    settings = Settings(
        callers=CALLERS, queue_capacity=1, record_capacity=2, retention_seconds=2
    )
    with TestClient(scheduled_jobs_app(settings)) as client:
        body = {
            "operation": "diagnostic.v1",
            "inputs": {"value": {"a": 1, "b": 2}, "mode": "normal"},
        }
        headers = {**ALICE, "Idempotency-Key": "same"}
        first = client.post(BASE, headers=headers, json=body).json()["jobId"]
        wait(client, first, "succeeded")
        reordered = {
            "inputs": {"mode": "normal", "value": {"b": 2, "a": 1}},
            "operation": "diagnostic.v1",
        }
        assert (
            client.post(BASE, headers=headers, json=reordered).json()["jobId"] == first
        )
        assert (
            client.post(BASE, headers=headers, json={**body, "priority": 1}).status_code
            == 409
        )
        second = submit(client, "second")
        wait(client, second, "succeeded")
        assert (
            client.post(
                BASE, headers={**BOB, "Idempotency-Key": "same"}, json=body
            ).status_code
            == 503
        )
        page = client.get(BASE, headers=ALICE, params={"limit": 1}).json()
        assert page["jobs"][0]["jobId"] == first
        assert (
            client.get(
                BASE, headers=ALICE, params={"cursor": page["nextCursor"]}
            ).json()["jobs"][0]["jobId"]
            == second
        )
        assert client.delete(f"{BASE}/{first}", headers=ALICE).status_code == 204
        other = client.post(BASE, headers={**BOB, "Idempotency-Key": "same"}, json=body)
        assert other.status_code == 202 and other.json()["jobId"] != first
        deadline = time.monotonic() + 5
        while (
            time.monotonic() < deadline
            and client.get(f"{BASE}/{second}", headers=ALICE).status_code != 404
        ):
            time.sleep(0.05)
        assert client.get(f"{BASE}/{second}", headers=ALICE).status_code == 404


def test_operation_input_boundary(client: TestClient) -> None:
    """Reject each malformed diagnostic request before admitting any work.

    Args:
        client: Isolated service with an empty queue.
    """
    for inputs in (
        {"mode": "unknown"},
        {"mode": "delay"},
        {"mode": "delay", "seconds": -1},
        {"mode": "normal", "seconds": 1},
        {"mode": "delay", "seconds": True},
        {"mode": "exception", "filename": "/etc/passwd"},
        {"value": "x" * 8193},
    ):
        response = client.post(
            BASE,
            headers={**ALICE, "Idempotency-Key": "invalid"},
            json={"operation": "diagnostic.v1", "inputs": inputs},
        )
        assert response.status_code == 422, inputs
        assert client.get(BASE, headers=ALICE).json()["jobs"] == [], inputs


@pytest.mark.parametrize("during_startup", [False, True])
def test_process_cancellation_reaps_before_return(
    monkeypatch: pytest.MonkeyPatch,
    during_startup: bool,
) -> None:
    """Observe actual OS process exit, not just a cancelled status flag.

    Args:
        monkeypatch: Wrap the real subprocess boundary for observing process exit.
        during_startup: Expire the deadline before process creation returns.
    """
    original = asyncio.create_subprocess_exec
    children = []

    async def capture(*args: object, **kwargs: object) -> asyncio.subprocess.Process:
        """Capture the real process handle.

        Args:
            args: Executable arguments.
            kwargs: Subprocess options.

        Returns:
            Real child process.
        """
        child = await original(*args, **kwargs)
        children.append(child)
        if during_startup:
            await asyncio.sleep(0.1)
        return child

    monkeypatch.setattr(asyncio, "create_subprocess_exec", capture)

    async def scenario() -> None:
        """Cancel an actually spawned long delay and verify it is reaped."""
        cancellation = asyncio.Event()
        task = asyncio.create_task(
            run_job(
                json.dumps(
                    {
                        "operation": "diagnostic.v1",
                        "inputs": {"mode": "delay", "seconds": 20},
                    }
                ).encode(),
                cancellation,
                0.001 if during_startup else 30,
            )
        )
        while not children:
            await asyncio.sleep(0.01)
        if not during_startup:
            cancellation.set()
        outcome = await asyncio.wait_for(task, 5)
        assert outcome.status == ("timed_out" if during_startup else "cancelled")
        assert children[0].returncode is not None

    asyncio.run(scenario())


def test_lifespan_shutdown_and_restart(scheduled_jobs_app: ScheduledJobsApp) -> None:
    """Shutdown cancels a long delay promptly; a new app has no retained state.

    Args:
        scheduled_jobs_app: Factory using the shared PostgreSQL scheduler.
    """
    start = time.monotonic()
    with TestClient(scheduled_jobs_app(Settings(callers=CALLERS))) as client:
        job = submit(client, "shutdown", "delay", seconds=30)
        wait(client, job, "running")
        submit(client, "queued-at-shutdown")
    assert time.monotonic() - start < 10
    with TestClient(scheduled_jobs_app(Settings(callers=CALLERS))) as restarted:
        assert restarted.get(f"{BASE}/{job}", headers=ALICE).status_code == 404
        assert restarted.get(BASE, headers=ALICE).json()["jobs"] == []


async def wait_for_status(
    jobs: JobsClient, job_id: UUID, *statuses: str
) -> JobSnapshot:
    """Read the caller's snapshot until a requested state is observable.

    Args:
        jobs: Authenticated public Jobs client.
        job_id: Admitted job to observe.
        statuses: States that allow the scenario to continue.

    Returns:
        First matching public snapshot.

    Raises:
        TimeoutError: If the service never reaches a requested state.
    """
    async with asyncio.timeout(15):
        while (snapshot := await jobs.status(job_id)).status not in statuses:
            await asyncio.sleep(0.02)
        return snapshot


@pytest.mark.parametrize(
    "action,committed",
    [("dispatch", True), ("priority", True), ("priority", False), ("shutdown", True)],
)
def test_unanswered_diagnostic_claim(
    scheduled_jobs_app: ScheduledJobsApp,
    scheduler_api: FastAPI,
    store: PostgresJobStore,
    action: str,
    committed: bool,
) -> None:
    """Exercise public dispatch, priority and shutdown across an uncertain claim.

    Args:
        scheduled_jobs_app: Factory for the public Jobs supervisor.
        scheduler_api: Real private scheduler for the disposable database.
        store: Shared queue used to verify capacity after shutdown.
        action: Caller or supervisor operation racing the lost reply.
        committed: Whether the original claim reached PostgreSQL.
    """
    private = httpx2.ASGITransport(app=scheduler_api)
    armed, dropped, deliver_error = asyncio.Event(), asyncio.Event(), asyncio.Event()

    async def lose_claim(request: httpx2.Request) -> httpx2.Response:
        """Delay one claim error until the caller can act on the uncertain job.

        Args:
            request: Unmodified scheduler request.

        Returns:
            The real scheduler response for other requests.

        Raises:
            httpx2.ReadError: Once, on the selected side of the database commit.
        """
        if (
            armed.is_set()
            and not dropped.is_set()
            and request.url.path.endswith("/claim")
        ):
            if committed:
                granted = await private.handle_async_request(request)
                await granted.aread()
                assert granted.json()["job_id"] == str(first.jobId)
            dropped.set()
            await deliver_error.wait()
            raise httpx2.ReadError("Lost claim reply", request=request)
        return await private.handle_async_request(request)

    first: JobSnapshot

    async def exercise() -> None:
        """Queue the contenders behind a cancellable child, then lose their claim."""
        nonlocal first
        service = scheduled_jobs_app(
            Settings(callers=CALLERS), transport=httpx2.MockTransport(lose_claim)
        )
        async with (
            service.router.lifespan_context(service),
            httpx2.AsyncClient(transport=httpx2.ASGITransport(app=service)) as http,
            asyncio.timeout(20),
        ):
            jobs = JobsClient(http, "a" * 48)
            blocker = await jobs.submit(
                {
                    "operation": "diagnostic.v1",
                    "inputs": {"mode": "delay", "seconds": 30},
                },
                idempotency_key="blocker",
            )
            await wait_for_status(jobs, blocker.jobId, "running")
            diagnostic = {
                "operation": "diagnostic.v1",
                "inputs": {"value": "first"},
                "priority": 10,
            }
            first = await jobs.submit(diagnostic, idempotency_key="first")
            other = await jobs.submit(
                (
                    EXTENT_REQUEST
                    if action == "dispatch"
                    else {**diagnostic, "priority": 0}
                ),
                idempotency_key="other",
            )
            armed.set()
            await jobs.cancel(blocker.jobId)
            await dropped.wait()
            # Resume the failing HTTP call on the next loop turn. PATCH or
            # lifespan shutdown can enter the supervisor before the reply arrives.
            asyncio.get_running_loop().call_soon(deliver_error.set)
            if action == "shutdown":
                return
            if action == "priority":
                response = await http.patch(
                    f"http://jobs:8080{BASE}/{first.jobId}",
                    headers=ALICE,
                    json={"priority": -1},
                )
                assert response.status_code == (
                    409 if committed else 200
                ), response.text
            for receipt in (first, other):
                await wait_for_status(jobs, receipt.jobId, "succeeded")
            earlier, later = (first, other) if committed else (other, first)
            before = await http.get(
                f"http://jobs:8080{BASE}/{earlier.jobId}", headers=ALICE
            )
            after = await http.get(
                f"http://jobs:8080{BASE}/{later.jobId}", headers=ALICE
            )
            # Terminal publication can await a stop receipt after the process exits.
            assert before.json()["startedAt"] < after.json()["startedAt"]

    asyncio.run(exercise())
    if action == "shutdown":
        with psycopg.connect(store.conninfo) as connection:
            assert connection.execute(
                "SELECT count(*) FROM processing.jobs WHERE status IN ('running','cancelling')"
            ).fetchone() == (0,)


@pytest.mark.parametrize("committed", [False, True], ids=["request-lost", "reply-lost"])
def test_jobs_wait_for_acknowledgement_of_native_exit(
    scheduled_jobs_app: ScheduledJobsApp,
    scheduler_api: FastAPI,
    store: PostgresJobStore,
    committed: bool,
) -> None:
    """Keep both a vector and a diagnostic queued until native exit is acknowledged.

    Args:
        scheduled_jobs_app: Factory for the public Jobs supervisor and real children.
        scheduler_api: Private scheduler that confirms or rejects the stopped lease.
        store: Disposable queue used to distinguish the two sides of the commit.
        committed: Whether PostgreSQL received the original release.
    """
    private = httpx2.ASGITransport(app=scheduler_api)
    stopped, restored = asyncio.Event(), asyncio.Event()

    async def lose_release(request: httpx2.Request) -> httpx2.Response:
        """Drop release requests or their committed replies until transport recovers.

        Args:
            request: Private scheduler call from the Jobs supervisor.

        Returns:
            The real scheduler response after transport recovers.

        Raises:
            httpx2.ReadError: While the stopped attempt's acknowledgement is unavailable.
        """
        if request.method == "DELETE" and not restored.is_set():
            if committed:
                await (await private.handle_async_request(request)).aread()
            stopped.set()
            raise httpx2.ReadError("Release unavailable", request=request)
        return await private.handle_async_request(request)

    async def exercise() -> None:
        """Let the vector expire, then restore release replies and check both diagnostics."""
        service = scheduled_jobs_app(
            Settings(callers=CALLERS), transport=httpx2.MockTransport(lose_release)
        )
        async with (
            service.router.lifespan_context(service),
            httpx2.AsyncClient(transport=httpx2.ASGITransport(app=service)) as http,
            asyncio.timeout(20),
        ):
            jobs = JobsClient(http, "a" * 48)
            diagnostic = {"operation": "diagnostic.v1", "inputs": {"value": "echo"}}
            first = await jobs.submit(diagnostic, idempotency_key="first")
            try:
                await stopped.wait()
                with psycopg.connect(store.conninfo) as connection:
                    expired = connection.execute(
                        "UPDATE processing.jobs SET lease_until=clock_timestamp() - interval '1 second' "
                        "WHERE id=%s AND status='running'",
                        (str(first.jobId),),
                    ).rowcount
                    assert expired == (0 if committed else 1)
                next_job = await jobs.submit(diagnostic, idempotency_key="next")
                vector = await jobs.submit(
                    {**EXTENT_REQUEST, "queueTimeoutSeconds": 2},
                    idempotency_key="vector",
                )
                terminal = await wait_for_status(
                    jobs, vector.jobId, "expired", "failed", "succeeded"
                )
                assert terminal.status == "expired"
                snapshot = await http.get(
                    f"http://jobs:8080{BASE}/{vector.jobId}", headers=ALICE
                )
                assert snapshot.json()["startedAt"] is None
                assert (await jobs.status(next_job.jobId)).status == "queued"
            finally:
                restored.set()
            await wait_for_status(
                jobs, first.jobId, "succeeded" if committed else "failed"
            )
            if committed:
                assert (await jobs.result(first.jobId)).value == {"value": "echo"}
            await wait_for_status(jobs, next_job.jobId, "succeeded")
            assert (await jobs.result(next_job.jobId)).value == {"value": "echo"}

    asyncio.run(exercise())


def test_vector_runs_during_diagnostic_admission(
    scheduled_jobs_app: ScheduledJobsApp,
    scheduler_api: FastAPI,
) -> None:
    """Reserve the pending key and capacity while an unrelated vector can complete.

    Args:
        scheduled_jobs_app: Factory for the public Jobs supervisor.
        scheduler_api: Private scheduler whose admission response can be withheld.
    """
    private = httpx2.ASGITransport(app=scheduler_api)
    registering, resume = asyncio.Event(), asyncio.Event()
    tickets: list[str] = []
    reject_next = asyncio.Event()

    async def delay_admission(request: httpx2.Request) -> httpx2.Response:
        """Withhold a successful admission reply while leaving other scheduler calls available.

        Args:
            request: Private scheduler call.

        Returns:
            The original response after the test releases the admission.
        """
        response = await private.handle_async_request(request)
        if (
            request.method == "PUT"
            and "/tickets/" in request.url.path
            and "/attempts/" not in request.url.path
            and json.loads(request.content)["operation"] == "diagnostic.v1"
        ):
            tickets.append(request.url.path)
            if reject_next.is_set():
                reject_next.clear()
                return httpx2.Response(503, request=request)
            registering.set()
            await resume.wait()
        return response

    async def exercise() -> None:
        """Complete the vector before unblocking the first caller and its identical retry."""
        settings = Settings(callers=CALLERS, queue_capacity=2, record_capacity=3)
        service = scheduled_jobs_app(
            settings, transport=httpx2.MockTransport(delay_admission)
        )
        async with (
            service.router.lifespan_context(service),
            httpx2.AsyncClient(
                transport=httpx2.ASGITransport(app=service), base_url="http://jobs:8080"
            ) as http,
            asyncio.timeout(20),
        ):
            jobs = JobsClient(http, "a" * 48)
            retained = await jobs.submit(EXTENT_REQUEST, idempotency_key="retained")
            await wait_for_status(jobs, retained.jobId, "succeeded")
            payload = {"operation": "diagnostic.v1", "inputs": {"value": "original"}}
            first = asyncio.create_task(jobs.submit(payload, idempotency_key="held"))
            await registering.wait()
            retry = asyncio.create_task(jobs.submit(payload, idempotency_key="held"))
            vector = asyncio.create_task(
                jobs.submit(EXTENT_REQUEST, idempotency_key="vector")
            )
            try:
                done, _ = await asyncio.wait({vector}, timeout=2)
                assert (
                    vector in done
                ), "Unrelated vector submission waited for private scheduler I/O"
                accepted = vector.result()
                await wait_for_status(jobs, accepted.jobId, "succeeded")
                listed = (await http.get(BASE, headers=ALICE)).json()["jobs"]
                assert [row["jobId"] for row in listed] == [
                    str(retained.jobId),
                    str(accepted.jobId),
                ]
                assert not first.done() and not retry.done()
                for key, status in (("held", 409), ("overflow", 503)):
                    response = await http.post(
                        BASE,
                        headers={**ALICE, "Idempotency-Key": key},
                        json=EXTENT_REQUEST,
                    )
                    assert response.status_code == status
            finally:
                resume.set()
                await asyncio.gather(first, retry, vector)
            assert len(tickets) == 1 and first.result().jobId == retry.result().jobId
            await wait_for_status(jobs, first.result().jobId, "succeeded")
            assert (await jobs.result(first.result().jobId)).value == {
                "value": "original"
            }
            await jobs.delete(retained.jobId)
            reject_next.set()
            headers = {**ALICE, "Idempotency-Key": "retry-after-error"}
            assert (
                await http.post(BASE, headers=headers, json=payload)
            ).status_code == 503
            recovered = await jobs.submit(payload, idempotency_key="retry-after-error")
            await wait_for_status(jobs, recovered.jobId, "succeeded")

    asyncio.run(exercise())


@pytest.mark.parametrize(
    "delivery", ["committed", "never-delivered", "late", "cancelled"]
)
def test_unconfirmed_admission_releases_the_next_preview(
    scheduled_jobs_app: ScheduledJobsApp,
    scheduler_api: FastAPI,
    store: PostgresJobStore,
    tmp_path: Path,
    delivery: str,
) -> None:
    """Recover a failed Jobs submission while a private GeoJSON preview needs the slot.

    Args:
        scheduled_jobs_app: Factory for Jobs over the real shared scheduler.
        scheduler_api: Private HTTP service used to control request and reply delivery.
        store: The one-worker PostgreSQL queue used by both consumers.
        tmp_path: Directory for the authorized GeoJSON file.
        delivery: Whether the admission arrives before recovery, after it, never,
            or immediately before the caller cancels the submission.
    """
    private = httpx2.ASGITransport(app=scheduler_api)
    original: httpx2.Request | None = None
    connection_restored, withdrawn = asyncio.Event(), asyncio.Event()
    committed = asyncio.Event()
    failed_withdrawal = False

    async def interrupt_admission(request: httpx2.Request) -> httpx2.Response:
        """Lose one admission outcome and interrupt its first withdrawal.

        Args:
            request: Authenticated private control-plane request.

        Returns:
            The actual scheduler reply when the connection is available.

        Raises:
            httpx2.ReadError: When the simulated connection drops.
        """
        nonlocal original, failed_withdrawal
        if (
            original is None
            and request.method == "PUT"
            and "/tickets/" in request.url.path
        ):
            original = request
            if delivery in {"committed", "cancelled"}:
                assert (await private.handle_async_request(request)).status_code == 204
                committed.set()
                if delivery == "cancelled":
                    await connection_restored.wait()
            raise httpx2.ReadError("Lost admission", request=request)
        if request.url.path.endswith("/withdraw"):
            if not failed_withdrawal or not connection_restored.is_set():
                failed_withdrawal = True
                raise httpx2.ReadError("Connection unavailable", request=request)
            response = await private.handle_async_request(request)
            assert response.status_code == 204
            withdrawn.set()
            return response
        return await private.handle_async_request(request)

    async def exercise() -> None:
        """Check the public error, first available preview, and same-key resubmission."""
        service = scheduled_jobs_app(
            Settings(callers=CALLERS),
            transport=httpx2.MockTransport(interrupt_admission),
        )
        slots = store.request_slots()
        path = write_preview_vector(tmp_path / "point.geojson")
        source = LeasedFile(
            path, path.stat().st_size, hashlib.sha256(path.read_bytes()).hexdigest()
        )
        preview = ArtifactPreviewService(
            preview_sources(
                AsyncMock(return_value=source), AsyncMock(return_value=True)
            ),
            slots,
        )
        payload = {"operation": "diagnostic.v1", "inputs": {"value": "retry"}}
        headers = {**ALICE, "Idempotency-Key": "unconfirmed"}
        try:
            async with (
                service.router.lifespan_context(service),
                httpx2.AsyncClient(
                    transport=httpx2.ASGITransport(app=service),
                    base_url="http://jobs:8080",
                ) as http,
                asyncio.timeout(20),
            ):
                async with slots.acquire("artifact.geojson-preview.v1", None):
                    pass  # The next opportunity belongs to a normal Jobs request.
                submission = asyncio.create_task(
                    http.post(BASE, headers=headers, json=payload)
                )
                if delivery == "cancelled":
                    await committed.wait()
                    submission.cancel()
                    with pytest.raises(asyncio.CancelledError):
                        await submission
                else:
                    assert (await submission).status_code == 503
                assert (await http.get(BASE, headers=ALICE)).json()["jobs"] == []
                if delivery in {"committed", "cancelled"}:
                    with pytest.raises(ArtifactPreviewError, match="busy"):
                        await preview.read("owner", "run", "point")
                connection_restored.set()
                if delivery == "late":
                    await asyncio.wait_for(withdrawn.wait(), 3)
                    assert original is not None
                    assert (
                        await private.handle_async_request(original)
                    ).status_code == 204

                deadline = time.monotonic() + 3
                while True:
                    try:
                        result = await preview.read("owner", "run", "point")
                        break
                    except ArtifactPreviewError as error:
                        if error.status != 429 or time.monotonic() >= deadline:
                            raise
                        await asyncio.sleep(0.02)
                assert result["bounds"] == [0, 2, 0, 2]
                await asyncio.wait_for(withdrawn.wait(), 3)
                jobs = JobsClient(http, "a" * 48)
                retry = await jobs.submit(payload, idempotency_key="unconfirmed")
                await wait_for_status(jobs, retry.jobId, "succeeded")
                assert (await jobs.result(retry.jobId)).value == {"value": "retry"}
                assert original is not None
                ticket_id = original.url.path.rsplit("/", 1)[1]
                assert ticket_id != str(retry.jobId)
                with psycopg.connect(store.conninfo, autocommit=True) as db:
                    db.execute(
                        "UPDATE processing.jobs SET expires_at=now() WHERE id=%s",
                        (ticket_id,),
                    )
                    await asyncio.to_thread(store.cleanup_candidates)
                    assert (
                        db.execute(
                            "SELECT id FROM processing.jobs WHERE id=%s", (ticket_id,)
                        ).fetchone()
                        is None
                    )
        finally:
            await slots.close()

    asyncio.run(exercise())

"""Client lifecycle tests against the real Jobs HTTP app and diagnostic runner."""

import asyncio
import hashlib
import json
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from typing import Any
from uuid import uuid4

import httpx2
import pytest

from eolab_jobs.client import JobsClient, JobFailed, MAX_RESPONSE_BYTES, TERMINAL
from scheduled_jobs_support import ScheduledJobsApp, scheduled_jobs_app, scheduler_api
from test_processing_jobs import store
from job_service.configuration import Settings

TOKEN = "client-test-" + "a" * 40
OTHER_TOKEN = "client-test-" + "b" * 40
PAYLOAD = {"operation": "diagnostic.v1", "inputs": {"value": "hello"}}


def test_client_rejects_invalid_requests_before_transport() -> None:
    """Invalid resource paths, keys and oversized inputs never reach HTTP."""

    async def scenario() -> None:
        """Exercise public input boundaries while keeping transport idle."""
        calls = []
        async with httpx2.AsyncClient(
            transport=httpx2.MockTransport(lambda r: calls.append(r))
        ) as http:
            jobs = JobsClient(http, TOKEN)
            for action in (jobs.status, jobs.result, jobs.cancel, jobs.delete):
                with pytest.raises(ValueError):
                    await action("../health")
            with pytest.raises(ValueError):
                await jobs.submit(PAYLOAD, idempotency_key="bad key")
            with pytest.raises(ValueError, match="Oversized"):
                await jobs.submit(
                    {"operation": "diagnostic.v1", "inputs": {"value": "x" * 65536}},
                    idempotency_key="large",
                )
            with pytest.raises(ValueError, match="finite"):
                await jobs.run(
                    PAYLOAD, timeout_seconds=float("inf"), delete_on_completion=True
                )
            assert not calls

    asyncio.run(scenario())


def test_cleanup_outage_is_bounded(
    caplog: pytest.LogCaptureFixture, monkeypatch: pytest.MonkeyPatch
) -> None:
    """An unavailable cancellation cannot hide the original client deadline.

    Args:
        caplog: Captures the safe cleanup warning.
        monkeypatch: Shortens the module's cleanup deadline for this outage test.
    """
    monkeypatch.setattr("eolab_jobs.client.CLEANUP_SECONDS", 0.05)

    async def scenario() -> None:
        """Simulate hung cleanup through HTTP and assert no cleanup survives."""
        job_id = str(uuid4())
        cleanup_exited = asyncio.Event()

        async def respond(request: httpx2.Request) -> httpx2.Response:
            """Return running state but leave cancellation unresponsive.

            Args:
                request: Outbound lifecycle request.

            Returns:
                Running snapshot for non-cancellation requests.
            """
            if request.url.path.endswith("/cancel"):
                try:
                    await asyncio.Event().wait()
                finally:
                    cleanup_exited.set()
            return httpx2.Response(200, json={"jobId": job_id, "status": "running"})

        async with httpx2.AsyncClient(transport=httpx2.MockTransport(respond)) as http:
            jobs = JobsClient(http, TOKEN)
            async with asyncio.timeout(1):
                with pytest.raises(TimeoutError):
                    await jobs.run(
                        PAYLOAD, timeout_seconds=0.05, delete_on_completion=True
                    )
            assert cleanup_exited.is_set()

    asyncio.run(scenario())
    assert "server deadlines/retention remain active" in caplog.text
    assert TOKEN not in caplog.text


def test_required_cleanup_survives_outage_and_repeated_cancellation(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Keep resources through retries beyond the cleanup deadline until native exit.

    Args:
        monkeypatch: Shorten the per-attempt deadline and retry delays for this test.
    """
    from eolab_jobs import client

    assert client.CLEANUP_SECONDS == 5
    monkeypatch.setattr(client, "CLEANUP_SECONDS", 0.05)
    monkeypatch.setattr(client, "CLEANUP_RETRY_MAX_SECONDS", 0.02)
    monkeypatch.setattr(client, "POLL_SECONDS", 0.01)

    async def scenario() -> None:
        """Interrupt an admitted run repeatedly while cancellation delivery is unavailable."""
        job_id = str(uuid4())
        admitted, retried_after_deadline = asyncio.Event(), asyncio.Event()
        first_failure: float | None = None
        restored, cancelling, exited = asyncio.Event(), asyncio.Event(), asyncio.Event()
        deleted = asyncio.Event()

        async def respond(request: httpx2.Request) -> httpx2.Response:
            """Model unavailable cancellation followed by a separately confirmed exit.

            Args:
                request: Client lifecycle request.

            Returns:
                Authoritative state or terminal deletion acknowledgement.

            Raises:
                httpx2.ConnectError: While cancellation transport is unavailable.
            """
            nonlocal first_failure
            if request.method == "POST" and request.url.path == "/api/jobs":
                admitted.set()
            elif request.url.path.endswith("/cancel"):
                if not restored.is_set():
                    now = asyncio.get_running_loop().time()
                    if first_failure is None:
                        first_failure = now
                    elif now - first_failure >= client.CLEANUP_SECONDS:
                        retried_after_deadline.set()
                    raise httpx2.ConnectError("unavailable", request=request)
                cancelling.set()
            elif request.method == "DELETE":
                assert exited.is_set()
                deleted.set()
                return httpx2.Response(204)
            status = (
                "cancelled"
                if exited.is_set()
                else "cancelling" if cancelling.is_set() else "running"
            )
            return httpx2.Response(200, json={"jobId": job_id, "status": status})

        async with httpx2.AsyncClient(transport=httpx2.MockTransport(respond)) as http:
            task = asyncio.create_task(
                JobsClient(http, TOKEN).run(
                    PAYLOAD,
                    timeout_seconds=10,
                    delete_on_completion=True,
                    require_terminal_cleanup=True,
                )
            )
            await asyncio.wait_for(admitted.wait(), 1)
            task.cancel()
            await asyncio.wait_for(retried_after_deadline.wait(), 2)
            assert not deleted.is_set()
            task.cancel()
            await asyncio.sleep(0)
            task.cancel()
            await asyncio.sleep(0)
            assert not task.done()
            restored.set()
            await asyncio.wait_for(cancelling.wait(), 3)
            task.cancel()
            await asyncio.sleep(0)
            assert not task.done()
            exited.set()
            with pytest.raises(asyncio.CancelledError):
                await asyncio.wait_for(task, 2)
            assert deleted.is_set()

    asyncio.run(scenario())


def test_required_cleanup_recovers_uncertain_admission(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Recover the same request after a lost reply without trusting later auth failures.

    Args:
        monkeypatch: Shortens retry backoff without changing terminal confirmation.
    """
    monkeypatch.setattr("eolab_jobs.client.CLEANUP_RETRY_MAX_SECONDS", 0.02)

    async def scenario() -> None:
        """Keep an uncertain submission alive until recovery permits native cancellation."""
        job_id = str(uuid4())
        lost, recovery_rejected = asyncio.Event(), asyncio.Event()
        recovery_allowed, cancelling, exited = (
            asyncio.Event(),
            asyncio.Event(),
            asyncio.Event(),
        )
        submissions: list[tuple[bytes, str]] = []

        async def respond(request: httpx2.Request) -> httpx2.Response:
            """Lose accepted admission, reject recovery temporarily, then confirm exit.

            Args:
                request: Frozen admission or lifecycle request.

            Returns:
                Recovered state, transient authorization error or terminal deletion.

            Raises:
                httpx2.ReadError: For the original accepted admission's lost reply.
            """
            if request.method == "POST" and request.url.path == "/api/jobs":
                submissions.append(
                    (request.content, request.headers["Idempotency-Key"])
                )
                if len(submissions) == 1:
                    lost.set()
                    raise httpx2.ReadError("lost admission reply", request=request)
                if not recovery_allowed.is_set():
                    recovery_rejected.set()
                    return httpx2.Response(401)
            elif request.url.path.endswith("/cancel"):
                cancelling.set()
            elif request.method == "DELETE":
                assert exited.is_set()
                return httpx2.Response(204)
            return httpx2.Response(
                200,
                json={
                    "jobId": job_id,
                    "status": "cancelled" if exited.is_set() else "running",
                },
            )

        async with httpx2.AsyncClient(transport=httpx2.MockTransport(respond)) as http:
            task = asyncio.create_task(
                JobsClient(http, TOKEN).run(
                    PAYLOAD,
                    timeout_seconds=10,
                    delete_on_completion=True,
                    require_terminal_cleanup=True,
                )
            )
            await asyncio.wait_for(lost.wait(), 1)
            await asyncio.wait_for(recovery_rejected.wait(), 1)
            assert not task.done()
            recovery_allowed.set()
            await asyncio.wait_for(cancelling.wait(), 1)
            assert not task.done()
            exited.set()
            with pytest.raises(httpx2.ReadError, match="lost admission"):
                await asyncio.wait_for(task, 2)
            assert len(submissions) >= 3
            assert len(set(submissions)) == 1

    asyncio.run(scenario())


@pytest.mark.parametrize("admitted", [False, True])
def test_required_cleanup_stops_after_rejection_or_known_absence(
    admitted: bool,
) -> None:
    """A rejected admission or absent known job cannot keep using caller resources.

    Args:
        admitted: Confirm a job first, then report its absence during cancellation.
    """

    async def scenario() -> None:
        """Confirm cleanup completes through authoritative HTTP outcomes."""
        job_id = str(uuid4())
        calls: list[str] = []

        def respond(request: httpx2.Request) -> httpx2.Response:
            """Reject admission or return a known job that has already disappeared.

            Args:
                request: Admission or lifecycle request.

            Returns:
                Rejection, running state, or authoritative missing-job response.
            """
            calls.append(request.url.path)
            if not admitted:
                return httpx2.Response(422)
            if request.url.path.endswith("/cancel"):
                return httpx2.Response(404)
            return httpx2.Response(200, json={"jobId": job_id, "status": "running"})

        async with httpx2.AsyncClient(transport=httpx2.MockTransport(respond)) as http:
            with pytest.raises(TimeoutError if admitted else httpx2.HTTPStatusError):
                await asyncio.wait_for(
                    JobsClient(http, TOKEN).run(
                        PAYLOAD,
                        timeout_seconds=0.02,
                        delete_on_completion=True,
                        require_terminal_cleanup=True,
                    ),
                    1,
                )
            assert calls[-1] == (
                f"/api/jobs/{job_id}/cancel" if admitted else "/api/jobs"
            )

    asyncio.run(scenario())


@pytest.mark.parametrize("lost_reply", [False, True])
def test_required_cleanup_accepts_explicit_capacity_rejection(lost_reply: bool) -> None:
    """An authoritative full-queue response proves no identical request is active.

    Args:
        lost_reply: Lose the first response before observing the capacity rejection.
    """

    async def scenario() -> None:
        """Return the real Jobs capacity envelope instead of an ambiguous proxy error."""
        calls = 0

        def respond(request: httpx2.Request) -> httpx2.Response:
            """Reject admission with the service's stable capacity error contract.

            Args:
                request: Original admission or identical-key recovery.

            Returns:
                Full-queue rejection before work is admitted.

            Raises:
                httpx2.ReadError: When the initial response is intentionally lost.
            """
            nonlocal calls
            calls += 1
            if lost_reply and calls == 1:
                raise httpx2.ReadError("lost admission reply", request=request)
            return httpx2.Response(
                503,
                json={"error": {"code": "capacity", "message": "Queue is full"}},
            )

        async with httpx2.AsyncClient(transport=httpx2.MockTransport(respond)) as http:
            with pytest.raises(
                httpx2.ReadError if lost_reply else httpx2.HTTPStatusError
            ):
                await asyncio.wait_for(
                    JobsClient(http, TOKEN).run(
                        PAYLOAD,
                        timeout_seconds=1,
                        delete_on_completion=True,
                        require_terminal_cleanup=True,
                    ),
                    2,
                )
            assert calls == (2 if lost_reply else 1)

    asyncio.run(scenario())


@asynccontextmanager
async def diagnostic_client(
    scheduled_jobs_app: ScheduledJobsApp,
) -> AsyncIterator[tuple[JobsClient, httpx2.AsyncClient]]:
    """Run the actual HTTP lifecycle and native executor with isolated callers.

    Args:
        scheduled_jobs_app: Factory using the shared PostgreSQL scheduler.

    Yields:
        Authenticated reusable client and its transport for public API assertions.
    """
    service = scheduled_jobs_app(
        Settings(
            callers={
                "alice": hashlib.sha256(TOKEN.encode()).hexdigest(),
                "bob": hashlib.sha256(OTHER_TOKEN.encode()).hexdigest(),
            }
        )
    )
    async with service.router.lifespan_context(service):
        async with httpx2.AsyncClient(
            transport=httpx2.ASGITransport(app=service),
            timeout=5,
        ) as http:
            yield JobsClient(http, TOKEN), http


async def retained_jobs(http: httpx2.AsyncClient) -> list[dict[str, Any]]:
    """Read caller-owned records through the public API.

    Args:
        http: Transport connected to the running service.

    Returns:
        Current retained jobs for the test caller.
    """
    response = await http.get(
        "http://jobs:8080/api/jobs", headers={"Authorization": f"Bearer {TOKEN}"}
    )
    response.raise_for_status()
    return response.json()["jobs"]


@pytest.mark.parametrize("mode", ["normal", "delay"])
@pytest.mark.parametrize("delete", [False, True])
def test_diagnostic_results_and_explicit_retention(
    mode: str, delete: bool, scheduled_jobs_app: ScheduledJobsApp
) -> None:
    """The client supports non-outline results with explicit retention policy.

    Args:
        scheduled_jobs_app: Factory using the shared PostgreSQL scheduler.
        mode: Real diagnostic operation mode.
        delete: Whether the run owns terminal deletion.
    """

    async def scenario() -> None:
        """Execute and verify retention exclusively through HTTP."""
        async with diagnostic_client(scheduled_jobs_app) as (jobs, http):
            result = await jobs.run(
                {
                    "operation": "diagnostic.v1",
                    "inputs": {
                        "mode": mode,
                        "seconds": 0.01 if mode == "delay" else 0,
                        "value": [1, 2],
                    },
                },
                timeout_seconds=10,
                delete_on_completion=delete,
            )
            assert result.value == {"value": [1, 2]}
            if delete:
                assert await retained_jobs(http) == []
            else:
                assert (await jobs.status(result.jobId)).status == "succeeded"
                assert await jobs.result(result.jobId) == result
                await jobs.delete(result.jobId)
                assert await retained_jobs(http) == []

    asyncio.run(scenario())


@pytest.mark.parametrize(
    "mode,timeout,expected", [("exception", 10, "failed"), ("delay", 1, "timed_out")]
)
def test_terminal_failures_are_not_results(
    mode: str, timeout: int, expected: str, scheduled_jobs_app: ScheduledJobsApp
) -> None:
    """Expose failed terminal snapshots and retain them when requested.

    Args:
        scheduled_jobs_app: Factory using the shared PostgreSQL scheduler.
        mode: Diagnostic failure or delay.
        timeout: Server execution budget.
        expected: Expected authoritative terminal status.
    """

    async def scenario() -> None:
        """Run real failing processes without substituting executor behavior."""
        async with diagnostic_client(scheduled_jobs_app) as (jobs, http):
            with pytest.raises(JobFailed) as failure:
                await jobs.run(
                    {
                        "operation": "diagnostic.v1",
                        "inputs": {
                            "mode": mode,
                            "seconds": 5 if mode == "delay" else 0,
                        },
                        "executionTimeoutSeconds": timeout,
                    },
                    timeout_seconds=10,
                    delete_on_completion=False,
                )
            assert failure.value.snapshot.status == expected
            assert (await jobs.status(failure.value.snapshot.jobId)).status == expected
            await jobs.delete(failure.value.snapshot.jobId)
            assert await retained_jobs(http) == []

    asyncio.run(scenario())


def test_low_level_ownership_idempotency_and_cancellation(
    scheduled_jobs_app: ScheduledJobsApp,
) -> None:
    """Detached submissions retain ownership, retry identity and explicit cleanup.

    Args:
        scheduled_jobs_app: Factory using the shared PostgreSQL scheduler.
    """

    async def scenario() -> None:
        """Verify each public client method against the real service boundary."""
        async with diagnostic_client(scheduled_jobs_app) as (alice, http):
            bob = JobsClient(http, OTHER_TOKEN)
            payload = {
                "operation": "diagnostic.v1",
                "inputs": {"mode": "delay", "seconds": 5},
            }
            first = await alice.submit(payload, idempotency_key="stable")
            assert (
                await alice.submit(payload, idempotency_key="stable")
            ).jobId == first.jobId
            for action in (bob.status, bob.result, bob.cancel, bob.delete):
                with pytest.raises(httpx2.HTTPStatusError) as failure:
                    await action(first.jobId)
                assert failure.value.response.status_code == 404
            with pytest.raises(httpx2.HTTPStatusError) as conflict:
                await alice.submit(PAYLOAD, idempotency_key="stable")
            assert conflict.value.response.status_code == 409
            snapshot = await alice.cancel(first.jobId)
            async with asyncio.timeout(5):
                while snapshot.status not in TERMINAL:
                    await asyncio.sleep(0.02)
                    snapshot = await alice.status(first.jobId)
            assert snapshot.status == "cancelled"
            await alice.delete(first.jobId)
            assert await retained_jobs(http) == []

    asyncio.run(scenario())


@pytest.mark.parametrize("cancel", [False, True])
def test_abandoned_runs_cancel_and_delete(
    cancel: bool, scheduled_jobs_app: ScheduledJobsApp
) -> None:
    """Caller cancellation without a deadline and client timeout settle admitted work.

    Args:
        cancel: Explicit task cancellation instead of client timeout.
    """

    async def scenario() -> None:
        """Wait for public admission before abandoning the real job."""
        async with diagnostic_client(scheduled_jobs_app) as (jobs, http):
            task = asyncio.create_task(
                jobs.run(
                    {
                        "operation": "diagnostic.v1",
                        "inputs": {"mode": "delay", "seconds": 5},
                    },
                    timeout_seconds=None if cancel else 0.3,
                    delete_on_completion=True,
                )
            )
            async with asyncio.timeout(5):
                while not await retained_jobs(http):
                    await asyncio.sleep(0.01)
            if cancel:
                task.cancel()
            with pytest.raises(asyncio.CancelledError if cancel else TimeoutError):
                await task
            assert await retained_jobs(http) == []

    asyncio.run(scenario())


@pytest.mark.parametrize("disconnect", [False, True])
def test_uncertain_submission_recovery_uses_frozen_inputs(
    disconnect: bool, scheduled_jobs_app: ScheduledJobsApp
) -> None:
    """A lost or delayed admission response cannot orphan the real accepted job.

    Args:
        scheduled_jobs_app: Factory using the shared PostgreSQL scheduler.
        disconnect: Cancel while admission response is delayed; otherwise lose it.
    """

    async def scenario() -> None:
        """Inject only a transport fault, preserving actual service admission."""
        async with diagnostic_client(scheduled_jobs_app) as (_, http):
            accepted, release = asyncio.Event(), asyncio.Event()
            submissions = []

            async def forward(request: httpx2.Request) -> httpx2.Response:
                """Forward real HTTP requests, interrupting just the first reply.

                Args:
                    request: Client request, including frozen body and retry key.

                Returns:
                    Real server response after the transport fault.

                Raises:
                    httpx2.ReadError: To simulate a lost successful admission reply.
                """
                response = await http.send(request)
                await response.aread()
                if request.method == "POST" and request.url.path == "/api/jobs":
                    submissions.append(
                        (request.content, request.headers["Idempotency-Key"])
                    )
                    if len(submissions) == 1:
                        accepted.set()
                        await release.wait()
                        if not disconnect:
                            raise httpx2.ReadError(
                                "lost admission reply", request=request
                            )
                return response

            async with httpx2.AsyncClient(
                transport=httpx2.MockTransport(forward)
            ) as faulty:
                jobs = JobsClient(faulty, TOKEN)
                payload = {
                    "operation": "diagnostic.v1",
                    "inputs": {"mode": "delay", "seconds": 5, "value": "original"},
                }
                task = asyncio.create_task(
                    jobs.run(payload, timeout_seconds=10, delete_on_completion=True)
                )
                await asyncio.wait_for(accepted.wait(), 5)
                payload["inputs"]["value"] = "mutated"
                if disconnect:
                    task.cancel()
                release.set()
                with pytest.raises(
                    asyncio.CancelledError if disconnect else httpx2.ReadError
                ):
                    await task
            assert len(submissions) == (1 if disconnect else 2)
            assert len(set(submissions)) == 1
            assert json.loads(submissions[0][0])["inputs"]["value"] == "original"
            assert await retained_jobs(http) == []

    asyncio.run(scenario())


@pytest.mark.parametrize(
    "body",
    [
        b"[]",
        b"broken",
        b"{}",
        b'{"jobId":null,"status":"running"}',
        b"x" * (MAX_RESPONSE_BYTES + 1),
    ],
    ids=["array", "invalid-json", "missing-fields", "invalid-id", "oversized"],
)
def test_malformed_and_oversized_responses(body: bytes) -> None:
    """Reject invalid service replies at the reusable transport/schema boundary.

    Args:
        body: Malformed or oversized wire response.
    """

    async def scenario() -> None:
        """Validate without involving operation-specific code."""
        async with httpx2.AsyncClient(
            transport=httpx2.MockTransport(lambda _: httpx2.Response(200, content=body))
        ) as http:
            with pytest.raises(ValueError):
                await JobsClient(http, TOKEN).status(uuid4())

    asyncio.run(scenario())


def test_mismatched_identity_and_redirects() -> None:
    """Never accept another job's output or send credentials through a redirect."""

    async def scenario() -> None:
        """Exercise all resource-returning methods and a redirecting endpoint."""
        calls = []

        def respond(request: httpx2.Request) -> httpx2.Response:
            """Return mismatched identities or attempt an external redirect.

            Args:
                request: Outbound request.

            Returns:
                Deliberately invalid service reply.
            """
            calls.append(request)
            if request.method == "DELETE":
                return httpx2.Response(
                    307, headers={"Location": "http://other.invalid/"}
                )
            return httpx2.Response(
                200, json={"jobId": str(uuid4()), "status": "succeeded", "value": 1}
            )

        async with httpx2.AsyncClient(
            transport=httpx2.MockTransport(respond), follow_redirects=True
        ) as http:
            jobs = JobsClient(http, TOKEN)
            for action in (jobs.status, jobs.result, jobs.cancel):
                with pytest.raises(ValueError, match="Mismatched"):
                    await action(uuid4())
            with pytest.raises(httpx2.HTTPStatusError):
                await jobs.delete(uuid4())
        assert len(calls) == 4
        assert all(r.url.host == "jobs" for r in calls)

    asyncio.run(scenario())

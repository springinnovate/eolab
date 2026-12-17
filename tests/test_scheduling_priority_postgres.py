"""Exercise shared Jobs and Processing start decisions against PostgreSQL."""

import asyncio
from dataclasses import replace
from datetime import datetime, timedelta, timezone
import hashlib
import json
from typing import Any
from uuid import uuid4

from fastapi import FastAPI
from fastapi.testclient import TestClient
import httpx2
import psycopg
import pytest

from eolab_app.processing.job_store import PostgresJobStore
from eolab_app.processing.models import PreparedJobPlan, ProcessingLimits
from eolab_app.routes.browser_identity import (
    BrowserSchedulingMiddleware,
    COOKIE as BROWSER_COOKIE,
)
from eolab_jobs.client import JobsClient
from eolab_jobs.scheduling import Urgency, sign_scheduling_context
from job_service.configuration import Settings
from scheduled_jobs_support import (
    SCHEDULER_TOKEN,
    ScheduledJobsApp,
    scheduled_jobs_app,
    scheduler_api,
)
from test_processing_calculations import ENDPOINT, request_body
from test_processing_jobs import HEADERS, boundary, clip_inputs, store, submitted


@pytest.fixture
def executor(scheduler_api: FastAPI) -> TestClient:
    """Activate a Jobs supervisor whose claim requests the test controls.

    Args:
        scheduler_api: Private API serving the disposable queue.

    Returns:
        Authenticated client with URLs relative to the active instance.
    """
    api = TestClient(
        scheduler_api,
        base_url="http://scheduler/_internal/jobs/executor/",
        headers={"Authorization": f"Bearer {SCHEDULER_TOKEN}"},
    )
    instance = uuid4()
    api.put(
        f"session/{instance}", json={"previous": api.get("session").json()}
    ).raise_for_status()
    api.base_url = f"http://scheduler/_internal/jobs/executor/{instance}/"
    return api


def admit_ticket(executor: TestClient, urgency: Urgency) -> str:
    """Register a diagnostic with a real expiry and return its private ticket ID.

    Args:
        executor: Activated Jobs executor client.
        urgency: Trusted class to submit.

    Returns:
        UUID used in the next eligible offer.
    """
    now = datetime.now(timezone.utc)
    ticket = str(uuid4())
    executor.put(
        f"tickets/{ticket}",
        json={
            "operation": "diagnostic.v1",
            "submitted_at": now.isoformat(),
            "expires_at": (now + timedelta(minutes=1)).isoformat(),
            "urgency": int(urgency),
            "scheduling_group": "service:example",
        },
    ).raise_for_status()
    return ticket


@pytest.mark.parametrize(
    "jobs_first", [True, False], ids=["jobs-wins", "processing-wins"]
)
def test_next_slot_ignores_which_executor_polls_first(
    store: PostgresJobStore, boundary: Any, executor: TestClient, jobs_first: bool
) -> None:
    """Offer the lower-class worker first and require the other request to take the slot.

    Args:
        store: Real one-slot Processing store.
        boundary: Processing HTTP client with its mounted raster.
        executor: Deployed private ticket and claim API backed by the same store.
        jobs_first: Compete an interactive Jobs ticket against a clip, or a normal
            ticket against a single interactive raster summary.
    """
    assert store.limits.worker_count == 1
    processing = boundary[0]
    if jobs_first:
        calculation = submitted(processing, clip_inputs(processing))
    ticket = admit_ticket(
        executor, Urgency.INTERACTIVE if jobs_first else Urgency.NORMAL
    )
    if not jobs_first:
        response = processing.post(
            ENDPOINT,
            headers=HEADERS,
            json={**request_body(wholeRaster=True), "requestId": uuid4().hex},
        )
        response.raise_for_status()
        calculation = response.json()
    attempt = str(uuid4())
    offer = {"sequence": 1, "attempt": attempt, "ticket_order": [ticket]}
    if jobs_first:
        assert (
            store.claim_next_job() is None
        ), "Processing took the slot ahead of interactive Jobs work"
        assert executor.post("claim", json=offer).json()["job_id"] == ticket
        assert store.claim_next_job() is None
        assert executor.delete(f"tickets/{ticket}/attempts/{attempt}").json()
        assert store.claim_next_job()["id"] == calculation["jobId"]
    else:
        assert (
            executor.post("claim", json=offer).json() is None
        ), "Jobs took the slot ahead of an interactive summary"
        result = store.claim_next_job()
        assert result["id"] == calculation["jobId"]
        assert store.finish(result["id"], result["attempt_id"], None)
        assert (
            executor.post(
                "claim", json={**offer, "sequence": 2, "attempt": str(uuid4())}
            ).json()["job_id"]
            == ticket
        )


@pytest.mark.parametrize(
    "jobs_poll_first", [False, True], ids=["processing-first", "jobs-first"]
)
def test_prioritized_diagnostic_uses_its_callers_turn_before_clip(
    store: PostgresJobStore,
    boundary: Any,
    scheduler_api: FastAPI,
    scheduled_jobs_app: ScheduledJobsApp,
    jobs_poll_first: bool,
) -> None:
    """Start a later high-priority echo on its caller's earlier turn before its deadline.

    Args:
        store: One-slot PostgreSQL queue.
        boundary: Public Processing client, real clip worker and mounted raster.
        scheduler_api: Private HTTP scheduler backed by the same queue.
        scheduled_jobs_app: Public Jobs service with its restricted native executor.
        jobs_poll_first: Whether Jobs or Processing makes the first claim after release.
    """
    processing, worker, *_ = boundary
    token = "a" * 48
    transport = httpx2.ASGITransport(app=scheduler_api)
    both_offered = asyncio.Event()

    async def observe_offer(request: httpx2.Request) -> httpx2.Response:
        """Forward the request and signal when the scheduler has seen both tickets.

        Args:
            request: Unmodified private supervisor request.

        Returns:
            The real scheduler response.
        """
        response = await transport.handle_async_request(request)
        if (
            request.url.path.endswith("/claim")
            and len(json.loads(request.content)["ticket_order"]) == 2
        ):
            both_offered.set()
        return response

    jobs_app = scheduled_jobs_app(
        Settings(callers={"app": hashlib.sha256(token.encode()).hexdigest()}),
        transport=httpx2.MockTransport(observe_offer),
    )
    store.submit("incumbent", "hold", PreparedJobPlan({}, {}, "hold.v1"), "hold")
    held = store.claim_next_job()

    async def exercise() -> None:
        """Release a fully queued backlog and verify both echoes and the raster result."""
        async with (
            jobs_app.router.lifespan_context(jobs_app),
            httpx2.AsyncClient(transport=httpx2.ASGITransport(app=jobs_app)) as http,
            asyncio.timeout(90),
        ):
            jobs = JobsClient(http, token)
            low = await jobs.submit(
                {
                    "operation": "diagnostic.v1",
                    "inputs": {"value": "low"},
                    "priority": -5,
                    "queueTimeoutSeconds": 20,
                },
                idempotency_key="low",
            )
            clip = submitted(processing, clip_inputs(processing))
            high = await jobs.submit(
                {
                    "operation": "diagnostic.v1",
                    "inputs": {"value": "high"},
                    "priority": 5,
                    "queueTimeoutSeconds": 1,
                },
                idempotency_key="high",
            )
            # An earlier in-flight offer may contain only the low-priority ticket.
            await both_offered.wait()
            both_offered.clear()
            assert store.finish(held["id"], held["attempt_id"], None)
            if jobs_poll_first:
                await both_offered.wait()
            else:
                assert store.claim_next_job() is None
            while not await worker.run_once():
                await asyncio.sleep(0.02)
            for receipt, value in ((high, "high"), (low, "low")):
                while (snapshot := await jobs.status(receipt.jobId)).status in (
                    "queued",
                    "running",
                ):
                    await asyncio.sleep(0.02)
                assert snapshot.status == "succeeded", snapshot
                assert (await jobs.result(receipt.jobId)).value == {"value": value}
            history = await http.get(
                "http://jobs:8080/api/jobs",
                headers={"Authorization": f"Bearer {token}"},
            )
            history.raise_for_status()
            started = sorted(history.json()["jobs"], key=lambda row: row["startedAt"])
            assert [row["jobId"] for row in started] == [
                str(high.jobId),
                str(low.jobId),
            ]
            result = processing.get(f"/api/processing/jobs/{clip['jobId']}").json()
            assert (
                result["status"] == "ready" and result["result"]["validPixels"] == 6400
            )

    asyncio.run(exercise())


def test_unavailable_peer_cannot_strand_the_slot(
    store: PostgresJobStore, executor: TestClient
) -> None:
    """Let Processing run after an idle Jobs executor misses a bounded handoff.

    Args:
        store: Real single-slot database.
        executor: Private ticket endpoint. This supervisor never polls for a claim.
    """
    ticket = admit_ticket(executor, Urgency.INTERACTIVE)
    normal = store.submit(
        "local", "normal", PreparedJobPlan({}, {}, "normal.v1"), "normal"
    )
    assert store.claim_next_job() is None
    with psycopg.connect(store.conninfo, autocommit=True) as db:
        deadline = db.execute(
            "SELECT handoff_until FROM processing.scheduling_state"
        ).fetchone()[0]
        assert deadline is not None
        assert store.claim_next_job() is None
        assert db.execute(
            "SELECT handoff_until FROM processing.scheduling_state"
        ).fetchone() == (deadline,)
        # Withdraw the only waiting contender. Its old handoff cannot expire a
        # later request's opportunity before the preferred worker can respond.
        db.execute(
            "UPDATE processing.scheduling_state SET handoff_until=clock_timestamp()-interval '1 day'"
        )
        store.cancel(normal["id"], "local")
        normal = store.submit(
            "local", "new", PreparedJobPlan({}, {}, "normal.v1"), "new"
        )
        assert store.claim_next_job() is None
        db.execute(
            "UPDATE processing.scheduling_state SET handoff_until=clock_timestamp()-interval '1 millisecond'"
        )
        assert store.claim_next_job()["id"] == normal["job_id"]
        assert db.execute(
            "SELECT status FROM processing.jobs WHERE id=%s", (ticket,)
        ).fetchone() == ("queued",)


def test_weighted_turns_continue_across_two_full_cycles(
    store: PostgresJobStore,
) -> None:
    """Give background its promised starts while every class still has a backlog.

    Args:
        store: Disposable single-slot database.
    """
    expected = [
        Urgency.INTERACTIVE,
        Urgency.NORMAL,
        Urgency.INTERACTIVE,
        Urgency.BACKGROUND,
        Urgency.INTERACTIVE,
        Urgency.NORMAL,
        Urgency.INTERACTIVE,
    ] * 2
    tickets = {}
    for urgency, count in (
        (Urgency.BACKGROUND, 3),
        (Urgency.NORMAL, 5),
        (Urgency.INTERACTIVE, 9),
    ):
        for index in range(count):
            key = f"{urgency}-{index}"
            row = store.submit(
                "owner", key, PreparedJobPlan({}, {}, "test.v1", urgency=urgency), key
            )
            tickets[row["job_id"]] = (urgency, index)
    served = {urgency: 0 for urgency in Urgency}
    for urgency in expected:
        started = store.claim_next_job()
        assert tickets[started["id"]] == (urgency, served[urgency])
        assert store.claim_next_job() is None
        assert store.finish(started["id"], started["attempt_id"], None)
        served[urgency] += 1
    assert len(tickets) - sum(served.values()) == 3


@pytest.mark.parametrize("cancel", [False, True], ids=["joined", "withdrawn"])
def test_active_subscriber_sets_shared_work_urgency(
    store: PostgresJobStore, cancel: bool
) -> None:
    """Run shared work once at its highest active urgency and withdraw a cancelled promotion.

    Args:
        store: Real scheduler database.
        cancel: Withdraw the interactive subscriber before the next start.
    """
    shared = PreparedJobPlan(
        {}, {}, "shared.v1", work_key="same", urgency=Urgency.BACKGROUND
    )
    first = store.submit("background-user", "one", shared, "one")
    normal = store.submit(
        "normal-user", "two", PreparedJobPlan({}, {}, "normal.v1"), "two"
    )
    joined = store.submit(
        "interactive-user", "join", replace(shared, urgency=Urgency.INTERACTIVE), "join"
    )
    assert joined["job_id"] == first["job_id"]
    if cancel:
        store.cancel(joined["id"], "interactive-user")
    assert store.claim_next_job()["id"] == (normal if cancel else first)["job_id"]


@pytest.mark.parametrize(
    "store", [ProcessingLimits(worker_count=n) for n in (2, 3)], indirect=True
)
def test_reserved_slot_counts_running_and_cancelling_attempts_at_their_start_class(
    store: PostgresJobStore, executor: TestClient
) -> None:
    """Keep a general slot occupied across subscription changes and native cancellation.

    Args:
        store: Shared queue with two or three worker slots.
        executor: Authenticated Jobs lane offering a normal request.
    """
    background = PreparedJobPlan(
        {}, {}, "long.v1", work_key="shared", urgency=Urgency.BACKGROUND
    )
    first = store.submit("first", "long", background, "long")
    running = store.claim_next_job()
    for index in range(store.limits.worker_count - 2):
        row = store.submit(
            "normal", str(index), PreparedJobPlan({}, {}, "normal.v1"), str(index)
        )
        assert store.claim_next_job()["id"] == row["job_id"]
    ticket = admit_ticket(executor, Urgency.NORMAL)

    def offer(sequence: int) -> dict[str, Any] | None:
        """Offer the waiting Jobs ticket and return any committed grant.

        Args:
            sequence: Next request number for this executor session.

        Returns:
            The private grant, or None while all general slots are occupied.
        """
        response = executor.post(
            "claim",
            json={
                "sequence": sequence,
                "attempt": str(uuid4()),
                "ticket_order": [ticket],
            },
        )
        response.raise_for_status()
        return response.json()

    late = store.submit(
        "late", "urgent", replace(background, urgency=Urgency.INTERACTIVE), "urgent"
    )
    assert late["job_id"] == running["id"] == first["job_id"]
    assert (
        offer(1) is None
    ), "An interactive subscriber joining a running job freed general capacity"
    store.cancel(late["id"], "late")
    assert store.cancel(first["id"], "first")["status"] == "cancelling"
    assert offer(2) is None, "A cancelling native job released its general slot early"
    snapshot = store.read_queue_activity()
    assert snapshot.interactiveOnly and snapshot.capacity == store.limits.worker_count
    assert snapshot.running == snapshot.processing.running == snapshot.capacity - 1
    assert snapshot.cancelling == snapshot.processing.cancelling == 1
    assert snapshot.queued == 1 and snapshot.processing.queued == 0
    high = store.submit(
        "viewer",
        "visible",
        PreparedJobPlan({}, {}, "visible.v1", urgency=Urgency.INTERACTIVE),
        "visible",
    )
    with psycopg.connect(store.conninfo) as db:
        next_turn_query = "SELECT next_opportunity FROM processing.scheduling_state"
        owed_turn = db.execute(next_turn_query).fetchone()
        assert store.claim_next_job()["id"] == high["job_id"]
        assert db.execute(next_turn_query).fetchone() == owed_turn
    assert offer(3) is None
    assert not store.read_queue_activity().interactiveOnly
    assert store.finish(running["id"], running["attempt_id"], None)
    assert offer(4)["job_id"] == ticket
    mixed = store.read_queue_activity()
    assert mixed.running == mixed.processing.running + 1
    assert mixed.queued == 0 and mixed.oldestQueuedSeconds is None


@pytest.mark.parametrize("store", [ProcessingLimits(worker_count=2)], indirect=True)
def test_interactive_first_leaves_general_capacity_for_background(
    store: PostgresJobStore, executor: TestClient
) -> None:
    """Let background Processing start alongside an already running interactive Jobs claim.

    Args:
        store: Two shared worker slots.
        executor: Jobs lane that claims an interactive ticket first.
    """
    ticket = admit_ticket(executor, Urgency.INTERACTIVE)
    grant = executor.post(
        "claim", json={"sequence": 1, "attempt": str(uuid4()), "ticket_order": [ticket]}
    )
    assert grant.json()["job_id"] == ticket
    assert not store.read_queue_activity().interactiveOnly
    plan = PreparedJobPlan({}, {}, "background.v1", urgency=Urgency.BACKGROUND)
    waiting = [store.submit("owner", str(i), plan, str(i)) for i in range(2)]
    first = store.claim_next_job()
    assert first["id"] == waiting[0]["job_id"]
    assert store.claim_next_job() is None
    assert store.finish(first["id"], first["attempt_id"], None)
    assert store.claim_next_job()["id"] == waiting[1]["job_id"]


def test_browser_turns_and_background_progress_with_real_workers(
    store: PostgresJobStore, boundary: Any, scheduled_jobs_app: ScheduledJobsApp
) -> None:
    """Start a background native child amid interactive submissions and finish a real clip.

    Args:
        store: One-slot PostgreSQL scheduler.
        boundary: Real Processing HTTP router, raster and clip worker.
        scheduled_jobs_app: Restricted Jobs supervisor with its production scheduler client.
    """
    processing, worker, _, _, app = boundary
    clip_request = {**clip_inputs(processing), "requestId": uuid4().hex}
    token = "a" * 48
    jobs_app = scheduled_jobs_app(
        Settings(callers={"app": hashlib.sha256(token.encode()).hexdigest()})
    )
    blocker = store.submit("system", "hold", PreparedJobPlan({}, {}, "hold.v1"), "hold")
    held = store.claim_next_job()
    assert held["id"] == blocker["job_id"]

    async def exercise() -> None:
        """Submit via two browser sessions sharing one application bearer and observe native starts."""
        async with (
            jobs_app.router.lifespan_context(jobs_app),
            httpx2.AsyncClient(transport=httpx2.ASGITransport(app=jobs_app)) as http,
            httpx2.AsyncClient(
                transport=httpx2.ASGITransport(app=BrowserSchedulingMiddleware(app)),
                base_url="https://testserver",
            ) as alice,
            httpx2.AsyncClient(
                transport=httpx2.ASGITransport(app=BrowserSchedulingMiddleware(app)),
                base_url="https://testserver",
            ) as bob,
            asyncio.timeout(90),
        ):
            adapters = {
                kind.name: JobsClient(
                    http, token, scheduler_token=SCHEDULER_TOKEN, urgency=kind
                )
                for kind in Urgency
            }

            @app.post("/api/test-jobs/{kind}/{key}")
            async def submit_diagnostic(kind: str, key: str) -> str:
                """Submit an echo using the fixture feature's trusted class.

                Args:
                    kind: Fixture adapter to exercise.
                    key: Idempotency key and expected echo value.

                Returns:
                    Public Jobs receipt ID.
                """
                job = await adapters[kind].submit(
                    {"operation": "diagnostic.v1", "inputs": {"value": key}},
                    idempotency_key=key,
                )
                return str(job.jobId)

            clip = await alice.post(
                "/api/processing/raster-clips", json=clip_request, headers=HEADERS
            )
            clip.raise_for_status()
            clip_id = clip.json()["jobId"]
            ids = {}
            # Alice arrives first and has more waiting work. Bob must get the next
            # interactive turn before Alice receives her second one.
            for client, kind, key in (
                (alice, "INTERACTIVE", "a1"),
                (alice, "INTERACTIVE", "a2"),
                (alice, "INTERACTIVE", "a3"),
                (bob, "INTERACTIVE", "b1"),
                (alice, "BACKGROUND", "background"),
            ):
                receipt = await client.post(f"/api/test-jobs/{kind}/{key}")
                receipt.raise_for_status()
                ids[key] = receipt.json()
            group = (
                "browser:"
                + hashlib.sha256(alice.cookies[BROWSER_COOKIE].encode()).hexdigest()
            )
            with psycopg.connect(store.conninfo) as db:
                rows = dict(
                    db.execute(
                        "SELECT job_id,scheduling_group FROM processing.job_subscribers"
                    )
                )
                assert rows[clip_id] == rows[ids["a1"]] == group
                assert rows[ids["b1"]] != group
            assert (await bob.get(f"/api/processing/jobs/{clip_id}")).status_code == 404
            for proof in (
                f"0.{group}.forged",
                sign_scheduling_context(
                    SCHEDULER_TOKEN, "other-key", Urgency.INTERACTIVE, group
                ),
            ):
                forged = await http.post(
                    "http://jobs:8080/api/jobs",
                    headers={
                        "Authorization": f"Bearer {token}",
                        "Idempotency-Key": "forged",
                        "X-EOLab-Scheduling": proof,
                    },
                    json={"operation": "diagnostic.v1", "inputs": {}},
                )
                assert forged.status_code == 403
            assert store.finish(held["id"], held["attempt_id"], None)
            while not await worker.run_once():
                await asyncio.sleep(0.02)
            result = (await alice.get(f"/api/processing/jobs/{clip_id}")).json()
            assert (
                result["status"] == "ready" and result["result"]["validPixels"] == 6400
            )
            for key, job_id in ids.items():
                route = f"http://jobs:8080/api/jobs/{job_id}"
                headers = {"Authorization": f"Bearer {token}"}
                while (snapshot := (await http.get(route, headers=headers)).json())[
                    "status"
                ] in ("queued", "running"):
                    await asyncio.sleep(0.02)
                assert snapshot["status"] == "succeeded"
                assert (await http.get(route + "/result", headers=headers)).json()[
                    "value"
                ] == {"value": key}
            snapshots = (
                await http.get("http://jobs:8080/api/jobs", headers=headers)
            ).json()["jobs"]
            names = {identifier: name for name, identifier in ids.items()}
            assert [
                names[row["jobId"]]
                for row in sorted(snapshots, key=lambda row: row["startedAt"])
            ] == ["a1", "background", "b1", "a2", "a3"]

    asyncio.run(exercise())

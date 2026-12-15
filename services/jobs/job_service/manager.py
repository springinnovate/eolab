"""Retain caller-owned Jobs records and supervise native work granted by PostgreSQL."""

import asyncio
import hashlib
import json
from itertools import islice
from collections.abc import Awaitable, Callable
from eolab_jobs_protocol.catalog import JobCatalogAccess, CatalogUse
import time
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from typing import TYPE_CHECKING
from uuid import UUID, uuid4

import httpx2
from pydantic import ValidationError

from job_service.configuration import Settings
from job_service.executor import ExecutionResult, run_job
from job_service.models import (
    ErrorDetail,
    JobPage,
    JobResult,
    JobSnapshot,
    JobStatus,
    SubmitJob,
)
from job_service.operations_registry import OPERATIONS, vector_catalog_inputs
from job_service.runner import MAX_MESSAGE_BYTES
from job_service.scheduler import SchedulerClient, WorkerGrant

if TYPE_CHECKING:
    from eolab_jobs.executor_protocol import UnconfirmedAdmission

TERMINAL = frozenset({"succeeded", "failed", "cancelled", "timed_out", "expired"})


class JobError(Exception):
    """Safe domain error, mapped to an HTTP status by the service boundary."""

    def __init__(self, code: str, message: str) -> None:
        """Record a stable code and safe explanation.

        Args:
            code: Domain failure identity.
            message: Public explanation without inputs or private details.
        """
        super().__init__(message)
        self.code = code


@dataclass
class JobRecord:
    """An in-memory job's owner, request, execution state and retained result.

    Attributes:
        owner: Authenticated caller allowed to read or change this job.
        key: Caller-scoped idempotency key used to recognize submission retries.
        fingerprint: SHA-256 of the request, used to reject changed retries.
        snapshot: Status and timestamps returned by the HTTP API.
        payload: Serialized operation request passed to the child process.
        sequence: Submission order used to break priority ties and paginate jobs.
        queue_deadline: Monotonic time after which a waiting job expires.
        execution_seconds: Maximum duration of the child process.
        catalog_inputs: Original catalog datasets and allowed operations retained with the result.
        cancellation: Signal requesting termination of a running operation.
        result: Validated output, present only after successful execution.
        finished_clock: Monotonic completion time used to expire retained results.
    """

    owner: str
    key: str
    fingerprint: str
    snapshot: JobSnapshot
    payload: bytes
    sequence: int
    queue_deadline: float
    execution_seconds: float
    catalog_inputs: tuple[CatalogUse, ...] = ()
    cancellation: asyncio.Event = field(default_factory=asyncio.Event)
    result: JobResult | None = None
    finished_clock: float | None = None

    @property
    def dispatch_order(self) -> tuple[int, int]:
        """Return the sort key for descending Jobs priority and FIFO ties."""
        return -self.snapshot.priority, self.sequence


class JobManager:
    """Admit installed operations to the shared scheduler and supervise one native child.

    Jobs retains caller-owned inputs, priority, deadlines and results. PostgreSQL
    grants the worker slot and acknowledges the attempt after the native child exits.
    """

    def __init__(
        self,
        settings: Settings,
        scheduler: SchedulerClient | None = None,
        check_catalog: (
            Callable[[JobCatalogAccess], Awaitable[tuple[CatalogUse, ...]]] | None
        ) = None,
    ) -> None:
        """Initialize empty, non-durable state.

        Args:
            settings: Validated deployment capacity and timeout policy.
            check_catalog: Live catalog policy check for the exact datasets and requesting session.
            scheduler: Authenticated scheduler. Without it, submissions return a capacity error.
        """
        self.check_catalog = check_catalog
        self.settings = settings
        self.scheduler = scheduler
        self.claim_lock = asyncio.Lock()
        self.pending_admissions: dict[tuple[str, str], tuple[str, asyncio.Event]] = {}
        self.withdrawals: set[UUID | UnconfirmedAdmission] = set()
        self.activation: asyncio.Task[None] | None = None
        self.records: dict[UUID, JobRecord] = {}
        self.keys: dict[tuple[str, str], UUID] = {}
        self.sequence = 0
        self.wake = asyncio.Event()
        self.dispatcher: asyncio.Task[None] | None = None
        self.active: asyncio.Task[None | bool] | None = None
        self.accepting = False

    async def start(self) -> None:
        """Start recovery and dispatch when the Jobs service has a scheduler client."""
        self.accepting = True
        if self.scheduler is not None:
            self.activation = asyncio.create_task(self._activate_scheduler())
            self.dispatcher = asyncio.create_task(self._dispatch())

    async def _activate_scheduler(self) -> None:
        """Recover this stopped container's tickets even when no new requests arrive."""
        while self.accepting:
            try:
                await self.scheduler.activate()
                return
            except httpx2.HTTPError:
                await asyncio.sleep(1)

    async def close(self) -> None:
        """Stop admission, cancel all pending work and reap the executing child."""
        self.accepting = False
        async with self.claim_lock:
            for record in self.records.values():
                self._cancel(record)
        # Keep the private client open until every in-flight admission has settled.
        await asyncio.gather(
            *(done.wait() for _, done in self.pending_admissions.values())
        )
        self.wake.set()
        if self.dispatcher is not None:
            await self.dispatcher
        if self.activation is not None:
            self.activation.cancel()
            await asyncio.gather(self.activation, return_exceptions=True)

    def _get_owned_job(self, owner: str, job_id: UUID) -> JobRecord:
        """Find a job belonging to this caller after removing expired records.

        Args:
            owner: Authenticated principal.
            job_id: Opaque job identity.

        Returns:
            Private retained record.

        Raises:
            JobError: If absent, expired or owned by another principal.
        """
        self._expire_queued_jobs_and_remove_old_records()
        record = self.records.get(job_id)
        if record is None or record.owner != owner:
            raise JobError("not_found", "Job not found")
        return record

    async def _authorize(self, access: JobCatalogAccess) -> tuple[CatalogUse, ...]:
        """Check the current session before queueing work or serving an owned result.

        Args:
            access: Original source operations and current session references.

        Returns:
            Verified worker reads, empty for operations without catalog inputs.

        Raises:
            JobError: Source access was denied or could not be checked.
        """
        if not access.inputs:
            return ()
        if self.check_catalog is None:
            raise JobError("capacity", "Dataset permissions are unavailable.")
        return await self.check_catalog(access)

    async def submit(
        self,
        owner: str,
        key: str,
        request: SubmitJob,
        *,
        scheduling_group: str | None = None,
        urgency: int = 1,
        catalog_access: JobCatalogAccess = JobCatalogAccess(),
    ) -> JobSnapshot:
        """Queue an operation or return the job from an identical submission retry.

        Each submission reserves its key and capacity while its ticket is being
        registered. Only an identical retry waits for that admission. If its
        acknowledgement is lost, the dispatcher withdraws the original ticket.

        Args:
            owner: Authenticated principal, never a submitted owner field.
            key: Validated idempotency key, scoped to this principal.
            request: Validated HTTP request.
            scheduling_group: Server-derived browser group, or the authenticated caller's own turn.
            urgency: Trusted start class, defaulting to normal for direct calls.
            catalog_access: Authenticated caller context, anonymous for direct Jobs clients.

        Returns:
            A copy of the new or previously accepted job's current status.

        Raises:
            JobError: For invalid operations, conflicting retries, full capacity
                or unavailable shared admission.
        """
        fingerprint = hashlib.sha256(
            json.dumps(
                request.model_dump(mode="json"), sort_keys=True, separators=(",", ":")
            ).encode()
        ).hexdigest()
        operation = OPERATIONS.get(request.operation)
        if operation is None:
            raise JobError("invalid_request", "Unknown installed operation")
        try:
            inputs = operation.input_model.model_validate(request.inputs)
        except ValidationError:
            raise JobError(
                "invalid_request", "Invalid operation inputs; see the operation schema"
            ) from None
        if self.scheduler is None:
            raise JobError(
                "capacity", "The shared job scheduler is unavailable; retry later"
            )
        uses = vector_catalog_inputs(request.operation, inputs)
        if getattr(inputs, "readLease", None) or getattr(inputs, "spatialRead", None):
            if not catalog_access.handoff:
                raise JobError(
                    "forbidden",
                    "This source must be submitted by its owning application.",
                )
            uses = tuple(dict.fromkeys((*uses, *catalog_access.inputs)))
        authorized_inputs = await self._authorize(
            catalog_access.model_copy(update={"inputs": uses})
        )
        request_key = (owner, key)
        while pending := self.pending_admissions.get(request_key):
            pending_fingerprint, done = pending
            if pending_fingerprint != fingerprint:
                raise JobError(
                    "conflict", "Idempotency key already used for different inputs"
                )
            await done.wait()
        self._expire_queued_jobs_and_remove_old_records()
        previous = self.keys.get(request_key)
        if previous is not None:
            record = self.records[previous]
            if record.fingerprint != fingerprint:
                raise JobError(
                    "conflict", "Idempotency key already used for different inputs"
                )
            await self._authorize(
                catalog_access.model_copy(update={"inputs": record.catalog_inputs})
            )
            return record.snapshot.model_copy(deep=True)
        # The child validates the same operation inputs and supplies omitted defaults.
        # Bound the exact private message before reserving a scheduler ticket.
        try:
            payload = json.dumps(
                {
                    "operation": request.operation,
                    **(
                        {
                            "catalogInputs": [
                                use.model_dump(exclude_none=True)
                                for use in authorized_inputs
                            ]
                        }
                        if authorized_inputs
                        else {}
                    ),
                    "inputs": inputs.model_dump(
                        mode="json", by_alias=True, exclude_unset=True
                    ),
                },
                ensure_ascii=False,
                separators=(",", ":"),
                allow_nan=False,
            ).encode("utf-8")
        except UnicodeEncodeError:
            raise JobError(
                "invalid_request", "Operation inputs must contain valid Unicode."
            ) from None
        if len(payload) > MAX_MESSAGE_BYTES:
            raise JobError(
                "request_too_large",
                "The encoded operation inputs exceed the worker message limit.",
            )
        execution = request.executionTimeoutSeconds or self.settings.execution_seconds
        queue = request.queueTimeoutSeconds or self.settings.queue_seconds
        if max(execution, queue) > self.settings.max_timeout_seconds:
            raise JobError(
                "invalid_request",
                f"Requested timeout exceeds the {self.settings.max_timeout_seconds:g}-second service limit",
            )
        queued = sum(
            record.snapshot.status == "queued" for record in self.records.values()
        )
        # A failed admission has a withdrawal to retry but no public record.
        # Bound either backlog while the scheduler is unreachable.
        occupied_records = max(len(self.records), len(self.withdrawals))
        if (
            not self.accepting
            or queued + len(self.pending_admissions) >= self.settings.queue_capacity
            or occupied_records + len(self.pending_admissions)
            >= self.settings.record_capacity
        ):
            raise JobError("capacity", "Job capacity is busy; retry later")
        job_id = uuid4()
        snapshot = JobSnapshot(
            jobId=job_id,
            operation=request.operation,
            status="queued",
            priority=request.priority,
            submittedAt=datetime.now(timezone.utc),
        )
        queue_deadline = time.monotonic() + queue
        expires_at = snapshot.submittedAt + timedelta(seconds=queue)
        done = asyncio.Event()
        self.pending_admissions[request_key] = (fingerprint, done)
        try:
            await self.scheduler.admit(
                job_id,
                request.operation,
                snapshot.submittedAt,
                expires_at,
                scheduling_group=scheduling_group or f"service:{owner}",
                urgency=urgency,
            )
            if not self.accepting:
                await self.scheduler.withdraw({job_id})
                raise JobError("capacity", "Job service is stopping; retry later")
        except (httpx2.HTTPError, asyncio.CancelledError) as error:
            from eolab_jobs.executor_protocol import UnconfirmedAdmission

            self.withdrawals.add(
                UnconfirmedAdmission(
                    job_id=job_id,
                    operation=request.operation,
                    expires_at=expires_at,
                )
            )
            self.wake.set()
            if isinstance(error, asyncio.CancelledError):
                raise
            raise JobError(
                "capacity", "The shared job scheduler is unavailable; retry later"
            ) from None
        finally:
            del self.pending_admissions[request_key]
            done.set()
        self.sequence += 1
        self.records[job_id] = JobRecord(
            owner,
            key,
            fingerprint,
            snapshot,
            payload,
            self.sequence,
            queue_deadline,
            execution,
            catalog_inputs=uses,
        )
        self.keys[request_key] = job_id
        self.wake.set()
        return snapshot.model_copy(deep=True)

    def get(self, owner: str, job_id: UUID) -> JobSnapshot:
        """Read current owned state.

        Args:
            owner: Authenticated principal.
            job_id: Job identity.

        Returns:
            Snapshot copy.

        Raises:
            JobError: If the owned job is unavailable.
        """
        return self._get_owned_job(owner, job_id).snapshot.model_copy(deep=True)

    def list(
        self, owner: str, status: JobStatus | None, limit: int, cursor: str | None
    ) -> JobPage:
        """List owned records in admission order; cursor is a retained job UUID.

        Args:
            owner: Authenticated principal.
            status: Optional current-state filter, not a frozen page snapshot.
            limit: Validated page size.
            cursor: Last seen owned job; deletion/expiry invalidates its cursor.

        Returns:
            Bounded page and optional continuation cursor.

        Raises:
            JobError: For an invalid or unavailable cursor.
        """
        self._expire_queued_jobs_and_remove_old_records()
        cursor_sequence = 0
        if cursor:
            try:
                cursor_sequence = self._get_owned_job(owner, UUID(cursor)).sequence
            except (ValueError, JobError):
                raise JobError(
                    "invalid_request", "Listing cursor is invalid or expired"
                ) from None
        matching = [
            record
            for record in self.records.values()
            if record.owner == owner
            and record.sequence > cursor_sequence
            and (status is None or record.snapshot.status == status)
        ]
        page = matching[:limit]
        return JobPage(
            jobs=[record.snapshot.model_copy(deep=True) for record in page],
            nextCursor=str(page[-1].snapshot.jobId) if len(matching) > limit else None,
        )

    async def update(self, owner: str, job_id: UUID, priority: int) -> JobSnapshot:
        """Change a queued job's priority; equal-priority jobs run in submission order.

        Args:
            owner: Authenticated principal.
            job_id: Job identity.
            priority: Boundary-validated priority.

        Returns:
            Updated snapshot.

        Raises:
            JobError: If the job is unavailable, already claimed, or its claim cannot be confirmed.
        """
        async with self.claim_lock:
            record = self._get_owned_job(owner, job_id)
            if record.snapshot.status == "queued":
                try:
                    await self._recover_claim()
                except httpx2.HTTPError:
                    raise JobError(
                        "capacity", "Cannot confirm queued priority; retry later"
                    ) from None
            if record.snapshot.status != "queued":
                raise JobError("conflict", "Only queued job priority can change")
            record.snapshot.priority = priority
            self.wake.set()
            return record.snapshot.model_copy(deep=True)

    def cancel(self, owner: str, job_id: UUID) -> JobSnapshot:
        """Request cancellation; terminal work stays terminal.

        Args:
            owner: Authenticated principal.
            job_id: Job identity.

        Returns:
            Cancelled queued state, cancelling running state, or terminal state.

        Raises:
            JobError: If the owned job is unavailable.
        """
        record = self._get_owned_job(owner, job_id)
        self._cancel(record)
        self.wake.set()
        return record.snapshot.model_copy(deep=True)

    async def result(
        self, owner: str, job_id: UUID, catalog_access: JobCatalogAccess
    ) -> JobResult:
        """Return a successful retained result after checking current access to its datasets.

        Args:
            owner: Authenticated principal.
            job_id: Job identity.
            catalog_access: Authenticated current session supplied by the application.

        Returns:
            Result copy.

        Raises:
            JobError: If unavailable or not succeeded.
        """
        record = self._get_owned_job(owner, job_id)
        if record.snapshot.status != "succeeded" or record.result is None:
            raise JobError(
                "conflict", "Job has no successful result; inspect its status"
            )
        await self._authorize(
            catalog_access.model_copy(update={"inputs": record.catalog_inputs})
        )
        return record.result.model_copy(deep=True)

    def delete(self, owner: str, job_id: UUID) -> None:
        """Remove owned terminal state and its idempotency reservation.

        Args:
            owner: Authenticated principal.
            job_id: Job identity.

        Raises:
            JobError: If unavailable or still active.
        """
        record = self._get_owned_job(owner, job_id)
        if record.snapshot.status not in TERMINAL:
            raise JobError("conflict", "Cancel active work before deleting it")
        self.records.pop(job_id)
        self.keys.pop((owner, record.key))

    def _finish(self, record: JobRecord, status: JobStatus) -> None:
        """Publish terminal state only after execution has released its resources.

        Args:
            record: Owned record.
            status: Terminal outcome.
        """
        if record.snapshot.status == "queued":
            self.withdrawals.add(record.snapshot.jobId)
            self.wake.set()
        record.snapshot.status = status
        record.snapshot.finishedAt = datetime.now(timezone.utc)
        record.finished_clock = time.monotonic()
        if status != "succeeded":
            record.snapshot.error = ErrorDetail(
                code=status,
                message={
                    "failed": "Operation failed",
                    "timed_out": "Execution deadline exceeded",
                    "expired": "Queue deadline exceeded",
                    "cancelled": "Job cancelled",
                }[status],
            )

    def _cancel(self, record: JobRecord) -> None:
        """Apply an idempotent cancellation transition.

        Args:
            record: Target record.
        """
        if record.snapshot.status == "queued":
            self._finish(record, "cancelled")
        elif record.snapshot.status == "running":
            record.snapshot.status = "cancelling"
            record.cancellation.set()

    def _expire_queued_jobs_and_remove_old_records(self) -> None:
        """Expire overdue queued jobs and remove finished jobs past retention time."""
        now = time.monotonic()
        for job_id, record in list(self.records.items()):
            if record.snapshot.status == "queued" and now >= record.queue_deadline:
                self._finish(record, "expired")
            if (
                record.finished_clock is not None
                and now - record.finished_clock >= self.settings.retention_seconds
            ):
                self.records.pop(job_id)
                self.keys.pop((record.owner, record.key))

    async def _run_claimed(
        self, record: JobRecord, grant: WorkerGrant, attempt: UUID
    ) -> ExecutionResult:
        """Supervise one granted child and reap it if the shared lease cannot be renewed.

        Args:
            record: Locally authorized inputs and cancellation signal.
            grant: Shared ticket and heartbeat interval.
            attempt: Fencing token for this native execution.

        Returns:
            Native outcome after exit, or failure if its lease was lost.
        """
        child = asyncio.create_task(
            run_job(record.payload, record.cancellation, record.execution_seconds)
        )
        try:
            while True:
                done, _ = await asyncio.wait({child}, timeout=grant.heartbeat_seconds)
                if done:
                    return child.result()
                if not await self.scheduler.renew(grant.job_id, attempt):
                    return ExecutionResult("failed")
        finally:
            if not child.done():
                record.cancellation.set()
                await child

    async def _release(self, job_id: UUID, attempt: UUID) -> bool:
        """Confirm the child's native exit before accepting another shared grant.

        Args:
            job_id: Stopped ticket.
            attempt: Its original claim token, reused after a lost reply.

        Returns:
            Whether the result was acknowledged with a live lease.
        """
        while True:
            try:
                return await self.scheduler.release(job_id, attempt)
            except httpx2.HTTPError as error:
                if not self.accepting or (
                    isinstance(error, httpx2.HTTPStatusError)
                    and error.response.status_code == 409
                ):
                    # The replacement recovers this executor after the old container exits.
                    return False
                await asyncio.sleep(0.25)

    async def _execute(
        self, record: JobRecord, grant: WorkerGrant, attempt: UUID
    ) -> None:
        """Publish the child's result after native exit and the scheduler's stop receipt.

        Args:
            record: One admitted running job.
            grant: Shared authorization to start this child.
            attempt: Fencing token used for renewal and release.
        """
        status: JobStatus = "failed"
        try:
            outcome = await self._run_claimed(record, grant, attempt)
            status = outcome.status
            if status == "succeeded":
                # Validate the subprocess result at the external-system boundary.
                value = OPERATIONS[
                    record.snapshot.operation
                ].result_model.model_validate(outcome.value)
                record.result = JobResult(
                    jobId=record.snapshot.jobId, value=value.model_dump(mode="json")
                )
        except Exception:
            status = "failed"
        finally:
            if not await self._release(record.snapshot.jobId, attempt):
                record.result = None
                status = "failed"
            if record.snapshot.status == "cancelling":
                status = "cancelled"
                record.result = None
            self._finish(record, status)
            self.wake.set()

    def _accept_claim(self, grant: WorkerGrant, attempt: UUID) -> None:
        """Start the granted job or release a claim whose child cannot start.

        Args:
            grant: Authoritative ticket and lease decision from PostgreSQL.
            attempt: Token to reuse when confirming native exit.
        """
        self._expire_queued_jobs_and_remove_old_records()
        record = self.records.get(grant.job_id)
        if record is not None and record.snapshot.status == "queued":
            if self.accepting and grant.may_start:
                record.snapshot.status = "running"
                record.snapshot.startedAt = datetime.now(timezone.utc)
                self.active = asyncio.create_task(self._execute(record, grant, attempt))
                return
            if not grant.may_start:
                self._finish(record, "failed")
        self.active = asyncio.create_task(self._release(grant.job_id, attempt))

    async def _recover_claim(self) -> None:
        """Apply the unanswered claim without offering the scheduler another job.

        An empty offer recovers a committed grant or closes the original attempt
        without claiming anything if the request never reached PostgreSQL.

        Raises:
            httpx2.HTTPError: If the original attempt is still uncertain.
        """
        if self.scheduler.unanswered is not None:
            claim = await self.scheduler.claim([])
            if claim is not None:
                self._accept_claim(*claim)

    async def _start_next(self) -> None:
        """Offer waiting jobs in priority order and start only the granted attempt.

        Raises:
            httpx2.HTTPError: If the grant is unknown and the lane must wait.
        """
        if self.scheduler.unanswered is not None:
            await self._recover_claim()
            return
        queued = sorted(
            (
                record
                for record in self.records.values()
                if record.snapshot.status == "queued"
            ),
            key=lambda record: record.dispatch_order,
        )
        if queued:
            claim = await self.scheduler.claim(
                [record.snapshot.jobId for record in queued]
            )
            if claim is not None:
                self._accept_claim(*claim)

    async def _dispatch(self) -> None:
        """Reconcile withdrawals and expiry, then offer eligible jobs for a shared slot."""
        while True:
            self.wake.clear()
            self._expire_queued_jobs_and_remove_old_records()
            if self.withdrawals:
                removed = set(islice(self.withdrawals, self.settings.record_capacity))
                try:
                    await self.scheduler.withdraw(removed)
                    self.withdrawals.difference_update(removed)
                except httpx2.HTTPError:
                    # The queue deadline also bounds retention during an outage.
                    pass
            if self.active is not None and self.active.done():
                await self.active
                self.active = None
            async with self.claim_lock:
                if self.active is None:
                    if self.accepting:
                        try:
                            await self._start_next()
                        except httpx2.HTTPError:
                            # The dispatcher retries this attempt on its next wake.
                            pass
                    else:
                        try:
                            await self._recover_claim()
                        except httpx2.HTTPError:
                            # An unreachable scheduler recovers this generation on replacement.
                            pass
                        if (
                            self.active is None
                            and not self.pending_admissions
                            and not self.wake.is_set()
                        ):
                            break
            try:
                await asyncio.wait_for(self.wake.wait(), timeout=0.1)
            except TimeoutError:
                pass

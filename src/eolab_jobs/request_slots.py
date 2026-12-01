"""Claim shared PostgreSQL capacity for native work owned by a live application request."""

import asyncio
from collections.abc import AsyncIterator, Callable
from contextlib import asynccontextmanager, suppress
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from functools import partial
from typing import Any, TypeVar
from uuid import UUID, uuid4

import psycopg
from psycopg_pool import ConnectionPool

from eolab_jobs.executor_tickets import ExecutorTickets
from eolab_jobs.job_notifications import JOB_QUEUE_CHANNEL, PostgresJobWakeup
from eolab_jobs.scheduling import (
    RequestQueueFull,
    RequestQueueTimeout,
    RequestSchedulerUnavailable,
    Urgency,
    request_scheduling_group,
)
from eolab_jobs.worker_claim import claim_next_job, lock_job_queue, renew_job_lease

T = TypeVar("T")
_APP_SCOPE = "app-request:"


@dataclass(frozen=True)
class _RequestTicket:
    """An opaque request and the scheduling metadata needed to offer its native read.

    Attributes:
        operation: Installed operation eligible for this request.
        group: Trusted scheduling group credited at start.
        urgency: Start class chosen by the application caller.
        submitted_at: Original queue arrival.
        expires_at: Latest allowed start, or None when only cancellation ends the wait.
        max_waiting: Optional bound on queued app tickets for this operation.
        job_id: Unique ticket owned by the request holding the source scopes.
        attempt_id: Separate token fencing its native start and confirmed exit.
    """

    operation: str
    group: str
    urgency: Urgency
    submitted_at: datetime
    expires_at: datetime | None
    max_waiting: int | None
    job_id: UUID = field(default_factory=uuid4)
    attempt_id: UUID = field(default_factory=uuid4)

    @property
    def scope(self) -> str:
        """Return the executor identity of the coroutine holding the authorized inputs."""
        return _APP_SCOPE + str(self.job_id)


class PostgresRequestSlots:
    """Use shared worker claims while keeping request-owned inputs and results in the app.

    Each waiting coroutine can execute only its own ticket. The shared claim compares
    it with other eligible executors using the same urgency, group and capacity policy.
    As for the Jobs supervisor, deployment stops the old app and its native readers
    before starting its replacement. Recovery touches only this app executor's tickets.
    """

    def __init__(
        self,
        pool: ConnectionPool[psycopg.Connection[dict[str, Any]]],
        worker_count: int,
        lease_seconds: int,
        conninfo: str,
    ) -> None:
        """Use the application's existing queue connections and global worker limits.

        Args:
            pool: Lifespan-owned pool yielding dictionary rows.
            worker_count: Shared worker capacity used by every executor.
            lease_seconds: Lifetime of a committed attempt between renewals.
            conninfo: Connection settings for the shared queue's notification channel.
        """
        self.pool = pool
        self.worker_count = worker_count
        self.lease_seconds = lease_seconds
        self._active = False
        self._activation = asyncio.Lock()
        self._wakeup = PostgresJobWakeup(conninfo)
        self._listen_lock = asyncio.Lock()
        self._stopped: set[_RequestTicket] = set()
        self._recovery: asyncio.Task[None] | None = None

    def _transaction(self, action: Callable[[psycopg.Cursor], T]) -> T:
        """Commit a queue transition before returning its result.

        Args:
            action: Admission, claim, lease, or confirmed-stop operation.

        Returns:
            The operation's committed result.

        Raises:
            RequestSchedulerUnavailable: When the database cannot confirm the transition.
        """
        try:
            with self.pool.connection() as connection, connection.cursor() as cursor:
                lock_job_queue(cursor)
                return action(cursor)
        except psycopg.Error as error:
            raise RequestSchedulerUnavailable from error

    async def _commit(self, action: Callable[[psycopg.Cursor], T]) -> T:
        """Finish the database call before cancellation can withdraw the same ticket.

        Args:
            action: Transition to run on a borrowed synchronous connection.

        Returns:
            The committed result.

        Raises:
            RequestQueueFull: If a requested admission exceeds its waiting limit.
            RequestSchedulerUnavailable: If storage cannot confirm the transition.
            asyncio.CancelledError: After the outstanding database transaction returns.
        """
        task = asyncio.create_task(asyncio.to_thread(self._transaction, action))
        try:
            return await asyncio.shield(task)
        except asyncio.CancelledError:
            while not task.done():
                with suppress(
                    asyncio.CancelledError,
                    RequestQueueFull,
                    RequestSchedulerUnavailable,
                ):
                    await asyncio.shield(task)
            if not task.cancelled():
                task.exception()
            raise

    @staticmethod
    def _clear_stopped_app(cursor: psycopg.Cursor) -> None:
        """Remove only tickets from the stopped app deployment and wake other executors.

        Args:
            cursor: Locked queue transaction at replacement startup.
        """
        cursor.execute(
            "DELETE FROM processing.jobs WHERE starts_with(executor_scope,%s)",
            (_APP_SCOPE,),
        )
        if cursor.rowcount:
            cursor.execute("SELECT pg_notify(%s,'')", (JOB_QUEUE_CHANNEL,))

    async def _recover_stopped(self) -> None:
        """Clear the stopped deployment once and retry any unconfirmed native exits.

        Raises:
            RequestSchedulerUnavailable: If storage cannot confirm the cleanup.
        """
        async with self._activation:
            if not self._active:
                await self._commit(self._clear_stopped_app)
                self._active = True
            for ticket in tuple(self._stopped):
                await self._commit(partial(self._release, ticket))
                self._stopped.discard(ticket)

    @staticmethod
    def _release(ticket: _RequestTicket, cursor: psycopg.Cursor) -> bool:
        """Withdraw a waiting ticket or acknowledge its exact attempt after native exit.

        Args:
            ticket: Request whose native work has stopped or never began.
            cursor: Locked queue transaction.

        Returns:
            Whether a live attempt was released and may deliver a result.
        """
        cursor.execute(
            "DELETE FROM processing.jobs WHERE id=%s AND executor_scope=%s "
            "AND (status='queued' OR attempt_id=%s) RETURNING lease_until > clock_timestamp() AS live",
            (str(ticket.job_id), ticket.scope, ticket.attempt_id.hex),
        )
        row = cursor.fetchone()
        if row is not None:
            cursor.execute("SELECT pg_notify(%s,'')", (JOB_QUEUE_CHANNEL,))
        return bool(row and row["live"])

    async def _recover(self) -> None:
        """Retry startup and confirmed stops after an outage even without new requests."""
        while not self._active or self._stopped:
            try:
                await self._recover_stopped()
            except RequestSchedulerUnavailable:
                await asyncio.sleep(1)

    def start(self) -> None:
        """Recover stopped requests without delaying unrelated HTTP endpoints at startup."""
        if self._recovery is None or self._recovery.done():
            self._recovery = asyncio.create_task(self._recover())

    async def close(self) -> None:
        """Stop recovery after native readers have exited and before closing the pool."""
        if self._recovery is not None:
            self._recovery.cancel()
            await asyncio.gather(self._recovery, return_exceptions=True)
        await self._wakeup.close()

    def _claim(
        self,
        ticket: _RequestTicket,
        admit: bool,
        cursor: psycopg.Cursor,
    ) -> bool:
        """Admit an opaque ticket once and try the shared atomic worker claim.

        Args:
            ticket: Coroutine-local identity and attempt token.
            admit: Insert the ticket on its first offer.
            cursor: Locked queue transaction.

        Returns:
            Whether this request owns a committed worker slot on return from the transaction.

        Raises:
            RequestQueueFull: If an immediate start failed and queueing would exceed the
                operation's waiting limit. The admission transaction is rolled back.
        """
        if admit:
            ExecutorTickets(
                cursor,
                ticket.scope,
                (ticket.operation,),
                self.worker_count,
                self.lease_seconds,
            ).admit(
                ticket.job_id,
                ticket.operation,
                ticket.submitted_at,
                ticket.expires_at,
                ticket.group,
                ticket.urgency,
            )
        claimed = claim_next_job(
            cursor,
            worker_count=self.worker_count,
            lease_seconds=self.lease_seconds,
            supported_operations=[ticket.operation],
            attempt_id=ticket.attempt_id.hex,
            executor_scope=ticket.scope,
        )
        if claimed is not None:
            return True
        if admit and ticket.max_waiting is not None:
            # The new ticket is already visible inside this queue-locked transaction.
            cursor.execute(
                "SELECT 1 FROM processing.jobs WHERE operation=%s AND status='queued' "
                "AND starts_with(executor_scope,%s) AND (expires_at IS NULL OR expires_at>clock_timestamp()) "
                "LIMIT 1 OFFSET %s",
                (ticket.operation, _APP_SCOPE, ticket.max_waiting),
            )
            if cursor.fetchone() is not None:
                raise RequestQueueFull
        return False

    @asynccontextmanager
    async def acquire(
        self,
        operation: str,
        wait_seconds: float | None,
        *,
        max_waiting: int | None = None,
        urgency: Urgency = Urgency.INTERACTIVE,
        scheduling_group: str | None = None,
    ) -> AsyncIterator[None]:
        """Hold shared capacity from the committed start through the caller's native exit.

        Args:
            operation: Trusted installed request operation. Its inputs stay with the caller.
            wait_seconds: Maximum queue wait, or None for no deadline. Excludes native execution.
            max_waiting: Maximum queued app tickets for this operation, or None for no
                scheduler-enforced waiting limit. Zero admits an immediate start only.
            urgency: Trusted start class, normally interactive for browser reads.
            scheduling_group: Explicit system group, or None to use the current browser
                group or the application service identity.

        Yields:
            Permission to execute. The caller must stop or join native work before exiting.

        Raises:
            RequestQueueFull: If this request would exceed the operation's waiting limit.
            RequestQueueTimeout: If capacity is unavailable within the queue deadline.
            RequestSchedulerUnavailable: If storage or the active attempt's lease is lost.
            asyncio.CancelledError: After withdrawing or acknowledging the attempt.
        """
        if scheduling_group is None:
            browser = request_scheduling_group.get()
            group = browser() if browser else "service:application"
        else:
            group = scheduling_group
        submitted = datetime.now(timezone.utc)
        deadline = (
            submitted + timedelta(seconds=wait_seconds)
            if wait_seconds is not None
            else None
        )
        ticket = _RequestTicket(
            operation, group, urgency, submitted, deadline, max_waiting
        )
        offered = False
        lease_lost = False
        owner = asyncio.current_task()

        async def renew() -> None:
            """Cancel the native read if the current attempt cannot renew its lease."""
            nonlocal lease_lost
            while True:
                await asyncio.sleep(self.lease_seconds / 3)
                try:
                    if await self._commit(
                        partial(
                            renew_job_lease,
                            job_id=str(ticket.job_id),
                            attempt_id=ticket.attempt_id.hex,
                            lease_seconds=self.lease_seconds,
                            progress={},
                        )
                    ):
                        continue
                except RequestSchedulerUnavailable:
                    pass
                lease_lost = True
                owner.cancel()
                return

        try:
            try:
                async with asyncio.timeout(wait_seconds):
                    await self._recover_stopped()
                    first = True
                    offered = True
                    while True:
                        # Establish LISTEN before checking the durable state. Concurrent
                        # requests share one connection and also recheck on timeout.
                        async with self._listen_lock:
                            await self._wakeup.arm()
                        if await self._commit(partial(self._claim, ticket, first)):
                            break
                        first = False
                        await self._wakeup.wait(1)
            except RequestQueueFull:
                offered = False  # The rejected admission was rolled back.
                raise
            except TimeoutError as error:
                raise RequestQueueTimeout from error
            heartbeat = asyncio.create_task(renew())
            try:
                yield
            except asyncio.CancelledError:
                if lease_lost:
                    raise RequestSchedulerUnavailable from None
                raise
            finally:
                heartbeat.cancel()
                await asyncio.gather(heartbeat, return_exceptions=True)
        finally:
            if offered:
                try:
                    live = await self._commit(partial(self._release, ticket))
                except (asyncio.CancelledError, RequestSchedulerUnavailable):
                    self._stopped.add(ticket)
                    self.start()
                    raise
        if lease_lost or not live:
            raise RequestSchedulerUnavailable

"""Provide a raster catalog identity and controlled worker slots for native reader tests."""

import asyncio
from collections import Counter
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager

import pytest

from eolab_jobs.scheduling import RequestQueueFull, RequestQueueTimeout, Urgency

SOURCE: dict[str, str] = {
    "collectionId": "eolab-mounted-geotiffs",
    "itemId": "geotiff-0123456789abcdef01234567",
}


class LocalReadSlots:
    """Control reader capacity and expose queued counts by operation in isolated tests.

    Attributes:
        worker_count: Slots available to concurrent test readers.
        waiting: Number of requests currently waiting for each operation.
    """

    def __init__(self, worker_count: int) -> None:
        """Set available worker capacity for the controlled test.

        Args:
            worker_count: Number of native readers the fixture may start together.
        """
        self.worker_count = worker_count
        self._slots = asyncio.Semaphore(worker_count)
        self.waiting: Counter[str] = Counter()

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
        """Offer local test capacity with the shared queue's timeout contract.

        Args:
            operation: Operation under test.
            wait_seconds: Longest allowed wait before execution, or None for no deadline.
            max_waiting: Number of requests for this operation permitted to queue.
            urgency: Trusted start class; real PostgreSQL tests cover ordering.
            scheduling_group: Trusted group; this fixture models capacity alone.

        Yields:
            Permission for one controlled native read.

        Raises:
            RequestQueueFull: When the waiting limit prevents admission.
            RequestQueueTimeout: When the test capacity stays occupied.
        """
        try:
            async with asyncio.timeout(wait_seconds):
                if (
                    self._slots.locked()
                    and max_waiting is not None
                    and self.waiting[operation] >= max_waiting
                ):
                    raise RequestQueueFull
                self.waiting[operation] += 1
                try:
                    await self._slots.acquire()
                finally:
                    self.waiting[operation] -= 1
        except TimeoutError as error:
            raise RequestQueueTimeout from error
        try:
            yield
        finally:
            self._slots.release()

    def start(self) -> None:
        """Open the database-free fixture alongside the HTTP application."""

    async def close(self) -> None:
        """Finish the fixture after the application has joined its reads."""


@pytest.fixture
def local_request_slots(monkeypatch: pytest.MonkeyPatch) -> None:
    """Supply a test scheduler to HTTP tests focused on sources and numerical results.

    Args:
        monkeypatch: Replace only the application's shared-capacity provider.
    """
    from eolab_app.processing.job_store import PostgresJobStore

    monkeypatch.setattr(
        PostgresJobStore,
        "request_slots",
        lambda store: LocalReadSlots(store.limits.worker_count),
    )

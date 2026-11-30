"""Provide catalog identity and controlled worker slots for isolated raster tests."""

import asyncio
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager

import pytest

from eolab_jobs.scheduling import RequestQueueTimeout

SOURCE: dict[str, str] = {
    "collectionId": "eolab-mounted-geotiffs",
    "itemId": "geotiff-0123456789abcdef01234567",
}


class LocalReadSlots:
    """Control available worker slots in reader tests without a PostgreSQL server."""

    def __init__(self, worker_count: int) -> None:
        """Set available worker capacity for the controlled test.

        Args:
            worker_count: Number of native readers the fixture may start together.
        """
        self.worker_count = worker_count
        self._slots = asyncio.Semaphore(worker_count)

    @asynccontextmanager
    async def acquire(
        self, operation: str, wait_seconds: float | None
    ) -> AsyncIterator[None]:
        """Offer local test capacity with the shared queue's timeout contract.

        Args:
            operation: Operation under test.
            wait_seconds: Longest allowed wait before execution, or None for no deadline.

        Yields:
            Permission for one controlled native read.

        Raises:
            RequestQueueTimeout: When the test capacity stays occupied.
        """
        try:
            async with asyncio.timeout(wait_seconds):
                await self._slots.acquire()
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
def local_raster_slots(monkeypatch: pytest.MonkeyPatch) -> None:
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

"""Run application-owned native reads on the CPUs assigned to their shared slot."""

import asyncio
from collections.abc import AsyncIterator, Callable
from concurrent.futures import Executor, ProcessPoolExecutor
from concurrent.futures.process import BrokenProcessPool
from contextlib import asynccontextmanager
from contextvars import ContextVar
from multiprocessing import get_context
from multiprocessing.connection import Connection
import os
from threading import Event, Lock, Thread
from typing import Any

from eolab_app.execution.bounded_process import stop_if_parent_dies
from eolab_infrastructure.worker_cpus import (
    CpuMask,
    native_spawn_scope,
    worker_cpu_scope,
)
from eolab_jobs.scheduling import RequestSlots, Urgency


class _RequestReader:
    """Reuse one native process for the requests that receive this CPU assignment."""

    def __init__(self) -> None:
        """Defer process creation until the first synchronous source read."""
        self._pool: ProcessPoolExecutor | None = None

    async def read[Result](self, function: Callable[..., Result], *args: Any) -> Result:
        """Run an admitted read and replace the process if it crashes.

        Args:
            function: Installed source reader.
            *args: Authorized arguments to pass to the reader.

        Returns:
            The reader's original result.

        Raises:
            Exception: The native reader's error or a failure of its process.
        """
        if self._pool is None:
            self._pool = ProcessPoolExecutor(
                max_workers=1,
                mp_context=get_context("spawn"),
                initializer=stop_if_parent_dies,
                initargs=(os.getpid(),),
            )
        try:
            with native_spawn_scope():
                work = asyncio.get_running_loop().run_in_executor(
                    self._pool, function, *args
                )
            return await work
        except BrokenProcessPool:
            await self.close()
            raise

    async def close(self) -> None:
        """Join the child and release its resources before reusing this CPU assignment."""
        if self._pool is not None:
            await asyncio.to_thread(self._pool.shutdown, wait=True, cancel_futures=True)
            self._pool = None


_request_reader: ContextVar[_RequestReader | None] = ContextVar(
    "native_request_reader", default=None
)


def _worker_stop_event(receiver: Connection) -> Event:
    """Give a reader a local event for its own deadline and the owner's cancellation.

    Args:
        receiver: Pipe whose writer closes on cancellation or after the read ends.

    Returns:
        An event the reader can check on every feature without doing pipe I/O.
    """
    stop = Event()

    def wait_for_owner() -> None:
        """Wake the reader when its owner closes the pipe, then release the endpoint."""
        with receiver:
            receiver.poll(None)
            stop.set()

    if receiver.poll():
        receiver.close()
        stop.set()
    else:
        Thread(target=wait_for_owner, daemon=True).start()
    return stop


class NativeReadStop(Event):
    """Signal a native reader locally or through a pipe when sent to a worker."""

    def __init__(self) -> None:
        """Start with a local event and allocate a pipe only for a process read."""
        super().__init__()
        self._transfer_lock = Lock()
        self._pipe: tuple[Connection, Connection] | None = None

    def __reduce__(self) -> tuple[Callable[[Connection], Event], tuple[Connection]]:
        """Transfer the owner's stop signal to a local event in the reader.

        Returns:
            The constructor and the endpoint to transfer with the native call.
        """
        with self._transfer_lock:
            if self._pipe is None:
                self._pipe = get_context().Pipe(duplex=False)
            receiver, sender = self._pipe
            if self.is_set():
                sender.close()
            return _worker_stop_event, (receiver,)

    def set(self) -> None:
        """Wake every reader by closing the owner's end of the pipe."""
        with self._transfer_lock:
            super().set()
            if self._pipe is not None:
                self._pipe[1].close()

    def close(self) -> None:
        """Release the pipe after native exit while preserving the owner's event state."""
        with self._transfer_lock:
            if self._pipe is not None:
                for endpoint in self._pipe:
                    endpoint.close()
                self._pipe = None


async def run_worker_read[Result](
    read: Callable[..., Result],
    *args: Any,
    executor: Executor | None = None,
) -> Result:
    """Run a synchronous native reader on its admitted worker's CPUs.

    Args:
        read: Installed source reader. A deployed worker receives the callable
            and its authorized inputs in a private process.
        *args: Original reader arguments.
        executor: An existing caller-owned executor, such as the Catalog scan pool.

    Returns:
        The original reader result.

    Raises:
        Exception: The reader's exception or a failure to start its executor.
    """
    if executor is not None:
        # Catalog owns this pool for the duration of its scan. Spawned children
        # inherit the CPU limit before numerical libraries create any threads.
        with native_spawn_scope():
            work = asyncio.get_running_loop().run_in_executor(executor, read, *args)
        return await work
    worker = _request_reader.get()
    if worker is not None:
        return await worker.read(read, *args)
    return await asyncio.to_thread(read, *args)


class CpuLimitedRequestSlots:
    """Give each admitted application read its own CPU-limited execution process."""

    def __init__(self, scheduler: RequestSlots, masks: tuple[CpuMask, ...]) -> None:
        """Allocate reusable readers. PostgreSQL grants every start.

        Args:
            scheduler: Authoritative shared job admission and cancellation.
            masks: One CPU assignment per configured shared slot. Processes
                start lazily on the first read requiring them.
        """
        self.scheduler = scheduler
        self.worker_count = scheduler.worker_count
        self._readers = [(mask, _RequestReader()) for mask in masks]
        self._available = self._readers.copy()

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
        """Assign an executor after admission and return it after native exit.

        Args:
            operation: Scheduler's installed operation identifier.
            wait_seconds: Maximum queue wait, or None for the caller's lifetime.
            max_waiting: Optional feature-owned limit on waiting requests.
            urgency: Trusted start class.
            scheduling_group: Optional system scheduling group.

        Yields:
            An execution context shared by this read's threads and processes.

        Raises:
            Exception: Admission, execution, and cancellation errors from the caller.
        """
        async with self.scheduler.acquire(
            operation,
            wait_seconds,
            max_waiting=max_waiting,
            urgency=urgency,
            scheduling_group=scheduling_group,
        ):
            mask, reader = self._available.pop()
            token = _request_reader.set(reader)
            try:
                with worker_cpu_scope(mask):
                    yield
            finally:
                _request_reader.reset(token)
                self._available.append((mask, reader))

    async def close(self) -> None:
        """Join all private reader processes after application readers have stopped."""
        for _, reader in self._readers:
            await reader.close()

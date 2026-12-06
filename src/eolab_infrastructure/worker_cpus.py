"""Assign Linux logical CPUs to native worker threads and child processes."""

from collections.abc import Callable, Iterator
from concurrent.futures import Future, ThreadPoolExecutor
from contextlib import AbstractContextManager, contextmanager
from contextvars import ContextVar
from itertools import cycle, islice
import os
from typing import Any

CpuMask = frozenset[int]
_worker_mask: ContextVar[CpuMask] = ContextVar("worker_cpu_mask", default=frozenset())


def configured_worker_cpu_masks(worker_count: int) -> tuple[CpuMask, ...]:
    """Return one Linux affinity mask per worker for this deployment.

    Args:
        worker_count: Validated number of shared native job slots.

    Returns:
        Masks of up to EOLAB_CPUS_PER_WORKER logical CPUs from the container's allowed
        CPUs. Workers share CPUs when the host has fewer than requested.
        An empty tuple keeps direct, unconfigured library use platform independent.

    Raises:
        ValueError: If the configured CPU count is not a positive integer.
        RuntimeError: If the host cannot enforce the requested affinity.
    """
    raw_cpu_count = os.environ.get("EOLAB_CPUS_PER_WORKER")
    if raw_cpu_count is None:
        return ()
    try:
        requested_cpus = int(raw_cpu_count)
        if requested_cpus < 1:
            raise ValueError
    except ValueError as error:
        raise ValueError("EOLAB_CPUS_PER_WORKER must be a positive integer") from error
    if not hasattr(os, "sched_setaffinity"):
        raise RuntimeError("EOLAB_CPUS_PER_WORKER requires Linux CPU affinity")
    allowed_cpus = sorted(os.sched_getaffinity(0))
    cpus_per_worker = min(requested_cpus, len(allowed_cpus))
    round_robin_cpus = cycle(allowed_cpus)
    return tuple(
        frozenset(islice(round_robin_cpus, cpus_per_worker))
        for _ in range(worker_count)
    )


@contextmanager
def worker_cpu_scope(cpus: CpuMask) -> Iterator[None]:
    """Give an async worker and tasks it starts the same native CPU assignment.

    Args:
        cpus: Logical CPUs selected for this worker.

    Yields:
        The worker's execution context, independent of other event-loop tasks.
    """
    token = _worker_mask.set(cpus)
    try:
        yield
    finally:
        _worker_mask.reset(token)


@contextmanager
def bind_worker_thread(cpus: CpuMask) -> Iterator[None]:
    """Apply a CPU assignment while running synchronous work or spawning a child.

    Linux threads and spawned processes inherit the mask before importing native
    libraries. The calling thread regains its previous mask before serving other
    work. The scope must contain no await.

    Args:
        cpus: Logical CPUs for this worker, or an empty set for ordinary host work.

    Yields:
        Execution on the assigned CPUs.

    Raises:
        OSError: If Linux cannot apply or restore the CPU assignment.
    """
    if not cpus:
        yield
        return
    previous = os.sched_getaffinity(0)
    os.sched_setaffinity(0, cpus)
    try:
        yield
    finally:
        os.sched_setaffinity(0, previous)


def native_spawn_scope() -> AbstractContextManager[None]:
    """Return a synchronous scope that binds a new process before native imports.

    Returns:
        The current worker's CPU assignment, restored in the parent on exit.
    """
    return bind_worker_thread(_worker_mask.get())


class WorkerThreadPool(ThreadPoolExecutor):
    """Run blocking supervisor calls on the CPUs of the submitting worker."""

    def submit[Result](
        self, fn: Callable[..., Result], /, *args: Any, **kwargs: Any
    ) -> Future[Result]:
        """Submit a blocking call under its async worker's CPU assignment.

        Args:
            fn: Operation submitted by the event loop.
            *args: Arguments forwarded to the operation.
            **kwargs: Keyword arguments forwarded to the operation.

        Returns:
            A future carrying the operation's result or exception.

        Raises:
            RuntimeError: If the executor is shutting down.
        """
        cpus = _worker_mask.get()
        if not cpus:
            return super().submit(fn, *args, **kwargs)

        def run() -> Result:
            """Return the operation's result on its assigned logical CPUs."""
            with bind_worker_thread(cpus):
                return fn(*args, **kwargs)

        return super().submit(run)

"""Report Processing check-ins and container usage independently of job execution."""

import asyncio
import logging
from collections.abc import Mapping
from pathlib import Path
from time import monotonic

from eolab_app.processing.models import WORKER_REPORT_SECONDS, ProcessingError
from eolab_app.processing.ports import JobStore
from eolab_app.processing.worker import ProcessingWorker


def read_container_counters(root: Path) -> tuple[int | None, int | None]:
    """Read memory and cumulative CPU time for the worker and all its children.

    Args:
        root: Root of the worker container's private cgroup v2 mount.

    Returns:
        Current memory in bytes and CPU time in microseconds. Each missing or
        invalid counter is independently unavailable. Never use host totals.
    """
    try:
        memory = int((root / "memory.current").read_bytes())
    except (OSError, ValueError):
        memory = None
    try:
        fields = (root / "cpu.stat").read_bytes().splitlines()
        usage = next(line for line in fields if line.startswith(b"usage_usec "))
        cpu = int(usage.removeprefix(b"usage_usec "))
    except (OSError, ValueError, StopIteration):
        cpu = None
    return (
        memory if memory is not None and memory >= 0 else None,
        cpu if cpu is not None and cpu >= 0 else None,
    )


async def report_worker_activity(
    jobs: JobStore, loops: Mapping[asyncio.Task[None], ProcessingWorker]
) -> None:
    """Publish one observation per interval until all worker loops stop.

    Args:
        jobs: Queue store accepting the current supervisor report.
        loops: Worker tasks and their individual queue or heartbeat check-ins.
            The task group that runs the workers owns cancellation.

    Raises:
        asyncio.CancelledError: When the worker supervisor shuts down.
    """
    previous_cpu = None
    previous_time = monotonic()
    root = Path("/sys/fs/cgroup")
    try:
        private = Path("/proc/self/cgroup").read_bytes().strip() == b"0::/"
    except OSError:
        private = False
    while True:
        memory, cpu = (
            await asyncio.to_thread(read_container_counters, root)
            if private
            else (None, None)
        )
        now = monotonic()
        cores = None
        if cpu is not None and previous_cpu is not None and cpu >= previous_cpu:
            cores = (cpu - previous_cpu) / 1_000_000 / (now - previous_time)
        previous_cpu, previous_time = cpu, now
        ages = [
            now - worker.last_check_in
            for task, worker in loops.items()
            if not task.done()
        ]
        try:
            await asyncio.to_thread(jobs.record_worker_report, ages, memory, cores)
        except ProcessingError:
            logging.getLogger(__name__).warning(
                "Could not save Processing worker status"
            )
        _, pending = await asyncio.wait(
            loops, timeout=max(0.0, WORKER_REPORT_SECONDS - (monotonic() - now))
        )
        if not pending:
            return

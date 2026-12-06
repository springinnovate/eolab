"""Exercise CPU limits at the native process and application read boundaries."""

import asyncio
from collections.abc import AsyncIterator
from concurrent.futures import ThreadPoolExecutor
from concurrent.futures.process import BrokenProcessPool
from contextlib import asynccontextmanager
import json
import os
from pathlib import Path
import subprocess
import sys

import pytest

from eolab_app.execution.bounded_process import ProcessResultWriter, run_bounded_process
from eolab_app.execution.request_workers import (
    CpuLimitedRequestSlots,
    NativeReadStop,
    run_worker_read,
)
from eolab_app.execution.reusable_process import ReusableProcess
from eolab_infrastructure.worker_cpus import (
    WorkerThreadPool,
    configured_worker_cpu_masks,
    worker_cpu_scope,
)
from eolab_jobs.scheduling import Urgency


def _allowed_cpus() -> set[int]:
    """Return the logical CPUs on which the calling Linux thread can run."""
    return os.sched_getaffinity(0)


def _inspect_worker() -> tuple[int, set[int], set[int], set[int]]:
    """Return this process's ID and CPU sets for it, a thread and a subprocess."""
    with ThreadPoolExecutor(max_workers=1) as threads:
        thread_mask = threads.submit(_allowed_cpus).result()
    child = subprocess.check_output(
        [sys.executable, "-c", "import os; print(*sorted(os.sched_getaffinity(0)))"],
        text=True,
    )
    return os.getpid(), _allowed_cpus(), thread_mask, set(map(int, child.split()))


def _inspect_native_child(writer: ProcessResultWriter) -> None:
    """Send the worker and descendant CPU sets to its real process supervisor.

    Args:
        writer: The supervisor's result pipe.
    """
    writer.put(_inspect_worker())


def _wait_for_stop(started: Path, stop: NativeReadStop) -> int:
    """Report process exit after observing an application request's stop signal.

    Args:
        started: Marker written after the native reader starts.
        stop: Cancellation signal owned by the application.

    Returns:
        The reader process ID.
    """
    started.touch()
    if not stop.wait(10) or not stop.is_set():
        raise TimeoutError("Reader did not see cancellation")
    return os.getpid()


class _GrantedSlots:
    """Give test operations already-admitted slots for testing executor behavior."""

    worker_count = 4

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
        """Yield an admitted operation using the request-slot contract.

        Args:
            operation: Operation assigned a slot.
            wait_seconds: Queue deadline.
            max_waiting: Optional waiting limit.
            urgency: Start class.
            scheduling_group: Optional scheduling identity.

        Yields:
            A slot until the caller finishes.
        """
        yield


@pytest.mark.skipif(
    sys.platform != "linux", reason="CPU affinity is a Linux deployment contract"
)
def test_four_workers_keep_independent_cpu_masks(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """Check four simultaneous app readers and both Processing process lifecycles.

    Args:
        monkeypatch: Configure two CPUs per worker.
        tmp_path: Marker for cancellation across the real reader process boundary.
    """
    monkeypatch.setenv("EOLAB_CPUS_PER_WORKER", "2")
    original = _allowed_cpus()
    masks = configured_worker_cpu_masks(4)
    slots = CpuLimitedRequestSlots(_GrantedSlots(), masks)
    assert all(len(mask) == min(2, len(original)) for mask in masks)
    assert len(set.union(*(set(mask) for mask in masks))) == min(8, len(original))

    async def scenario() -> None:
        """Run real readers concurrently and compare their effective CPU sets."""
        asyncio.get_running_loop().set_default_executor(WorkerThreadPool())
        all_ready = asyncio.Barrier(4)

        async def read() -> tuple[int, set[int], set[int], set[int]]:
            """Read this worker's CPU set while all four requests hold their slots."""
            async with slots.acquire("test.read", None):
                await all_ready.wait()
                return await run_worker_read(_inspect_worker)

        try:
            results = await asyncio.gather(*(read() for _ in masks))
            assert len({pid for pid, *_ in results}) == 4
            assert {frozenset(mask) for _, mask, _, _ in results} == set(masks)
            assert all(mask == thread == child for _, mask, thread, child in results)
            assert _allowed_cpus() == original

            with worker_cpu_scope(masks[0]):
                assert await asyncio.to_thread(_allowed_cpus) == masks[0]
                reusable = ReusableProcess((_inspect_native_child,))
                try:
                    reusable.warm()
                    for _ in range(2):
                        _, *seen = await reusable.run(_inspect_native_child, (), 20)
                        assert all(mask == masks[0] for mask in seen)
                finally:
                    await reusable.close()
                _, *seen = await run_bounded_process(_inspect_native_child, (), 20)
                assert all(mask == masks[0] for mask in seen)

            async with slots.acquire("test.cancel", None):
                stop = NativeReadStop()
                marker = tmp_path / "started"
                running = asyncio.create_task(
                    run_worker_read(_wait_for_stop, marker, stop)
                )
                async with asyncio.timeout(15):
                    while not marker.exists():
                        await asyncio.sleep(0.01)
                    stop.set()
                    stopped_pid = await running
                assert stopped_pid == await run_worker_read(os.getpid)
                with pytest.raises(BrokenProcessPool):
                    await run_worker_read(os._exit, 1)
            async with slots.acquire("test.after-crash", None):
                restarted_pid, mask, thread, child = await run_worker_read(
                    _inspect_worker
                )
                assert restarted_pid != stopped_pid
                assert mask == thread == child
                assert frozenset(mask) in masks
            assert await asyncio.to_thread(_allowed_cpus) == original
        finally:
            await slots.close()

    asyncio.run(scenario())


@pytest.mark.parametrize("invalid", ["", "0", "-1", "1.5", "two"])
def test_invalid_cpu_setting_fails_startup(
    monkeypatch: pytest.MonkeyPatch, invalid: str
) -> None:
    """Reject invalid CPU allowances when deployment configuration is loaded.

    Args:
        monkeypatch: Set the deployment input.
        invalid: A value that cannot specify a positive whole number of CPUs.
    """
    monkeypatch.setenv("EOLAB_CPUS_PER_WORKER", invalid)
    with pytest.raises(ValueError, match="EOLAB_CPUS_PER_WORKER"):
        configured_worker_cpu_masks(4)


@pytest.mark.skipif(sys.platform != "linux", reason="Jobs deploys on Linux")
def test_jobs_image_assigns_cpus_to_the_process_and_its_descendants(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Run the Jobs image entry point and inspect a thread and a child process.

    Args:
        monkeypatch: Configure one allowed CPU and the source checkout's packages.
    """
    root = Path(__file__).resolve().parents[1]
    jobs = root / "services/jobs"
    entrypoint = next(
        line.removeprefix("ENTRYPOINT ")
        for line in (jobs / "Dockerfile").read_text().splitlines()
        if line.startswith("ENTRYPOINT ")
    )
    # The image's mount check precedes the command and requires a Docker bind mount.
    mount_check, *launcher = json.loads(entrypoint)
    assert mount_check.endswith("/require-read-only-scan-source")
    monkeypatch.setenv("EOLAB_CPUS_PER_WORKER", "1")
    monkeypatch.setenv(
        "PATH", os.pathsep.join((str(Path(sys.executable).parent), os.environ["PATH"]))
    )
    monkeypatch.setenv(
        "PYTHONPATH", os.pathsep.join(map(str, (root / "src", root / "tests")))
    )
    probe = (
        "import json; from test_worker_cpu_capacity import _inspect_worker; "
        "print(json.dumps([sorted(mask) for mask in _inspect_worker()[1:]]))"
    )
    output = subprocess.check_output(
        [*launcher, sys.executable, "-c", probe],
        cwd=jobs,
        text=True,
        timeout=20,
    )
    expected = [min(_allowed_cpus())]
    assert json.loads(output) == [expected, expected, expected]

"""Real reusable native children: acknowledgement, cancellation and isolation."""

import asyncio
import os
from multiprocessing import active_children
from pathlib import Path
import time
import sys

import pytest

from eolab_app.execution.bounded_process import (
    ProcessDeadlineError,
    ProcessResultWriter,
)
from eolab_app.execution.reusable_process import ReusableProcess


def echo(writer, value):
    """Return process identity and an arbitrary payload.

    Args:
        writer: Single-result capture supplied by the supervisor.
        value: Picklable test payload.
    """
    writer.put((os.getpid(), value))


def slow(writer, marker, seconds=2):
    """Emit early, then continue native work to test the completion boundary.

    Args:
        writer: Result capture that must wait until this function returns.
        marker: Path recording execution and subsequent completion.
        seconds: Delay after the early result.
    """
    marker.write_text(str(os.getpid()))
    writer.put("early")
    time.sleep(seconds)
    marker.with_suffix(".finished").write_text("finished")


def crash(writer):
    """Exit without a result, as a failed native library might.

    Args:
        writer: Unused result capture.
    """
    os._exit(9)


async def started(path):
    """Wait for real child work, excluding platform-dependent spawn latency.

    Args:
        path: Marker written when the child enters its operation.
    """
    async with asyncio.timeout(10):
        while not path.exists():
            await asyncio.sleep(0.01)


def test_reuses_process_beyond_one_hundred_operations() -> None:
    """Keep the process warm without retaining earlier payloads or restarting by count."""

    async def scenario() -> None:
        """Cross the former count limit and verify each response and process identity."""
        lane = ReusableProcess((echo,))
        lane.warm()
        try:
            first = await lane.run(echo, (b"x" * 2_000_000,), 10)
            assert len(first[1]) == 2_000_000
            for number in range(2, 111):
                result = await lane.run(echo, (number,), 10)
                assert result == (first[0], number)
        finally:
            await lane.close()
        with pytest.raises(RuntimeError):
            await lane.run(echo, ("closed",), 10)

    asyncio.run(scenario())


def test_result_acknowledges_full_return_not_early_put(tmp_path: Path):
    """A result cannot free native admission while target cleanup still runs.

    Args:
        tmp_path: Child completion evidence.
    """

    async def scenario():
        """Wait through work occurring after put, then inspect the completed marker."""
        lane = ReusableProcess((slow,))
        marker = tmp_path / "operation"
        try:
            result = await lane.run(slow, (marker, 0.1), 10)
            assert result == "early"
            assert marker.with_suffix(".finished").exists()
        finally:
            await lane.close()

    asyncio.run(scenario())


@pytest.mark.parametrize("mode", ["cancel", "deadline", "crash", "close"])
def test_failure_stops_old_work_before_replacement(tmp_path: Path, mode: str):
    """Replace failed children, never overlapping unfinished native operations.

    Args:
        tmp_path: Child liveness/completion markers.
        mode: Failure boundary being exercised.
    """

    async def scenario():
        """Enter real native work, interrupt it, and exercise a fresh child."""
        lane = ReusableProcess((echo, slow, crash))
        try:
            first = await lane.run(echo, ("ready",), 10)
            if mode == "crash":
                with pytest.raises(ProcessDeadlineError):
                    await lane.run(crash, (), 10)
            else:
                marker = tmp_path / mode
                task = asyncio.create_task(
                    lane.run(slow, (marker,), 0.15 if mode == "deadline" else 10)
                )
                await started(marker)
                with pytest.raises(RuntimeError):
                    await lane.run(echo, ("overlap",), 10)
                if mode == "close":
                    await lane.close()
                elif mode == "cancel":
                    task.cancel()
                with pytest.raises(
                    ProcessDeadlineError
                    if mode == "deadline"
                    else asyncio.CancelledError
                ):
                    await task
                assert not marker.with_suffix(".finished").exists()
            if mode != "close":
                assert first[0] not in {child.pid for child in active_children()}
                second = await lane.run(echo, ("replacement",), 10)
                assert first[0] != second[0]
            await asyncio.sleep(0.05)
            assert not list(tmp_path.glob("*.finished"))
        finally:
            await lane.close()

    asyncio.run(scenario())


def test_shutdown_during_startup_and_between_calls() -> None:
    """Close also reaps children before their readiness reader starts."""

    async def scenario() -> None:
        """Close both an unready child and an idle child after its first result."""
        lane = ReusableProcess((echo,))
        lane.warm()
        await lane.close()
        assert lane.child is None
        lane = ReusableProcess((echo,))
        await lane.run(echo, ("last",), 10)
        await lane.close()
        await asyncio.sleep(0)
        assert lane.child is None

    asyncio.run(scenario())


@pytest.mark.parametrize("cancel", [False, True])
def test_operation_without_deadline_still_obeys_cancellation(
    tmp_path: Path, cancel: bool
) -> None:
    """Unlimited-duration calls complete normally or stop before releasing their child.

    Args:
        tmp_path: Native execution markers.
        cancel: Whether to stop the calculation after it starts.
    """

    async def scenario() -> None:
        """Run native work with no total deadline and verify its completion boundary."""
        lane = ReusableProcess((slow, echo))
        marker = tmp_path / "unlimited"
        try:
            task = asyncio.create_task(
                lane.run(slow, (marker, 0.1 if not cancel else 30), None)
            )
            await started(marker)
            pid = int(marker.read_text())
            if cancel:
                task.cancel()
                with pytest.raises(asyncio.CancelledError):
                    await task
                assert pid not in {child.pid for child in active_children()}
                assert not marker.with_suffix(".finished").exists()
            else:
                assert await task == "early"
                assert marker.with_suffix(".finished").exists()
            assert (await lane.run(echo, ("next",), None))[1] == "next"
        finally:
            await lane.close()

    asyncio.run(scenario())


def supervisor_exiting_during_native_work(marker: Path, reusable: bool) -> None:
    """Simulate abrupt supervisor death while its native child is still executing.

    Args:
        marker: File containing the native PID after execution starts.
        reusable: Select the reused or one-call process mechanism.
    """
    from eolab_app.execution.bounded_process import run_bounded_process

    async def scenario() -> None:
        """Exit without Python cleanup after the child confirms it has started."""
        if reusable:
            lane = ReusableProcess((slow,))
            task = asyncio.create_task(lane.run(slow, (marker, 60), None))
        else:
            task = asyncio.create_task(run_bounded_process(slow, (marker, 60), None))
        await started(marker)
        os._exit(17)
        await task

    asyncio.run(scenario())


@pytest.mark.skipif(
    sys.platform != "linux", reason="Linux parent-death signal contract"
)
@pytest.mark.parametrize("reusable", [False, True])
def test_supervisor_death_stops_native_work_without_deadline(
    tmp_path: Path, reusable: bool
) -> None:
    """Abrupt worker death cannot leave an unlimited native calculation running.

    Args:
        tmp_path: Child PID and completion markers.
        reusable: Exercise both existing native execution mechanisms.
    """
    from multiprocessing import get_context
    import signal

    marker = tmp_path / "orphan"
    supervisor = get_context("spawn").Process(
        target=supervisor_exiting_during_native_work, args=(marker, reusable)
    )
    supervisor.start()
    native_pid = None
    try:
        supervisor.join(15)
        assert supervisor.exitcode == 17
        native_pid = int(marker.read_text())
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline:
            status = Path(f"/proc/{native_pid}/stat")
            if not status.exists() or status.read_text().split()[2] == "Z":
                native_pid = None
                break
            time.sleep(0.01)
        else:
            pytest.fail("Native work survived its supervisor")
        assert not marker.with_suffix(".finished").exists()
    finally:
        if supervisor.is_alive():
            supervisor.kill()
        supervisor.join()
        supervisor.close()
        if native_pid is not None:
            try:
                os.kill(native_pid, signal.SIGKILL)
            except ProcessLookupError:
                pass


def test_startup_deadline_reaps_unready_child():
    """An interpreter that cannot become ready in time holds no native capacity."""

    async def scenario():
        """Force startup expiration before a spawned interpreter can initialize."""
        lane = ReusableProcess((echo,), startup_seconds=0.000001)
        try:
            with pytest.raises(ProcessDeadlineError):
                await lane.run(echo, ("unready",), 10)
        finally:
            await lane.close()
        assert lane.child is None

    asyncio.run(scenario())


@pytest.mark.skipif(sys.platform != "linux", reason="Linux RSS recycling policy")
def test_parent_memory_does_not_recycle_small_child() -> None:
    """Reuse a small worker even when its parent exceeds the recycling threshold."""

    async def scenario() -> None:
        """Keep parent pages resident while two calls use the same small worker."""
        recycle_bytes = 128 * 1024**2
        parent_memory = bytearray(160 * 1024**2)
        parent_memory[::4096] = b"x" * (len(parent_memory) // 4096)
        status = Path("/proc/self/status").read_text(encoding="ascii")
        rss = next(line for line in status.splitlines() if line.startswith("VmRSS:"))
        assert int(rss.split()[1]) * 1024 > recycle_bytes
        lane = ReusableProcess((echo,), recycle_bytes=recycle_bytes)
        try:
            first = await lane.run(echo, ("first",), 10)
            second = await lane.run(echo, ("second",), 10)
            assert first[0] == second[0]
            assert parent_memory[0] == ord("x")
        finally:
            await lane.close()

    asyncio.run(scenario())


@pytest.mark.skipif(sys.platform != "linux", reason="Linux RSS recycling policy")
def test_peak_memory_recycles_process() -> None:
    """Crossing the RSS threshold retires the process before the next request."""

    async def scenario() -> None:
        """Use a one-byte threshold so even an empty interpreter must recycle."""
        lane = ReusableProcess((echo,), recycle_bytes=1)
        try:
            first = await lane.run(echo, ("first",), 10)
            second = await lane.run(echo, ("second",), 10)
            assert first[0] != second[0]
        finally:
            await lane.close()
        await asyncio.sleep(0)
        assert lane.child is None

    asyncio.run(scenario())


def report_address_space_limit(writer: ProcessResultWriter) -> None:
    """Return the real Linux limit from inside the supervised child.

    Args:
        writer: Native supervisor's result channel.
    """
    import resource

    writer.put(resource.getrlimit(resource.RLIMIT_AS))


@pytest.mark.skipif(
    sys.platform != "linux", reason="Linux native address-space contract"
)
def test_native_memory_reservation_has_an_os_limit() -> None:
    """Preparation and execution share an enforced child address-space ceiling."""

    async def scenario() -> None:
        """Inspect the limit over the real process pipe."""
        ceiling = 2 * 1024**3
        native = ReusableProcess(
            (report_address_space_limit,), address_space_bytes=ceiling
        )
        try:
            result = await native.run(report_address_space_limit, (), 15)
            assert result == (ceiling, ceiling)
        finally:
            await native.close()

    asyncio.run(scenario())

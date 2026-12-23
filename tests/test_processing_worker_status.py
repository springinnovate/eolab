"""Verify worker diagnostics independently of the shared job scheduler."""

import asyncio
from pathlib import Path
from unittest.mock import AsyncMock, Mock

import pytest

from eolab_app.processing import worker_status
from eolab_app.processing.models import ProcessingError


def test_container_counters_can_be_missing_independently(tmp_path: Path) -> None:
    """Read the container charge and cumulative CPU time without host fallbacks.

    Args:
        tmp_path: Stand-in for a private cgroup v2 mount.
    """
    memory = tmp_path / "memory.current"
    cpu = tmp_path / "cpu.stat"
    memory.write_text("1048576\n")
    assert worker_status.read_container_counters(tmp_path) == (1048576, None)
    cpu.write_text("system_usec 30\nusage_usec 100\nuser_usec 70\n")
    assert worker_status.read_container_counters(tmp_path) == (1048576, 100)
    memory.write_text("unavailable")
    assert worker_status.read_container_counters(tmp_path) == (None, 100)
    memory.write_text("0\n")
    cpu.write_text("usage_usec -1\n")
    assert worker_status.read_container_counters(tmp_path) == (0, None)


def test_reporter_recovers_without_touching_running_work(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Measure CPU over two seconds and retry on time after a slow failed write.

    Args:
        monkeypatch: Supply a private mount, two deterministic samples and a
            worker that stops after the second report.
    """
    monkeypatch.setattr(
        worker_status,
        "Path",
        Mock(return_value=Mock(read_bytes=Mock(return_value=b"0::/\n"))),
    )
    monkeypatch.setattr(
        worker_status,
        "read_container_counters",
        Mock(side_effect=[(500, 100), (None, 3000100)]),
    )
    monkeypatch.setattr(
        worker_status, "monotonic", Mock(side_effect=[0, 5, 5.25, 7, 7])
    )
    jobs = Mock()
    jobs.record_worker_report.side_effect = [ProcessingError("db", "Unavailable"), None]
    task = Mock(done=Mock(return_value=False))
    wait = AsyncMock(side_effect=[(set(), {task}), ({task}, set())])
    monkeypatch.setattr(asyncio, "wait", wait)
    asyncio.run(
        worker_status.report_worker_activity(jobs, {task: Mock(last_check_in=4)})
    )
    first, second = jobs.record_worker_report.call_args_list
    assert first.args == ([1], 500, None)
    assert second.args == ([3], None, 1.5)
    assert [call.kwargs["timeout"] for call in wait.await_args_list] == [1.75, 2]
    task.cancel.assert_not_called()

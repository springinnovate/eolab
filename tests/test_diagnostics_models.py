"""Test pure rendering-state classification and response construction."""

from dataclasses import replace
from datetime import datetime, timezone

import pytest

from eolab_app.diagnostics.metrics import JvmMetrics
from eolab_app.diagnostics.models import build_available_rendering_diagnostics
from eolab_app.diagnostics.tracker import GetMapSnapshot
from eolab_app.rendering.render_queue import GeoServerRenderQueue


BASE_JVM_METRICS = JvmMetrics(
    heap_used_bytes=256,
    heap_committed_bytes=512,
    heap_max_bytes=1024,
    process_cpu_load_ratio=0.125,
    garbage_collection_count=42,
    garbage_collection_seconds=0.361,
    live_threads=42,
    uptime_seconds=3600.5,
)
BASE_REQUEST_SNAPSHOT = GetMapSnapshot(
    active=0,
    concurrency_limit=2,
    completed=0,
    latest_seconds=None,
    recent_failures=0,
    recent_window_size=0,
)
EMPTY_QUEUE = GeoServerRenderQueue(2).snapshot()


@pytest.mark.parametrize(
    ("jvm_metrics", "request_snapshot", "expected_state"),
    (
        (BASE_JVM_METRICS, BASE_REQUEST_SNAPSHOT, "ready"),
        (
            BASE_JVM_METRICS,
            replace(BASE_REQUEST_SNAPSHOT, active=5),
            "ready",
        ),
        (
            BASE_JVM_METRICS,
            replace(BASE_REQUEST_SNAPSHOT, active=1),
            "ready",
        ),
        (
            replace(BASE_JVM_METRICS, process_cpu_load_ratio=0.8),
            BASE_REQUEST_SNAPSHOT,
            "ready",
        ),
        (
            replace(
                BASE_JVM_METRICS,
                heap_used_bytes=900,
                heap_committed_bytes=900,
                heap_max_bytes=1000,
            ),
            BASE_REQUEST_SNAPSHOT,
            "ready",
        ),
        (
            BASE_JVM_METRICS,
            replace(BASE_REQUEST_SNAPSHOT, recent_failures=1, recent_window_size=1),
            "ready",
        ),
    ),
    ids=(
        "ready", "shared-callers", "active-request", "high-cpu", "high-heap", "failed-map",
    ),
)
def test_build_available_rendering_diagnostics_classifies_current_state(
    jvm_metrics: JvmMetrics,
    request_snapshot: GetMapSnapshot,
    expected_state: str,
) -> None:
    """Separate queue pressure from callers, failures and resource spikes."""
    diagnostics = build_available_rendering_diagnostics(
        datetime(2026, 8, 22, tzinfo=timezone.utc),
        jvm_metrics,
        request_snapshot,
        EMPTY_QUEUE,
        high_heap=False,
    )

    assert diagnostics.state == expected_state
    assert diagnostics.metrics.heap.used_percent == pytest.approx(
        jvm_metrics.heap_used_bytes / jvm_metrics.heap_max_bytes * 100
    )
    assert diagnostics.metrics.cpu.process_load_percent == pytest.approx(
        jvm_metrics.process_cpu_load_ratio * 100
    )
    assert diagnostics.metrics.requests.active_get_map == request_snapshot.active


@pytest.mark.parametrize(
    ("waiting", "capacity", "duration", "age", "expected"),
    [
        (0, 0, 2.0, 0.0, "ready"),
        (63, 64, 2.0, 0.1, "queued"),
        (64, 64, 1.0, 0.1, "pressure"),
        (0, 64, 2.001, 0.1, "pressure"),
        (0, 64, 2.001, 3.0, "ready"),
    ],
)
def test_queue_pressure_and_recovery(
    waiting: int, capacity: int, duration: float, age: float, expected: str,
) -> None:
    """Warn at capacity or strictly over two seconds, then age out old renders."""
    queue = replace(
        EMPTY_QUEUE, waiting=waiting, capacity=capacity,
        latest_render_seconds=duration, latest_age_seconds=age,
    )
    result = build_available_rendering_diagnostics(
        queue.observed_at, BASE_JVM_METRICS, BASE_REQUEST_SNAPSHOT, queue, False,
    )
    assert result.state == expected
    assert result.metrics.queue.latest_render_seconds == duration
    assert result.metrics.queue.slow_render_seconds == (
        duration if duration > 2 and age < 3 else None
    )

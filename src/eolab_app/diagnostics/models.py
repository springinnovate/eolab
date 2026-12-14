"""Strict browser-visible rendering diagnostics response models."""

from datetime import datetime
from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field, FiniteFloat

from eolab_app.diagnostics.metrics import JvmMetrics
from eolab_app.diagnostics.tracker import (
    RECENT_GET_MAP_LIMIT,
    GetMapSnapshot,
)
from eolab_app.rendering.ports import RenderQueueSnapshot


SLOW_RENDER_SECONDS = 2.0
RECENT_RENDER_SECONDS = 3.0


class _StrictModel(BaseModel):
    """Forbid accidental additions to the browser-visible contract."""

    model_config = ConfigDict(extra="forbid", populate_by_name=True)


class HeapDiagnostics(_StrictModel):
    """Current Java heap values reported by the JVM."""

    used_bytes: int = Field(alias="usedBytes", ge=0)
    committed_bytes: int = Field(alias="committedBytes", ge=0)
    max_bytes: int = Field(alias="maxBytes", gt=0)
    used_percent: FiniteFloat = Field(alias="usedPercent", ge=0, le=100)


class CpuDiagnostics(_StrictModel):
    """Current GeoServer JVM process CPU utilization."""

    process_load_percent: FiniteFloat = Field(
        alias="processLoadPercent",
        ge=0,
        le=100,
    )


class GarbageCollectionDiagnostics(_StrictModel):
    """Cumulative JVM garbage-collection work."""

    count: int = Field(ge=0)
    seconds: FiniteFloat = Field(ge=0)


class ThreadDiagnostics(_StrictModel):
    """Current live JVM thread count."""

    live: int = Field(ge=0)


class GetMapDiagnostics(_StrictModel):
    """Bounded process-local observations from EOLab's WMS proxy."""

    active_get_map: int = Field(alias="activeGetMap", ge=0)
    concurrency_limit: int = Field(alias="concurrencyLimit", gt=0)
    completed_get_map: int = Field(alias="completedGetMap", ge=0)
    latest_get_map_seconds: FiniteFloat | None = Field(
        alias="latestGetMapSeconds",
        default=None,
        ge=0,
    )
    recent_get_map_failures: int = Field(alias="recentGetMapFailures", ge=0)
    recent_window_size: int = Field(
        alias="recentWindowSize",
        ge=0,
        le=RECENT_GET_MAP_LIMIT,
    )


class QueueDiagnostics(_StrictModel):
    """Distinct operations in this EOLab process, sampled on every poll.

    The drop counter resets at startedAt. Render times exclude queue wait and
    inspections. Only an active or recently finished slow render raises an alert.
    """

    started_at: datetime = Field(alias="startedAt")
    observed_at: datetime = Field(alias="observedAt")
    running: int = Field(ge=0)
    waiting: int = Field(ge=0)
    capacity: int = Field(ge=0)
    dropped: int = Field(ge=0)
    latest_render_seconds: FiniteFloat | None = Field(alias="latestRenderSeconds", ge=0)
    slow_render_seconds: FiniteFloat | None = Field(
        alias="slowRenderSeconds", gt=SLOW_RENDER_SECONDS,
    )


class RenderingMetrics(_StrictModel):
    """Allowlisted rendering metrics exposed to the browser."""

    heap: HeapDiagnostics
    cpu: CpuDiagnostics
    garbage_collection: GarbageCollectionDiagnostics = Field(
        alias="garbageCollection"
    )
    threads: ThreadDiagnostics
    uptime_seconds: FiniteFloat = Field(alias="uptimeSeconds", ge=0)
    requests: GetMapDiagnostics
    queue: QueueDiagnostics


class AvailableRenderingDiagnostics(_StrictModel):
    """Complete current diagnostics for an available rendering service."""

    state: Literal["ready", "queued", "high_heap", "pressure"]
    observed_at: datetime = Field(alias="observedAt")
    metrics: RenderingMetrics


class UnavailableRenderingDiagnostics(_StrictModel):
    """Stable response when current rendering diagnostics cannot be trusted."""

    state: Literal["unavailable", "down"]
    observed_at: datetime = Field(alias="observedAt")
    metrics: None = None


RenderingDiagnostics = Annotated[
    AvailableRenderingDiagnostics | UnavailableRenderingDiagnostics,
    Field(discriminator="state"),
]


def build_available_rendering_diagnostics(
    observed_at: datetime,
    jvm_metrics: JvmMetrics,
    request_snapshot: GetMapSnapshot,
    queue: RenderQueueSnapshot,
    high_heap: bool,
) -> AvailableRenderingDiagnostics:
    """Classify validated observations into the browser response model.

    Args:
        observed_at: UTC time at which the internal probes began.
        jvm_metrics: Validated allowlisted JVM measurements.
        request_snapshot: Current bounded WMS GetMap observations.
        queue: Distinct upstream work at response time.
        high_heap: Whether separate JVM observations show sustained pressure.

    Returns:
        Current delivery pressure, load or readiness and their measurements.
    """
    heap_used_percent = (
        jvm_metrics.heap_used_bytes / jvm_metrics.heap_max_bytes * 100
    )
    process_cpu_load_percent = jvm_metrics.process_cpu_load_ratio * 100
    longest = queue.longest_running_seconds or 0.0
    if (
        queue.latest_age_seconds is not None
        and queue.latest_age_seconds < RECENT_RENDER_SECONDS
    ):
        longest = max(longest, queue.latest_render_seconds or 0.0)
    slow_render = longest if longest > SLOW_RENDER_SECONDS else None
    if (queue.capacity > 0 and queue.waiting == queue.capacity) or slow_render:
        state = "pressure"
    elif high_heap:
        state = "high_heap"
    elif queue.waiting:
        state = "queued"
    else:
        state = "ready"

    return AvailableRenderingDiagnostics(
        state=state,
        observed_at=observed_at,
        metrics=RenderingMetrics(
            heap=HeapDiagnostics(
                used_bytes=jvm_metrics.heap_used_bytes,
                committed_bytes=jvm_metrics.heap_committed_bytes,
                max_bytes=jvm_metrics.heap_max_bytes,
                used_percent=heap_used_percent,
            ),
            cpu=CpuDiagnostics(
                process_load_percent=process_cpu_load_percent,
            ),
            garbage_collection=GarbageCollectionDiagnostics(
                count=jvm_metrics.garbage_collection_count,
                seconds=jvm_metrics.garbage_collection_seconds,
            ),
            threads=ThreadDiagnostics(live=jvm_metrics.live_threads),
            uptime_seconds=jvm_metrics.uptime_seconds,
            queue=QueueDiagnostics(
                started_at=queue.started_at,
                observed_at=queue.observed_at,
                running=queue.running,
                waiting=queue.waiting,
                capacity=queue.capacity,
                dropped=queue.dropped,
                latest_render_seconds=queue.latest_render_seconds,
                slow_render_seconds=slow_render,
            ),
            requests=GetMapDiagnostics(
                active_get_map=request_snapshot.active,
                concurrency_limit=request_snapshot.concurrency_limit,
                completed_get_map=request_snapshot.completed,
                latest_get_map_seconds=request_snapshot.latest_seconds,
                recent_get_map_failures=request_snapshot.recent_failures,
                recent_window_size=request_snapshot.recent_window_size,
            ),
        ),
    )

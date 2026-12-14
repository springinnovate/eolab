"""Test diagnostics probes, bounds, cancellation, and caching."""

import asyncio

import httpx2
import pytest

from eolab_app.diagnostics.metrics import RenderingDiagnosticsError
from eolab_app.diagnostics.service import (
    DIAGNOSTICS_STREAM_CHUNK_BYTES,
    RenderingDiagnosticsService,
    _read_bounded_response,
)
from eolab_app.diagnostics.tracker import GetMapRequestTracker
from eolab_app.rendering.render_queue import GeoServerRenderQueue
from tests.diagnostics_support import VALID_METRICS


def test_bounded_response_rejects_one_oversized_stream_chunk() -> None:
    """Bound decoded chunks even when the internal server omits body length."""

    class RecordingResponse:
        headers = {}

        def __init__(self) -> None:
            self.requested_chunk_size = None

        async def aiter_bytes(self, chunk_size=None):
            self.requested_chunk_size = chunk_size
            yield b"x" * 100

    async def read_response() -> None:
        response = RecordingResponse()
        with pytest.raises(RenderingDiagnosticsError, match="too large"):
            await _read_bounded_response(response, maximum_bytes=16)
        assert response.requested_chunk_size == DIAGNOSTICS_STREAM_CHUNK_BYTES

    asyncio.run(read_response())


def test_failed_diagnostics_probe_cancels_its_sibling() -> None:
    """Do not leave the other internal probe running after one has failed."""
    readiness_started = asyncio.Event()
    readiness_cancelled = asyncio.Event()

    async def run_diagnostics() -> str:
        async with httpx2.AsyncClient() as client:
            service = RenderingDiagnosticsService(
                client,
                "http://geoserver:9404/metrics",
                "http://geoserver:8080/geoserver",
                GetMapRequestTracker(2),
                GeoServerRenderQueue(2).snapshot,
            )

            async def fail_metrics() -> str:
                await readiness_started.wait()
                raise RenderingDiagnosticsError("metrics failed")

            async def wait_for_wms() -> None:
                readiness_started.set()
                try:
                    await asyncio.Future()
                except asyncio.CancelledError:
                    readiness_cancelled.set()
                    raise

            service._load_metrics_document = fail_metrics
            service._probe_wms_readiness = wait_for_wms
            return (await service.get()).state

    assert asyncio.run(run_diagnostics()) == "unavailable"
    assert readiness_cancelled.is_set()


def test_diagnostics_cache_never_substitutes_stale_values_after_failed_refresh(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Coalesce near-term polls but report a failed current refresh unavailable."""
    clock = [0.0]
    exporter_is_available = [True]
    request_count = 0

    monkeypatch.setattr(
        "eolab_app.diagnostics.service.time.monotonic",
        lambda: clock[0],
    )

    def diagnostics_response(request: httpx2.Request) -> httpx2.Response:
        nonlocal request_count
        request_count += 1
        if request.url.port == 9404:
            if not exporter_is_available[0]:
                raise httpx2.ConnectError("private failure", request=request)
            return httpx2.Response(
                200,
                text=VALID_METRICS,
                headers={"content-type": "text/plain"},
            )
        return httpx2.Response(200, text="<WMS_Capabilities/>")

    async def sample_three_times() -> tuple[str, str, str]:
        async with httpx2.AsyncClient(
            transport=httpx2.MockTransport(diagnostics_response),
        ) as client:
            service = RenderingDiagnosticsService(
                client,
                "http://geoserver:9404/metrics",
                "http://geoserver:8080/geoserver",
                GetMapRequestTracker(2),
                GeoServerRenderQueue(2).snapshot,
            )
            first_state = (await service.get()).state
            exporter_is_available[0] = False
            clock[0] = 4.0
            cached_state = (await service.get()).state
            clock[0] = 6.0
            refreshed_state = (await service.get()).state
        return first_state, cached_state, refreshed_state

    assert asyncio.run(sample_three_times()) == (
        "ready",
        "ready",
        "unavailable",
    )
    assert request_count == 4


@pytest.mark.parametrize(("wms_status", "state"), [
    (503, "down"), (403, "unavailable"), (0, "down"), (408, "unavailable"),
])
def test_wms_outage_is_distinct_from_unknown(wms_status: int, state: str) -> None:
    """Reserve the outage warning for a WMS service failure."""

    def respond(request: httpx2.Request) -> httpx2.Response:
        """Return the requested WMS status and valid exporter text."""
        if request.url.port == 9404:
            return httpx2.Response(200, text=VALID_METRICS)
        if not wms_status:
            raise httpx2.ConnectError("failed", request=request) from ConnectionRefusedError()
        if wms_status == 408:
            raise httpx2.ReadTimeout("timeout", request=request)
        return httpx2.Response(wms_status)

    async def sample() -> None:
        """Confirm neither failed probe publishes stale readings."""
        async with httpx2.AsyncClient(transport=httpx2.MockTransport(respond)) as client:
            service = RenderingDiagnosticsService(
                client, "http://localhost:9404/metrics", "http://localhost",
                GetMapRequestTracker(2), GeoServerRenderQueue(2).snapshot,
            )
            result = await service.get()
            assert result.metrics is None
            assert result.state == state

    asyncio.run(sample())


def test_distinct_heap_samples_and_current_queue(monkeypatch: pytest.MonkeyPatch) -> None:
    """Refresh queue counts even when many browsers share the same JVM sample."""
    now = 0.0
    heap = 86
    monkeypatch.setattr("eolab_app.diagnostics.service.time.monotonic", lambda: now)

    def respond(request: httpx2.Request) -> httpx2.Response:
        """Return the current heap percentage and healthy WMS readiness."""
        if request.url.port != 9404:
            return httpx2.Response(200, text="<WMS_Capabilities/>")
        document = VALID_METRICS.replace("2.68435456E8", str(heap))
        document = document.replace("5.36870912E8", "100").replace("1.073741824E9", "100")
        return httpx2.Response(200, text=document)

    async def sample() -> None:
        """Observe a slow active image, recovery and the two heap thresholds."""
        nonlocal now, heap
        started = asyncio.Event()
        release = asyncio.Event()
        monkeypatch.setattr("eolab_app.rendering.render_queue.perf_counter", lambda: now)

        async def render() -> httpx2.Response:
            """Hold the render across two reads of the same JVM observation."""
            started.set()
            await release.wait()
            return httpx2.Response(200)

        async with httpx2.AsyncClient(transport=httpx2.MockTransport(respond)) as client:
            queue = GeoServerRenderQueue(2)
            service = RenderingDiagnosticsService(
                client, "http://localhost:9404/metrics", "http://localhost",
                GetMapRequestTracker(2), queue.snapshot,
            )
            first = await service.get()
            assert first.state == "ready"
            task = asyncio.create_task(queue.run(render))
            await started.wait()
            now = 2.0
            assert (await service.get()).state == "ready"
            now = 2.1
            active = await service.get()
            assert active.observed_at == first.observed_at
            assert active.metrics.queue.running == 1
            assert active.metrics.queue.slow_render_seconds == 2.1
            assert active.state == "pressure"
            release.set()
            await task
            for now, heap, expected in [(6, 86, "high_heap"), (12, 80, "high_heap"), (18, 79, "ready")]:
                result = await service.get()
                assert result.state == expected
                assert result.metrics.queue.running == 0

    asyncio.run(sample())

"""Neutral contracts used by the restricted WMS delivery boundary."""

from collections.abc import Awaitable, Callable, Mapping
from dataclasses import dataclass
from datetime import datetime
from typing import Protocol

import httpx2
from eolab_app.calculated_fields import CalculatedField


@dataclass(frozen=True)
class RenderQueueSnapshot:
    """Describe distinct upstream work in one queue, without request identities.

    Slots and waiting places include inspections. Timings cover map images
    from dispatch through the response body. Drops count rejected and expired
    admissions since this queue started, including one per shared operation.
    """

    started_at: datetime
    observed_at: datetime
    running: int
    waiting: int
    capacity: int
    dropped: int
    latest_render_seconds: float | None
    latest_age_seconds: float | None
    longest_running_seconds: float | None


class MapRenderQueue(Protocol):
    """Admit authorized map and inspection HTTP work through shared capacity."""

    async def run(
        self, request: Callable[[], Awaitable[httpx2.Response]],
        *,
        request_key: str | None = None,
        is_map: bool = True,
    ) -> httpx2.Response:
        """Wait for shared GeoServer capacity, then send the supplied request.

        Args:
            request: Deferred upstream GetMap or GetFeatureInfo HTTP operation.
            request_key: Full authorized upstream request identity. Matching keys
                share outstanding work; None requests an independent operation.
                Every caller must authorize before joining. Canceling the last
                caller removes queued work; running work retains its slot and
                remains available to matching callers until its response or deadline.
            is_map: Include GetMap work, but exclude inspections, in render times.

        Returns:
            Completed HTTP response, including upstream error responses.

        Raises:
            RenderQueueUnavailableError: If the queue is full, closed, or expires.
            RenderExecutionTimeoutError: If the admitted request exceeds its deadline.
            httpx2.RequestError: If the upstream transport fails.
            asyncio.CancelledError: If the caller cancels or the queue shuts down.
        """
        ...


class PublishedLayerAuthorization(Protocol):
    """Browser-safe policy returned for one current published layer."""

    def is_style_authorized(self, style_name: str) -> bool:
        """Check whether this source owner approved the requested appearance.

        Args:
            style_name: Public style identity supplied by the client.

        Returns:
            True when the name is approved for this source.
        """
        ...

    def composite_buffer(self, style_definition: Mapping[str, object] | None) -> int:
        """Return the query margin required by an authorized appearance.

        Args:
            style_definition: Definition already checked by build_composite_sld.

        Returns:
            Extra pixels around a map tile to query for symbols or labels.
        """
        ...

    def validate_parameters(
        self,
        operation: str,
        query: Mapping[str, str],
    ) -> None:
        """Validate feature-owned WMS parameters.

        Args:
            operation: Normalized WMS operation.
            query: Normalized, globally bounded query parameters.

        Raises:
            PublishedLayerRequestError: If feature-owned parameters are not
                authorized for this layer.
        """
        ...

    def prepare_query(
        self, operation: str, query: list[tuple[str, str]],
    ) -> list[tuple[str, str]]:
        """Translate authorized public identities into an upstream WMS request.

        Args:
            operation: Validated lowercase WMS operation.
            query: Globally bounded and feature-validated public query entries.

        Returns:
            Server-owned upstream query entries.
        """
        ...

    def composite_interpolation(
        self, style_definition: Mapping[str, object] | None
    ) -> str | None:
        """Return a trusted resampling override for an authorized appearance.

        Args:
            style_definition: Definition already checked by build_composite_sld.

        Returns:
            A GeoServer interpolation name, or None to preserve service default.
        """
        ...

    def prepare_feature_info(self, content: bytes, query: Mapping[str, str]) -> bytes:
        """Apply source-owned attributes to an already authorized inspection response.

        Args:
            content: Bounded native feature-information response.
            query: Original normalized parameters already checked by prepare_query.

        Returns:
            Feature information with the source owner's accepted view attributes.

        Raises:
            PublishedLayerRequestError: If native feature information is malformed.
        """
        ...

    def build_composite_sld(
        self,
        layer_name: str,
        style_name: str,
        style_environment: str | None,
        style_definition: Mapping[str, object] | None,
        opacity: float,
        calculated_fields: tuple[CalculatedField, ...] = (),
    ) -> bytes:
        """Build one authorized layer entry for a composite SLD document.

        Args:
            layer_name: Current workspace-qualified GeoServer layer identity.
            style_name: Feature-owned style identity requested by the browser.
            style_environment: Optional raster dynamic-style environment.
            style_definition: Optional complete feature-owned style definition.
            opacity: Neutral retained-layer opacity from zero through one.
            calculated_fields: Neutral view-owned arithmetic definitions, if supported.

        Returns:
            One complete SLD document containing exactly one named layer.

        Raises:
            PublishedLayerRequestError: If the requested appearance does not
                match this feature's current authorized contract.
        """
        ...


class PublishedLayerRegistry(Protocol):
    """Require current authorization for one feature-owned WMS layer."""

    def require_current(self, layer_name: str) -> PublishedLayerAuthorization:
        """Require one current published layer.

        Args:
            layer_name: Workspace-qualified GeoServer layer name.

        Returns:
            Current authorization including the approved styles.

        Raises:
            PublishedLayerNotAuthorizedError: If this registry does not own the
                layer.
            PublishedLayerChangedError: If its filter expired or source binding changed.
        """
        ...

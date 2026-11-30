"""Focused collaborator contracts used by raster application services."""

from contextlib import AbstractAsyncContextManager
from pathlib import Path
from typing import Any, Protocol

from eolab_app.raster.source_models import (
    RasterAnalysisSourceReference,
    TemporalRasterSelection,
    TemporalIntervalSelection,
    TemporalTimeChoices,
    TemporalTimeQuery,
    TemporalVariableSelection,
    TemporalVariableMetadata,
)
from eolab_app.raster.temporal import ResolvedTemporalInterval, TemporalObservation

from eolab_app.raster.models import (
    AuthorizedRaster,
    CatalogRasterRequest,
)


class RasterReadSlots(Protocol):
    """Shared worker capacity for request-scoped native raster reads.

    Attributes:
        worker_count: Number of execution slots available across all executors.
    """

    worker_count: int

    def acquire(
        self, operation: str, wait_seconds: float | None
    ) -> AbstractAsyncContextManager[None]:
        """Claim an interactive slot for the duration of a native operation.

        Args:
            operation: Trusted installed operation requesting a start.
            wait_seconds: Maximum time to wait for a committed start, or None to wait until cancelled.

        Returns:
            A context that the caller holds through native exit and cleanup.

        Raises:
            RequestQueueTimeout: On entry if the queue deadline expires.
            RequestSchedulerUnavailable: If capacity or completion cannot be confirmed.
        """
        ...


class RasterSourceDescriber(Protocol):
    """Read original raster metadata under the configured worker and source authorities."""

    async def __call__(
        self,
        reference: RasterAnalysisSourceReference,
        owner: str | None = None,
        upload_owner: str | None = None,
        *,
        target_crs: str | None = None,
    ) -> dict[str, Any]:
        """Return grid dimensions, CRS and reader capabilities for an authorized source.

        Args:
            reference: Catalog selection or opaque private source identity.
            owner: Processing session for a private run artifact.
            upload_owner: Browser owning a private upload.
            target_crs: Optional projection for a suggested output grid.

        Returns:
            The path-free source description for the HTTP response.

        Raises:
            RasterFeatureError: If admission or native inspection fails.
            SourceFileError: If the source is unavailable or the waiting limit is reached.
        """
        ...


class RasterCatalog(Protocol):
    """Authoritative catalog operations required by raster workflows."""

    async def get_item(
        self,
        request: CatalogRasterRequest | TemporalVariableSelection,
    ) -> dict[str, Any]:
        """Load the authoritative Item matching a validated request.

        Args:
            request: Validated Collection and Item identity.

        Returns:
            Authoritative STAC Item.
        """
        ...


class RasterPublisher(Protocol):
    """Rendering adapter required by the publication use case."""

    async def publish(
        self, resource_name: str, source_path: Path, *, advertised: bool = True
    ) -> None:
        """Publish and style one mounted GeoTIFF.

        Args:
            resource_name: Stable GeoServer resource name.
            source_path: Canonical mounted GeoTIFF path.
            advertised: Whether public capabilities may list this layer.

        Raises:
            RasterUpstreamError: If publication or styling fails.
        """
        ...

    async def temporary_layers(self) -> tuple[str, ...]:
        """List model-output and temporal-slice publications for cleanup.

        Returns:
            Unqualified names in the reserved model_ and slice_ namespaces.

        Raises:
            RasterUpstreamError: If GeoServer cannot list its resources.
        """
        ...

    async def remove(self, resource_name: str) -> None:
        """Remove a publication and its tiles without deleting its source file.

        Args:
            resource_name: Server-owned resource selected for cleanup.

        Raises:
            RasterUpstreamError: If unpublication fails and must be retried.
        """
        ...


class RasterSourceResolver(Protocol):
    """Resolve authoritative catalog Items to mounted raster sources."""

    def resolve(self, item: dict[str, Any]) -> Path:
        """Resolve one scanner-owned data Asset inside its configured mount.

        Args:
            item: Authoritative scanner-owned STAC Item.

        Returns:
            Canonical mounted GeoTIFF path.

        Raises:
            RasterFeatureError: If the Asset is absent, invalid, unavailable,
                or outside the configured mount.
        """
        ...

    def get_observations(
        self,
        item: dict[str, Any],
        selection: TemporalRasterSelection | TemporalIntervalSelection,
    ) -> tuple[TemporalObservation, ...]:
        """Resolve selected published observations inside the source mount.

        Args:
            item: Authoritative temporal Item.
            selection: Validated variable and time or interval.

        Returns:
            Ordered available observations with confined array locations.

        Raises:
            RasterFeatureError: If the selection or archive cannot be read.
        """
        ...

    def get_time_choices(
        self, item: dict[str, Any], query: TemporalTimeQuery
    ) -> TemporalTimeChoices:
        """List actual observation labels for an admitted variable and UTC month.

        Args:
            item: Authoritative temporal Catalog Item.
            query: Variable and optional requested UTC month.

        Returns:
            Available months and timestamps within the selected month.

        Raises:
            RasterFeatureError: If the variable or source metadata is unavailable.
        """
        ...


class RasterSourceAuthorizer(Protocol):
    """Authorize mounted catalog sources for rendering-independent analysis."""

    async def authorize(
        self,
        request: CatalogRasterRequest,
    ) -> AuthorizedRaster:
        """Resolve one current scanner-owned source.

        Args:
            request: Validated Collection and Item identity.

        Returns:
            Current mounted source authorization.

        Raises:
            RasterFeatureError: If catalog, mount, or source identity
                validation fails.
        """
        ...

    async def get_observations(
        self,
        selection: TemporalRasterSelection | TemporalIntervalSelection,
    ) -> tuple[TemporalObservation, ...]:
        """Authorize selected temporal observations independently of rendering.

        Args:
            selection: Validated Catalog variable and time or interval.

        Returns:
            Available observations in time order.

        Raises:
            RasterFeatureError: If Catalog, mount or selection access fails.
        """
        ...

    async def get_temporal_metadata(
        self, selection: TemporalVariableSelection
    ) -> TemporalVariableMetadata:
        """Return admitted units and time support without opening the archive.

        Args:
            selection: Validated Catalog identity and variable.

        Returns:
            Units and physical time support recorded for the selected variable.

        Raises:
            RasterFeatureError: If the Catalog Item or selected variable is unavailable.
        """
        ...

    async def get_temporal_interval(
        self, selection: TemporalIntervalSelection
    ) -> ResolvedTemporalInterval:
        """Return available observations with their variable's units and time support.

        Args:
            selection: Validated Catalog variable and requested period.

        Returns:
            Ordered observations and admitted metadata for interpreting their values.

        Raises:
            RasterFeatureError: If Catalog, mount or selection access fails.
        """
        ...

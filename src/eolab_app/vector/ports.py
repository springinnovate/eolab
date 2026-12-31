"""Focused collaborator contracts used by vector application services."""

from pathlib import Path
from threading import Event
from typing import Any, Protocol
from eolab_app.calculated_fields import CalculatedField

from eolab_app.catalog.geopackage_overviews import GeoPackageOverview
from eolab_app.vector.filters import VectorFilter, VectorFilterCount
from eolab_app.vector.models import (
    CatalogVectorRequest,
    PreparedVectorStyle,
    ResolvedVectorSource,
    VectorCategoryRead,
    VectorFormat,
    VectorGeometryKind,
    VectorNumericRead,
    VectorReaderAssessment,
    VectorStyle,
)


class VectorCatalog(Protocol):
    """Authoritative catalog operations required by vector workflows."""

    async def get_item(
        self,
        request: CatalogVectorRequest,
    ) -> dict[str, Any]:
        """Load the authoritative Item matching a validated request.

        Args:
            request: Validated Collection and Item identity.

        Returns:
            Authoritative STAC Item.

        Raises:
            VectorFeatureError: If the catalog is unavailable or invalid.
        """
        ...

    async def save_assessment(
        self, request: CatalogVectorRequest, rendering: dict[str, Any]
    ) -> None:
        """Save only the rendering decision on an existing Catalog Item.

        Args:
            request: Validated Collection and Item identity.
            rendering: Complete visualization decision for the selected layer.

        Raises:
            VectorFeatureError: If the Item was removed or the write fails.
        """
        ...


class VectorReaderAssessor(Protocol):
    """Read-only deployed datastore boundary used during assessment."""

    async def assess(
        self,
        source_format: VectorFormat,
        source_path: Path,
        layer_name: str,
    ) -> VectorReaderAssessment:
        """Ask deployed GeoTools to open one exact source layer.

        Args:
            source_format: Supported mounted vector format.
            source_path: Canonical mounted container or file path.
            layer_name: Exact native layer selected by the catalog Item.

        Returns:
            Validated compatibility result.

        Raises:
            VectorUpstreamError: If the assessment boundary is unavailable or
                violates its response contract.
        """
        ...


class VectorPublisher(Protocol):
    """Rendering adapter required by vector publication."""

    async def publish(
        self,
        resource_name: str,
        source_format: VectorFormat,
        source_path: Path,
        layer_name: str,
        geometry_kind: VectorGeometryKind,
        *,
        advertised: bool = True,
        display_levels: tuple[GeoPackageOverview, ...] = (),
        source_version: str | None = None,
    ) -> str:
        """Converge and style one exact mounted vector layer.

        Args:
            resource_name: Stable GeoServer feature type and layer name.
            source_format: Supported mounted vector format.
            source_path: Canonical mounted container or file path.
            layer_name: Exact native layer selected by the Item.
            geometry_kind: Default point, line, or polygon style class.
            advertised: Whether public capabilities may list this layer.
            source_version: Catalog version shared by both mounted copies.
            display_levels: Admitted GeoPackage display tables. Exact source
                queries remain available separately when these are configured.

        Returns:
            Unqualified initialized style name assigned to the layer.

        Raises:
            VectorPublicationError: If GeoServer cannot converge the layer.
        """
        ...

    async def missing_mounted_layers(
        self, catalog_ids: set[str], scan_root: Path
    ) -> tuple[str, ...]:
        """Find single-layer vector data stores whose catalog item and file are gone.

        Args:
            catalog_ids: Current item IDs in the corresponding mounted collection.
            scan_root: Read-only mount shared with GeoServer.

        Returns:
            Unqualified scanner-generated names safe to check against active registrations.

        Raises:
            VectorPublicationError: If GeoServer cannot inspect a candidate.
            ValueError: If GeoServer returns invalid JSON.
        """
        ...

    async def temporary_layers(self) -> tuple[str, ...]:
        """List result and upload datastore names, including interrupted publications.

        Returns:
            Reserved result and upload publication names without source paths.

        Raises:
            VectorPublicationError: If GeoServer discovery fails.
        """
        ...

    async def remove(self, resource_name: str) -> None:
        """Remove a managed publication and cached tiles without deleting source files.

        Args:
            resource_name: Reserved vector datastore identity.

        Raises:
            VectorPublicationError: If unpublication must be retried.
        """
        ...


class VectorFieldReader(Protocol):
    """Bounded mounted-source field reader for vector styling."""

    def count_filter(
        self,
        source: ResolvedVectorSource,
        candidate: VectorFilter,
        feature_limit: int,
        cancel_event: Event,
    ) -> VectorFilterCount:
        """Count matching and total features in the original layer.

        Args:
            source: Authorized original mounted source and layer.
            candidate: Schema-validated attribute filter.
            feature_limit: Maximum feature rows visited during a streamed count.
                A native aggregate returns only counts.
            cancel_event: Cooperative cancellation signal.

        Returns:
            Exact counts or an explicit incomplete result.

        Raises:
            VectorFeatureError: If the source or selected field cannot be read.
        """
        ...

    def read_categories(
        self,
        source: ResolvedVectorSource,
        field: str,
        feature_limit: int,
        cancel_event: Event,
    ) -> VectorCategoryRead:
        """Count typed values from one exact vector source field.

        Args:
            source: Catalog-derived exact mounted source and native layer.
            field: Authoritative attribute field identity.
            feature_limit: Maximum features whose values may be counted.
            cancel_event: Cooperative cancellation signal checked while reading.

        Returns:
            Bounded observed category counts and completion metadata.

        Raises:
            VectorFeatureError: If the exact source or field cannot be read.
        """
        ...

    def read_numbers(
        self,
        source: ResolvedVectorSource,
        field: str,
        feature_limit: int,
        cancel_event: Event,
    ) -> VectorNumericRead:
        """Collect finite numbers from one exact vector source field.

        Args:
            source: Catalog-derived exact mounted source and native layer.
            field: Authoritative numeric attribute field identity.
            feature_limit: Maximum features whose values may be inspected.
            cancel_event: Cooperative cancellation signal checked while reading.

        Returns:
            Bounded finite numbers and completion metadata.

        Raises:
            VectorFeatureError: If the exact source or field cannot be read.
        """
        ...


class VectorStyler(Protocol):
    """Resolve GeoServer metadata needed to prepare a vector appearance."""

    async def prepare_style(
        self,
        resource_name: str,
        style: VectorStyle,
        *,
        calculated_fields: tuple[CalculatedField, ...] = (),
    ) -> PreparedVectorStyle:
        """Identify an inline appearance without storing a GeoServer style.

        Args:
            resource_name: Server-derived GeoServer feature type identity.
            style: Complete validated vector style state.
            calculated_fields: Source-validated definitions bound into the style identity.

        Returns:
            Style identity and authoritative geometry attribute used for labels.

        Raises:
            VectorPublicationError: If the published layer or label geometry is
                unavailable.
        """
        ...

"""Supply registered operations with existing Processing execution capabilities."""

from dataclasses import dataclass, field
from pathlib import Path
from collections.abc import Mapping
from typing import Any, Awaitable, Callable, Protocol

from eolab_app.catalog.vector_contract import CatalogVectorRequest
from eolab_app.catalog_selection import ModelVectorSelection, ResolvedCatalogSelection
from eolab_app.execution.reusable_process import ReusableProcess
from eolab_app.processing.aggregate_models import RasterAggregateLimits
from eolab_app.processing.clip_models import RasterClipLimits
from eolab_app.processing.ports import JobStore
from eolab_app.raster.models import AuthorizedRaster


class ModelVectorReader(Protocol):
    """Provide native vector sources to model operations under the current job's authorization."""

    async def resolve_for_sampling(
        self, selection: ModelVectorSelection
    ) -> ResolvedCatalogSelection:
        """Open the original features and bind their captured predicate for this attempt.

        Args:
            selection: Path-free model vector input accepted when the job was submitted.

        Returns:
            Authorized native file, layer and feature predicate.

        Raises:
            SelectionUnavailableError: If the source cannot be read or the predicate is invalid.
        """
        ...

    async def resolve_source(
        self, source: CatalogVectorRequest
    ) -> ResolvedCatalogSelection:
        """Read the complete catalog dataset configured by a recipe.

        Args:
            source: Collection and item declared in the installed configuration.

        Returns:
            Authorized original vector with all its features.

        Raises:
            SelectionUnavailableError: If the configured dataset is unavailable.
        """
        ...


@dataclass(frozen=True)
class OperationContext:
    """Worker capabilities supplied to registered Processing operations.

    Attributes:
        jobs: Existing result-cache and lifecycle storage interface.
        areas: Reader for the exact features retained for this calculation.
        limits: Processing concurrency, retention and cache settings.
        aggregate_limits: Summary lifecycle and ground-area accuracy settings.
        native: Supervised native execution lane.
        run_native: Bounded execution function supplied by the worker.
        reuse_results: Whether this job may use the scalar-results cache.
        report_progress: Persist preparation-stage progress through the worker's
            current attempt lease. Await this before continuing preparation;
            cancellation or lease loss stops the operation. Native execution
            continues to report through its ordinary attempt progress file.
        find_private_attachment: Look up the current owner's previous prediction state by a training request checksum.
            Returns the retained private file and complete training identity, or None for a cache miss.
        source_checksum: Published checksum for a private raster input.
        rasters: Additional raster inputs authorized for this operation attempt.
        operation_settings: Server-only dependencies keyed by operation ID.
            Only the owning operation interprets these values; they are never
            included in persisted requests or public provenance.
    """

    jobs: JobStore
    areas: ModelVectorReader | None
    limits: RasterClipLimits
    aggregate_limits: RasterAggregateLimits
    native: ReusableProcess | None
    run_native: Callable[..., Awaitable[Any]]
    reuse_results: bool
    report_progress: Callable[[dict[str, Any]], Awaitable[None]] = field(kw_only=True)
    find_private_attachment: (
        Callable[[str], Awaitable[tuple[Path, str] | None]] | None
    ) = field(default=None, kw_only=True)
    source_checksum: str | None = None
    rasters: dict[str, AuthorizedRaster] = field(default_factory=dict)
    operation_settings: Mapping[str, object] = field(default_factory=dict)

"""Measure original vector features in a Jobs service execution process."""

import asyncio
from dataclasses import replace
from pathlib import Path
from typing import TYPE_CHECKING, Any

from eolab_jobs_protocol.catalog import CatalogUse, WorkerAction
from eolab_app.catalog.vector_contract import CatalogVectorRequest
from eolab_app.catalog_selection import CatalogSelection, referenced_layers
from pydantic import (
    BaseModel,
    ConfigDict,
    Field,
    NonNegativeInt,
    model_validator,
)

from eolab_app.catalog_selection import (
    ArtifactVectorSelection,
    FeatureMatches,
    ResolvedCatalogSelection,
    VectorSelection,
    SelectionUnavailableError,
)
from eolab_app.source_files import SourceFileError, resolve_leased_source_path
from eolab_app.vector.field_statistics import (
    VectorFieldStatistics,
    VectorLayerStatisticsRequest,
    read_vector_layer_statistics,
)

if TYPE_CHECKING:
    import httpx2
    from eolab_app.feature_intersection import IntersectionLayer

# These are internal Compose endpoints, not caller-supplied source locations.
CATALOG_URL = "http://stac-api:8080"
SCAN_MOUNT = Path("/scan-source")
UPLOAD_MOUNT = Path("/vector-uploads")
PROCESSING_MOUNT = Path("/processing-data")
SOURCE_FILES_URL = "http://app:8000/api/processing/source-files"


def selected_catalog_uses(
    selection: BaseModel | None,
    action: WorkerAction,
    *,
    includes_source_geometry: bool = False,
) -> tuple[CatalogUse, ...]:
    """Identify the original vector items and assets in a selected layer and its enabled spatial filters.

    Args:
        selection: Validated vector source from a registered operation.
        action: Use required for the result produced by the native operation.
        includes_source_geometry: Also require download rights for the target layer
            and asset when its coordinates are delivered to the caller.

    Returns:
        The exact primary dataset and supporting asset uses to authorize at admission.
    """
    if selection is None:
        return ()
    predicate = getattr(selection, "filter", None)
    layers = (selection, *referenced_layers(predicate)) if predicate else (selection,)
    uses = {}
    for layer in layers:
        if isinstance(layer, CatalogVectorRequest):
            read = CatalogUse(
                collection=layer.collection_id, item=layer.item_id, action=action
            )
            uses[read] = None
            if isinstance(layer, CatalogSelection):
                uses[read.model_copy(update={"asset": layer.assetKey})] = None
    if includes_source_geometry and isinstance(selection, CatalogSelection):
        target = CatalogUse(
            collection=selection.collection_id,
            item=selection.item_id,
            action="downloads",
        )
        uses[target] = None
        uses[target.model_copy(update={"asset": selection.assetKey})] = None
    return tuple(uses)


class ComparisonInput(BaseModel):
    """A one-job credential for reading original sources and delivering the selected features."""

    model_config = ConfigDict(extra="forbid", frozen=True)
    spatialRead: str = Field(pattern=r"^[a-f0-9]{64}$")


class ComparisonResult(BaseModel):
    """Acknowledge the private selection handoff or report a readable source failure."""

    model_config = ConfigDict(extra="forbid", frozen=True)
    error: str | None = Field(default=None, max_length=1024)


class SelectionMeasurementInput(BaseModel):
    """Identify a vector layer and filter, with server-only ownership for uploads."""

    model_config = ConfigDict(extra="forbid", frozen=True)
    selection: VectorSelection
    uploadOwner: str | None = Field(default=None, pattern=r"^[a-f0-9]{64}$")
    readLease: str | None = Field(default=None, pattern=r"^[a-f0-9]{32}$")

    @model_validator(mode="after")
    def require_result_lease(self) -> "SelectionMeasurementInput":
        """Require a held read capability exactly when reading a generated result.

        Returns:
            This validated operation input.

        Raises:
            ValueError: If an artifact lacks a lease or another source supplies one.
        """
        if isinstance(self.selection, ArtifactVectorSelection) != (
            self.readLease is not None
        ):
            raise ValueError("Only run artifact selections require a read lease")
        return self


class FeatureMeasurements(BaseModel):
    """Exact matching and total feature counts; contains no geometry."""

    model_config = ConfigDict(extra="forbid")
    matched: NonNegativeInt
    total: NonNegativeInt

    @model_validator(mode="after")
    def check_counts(self) -> "FeatureMeasurements":
        """Reject empty or inconsistent counts returned across the Jobs boundary.

        Returns:
            The measured feature counts.

        Raises:
            ValueError: If no feature matched or the count exceeds the total.
        """
        if not 0 < self.matched <= self.total:
            raise ValueError("Invalid selected-feature measurements")
        return self


class SelectionMeasurementResult(BaseModel):
    """Feature counts or an expected selection error safe to show the user.

    Selections with no matches and unavailable sources complete with an error.
    Unexpected exceptions still fail the job and remain private to service logs.
    """

    model_config = ConfigDict(extra="forbid")
    measurements: FeatureMeasurements | None = None
    error: str | None = Field(default=None, min_length=1, max_length=1024)

    @model_validator(mode="after")
    def require_measurements_or_error(self) -> "SelectionMeasurementResult":
        """Require exactly one completed measurement or readable error.

        Returns:
            The validated operation result.

        Raises:
            ValueError: If both alternatives are present or both are absent.
        """
        if (self.measurements is None) == (self.error is None):
            raise ValueError("Expected measurements or a selection error")
        return self


class LayerStatisticsInput(BaseModel):
    """Whole-layer request and the server-only credentials needed by the worker."""

    model_config = ConfigDict(extra="forbid", frozen=True)
    request: VectorLayerStatisticsRequest
    uploadOwner: str | None = Field(default=None, pattern=r"^[a-f0-9]{64}$")
    readLease: str | None = Field(default=None, pattern=r"^[a-f0-9]{32}$")


class LayerStatisticsResult(BaseModel):
    """Complete numeric summaries in the order requested by the plot."""

    model_config = ConfigDict(extra="forbid", frozen=True)
    summaries: tuple[VectorFieldStatistics, ...]


def measure_layer_statistics(inputs: LayerStatisticsInput) -> LayerStatisticsResult:
    """Reauthorize an original layer and summarize its fields in a native job.

    Args:
        inputs: Whole-layer fields, source identity and any private credentials.

    Returns:
        Complete numeric statistics for each requested field.

    Raises:
        SelectionUnavailableError: If the original source identity has changed.
        VectorFeatureError: If the original layer or fields cannot be read.
        VectorUploadError: If the upload is unavailable to the submitted owner.
    """
    import httpx2
    from eolab_app.bounded_vector import _limit_memory

    async def read_statistics() -> LayerStatisticsResult:
        """Open the original source in the worker and read scalar values only."""
        source = SelectionMeasurementInput(
            selection=inputs.request.source,
            uploadOwner=inputs.uploadOwner,
            readLease=inputs.readLease,
        )
        async with httpx2.AsyncClient(
            timeout=5, trust_env=False, follow_redirects=False
        ) as client:
            resolved = await _open_job_selection(client, source)
        with _limit_memory():
            summaries = read_vector_layer_statistics(resolved, inputs.request.fields)
        return LayerStatisticsResult(summaries=summaries)

    return asyncio.run(read_statistics())


def measure_selected_features(
    inputs: SelectionMeasurementInput,
) -> SelectionMeasurementResult:
    """Count features using their attributes without reading polygon coordinates.

    Args:
        inputs: Source identity, immutable filter and private upload owner if needed.

    Returns:
        Exact counts, or a safe explanation of empty or unreadable inputs.

    Raises:
        VectorFeatureError: Catalog cannot authorize the requested layer/filter.
        OSError: A source file or the process memory limit cannot be inspected.
        ValueError: Native measurements do not match the result schema.
    """
    from eolab_app.bounded_geometry import GeometryValidationError
    from eolab_app.vector_uploads import VectorUploadError

    try:
        return asyncio.run(_measure_selected_features(inputs))
    except (
        GeometryValidationError,
        SelectionUnavailableError,
        VectorUploadError,
    ) as error:
        return SelectionMeasurementResult(error=str(error))


async def _measure_selected_features(
    inputs: SelectionMeasurementInput,
) -> SelectionMeasurementResult:
    """Count matching features by their attributes within the native read limits.

    Args:
        inputs: Path-free source descriptor established by Vector selection.

    Returns:
        Matching and total feature counts for the requested source.

    Raises:
        SelectionUnavailableError: The requested source identity is invalid.
        VectorUploadError: The upload is unavailable to the submitted owner.
        GeometryValidationError: No features match or the read exceeds its budget.
        VectorFeatureError: Catalog cannot authorize the requested layer/filter.
        OSError: A source file or the process memory limit cannot be inspected.
        ValueError: Native measurements do not match the result schema.
    """
    # Discovery must not import native GIS libraries into the Jobs HTTP process.
    import httpx2
    from eolab_app.bounded_vector import _limit_memory, count_selected_features
    async with httpx2.AsyncClient(
        timeout=5, trust_env=False, follow_redirects=False
    ) as client:
        resolved = await _open_job_selection(client, inputs)
        with _limit_memory():
            measurements = FeatureMeasurements.model_validate(
                count_selected_features(resolved)
            )
        return SelectionMeasurementResult(measurements=measurements)


async def _open_job_selection(client: "httpx2.AsyncClient", inputs: SelectionMeasurementInput) -> ResolvedCatalogSelection:
    """Open a native job's authorized original and apply any bound spatial conditions.

    Args:
        client: Internal HTTP connection for catalog, result leases and spatial reads.
        inputs: Path-free source, predicate and appropriate upload owner or result lease.

    Returns:
        Original source on the worker's mounted volume, ready to read.

    Raises:
        SelectionUnavailableError: If the selection or its retained read credentials changed.
        VectorUploadError: If the worker cannot read the private upload.
    """
    from eolab_app.vector.catalog import StacVectorCatalog
    from eolab_app.vector.selection_source import resolve_selection
    from eolab_app.vector.sources import MountedVectorResolver
    from eolab_app.vector_uploads import VectorUploadStore

    if isinstance(inputs.selection, ArtifactVectorSelection):
        from eolab_app.bounded_vector import resolve_vector_file_selection
        try:
            path = await resolve_leased_source_path(
                client, inputs.selection.jobId, inputs.selection.artifactId, inputs.readLease,
                PROCESSING_MOUNT, "application/geopackage+sqlite3", source_url=SOURCE_FILES_URL,
            )
        except SourceFileError as error:
            raise SelectionUnavailableError(str(error)) from error
        resolved = resolve_vector_file_selection(path, inputs.selection)
    else:
        resolved = await resolve_selection(
            StacVectorCatalog(client, CATALOG_URL), MountedVectorResolver(SCAN_MOUNT), inputs.selection,
            VectorUploadStore(UPLOAD_MOUNT, max_bytes=None), inputs.uploadOwner,
        )
    if resolved.selection != inputs.selection:
        raise SelectionUnavailableError("The selected vector identity changed. Choose the layer again.")
    return resolved


def compare_selected_features(inputs: ComparisonInput) -> ComparisonResult:
    """Compare original vector features inside the supervised Jobs worker.

    Args:
        inputs: Short-lived bearer credential issued for this source pair.

    Returns:
        Confirmation of delivery or a readable source error.
    """
    import httpx2
    from eolab_app.bounded_geometry import GeometryValidationError
    from eolab_app.vector.errors import VectorFeatureError
    from eolab_app.vector_uploads import VectorUploadError

    async def compare() -> None:
        """Deliver the requested filter or inspection result while the requester holds its sources."""
        async with httpx2.AsyncClient(timeout=10, trust_env=False, follow_redirects=False) as client:
            await deliver_intersection_result(client, inputs)

    try:
        asyncio.run(compare())
    except (GeometryValidationError, SelectionUnavailableError, VectorFeatureError, VectorUploadError) as error:
        return ComparisonResult(error=str(error))
    except httpx2.HTTPError:
        return ComparisonResult(error="The original layers are unavailable for this comparison.")
    return ComparisonResult()


async def deliver_intersection_result(
    client: "httpx2.AsyncClient", inputs: ComparisonInput
) -> None:
    """Deliver matching IDs for a filter or ordered rows and optional highlights for Lasso.

    Args:
        client: Internal connection to the application, catalog and leased-file authority.
        inputs: A single comparison's bearer credential.

    Raises:
        GeometryValidationError: If the native comparison exceeds its read limits or the polygon geometry is invalid.
        SelectionUnavailableError: If either original or its credentials expired.
        httpx2.HTTPError: If the submitting request or an upstream service is unavailable.
    """
    from eolab_app.bounded_vector import _limit_memory
    from eolab_app.feature_intersection import match_features
    from eolab_app.catalog_selection import VectorFilter
    from eolab_app.vector.spatial_read import SPATIAL_READ_URL
    from eolab_app.polygon_areas import SummaryPolygon
    from shapely.geometry import shape

    async def read_original(layer: dict[str, Any]) -> ResolvedCatalogSelection:
        """Authorize a file from its worker descriptor and bind its retained spatial matches.

        Args:
            layer: Server-supplied selection, owner credentials and prior filter matches.

        Returns:
            The authorized original ready for comparison and direct feature reads.
        """
        matches = layer.pop("matches")
        original = await _open_job_selection(client, SelectionMeasurementInput.model_validate(layer))
        return replace(original, matches=FeatureMatches.model_validate(matches)) if matches is not None else original

    async def read_layer(layer: dict[str, Any]) -> "IntersectionLayer":
        """Open a file-backed or browser-drawn boundary for an ordinary comparison.

        Args:
            layer: Held source descriptor from the application.

        Returns:
            Authorized original features or the committed drawing polygons.
        """
        if "polygons" in layer:
            return tuple(
                SummaryPolygon.model_validate(polygon) for polygon in layer["polygons"]
            )
        return await read_original(layer)

    headers = {"Authorization": f"Bearer {inputs.spatialRead}"}
    response = await client.get(SPATIAL_READ_URL, headers=headers)
    response.raise_for_status()
    data = response.json()
    if "lasso" in data:
        from eolab_app.vector.lasso import deliver_lasso_features

        with _limit_memory():
            original = await read_original(data["target"])
            matches = match_features(
                original, {}, VectorFilter(), required_area=shape(data["lasso"])
            )
        await deliver_lasso_features(
            client,
            SPATIAL_READ_URL,
            headers,
            original,
            tuple(sorted(matches.ids)),
            locations_only=data["locationsOnly"],
        )
        return
    with _limit_memory():
        target = await read_layer(data["target"])
        boundaries = {key: await read_layer(source) for key, source in data["boundaries"].items()}
        matches = match_features(
            target,
            boundaries,
            VectorFilter.model_validate(data["filter"]),
            data["drawingProperties"],
        )
    delivered = await client.put(SPATIAL_READ_URL, headers=headers, json=matches.model_dump(mode="json"))
    delivered.raise_for_status()

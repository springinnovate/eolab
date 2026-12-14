"""Calculate a raster formula inside a selected area on one output grid."""

from collections.abc import Callable, Iterator, Mapping
from contextlib import ExitStack
from dataclasses import dataclass, field
from functools import cache
import json
from math import ceil, isfinite, tau
from pathlib import Path
from tempfile import TemporaryDirectory
import time
from typing import Any, Literal, cast

from affine import Affine
import numpy as np
from numpy.typing import NDArray
import rasterio
from rasterio.crs import CRS
from rasterio.enums import MaskFlags, Resampling
from rasterio.features import bounds
from rasterio.windows import Window
from shapely.geometry import box, mapping

from eolab_app.catalog_selection import (
    ResolvedCatalogSelection,
    SelectionUnavailableError,
    ModelVectorSelection,
)
from eolab_app.execution.bounded_process import ProcessResultWriter
from eolab_app.polygon_areas import PolygonAreaReference
from eolab_app.processing.aggregate_models import AggregateArea, RasterAggregateLimits
from eolab_app.processing.artifacts import write_progress
from eolab_app.processing.model_result_contracts import RasterResultGrid
from eolab_app.processing.models import Artifact, PreparedJobPlan, ProcessingError
from eolab_app.processing.operation_context import OperationContext
from eolab_app.processing.raster_calculator_models import (
    CustomRasterGrid,
    MatchRasterGrid,
    QueuedRasterCalculator,
    RasterCalculatorRequest,
    RasterCalculatorPolicy,
    RasterCalculatorSpec,
    RasterFormulaInput,
)
from eolab_app.processing.raster_expression import (
    AREA_FUNCTIONS,
    Node,
    evaluate_pixel_expression,
    is_known_mask_formula,
    walk,
)
from eolab_app.processing.raster_input import validate_supported_raster
from eolab_app.processing.raster_mask import temporary_polygon_mask
from eolab_app.processing.raster_operations import bind_area_arguments
from eolab_app.processing.raster_output import write_float64_cog
from eolab_app.processing.raster_preparation import (
    RasterGrid,
    calculate_raster_grid,
    open_masked_source_vrt,
    open_warped_view,
    project_preparation_box,
    read_preparation_polygons,
    read_warped_tile,
)
from eolab_app.processing.raster_sample_statistics import RasterSampleStatistics
from eolab_app.projected_boundary import BoundaryConvergenceError
from eolab_app.raster import source_contract
from eolab_app.raster.bounded_window import project_polygons_to_output_grid
from eolab_app.raster.geotiff_crs import GeoTiffReader
from eolab_app.raster.models import CatalogRasterRequest, Wgs84Bounds
from eolab_app.raster.source_access import describe_projected_grid
from eolab_app.raster.source_models import (
    RasterAnalysisSourceReference,
    RunArtifactReference,
    TemporalRasterSelection,
)
from eolab_app.raster.tile_cache import RasterTileCache, open_tile_cache

@dataclass(frozen=True)
class RasterCalculatorSources:
    """Hold authorized originals, optional polygons and the reusable formula identity.

    tile_identity is absent for private files, area statistics and grids whose
    samples can depend on the surrounding selection. It never enters provenance.
    """

    rasters: Mapping[str, Path]
    vector: ResolvedCatalogSelection | None
    tile_identity: list[object] | None = None


@dataclass(frozen=True)
class RasterCalculatorArtifact(Artifact):
    """Describe the verified GeoTIFF and its valid output-cell count."""

    valid_pixels: int
    media_type: str = field(default="image/tiff", kw_only=True)


def bind_raster_calculator(
    inputs: dict[str, Any],
    parameters: dict[str, Any],
    request_id: str,
    label: str,
) -> RasterCalculatorRequest:
    """Bind the calculator recipe's formula and analysis area to a run.

    Args:
        inputs: Captured recipe input values.
        parameters: Unused recipe settings. The calculator configures its inputs directly.
        request_id: Retry identity owned by model admission.
        label: Display name owned by the model run.
    Returns:
        Calculator request with one selected area and validated raster bindings.
    Raises:
        ValueError: If the formula settings or analysis area are invalid.
    """
    return RasterCalculatorRequest(
        calculation=RasterFormulaInput.model_validate(inputs["calculation"]),
        **bind_area_arguments(inputs["area"]),
    )


def _compares_cutoff(node: Node, alias: str) -> bool:
    """Recognize one inclusive comparison of an unmodified pixel with a cutoff.

    Args:
        node: Parsed expression for one raster's contribution.
        alias: Binding expected to supply the pixel value.

    Returns:
        True for a direct comparison with a finite, optionally negative literal.
    """
    if node.op not in {">=", "<="}:
        return False
    pixel, cutoff = node.args
    if cutoff.op == "unary-":
        cutoff = cutoff.args[0]
    return pixel.op == "source" and pixel.value == alias and cutoff.op == "number"


def counts_map_matches(request: RasterCalculatorRequest) -> bool:
    """Identify map formulas that expose only threshold matches from input rasters.

    Args:
        request: Bound calculator inputs, area and validated expression tree.

    Returns:
        True for one comparison per raster or a cutoff change applied to a
        previous result. The previous file keeps its own permissions through
        run ownership and input inheritance.
    """
    calculation = request.calculation
    grid = calculation.grid
    if (
        request.selectedBounds is None
        or not isinstance(grid, CustomRasterGrid)
        or grid.crs != "EPSG:3857"
        or grid.pixelSize[0] != grid.pixelSize[1]
    ):
        return False

    layers = calculation.layers
    formula = calculation.formula
    terms = (
        tuple(term.args[0] for term in formula.args)
        if formula.op == "sum_available"
        else (formula,)
    )
    if len(terms) != len(layers):
        return False
    if len(terms) == 2 and terms[0].op == "source":
        # Add the new match and subtract the old match from the previous count.
        previous, edited = layers
        count, change = terms
        return (
            isinstance(previous.source, RunArtifactReference)
            and previous.resampling == "nearest"
            and count.value == previous.alias
            and edited.resampling == "overview"
            and change.op == "-"
            and all(_compares_cutoff(term, edited.alias) for term in change.args)
        )
    return all(
        layer.resampling == "overview" and _compares_cutoff(term, layer.alias)
        for layer, term in zip(layers, terms, strict=True)
    )


def calculator_raster_sources(
    value: RasterCalculatorRequest | QueuedRasterCalculator | RasterCalculatorSpec,
) -> dict[str, RasterAnalysisSourceReference]:
    """Declare the raster identities that model admission and execution must authorize.

    Args:
        value: Submitted, queued or prepared calculator inputs.
    Returns:
        Files or exact observations needed by the expression or matching grid, keyed by alias.
    """

    request = value.request if isinstance(value, QueuedRasterCalculator) else value
    if isinstance(request, RasterCalculatorSpec):
        request = request.inputs
    required = referenced_rasters(request.calculation)
    if isinstance(request.calculation.grid, MatchRasterGrid):
        required.add(request.calculation.grid.alias)
    return {
        layer.alias: layer.source
        for layer in request.calculation.layers
        if layer.alias in required
    }


def calculator_polygon_inputs(
    request: RasterCalculatorRequest,
) -> dict[str, PolygonAreaReference]:
    """Declare an owned drawing for retention at model admission.

    Args:
        request: Validated calculator request.
    Returns:
        The drawing reference under the area role, or an empty mapping.
    """
    return {"area": request.polygonArea} if request.polygonArea is not None else {}


def calculator_vector_selections(
    request: RasterCalculatorRequest,
) -> dict[str, ModelVectorSelection]:
    """Declare the original vector to authorize and retain for the run.

    Args:
        request: Validated calculator request.
    Returns:
        The vector selection under the area role, or an empty mapping.
    """
    return (
        {"area": request.catalogSelection}
        if request.catalogSelection is not None
        else {}
    )


def queue_raster_calculator(
    request: RasterCalculatorRequest, polygons: dict[str, AggregateArea]
) -> PreparedJobPlan:
    """Queue a path-free formula and its retained drawing for an independent run.

    Args:
        request: Validated calculator settings and selected area.
        polygons: Authorized drawing geometry copied by model admission by input role.
    Returns:
        Durable worker input with the formula, bindings, and retained area.
    """
    queued = QueuedRasterCalculator(request=request, polygonArea=polygons.get("area"))
    return PreparedJobPlan(
        operation=queued.operation,
        specification=queued.model_dump(mode="json", by_alias=True),
        summary={},
    )


def _tile_identity(
    context: OperationContext, request: RasterCalculatorRequest
) -> list[object] | None:
    """Identify pointwise native or pyramid samples on a fixed map grid.

    The serialized layer methods distinguish the two. Pyramid selection depends
    only on the source and grid resolution, so a pan can reuse the same samples.

    Args:
        context: Worker-authorized inputs with their admitted catalog metadata.
        request: Selected rectangle, raster bindings, formula and grid.

    Returns:
        Path-free cache identity independent of viewport size, or None if a
        source is private, lacks a publication ID or needs the surrounding area.
    """
    calculation = request.calculation
    grid = calculation.grid
    if (
        request.selectedBounds is None
        or not isinstance(grid, CustomRasterGrid)
        or grid.crs != "EPSG:3857"
        or any(
            layer.resampling not in {"nearest", "overview"}
            for layer in calculation.layers
        )
        or any(node.op in AREA_FUNCTIONS for node in walk(calculation.formula))
    ):
        return None
    publications = {}
    for alias, reference in calculator_raster_sources(request).items():
        raster = context.rasters[alias]
        if isinstance(reference, CatalogRasterRequest) and raster.source_signature:
            publications[alias] = raster.source_signature.to_catalog()
        elif (
            isinstance(reference, TemporalRasterSelection)
            and raster.catalog_publication_id
        ):
            publications[alias] = raster.catalog_publication_id
        else:
            return None
    return ["calculator-v1", calculation.model_dump(mode="json"), publications]


async def resolve_calculator_sources(
    context: OperationContext, request: RasterCalculatorRequest
) -> RasterCalculatorSources:
    """Collect the authorized files and resolve the original vector predicate.

    Args:
        context: Worker-supplied authorization and original vector reader.
        request: Accepted calculator inputs.
    Returns:
        Ephemeral native worker arguments containing the authorized paths.
    Raises:
        ProcessingError: If an accepted vector selection cannot be read.
    """
    vector = None
    if request.catalogSelection is not None:
        if context.areas is None:
            raise ProcessingError(
                "selection_unavailable", "The selected polygons are unavailable.", 409
            )
        try:
            vector = await context.areas.resolve_for_sampling(request.catalogSelection)
        except SelectionUnavailableError as error:
            raise ProcessingError("selection_unavailable", error.detail, 409) from error
    return RasterCalculatorSources(
        {alias: raster.source_path for alias, raster in context.rasters.items()},
        vector,
        _tile_identity(context, request),
    )


async def prepare_raster_calculator(
    context: OperationContext, queued: QueuedRasterCalculator, primary: None
) -> PreparedJobPlan:
    """Plan and record the grid while the existing worker supervises native work.

    Args:
        context: Authorized sources and native process for the active attempt.
        queued: Accepted calculator request and optional retained drawing.
        primary: No primary source. The calculator declares all named inputs.
    Returns:
        Recoverable calculator inputs and the exact planned output grid.
    Raises:
        ProcessingError: If the area, grid, or inputs cannot be prepared.
    """
    sources = await resolve_calculator_sources(context, queued.request)
    status, value = await context.run_native(
        raster_calculator_process, ("plan", (sources, queued)), None, context.native
    )
    if status != "ok":
        raise ProcessingError(*value)
    prepared = cast(RasterCalculatorSpec, value)
    return PreparedJobPlan(
        operation=prepared.operation,
        specification=prepared.model_dump(mode="json", by_alias=True),
        summary={},
    )


async def prepare_raster_calculator_execution(
    context: OperationContext, spec: RasterCalculatorSpec, primary: None
) -> tuple[RasterCalculatorSources, RasterCalculatorSpec]:
    """Resolve authorized original sources for a prepared or recovered run.

    Args:
        context: Worker authorization for this attempt.
        spec: Accepted formula and exact grid.
        primary: No primary source. All raster bindings are already authorized.
    Returns:
        Picklable worker inputs containing the private paths and saved specification.
    Raises:
        ProcessingError: If the selected vector is unavailable.
    """
    return await resolve_calculator_sources(context, spec.inputs), spec


def referenced_rasters(calculation: RasterFormulaInput) -> set[str]:
    """Return the variable names whose values contribute to the output formula.

    Args:
        calculation: Validated bindings and parsed formula.
    Returns:
        The distinct aliases to prepare and evaluate.
    """
    return {
        cast(str, node.value)
        for node in walk(calculation.formula)
        if node.op == "source" or node.op in AREA_FUNCTIONS
    }


def project_calculator_area(
    request: RasterCalculatorRequest,
    polygon_area: AggregateArea | None,
    vector: ResolvedCatalogSelection | None,
    crs: CRS,
    pixel_size: tuple[float, float],
) -> tuple[dict[str, object], ...]:
    """Read the exact selected polygons in the calculation CRS.

    Args:
        request: Accepted area selection.
        polygon_area: Retained committed geometry for an owned drawing.
        vector: Authorized original selection for a catalog or private vector.
        crs: Output CRS independent of the raster sources' coverage.
        pixel_size: X/Y cell sizes for refining projected edges.
    Returns:
        Projected polygons with interior rings for calculating bounds and masking.
    Raises:
        ProcessingError: If the polygon selection is empty or cannot be projected.
    """
    try:
        if vector is not None:
            return read_preparation_polygons(vector, crs, pixel_size=pixel_size)
        if request.samplingBox is not None:
            return (
                project_preparation_box(
                    request.samplingBox, crs, pixel_size, seam_aware=True
                ),
            )
        if polygon_area is not None:
            geometries = polygon_area.geometries
        else:
            decimals = cast(Wgs84Bounds, request.selectedBounds).canonical_tuple()
            geometries = (mapping(box(*decimals)),)
        return project_polygons_to_output_grid("EPSG:4326", crs, geometries, pixel_size)
    except SelectionUnavailableError as error:
        raise ProcessingError("selection_unavailable", error.detail, 409) from error
    except BoundaryConvergenceError as error:
        raise ProcessingError(
            "invalid_calculator_area",
            "The selected area crosses a cut in the output projection or cannot "
            "be projected accurately at this cell size. "
            "Choose another projection or run each side separately.",
        ) from error
    except (ValueError, rasterio.errors.RasterioError) as error:
        raise ProcessingError(
            "invalid_calculator_area",
            "Could not project the selected area. Check the selection and output projection.",
        ) from error


def plan_calculator_grid(
    sources: RasterCalculatorSources, queued: QueuedRasterCalculator
) -> RasterCalculatorSpec:
    """Place the selected area's bounds on the reference or custom grid.

    Args:
        sources: Authorized source files for this attempt.
        queued: Accepted settings, including a retained drawing when selected.
    Returns:
        Path-free specification for the worker with its exact output grid.
    Raises:
        ProcessingError: If a referenced raster, grid choice or area is invalid.
    """
    request = queued.request
    choice = request.calculation.grid
    origin = (0.0, 0.0)
    required = calculator_raster_sources(request)
    if isinstance(choice, MatchRasterGrid):
        with (
            rasterio.Env(OSR_WKT_FORMAT="WKT2_2019"),
            GeoTiffReader(sources.rasters[choice.alias]) as reference,
        ):
            axes = reference.transform
            if axes.b != 0 or axes.d != 0 or axes.a <= 0 or axes.e >= 0:
                raise ProcessingError(
                    "invalid_reference_grid",
                    "Choose a custom grid to use a reference raster whose cells are not north-up.",
                )
            crs = reference.crs
            pixel_size = (axes.a, -axes.e)
            origin = (axes.c, axes.f)
    else:
        custom = cast(CustomRasterGrid, choice)
        try:
            crs = CRS.from_string(custom.crs)
        except rasterio.errors.CRSError as error:
            raise ProcessingError(
                "invalid_output_projection", "Enter a valid EPSG projection."
            ) from error
        pixel_size = custom.pixelSize
    for layer in request.calculation.layers:
        if layer.alias in required:
            path = sources.rasters[layer.alias]
            with rasterio.open(path) as dataset:
                try:
                    validate_supported_raster(dataset, path)
                except ProcessingError as error:
                    raise ProcessingError(
                        error.code,
                        f"Raster {layer.alias} cannot be used. {error.detail}",
                        error.status,
                    ) from error
    if crs is None or not (crs.is_projected or crs.is_geographic):
        raise ProcessingError(
            "invalid_output_projection", "Choose a projected or geographic CRS."
        )
    polygons = project_calculator_area(
        request, queued.polygonArea, sources.vector, crs, pixel_size
    )
    extent = bounds({"type": "GeometryCollection", "geometries": polygons})
    grid = calculate_raster_grid(extent, crs, pixel_size, origin)
    if grid.width <= 0 or grid.height <= 0:
        raise ProcessingError(
            "invalid_calculator_area", "Choose a larger area or a smaller cell size."
        )
    return RasterCalculatorSpec(
        inputs=request,
        polygonArea=queued.polygonArea,
        grid=RasterResultGrid(
            crs=crs.to_wkt(version="WKT2_2019"),
            transform=tuple(grid.transform)[:6],
            width=grid.width,
            height=grid.height,
            dtype="float64",
        ),
    )


type TileReader = Callable[[Window], NDArray[np.float64]]


def _native_grid_offset(
    source: rasterio.io.DatasetReader, resampling: Resampling, grid: RasterGrid
) -> tuple[int, int] | None:
    """Locate the output origin in native pixels when nearest reads share its grid.

    Args:
        source: Authorized open raster with its native transform and CRS.
        resampling: Sampling method selected for this input.
        grid: North-up destination grid for the calculation.
    Returns:
        Source column and row of the output origin, or None when GDAL must sample it.
    """
    axes = source.transform
    if (
        resampling != Resampling.nearest
        or source.crs != grid.crs
        or axes.b
        or axes.d
        or axes.a != grid.transform.a
        or axes.e != grid.transform.e
    ):
        return None
    # Use the grid planner's eight decimal places in pixel units.
    column = round((grid.transform.c - axes.c) / axes.a, 8)
    row = round((grid.transform.f - axes.f) / axes.e, 8)
    if column.is_integer() and row.is_integer():
        return int(column), int(row)
    return None


def _open_calculator_overview(
    source: rasterio.io.DatasetReader,
    grid: RasterGrid,
    path: Path,
    readers: ExitStack,
) -> rasterio.io.DatasetReader:
    """Open a pyramid level before GDAL expands output blocks into source windows.

    Measure the input cells at the source center so overlapping requests at one
    scale select the same level. Use the coarsest level with enough samples on
    both axes. For missing or shallow pyramids, a nearest-neighbor virtual level
    keeps the warp near the output resolution without copying the raster.

    Args:
        source: Authorized GeoTIFF with its original grid and validity metadata.
        grid: Output resolution and coordinate system for the calculation.
        path: Private virtual raster filename for this input and attempt.
        readers: Calculation scope that closes the view before scratch cleanup.

    Returns:
        The original reader at fine scales or an aligned virtual source with
        the selected values and mask at a coarser scale.

    Raises:
        ValueError: The source pixel size cannot be projected.
        RasterioError: GDAL cannot open the source or create the virtual level.
    """
    from osgeo import gdal

    x_size, y_size = describe_projected_grid(
        source, grid.crs.to_wkt(version="WKT2_2019")
    ).pixelSize
    columns = ceil(source.width * x_size / grid.transform.a)
    rows = ceil(source.height * y_size / -grid.transform.e)
    if columns >= source.width and rows >= source.height:
        return source

    try:
        with gdal.ExceptionMgr(), gdal.Open(source.name) as dataset:
            band = dataset.GetRasterBand(1)
            level: int | str = "NONE"
            width, height = source.width, source.height
            # Rounded reduction factors can misrepresent the last row or column.
            for index in reversed(range(band.GetOverviewCount())):
                overview = band.GetOverview(index)
                if overview.XSize < columns or overview.YSize < rows:
                    continue
                if (
                    MaskFlags.per_dataset in source.mask_flag_enums[0]
                    and not overview.GetMaskFlags() & gdal.GMF_PER_DATASET
                ):
                    continue
                level = index
                width, height = overview.XSize, overview.YSize
                break
            # A complete pyramid normally halves each dimension at every step.
            # Decimate virtually only when another full step is missing.
            if width > 2 * columns:
                width = columns
            if height > 2 * rows:
                height = rows
            if (width, height) == (source.width, source.height):
                return source
            # Pin the same level for the value band and its mask when the
            # validity VRT reopens the file later by name.
            with gdal.Translate(
                str(path),
                dataset,
                format="VRT",
                overviewLevel=level,
                width=width,
                height=height,
                resampleAlg="nearest",
                outputSRS=source.crs.to_wkt(version="WKT2_2019"),
            ):
                pass
    except RuntimeError as error:
        raise rasterio.errors.RasterioError(
            "Could not open the raster pyramid"
        ) from error
    return readers.enter_context(rasterio.open(path))


def _calculator_tile_reader(
    source: rasterio.io.DatasetReader,
    resampling: Resampling,
    grid: RasterGrid,
    vrt_path: Path,
    readers: ExitStack,
) -> TileReader:
    """Read matching native cells directly and open one GDAL view for any other tiles.

    Args:
        source: Original raster or selected pyramid view, open for both formula passes.
        resampling: Method selected for this input.
        grid: Output grid on which tile windows are addressed.
        vrt_path: Attempt-owned filename for the native-grid validity view.
        readers: Calculation scope that closes native and warped views before cleanup.
    Returns:
        A window reader returning stored band values as Float64 with invalid cells set to NaN.
    """
    offset = _native_grid_offset(source, resampling, grid)
    # GDAL chooses between duplicate longitudes when a source spans more
    # than one turn. Only centers beyond the overlap at both ends are unique.
    overlap_columns = 0.0
    if offset is not None and source.crs.is_geographic:
        columns_per_turn = tau / source.crs.units_factor[1] / source.transform.a
        overlap_columns = max(0.0, source.width - columns_per_turn)

    @cache
    def masked_source() -> rasterio.io.DatasetReader:
        """Open the native-grid validity VRT once for any tiles that need GDAL.

        Returns:
            A calculation-owned reader with normalized values and original alpha.
        Raises:
            RasterioError: If the source metadata or validity VRT cannot be read.
            OSError: If the VRT cannot be written.
        """
        return readers.enter_context(open_masked_source_vrt(source, vrt_path))

    # GDAL's VRT NoData comparison can also exclude values adjacent to a
    # finite sentinel. Distinct 8- and 16-bit integers are far enough apart
    # for an integral sentinel to compare exactly.
    nodata = source.nodata
    needs_nodata_normalization = (
        nodata is not None
        and isfinite(nodata)
        and not (
            source.dtypes[0] in {"uint8", "int16", "uint16"} and nodata.is_integer()
        )
    )
    # A masked array treats partial opacity as valid. The validity view also
    # exposes the original mask bytes, so native reads can match the warp.
    native = source
    if offset is not None and (
        needs_nodata_normalization or MaskFlags.per_dataset in source.mask_flag_enums[0]
    ):
        native = masked_source()
    warped: rasterio.io.DatasetReader | None = None

    def read_tile(window: Window) -> NDArray[np.float64]:
        """Read one output window, including GDAL's coverage and longitude-wrap rules.

        Args:
            window: Tile on the planned output grid.
        Returns:
            A Float64 tile with NaN for missing or nonfinite samples.
        Raises:
            RasterioError: If the native or warped window cannot be read.
            OSError: If a required virtual raster cannot be created.
        """
        nonlocal warped
        if offset is not None:
            col = offset[0] + window.col_off
            row = offset[1] + window.row_off
            if (
                overlap_columns < col + 0.5
                and col + window.width - 0.5 < source.width - overlap_columns
                and 0 <= row <= source.height - window.height
            ):
                native_window = Window(col, row, window.width, window.height)
                samples = source_contract.read_native_raster_window(
                    native, native_window
                )
                values = samples.astype(np.float64, copy=False).filled(np.nan)
                if native is not source:
                    values[native.read(2, window=native_window) != 255] = np.nan
                return values
        if warped is None:
            warped = readers.enter_context(
                open_warped_view(masked_source(), resampling, grid)
            )
        return read_warped_tile(warped, window, None)

    return read_tile


def iter_calculator_tiles(
    destination: rasterio.io.DatasetWriter,
    polygon_mask: rasterio.io.DatasetReader | None,
) -> Iterator[tuple[Window, NDArray[np.bool_] | None]]:
    """Visit the same output blocks and inclusion masks on each formula pass.

    Args:
        destination: Staging raster that partitions the output grid.
        polygon_mask: Inclusion mask for the selected area, when needed.

    Yields:
        Output window and selected cells, or None for an unrestricted block.

    Raises:
        RasterioError: A mask tile cannot be read.
    """
    for _, window in destination.block_windows(1):
        inside = (
            None if polygon_mask is None else polygon_mask.read(1, window=window) != 0
        )
        yield window, inside


def read_calculator_tile(
    window: Window,
    rasters: Mapping[str, TileReader],
    inside: NDArray[np.bool_] | None,
) -> dict[str, NDArray[np.float64]]:
    """Read the selected raster samples inside one output tile.

    Args:
        window: One block of the staging raster.
        rasters: Aligned readers needed for this pass, keyed by formula variable.
        inside: Inclusion mask on this block, or None for the entire block.
    Returns:
        Masked samples by alias, or an empty mapping for an excluded tile.
    Raises:
        RasterioError: The requested pixels cannot be read.
    """
    samples = {}
    if inside is None or inside.any():
        for alias, read_tile in rasters.items():
            values = read_tile(window)
            if inside is not None:
                values[~inside] = np.nan
            samples[alias] = values
    return samples


def write_calculator_tiles(
    rasters: Mapping[str, TileReader],
    polygon_mask: rasterio.io.DatasetReader | None,
    spec: RasterCalculatorSpec,
    directory: Path,
    tiles: RasterTileCache | None,
) -> tuple[Path, int]:
    """Write the formula on aligned blocks, sharing one scan for any area statistics.

    Args:
        rasters: Tile readers on the output grid, keyed by formula variable.
        polygon_mask: Byte mask on the output grid, or None for the entire grid.
        spec: Prepared formula and grid.
        directory: Private attempt directory.
        tiles: Optional store for complete blocks of an area-independent expression.
    Returns:
        Private Float64 staging TIFF and the number of valid output cells.
    Raises:
        ProcessingError: If no cell has the required coverage or valid arithmetic.
        RasterioError: If the input tiles or output raster cannot be read or written.
        OSError: If a native tile or output cannot be read or written.
    """
    grid = spec.grid
    stage = directory / "calculated.tif"
    valid_pixels = 0
    has_coverage = False
    tile_side = 512
    tile_count = ((grid.width + tile_side - 1) // tile_side) * (
        (grid.height + tile_side - 1) // tile_side
    )
    formula = spec.inputs.calculation.formula
    requested_statistics: dict[str, set[str]] = {}
    for node in walk(formula):
        if node.op in AREA_FUNCTIONS:
            requested_statistics.setdefault(cast(str, node.value), set()).add(
                AREA_FUNCTIONS[node.op]
            )
    statistics = {
        alias: RasterSampleStatistics(frozenset(functions))
        for alias, functions in requested_statistics.items()
    }
    total = tile_count * (2 if statistics else 1)
    write_progress(directory, "calculating_raster", 0, total, unit="tiles")
    last_progress = time.monotonic()
    with rasterio.open(
        stage,
        "w",
        driver="GTiff",
        count=1,
        dtype="float64",
        crs=CRS.from_wkt(grid.crs),
        transform=Affine(*grid.transform),
        width=grid.width,
        height=grid.height,
        nodata=np.nan,
        tiled=True,
        blockxsize=tile_side,
        blockysize=tile_side,
        compress="ZSTD",
        zstd_level=1,  # The COG writer recompresses this temporary TIFF.
        num_threads=2,
        BIGTIFF="IF_SAFER",
    ) as destination:
        if statistics:
            summary_rasters = {alias: rasters[alias] for alias in statistics}
            for index, (window, inside) in enumerate(
                iter_calculator_tiles(destination, polygon_mask), 1
            ):
                samples = read_calculator_tile(window, summary_rasters, inside)
                for alias, values in samples.items():
                    statistics[alias].add_block(values, np.isfinite(values))
                if time.monotonic() - last_progress > 0.5:
                    write_progress(
                        directory, "calculating_raster", index, total, unit="tiles"
                    )
                    last_progress = time.monotonic()
        area_statistics = {
            alias: {function: summary.value(function) for function in summary.functions}
            for alias, summary in statistics.items()
        }
        for index, (window, inside) in enumerate(
            iter_calculator_tiles(destination, polygon_mask), total - tile_count + 1
        ):
            shape = (int(window.height), int(window.width))
            # A partial selection must never supply masked pixels to a wider view.
            address = None
            hit = None
            if tiles is not None and (inside is None or inside.all()):
                axes = destination.transform
                address = Window(
                    round(axes.c / axes.a) + window.col_off,
                    round(axes.f / axes.e) + window.row_off,
                    window.width,
                    window.height,
                )
                # The coverage byte preserves the distinction between an empty
                # area and invalid arithmetic, even when all output cells are NaN.
                hit = tiles.read(address, 1 + shape[0] * shape[1] * 8)
            if hit is not None:
                result = np.frombuffer(hit, "<f8", offset=1).reshape(shape)
                has_coverage |= bool(hit[0])
            else:
                samples = read_calculator_tile(window, rasters, inside)
                if not samples:
                    result = np.full(shape, np.nan)
                else:
                    result = evaluate_pixel_expression(
                        formula, samples, area_statistics
                    )
                    if not has_coverage or address is not None:
                        if formula.op == "sum_available":
                            covered = any(
                                np.isfinite(values).any() for values in samples.values()
                            )
                        else:
                            shared = np.ones(shape, dtype=bool)
                            for values in samples.values():
                                shared &= np.isfinite(values)
                            covered = bool(shared.any())
                        has_coverage |= covered
                        if tiles is not None and address is not None:
                            tiles.write(
                                address,
                                bytes([covered])
                                + result.astype("<f8", copy=False).tobytes(),
                            )
            valid_pixels += int(np.count_nonzero(np.isfinite(result)))
            destination.write(result, 1, window=window)
            if time.monotonic() - last_progress > 0.5:
                write_progress(
                    directory, "calculating_raster", index, total, unit="tiles"
                )
                last_progress = time.monotonic()
    if not has_coverage:
        raise ProcessingError(
            "no_shared_raster_coverage",
            (
                "None of the formula's rasters have data in the selected area."
                if formula.op == "sum_available"
                else "No cell in the selected area has values in every raster used in the formula."
            ),
        )
    if not valid_pixels:
        raise ProcessingError(
            "no_valid_calculator_values",
            "The formula produced no valid cells. Check operations such as division and powers.",
        )
    write_progress(directory, "calculating_raster", total, total, unit="tiles")
    return stage, valid_pixels


def calculate_raster(
    sources: RasterCalculatorSources,
    spec: RasterCalculatorSpec,
    directory: Path,
    limits: RasterAggregateLimits,
) -> RasterCalculatorArtifact:
    """Evaluate the masked raster formula and publish a verified Cloud Optimized GeoTIFF.

    Each binding selects original cells or a pyramid level before alignment.
    Record the requested method and the original band's units in provenance.

    Args:
        sources: Authorized original files and polygon selection.
        spec: Prepared grid and accepted formula settings.
        directory: Private attempt directory for scratch and completed files.
        limits: Existing Processing lifecycle and geometry settings.
    Returns:
        Completed, verified primary result and its valid-cell count.
    Raises:
        ProcessingError: If the area, arithmetic, or completed result is invalid.
        ValueError: If an input resolution cannot be projected.
        RasterioError: If an input, virtual view or result cannot be read or written.
        OSError: If a raster or attempt file cannot be read or written.
    """
    grid = RasterGrid(
        CRS.from_wkt(spec.grid.crs),
        Affine(*spec.grid.transform),
        spec.grid.width,
        spec.grid.height,
    )
    polygons = project_calculator_area(
        spec.inputs,
        spec.polygonArea,
        sources.vector,
        grid.crs,
        (grid.transform.a, -grid.transform.e),
    )
    calculation = spec.inputs.calculation
    names = referenced_rasters(calculation)
    inputs = {
        layer.alias: (sources.rasters[layer.alias], layer.resampling)
        for layer in calculation.layers
        if layer.alias in names
    }
    write_progress(directory, "preparing_rasters", 0, len(inputs), unit="rasters")
    encodings: dict[str, dict[str, str | None]] = {}
    rasters: dict[str, TileReader] = {}
    with (
        TemporaryDirectory(prefix="warp-", dir=directory) as temporary,
        rasterio.Env(OSR_WKT_FORMAT="WKT2_2019"),
        ExitStack() as readers,
    ):
        scratch = Path(temporary)
        for index, (alias, (path, sampling)) in enumerate(inputs.items()):
            source = readers.enter_context(GeoTiffReader(path))
            encodings[alias] = {
                "scale": str(source.scales[0]),
                "offset": str(source.offsets[0]),
                "unit": source.units[0],
            }
            if sampling == "overview":
                input_raster = _open_calculator_overview(
                    source, grid, scratch / f"overview-{index}.vrt", readers
                )
                method = Resampling.nearest
            else:
                input_raster = source
                method = Resampling["average" if sampling == "mean" else sampling]
            rasters[alias] = _calculator_tile_reader(
                input_raster, method, grid, scratch / f"input-{index}.vrt", readers
            )
        polygon_mask = readers.enter_context(
            temporary_polygon_mask(
                grid,
                Window(0, 0, grid.width, grid.height),
                polygons,
                scratch,
                limits,
            )
        )
        write_progress(
            directory, "preparing_rasters", len(inputs), len(inputs), unit="rasters"
        )
        tiles = readers.enter_context(
            open_tile_cache(
                limits.tile_cache_path,
                sources.tile_identity,
                limits.tile_cache_capacity,
                limits.calculation_cache_ttl_seconds,
            )
        )
        stage, valid_pixels = write_calculator_tiles(
            rasters, polygon_mask, spec, directory, tiles
        )
    write_progress(directory, "creating_cog", 0, 1, unit="files")
    file = write_float64_cog(
        stage,
        directory / "result.tif",
        spec.grid,
        valid_pixels,
        None,
        reference=(
            sources.rasters[spec.inputs.calculation.grid.alias]
            if isinstance(spec.inputs.calculation.grid, MatchRasterGrid)
            else None
        ),
        use_floating_point_predictor=not is_known_mask_formula(calculation.formula),
        encoder_threads=4,
        zstd_level=1,
        output_name="raster",
        description="The raster calculator result",
    )
    write_progress(directory, "creating_cog", 1, 1, unit="files")
    provenance = {
        "operation": spec.operation,
        "inputs": spec.inputs.model_dump(mode="json", by_alias=True, exclude_none=True),
        "grid": spec.grid.model_dump(mode="json"),
        "policy": RasterCalculatorPolicy.for_spec(spec).model_dump(mode="json"),
        "sourceBands": encodings,
        "validPixels": valid_pixels,
        "outputSha256": file.sha256,
    }
    (directory / "provenance.json").write_text(
        json.dumps(provenance, allow_nan=False), encoding="utf-8"
    )
    return RasterCalculatorArtifact(file.size, file.sha256, file.filename, valid_pixels)


def raster_calculator_process(
    queue: ProcessResultWriter,
    action: Literal["plan", "calculate"],
    arguments: tuple[Any, ...],
) -> None:
    """Send a native calculator result or path-free error to the worker supervisor.

    Args:
        queue: Supervisor-owned one-result writer.
        action: Grid planning or raster computation.
        arguments: Picklable input arguments for that action.
    """
    try:
        result = (
            plan_calculator_grid(*arguments)
            if action == "plan"
            else calculate_raster(*arguments)
        )
        queue.put(("ok", result))
    except ProcessingError as error:
        queue.put(("error", (error.code, error.detail, error.status)))
    except (OSError, OverflowError, ValueError, rasterio.errors.RasterioError):
        queue.put(
            (
                "error",
                (
                    "calculator_raster_io_failed",
                    "A raster or output grid could not be read or written. Check the layer, projection, and cell sizes.",
                    409,
                ),
            )
        )

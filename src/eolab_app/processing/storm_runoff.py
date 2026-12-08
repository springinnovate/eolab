"""Calculate direct storm runoff on native curve-number cells inside a polygon area."""

from contextlib import closing
import hashlib
import json
import logging
import math
from pathlib import Path
from typing import Annotated, Any, Literal

from affine import Affine
import numpy as np
from numpy.typing import NDArray
from pydantic import BaseModel, ConfigDict, Field, FiniteFloat
import rasterio
from rasterio.windows import Window, transform as window_transform

from eolab_app.bounded_geometry import GeometryValidationError
from eolab_app.bounded_vector import PolygonRasterizer, selection_summary
from eolab_app.catalog_selection import ModelVectorSelection, ResolvedCatalogSelection
from eolab_app.execution.bounded_process import ProcessResultWriter
from eolab_app.processing.aggregate_models import (
    AggregateArea,
    AggregateArtifact,
    AggregateValue,
    RasterAggregateLimits,
)
from eolab_app.processing.artifacts import NativeStageProgress
from eolab_app.processing.ground_area import PixelAreaCalculator
from eolab_app.processing.model_result_contracts import RasterResultGrid
from eolab_app.processing.models import PreparedJobPlan, ProcessingError
from eolab_app.processing.operation_context import OperationContext
from eolab_app.processing.raster_input import validate_supported_raster
from eolab_app.processing.raster_output import write_float64_cog
from eolab_app.processing.statistics_csv import statistics_csv
from eolab_app.raster.bounded_window import (
    NoRasterBoundsOverlapError,
    prepare_raster_for_wgs84_bounds,
)
from eolab_app.raster.models import AuthorizedRaster, CanonicalWgs84Bounds
from eolab_app.raster.reader import RasterData, open_raster_data
from eolab_app.raster.source_contract import read_native_raster_window
from eolab_app.raster.source_models import RasterAnalysisSourceReference
from eolab_app.raster.temporal import TemporalObservation

OPERATION = "hydrology.storm_runoff.v1"
RunoffSources = tuple[RasterData, ResolvedCatalogSelection]


class StormRunoffInputs(BaseModel):
    """Identify the curve-number raster, AOI polygons, and uniform event rainfall in mm."""

    model_config = ConfigDict(extra="forbid", frozen=True)
    raster: RasterAnalysisSourceReference
    area: ModelVectorSelection
    rainfall_mm: Annotated[FiniteFloat, Field(strict=True, ge=0)]


class QueuedStormRunoff(BaseModel):
    """Keep the user's storm inputs and source selections while the run is queued."""

    model_config = ConfigDict(extra="forbid", frozen=True)
    operation: Literal["hydrology.storm_runoff.v1"] = OPERATION
    request: StormRunoffInputs


class StormRunoffPlan(StormRunoffInputs):
    """Retain the output grid and the AOI bounds for reading the same native cells.

    bounds locates the AOI in WGS84. pixel_bounds describes its unpadded extent
    in source columns and rows, used by the fractional ground-area calculation.
    """

    operation: Literal["hydrology.storm_runoff.v1"] = OPERATION
    bounds: CanonicalWgs84Bounds
    pixel_bounds: tuple[FiniteFloat, FiniteFloat, FiniteFloat, FiniteFloat]
    grid: RasterResultGrid


class StormRunoffPolicy(BaseModel):
    """Describe the event equation, input interpretation and volume weighting in Run YAML."""

    model_config = ConfigDict(extra="forbid", frozen=True)
    method: Literal["scs_curve_number"] = "scs_curve_number"
    initialAbstractionRatio: Literal[0.2] = 0.2
    curveNumbers: Literal["scale_and_offset_applied"] = "scale_and_offset_applied"
    areaWeighting: Literal["wgs84_fractional_cell_area"] = "wgs84_fractional_cell_area"


async def resolve_runoff_sources[T: StormRunoffInputs](
    context: OperationContext,
    inputs: T,
    primary: AuthorizedRaster | TemporalObservation,
) -> tuple[RunoffSources, T]:
    """Open the original polygon selection and curve-number raster for this attempt.

    Args:
        context: Processing's authorized vector reader.
        inputs: Path-free submitted inputs or the prepared run.
        primary: Reauthorized raster file or exact temporal observation.

    Returns:
        Ephemeral native sources and the unchanged inputs for the worker.

    Raises:
        ProcessingError: If vector access is unavailable.
        SelectionUnavailableError: If the source or selected features cannot be read.
    """
    if context.areas is None:
        raise ProcessingError(
            "selection_unavailable", "Polygon layer reading is unavailable.", 409
        )
    polygon = await context.areas.resolve_for_sampling(inputs.area)
    raster = (
        primary if isinstance(primary, TemporalObservation) else primary.source_path
    )
    return (raster, polygon), inputs


async def prepare_storm_runoff(
    context: OperationContext,
    queued: QueuedStormRunoff,
    primary: AuthorizedRaster | TemporalObservation,
) -> PreparedJobPlan:
    """Locate the clipped native grid through the ordinary supervised worker.

    Args:
        context: Worker source access, native process and area accuracy settings.
        queued: Storm and source selections accepted by the model.
        primary: Authorized curve-number raster file or observation.

    Returns:
        Durable path-free plan for the map and its area-weighted statistics.

    Raises:
        ProcessingError: If the raster or selected polygons cannot supply the output grid.
    """
    sources, inputs = await resolve_runoff_sources(context, queued.request, primary)
    status, result = await context.run_native(
        storm_runoff_target,
        ("plan", (sources, inputs, context.aggregate_limits)),
        None,
        context.native,
    )
    if status != "ok":
        raise ProcessingError(*result)
    return PreparedJobPlan(
        operation=OPERATION,
        specification=result.model_dump(mode="json", by_alias=True),
        summary={},
    )


def plan_storm_runoff(
    sources: RunoffSources, inputs: StormRunoffInputs, limits: RasterAggregateLimits
) -> StormRunoffPlan:
    """Locate the selected polygons on the original grid without reading curve numbers.

    Args:
        sources: Authorized raster and resolved polygon features for this attempt.
        inputs: Path-free input identities and uniform event rainfall.
        limits: Processing's ground-area accuracy settings.

    Returns:
        Native-grid Float64 map definition and polygon bounds for execution.

    Raises:
        ProcessingError: If the raster is unsupported or misses the selected polygons.
    """
    bounds, pixel_bounds, grid = plan_runoff_grid(*sources, inputs.area, limits)
    return StormRunoffPlan(
        raster=inputs.raster,
        area=inputs.area,
        rainfall_mm=inputs.rainfall_mm,
        grid=grid,
        bounds=bounds,
        pixel_bounds=pixel_bounds,
    )


def plan_runoff_grid(
    raster: RasterData,
    polygon: ResolvedCatalogSelection,
    selection: ModelVectorSelection,
    limits: RasterAggregateLimits,
) -> tuple[CanonicalWgs84Bounds, tuple[float, float, float, float], RasterResultGrid]:
    """Locate the cells covering a storm's study area on the reference raster.

    Args:
        raster: Authorized native grid for runoff depths and area measurements.
        polygon: Original resolved polygon features supplying the study area.
        selection: Public identity of the same polygon selection.
        limits: Processing's ground-area accuracy settings.

    Returns:
        Geographic study bounds, unpadded native pixel bounds and clipped grid.

    Raises:
        ProcessingError: If the reference raster cannot support area calculations.
        NoRasterBoundsOverlapError: If the areas do not overlap.
    """
    bounds = selection_summary(polygon, limits=None)["bbox"]
    area = AggregateArea(
        kind="catalogSelection",
        bounds=bounds,
        catalogSelection=selection,
        resolved=polygon,
    )
    with open_raster_data(raster) as source:
        validate_supported_raster(source, raster)
        prepare_raster_for_wgs84_bounds(source, bounds)
        with closing(
            PolygonRasterizer(source, polygon, None, read_limits=None)
        ) as features:
            pixel_bounds = features.pixel_bounds
        weights = PixelAreaCalculator(
            source, area, limits, planning=True, catalog_pixel_bounds=pixel_bounds
        )
        window = weights.window
        grid = RasterResultGrid(
            width=int(window.width),
            height=int(window.height),
            dtype="float64",
            crs=source.crs.to_wkt(version="WKT2_2019"),
            transform=tuple(window_transform(window, source.transform))[:6],
        )
    return bounds, pixel_bounds, grid


def event_runoff_depth(
    curve_numbers: NDArray[np.float64], rainfall_mm: float
) -> NDArray[np.float64]:
    """Return SCS direct runoff in mm for each selected, unmasked curve number.

    Args:
        curve_numbers: Physical curve numbers after applying the band's scale and offset.
        rainfall_mm: Nonnegative finite rainfall for one storm.

    Returns:
        Depth for each input cell, zero when rain does not exceed initial loss.

    Raises:
        ProcessingError: If a selected curve number is outside (0, 100] or nonfinite.
    """
    if not np.all((curve_numbers > 0) & (curve_numbers <= 100)):
        raise ProcessingError(
            "invalid_curve_number",
            "Curve numbers in the study area must be greater than 0 and at most 100. Check the selected raster or its NoData value.",
            422,
        )
    # Initial loss is 0.2 S, with S = 254 (100 - CN) / CN in millimetres.
    # This form avoids squaring the positive excess rainfall.
    with np.errstate(over="ignore"):
        initial_loss = 50.8 * (100.0 - curve_numbers) / curve_numbers
        excess = rainfall_mm - initial_loss
        active = excess > 0
        runoff = np.zeros_like(curve_numbers)
        runoff[active] = excess[active] / (
            1.0 + 5.0 * (initial_loss[active] / excess[active])
        )
    return runoff


def runoff_statistics(volume_m3: float, area_ha: float) -> list[dict[str, Any]]:
    """Build the displayed and downloadable summary for the assessed part of the AOI.

    Args:
        volume_m3: Sum of runoff depth times its contributing cell area, in cubic metres.
        area_ha: Hectares with valid curve numbers, including cells that generated zero runoff.

    Returns:
        Typed volume, mean-depth and contributing-area rows. An empty valid area
        leaves the two runoff estimates missing.
    """
    mean_mm = volume_m3 / (10.0 * area_ha) if area_ha else None
    measurements = (
        (
            "Generated runoff volume (m³)",
            "Sum of depth × contributing area",
            "m³",
            volume_m3 if area_ha else None,
        ),
        (
            "Area-weighted runoff depth (mm)",
            "Volume divided by contributing area",
            "mm",
            mean_mm,
        ),
        (
            "Area with valid curve numbers (ha)",
            "Sum of contributing cell areas",
            "ha",
            area_ha,
        ),
    )
    return [
        AggregateValue(
            label=label,
            expression=expression,
            value=str(value) if value is not None else None,
            valueType="float" if value is not None else None,
            state="ok" if value is not None else "no_valid_data",
            aggregates=[],
            unit=unit,
        ).model_dump()
        for label, expression, unit, value in measurements
    ]


def calculate_storm_runoff(
    sources: RunoffSources,
    plan: StormRunoffPlan,
    directory: Path,
    limits: RasterAggregateLimits,
) -> AggregateArtifact:
    """Write a runoff-depth map and integrate event volume over the selected polygons.

    Args:
        sources: Authorized original raster and polygon selection.
        plan: Saved storm depth, native grid and selected area bounds.
        directory: Empty, attempt-owned output directory.
        limits: Accuracy settings for WGS84 fractional ground area.

    Returns:
        Primary statistics CSV and validated, map-ready depth GeoTIFF.

    Raises:
        ProcessingError: If curve numbers are invalid, the total is unrepresentable,
            or the GeoTIFF fails output verification.
        OSError: If an input cannot be read or a result file cannot be completed.
    """
    raster, polygon = sources
    area = AggregateArea(
        kind="catalogSelection",
        bounds=plan.bounds,
        catalogSelection=plan.area,
        resolved=polygon,
    )
    grid = plan.grid
    stage = directory / "runoff-stage.tif"
    area_ha = volume_m3 = 0.0
    valid_pixels = 0
    progress = NativeStageProgress(directory)
    with (
        open_raster_data(raster) as source,
        rasterio.open(
            stage,
            "w",
            driver="GTiff",
            width=grid.width,
            height=grid.height,
            count=1,
            dtype="float64",
            crs=grid.crs,
            transform=Affine(*grid.transform),
            tiled=True,
            blockxsize=256,
            blockysize=256,
            nodata=np.nan,
            BIGTIFF="IF_SAFER",
        ) as output,
    ):
        prepare_raster_for_wgs84_bounds(source, plan.bounds)
        weights = PixelAreaCalculator(
            source, area, limits, catalog_pixel_bounds=plan.pixel_bounds
        )
        output.set_band_unit(1, "mm")
        scale, offset = source.scales[0], source.offsets[0]
        total = math.ceil(grid.width / 256) * math.ceil(grid.height / 256)
        progress.report("storm_runoff", 0, total, "blocks")
        for index, (_, tile) in enumerate(output.block_windows(1), start=1):
            source_window = Window(
                weights.window.col_off + tile.col_off,
                weights.window.row_off + tile.row_off,
                tile.width,
                tile.height,
            )
            hectares = weights.calculate_hectares(source_window)
            selected = hectares > 0
            depth_map = np.full(hectares.shape, np.nan, dtype=np.float64)
            if selected.any():
                values = read_native_raster_window(source, source_window)
                valid = selected & ~np.ma.getmaskarray(values)
                curve_numbers = values.data[valid].astype(np.float64) * scale + offset
                depths = event_runoff_depth(curve_numbers, plan.rainfall_mm)
                depth_map[valid] = depths
                valid_area = hectares[valid]
                area_ha += float(np.sum(valid_area))
                # One millimetre on one hectare generates ten cubic metres.
                volume_m3 += float(np.sum(depths * valid_area)) * 10.0
                valid_pixels += depths.size
            output.write(depth_map, 1, window=tile)
            progress.report("storm_runoff", index, total, "blocks")
    if not math.isfinite(volume_m3):
        raise ProcessingError(
            "volume_overflow",
            "Runoff volume exceeds the numerical range for this storm and area.",
            422,
        )
    progress.report("creating_cog", 0, 1, "files")
    depth_file = write_float64_cog(
        stage,
        directory / "runoff-depth.tif",
        grid,
        valid_pixels,
        "mm",
        reference=raster if isinstance(raster, Path) else None,
        output_name="depth",
        description="The runoff-depth map",
    )
    progress.report("creating_cog", 1, 1, "files")
    rows = runoff_statistics(volume_m3, area_ha)
    contents = statistics_csv(rows)
    (directory / "result.csv").write_bytes(contents)
    provenance = {
        "operation": plan.operation,
        "inputs": plan.model_dump(
            mode="json", by_alias=True, include={"raster", "area", "rainfall_mm"}
        ),
        "grid": grid.model_dump(mode="json"),
        "numericalPolicy": StormRunoffPolicy().model_dump(mode="json"),
        "sourceBand": {"scale": scale, "offset": offset},
        "validPixels": valid_pixels,
        "depthSha256": depth_file.sha256,
        "statistics": rows,
    }
    (directory / "provenance.json").write_text(
        json.dumps(provenance, allow_nan=False), encoding="utf-8"
    )
    return AggregateArtifact(
        filename="storm-runoff.csv",
        size=len(contents),
        sha256=hashlib.sha256(contents).hexdigest(),
        rows=rows,
        additional_outputs=(depth_file,),
    )


def storm_runoff_target(
    writer: ProcessResultWriter,
    action: Literal["plan", "calculate"],
    arguments: tuple[Any, ...],
) -> None:
    """Run storm planning or calculation in the supervised native process.

    Args:
        writer: Supervisor's result channel.
        action: Select grid preparation or full storm execution.
        arguments: Authorized arguments for the selected action.
    """
    try:
        result = (
            plan_storm_runoff(*arguments)
            if action == "plan"
            else calculate_storm_runoff(*arguments)
        )
        writer.put(("ok", result))
    except ProcessingError as error:
        writer.put(("error", (error.code, error.detail, error.status)))
    except NoRasterBoundsOverlapError:
        writer.put(
            (
                "error",
                (
                    "no_overlap",
                    "The study area does not overlap the curve-number raster.",
                    422,
                ),
            )
        )
    except GeometryValidationError:
        writer.put(
            (
                "error",
                (
                    "invalid_area",
                    "Check that the study area contains valid polygons matching the selected filter.",
                    422,
                ),
            )
        )
    except Exception:
        logging.getLogger(__name__).exception("Storm runoff %s failed", action)
        writer.put(
            (
                "error",
                (
                    "storm_runoff_failed",
                    "The storm calculation could not read the selected raster and polygons or write its results.",
                    422,
                ),
            )
        )

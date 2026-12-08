"""Run a monthly terrestrial evapotranspiration map on a selected polygon and grid."""

from calendar import monthrange
from contextlib import ExitStack, closing
from datetime import date
import json
import logging
import math
from pathlib import Path
from typing import Annotated, Any, Literal

from affine import Affine
import numpy as np
from pydantic import BaseModel, ConfigDict, Field, FiniteFloat
import rasterio
from rasterio.enums import MaskFlags
from rasterio.windows import Window, transform as window_transform

from eolab_app.bounded_geometry import GeometryValidationError
from eolab_app.bounded_vector import PolygonRasterizer
from eolab_app.catalog_selection import ModelVectorSelection, ResolvedCatalogSelection
from eolab_app.execution.bounded_process import ProcessResultWriter
from eolab_app.processing.aggregate_models import RasterAggregateLimits
from eolab_app.processing.artifacts import NativeStageProgress
from eolab_app.processing.clip_models import ClipArtifact
from eolab_app.processing.model_result_contracts import RasterResultGrid
from eolab_app.processing.models import PreparedJobPlan, ProcessingError
from eolab_app.processing.monthly_aet_physics import (
    INPUT_BANDS,
    OUTPUT_LABELS,
    monthly_water_depths,
)
from eolab_app.processing.operation_context import OperationContext
from eolab_app.processing.raster_mask import temporary_polygon_mask
from eolab_app.processing.raster_output import write_float64_cog
from eolab_app.raster.bounded_window import NoRasterBoundsOverlapError
from eolab_app.raster.models import AuthorizedRaster
from eolab_app.raster.reader import open_raster_data
from eolab_app.raster.source_contract import (
    require_raster_analysis_georeferencing,
    require_signed_raster_dependencies,
)
from eolab_app.raster.source_models import RasterAnalysisSourceReference
from eolab_app.raster.temporal import TemporalObservation

OPERATION = "hydrology.monthly_aet.v1"
type ForcingSources = tuple[Path, ResolvedCatalogSelection]


class MonthlyAetInputs(BaseModel):
    """Identify one prepared monthly forcing raster, the mapped area and the NDVI change."""

    model_config = ConfigDict(extra="forbid", frozen=True)
    raster: RasterAnalysisSourceReference
    area: ModelVectorSelection
    ndvi_change: Annotated[FiniteFloat, Field(strict=True, ge=-1, le=1)]


class QueuedMonthlyAet(BaseModel):
    """Keep the original path-free choices for a queued monthly AET run."""

    model_config = ConfigDict(extra="forbid", frozen=True)
    operation: Literal["hydrology.monthly_aet.v1"] = OPERATION
    request: MonthlyAetInputs


class MonthlyAetPlan(MonthlyAetInputs):
    """Locate the polygon window on the source grid and retain the observation month."""

    operation: Literal["hydrology.monthly_aet.v1"] = OPERATION
    month: date
    col_off: int
    row_off: int
    grid: RasterResultGrid


class MonthlyAetPolicy(BaseModel):
    """Record the actual month, daily energy conversion and fixed model assumptions."""

    model_config = ConfigDict(extra="forbid", frozen=True)
    month: date
    days: int
    method: Literal["monthly_terrestrial_PT_JPL"] = "monthly_terrestrial_PT_JPL"
    priestleyTaylorAlpha: Literal[1.26] = 1.26
    psychrometricKpaPerC: Literal[0.0662] = 0.0662
    latentHeatMjPerKg: Literal[2.45] = 2.45
    groundHeatMjPerM2Day: Literal[0] = 0
    polygonInclusion: Literal["pixel_center"] = "pixel_center"


def numerical_policy(plan: MonthlyAetPlan) -> MonthlyAetPolicy:
    """Describe the conversion from mean daily energy to this calendar month's water.

    Args:
        plan: Prepared run with the original input month.

    Returns:
        The same numerical settings recorded in provenance and Run YAML.
    """
    return MonthlyAetPolicy(
        month=plan.month, days=monthrange(plan.month.year, plan.month.month)[1]
    )


async def resolve_aet_sources[T: MonthlyAetInputs](
    context: OperationContext,
    inputs: T,
    primary: AuthorizedRaster | TemporalObservation,
) -> tuple[ForcingSources, T]:
    """Resolve the forcing file and the original selected polygon features for a run.

    Args:
        context: Worker capabilities for the captured vector selection.
        inputs: Validated run inputs or the prepared plan.
        primary: Raster resolved through the worker's ordinary source authorization.

    Returns:
        Attempt-local source descriptions and the unchanged public inputs.

    Raises:
        ProcessingError: If the raster is an individual temporal observation or
            the vector reader is unavailable.
    """
    if isinstance(primary, TemporalObservation):
        raise ProcessingError(
            "unsupported_source", "Choose a prepared monthly AET input GeoTIFF.", 422
        )
    if context.areas is None:
        raise ProcessingError(
            "selection_unavailable", "Polygon layer reading is unavailable.", 409
        )
    return (
        primary.source_path,
        await context.areas.resolve_for_sampling(inputs.area),
    ), inputs


async def prepare_aet(
    context: OperationContext,
    queued: QueuedMonthlyAet,
    primary: AuthorizedRaster | TemporalObservation,
) -> PreparedJobPlan:
    """Prepare the map grid and calendar month in the supervised native worker.

    Args:
        context: Existing execution and source-reading capabilities.
        queued: Path-free choices accepted at submission.
        primary: Authorized monthly raster.

    Returns:
        Durable run specification and the grid shown in the result details.

    Raises:
        ProcessingError: If the forcing or polygon selection cannot be used.
    """
    sources, inputs = await resolve_aet_sources(context, queued.request, primary)
    status, result = await context.run_native(
        monthly_aet_target, ("plan", (sources, inputs)), None, context.native
    )
    if status != "ok":
        raise ProcessingError(*result)
    return PreparedJobPlan(
        operation=OPERATION,
        specification=result.model_dump(mode="json", by_alias=True),
        summary={"grid": result.grid.model_dump(mode="json")},
    )


def plan_aet(sources: ForcingSources, inputs: MonthlyAetInputs) -> MonthlyAetPlan:
    """Validate a monthly forcing stack and find its native cells around the polygon.

    Args:
        sources: Authorized input GeoTIFF and selected original features.
        inputs: Path-free source selections and the requested greenness change.

    Returns:
        Calendar month, pixel offsets and the clipped native grid.

    Raises:
        ProcessingError: If the source lacks the prepared physical-unit bands or month.
        NoRasterBoundsOverlapError: If the selected polygon misses the raster.
    """
    path, polygon = sources
    with open_raster_data(path) as source:
        try:
            require_signed_raster_dependencies(source, path)
            require_raster_analysis_georeferencing(source)
            if source.driver != "GTiff" or source.descriptions != INPUT_BANDS:
                raise ValueError(
                    "Choose a prepared monthly AET GeoTIFF with the six named bands in the documented order."
                )
            if not all(t in {"float32", "float64"} for t in source.dtypes) or not all(
                scale == 1 and offset == 0
                for scale, offset in zip(source.scales, source.offsets, strict=True)
            ):
                raise ValueError(
                    "AET input bands must store physical floating-point values without scaling."
                )
            if (
                source.nodata is None
                or not math.isnan(source.nodata)
                or any(
                    not set(flags)
                    <= {MaskFlags.all_valid, MaskFlags.nodata, MaskFlags.per_dataset}
                    for flags in source.mask_flag_enums
                )
            ):
                raise ValueError(
                    "AET inputs require NaN NoData and an optional embedded validity mask."
                )
            month_tag = source.tags().get("AET_MONTH", "")
            try:
                month = date.fromisoformat(month_tag + "-01")
                if month.isoformat()[:7] != month_tag:
                    raise ValueError
            except ValueError as error:
                raise ValueError(
                    "The AET input needs an AET_MONTH tag in YYYY-MM form."
                ) from error
        except ValueError as error:
            raise ProcessingError("unsupported_source", str(error), 422) from error
        with closing(
            PolygonRasterizer(source, polygon, None, read_limits=None)
        ) as features:
            window = features.source_window
        grid = RasterResultGrid(
            width=int(window.width),
            height=int(window.height),
            dtype="float64",
            crs=source.crs.to_wkt(version="WKT2_2019"),
            transform=tuple(window_transform(window, source.transform))[:6],
        )
    return MonthlyAetPlan(
        **inputs.model_dump(by_alias=True),
        month=month,
        grid=grid,
        col_off=int(window.col_off),
        row_off=int(window.row_off),
    )


def calculate_aet(
    sources: ForcingSources,
    plan: MonthlyAetPlan,
    directory: Path,
    limits: RasterAggregateLimits,
) -> ClipArtifact:
    """Write monthly AET and its three components as independently inspectable COGs.

    Args:
        sources: Authorized monthly raster and polygon features.
        plan: Input identities, observation month, greenness change and output grid.
        directory: Private attempt workspace for staged and published files.
        limits: Processing settings for the temporary polygon mask.

    Returns:
        Primary monthly AET artifact and three registered map outputs.

    Raises:
        ProcessingError: If output integrity verification fails.
        OSError: If a source or attempt file cannot be read or written.
    """
    path, polygon = sources
    grid = plan.grid
    window = Window(plan.col_off, plan.row_off, grid.width, grid.height)
    policy = numerical_policy(plan)
    month = plan.month.strftime("%Y-%m")
    progress = NativeStageProgress(directory)
    stages = {name: directory / f"{name}-stage.tif" for name in OUTPUT_LABELS}
    valid_pixels = 0
    with (
        open_raster_data(path) as source,
        closing(
            PolygonRasterizer(
                source, polygon, None, read_limits=None, max_retained_polygon_bytes=None
            )
        ) as features,
        temporary_polygon_mask(source, window, features, directory, limits) as mask,
        ExitStack() as stack,
    ):
        outputs = {}
        for name, stage in stages.items():
            dataset = stack.enter_context(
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
                )
            )
            dataset.set_band_unit(1, "mm")
            dataset.set_band_description(1, OUTPUT_LABELS[name])
            dataset.update_tags(
                AET_MONTH=month, METHOD=policy.method, NDVI_CHANGE=plan.ndvi_change
            )
            outputs[name] = dataset
        total = math.ceil(grid.width / 256) * math.ceil(grid.height / 256)
        progress.report("monthly_aet", 0, total, "blocks")
        for index, (_, tile) in enumerate(outputs["aet"].block_windows(1), 1):
            native = Window(
                plan.col_off + tile.col_off,
                plan.row_off + tile.row_off,
                tile.width,
                tile.height,
            )
            forcing = source.read(
                window=native, masked=True, out_dtype="float64"
            ).filled(np.nan)
            forcing[:, mask.read(1, window=tile) == 0] = np.nan
            depths = monthly_water_depths(forcing, policy.days, plan.ndvi_change)
            for name, depth in depths.items():
                outputs[name].write(depth, 1, window=tile)
            valid_pixels += int(np.count_nonzero(np.isfinite(depths["aet"])))
            progress.report("monthly_aet", index, total, "blocks")
    files = {}
    progress.report("creating_cog", 0, len(stages), "files")
    for name, stage in stages.items():
        filename = "result.tif" if name == "aet" else f"{name}-{month}.tif"
        files[name] = write_float64_cog(
            stage,
            directory / filename,
            grid,
            valid_pixels,
            "mm",
            reference=path,
            output_name=name,
            description=OUTPUT_LABELS[name],
        )
        progress.report("creating_cog", len(files), len(stages), "files")
    provenance = {
        "operation": OPERATION,
        "inputs": plan.model_dump(
            mode="json", by_alias=True, include={"raster", "area", "ndvi_change"}
        ),
        "inputBands": INPUT_BANDS,
        "grid": grid.model_dump(mode="json"),
        "validPixels": valid_pixels,
        "numericalPolicy": policy.model_dump(mode="json"),
        "sha256": {name: file.sha256 for name, file in files.items()},
    }
    (directory / "provenance.json").write_text(
        json.dumps(provenance, allow_nan=False), encoding="utf-8"
    )
    primary = files.pop("aet")
    return ClipArtifact(
        filename=f"monthly-aet-{month}.tif",
        size=primary.size,
        sha256=primary.sha256,
        valid_pixels=valid_pixels,
        additional_outputs=tuple(files.values()),
    )


def monthly_aet_target(
    writer: ProcessResultWriter,
    action: Literal["plan", "calculate"],
    arguments: tuple[Any, ...],
) -> None:
    """Plan or calculate monthly AET through the worker's native result channel.

    Args:
        writer: Result channel owned by the supervising worker.
        action: Select native planning or calculation.
        arguments: Attempt-local arguments for the chosen action.
    """
    try:
        result = plan_aet(*arguments) if action == "plan" else calculate_aet(*arguments)
        writer.put(("ok", result))
    except ProcessingError as error:
        writer.put(("error", (error.code, error.detail, error.status)))
    except NoRasterBoundsOverlapError:
        writer.put(
            (
                "error",
                (
                    "no_overlap",
                    "The study polygons do not overlap the monthly input raster.",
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
                    "Choose valid study polygons matching the selected filter.",
                    422,
                ),
            )
        )
    except Exception:
        logging.getLogger(__name__).exception("Monthly AET %s failed", action)
        writer.put(
            (
                "error",
                (
                    "aet_failed",
                    "The monthly AET calculation could not read its inputs or write the maps.",
                    422,
                ),
            )
        )

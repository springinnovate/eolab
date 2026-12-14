"""Calculate independent raster statistics for each original polygon in a model run."""

import csv
from collections.abc import Callable
from dataclasses import dataclass, field
from datetime import datetime
import hashlib
import json
from math import ceil
from pathlib import Path
from time import monotonic
from typing import Any, Literal

import numpy as np
from pydantic import BaseModel, ConfigDict
from rasterio.crs import CRS
from rasterio.windows import Window

from eolab_app.bounded_vector import identified_native_polygons
from eolab_app.catalog_selection import (
    ModelVectorSelection,
    ResolvedCatalogSelection,
    SelectionUnavailableError,
)
from eolab_app.execution.bounded_process import ProcessResultWriter
from eolab_app.processing.aggregate_models import RasterAggregateLimits
from eolab_app.processing.aggregate_windows import (
    iter_raster_read_windows,
    plan_raster_read_windows,
)
from eolab_app.processing.artifacts import NativeStageProgress
from eolab_app.processing.models import Artifact, PreparedJobPlan, ProcessingError
from eolab_app.processing.operation_context import OperationContext
from eolab_app.processing.raster_aggregate import TILE_SIDE, accumulate_raster_tile
from eolab_app.processing.raster_expression import Calculation, compile_expression
from eolab_app.processing.raster_input import validate_supported_raster
from eolab_app.processing.raster_mask import temporary_polygon_mask
from eolab_app.raster.bounded_window import (
    NoRasterBoundsOverlapError,
    project_raster_polygons,
    source_window_for_projected_geometries,
)
from eolab_app.raster.models import AuthorizedRaster
from eolab_app.raster.reader import RasterData, RasterDataset, open_raster_data
from eolab_app.raster.source_contract import read_native_raster_window
from eolab_app.raster.source_models import RasterAnalysisSourceReference
from eolab_app.raster.temporal import TemporalObservation

OPERATION = "raster.polygon_statistics.v1"
STATISTICS = ("mean", "min", "max", "sum")


class PolygonStatisticsInputs(BaseModel):
    """The authorized raster and original polygon selection captured on submission."""

    model_config = ConfigDict(extra="forbid", frozen=True)
    raster: RasterAnalysisSourceReference
    polygons: ModelVectorSelection


class QueuedPolygonStatistics(BaseModel):
    """A path-free queued per-feature statistics calculation."""

    model_config = ConfigDict(extra="forbid", frozen=True)
    operation: Literal["raster.polygon_statistics.v1"] = OPERATION
    request: PolygonStatisticsInputs


class PolygonStatisticsPlan(PolygonStatisticsInputs):
    """Saved worker inputs for streaming selected features from the original source."""

    operation: Literal["raster.polygon_statistics.v1"] = OPERATION


class PolygonStatisticsPolicy(BaseModel):
    """Record the pixel inclusion rule and the source feature identifier used in the CSV."""

    model_config = ConfigDict(extra="forbid", frozen=True)
    pixelInclusion: Literal["cell_center"] = "cell_center"
    featureId: Literal["source_feature_id"] = "source_feature_id"


@dataclass(frozen=True)
class PolygonStatisticsArtifact(Artifact):
    """Identify the complete per-feature CSV and its number of selected polygons."""

    feature_count: int
    result_name: str = field(default="result.csv", kw_only=True)
    media_type: str = field(default="text/csv", kw_only=True)


async def prepare_polygon_statistics(
    context: OperationContext,
    queued: QueuedPolygonStatistics,
    primary: AuthorizedRaster | TemporalObservation,
) -> PreparedJobPlan:
    """Capture the submitted sources for the ordinary native worker attempt.

    Args:
        context: Processing resources for this attempt.
        queued: Validated raster and vector selection.
        primary: Raster authorized during preparation.

    Returns:
        Path-free plan over the captured sources. Per-feature windows are computed during execution.
    """
    plan = PolygonStatisticsPlan(
        raster=queued.request.raster, polygons=queued.request.polygons
    )
    return PreparedJobPlan(
        operation=OPERATION,
        specification=plan.model_dump(mode="json", by_alias=True),
        summary={},
    )


async def resolve_polygon_statistics_inputs(
    context: OperationContext,
    spec: PolygonStatisticsPlan,
    primary: AuthorizedRaster | TemporalObservation,
) -> tuple[tuple[RasterData, ResolvedCatalogSelection], PolygonStatisticsPlan]:
    """Resolve the raster and filtered vector for this worker attempt.

    Args:
        context: Authorized source readers and retained private inputs.
        spec: Saved path-free raster and polygon choices.
        primary: Reauthorized original raster or selected observation.

    Returns:
        Native raster and polygon source plus the saved plan.

    Raises:
        ProcessingError: If vector reading is unavailable.
        SelectionUnavailableError: If the original selection is unavailable.
    """
    if context.areas is None:
        raise ProcessingError(
            "selection_unavailable", "Polygon layer reading is unavailable.", 409
        )
    raster = (
        primary if isinstance(primary, TemporalObservation) else primary.source_path
    )
    polygons = await context.areas.resolve_for_sampling(spec.polygons)
    return (raster, polygons), spec


def describe_polygon_work(stage: dict[str, Any], now: datetime) -> str:
    """Describe the current polygon and estimate only its remaining raster work.

    Args:
        stage: Completed polygon count and the current polygon's block measurements.
        now: Server time when the browser requests an update.

    Returns:
        Progress through the polygon's bounding window. A rough estimate appears
        after several blocks and seconds of work and disappears if reads stall.
        Other polygons can have very different sizes and are never extrapolated.
    """
    number = stage["completed"] + 1
    details = stage["details"]
    blocks, total = details["blocks"], details["totalBlocks"]
    if not blocks:
        return f"Preparing polygon {number:,}"
    message = f"Measuring polygon {number:,} · {blocks:,} of {total:,} raster blocks"
    elapsed = details["elapsedSeconds"]
    age = (now - datetime.fromisoformat(stage["lastProgressAt"])).total_seconds()
    if 5 <= blocks < total and elapsed >= 5 and age <= 15:
        remaining = elapsed * (total - blocks) / blocks
        duration = (
            f"{round(remaining / 60)} min"
            if remaining >= 60
            else f"{ceil(remaining)} sec"
        )
        message += f" · About {duration} left for this polygon"
    return message


def summarize_polygon(
    dataset: RasterDataset,
    crs: CRS,
    geometry: dict[str, Any],
    directory: Path,
    limits: RasterAggregateLimits,
    report_blocks: Callable[[int, int, float], None],
) -> tuple[object, ...]:
    """Measure one polygon independently using the standard raster validity and reduction rules.

    Args:
        dataset: Open and validated native raster.
        crs: CRS in which the polygon's edges are defined.
        geometry: One original polygon or multipolygon, including its holes.
        directory: Private calculation directory for the temporary pixel mask.
        limits: Existing Processing lifecycle settings.
        report_blocks: Report completed and planned blocks and seconds spent
            checking this polygon's raster window, excluding mask preparation.

    Returns:
        Coverage state, valid-cell count, and the requested statistics in CSV order.

    Raises:
        ValueError: If the source geometry cannot be projected to the raster.
        OSError: If the original raster or temporary mask cannot be read or written.
    """
    projected = project_raster_polygons(
        dataset, (geometry,), None, source_crs=crs, maximum_output_coordinates=None
    )
    try:
        window = source_window_for_projected_geometries(dataset, projected)
    except NoRasterBoundsOverlapError:
        return ("no_coverage", 0, *([None] * len(STATISTICS)))
    estimates = [
        Calculation(compile_expression(f"{name}(a)", "a")) for name in STATISTICS
    ]
    block_shape = dataset.block_shapes[0]
    plan = plan_raster_read_windows(
        window, block_shape, dataset.width, dataset.height, None, TILE_SIDE
    )
    included = 0
    report_blocks(0, plan.readWindows, 0.0)
    with temporary_polygon_mask(dataset, window, projected, directory, limits) as mask:
        blocks = iter_raster_read_windows(
            window, block_shape, dataset.width, dataset.height, plan
        )
        started = monotonic()
        for completed_blocks, (block, _) in enumerate(blocks, 1):
            part = block.intersection(window)
            local = Window(
                part.col_off - window.col_off,
                part.row_off - window.row_off,
                part.width,
                part.height,
            )
            inside = mask.read(1, window=local).view(np.bool_)
            count = np.count_nonzero(inside)
            if count:
                included += count
                accumulate_raster_tile(
                    estimates, read_native_raster_window(dataset, part), inside, None
                )
            report_blocks(completed_blocks, plan.readWindows, monotonic() - started)
    rows = [estimate.result() for estimate in estimates]
    valid = rows[0]["aggregates"][0]["validPixels"]
    if not valid:
        return (
            "no_valid_data" if included else "no_coverage",
            0,
            *([None] * len(STATISTICS)),
        )
    if any(row["state"] != "ok" for row in rows):
        raise ProcessingError(
            "polygon_statistic_failed",
            "A polygon statistic could not be represented.",
            422,
        )
    return ("ok", valid, *(row["value"] for row in rows))


def calculate_polygon_statistics(
    sources: tuple[RasterData, ResolvedCatalogSelection],
    spec: PolygonStatisticsPlan,
    directory: Path,
    limits: RasterAggregateLimits,
) -> PolygonStatisticsArtifact:
    """Write one CSV row per selected polygon and report completed rows and raster blocks.

    Args:
        sources: Reauthorized raster and polygon layer with the submitted predicate.
        spec: Path-free input identities retained in provenance.
        directory: Attempt-owned output and scratch directory.
        limits: Processing lifecycle settings for native mask preparation.

    Returns:
        CSV size, checksum, and feature count.

    Raises:
        ProcessingError: If the input raster or a numerical result is unsupported.
        OSError: If a source or output cannot be read or written.
    """
    raster, polygons = sources
    output = directory / "result.csv"
    progress = NativeStageProgress(directory)
    progress.report("opening_inputs")
    with (
        open_raster_data(raster) as dataset,
        identified_native_polygons(polygons, limits=None) as (
            crs,
            records,
            total_polygons,
        ),
        output.open("w", encoding="utf-8", newline="") as stream,
    ):
        validate_supported_raster(dataset, raster)
        writer = csv.writer(stream)
        writer.writerow(("feature_id", "state", "valid_pixels", *STATISTICS))
        completed_polygons = 0

        def report_polygon_progress(
            completed_blocks: int = 0,
            total_blocks: int | None = None,
            elapsed_seconds: float = 0.0,
        ) -> None:
            """Report completed CSV rows and any work inside the next polygon.

            Args:
                completed_blocks: Blocks checked, including empty parts of the mask.
                total_blocks: Blocks in the current window, or None between polygons.
                elapsed_seconds: Time spent checking the blocks so far.

            Raises:
                OSError: If the native progress snapshot cannot be saved.
            """
            details = None
            if total_blocks is not None:
                details = {
                    "blocks": completed_blocks,
                    "totalBlocks": total_blocks,
                    "elapsedSeconds": elapsed_seconds,
                }
            unit = (
                "polygon" if (total_polygons or completed_polygons) == 1 else "polygons"
            )
            progress.report(
                "measuring_polygons",
                completed_polygons,
                total_polygons,
                unit,
                details=details,
            )

        for feature_id, geometry in records:
            values = summarize_polygon(
                dataset, crs, geometry, directory, limits, report_polygon_progress
            )
            writer.writerow((feature_id, *values))
            completed_polygons += 1
            report_polygon_progress()
        if total_polygons is None or not completed_polygons:
            total_polygons = completed_polygons
            report_polygon_progress()
        progress.report("finishing_csv")
        grid = {
            "crs": dataset.crs.to_string(),
            "transform": tuple(dataset.transform)[:6],
            "width": dataset.width,
            "height": dataset.height,
            "storedUnit": dataset.units[0],
        }
    with output.open("rb") as stream:
        digest = hashlib.file_digest(stream, "sha256").hexdigest()
    provenance = {
        "inputs": spec.model_dump(mode="json", by_alias=True),
        "grid": grid,
        "policy": PolygonStatisticsPolicy().model_dump(),
        "statistics": STATISTICS,
        "featureCount": completed_polygons,
        "sha256": digest,
    }
    (directory / "provenance.json").write_text(
        json.dumps(provenance, allow_nan=False), encoding="utf-8"
    )
    return PolygonStatisticsArtifact(
        size=output.stat().st_size,
        sha256=digest,
        filename="polygon-statistics.csv",
        feature_count=completed_polygons,
    )


def polygon_statistics_target(
    writer: ProcessResultWriter, action: str, arguments: tuple[Any, ...]
) -> None:
    """Run the per-feature reduction under ordinary native worker supervision.

    Args:
        writer: Worker result channel for a complete artifact or sanitized error.
        action: Calculation action selected by the operation registry.
        arguments: Authorized sources, saved plan, output directory and settings.
    """
    try:
        writer.put(("ok", calculate_polygon_statistics(*arguments)))
    except ProcessingError as error:
        writer.put(("error", (error.code, error.detail, error.status)))
    except SelectionUnavailableError as error:
        writer.put(("error", ("selection_unavailable", error.detail, 409)))
    except ValueError:
        writer.put(
            (
                "error",
                (
                    "invalid_polygon_statistics",
                    "Check the selected polygons and raster projection.",
                    422,
                ),
            )
        )
    except Exception:
        writer.put(
            (
                "error",
                (
                    "polygon_statistics_failed",
                    "The source or result file could not be read or written.",
                    500,
                ),
            )
        )

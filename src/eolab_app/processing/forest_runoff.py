"""Compare direct storm runoff under mapped vegetation and a forest-cover scenario."""

from contextlib import ExitStack, closing
from dataclasses import dataclass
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
from rasterio.enums import Resampling
from rasterio.io import DatasetReader
from rasterio.vrt import WarpedVRT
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
from eolab_app.raster.models import CanonicalWgs84Bounds, CatalogRasterRequest
from eolab_app.raster.reader import open_raster_data
from eolab_app.raster.source_contract import read_native_raster_window

OPERATION = "hydrology.forest_storm_runoff.v1"
# Average antecedent wetness, columns A, B, C, D. Jaafar et al. (2019),
# Online-only Table 1, https://doi.org/10.1038/s41597-019-0155-x.
# Classes without a published terrestrial estimate remain outside the assessed area.
CURVE_NUMBERS_BY_COVER = {
    10: (57, 68, 75, 78),
    11: (57, 68, 75, 78),
    12: (49, 65, 75, 79),
    20: (61, 71, 77, 80),
    30: (49, 64, 74, 79),
    40: (46, 63, 74, 79),
    50: (31, 56, 70, 77),
    60: (35, 59, 72, 79),
    61: (35, 59, 72, 79),
    62: (42, 63, 75, 81),
    70: (35, 59, 72, 79),
    71: (35, 59, 72, 79),
    72: (49, 68, 78, 84),
    80: (44, 64, 76, 82),
    81: (44, 64, 76, 82),
    82: (53, 70, 80, 85),
    90: (41, 62, 75, 81),
    100: (37, 60, 73, 79),
    110: (38, 60, 73, 80),
    120: (48, 66, 77, 83),
    121: (48, 65, 77, 83),
    122: (48, 67, 78, 83),
    130: (54, 71, 81, 86),
    140: (54, 71, 81, 86),
    150: (71, 82, 88, 92),
    152: (72, 82, 88, 92),
    153: (71, 82, 88, 92),
    160: (47, 66, 77, 83),
    170: (46, 65, 76, 82),
    180: (57, 72, 82, 86),
    190: (70, 82, 88, 91),
    200: (77, 86, 91, 94),
    201: (85, 90, 93, 94),
    202: (77, 86, 91, 94),
}
FOREST_CLASS = 61
CONVERTIBLE_COVER = (
    10,
    11,
    12,
    20,
    30,
    40,
    100,
    110,
    120,
    121,
    122,
    130,
    150,
    152,
    153,
)
DEPTH_MAPS = {
    "baseline": "Runoff under 2022 cover",
    "forest": "Runoff under the forest scenario",
    "change": "Change in runoff, forest minus baseline",
}


class LandscapeRasters(BaseModel):
    """Identify the recipe's 2022 ESA CCI land cover and undrained HYSOGs250m grids."""

    model_config = ConfigDict(extra="forbid", frozen=True)
    cover: CatalogRasterRequest
    soil: CatalogRasterRequest


class ForestStormInputs(BaseModel):
    """Keep both catalog identities, the study and planting areas, and storm rainfall."""

    model_config = ConfigDict(extra="forbid", frozen=True)
    area: ModelVectorSelection
    forest_area: ModelVectorSelection | None
    landscape: LandscapeRasters
    rainfall_mm: Annotated[FiniteFloat, Field(strict=True, ge=0)]


class QueuedForestStorm(BaseModel):
    """Record a forest comparison before its original inputs are opened for planning."""

    model_config = ConfigDict(extra="forbid", frozen=True)
    operation: Literal["hydrology.forest_storm_runoff.v1"] = OPERATION
    request: ForestStormInputs


class ForestStormPlan(ForestStormInputs):
    """Retain the native land-cover grid and study bounds for all three output maps."""

    operation: Literal["hydrology.forest_storm_runoff.v1"] = OPERATION
    bounds: CanonicalWgs84Bounds
    pixel_bounds: tuple[FiniteFloat, FiniteFloat, FiniteFloat, FiniteFloat]
    grid: RasterResultGrid


class ForestRunoffPolicy(BaseModel):
    """Describe the source editions, scenario assumptions and calibration status in Run YAML."""

    model_config = ConfigDict(extra="forbid", frozen=True)
    cover: str = "ESA CCI/C3S annual land cover for 2022, v2.1.1, 300 m"
    soil: str = (
        "HYSOGs250m, Natural Capital Alliance reclassification of dual soil groups to undrained D"
    )
    relationship: str = (
        "Jaafar et al. (2019), Online-only Table 1, doi:10.1038/s41597-019-0155-x"
    )
    antecedentWetness: Literal["average"] = "average"
    initialAbstractionRatio: Literal[0.2] = 0.2
    forest: str = "Closed broadleaf deciduous tree cover (>40% canopy), ESA class 61"
    convertedCoverClasses: tuple[int, ...] = CONVERTIBLE_COVER
    calibration: str = (
        "Published relationship. This tool has not been calibrated against local storm flows."
    )
    changeInRunoff: str = "Forest scenario minus baseline, on identical assessed ground"


@dataclass(frozen=True)
class ForestStormSources:
    """Hold the authorized raster files and original polygon selections for one attempt."""

    cover: Path
    soil: Path
    study: ResolvedCatalogSelection
    forest_area: ResolvedCatalogSelection | None


def bind_forest_storm(
    inputs: dict[str, Any], parameters: dict[str, Any], request_id: str, label: str
) -> ForestStormInputs:
    """Capture the two polygon choices, fixed landscape and event rainfall from the recipe.

    Args:
        inputs: Bound values, including a null forest area for the whole study area.
        parameters: User-entered total event rainfall in millimetres.
        request_id: Processing's request identity.
        label: User-facing name for the submitted run.

    Returns:
        Immutable calculation inputs without file paths.
    """
    target = inputs["forest_area"]
    return ForestStormInputs(
        area=inputs["area"]["selection"],
        forest_area=target["selection"] if target is not None else None,
        landscape=inputs["landscape"],
        rainfall_mm=parameters["rainfall_mm"],
    )


def landscape_sources(
    value: ForestStormInputs | QueuedForestStorm,
) -> dict[str, CatalogRasterRequest]:
    """List the catalog rasters Processing must authorize for this run.

    Args:
        value: Submitted, queued or prepared storm comparison.

    Returns:
        Original source identities under the worker's soil and cover roles.
    """
    inputs = value.request if isinstance(value, QueuedForestStorm) else value
    return {"soil": inputs.landscape.soil, "cover": inputs.landscape.cover}


async def resolve_forest_sources[T: ForestStormInputs](
    context: OperationContext, inputs: T, primary: None
) -> tuple[ForestStormSources, T]:
    """Bind a run's catalog inputs and selected polygons for the native worker.

    Args:
        context: Worker capabilities and authorized landscape rasters.
        inputs: Queued request inputs or the prepared calculation.
        primary: Unused because both rasters are fixed recipe inputs.

    Returns:
        Sources for this attempt and the original path-free inputs.

    Raises:
        ProcessingError: If the worker cannot read original polygon sources.
    """
    if context.areas is None:
        raise ProcessingError(
            "selection_unavailable", "Polygon layer reading is unavailable.", 409
        )
    study = await context.areas.resolve_for_sampling(inputs.area)
    target = (
        await context.areas.resolve_for_sampling(inputs.forest_area)
        if inputs.forest_area is not None
        else None
    )
    return (
        ForestStormSources(
            context.rasters["cover"].source_path,
            context.rasters["soil"].source_path,
            study,
            target,
        ),
        inputs,
    )


async def prepare_forest_storm(
    context: OperationContext, queued: QueuedForestStorm, primary: None
) -> PreparedJobPlan:
    """Locate the study area on the land-cover grid through Processing's native worker.

    Args:
        context: Authorized source readers and supervised worker.
        queued: Accepted forest scenario and input identities.
        primary: Unused because the landscape is configured by the recipe.

    Returns:
        Durable plan for the baseline and hypothetical forest on one grid.

    Raises:
        ProcessingError: If planning cannot read the selected landscape or polygons.
    """
    sources, inputs = await resolve_forest_sources(context, queued.request, primary)
    status, result = await context.run_native(
        forest_storm_target,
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


def plan_forest_storm(
    sources: ForestStormSources,
    inputs: ForestStormInputs,
    limits: RasterAggregateLimits,
) -> ForestStormPlan:
    """Find the native land-cover cells that intersect the study polygons.

    Args:
        sources: Landscape files and resolved polygons for this calculation.
        inputs: Public input selections and uniform rainfall.
        limits: Ground-area accuracy settings.

    Returns:
        Prepared identities and grid shared by both estimates and their difference.

    Raises:
        ProcessingError: If the land-cover raster cannot support area calculations.
        NoRasterBoundsOverlapError: If the study polygons miss the land-cover grid.
    """
    bounds = selection_summary(sources.study, limits=None)["bbox"]
    area = AggregateArea(
        kind="catalogSelection",
        bounds=bounds,
        catalogSelection=inputs.area,
        resolved=sources.study,
    )
    with open_raster_data(sources.cover) as cover:
        validate_supported_raster(cover, sources.cover)
        prepare_raster_for_wgs84_bounds(cover, bounds)
        with closing(
            PolygonRasterizer(cover, sources.study, None, read_limits=None)
        ) as polygons:
            pixel_bounds = polygons.pixel_bounds
        window = PixelAreaCalculator(
            cover, area, limits, planning=True, catalog_pixel_bounds=pixel_bounds
        ).window
        grid = RasterResultGrid(
            width=int(window.width),
            height=int(window.height),
            dtype="float64",
            crs=cover.crs.to_wkt(version="WKT2_2019"),
            transform=tuple(window_transform(window, cover.transform))[:6],
        )
    return ForestStormPlan(
        **inputs.model_dump(by_alias=True),
        bounds=bounds,
        pixel_bounds=pixel_bounds,
        grid=grid,
    )


def storm_depths_by_cover(rainfall_mm: float) -> NDArray[np.float64]:
    """Evaluate the event equation once per published cover and soil class.

    Args:
        rainfall_mm: Total rain applied uniformly in both scenarios.

    Returns:
        Millimetres indexed by byte land-cover code and soil code (1–4).
        Entries with no soil or terrestrial curve-number estimate contain NaN.
    """
    depths = np.full((256, 256), np.nan, dtype=np.float64)
    codes = list(CURVE_NUMBERS_BY_COVER)
    numbers = np.asarray(list(CURVE_NUMBERS_BY_COVER.values()), dtype=np.float64)
    # SCS initial loss is 0.2 S, with S = 254 (100 - CN) / CN in millimetres.
    initial_loss = 50.8 * (100.0 - numbers) / numbers
    excess = rainfall_mm - initial_loss
    wet = excess > 0
    runoff = np.zeros_like(numbers)
    # Evaluate the event equation without squaring potentially large storm depths.
    runoff[wet] = excess[wet] / (1.0 + 5.0 * (initial_loss[wet] / excess[wet]))
    depths[codes, 1:5] = runoff
    return depths


@dataclass
class StormComparisonTotals:
    """Accumulate areas in hectares and generated water volumes in cubic metres."""

    study_ha: float = 0.0
    assessed_ha: float = 0.0
    converted_ha: float = 0.0
    baseline_m3: float = 0.0
    forest_m3: float = 0.0
    change_m3: float = 0.0
    valid_pixels: int = 0

    def statistics(
        self,
        *,
        volume_label: str = "runoff volume",
        area_label: str = "study area",
        area_note: str = "",
    ) -> list[dict[str, Any]]:
        """Build the visible comparison rows and distinguish absent data from zero runoff.

        Args:
            volume_label: User-facing quantity measured by the three volume rows.
            area_label: Area whose ground contributes to the comparison.
            area_note: Optional outlet information to display with the assessed area.

        Returns:
            Values for the CSV and result cards, with units and interpretation.

        Raises:
            ProcessingError: If the event volumes exceed the floating-point range.
        """
        measurements = []
        for name, explanation, volume in (
            (
                "2022 land cover",
                "Mapped soils and vegetation. Not yet checked against local river gauges.",
                self.baseline_m3,
            ),
            (
                "Forest scenario",
                "Same storm and soils, with closed deciduous forest on eligible land",
                self.forest_m3,
            ),
            ("Change", "Forest scenario minus 2022 cover", self.change_m3),
        ):
            if not math.isfinite(volume):
                raise ProcessingError(
                    "volume_overflow",
                    "Runoff volume exceeds the numerical range for this storm and area.",
                    422,
                )
            if self.assessed_ha:
                mean_depth = volume / (10 * self.assessed_ha)
                depth_text = (
                    f"{mean_depth:.3g}"
                    if 0 < abs(mean_depth) < 0.001
                    else f"{mean_depth:.3f}"
                )
                explanation = f"{explanation.rstrip('.')}. Mean depth over assessed land {depth_text} mm."
            measurements.append(
                (
                    f"{name} — {volume_label} (m³)",
                    explanation,
                    "m³",
                    volume if self.assessed_ha else None,
                )
            )
        measurements.extend(
            (
                (
                    "Area assessed in both scenarios (ha)",
                    f"Land with a mapped soil group and a runoff estimate within {self.study_ha:,.1f} ha of {area_label}. {area_note}".rstrip(),
                    "ha",
                    self.assessed_ha,
                ),
                (
                    "Area converted to forest in the scenario (ha)",
                    "Eligible assessed land inside the chosen forest scenario area",
                    "ha",
                    self.converted_ha,
                ),
            )
        )
        return [
            AggregateValue(
                label=label,
                expression=explanation,
                unit=unit,
                value=str(value) if value is not None else None,
                valueType="float" if value is not None else None,
                state="ok" if value is not None else "no_valid_data",
                aggregates=[],
            ).model_dump()
            for label, explanation, unit, value in measurements
        ]


def compare_runoff_tile(
    land_cover: NDArray[np.uint8],
    soil_group: NDArray[np.uint8],
    hectares: NDArray[np.float64],
    target_ha: NDArray[np.float64],
    class_depths: NDArray[np.float64],
    totals: StormComparisonTotals,
) -> dict[str, NDArray[np.float64]]:
    """Calculate runoff from cover and soil, weighting partially converted cells by ground area.

    Args:
        land_cover: ESA CCI byte class, with zero for missing or masked pixels.
        soil_group: HYSOGs group on the land-cover grid, with 255 for missing values.
        hectares: Area of each cell inside the study polygon union.
        target_ha: Area of each cell inside both study and forest polygons.
        class_depths: Direct runoff in mm for this storm by cover and soil.
        totals: Add this block's volumes, coverage and valid cells to the run.

    Returns:
        Three mapped depths in mm. Outside and unassessed cells contain NaN.
    """
    baseline = class_depths[land_cover, soil_group]
    valid = (hectares > 0) & np.isfinite(baseline)
    baseline[~valid] = np.nan
    forest, change = baseline.copy(), np.full_like(baseline, np.nan)
    change[valid] = 0.0
    convert = valid & (target_ha > 0) & np.isin(land_cover, CONVERTIBLE_COVER)
    converted = np.minimum(hectares[convert], target_ha[convert])
    forest_depth = class_depths[FOREST_CLASS, soil_group[convert]]
    fraction = converted / hectares[convert]
    forest[convert] = (1 - fraction) * baseline[convert] + fraction * forest_depth
    change[convert] = (forest_depth - baseline[convert]) * fraction
    assessed = hectares[valid]
    # Each millimetre falling on one hectare is ten cubic metres.
    totals.study_ha += float(hectares.sum())
    totals.assessed_ha += float(assessed.sum())
    totals.converted_ha += float(converted.sum())
    totals.baseline_m3 += 10 * float(np.sum(baseline[valid] * assessed))
    totals.forest_m3 += 10 * float(np.sum(forest[valid] * assessed))
    totals.change_m3 += 10 * float(np.sum(change[valid] * assessed))
    totals.valid_pixels += int(valid.sum())
    return {"baseline": baseline, "forest": forest, "change": change}


def open_soils_on_cover_grid(cover: DatasetReader, soil: DatasetReader) -> WarpedVRT:
    """Open mapped soil groups at the centres of the original land-cover cells.

    Args:
        cover: Open single-band byte land-cover source.
        soil: Open single-band byte hydrologic soil groups.

    Returns:
        A nearest-neighbour virtual raster. The caller closes it before the source files.

    Raises:
        ProcessingError: If either source does not contain one byte-coded band.
    """
    if cover.dtypes != ("uint8",) or soil.dtypes != ("uint8",):
        raise ProcessingError(
            "invalid_landscape",
            "Reinstall the model's single-band soil and land-cover inputs.",
            422,
        )
    return WarpedVRT(
        soil,
        crs=cover.crs,
        transform=cover.transform,
        width=cover.width,
        height=cover.height,
        resampling=Resampling.nearest,
        nodata=255,
    )


def calculate_forest_storm(
    sources: ForestStormSources,
    plan: ForestStormPlan,
    directory: Path,
    limits: RasterAggregateLimits,
) -> AggregateArtifact:
    """Write paired scenario depths, signed changes and area-weighted event totals.

    Args:
        sources: Original catalog raster files and authorized study/scenario polygons.
        plan: Path-free native grid and the total rainfall applied across the area.
        directory: Empty, attempt-owned output directory.
        limits: Ground-area accuracy and projection settings.

    Returns:
        Downloadable statistics and three map-ready GeoTIFFs on identical support.

    Raises:
        ProcessingError: If the prepared data cannot supply the configured categories
            or a result file cannot be verified.
        OSError: If reading original inputs or writing output fails.
    """
    grid = plan.grid
    area = AggregateArea(
        kind="catalogSelection",
        bounds=plan.bounds,
        catalogSelection=plan.area,
        resolved=sources.study,
    )
    totals, progress = StormComparisonTotals(), NativeStageProgress(directory)
    class_depths = storm_depths_by_cover(plan.rainfall_mm)
    with ExitStack() as files:
        cover = files.enter_context(rasterio.open(sources.cover))
        soil = files.enter_context(rasterio.open(sources.soil))
        soils_on_cover = files.enter_context(open_soils_on_cover_grid(cover, soil))
        weights = PixelAreaCalculator(
            cover, area, limits, catalog_pixel_bounds=plan.pixel_bounds
        )
        target = (
            PixelAreaCalculator(
                cover,
                area,
                limits,
                catalog_pixel_bounds=plan.pixel_bounds,
                intersect_selection=sources.forest_area,
            )
            if sources.forest_area is not None
            else None
        )
        outputs = {}
        for name in DEPTH_MAPS:
            output = files.enter_context(
                rasterio.open(
                    directory / f"{name}-stage.tif",
                    "w",
                    driver="GTiff",
                    width=grid.width,
                    height=grid.height,
                    count=1,
                    dtype="float64",
                    crs=grid.crs,
                    transform=Affine(*grid.transform),
                    nodata=np.nan,
                    tiled=True,
                    blockxsize=256,
                    blockysize=256,
                    BIGTIFF="IF_SAFER",
                )
            )
            output.set_band_unit(1, "mm")
            outputs[name] = output
        total = math.ceil(grid.width / 256) * math.ceil(grid.height / 256)
        progress.report("forest_runoff", 0, total, "blocks")
        for index, (_, tile) in enumerate(
            outputs["baseline"].block_windows(1), start=1
        ):
            window = Window(
                weights.window.col_off + tile.col_off,
                weights.window.row_off + tile.row_off,
                tile.width,
                tile.height,
            )
            hectares = weights.calculate_hectares(window)
            if hectares.any():
                maps = compare_runoff_tile(
                    read_native_raster_window(cover, window).filled(0),
                    read_native_raster_window(soils_on_cover, window).filled(255),
                    hectares,
                    (
                        target.calculate_hectares(window)
                        if target is not None
                        else hectares
                    ),
                    class_depths,
                    totals,
                )
                for name, data in maps.items():
                    outputs[name].write(data, 1, window=tile)
            else:
                empty = np.full(hectares.shape, np.nan, dtype=np.float64)
                for output in outputs.values():
                    output.write(empty, 1, window=tile)
            progress.report("forest_runoff", index, total, "blocks")
    result_maps = []
    progress.report("creating_cog", 0, len(DEPTH_MAPS), "files")
    for name, label in DEPTH_MAPS.items():
        result_maps.append(
            write_float64_cog(
                directory / f"{name}-stage.tif",
                directory / f"{name}-runoff.tif",
                grid,
                totals.valid_pixels,
                "mm",
                reference=sources.cover,
                output_name=name,
                description=label,
            )
        )
        progress.report("creating_cog", len(result_maps), len(DEPTH_MAPS), "files")
    rows = totals.statistics()
    contents = statistics_csv(rows)
    (directory / "result.csv").write_bytes(contents)
    (directory / "provenance.json").write_text(
        json.dumps(
            {
                "operation": OPERATION,
                "inputs": plan.model_dump(mode="json", by_alias=True),
                "numericalPolicy": ForestRunoffPolicy().model_dump(mode="json"),
                "statistics": rows,
                "studyAreaHa": totals.study_ha,
                "validPixels": totals.valid_pixels,
                "mapSha256": {output.name: output.sha256 for output in result_maps},
            },
            allow_nan=False,
        ),
        encoding="utf-8",
    )
    return AggregateArtifact(
        filename="forest-storm-runoff.csv",
        size=len(contents),
        sha256=hashlib.sha256(contents).hexdigest(),
        rows=rows,
        additional_outputs=tuple(result_maps),
    )


def forest_storm_target(
    writer: ProcessResultWriter,
    action: Literal["plan", "calculate"],
    arguments: tuple[Any, ...],
) -> None:
    """Return a supervised forest comparison or a user-facing input error.

    Args:
        writer: Supervisor's result channel.
        action: Select grid planning or full scenario calculation.
        arguments: Sources and operation arguments authorized for this attempt.
    """
    try:
        result = (
            plan_forest_storm(*arguments)
            if action == "plan"
            else calculate_forest_storm(*arguments)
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
                    "The study polygons lie outside the land-cover grid.",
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
                    "Check that the selected layers contain valid polygons matching their filters.",
                    422,
                ),
            )
        )
    except Exception:
        logging.getLogger(__name__).exception(
            "Forest storm comparison %s failed", action
        )
        writer.put(
            (
                "error",
                (
                    "forest_runoff_failed",
                    "The storm comparison could not read the landscape and polygons or write its results.",
                    422,
                ),
            )
        )

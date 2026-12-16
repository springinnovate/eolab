"""Run the D8 InVEST sediment delivery model through Processing's raster lifecycle."""

from contextlib import closing
import csv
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
from rasterio.crs import CRS
from rasterio.enums import Resampling
from rasterio.errors import WindowError
from rasterio.features import geometry_window
from rasterio.windows import transform as window_transform

from eolab_app.bounded_geometry import GeometryValidationError
from eolab_app.bounded_vector import PolygonRasterizer, identified_native_polygons
from eolab_app.catalog_selection import ModelVectorSelection, ResolvedCatalogSelection
from eolab_app.execution.bounded_process import ProcessResultWriter
from eolab_app.processing.aggregate_models import RasterAggregateLimits
from eolab_app.processing.artifact_manifest import ProducedFile
from eolab_app.processing.artifacts import NativeStageProgress
from eolab_app.processing.clip_models import ClipArtifact
from eolab_app.processing.model_result_contracts import RasterResultGrid
from eolab_app.processing.models import PreparedJobPlan, ProcessingError
from eolab_app.processing.operation_context import OperationContext
from eolab_app.processing.raster_input import validate_supported_raster
from eolab_app.processing.raster_mask import temporary_polygon_mask
from eolab_app.processing.raster_output import write_float64_cog
from eolab_app.processing.raster_preparation import RasterGrid, prepare_raster_stack
from eolab_app.raster.bounded_window import (
    NoRasterBoundsOverlapError,
    project_polygons_to_output_grid,
)
from eolab_app.raster.models import AuthorizedRaster
from eolab_app.raster.reader import open_raster_data
from eolab_app.raster.source_models import RasterSourceReference

OPERATION = "hydrology.invest_sdr.v1"
OUTPUT_LABELS = {
    "sed_export": "Sediment export to streams (t/ha/yr)",
    "sed_deposition": "Sediment deposition from upslope (t/ha/yr)",
    "usle": "Soil loss (USLE, t/ha/yr)",
    "rkls": "Bare-soil erosion (RKLS, t/ha/yr)",
    "avoided_erosion": "Avoided erosion (t/ha/yr)",
    "avoided_export": "Avoided sediment export (t/ha/yr)",
    "sdr": "Sediment delivery ratio (0–1)",
    "stream": "Streams and drains (1) and land (0)",
}
type SdrSources = tuple[dict[str, Path], ResolvedCatalogSelection]


class SdrInputs(BaseModel):
    """Capture the watershed, raster identities and calibration for one SDR run.

    The cover and practice rasters contain the factors for each land cover
    class. Omit practice for P = 1 and drainage to use only threshold streams.
    """

    model_config = ConfigDict(extra="forbid", frozen=True)
    area: ModelVectorSelection
    dem: RasterSourceReference
    erosivity: RasterSourceReference
    erodibility: RasterSourceReference
    usle_c: RasterSourceReference
    usle_p: RasterSourceReference | None
    drainage: RasterSourceReference | None
    threshold_flow_accumulation: Annotated[FiniteFloat, Field(strict=True, ge=1)]
    k_param: Annotated[FiniteFloat, Field(strict=True, gt=0)]
    ic_0_param: Annotated[FiniteFloat, Field(strict=True)]
    sdr_max: Annotated[FiniteFloat, Field(strict=True, ge=0, le=1)]
    l_max: Annotated[FiniteFloat, Field(strict=True, gt=0)]


class QueuedSdr(BaseModel):
    """Keep the path-free request while the worker authorizes the source files."""

    model_config = ConfigDict(extra="forbid", frozen=True)
    operation: Literal["hydrology.invest_sdr.v1"] = OPERATION
    request: SdrInputs


class SdrPlan(SdrInputs):
    """Record the DEM grid cropped to the selected polygons for publication."""

    operation: Literal["hydrology.invest_sdr.v1"] = OPERATION
    grid: RasterResultGrid


class SdrPolicy(BaseModel):
    """Record the channel, connectivity and alignment conventions in the run."""

    model_config = ConfigDict(extra="forbid", frozen=True)
    routing: Literal["D8"] = "D8"
    polygonInclusion: Literal["pixel_center"] = "pixel_center"
    erosivityAndErodibility: Literal["bilinear"] = "bilinear"
    coverPracticeAndDrainage: Literal["nearest"] = "nearest"
    streamThresholdIncludesSelf: Literal[True] = True
    downslopeStep: Literal["inverse_cover_slope"] = "inverse_cover_slope"
    deposition: Literal["incoming_flux_only"] = "incoming_flux_only"
    rateUnit: Literal["t/ha/yr"] = "t/ha/yr"


def factor_sources(value: SdrInputs | QueuedSdr) -> dict[str, RasterSourceReference]:
    """List every chosen raster besides the DEM for authorization and provenance.

    Args:
        value: Bound request, queued request or prepared plan.
    Returns:
        Factor and drainage references keyed by their input roles.
    """
    inputs = value.request if isinstance(value, QueuedSdr) else value
    sources = {
        "erosivity": inputs.erosivity,
        "erodibility": inputs.erodibility,
        "usle_c": inputs.usle_c,
    }
    if inputs.usle_p is not None:
        sources["usle_p"] = inputs.usle_p
    if inputs.drainage is not None:
        sources["drainage"] = inputs.drainage
    return sources


async def resolve_sources[T: SdrInputs](
    context: OperationContext, inputs: T, dem: AuthorizedRaster
) -> tuple[SdrSources, T]:
    """Resolve the selections for one supervised planning or execution attempt.

    Args:
        context: Worker capabilities with authorized factor rasters.
        inputs: Bound inputs or a prepared plan.
        dem: Authorized elevation raster.
    Returns:
        Attempt-local sources and the path-free inputs.
    Raises:
        ProcessingError: If no polygon reader is available.
        SelectionUnavailableError: If the watershed selection cannot be read.
    """
    if context.areas is None:
        raise ProcessingError(
            "selection_unavailable", "Watershed polygons are unavailable.", 409
        )
    area = await context.areas.resolve_for_sampling(inputs.area)
    paths = {"dem": dem.source_path}
    paths.update({name: source.source_path for name, source in context.rasters.items()})
    return (paths, area), inputs


async def prepare_sdr(
    context: OperationContext, queued: QueuedSdr, dem: AuthorizedRaster
) -> PreparedJobPlan:
    """Plan the output grid under worker supervision and retain the accepted inputs.

    Args:
        context: Worker source access and native process supervision.
        queued: Captured watershed, factors and calibration.
        dem: Authorized elevation raster.
    Returns:
        Path-free plan and result grid for the run.
    Raises:
        ProcessingError: If the input rasters or polygons cannot be used.
    """
    sources, inputs = await resolve_sources(context, queued.request, dem)
    status, grid = await context.run_native(
        sdr_target, ("plan", (sources,)), None, context.native
    )
    if status != "ok":
        raise ProcessingError(*grid)
    plan = SdrPlan(**inputs.model_dump(by_alias=True), grid=grid)
    return PreparedJobPlan(
        operation=OPERATION,
        specification=plan.model_dump(mode="json", by_alias=True),
        summary={"grid": grid.model_dump(mode="json")},
    )


def plan_grid(sources: SdrSources) -> RasterResultGrid:
    """Validate the single-band inputs and crop the native DEM grid to the watershed.

    Args:
        sources: Authorized raster paths and original selected polygons.
    Returns:
        The DEM-aligned grid shared by every SDR output.
    Raises:
        ProcessingError: If a raster is unsupported or the DEM lacks square metre-based cells.
        NoRasterBoundsOverlapError: If the polygons miss the DEM.
    """
    paths, area = sources
    for role, path in paths.items():
        if role != "dem":
            with open_raster_data(path) as source:
                validate_supported_raster(source, path)
    with open_raster_data(paths["dem"]) as dem:
        validate_supported_raster(dem, paths["dem"])
        transform = dem.transform
        if not (
            dem.crs.is_projected
            and math.isclose(dem.crs.linear_units_factor[1], 1)
            and transform.b == transform.d == 0
            and transform.a > 0
            and math.isclose(transform.a, -transform.e, rel_tol=1e-6)
        ):
            raise ProcessingError(
                "unsupported_source",
                "Choose a north-up DEM with square cells in a projected coordinate system that uses metres.",
                422,
            )
        with closing(PolygonRasterizer(dem, area, None, read_limits=None)) as polygons:
            window = polygons.source_window
        return RasterResultGrid(
            width=int(window.width),
            height=int(window.height),
            dtype="float64",
            crs=dem.crs.to_wkt(version="WKT2_2019"),
            transform=tuple(window_transform(window, transform))[:6],
        )


def _read_inputs(
    sources: SdrSources,
    grid: RasterGrid,
    directory: Path,
    limits: RasterAggregateLimits,
    progress: NativeStageProgress,
) -> dict[str, NDArray[np.float64]]:
    """Align factors to the DEM and apply each band's physical scale and offset.

    Args:
        sources: Authorized raster paths and selected watershed polygons.
        grid: DEM window covering the polygons.
        directory: Private attempt directory for temporary rasters.
        limits: Processing mask settings.
        progress: Worker stage reporter.
    Returns:
        Aligned physical values with NaN outside the selected area or input masks.
    Raises:
        rasterio.errors.RasterioError: If a raster cannot be aligned or read.
    """
    paths, area = sources
    inputs = {
        name: (
            path,
            (
                Resampling.bilinear
                if name in {"erosivity", "erodibility"}
                else Resampling.nearest
            ),
        )
        for name, path in paths.items()
    }
    arrays = {}
    with (
        open_raster_data(paths["dem"]) as dem,
        closing(
            PolygonRasterizer(
                dem, area, None, read_limits=None, max_retained_polygon_bytes=None
            )
        ) as polygons,
        prepare_raster_stack(
            inputs,
            grid,
            polygons,
            directory,
            limits,
            all_touched=False,
            on_progress=lambda done, total: progress.report(
                "preparing_rasters", done, total, "blocks"
            ),
        ) as aligned,
    ):
        for name, path in aligned.items():
            with rasterio.open(path) as source:
                values = source.read(1)
                values *= source.scales[0]
                values += source.offsets[0]
                arrays[name] = values
    return arrays


def _watershed_totals(
    area: ResolvedCatalogSelection,
    grid: RasterGrid,
    maps: dict[str, NDArray[np.float64]],
    directory: Path,
    limits: RasterAggregateLimits,
    progress: NativeStageProgress,
) -> ProducedFile:
    """Write annual tonnes for each selected feature using its original ID.

    Overlapping polygons each include the shared cells. Report the area with
    erosion inputs and the subset connected to streams separately. Leave
    totals blank if the corresponding rate has no valid observations.

    Args:
        area: Authorized original watershed features and captured filter.
        grid: Common projected grid with square cells in metres.
        maps: Annual rates and channel masks on that grid.
        directory: Attempt workspace for the table and temporary masks.
        limits: Processing mask settings.
        progress: Stage reporter for completed watershed rows.
    Returns:
        Checked file identity for the model's downloadable CSV.
    Raises:
        OSError: If the table or a mask cannot be written.
        ProcessingError: If an annual total cannot be represented.
    """
    names = (
        "usle",
        "rkls",
        "sed_export",
        "sed_deposition",
        "avoided_erosion",
        "avoided_export",
    )
    cell_ha = abs(grid.transform.determinant) / 10_000
    path = directory / "watersheds.csv"
    with (
        identified_native_polygons(area, limits=None) as (crs, records, total),
        path.open("w", encoding="utf-8", newline="") as stream,
    ):
        writer = csv.writer(stream)
        writer.writerow(
            (
                "feature_id",
                "modeled_ha",
                "connected_ha",
                *(f"{name}_t_yr" for name in names),
            )
        )
        progress.report("sdr_watersheds", 0, total, "polygons")
        for index, (feature_id, geometry) in enumerate(records, 1):
            polygons = project_polygons_to_output_grid(
                crs, grid.crs, (geometry,), (grid.transform.a, -grid.transform.e)
            )
            try:
                window = geometry_window(grid, polygons)
            except WindowError:
                writer.writerow((feature_id, 0, 0, *([None] * len(names))))
            else:
                with temporary_polygon_mask(
                    grid, window, polygons, directory, limits
                ) as mask:
                    inside = mask.read(1).view(np.bool_)
                tile = window.toslices()
                modeled = inside & np.isfinite(maps["usle"][tile])
                connected = inside & np.isfinite(maps["sdr"][tile])
                totals = []
                for name in names:
                    rates = maps[name][tile]
                    included = inside & np.isfinite(rates)
                    value = np.sum(rates, where=included) * cell_ha
                    if not math.isfinite(value):
                        raise ProcessingError(
                            "invalid_result",
                            "A watershed total exceeded the numeric range.",
                            422,
                        )
                    totals.append(value if included.any() else None)
                writer.writerow(
                    (
                        feature_id,
                        modeled.sum() * cell_ha,
                        connected.sum() * cell_ha,
                        *totals,
                    )
                )
            progress.report("sdr_watersheds", index, total, "polygons")
    with path.open("rb") as result:
        digest = hashlib.file_digest(result, "sha256").hexdigest()
    return ProducedFile(
        name="watersheds",
        filename=path.name,
        storage_name=path.name,
        media_type="text/csv",
        size=path.stat().st_size,
        sha256=digest,
    )


def calculate_sdr(
    sources: SdrSources, plan: SdrPlan, directory: Path, limits: RasterAggregateLimits
) -> ClipArtifact:
    """Publish sediment export and the companion SDR maps as verified GeoTIFFs.

    Args:
        sources: Authorized originals for the current worker attempt.
        plan: Captured settings and output grid.
        directory: Private attempt workspace.
        limits: Processing polygon mask settings.
    Returns:
        Primary export artifact, companion maps and watershed totals with their checksums.
    Raises:
        ProcessingError: If routing, input validation or file verification fails.
        OSError: If a source or result cannot be read or written.
    """
    from eolab_app.processing.sdr_calculation import sediment_maps

    grid = plan.grid
    output_grid = RasterGrid(
        CRS.from_wkt(grid.crs), Affine(*grid.transform), grid.width, grid.height
    )
    progress = NativeStageProgress(directory)
    arrays = _read_inputs(sources, output_grid, directory, limits, progress)
    progress.report("sdr_routing")
    maps = sediment_maps(arrays, output_grid.transform, plan)
    del arrays

    totals = _watershed_totals(
        sources[1], output_grid, maps, directory, limits, progress
    )
    files = {}
    valid_pixels = int(np.count_nonzero(np.isfinite(maps["sed_export"])))
    progress.report("creating_cog", 0, len(maps), "files")
    for name, label in OUTPUT_LABELS.items():
        values = maps.pop(name)
        unit = "1" if name in {"sdr", "stream"} else "t/ha/yr"
        stage = directory / f"{name}-stage.tif"
        with rasterio.open(
            stage,
            "w",
            driver="GTiff",
            width=grid.width,
            height=grid.height,
            count=1,
            dtype=grid.dtype,
            crs=grid.crs,
            transform=output_grid.transform,
            tiled=True,
            blockxsize=256,
            blockysize=256,
            nodata=np.nan,
            BIGTIFF="IF_SAFER",
        ) as output:
            output.set_band_unit(1, unit)
            output.set_band_description(1, label)
            output.update_tags(ROUTING="D8", MODEL="InVEST SDR")
            output.write(values, 1)
        count = int(np.count_nonzero(np.isfinite(values)))
        filename = "result.tif" if name == "sed_export" else f"{name}.tif"
        files[name] = write_float64_cog(
            stage,
            directory / filename,
            grid,
            count,
            unit,
            reference=sources[0]["dem"],
            output_name=name,
            description=label,
        )
        progress.report("creating_cog", len(files), len(OUTPUT_LABELS), "files")

    files["watersheds"] = totals
    provenance = {
        "operation": OPERATION,
        "inputs": plan.model_dump(
            mode="json", by_alias=True, exclude={"operation", "grid"}
        ),
        "grid": grid.model_dump(mode="json"),
        "validPixels": valid_pixels,
        "numericalPolicy": SdrPolicy().model_dump(mode="json"),
        "sha256": {name: output.sha256 for name, output in files.items()},
    }
    (directory / "provenance.json").write_text(
        json.dumps(provenance, allow_nan=False), encoding="utf-8"
    )
    primary = files.pop("sed_export")
    return ClipArtifact(
        filename="sed_export.tif",
        size=primary.size,
        sha256=primary.sha256,
        valid_pixels=valid_pixels,
        additional_outputs=tuple(files.values()),
    )


def sdr_target(
    writer: ProcessResultWriter,
    action: Literal["plan", "calculate"],
    arguments: tuple[Any, ...],
) -> None:
    """Send the planned grid, verified maps or a public failure to the worker.

    Args:
        writer: Result channel supplied by the supervising worker.
        action: Select input planning or raster calculation.
        arguments: Attempt-local arguments for the chosen operation.
    """
    try:
        result = (
            plan_grid(*arguments) if action == "plan" else calculate_sdr(*arguments)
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
                    "The watershed polygons do not overlap the elevation raster.",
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
                    "Choose valid watershed polygons matching the selected filter.",
                    422,
                ),
            )
        )
    except Exception:
        logging.getLogger(__name__).exception("SDR %s failed", action)
        writer.put(
            (
                "error",
                (
                    "sdr_failed",
                    "The SDR calculation could not read the inputs or write the maps.",
                    422,
                ),
            )
        )

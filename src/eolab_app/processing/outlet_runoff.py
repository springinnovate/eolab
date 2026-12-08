"""Compare generated storm runoff across a snapped outlet's complete upstream catchment."""

from dataclasses import asdict, dataclass
import hashlib
import json
import logging
from pathlib import Path
from typing import Annotated, Any, Literal

from affine import Affine
import fiona
import numpy as np
from numpy.typing import NDArray
from pydantic import BaseModel, ConfigDict, Field, FiniteFloat
import rasterio
from rasterio.windows import Window, subdivide

from eolab_app.bounded_geometry import GeometryValidationError
from eolab_app.catalog_selection import ModelVectorSelection, ResolvedCatalogSelection
from eolab_app.execution.bounded_process import ProcessResultWriter
from eolab_app.processing.aggregate_models import (
    AggregateArea,
    AggregateArtifact,
    RasterAggregateLimits,
)
from eolab_app.processing.artifact_manifest import ProducedFile
from eolab_app.processing.artifacts import NativeStageProgress
from eolab_app.processing.forest_runoff import (
    ForestRunoffPolicy,
    ForestStormInputs,
    ForestStormSources,
    StormComparisonTotals,
    compare_runoff_tile,
    landscape_sources,
    open_soils_on_cover_grid,
    resolve_forest_sources,
    storm_depths_by_cover,
)
from eolab_app.processing.ground_area import PixelAreaCalculator
from eolab_app.processing.model_result_contracts import RasterResultGrid
from eolab_app.processing.models import PreparedJobPlan, ProcessingError
from eolab_app.processing.operation_context import OperationContext
from eolab_app.processing.outlet_routing import (
    RiverOutlet,
    selected_outlet_point,
    snap_river_outlet,
    upstream_cells,
)
from eolab_app.processing.raster_output import write_float64_cog
from eolab_app.processing.statistics_csv import statistics_csv
from eolab_app.raster.models import CatalogRasterRequest
from eolab_app.raster.source_contract import read_native_raster_window

OPERATION = "hydrology.outlet_storm_runoff.v1"


class RoutingRasters(BaseModel):
    """Identify the matching global HydroSHEDS 30 arc-second direction and accumulation grids."""

    model_config = ConfigDict(extra="forbid", frozen=True)
    direction: CatalogRasterRequest
    accumulation: CatalogRasterRequest


class OutletStormInputs(ForestStormInputs):
    """Capture the study and restoration polygons, selected outlet, storm and fixed source identities."""

    outlet: ModelVectorSelection
    routing: RoutingRasters
    radius_km: Annotated[FiniteFloat, Field(strict=True, ge=0)]


class QueuedOutletStorm(BaseModel):
    """Persist the path-free outlet comparison until a worker claims the run."""

    model_config = ConfigDict(extra="forbid", frozen=True)
    operation: Literal["hydrology.outlet_storm_runoff.v1"] = OPERATION
    request: OutletStormInputs


class OutletStormPlan(BaseModel):
    """Pass the accepted selections to the worker that locates the outlet and measures runoff."""

    model_config = ConfigDict(extra="forbid", frozen=True)
    operation: Literal["hydrology.outlet_storm_runoff.v1"] = OPERATION
    inputs: OutletStormInputs


class OutletRunoffPolicy(ForestRunoffPolicy):
    """Record the drainage product, snapping rule and meaning of the outlet totals."""

    drainage: str = (
        "HydroSHEDS v1.1 global 30 arc-second D8 directions and accumulated cells (WWF, Lehner et al. 2008)"
    )
    snapping: str = (
        "Largest upstream cell count within the WGS84 geodesic radius. Ties use nearest centre, then row and column. Zero keeps the containing cell."
    )
    contributingArea: str = (
        "All upstream drainage cells including the outlet. Forest conversion is restricted to the study and scenario polygons."
    )
    estimatedQuantity: str = (
        "Surface runoff generated upstream in one uniform storm. Channel losses, travel time and seasonal water supply are outside this estimate."
    )


@dataclass(frozen=True)
class OutletStormSources:
    """Hold the authorized landscapes, drainage grids and original outlet for one attempt."""

    landscape: ForestStormSources
    direction: Path
    accumulation: Path
    outlet: ResolvedCatalogSelection


def bind_outlet_runoff(
    inputs: dict[str, Any], parameters: dict[str, Any], request_id: str, label: str
) -> OutletStormInputs:
    """Capture a storm and its polygon and outlet selections from model setup.

    Args:
        inputs: Recipe-bound map selections and fixed catalog sources.
        parameters: Rainfall in millimetres and search distance in kilometres.
        request_id: Identity retained by Processing admission.
        label: User-facing run name retained by the model service.

    Returns:
        The immutable, path-free inputs for the native calculation.
    """
    forest = inputs["forest_area"]
    return OutletStormInputs(
        area=inputs["area"]["selection"],
        forest_area=forest["selection"] if forest else None,
        landscape=inputs["landscape"],
        outlet=inputs["outlet"]["selection"],
        routing=inputs["routing"],
        rainfall_mm=parameters["rainfall_mm"],
        radius_km=parameters["radius_km"],
    )


def outlet_raster_sources(
    value: OutletStormInputs | QueuedOutletStorm | OutletStormPlan,
) -> dict[str, CatalogRasterRequest]:
    """List all four catalog sources for ordinary Processing authorization.

    Args:
        value: Accepted, queued or prepared outlet comparison.

    Returns:
        The cover, soils, directions and accumulation by worker role.
    """
    if isinstance(value, QueuedOutletStorm):
        inputs = value.request
    elif isinstance(value, OutletStormPlan):
        inputs = value.inputs
    else:
        inputs = value
    return {
        **landscape_sources(inputs),
        "direction": inputs.routing.direction,
        "accumulation": inputs.routing.accumulation,
    }


async def prepare_outlet_storm(
    context: OperationContext, queued: QueuedOutletStorm, primary: None
) -> PreparedJobPlan:
    """Prepare the accepted storm without scanning the global drainage grids.

    Args:
        context: Worker capabilities and source authorization.
        queued: Captured input selections and parameters.
        primary: Unused because all four rasters are installed recipe inputs.

    Returns:
        The durable calculation plan. Its catchment extent is discovered during execution.
    """
    return PreparedJobPlan(
        operation=OPERATION,
        specification=OutletStormPlan(inputs=queued.request).model_dump(
            mode="json", by_alias=True
        ),
        summary={},
    )


async def resolve_outlet_sources(
    context: OperationContext, plan: OutletStormPlan, primary: None
) -> tuple[OutletStormSources, OutletStormPlan]:
    """Resolve the captured polygons, point and four catalog rasters for a worker attempt.

    Args:
        context: Existing worker source readers with private-input retention.
        plan: Captured selections and fixed dataset identities.
        primary: Unused because the recipe has no user-provided raster.

    Returns:
        Authorized sources and the unchanged calculation plan.

    Raises:
        ProcessingError: If source reading is unavailable for this run.
    """
    landscape, _ = await resolve_forest_sources(context, plan.inputs, primary)
    point = await context.areas.resolve_for_sampling(plan.inputs.outlet)
    return (
        OutletStormSources(
            landscape,
            context.rasters["direction"].source_path,
            context.rasters["accumulation"].source_path,
            point,
        ),
        plan,
    )


def _catchment_runoff(
    sources: ForestStormSources,
    inputs: OutletStormInputs,
    transform: Affine,
    mask: NDArray[np.bool_],
    limits: RasterAggregateLimits,
    progress: NativeStageProgress,
) -> StormComparisonTotals:
    """Integrate event depths on land-cover cells nested inside the upstream drainage cells.

    Args:
        sources: Authorized land cover, soils and requested conversion polygons.
        inputs: Study selection, optional restoration area and event depth.
        transform: WGS84 transform of the cropped 30 arc-second drainage mask.
        mask: True exactly for upstream drainage cells.
        limits: Existing ground-area accuracy settings.
        progress: Reporter for the current native attempt.

    Returns:
        Both volumes and their signed change, assessed hectares and converted hectares.

    Raises:
        ProcessingError: If the installed grid editions cannot support exact nesting.
    """
    totals = StormComparisonTotals()
    depths = storm_depths_by_cover(inputs.rainfall_mm)
    with (
        rasterio.open(sources.cover) as cover,
        rasterio.open(sources.soil) as soil,
        open_soils_on_cover_grid(cover, soil) as soils,
    ):
        placement = ~cover.transform * transform
        nx, ny, x0, y0 = (
            round(n) for n in (placement.a, placement.e, placement.c, placement.f)
        )
        height, width = mask.shape
        x1, y1 = x0 + width * nx, y0 + height * ny
        if (
            cover.crs.to_epsg() != 4326
            or min(nx, ny) < 1
            or not placement.almost_equals(Affine(nx, 0, x0, 0, ny, y0), precision=1e-6)
            or not (0 <= x0 < x1 <= cover.width and 0 <= y0 < y1 <= cover.height)
        ):
            raise ProcessingError(
                "invalid_landscape",
                "Install the matching global HydroSHEDS and ESA land-cover grid editions.",
            )
        extent = cover.window_bounds(Window(x0, y0, x1 - x0, y1 - y0))
        full = PixelAreaCalculator(
            cover, AggregateArea(kind="bounds", bounds=extent), limits
        )
        target = PixelAreaCalculator(
            cover,
            AggregateArea(
                kind="catalogSelection",
                bounds=extent,
                catalogSelection=inputs.area,
                resolved=sources.study,
            ),
            limits,
            catalog_pixel_bounds=(x0, y0, x1, y1),
            intersect_selection=sources.forest_area,
        )
        blocks = subdivide(Window(0, 0, width, height), 128, 128)
        progress.report("outlet_runoff", 0, len(blocks), "blocks")
        for i, block in enumerate(blocks, 1):
            local = mask[block.toslices()]
            if local.any():
                tile = Window(
                    x0 + block.col_off * nx,
                    y0 + block.row_off * ny,
                    block.width * nx,
                    block.height * ny,
                )
                inside = np.repeat(np.repeat(local, ny, axis=0), nx, axis=1)
                hectares = np.where(inside, full.calculate_hectares(tile), 0)
                compare_runoff_tile(
                    read_native_raster_window(cover, tile).filled(0),
                    read_native_raster_window(soils, tile).filled(255),
                    hectares,
                    target.calculate_hectares(tile),
                    depths,
                    totals,
                )
            progress.report("outlet_runoff", i, len(blocks), "blocks")
    return totals


def _write_outlet_points(outlet: RiverOutlet, directory: Path) -> ProducedFile:
    """Publish the exact requested and snapped locations as one ordinary map layer.

    Args:
        outlet: Both WGS84 locations and their measured separation.
        directory: Private calculation attempt directory.

    Returns:
        GeoPackage metadata for the usual result publisher and vector reader.
    """
    path = directory / "outlet-locations.gpkg"
    with fiona.open(
        path,
        "w",
        driver="GPKG",
        layer="outlets",
        crs="EPSG:4326",
        schema={
            "geometry": "Point",
            "properties": {
                "location": "str",
                "longitude": "float",
                "latitude": "float",
                "distance_m": "float",
            },
        },
    ) as dest:
        for label, coordinates in (
            ("Requested", outlet.requested),
            ("Snapped", outlet.snapped),
        ):
            lon, lat = coordinates
            dest.write(
                {
                    "geometry": {"type": "Point", "coordinates": coordinates},
                    "properties": {
                        "location": label,
                        "longitude": lon,
                        "latitude": lat,
                        "distance_m": (
                            0.0 if label == "Requested" else outlet.distance_m
                        ),
                    },
                }
            )
    with path.open("rb") as stream:
        digest = hashlib.file_digest(stream, "sha256").hexdigest()
    return ProducedFile(
        name="locations",
        storage_name=path.name,
        filename=path.name,
        media_type="application/geopackage+sqlite3",
        size=path.stat().st_size,
        sha256=digest,
    )


def _write_catchment_map(
    mask: NDArray[np.bool_],
    grid: RasterResultGrid,
    directory: Path,
) -> ProducedFile:
    """Write an upstream mask with a value of one on contributing cells and NoData elsewhere.

    Args:
        mask: The cropped native drainage mask including the outlet.
        grid: Original projection and cropped drainage transform.
        directory: Private calculation attempt directory.

    Returns:
        Verified Cloud Optimized GeoTIFF metadata for the model publisher.
    """
    stage = directory / "catchment-stage.tif"
    with rasterio.open(
        stage,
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
    ) as dst:
        dst.set_band_unit(1, "1")
        for _, tile in dst.block_windows(1):
            dst.write(np.where(mask[tile.toslices()], 1.0, np.nan), 1, window=tile)
    return write_float64_cog(
        stage,
        directory / "upstream-catchment.tif",
        grid,
        int(mask.sum()),
        "1",
        output_name="catchment",
        description="Land draining to the snapped outlet",
    )


def calculate_outlet_runoff(
    sources: OutletStormSources,
    plan: OutletStormPlan,
    directory: Path,
    limits: RasterAggregateLimits,
) -> AggregateArtifact:
    """Calculate catchment-wide storm runoff and publish volumes, upstream area and outlet locations.

    Args:
        sources: Original inputs held for this attempt.
        plan: Accepted point, polygons and storm settings.
        directory: Empty private attempt directory for validated results.
        limits: Existing ground-area accuracy settings.

    Returns:
        Result rows and both map files for ordinary publication.

    Raises:
        ProcessingError: If the selected outlet or the installed grids cannot yield a consistent catchment.
    """
    progress = NativeStageProgress(directory)
    progress.report("outlet_snap")
    point = selected_outlet_point(sources.outlet)
    with (
        rasterio.open(sources.direction) as directions,
        rasterio.open(sources.accumulation) as counts,
    ):
        if (
            directions.crs.to_epsg() != 4326
            or directions.crs != counts.crs
            or directions.shape != counts.shape
            or directions.transform != counts.transform
            or directions.transform.a <= 0
            or directions.transform.e >= 0
            or directions.transform.b
            or directions.transform.d
            or directions.dtypes != ("uint8",)
            or counts.dtypes != ("uint32",)
        ):
            raise ProcessingError(
                "invalid_routing_grid",
                "Install matching HydroSHEDS direction and accumulation grids.",
            )
        outlet = snap_river_outlet(counts, point, plan.inputs.radius_km)
        progress.report("outlet_catchment")
        window, mask = upstream_cells(directions, outlet)
        cells = int(mask.sum())
        if cells != outlet.accumulation:
            raise ProcessingError(
                "incomplete_catchment",
                "The traced catchment disagrees with the upstream cell count. Check the installed routing grids.",
            )
        transform = directions.window_transform(window)
        grid = RasterResultGrid(
            width=mask.shape[1],
            height=mask.shape[0],
            crs=directions.crs.to_wkt(),
            dtype="float64",
            transform=tuple(transform)[:6],
        )
    totals = _catchment_runoff(
        sources.landscape, plan.inputs, transform, mask, limits, progress
    )
    progress.report("outlet_maps", 0, 2, "files")
    catchment = _write_catchment_map(mask, grid, directory)
    progress.report("outlet_maps", 1, 2, "files")
    locations = _write_outlet_points(outlet, directory)
    progress.report("outlet_maps", 2, 2, "files")
    lon, lat = outlet.snapped
    rows = totals.statistics(
        volume_label="storm runoff generated upstream",
        area_label="upstream catchment",
        area_note=f"Outlet at {lat:.5f}°, {lon:.5f}° (latitude, longitude), {outlet.distance_m:,.0f} m from the requested point.",
    )
    contents = statistics_csv(rows)
    (directory / "result.csv").write_bytes(contents)
    (directory / "provenance.json").write_text(
        json.dumps(
            {
                "operation": OPERATION,
                "inputs": plan.inputs.model_dump(mode="json", by_alias=True),
                "numericalPolicy": OutletRunoffPolicy().model_dump(),
                "outlet": asdict(outlet),
                "upstreamCells": cells,
                "catchmentGrid": grid.model_dump(),
                "statistics": rows,
                "mapSha256": {
                    item.name: item.sha256 for item in (catchment, locations)
                },
            },
            allow_nan=False,
        ),
        encoding="utf-8",
    )
    return AggregateArtifact(
        filename="upstream-storm-runoff.csv",
        size=len(contents),
        sha256=hashlib.sha256(contents).hexdigest(),
        rows=rows,
        additional_outputs=(catchment, locations),
    )


def outlet_runoff_target(
    writer: ProcessResultWriter,
    action: Literal["calculate"],
    arguments: tuple[Any, ...],
) -> None:
    """Run the outlet comparison in the supervised native worker.

    Args:
        writer: Worker result channel.
        action: Registered calculation action.
        arguments: Authorized sources, accepted plan, scratch directory and accuracy settings.
    """
    try:
        writer.put(("ok", calculate_outlet_runoff(*arguments)))
    except ProcessingError as error:
        writer.put(("error", (error.code, error.detail, error.status)))
    except GeometryValidationError:
        writer.put(
            (
                "error",
                (
                    "invalid_selection",
                    "Check the selected polygons and outlet point.",
                    422,
                ),
            )
        )
    except Exception:
        logging.getLogger(__name__).exception("Outlet runoff calculation failed")
        writer.put(
            (
                "error",
                (
                    "outlet_runoff_failed",
                    "The outlet comparison could not read the selected data or publish its results.",
                    422,
                ),
            )
        )

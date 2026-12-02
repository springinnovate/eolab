"""Publish one selected Habitat input as an ordinary session-owned raster result."""

from dataclasses import asdict
import json
from pathlib import Path
from typing import Annotated, Any, Literal, cast

import numpy as np
import rasterio
from affine import Affine
from pydantic import Field
from rasterio.crs import CRS
from shapely.geometry import shape
from shapely.ops import unary_union

from nhi_terrestrial_integrity_modeling.prepared_rasters import RasterBand
from eolab_app.catalog_selection import CatalogSelection, SelectionUnavailableError
from eolab_app.execution.bounded_process import ProcessResultWriter
from eolab_app.processing.artifacts import NativeStageProgress
from eolab_app.processing.clip_models import ClipArtifact
from eolab_app.processing.habitat_calculation import (
    HabitatSources,
    mask_habitat_bands,
    read_habitat_polygons,
)
from eolab_app.processing.habitat_earth_engine import (
    HabitatEarthEngineRuntime,
    HabitatInterpolation,
    get_prepared_habitat_tiles,
    habitat_band_method,
    load_habitat_stack,
    nearest_habitat_interpolation,
    prepare_habitat_band_views,
)
from eolab_app.processing.habitat_models import HabitatOutputGrid, HabitatSchema
from eolab_app.processing.habitat_preparation_selections import (
    HabitatSubmissionDependencies,
    get_habitat_preparation_coverage,
)
from eolab_app.processing.model_result_contracts import RasterResultGrid
from eolab_app.processing.models import PreparedJobPlan, ProcessingError
from eolab_app.processing.operation_context import OperationContext
from eolab_app.processing.raster_output import write_float64_cog
from eolab_app.processing.raster_preparation import RasterGrid, calculate_raster_grid

OPERATION = "habitat.input-map.v1"
Digest = Annotated[str, Field(pattern=r"^[a-f0-9]{64}$")]


class InputMapRequest(HabitatSchema):
    """Identify a scientific predictor or response by its configured band ID.

    grid is the fit recipe's output grid. selection is the exact authorized Catalog predicate. year and interpolation
    select the tile namespace. configurationSha256, when supplied from a fit,
    requires the same scientific inputs that were used by that run.
    """

    selection: CatalogSelection
    grid: HabitatOutputGrid
    year: Annotated[int, Field(strict=True)]
    interpolation: HabitatInterpolation = Field(default_factory=dict)
    band: Annotated[str, Field(min_length=1, max_length=80)]
    configurationSha256: Digest | None = None


class InputMapPolicy(HabitatSchema):
    """Capture the tile namespace and year-specific band name admitted for export."""

    configurationSha256: Digest
    bandName: str


class QueuedInputMap(HabitatSchema):
    """Retain the authorized area and scientific identity through queue and retry."""

    operation: Literal["habitat.input-map.v1"] = OPERATION
    request: InputMapRequest
    policy: InputMapPolicy


class InputMapPlan(HabitatSchema):
    """Record the input map's exact grid and path-free scientific request."""

    operation: Literal["habitat.input-map.v1"] = OPERATION
    inputs: InputMapRequest
    policy: InputMapPolicy
    grid: RasterResultGrid


def _input_map_methods(request: InputMapRequest) -> HabitatInterpolation:
    """Choose nearest for setup maps or recover the methods used by a completed fit.

    Args:
        request: A setup selection or a completed fit's recorded scientific digest.

    Returns:
        Methods for the requested raster. A recorded nearest digest also identifies
        new fits submitted without explicit methods in their public recipe.

    Raises:
        ProcessingError: If a setup map requests unsupported source settings.
    """
    nearest = nearest_habitat_interpolation()
    uses_nearest = all(
        nearest.get(alias) == method for alias, method in request.interpolation.items()
    )
    if request.configurationSha256 is None:
        if not uses_nearest:
            raise ProcessingError(
                "invalid_interpolation",
                "New Habitat input maps use nearest-neighbor inputs.",
                422,
            )
        return nearest
    if (
        uses_nearest
        and load_habitat_stack(request.year, nearest).raster_configuration_sha256
        == request.configurationSha256
    ):
        return nearest
    return request.interpolation


async def validate_input_map(
    request: InputMapRequest, dependencies: object | None
) -> None:
    """Authorize the original Catalog selection before any acquisition is queued.

    Args:
        request: Area, year, interpolation and scientific variable.
        dependencies: Habitat's source reader, saved selections and cache capacity.

    Raises:
        ProcessingError: When selection or cache inspection is unavailable.
    """
    deps = cast(HabitatSubmissionDependencies | None, dependencies)
    if deps is None:
        raise ProcessingError(
            "selection_unavailable", "Prepared areas are unavailable.", 503
        )
    try:
        await get_habitat_preparation_coverage(
            request.selection,
            request.year,
            deps.preparation_selections,
            deps.selections,
            deps.cache_directory,
            deps.request_slots,
            _input_map_methods(request),
            (request.band,),
            tile_plans=deps.tile_plans,
        )
    except SelectionUnavailableError as error:
        raise ProcessingError("selection_unavailable", error.detail, 409) from error


def queue_input_map(request: InputMapRequest) -> PreparedJobPlan:
    """Capture the installed input band and reject superseded scientific settings.

    Args:
        request: Validated map request for one predictor or observed response.

    Returns:
        Path-free queue record containing the selected scientific identity.

    Raises:
        ProcessingError: If the variable is unavailable or the fit's configuration changed.
    """
    request = request.model_copy(update={"interpolation": _input_map_methods(request)})
    config = load_habitat_stack(request.year, request.interpolation)
    digest = config.raster_configuration_sha256
    if (
        request.configurationSha256 is not None
        and request.configurationSha256 != digest
    ):
        raise ProcessingError(
            "habitat_configuration_changed",
            "The input configuration used by this run is no longer installed.",
            409,
        )
    band = next(
        (
            name
            for name, definition in zip(config.band_names(), config.bands)
            if definition.identifier == request.band
            and definition.role in ("predictor", "response")
        ),
        None,
    )
    if band is None:
        raise ProcessingError(
            "invalid_habitat_band",
            "Choose an available predictor or observed response.",
            422,
        )
    queued = QueuedInputMap(
        request=request,
        policy=InputMapPolicy(configurationSha256=digest, bandName=band),
    )
    return PreparedJobPlan(
        operation=OPERATION,
        specification=queued.model_dump(mode="json", by_alias=True),
        summary={},
    )


async def resolve_map_sources(
    context: OperationContext, request: InputMapRequest
) -> HabitatSources:
    """Resolve this map's original area and private worker cache for native access.

    Args:
        context: Processing source reader and operation-scoped worker settings.
        request: Accepted descriptor for the selected Catalog polygons.

    Returns:
        Authorized area and the local worker cache directory.

    Raises:
        ProcessingError: If the source reader or input cache is unavailable.
        SelectionUnavailableError: If the original source cannot be resolved.
    """
    if context.areas is None:
        raise ProcessingError(
            "selection_unavailable", "Catalog selection reader is unavailable.", 409
        )
    runtime = context.operation_settings.get(OPERATION)
    if runtime is None:
        raise ProcessingError(
            "habitat_cache_unavailable",
            "The ecosystem input cache is unavailable.",
            503,
        )
    area = await context.areas.resolve_for_sampling(request.selection)
    if isinstance(runtime, HabitatEarthEngineRuntime):
        return HabitatSources({}, {"area": area}, runtime.cache_directory)
    return HabitatSources({}, {"area": area}, cast(Path, runtime))


async def prepare_input_map(
    context: OperationContext, queued: QueuedInputMap, primary: None
) -> PreparedJobPlan:
    """Read the selected polygons and record the grid before creating the input map.

    Args:
        context: Supervised native execution and authorized source access.
        queued: Captured input identity and study area.
        primary: Unused because the source is the scientific stack.

    Returns:
        Persistable map plan with the source grid aligned to the study area.

    Raises:
        ProcessingError: If the original study area or grid is unavailable.
    """
    sources = await resolve_map_sources(context, queued.request)
    status, value = await context.run_native(
        input_map_target, ("grid", (sources, queued)), None, context.native
    )
    if status != "ok":
        raise ProcessingError(*value)
    spec = InputMapPlan(inputs=queued.request, policy=queued.policy, grid=value)
    return PreparedJobPlan(
        operation=OPERATION,
        specification=spec.model_dump(mode="json", by_alias=True),
        summary={},
    )


async def prepare_map_execution(
    context: OperationContext, spec: InputMapPlan, primary: None
) -> tuple[HabitatSources, InputMapPlan]:
    """Resolve current access to the stored area before native map publication.

    Args:
        context: Worker capabilities.
        spec: Admitted map plan.
        primary: Unused for scientific stack inputs.

    Returns:
        Transient native sources and the original map plan.
    """
    return await resolve_map_sources(context, spec.inputs), spec


def input_map_target(
    writer: ProcessResultWriter,
    action: Literal["grid", "map"],
    arguments: tuple[Any, ...],
) -> None:
    """Return a grid or a masked input GeoTIFF through the ordinary native supervisor.

    Args:
        writer: Worker-owned result channel receiving success or a public error.
        action: Grid preparation or file creation.
        arguments: Resolved sources and the queued or prepared map request, plus
            the attempt directory and rasterization settings for file creation.
    """
    try:
        sources, spec = arguments[:2]
        request = spec.request if action == "grid" else spec.inputs
        config = load_habitat_stack(request.year, request.interpolation)
        if config.raster_configuration_sha256 != spec.policy.configurationSha256:
            raise ProcessingError(
                "habitat_configuration_changed",
                "The scientific input configuration changed. Start a new input map.",
                409,
            )
        crs = CRS.from_user_input(config.grid.crs)
        aoi = unary_union(
            [
                shape(poly)
                for poly in read_habitat_polygons(sources.vectors["area"], crs)
            ]
        )
        if action == "grid":
            grid = calculate_raster_grid(
                aoi.bounds, crs, request.grid.pixel_size, request.grid.origin
            )
            writer.put(
                (
                    "ok",
                    RasterResultGrid(
                        crs=crs.to_wkt(),
                        transform=tuple(grid.transform)[:6],
                        width=grid.width,
                        height=grid.height,
                        dtype="float64",
                    ),
                )
            )
            return
        directory, limits = arguments[2:]
        progress = NativeStageProgress(directory)
        band = spec.policy.bandName
        tiles = get_prepared_habitat_tiles(
            aoi, config, sources.cache_directory, (band,)
        )
        if tiles.missing_tiles:
            raise ProcessingError(
                "habitat_inputs_not_prepared",
                f"The selected raster is missing for {tiles.missing_tiles} of {tiles.required_tiles} tiles. Ask an administrator to prepare the missing inputs.",
                409,
            )
        grid = RasterGrid(
            crs, Affine(*spec.grid.transform), spec.grid.width, spec.grid.height
        )
        progress.report("creating_input_map")
        with (
            prepare_habitat_band_views(
                tiles,
                directory,
                (band,),
                grid=grid,
                on_tile=lambda count: progress.report(
                    "creating_input_map", count, len(tiles.tiles), "tiles"
                ),
            ) as views,
            rasterio.open(views[band]) as dataset,
        ):
            method = habitat_band_method(config, tiles.bands[band])
            with mask_habitat_bands(
                [RasterBand(f"{band}_{method}", views[band])],
                dataset,
                aoi,
                directory,
                limits,
            ) as masked:
                masked_bands, _ = masked
                artifact = write_input_map(masked_bands[0], spec.grid, directory)
        (directory / "provenance.json").write_text(
            json.dumps(
                {
                    **spec.model_dump(mode="json", by_alias=True),
                    "effectiveInterpolation": method,
                    "producerConfigurations": tiles.producing_configurations(band),
                    **asdict(artifact),
                }
            ),
            encoding="utf-8",
        )
        writer.put(("ok", artifact))
    except ProcessingError as error:
        writer.put(("error", (error.code, error.detail, error.status)))
    except (
        ValueError,
        OSError,
        rasterio.errors.RasterioError,
        SelectionUnavailableError,
    ):
        writer.put(
            (
                "error",
                (
                    "habitat_input_map_failed",
                    "The selected area or ecosystem input raster could not be read or written.",
                    409,
                ),
            )
        )


def write_input_map(
    band: RasterBand, grid: RasterResultGrid, directory: Path
) -> ClipArtifact:
    """Write the model input values and exact study-area NoData to a single-band COG.

    Args:
        grid: Expected alignment and size used for COG verification.
        band: Masked scientific raster on the requested study-area grid.
        directory: Run-owned output directory.

    Returns:
        GeoTIFF publication metadata and the count of valid pixels.

    Raises:
        ProcessingError: If the COG fails publication checks.
        OSError: If the result cannot be written or measured.
        RasterioError: If the scientific raster cannot be read or converted.
    """
    stage = directory / "input.tif"
    valid = 0
    with (
        rasterio.open(band.path) as src,
        rasterio.open(
            stage,
            "w",
            driver="GTiff",
            count=1,
            width=src.width,
            height=src.height,
            crs=src.crs,
            transform=src.transform,
            dtype="float64",
            nodata=float("nan"),
            compress="DEFLATE",
            tiled=True,
            blockxsize=512,
            blockysize=512,
            bigtiff="IF_SAFER",
        ) as dst,
    ):
        dst.set_band_description(1, band.name)
        for _, window in dst.block_windows(1):
            values = src.read(
                band.index, window=window, masked=True, out_dtype="float64"
            ).filled(np.nan)
            finite = np.isfinite(values)
            values[~finite] = np.nan
            valid += int(np.count_nonzero(finite))
            dst.write(values, 1, window=window)
    file = write_float64_cog(
        stage,
        directory / "result.tif",
        grid,
        valid,
        None,
        output_name="input_map",
        description="The ecosystem input map",
    )
    return ClipArtifact(
        size=file.size,
        sha256=file.sha256,
        filename=f"{band.name}.tif",
        valid_pixels=valid,
    )

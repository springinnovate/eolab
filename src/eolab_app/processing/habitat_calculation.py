"""Run Habitat condition with authorized inputs in a Processing attempt."""

from collections.abc import Iterator
from contextlib import ExitStack, contextmanager
from dataclasses import asdict, dataclass, field, replace
import hashlib
import json
from math import ceil
from pathlib import Path
import re
from tempfile import TemporaryDirectory
from xml.etree import ElementTree
from typing import Any, Literal, cast
from zipfile import ZipFile, ZIP_STORED

import numpy as np
import rasterio
from affine import Affine
from rasterio.crs import CRS
from rasterio.enums import Resampling
from rasterio.windows import Window
from shapely.geometry import mapping, shape, box
from shapely.geometry.base import BaseGeometry
from shapely.ops import unary_union

from nhi_terrestrial_integrity_modeling.analysis_config import RasterStackConfiguration
from nhi_terrestrial_integrity_modeling.habitat_training import IntegrityConfiguration
from nhi_terrestrial_integrity_modeling.prepared_rasters import RasterBand
from nhi_terrestrial_integrity_modeling.prepared_runner import (
    apply_habitat_condition,
    run_habitat_condition,
)

from eolab_app.catalog_selection import ResolvedCatalogSelection
from eolab_app.execution.bounded_process import ProcessResultWriter
from eolab_app.processing.aggregate_models import AggregateArea, RasterAggregateLimits
from eolab_app.processing.artifact_manifest import PrivateAttachment, ProducedFile
from eolab_app.processing.artifacts import NativeStageProgress
from eolab_app.processing.clip_models import ClipGrid
from eolab_app.processing.habitat_models import (
    HabitatCalculationInputs,
    HabitatEarthEngineStack,
    HabitatRasterStack,
    HabitatRequest,
)
from eolab_app.processing.habitat_earth_engine import (
    HabitatCacheCoverage,
    HabitatTilePlan,
    locate_prepared_habitat_tiles,
    plan_habitat_tiles,
    habitat_band_method,
    load_habitat_stack,
    prepare_habitat_band_views,
)
from eolab_app.processing.habitat_raster_cache import prepare_manual_habitat_bands
from eolab_app.processing.habitat_fit import SavedHabitatFit, habitat_training_key
from eolab_app.processing.model_yaml import compute_document_checksum
from eolab_app.processing.models import Artifact, ProcessingError
from eolab_app.processing.raster_mask import temporary_polygon_mask
from eolab_app.processing.raster_preparation import (
    RasterGrid,
    calculate_raster_grid,
    prepare_raster_stack,
    project_preparation_box,
    read_preparation_polygons,
)
from eolab_app.raster.bounded_window import project_polygons_to_crs


@dataclass(frozen=True)
class HabitatSources:
    """Authorized file paths and vector readers for one native calculation.

    Attributes:
        rasters: Input files keyed by predictor/response slot or mask role.
        vectors: Independently filtered AOI and reference-site sources.
        cache_directory: Private prepared-input cache for the original model
            stack, supplied only for cached-input execution. No connection or
            credentials are needed to read completed tiles.
        band_cache_directories: Private cache namespaces for selected, authorized manual
            data bands. Reference and assessment masks are specific to each run.
        fit_request_key: Authorized lookup key when private fit retention is available.
        prior_fits: Worker-leased files keyed by the full training identity, including actual coverage.
    """

    rasters: dict[str, Path]
    vectors: dict[str, ResolvedCatalogSelection]
    cache_directory: Path | None = None
    band_cache_directories: dict[str, Path] = field(default_factory=dict)
    fit_request_key: str | None = None
    prior_fits: dict[str, Path] = field(default_factory=dict)


@dataclass(frozen=True)
class HabitatArtifact(Artifact):
    """The published similarity score, response maps, diagnostics and input coverage.

    Attributes:
        input_map_bands: Scientific identifiers and display names available for exact input maps.
        valid_pixels: Cells with a defined Reference similarity result.
        private_attachment: Worker-only calibration retained with a successful fresh fit.
        local_validation: Actual holdout width in meters and number of groups
            when the fit used fewer regional groups or smaller raster patches.
        prepared_input_coverage: Required, used and missing geographic cache
            tiles for the selected scientific configuration, or None for a
            manually selected raster stack. Tile availability is independent
            of scientific NoData or the model's valid output pixels.
    """

    valid_pixels: int
    private_attachment: PrivateAttachment | None = field(default=None, kw_only=True)
    prepared_input_coverage: HabitatCacheCoverage | None
    input_map_bands: dict[str, str] | None = field(default=None, kw_only=True)
    local_validation: dict[str, float | int] | None = field(default=None, kw_only=True)
    media_type: str = field(default="image/tiff", kw_only=True)


def habitat_plan_selection_key(resolved: ResolvedCatalogSelection) -> str:
    """Identify the authorized original and exact feature selection behind a tile plan.

    Args:
        resolved: Authorized Catalog selection, typed predicate and spatial matches.

    Returns:
        Opaque digest of the descriptor and selected IDs. No source contents are read.
    """
    identity = [
        resolved.selection.model_dump(mode="json", by_alias=True),
        sorted(resolved.matches.ids) if resolved.matches is not None else None,
    ]
    return compute_document_checksum(identity)


def read_habitat_polygons(
    selection: ResolvedCatalogSelection, crs: CRS
) -> tuple[dict[str, object], ...]:
    """Read selected vector polygons in the calculation's coordinate system.

    Args:
        selection: Authorized original vector source and its exact filter.
        crs: Calculation CRS, independent of the input rasters' coverage.

    Returns:
        Projected polygons retained only inside this native calculation.

    Raises:
        ValueError: If no polygons were selected or a polygon cannot be projected.
        SelectionUnavailableError: If the original vector cannot be read.
    """
    return read_preparation_polygons(selection, crs)


def read_habitat_area(
    area: AggregateArea,
    sources: HabitatSources,
    crs: CRS,
    pixel_size: tuple[float, float],
) -> BaseGeometry:
    """Read the complete selected AOI in the requested calculation CRS.

    Args:
        area: Captured box, polygon input, filtered vector or whole-raster area.
        sources: Authorized vectors and first-predictor path for a whole-raster AOI.
        crs: Requested calculation coordinate system.
        pixel_size: Positive X/Y output cell sizes, used for box edge accuracy.

    Returns:
        Process-local AOI geometry for the upstream sampler and prediction mask.

    Raises:
        ValueError: If selected polygons are empty or cannot be projected.
        SelectionUnavailableError: If the original vector cannot be read.
        RasterioError: If the whole-raster source cannot be opened.
    """
    if area.kind == "wholeRaster":
        with rasterio.open(sources.rasters["predictor_0"]) as dataset:
            footprint = {
                "type": "Polygon",
                "coordinates": [
                    [
                        dataset.transform * pixel
                        for pixel in (
                            (0, 0),
                            (dataset.width, 0),
                            (dataset.width, dataset.height),
                            (0, dataset.height),
                            (0, 0),
                        )
                    ]
                ],
            }
            polygons = project_polygons_to_crs(dataset.crs, crs, (footprint,), None)
    elif area.kind == "catalogSelection":
        polygons = read_habitat_polygons(sources.vectors["area"], crs)
    elif area.kind == "samplingBox":
        polygons = (project_preparation_box(area.samplingBox, crs, pixel_size),)
    else:
        geometries = (
            (mapping(box(*area.bounds)),) if area.kind == "bounds" else area.geometries
        )
        polygons = project_polygons_to_crs("EPSG:4326", crs, geometries, None)
    return unary_union([shape(geometry) for geometry in polygons])


def prepare_habitat_inputs(
    sources: HabitatSources,
    request: HabitatRequest,
    area: AggregateArea,
    reference_polygons: AggregateArea | None,
    prepare_missing_inputs: bool = False,
    tile_plan: HabitatTilePlan | None = None,
) -> HabitatCalculationInputs:
    """Calculate the AOI grid and collect the inputs for a Habitat calculation.

    Args:
        sources: Authorized input paths and AOI vector reader.
        request: Captured layer, preparation and model-owned scientific settings.
        area: Assessment descriptor, with exact geometry for a drawn area.
        prepare_missing_inputs: Whether admission requires complete prepared coverage.
        tile_plan: Server-derived geographic positions captured for this queued run.
        reference_polygons: Drawn reference sites captured at admission, if selected.

    Returns:
        Calculation inputs, private polygon geometry and the aligned output grid.

    Raises:
        ValueError: If selected polygons are empty, cannot be projected, or the
            source year is not supported by the packaged Earth Engine configuration.
        SelectionUnavailableError: If the original vector cannot be read.
        RasterioError: If the first predictor cannot be opened.
    """
    output_grid = request.settings.output_grid
    crs = CRS.from_user_input(output_grid.crs)
    aoi = read_habitat_area(area, sources, crs, output_grid.pixel_size)
    target = calculate_raster_grid(
        aoi.bounds, crs, output_grid.pixel_size, output_grid.origin
    )
    width, height = target.width, target.height
    grid = ClipGrid(
        crs=crs.to_string(),
        transform=tuple(target.transform)[:6],
        window=(0, 0, width, height),
        width=width,
        height=height,
        # The runner writes Reference similarity as float32/-9999, with values 0–1.
        # Temporary aligned inputs instead use float64/NaN.
        dtype="float32",
        nodata="-9999",
        nativeBlocks=ceil(width / 512) * ceil(height / 512),
        estimatedRawBytes=width * height * 4,
    )
    acquisition = None
    if isinstance(request.stack, HabitatEarthEngineStack):
        acquisition = load_habitat_stack(
            request.stack.year, request.stack.interpolation
        )
    return HabitatCalculationInputs(
        inputs=request,
        area=area,
        grid=grid,
        earthEngine=acquisition,
        referencePolygons=reference_polygons,
        prepareMissingInputs=prepare_missing_inputs,
        tilePlan=tile_plan,
    )


def describe_habitat_file(path: Path, name: str, media_type: str) -> ProducedFile:
    """Measure one completed output for the ordinary publication manifest.

    Args:
        path: Closed result file in the private attempt directory.
        name: Registered output or individual response map name.
        media_type: GeoTIFF for a map or ZIP for the full diagnostics.

    Returns:
        File size, checksum and download name for publication integrity checks.

    Raises:
        OSError: If the completed file cannot be read or measured.
    """
    with path.open("rb") as stream:
        checksum = hashlib.file_digest(stream, "sha256").hexdigest()
    return ProducedFile(
        name=name,
        storage_name=path.name,
        filename=f"{name}{path.suffix}",
        media_type=media_type,
        size=path.stat().st_size,
        sha256=checksum,
    )


def write_habitat_map_cogs(
    similarity_path: Path,
    differences_path: Path,
    distance_path: Path,
    directory: Path,
) -> tuple[ProducedFile, ...]:
    """Publish the similarity, predictor distance and response difference maps.

    Args:
        similarity_path: Runner's single-band reference similarity GeoTIFF.
        differences_path: Runner's observed-minus-expected GeoTIFF. Each band
            description identifies the response actually fitted for that band.
        distance_path: Runner's single-band nearest-reference predictor distance GeoTIFF.
        directory: Private attempt directory for the score and response COGs.

    Returns:
        Publication entries for the predictor distance map and response collection.
        The primary score is written to the worker's ordinary result.tif.

    Raises:
        ProcessingError: If GDAL cannot read or convert a map.
        OSError: If a completed file cannot be measured for publication.
    """
    from osgeo import gdal

    def copy_band(source: gdal.Dataset, band: int, destination: Path) -> None:
        """Copy one band losslessly, keeping its grid, NoData and description.

        Args:
            source: Open scientific output.
            band: One-based source band number.
            destination: Private COG with nearest-neighbor overviews for large maps.

        Raises:
            RuntimeError: If GDAL cannot create or finish the selected map.
        """
        with gdal.Translate(
            str(destination),
            source,
            format="COG",
            bandList=[band],
            creationOptions=[
                "COMPRESS=DEFLATE",
                "PREDICTOR=FLOATING_POINT",
                "OVERVIEW_RESAMPLING=NEAREST",
                "BIGTIFF=IF_SAFER",
            ],
        ):
            pass

    maps = []
    suffix = "_observed_minus_expected"
    try:
        with gdal.ExceptionMgr(), gdal.Open(str(similarity_path)) as similarity:
            copy_band(similarity, 1, directory / "result.tif")
        with gdal.ExceptionMgr(), gdal.Open(str(distance_path)) as distance:
            output = directory / "environmental_distance.tif"
            copy_band(distance, 1, output)
            maps.append(
                describe_habitat_file(output, "environmental_distance", "image/tiff")
            )
        with gdal.ExceptionMgr(), gdal.Open(str(differences_path)) as differences:
            for index in range(1, differences.RasterCount + 1):
                response = differences.GetRasterBand(index).GetDescription()
                slug = re.sub(r"[^a-z0-9]+", "_", response.lower()).strip("_")
                # The band number keeps even identical normalized names distinct.
                stem = f"response_{index}_{slug}"[: 64 - len(suffix)].rstrip("_")
                name = stem + suffix
                path = directory / f"{name}.tif"
                copy_band(differences, index, path)
                label = (
                    response
                    if len(response) <= 80
                    else f"{response[:60]}… (band {index})"
                )
                maps.append(
                    replace(
                        describe_habitat_file(path, name, "image/tiff"),
                        output_name="observed_minus_expected",
                        member_label=label,
                    )
                )
    except RuntimeError as error:
        raise ProcessingError(
            "invalid_output", "The ecosystem similarity maps could not be saved.", 500
        ) from error
    return tuple(maps)


@contextmanager
def mask_habitat_bands(
    bands: list[RasterBand],
    dataset: rasterio.io.DatasetReader,
    aoi: BaseGeometry,
    directory: Path,
    limits: RasterAggregateLimits,
) -> Iterator[tuple[list[RasterBand], RasterBand | None]]:
    """Expose the full-grid AOI membership that governs sampling and prediction.

    Rasterizing a polygon clipped to each sampling tile can select different
    boundary centers from rasterizing it on the complete output grid. Apply
    the latter membership to the data bands that the scientific reader sees.

    Args:
        bands: Named predictor and response bands on the same model grid.
        dataset: Open aligned raster supplying that grid.
        aoi: Attempt-owned projected area, including any holes.
        directory: Private attempt directory for the mask and virtual dataset.
        limits: Processing settings for the existing disk-backed rasterizer.

    Yields:
        Bands in caller order and their full-grid binary area mask for prediction.
        The mask is None when every pixel center is inside the area. Both the
        mask and the virtual bands remain readable for the life of this context.

    Raises:
        OSError: If temporary files cannot be written, read or removed.
        RasterioError: If GDAL cannot rasterize the AOI.
    """
    # Allow a quarter-cell margin around the extreme pixel centers so a center
    # on a numerical boundary always uses the canonical rasterization.
    left, top = dataset.transform * (0.25, 0.25)
    right, bottom = dataset.transform * (dataset.width - 0.25, dataset.height - 0.25)
    if aoi.covers(box(left, bottom, right, top)):
        yield bands, None
        return

    with (
        TemporaryDirectory(prefix="habitat-area-", dir=directory) as temporary,
        temporary_polygon_mask(
            dataset,
            Window(0, 0, dataset.width, dataset.height),
            (mapping(aoi),),
            Path(temporary),
            limits,
        ) as mask,
    ):
        assert mask is not None  # The nonempty AOI above always requests a mask.
        root = ElementTree.Element(
            "VRTDataset",
            rasterXSize=str(dataset.width),
            rasterYSize=str(dataset.height),
        )
        ElementTree.SubElement(root, "SRS").text = dataset.crs.to_wkt()
        ElementTree.SubElement(root, "GeoTransform").text = ",".join(
            str(value) for value in dataset.transform.to_gdal()
        )
        for index, band in enumerate(bands, start=1):
            output = ElementTree.SubElement(
                root, "VRTRasterBand", dataType="Float64", band=str(index)
            )
            ElementTree.SubElement(output, "NoDataValue").text = "nan"
            source = ElementTree.SubElement(output, "ComplexSource")
            ElementTree.SubElement(source, "SourceFilename", relativeToVRT="0").text = (
                str(band.path)
            )
            ElementTree.SubElement(source, "SourceBand").text = str(band.index)
            # Preserve source validity before the shared dataset mask takes precedence.
            ElementTree.SubElement(source, "UseMaskBand").text = "true"
        shared_mask = ElementTree.SubElement(root, "MaskBand")
        byte_band = ElementTree.SubElement(
            shared_mask, "VRTRasterBand", dataType="Byte"
        )
        source = ElementTree.SubElement(byte_band, "SimpleSource")
        ElementTree.SubElement(source, "SourceFilename", relativeToVRT="0").text = (
            mask.name
        )
        ElementTree.SubElement(source, "SourceBand").text = "1"
        path = Path(temporary) / "bands.vrt"
        ElementTree.ElementTree(root).write(path, encoding="utf-8")
        masked_bands = [
            RasterBand(band.name, path, index)
            for index, band in enumerate(bands, start=1)
        ]
        yield masked_bands, RasterBand("assessment_area", Path(mask.name))


def calculate_habitat(
    sources: HabitatSources,
    prepared: HabitatCalculationInputs,
    directory: Path,
    limits: RasterAggregateLimits,
) -> HabitatArtifact:
    """Write Habitat condition predictions using a matching private fit or a fresh fit.

    Convert aligned finite non-zero reference cells to the runner's binary mask.
    Preparation retains NoData and clips reference membership to the AOI.
    A matching fit reuses its response models and recalibrates environmental
    distance and validation when the requested predictor weights change.

    Args:
        sources: Authorized raster/vector inputs and the private prepared-input cache.
        prepared: Captured stack, selected band IDs and weights, AOI, output grid,
            resampling and scientific settings. Cached inputs retain their full
            acquisition identity; only selected bands are prepared and fitted.
        directory: Private attempt directory owned and cleaned by Processing.
        limits: Processing settings for temporary polygon rasterization and the
            worker's assigned logical CPUs. The runner can predict up to two
            windows concurrently while reading and writing in raster order.

    Returns:
        Publication metadata for the similarity, environmental and response difference COGs
        and the ZIP of original diagnostic TIFFs, plus the private fit declaration
        when this attempt completed a new calibration for its owner.

    Raises:
        ValueError: If the upstream reader or numerical calculation rejects inputs.
        ProcessingError: If no inputs are prepared for the selected area and year
            or a map cannot be converted to a COG.
        RasterioError: If a raster cannot be read or written.
        OSError: If result creation or cleanup fails.
    """
    progress = NativeStageProgress(directory)
    progress.report("opening_habitat_inputs")

    def report_model_work(phase: str, completed: int, total: int) -> None:
        """Record the runner's actual work callback and the subsequent TIFF close.

        Args:
            phase: Native stage name.
            completed: Finished windows, response fits, or scientific steps.
            total: Known stage workload.
        """
        unit = {
            "Selecting sample pixels": "windows",
            "Reading sample values": "windows",
            "Fitting response models": "fits",
            "Predicting raster windows": "windows",
        }.get(phase, "steps")
        progress.report(phase, completed, total, unit)
        if phase == "Predicting raster windows" and completed == total:
            progress.report("finalizing_habitat_outputs")

    request = prepared.inputs
    settings = request.settings
    input_variants = {}
    input_map_bands = None
    input_coverage = None
    tiles = None
    reference_geometries = ()
    private_attachment = None
    with ExitStack() as resources:
        grid = RasterGrid(
            crs=CRS.from_user_input(prepared.grid.crs),
            transform=Affine(*prepared.grid.transform),
            width=prepared.grid.width,
            height=prepared.grid.height,
        )
        aoi = read_habitat_area(
            prepared.area, sources, grid.crs, settings.output_grid.pixel_size
        )
        inputs = {
            name: (path, Resampling[request.preparation.resampling[name]])
            for name, path in sources.rasters.items()
        }
        if prepared.earthEngine is not None:
            acquisition = prepared.earthEngine
            stack = cast(HabitatEarthEngineStack, request.stack)
            bands = dict(zip(acquisition.band_names(), acquisition.bands, strict=True))
            predictor_names = tuple(
                name
                for name, band in bands.items()
                if band.identifier in stack.predictorBands
            )
            response_names = tuple(
                name
                for name, band in bands.items()
                if band.identifier in stack.responseBands
            )
            distance_weights = {
                name: stack.predictorWeights[band.identifier]
                for name, band in bands.items()
                if band.identifier in stack.predictorWeights
            }
            selected_bands = predictor_names + response_names
            plan = prepared.tilePlan
            if (
                plan is None
                or plan.grid != acquisition.grid
                or "area" not in sources.vectors
                or plan.selection_key
                != habitat_plan_selection_key(sources.vectors["area"])
            ):
                plan = plan_habitat_tiles(aoi, acquisition.grid)
            tiles = locate_prepared_habitat_tiles(
                plan, acquisition, cast(Path, sources.cache_directory), selected_bands
            )
            if not tiles.tiles or (
                prepared.prepareMissingInputs and tiles.missing_tiles
            ):
                raise ProcessingError(
                    "habitat_inputs_not_prepared",
                    f"Prepared inputs are missing for {tiles.missing_tiles} of {tiles.required_tiles} tiles. Ask an administrator to prepare the missing inputs.",
                    409,
                )
            input_coverage = HabitatCacheCoverage(
                configuration_sha256=acquisition.raster_configuration_sha256,
                year=acquisition.year,
                required_tiles=tiles.required_tiles,
                cached_tiles=len(tiles.tiles),
                missing_tiles=tiles.missing_tiles,
            )
            input_variants = {
                bands[name].identifier: {
                    "method": habitat_band_method(acquisition, bands[name]),
                    "producerConfigurations": tiles.producing_configurations(name),
                }
                for name in selected_bands
            }
            if not tiles.missing_tiles and prepared.prepareMissingInputs:
                input_map_bands = {
                    bands[
                        name
                    ].identifier: f"{bands[name].display_name} ({input_variants[bands[name].identifier]['method']})"
                    for name in selected_bands
                }
            progress.report("opening_habitat_inputs", 0, len(tiles.tiles), "tiles")
            views = resources.enter_context(
                prepare_habitat_band_views(
                    tiles,
                    directory,
                    selected_bands,
                    grid=grid,
                    on_tile=lambda count: progress.report(
                        "opening_habitat_inputs", count, len(tiles.tiles), "tiles"
                    ),
                    on_band=lambda count: progress.report(
                        "assembling_habitat_bands", count, len(selected_bands), "bands"
                    ),
                )
            )
            categorical_predictor = next(
                (
                    name
                    for name in predictor_names
                    if tiles.bands[name].data_type == "categorical"
                ),
                None,
            )
            band_paths = {}
            for role, names in (
                ("predictor", predictor_names),
                ("response", response_names),
            ):
                for index, name in enumerate(names):
                    key = f"{role}_{index}"
                    band_paths[key] = views[name]
                    inputs[key] = (views[name], Resampling.nearest)
        else:
            stack = cast(HabitatRasterStack, request.stack)
            predictor_names = tuple(layer.name for layer in stack.predictors)
            response_names = tuple(layer.name for layer in stack.responses)
            distance_weights = stack.predictorWeights
            categorical_predictor = stack.categoricalPredictor
            band_paths = resources.enter_context(
                prepare_manual_habitat_bands(
                    {
                        name: entry
                        for name, entry in inputs.items()
                        if name.startswith(("predictor_", "response_"))
                    },
                    sources.band_cache_directories,
                    grid,
                    settings.output_grid.origin,
                    directory,
                    band_indexes=request.get_raster_bands(),
                    on_band=lambda completed, total: progress.report(
                        "opening_habitat_inputs", completed, total, "rasters"
                    ),
                )
            )
        mask_inputs = {
            name: entry for name, entry in inputs.items() if name not in band_paths
        }
        rasters = dict(band_paths)
        if mask_inputs:
            rasters.update(
                resources.enter_context(
                    prepare_raster_stack(
                        mask_inputs,
                        grid,
                        (mapping(aoi),),
                        directory,
                        limits,
                        all_touched=False,
                        on_progress=lambda completed, total: progress.report(
                            "preparing_rasters", completed, total, "blocks"
                        ),
                    )
                )
            )
        progress.report("preparing_habitat_references")
        dataset = resources.enter_context(rasterio.open(rasters["predictor_0"]))
        if request.references.kind == "raster":
            reference_path = rasters["reference_mask"]
            with rasterio.open(reference_path, "r+") as reference:
                for _, window in reference.block_windows(1):
                    values = reference.read(1, window=window)
                    valid = np.isfinite(values)
                    values[valid] = values[valid] != 0
                    reference.write(values, 1, window=window)
        else:
            if request.references.kind == "vector":
                polygons = read_habitat_polygons(
                    sources.vectors["reference_sites"], grid.crs
                )
            else:
                if prepared.referencePolygons is None:
                    raise ValueError("The run's reference polygons are unavailable.")
                polygons = project_polygons_to_crs(
                    "EPSG:4326", grid.crs, prepared.referencePolygons.geometries, None
                )
            reference_geometries = polygons
            reference = resources.enter_context(
                temporary_polygon_mask(
                    dataset,
                    Window(0, 0, dataset.width, dataset.height),
                    polygons,
                    directory,
                    limits,
                )
            )
            reference_path = Path(reference.name)
        configuration = IntegrityConfiguration(
            family=settings.family,
            fold_count=settings.fold_count,
            sampling_block_size_meters=settings.sampling_block_size_meters,
            validation_block_size_meters=settings.validation_block_size_meters,
            minimum_predictor_coverage=settings.minimum_predictor_coverage,
            maximum_row_missing_fraction=settings.maximum_row_missing_fraction,
            spline_knot_count=settings.spline_knot_count,
            minimum_response_coverage=settings.minimum_response_coverage,
            ridge_alpha=settings.ridge_alpha,
        )
        bands = [
            RasterBand(name, band_paths[f"{role}_{index}"])
            for role, names in (
                ("predictor", predictor_names),
                ("response", response_names),
            )
            for index, name in enumerate(names)
        ]
        bands_in_area, prediction_aoi_mask = resources.enter_context(
            mask_habitat_bands(bands, dataset, aoi, directory, limits)
        )
        training_key = (
            habitat_training_key(
                sources.fit_request_key,
                aoi,
                reference_geometries,
                tiles,
                predictor_names + response_names,
            )
            if sources.fit_request_key is not None
            else None
        )
        reference_band = RasterBand("reference_sites", reference_path)
        multiple_windows = max(grid.width, grid.height) > settings.window_size_pixels
        prediction = {
            "window_size_pixels": settings.window_size_pixels,
            "prediction_workers": (
                2 if multiple_windows and limits.worker_cpu_count >= 2 else 1
            ),
            "assessment_mask": (
                RasterBand("habitat_mask", rasters["habitat_mask"])
                if request.habitat_mask is not None
                else None
            ),
            "prediction_aoi_mask": prediction_aoi_mask,
            "progress": report_model_work,
        }
        predictors = bands_in_area[: len(predictor_names)]
        responses = bands_in_area[len(predictor_names) :]
        output_directory = directory / "habitat-output"
        if training_key is not None and training_key in sources.prior_fits:
            fit = SavedHabitatFit.read_attachment(
                sources.prior_fits[training_key]
            ).with_distance_weights(distance_weights)
            result = apply_habitat_condition(
                fit.calibration,
                predictors,
                responses,
                reference_band,
                aoi,
                output_directory,
                **prediction,
            )
        else:
            result = run_habitat_condition(
                predictors,
                responses,
                reference_band,
                aoi,
                output_directory,
                configuration,
                categorical_predictor_name=categorical_predictor,
                predictor_distance_weights=distance_weights,
                samples_per_class_per_block=settings.samples_per_class_per_block,
                random_seed=settings.random_seed,
                tile_size_pixels=settings.tile_size_pixels,
                tile_origin=settings.tile_origin,
                covariance_shrinkage=settings.covariance_shrinkage,
                allow_local_validation=True,
                **prediction,
            )
            fit = SavedHabitatFit.from_fitted(result.fitted, settings)
            if sources.fit_request_key is not None and training_key is not None:
                private_attachment = fit.write_attachment(
                    directory, sources.fit_request_key, training_key
                )
    progress.report("finalizing_habitat_outputs")
    additional_maps = write_habitat_map_cogs(
        result.reference_similarity,
        result.observed_minus_expected,
        result.environmental_distance,
        directory,
    )
    result.reference_similarity.unlink()
    result.environmental_distance.unlink()
    with ZipFile(directory / "diagnostics.zip", "w", compression=ZIP_STORED) as archive:
        for name in (
            "expected_reference",
            "observed_minus_expected",
            "standardized_deviation",
            "inference_status",
        ):
            path = getattr(result, name)
            archive.write(path, arcname=path.name)
            path.unlink()
    (directory / "habitat-output").rmdir()
    with rasterio.open(directory / "result.tif") as similarity:
        valid_pixels = sum(
            int(np.count_nonzero(similarity.read_masks(1, window=window)))
            for _, window in similarity.block_windows(1)
        )
    primary = describe_habitat_file(
        directory / "result.tif", "reference_similarity", "image/tiff"
    )
    diagnostics = describe_habitat_file(
        directory / "diagnostics.zip", "diagnostics", "application/zip"
    )
    artifact = HabitatArtifact(
        size=primary.size,
        sha256=primary.sha256,
        filename=primary.filename,
        valid_pixels=valid_pixels,
        private_attachment=private_attachment,
        prepared_input_coverage=input_coverage,
        input_map_bands=input_map_bands,
        local_validation=fit.local_validation,
        additional_outputs=(*additional_maps, diagnostics),
    )
    public_artifact = asdict(artifact)
    del public_artifact["private_attachment"]
    provenance = {
        **({"preparedInputVariants": input_variants} if input_variants else {}),
        **prepared.model_dump(mode="json", by_alias=True, exclude={"tilePlan"}),
        "variables": {
            "predictors": predictor_names,
            "responses": response_names,
            "categoricalPredictor": categorical_predictor,
        },
        "inputResampling": {name: method.name for name, (_, method) in inputs.items()},
        "fit": fit.diagnostics,
        **public_artifact,
    }
    (directory / "provenance.json").write_text(
        json.dumps(provenance, allow_nan=False), encoding="utf-8"
    )
    return artifact


def habitat_process_target(
    queue: ProcessResultWriter,
    operation: Literal["prepare", "calculate"],
    arguments: tuple[Any, ...],
) -> None:
    """Prepare Habitat inputs or run the calculation under the worker supervisor.

    Args:
        queue: Worker-owned result writer.
        operation: Prepare calculation inputs or calculate the Habitat outputs.
        arguments: Validated, authorized arguments for that phase.
    """
    try:
        value = (
            prepare_habitat_inputs(*arguments)
            if operation == "prepare"
            else calculate_habitat(*arguments)
        )
        queue.put(("ok", value))
    except ProcessingError as error:
        queue.put(("error", (error.code, error.detail, error.status)))
    except ValueError as error:
        detail = str(error)
        locations = {path: name for name, path in arguments[0].rasters.items()}
        if operation == "calculate":
            locations[arguments[2]] = "run files"
            if arguments[0].cache_directory is not None:
                locations[arguments[0].cache_directory] = (
                    "Ecosystem Condition input cache"
                )
        for path, name in locations.items():
            detail = detail.replace(str(path), name).replace(path.as_posix(), name)
        queue.put(("error", ("invalid_habitat_inputs", detail, 422)))
    except (OSError, rasterio.errors.RasterioError):
        queue.put(
            (
                "error",
                (
                    "habitat_read_failed",
                    "An Ecosystem Condition input or result file could not be read or written.",
                    409,
                ),
            )
        )
    except Exception:
        queue.put(
            (
                "error",
                (
                    "habitat_calculation_failed",
                    "Ecosystem Condition could not be calculated.",
                    500,
                ),
            )
        )

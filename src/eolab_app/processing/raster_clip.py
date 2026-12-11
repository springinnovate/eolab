"""Plan and create native-resolution raster clips in private job storage."""

from eolab_app.bounded_vector import pixels_inside_area
from dataclasses import asdict
from datetime import datetime, timezone
import hashlib
import json
from pathlib import Path
import time
from typing import Any, Literal

from affine import Affine
import numpy
from numpy.typing import NDArray
import rasterio
from eolab_app.execution.bounded_process import ProcessResultWriter
from rasterio.shutil import copy as copy_raster
from rasterio.windows import Window, intersect, transform as window_transform, union

from eolab_app.processing.models import ProcessingError
from eolab_app.processing.artifacts import write_progress as _progress
from eolab_app.processing.raster_input import (
    validate_supported_raster as _validate_supported_raster,
    select_area,
    count_native_raster_blocks,
    raster_source_filename_prefix,
)
from eolab_app.processing.clip_models import (
    ClipArtifact,
    ClipArea,
    ClipGrid,
    ClipSpec,
    RasterClipLimits,
)
from eolab_app.raster.models import SelectedRasterArea, CatalogRasterRequest
from eolab_app.raster.reader import RasterData, RasterDataset, open_raster_data
from eolab_app.raster.source_contract import (
    RASTER_VALIDITY_POLICY,
    read_native_raster_block,
    iter_source_block_indexes,
)


def _select_clip_area(
    dataset: RasterDataset, area: ClipArea
) -> tuple[Window, tuple[SelectedRasterArea, ...]]:
    """Locate the native clip window and the selections that contribute coverage.

    Args:
        dataset: Validated open native raster.
        area: Immutable whole-grid, bounds or polygon selection.

    Returns:
        Integral native window and one mask source per intersecting selection.
        An entire raster uses its full window and an empty tuple of mask sources.

    Raises:
        ProcessingError: If no member overlaps the grid or a mask cannot be prepared.
    """
    if area.kind == "wholeRaster":
        return Window(0, 0, dataset.width, dataset.height), ()
    if area.polygonGroup is not None:
        areas = []
        for member, source in zip(
            area.polygonGroup.members, area.resolvedGroup, strict=True
        ):
            try:
                areas.append(
                    select_area(
                        dataset,
                        "catalogSelection",
                        area.bounds,
                        geometries=(),
                        max_coordinates=None,
                        resolved=source,
                    )
                )
            except ProcessingError as error:
                if error.code != "no_overlap":
                    raise ProcessingError(
                        error.code,
                        f"Could not use {member.label}. {error.detail}",
                        error.status,
                    ) from error
        if not areas:
            raise ProcessingError(
                "no_overlap", "The polygon group does not overlap this raster."
            )
        return union(*(selection.source_window for selection in areas)), tuple(areas)
    selection = select_area(
        dataset,
        area.kind,
        area.bounds,
        geometries=tuple(p.model_dump(mode="json") for p in area.polygons.polygons) if area.polygons else (),
        max_coordinates=None,
        resolved=area.resolved,
        sampling_box=area.samplingBox,
    )
    return selection.source_window, (selection,)


def _clip_mask(
    selections: tuple[SelectedRasterArea, ...],
    window: Window,
    transform: Affine,
    shape: tuple[int, int],
) -> NDArray[numpy.bool_]:
    """Include each pixel touched by at least one polygon on this native block.

    Args:
        selections: Prepared source windows and their original-source mask readers.
        window: Current block window in native raster coordinates.
        transform: Native grid coordinate transform.
        shape: Rows and columns of the part of the block being written.

    Returns:
        Boolean block mask with overlaps included once and uncovered pixels excluded.

    Raises:
        ValueError: If a mask reader cannot read or project the source geometry.
    """
    affine = window_transform(window, transform)
    included = None
    for selection in selections:
        if not intersect(window, selection.source_window):
            continue
        mask = pixels_inside_area(
            selection.projected_geometries,
            out_shape=shape,
            transform=affine,
            all_touched=True,
        )
        if included is None:
            included = mask
        else:
            included |= mask
    return numpy.zeros(shape, dtype=bool) if included is None else included


def _read_clip_block(
    source: RasterDataset,
    native_window: Window,
    intersection: Window,
    selections: tuple[SelectedRasterArea, ...],
    *,
    skip_empty_polygon_blocks: bool,
) -> tuple[NDArray[numpy.generic], NDArray[numpy.bool_]]:
    """Return native clip pixels and their validity for part of one block.

    Args:
        source: Open raster with the admitted grid, band type and NoData policy.
        native_window: Complete source block in the raster's native coordinates.
        intersection: The part of that block inside the output rectangle.
        selections: All-touched polygon mask sources, or an empty tuple for the
            entire raster.
        skip_empty_polygon_blocks: Skip original raster reads outside the
            selected vector features. Box clips traverse all their crop blocks.

    Returns:
        Values in the source band type and a boolean validity mask. Pixels
        outside every selection receive the source NoData value or zero. A
        wholly excluded vector-selection block needs no source pixel or mask read.

    Raises:
        ValueError: If a polygon cannot be read or projected.
        rasterio.errors.RasterioError: If a required source block cannot be read.
    """
    fill_value = source.nodata if source.nodata is not None else 0
    selected = None
    if selections:
        shape = (int(intersection.height), int(intersection.width))
        selected = _clip_mask(selections, intersection, source.transform, shape)
        if skip_empty_polygon_blocks and not selected.any():
            return numpy.full(shape, fill_value, dtype=source.dtypes[0]), selected
    native = read_native_raster_block(source, native_window)
    local = Window(
        intersection.col_off - native_window.col_off,
        intersection.row_off - native_window.row_off,
        intersection.width,
        intersection.height,
    )
    values = native[local.toslices()]
    valid = ~numpy.ma.getmaskarray(values) & numpy.isfinite(values.data)
    if selected is not None:
        valid &= selected
    data = numpy.where(valid, values.data, fill_value)
    return data.astype(source.dtypes[0], copy=False), valid


def _plan_clip_grid(dataset: RasterDataset, window: Window) -> ClipGrid:
    """Describe the clip grid and count source blocks for progress.

    Args:
        dataset: Validated one-band native grid.
        window: Integral native window covering the selected area.

    Returns:
        Native grid, source block count and estimated uncompressed output size.

    Raises:
        ProcessingError: If the source grid or selected area is invalid.
    """
    width, height = int(window.width), int(window.height)
    raw_bytes = width * height * (numpy.dtype(dataset.dtypes[0]).itemsize + 1)
    block_count = count_native_raster_blocks(dataset, window)
    return ClipGrid(
        crs=dataset.crs.to_wkt(),
        transform=tuple(window_transform(window, dataset.transform))[:6],
        window=(int(window.col_off), int(window.row_off), width, height),
        width=width,
        height=height,
        dtype=dataset.dtypes[0],
        nodata=None if dataset.nodata is None else str(dataset.nodata),
        nativeBlocks=block_count,
        estimatedRawBytes=raw_bytes,
    )


def plan_clip(
    raster_data: RasterData, area: ClipArea, limits: RasterClipLimits
) -> ClipGrid:
    """Plan a native-resolution raster clip without reading pixel values.

    Args:
        raster_data: Confined raster file or exact admitted temporal observation.
        area: Explicit immutable area value.
        limits: Processing-owned resource policy.

    Returns:
        Planned native grid; this function does not read raster values.

    Raises:
        ProcessingError: If the source or area is unsupported.
        rasterio.errors.RasterioError: If the source cannot be opened.
    """
    with rasterio.Env(GDAL_CACHEMAX=64 * 1024**2, GDAL_NUM_THREADS="2"):
        with open_raster_data(raster_data) as dataset:
            _validate_supported_raster(dataset, raster_data)
            window, _ = _select_clip_area(dataset, area)
            grid = _plan_clip_grid(dataset, window)
    return grid


def create_clip(
    raster_data: RasterData, spec: ClipSpec, directory: Path, limits: RasterClipLimits
) -> ClipArtifact:
    """Stream native blocks to a masked, lossless COG and validate the result.

    Args:
        raster_data: Confined raster file or temporal observation authorized by the
            worker.
        spec: Immutable admitted source, geometry, and native-grid contract.
        directory: Empty attempt-owned directory outside all source mounts.
        limits: Same processing policy used for planning and admission.

    Returns:
        Validated artifact metadata. Publication remains the job owner's duty.

    Raises:
        ProcessingError: For unsupported input, invalid area, or no valid pixels.
        OSError: If writing or validating the private artifact fails.
    """
    stage = directory / "window.tif"
    result = directory / "result.tif"
    valid_count = 0
    with rasterio.Env(
        GDAL_CACHEMAX=64 * 1024**2,
        GDAL_NUM_THREADS="2",
        GDAL_TIFF_INTERNAL_MASK=True,
        CPL_TMPDIR=str(directory),
    ):
        with open_raster_data(raster_data) as source:
            _validate_supported_raster(source, raster_data)
            window, selections = _select_clip_area(source, spec.area)
            blocks = iter_source_block_indexes(window, source.block_shapes[0])
            block_count = spec.grid.nativeBlocks
            profile = dict(
                driver="GTiff",
                width=spec.grid.width,
                height=spec.grid.height,
                count=1,
                dtype=source.dtypes[0],
                crs=source.crs,
                transform=window_transform(window, source.transform),
                nodata=source.nodata,
                tiled=True,
                blockxsize=512,
                blockysize=512,
                compress="DEFLATE",
                BIGTIFF="IF_SAFER",
            )
            with rasterio.open(stage, "w", **profile) as destination:
                destination.scales = source.scales
                destination.offsets = source.offsets
                destination.units = source.units
                if source.descriptions[0]:
                    destination.set_band_description(1, source.descriptions[0])
                # Copy descriptive metadata, excluding stale full-source stats
                # and internal paths/provenance belonging to the source file.
                for namespace in (None,):
                    for band in (0, 1):
                        tags = {
                            key: value
                            for key, value in source.tags(band, ns=namespace).items()
                            if key.upper()
                            in {
                                "AREA_OR_POINT",
                                "UNITTYPE",
                                "LONG_NAME",
                                "STANDARD_NAME",
                            }
                        }
                        destination.update_tags(band, **tags)
                if isinstance(spec.source, CatalogRasterRequest):
                    source_tags = {
                        "EOLAB_ITEM": spec.source.item_id,
                        "EOLAB_COLLECTION": spec.source.collection_id,
                        "EOLAB_SOURCE_SIGNATURE": json.dumps(spec.sourceSignature),
                    }
                else:
                    source_tags = {
                        "EOLAB_SOURCE": json.dumps(
                            spec.source.model_dump(mode="json", by_alias=True)
                        )
                    }
                    if spec.sourceChecksum is not None:
                        source_tags["EOLAB_SOURCE_SHA256"] = spec.sourceChecksum
                destination.update_tags(
                    EOLAB_OPERATION=spec.operation,
                    EOLAB_MASK_RULE=(
                        "source_validity"
                        if spec.area.kind == "wholeRaster"
                        else "all_touched"
                    ),
                    EOLAB_AREA_BOUNDS=json.dumps(spec.area.bounds),
                    EOLAB_AREA_KIND=spec.area.kind,
                    **source_tags,
                )
                last_progress = 0.0
                skip_empty_polygon_blocks = spec.area.kind in {
                    "catalogSelection",
                    "polygonGroup",
                    "polygons",
                }
                for index, (row, column) in enumerate(blocks):
                    native_window = source.block_window(1, row, column)
                    intersection = native_window.intersection(window)
                    data, valid = _read_clip_block(
                        source,
                        native_window,
                        intersection,
                        selections,
                        skip_empty_polygon_blocks=skip_empty_polygon_blocks,
                    )
                    valid_count += int(numpy.count_nonzero(valid))
                    output = Window(
                        intersection.col_off - window.col_off,
                        intersection.row_off - window.row_off,
                        intersection.width,
                        intersection.height,
                    )
                    destination.write(data, 1, window=output)
                    destination.write_mask(valid.astype("uint8") * 255, window=output)
                    if time.monotonic() - last_progress > 0.5:
                        _progress(directory, "clipping", index + 1, block_count)
                        last_progress = time.monotonic()
            if not valid_count:
                raise ProcessingError(
                    "no_valid_data",
                    "There are no valid raster pixels in the selected area.",
                )
        _progress(directory, "creating_cog", block_count, block_count)
        copy_raster(
            stage,
            result,
            driver="COG",
            COMPRESS="DEFLATE",
            BLOCKSIZE=512,
            PREDICTOR="YES",
            OVERVIEW_RESAMPLING="NEAREST",
            NUM_THREADS="2",
            BIGTIFF="IF_SAFER",
        )
        _progress(directory, "validating", block_count, block_count)
        with rasterio.open(result) as check:
            if (
                check.tags(ns="IMAGE_STRUCTURE").get("LAYOUT") != "COG"
                or check.width != spec.grid.width
                or check.height != spec.grid.height
                or check.count != 1
                or check.dtypes[0] != spec.grid.dtype
                or check.crs != rasterio.crs.CRS.from_wkt(spec.grid.crs)
                or tuple(check.transform)[:6] != spec.grid.transform
                or (None if check.nodata is None else str(check.nodata))
                != spec.grid.nodata
                or (max(check.shape) > 512 and not check.overviews(1))
            ):
                raise ProcessingError(
                    "invalid_output",
                    "The generated clip failed grid/COG validation.",
                    500,
                )
            counted = sum(
                int(numpy.count_nonzero(check.read_masks(1, window=block)))
                for _, block in check.block_windows(1)
            )
            if counted != valid_count:
                raise ProcessingError(
                    "invalid_output",
                    "The generated clip failed validity-mask validation.",
                    500,
                )
    _progress(directory, "checksumming", block_count, block_count)
    with result.open("rb") as stream:
        digest = hashlib.file_digest(stream, "sha256").hexdigest()
    artifact = ClipArtifact(
        size=result.stat().st_size,
        sha256=digest,
        filename=f"{raster_source_filename_prefix(spec.source)}-clip.tif",
        valid_pixels=valid_count,
    )
    provenance = {
        "operation": spec.operation,
        "source": spec.source.model_dump(mode="json", by_alias=True),
        **(
            {"sourceSignature": spec.sourceSignature}
            if spec.sourceSignature is not None
            else {}
        ),
        **({"sourceChecksum": spec.sourceChecksum} if spec.sourceChecksum else {}),
        "area": {**spec.area.model_dump(mode="json", exclude={"polygons"}),
                 **({"geometryHash": spec.area.polygons.geometry_hash()} if spec.area.polygons else {})},
        "grid": spec.grid.model_dump(),
        "allTouched": spec.area.kind != "wholeRaster",
        "sourceValidity": RASTER_VALIDITY_POLICY,
        "createdAt": datetime.now(timezone.utc).isoformat(),
        **asdict(artifact),
    }
    (directory / "provenance.json").write_text(
        json.dumps(provenance, allow_nan=False), encoding="utf-8"
    )
    stage.unlink()
    return artifact


def clip_process_target(
    queue: ProcessResultWriter,
    operation: Literal["plan", "clip"],
    arguments: tuple[Any, ...],
) -> None:
    """Run one allowlisted native kernel with a sanitized IPC error contract.

    Args:
        queue: Single-result supervisor queue.
        operation: Explicit metadata-plan or raster-clip operation.
        arguments: Picklable validated kernel arguments.
    """
    try:
        if operation == "plan":
            value = plan_clip(*arguments)
        elif operation == "clip":
            value = create_clip(*arguments)
        else:
            raise ValueError("Unknown clip operation")
        queue.put(("ok", value))
    except ProcessingError as error:
        queue.put(("error", (error.code, error.detail, error.status)))
    except Exception:
        queue.put(
            (
                "error",
                ("processing_failed", "The clip could not be processed safely.", 500),
            )
        )

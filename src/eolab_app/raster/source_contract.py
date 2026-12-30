"""Read native pixels using the calling reader's block and validity limits.

Interactive pixel and statistics requests limit decoded native blocks to
64 MiB. The checks account for native TIFF data and validity blocks;
admitted temporal grid metadata is trusted.

Processing passes ``maximum_block_bytes=None`` to validate supported inputs
without a block-size ceiling. These helpers do not limit an entire Processing
calculation's cells, memory, disk use or execution time.
"""

from __future__ import annotations

from collections.abc import Iterable, Iterator
import math
from pathlib import Path
from typing import TYPE_CHECKING, TypeAlias

import numpy
from numpy.typing import NDArray
import rasterio
from affine import TransformNotInvertibleError
from rasterio.enums import MaskFlags
from rasterio.windows import Window

if TYPE_CHECKING:
    from eolab_app.raster.reader import RasterData, RasterDataset

# Interactive exact reads admit no more than 64 MiB of decoded source
# work. Applying that established ceiling to each streamed native block bounds
# the reader's largest one-at-a-time value-plus-validity allocation without
# rejecting safe long, narrow strips solely because one edge is long.
BOUNDED_RASTER_MAX_NATIVE_BLOCK_DECODED_BYTES = 64 * 1024 * 1024
SUPPORTED_RASTER_ANALYSIS_DATA_TYPES = frozenset(
    {"uint8", "uint16", "int16", "int32", "float32", "float64"}
)
SourceBlockIndex: TypeAlias = tuple[int, int]
RASTER_VALIDITY_POLICY = "finite-unmasked-non-nodata-v1"


def internal_mask_block_shape(
    dataset: RasterDataset,
) -> tuple[int, int] | None:
    """Inspect the embedded mask's own blocks without reading pixel values.

    Rasterio exposes data blocks but not mask blocks. GDAL's Python
    bindings supply that metadata; mask tiles need not match data tiles.
    The caller must already have checked the signed file dependencies.

    Args:
        dataset: Open, authorized GeoTIFF retained throughout the inspection.

    Returns:
        Mask block height and width, or None when no dataset mask exists.

    Raises:
        ValueError: If mask metadata cannot be verified or uses alpha validity.
    """
    flags = set(dataset.mask_flag_enums[0])
    if MaskFlags.alpha in flags:
        raise ValueError("Bounded raster reads do not support alpha validity masks")
    if MaskFlags.per_dataset not in flags:
        return None
    from osgeo import gdal

    try:
        with (
            gdal.ExceptionMgr(),
            gdal.OpenEx(
                dataset.name,
                gdal.OF_RASTER | gdal.OF_READONLY,
                allowed_drivers=["GTiff"],
            ) as source,
        ):
            if source is None:
                raise ValueError("Cannot inspect the embedded raster mask")
            if {Path(name).resolve() for name in source.GetFileList()} != {
                Path(dataset.name).resolve()
            }:
                raise ValueError("Raster mask metadata requires unsigned sidecars")
            band = source.GetRasterBand(1)
            validity_band = band.GetMaskBand()
            width, height = validity_band.GetBlockSize()
            if (
                band.GetMaskFlags() != gdal.GMF_PER_DATASET
                or validity_band.XSize != dataset.width
                or validity_band.YSize != dataset.height
                or validity_band.DataType != gdal.GDT_Byte
                or width < 1
                or height < 1
            ):
                raise ValueError("Unsupported embedded raster mask structure")
            return height, width
    except RuntimeError as error:
        raise ValueError("Cannot inspect the embedded raster mask") from error


def mask_invalid_raster_values(
    values: NDArray[numpy.generic],
    nodata: float | int | None,
    validity: NDArray[numpy.generic] | None = None,
) -> numpy.ma.MaskedArray:
    """Exclude nonfinite, NoData and mask-invalid cells while preserving valid zero.

    An embedded mask adds exclusions; it never overrides the band's NoData.

    Args:
        values: Numeric band values on a caller-bounded grid.
        nodata: Original band's declared NoData, including NaN or None.
        validity: Optional equally shaped GDAL mask; zero is invalid.

    Returns:
        Original values with the combined boolean mask, without copying values.
        Every unmasked value is finite, differs from NoData and has valid
        embedded-mask coverage when supplied. Masked values are unchanged.
    """
    valid_pixel_mask = numpy.isfinite(values)
    if nodata is not None:
        numpy.not_equal(values, nodata, out=valid_pixel_mask, where=valid_pixel_mask)
    if validity is not None:
        numpy.logical_and(valid_pixel_mask, validity, out=valid_pixel_mask)
    # NumPy masks use True for excluded pixels; reuse the validity buffer.
    invalid_pixel_mask = numpy.logical_not(valid_pixel_mask, out=valid_pixel_mask)
    return numpy.ma.array(values, mask=invalid_pixel_mask, copy=False)


def _require_mask_block_memory(
    dataset: RasterDataset,
    value_block_bytes: int,
    maximum_block_bytes: int = BOUNDED_RASTER_MAX_NATIVE_BLOCK_DECODED_BYTES,
) -> None:
    """Bound mask decoding alongside the admitted value and boolean buffers.

    Args:
        dataset: Source whose signed dependencies were checked.
        value_block_bytes: One data block plus its returned boolean mask.
        maximum_block_bytes: Combined data and mask allocation ceiling.

    Raises:
        ValueError: If the combined native allocation exceeds the caller's ceiling.
    """
    shape = internal_mask_block_shape(dataset)
    if shape is not None and (
        value_block_bytes
        + max(
            shape[0] * shape[1], dataset.block_shapes[0][0] * dataset.block_shapes[0][1]
        )
        > maximum_block_bytes
    ):
        raise ValueError("Raster data and mask blocks exceed the memory limit")


def require_signed_raster_dependencies(
    dataset: RasterDataset,
    source_path: RasterData,
) -> None:
    """Reject GeoTIFF sidecars outside the authorized source file.

    Args:
        dataset: Open raster whose GDAL dependencies are known.
        source_path: Authorized GeoTIFF or admitted observation pointing to one.

    Returns:
        None for a GeoTIFF with embedded metadata.

    Raises:
        ValueError: If an external mask, overview, or auxiliary metadata file
            could influence analysis or georeferencing.
    """
    from eolab_app.raster.temporal import TemporalObservation

    if isinstance(source_path, TemporalObservation):
        source_path = source_path.path
    signed_source = source_path.resolve(strict=False)
    dependencies = {
        Path(dataset_file).resolve(strict=False) for dataset_file in dataset.files
    }
    if dependencies != {signed_source}:
        raise ValueError(
            "Bounded raster reads require validity and georeferencing metadata "
            "embedded in the signed GeoTIFF; external GDAL sidecars are "
            "unsupported"
        )


def require_raster_analysis_georeferencing(
    dataset: RasterDataset,
) -> None:
    """Require a declared CRS and finite, safely invertible source affine.

    Args:
        dataset: Open raster at the reader boundary. Temporal observations
            already carry the grid established by catalog admission.

    Returns:
        None when source coordinates can be transformed safely.

    Raises:
        ValueError: If the CRS is absent or the affine is non-finite or cannot
            be inverted to finite coefficients.
    """
    from eolab_app.raster.temporal import TemporalRasterDataset

    if isinstance(dataset, TemporalRasterDataset):
        return
    if dataset.crs is None:
        raise ValueError("Bounded raster reads require a valid source CRS")
    source_transform = dataset.transform
    if not all(
        math.isfinite(float(value))
        for value in tuple(source_transform)[:6]
    ):
        raise ValueError("Bounded raster reads require a finite source transform")
    try:
        inverse_transform = ~source_transform
    except TransformNotInvertibleError:
        raise ValueError(
            "Bounded raster reads require an invertible source transform"
        ) from None
    if not all(
        math.isfinite(float(value))
        for value in tuple(inverse_transform)[:6]
    ):
        raise ValueError(
            "Bounded raster reads require a safely invertible source transform"
        )


def geographic_cell_edges(
    dataset: RasterDataset,
    longitudes: NDArray[numpy.float64],
    latitudes: NDArray[numpy.float64],
) -> tuple[NDArray[numpy.float64], NDArray[numpy.float64]]:
    """Return geographic cell edges respecting the source's polar and cyclic grid.

    Admitted geographic grids can have centers at the poles. Clip their cell
    edges to the Earth, and preserve continuous longitudes for cyclic grids.
    Other grids keep the established geographic domain requirements.

    Args:
        dataset: Open source defining the cell grid.
        longitudes: Cell-edge longitudes returned by the coordinate transformation.
        latitudes: Matching cell-edge latitudes in degrees.

    Returns:
        Longitude and latitude arrays suitable for geographic cell footprints.

    Raises:
        ValueError: If coordinates are nonfinite or outside an ordinary raster's
            supported geographic domain.
    """
    if not (
        numpy.all(numpy.isfinite(longitudes)) and numpy.all(numpy.isfinite(latitudes))
    ):
        raise ValueError("Raster cell-edge coordinates must be finite")
    from eolab_app.raster.temporal import TemporalRasterDataset

    if isinstance(dataset, TemporalRasterDataset) and dataset.crs.is_geographic:
        latitudes = numpy.clip(latitudes, -90, 90)
        if dataset.cyclic_x:
            return longitudes, latitudes
    if (
        numpy.any(longitudes < -180 - 1e-8)
        or numpy.any(longitudes > 180 + 1e-8)
        or numpy.any(numpy.abs(latitudes) > 90 + 1e-8)
    ):
        raise ValueError(
            "Ground-area estimates require a continuous longitude domain from -180 to 180"
        )
    return longitudes, latitudes


def require_pixel_source_structure(dataset: RasterDataset) -> None:
    """Require a numeric first band whose native blocks fit the pixel reader's limit.

    Embedded mask blocks are bounded separately from data blocks.

    Args:
        dataset: Authorized GeoTIFF or admitted observation.

    Raises:
        ValueError: If band-one values or their decoded blocks are unsupported.
    """

    from eolab_app.raster.temporal import TemporalRasterDataset

    if isinstance(dataset, TemporalRasterDataset):
        require_bounded_source_structure(dataset)
        return
    if dataset.count < 1 or dataset.dtypes[0] not in {
        "uint8",
        "uint16",
        "int16",
        "uint32",
        "int32",
        "float32",
        "float64",
    }:
        raise ValueError("Pixel reading requires a numeric first raster band.")
    height, width = dataset.block_shapes[0]
    decoded_bytes = height * width * (numpy.dtype(dataset.dtypes[0]).itemsize + 1)
    if decoded_bytes > BOUNDED_RASTER_MAX_NATIVE_BLOCK_DECODED_BYTES:
        raise ValueError("Raster blocks exceed the pixel reader's 64 MiB memory limit.")
    _require_mask_block_memory(dataset, decoded_bytes)


def require_bounded_source_structure(
    dataset: RasterDataset,
    *,
    maximum_block_bytes: int | None = BOUNDED_RASTER_MAX_NATIVE_BLOCK_DECODED_BYTES,
) -> None:
    """Validate band structure and signed validity metadata, with optional block limits.

    Args:
        dataset: Open raster dataset. Temporal views retain the underlying
            GeoTIFF's native data and validity blocks.
        maximum_block_bytes: Decoded block ceiling, or None to validate structure
            without restricting the native block allocation.

    Returns:
        None when band and validity structures are supported and any requested
        block-allocation ceiling is satisfied.

    Raises:
        ValueError: If band, datatype, block, or validity structure is
            unsupported.
    """
    from eolab_app.raster.temporal import TemporalRasterDataset

    if isinstance(dataset, TemporalRasterDataset):
        require_bounded_source_structure(
            dataset.native_dataset, maximum_block_bytes=maximum_block_bytes
        )
        return
    if dataset.count != 1 or dataset.width < 1 or dataset.height < 1:
        raise ValueError("Bounded raster reads require one non-empty band")
    if not dataset.block_shapes or len(dataset.block_shapes[0]) != 2:
        raise ValueError("Bounded raster reads require native block metadata")
    if dataset.dtypes[0] not in SUPPORTED_RASTER_ANALYSIS_DATA_TYPES:
        raise ValueError(
            "Bounded raster reads do not support " f"{dataset.dtypes[0]} band values"
        )
    block_height, block_width = (int(value) for value in dataset.block_shapes[0])
    if block_height < 1 or block_width < 1:
        raise ValueError("Bounded raster reads require positive native blocks")
    decoded_block_bytes = (
        block_height * block_width * (numpy.dtype(dataset.dtypes[0]).itemsize + 1)
    )
    if maximum_block_bytes is not None and decoded_block_bytes > maximum_block_bytes:
        raise ValueError(
            "Bounded raster reads require each native block to decode to no "
            f"more than {maximum_block_bytes} "
            f"bytes; this layout requires {decoded_block_bytes} bytes per "
            "block"
        )
    mask_flags = set(dataset.mask_flag_enums[0])
    if not mask_flags.issubset(
        {MaskFlags.all_valid, MaskFlags.nodata, MaskFlags.per_dataset}
    ):
        raise ValueError(
            "Bounded raster reads do not support alpha or unknown validity masks"
        )
    if maximum_block_bytes is None:
        # Validate embedded-mask identity and dimensions without sizing allocations.
        internal_mask_block_shape(dataset)
    else:
        _require_mask_block_memory(dataset, decoded_block_bytes, maximum_block_bytes)


def read_native_raster_block(
    dataset: RasterDataset,
    window: Window,
) -> numpy.ma.MaskedArray:
    """Read one exact band block with its embedded validity and NoData exclusions.

    Args:
        dataset: Open source whose validity contract is established.
        window: Exact integral native band-one block window.

    Returns:
        Finite native values masked by both NoData and embedded validity.

    Raises:
        rasterio.errors.RasterioError: If the bounded band read fails.
    """
    return read_native_raster_window(dataset, window)


def read_native_raster_window(
    dataset: RasterDataset, window: Window
) -> numpy.ma.MaskedArray:
    """Read a caller-admitted native window with the established validity policy.

    Args:
        dataset: Open source whose validity contract is established.
        window: Bounded integral window inside the source, admitted by the caller.

    Returns:
        Native band-one values with combined mask, NoData and nonfinite
        exclusions. Neither values nor validity are resampled.

    Raises:
        rasterio.errors.RasterioError: If native band or mask I/O fails.
    """
    values = dataset.read(1, window=window, masked=False)
    validity = (
        dataset.read_masks(1, window=window)
        if MaskFlags.per_dataset in dataset.mask_flag_enums[0]
        else None
    )
    return mask_invalid_raster_values(values, dataset.nodatavals[0], validity)


def source_work_for_blocks(
    dataset: RasterDataset,
    block_indexes: tuple[SourceBlockIndex, ...],
) -> tuple[int, int]:
    """Count native data/mask reads and their conservative decoded bytes.

    Each data window is charged for every mask block it intersects, including
    repeated mask blocks across windows. Cyclic views count the underlying
    GeoTIFF blocks touched by each logical block. No cache hit is assumed.
    Masked sources are charged full native blocks even at raster edges.

    Args:
        dataset: Open one-band raster with native block metadata.
        block_indexes: Unique block row and column indexes in the current view.

    Returns:
        Combined data/mask block-read count and decoded value/validity bytes.

    Raises:
        ValueError: If embedded mask metadata cannot be verified.
    """
    from eolab_app.raster.temporal import TemporalRasterDataset

    native_indexes: Iterable[SourceBlockIndex]
    if isinstance(dataset, TemporalRasterDataset):
        if not block_indexes:
            return 0, 0
        native = dataset.native_dataset
        native_indexes = (
            block
            for index in block_indexes
            for window in dataset.source_windows(dataset.block_window(1, *index))
            for block in iter_source_block_indexes(window, native.block_shapes[0])
        )
    else:
        native, native_indexes = dataset, block_indexes
    bytes_per_pixel = numpy.dtype(native.dtypes[0]).itemsize + 1
    mask_shape = internal_mask_block_shape(native)
    count = decoded = 0
    for index in native_indexes:
        count += 1
        window = native.block_window(1, *index)
        if mask_shape is None:
            decoded += int(window.width) * int(window.height) * bytes_per_pixel
            continue
        height, width = native.block_shapes[0]
        decoded += height * width * bytes_per_pixel
        mh, mw = mask_shape
        mask_blocks = (
            math.ceil((window.row_off + window.height) / mh) - int(window.row_off) // mh
        ) * (
            math.ceil((window.col_off + window.width) / mw) - int(window.col_off) // mw
        )
        count += mask_blocks
        decoded += mask_blocks * mh * mw
    return count, decoded


def source_block_indexes_for_window(
    window: Window,
    block_shape: tuple[int, int],
) -> tuple[SourceBlockIndex, ...]:
    """Return all native blocks intersecting an integral source window.

    Args:
        window: Positive integral source window inside the raster.
        block_shape: Native block height and width.

    Returns:
        Intersecting native block indexes in row-major order.
    """
    return tuple(iter_source_block_indexes(window, block_shape))


def iter_source_block_indexes(
    window: Window, block_shape: tuple[int, int]
) -> Iterator[SourceBlockIndex]:
    """Yield intersecting block coordinates as the caller reads each native block.

    Args:
        window: Positive integral source window inside the raster.
        block_shape: Native block height and width.

    Yields:
        A native row and column, in row-major order.
    """
    block_height, block_width = block_shape
    row_start = int(window.row_off) // block_height
    row_stop = (int(window.row_off + window.height) - 1) // block_height
    column_start = int(window.col_off) // block_width
    column_stop = (int(window.col_off + window.width) - 1) // block_width
    for block_row in range(row_start, row_stop + 1):
        for block_column in range(column_start, column_stop + 1):
            yield block_row, block_column

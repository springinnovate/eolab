"""Materialize completed numeric views as single-band Cloud Optimized GeoTIFFs."""

from contextlib import ExitStack
import math
from pathlib import Path
from typing import Any

import rasterio
from eolab_app.raster.geographic_bounds import transform_bounds_to_wgs84
from rasterio.merge import merge
from rasterio.shutil import copy as copy_raster


def write_pin_grid(writer: Any, inputs: tuple[Path, ...], directory: Path) -> None:
    """Write the original values and masks, mosaicking aligned heat tiles on disk.

    Build nearest-neighbor overviews from the full-resolution grid because
    source overviews can be incomplete or contain averaged values.

    Args:
        writer: Supervised process result channel for grid metadata or a failure.
        inputs: Leased observations or completed calculation files, in display order.
        directory: Unique private staging directory removed by the caller on failure.

    Returns:
        None. Sends the verified numeric grid description or None for invalid output.
    """
    try:
        block_size = 512
        mosaic = directory / "mosaic.tif"
        target = directory / "data.tif"
        original = inputs[0]
        if len(inputs) > 1:
            with ExitStack() as stack:
                tiles = [stack.enter_context(rasterio.open(path)) for path in inputs]
                first = tiles[0]
                for tile in tiles:
                    x, y = ~first.transform * (tile.transform.c, tile.transform.f)
                    if (
                        tile.count != 1
                        or tile.crs != first.crs
                        or tile.dtypes != first.dtypes
                        or not all(
                            math.isclose(a, b) for a, b in zip(tile.res, first.res)
                        )
                        or not all(abs(v - round(v)) < 1e-5 for v in (x, y))
                    ):
                        raise ValueError("Heat map tiles must use the same pixel grid.")
                merge(
                    tiles,
                    dst_path=mosaic,
                    method="last",
                    dst_kwds={
                        "driver": "GTiff",
                        "tiled": True,
                        "blockxsize": block_size,
                        "blockysize": block_size,
                        "BIGTIFF": "IF_SAFER",
                        "compress": "deflate",
                    },
                )
            original = mosaic
        with rasterio.open(original) as source:
            if source.count != 1 or not source.crs:
                raise ValueError("The pin requires one georeferenced raster band.")
            # GDAL can still copy source levels when no new overview is needed.
            needs_overviews = max(source.shape) > block_size
            copy_raster(
                source,
                target,
                driver="COG",
                BLOCKSIZE=block_size,
                COMPRESS="DEFLATE",
                BIGTIFF="IF_SAFER",
                OVERVIEWS="IGNORE_EXISTING" if needs_overviews else "NONE",
                OVERVIEW_RESAMPLING="NEAREST",
            )
            with rasterio.open(target) as result:
                if (
                    result.tags(ns="IMAGE_STRUCTURE").get("LAYOUT") != "COG"
                    or result.shape != source.shape
                    or result.crs != source.crs
                    or result.transform != source.transform
                    or result.dtypes != source.dtypes
                    or str(result.nodata) != str(source.nodata)
                    or bool(result.overviews(1)) != needs_overviews
                ):
                    raise ValueError("The published grid differs from the source.")
                metadata = {
                    "bounds": list(
                        transform_bounds_to_wgs84(result.crs, tuple(result.bounds))
                    ),
                    "width": result.width,
                    "height": result.height,
                    "crs": result.crs.to_string(),
                    "transform": list(result.transform)[:6],
                    "dtype": result.dtypes[0],
                    "unit": result.units[0],
                    "nodata": (
                        result.nodata
                        if result.nodata is None or math.isfinite(result.nodata)
                        else str(result.nodata)
                    ),
                }
        mosaic.unlink(missing_ok=True)
        writer.put(metadata)
    except (OSError, ValueError, rasterio.errors.RasterioError):
        writer.put(None)

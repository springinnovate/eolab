"""Read published temporal summaries in a cube's own SQLite observation index."""

from collections.abc import Iterator
from contextlib import closing
from dataclasses import dataclass
import math
from pathlib import Path
import sqlite3
import zlib

import numpy as np
from numpy.typing import NDArray
from rasterio.windows import Window

from eolab_app.raster.source_contract import iter_source_block_indexes
from eolab_app.raster.tile_cache import RasterTileCache

TILE = 256
UNAVAILABLE = "Range summaries are unavailable. Ask an administrator to build the cache for this variable."


@dataclass(frozen=True)
class RangeCacheInfo:
    """Size of the published native grid, for the timeline's rough runtime estimate."""

    width: int
    height: int


def read_cache_info(db: sqlite3.Connection, variable: str) -> RangeCacheInfo | None:
    """Return a variable's published grid size, or None for an unprepared cube.

    Args:
        db: Authorized producer catalog connection.
        variable: Catalog variable ID.

    Returns:
        Dimensions of the atomically published cache, when present.
    """
    if not db.execute(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='eolab_range_variables'"
    ).fetchone():
        return None
    row = db.execute(
        "SELECT width,height FROM eolab_range_variables WHERE variable=?", (variable,)
    ).fetchone()
    return RangeCacheInfo(*row) if row else None


def tile_windows(
    width: int, height: int, crop: Window | None = None
) -> Iterator[Window]:
    """Yield native cache tiles in row order, clipping the right and bottom edges.

    Args:
        width: Native grid columns.
        height: Native grid rows.
        crop: Optional unrotated area. Return whole intersecting tiles for reuse.

    Yields:
        Integral windows in the unshifted observation grid.
    """
    area = crop if crop is not None else Window(0, 0, width, height)
    for row, column in iter_source_block_indexes(area, (TILE, TILE)):
        x, y = column * TILE, row * TILE
        yield Window(x, y, min(TILE, width - x), min(TILE, height - y))


def add_exact_term(
    parts: list[NDArray[np.float64]], term: NDArray[np.float64]
) -> list[NDArray[np.float64]]:
    """Add one tile to a floating-point expansion, retaining rounding residuals.

    Args:
        parts: Nonoverlapping partial sums ordered from least to most significant.
        term: Finite source values, or a negated part of an earlier prefix.

    Returns:
        Expanded cumulative value. Small observations survive subtraction of large prefixes.

    Raises:
        FloatingPointError: A finite sum exceeds the float64 exponent range.
    """
    result = []
    with np.errstate(over="raise", invalid="raise"):
        for part in parts:
            larger = np.abs(term) >= np.abs(part)
            high = term + part
            large = np.where(larger, term, part)
            small = np.where(larger, part, term)
            low = small - (high - large)
            if np.any(low):
                result.append(low)
            term = high
    result.append(term)
    return result


def _decode(blob: bytes, dtype: str, shape: tuple[int, ...]) -> NDArray:
    """Decode a native-endian-independent compressed cache tile.

    Args:
        blob: Published zlib payload.
        dtype: On-disk little-endian number type.
        shape: Expected spatial dimensions, with an optional leading part dimension.

    Returns:
        Read-only array backed by the decompressed bytes.
    """
    return np.frombuffer(zlib.decompress(blob), dtype=dtype).reshape(shape)


def cached_windows(
    catalog: Path,
    variable: str,
    times: tuple[int, ...],
    metric: str,
    *,
    crop: Window | None = None,
    cache: RasterTileCache | None = None,
) -> Iterator[tuple[Window, NDArray[np.float64], NDArray[np.uint64]]]:
    """Read an inclusive range from the published prefixes and aligned extrema blocks.

    Args:
        catalog: Read-only cube index located by authorized source access.
        variable: Selected catalog variable.
        times: Available UTC labels included in the submitted range, in order.
        metric: Supported sum, mean, min or max statistic.
        crop: Rectangle in the producer's original column order.
        cache: Reusable numerical tiles for this authorized range and statistic.

    Yields:
        Full native tiles intersecting the crop with statistic and valid counts.

    Raises:
        ValueError: The cache is absent, incomplete or no longer covers this selection.
        sqlite3.Error: The admitted cube index cannot be read.
    """
    uri = catalog.as_uri()
    if catalog.drive.startswith("\\\\"):
        uri = uri.replace("file://", "file:////", 1)
    with closing(sqlite3.connect(uri + "?mode=ro", uri=True)) as db:
        db.execute("BEGIN")
        info = read_cache_info(db, variable)
        if not info:
            raise ValueError(UNAVAILABLE)
        entries = db.execute(
            "SELECT time,position FROM eolab_range_times WHERE variable=? AND time BETWEEN ? AND ? ORDER BY time",
            (variable, times[0], times[-1]),
        )
        positions = []
        for observed, cached in zip(times, entries, strict=True):
            if observed != cached[0]:
                raise ValueError(UNAVAILABLE)
            positions.append(cached[1])
        start, stop = positions[0] - 1, positions[-1]
        blocks = []
        at = start
        while at < stop:
            span = 1 << ((stop - at).bit_length() - 1)
            if at:
                span = min(at & -at, span)
            at += span
            blocks.append((at, span))
        for window in tile_windows(info.width, info.height, crop):
            shape = (int(window.height), int(window.width))
            if cache is not None:
                size = shape[0] * shape[1] * 8
                hit = cache.read(window, size * 2)
                if hit is not None:
                    values = np.frombuffer(hit, "<f8", count=size // 8).reshape(shape)
                    counts = np.frombuffer(hit, "<u8", offset=size).reshape(shape)
                    yield window, values, counts
                    continue
            key = (variable, int(window.row_off), int(window.col_off))
            columns = "counts,sums" if metric in {"sum", "mean"} else "counts"
            parts: list[NDArray[np.float64]] = []
            counts = np.zeros(shape, dtype="<u8")
            for pos in (stop, start):
                if pos == 0:
                    continue
                row = db.execute(
                    f"SELECT {columns} FROM eolab_range_prefix WHERE variable=? AND y=? AND x=? AND stop=?",
                    (*key, pos),
                ).fetchone()
                if row is None:
                    raise ValueError(UNAVAILABLE)
                count = _decode(row[0], "<u8", shape)
                counts = count if pos == stop else counts - count
                if len(row) == 2:
                    for part in _decode(row[1], "<f8", (-1, *shape)):
                        parts = add_exact_term(parts, part if pos == stop else -part)
            if parts:
                values = parts[-1].copy()
                if len(parts) > 1:
                    values = np.fromiter(
                        (math.fsum(pixel) for pixel in zip(*(p.flat for p in parts))),
                        dtype="float64",
                        count=values.size,
                    ).reshape(shape)
                if metric == "mean":
                    np.divide(values, counts, out=values, where=counts != 0)
            else:
                values = np.full(shape, np.nan)
                combine = np.fmin if metric == "min" else np.fmax
                column = "low" if metric == "min" else "coalesce(high,low)"
                for end, length in blocks:
                    row = db.execute(
                        f"SELECT {column} FROM eolab_range_extrema WHERE variable=? AND y=? AND x=? AND stop=? AND span=?",
                        (*key, end, length),
                    ).fetchone()
                    if row is None:
                        raise ValueError(UNAVAILABLE)
                    combine(values, _decode(row[0], "<f8", shape), out=values)
            values[counts == 0] = np.nan
            if cache is not None:
                cache.write(
                    window,
                    values.astype("<f8", copy=False).tobytes()
                    + counts.astype("<u8", copy=False).tobytes(),
                )
            yield window, values, counts

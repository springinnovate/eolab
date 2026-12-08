"""Locate one river outlet and trace its upstream cells on a HydroSHEDS D8 grid."""

from contextlib import closing
from dataclasses import dataclass
import math

import numpy as np
from numpy.typing import NDArray
from pyproj import Geod
from rasterio.io import DatasetReader
from rasterio.windows import Window, from_bounds, subdivide

from eolab_app.catalog_selection import ResolvedCatalogSelection
from eolab_app.feature_intersection import iter_original_features
from eolab_app.processing.models import ProcessingError
from eolab_app.raster.source_contract import read_native_raster_window

GEODESIC = Geod(ellps="WGS84")


@dataclass(frozen=True)
class RiverOutlet:
    """Record the requested and snapped WGS84 locations, displacement and routing cell."""

    requested: tuple[float, float]
    snapped: tuple[float, float]
    distance_m: float
    row: int
    column: int
    accumulation: int


def selected_outlet_point(source: ResolvedCatalogSelection) -> tuple[float, float]:
    """Read one WGS84 outlet from the selected features of an authorized point layer.

    Args:
        source: Original vector with its bound attribute and spatial filters.

    Returns:
        Selected longitude and latitude in degrees.

    Raises:
        ProcessingError: If the selection does not contain exactly one point.
    """
    with closing(iter_original_features(source, None, None)) as features:
        first = next(features, None)
        if first is None or next(features, None) is not None:
            raise ProcessingError(
                "outlet_count",
                "Filter the outlet layer to exactly one gauge or intake point.",
            )
        geometry = first[2]
        if (
            geometry is not None
            and geometry.geom_type == "MultiPoint"
            and len(geometry.geoms) == 1
        ):
            geometry = geometry.geoms[0]
        if geometry is None or geometry.geom_type != "Point":
            raise ProcessingError(
                "invalid_outlet", "Choose a feature with one point location."
            )
        lon, lat = geometry.x, geometry.y
        if not (-180 <= lon <= 180 and -90 <= lat <= 90):
            raise ProcessingError(
                "invalid_outlet", "The outlet has no valid longitude and latitude."
            )
        return lon, lat


def _snap_windows(
    grid: DatasetReader, lon: float, lat: float, distance_m: float
) -> list[Window]:
    """Bound a geodesic search in raster coordinates on either side of the dateline.

    Args:
        grid: North-up WGS84 flow accumulation raster.
        lon: Requested longitude in degrees.
        lat: Requested latitude in degrees.
        distance_m: Positive search radius in metres.

    Returns:
        Raster windows containing all possible cell centres in the search circle.
    """
    # The minimum WGS84 meridional radius bounds the spherical angle from above.
    angle = min(math.pi, distance_m / (GEODESIC.a * (1 - GEODESIC.es)))
    south, north = max(-90.0, lat - math.degrees(angle)), min(
        90.0, lat + math.degrees(angle)
    )
    if south <= -90 or north >= 90:
        spans = [(-180.0, 180.0)]
    else:
        half = math.degrees(
            math.asin(min(1.0, math.sin(angle) / math.cos(math.radians(lat))))
        )
        west, east = lon - half, lon + half
        spans = [(max(-180.0, west), min(180.0, east))]
        if west < -180:
            spans.append((west + 360, 180.0))
        if east > 180:
            spans.append((-180.0, east - 360))
    windows = []
    for west, east in spans:
        raw = from_bounds(west, south, east, north, grid.transform)
        left, top = max(0, math.floor(raw.col_off)), max(0, math.floor(raw.row_off))
        right = min(grid.width, math.ceil(raw.col_off + raw.width))
        bottom = min(grid.height, math.ceil(raw.row_off + raw.height))
        if left < right and top < bottom:
            windows.append(Window(left, top, right - left, bottom - top))
    return windows


def snap_river_outlet(
    accumulation: DatasetReader, point: tuple[float, float], radius_km: float
) -> RiverOutlet:
    """Find the highest upstream cell count within the requested ellipsoidal radius.

    Args:
        accumulation: Original HydroSHEDS WGS84 accumulation grid.
        point: Selected WGS84 longitude and latitude.
        radius_km: Search radius in kilometres. Zero keeps the containing cell.

    Returns:
        Chosen cell and actual displacement. Ties use shortest distance, then row and column.

    Raises:
        ProcessingError: If there is no valid drainage cell in the requested area.
    """
    lon, lat = point
    radius_m = radius_km * 1000
    if radius_km == 0:
        row, column = accumulation.index(lon, lat)
        windows = (
            [Window(column, row, 1, 1)]
            if 0 <= row < accumulation.height and 0 <= column < accumulation.width
            else []
        )
    else:
        windows = _snap_windows(accumulation, lon, lat, radius_m)
    best = None
    for window in windows:
        for tile in subdivide(window, 256, 256):
            counts = read_native_raster_window(accumulation, tile)
            rr, cc = np.nonzero(~np.ma.getmaskarray(counts))
            rows, columns = rr + int(tile.row_off), cc + int(tile.col_off)
            xs, ys = accumulation.transform * (columns + 0.5, rows + 0.5)
            if not rows.size:
                continue
            _, _, distances = GEODESIC.inv(
                np.full(rows.size, lon, dtype=float),
                np.full(rows.size, lat, dtype=float),
                xs,
                ys,
            )
            inside = (
                distances <= radius_m if radius_km else np.ones(rows.size, dtype=bool)
            )
            if inside.any():
                values = counts.data[rr, cc]
                maximum = int(values[inside].max())
                contenders = np.flatnonzero(inside & (values == maximum))
                i = contenders[np.argmin(distances[contenders])]
                key = (-maximum, float(distances[i]), int(rows[i]), int(columns[i]))
                if best is None or key < best:
                    best = key
    if best is None:
        raise ProcessingError(
            "outlet_no_drainage",
            "No mapped drainage cell is in range. Move the outlet or increase the search distance.",
        )
    count, distance, row, column = best
    return RiverOutlet(
        point, accumulation.xy(row, column), distance, row, column, -count
    )


def upstream_cells(
    directions: DatasetReader, outlet: RiverOutlet
) -> tuple[Window, NDArray[np.bool_]]:
    """Trace and crop every D8 cell draining to the outlet, including the outlet itself.

    Args:
        directions: HydroSHEDS version 1.1 flow directions on the accumulation grid.
        outlet: Snapped cell on that same grid.

    Returns:
        The native-grid window and its exact Boolean catchment mask.

    Raises:
        ProcessingError: If the snapped cell lacks a direction or the grid is invalid.
    """
    from pyflwdir import from_array

    top, left = max(0, outlet.row - 64), max(0, outlet.column - 64)
    bottom, right = min(directions.height, outlet.row + 65), min(
        directions.width, outlet.column + 65
    )
    while True:
        window = Window(left, top, right - left, bottom - top)
        # HydroSHEDS uses 255 for NoData and 0 for real terminal cells. PyFlwDir uses 247 for NoData.
        d8 = read_native_raster_window(directions, window).filled(247)
        row, column = outlet.row - top, outlet.column - left
        if d8[row, column] == 247:
            raise ProcessingError(
                "invalid_routing_grid",
                "The snapped outlet has no mapped drainage direction.",
            )
        if d8.size == 1:
            mask = np.ones((1, 1), dtype=bool)
        else:
            graph = from_array(
                d8,
                ftype="d8",
                transform=directions.window_transform(window),
                latlon=True,
            )
            mask = graph.basins(idxs=[row * d8.shape[1] + column]) != 0
        # A D8 path can enter this window only through one of its eight-neighbour boundary cells.
        height, width = d8.shape
        expanded = (
            max(0, top - height) if mask[0].any() else top,
            max(0, left - width) if mask[:, 0].any() else left,
            min(directions.height, bottom + height) if mask[-1].any() else bottom,
            min(directions.width, right + width) if mask[:, -1].any() else right,
        )
        if expanded == (top, left, bottom, right):
            rows = np.flatnonzero(mask.any(axis=1))
            columns = np.flatnonzero(mask.any(axis=0))
            y0, y1 = int(rows[0]), int(rows[-1]) + 1
            x0, x1 = int(columns[0]), int(columns[-1]) + 1
            return (
                Window(left + x0, top + y0, x1 - x0, y1 - y0),
                mask[y0:y1, x0:x1].copy(),
            )
        top, left, bottom, right = expanded

"""Bounded ellipsoidal intersections of native cells with a job-owned selection.

WGS84 cylindrical equal-area coordinates preserve ellipsoid surface area.
Only boundaries are transformed; raster values stay on their original grid.
Rectilinear EPSG:4326/3857/6933 grids multiply cached row/column area weights
by numerical fractional polygon selection masks. Other grids retain bounded cell geometry.
"""

import math
from typing import Any, Callable
from collections.abc import Iterator

from affine import Affine
import numpy as np
from pyproj import CRS, Transformer
from pyproj.exceptions import ProjError
from rasterio.crs import CRS as RasterCRS
from rasterio.windows import Window, transform as window_transform
import shapely
from shapely.geometry import Polygon, box, shape
from shapely.geometry.base import BaseGeometry

from eolab_app.sampling_box import sampling_box_bounds, tessellate_sampling_box
from eolab_app.raster.bounded_window import (
    prepare_raster_for_wgs84_bounds,
    project_polygons_to_crs,
    project_raster_polygons,
)
from eolab_app.processing.aggregate_models import (
    AggregateArea,
    GroundAreaPlan,
    RasterAggregateLimits,
)
from eolab_app.processing.models import ProcessingError
from eolab_app.processing.area_coverage import FractionalAreaCoverage
from eolab_app.bounded_vector import native_polygon_features, native_bbox_for_grid
from eolab_app.catalog_selection import ResolvedCatalogSelection

# lat_ts=0 makes the x domain exactly +/- pi * WGS84's semimajor axis.
AREA_CRS = "+proj=cea +lat_ts=0 +lon_0=0 +datum=WGS84 +units=m +type=crs"
WGS84 = CRS.from_epsg(4326)
MAXIMUM_X = math.pi * 6_378_137.0
HECTARE_SQUARE_METRES = 10_000.0
WINDOW_TOLERANCE_PIXELS = 0.01
MAX_SUBDIVISIONS = 20


def project_points(points: np.ndarray, transformer: Transformer) -> np.ndarray:
    """Transform positions and reject undefined or wrapped coordinates.

    Args:
        points: N by 2 source coordinates in conventional x/y order.
        transformer: Reusable, non-ballpark coordinate operation.

    Returns:
        Finite N by 2 transformed coordinates.

    Raises:
        ProcessingError: For unsupported/discontinuous projection input.
    """
    try:
        x, y = transformer.transform(points[:, 0], points[:, 1], errcheck=True)
    except ProjError as error:
        raise ProcessingError(
            "unsupported_area_crs",
            "Ground-area boundaries cannot be transformed continuously. Choose a smaller area or a WGS84 raster.",
        ) from error
    result = np.column_stack((x, y))
    if not np.isfinite(result).all():
        raise ProcessingError(
            "unsupported_area_crs",
            "Ground-area boundaries contain undefined projected coordinates.",
        )
    return result


def densified_ring(
    coordinates: Any,
    project: Callable[[np.ndarray], np.ndarray],
    tolerance: float,
    maximum_segment: float,
) -> np.ndarray:
    """Refine straight source edges until transformed chords meet a bounded tolerance.

    Quarter, midpoint and three-quarter probes detect curvature; maximum chord
    length bounds long edges even when their probes happen to be collinear.

    Args:
        coordinates: Closed ring of source-coordinate positions.
        project: Budgeted coordinate transformation.
        tolerance: Maximum tested perpendicular deviation in destination units.
        maximum_segment: Maximum destination chord length.

    Returns:
        Closed, densified ring in destination coordinates.

    Raises:
        ProcessingError: If the required refinement exceeds bounded work/depth.
    """
    points = np.asarray(coordinates, dtype=np.float64)[:, :2]
    for _ in range(MAX_SUBDIVISIONS):
        projected = project(points)
        start, end = points[:-1], points[1:]
        probes = (
            start[:, None, :]
            + (end - start)[:, None, :] * np.array([0.25, 0.5, 0.75])[None, :, None]
        )
        tested = project(probes.reshape(-1, 2)).reshape(-1, 3, 2)
        vector = projected[1:] - projected[:-1]
        length_squared = np.sum(vector**2, axis=1)
        relative = tested - projected[:-1, None, :]
        fraction = np.clip(
            np.sum(relative * vector[:, None, :], axis=2)
            / np.maximum(length_squared[:, None], 1e-30),
            0,
            1,
        )
        deviation = np.linalg.norm(
            relative - fraction[:, :, None] * vector[:, None, :], axis=2
        ).max(axis=1)
        split = (deviation > tolerance) | (length_squared > maximum_segment**2)
        if not split.any():
            return projected
        counts = 1 + split.astype(int)
        offsets = np.concatenate(([0], np.cumsum(counts)))
        refined = np.empty((int(offsets[-1]) + 1, 2))
        refined[offsets[:-1]] = start
        refined[offsets[:-1][split] + 1] = (start[split] + end[split]) / 2
        refined[-1] = points[-1]
        points = refined
    raise ProcessingError(
        "area_geometry_limit",
        "Ground-area edge refinement could not meet its tolerance. Choose a smaller area.",
        413,
    )


def transformed_polygon(
    geometry: BaseGeometry,
    project: Callable[[np.ndarray], np.ndarray],
    tolerance: float,
    maximum_segment: float,
) -> BaseGeometry:
    """Transform polygon rings while preserving holes and multipart boundaries.

    Args:
        geometry: Valid Polygon or MultiPolygon in source coordinates.
        project: Bounded transform callback.
        tolerance: Transformed chord-deviation tolerance.
        maximum_segment: Maximum transformed chord length.

    Returns:
        Valid projected polygonal geometry.

    Raises:
        ProcessingError: For invalid topology after transformation.
    """
    if geometry.geom_type == "MultiPolygon":
        result = shapely.multipolygons(
            [
                transformed_polygon(part, project, tolerance, maximum_segment)
                for part in geometry.geoms
            ]
        )
    else:
        result = Polygon(
            densified_ring(
                geometry.exterior.coords, project, tolerance, maximum_segment
            ),
            [
                densified_ring(ring.coords, project, tolerance, maximum_segment)
                for ring in geometry.interiors
            ],
        )
    if not result.is_valid:
        raise ProcessingError(
            "unsupported_area_crs",
            "Ground-area boundaries become invalid after transformation. Choose a smaller area or filter the source more narrowly.",
        )
    return result


def _project_catalog_area_polygons(
    source_crs: RasterCRS,
    features: Iterator[dict[str, Any]],
    limits: RasterAggregateLimits,
) -> list[BaseGeometry]:
    """Project selected features once for intersection with the calculation's raster tiles.

    Args:
        source_crs: Coordinate system in which the vector edges are straight.
        features: Filtered polygons from the calculation's open catalog selection.
        limits: Chord tolerance and maximum segment length in equal-area metres.

    Returns:
        Equal-area geometries in source feature order.

    Raises:
        ProcessingError: If a polygon cannot form a valid equal-area boundary.
    """
    polygons = []
    for item in features:
        (projected,) = project_polygons_to_crs(
            source_crs,
            AREA_CRS,
            (item,),
            None,
            grid_transform=Affine.identity(),
            initial_edge_points=0,
            maximum_error=limits.area_edge_tolerance_metres,
            maximum_segment=limits.area_max_segment_metres,
            longitude_period=2 * MAXIMUM_X,
        )
        geometry = shape(projected)
        if not geometry.is_valid:
            raise ProcessingError(
                "unsupported_area_crs",
                "Ground-area boundaries become invalid after transformation. Choose a smaller area or filter the source more narrowly.",
            )
        polygons.append(geometry)
    return polygons


def _fractional_coverage(geometry: BaseGeometry) -> FractionalAreaCoverage:
    """Prepare oriented boundary edges for a rectilinear tile's hectare calculation.

    Args:
        geometry: Nonempty union of the selected polygons relevant to the grid.

    Returns:
        Coverage calculator including both exterior boundaries and holes.
    """
    return FractionalAreaCoverage(
        np.asarray(ring.coords)
        for polygon in shapely.get_parts(shapely.orient_polygons(geometry))
        for ring in [polygon.exterior, *polygon.interiors]
    )


class PixelAreaCalculator:
    """Calculate each raster pixel's area inside the selected region, in hectares.

    Reuse coordinate transformations and cached grid coordinates across tiles.
    Raster pixel values are read and evaluated separately by the caller.
    """

    def __init__(
        self,
        dataset: Any,
        area: AggregateArea,
        limits: RasterAggregateLimits,
        *,
        planning: bool = False,
        catalog_pixel_bounds: tuple[float, float, float, float] | None = None,
        intersect_selection: ResolvedCatalogSelection | None = None,
    ) -> None:
        """Prepare a job's geometry and metadata without reading its raster band.

        Args:
            dataset: Authorized, validated native raster.
            area: Immutable box/polygon selection or whole-raster selection.
            limits: Processing-owned geometry and transformation policy.
            planning: Whether this instance describes a grid before execution.
            catalog_pixel_bounds: Unpadded column/row bounds of the prepared catalog polygons.
            intersect_selection: When measuring a polygon selection, include only
                ground shared with this second selection, on the original area's grid.

        Raises:
            ProcessingError: For unsupported CRS/topology or excessive work.
        """
        if area.kind == "samplingBox":
            prepare_raster_for_wgs84_bounds(
                dataset, sampling_box_bounds(area.samplingBox)
            )
        self.transform = dataset.transform
        self.limits = limits
        crs = CRS.from_user_input(dataset.crs)
        if not (
            crs.is_geographic or crs.is_projected
        ) or not crs.geodetic_crs.to_2d().equals(WGS84, ignore_axis_order=True):
            raise ProcessingError(
                "unsupported_area_crs",
                "Ground-area calculations currently require a geographic or projected WGS84 raster. Other datums need an explicit area transformation policy.",
            )
        try:
            self.to_area = Transformer.from_crs(
                crs,
                AREA_CRS,
                always_xy=True,
                allow_ballpark=False,
                only_best=True,
                force_over=True,
            )
            wgs_area = Transformer.from_crs(
                WGS84,
                AREA_CRS,
                always_xy=True,
                allow_ballpark=False,
                only_best=True,
                force_over=True,
            )
            wgs_native = Transformer.from_crs(
                WGS84,
                crs,
                always_xy=True,
                allow_ballpark=False,
                only_best=True,
                force_over=True,
            )
        except ProjError as error:
            raise ProcessingError(
                "unsupported_area_crs",
                "A precise WGS84 ground-area transformation is unavailable for this raster.",
            ) from error
        self.rectilinear = (
            crs.to_epsg() in {4326, 3857, 6933}
            and self.transform.b == self.transform.d == 0
        )
        inverse = ~self.transform

        def pixels(points: np.ndarray) -> np.ndarray:
            """Project selection boundaries into source pixel coordinates.

            Args:
                points: Bounded WGS84 positions.

            Returns:
                Floating column/row positions for conservative window admission.
            """
            native = project_points(points, wgs_native)
            return np.column_stack(
                (
                    inverse.a * native[:, 0] + inverse.b * native[:, 1] + inverse.c,
                    inverse.d * native[:, 0] + inverse.e * native[:, 1] + inverse.f,
                )
            )

        self.geometry = None
        self.rectangle = None
        self.window = Window(0, 0, dataset.width, dataset.height)
        pixel_bounds = catalog_pixel_bounds
        if area.kind == "catalogSelection" and catalog_pixel_bounds is None:
            left = top = math.inf
            right = bottom = -math.inf
            with native_polygon_features(area.resolved, limits=None) as (
                source_crs,
                features,
            ):
                for item in features:
                    for part in project_raster_polygons(
                        dataset,
                        (item,),
                        None,
                        source_crs=source_crs,
                        maximum_output_coordinates=None,
                    ):
                        points = shapely.get_coordinates(shape(part))
                        x, y = inverse * (points[:, 0], points[:, 1])
                        left, right = min(left, x.min()), max(right, x.max())
                        top, bottom = min(top, y.min()), max(bottom, y.max())
            pixel_bounds = (left, top, right, bottom)
        elif area.kind not in {"wholeRaster", "catalogSelection"}:
            box_ring = None
            if area.kind == "samplingBox":

                def project_box_accuracy(
                    positions: tuple[tuple[float, float], ...],
                ) -> tuple[tuple[float, ...], ...]:
                    """Measure geodesic edge error in both native pixels and ground metres.

                    Args:
                        positions: WGS84 vertices selected by adaptive subdivision.

                    Returns:
                        Scaled pixel and equal-area coordinate pairs. A quarter-unit
                        chord error satisfies both existing numerical tolerances.
                    """
                    points = np.asarray(positions)
                    native = pixels(points)
                    equal_area = project_points(points, wgs_area)
                    return tuple(
                        tuple(row)
                        for row in np.column_stack(
                            (
                                native * (0.25 / WINDOW_TOLERANCE_PIXELS),
                                equal_area * (0.25 / limits.area_edge_tolerance_metres),
                            )
                        )
                    )

                box_ring = np.asarray(
                    tessellate_sampling_box(area.samplingBox, project_box_accuracy)
                )
            originals = (
                [Polygon(box_ring)]
                if box_ring is not None
                else (
                    [box(*area.bounds)]
                    if area.kind == "bounds"
                    else [shape(item) for item in area.geometries]
                )
            )
            if not originals or any(
                g.geom_type not in {"Polygon", "MultiPolygon"}
                or g.is_empty
                or not g.is_valid
                for g in originals
            ):
                raise ProcessingError(
                    "invalid_area",
                    "Ground-area selection must contain valid polygons with positive area.",
                )
            if box_ring is not None:
                self.geometry = Polygon(project_points(box_ring, wgs_area))
                native_points = pixels(box_ring)
                pixel_bounds = (*native_points.min(axis=0), *native_points.max(axis=0))
            elif area.kind == "bounds" and self.rectilinear:
                coordinates = np.asarray(originals[0].exterior.coords)
                pixel_points = pixels(coordinates)
                projected = project_points(coordinates, wgs_area)
                self.geometry = box(
                    *np.min(projected, axis=0), *np.max(projected, axis=0)
                )
                pixel_bounds = (*pixel_points.min(axis=0), *pixel_points.max(axis=0))
            else:
                projected = [
                    transformed_polygon(
                        g,
                        lambda p: project_points(p, wgs_area),
                        limits.area_edge_tolerance_metres,
                        limits.area_max_segment_metres,
                    )
                    for g in originals
                ]
                self.geometry = shapely.union_all(projected)
                native_polygons = [
                    transformed_polygon(g, pixels, WINDOW_TOLERANCE_PIXELS, 64)
                    for g in originals
                ]
                pixel_bounds = shapely.total_bounds(native_polygons)
        if pixel_bounds is not None:
            pad = 2 * WINDOW_TOLERANCE_PIXELS
            lower, upper = np.asarray(pixel_bounds).reshape(2, 2)
            start, stop = lower - pad, upper + pad
            if self.rectilinear:
                # Only the accuracy margin may be clipped to the continuous world.
                # A selected cell that actually wraps must still fail validation.
                world = pixels(np.array([[-180.0, -90.0], [180.0, 90.0]]))
                start = np.minimum(lower, np.maximum(start, world.min(axis=0)))
                stop = np.maximum(upper, np.minimum(stop, world.max(axis=0)))
            x0, y0 = max(0, math.floor(start[0])), max(0, math.floor(start[1]))
            x1, y1 = min(dataset.width, math.ceil(stop[0])), min(
                dataset.height, math.ceil(stop[1])
            )
            if x0 >= x1 or y0 >= y1:
                raise ProcessingError(
                    "no_overlap", "The selected area does not overlap this raster."
                )
            self.window = Window(x0, y0, x1 - x0, y1 - y0)
        geometry_cells = (
            0 if self.rectilinear else int(self.window.width * self.window.height)
        )
        self.metadata = GroundAreaPlan(
            edgeToleranceMetres=limits.area_edge_tolerance_metres,
            maximumSegmentMetres=limits.area_max_segment_metres,
            estimatedGeometryCells=geometry_cells,
            strategy="rectilinear" if self.rectilinear else "cell_polygons",
        )
        # Probe the selected grid domain before accepting work. The per-tile
        # transformation repeats this guard as native footprints are measured.
        self._project_native(self._corners(self.window))
        self.catalog_index: shapely.STRtree | None = None
        if area.kind == "catalogSelection" and not planning:

            def read_selection(
                selection: ResolvedCatalogSelection,
            ) -> list[BaseGeometry]:
                """Read and project selected polygons that can intersect this window.

                Args:
                    selection: Authorized vector file, layer and feature predicate.

                Returns:
                    Polygons in the equal-area coordinate system used by both areas.
                """
                bbox = native_bbox_for_grid(
                    selection,
                    dataset.crs,
                    window_transform(self.window, self.transform),
                    (int(self.window.height), int(self.window.width)),
                )
                with native_polygon_features(selection, bbox, limits=None) as (
                    source_crs,
                    features,
                ):
                    return _project_catalog_area_polygons(source_crs, features, limits)

            polygons = read_selection(area.resolved)
            if intersect_selection is not None:
                overlap = shapely.intersection(
                    shapely.union_all(polygons),
                    shapely.union_all(read_selection(intersect_selection)),
                )
                # Shared edges or points have no contributing ground area.
                self.geometry = shapely.union_all(
                    [part for part in shapely.get_parts(overlap) if part.area > 0]
                )
            elif self.rectilinear and len(polygons) > 1:
                self.catalog_index = shapely.STRtree(polygons)
            else:
                self.geometry = shapely.union_all(polygons)
        if self.geometry is not None:
            if not self.geometry.is_valid:
                raise ProcessingError(
                    "area_geometry_limit",
                    "The selected polygons do not form a valid area. Repair the source polygons.",
                    413,
                )
            if not self.geometry.is_empty and self.geometry.equals(
                self.geometry.envelope
            ):
                self.rectangle = self.geometry.bounds
        self.axis_x = self.axis_y = None
        self.coverage = None
        if self.rectilinear:
            # One cached coordinate per row/column, rather than repeated
            # projection for every pixel/tile in the selected raster window.

            columns = np.arange(
                self.window.col_off,
                self.window.col_off + self.window.width + 1,
                dtype=np.float64,
            )
            rows = np.arange(
                self.window.row_off,
                self.window.row_off + self.window.height + 1,
                dtype=np.float64,
            )
            self.axis_x = self._project_native(
                np.column_stack(
                    (
                        self.transform.a * columns + self.transform.c,
                        np.full(
                            columns.shape, self.transform.e * rows[0] + self.transform.f
                        ),
                    )
                )
            )[:, 0]
            self.axis_y = self._project_native(
                np.column_stack(
                    (
                        np.full(
                            rows.shape, self.transform.a * columns[0] + self.transform.c
                        ),
                        self.transform.e * rows + self.transform.f,
                    )
                )
            )[:, 1]
            if (
                self.geometry is not None
                and not self.geometry.is_empty
                and self.rectangle is None
            ):
                self.coverage = _fractional_coverage(self.geometry)

    def _corners(self, window: Window) -> np.ndarray:
        """Construct the closed native footprint of an integral grid window.

        Args:
            window: Native pixel window, including a single cell.

        Returns:
            Five native coordinate pairs, preserving rotated/sheared affine edges.
        """
        x, y, w, h = window.col_off, window.row_off, window.width, window.height
        return np.asarray(
            [
                self.transform * p
                for p in [(x, y), (x + w, y), (x + w, y + h), (x, y + h), (x, y)]
            ]
        )

    def _project_native(self, points: np.ndarray) -> np.ndarray:
        """Transform native boundaries into the canonical equal-area world.

        Args:
            points: Native x/y positions.

        Returns:
            WGS84 ellipsoidal equal-area positions in metres.

        Raises:
            ProcessingError: For footprints wrapping outside the supported world.
        """
        result = project_points(points, self.to_area)
        if np.any(np.abs(result[:, 0]) > MAXIMUM_X + 1e-6):
            raise ProcessingError(
                "unsupported_area_crs",
                "Ground-area measurement requires a continuous grid within longitudes -180 to 180. Select an area away from the wrapped edge or reproject the raster.",
            )
        return result

    def calculate_hectares(self, tile: Window) -> np.ndarray:
        """Calculate hectares inside the selected region for each pixel in a tile.

        Args:
            tile: Window contained in the admitted native area.

        Returns:
            Float64 hectares per cell, independent of values and source NoData.

        Raises:
            ProcessingError: For excessive or unsupported transformed geometry.
        """
        height, width = int(tile.height), int(tile.width)
        if self.geometry is not None and self.geometry.is_empty:
            return np.zeros((height, width), dtype=np.float64)
        if self.rectilinear:
            x, y = int(tile.col_off - self.window.col_off), int(
                tile.row_off - self.window.row_off
            )
            xs = self.axis_x[x : x + width + 1]
            ys = self.axis_y[y : y + height + 1]
            west, east = np.minimum(xs[:-1], xs[1:]), np.maximum(xs[:-1], xs[1:])
            south, north = np.minimum(ys[:-1], ys[1:]), np.maximum(ys[:-1], ys[1:])
            rectangle, coverage = self.rectangle, self.coverage
            if self.catalog_index is not None:
                footprint = box(west.min(), south.min(), east.max(), north.max())
                indices = self.catalog_index.query(footprint, predicate="intersects")
                if not indices.size:
                    return np.zeros((height, width), dtype=np.float64)
                local = shapely.union_all(self.catalog_index.geometries[indices])
                if local.equals(local.envelope):
                    rectangle = local.bounds
                else:
                    coverage = _fractional_coverage(local)
            if coverage is None:
                if rectangle is not None:
                    west = np.maximum(west, rectangle[0])
                    east = np.minimum(east, rectangle[2])
                    south = np.maximum(south, rectangle[1])
                    north = np.minimum(north, rectangle[3])
                return (
                    np.maximum(north - south, 0)[:, None]
                    * np.maximum(east - west, 0)[None, :]
                    / HECTARE_SQUARE_METRES
                )
            cell_hectares = (
                (north - south)[:, None]
                * (east - west)[None, :]
                / HECTARE_SQUARE_METRES
            )
            return coverage.calculate_cell_coverage(xs, ys) * cell_hectares
        areas = np.zeros((height, width), dtype=np.float64)
        for row in range(height):
            for column in range(width):
                corners = self._corners(
                    Window(tile.col_off + column, tile.row_off + row, 1, 1)
                )
                ring = densified_ring(
                    corners,
                    self._project_native,
                    self.limits.area_edge_tolerance_metres,
                    self.limits.area_max_segment_metres,
                )
                polygon = Polygon(ring)
                if not polygon.is_valid:
                    raise ProcessingError(
                        "unsupported_area_crs",
                        "A native pixel has a discontinuous ground-area footprint. Choose a smaller area.",
                    )
                if self.geometry is not None:
                    polygon = polygon.intersection(self.geometry)
                areas[row, column] = polygon.area / HECTARE_SQUARE_METRES
        return areas

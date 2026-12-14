"""Bounded X-reference pairing and two-dimensional raster statistics."""

from eolab_app.bounded_vector import pixels_inside_area, selection_summary
import math
from typing import Literal

import numpy
import rasterio
from numpy.typing import NDArray
from pydantic import PrivateAttr
from rasterio.transform import array_bounds, xy
from rasterio.warp import transform
from rasterio.windows import Window, transform as window_transform
from eolab_app.sampling_box import Wgs84SamplingBox, sampling_box_bounds
from eolab_app.sampling_area import (
    CatalogSelectionSamplingArea,
    PolygonInputSamplingArea,
)
from eolab_app.raster.geographic_bounds import (
    normalize_wgs84_bounds,
    transform_bounds_to_wgs84,
)

from eolab_app.raster.bounded_window import (
    BOUNDED_SOURCE_WINDOW_PADDING_PIXELS,
    BOUNDED_WGS84_DENSIFY_POINTS,
    NoRasterBoundsOverlapError,
    get_longitude_wrap_width,
    selected_raster_area_for_wgs84_bounds,
    selected_raster_area_for_sampling_box,
)
from eolab_app.raster.models import (
    CanonicalWgs84Bounds,
    PairedHistogramWindow,
    RASTER_PAIRED_STATISTICS_BIN_COUNT,
    RasterPairedHistogram,
    RasterPairedStatistics,
    Wgs84Bounds,
)
from eolab_app.raster.read_cancellation import (
    RasterReadCancellationCheck,
    require_active_raster_read,
)
from eolab_app.raster.sample_grid import (
    SAMPLE_GRID_MAX_TRANSFORMED_POSITIONS,
    SourcePosition,
    overview_sample_grid_policy_parameters,
    plan_sample_grid_for_source_positions,
    plan_source_window_sample_grid,
    read_planned_sample_grid,
    read_planned_sample_grid_from_overview,
    sample_grid_policy_parameters,
)
from eolab_app.raster.reader import RasterData, RasterDataset, open_raster_data
from eolab_app.raster.source_contract import (
    BOUNDED_RASTER_MAX_NATIVE_BLOCK_DECODED_BYTES,
    require_raster_analysis_georeferencing,
    require_signed_raster_dependencies,
)
from eolab_app.raster.statistics import (
    NoValidRasterSamplesError,
    build_raster_histogram_edges,
    selected_raster_area_for_catalog_selection,
    selected_raster_area_for_polygon_input,
    RASTER_STATISTICS_MAX_TRANSFORMED_COORDINATES,
    RASTER_STATISTICS_SELECTION_ALL_TOUCHED,
)

RASTER_PAIRED_STATISTICS_ALGORITHM = "x-reference-nearest-paired-v6"


def raster_paired_statistics_policy_parameters() -> tuple[int, ...]:
    """Return every fixed resource and histogram input in cache identity.

    Returns:
        Histogram, grid, overview, transformation, native-block, and
        decoded-work limits.
    """
    return (
        RASTER_PAIRED_STATISTICS_BIN_COUNT,
        BOUNDED_WGS84_DENSIFY_POINTS,
        BOUNDED_SOURCE_WINDOW_PADDING_PIXELS,
        *sample_grid_policy_parameters(),
        *overview_sample_grid_policy_parameters(),
        BOUNDED_RASTER_MAX_NATIVE_BLOCK_DECODED_BYTES,
    )


def _source_window_for_positions(
    cell_positions: tuple[tuple[SourcePosition, ...], ...],
) -> Window | None:
    """Return the smallest integral window containing explicit positions.

    Args:
        cell_positions: Row-major source positions with empty tuples for cells
            outside the source.

    Returns:
        Minimal positive source-pixel window, or ``None`` when every cell is
        empty.
    """
    positions = [position for cell in cell_positions for position in cell]
    if not positions:
        return None
    rows = [position[0] for position in positions]
    columns = [position[1] for position in positions]
    row_start = min(rows)
    column_start = min(columns)
    return Window(
        column_start,
        row_start,
        max(columns) - column_start + 1,
        max(rows) - row_start + 1,
    )


def _dataset_wgs84_bounds(
    dataset: RasterDataset,
) -> CanonicalWgs84Bounds:
    """Return one finite non-wrapping WGS 84 source envelope.

    Args:
        dataset: Open georeferenced raster source.

    Returns:
        Canonical WGS 84 source bounds preserving full-world coverage. Regional
        date-line crossings use a conservative full-longitude envelope.

    Raises:
        ValueError: If transformation produces an empty or non-finite envelope.
        rasterio.errors.RasterioError: If CRS transformation fails.
    """
    source_bounds = array_bounds(
        dataset.height,
        dataset.width,
        dataset.transform,
    )
    return normalize_wgs84_bounds(
        transform_bounds_to_wgs84(
            dataset.crs,
            source_bounds,
            densify_points=BOUNDED_WGS84_DENSIFY_POINTS,
        )
    )


def _intersect_bounds(
    *bounds_values: CanonicalWgs84Bounds,
) -> CanonicalWgs84Bounds:
    """Intersect canonical rectangles without antimeridian wrapping.

    Args:
        *bounds_values: Two or more ordered WGS 84 rectangles.

    Returns:
        Strict geographic intersection.

    Raises:
        NoRasterBoundsOverlapError: If the rectangles do not overlap.
    """
    intersection = (
        max(bounds[0] for bounds in bounds_values),
        max(bounds[1] for bounds in bounds_values),
        min(bounds[2] for bounds in bounds_values),
        min(bounds[3] for bounds in bounds_values),
    )
    if not (
        intersection[0] < intersection[2]
        and intersection[1] < intersection[3]
    ):
        raise NoRasterBoundsOverlapError
    return intersection


def _aligned_y_positions(
    x_dataset: RasterDataset,
    y_dataset: RasterDataset,
    x_positions: tuple[tuple[SourcePosition, ...], ...],
    selected_bounds: CanonicalWgs84Bounds,
) -> tuple[tuple[SourcePosition, ...], ...]:
    """Map X-cell centers to nearest Y cells under a bounded point count.

    X owns the sample grid. Every valid X cell contributes at most one Y
    source position, and cells outside the exact geographic intersection are
    represented as empty cells rather than being clamped to a raster edge.

    Args:
        x_dataset: Open X reference source.
        y_dataset: Open Y source aligned to X.
        x_positions: Admitted row-major X grid positions.
        selected_bounds: Exact WGS 84 overlap or selected intersection.

    Returns:
        Row-major Y source positions matching the X grid shape.

    Raises:
        ValueError: If transforms are non-invertible or non-finite.
        rasterio.errors.RasterioError: If CRS transformation fails.
    """
    flattened_x = [cell[0] for cell in x_positions if cell]
    if len(flattened_x) > SAMPLE_GRID_MAX_TRANSFORMED_POSITIONS:
        raise ValueError("Paired raster grid exceeds its transformed-point limit")
    rows = [position[0] for position in flattened_x]
    columns = [position[1] for position in flattened_x]
    x_coordinates, y_coordinates = xy(
        x_dataset.transform,
        rows,
        columns,
        offset="center",
    )
    longitudes, latitudes = transform(
        x_dataset.crs,
        "EPSG:4326",
        list(x_coordinates),
        list(y_coordinates),
    )
    if get_longitude_wrap_width(x_dataset) is not None:
        west = selected_bounds[0]
        longitudes = [west + (longitude - west) % 360 for longitude in longitudes]
        target_x, target_y = transform(
            "EPSG:4326",
            y_dataset.crs,
            longitudes,
            latitudes,
        )
    else:
        target_x, target_y = transform(
            x_dataset.crs,
            y_dataset.crs,
            list(x_coordinates),
            list(y_coordinates),
        )

    west, south, east, north = selected_bounds
    aligned: list[tuple[SourcePosition, ...]] = []
    transformed_index = 0
    for cell in x_positions:
        if not cell:
            aligned.append(())
            continue
        longitude = float(longitudes[transformed_index])
        latitude = float(latitudes[transformed_index])
        target_coordinate = (
            float(target_x[transformed_index]),
            float(target_y[transformed_index]),
        )
        transformed_index += 1
        if not all(
            math.isfinite(value)
            for value in (longitude, latitude, *target_coordinate)
        ):
            raise ValueError("Paired raster position transformation is non-finite")
        if not (
            west <= longitude <= east and south <= latitude <= north
        ):
            aligned.append(())
            continue
        row, column = y_dataset.index(*target_coordinate)
        aligned.append(
            ((row, column),)
            if 0 <= row < y_dataset.height and 0 <= column < y_dataset.width
            else ()
        )
    return tuple(aligned)


def _count_paired_histogram(
    x_values: NDArray[numpy.float64],
    y_values: NDArray[numpy.float64],
    x_limits: tuple[float, float],
    y_limits: tuple[float, float],
) -> RasterPairedHistogram:
    """Count aligned observations that fall within both inclusive intervals.

    Args:
        x_values: Valid reference raster values.
        y_values: Corresponding aligned values in the same order.
        x_limits: Full extrema or requested horizontal limits.
        y_limits: Full extrema or requested vertical limits.

    Returns:
        Rows in increasing Y order and both marginal distributions.
    """
    counts_xy, x_edges, y_edges = numpy.histogram2d(
        x_values,
        y_values,
        bins=(
            build_raster_histogram_edges(*x_limits, RASTER_PAIRED_STATISTICS_BIN_COUNT),
            build_raster_histogram_edges(*y_limits, RASTER_PAIRED_STATISTICS_BIN_COUNT),
        ),
    )
    counts = counts_xy.astype(numpy.int64).T
    return RasterPairedHistogram(
        xEdges=x_edges.tolist(),
        yEdges=y_edges.tolist(),
        counts=counts.tolist(),
        xMarginalCounts=counts.sum(axis=0).tolist(),
        yMarginalCounts=counts.sum(axis=1).tolist(),
    )


class PairedRasterSample(RasterPairedStatistics):
    """Keep aligned values for recounts in the bounded cache, outside the response."""

    _x_values: bytes = PrivateAttr()
    _y_values: bytes = PrivateAttr()

    def with_histogram_window(
        self, limits: PairedHistogramWindow
    ) -> RasterPairedStatistics:
        """Return a windowed histogram alongside the unchanged full distribution.

        Args:
            limits: Requested X and Y ranges for this authorized sample.

        Returns:
            A separate response, including zero counts for an empty selection.

        Raises:
            ValueError: If the limits cannot produce distinct edges within the overview.
        """
        for bounds, edges in (
            (limits.x, self.histogram.x_edges),
            (limits.y, self.histogram.y_edges),
        ):
            if bounds[0] < edges[0] or bounds[1] > edges[-1]:
                raise ValueError("Choose limits within the full histogram range.")
        window = _count_paired_histogram(
            numpy.frombuffer(self._x_values, dtype=numpy.float64),
            numpy.frombuffer(self._y_values, dtype=numpy.float64),
            limits.x,
            limits.y,
        )
        if (window.x_edges[0], window.x_edges[-1]) != limits.x or (
            window.y_edges[0],
            window.y_edges[-1],
        ) != limits.y:
            raise ValueError(
                "Choose a wider range to fit 32 distinct bins on each axis."
            )
        return self.model_copy(update={"window_histogram": window})


def read_raster_paired_statistics(
    x_source: RasterData,
    y_source: RasterData,
    selected_bounds: CanonicalWgs84Bounds | None,
    cancellation_requested: RasterReadCancellationCheck | None = None,
    catalog_selection: CatalogSelectionSamplingArea | None = None,
    sampling_box: Wgs84SamplingBox | None = None,
    polygon_input: PolygonInputSamplingArea | None = None,
) -> PairedRasterSample:
    """Read bounded paired values on X and align Y with nearest neighbor.

    The X raster is asymmetric by design: its geographic overlap window owns
    the reference grid and sampling density. Swapping X and Y can therefore
    change sampled positions and counts when source grids differ. Each source
    without an embedded validity mask prefers one bounded internal-overview
    read. Masked sources read the native blocks recorded in their sample plan.
    The histogram receives at most 127 by 127 paired cells.

    Args:
        x_source: Authorized file or observation supplying the reference grid.
        y_source: Authorized file or observation to align with the reference grid.
        selected_bounds: Optional canonical WGS 84 sampling rectangle.
        catalog_selection: Optional immutable polygon selection; exclusive of bounds.
        sampling_box: Optional geodesic box, exclusive of bounds and vector selections.
        polygon_input: Optional authorized WGS84 polygons, exclusive of other areas.
        cancellation_requested: Optional thread-safe check that returns true when the read is cancelled.

    Returns:
        Bounded 32-by-32 paired histogram, marginals, ranges, and provenance.

    Raises:
        NoRasterBoundsOverlapError: If sources or selected bounds do not overlap.
        NoValidRasterSamplesError: If no cell is valid in both rasters.
        RasterReadCancelled: If every coalesced request waiter disconnects.
        OSError: If a source cannot be read.
        rasterio.errors.RasterioError: If GDAL cannot open, transform, or read.
        ValueError: If source, grid, transform, or work limits are invalid.
    """

    require_active_raster_read(cancellation_requested)
    with (
        open_raster_data(x_source) as x_dataset,
        open_raster_data(y_source) as y_dataset,
    ):
        for dataset, source in (
            (x_dataset, x_source),
            (y_dataset, y_source),
        ):
            require_signed_raster_dependencies(dataset, source)
            require_raster_analysis_georeferencing(dataset)
        overlap_inputs = (
            _dataset_wgs84_bounds(x_dataset),
            _dataset_wgs84_bounds(y_dataset),
        )
        if catalog_selection is not None:
            overlap_inputs = (
                *overlap_inputs,
                selection_summary(catalog_selection.resolved, cancellation_requested)[
                    "bbox"
                ],
            )
        elif polygon_input is not None:
            overlap_inputs = (*overlap_inputs, polygon_input.polygons.bounds())
        if selected_bounds is not None:
            overlap_inputs = (*overlap_inputs, selected_bounds)
        elif sampling_box is not None:
            overlap_inputs = (*overlap_inputs, sampling_box_bounds(sampling_box))
        overlap_bounds = _intersect_bounds(*overlap_inputs)
        x_area = selected_raster_area_for_wgs84_bounds(
            x_dataset,
            overlap_bounds,
            maximum_output_coordinates=RASTER_STATISTICS_MAX_TRANSFORMED_COORDINATES,
        )
        scope: Literal[
            "wholeOverlap",
            "selectedArea",
            "catalogSelection",
            "samplingBox",
            "polygonArea",
        ] = (
            "selectedArea" if selected_bounds is not None else "wholeOverlap"
        )
        polygon_area = None
        if catalog_selection is not None:
            scope = catalog_selection.kind
            polygon_area = selected_raster_area_for_catalog_selection(
                x_dataset, catalog_selection, cancellation_requested
            )
        elif polygon_input is not None:
            scope = polygon_input.kind
            polygon_area = selected_raster_area_for_polygon_input(
                x_dataset, polygon_input
            )
        elif sampling_box is not None:
            scope = "samplingBox"
            polygon_area = selected_raster_area_for_sampling_box(
                x_dataset,
                sampling_box,
                RASTER_STATISTICS_MAX_TRANSFORMED_COORDINATES,
            )
        x_window = x_area.source_window
        x_plan = plan_source_window_sample_grid(x_dataset, x_window)
        y_positions = _aligned_y_positions(
            x_dataset,
            y_dataset,
            x_plan.cell_positions,
            overlap_bounds,
        )
        y_plan = plan_sample_grid_for_source_positions(
            y_dataset,
            x_plan.width,
            x_plan.height,
            y_positions,
        )
        y_window = _source_window_for_positions(y_plan.cell_positions)
        x_sample = read_planned_sample_grid_from_overview(
            x_dataset,
            x_window,
            x_plan,
            cancellation_requested,
        )
        if x_sample is None:
            x_sample = read_planned_sample_grid(
                x_dataset,
                x_plan,
                cancellation_requested,
            )
        y_sample = (
            read_planned_sample_grid_from_overview(
                y_dataset,
                y_window,
                y_plan,
                cancellation_requested,
            )
            if y_window is not None
            else None
        )
        if y_sample is None:
            y_sample = read_planned_sample_grid(
                y_dataset,
                y_plan,
                cancellation_requested,
            )
        if polygon_area is not None:
            sample_transform = window_transform(x_window, x_dataset.transform) * rasterio.Affine.scale(
                x_window.width / x_plan.width, x_window.height / x_plan.height,
            )
            samples_outside_selected_polygons = ~pixels_inside_area(
                polygon_area.projected_geometries,
                out_shape=x_sample.shape,
                transform=sample_transform,
                all_touched=RASTER_STATISTICS_SELECTION_ALL_TOUCHED,
            )
            x_sample = numpy.ma.array(
                numpy.ma.getdata(x_sample),
                mask=numpy.logical_or(
                    numpy.ma.getmaskarray(x_sample), samples_outside_selected_polygons
                ),
            )
        require_active_raster_read(cancellation_requested)

    invalid_pair_mask = numpy.logical_or(
        numpy.ma.getmaskarray(x_sample),
        numpy.ma.getmaskarray(y_sample),
    )
    x_values = numpy.asarray(
        numpy.ma.array(numpy.ma.getdata(x_sample), mask=invalid_pair_mask).compressed(),
        dtype=numpy.float64,
    )
    y_values = numpy.asarray(
        numpy.ma.array(numpy.ma.getdata(y_sample), mask=invalid_pair_mask).compressed(),
        dtype=numpy.float64,
    )
    if x_values.size == 0:
        raise NoValidRasterSamplesError

    x_minimum = float(numpy.min(x_values))
    x_maximum = float(numpy.max(x_values))
    y_minimum = float(numpy.min(y_values))
    y_maximum = float(numpy.max(y_values))
    source_width = int(x_window.width)
    source_height = int(x_window.height)
    is_exact = (
        x_plan.width == source_width and x_plan.height == source_height
    )
    selected_bounds_model = (
        Wgs84Bounds(
            west=selected_bounds[0],
            south=selected_bounds[1],
            east=selected_bounds[2],
            north=selected_bounds[3],
        )
        if selected_bounds is not None
        else None
    )
    sample = PairedRasterSample(
        scope=scope,
        catalogSelection=(
            catalog_selection.resolved.selection if catalog_selection else None
        ),
        polygonArea=polygon_input.reference if polygon_input is not None else None,
        selectedBounds=selected_bounds_model,
        samplingBox=sampling_box,
        sourceWidth=source_width,
        sourceHeight=source_height,
        sourcePixelCount=source_width * source_height,
        sampleWidth=x_plan.width,
        sampleHeight=x_plan.height,
        sampledCellCount=x_plan.width * x_plan.height,
        pairedSampleCount=int(x_values.size),
        samplingMethod="exactReferenceGrid" if is_exact else "sampleGrid",
        approximate=not is_exact,
        xMinimum=x_minimum,
        xMaximum=x_maximum,
        yMinimum=y_minimum,
        yMaximum=y_maximum,
        histogram=_count_paired_histogram(
            x_values, y_values, (x_minimum, x_maximum), (y_minimum, y_maximum)
        ),
    )
    sample._x_values = x_values.tobytes()
    sample._y_values = y_values.tobytes()
    return sample

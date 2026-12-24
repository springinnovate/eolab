"""Exercise raster histogram counts across integer ranges and float64 limits."""

import base64
import gzip
from pathlib import Path

import numpy
import pytest
from rasterio.transform import from_origin

from eolab_app.raster.models import PairedHistogramWindow
from eolab_app.raster.paired_statistics import read_raster_paired_statistics
from eolab_app.raster.statistics import SpatialPatternRequest, read_raster_statistics
from eolab_app.sampling_area import WholeRasterSamplingArea
from raster_fixture_support import write_source

FLOAT64_MAXIMUM = float(numpy.finfo(numpy.float64).max)
SAMPLE_VALUES = [
    pytest.param((1.0, numpy.nextafter(1.0, 2.0)), id="adjacent-positive"),
    pytest.param((-1.0, numpy.nextafter(-1.0, 0.0)), id="adjacent-negative"),
    pytest.param((0.0, numpy.nextafter(0.0, 1.0)), id="adjacent-subnormal"),
    pytest.param(
        (numpy.nextafter(FLOAT64_MAXIMUM, 0.0), FLOAT64_MAXIMUM),
        id="adjacent-maximum",
    ),
    pytest.param(
        (-FLOAT64_MAXIMUM, numpy.nextafter(-FLOAT64_MAXIMUM, 0.0)),
        id="adjacent-minimum",
    ),
    pytest.param((FLOAT64_MAXIMUM,), id="constant-maximum"),
    pytest.param((-FLOAT64_MAXIMUM,), id="constant-minimum"),
    pytest.param((0.0,), id="constant-zero"),
    pytest.param((1.0,), id="constant-positive"),
    pytest.param((-1.0,), id="constant-negative"),
    pytest.param((-FLOAT64_MAXIMUM, 0.0, FLOAT64_MAXIMUM), id="full-finite-span"),
    pytest.param((1.0, 2.0, 3.0), id="ordinary"),
]


def test_paired_window_recounts_inside_one_bin_and_keeps_the_pairing(
    tmp_path: Path,
) -> None:
    """Distinguish closely spaced pairs and reject ranges that cannot form a grid.

    Args:
        tmp_path: Directory for two aligned raster fixtures.
    """
    x_source = write_source(tmp_path / "x.tif", numpy.array([[0.0, 1, 2, 3, 1000]]))
    y_source = write_source(tmp_path / "y.tif", numpy.array([[0.0, 3, 1, 2, 1000]]))
    sample = read_raster_paired_statistics(x_source, y_source, None)
    assert sample.histogram.counts[0][0] == 4
    result = sample.with_histogram_window(PairedHistogramWindow(x=(1, 2), y=(1, 3)))
    histogram = result.window_histogram
    assert histogram.counts[31][0] == histogram.counts[0][31] == 1
    assert sum(histogram.x_marginal_counts) == sum(histogram.y_marginal_counts) == 2
    empty = sample.with_histogram_window(PairedHistogramWindow(x=(1, 2), y=(1.5, 2.5)))
    assert sum(empty.window_histogram.x_marginal_counts) == 0
    assert result.model_dump(by_alias=True).keys() == sample.model_dump(
        by_alias=True
    ).keys() | {"windowHistogram"}
    with pytest.raises(ValueError, match="minimum"):
        PairedHistogramWindow(x=(1, 1), y=(1, 3))
    with pytest.raises(ValueError, match="full histogram"):
        sample.with_histogram_window(PairedHistogramWindow(x=(-1, 2), y=(1, 3)))
    with pytest.raises(ValueError, match="wider"):
        sample.with_histogram_window(
            PairedHistogramWindow(x=(1, numpy.nextafter(1.0, 2.0)), y=(1, 3))
        )


@pytest.mark.parametrize("values", SAMPLE_VALUES)
def test_single_histogram_keeps_fixed_bins_and_exact_extrema(
    tmp_path: Path, values: tuple[float, ...]
) -> None:
    """Return all finite samples through the real reader and response contract.

    Args:
        tmp_path: Temporary directory for the float64 GeoTIFF source.
        values: Finite samples spanning ordinary or difficult float64 ranges.
    """
    source = write_source(
        tmp_path / "single.tif",
        numpy.array([values], dtype=numpy.float64),
        transform=from_origin(0, 1, 1, 1),
    )

    result = read_raster_statistics(source, WholeRasterSamplingArea())

    assert result.sample_minimum == min(values)
    assert result.sample_maximum == max(values)
    assert result.valid_sample_count == sum(result.histogram.counts) == len(values)
    assert len(result.histogram.counts) == 64
    edges = numpy.array(result.histogram.edges)
    assert len(edges) == 65
    assert numpy.isfinite(edges).all()
    assert numpy.all(edges[1:] > edges[:-1])
    assert edges[0] <= min(values) <= max(values) <= edges[-1]
    if len(values) == 1 and abs(values[0]) < FLOAT64_MAXIMUM:
        assert numpy.array_equal(
            edges,
            numpy.linspace(
                result.suggested_range.minimum, result.suggested_range.maximum, 65
            ),
        )
    expected_percentiles = numpy.percentile(values, (5, 50, 95))
    assert (
        result.percentiles.p05,
        result.percentiles.p50,
        result.percentiles.p95,
    ) == tuple(expected_percentiles)


@pytest.mark.parametrize(
    ("values", "expected_counts", "width"),
    [
        pytest.param(
            (0,) * 60 + (1,) * 170 + (2,) * 340 + (3,) * 240 + (4,) * 130 + (5,) * 60,
            [60, 170, 340, 240, 130, 60],
            1,
            id="flooded-days",
        ),
        pytest.param((-3, -1, -1, 0), [1, 0, 2, 1], 1, id="missing-negative"),
        pytest.param((7, 7), [2], 1, id="constant"),
        pytest.param(
            (-32, -31, 30, 31, 32), [2, *([0] * 30), 2, 1], 2, id="short-last-group"
        ),
    ],
)
def test_integer_histogram_counts_whole_values(
    tmp_path: Path, values: tuple[int, ...], expected_counts: list[int], width: int
) -> None:
    """Count each source integer once and retain the original sample on zoom.

    Args:
        tmp_path: Directory for the signed-integer GeoTIFF.
        values: Stored day counts, including repeats and gaps.
        expected_counts: Exact populations of the adjacent whole-number bins.
        width: Number of integers in a full bin.
    """
    pixels = numpy.array(values, dtype=numpy.int16).reshape(-1, min(40, len(values)))
    source = write_source(tmp_path / "days.tif", pixels)
    result = read_raster_statistics(source, WholeRasterSamplingArea())
    assert result.sampling_method == "exactSourceWindow"
    assert result.histogram.counts == expected_counts
    assert result.histogram.integer_bin_width == width
    assert result.histogram.edges == [
        *(value - 0.5 for value in range(min(values), max(values) + 1, width)),
        max(values) + 0.5,
    ]
    assert result.sample_mean == pytest.approx(numpy.mean(values))
    value = values[len(values) // 2]
    zoomed = result.with_histogram_window((value, value))
    assert zoomed.window_histogram.counts == [values.count(value)]
    assert zoomed.window_histogram.edges == [value - 0.5, value + 0.5]
    assert zoomed.valid_sample_count == len(values)
    located = read_raster_statistics(
        source, WholeRasterSamplingArea(), spatial_pattern=SpatialPatternRequest()
    )
    pattern = located.spatial_pattern
    codes = base64.b64decode(pattern.data)
    if pattern.encoding == "gzip":
        codes = gzip.decompress(codes)
    assert list(codes) == [1 + (value - min(values)) // width for value in values]


@pytest.mark.parametrize("values", SAMPLE_VALUES)
def test_paired_histogram_keeps_fixed_bins_and_exact_extrema(
    tmp_path: Path, values: tuple[float, ...]
) -> None:
    """Keep paired counts and marginals coherent for finite float64 samples.

    Args:
        tmp_path: Temporary directory for the two float64 GeoTIFF sources.
        values: Finite samples spanning ordinary or difficult float64 ranges.
    """
    # Paired center sampling uses odd dimensions; retain both adjacent values.
    sample_values = (*values, values[0]) if len(values) == 2 else values
    x_source = write_source(
        tmp_path / "x.tif",
        numpy.array([sample_values], dtype=numpy.float64),
        transform=from_origin(0, 1, 1, 1),
    )
    y_source = write_source(
        tmp_path / "y.tif",
        -numpy.array([sample_values], dtype=numpy.float64),
        transform=from_origin(0, 1, 1, 1),
    )

    result = read_raster_paired_statistics(x_source, y_source, None)

    assert result.x_minimum == min(values)
    assert result.x_maximum == max(values)
    assert result.y_minimum == -max(values)
    assert result.y_maximum == -min(values)
    counts = numpy.array(result.histogram.counts)
    assert counts.shape == (32, 32)
    assert result.paired_sample_count == int(counts.sum()) == len(sample_values)
    assert counts.sum(axis=0).tolist() == result.histogram.x_marginal_counts
    assert counts.sum(axis=1).tolist() == result.histogram.y_marginal_counts
    for edge_values, minimum, maximum in (
        (result.histogram.x_edges, min(values), max(values)),
        (result.histogram.y_edges, -max(values), -min(values)),
    ):
        edges = numpy.array(edge_values)
        assert len(edges) == 33
        assert numpy.isfinite(edges).all()
        assert numpy.all(edges[1:] > edges[:-1])
        assert edges[0] <= minimum <= maximum <= edges[-1]
    if len(values) == 3:
        assert counts[31, 0] == 1
        assert counts[0, 31] == 1

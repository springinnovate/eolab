"""Check raster calculator values, source alignment, and output masks with real TIFFs."""

import asyncio
from collections import Counter, defaultdict
from collections.abc import Callable
import json
import math
from pathlib import Path
import statistics
from unittest.mock import Mock, patch

from affine import Affine
import fiona
import numpy as np
from numpy.typing import NDArray
from osgeo import gdal
from pyproj import CRS as ProjCRS, Transformer
import pytest
import rasterio
import tifffile
from rasterio.crs import CRS
from rasterio.features import geometry_mask
from rasterio.transform import from_bounds, from_origin
from rasterio.warp import transform_bounds
from rasterio.windows import Window
from shapely import contains_xy
from shapely.geometry import MultiPolygon, Point, Polygon, box, mapping

from eolab_app.catalog.geotiff import build_stac_item
from eolab_app.processing import raster_output
from eolab_app.processing.aggregate_models import RasterAggregateLimits
from eolab_app.processing.models import ProcessingError
from eolab_app.processing.operation_context import OperationContext
from eolab_app.processing.raster_calculator import (
    RasterCalculatorSources,
    calculate_raster,
    calculator_raster_sources,
    plan_calculator_grid,
    project_calculator_area,
    resolve_calculator_sources,
)
from eolab_app.processing.raster_calculator_models import (
    CustomRasterGrid,
    MatchRasterGrid,
    QueuedRasterCalculator,
    RasterCalculatorRequest,
    RasterFormulaInput,
    RasterFormulaLayer,
)
from eolab_app.processing.raster_expression import (
    compile_pixel_expression,
    evaluate_pixel_expression,
)
from eolab_app.raster import source_contract
from eolab_app.raster.models import AuthorizedRaster, Wgs84Bounds
from eolab_app.raster.source_models import TemporalRasterSelection
from eolab_app.raster.paired_statistics import read_raster_paired_statistics
from eolab_app.raster.pixel import read_raster_pixel
from eolab_app.raster.source_access import describe_raster_data
from catalog_selection_support import write_selection
from raster_fixture_support import write_source
from raster_source_support import SOURCE


def test_pixel_formula_keeps_power_precedence_and_undefined_intermediates() -> None:
    """Evaluate numeric operators against checked independent pixel values."""
    aliases = frozenset({"a", "b"})
    samples = {
        "a": np.array([2.0, -2.0, 0.0, np.nan]),
        "b": np.array([1.0, 3.0, 1.0, 4.0]),
    }
    root = compile_pixel_expression("max(-a^2 + 2^3^2, min(b^2, 10)) / 2", aliases)
    np.testing.assert_array_equal(
        evaluate_pixel_expression(root, samples, {}), [254, 254, 256, np.nan]
    )
    invalid = compile_pixel_expression("(a / (b - b)) ^ 0", aliases)
    assert np.isnan(evaluate_pixel_expression(invalid, samples, {})).all()
    fractional = compile_pixel_expression("min(10, a^0.5)", aliases)
    np.testing.assert_allclose(
        evaluate_pixel_expression(fractional, samples, {}), [2**0.5, np.nan, 0, np.nan]
    )


@pytest.mark.parametrize(
    ("formula", "expected"),
    [
        ("a < 25", [1, 1, 0, 0, 0, np.nan]),
        ("a >= 25", [0, 0, 1, 1, 1, np.nan]),
        ("25 > a", [1, 1, 0, 0, 0, np.nan]),
        ("a <= 25", [1, 1, 1, 0, 0, np.nan]),
        ("a < b", [0, 1, np.nan, 0, 1, np.nan]),
        ("(a >= 25) * (a < 100)", [0, 0, 1, 1, 0, np.nan]),
        ("a / b > 0", [np.nan, 1, np.nan, 0, 1, np.nan]),
        ("sum_available((a<=25),(b>=25))", [1, 2, 1, 0, 1, 0]),
        ("sum_available((a>=100),(b>=25))", [0, 1, 0, 0, 2, 0]),
        ("sum_available((a>=25),(b>=25)-(b<=1))", [-1, 1, 1, 0, 2, -1]),
        ("sum_available((a<=25), b / b)", [np.nan, 2, 1, 1, 1, 1]),
    ],
)
def test_pixel_thresholds_produce_numeric_masks(
    formula: str, expected: list[float]
) -> None:
    """Check strict and inclusive cutoffs at neighboring Float64 values.

    Args:
        formula: Raster calculator expression over the input samples.
        expected: Numeric results, including NoData for missing or undefined values.
    """
    samples = {
        "a": np.array(
            [0, np.nextafter(25.0, 0), 25, np.nextafter(25.0, 100), 100, np.nan]
        ),
        "b": np.array([0, 25, np.nan, -1, 101, 1]),
    }
    root = compile_pixel_expression(formula, frozenset(samples))
    np.testing.assert_array_equal(
        evaluate_pixel_expression(root, samples, {}), expected
    )


def test_full_heat_map_batch_counts_only_available_samples() -> None:
    """Fit 48 signed cutoffs in one formula and keep a valid zero distinct from NoData."""
    samples = {
        f"r{i}": np.array([-5.0, -5.0 if i % 2 else np.nan, -6.0, np.nan])
        for i in range(48)
    }
    terms = ",".join(f"({name}>=-5)" for name in samples)
    root = compile_pixel_expression(f"sum_available({terms})", frozenset(samples))
    np.testing.assert_array_equal(
        evaluate_pixel_expression(root, samples, {}), [48, 24, 0, np.nan]
    )


@pytest.mark.parametrize(
    "expression",
    [
        "a + missing",
        "mean(a)",
        "0 <= a < 25",
        "min(a)",
        "max(a, 1, 2)",
        "area_max()",
        "area_max(1)",
        "area_max(a + 1)",
        "area_max(b)",
        "area_max(a, a)",
        "area_min()",
        "area_min(a + 1)",
        "area_min(b)",
        "area_min(a, a)",
        "area_mean()",
        "area_stdev(a + 1)",
        "area_sum(b)",
        "area_count(a, a)",
        "sum_available()",
        "sum_available(a, 1)",
        "sum_available(area_mean(a), a)",
        "sum_available(a, a) + 1",
        "42",
    ],
)
def test_calculator_rejects_names_and_operators_outside_its_grammar(
    expression: str,
) -> None:
    """Require a bound raster and pixel arithmetic at the formula boundary."""
    with pytest.raises(ProcessingError, match="."):
        compile_pixel_expression(expression, frozenset({"a"}))


@pytest.mark.parametrize("reference_method", ["nearest", "bilinear"])
def test_match_grid_warps_shifted_projection_and_keeps_polygon_hole(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    reference_method: str,
) -> None:
    """Read different native grids and publish the masked output on a's lattice.

    Args:
        tmp_path: Directory for the source rasters, polygon and finished GeoTIFF.
        monkeypatch: Records the TIFFs created by the calculator and their write options.
        reference_method: Sampling requested for the already aligned input.
    """
    extent = (0.0025, 0.0025, 0.0425, 0.0425)
    reference_transform = from_origin(0.0025, 0.0425, 0.01, 0.01)
    a = write_source(
        tmp_path / "a.tif",
        np.arange(16, dtype="int16").reshape(4, 4),
        transform=reference_transform,
    )
    covered = transform_bounds("EPSG:4326", "EPSG:3857", *extent[:2], 0.0325, extent[3])
    b = write_source(
        tmp_path / "b.tif",
        np.full((8, 6), 6, dtype="int16"),
        transform=from_bounds(*covered, 6, 8),
        crs="EPSG:3857",
    )
    unused = write_source(tmp_path / "c.tif", np.array([[100]], dtype="int16"))
    area = write_selection(
        tmp_path / "area.gpkg",
        [
            {
                "type": "Polygon",
                "coordinates": [
                    [
                        [0.0025, 0.0025],
                        [0.0425, 0.0025],
                        [0.0425, 0.0425],
                        [0.0025, 0.0425],
                        [0.0025, 0.0025],
                    ],
                    [
                        [0.013, 0.023],
                        [0.022, 0.023],
                        [0.022, 0.032],
                        [0.013, 0.032],
                        [0.013, 0.023],
                    ],
                ],
            }
        ],
    )
    request = RasterCalculatorRequest(
        calculation=RasterFormulaInput(
            layers=tuple(
                RasterFormulaLayer(
                    alias=alias,
                    source=SOURCE,
                    resampling=reference_method if alias == "a" else "nearest",
                )
                for alias in ("a", "b", "c")
            ),
            expression="max(0, b - a)",
            grid=MatchRasterGrid(kind="match", alias="a"),
        ),
        catalogSelection=area.selection,
    )
    queued = QueuedRasterCalculator(request=request, polygonArea=None)
    assert set(calculator_raster_sources(queued)) == {"a", "b"}
    sources = RasterCalculatorSources({"a": a, "b": b, "c": unused}, area)
    plan = plan_calculator_grid(sources, queued)
    raster_writes: list[tuple[str, dict[str, object]]] = []
    open_raster = rasterio.open

    def record_raster_writes(
        path: str | Path, mode: str = "r", **kwargs: object
    ) -> rasterio.io.DatasetReader | rasterio.io.DatasetWriter:
        """Observe data TIFFs created by the normal calculator entry point."""
        if mode == "w" and Path(path).suffix == ".tif":
            raster_writes.append((Path(path).name, kwargs))
        return open_raster(path, mode, **kwargs)

    monkeypatch.setattr(rasterio, "open", record_raster_writes)
    with (
        patch.object(gdal, "Warp", wraps=gdal.Warp) as warp,
        patch.object(
            raster_output, "copy_raster", wraps=raster_output.copy_raster
        ) as encode,
    ):
        result = calculate_raster(sources, plan, tmp_path, RasterAggregateLimits())
    assert warp.call_count == (1 if reference_method == "nearest" else 2)
    assert encode.call_args.kwargs["NUM_THREADS"] == "4"
    assert encode.call_args.kwargs.get("LEVEL") == 1
    assert result.valid_pixels == 11
    with rasterio.open(tmp_path / "result.tif") as output:
        assert output.tags(ns="IMAGE_STRUCTURE")["LAYOUT"] == "COG"
        assert output.crs.to_epsg() == 4326
        assert output.transform == reference_transform
        assert output.dtypes == ("float64",)
        assert np.isnan(output.nodata)
        np.testing.assert_allclose(
            output.read(1),
            [
                [6, 5, 4, np.nan],
                [2, np.nan, 0, np.nan],
                [0, 0, 0, np.nan],
                [0, 0, 0, np.nan],
            ],
            rtol=0,
            atol=0 if reference_method == "nearest" else 1e-12,
        )
    provenance = json.loads((tmp_path / "provenance.json").read_text(encoding="utf-8"))
    assert provenance["sourceBands"]["a"] == {
        "scale": "2.0",
        "offset": "-1.0",
        "unit": "m",
    }
    assert "c" not in provenance["sourceBands"]
    assert provenance["inputs"]["calculation"]["expression"] == "max(0, b - a)"
    assert str(a) not in json.dumps(provenance)
    assert sorted(name for name, _ in raster_writes) == [
        "calculated.tif",
        "polygon-mask.tif",
    ]
    stage_options = dict(raster_writes)["calculated.tif"]
    assert stage_options["compress"] == "ZSTD"
    assert stage_options["zstd_level"] == 1
    assert stage_options["num_threads"] == 2
    assert not list(tmp_path.rglob("*.vrt"))
    assert not list(tmp_path.rglob("polygon-mask.tif"))


def test_map_scale_counts_use_pyramid_values_and_masks_before_projection(
    tmp_path: Path,
) -> None:
    """Compare each zoom with the stored averages and the original nearest samples.

    Args:
        tmp_path: Directory for a geographic pyramid and Web Mercator results.
    """
    values = np.zeros((8, 8), dtype="float32")
    values[::4, ::4] = 40
    source = write_source(
        tmp_path / "elevation.tif", values, transform=from_origin(0, 0.08, 0.01, 0.01)
    )
    mask = np.full(values.shape, 255, dtype="uint8")
    mask[4:, 4:] = 0
    with rasterio.Env(GDAL_TIFF_INTERNAL_MASK=True), rasterio.open(source, "r+") as dst:
        dst.write_mask(mask)
        dst.build_overviews([2, 4], rasterio.enums.Resampling.average)
    sources = RasterCalculatorSources({"a": source}, None)
    # Each 4x4 patch has one 40. Its 2x2 averages are 10, 0, 0, 0 and
    # its 4x4 average is exactly the inclusive cutoff of 2.5.
    for method, factor in [
        ("nearest", 4),
        ("overview", 4),
        ("overview", 2),
        ("overview", 1),
    ]:
        size = 1120 * factor
        request = RasterCalculatorRequest(
            calculation=RasterFormulaInput(
                layers=(
                    RasterFormulaLayer(alias="a", source=SOURCE, resampling=method),
                ),
                expression="a>=2.5",
                grid=CustomRasterGrid(
                    kind="custom", crs="EPSG:3857", pixelSize=(size, size)
                ),
            ),
            selectedBounds=Wgs84Bounds(west=0, south=0, east=0.08, north=0.08),
        )
        plan = plan_calculator_grid(
            sources, QueuedRasterCalculator(request=request, polygonArea=None)
        )
        directory = tmp_path / f"{method}-{factor}"
        directory.mkdir()
        result = calculate_raster(sources, plan, directory, RasterAggregateLimits())
        expected = np.zeros((8 // factor, 8 // factor))
        if method == "overview":
            expected[:: 4 // factor, :: 4 // factor] = 1
        expected[4 // factor :, 4 // factor :] = np.nan
        with rasterio.open(directory / result.filename) as output:
            np.testing.assert_array_equal(output.read(1), expected)


@pytest.mark.parametrize("partial", [False, True])
def test_calculator_reuses_global_map_blocks_on_pan(
    tmp_path: Path, partial: bool
) -> None:
    """Reuse complete and partial counts across pans until a new publication.

    Args:
        tmp_path: Catalog fixture, shared numerical cache and separate output attempts.
        partial: Whether two disjoint inputs provide the first and second blocks.
    """
    values = np.ones((512, 1536), dtype="float32")
    values[:, 512:1024] = np.nan if partial else 2
    values[:, 1024:] = np.nan
    source = write_source(
        tmp_path / "source.tif",
        values,
        np.nan,
        from_origin(0, 128000, 250, 250),
        "EPSG:3857",
    )
    # A small scalar result cache must not evict map tiles during a pan.
    limits = RasterAggregateLimits(
        tile_cache_path=tmp_path / "tiles.sqlite", calculation_cache_capacity=1
    )
    observation = TemporalRasterSelection(
        collectionId="eolab-temporal-datasets",
        itemId="rain",
        variable="precipitation",
        time="2000-02-01T00:00:00Z",
    )
    context = Mock(spec=OperationContext)
    context.rasters = {"a": AuthorizedRaster(source, None, "first")}
    layers = [RasterFormulaLayer(alias="a", source=observation, resampling="nearest")]
    expression = "a>=2"
    if partial:
        # Only the second observation covers the middle block. The first
        # block has a valid zero and the last has no data from either source.
        second = write_source(
            tmp_path / "second.tif",
            np.full((512, 512), 2, dtype="float32"),
            np.nan,
            from_origin(128000, 128000, 250, 250),
            "EPSG:3857",
        )
        context.rasters["b"] = AuthorizedRaster(second, None, "first")
        later = observation.model_copy(
            update={"time": observation.time.replace(hour=1)}
        )
        layers.append(RasterFormulaLayer(alias="b", source=later, resampling="nearest"))
        expression = "sum_available((a>=2),(b<=2))"
    calculation = RasterFormulaInput(
        layers=tuple(layers),
        expression=expression,
        grid=CustomRasterGrid(kind="custom", crs="EPSG:3857", pixelSize=(250, 250)),
    )

    def display(left: int, right: int, attempt: str = "pan") -> NDArray[np.float64]:
        """Calculate map blocks and sample each block's first cell.

        Args:
            left: First visible block.
            right: Exclusive block at the right edge.
            attempt: Separate output directory name for a repeated view.

        Returns:
            One output value per block.

        Raises:
            ProcessingError: The selected blocks have no valid pixels.
        """
        west, south, east, north = transform_bounds(
            3857, 4326, 128000 * left, 0, 128000 * right, 128000
        )
        request = RasterCalculatorRequest(
            calculation=calculation,
            selectedBounds=Wgs84Bounds(west=west, south=south, east=east, north=north),
        )
        sources = asyncio.run(resolve_calculator_sources(context, request))
        plan = plan_calculator_grid(
            sources, QueuedRasterCalculator(request=request, polygonArea=None)
        )
        directory = tmp_path / f"{attempt}-{left}-{right}"
        directory.mkdir()
        result = calculate_raster(sources, plan, directory, limits)
        with rasterio.open(directory / result.filename) as raster:
            return raster.read(1)[0, ::512]

    with patch(
        "eolab_app.processing.raster_calculator.evaluate_pixel_expression",
        wraps=evaluate_pixel_expression,
    ) as evaluate:
        np.testing.assert_array_equal(display(0, 2), [0, 1])
        assert evaluate.call_count == 2
        np.testing.assert_array_equal(display(1, 3), [1, np.nan])
        assert evaluate.call_count == 3
        np.testing.assert_array_equal(display(0, 3), [0, 1, np.nan])
        with pytest.raises(ProcessingError) as empty:
            display(2, 3)
        assert empty.value.code == "no_shared_raster_coverage"
        assert evaluate.call_count == 3

        with rasterio.open(source, "r+") as raster:
            raster.write(np.full(values.shape, 3, dtype=values.dtype), 1)
        context.rasters["a"] = AuthorizedRaster(source, None, "second")
        np.testing.assert_array_equal(display(0, 1, "refreshed"), [1])
        assert evaluate.call_count == 4

        context.rasters["a"] = AuthorizedRaster(source, None)
        for attempt in ("untagged", "repeat"):
            np.testing.assert_array_equal(display(0, 1, attempt), [1])
        assert evaluate.call_count == 6


@pytest.mark.parametrize(
    ("sign", "formula", "typical", "corner"),
    [
        (1, "a/area_max(a) - b/area_max(b)", -8 / -2 - 2 / 6, -4 / -2 - 2 / 6),
        # Of 1,548 output cells, two lie in the hole and one lacks B.
        # B has one valid resampled 6 and otherwise contains 2.
        (1, "a + area_mean(b)", -8 + 2 + 4 / 1545, -4 + 2 + 4 / 1545),
        (
            -1,
            "(a-area_min(a))/(area_max(a)-area_min(a))"
            " - (b-area_min(b))/(area_max(b)-area_min(b))",
            1.0 - 1.0,
            (4 - 2) / (8 - 2) - 1.0,
        ),
    ],
)
def test_area_statistics_use_each_rasters_valid_cells_on_the_output_grid(
    tmp_path: Path, sign: int, formula: str, typical: float, corner: float
) -> None:
    """Check published formulas over a polygon with a hole and two different grids.

    Args:
        tmp_path: Directory for the input rasters, polygon and output.
        sign: Reverse valid values to put the selected minima at the isolated peaks.
        formula: Expression combining cells with a selected-area statistic.
        typical: Expected difference for the uniform shared cells.
        corner: Expected difference for the distinct top-left cell.
    """
    transform = from_origin(0, 3, 0.125, 1)
    a = np.full((3, 516), -8, dtype="int16")
    b = np.full((6, 1032), 2, dtype="int16")
    # The largest A and B samples occur in different tiles where the other is missing.
    a[0, 514] = -2
    b[:2, 1028:1030] = -9999
    a[2, 0] = -9999
    b[4:, :2] = [[2, 6], [6, 10]]  # The maximum after mean resampling is 6.
    a[0, 0] = -4
    a[1, 4:6] = 300
    b[2:4, 8:12] = 500
    a[a != -9999] *= sign
    b[b != -9999] *= sign
    polygon = Polygon(
        box(0, 0, 64.5, 3).exterior.coords, [box(0.5, 1, 0.75, 2).exterior.coords]
    )
    area = write_selection(tmp_path / "area.gpkg", [mapping(polygon)])
    sources = RasterCalculatorSources(
        {
            "a": write_source(tmp_path / "a.tif", a, -9999, transform),
            "b": write_source(
                tmp_path / "b.tif", b, -9999, from_origin(0, 3, 0.0625, 0.5)
            ),
        },
        area,
    )
    request = RasterCalculatorRequest(
        calculation=RasterFormulaInput(
            layers=(
                RasterFormulaLayer(alias="a", source=SOURCE, resampling="nearest"),
                RasterFormulaLayer(alias="b", source=SOURCE, resampling="mean"),
            ),
            expression=formula,
            grid=MatchRasterGrid(kind="match", alias="a"),
        ),
        catalogSelection=area.selection,
    )
    plan = plan_calculator_grid(
        sources, QueuedRasterCalculator(request=request, polygonArea=None)
    )
    result = calculate_raster(sources, plan, tmp_path, RasterAggregateLimits())
    expected = np.full(a.shape, typical)
    expected[0, 0] = corner
    expected[1, 4:6] = np.nan
    expected[2, 0] = np.nan
    expected[0, 514] = np.nan
    with rasterio.open(tmp_path / "result.tif") as output:
        np.testing.assert_allclose(output.read(1), expected)
    assert result.valid_pixels == np.isfinite(expected).sum()


@pytest.mark.parametrize(
    ("formula", "expected_cells", "passes_per_raster", "expected_predictor"),
    [
        ("a + b", [1, np.nan, 5, 7], [1, 1], 3),
        ("a / 4 + 24 < 25", [1, 1, 0, 0], [1], 1),
        ("(a >= 2) * (a < 6)", [0, 1, 1, 0], [1], 1),
        ("+(max(0, min(1, a > 0)))", [0, 1, 1, 1], [1], 1),
        ("(a > 0) ^ (a > 5) / (a >= 2)", [np.nan, 1, 1, 1], [1], 1),
        ("a >= area_mean(a)", [0, 0, 1, 1], [2], 1),
        ("(a >= 2) + (a < 6)", [1, 2, 2, 1], [1], 3),
        ("a * (a < 5)", [0, 2, 4, 0], [1], 3),
        ("a - a", [0, 0, 0, 0], [1], 3),
        ("a + b + (area_max(a) - area_min(a))", [7, np.nan, 11, 13], [1, 2], 3),
        ("area_count(a)", [4] * 4, [2], 3),
        ("area_sum(a)", [12] * 4, [2], 3),
        ("area_mean(a)", [3] * 4, [2], 3),
        ("area_stdev(a)", [math.sqrt(5)] * 4, [2], 3),
        (
            "b + area_min(a) + area_max(a) + area_count(a) + area_sum(a)"
            " + area_mean(a) + area_stdev(a) + area_mean(a)",
            [29 + math.sqrt(5), np.nan, 29 + math.sqrt(5), 29 + math.sqrt(5)],
            [1, 2],
            3,
        ),
        ("area_count(b) - area_count(a)", [511, np.nan, 511, 511], [2, 2], 3),
    ],
)
def test_area_functions_share_block_reads(
    tmp_path: Path,
    formula: str,
    expected_cells: list[float],
    passes_per_raster: list[int],
    expected_predictor: int,
) -> None:
    """Check published values and encoding while counting native block reads.

    Args:
        tmp_path: Working directory for real GeoTIFF inputs and the published output.
        formula: Calculator expression submitted to the worker.
        expected_cells: Published values at the four positions where A has data.
        passes_per_raster: Sorted read counts per referenced input for each block.
        expected_predictor: TIFF predictor for full resolution and overviews, 1
            for no predictor or 3 for floating-point differencing.
    """
    a = np.full((1, 516), -9999, dtype="float64")
    a[0, [0, 2, 511, 512]] = [0, 2, 4, 6]
    b = np.ones_like(a)
    b[0, 2] = -9999
    transform = from_origin(0, 1, 1 / 64, 1)
    sources = RasterCalculatorSources(
        {
            "a": write_source(tmp_path / "a.tif", a, -9999, transform),
            "b": write_source(tmp_path / "b.tif", b, -9999, transform),
        },
        None,
    )
    request = RasterCalculatorRequest(
        calculation=RasterFormulaInput(
            layers=tuple(
                RasterFormulaLayer(alias=alias, source=SOURCE, resampling="nearest")
                for alias in sources.rasters
            ),
            expression=formula,
            grid=MatchRasterGrid(kind="match", alias="a"),
        ),
        selectedBounds=Wgs84Bounds(west=0, south=0, east=516 / 64, north=1),
    )
    plan = plan_calculator_grid(
        sources, QueuedRasterCalculator(request=request, polygonArea=None)
    )
    with patch.object(
        source_contract,
        "read_native_raster_window",
        wraps=source_contract.read_native_raster_window,
    ) as read:
        result = calculate_raster(sources, plan, tmp_path, RasterAggregateLimits())
    reads: dict[Window, Counter[str]] = defaultdict(Counter)
    for call in read.call_args_list:
        raster, window = call.args
        reads[window][raster.name] += 1
    assert {window: sorted(counts.values()) for window, counts in reads.items()} == {
        Window(0, 0, 512, 1): passes_per_raster,
        Window(512, 0, 4, 1): passes_per_raster,
    }
    expected = np.full(a.shape, np.nan)
    expected[0, [0, 2, 511, 512]] = expected_cells
    with rasterio.open(tmp_path / "result.tif") as output:
        np.testing.assert_allclose(output.read(1), expected)
    with tifffile.TiffFile(tmp_path / "result.tif") as output_tiff:
        assert {page.compression for page in output_tiff.pages} == {
            tifffile.COMPRESSION.ZSTD
        }
        assert {page.predictor for page in output_tiff.pages} == {expected_predictor}
    assert result.valid_pixels == np.isfinite(expected_cells).sum()


@pytest.mark.parametrize(
    ("dtype", "nodata"),
    [("float32", -9999), ("float64", -9999), ("int32", 1_000_000_000)],
)
def test_aligned_crop_preserves_validity_across_source_edge(
    tmp_path: Path, dtype: str, nodata: int
) -> None:
    """Check native interior and warped edge tiles against the published cell values.

    Args:
        tmp_path: Directory for the input and finished GeoTIFFs.
        dtype: Source band type.
        nodata: Declared sentinel with neighbors GDAL also treats as missing.
    """
    values = np.arange(3 * 516, dtype=dtype).reshape(3, 516)
    row = values[1]
    row[2:6] = [0, nodata, nodata, nodata]
    if np.issubdtype(values.dtype, np.floating):
        infinity = values.dtype.type(np.inf)
        row[4:6] = [np.nextafter(row[4], infinity), np.nextafter(row[5], -infinity)]
        row[7:10] = [np.inf, -np.inf, np.nan]
    else:
        row[4:6] = [nodata + 1, nodata - 1]
    source = write_source(
        tmp_path / "source.tif", values, nodata, from_origin(0, 3, 1 / 64, 1)
    )
    mask = np.full(values.shape, 255, dtype="uint8")
    mask[1, [6, 514]] = 0
    with rasterio.open(source, "r+") as dataset:
        dataset.write_mask(mask)
    sources = RasterCalculatorSources({"a": source}, None)
    request = RasterCalculatorRequest(
        calculation=RasterFormulaInput(
            layers=(
                RasterFormulaLayer(alias="a", source=SOURCE, resampling="nearest"),
            ),
            expression="a",
            grid=MatchRasterGrid(kind="match", alias="a"),
        ),
        selectedBounds=Wgs84Bounds(west=2 / 64, south=1, east=519 / 64, north=2),
    )
    plan = plan_calculator_grid(
        sources, QueuedRasterCalculator(request=request, polygonArea=None)
    )
    with (
        patch.object(gdal, "Warp", wraps=gdal.Warp) as warp,
        patch.object(
            source_contract,
            "read_native_raster_window",
            wraps=source_contract.read_native_raster_window,
        ) as native,
    ):
        result = calculate_raster(sources, plan, tmp_path, RasterAggregateLimits())
    assert [call.args[1] for call in native.call_args_list] == [Window(2, 1, 512, 1)]
    assert warp.call_count == 1
    expected = np.full(517, np.nan)
    expected[:514] = row[2:]
    expected[1:5] = np.nan  # Declared NoData, both neighbors and the embedded mask.
    expected[512] = np.nan
    expected[~np.isfinite(expected)] = np.nan
    with rasterio.open(tmp_path / "result.tif") as output:
        np.testing.assert_array_equal(output.read(1)[0], expected)
    assert result.valid_pixels == np.isfinite(expected).sum()


@pytest.mark.parametrize(("dtype", "nodata"), [("uint8", None), ("float64", -9999)])
def test_partial_mask_opacity_is_nodata_in_both_calculator_passes(
    tmp_path: Path, dtype: str, nodata: int | None
) -> None:
    """Count and publish only opaque samples in both native and warped tiles.

    Args:
        tmp_path: Directory for the source and published raster.
        dtype: Source band type for the native read.
        nodata: Optional sentinel requiring GDAL's native-grid validity view.
    """
    values = np.full((1, 515), 7, dtype=dtype)
    values[0, 255] = 0
    source = write_source(
        tmp_path / "opacity.tif", values, nodata, from_origin(0, 1, 1 / 64, 1)
    )
    opacity = np.resize(np.arange(256, dtype="uint8"), values.shape)
    opacity[0, 512:] = [1, 254, 255]
    # GDAL's mask writer packs its input into one bit. Append the byte values
    # and identify that TIFF directory as the embedded transparency mask.
    with tifffile.TiffWriter(source, append="force") as writer:
        writer.write(opacity, photometric="minisblack", subfiletype=0, metadata=None)
    with tifffile.TiffFile(source, mode="r+") as dataset:
        tags = dataset.pages[1].tags
        tags["NewSubfileType"].overwrite(4)
        tags["PhotometricInterpretation"].overwrite(4)

    sources = RasterCalculatorSources({"a": source}, None)
    request = RasterCalculatorRequest(
        calculation=RasterFormulaInput(
            layers=(
                RasterFormulaLayer(alias="a", source=SOURCE, resampling="nearest"),
            ),
            expression="a + area_count(a)",
            grid=MatchRasterGrid(kind="match", alias="a"),
        ),
        selectedBounds=Wgs84Bounds(west=0, south=0, east=516 / 64, north=1),
    )
    plan = plan_calculator_grid(
        sources, QueuedRasterCalculator(request=request, polygonArea=None)
    )
    result = calculate_raster(sources, plan, tmp_path, RasterAggregateLimits())
    expected = np.full((1, 516), np.nan)
    expected[0, [255, 511, 514]] = [3, 10, 10]
    with rasterio.open(tmp_path / "result.tif") as output:
        np.testing.assert_array_equal(output.read(1), expected)
    assert result.valid_pixels == 3


def test_area_standardization_preserves_small_spread_across_uneven_blocks(
    tmp_path: Path,
) -> None:
    """Check published z-scores against the population at a large numeric offset.

    Args:
        tmp_path: Working directory for the input and calculated GeoTIFF.
    """
    values = 1e15 + np.resize([0.0, 0.125, 0.25, 0.375], (1, 514))
    source = write_source(
        tmp_path / "offset.tif", values, transform=from_origin(0, 1, 1 / 64, 1)
    )
    sources = RasterCalculatorSources({"a": source}, None)
    request = RasterCalculatorRequest(
        calculation=RasterFormulaInput(
            layers=(
                RasterFormulaLayer(alias="a", source=SOURCE, resampling="nearest"),
            ),
            expression="(a - area_mean(a)) / area_stdev(a)",
            grid=MatchRasterGrid(kind="match", alias="a"),
        ),
        selectedBounds=Wgs84Bounds(west=0, south=0, east=514 / 64, north=1),
    )
    plan = plan_calculator_grid(
        sources, QueuedRasterCalculator(request=request, polygonArea=None)
    )
    calculate_raster(sources, plan, tmp_path, RasterAggregateLimits())
    population = values[0].tolist()
    expected = (values - statistics.mean(population)) / statistics.pstdev(population)
    with rasterio.open(tmp_path / "result.tif") as output:
        np.testing.assert_allclose(output.read(1), expected, rtol=1e-14, atol=0)


def test_match_grid_preserves_native_polygon_edges(tmp_path: Path) -> None:
    """Publish exactly the cells inside a polygon already on the matching grid."""
    crs = "EPSG:32610"
    extent = (350_000, 4_250_000, 650_000, 4_550_000)
    source = write_source(
        tmp_path / "source.tif",
        np.ones((340, 340), dtype="uint8"),
        transform=from_origin(330_000, 4_570_000, 1000, 1000),
        crs=crs,
    )
    area = write_selection(tmp_path / "area.gpkg", [mapping(box(*extent))], crs=crs)
    request = RasterCalculatorRequest(
        calculation=RasterFormulaInput(
            layers=(
                RasterFormulaLayer(alias="a", source=SOURCE, resampling="nearest"),
            ),
            expression="a",
            grid=MatchRasterGrid(kind="match", alias="a"),
        ),
        catalogSelection=area.selection,
    )
    sources = RasterCalculatorSources({"a": source}, area)
    plan = plan_calculator_grid(
        sources, QueuedRasterCalculator(request=request, polygonArea=None)
    )
    result = calculate_raster(sources, plan, tmp_path, RasterAggregateLimits())
    assert result.valid_pixels == 90_000
    with rasterio.open(tmp_path / "result.tif") as output:
        assert tuple(output.bounds) == extent
        np.testing.assert_array_equal(output.read(1), np.ones((300, 300)))


@pytest.mark.parametrize("single_feature", [False, True])
def test_projected_dateline_parts_preserve_polygon_holes(
    tmp_path: Path, single_feature: bool
) -> None:
    """Keep the same area when dateline parts meet on a continuous output grid.

    Args:
        tmp_path: Original catalog polygon, raster and calculator output directory.
        single_feature: Store the parts in one MultiPolygon or as two features.
    """
    west = Polygon(
        box(179.41, 0.24, 180, 1.03).exterior.coords,
        [box(179.54, 0.43, 179.80, 0.62).exterior.coords],
    )
    east = Polygon(
        box(-180, 0.24, -179.43, 1.03).exterior.coords,
        [box(-179.82, 0.47, -179.61, 0.65).exterior.coords],
    )
    original = MultiPolygon([west, east])
    assert original.is_valid
    area = write_selection(
        tmp_path / "area.gpkg",
        [mapping(original)] if single_feature else [mapping(west), mapping(east)],
    )
    source = write_source(
        tmp_path / "source.tif",
        np.ones((2, 360), dtype="uint8"),
        transform=from_origin(-180, 2, 1, 1),
    )
    request = RasterCalculatorRequest(
        calculation=RasterFormulaInput(
            layers=(
                RasterFormulaLayer(alias="a", source=SOURCE, resampling="nearest"),
            ),
            expression="a",
            grid=CustomRasterGrid(
                kind="custom", crs="EPSG:32660", pixelSize=(9500, 7900)
            ),
        ),
        catalogSelection=area.selection,
    )
    sources = RasterCalculatorSources({"a": source}, area)
    plan = plan_calculator_grid(
        sources, QueuedRasterCalculator(request=request, polygonArea=None)
    )
    result = calculate_raster(sources, plan, tmp_path, RasterAggregateLimits())
    with rasterio.open(tmp_path / "result.tif") as output:
        rows, columns = np.indices(output.shape, dtype="float64") + 0.5
        lon, lat = Transformer.from_crs(32660, 4326, always_xy=True).transform(
            output.transform.c + columns * output.transform.a,
            output.transform.f + rows * output.transform.e,
        )
        inside = np.array(
            [
                original.contains(Point(x, y))
                for x, y in zip(lon.ravel(), lat.ravel(), strict=True)
            ]
        ).reshape(output.shape)
        assert output.shape == (12, 15)
        assert result.valid_pixels == inside.sum() == 130
        np.testing.assert_array_equal(output.read(1), np.where(inside, 1, np.nan))


def test_projected_box_refines_edges_at_output_cell_size() -> None:
    """Compare a 30 m boundary tile against inverse-projected cell centers."""
    crs = CRS.from_epsg(32610)
    request = RasterCalculatorRequest(
        calculation=RasterFormulaInput(
            layers=(
                RasterFormulaLayer(alias="a", source=SOURCE, resampling="nearest"),
            ),
            expression="a",
            grid=CustomRasterGrid(kind="custom", crs="EPSG:32610", pixelSize=(30, 30)),
        ),
        selectedBounds=Wgs84Bounds(west=-126, south=38, east=-118, north=45),
    )
    grid = from_origin(570_300, 4_207_350, 30, 30)
    rows, columns = np.indices((80, 80), dtype="float64") + 0.5
    xs, ys = grid.c + columns * grid.a, grid.f + rows * grid.e
    longitudes, latitudes = Transformer.from_crs(
        "EPSG:32610", "EPSG:4326", always_xy=True
    ).transform(xs, ys)
    inside = (
        (-126 <= longitudes)
        & (longitudes <= -118)
        & (38 <= latitudes)
        & (latitudes <= 45)
    )
    projected = project_calculator_area(request, None, None, crs, (30, 30))
    np.testing.assert_array_equal(
        geometry_mask(projected, (80, 80), grid, invert=True), inside
    )


@pytest.mark.parametrize("angular_unit", ["degree", "grad"])
def test_native_polygon_preserves_both_sides_of_the_dateline(
    tmp_path: Path, angular_unit: str
) -> None:
    """Publish native polygon membership on geographic grids with different units.

    Args:
        tmp_path: Native vector, reference raster and calculator output directory.
        angular_unit: Geographic reference grid's coordinate unit.
    """
    crs = CRS.from_epsg(4326)
    if angular_unit == "grad":
        definition = ProjCRS.from_epsg(4326).to_json_dict()
        del definition["id"]
        for axis in definition["coordinate_system"]["axis"]:
            axis["unit"] = {
                "type": "AngularUnit",
                "name": "grad",
                "conversion_factor": math.pi / 200,
            }
        crs = CRS.from_wkt(ProjCRS.from_json_dict(definition).to_wkt())
    degrees_to_units = math.radians(1) / crs.units_factor[1]
    source = write_source(
        tmp_path / "source.tif",
        np.ones((10, 3600), dtype="uint8"),
        transform=from_origin(
            -180 * degrees_to_units,
            71 * degrees_to_units,
            0.1 * degrees_to_units,
            0.1 * degrees_to_units,
        ),
        crs=crs.to_wkt(),
    )
    native_bounds = (-1_520_000, 1_510_000, -1_510_000, 1_520_000)
    area = write_selection(
        tmp_path / "arctic.gpkg", [mapping(box(*native_bounds))], crs="EPSG:3413"
    )
    request = RasterCalculatorRequest(
        calculation=RasterFormulaInput(
            layers=(
                RasterFormulaLayer(alias="a", source=SOURCE, resampling="nearest"),
            ),
            expression="a",
            grid=MatchRasterGrid(kind="match", alias="a"),
        ),
        catalogSelection=area.selection,
    )
    sources = RasterCalculatorSources({"a": source}, area)
    plan = plan_calculator_grid(
        sources, QueuedRasterCalculator(request=request, polygonArea=None)
    )
    result = calculate_raster(sources, plan, tmp_path, RasterAggregateLimits())
    with rasterio.open(tmp_path / "result.tif") as output:
        rows, columns = np.indices(output.shape, dtype="float64") + 0.5
        horizontal = output.transform.c + columns * output.transform.a
        vertical = output.transform.f + rows * output.transform.e
        assert output.crs == crs
        x, y = Transformer.from_crs(crs, "EPSG:3413", always_xy=True).transform(
            horizontal, vertical
        )
        west, south, east, north = native_bounds
        inside = (west < x) & (x < east) & (south < y) & (y < north)
        assert result.valid_pixels == inside.sum() == 2
        assert set((horizontal[inside] / degrees_to_units).round(2)) == {
            -179.95,
            179.95,
        }
        np.testing.assert_array_equal(output.read(1), np.where(inside, 1, np.nan))


@pytest.mark.parametrize("polar_epsg", [3413, 3031, 5041])
@pytest.mark.parametrize(
    "reference_crs,small_cap",
    [
        ("+proj=longlat +datum=WGS84 +pm=greenwich", False),
        ("+proj=longlat +datum=WGS84 +pm=paris", False),
        ("EPSG:4807", False),
        ("EPSG:4807", True),
    ],
)
def test_polar_area_preserves_membership_in_geographic_reference_crs(
    tmp_path: Path, polar_epsg: int, reference_crs: str, small_cap: bool
) -> None:
    """Publish every selected polar cell in the reference's longitude convention.

    Args:
        tmp_path: Native vector, reference raster and calculator output directory.
        polar_epsg: Native projection for an area enclosing either pole.
        reference_crs: Geographic grid, including a longitude rotation or datum shift.
        small_cap: Enclose only the target datum's pole, excluding the source origin.
    """
    crs = CRS.from_string(reference_crs)
    factor = math.radians(1) / crs.units_factor[1]
    row_degrees = 0.0000375 if small_cap else 0.0375
    north = polar_epsg != 3031
    top = 90 if north else -90 + 48 * row_degrees
    transform = from_origin(
        -180 * factor, top * factor, 0.75 * factor, row_degrees * factor
    )
    values = np.arange(48 * 480, dtype="int16").reshape(48, 480)
    source = write_source(
        tmp_path / "source.tif", values, transform=transform, crs=crs.to_wkt()
    )
    with rasterio.open(source) as reference:
        crs = reference.crs
    original = box(-50000, -40000, 45000, 58000)
    if polar_epsg == 5041:
        original = box(1946563, 1962581, 2047523, 2049856)
    if small_cap:
        target_pole = (90 if north else -90) * factor
        x, y = Transformer.from_crs(crs, polar_epsg, always_xy=True).transform(
            0, target_pole
        )
        original = box(x - 50, y - 40, x + 45, y + 58)
        assert not original.covers(Point(0, 0))
    area = write_selection(
        tmp_path / "polar.gpkg", [mapping(original)], crs=f"EPSG:{polar_epsg}"
    )
    request = RasterCalculatorRequest(
        calculation=RasterFormulaInput(
            layers=(
                RasterFormulaLayer(alias="a", source=SOURCE, resampling="nearest"),
            ),
            expression="a",
            grid=MatchRasterGrid(kind="match", alias="a"),
        ),
        catalogSelection=area.selection,
    )
    rows, columns = np.indices(values.shape, dtype="float64") + 0.5
    longitude, latitude = transform * (columns, rows)
    x, y = Transformer.from_crs(crs, polar_epsg, always_xy=True).transform(
        longitude, latitude
    )
    expected_count = contains_xy(original, x, y).sum()
    sources = RasterCalculatorSources({"a": source}, area)
    plan = plan_calculator_grid(
        sources, QueuedRasterCalculator(request=request, polygonArea=None)
    )
    result = calculate_raster(sources, plan, tmp_path, RasterAggregateLimits())
    with rasterio.open(tmp_path / "result.tif") as output:
        rows, columns = np.indices(output.shape, dtype="float64") + 0.5
        longitude, latitude = output.transform * (columns, rows)
        x, y = Transformer.from_crs(crs, polar_epsg, always_xy=True).transform(
            longitude, latitude
        )
        inside = contains_xy(original, x, y)
        source_columns, source_rows = ~transform * (longitude, latitude)
        assert output.crs == crs
        assert result.valid_pixels == inside.sum() == expected_count
        assert expected_count > 6000
        np.testing.assert_array_equal(
            output.read(1),
            np.where(
                inside,
                values[source_rows.astype(int), source_columns.astype(int)],
                np.nan,
            ),
        )


@pytest.mark.parametrize("south,north", [(78, 90), (-90, -78)])
def test_cylindrical_area_with_a_pole_on_its_edge(south: int, north: int) -> None:
    """Select a longitude strip up to the pole in a cylindrical equal-area CRS.

    Args:
        south: Southern edge of the selected strip in degrees.
        north: Northern edge of the selected strip in degrees.
    """
    from eolab_app.raster.bounded_window import project_polygons_to_output_grid

    native = "ESRI:54034"
    to_native = Transformer.from_crs(4326, native, always_xy=True)
    rectangle = box(*to_native.transform_bounds(-10, south, 20, north))
    crs = CRS.from_epsg(4326)
    transform = from_origin(-180, north, 0.5, 0.75)
    projected = project_polygons_to_output_grid(
        native, crs, (mapping(rectangle),), pixel_size=(0.5, 0.75)
    )
    rows, cols = np.indices((16, 720), dtype="float64") + 0.5
    expected = contains_xy(rectangle, *to_native.transform(*transform * (cols, rows)))
    assert expected.sum() == 960
    np.testing.assert_array_equal(
        geometry_mask(projected, expected.shape, transform, invert=True), expected
    )


@pytest.mark.parametrize(
    "bounds,pixel_size,shape,expected_count",
    [
        (
            Wgs84Bounds(west=-164, south=89.9981, east=-154, north=89.9987),
            (400 / 480, 0.00004),
            (48, 480),
            2884,
        ),
        (
            Wgs84Bounds(
                west=-171.34618, south=-89.99876, east=-133.34618, north=89.9988
            ),
            (1, 0.5),
            (400, 400),
            16800,
        ),
    ],
)
def test_visible_bounds_enclosing_displaced_paris_poles(
    bounds: Wgs84Bounds,
    pixel_size: tuple[float, float],
    shape: tuple[int, int],
    expected_count: int,
) -> None:
    """Match the inverse-projected NTF cells inside a box enclosing one or both poles.

    Args:
        bounds: Physical selection in WGS84.
        pixel_size: Width and height of an NTF cell in grads.
        shape: Number of rows and columns in the reference grid.
        expected_count: Number of selected centers on the reference grid.
    """
    crs = CRS.from_epsg(4807)
    transform = from_origin(-200, 100, *pixel_size)
    request = RasterCalculatorRequest(
        calculation=RasterFormulaInput(
            layers=(
                RasterFormulaLayer(alias="a", source=SOURCE, resampling="nearest"),
            ),
            expression="a",
            grid=CustomRasterGrid(kind="custom", crs="EPSG:4807", pixelSize=pixel_size),
        ),
        selectedBounds=bounds,
    )
    rows, columns = np.indices(shape, dtype="float64") + 0.5
    x, y = Transformer.from_crs(crs, 4326, always_xy=True).transform(
        *transform * (columns, rows)
    )
    expected = contains_xy(
        box(bounds.west, bounds.south, bounds.east, bounds.north), x, y
    )
    assert expected.sum() == expected_count
    projected = project_calculator_area(request, None, None, crs, pixel_size)
    np.testing.assert_array_equal(
        geometry_mask(projected, expected.shape, transform, invert=True), expected
    )


def test_catalog_area_uses_the_geopackages_prime_meridian(tmp_path: Path) -> None:
    """Read the WGS84 raster columns covered by a signed vector in grads.

    Args:
        tmp_path: GeoPackage, raster with column-number values, and output directory.
    """
    definition = ProjCRS.from_proj4(
        "+proj=longlat +datum=WGS84 +pm=-17.123"
    ).to_json_dict()
    for axis in definition["coordinate_system"]["axis"]:
        axis["unit"] = {
            "type": "AngularUnit",
            "name": "grad",
            "conversion_factor": math.pi / 200,
        }
    with fiona.Env(OSR_WKT_FORMAT="WKT2_2019"):
        area = write_selection(
            tmp_path / "survey.gpkg",
            [mapping(box(0, 50, 0.1, 50.1))],
            crs=ProjCRS.from_json_dict(definition).to_wkt(),
        )
    source = write_source(
        tmp_path / "columns.tif",
        np.tile(np.arange(800, dtype="int16"), (12, 1)),
        transform=from_origin(-18.003, 45.1, 0.01, 0.01),
    )
    request = RasterCalculatorRequest(
        calculation=RasterFormulaInput(
            layers=(
                RasterFormulaLayer(alias="a", source=SOURCE, resampling="nearest"),
            ),
            expression="a",
            grid=MatchRasterGrid(kind="match", alias="a"),
        ),
        catalogSelection=area.selection,
    )
    sources = RasterCalculatorSources({"a": source}, area)
    plan = plan_calculator_grid(
        sources, QueuedRasterCalculator(request=request, polygonArea=None)
    )
    result = calculate_raster(sources, plan, tmp_path, RasterAggregateLimits())
    with rasterio.open(tmp_path / result.filename) as output:
        np.testing.assert_array_equal(
            output.read(1, masked=True).compressed(), np.tile(np.arange(88, 97), 9)
        )


@pytest.mark.parametrize("angular_unit", ["degree", "grad"])
def test_polar_area_projection_retains_non_greenwich_angular_units(
    tmp_path: Path, angular_unit: str
) -> None:
    """Compare projected masks with native membership independently of TIFF CRS I/O.

    Args:
        tmp_path: Original polar vector location.
        angular_unit: Unit of the Paris-meridian target coordinates.
    """
    definition = ProjCRS.from_proj4(
        "+proj=longlat +datum=WGS84 +pm=paris"
    ).to_json_dict()
    if angular_unit == "grad":
        for axis in definition["coordinate_system"]["axis"]:
            axis["unit"] = {
                "type": "AngularUnit",
                "name": "grad",
                "conversion_factor": math.pi / 200,
            }
    crs = CRS.from_wkt(ProjCRS.from_json_dict(definition).to_wkt())
    factor = math.radians(1) / crs.units_factor[1]
    transform = from_origin(-180 * factor, 90 * factor, 0.75 * factor, 0.0375 * factor)
    original = box(-50000, -40000, 45000, 58000)
    area = write_selection(
        tmp_path / "polar.gpkg", [mapping(original)], crs="EPSG:3413"
    )
    request = RasterCalculatorRequest(
        calculation=RasterFormulaInput(
            layers=(
                RasterFormulaLayer(alias="a", source=SOURCE, resampling="nearest"),
            ),
            expression="a",
            grid=MatchRasterGrid(kind="match", alias="a"),
        ),
        catalogSelection=area.selection,
    )
    projected = project_calculator_area(
        request, None, area, crs, (transform.a, -transform.e)
    )
    rows, columns = np.indices((48, 480), dtype="float64") + 0.5
    longitude, latitude = transform * (columns, rows)
    x, y = Transformer.from_crs(crs, 3413, always_xy=True).transform(
        longitude, latitude
    )
    inside = contains_xy(original, x, y)
    assert inside.sum() == 6332
    np.testing.assert_array_equal(
        geometry_mask(projected, (48, 480), transform, invert=True), inside
    )


def test_local_area_projects_when_a_pole_is_outside_the_source_domain(
    tmp_path: Path,
) -> None:
    """Retain a local polygon when its source projection cannot see the opposite pole.

    Args:
        tmp_path: Directory for the original polygon in an orthographic projection.
    """
    source_crs = CRS.from_string("+proj=ortho +lat_0=48 +lon_0=2 +datum=WGS84 +units=m")
    original = box(-12000, -13000, 14000, 15000)
    area = write_selection(
        tmp_path / "local.gpkg", [mapping(original)], crs=source_crs.to_wkt()
    )
    target = CRS.from_epsg(4807)
    request = RasterCalculatorRequest(
        calculation=RasterFormulaInput(
            layers=(
                RasterFormulaLayer(alias="a", source=SOURCE, resampling="nearest"),
            ),
            expression="a",
            grid=CustomRasterGrid(
                kind="custom", crs="EPSG:4807", pixelSize=(0.01, 0.01)
            ),
        ),
        catalogSelection=area.selection,
    )
    projected = project_calculator_area(request, None, area, target, (0.01, 0.01))
    transform = from_origin(-1, 54, 0.01, 0.01)
    rows, columns = np.indices((100, 100), dtype="float64") + 0.5
    x, y = Transformer.from_crs(target, source_crs, always_xy=True).transform(
        *transform * (columns, rows)
    )
    inside = contains_xy(original, x, y)
    assert 0 < inside.sum() < inside.size
    np.testing.assert_array_equal(
        geometry_mask(projected, inside.shape, transform, invert=True), inside
    )


@pytest.mark.parametrize("reference_epsg", [4326, 4807])
@pytest.mark.parametrize("include_island", [False, True])
def test_geographic_output_preserves_a_hole_enclosing_the_pole(
    tmp_path: Path, include_island: bool, reference_epsg: int
) -> None:
    """Keep a polar hole and any separate island when projecting to longitude.

    Args:
        tmp_path: Native polar vector, geographic raster and calculator output.
        include_island: Add a separate polygon inside the other part's hole.
        reference_epsg: Geographic grid, on the source datum or NTF (Paris).
    """
    shell = box(-49001, -31013, 37001, 46003)
    hole = box(-7111, -20101, 14999, 16003)
    polygon = Polygon(shell.exterior.coords, [hole.exterior.coords])
    original = (
        MultiPolygon([polygon, box(-6000, -10000, -3000, -4000)])
        if include_island
        else polygon
    )
    assert original.is_valid
    area = write_selection(
        tmp_path / "polar.gpkg", [mapping(original)], crs="EPSG:3031"
    )
    values = np.arange(24 * 720, dtype="int16").reshape(24, 720)
    crs = CRS.from_epsg(reference_epsg)
    factor = math.radians(1) / crs.units_factor[1]
    transform = from_origin(-180 * factor, -88.8 * factor, 0.5 * factor, 0.05 * factor)
    source = write_source(
        tmp_path / "source.tif",
        values,
        transform=transform,
        crs=crs.to_wkt(),
    )
    request = RasterCalculatorRequest(
        calculation=RasterFormulaInput(
            layers=(
                RasterFormulaLayer(alias="a", source=SOURCE, resampling="nearest"),
            ),
            expression="a",
            grid=MatchRasterGrid(kind="match", alias="a"),
        ),
        catalogSelection=area.selection,
    )
    sources = RasterCalculatorSources({"a": source}, area)
    plan = plan_calculator_grid(
        sources, QueuedRasterCalculator(request=request, polygonArea=None)
    )
    result = calculate_raster(sources, plan, tmp_path, RasterAggregateLimits())
    with rasterio.open(tmp_path / "result.tif") as output:
        rows, columns = np.indices(output.shape, dtype="float64") + 0.5
        lon = output.transform.c + columns * output.transform.a
        lat = output.transform.f + rows * output.transform.e
        to_native = Transformer.from_crs(crs, 3031, always_xy=True)
        x, y = to_native.transform(lon, lat)
        inside = contains_xy(original, x, y)
        source_columns, source_rows = ~transform * (lon, lat)
        all_rows, all_columns = np.indices(values.shape, dtype="float64") + 0.5
        all_x, all_y = to_native.transform(*transform * (all_columns, all_rows))
        assert output.crs == crs
        assert (
            result.valid_pixels
            == inside.sum()
            == contains_xy(original, all_x, all_y).sum()
        )
        if reference_epsg == 4326:
            assert output.shape == (13 if include_island else 12, 720)
            if include_island:
                assert inside.sum() > 3983
            else:
                assert inside.sum() == 3983
        np.testing.assert_array_equal(
            output.read(1),
            np.where(
                inside,
                values[source_rows.astype(int), source_columns.astype(int)],
                np.nan,
            ),
        )


@pytest.mark.parametrize("area_kind", ["bounds", "samplingBox"])
def test_calculator_reports_a_cut_inside_the_output_projection(
    tmp_path: Path, area_kind: str
) -> None:
    """Reject a small box across the Pacific Mercator cut before making a world grid."""
    source = write_source(
        tmp_path / "source.tif",
        np.ones((1, 360), dtype="uint8"),
        transform=from_origin(-180, 1, 1, 1),
    )
    area = (
        {
            "selectedBounds": {
                "west": -30.49,
                "south": 0.02,
                "east": -29.51,
                "north": 0.98,
            }
        }
        if area_kind == "bounds"
        else {
            "samplingBox": {
                "center": {"longitude": -30, "latitude": 0.5},
                "sideLengthKm": 100,
            }
        }
    )
    request = RasterCalculatorRequest.model_validate(
        {
            "calculation": {
                "layers": [{"alias": "a", "source": SOURCE, "resampling": "nearest"}],
                "expression": "a",
                "grid": {
                    "kind": "custom",
                    "crs": "EPSG:3832",
                    "pixelSize": (55659.74539663678, 111319.49079327357),
                },
            },
            **area,
        }
    )
    with pytest.raises(ProcessingError, match="crosses a cut in the output projection"):
        plan_calculator_grid(
            RasterCalculatorSources({"a": source}, None),
            QueuedRasterCalculator(request=request, polygonArea=None),
        )
    assert not (tmp_path / "result.tif").exists()
    if area_kind == "bounds":
        # A polygon wholly on either branch still has a valid, compact grid.
        for shift in (-1, 1):
            adjacent = request.model_copy(
                update={
                    "selectedBounds": Wgs84Bounds(
                        west=-30.49 + shift, south=0.02, east=-29.51 + shift, north=0.98
                    )
                }
            )
            sources = RasterCalculatorSources({"a": source}, None)
            spec = plan_calculator_grid(
                sources, QueuedRasterCalculator(request=adjacent, polygonArea=None)
            )
            attempt = tmp_path / str(shift)
            attempt.mkdir()
            result = calculate_raster(sources, spec, attempt, RasterAggregateLimits())
            assert result.valid_pixels == 2


@pytest.mark.parametrize(
    "polar_epsg,longitude,latitude,half_width,pixel_size",
    [
        (3413, 135, 70, 1000, (500, 500)),
        (3413, 180, 70, 1000, (500, 500)),
        (3031, 180, -70, 10, (100187.45, 1000)),
    ],
)
def test_polar_selection_distinguishes_source_and_target_cuts(
    tmp_path: Path,
    polar_epsg: int,
    longitude: int,
    latitude: int,
    half_width: int,
    pixel_size: tuple[float, float],
) -> None:
    """Accept a continuous target footprint while still rejecting a real target cut.

    Args:
        tmp_path: Polar vector, Mercator reference and calculator output directory.
        polar_epsg: Native polar projection, including a coincident inverse cut.
        longitude: A source inverse cut or the actual Mercator longitude cut.
        latitude: Center of the selection in the appropriate hemisphere.
        half_width: Native selection half-width in meters.
        pixel_size: Output cell sizes, including a wide anisotropic grid.
    """
    x, y = Transformer.from_crs(4326, polar_epsg, always_xy=True).transform(
        longitude, latitude
    )
    if polar_epsg == 3031:
        x = 0
    native_bounds = (x - half_width, y - 1000, x + half_width, y + 1000)
    area = write_selection(
        tmp_path / "polar.gpkg",
        [mapping(box(*native_bounds))],
        crs=f"EPSG:{polar_epsg}",
    )
    center_x, center_y = Transformer.from_crs(4326, 3857, always_xy=True).transform(
        longitude, latitude
    )
    source = write_source(
        tmp_path / "source.tif",
        np.full((16, 16), 7, dtype="uint8"),
        transform=from_origin(center_x - 4000, center_y + 4000, *pixel_size),
        crs="EPSG:3857",
    )
    request = RasterCalculatorRequest(
        calculation=RasterFormulaInput(
            layers=(
                RasterFormulaLayer(alias="a", source=SOURCE, resampling="nearest"),
            ),
            expression="3 * a",
            grid=MatchRasterGrid(kind="match", alias="a"),
        ),
        catalogSelection=area.selection,
    )
    sources = RasterCalculatorSources({"a": source}, area)
    queued = QueuedRasterCalculator(request=request, polygonArea=None)
    if longitude == 180:
        with pytest.raises(
            ProcessingError, match="crosses a cut in the output projection"
        ):
            plan_calculator_grid(sources, queued)
        return
    plan = plan_calculator_grid(sources, queued)
    result = calculate_raster(sources, plan, tmp_path, RasterAggregateLimits())
    with rasterio.open(tmp_path / "result.tif") as output:
        rows, columns = np.indices(output.shape, dtype="float64") + 0.5
        xs, ys = Transformer.from_crs(3857, 3413, always_xy=True).transform(
            output.transform.c + columns * output.transform.a,
            output.transform.f + rows * output.transform.e,
        )
        west, south, east, north = native_bounds
        inside = (west < xs) & (xs < east) & (south < ys) & (ys < north)
        assert output.shape == (12, 12)
        assert result.valid_pixels == inside.sum() == 144
        np.testing.assert_array_equal(output.read(1), np.where(inside, 21, np.nan))


LongitudeRasterLookup = Callable[[NDArray[np.generic], Affine, str], Path]


@pytest.fixture(scope="module")
def longitude_raster(tmp_path_factory: pytest.TempPathFactory) -> LongitudeRasterLookup:
    """Write each distinct input grid once for the small longitude comparison tables.

    Args:
        tmp_path_factory: Allocates the directory for immutable calculator inputs.

    Returns:
        A lookup by native pixels, grid and CRS that returns a closed TIFF's path.
    """
    directory = tmp_path_factory.mktemp("longitude-inputs")
    paths: dict[tuple[tuple[int, ...], str, bytes, Affine, str], Path] = {}

    def raster_for_grid(
        values: NDArray[np.generic], transform: Affine, crs: str
    ) -> Path:
        """Reuse a TIFF only when every input to the fixture writer matches.

        Args:
            values: Small two-dimensional band in native row and column order.
            transform: Pixel grid including its origin, resolution and shear.
            crs: Exact coordinate system passed to the writer.

        Returns:
            The original input path for these band values and grid.
        """
        key = values.shape, values.dtype.str, values.tobytes(), transform, crs
        if key not in paths:
            paths[key] = write_source(
                directory / f"grid-{len(paths)}.tif",
                values,
                transform=transform,
                crs=crs,
            )
        return paths[key]

    return raster_for_grid


@pytest.mark.parametrize("source_left", [0, -180])
@pytest.mark.parametrize("crs", ["EPSG:4326", "EPSG:3857"])
@pytest.mark.parametrize("longitude_shear", [0, 0.2])
@pytest.mark.parametrize(
    ("west", "east", "expected"), [(179.5, 180, 179.25), (-180, -179.5, 179.75)]
)
def test_global_bilinear_samples_agree_across_longitude_encodings(
    tmp_path: Path,
    longitude_raster: LongitudeRasterLookup,
    source_left: int,
    crs: str,
    west: float,
    east: float,
    expected: float,
    longitude_shear: float,
) -> None:
    """Use periodic neighbors in either longitude encoding, including sheared rows.

    Args:
        tmp_path: Private calculator workspace and output directory.
        longitude_raster: Read-only input TIFFs for the requested grids.
        source_left: Equivalent longitude origin of the global input.
        crs: Geographic or projected output coordinate system.
        west: Western edge of the analysis area in degrees.
        east: Eastern edge of the analysis area in degrees.
        expected: Unshifted seam interpolation for the axis-aligned control.
        longitude_shear: Longitude displacement per source row.
    """
    values = (source_left + np.arange(360, dtype="int16")) % 360
    source = longitude_raster(
        np.tile(values, (2, 1)),
        Affine(1, longitude_shear, source_left, 0, -1, 2),
        "EPSG:4326",
    )
    project = Transformer.from_crs("EPSG:4326", crs, always_xy=True)
    dx, top = project.transform(0.5, 2)
    left, _ = project.transform(west, 2)
    request = RasterCalculatorRequest(
        calculation=RasterFormulaInput(
            layers=(
                RasterFormulaLayer(alias="a", source=SOURCE, resampling="bilinear"),
            ),
            expression="a",
            grid=CustomRasterGrid(kind="custom", crs=crs, pixelSize=(dx, top / 2)),
        ),
        selectedBounds=Wgs84Bounds(west=west, south=0, east=east, north=2),
    )
    sources = RasterCalculatorSources({"a": source}, None)
    spec = plan_calculator_grid(
        sources, QueuedRasterCalculator(request=request, polygonArea=None)
    )
    result = calculate_raster(sources, spec, tmp_path, RasterAggregateLimits())
    assert result.valid_pixels == 2
    with rasterio.open(tmp_path / "result.tif") as output:
        assert output.transform.almost_equals(from_origin(left, top, dx, top / 2))
        if longitude_shear:
            rows, columns = np.indices(output.shape, dtype="float64") + 0.5
            lon, lat = Transformer.from_crs(crs, 4326, always_xy=True).transform(
                output.transform.c + columns * output.transform.a,
                output.transform.f + rows * output.transform.e,
            )
            source_x = lon - (2 - lat) * longitude_shear
            expected_values = np.interp(
                source_x, source_left + np.arange(360) + 0.5, values, period=360
            )
        else:
            expected_values = [[expected], [expected]]
        np.testing.assert_allclose(output.read(1), expected_values, rtol=0, atol=1e-7)


@pytest.mark.parametrize("method", ["nearest", "bilinear", "mean"])
def test_disconnected_area_can_have_an_unprojectable_grid_center(
    tmp_path: Path, method: str
) -> None:
    """Publish both valid projection lobes although their envelope center is a gap.

    Args:
        tmp_path: Original sources, selected vector and calculator output directory.
        method: Native resampler used for the constant global input.
    """
    source = write_source(
        tmp_path / "source.tif",
        np.full((180, 360), 7, dtype="uint8"),
        transform=from_origin(-180, 90, 1, 1),
    )
    reference = write_source(
        tmp_path / "reference.tif",
        np.ones((30, 830), dtype="uint8"),
        transform=from_origin(-8300000, 7600000, 10000, 10000),
        crs="ESRI:54052",
    )
    original = MultiPolygon(
        [box(-41.3, 69.8, -40.7, 70.2), box(-39.3, 69.8, -38.7, 70.2)]
    )
    area = write_selection(tmp_path / "lobes.gpkg", [mapping(original)])
    request = RasterCalculatorRequest(
        calculation=RasterFormulaInput(
            layers=(
                RasterFormulaLayer(alias="a", source=SOURCE, resampling=method),
                RasterFormulaLayer(alias="b", source=SOURCE, resampling="nearest"),
            ),
            expression="a",
            grid=MatchRasterGrid(kind="match", alias="b"),
        ),
        catalogSelection=area.selection,
    )
    sources = RasterCalculatorSources({"a": source, "b": reference}, area)
    plan = plan_calculator_grid(
        sources, QueuedRasterCalculator(request=request, polygonArea=None)
    )
    result = calculate_raster(sources, plan, tmp_path, RasterAggregateLimits())
    with rasterio.open(tmp_path / "result.tif") as output:
        rows, columns = np.indices(output.shape, dtype="float64") + 0.5
        x = output.transform.c + columns * output.transform.a
        y = output.transform.f + rows * output.transform.e
        inverse = Transformer.from_crs(output.crs, 4326, always_xy=True)
        lon, lat = inverse.transform(x, y)
        back_x, back_y = Transformer.from_crs(
            4326, output.crs, always_xy=True
        ).transform(lon, lat)
        # Some inverse coordinates in the interrupted gaps map to another lobe.
        inside = (
            contains_xy(original, lon, lat)
            & np.isclose(back_x, x, rtol=0, atol=0.01)
            & np.isclose(back_y, y, rtol=0, atol=0.01)
        )
        assert not np.isfinite(
            inverse.transform(
                *(output.transform * (output.width / 2, output.height / 2))
            )
        ).all()
        assert result.valid_pixels == inside.sum() == 18
        np.testing.assert_allclose(output.read(1), np.where(inside, 7, np.nan))


@pytest.mark.parametrize("source_left", [0, -180])
@pytest.mark.parametrize("columns", [1, 505])
@pytest.mark.parametrize("y_size", [35000, 97517.9])
@pytest.mark.parametrize("epsg", [4326, 4807])
def test_bilinear_values_do_not_depend_on_aoi_width(
    tmp_path: Path,
    longitude_raster: LongitudeRasterLookup,
    source_left: int,
    columns: int,
    y_size: float,
    epsg: int,
) -> None:
    """Keep global bilinear samples stable across source encodings and AOI widths.

    Args:
        tmp_path: Private calculator workspace and output directory.
        longitude_raster: Read-only input TIFFs for the requested grids.
        source_left: Equivalent longitude origin of the full-period source.
        columns: Narrow or nearly full-world selection on the same output grid.
        y_size: Output Y resolution, upsampling or downsampling the source rows.
        epsg: Source CRS, including grads and the Paris prime meridian.
    """
    crs = CRS.from_epsg(epsg)
    degrees_to_units = math.radians(1) / crs.units_factor[1]
    values = ((np.arange(360) * 153 + 79) % 360) // 9
    source = longitude_raster(
        np.tile(np.roll(values, -source_left), (9, 1)).astype("uint8"),
        from_origin(
            source_left * degrees_to_units,
            2.93 * degrees_to_units,
            degrees_to_units,
            0.5 * degrees_to_units,
        ),
        crs.to_wkt(),
    )
    axes = from_origin(-20037508.0, 291588.7, 79235.0, y_size)
    reference = longitude_raster(
        np.ones((4, 505), dtype="uint8"),
        axes,
        "EPSG:3857",
    )
    to_geographic = Transformer.from_crs(3857, 4326, always_xy=True)
    west, south = to_geographic.transform(axes.c, axes.f + 4 * axes.e)
    east, north = to_geographic.transform(axes.c + columns * axes.a, axes.f)
    request = RasterCalculatorRequest(
        calculation=RasterFormulaInput(
            layers=(
                RasterFormulaLayer(alias="a", source=SOURCE, resampling="bilinear"),
                RasterFormulaLayer(alias="b", source=SOURCE, resampling="nearest"),
            ),
            expression="a",
            grid=MatchRasterGrid(kind="match", alias="b"),
        ),
        selectedBounds=Wgs84Bounds(west=west, south=south, east=east, north=north),
    )
    sources = RasterCalculatorSources({"a": source, "b": reference}, None)
    spec = plan_calculator_grid(
        sources, QueuedRasterCalculator(request=request, polygonArea=None)
    )
    result = calculate_raster(sources, spec, tmp_path, RasterAggregateLimits())
    with rasterio.open(tmp_path / "result.tif") as output:
        rows, cells = np.indices((4, columns), dtype="float64") + 0.5
        lon, _ = Transformer.from_crs(3857, crs, always_xy=True).transform(
            axes.c + cells * axes.a, axes.f + rows * axes.e
        )
        # Values are constant in Y; X is upsampled, so periodic 1D interpolation
        # independently gives every cell, including the antimeridian neighbor.
        expected = np.interp(
            lon / degrees_to_units, np.arange(360) + 0.5, values, period=360
        )
        assert output.transform == axes
        assert output.shape == (4, columns)
        assert result.valid_pixels == 4 * columns
        np.testing.assert_allclose(output.read(1), expected, rtol=0, atol=1e-9)


@pytest.mark.parametrize("crs", ["EPSG:4326", "EPSG:3857"])
def test_regional_longitudes_keep_a_fractional_cell_size(
    tmp_path: Path, crs: str
) -> None:
    """Read a shifted regional source whose pixels do not divide a full period."""
    source = write_source(
        tmp_path / "source.tif",
        np.tile(np.arange(100, 110, dtype="int16"), (2, 1)),
        transform=from_origin(350, 1, 0.7, 0.5),
    )
    dx, top = Transformer.from_crs("EPSG:4326", crs, always_xy=True).transform(0.7, 1)
    request = RasterCalculatorRequest(
        calculation=RasterFormulaInput(
            layers=(
                RasterFormulaLayer(alias="a", source=SOURCE, resampling="nearest"),
            ),
            expression="a",
            grid=CustomRasterGrid(kind="custom", crs=crs, pixelSize=(dx, top / 2)),
        ),
        selectedBounds=Wgs84Bounds(west=-9.8, south=0, east=-7.7, north=1),
    )
    sources = RasterCalculatorSources({"a": source}, None)
    spec = plan_calculator_grid(
        sources, QueuedRasterCalculator(request=request, polygonArea=None)
    )
    result = calculate_raster(sources, spec, tmp_path, RasterAggregateLimits())
    assert result.valid_pixels == 6
    with rasterio.open(tmp_path / "result.tif") as output:
        np.testing.assert_array_equal(
            output.read(1), [[100, 101, 102], [100, 101, 102]]
        )


@pytest.mark.parametrize(
    "crs,pixel_size", [("EPSG:4326", (0.05, 0.08)), ("EPSG:3857", (8000, 8000))]
)
@pytest.mark.parametrize(
    "axes,extent,shape",
    [
        (
            Affine(0.137, 0.038, -0.63, 0.064, -0.21, 1.36),
            (-0.55, 0.32, 0.53, 1.27),
            (6, 9),
        ),
        (Affine(-1, 0, -178, 0, -1, 2), (-179.99, 1.01, -178.01, 1.99), (4, 4)),
    ],
    ids=["rotated", "west-going"],
)
def test_regional_wrap_preserves_affine_samples(
    tmp_path: Path,
    crs: str,
    pixel_size: tuple[float, float],
    axes: Affine,
    extent: tuple[float, float, float, float],
    shape: tuple[int, int],
) -> None:
    """Read rotated and reversed longitude grids at independently located centers.

    Args:
        tmp_path: Original source and calculator output directory.
        crs: Geographic or projected output coordinate system.
        pixel_size: Output X/Y spacing in that coordinate system.
        axes: Canonical source transform before shifting it one full turn.
        extent: Selected geographic bounds inside the original coverage.
        shape: Source rows and columns.
    """
    values = np.arange(np.prod(shape), dtype="int16").reshape(shape)
    values[1, 3] = -9999
    shifted = Affine(axes.a, axes.b, axes.c + 360, axes.d, axes.e, axes.f)
    source = write_source(
        tmp_path / "source.tif", values, nodata=-9999, transform=shifted
    )
    request = RasterCalculatorRequest(
        calculation=RasterFormulaInput(
            layers=(
                RasterFormulaLayer(alias="a", source=SOURCE, resampling="nearest"),
            ),
            expression="a",
            grid=CustomRasterGrid(kind="custom", crs=crs, pixelSize=pixel_size),
        ),
        selectedBounds=Wgs84Bounds.model_validate(
            dict(zip(("west", "south", "east", "north"), extent, strict=True))
        ),
    )
    sources = RasterCalculatorSources({"a": source}, None)
    plan = plan_calculator_grid(
        sources, QueuedRasterCalculator(request=request, polygonArea=None)
    )
    result = calculate_raster(sources, plan, tmp_path, RasterAggregateLimits())
    with rasterio.open(tmp_path / "result.tif") as output:
        rows, columns = np.indices(output.shape, dtype="float64") + 0.5
        lon, lat = Transformer.from_crs(crs, "EPSG:4326", always_xy=True).transform(
            output.transform.c + columns * output.transform.a,
            output.transform.f + rows * output.transform.e,
        )
        source_columns, source_rows = ~axes * (lon, lat)
        source_columns, source_rows = np.floor(source_columns).astype(int), np.floor(
            source_rows
        ).astype(int)
        west, south, east, north = extent
        inside = (west < lon) & (lon < east) & (south < lat) & (lat < north)
        inside &= (
            (source_columns >= 0)
            & (source_columns < shape[1])
            & (source_rows >= 0)
            & (source_rows < shape[0])
        )
        expected = np.full(output.shape, np.nan)
        expected[inside] = values[source_rows[inside], source_columns[inside]]
        expected[expected == -9999] = np.nan
        assert result.valid_pixels == np.isfinite(expected).sum() > 0
        np.testing.assert_array_equal(output.read(1), expected)


def test_regional_longitudes_do_not_pad_to_a_world_grid(tmp_path: Path) -> None:
    """Warp a six-column raster near 180° without large virtual column offsets."""
    west = 180 - 3e-7
    source = write_source(
        tmp_path / "source.tif",
        np.tile(np.arange(1, 7, dtype="uint8"), (4, 1)),
        transform=from_origin(west, 10, 1e-7, 1e-7),
    )
    request = RasterCalculatorRequest(
        calculation=RasterFormulaInput(
            layers=(
                RasterFormulaLayer(alias="a", source=SOURCE, resampling="nearest"),
            ),
            expression="a",
            grid=MatchRasterGrid(kind="match", alias="a"),
        ),
        selectedBounds=Wgs84Bounds(west=west, south=10 - 4e-7, east=180, north=10),
    )
    sources = RasterCalculatorSources({"a": source}, None)
    spec = plan_calculator_grid(
        sources, QueuedRasterCalculator(request=request, polygonArea=None)
    )
    result = calculate_raster(sources, spec, tmp_path, RasterAggregateLimits())
    assert result.valid_pixels == 12
    with rasterio.open(tmp_path / "result.tif") as output:
        assert output.transform == from_origin(west, 10, 1e-7, 1e-7)
        np.testing.assert_array_equal(output.read(1), [[1, 2, 3, np.nan]] * 4)


@pytest.mark.parametrize(
    ("east", "expected"),
    [(-2, [356, 357]), (4, [356, 357, 358, 359, 0, 1, 2, 3])],
)
def test_match_grid_reads_wrapped_longitudes(
    tmp_path: Path, east: int, expected: list[int]
) -> None:
    """Find western cell values on a global raster that starts at Greenwich."""
    source = write_source(
        tmp_path / "source.tif",
        np.arange(360, dtype="int16").reshape(1, 360),
        transform=from_origin(0, 1, 1, 1),
    )
    request = RasterCalculatorRequest(
        calculation=RasterFormulaInput(
            layers=(
                RasterFormulaLayer(alias="a", source=SOURCE, resampling="nearest"),
            ),
            expression="a",
            grid=MatchRasterGrid(kind="match", alias="a"),
        ),
        selectedBounds=Wgs84Bounds(west=-4, south=0, east=east, north=1),
    )
    sources = RasterCalculatorSources({"a": source}, None)
    plan = plan_calculator_grid(
        sources, QueuedRasterCalculator(request=request, polygonArea=None)
    )
    result = calculate_raster(sources, plan, tmp_path, RasterAggregateLimits())
    assert result.valid_pixels == len(expected)
    with rasterio.open(tmp_path / "result.tif") as output:
        assert output.transform == from_origin(-4, 1, 1, 1)
        np.testing.assert_array_equal(output.read(1), [expected])


@pytest.mark.parametrize(
    ("western_sample", "eastern_sample", "east", "north", "columns"),
    [
        pytest.param(
            west_value,
            east_value,
            180.35,
            north,
            [356, 357, 358, 359, 0],
            id=f"{area}-{west_value}-{east_value}",
        )
        for area, north in (("duplicate-endpoint", 1.05), ("beyond-source-rows", 3.05))
        for west_value, east_value in ((361, 721), (361, -9999), (-9999, 721))
    ]
    + [pytest.param(361, 721, 178.35, 1.05, [356, 357, 358], id="unique-interior")],
)
def test_match_grid_reads_the_same_duplicate_longitude_as_the_warp(
    tmp_path: Path,
    western_sample: int,
    eastern_sample: int,
    east: float,
    north: float,
    columns: list[int],
) -> None:
    """Check the stored values and NoData chosen where the two end columns coincide.

    Args:
        tmp_path: Directory for the input files and finished raster.
        western_sample: Southern row's stored value at the western endpoint.
        eastern_sample: Its alternative at the eastern endpoint, one full turn away.
        east: Eastern polygon edge in degrees relative to the source meridian.
        north: Northern polygon edge in degrees, optionally beyond the source.
        columns: Native indices supplying the output from west to east.
    """
    crs = CRS.from_epsg(4807)
    grads_per_degree = math.radians(1) / crs.units_factor[1]
    values = np.arange(722, dtype="int16").reshape(2, 361)
    values[1, [0, -1]] = [western_sample, eastern_sample]
    source = write_source(
        tmp_path / "endpoints.tif",
        values,
        nodata=-9999,
        transform=from_origin(
            -180.5 * grads_per_degree,
            2 * grads_per_degree,
            grads_per_degree,
            grads_per_degree,
        ),
        crs="EPSG:4807",
    )
    extent = [edge * grads_per_degree for edge in (175.8, 0.15, east, north)]
    with fiona.Env(OSR_WKT_FORMAT="WKT2_2019"):
        area = write_selection(
            tmp_path / "aoi.gpkg", [mapping(box(*extent))], crs="EPSG:4807"
        )
    sources = RasterCalculatorSources({"a": source}, area)
    request = RasterCalculatorRequest(
        calculation=RasterFormulaInput(
            layers=(
                RasterFormulaLayer(alias="a", source=SOURCE, resampling="nearest"),
            ),
            expression="a",
            grid=MatchRasterGrid(kind="match", alias="a"),
        ),
        catalogSelection=area.selection,
    )
    plan = plan_calculator_grid(
        sources, QueuedRasterCalculator(request=request, polygonArea=None)
    )
    with patch.object(gdal, "Warp", wraps=gdal.Warp) as warp:
        result = calculate_raster(sources, plan, tmp_path, RasterAggregateLimits())
    expected = np.full((math.ceil(north), len(columns)), np.nan)
    expected[-1] = values[1, columns]
    if north > 2:
        expected[-2] = values[0, columns]
    expected[expected == -9999] = np.nan
    with rasterio.open(tmp_path / "result.tif") as output:
        np.testing.assert_array_equal(output.read(1), expected)
    assert result.valid_pixels == np.isfinite(expected).sum()
    assert warp.call_count == int(east > 180)


@pytest.mark.parametrize("method", ["bilinear", "mean"])
def test_warp_uses_native_neighbours_across_greenwich(
    tmp_path: Path, method: str
) -> None:
    """Interpolate with native source values on both sides of the longitude seam."""
    source = write_source(
        tmp_path / "source.tif",
        np.tile(np.arange(360, dtype="int16"), (2, 1)),
        transform=from_origin(0, 2, 1, 1),
    )
    reference = write_source(
        tmp_path / "reference.tif",
        np.zeros((2, 1), dtype="uint8"),
        transform=from_origin(-0.5, 2, 1, 1),
    )
    request = RasterCalculatorRequest(
        calculation=RasterFormulaInput.model_validate(
            {
                "layers": [
                    {"alias": "a", "source": SOURCE, "resampling": method},
                    {"alias": "b", "source": SOURCE, "resampling": "nearest"},
                ],
                "expression": "a",
                "grid": {"kind": "match", "alias": "b"},
            }
        ),
        selectedBounds=Wgs84Bounds(west=-0.5, south=0, east=0.5, north=2),
    )
    sources = RasterCalculatorSources({"a": source, "b": reference}, None)
    plan = plan_calculator_grid(
        sources, QueuedRasterCalculator(request=request, polygonArea=None)
    )
    calculate_raster(sources, plan, tmp_path, RasterAggregateLimits())
    with rasterio.open(tmp_path / "result.tif") as output:
        np.testing.assert_array_equal(output.read(1), [[179.5], [179.5]])


@pytest.mark.parametrize("source_left", [0, -180])
@pytest.mark.parametrize("epsg", [4326, 3857])
@pytest.mark.parametrize(
    "method,expected", [("mean", 57.2), ("min", 20), ("max", 80), ("mode", 80)]
)
def test_aggregate_cell_crossing_dateline_uses_only_adjacent_values(
    tmp_path: Path,
    longitude_raster: LongitudeRasterLookup,
    source_left: int,
    epsg: int,
    method: str,
    expected: float,
) -> None:
    """Aggregate the cell footprint across the seam without distant longitudes.

    Args:
        tmp_path: Private calculator workspace and output directory.
        longitude_raster: Read-only input TIFFs for the requested grids.
        source_left: Equivalent longitude origin of the full-period input.
        epsg: Geographic or projected reference grid.
        method: Requested aggregate resampling method.
        expected: Independently weighted mean or selected adjacent value.
    """
    values = np.full(360, 40, dtype="int16")
    values[178:180] = 80
    values[180:182] = [20, 50]
    values[5], values[100] = 999, 1
    source = longitude_raster(
        np.tile(np.roll(values, -source_left), (8, 1)),
        from_origin(source_left, 2, 1, 0.5),
        "EPSG:4326",
    )
    project = Transformer.from_crs(4326, epsg, always_xy=True)
    left, top = project.transform(178.76, 0.9)
    _, bottom = project.transform(178.76, 0.5)
    # Web Mercator has a continuous X spacing even beyond its canonical seam.
    cell_width = 2 * (math.pi * 6378137 / 180 if epsg == 3857 else 1)
    axes = from_origin(left, top, cell_width, top - bottom)
    reference = longitude_raster(
        np.ones((1, 1), dtype="uint8"),
        axes,
        f"EPSG:{epsg}",
    )
    request = RasterCalculatorRequest(
        calculation=RasterFormulaInput(
            layers=(
                RasterFormulaLayer(alias="a", source=SOURCE, resampling=method),
                RasterFormulaLayer(alias="b", source=SOURCE, resampling="nearest"),
            ),
            expression="a",
            grid=MatchRasterGrid(kind="match", alias="b"),
        ),
        selectedBounds=Wgs84Bounds(west=178.8, south=0.5, east=180, north=0.9),
    )
    sources = RasterCalculatorSources({"a": source, "b": reference}, None)
    plan = plan_calculator_grid(
        sources, QueuedRasterCalculator(request=request, polygonArea=None)
    )
    result = calculate_raster(sources, plan, tmp_path, RasterAggregateLimits())
    with rasterio.open(tmp_path / "result.tif") as output:
        assert output.transform == axes
        assert result.valid_pixels == 1
        # 1.24 degrees of value 80 and 0.76 degrees of value 20 give mean 57.2.
        np.testing.assert_allclose(output.read(1), [[expected]], rtol=0, atol=1e-9)


@pytest.mark.parametrize("epsg", [4269, 4979])
@pytest.mark.parametrize("area_kind", ["bounds", "mercator"])
def test_geographic_projection_preserves_wide_bounds(
    tmp_path: Path, epsg: int, area_kind: str
) -> None:
    """Keep a wide nonwrapping selection instead of its narrow dateline complement.

    Args:
        tmp_path: Source raster and calculator output directory.
        epsg: Geographic target distinct from the source's two-dimensional WGS84.
        area_kind: WGS84 bounds or the same straight-edged area in Web Mercator.
    """
    source = write_source(
        tmp_path / "source.tif",
        np.tile(np.arange(1, 361, dtype="int16"), (8, 1)),
        transform=from_origin(-180, 4, 1, 1),
    )
    selected_bounds = Wgs84Bounds(west=-179, south=-1.99, east=179, north=2.99)
    area = (
        None
        if area_kind == "bounds"
        else write_selection(
            tmp_path / "area.gpkg",
            [
                mapping(
                    box(
                        *transform_bounds(
                            "EPSG:4326", "EPSG:3857", *selected_bounds.canonical_tuple()
                        )
                    )
                )
            ],
            crs="EPSG:3857",
        )
    )
    request = RasterCalculatorRequest(
        calculation=RasterFormulaInput(
            layers=(
                RasterFormulaLayer(alias="a", source=SOURCE, resampling="nearest"),
            ),
            expression="a",
            grid=CustomRasterGrid(kind="custom", crs=f"EPSG:{epsg}", pixelSize=(1, 1)),
        ),
        selectedBounds=selected_bounds if area is None else None,
        catalogSelection=area.selection if area is not None else None,
    )
    sources = RasterCalculatorSources({"a": source}, area)
    plan = plan_calculator_grid(
        sources, QueuedRasterCalculator(request=request, polygonArea=None)
    )
    result = calculate_raster(sources, plan, tmp_path, RasterAggregateLimits())
    assert result.valid_pixels == 1790
    with rasterio.open(tmp_path / "result.tif") as output:
        assert output.transform == from_origin(-179, 3, 1, 1)
        assert output.crs == CRS.from_epsg(epsg)
        np.testing.assert_array_equal(
            output.read(1), np.tile(np.arange(2, 360), (5, 1))
        )


def test_custom_grid_accepts_equivalent_crs_in_published_tiff(tmp_path: Path) -> None:
    """Publish a NAD83 grid after GDAL normalizes its stored CRS definition."""
    source = write_source(
        tmp_path / "source.tif",
        np.ones((10, 10), dtype="uint8"),
        transform=from_origin(-124, 46, 0.1, 0.1),
    )
    request = RasterCalculatorRequest(
        calculation=RasterFormulaInput(
            layers=(
                RasterFormulaLayer(alias="a", source=SOURCE, resampling="nearest"),
            ),
            expression="a",
            grid=CustomRasterGrid(
                kind="custom", crs="EPSG:4269", pixelSize=(0.25, 0.25)
            ),
        ),
        selectedBounds=Wgs84Bounds(west=-124, south=45, east=-123, north=46),
    )
    sources = RasterCalculatorSources({"a": source}, None)
    plan = plan_calculator_grid(
        sources, QueuedRasterCalculator(request=request, polygonArea=None)
    )
    result = calculate_raster(sources, plan, tmp_path, RasterAggregateLimits())
    assert result.valid_pixels == 16
    with rasterio.open(tmp_path / "result.tif") as output:
        assert output.crs == CRS.from_epsg(4269)
        assert output.transform == from_origin(-124, 46, 0.25, 0.25)
        np.testing.assert_array_equal(output.read(1), np.ones((4, 4)))


@pytest.fixture
def survey_reference(
    tmp_path: Path, request: pytest.FixtureRequest
) -> tuple[Path, float, float, int | None]:
    """Write independent GeoTIFF keys for a survey grid with a known longitude origin.

    Args:
        tmp_path: Directory for the reference raster.
        request: Angular unit code, units per degree, optional vertical EPSG code,
            and numeric, ESRI, registered Paris or Clarke datum-shift encoding.
            Numeric references may include private or shared citation text.

    Returns:
        Source path, units per degree, meridian in degrees, and vertical CRS code.
    """
    angular_code, factor, vertical, encoding = request.param
    meridian = {
        "numeric": 2.137,
        "large-private-text": 2.137,
        "shared-citations": 2.137,
        "helmert": 2.137,
        "esri": -17.123,
        "paris": 2.33722917,
    }[encoding]
    private_text = "x" * 65_399 + "|" if encoding == "large-private-text" else ""
    geographic_citation = "GCS Name = Local survey CRS|Primem = Survey prime meridian|"
    if encoding == "helmert":
        geographic_citation += "Datum = Survey datum|Ellipsoid = Clarke 1880 (IGN)|"
    if encoding == "shared-citations":
        geographic_citation += "Comments = " + "x" * 33_200 + "|"
    citation = private_text + geographic_citation
    keys = [
        (1024, 0, 1, 32767 if encoding == "esri" else 2),
        (1025, 0, 1, 2 if vertical else 1),
        (2048, 0, 1, 32767),
        (2049, 34737, len(geographic_citation), len(private_text)),
        (2050, 0, 1, 32767 if encoding == "helmert" else 6326),
        (2051, 0, 1, 8903 if encoding == "paris" else 32767),
        (2054, 0, 1, angular_code),
        (2056, 0, 1, 7011 if encoding == "helmert" else 7030),
    ]
    doubles = [meridian * factor]
    if encoding != "paris":
        keys.append((2061, 34736, 1, 0))
    if encoding == "helmert":
        keys.append((2062, 34736, 3, len(doubles)))
        doubles.extend((-168, -60, 320))
    if encoding == "esri":
        projection = (
            'ESRI PE String = GEOGCS["Survey",DATUM["D_WGS_1984",'
            'SPHEROID["WGS_1984",6378137,298.257223563]],'
            f'PRIMEM["Survey",{meridian * factor}],UNIT["Grad",{math.pi / 200}]]|'
        )
        keys.append((3073, 34737, len(projection), len(citation)))
        citation += projection
    if vertical:
        label = "Survey control|"
        keys.append((3073, 34737, len(label), len(citation)))
        citation += label
        keys.append((4096, 0, 1, vertical))
    if private_text:
        keys.append((32768, 34737, len(private_text), 0))
    if encoding == "shared-citations":
        keys.append((1026, 34737, len(geographic_citation), 0))
    directory = (
        1,
        1,
        1,
        len(keys),
        *(value for entry in sorted(keys) for value in entry),
    )
    source = tmp_path / "survey.tif"
    tifffile.imwrite(
        source,
        np.arange(52, dtype="int16").reshape(4, 13),
        metadata=None,
        bigtiff=angular_code == 9103,
        byteorder=">",
        extratags=[
            (33550, "d", 3, (0.01 * factor, 0.01 * factor, 0), False),
            (
                33922,
                "d",
                6,
                (
                    0,
                    0,
                    0,
                    (-4.305 if vertical else -4.31) * factor,
                    (48.365 if vertical else 48.37) * factor,
                    0,
                ),
                False,
            ),
            (34735, "H", len(directory), directory, False),
            (34736, "d", len(doubles), doubles, False),
            (34737, "s", 0, citation, False),
        ],
    )
    return source, factor, meridian, vertical


@pytest.mark.parametrize(
    "survey_reference", [(9105, 1 / 0.9, None, "numeric")], indirect=True
)
def test_catalog_keeps_the_crs_selected_by_gdal(
    tmp_path: Path, survey_reference: tuple[Path, float, float, int | None]
) -> None:
    """Index the CRS from an authoritative PAM sidecar over different embedded keys.

    Args:
        tmp_path: Catalog directory containing the source and its sidecar.
        survey_reference: A TIFF with its own numeric longitude origin.
    """
    source, *_ = survey_reference
    source.with_suffix(".tif.aux.xml").write_text(
        f"<PAMDataset><SRS>{ProjCRS.from_epsg(4807).to_wkt()}</SRS></PAMDataset>",
        encoding="utf-8",
    )
    assert build_stac_item(tmp_path, source)["properties"]["proj:epsg"] == 4807
    with (
        rasterio.Env(OSR_WKT_FORMAT="WKT2_2019"),
        rasterio.open(source, GEOREF_SOURCES="INTERNAL") as embedded,
    ):
        native_wkt = embedded.crs.to_wkt(version="WKT2_2019")
    sidecar = source.with_suffix(".tif.aux.xml")
    sidecar.write_text(
        f"<PAMDataset><SRS>{native_wkt}</SRS></PAMDataset>", encoding="utf-8"
    )
    assert build_stac_item(tmp_path, source)["bbox"][0] == pytest.approx(-4.31 + 1.9233)
    with rasterio.Env(GDAL_GEOREF_SOURCES="INTERNAL,PAM"):
        assert build_stac_item(tmp_path, source)["bbox"][0] == pytest.approx(
            -4.31 + 2.137
        )
    sidecar.write_text(
        '<PAMDataset><PAMRasterBand band="1"><Metadata><MDI key="STATISTICS_MINIMUM">0</MDI>'
        "</Metadata></PAMRasterBand></PAMDataset>",
        encoding="utf-8",
    )
    assert build_stac_item(tmp_path, source)["bbox"][0] == pytest.approx(-4.31 + 2.137)


@pytest.mark.parametrize(
    "survey_reference",
    [
        (9105, 1 / 0.9, None, "numeric"),
        (9103, 60, None, "numeric"),
        (9103, 60, None, "paris"),
        (9101, math.pi / 180, None, "paris"),
        pytest.param((9105, 1 / 0.9, 5720, "helmert"), id="bound-height"),
    ],
    indirect=True,
)
def test_numeric_meridian_locates_reference_and_warped_samples(
    tmp_path: Path, survey_reference: tuple[Path, float, float, int | None]
) -> None:
    """Plan the matched grid and warp its actual cells at the surveyed longitude.

    Args:
        tmp_path: Calculation directory.
        survey_reference: Numeric GeoKeys written independently of GDAL's CRS encoder.
    """
    source, factor, meridian, _ = survey_reference
    calculation = RasterFormulaInput(
        layers=(RasterFormulaLayer(alias="a", source=SOURCE, resampling="nearest"),),
        expression="a",
        grid=MatchRasterGrid(kind="match", alias="a"),
    )
    bounds = Wgs84Bounds(
        west=-4.308 + meridian, south=48.332, east=-4.181 + meridian, north=48.368
    )
    sources = RasterCalculatorSources({"a": source}, None)
    request = RasterCalculatorRequest(calculation=calculation, selectedBounds=bounds)
    spec = plan_calculator_grid(
        sources, QueuedRasterCalculator(request=request, polygonArea=None)
    )
    pm = ProjCRS.from_wkt(spec.grid.crs).prime_meridian
    assert math.degrees(pm.longitude * pm.unit_conversion_factor) == pytest.approx(
        meridian
    )
    assert spec.grid.transform == pytest.approx(
        tuple(
            from_origin(-4.31 * factor, 48.37 * factor, 0.01 * factor, 0.01 * factor)
        )[:6]
    )
    assert read_raster_pixel(source, -4.305 + meridian, 48.365).value == 0
    custom = calculation.model_copy(
        update={
            "grid": CustomRasterGrid(
                kind="custom", crs="EPSG:4326", pixelSize=(0.01, 0.01)
            )
        }
    )
    request = RasterCalculatorRequest(calculation=custom, selectedBounds=bounds)
    spec = plan_calculator_grid(
        sources, QueuedRasterCalculator(request=request, polygonArea=None)
    )
    result = calculate_raster(sources, spec, tmp_path, RasterAggregateLimits())
    with rasterio.open(tmp_path / result.filename) as output:
        np.testing.assert_array_equal(
            output.read(1, masked=True).compressed(), np.arange(52)
        )


@pytest.mark.parametrize(
    "survey_reference",
    [
        pytest.param((9102, 1, None, "numeric"), id="degrees"),
        pytest.param((9103, 60, None, "numeric"), id="arcminutes"),
        pytest.param((9105, 1 / 0.9, 5720, "numeric"), id="height"),
        (9105, 1 / 0.9, None, "esri"),
        pytest.param(
            (9105, 1 / 0.9, None, "large-private-text"), id="large-private-text"
        ),
        pytest.param((9105, 1 / 0.9, None, "shared-citations"), id="shared-citations"),
    ],
    indirect=True,
)
def test_published_survey_grid_preserves_numeric_meridian_and_height(
    tmp_path: Path, survey_reference: tuple[Path, float, float, int | None]
) -> None:
    """Publish the surveyed ground positions, CRS citations and optional height reference.

    Args:
        tmp_path: Calculation directory.
        survey_reference: Independently encoded reference and native angular scale.
    """
    source, factor, meridian, vertical = survey_reference
    request = RasterCalculatorRequest(
        calculation=RasterFormulaInput(
            layers=(
                RasterFormulaLayer(alias="a", source=SOURCE, resampling="nearest"),
            ),
            expression="a",
            grid=MatchRasterGrid(kind="match", alias="a"),
        ),
        selectedBounds=Wgs84Bounds(
            west=-4.308 + meridian, south=48.332, east=-4.181 + meridian, north=48.368
        ),
    )
    sources = RasterCalculatorSources({"a": source}, None)
    spec = plan_calculator_grid(
        sources, QueuedRasterCalculator(request=request, polygonArea=None)
    )
    result = calculate_raster(sources, spec, tmp_path, RasterAggregateLimits())
    destination = tmp_path / result.filename
    with (
        tifffile.TiffFile(source) as reference,
        tifffile.TiffFile(destination) as output,
    ):
        keys = output.pages[0].geotiff_tags
        source_keys = reference.pages[0].geotiff_tags
        assert keys["GeogCitationGeoKey"] == source_keys["GeogCitationGeoKey"]
        assert keys.get("GTCitationGeoKey") == source_keys.get("GTCitationGeoKey")
        assert keys["GeogPrimeMeridianLongGeoKey"] == pytest.approx(meridian * factor)
        assert keys.get("VerticalCSTypeGeoKey") == vertical
        assert keys["GTRasterTypeGeoKey"] == 1
    with (
        rasterio.Env(OSR_WKT_FORMAT="WKT2_2019"),
        rasterio.open(destination) as result_grid,
    ):
        published_crs = ProjCRS.from_wkt(result_grid.crs.to_wkt(version="WKT2_2019"))
        assert published_crs.equals(
            ProjCRS.from_wkt(spec.grid.crs), ignore_axis_order=True
        )
        if vertical:
            assert published_crs.sub_crs_list[-1].to_epsg() == vertical
        assert result_grid.units == ("unknown" if vertical else None,)
        np.testing.assert_array_equal(result_grid.read(1), np.arange(52).reshape(4, 13))
    assert read_raster_pixel(destination, -4.185 + meridian, 48.335).value == 51
    assert result.valid_pixels == 52
    expected_bounds = (-4.31 + meridian, 48.33, -4.18 + meridian, 48.37)
    geographic = write_source(
        tmp_path / "wgs84.tif",
        np.arange(52, dtype="int16").reshape(4, 13),
        transform=from_origin(expected_bounds[0], expected_bounds[3], 0.01, 0.01),
    )
    for path in (source, destination):
        assert describe_raster_data(path)["bounds"] == pytest.approx(expected_bounds)
        assert build_stac_item(tmp_path, path)["bbox"] == pytest.approx(expected_bounds)
        paired = read_raster_paired_statistics(path, geographic, None)
        assert paired.paired_sample_count > 0
        assert (paired.x_minimum, paired.x_maximum) == (
            paired.y_minimum,
            paired.y_maximum,
        )


@pytest.mark.parametrize(
    "survey_reference", [(9105, 1 / 0.9, 5720, "helmert")], indirect=True
)
def test_matched_survey_retains_datum_shift_and_height(
    tmp_path: Path, survey_reference: tuple[Path, float, float, int | None]
) -> None:
    """Publish and reopen a measured grid requiring both a Helmert shift and a height CRS.

    Args:
        tmp_path: Directory for the matched COG.
        survey_reference: Independent Clarke 1880 (IGN) GeoKeys with a three-parameter shift.
    """
    source, _, _, vertical = survey_reference
    to_wgs84 = Transformer.from_crs(
        "+proj=longlat +ellps=clrk80ign +pm=2.137 +towgs84=-168,-60,320 +type=crs",
        4326,
        always_xy=True,
    )
    west, south, east, north = to_wgs84.transform_bounds(-4.308, 48.332, -4.181, 48.368)
    request = RasterCalculatorRequest(
        calculation=RasterFormulaInput(
            layers=(
                RasterFormulaLayer(alias="a", source=SOURCE, resampling="nearest"),
            ),
            expression="a",
            grid=MatchRasterGrid(kind="match", alias="a"),
        ),
        selectedBounds=Wgs84Bounds(west=west, south=south, east=east, north=north),
    )
    sources = RasterCalculatorSources({"a": source}, None)
    spec = plan_calculator_grid(
        sources, QueuedRasterCalculator(request=request, polygonArea=None)
    )
    result = calculate_raster(sources, spec, tmp_path, RasterAggregateLimits())
    with (
        rasterio.Env(OSR_WKT_FORMAT="WKT2_2019"),
        rasterio.open(tmp_path / result.filename) as output,
    ):
        published = ProjCRS.from_wkt(output.crs.to_wkt(version="WKT2_2019"))
        horizontal, height = published.sub_crs_list
        assert horizontal.is_bound and height.to_epsg() == vertical
        np.testing.assert_array_equal(output.read(1), np.arange(52).reshape(4, 13))
        ground = Transformer.from_crs(published, 4326, always_xy=True)
        for row, column in ((0, 0), (3, 12)):
            native_x, native_y = output.xy(row, column)
            expected = to_wgs84.transform(-4.305 + column * 0.01, 48.365 - row * 0.01)
            assert ground.transform(native_x, native_y) == pytest.approx(
                expected, abs=1e-8
            )


@pytest.mark.parametrize(
    ("width", "meridian", "geokeys", "unit"),
    [
        (4, "paris", "ESRI_PE", "grad"),
        (1537, "paris", "ESRI_PE", "grad"),
        (4, "paris", "STANDARD", "grad"),
        (1537, "-17.123", "ESRI_PE", "grad"),
        (4, "greenwich", "ESRI_PE", "degree"),
        (4, "rome", "ESRI_PE", "degree"),
    ],
)
def test_published_raster_keeps_reference_longitudes(
    tmp_path: Path, width: int, meridian: str, geokeys: str, unit: str
) -> None:
    """Reuse a published raster without changing its longitude origin or cell values.

    Args:
        tmp_path: Reference GeoTIFF and two independent calculator runs.
        width: Number of columns, exercising single-tile and overview-bearing COGs.
        meridian: A registered meridian name or a custom longitude in degrees.
        geokeys: The reference file's GeoTIFF encoding.
        unit: Angular unit of the reference grid.
    """
    definition = ProjCRS.from_proj4(
        f"+proj=longlat +datum=WGS84 +pm={meridian}"
    ).to_json_dict()
    if meridian == "greenwich":
        definition = ProjCRS.from_user_input("OGC:CRS84").to_json_dict()
    radians_per_unit = math.pi / 200 if unit == "grad" else math.radians(1)
    for axis in definition["coordinate_system"]["axis"]:
        axis["unit"] = {
            "type": "AngularUnit",
            "name": unit,
            "conversion_factor": radians_per_unit,
        }
    crs = CRS.from_wkt(ProjCRS.from_json_dict(definition).to_wkt())
    transform = from_origin(-5, 54, 0.001, 0.001)
    values = np.arange(3 * width, dtype="float64").reshape(3, width)
    values[1, 1] = np.nan
    source = tmp_path / "reference.tif"
    with rasterio.open(
        source,
        "w",
        driver="GTiff",
        width=width,
        height=3,
        count=1,
        dtype="float64",
        crs=crs,
        transform=transform,
        nodata=np.nan,
        GEOTIFF_KEYS_FLAVOR=geokeys,
    ) as reference:
        reference.write(values, 1)
    # An admitted file's embedded CRS is the authority for grid matching.
    with rasterio.Env(OSR_WKT_FORMAT="WKT2_2019"), rasterio.open(source) as reference:
        admitted = reference.crs.to_wkt(version="WKT2_2019")
    if geokeys == "STANDARD":
        # A numeric GeoKey gives longitude in grads, irrespective of GDAL's
        # WKT interpretation of the same number.
        with tifffile.TiffFile(source) as reference:
            stored_grads = reference.pages[0].geotiff_tags[
                "GeogPrimeMeridianLongGeoKey"
            ]
        expected = ProjCRS.from_wkt(admitted).to_json_dict()
        expected["datum"]["prime_meridian"]["longitude"] = stored_grads * 0.9
        admitted = ProjCRS.from_json_dict(expected).to_wkt()
    if (meridian, geokeys) == ("paris", "ESRI_PE"):
        assert CRS.from_wkt(admitted) == crs
    elif meridian != "greenwich":
        assert ProjCRS.from_wkt(admitted).prime_meridian.longitude != 0
    to_wgs84 = Transformer.from_crs(admitted, 4326, always_xy=True)
    west, south = to_wgs84.transform(*transform * (0.25, 2.75))
    east, north = to_wgs84.transform(*transform * (width - 0.25, 0.25))
    request = RasterCalculatorRequest(
        calculation=RasterFormulaInput(
            layers=(
                RasterFormulaLayer(alias="a", source=SOURCE, resampling="nearest"),
            ),
            expression="a",
            grid=MatchRasterGrid(kind="match", alias="a"),
        ),
        selectedBounds=Wgs84Bounds(west=west, south=south, east=east, north=north),
    )
    for run in ("first", "reuse"):
        directory = tmp_path / run
        directory.mkdir()
        sources = RasterCalculatorSources({"a": source}, None)
        spec = plan_calculator_grid(
            sources, QueuedRasterCalculator(request=request, polygonArea=None)
        )
        if geokeys == "STANDARD":
            assert ProjCRS.from_wkt(spec.grid.crs).equals(
                ProjCRS.from_wkt(admitted), ignore_axis_order=True
            )
        else:
            assert CRS.from_wkt(spec.grid.crs) == CRS.from_wkt(admitted)
        result = calculate_raster(sources, spec, directory, RasterAggregateLimits())
        source = directory / "result.tif"
        with (
            rasterio.Env(OSR_WKT_FORMAT="WKT2_2019"),
            rasterio.open(source, GEOREF_SOURCES="INTERNAL") as output,
        ):
            if geokeys == "STANDARD":
                assert ProjCRS.from_wkt(output.crs.to_wkt(version="WKT2_2019")).equals(
                    ProjCRS.from_wkt(admitted), ignore_axis_order=True
                )
            else:
                assert output.crs == CRS.from_wkt(admitted)
            assert output.transform == transform
            assert output.tags(ns="IMAGE_STRUCTURE")["LAYOUT"] == "COG"
            assert output.overviews(1) == ([] if width == 4 else [2, 4])
            assert output.files == [str(source)]
            assert result.valid_pixels == values.size - 1
            np.testing.assert_array_equal(output.read(1), values)
        for column in (0, width - 1):
            longitude, latitude = to_wgs84.transform(*transform * (column + 0.5, 0.5))
            picked = read_raster_pixel(source, longitude, latitude)
            assert (picked.row, picked.column, picked.value) == (
                0,
                column,
                values[0, column],
            )
        with tifffile.TiffFile(source) as published:
            pm = ProjCRS.from_wkt(admitted).prime_meridian
            expected = pm.longitude * pm.unit_conversion_factor / radians_per_unit
            assert published.pages[0].geotiff_tags.get(
                "GeogPrimeMeridianLongGeoKey", 0
            ) == pytest.approx(expected)
        if width > 512:
            from osgeo import gdal
            from osgeo_utils.samples.validate_cloud_optimized_geotiff import validate

            with gdal.ExceptionMgr(), gdal.Open(str(source)) as cog:
                _, errors, _ = validate(cog, full_check=True)
            assert errors == []


@pytest.mark.parametrize(
    ("method", "pixel_size", "source_left", "expected"),
    [
        ("nearest", 0.02, 0, [[6, 12], [7, 16]]),
        ("overview", 0.02, 0, [[6, 12], [7, 16]]),
        # No pyramid. A virtual 1x1 sample at the source center gives 4.
        # Warping the original directly to the shifted output center gives 3.
        ("overview", 0.04, 0.004, [[4]]),
        ("mean", 0.02, 0, [[3, 9], [4, 7]]),
        ("min", 0.02, 0, [[2, 8], [3, 4]]),
        ("max", 0.02, 0, [[6, 12], [7, 16]]),
        ("mode", 0.02, 0, [[2, 8], [3, 4]]),
        (
            "nearest",
            0.01,
            -0.0025,
            [[2, 2, 8, 8], [2, 6, 8, 12], [3, 3, 4, 4], [3, 7, 4, 16]],
        ),
    ],
)
def test_calculator_custom_grid_uses_the_layer_method(
    tmp_path: Path,
    method: str,
    pixel_size: float,
    source_left: float,
    expected: list[list[int]],
) -> None:
    """Warp fractional offsets and changed cell sizes with the requested resampling.

    Args:
        tmp_path: Directory for source and result GeoTIFFs.
        method: Calculator resampling selection.
        pixel_size: Square output-cell size in degrees.
        source_left: Longitude of the input's western edge.
        expected: Stored values at the output cell centers.
    """
    transform = from_origin(source_left, 0.04, 0.01, 0.01)
    source = write_source(
        tmp_path / "source.tif",
        np.array(
            [[2, 2, 8, 8], [2, 6, 8, 12], [3, 3, 4, 4], [3, 7, 4, 16]], dtype="int16"
        ),
        transform=transform,
    )
    calculation = RasterFormulaInput.model_validate(
        {
            "layers": [{"alias": "a", "source": SOURCE, "resampling": method}],
            "expression": "a",
            "grid": {
                "kind": "custom",
                "crs": "EPSG:4326",
                "pixelSize": [pixel_size, pixel_size],
            },
        }
    )
    request = RasterCalculatorRequest(
        calculation=calculation,
        selectedBounds=Wgs84Bounds(west=0, south=0, east=0.04, north=0.04),
    )
    sources = RasterCalculatorSources({"a": source}, None)
    plan = plan_calculator_grid(
        sources, QueuedRasterCalculator(request=request, polygonArea=None)
    )
    with patch.object(gdal, "Warp", wraps=gdal.Warp) as warp:
        calculate_raster(sources, plan, tmp_path, RasterAggregateLimits())
    assert warp.call_count == 1
    with rasterio.open(tmp_path / "result.tif") as output:
        assert output.transform == from_origin(0, 0.04, pixel_size, pixel_size)
        np.testing.assert_allclose(output.read(1), expected)


def test_bilinear_uses_source_neighbours_at_the_area_edge(tmp_path: Path) -> None:
    """Retain source samples just outside the area while warping its output cells."""
    ramp = (np.arange(4)[:, None] * 10 + np.arange(4)[None, :]).astype("int16")
    source = write_source(
        tmp_path / "ramp.tif", ramp, transform=from_origin(-0.0025, 0.0325, 0.01, 0.01)
    )
    request = RasterCalculatorRequest(
        calculation=RasterFormulaInput(
            layers=(
                RasterFormulaLayer(alias="a", source=SOURCE, resampling="bilinear"),
            ),
            expression="a",
            grid=CustomRasterGrid(
                kind="custom", crs="EPSG:4326", pixelSize=(0.01, 0.01)
            ),
        ),
        selectedBounds=Wgs84Bounds(west=0, south=0, east=0.03, north=0.03),
    )
    sources = RasterCalculatorSources({"a": source}, None)
    plan = plan_calculator_grid(
        sources, QueuedRasterCalculator(request=request, polygonArea=None)
    )
    calculate_raster(sources, plan, tmp_path, RasterAggregateLimits())
    with rasterio.open(tmp_path / "result.tif") as output:
        np.testing.assert_allclose(output.read(1), ramp[:3, :3] + 2.75)


@pytest.mark.parametrize(
    ("sample", "expression", "code"),
    [
        (-9999, "a", "no_shared_raster_coverage"),
        (-9999, "sum_available(a,a)", "no_shared_raster_coverage"),
        (1, "sum_available(a,a/0)", "no_valid_calculator_values"),
        (1, "a / 0", "no_valid_calculator_values"),
        (-9999, "area_max(a)", "no_shared_raster_coverage"),
        (-9999, "area_min(a)", "no_shared_raster_coverage"),
        (-9999, "area_count(a)", "no_shared_raster_coverage"),
        (7, "(a - area_mean(a)) / area_stdev(a)", "no_valid_calculator_values"),
        (0, "a / area_max(a)", "no_valid_calculator_values"),
        (
            7,
            "(a - area_min(a)) / (area_max(a) - area_min(a))",
            "no_valid_calculator_values",
        ),
    ],
)
def test_calculator_distinguishes_missing_coverage_from_invalid_arithmetic(
    tmp_path: Path, sample: int, expression: str, code: str
) -> None:
    """Report the reason an entire run would contain only NoData cells."""
    source = write_source(
        tmp_path / "source.tif",
        np.full((2, 2), sample, dtype="int16"),
        nodata=-9999,
        transform=from_origin(0, 0.02, 0.01, 0.01),
    )
    request = RasterCalculatorRequest(
        calculation=RasterFormulaInput(
            layers=(
                RasterFormulaLayer(alias="a", source=SOURCE, resampling="nearest"),
            ),
            expression=expression,
            grid=CustomRasterGrid(
                kind="custom", crs="EPSG:4326", pixelSize=(0.01, 0.01)
            ),
        ),
        selectedBounds=Wgs84Bounds(west=0, south=0, east=0.02, north=0.02),
    )
    sources = RasterCalculatorSources({"a": source}, None)
    plan = plan_calculator_grid(
        sources, QueuedRasterCalculator(request=request, polygonArea=None)
    )
    with pytest.raises(ProcessingError) as error:
        calculate_raster(sources, plan, tmp_path, RasterAggregateLimits())
    assert error.value.code == code
    assert not (tmp_path / "result.tif").exists()
    assert not list(tmp_path.rglob("*.vrt"))
    assert not list(tmp_path.rglob("polygon-mask.tif"))

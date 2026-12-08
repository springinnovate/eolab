"""Check outlet snapping, drainage divides, exact conversion areas and published maps."""

import csv
import json
from pathlib import Path

from affine import Affine
import fiona
import numpy as np
from numpy.typing import NDArray
from pyproj import Transformer
import pytest
import rasterio
from rasterio.transform import from_origin
from shapely.geometry import Point, box, mapping
from shapely.geometry.base import BaseGeometry

from catalog_selection_support import write_selection
from eolab_app.catalog_selection import VectorFilter
from eolab_app.processing.aggregate_models import RasterAggregateLimits
from eolab_app.processing.forest_runoff import ForestStormSources
from eolab_app.processing.model_definitions import ModelRegistry
from eolab_app.processing.models import ProcessingError
from eolab_app.processing.outlet_routing import (
    selected_outlet_point,
    snap_river_outlet,
    upstream_cells,
)
from eolab_app.processing.outlet_runoff import (
    OutletStormInputs,
    OutletStormPlan,
    OutletStormSources,
    calculate_outlet_runoff,
)


def write_outlet_grid(
    path: Path, values: NDArray[np.uint8 | np.uint32], transform: Affine
) -> Path:
    """Write a WGS84 class, drainage or accumulation fixture with its native missing value.

    Args:
        path: Destination GeoTIFF.
        values: Single-band byte classes or unsigned 32-bit cell counts.
        transform: Transform from cell corners to WGS84 coordinates.

    Returns:
        The fixture's raster path.
    """
    with rasterio.open(
        path,
        "w",
        driver="GTiff",
        width=values.shape[1],
        height=values.shape[0],
        count=1,
        dtype=values.dtype,
        crs="EPSG:4326",
        transform=transform,
        nodata=int(np.iinfo(values.dtype).max),
    ) as ds:
        ds.write(values, 1)
    return path


@pytest.mark.parametrize(
    "restoration", ["inside", "small", "over_divide", "whole_study"]
)
def test_outlet_volume_and_published_footprint(
    tmp_path: Path, restoration: str
) -> None:
    """Integrate ground area independently on both sides of a synthetic drainage divide.

    Args:
        tmp_path: Original rasters, vectors and attempt outputs.
        restoration: A partial upstream polygon, a separate drainage basin, or all study land.
    """
    coarse, fine = from_origin(0, 0.03, 0.01, 0.01), from_origin(0, 0.03, 0.005, 0.005)
    d8 = write_outlet_grid(
        tmp_path / "dir.tif",
        np.array([[4, 4, 4], [4, 4, 4], [1, 0, 0]], dtype="uint8"),
        coarse,
    )
    acc = write_outlet_grid(
        tmp_path / "acc.tif",
        np.array([[1, 1, 1], [2, 2, 2], [3, 6, 3]], dtype="uint32"),
        coarse,
    )
    codes = np.full((6, 6), 130, dtype="uint8")
    groups = np.full((6, 6), 2, dtype="uint8")
    codes[0, 0], groups[1, 0] = 210, 255
    cover = write_outlet_grid(tmp_path / "cover.tif", codes, fine)
    soil = write_outlet_grid(tmp_path / "soil.tif", groups, fine)
    study_poly = box(0.008, 0, 0.03, 0.03)
    scenario = {
        "inside": box(0.005, 0.0125, 0.009, 0.0175),
        "small": box(0.01, 0.01, 0.01005, 0.01005),
        "over_divide": box(0.021, 0.005, 0.029, 0.025),
        "whole_study": None,
    }[restoration]
    study = write_selection(tmp_path / "study.gpkg", [mapping(study_poly)])
    forest = (
        write_selection(tmp_path / "forest.gpkg", [mapping(scenario)])
        if scenario is not None
        else None
    )
    # The requested point is across the divide. The larger upstream count wins inside the search circle.
    point = write_selection(tmp_path / "point.gpkg", [mapping(Point(0.023, 0.005))])
    recipe = ModelRegistry.load_installed().get("outlet-storm-runoff", "1.0.0")
    fixed = recipe.steps[0].inputs
    inputs = OutletStormInputs(
        area=study.selection,
        forest_area=forest.selection if forest else None,
        landscape=fixed["landscape"].value,
        routing=fixed["routing"].value,
        outlet=point.selection,
        radius_km=1,
        rainfall_mm=50,
    )
    sources = OutletStormSources(
        ForestStormSources(cover, soil, study, forest), d8, acc, point
    )
    result = calculate_outlet_runoff(
        sources, OutletStormPlan(inputs=inputs), tmp_path, RasterAggregateLimits()
    )

    projection = Transformer.from_crs(4326, 6933, always_xy=True)

    def square_metres(polygon: BaseGeometry) -> float:
        """Measure an axis-aligned rectangle in equal-area metres.

        Args:
            polygon: Expected intersection of lat-lon rectangles, possibly empty.

        Returns:
            Ground area in square metres.
        """
        if polygon.is_empty:
            return 0
        west, south, east, north = projection.transform_bounds(*polygon.bounds)
        return (north - south) * (east - west)

    basin = box(0, 0, 0.02, 0.03)
    assessed = square_metres(basin) - square_metres(box(0, 0.02, 0.005, 0.03))
    converted = basin.intersection(study_poly)
    if scenario is not None:
        converted = converted.intersection(scenario)
    planted = square_metres(converted)
    retention = 25400 / np.array([71, 59]) - 254
    current, new = (50 - 0.2 * retention) ** 2 / (50 + 0.8 * retention)
    baseline, change = current * assessed / 1000, (new - current) * planted / 1000
    with (tmp_path / result.result_name).open(encoding="utf-8", newline="") as stream:
        rows = list(csv.DictReader(stream))
    assert [float(row["value"]) for row in rows] == pytest.approx(
        [baseline, baseline + change, change, assessed / 1e4, planted / 1e4], rel=2e-7
    )
    assert all("upstream" in row["label"] for row in rows[:3])
    if restoration == "small":
        displayed_depth = rows[2]["expression"].split("land ")[-1].split(" mm")[0]
        assert float(displayed_depth) == pytest.approx(
            1000 * change / assessed, rel=0.01
        )
    outputs = {
        entry.name: tmp_path / entry.storage_name for entry in result.additional_outputs
    }
    with rasterio.open(outputs["catchment"]) as ds:
        assert ds.tags(ns="IMAGE_STRUCTURE")["LAYOUT"] == "COG"
        assert ds.transform == coarse
        np.testing.assert_array_equal(ds.read(1), np.ones((3, 2)))
    with fiona.open(outputs["locations"], layer="outlets") as features:
        requested, snapped = list(features)
        assert requested.properties["location"] == "Requested"
        assert requested.properties["distance_m"] == 0.0
        assert tuple(requested.geometry.coordinates) == pytest.approx((0.023, 0.005))
        assert tuple(snapped.geometry.coordinates) == pytest.approx((0.015, 0.005))
        assert 880 < snapped.properties["distance_m"] < 900
    meta = json.loads((tmp_path / "provenance.json").read_text())
    assert meta["upstreamCells"] == meta["outlet"]["accumulation"] == 6


def test_filtered_point_and_source_errors(tmp_path: Path) -> None:
    """Respect the original point filter and reject ambiguous or non-point selections.

    Args:
        tmp_path: Filtered real GeoPackage sources.
    """
    points = [mapping(Point(1, 2)), mapping(Point(3, 4))]
    two = write_selection(tmp_path / "two.gpkg", points, values=[1, 2])
    with pytest.raises(ProcessingError, match="exactly one"):
        selected_outlet_point(two)
    one = write_selection(
        tmp_path / "one.gpkg",
        points,
        values=[1, 2],
        candidate=VectorFilter(
            enabled=True, rules=[{"field": "selected", "operator": "eq", "value": 2}]
        ),
    )
    assert selected_outlet_point(one) == pytest.approx((3, 4))
    polygon = write_selection(tmp_path / "wrong.gpkg", [mapping(box(0, 0, 1, 1))])
    with pytest.raises(ProcessingError, match="one point"):
        selected_outlet_point(polygon)


def test_snap_across_date_line(tmp_path: Path) -> None:
    """Choose a nearby high-accumulation cell across the WGS84 longitude seam.

    Args:
        tmp_path: Global fixture with two candidate drainage cells near 180 degrees.
    """
    counts = np.full((1, 360), np.iinfo(np.uint32).max, dtype="uint32")
    counts[0, 0], counts[0, -1] = 9, 2
    path = write_outlet_grid(
        tmp_path / "seam.tif", counts, from_origin(-180, 0.5, 1, 1)
    )
    with rasterio.open(path) as dataset:
        outlet = snap_river_outlet(dataset, (179.9, 0), 80)
        assert outlet.snapped == pytest.approx((-179.5, 0))
        assert 66_000 < outlet.distance_m < 67_000
        assert snap_river_outlet(dataset, (179.9, 0), 0).column == 359


def test_full_trace_extends_past_first_window(tmp_path: Path) -> None:
    """Follow 260 cells beyond the initial read, retaining an upstream side branch and true NoData.

    Args:
        tmp_path: Narrow routing grid crossing multiple read windows.
    """
    direction = np.ones((2, 260), dtype="uint8")
    direction[0, -1] = 0
    direction[1] = 255
    direction[1, 100] = 64
    counts = np.full((2, 260), np.iinfo(np.uint32).max, dtype="uint32")
    counts[0] = np.arange(1, 261)
    counts[0, 100:] += 1
    counts[1, 100] = 1
    transform = from_origin(0, 0.02, 0.01, 0.01)
    direction_file = write_outlet_grid(tmp_path / "dir.tif", direction, transform)
    count_file = write_outlet_grid(tmp_path / "acc.tif", counts, transform)
    with rasterio.open(direction_file) as d8, rasterio.open(count_file) as acc:
        outlet = snap_river_outlet(acc, (2.599, 0.019), 0)
        assert (outlet.row, outlet.column) == (0, 259)
        window, mask = upstream_cells(d8, outlet)
        assert (window.width, window.height) == (260, 2)
        np.testing.assert_array_equal(mask, direction != 255)
        assert mask.sum() == outlet.accumulation == 261
        with pytest.raises(ProcessingError, match="No mapped"):
            snap_river_outlet(acc, (10, 10), 1)
        with pytest.raises(ProcessingError, match="No mapped"):
            snap_river_outlet(acc, (0.005, 0.005), 0)

"""Exact annotation polygon inputs at the Processing and raster boundaries."""

import csv
import json
from itertools import count
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import numpy as np
import pytest
from pydantic import ValidationError
from rasterio.transform import from_origin
from rasterio.windows import Window

from catalog_selection_support import write_selection
from raster_source_support import SOURCE
from eolab_app.vector.filters import VectorFilter
from eolab_app.processing import artifacts, polygon_statistics
from eolab_app.raster.reader import RasterDataset
from eolab_app.processing.polygon_statistics import PolygonStatisticsPlan, calculate_polygon_statistics
from eolab_app.processing.aggregate_models import AggregateArea
from eolab_app.polygon_areas import PolygonSummaryInput
from eolab_app.processing.raster_aggregate import calculate_raster_statistics_for_area
from raster_aggregate_support import make_spec, LIMITS
from raster_fixture_support import write_source


def rectangle(west: float, south: float, east: float, north: float) -> dict[str, Any]:
    """Create a closed GeoJSON polygon for an exact numeric test area.

    Args:
        west: Western longitude.
        south: Southern latitude.
        east: Eastern longitude.
        north: Northern latitude.

    Returns:
        Polygon geometry without feature properties.
    """
    return {
        "type": "Polygon",
        "coordinates": [
            [[west, south], [east, south], [east, north], [west, north], [west, south]]
        ],
    }


def test_polygon_validation_and_order_independent_identity() -> None:
    """Reject empty/invalid shapes and give reordered copies the same cache identity."""
    first, second = rectangle(0, 0, 2, 2), rectangle(1, 1, 3, 3)
    value = PolygonSummaryInput(polygons=[first, second])
    assert value.bounds() == (0, 0, 3, 3)
    assert (
        value.geometry_hash()
        == PolygonSummaryInput(polygons=[second, first, first]).geometry_hash()
    )
    at_limit = value.polygons * 250
    assert len(PolygonSummaryInput(polygons=at_limit).polygons) == 500
    for polygons in [
        [*at_limit, first],
        [],
        [{"type": "Point", "coordinates": [0, 0]}],
        [
            {
                "type": "Polygon",
                "coordinates": [[[0, 0], [2, 2], [0, 2], [2, 0], [0, 0]]],
            }
        ],
        [{**first, "coordinates": first["coordinates"] * 2}],
    ]:
        with pytest.raises(ValidationError):
            PolygonSummaryInput(polygons=polygons)


def test_uploaded_polygons_use_the_existing_raster_mask(tmp_path: Path) -> None:
    """Sum the polygon union once, excluding gaps inside its bounding rectangle.

    Args:
        tmp_path: Scratch directory for the raster, mask and result files.
    """
    path = write_source(
        tmp_path / "source.tif",
        np.ones((10, 10), dtype="uint8"),
        transform=from_origin(0, 10, 1, 1),
    )
    polygons = PolygonSummaryInput(
        polygons=[rectangle(1, 1, 4, 4), rectangle(3, 3, 6, 6)]
    )
    area = AggregateArea(
        kind="polygons",
        bounds=polygons.bounds(),
        geometryHash=polygons.geometry_hash(),
        geometries=tuple(p.model_dump(mode="json") for p in polygons.polygons),
    )
    plan = make_spec(path, ["sum(a)", "mean(a)", "areaha(a > 0)"], area)
    output = tmp_path / "result"
    output.mkdir()
    result = calculate_raster_statistics_for_area(path, plan, output, LIMITS)
    assert float(result.rows[0]["value"]) == 17
    assert float(result.rows[1]["value"]) == 1
    assert float(result.rows[2]["value"]) > 0


def test_polygon_input_limits_coordinates_before_execution() -> None:
    """Reject aggregate vertex budgets and coordinates outside the editor's map extent."""
    from math import cos, sin, tau

    ring = [[cos(i * tau / 2000), sin(i * tau / 2000)] for i in range(2000)]
    ring.append(ring[0])
    polygon = {"type": "Polygon", "coordinates": [ring]}
    with pytest.raises(ValidationError, match="100,000 coordinates"):
        PolygonSummaryInput(polygons=[polygon] * 50)
    with pytest.raises(ValidationError):
        PolygonSummaryInput(polygons=[rectangle(0, 85, 1, 86)])


def test_annotation_and_catalog_polygon_statistics_match(tmp_path: Path) -> None:
    """The two area sources produce the same native sums, means and ground areas.

    Args:
        tmp_path: Directory for equivalent GeoPackage, raster and result fixtures.
    """
    from catalog_selection_support import write_selection

    geometries = [rectangle(1.25, 1.25, 4.25, 4.25), rectangle(3.25, 3.25, 6.25, 6.25)]
    selected = write_selection(tmp_path / "polygons.gpkg", geometries)
    polygons = PolygonSummaryInput(polygons=geometries)
    catalog_area = AggregateArea(
        kind="catalogSelection",
        bounds=polygons.bounds(),
        catalogSelection=selected.selection,
        resolved=selected,
    )
    annotation_area = AggregateArea(
        kind="polygons",
        bounds=polygons.bounds(),
        geometryHash=polygons.geometry_hash(),
        geometries=tuple(geometries),
    )
    raster = write_source(
        tmp_path / "source.tif",
        np.arange(100, dtype="uint8").reshape(10, 10),
        transform=from_origin(0, 10, 1, 1),
    )
    results = []
    for area in (catalog_area, annotation_area):
        plan = make_spec(raster, ["sum(a)", "mean(a)", "areaha(a > 0)"], area)
        if area.kind == "catalogSelection":
            plan = plan.model_copy(update={"area": area})
        directory = tmp_path / area.kind
        directory.mkdir()
        result = calculate_raster_statistics_for_area(raster, plan, directory, LIMITS)
        results.append([float(row["value"]) for row in result.rows])
    assert results[0] == pytest.approx(results[1], rel=1e-12)

def test_per_polygon_statistics_keep_source_ids_overlaps_and_missing_values(tmp_path: Path) -> None:
    """Read each filtered polygon independently and distinguish real zero from missing cells.

    Args:
        tmp_path: Isolated GeoPackage, native raster, and private result directory.
    """
    data = np.ones((10, 10), dtype="int16")
    data[0, 0] = 0
    data[0, 1] = -99
    raster = write_source(tmp_path / "raster.tif", data, nodata=-99, transform=from_origin(0, 10, 1, 1))
    source = write_selection(
        tmp_path / "polygons.gpkg",
        [
            rectangle(1, 1, 4, 4),
            rectangle(3, 3, 6, 6),
            rectangle(0, 9, 1, 10),
            rectangle(1, 9, 2, 10),
            rectangle(20, 20, 25, 25),
            rectangle(0, 0, 10, 10),
        ],
        values=[1, 1, 1, 1, 1, 0],
        candidate=VectorFilter.model_validate(
            {"rules": [{"field": "selected", "operator": "eq", "value": 1}]}
        ),
    )
    spec = PolygonStatisticsPlan(raster=SOURCE, polygons=source.selection)
    artifact = calculate_polygon_statistics((raster, source), spec, tmp_path, LIMITS)
    assert artifact.feature_count == 5
    progress = json.loads((tmp_path / "stage-progress.json").read_text())
    reading, measuring, finishing = progress["stages"]
    assert reading["phase"] == "opening_inputs"
    assert measuring["phase"] == "measuring_polygons"
    assert measuring["completed"] == measuring["total"] == 5
    assert measuring["unit"] == "polygons"
    assert finishing["phase"] == "finishing_csv"
    with (tmp_path / "result.csv").open(newline="", encoding="utf-8") as result:
        rows = {row["feature_id"]: row for row in csv.DictReader(result)}
    assert set(rows) == {"1", "2", "3", "4", "5"}
    for fid in ("1", "2"):
        assert [float(rows[fid][key]) for key in ("mean", "min", "max", "sum")] == [
            1,
            1,
            1,
            9,
        ]
        assert rows[fid]["valid_pixels"] == "9"
    assert rows["3"]["state"] == "ok" and float(rows["3"]["mean"]) == 0
    assert [rows[fid]["state"] for fid in ("4", "5")] == [
        "no_valid_data",
        "no_coverage",
    ]
    for fid in ("4", "5"):
        assert rows[fid]["valid_pixels"] == "0" and rows[fid]["sum"] == ""


@pytest.mark.parametrize("filtered", [False, True])
def test_large_polygon_reports_blocks_before_writing_its_row(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, filtered: bool
) -> None:
    """Check the live snapshot between raster reads and the bounded final history.

    Args:
        tmp_path: Real four-block raster, polygons and native attempt directory.
        monkeypatch: Advance the write clock between blocks without sleeping.
        filtered: Apply a predicate whose matched count is unknown during the read.
    """
    raster = write_source(
        tmp_path / "blocks.tif",
        np.ones((64, 64), dtype="uint8"),
        transform=from_origin(0, 64, 1, 1),
    )
    areas = [rectangle(70, 70, 71, 71)] * 100 + [rectangle(0, 0, 64, 64)]
    candidate = VectorFilter.model_validate(
        {
            "enabled": filtered,
            "rules": [{"field": "selected", "operator": "eq", "value": 1}],
        }
    )
    source = write_selection(tmp_path / "areas.gpkg", areas, candidate=candidate)
    spec = PolygonStatisticsPlan(raster=SOURCE, polygons=source.selection)
    snapshots = []
    read_window = polygon_statistics.read_native_raster_window
    ticks = count()
    monkeypatch.setattr(
        artifacts, "time", SimpleNamespace(monotonic=lambda: next(ticks))
    )
    path = tmp_path / "stage-progress.json"

    def observe_read(dataset: RasterDataset, window: Window) -> np.ma.MaskedArray:
        """Record the latest progress before reading a block of the last polygon.

        Args:
            dataset: Open raster for this calculation.
            window: Next part of the polygon's raster window.

        Returns:
            The original raster values and validity mask.
        """
        snapshots.append(json.loads(path.read_text()))
        return read_window(dataset, window)

    monkeypatch.setattr(polygon_statistics, "read_native_raster_window", observe_read)
    calculate_polygon_statistics((raster, source), spec, tmp_path, LIMITS)
    assert [s["completed"] for s in snapshots] == [100] * 4
    assert all(s["total"] == (None if filtered else 101) for s in snapshots)
    measurements = [s["stages"][-1]["details"] for s in snapshots]
    assert [m["blocks"] for m in measurements] == [0, 1, 2, 3]
    assert all(m["totalBlocks"] == 4 for m in measurements)
    stages = json.loads(path.read_text())["stages"]
    assert len(stages) == 3 and stages[1]["completed"] == stages[1]["total"] == 101
    assert not stages[1].get("details")

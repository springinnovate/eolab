"""Verify the soil-and-cover storm comparison against independent volumes and rasters."""

import csv
import json
from pathlib import Path

import numpy as np
import pytest
import rasterio
from rasterio.transform import from_origin
from shapely.geometry import box, mapping

from catalog_selection_support import write_selection
from eolab_app.processing.aggregate_models import RasterAggregateLimits
from eolab_app.processing.forest_runoff import (
    ForestStormInputs,
    ForestStormSources,
    calculate_forest_storm,
    plan_forest_storm,
)
from eolab_app.processing.model_definitions import ModelRegistry


def write_categories(path: Path, values: np.ndarray, cell_size: float) -> None:
    """Write equal-area, metre-based land classes for an independently measurable fixture.

    Args:
        path: Test GeoTIFF to create.
        values: One band of byte codes, with 255 as missing.
        cell_size: Native width and height in metres.
    """
    with rasterio.open(
        path,
        "w",
        driver="GTiff",
        width=values.shape[1],
        height=values.shape[0],
        count=1,
        dtype="uint8",
        crs="EPSG:6933",
        transform=from_origin(0, 1000, cell_size, cell_size),
        nodata=255,
    ) as dataset:
        dataset.write(values.astype("uint8"), 1)


@pytest.mark.parametrize(("rain", "forest_east"), [(50, None), (50, 1200), (0, None)])
def test_paired_geotiffs_and_csv(
    rain: int, forest_east: int | None, tmp_path: Path
) -> None:
    """Check soil alignment, exact partial planting, signed change and shared missing coverage.

    Args:
        rain: One event, either a dry day or 50 mm.
        forest_east: Eastern edge of a narrower scenario area, or the entire AOI.
        tmp_path: Isolated catalog rasters, polygon layers and published run.
    """
    cover, soil = tmp_path / "cover.tif", tmp_path / "soil.tif"
    write_categories(cover, np.array([[130, 10, 61, 210, 190, 130, 151]]), 1000)
    # A 500 m soil tile is sampled onto the native 1 km cover grid.
    groups = np.repeat([2, 4, 3, 4, 1, 255, 1], 2)
    write_categories(soil, np.tile(groups, (2, 1)), 500)
    study = write_selection(
        tmp_path / "study.gpkg", [mapping(box(250, 0, 7000, 1000))], crs="EPSG:6933"
    )
    target = (
        write_selection(
            tmp_path / "target.gpkg",
            [mapping(box(750, 0, forest_east, 1000))],
            crs="EPSG:6933",
        )
        if forest_east
        else None
    )
    recipe = ModelRegistry.load_installed().get("storm-runoff", "2.0.0")
    assert set(recipe.inputs) == {"area", "forest_area"}
    inputs = ForestStormInputs(
        area=study.selection,
        forest_area=target.selection if target else None,
        landscape=recipe.steps[0].inputs["landscape"].value,
        rainfall_mm=rain,
    )
    sources = ForestStormSources(cover, soil, study, target)
    limits = RasterAggregateLimits()
    plan = plan_forest_storm(sources, inputs, limits)
    artifact = calculate_forest_storm(sources, plan, tmp_path, limits)

    # Reference from the textbook equation and the published classes, independent of the implementation.
    def event(cn: float) -> float:
        """Calculate the reference event depth in mm for the supplied curve number.

        Args:
            cn: A published curve number for this fixture's land cover and soil.

        Returns:
            Direct runoff depth in millimetres.
        """
        retention = 25400 / cn - 254
        return max(rain - 0.2 * retention, 0) ** 2 / (rain + 0.8 * retention)

    current = np.array(
        [event(71), event(78), event(72), np.nan, event(70), np.nan, np.nan]
    )
    change = np.array(
        [
            (event(59) - event(71)) * (1 / 3 if target else 1),
            (event(79) - event(78)) * (0.2 if target else 1),
            0,
            np.nan,
            0,
            np.nan,
            np.nan,
        ]
    )
    expected = {"baseline": current, "forest": current + change, "change": change}
    for output in artifact.additional_outputs:
        with rasterio.open(tmp_path / output.storage_name) as published:
            assert published.units == ("mm",)
            assert published.tags(ns="IMAGE_STRUCTURE")["LAYOUT"] == "COG"
            np.testing.assert_allclose(
                published.read(1)[0], expected[output.name], rtol=1e-7, atol=1e-8
            )
    with (tmp_path / artifact.result_name).open(
        encoding="utf-8", newline=""
    ) as csv_file:
        csv_rows = list(csv.DictReader(csv_file))
    assert len(csv_rows) == len(artifact.rows) == 5
    hectares = np.array([75, 100, 100, 0, 100, 0, 0])
    for offset, depth in enumerate(expected.values()):
        volume = np.nansum(depth * hectares) * 10
        assert csv_rows[offset]["unit"] == "m³"
        assert float(csv_rows[offset]["value"]) == pytest.approx(volume)
        assert f"{volume / 3750:.3f} mm" in csv_rows[offset]["expression"]
    assert [float(row["value"]) for row in csv_rows[-2:]] == pytest.approx(
        [375, 45 if target else 175]
    )
    report = json.loads((tmp_path / "provenance.json").read_text(encoding="utf-8"))
    assert report["validPixels"] == 4
    assert report["studyAreaHa"] == pytest.approx(675)
    assert report["mapSha256"] == {
        output.name: output.sha256 for output in artifact.additional_outputs
    }

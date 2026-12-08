"""Verify storm runoff depths and integrated volumes with real raster and polygon inputs."""

import csv
from pathlib import Path

import numpy as np
from numpy.typing import NDArray
import pytest
import rasterio
from rasterio.transform import from_origin
from shapely.geometry import box, mapping

from catalog_selection_support import write_selection
from eolab_app.catalog_selection import CatalogSelection, ResolvedCatalogSelection
from eolab_app.processing.aggregate_models import (
    AggregateArtifact,
    RasterAggregateLimits,
)
from eolab_app.processing.models import ProcessingError
from eolab_app.processing.storm_runoff import (
    StormRunoffInputs,
    calculate_storm_runoff,
    event_runoff_depth,
    plan_storm_runoff,
)
from raster_source_support import SOURCE
from eolab_app.vector.filters import VectorFilter

# The textbook equation for CN 75 and P=50 gives S=254/3 and Ia=254/15 mm.
CN75_RUNOFF_MM = 9.28712721781804


def run_equal_area_storm(
    directory: Path,
    counts: list[int],
    *,
    rainfall_mm: float = 50,
    polygon_ranges: tuple[tuple[int, int], ...] | None = None,
    scale: float = 1,
    masked_column: int | None = None,
) -> tuple[AggregateArtifact, NDArray[np.float64]]:
    """Run a native storm on adjacent 1 km² cells and read its published map and CSV.

    Args:
        directory: Test workspace for inputs and run outputs.
        counts: Stored curve-number values from west to east, with -9999 indicating NoData.
        rainfall_mm: Total uniform event depth.
        polygon_ranges: Selected west/east edges in metres, or the complete grid.
        scale: Conversion from stored integer values to physical curve numbers.
        masked_column: Optional column made invalid by an internal mask.

    Returns:
        The validated summary artifact and the written COG's depth array.
    """
    path = directory / "curve-numbers.tif"
    with (
        rasterio.Env(GDAL_TIFF_INTERNAL_MASK=True),
        rasterio.open(
            path,
            "w",
            driver="GTiff",
            width=len(counts),
            height=1,
            count=1,
            dtype="int16",
            crs="EPSG:6933",
            transform=from_origin(0, 1000, 1000, 1000),
            nodata=-9999,
        ) as dataset,
    ):
        dataset.write(np.array([counts], dtype=np.int16), 1)
        dataset.scales = (scale,)
        if masked_column is not None:
            valid = np.full((1, len(counts)), 255, dtype=np.uint8)
            valid[0, masked_column] = 0
            dataset.write_mask(valid)
    ranges = polygon_ranges or ((0, len(counts) * 1000),)
    polygon = write_selection(
        directory / "study-area.gpkg",
        [mapping(box(west, 0, east, 1000)) for west, east in ranges],
        crs="EPSG:6933",
    )
    return read_storm_results(directory, path, polygon, rainfall_mm)


def read_storm_results(
    directory: Path, raster: Path, polygon: ResolvedCatalogSelection, rainfall_mm: float
) -> tuple[AggregateArtifact, NDArray[np.float64]]:
    """Run the supplied inputs and verify the CSV and map a user can download.

    Args:
        directory: Workspace for the run's output files.
        raster: Original curve-number GeoTIFF.
        polygon: Authorized AOI features.
        rainfall_mm: Uniform rainfall for the event.

    Returns:
        Summary artifact and runoff depths read from the result GeoTIFF.
    """
    inputs = StormRunoffInputs(
        raster=SOURCE, area=polygon.selection, rainfall_mm=rainfall_mm
    )
    sources = (raster, polygon)
    limits = RasterAggregateLimits()
    plan = plan_storm_runoff(sources, inputs, limits)
    attempt = directory / "run"
    attempt.mkdir()
    artifact = calculate_storm_runoff(sources, plan, attempt, limits)
    with (attempt / artifact.result_name).open(encoding="utf-8", newline="") as stream:
        rows = list(csv.DictReader(stream))
    assert [row["unit"] for row in rows] == ["m³", "mm", "ha"]
    assert [row["value"] or None for row in rows] == [
        row["value"] for row in artifact.rows
    ]
    (mapped,) = artifact.additional_outputs
    with rasterio.open(attempt / mapped.storage_name) as output:
        assert output.tags(ns="IMAGE_STRUCTURE")["LAYOUT"] == "COG"
        assert output.units == ("mm",)
        return artifact, output.read(1)


def test_one_square_kilometre_storm(tmp_path: Path) -> None:
    """Run the downloadable 1 km² example at 50 mm and verify each published value.

    Args:
        tmp_path: Temporary input and result directory.
    """
    example = Path(__file__).parent / "fixtures" / "storm_runoff"
    parcel = ResolvedCatalogSelection(
        selection=CatalogSelection(
            collectionId="eolab-mounted-vectors",
            itemId="example-area",
            assetKey="data",
            layerName="study_area",
            filter=VectorFilter(),
        ),
        path=example / "example-area.gpkg",
        driver="GPKG",
        where=None,
    )
    artifact, mapped = read_storm_results(
        tmp_path, example / "example-cn75.tif", parcel, 50
    )
    np.testing.assert_allclose(mapped, np.full((4, 4), CN75_RUNOFF_MM), rtol=1e-12)
    assert [float(row["value"]) for row in artifact.rows] == pytest.approx(
        [9287.12721781804, CN75_RUNOFF_MM, 100]
    )


def test_mixed_curve_numbers_are_integrated_over_polygon_union(
    tmp_path: Path,
) -> None:
    """Keep partial zero-runoff cells, masks and overlapping AOIs distinct in totals.

    Args:
        tmp_path: Temporary input and result directory.
    """
    artifact, mapped = run_equal_area_storm(
        tmp_path,
        [150, 200, 199, -9999, 100, 0],
        scale=0.5,
        masked_column=2,
        polygon_ranges=((0, 1500), (1000, 4500)),
    )
    np.testing.assert_allclose(
        mapped, [[CN75_RUNOFF_MM, 50, np.nan, np.nan, 0]], equal_nan=True
    )
    volume = (CN75_RUNOFF_MM + 50) * 1000
    assert [float(row["value"]) for row in artifact.rows] == pytest.approx(
        [volume, volume / 2500, 250]
    )


@pytest.mark.parametrize(
    "counts, rainfall_mm, expected_state",
    [([100], 0, "ok"), ([50], 50.8, "ok"), ([-9999], 50, "no_valid_data")],
)
def test_zero_runoff_and_absent_data(
    tmp_path: Path, counts: list[int], rainfall_mm: float, expected_state: str
) -> None:
    """Report an observed dry cell as zero and an unassessed cell as missing.

    Args:
        tmp_path: Temporary input and result directory.
        counts: Curve number or NoData in the selected cell.
        rainfall_mm: Event rainfall including the initial-loss threshold.
        expected_state: Runoff availability expected in both result rows.
    """
    artifact, mapped = run_equal_area_storm(tmp_path, counts, rainfall_mm=rainfall_mm)
    assert [row["state"] for row in artifact.rows[:2]] == [expected_state] * 2
    if expected_state == "ok":
        assert mapped[0, 0] == 0
        assert [float(row["value"]) for row in artifact.rows] == pytest.approx(
            [0, 0, 100]
        )
    else:
        assert np.isnan(mapped[0, 0])
        assert [row["value"] for row in artifact.rows] == [None, None, "0.0"]


def test_volume_across_tile_boundary(tmp_path: Path) -> None:
    """Integrate a wet cell on either side of the output's 256-column tile edge.

    Args:
        tmp_path: Temporary input and result directory.
    """
    artifact, mapped = run_equal_area_storm(tmp_path, [50] * 255 + [75, 100])
    assert np.count_nonzero(mapped) == 2
    assert float(artifact.rows[0]["value"]) == pytest.approx(
        (CN75_RUNOFF_MM + 50) * 1000
    )


@pytest.mark.parametrize("invalid", [0.0, -1.0, 100.01])
def test_invalid_curve_numbers_require_a_corrected_input(invalid: float) -> None:
    """Reject physically invalid curve numbers even when rainfall is zero.

    Args:
        invalid: A selected, unmasked value outside the accepted CN range.
    """
    with pytest.raises(ProcessingError) as caught:
        event_runoff_depth(np.array([invalid]), 0)
    assert caught.value.code == "invalid_curve_number"

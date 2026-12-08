"""Check monthly AET equations, native output geography and observed zero values."""

from pathlib import Path

import numpy as np
import pytest
import rasterio
from rasterio.transform import from_origin
from shapely.geometry import box, mapping

from catalog_selection_support import write_selection
from eolab_app.processing.aggregate_models import RasterAggregateLimits
from eolab_app.processing.models import ProcessingError
from eolab_app.processing.monthly_aet import MonthlyAetInputs, calculate_aet, plan_aet
from eolab_app.processing.monthly_aet_physics import INPUT_BANDS, monthly_water_depths
from raster_source_support import SOURCE


def write_monthly_forcing(path: Path, month: str = "2024-02") -> None:
    """Write a two-row physical forcing grid with wet, zero-energy and missing cells.

    Args:
        path: New input GeoTIFF with five 1-degree columns from west to east.
        month: Calendar month placed in the source metadata.
    """
    forcing = np.broadcast_to(
        np.array([0.5, 20.0, 1.0, 10.0, 20.0, 0.8])[:, None, None], (6, 2, 5)
    ).copy()
    forcing[3, 0, 1] = 0
    forcing[4, 0, 2] = np.nan
    forcing[2, 1, 2] = 0.4
    forcing[2, 0, 3] = 1.1
    with rasterio.open(
        path,
        "w",
        driver="GTiff",
        width=5,
        height=2,
        count=6,
        dtype="float32",
        crs="EPSG:4326",
        transform=from_origin(0, 2, 1, 1),
        nodata=np.nan,
    ) as dst:
        dst.write(forcing.astype("float32"))
        dst.descriptions = INPUT_BANDS
        dst.update_tags(AET_MONTH=month)


def test_monthly_maps_preserve_polygon_validity_and_component_depth(
    tmp_path: Path,
) -> None:
    """Check the four COGs against a saturated-weather calculation on a leap February.

    Args:
        tmp_path: Isolated forcing, polygon and output workspace.
    """
    path = tmp_path / "forcing.tif"
    write_monthly_forcing(path)
    # The lower row has a gap at column 1. Column 4 lies outside both polygons.
    polygon = write_selection(
        tmp_path / "area.gpkg", [mapping(box(0, 1, 4, 2)), mapping(box(2, 0, 3, 1))]
    )
    inputs = MonthlyAetInputs(raster=SOURCE, area=polygon.selection, ndvi_change=0)
    sources = path, polygon
    plan = plan_aet(sources, inputs)
    attempt = tmp_path / "run"
    attempt.mkdir()
    artifact = calculate_aet(sources, plan, attempt, RasterAggregateLimits())
    assert artifact.valid_pixels == 3
    assert artifact.filename == "monthly-aet-2024-02.tif"
    files = {
        "aet": "result.tif",
        **{output.name: output.storage_name for output in artifact.additional_outputs},
    }
    values = {}
    for name, filename in files.items():
        with rasterio.open(attempt / filename) as result:
            values[name] = result.read(1)
            assert result.tags(ns="IMAGE_STRUCTURE")["LAYOUT"] == "COG"
            assert result.tags()["AET_MONTH"] == "2024-02"
            assert result.transform == from_origin(0, 2, 1, 1)
            assert result.crs.to_epsg() == 4326
            assert result.units == ("mm",)
            assert np.isnan(values[name][0, 2:]).all()
            assert np.isnan(values[name][1, :2]).all()
            assert values[name][0, 1] == 0
    # At RH=1 the PT energy is 102.336901 mm and 0.55^1.2 goes to the soil.
    assert values["aet"][0, 0] == pytest.approx(102.33690124034548)
    assert values["soil_evaporation"][0, 0] == pytest.approx(49.942179333953135)
    assert values["interception"][0, 0] == pytest.approx(52.39472190639235)
    assert values["transpiration"][0, 0] == 0
    np.testing.assert_allclose(
        values["aet"],
        sum(
            values[key] for key in ("transpiration", "soil_evaporation", "interception")
        ),
        equal_nan=True,
    )


def test_greenness_and_month_length_change_the_same_land_pixel() -> None:
    """Hold the weather fixed while changing NDVI, then compare 28 and 29-day totals."""
    forcing = np.array([0.35, 25, 0.4, 12, 25, 0.7], dtype="float64")[:, None, None]
    base = monthly_water_depths(forcing, 28, 0)
    greener = monthly_water_depths(forcing, 28, 0.1)
    leap = monthly_water_depths(forcing, 29, 0)
    assert greener["transpiration"].item() > base["transpiration"].item()
    assert greener["soil_evaporation"].item() < base["soil_evaporation"].item()
    assert greener["aet"].item() > base["aet"].item()
    for name, value in base.items():
        np.testing.assert_allclose(leap[name], value * 29 / 28)
    forcing[0] = 0
    bare = monthly_water_depths(forcing, 28, 0)
    assert bare["transpiration"].item() == bare["interception"].item() == 0
    assert bare["soil_evaporation"].item() == bare["aet"].item() > 0


@pytest.mark.parametrize(
    ("fault", "message"), [("month", "YYYY-MM"), ("bands", "six named bands")]
)
def test_preparation_rejects_unknown_month_or_band_order(
    tmp_path: Path, fault: str, message: str
) -> None:
    """Reject inputs whose month or numerical interpretation cannot be established.

    Args:
        tmp_path: Temporary source and polygon directory.
        fault: Metadata defect introduced in the prepared forcing file.
        message: Actionable error expected at preparation.
    """
    path = tmp_path / "forcing.tif"
    write_monthly_forcing(path, "February" if fault == "month" else "2024-02")
    if fault == "bands":
        with rasterio.open(path, "r+") as raster:
            raster.set_band_description(3, "relative_humidity_percent")
    polygon = write_selection(tmp_path / "area.gpkg", [mapping(box(0, 0, 1, 1))])
    with pytest.raises(ProcessingError, match=message):
        plan_aet(
            (path, polygon),
            MonthlyAetInputs(raster=SOURCE, area=polygon.selection, ndvi_change=0),
        )

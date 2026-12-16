"""Check the installed InVEST SDR tool against small, known D8 catchments."""

import csv
from pathlib import Path

import numpy as np
import pytest
import rasterio
from rasterio.transform import from_origin
from shapely.geometry import box, mapping

from catalog_selection_support import write_selection
from eolab_app.processing.aggregate_models import RasterAggregateLimits
from eolab_app.processing.model_definitions import ModelRegistry
from eolab_app.processing.model_run_contracts import ModelRunRequest
from eolab_app.processing.model_runs import build_model_calculation_request
from eolab_app.processing.models import ProcessingError
from eolab_app.processing.model_operations import get_model_operation
from eolab_app.processing.sdr import SdrPlan, calculate_sdr, plan_grid
from eolab_app.processing.sdr_calculation import (
    downslope_distance,
    route_deposition,
    slope_length_factor,
)
from raster_source_support import SOURCE


def test_sdr_recipe_binds_factors_and_calibration(tmp_path: Path) -> None:
    """Bind a real recipe, retaining every chosen factor for worker authorization.

    Args:
        tmp_path: Disposable polygon source directory.
    """
    registry = ModelRegistry.load_installed()
    recipe = registry.get("invest-sdr", "1.0.0")
    area = write_selection(tmp_path / "area.gpkg", [mapping(box(0, 0, 1, 1))])
    request = ModelRunRequest.model_validate(
        {
            "requestId": "sdr-catchment-calculation",
            "model": {
                "id": recipe.id,
                "version": recipe.version,
                "definitionSha256": recipe.digest,
            },
            "inputs": {
                "area": {
                    "selection": area.selection.model_dump(mode="json", by_alias=True),
                    "fields": {},
                },
                "dem": SOURCE,
                "erosivity": SOURCE,
                "erodibility": SOURCE,
                "usle_c": SOURCE,
                "usle_p": None,
                "drainage": None,
            },
            "parameters": {"threshold_flow_accumulation": 5},
            "label": "Hillslope sediment",
            "utcOffsetMinutes": 0,
        }
    )
    inputs, invocation = build_model_calculation_request(request, registry)
    assert invocation.parameters == {
        "threshold_flow_accumulation": 5,
        "k_param": 2,
        "ic_0_param": 0.5,
        "sdr_max": 0.8,
        "l_max": 122,
    }
    operation = get_model_operation(recipe.steps[0].operation)
    queued = operation.queued_type.model_validate(
        operation.queue(inputs, {}).specification
    )
    assert operation.source(queued) == inputs.dem
    assert set(operation.extra_sources(queued)) == {
        "erosivity",
        "erodibility",
        "usle_c",
    }
    assert operation.vector_selections(inputs) == {"area": area.selection}


def test_deposition_traps_upstream_flux_once_at_a_confluence() -> None:
    """Join two branches and retain all residual sediment at the first stream cell."""
    # Two headwaters send 8 and 3 t/ha/yr into cell 2. It traps half of
    # that influx and contributes 2 of its own to cell 3. Only the 1 from
    # cell 3 reaches the stream boundary. The next stream cell gets none.
    order = np.array([5, 4, 3, 2, 0, 1, 6])
    downstream = np.array([2, 2, 3, 4, 5, 5, 6])
    stream = np.array([False, False, False, False, True, True, False])
    sdr = np.array([0.2, 0.4, 0.5, 0.75, 1, 1, np.nan])
    usle = np.array([10.0, 5.0, 4.0, 4.0, 0.0, 0.0, np.nan])
    exported = usle * sdr
    deposited = route_deposition(order, downstream, stream, sdr, usle - exported)
    np.testing.assert_allclose(deposited, [0, 0, 5.5, 7.5, 1, 0, np.nan])
    assert np.nansum(deposited + exported) == pytest.approx(np.nansum(usle))


@pytest.mark.parametrize("middle_sdr", [0.0, 0.2, 0.1])
def test_zero_or_decreasing_delivery_does_not_create_a_channel(
    middle_sdr: float,
) -> None:
    """Keep sediment moving when connectivity levels off or falls.

    Args:
        middle_sdr: Ratio below or equal to the ratio of the receiving hillslope.
    """
    order = np.arange(4)[::-1]
    downstream = np.array([1, 2, 3, 3])
    stream = np.array([False, False, False, True])
    ratio = np.array([0.1, 0.2, middle_sdr, 1.0])
    unexported = np.array([6.0, 3.0, 1.0, 0.0])
    np.testing.assert_allclose(
        route_deposition(order, downstream, stream, ratio, unexported), [0, 0, 9, 1]
    )


def test_weighted_distance_stops_at_first_channel() -> None:
    """Use the D8 weight once per departing cell, including on a diagonal."""
    # Cells 0 -> 4 -> 5 cross one diagonal then one horizontal edge.
    cost = np.arange(1.0, 7.0).reshape(2, 3)
    stream = np.array([[False, False, False], [False, False, True]])
    result = downslope_distance(
        np.array([5, 4, 0, 1, 2, 3]), np.array([4, 1, 1, 1, 5, 5]), stream, cost
    )
    np.testing.assert_allclose(result, [[6, np.nan, np.nan], [np.nan, 5, 0]])


def test_ls_uses_unclipped_slope_and_caps_only_length() -> None:
    """Distinguish the RUSLE slope terms from the clipped connectivity slope."""
    slopes = np.array([0.0, 0.035, 0.09, 1.5])
    count = np.array([1.0, 1.0, 1.0, 10.0])
    sine = slopes / np.hypot(slopes, 1)
    steepness = np.where(slopes < 0.09, 10.8 * sine + 0.03, 16.8 * sine - 0.5)
    ls = slope_length_factor(slopes, count, 30, 122)
    expected = (30 / (22.13 * (1 + slopes[:3]) / np.hypot(slopes[:3], 1))) ** [
        0.2,
        0.3,
        0.5,
    ]
    np.testing.assert_allclose(ls[:3], steepness[:3] * expected)
    np.testing.assert_allclose(
        slope_length_factor(slopes, count, 30, 0.5), steepness * 0.5
    )


def test_sdr_coverage_and_artificial_drainage(tmp_path: Path) -> None:
    """Distinguish a zero source, a mask gap and a disconnected drainage path.

    Args:
        tmp_path: Isolated GeoTIFFs and watershed features.
    """
    area = write_selection(
        tmp_path / "basins.gpkg",
        [
            mapping(box(0, 10, 50, 20)),
            mapping(box(50, 10, 80, 20)),
            mapping(box(100, 0, 120, 20)),
        ],
        crs="EPSG:6933",
    )
    paths = {}
    for role, row in {
        "dem": [8, 7, 6, 5, 4, 3, 2, 1],
        "erosivity": [20] * 8,
        "erodibility": [0.5] * 8,
        "usle_c": [0.5, 0, 1, 0.5, np.nan, 1, 1, 1],
        "usle_p": [0.25] * 8,
        "drainage": [0, 0, 0, 1, 0, 0, 0, 0],
    }.items():
        paths[role] = tmp_path / f"{role}.tif"
        # The practice factor is supplied at twice the DEM resolution.
        factor = 2 if role == "usle_p" else 1
        with rasterio.open(
            paths[role],
            "w",
            driver="GTiff",
            count=1,
            width=8 * factor,
            height=2 * factor,
            dtype="float64",
            crs="EPSG:6933",
            nodata=np.nan,
            transform=from_origin(0, 20, 10 / factor, 10 / factor),
        ) as dataset:
            dataset.write(np.tile(np.repeat(row, factor), (2 * factor, 1)), 1)

    sources = paths, area
    grid = plan_grid(sources)
    plan = SdrPlan(
        **{role: SOURCE for role in paths},
        area=area.selection,
        threshold_flow_accumulation=100,
        sdr_max=0.8,
        k_param=2,
        ic_0_param=0.5,
        l_max=122,
        grid=grid,
    )
    run = tmp_path / "outputs"
    run.mkdir()
    artifact = calculate_sdr(sources, plan, run, RasterAggregateLimits())
    assert artifact.valid_pixels == 4
    with (
        rasterio.open(run / "usle.tif") as loss,
        rasterio.open(run / "rkls.tif") as bare,
    ):
        usle = loss.read(1)
        assert usle[0, 0] == pytest.approx(bare.read(1)[0, 0] / 8)
        assert usle[0, 1] == 0
        assert np.isnan(usle[0, 4])
        assert np.all(usle[0, 5:] > 0)
        assert np.isnan(usle[1:]).all()
    with (
        rasterio.open(run / "stream.tif") as stream,
        rasterio.open(run / "sed_deposition.tif") as deposit,
    ):
        np.testing.assert_allclose(stream.read(1)[0], [0, 0, 0, 1, np.nan, 0, 0, 0])
        assert np.isnan(deposit.read(1)[0, 4:]).all()
    with (run / "watersheds.csv").open(encoding="utf-8") as output:
        connected, isolated, outside = csv.DictReader(output)
    assert float(connected["connected_ha"]) == pytest.approx(0.04)
    assert float(isolated["modeled_ha"]) == pytest.approx(0.03)
    assert float(isolated["connected_ha"]) == 0
    assert isolated["sed_export_t_yr"] == outside["usle_t_yr"] == ""
    assert not list(run.glob("aligned-*"))

    with pytest.raises(ProcessingError, match="Lower the stream threshold"):
        calculate_sdr(
            ({key: path for key, path in paths.items() if key != "drainage"}, area),
            plan.model_copy(update={"drainage": None}),
            run,
            RasterAggregateLimits(),
        )
    with rasterio.open(paths["usle_c"], "r+") as source:
        source.write(np.full((2, 8), 2.0), 1)
    with pytest.raises(ProcessingError, match="Cover factors"):
        calculate_sdr(sources, plan, run, RasterAggregateLimits())
    with rasterio.open(paths["dem"], "r+") as source:
        source.crs = "EPSG:4326"
    with pytest.raises(ProcessingError, match="projected"):
        plan_grid(sources)

"""Compare prepared cube ranges with original values and the existing COG output contract."""

from contextlib import closing
from pathlib import Path
import sqlite3

import numpy as np
import pytest
import rasterio

from eolab_app.catalog.models import DatasetCandidate
from eolab_app.catalog.temporal import build_temporal_items, prepare_temporal_candidate
from eolab_app.cube_range_cache import cached_windows, read_cache_info
from eolab_app.prepare_cube_cache import prepare_range_cache
from eolab_app.processing.aggregate_models import AggregateArea, RasterAggregateLimits
from eolab_app.processing.temporal_grid import plan_temporal_grid
from eolab_app.processing.temporal_models import TemporalMapSpec, TemporalReduction
from eolab_app.processing.temporal_reduce import create_temporal_map
from eolab_app.raster.errors import RasterConflictError
from eolab_app.raster.source_models import ObservationLabelInterval, TemporalTimeQuery
from eolab_app.raster.temporal import ResolvedTemporalInterval
from eolab_app.raster.temporal_source import (
    get_temporal_observations,
    get_temporal_time_choices,
)
from tests.test_catalog_temporal import (
    era5_archive,
    observation_path,
    publish_month,
    publish_observation_summary,
    PRECIPITATION,
)


@pytest.mark.parametrize(
    ("statistic", "support"),
    [("mean", "mean_rate"), ("minimum", "minimum"), ("maximum", "maximum")],
)
def test_cached_range_outputs_and_refresh(
    era5_archive: Path,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    statistic: str,
    support: str,
) -> None:
    """Verify inclusive labels, spatial NoData, prefix precision and update-before-rebuild.

    Args:
        era5_archive: Existing published-interval producer fixture.
        tmp_path: Native output attempt directories.
        monkeypatch: Prevent reading original pixels after cache publication.
        statistic: Published statistic over each observation interval.
        support: Time support expected in the catalog and period-map request.
    """
    variable = PRECIPITATION
    descriptor = era5_archive / "dataset.yaml"
    catalog = era5_archive / "catalog.sqlite"
    hours = (0, 1, 3, 4, 5, 8)
    publish_month(era5_archive, 1, {})
    publish_month(era5_archive, 2, {variable: hours}, shape=(1, 4), dtype="float64")
    samples = [
        [1e25, 0, 4, 0],
        [1, 0, np.nan, np.nan],
        [3, 0, 2, np.nan],
        [7, np.nan, 8, np.nan],
        [11, 0, np.nan, np.nan],
        [90, 99, 99, 20],
    ]
    for hour, values in zip(hours, samples, strict=True):
        with rasterio.open(
            observation_path(era5_archive, variable, 2, hour), "r+"
        ) as src:
            src.write(np.array([values]), 1)
    source = {
        "collectionId": "eolab-temporal-datasets",
        "itemId": "era5-test",
        "variable": variable,
    }
    query = TemporalTimeQuery(**source, includeTimeline=True)
    selection = ObservationLabelInterval(
        **source, startTime="2000-02-01T01:00:00Z", endTime="2000-02-01T05:00:01Z"
    )
    with closing(sqlite3.connect(catalog)) as db, db:
        db.execute("UPDATE coverage SET temporal_type=?, units='mm'", (statistic,))
    for compact in (False, True):
        if compact:
            publish_observation_summary(era5_archive)
        candidate = prepare_temporal_candidate(
            tmp_path, DatasetCandidate(descriptor, "temporal_cog")
        )
        (item,) = build_temporal_items(tmp_path, candidate)
        metadata = item["properties"]["cube:variables"][variable]
        assert metadata["eolab:time_support"] == support
    assert (
        get_temporal_time_choices(item, query, era5_archive.parent).timeline.rangeCache
        is None
    )
    with pytest.raises(RasterConflictError, match="administrator"):
        get_temporal_observations(item, selection, era5_archive.parent)
    assert prepare_range_cache(descriptor, variable) == len(hours)
    assert (
        get_temporal_time_choices(
            item, query, era5_archive.parent
        ).timeline.rangeCache.width
        == 4
    )
    observations = get_temporal_observations(item, selection, era5_archive.parent)
    assert [obs.time.hour for obs in observations] == [1, 3, 4, 5]
    times = tuple(int(o.time.timestamp()) for o in observations)
    interval = ResolvedTemporalInterval(
        observations, metadata["unit"], metadata["eolab:time_support"]
    )

    def unexpected_read(*args: object, **kwargs: object) -> None:
        """Fail if a cache-only period map tries to read source pixels."""
        pytest.fail("The range calculation read original observation pixels")

    monkeypatch.setattr(
        "eolab_app.processing.temporal_reduce.read_native_raster_window",
        unexpected_read,
    )
    for metric, expected in (
        ("sum", [22, 0, 10, np.nan]),
        ("mean", [5.5, 0, 5, np.nan]),
        ("min", [1, 0, 2, np.nan]),
        ("max", [11, 0, 8, np.nan]),
    ):
        area = AggregateArea(kind="wholeRaster")
        limits = RasterAggregateLimits()
        spec = TemporalMapSpec(
            source=selection,
            reduction=TemporalReduction(reducer=metric, cacheOnly=True),
            area=area,
            grid=plan_temporal_grid(observations[0], area, limits),
            unit=interval.unit,
            timeSupport=interval.time_support,
            conversionFactor=1.0,
            observationCount=len(observations),
            firstObservation=observations[0].time,
            lastObservation=observations[-1].time,
        )
        (tmp_path / metric).mkdir()
        create_temporal_map(interval, spec, tmp_path / metric, limits)
        with rasterio.open(tmp_path / metric / "result.tif") as src:
            np.testing.assert_array_equal(src.read(1), [expected])
            np.testing.assert_array_equal(src.read_masks(1), [[255, 255, 255, 0]])
        with rasterio.open(tmp_path / metric / "count.tif") as src:
            np.testing.assert_array_equal(src.read(1), [[4, 3, 2, 0]])

    with closing(sqlite3.connect(catalog)) as db, db:
        db.execute(
            "INSERT INTO publications VALUES (?,?,?)", (variable, times[0], "ready")
        )
        assert read_cache_info(db, variable) is None
    with pytest.raises(ValueError, match="administrator"):
        list(cached_windows(catalog, variable, times, "mean"))
    assert prepare_range_cache(descriptor, variable) == len(hours) - 1
    assert prepare_range_cache(descriptor, variable, clear=True) == 0
    assert (
        get_temporal_time_choices(item, query, era5_archive.parent).timeline.rangeCache
        is None
    )

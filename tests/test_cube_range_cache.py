"""Compare prepared cube ranges with original values and the existing COG output contract."""

from contextlib import closing
from pathlib import Path
import sqlite3
from unittest.mock import patch

import numpy as np
import pytest
import rasterio

from eolab_app import cube_range_cache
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


def test_range_tiles_across_the_native_seam(era5_archive: Path, tmp_path: Path) -> None:
    """Read only missing summary tiles, including a rotated crop and a narrow zoom.

    Args:
        era5_archive: Writable cube index and original observation rasters.
        tmp_path: Shared tile store and independent output attempts.
    """
    variable = PRECIPITATION
    descriptor = era5_archive / "dataset.yaml"
    publish_month(era5_archive, 1, {})
    publish_month(
        era5_archive,
        2,
        {variable: (0, 1)},
        shape=(4, 720),
        transform=rasterio.transform.from_origin(0, 1, 0.5, 0.5),
    )
    for hour in (0, 1):
        with rasterio.open(
            observation_path(era5_archive, variable, 2, hour), "r+"
        ) as dataset:
            values = np.tile(np.arange(720, dtype="float32") + 10 * hour, (4, 1))
            if hour:
                values[:, 719] = np.nan
            dataset.write(values, 1)
    prepare_range_cache(descriptor, variable)
    candidate = prepare_temporal_candidate(
        tmp_path, DatasetCandidate(descriptor, "temporal_cog")
    )
    (item,) = build_temporal_items(tmp_path, candidate)
    asset = item["assets"]["eolab:temporal-source"]
    asset["eolab:publication_id"] = "first"
    item["properties"]["updated"] = "2026-12-01T00:00:00Z"
    selection = ObservationLabelInterval(
        collectionId=item["collection"],
        itemId=item["id"],
        variable=variable,
        startTime="2000-02-01T00:00:00Z",
        endTime="2000-02-01T01:00:01Z",
    )
    # Both sides of the seam must survive even with a single scalar result slot.
    limits = RasterAggregateLimits(
        tile_cache_path=tmp_path / "tiles.sqlite", calculation_cache_capacity=1
    )

    def display(
        name: str,
        west: float,
        east: float,
        points: list[float],
        metric: str = "mean",
    ) -> tuple[list[float], list[float]]:
        """Read the statistic and counts at known longitudes in a newly published crop.

        Args:
            name: Independent output directory.
            west: Requested left longitude.
            east: Requested right longitude.
            points: Longitudes inside the visible area.
            metric: Statistic to calculate.

        Returns:
            Pixel values and observation counts in requested order.
        """
        observations = get_temporal_observations(item, selection, era5_archive.parent)
        interval = ResolvedTemporalInterval(observations, "mm", "mean_rate")
        area = AggregateArea(kind="bounds", bounds=(west, 0.1, east, 0.3))
        spec = TemporalMapSpec(
            source=selection,
            reduction=TemporalReduction(reducer=metric, cacheOnly=True),
            area=area,
            grid=plan_temporal_grid(observations[0], area, limits),
            unit=interval.unit,
            timeSupport=interval.time_support,
            conversionFactor=1,
            observationCount=len(observations),
            firstObservation=observations[0].time,
            lastObservation=observations[-1].time,
        )
        directory = tmp_path / name
        directory.mkdir()
        create_temporal_map(interval, spec, directory, limits)
        with (
            rasterio.open(directory / "result.tif") as raster,
            rasterio.open(directory / "count.tif") as counts,
        ):
            assert raster.width < 32 and raster.transform == counts.transform
            xy = [(x, 0.2) for x in points]
            return [pixel[0] for pixel in raster.sample(xy)], [
                pixel[0] for pixel in counts.sample(xy)
            ]

    with patch.object(
        cube_range_cache, "_decode", wraps=cube_range_cache._decode
    ) as decode:
        assert display("seam", -1, 1, [-0.75, -0.25, 0.25, 0.75]) == (
            [723, 719, 5, 6],
            [2, 1, 2, 2],
        )
        assert decode.call_count == 4  # Sums and counts for two of three source tiles.
        assert display("zoom", 0.01, 0.02, [0.015]) == ([5], [2])
        assert decode.call_count == 4
        assert display("east", 127, 129, [127.75, 128.25]) == ([260, 261], [2, 2])
        assert decode.call_count == 6  # Only the newly exposed middle tile.
        assert display("maximum", 5, 6, [5.25], "max") == ([20], [2])
        assert display("return", 5, 6, [5.25]) == ([15], [2])
        assert decode.call_count == 8
        both = selection
        selection = selection.model_copy(
            update={"end_time": selection.end_time.replace(hour=0)}
        )
        assert display("one-hour", 5, 6, [5.25]) == ([10], [1])
        assert decode.call_count == 10
        selection = both
        item["properties"]["updated"] = "2026-12-02T00:00:00Z"
        asset["eolab:publication_id"] = "second"
        assert display("refresh", 5, 6, [5.25]) == ([15], [2])
        assert decode.call_count == 12
        prepare_range_cache(descriptor, variable, clear=True)
        with pytest.raises(RasterConflictError, match="administrator"):
            display("withdrawn", 5, 6, [5.25])

        # Replace both observations and rebuild at the same labels and publication time.
        for hour, value in enumerate((70, 90)):
            with rasterio.open(
                observation_path(era5_archive, variable, 2, hour), "r+"
            ) as dataset:
                dataset.write(np.full(dataset.shape, value, dtype="float32"), 1)
        prepare_range_cache(descriptor, variable)
        asset["eolab:publication_id"] = "third"
        assert display("replacement", 5, 6, [5.25]) == ([80], [2])
        assert display("revisit", 5, 6, [5.25]) == ([80], [2])
        assert decode.call_count == 14

        del asset["eolab:publication_id"]
        for index in range(2):
            assert display(f"unidentified-{index}", 5, 6, [5.25]) == ([80], [2])
        assert decode.call_count == 18

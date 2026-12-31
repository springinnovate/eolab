"""Read temporal GeoTIFFs through native window, grid and work contracts."""

from dataclasses import replace
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest.mock import patch

import numpy
import pytest
import rasterio
from affine import Affine
from osgeo import gdal
from rasterio.crs import CRS
from rasterio.windows import Window

from eolab_app.raster.source_contract import source_work_for_blocks
from eolab_app.raster.temporal import (
    TemporalObservation,
    TemporalRasterDataset,
)


@pytest.fixture
def observation(tmp_path: Path) -> TemporalObservation:
    """Describe one published observation without creating a source file.

    Args:
        tmp_path: Isolated archive directory.

    Returns:
        Time and grid metadata with a path for the test's native source.
    """
    transform = Affine(0.25, 0, -180.125, 0, -0.25, 90.125)
    time = datetime(2000, 1, 1, tzinfo=timezone.utc)
    return TemporalObservation(
        path=tmp_path / "temperature_0.tif",
        time=time,
        reference_time=time,
        interval_start=time,
        interval_end=time,
        transform=transform,
        crs=CRS.from_epsg(4326),
        nodata=numpy.nan,
        cyclic_x=True,
    )


def test_read_preserves_published_column_order(
    observation: TemporalObservation,
) -> None:
    """Read published values unchanged and wrap equivalent point longitudes.

    Args:
        observation: Global grid whose two polar rows receive distinct column values.
    """
    with rasterio.open(
        observation.path,
        "w",
        driver="GTiff",
        height=721,
        width=1440,
        count=1,
        dtype="float32",
        crs=observation.crs,
        transform=observation.transform,
        nodata=observation.nodata,
        tiled=True,
        blockxsize=32,
        blockysize=32,
        compress="deflate",
        SPARSE_OK=True,
    ) as target:
        polar_rows = numpy.tile(numpy.arange(1440, dtype="float32"), (2, 1))
        target.write(polar_rows, 1, window=Window(0, 0, 1440, 2))

    with TemporalRasterDataset(observation) as dataset:
        numpy.testing.assert_array_equal(
            dataset.read(1, window=Window(718, 0, 4, 2)), [[718, 719, 720, 721]] * 2
        )
        assert dataset.index(-180, 90) == dataset.index(180, 90) == (0, 0)
        assert dataset.index(0, 90) == (0, 720)
        assert dataset.read(1, window=Window(0, 50, 1, 1), masked=True).mask.all()


@pytest.mark.parametrize("missing", [True, False])
def test_unreadable_observation_reports_native_failure(
    observation: TemporalObservation, missing: bool
) -> None:
    """Expose missing and corrupt TIFFs as actual source-read failures.

    Args:
        observation: Metadata pointing to the unreadable source.
        missing: Leave the path absent or supply invalid TIFF bytes.
    """
    if not missing:
        observation.path.write_bytes(b"invalid TIFF")
    with pytest.raises(rasterio.errors.RasterioError):
        with TemporalRasterDataset(observation):
            pass


@pytest.mark.parametrize(
    "dtype,nodata,row_step",
    [
        ("int16", -9999, -30),
        ("int16", None, -30),
        ("float64", -9999, 30),
    ],
)
def test_read_uses_admitted_regional_grid_and_validity(
    tmp_path: Path, dtype: str, nodata: int | None, row_step: int
) -> None:
    """Preserve projected grids, numeric precision, row order and validity.

    Args:
        tmp_path: Isolated archive directory.
        dtype: Original numeric data type.
        nodata: Explicit invalid value, or None.
        row_step: Signed distance between consecutive rows.
    """
    path = tmp_path / "annual_index.tif"
    transform = Affine(30, 0, 500000, 0, row_step, 4100000)
    values = numpy.zeros((5, 10), dtype=dtype)
    values[0, :5] = [0, 1, -9999, 3, 4]
    if dtype == "float64":
        values[0, 3:5] = [numpy.nan, numpy.inf]
    with rasterio.open(
        path,
        "w",
        driver="GTiff",
        height=5,
        width=10,
        count=1,
        dtype=dtype,
        crs="EPSG:32632",
        transform=transform,
        nodata=nodata,
    ) as target:
        target.write(values, 1)
    time = datetime(2023, 7, 15, tzinfo=timezone.utc)
    selected = TemporalObservation(
        path=path,
        time=time,
        reference_time=None,
        interval_start=time - timedelta(days=1),
        interval_end=time,
        transform=transform,
        crs=CRS.from_epsg(32632),
        nodata=nodata,
    )
    with TemporalRasterDataset(selected) as dataset:
        assert dataset.dtypes == (dtype,)
        assert dataset.index(499985, 4100000 + row_step / 2) == (0, -1)
        actual = dataset.read(1, window=Window(0, 0, 5, 1), masked=True)
        numpy.testing.assert_array_equal(actual.data, values[:1, :5])
        numpy.testing.assert_array_equal(
            actual.mask,
            [
                [
                    False,
                    False,
                    nodata is not None,
                    dtype == "float64",
                    dtype == "float64",
                ]
            ],
        )
        assert not dataset.read(1, window=Window(8, 4, 2, 1), masked=True).mask.any()


def test_cyclic_view_preserves_embedded_mask_and_edge_cells(
    observation: TemporalObservation,
) -> None:
    """Rotate data and embedded validity together across a partial edge block.

    Args:
        observation: Source time metadata reused for a small global TIFF.
    """
    path = observation.path.parent / "small.tif"
    transform = Affine(36, 0, -180, 0, -30, 90)
    with rasterio.Env(GDAL_TIFF_INTERNAL_MASK=True):
        with rasterio.open(
            path,
            "w",
            driver="GTiff",
            height=3,
            width=10,
            count=1,
            dtype="int16",
            crs="EPSG:4326",
            transform=transform,
            tiled=True,
            blockxsize=16,
            blockysize=16,
        ) as target:
            target.write(numpy.tile(numpy.arange(10, dtype="int16"), (3, 1)), 1)
            mask = numpy.full((3, 10), 255, dtype="uint8")
            mask[:, 2] = 0
            target.write_mask(mask)
    selected = replace(observation, path=path, transform=transform, nodata=None)
    with TemporalRasterDataset(selected) as dataset:
        dataset.prepare_column_view(3)
        # Both sides of the seam read the same data and mask tiles separately.
        with patch.object(gdal, "OpenEx", wraps=gdal.OpenEx) as inspect_mask:
            assert source_work_for_blocks(dataset, ()) == (0, 0)
            work = source_work_for_blocks(dataset, ((0, 6), (0, 7)))
            assert work == (4, 2 * 16**2 * 4)
            inspect_mask.assert_called_once()
        actual = dataset.read(1, window=Window(6, 0, 4, 1), masked=True)
        numpy.testing.assert_array_equal(actual.data, [[9, 0, 1, 2]])
        numpy.testing.assert_array_equal(actual.mask, [[False, False, False, True]])


def test_cyclic_source_work_counts_each_intersecting_tiff_block(
    observation: TemporalObservation,
) -> None:
    """Charge both physical blocks when one logical window crosses a TIFF tile.

    Args:
        observation: Time metadata reused for a two-tile global raster.
    """
    path = observation.path.parent / "two-tiles.tif"
    transform = Affine(7.5, 0, -180, 0, -30, 90)
    with rasterio.open(
        path,
        "w",
        driver="GTiff",
        height=3,
        width=48,
        count=1,
        dtype="float32",
        crs="EPSG:4326",
        transform=transform,
        tiled=True,
        blockxsize=32,
        blockysize=32,
    ) as target:
        target.write(numpy.ones((3, 48), dtype="float32"), 1)
    selected = replace(observation, path=path, transform=transform, nodata=None)
    with TemporalRasterDataset(selected) as dataset:
        reads, decoded = source_work_for_blocks(dataset, ((0, 1),))
    assert reads == 2
    assert decoded == 48 * 3 * 5

"""Exercise pre-caching, mixed-method fit inputs and single-band maps on the same local tiles."""

import json
from pathlib import Path
import shutil
from typing import Any
from unittest.mock import Mock

import ee
import numpy as np
import pytest
import rasterio
from rasterio.io import MemoryFile
from rasterio.transform import from_origin
from shapely.geometry import box

from eolab_app.processing.habitat_earth_engine import (
    HabitatEarthEngineSettings,
    HabitatTiles,
    get_habitat_tiles,
    get_prepared_habitat_tiles,
    load_habitat_stack,
    prepare_habitat_band_views,
)
from scripts.prepare_habitat_variants import prepare_variants
from test_habitat_earth_engine import _use_offline_earth_engine


def test_prepared_variants_supply_the_same_scientific_pixels_to_maps_and_fits(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Prepare three profiles, then mix sources offline and compare map and fit pixel values.

    Args:
        tmp_path: Empty footprint, cache and attempt workspace.
        monkeypatch: Supply offline Earth Engine transport and forbid later connections.
    """
    year = 2018
    footprint = tmp_path / "archive"
    tile = footprint / "0_0" / "tile.tif"
    tile.parent.mkdir(parents=True)
    grid = dict(
        driver="GTiff",
        width=128,
        height=128,
        dtype="float32",
        crs="EPSG:6933",
        transform=from_origin(0, 0, 500, 500),
        nodata=-9999,
    )
    with rasterio.open(tile, "w", count=1, **grid) as source:
        source.write(np.zeros((128, 128), dtype="float32"), 1)
    stack = load_habitat_stack(year)
    bands = [b for b in stack.bands if b.role in ("predictor", "response")]
    replies = []
    for profile in (1, 2, 3):
        with MemoryFile() as file:
            with file.open(count=len(bands), **grid) as out:
                for channel, band in enumerate(bands, 1):
                    pixels = np.full(
                        (128, 128), profile * 100 + channel, dtype="float32"
                    )
                    pixels[0, 0] = -9999
                    out.write(pixels, channel)
            replies.append(file.read())
    # Initialize the official client afresh for each producer profile.
    from scripts import prepare_habitat_variants as command

    original = command.get_habitat_tiles

    def download(*args: Any, **kwargs: Any) -> HabitatTiles:
        """Prepare one profile through the shared downloader with synthetic HTTP pixels.

        Args:
            args: Area, scientific profile and worker connection.
            kwargs: Cache, staging and progress callbacks.

        Returns:
            Actual published tile metadata.
        """
        with pytest.MonkeyPatch.context() as patch:
            _use_offline_earth_engine(patch, [({"status": "200"}, replies.pop(0))])
            return original(*args, **kwargs)

    cache = tmp_path / "cache"
    settings = HabitatEarthEngineSettings("test", tmp_path / "unused-key")
    with monkeypatch.context() as patch:
        patch.setattr(command, "get_habitat_tiles", download)
        prepare_variants(footprint, cache, year, settings)
    assert not replies and len(list(cache.glob("*/configuration.json"))) == 3
    monkeypatch.setattr(
        ee, "Initialize", Mock(side_effect=AssertionError("unexpected network access"))
    )
    published = (
        tmp_path
        / f"ecosystem-condition-{year}-{stack.raster_configuration_sha256[:12]}"
    )
    published.mkdir()
    shutil.copyfile(tile, published / f"y{year}_example.tif")
    inventory = published / "tiles.json"
    inventory.write_text(
        json.dumps(
            {"configuration": stack.raster_configuration_sha256, "tiles": ["0_0"]}
        )
    )
    prepare_variants(inventory, cache, year, HabitatEarthEngineSettings("test", None))
    mixed = load_habitat_stack(
        year, {"era5_daily": "bilinear", "landsat_ndvi": "bicubic"}
    )
    assert not (cache / mixed.raster_configuration_sha256).exists()
    area = box(1, -63999, 63999, -1)
    names = {b.identifier: n for b, n in zip(mixed.bands, mixed.band_names())}
    selected = (names["d24"], names["d03"], names["d25"])
    only_nearest = tmp_path / "nearest-only"
    nearest = load_habitat_stack(year, dict.fromkeys(stack.interpolation, "nearest"))
    namespace = nearest.raster_configuration_sha256
    shutil.copytree(cache / namespace, only_nearest / namespace)
    assert (
        get_prepared_habitat_tiles(area, mixed, only_nearest, selected).missing_tiles
        == 1
    )
    landform = next(
        name
        for band, name in zip(mixed.bands, mixed.band_names())
        if band.computation == "landform_type"
    )
    assert (
        get_prepared_habitat_tiles(area, mixed, only_nearest, (landform,)).missing_tiles
        == 0
    )
    # d25 is a mixed-source climate predictor whose method follows daily ERA5.
    for requested in (selected, (selected[0],), (selected[1],)):
        tiles = get_prepared_habitat_tiles(area, mixed, cache, requested)
        assert tiles.required_tiles == 1 and tiles.missing_tiles == 0
        with prepare_habitat_band_views(tiles, tmp_path, requested) as views:
            for name in requested:
                channel = list(tiles.bands).index(name) + 1
                expected = (3 if name == names["d03"] else 2) * 100 + channel
                with rasterio.open(views[name]) as source:
                    pixels = source.read(1, masked=True)
                    assert pixels.mask[0, 0]
                    np.testing.assert_array_equal(pixels.compressed(), expected)

    # The original 2018 namespace can supply nearest pixels without a new download.
    original = (
        only_nearest
        / "9be91a81026eedb9dcdb9c1705c1fe489c51634f006c3338b9068947dc917597"
    )
    (only_nearest / namespace).rename(original)
    restored = get_prepared_habitat_tiles(area, nearest, only_nearest, selected)
    assert restored.missing_tiles == 0
    assert restored.producing_configurations(selected[0]) == [original.name]
    assert (
        get_prepared_habitat_tiles(area, mixed, only_nearest, selected).missing_tiles
        == 1
    )
    warm = get_habitat_tiles(
        area,
        nearest,
        settings,
        cache_directory=only_nearest,
        working_directory=tmp_path,
        check_cancelled=lambda: None,
        progress=lambda _: None,
    )
    assert warm.tiles == restored.tiles
    with prepare_habitat_band_views(restored, tmp_path, (selected[0],)) as views:
        with rasterio.open(views[selected[0]]) as published:
            channel = list(restored.bands).index(selected[0]) + 1
            np.testing.assert_array_equal(
                published.read(1, masked=True).compressed(), 100 + channel
            )

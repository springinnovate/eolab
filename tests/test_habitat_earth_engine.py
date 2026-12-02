"""Fetch and reuse Habitat tiles with the official offline Earth Engine client."""

from collections.abc import Callable, Iterator
from dataclasses import replace
from importlib.resources import files
import io
import json
import multiprocessing
from multiprocessing.synchronize import Barrier, Event
from pathlib import Path
from threading import Barrier as ThreadBarrier
from threading import Event as ThreadEvent
from threading import Lock
from threading import get_ident
from typing import Any
from unittest.mock import Mock, patch

import ee
from google.auth.exceptions import GoogleAuthError
from googleapiclient.http import HttpMockSequence
from httplib2 import Response
from nhi_terrestrial_integrity_modeling.analysis_config import RasterStackConfiguration
import numpy as np
import pytest
import rasterio
from rasterio.crs import CRS
from rasterio.io import MemoryFile
from rasterio.transform import from_origin
from shapely.geometry import MultiPolygon, box
from shapely.geometry.base import BaseGeometry

from eolab_app.processing.habitat_earth_engine import (
    HabitatCacheCoverage,
    HabitatEarthEngineSettings,
    HabitatTileProgress,
    get_cached_habitat_tiles,
    get_habitat_tiles,
    inspect_habitat_cache,
    inspect_habitat_cache_inventory,
    load_habitat_stack,
)
from eolab_app.processing import habitat_earth_engine
from eolab_app.processing import habitat_tile_downloads
from eolab_app.raster.read_cancellation import RasterReadCancelled
from eolab_app.settings import load_processing_worker_settings


def test_worker_loads_optional_habitat_connection(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Load private Habitat settings without reading credentials or creating a cache.

    Args:
        tmp_path: Separate source, result and not-yet-mounted credential paths.
        monkeypatch: Isolate the worker environment from developer settings.
    """
    monkeypatch.setenv("CATALOG_INTERNAL_URL", "http://catalog")
    monkeypatch.setenv("SCAN_MOUNT_PATH", str(tmp_path / "sources"))
    monkeypatch.setenv("PROCESSING_DATA_PATH", str(tmp_path / "processing"))
    monkeypatch.setenv("VECTOR_UPLOAD_DATA_PATH", str(tmp_path / "uploads"))
    monkeypatch.delenv("HABITAT_EARTH_ENGINE_PROJECT", raising=False)
    monkeypatch.delenv("HABITAT_EARTH_ENGINE_CREDENTIALS_FILE", raising=False)
    assert load_processing_worker_settings().habitat_earth_engine is None
    monkeypatch.setenv("HABITAT_EARTH_ENGINE_PROJECT", "habitat-project")
    with pytest.raises(ValueError, match="CREDENTIALS_FILE"):
        load_processing_worker_settings()
    credentials = tmp_path / "secrets" / "habitat.json"
    monkeypatch.setenv("HABITAT_EARTH_ENGINE_CREDENTIALS_FILE", str(credentials))
    runtime = load_processing_worker_settings().habitat_earth_engine
    assert runtime.connection == HabitatEarthEngineSettings(
        "habitat-project", credentials
    )
    assert runtime.cache_directory == tmp_path / "processing" / "habitat-cache"
    assert not runtime.cache_directory.exists()


def _load_test_stack(year: int) -> RasterStackConfiguration:
    """Use original reference, response and predictor bands on a tiny fixed grid.

    Args:
        year: Source year loaded through the scientific configuration producer.

    Returns:
        Packaged scientific settings with three bands and two-pixel test tiles.
    """
    original = load_habitat_stack(year)
    return replace(
        original,
        bands=tuple(
            next(band for band in original.bands if band.role == role)
            for role in ("reference", "response", "predictor")
        ),
        grid=replace(
            original.grid,
            pixel_size_meters=10,
            tile_size_pixels=2,
            origin_x=7,
            origin_y=11,
        ),
    )


@pytest.fixture
def stack() -> RasterStackConfiguration:
    """Return the 2019 scientific configuration on the small test grid.

    Returns:
        Original reference, predictor and response definitions on two-pixel tiles.
    """
    return _load_test_stack(2019)


@pytest.fixture
def working_directory(tmp_path: Path) -> Path:
    """Create an attempt directory beside the persistent cache.

    Args:
        tmp_path: Parent directory shared by the test's cache and attempt.

    Returns:
        Empty attempt directory on the same filesystem as the cache.
    """
    directory = tmp_path / "attempt"
    directory.mkdir()
    return directory


_PixelResponse = tuple[dict[str, str], bytes | str]


def _use_offline_earth_engine(
    monkeypatch: pytest.MonkeyPatch,
    responses: list[_PixelResponse] | Callable[[float, float], _PixelResponse],
    *,
    before_pixel_response: Callable[[], None] | None = None,
    transports: list[tuple[int, Mock]] | None = None,
) -> Mock:
    """Feed discovery metadata and pixel responses to the official HTTP client.

    Args:
        monkeypatch: Restore client initialization and credential loading afterward.
        responses: Canned replies or a function accepting the requested tile origin.
            With multiple canned replies, successful tiles are matched by grid
            origin so concurrent requests can arrive in either order.
        before_pixel_response: Coordinate concurrent downloads before returning pixels.
        transports: Record created HTTP connections and their owning thread IDs.

    Returns:
        Spy recording HTTP requests handled by the in-memory transport.
    """
    metadata = files(ee).joinpath("tests")
    discovery = metadata.joinpath("cloud_api_discovery_document.json").read_text(
        encoding="utf-8"
    )
    algorithms = metadata.joinpath("algorithms.json").read_text(encoding="utf-8")
    metadata_transport = HttpMockSequence(
        [
            ({"status": "200"}, discovery),
            ({"status": "200"}, discovery),
            ({"status": "200"}, algorithms),
        ]
    )
    replies = [] if callable(responses) else list(responses)
    positioned = {}
    if len(replies) > 1:
        for reply in replies[:]:
            headers, payload = reply
            if headers["status"] == "200" and isinstance(payload, bytes):
                with MemoryFile(payload) as memory, memory.open() as dataset:
                    positioned[dataset.transform.c, dataset.transform.f] = reply
                replies.remove(reply)
    lock = Lock()

    def request(uri: str, *args: Any, **kwargs: Any) -> tuple[Response, bytes | str]:
        """Return the controlled HTTP response, coordinating concurrent downloads.

        Args:
            uri: Official Earth Engine API request URL.
            args: Positional arguments passed through to the test transport.
            kwargs: Keyword arguments passed through to the test transport.

        Returns:
            HTTP response metadata and body from the in-memory transport.
        """
        if "image:computePixels" not in uri:
            with lock:
                return metadata_transport.request(uri, *args, **kwargs)
        affine = json.loads(kwargs["body"])["grid"]["affineTransform"]
        origin = (affine["translateX"], affine["translateY"])
        if callable(responses):
            headers, body = responses(*origin)
        else:
            with lock:
                reply = positioned.pop(origin, None)
                headers, body = replies.pop(0) if reply is None else reply
        if before_pixel_response is not None:
            before_pixel_response()
        return Response(headers), body.encode() if isinstance(body, str) else body

    requests = Mock(wraps=request)

    def create_transport(*, timeout: float) -> Mock:
        """Use the offline request handler in a fresh, thread-owned transport.

        Args:
            timeout: Socket timeout selected by the acquisition transport.

        Returns:
            One HTTP connection with the same request and close API as Http.
        """
        owner = get_ident()

        def owned_request(*args: Any, **kwargs: Any) -> tuple[Response, bytes | str]:
            """Reject using a connection from another request thread.

            Args:
                *args: HTTP request URI and method.
                **kwargs: HTTP request options.

            Returns:
                Fixture HTTP status and response body.
            """
            assert get_ident() == owner
            return requests(*args, **kwargs)

        connection = Mock(spec=["request", "close", "timeout"], timeout=timeout)
        connection.request.side_effect = owned_request
        if transports is not None:
            transports.append((owner, connection))
        return connection

    ee.Reset()
    monkeypatch.setattr(ee, "ServiceAccountCredentials", Mock(return_value=None))
    monkeypatch.setattr(habitat_earth_engine, "Http", create_transport)
    monkeypatch.setattr(
        "urllib.request.urlopen", lambda *args, **kwargs: io.BytesIO(b"{}")
    )
    return requests


@pytest.fixture(autouse=True)
def reset_earth_engine() -> Iterator[None]:
    """Keep the process-global Earth Engine client isolated between tests.

    Yields:
        No value; reset the client after each test.
    """
    yield
    ee.Reset()


def _tile_bytes(left: float, top: float, *, last_value: float = 3) -> bytes:
    """Create two float bands with valid zeros and different missing pixels.

    Args:
        left: Tile's western grid coordinate.
        top: Tile's northern grid coordinate.
        last_value: Last valid pixel of the first band, distinguishing concurrent writers.

    Returns:
        Complete GeoTIFF bytes in the original acquisition projection.
    """
    with MemoryFile() as memory:
        with memory.open(
            driver="GTiff",
            width=2,
            height=2,
            count=2,
            dtype="float32",
            crs="EPSG:6933",
            transform=from_origin(left, top, 10, 10),
            nodata=-9999,
        ) as dataset:
            dataset.write(
                np.array(
                    [[[0, -9999], [2, last_value]], [[4, 0], [-9999, 7]]],
                    dtype="float32",
                )
            )
        return memory.read()


@pytest.mark.parametrize(
    "area, expected",
    [
        (box(7, 11, 47, 51), [(7, 51), (27, 51), (7, 31), (27, 31)]),
        (
            box(7, 11, 67, 71),
            [
                (7, 71),
                (27, 71),
                (47, 71),
                (7, 51),
                (27, 51),
                (47, 51),
                (7, 31),
                (27, 31),
                (47, 31),
            ],
        ),
        (
            box(7, 11, 67, 71).difference(box(27, 31, 47, 51)),
            [
                (7, 71),
                (27, 71),
                (47, 71),
                (7, 51),
                (47, 51),
                (7, 31),
                (27, 31),
                (47, 31),
            ],
        ),
        (MultiPolygon([box(7, 31, 27, 51), box(27, 11, 47, 31)]), [(7, 51), (27, 31)]),
        (
            box(26.99999, 30.99999, 27.00001, 31.00001),
            [(7, 51), (27, 51), (7, 31), (27, 31)],
        ),
    ],
    ids=[
        "aligned",
        "strict-interior",
        "hole",
        "disconnected-touching",
        "thin-boundary-overlap",
    ],
)
def test_tile_selection_preserves_positive_area_and_grid_order(
    stack: RasterStackConfiguration,
    area: BaseGeometry,
    expected: list[tuple[int, int]],
) -> None:
    """Keep exact grid identities for interiors, holes and boundary contacts.

    Args:
        stack: Scientific configuration on the small acquisition grid.
        area: Valid projected geometry with known positive-area tile overlaps.
        expected: Tile upper-left coordinates in north-to-south row order.
    """
    # Planning needs only a positive-area predicate, even on boundary tiles.
    with patch.object(
        BaseGeometry,
        "intersection",
        side_effect=AssertionError("constructed tile overlay"),
    ):
        tiles = habitat_earth_engine._select_tile_grids(area, stack.grid)
    assert [(tile.transform.c, tile.transform.f) for tile in tiles] == expected
    assert all(
        tile.width == tile.height == stack.grid.tile_size_pixels for tile in tiles
    )
    assert all(tile.crs == CRS.from_string(stack.grid.crs) for tile in tiles)


def test_inspect_missing_cache_counts_only_tiles_intersecting_the_aoi(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    stack: RasterStackConfiguration,
) -> None:
    """Inspect disconnected polygons without fetching or creating a cache.

    Args:
        tmp_path: Parent of a persistent cache that does not exist yet.
        monkeypatch: Reject Earth Engine connections, requests and raster reads.
        stack: Scientific configuration on the small acquisition grid.
    """
    for owner, name in (
        (ee, "ServiceAccountCredentials"),
        (ee, "Initialize"),
        (ee.data, "computePixels"),
        (rasterio, "open"),
    ):
        monkeypatch.setattr(owner, name, Mock(side_effect=AssertionError("inspection")))
    cache = tmp_path / "cache"
    area = MultiPolygon([box(7, 31, 27, 51), box(27, 11, 47, 31)])

    coverage = inspect_habitat_cache(area, stack, cache)

    assert coverage == HabitatCacheCoverage(
        configuration_sha256=stack.raster_configuration_sha256,
        year=2019,
        required_tiles=2,
        cached_tiles=0,
        missing_tiles=2,
    )
    assert not cache.exists()


def test_inspect_cache_matches_acquisition_coverage_and_stack_identity(
    tmp_path: Path,
    working_directory: Path,
    monkeypatch: pytest.MonkeyPatch,
    stack: RasterStackConfiguration,
) -> None:
    """Count acquired overlapping tiles while separating years and stack definitions.

    Args:
        tmp_path: Parent of the persistent cache.
        working_directory: Existing private acquisition attempt directory.
        monkeypatch: Download through the offline transport, then reject pixel reads.
        stack: Scientific configuration on the small acquisition grid.
    """
    cache = tmp_path / "cache"
    cached_area = box(7, 31, 47, 51)
    _use_offline_earth_engine(
        monkeypatch,
        [
            ({"status": "200"}, _tile_bytes(7, 51)),
            ({"status": "200"}, _tile_bytes(27, 51)),
        ],
    )
    get_habitat_tiles(
        cached_area,
        stack,
        HabitatEarthEngineSettings("habitat-test", tmp_path / "key.json"),
        cache_directory=cache,
        working_directory=working_directory,
        progress=Mock(),
        check_cancelled=Mock(),
    )
    for owner, name in (
        (ee, "ServiceAccountCredentials"),
        (ee, "Initialize"),
        (ee.data, "computePixels"),
        (rasterio, "open"),
    ):
        monkeypatch.setattr(owner, name, Mock(side_effect=AssertionError("inspection")))
    area = MultiPolygon([box(7, 31, 27, 51), box(27, 11, 47, 31)])

    assert inspect_habitat_cache(area, stack, cache) == HabitatCacheCoverage(
        configuration_sha256=stack.raster_configuration_sha256,
        year=2019,
        required_tiles=2,
        cached_tiles=1,
        missing_tiles=1,
    )
    assert inspect_habitat_cache(cached_area, stack, cache) == HabitatCacheCoverage(
        configuration_sha256=stack.raster_configuration_sha256,
        year=2019,
        required_tiles=2,
        cached_tiles=2,
        missing_tiles=0,
    )
    for other_stack in (
        _load_test_stack(2018),
        # The loader supplies identity; replacing other fields does not recompute it.
        replace(stack, raster_configuration_sha256="b" * 64),
    ):
        assert inspect_habitat_cache(area, other_stack, cache) == HabitatCacheCoverage(
            configuration_sha256=other_stack.raster_configuration_sha256,
            year=other_stack.year,
            required_tiles=2,
            cached_tiles=0,
            missing_tiles=2,
        )


def test_download_preserves_pixels_and_reuses_completed_tiles(
    tmp_path: Path,
    working_directory: Path,
    monkeypatch: pytest.MonkeyPatch,
    stack: RasterStackConfiguration,
) -> None:
    """Publish complete original tiles and reuse them without credentials or reads.

    Args:
        tmp_path: Persistent cache parent directory.
        working_directory: Existing private attempt directory.
        monkeypatch: Install the offline Earth Engine transport.
        stack: Original scientific definitions with a small acquisition grid.
    """
    requests = _use_offline_earth_engine(
        monkeypatch,
        [
            (dict(status="200"), _tile_bytes(7, 51)),
            (dict(status="200"), _tile_bytes(27, 31)),
        ],
    )
    progress = Mock()
    settings = HabitatEarthEngineSettings("habitat-test", tmp_path / "key.json")
    area = MultiPolygon([box(7, 31, 27, 51), box(27, 11, 47, 31)])
    cache = tmp_path / "cache"
    # Both omitted and explicitly selected defaults reuse the published 2019 v4 namespace.
    assert (
        stack.raster_configuration_sha256
        == "d43b5358d5d27564d6ccb5c60329e556c5239768f06ec10e33beff123d0f2e6b"
    )
    assert (
        load_habitat_stack(2019, dict(stack.interpolation)).raster_configuration_sha256
        == stack.raster_configuration_sha256
    )
    # Published 2019 stack v3 namespace, before coarse predictors were interpolated.
    previous = (
        cache / "a16a2a542da559d54f41f0e4acf994dcaa02ffaf27d307ee125a1d3b32753998"
    )
    old_tile = previous / "0_-2" / "tile.tif"
    old_tile.parent.mkdir(parents=True)
    old_tile.write_bytes(_tile_bytes(7, 51))
    assert inspect_habitat_cache(area, stack, cache).cached_tiles == 0
    assert not get_cached_habitat_tiles(area, stack, cache).tiles
    result = get_habitat_tiles(
        area,
        stack,
        settings,
        cache_directory=cache,
        working_directory=working_directory,
        progress=progress,
        check_cancelled=Mock(),
    )
    names = stack.band_names()[1:]
    assert len(result.tiles) == 2
    assert [path.parent.name for path in result.tiles] == ["0_-2", "1_-1"]
    assert tuple(result.bands) == names
    assert tuple(result.bands.values()) == stack.bands[1:]
    assert [
        (call.args[0].completed, call.args[0].total) for call in progress.call_args_list
    ] == [(0, 2), (1, 2), (2, 2)]
    ee.ServiceAccountCredentials.assert_called_once_with(
        key_file=str(settings.credentials_file)
    )
    pixel_requests = [
        call
        for call in requests.call_args_list
        if "image:computePixels" in call.args[0]
    ]
    assert len(pixel_requests) == 2
    for path, call, (left, top) in zip(
        result.tiles, pixel_requests, [(7, 51), (27, 31)], strict=True
    ):
        assert path.parent.parent == cache / stack.raster_configuration_sha256
        assert "/projects/habitat-test/image:computePixels" in call.args[0]
        request = json.loads(call.kwargs["body"])
        assert request["fileFormat"] == "GEO_TIFF"
        assert request["bandIds"] == list(names)
        assert request["grid"]["dimensions"] == {"width": 2, "height": 2}
        assert request["grid"]["affineTransform"] == {
            "scaleX": 10,
            "shearX": 0,
            "translateX": left,
            "shearY": 0,
            "scaleY": -10,
            "translateY": top,
        }
        assert CRS.from_wkt(request["grid"]["crsWkt"]) == CRS.from_epsg(6933)
        with rasterio.open(path) as dataset:
            assert dataset.descriptions == names
            assert dataset.transform == from_origin(left, top, 10, 10)
            assert dataset.crs == CRS.from_epsg(6933)
            assert dataset.dtypes == ("float32", "float32")
            pixels = dataset.read(masked=True)
            np.testing.assert_array_equal(
                pixels.mask,
                [[[False, True], [False, False]], [[False, False], [True, False]]],
            )
            assert pixels[0, 0, 0] == pixels[1, 0, 1] == 0
            assert pixels[0, 1, 1] == 3
            assert pixels[1, 1, 1] == 7

    ee.Reset()
    with monkeypatch.context() as warm:
        for owner, name in (
            (ee, "ServiceAccountCredentials"),
            (ee, "Initialize"),
            (habitat_earth_engine, "build_earth_engine_stack"),
            (rasterio, "open"),
        ):
            warm.setattr(owner, name, Mock(side_effect=AssertionError("cache hit")))
        progress.reset_mock()
        repeated = get_habitat_tiles(
            area,
            stack,
            HabitatEarthEngineSettings(
                "another-project", tmp_path / "missing-key.json"
            ),
            cache_directory=cache,
            working_directory=working_directory,
            progress=progress,
            check_cancelled=Mock(),
        )
    assert repeated == result
    measurement = progress.call_args.args[0]
    assert measurement.cached_tiles == 2 and measurement.downloaded_tiles == 0
    assert measurement.downloaded_bytes == 0 and measurement.elapsed_seconds == 0
    assert measurement.last_download_at is None
    assert [
        (call.args[0].completed, call.args[0].total) for call in progress.call_args_list
    ] == [(2, 2)]
    assert list(working_directory.iterdir()) == []


def test_overlap_fetches_only_missing_tiles_and_years_have_separate_entries(
    tmp_path: Path,
    working_directory: Path,
    monkeypatch: pytest.MonkeyPatch,
    stack: RasterStackConfiguration,
) -> None:
    """Reuse an overlapping tile while keeping another source year's pixels separate.

    Args:
        tmp_path: Private cache and working directory parent.
        working_directory: Existing private attempt directory.
        monkeypatch: Install the official client's offline transport.
        stack: Original scientific definitions with a small acquisition grid.
    """
    cache = tmp_path / "cache"
    settings = HabitatEarthEngineSettings("habitat-test", tmp_path / "key.json")
    with monkeypatch.context() as first:
        _use_offline_earth_engine(first, [({"status": "200"}, _tile_bytes(27, 31))])
        initial = get_habitat_tiles(
            box(27, 11, 47, 31),
            stack,
            settings,
            cache_directory=cache,
            working_directory=working_directory,
            progress=Mock(),
            check_cancelled=Mock(),
        )
    with monkeypatch.context() as overlap:
        requests = _use_offline_earth_engine(
            overlap, [({"status": "200"}, _tile_bytes(7, 31))]
        )
        expanded = get_habitat_tiles(
            box(7, 11, 47, 31),
            stack,
            settings,
            cache_directory=cache,
            working_directory=working_directory,
            progress=Mock(),
            check_cancelled=Mock(),
        )
    assert expanded.tiles[1] == initial.tiles[0]
    assert (
        sum("image:computePixels" in call.args[0] for call in requests.call_args_list)
        == 1
    )
    with monkeypatch.context() as another_year:
        _use_offline_earth_engine(
            another_year, [({"status": "200"}, _tile_bytes(27, 31))]
        )
        earlier = get_habitat_tiles(
            box(27, 11, 47, 31),
            _load_test_stack(2018),
            settings,
            cache_directory=cache,
            working_directory=working_directory,
            progress=Mock(),
            check_cancelled=Mock(),
        )
    assert earlier.tiles[0] != initial.tiles[0]
    assert len(list(cache.rglob("tile.tif"))) == 3
    assert list(working_directory.iterdir()) == []


@pytest.mark.parametrize("invalid_raster", ["wrong-grid", "truncated-pixels"])
def test_invalid_download_removes_its_private_directory(
    tmp_path: Path,
    working_directory: Path,
    monkeypatch: pytest.MonkeyPatch,
    stack: RasterStackConfiguration,
    invalid_raster: str,
) -> None:
    """Reject invalid external raster data without retaining a partial download.

    Args:
        tmp_path: Persistent cache parent directory.
        working_directory: Caller directory containing an unrelated file.
        monkeypatch: Install the offline Earth Engine transport.
        stack: Scientific settings used to request one tile.
        invalid_raster: Return an incorrect grid or incomplete pixel data.
    """
    retained = working_directory / "keep.txt"
    retained.write_text("caller-owned", encoding="utf-8")
    payload = (
        _tile_bytes(8, 31)
        if invalid_raster == "wrong-grid"
        else _tile_bytes(7, 31)[:-16]
    )
    _use_offline_earth_engine(monkeypatch, [({"status": "200"}, payload)])
    progress = Mock()
    expected = (
        ValueError if invalid_raster == "wrong-grid" else rasterio.errors.RasterioError
    )
    with pytest.raises(expected):
        get_habitat_tiles(
            box(7, 11, 27, 31),
            stack,
            HabitatEarthEngineSettings("habitat-test", tmp_path / "key.json"),
            cache_directory=tmp_path / "cache",
            working_directory=working_directory,
            progress=progress,
            check_cancelled=Mock(),
        )
    assert retained.read_text(encoding="utf-8") == "caller-owned"
    assert not list((tmp_path / "cache").rglob("tile.tif"))
    assert list(working_directory.iterdir()) == [retained]
    assert [
        (call.args[0].completed, call.args[0].total) for call in progress.call_args_list
    ] == [(0, 1)]


def test_cancellation_preserves_completed_tiles(
    tmp_path: Path,
    working_directory: Path,
    monkeypatch: pytest.MonkeyPatch,
    stack: RasterStackConfiguration,
) -> None:
    """Keep completed tiles when cancellation interrupts another download.

    Args:
        tmp_path: Persistent cache parent directory.
        working_directory: Existing private attempt directory.
        monkeypatch: Install the offline Earth Engine transport.
        stack: Scientific settings used to request two tiles.
    """
    _use_offline_earth_engine(
        monkeypatch,
        [
            ({"status": "200"}, _tile_bytes(7, 31)),
            ({"status": "200"}, _tile_bytes(27, 31)),
        ],
    )
    updates: list[tuple[int, int]] = []

    def check_cancelled() -> None:
        """Cancel with one published tile and another in private staging."""
        if (
            updates
            and updates[-1][0] == 1
            and any(working_directory.glob("*/tile.tif"))
        ):
            raise RasterReadCancelled()

    with pytest.raises(RasterReadCancelled):
        get_habitat_tiles(
            box(7, 11, 47, 31),
            stack,
            HabitatEarthEngineSettings("habitat-test", tmp_path / "key.json"),
            cache_directory=tmp_path / "cache",
            working_directory=working_directory,
            progress=lambda update: updates.append((update.completed, update.total)),
            check_cancelled=check_cancelled,
        )
    cached = list((tmp_path / "cache").rglob("tile.tif"))
    assert len(cached) == 1
    with rasterio.open(cached[0]) as dataset:
        assert dataset.transform == from_origin(7, 31, 10, 10)
        assert dataset.read(1)[1, 1] == 3
    assert list(working_directory.iterdir()) == []
    assert updates == [(0, 2), (1, 2)]
    inventory = inspect_habitat_cache_inventory(tmp_path / "cache")
    assert len(inventory) == 1
    assert inventory[0].cached_tiles == 1
    assert inventory[0].stored_bytes == cached[0].stat().st_size
    assert inventory[0].configuration.year == stack.year


def test_provider_failure_preserves_safe_reason_and_continues_to_next_tile(
    tmp_path: Path,
    working_directory: Path,
    monkeypatch: pytest.MonkeyPatch,
    stack: RasterStackConfiguration,
) -> None:
    """Retain a safe provider reason, complete the next tile and retry only the gap.

    Args:
        tmp_path: Persistent cache and credentials fixture paths.
        working_directory: Private attempt staging beside the cache.
        monkeypatch: Install controlled responses through the official HTTP client.
        stack: Two-band stack with two adjacent required tiles.
    """
    reason = (
        "Image.select: Band 'mean' is unavailable. "
        "Request https://storage.example/data?X-Goog-Signature=signature-secret "
        "by service-user@example.org. Authorization: Bearer bearer-secret "
        "access_token='token-secret' credential=/run/private/credential-file.json "
        "-----BEGIN PRIVATE KEY-----\nkey-material-secret\n-----END PRIVATE KEY-----"
    )
    _use_offline_earth_engine(
        monkeypatch,
        [
            (
                {"status": "403"},
                json.dumps({"error": {"code": 403, "message": reason}}),
            ),
            ({"status": "200"}, _tile_bytes(27, 31)),
        ],
    )
    area = box(7, 11, 47, 31)
    cache = tmp_path / "cache"
    options = {
        "cache_directory": cache,
        "working_directory": working_directory,
        "progress": Mock(),
        "check_cancelled": Mock(),
    }
    settings = HabitatEarthEngineSettings("habitat-test", tmp_path / "key.json")
    acquisition = get_habitat_tiles(area, stack, settings, **options)
    assert acquisition.required_tiles == 2 and acquisition.missing_tiles == 1
    assert [path.parent.name for path in acquisition.tiles] == ["1_-1"]
    assert [
        (call.args[0].completed, call.args[0].total)
        for call in options["progress"].call_args_list
    ] == [
        (0, 2),
        (0, 2),
        (1, 2),
    ]
    (failure,) = acquisition.failures
    assert (failure.column, failure.row, failure.httpStatus) == (0, -1, 403)
    assert failure.stage == "download" and failure.code == "earth_engine_access_denied"
    assert "Image.select: Band 'mean' is unavailable." in failure.detail
    for secret in (
        "signature-secret",
        "service-user@example.org",
        "bearer-secret",
        "token-secret",
        "credential-file.json",
        "key-material-secret",
        "https://storage.example",
    ):
        assert secret not in failure.model_dump_json()
    assert list(working_directory.iterdir()) == []

    with pytest.MonkeyPatch.context() as cached:
        cached.setattr(
            ee, "Initialize", Mock(side_effect=AssertionError("cache-only read"))
        )
        available = get_cached_habitat_tiles(area, stack, cache)
    assert available.tiles == acquisition.tiles
    assert available.required_tiles == 2 and available.missing_tiles == 1
    assert available.failures == ()

    _use_offline_earth_engine(monkeypatch, [({"status": "200"}, _tile_bytes(7, 31))])
    repeated = get_habitat_tiles(area, stack, settings, **options)
    assert repeated.missing_tiles == 0 and repeated.failures == ()
    assert [path.parent.name for path in repeated.tiles] == ["0_-1", "1_-1"]


def test_successful_tiles_increase_download_concurrency_without_reordering_cache_paths(
    tmp_path: Path,
    working_directory: Path,
    monkeypatch: pytest.MonkeyPatch,
    stack: RasterStackConfiguration,
) -> None:
    """Overlap tile requests after clean successes and retain their grid order.

    Args:
        tmp_path: Parent of the cache and credential fixtures.
        working_directory: Private acquisition staging directory.
        monkeypatch: Serve coordinate-matched tiles through the offline SDK.
        stack: Scientific definitions on the two-pixel fixture grid.
    """
    concurrent_requests = ThreadBarrier(2, timeout=5)
    fourth_published = ThreadEvent()
    cache = tmp_path / "cache"
    pixels = {7 + 20 * index: _tile_bytes(7 + 20 * index, 31) for index in range(4)}
    progress = Mock()

    def respond(left: float, top: float) -> _PixelResponse:
        """Keep the two later HTTP requests open until both are in flight.

        Args:
            left: Tile's western coordinate.
            top: Tile's northern coordinate.

        Returns:
            Successful HTTP response containing the matching fixture tile.
        """
        assert top == 31
        if left >= 47:
            concurrent_requests.wait()
        if left == 47:
            assert fourth_published.wait(timeout=5)
        return {"status": "200"}, pixels[left]

    def record_progress(update: HabitatTileProgress) -> None:
        """Allow the third response after the fourth tile is safely cached.

        Args:
            update: Measured reusable tiles and download activity.
        """
        progress(update)
        if (cache / stack.raster_configuration_sha256 / "3_-1" / "tile.tif").exists():
            fourth_published.set()

    transports: list[tuple[int, Mock]] = []
    requests = _use_offline_earth_engine(monkeypatch, respond, transports=transports)
    tiles = get_habitat_tiles(
        box(7, 11, 87, 31),
        stack,
        HabitatEarthEngineSettings("habitat-test", tmp_path / "key.json"),
        cache_directory=cache,
        working_directory=working_directory,
        progress=record_progress,
        check_cancelled=Mock(),
    )
    assert [path.parent.name for path in tiles.tiles] == [f"{i}_-1" for i in range(4)]
    assert not tiles.failures
    assert [
        (call.args[0].completed, call.args[0].total) for call in progress.call_args_list
    ] == [(done, 4) for done in range(5)]
    assert (
        sum("image:computePixels" in call.args[0] for call in requests.call_args_list)
        == 4
    )
    assert len({owner for owner, _ in transports if owner != get_ident()}) == 2
    for _, connection in transports:
        connection.close.assert_called_once_with()
    assert list(working_directory.iterdir()) == []


def test_rate_limit_delays_new_requests_and_retries_the_missing_tile(
    tmp_path: Path,
    working_directory: Path,
    monkeypatch: pytest.MonkeyPatch,
    stack: RasterStackConfiguration,
) -> None:
    """Honor the provider cooldown and finish the throttled tile on retry.

    Args:
        tmp_path: Parent of the cache and credential fixtures.
        working_directory: Private acquisition staging directory.
        monkeypatch: Return one 429 through the SDK and advance the scheduler clock.
        stack: Scientific definitions on the two-pixel fixture grid.
    """
    now = 100.0
    received: list[tuple[float, float]] = []
    initial_pair = ThreadBarrier(2, timeout=5)
    throttle_observed = ThreadEvent()
    cache = tmp_path / "cache"
    pixels = {7 + 20 * index: _tile_bytes(7 + 20 * index, 31) for index in range(5)}
    lock = Lock()

    def respond(left: float, top: float) -> _PixelResponse:
        """Throttle the first attempt for one tile in the parallel window.

        Args:
            left: Tile's western coordinate.
            top: Tile's northern coordinate.

        Returns:
            The 429 response or the fixture pixels for the requested tile.
        """
        assert top == 31
        with lock:
            first = not any(origin == left for origin, _ in received)
            received.append((left, now))
        if first and left in (47, 67):
            initial_pair.wait()
        if first and left == 67:
            assert throttle_observed.wait(timeout=5)
        if first and left == 47:
            return (
                {"status": "429", "retry-after": "7"},
                b'{"error":{"code":429,"message":"Too many requests"}}',
            )
        if left == 87:
            assert (
                cache / stack.raster_configuration_sha256 / "2_-1" / "tile.tif"
            ).exists()
        return {"status": "200"}, pixels[left]

    def observe_throttle(retry_after: float, backoff: float) -> float:
        """Release the sibling response after the scheduler observes throttling.

        Args:
            retry_after: Provider's requested delay.
            backoff: Local minimum delay.

        Returns:
            Delay required before another request may start.
        """
        throttle_observed.set()
        return max(retry_after, backoff)

    def advance_clock(seconds: float) -> None:
        """Advance the scheduler's clock without a wall-clock wait.

        Args:
            seconds: Requested scheduler sleep.
        """
        nonlocal now
        now += seconds

    _use_offline_earth_engine(monkeypatch, respond)
    monkeypatch.setattr(habitat_tile_downloads, "monotonic", lambda: now)
    monkeypatch.setattr(habitat_tile_downloads, "sleep", advance_clock)
    monkeypatch.setattr(habitat_tile_downloads, "_throttle_delay", observe_throttle)
    tiles = get_habitat_tiles(
        box(7, 11, 107, 31),
        stack,
        HabitatEarthEngineSettings("habitat-test", tmp_path / "key.json"),
        cache_directory=cache,
        working_directory=working_directory,
        progress=Mock(),
        check_cancelled=Mock(),
    )
    assert {left for left, observed in received[:4] if observed == 100} == {
        7,
        27,
        47,
        67,
    }
    assert received[4:] == [(47, 107), (87, 107)]
    assert tiles.missing_tiles == 0
    assert not tiles.failures


@pytest.mark.parametrize("has_next", [True, False], ids=["next-tile", "last-tile"])
def test_persistent_rate_limit_waits_only_before_additional_requests(
    tmp_path: Path,
    working_directory: Path,
    monkeypatch: pytest.MonkeyPatch,
    stack: RasterStackConfiguration,
    has_next: bool,
) -> None:
    """Back off on persistent 429s until the tile exhausts its retry budget.

    Args:
        tmp_path: Parent of the cache and credential fixtures.
        working_directory: Private acquisition staging directory.
        monkeypatch: Return persistent 429s and advance the scheduler clock.
        stack: Scientific definitions on the two-pixel fixture grid.
        has_next: Whether another uncached tile remains after the failure.
    """
    now = 100.0
    received: list[tuple[float, float]] = []
    second_tile = _tile_bytes(27, 31)

    def respond(left: float, top: float) -> _PixelResponse:
        """Fail one tile on every request and return the neighboring tile.

        Args:
            left: Tile's western coordinate.
            top: Tile's northern coordinate.

        Returns:
            The 429 response or the fixture pixels for the second tile.
        """
        assert top == 31
        received.append((left, now))
        if left == 7:
            return (
                {"status": "429"},
                b'{"error":{"code":429,"message":"Too many requests"}}',
            )
        return {"status": "200"}, second_tile

    def advance_clock(seconds: float) -> None:
        """Advance simulated time when the scheduler sleeps.

        Args:
            seconds: Requested scheduler sleep duration.
        """
        nonlocal now
        now += seconds

    _use_offline_earth_engine(monkeypatch, respond)
    monkeypatch.setattr(habitat_tile_downloads, "monotonic", lambda: now)
    monkeypatch.setattr(habitat_tile_downloads, "sleep", advance_clock)
    monkeypatch.setattr(habitat_tile_downloads, "uniform", lambda start, end: start)
    tiles = get_habitat_tiles(
        box(7, 11, 47 if has_next else 27, 31),
        stack,
        HabitatEarthEngineSettings("habitat-test", tmp_path / "key.json"),
        cache_directory=tmp_path / "cache",
        working_directory=working_directory,
        progress=Mock(),
        check_cancelled=Mock(),
    )
    assert received[:4] == [(7, time) for time in (100, 101, 103, 107)]
    assert received[4:] == ([(27, 115)] if has_next else [])
    assert now == (115 if has_next else 107)
    (failure,) = tiles.failures
    assert failure.code == "earth_engine_rate_limited"
    assert (failure.column, failure.row, failure.httpStatus) == (0, -1, 429)
    assert [path.parent.name for path in tiles.tiles] == (["1_-1"] if has_next else [])
    assert list(working_directory.iterdir()) == []


def test_cancellation_during_cooldown_preserves_cached_tiles(
    tmp_path: Path,
    working_directory: Path,
    monkeypatch: pytest.MonkeyPatch,
    stack: RasterStackConfiguration,
) -> None:
    """Cancel waiting work without issuing another request or losing a saved tile.

    Args:
        tmp_path: Parent of the cache and credential fixtures.
        working_directory: Private acquisition staging directory.
        monkeypatch: Use a 429 response to enter cooldown.
        stack: Scientific definitions on the two-pixel fixture grid.
    """
    requests = _use_offline_earth_engine(
        monkeypatch,
        [
            ({"status": "200"}, _tile_bytes(7, 31)),
            (
                {"status": "429"},
                b'{"error":{"code":429,"message":"Too many requests"}}',
            ),
        ],
    )
    cooling_down = False

    def start_cooldown(retry_after: float, backoff: float) -> float:
        """Make cancellation pending as soon as the scheduler computes a delay.

        Args:
            retry_after: Earth Engine's requested delay in seconds.
            backoff: Current local delay in seconds.

        Returns:
            Cooldown duration the cancellation callback should interrupt.
        """
        nonlocal cooling_down
        cooling_down = True
        return 0.1

    def check_cancelled() -> None:
        """Cancel the acquisition when the scheduler enters cooldown."""
        if cooling_down:
            raise RasterReadCancelled()

    monkeypatch.setattr(habitat_tile_downloads, "_throttle_delay", start_cooldown)
    cache = tmp_path / "cache"
    with pytest.raises(RasterReadCancelled):
        get_habitat_tiles(
            box(7, 11, 47, 31),
            stack,
            HabitatEarthEngineSettings("habitat-test", tmp_path / "key.json"),
            cache_directory=cache,
            working_directory=working_directory,
            progress=Mock(),
            check_cancelled=check_cancelled,
        )
    assert (
        sum("image:computePixels" in call.args[0] for call in requests.call_args_list)
        == 2
    )
    assert [path.parent.name for path in cache.rglob("tile.tif")] == ["0_-1"]
    assert list(working_directory.iterdir()) == []


@pytest.mark.parametrize(
    ("status", "reason", "expected_code"),
    [
        (
            status,
            f"reduce.sum: Error in map(ID=0): Image.select: Band pattern '{band}' "
            "was applied to an Image with no bands. See https://example.org/private",
            code,
        )
        for status, band, code in (
            (400, "snow_sum", "earth_engine_empty_image"),
            (400, "snow_count", "earth_engine_empty_image"),
            (400, "another_source", "earth_engine_empty_image"),
            (403, "snow_count", "earth_engine_access_denied"),
        )
    ]
    + [
        (
            400,
            "Image.select: Band pattern 'snow_count' did not match any bands. "
            "Available bands: [snow_depth]",
            "earth_engine_request_failed",
        ),
    ],
)
def test_empty_image_failures_keep_details_and_continue_preparation(
    tmp_path: Path,
    working_directory: Path,
    monkeypatch: pytest.MonkeyPatch,
    stack: RasterStackConfiguration,
    status: int,
    reason: str,
    expected_code: str,
) -> None:
    """Distinguish absent images from other failures without losing tile coverage.

    Args:
        tmp_path: Persistent cache and credentials fixture paths.
        working_directory: Private attempt staging beside the cache.
        monkeypatch: Install provider responses through the official HTTP client.
        stack: Scientific settings for the two adjacent requested tiles.
        status: Provider status for the first tile.
        reason: Provider explanation, optionally containing a private request URL.
        expected_code: Public category retaining HTTP authorization precedence.
    """
    _use_offline_earth_engine(
        monkeypatch,
        [
            (
                {"status": str(status)},
                json.dumps({"error": {"code": status, "message": reason}}),
            ),
            ({"status": "200"}, _tile_bytes(27, 31)),
        ],
    )
    acquisition = get_habitat_tiles(
        box(7, 11, 47, 31),
        stack,
        HabitatEarthEngineSettings("habitat-test", tmp_path / "key.json"),
        cache_directory=tmp_path / "cache",
        working_directory=working_directory,
        progress=Mock(),
        check_cancelled=Mock(),
    )
    (failure,) = acquisition.failures
    assert failure.code == expected_code
    assert failure.httpStatus == status
    assert failure.detail == reason.replace("https://example.org/private", "[redacted]")
    assert acquisition.required_tiles == 2 and acquisition.missing_tiles == 1
    assert [path.parent.name for path in acquisition.tiles] == ["1_-1"]
    assert list(working_directory.iterdir()) == []


def test_authentication_errors_do_not_expose_credentials(
    tmp_path: Path,
    working_directory: Path,
    monkeypatch: pytest.MonkeyPatch,
    stack: RasterStackConfiguration,
) -> None:
    """Report authentication failures without exposing service-account key contents.

    Args:
        tmp_path: Private attempt and credential locations.
        working_directory: Existing private attempt directory.
        monkeypatch: Supply a rejected credential load.
        stack: Scientific settings used by the download request.
    """
    settings = HabitatEarthEngineSettings("habitat-test", tmp_path / "key.json")
    monkeypatch.setattr(
        ee,
        "ServiceAccountCredentials",
        Mock(side_effect=GoogleAuthError("private-key-content")),
    )
    with pytest.raises(RuntimeError, match="mounted service-account") as error:
        get_habitat_tiles(
            box(7, 11, 27, 31),
            stack,
            settings,
            cache_directory=tmp_path / "cache",
            working_directory=working_directory,
            progress=Mock(),
            check_cancelled=Mock(),
        )
    assert "private-key-content" not in str(error.value)
    assert error.value.__suppress_context__
    assert not list((tmp_path / "cache").rglob("tile.tif"))
    assert list(working_directory.iterdir()) == []


def _fetch_tile_in_process(
    cache: Path, working: Path, barrier: Barrier, published: Event, first: bool
) -> None:
    """Run one cold cache request with a separate official Earth Engine client.

    Args:
        cache: Shared persistent cache directory.
        working: This process's private staging directory.
        barrier: Wait for both processes to request the same missing tile.
        published: Signal when the first process publishes its complete tile.
        first: Publish this process's response before releasing the other download.
    """

    def release_pixels() -> None:
        """Wait for both requests, then hold the second response until publication."""
        barrier.wait(timeout=20)
        if not first and not published.wait(timeout=20):
            raise TimeoutError("The first process did not publish its tile.")

    working.mkdir()
    with pytest.MonkeyPatch.context() as monkeypatch:
        requests = _use_offline_earth_engine(
            monkeypatch,
            [({"status": "200"}, _tile_bytes(7, 31, last_value=3 if first else 9))],
            before_pixel_response=release_pixels,
        )
        result = get_habitat_tiles(
            box(7, 11, 27, 31),
            _load_test_stack(2019),
            HabitatEarthEngineSettings("habitat-test", working / "key.json"),
            cache_directory=cache,
            working_directory=working,
            progress=lambda update: (
                published.set() if first and update.completed == 1 else None
            ),
            check_cancelled=Mock(),
        )
        assert (
            sum(
                "image:computePixels" in call.args[0]
                for call in requests.call_args_list
            )
            == 1
        )
        assert len(result.tiles) == 1
        with rasterio.open(result.tiles[0]) as dataset:
            assert dataset.read(1)[1, 1] == 3
        assert list(working.iterdir()) == []
    ee.Reset()


def test_concurrent_downloads_publish_one_complete_entry(tmp_path: Path) -> None:
    """Let two independent acquisition processes finish the same missing tile.

    Args:
        tmp_path: Parent of the shared cache and separate process working directories.
    """
    context = multiprocessing.get_context("spawn")
    barrier = context.Barrier(2)
    published = context.Event()
    cache = tmp_path / "cache"
    processes = [
        context.Process(
            target=_fetch_tile_in_process,
            args=(cache, tmp_path / f"attempt-{index}", barrier, published, index == 0),
        )
        for index in range(2)
    ]
    try:
        for process in processes:
            process.start()
        for process in processes:
            process.join(timeout=30)
        assert [process.exitcode for process in processes] == [0, 0]
    finally:
        for process in processes:
            if process.is_alive():
                process.terminate()
                process.join(timeout=5)
    cached = list(cache.rglob("tile.tif"))
    assert len(cached) == 1
    with rasterio.open(cached[0]) as dataset:
        assert dataset.read(1)[1, 1] == 3
    (row,) = inspect_habitat_cache_inventory(cache)
    assert row.cached_tiles == 1
    assert row.stored_bytes == cached[0].stat().st_size
    assert row.configuration.year == 2019
    metadata = cache / row.configuration_sha256 / "configuration.json"
    assert json.loads(metadata.read_text(encoding="utf-8"))["year"] == 2019


def test_cache_inventory_counts_completed_namespaces_without_history_or_raster_reads(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Identify historical installed years and retain unknown configurations separately.

    Args:
        tmp_path: Private cache and unrelated staging/report fixtures.
        monkeypatch: Fail any unexpected pixel or Earth Engine access.
    """
    cache = tmp_path / "cache"
    assert inspect_habitat_cache_inventory(cache) == ()
    assert not cache.exists()
    configurations = [load_habitat_stack(year) for year in (2017, 2018)]
    for index, configuration in enumerate(configurations, start=1):
        entry = cache / configuration.raster_configuration_sha256 / "-1_2"
        entry.mkdir(parents=True)
        (entry / "tile.tif").write_bytes(b"x" * index)
    unknown = cache / ("b" * 64)
    for name, size in (("0_0", 3), ("1_0", 4)):
        entry = unknown / name
        entry.mkdir(parents=True)
        (entry / "tile.tif").write_bytes(b"x" * size)
    (unknown / "2_0").mkdir()
    (unknown / "report.json").write_text("{}")
    staging = unknown / "habitat-gee-unpublished"
    staging.mkdir()
    (staging / "tile.tif").write_bytes(b"not published")
    (cache / "attempt").mkdir()
    (cache / "attempt" / "tile.tif").write_bytes(b"not a namespace")
    recorded = cache / ("c" * 64)
    (recorded / "0_0").mkdir(parents=True)
    (recorded / "0_0" / "tile.tif").write_bytes(b"recorded")
    (recorded / "configuration.json").write_text(
        json.dumps({"configuration_sha256": "c" * 64, "year": 2018}), encoding="utf-8"
    )
    monkeypatch.setattr(
        rasterio,
        "open",
        Mock(side_effect=AssertionError("Inventory must not reopen pixels")),
    )
    monkeypatch.setattr(
        habitat_earth_engine,
        "_build_habitat_image",
        Mock(side_effect=AssertionError("Inventory must not contact Earth Engine")),
    )
    inventory = {
        row.configuration_sha256: row for row in inspect_habitat_cache_inventory(cache)
    }
    assert len(inventory) == 4
    for index, configuration in enumerate(configurations, start=1):
        row = inventory[configuration.raster_configuration_sha256]
        assert row.configuration.year == configuration.year
        assert row.cached_tiles == 1
        assert row.stored_bytes == index
        assert not (cache / row.configuration_sha256 / "configuration.json").exists()
    assert inventory["b" * 64].configuration is None
    assert inventory["b" * 64].cached_tiles == 2
    assert inventory["b" * 64].stored_bytes == 7
    assert inventory["c" * 64].configuration.year == 2018
    assert inventory["c" * 64].cached_tiles == 1
    assert inventory["c" * 64].stored_bytes == len(b"recorded")


def test_ordinary_acquisition_persists_inventory_labels_without_historical_backfill(
    tmp_path: Path,
    working_directory: Path,
    stack: RasterStackConfiguration,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Keep ordinary-run tiles identifiable after installed scientific settings change.

    Args:
        tmp_path: Persistent cache parent, independent of any preparation history.
        working_directory: Existing attempt directory owning acquisition staging.
        stack: Scientific test configuration with one requested acquisition tile.
        monkeypatch: Use the official offline Earth Engine client, then deny raster reads.
    """
    pixels = _tile_bytes(7, 31)
    _use_offline_earth_engine(monkeypatch, [({"status": "200"}, pixels)])
    cache = tmp_path / "cache"
    tiles = get_habitat_tiles(
        box(7, 11, 27, 31),
        stack,
        HabitatEarthEngineSettings("habitat-test", tmp_path / "key.json"),
        cache_directory=cache,
        working_directory=working_directory,
        progress=lambda update: None,
        check_cancelled=lambda: None,
    )
    metadata = cache / stack.raster_configuration_sha256 / "configuration.json"
    expected = json.loads(metadata.read_text(encoding="utf-8"))
    assert expected["year"] == stack.year
    assert expected["configuration_sha256"] == stack.raster_configuration_sha256
    monkeypatch.setattr(
        habitat_earth_engine,
        "load_habitat_stack",
        Mock(
            side_effect=AssertionError(
                "Persisted metadata needs no historical reconstruction"
            )
        ),
    )
    monkeypatch.setattr(
        rasterio,
        "open",
        Mock(side_effect=AssertionError("Inventory must not reopen pixels")),
    )
    (row,) = inspect_habitat_cache_inventory(cache)
    assert row.configuration.year == stack.year
    assert row.cached_tiles == 1
    assert row.stored_bytes == tiles.tiles[0].stat().st_size
    # A warm historical namespace requires no metadata migration or download.
    metadata.unlink()
    reused = get_habitat_tiles(
        box(7, 11, 27, 31),
        stack,
        HabitatEarthEngineSettings("habitat-test", tmp_path / "key.json"),
        cache_directory=cache,
        working_directory=working_directory,
        progress=lambda update: None,
        check_cancelled=lambda: None,
    )
    assert reused.tiles == tiles.tiles
    assert not metadata.exists()
    assert list(working_directory.iterdir()) == []


@pytest.mark.parametrize("link_kind", ["namespace", "tile", "raster", "metadata"])
def test_inventory_rejects_cache_symlinks(
    tmp_path: Path,
    link_kind: str,
) -> None:
    """Reject symbolic links rather than inspect files outside the private cache.

    Args:
        tmp_path: Cache and separate external-file fixture directories.
        link_kind: Cache boundary replaced with an external symbolic link.
    """
    cache = tmp_path / "cache"
    namespace = cache / ("b" * 64)
    tile = namespace / "0_0"
    tile.mkdir(parents=True)
    (tile / "tile.tif").write_bytes(b"complete tile")
    outside = tmp_path / "outside"
    outside.mkdir()
    if link_kind == "namespace":
        (tile / "tile.tif").unlink()
        tile.rmdir()
        namespace.rmdir()
        namespace.symlink_to(outside, target_is_directory=True)
    elif link_kind == "tile":
        (tile / "tile.tif").unlink()
        tile.rmdir()
        tile.symlink_to(outside, target_is_directory=True)
    else:
        external_file = outside / "private-file"
        external_file.write_text("private contents")
        path = (
            tile / "tile.tif"
            if link_kind == "raster"
            else namespace / "configuration.json"
        )
        if path.exists():
            path.unlink()
        path.symlink_to(external_file)
    with pytest.raises(ValueError, match="symbolic link"):
        inspect_habitat_cache_inventory(cache)

"""Fetch and reuse the original Habitat predictor and response rasters."""

from collections.abc import Callable, Iterator
from contextlib import closing, contextmanager
from dataclasses import dataclass, field
from datetime import datetime, timezone
import errno
from functools import partial
from http.client import HTTPException
import json
import os
import re
import stat
from importlib.resources import as_file, files
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Lock, local
from typing import Literal
from time import monotonic
from urllib.parse import urlsplit

from affine import Affine
from pydantic import BaseModel, ConfigDict, Field
import ee
from google.auth.exceptions import GoogleAuthError
from google.auth.credentials import CredentialsWithQuotaProject
from google_auth_httplib2 import AuthorizedHttp
from googleapiclient.errors import HttpError
from httplib2 import Http, HttpLib2Error, Response
from nhi_terrestrial_integrity_modeling.analysis_config import (
    DEFAULT_INTERPOLATION,
    RasterBandDefinition,
    RasterCacheGrid,
    RasterStackConfiguration,
    load_raster_stack_configuration,
)
from nhi_terrestrial_integrity_modeling.earth_engine_stack import (
    build_earth_engine_stack,
)
import numpy as np
import rasterio
from rasterio.crs import CRS
from rasterio.enums import ColorInterp
from shapely.geometry import box
from shapely.geometry.base import BaseGeometry
from shapely.prepared import prep

from eolab_app.processing.habitat_raster_cache import (
    publish_band_tile,
    write_band_mosaic,
)
from eolab_app.processing.habitat_tile_downloads import (
    HabitatTileDownload,
    download_habitat_tiles,
    get_provider_http_error,
)
from eolab_app.processing.raster_preparation import RasterGrid, calculate_raster_grid

HabitatInterpolation = dict[str, Literal["nearest", "bilinear", "bicubic"]]
"""Interpolation overrides keyed by the scientific package's configurable dataset aliases."""


def nearest_habitat_interpolation() -> HabitatInterpolation:
    """Return explicit nearest-neighbor methods for every configurable prepared source.

    Returns:
        A new method map for model setup and new fits. Historical runs and the
        offline preparation workflow can still load their recorded methods.
    """
    return dict.fromkeys(DEFAULT_INTERPOLATION, "nearest")


# Only these exact v4 all-nearest graphs reproduce the published v3 annual stacks.
# A different method, year or future scientific change gets a different digest.
_ORIGINAL_NEAREST_CACHE = {
    "57ebc233ac1555c0ec0010c5fadcd4b3c15f4c0ecb9c461005e343dd39db54b3": "eec31c9bd11ce0826c37f372d157ab2901f38930e39b8cabc43cad8c256a1dc6",
    "6d582e97b9f900c6ea45da7758aadbfb2da6252ca7c18cb78c5e65fc5df55e86": "fd0ff14a71cae882a45b2fdd9505bda8ee84c25359322fa1d2b1c3fe806a869b",
    "781d24fef89fce6026d0ac9688458dde6077c9e2c70b0f0164841bc18b14b288": "2fab812bafb590df24afa8b101afc7873cd5fd58cd9a98edfd20da5214f9ec35",
    "e7efb3286d8dce3021aef9d90933ef052ab766d7e26f93170eceb032e9b3a14b": "9be91a81026eedb9dcdb9c1705c1fe489c51634f006c3338b9068947dc917597",
    "dbbaa377d32627e6cf3ca64e012947ba971021ecf3ac4b12bfd6b932ed7666e3": "a16a2a542da559d54f41f0e4acf994dcaa02ffaf27d307ee125a1d3b32753998",
}


def _cached_tile_file(entry: Path) -> Path | None:
    """Find the immutable tile for the requested scientific configuration and position.

    Args:
        entry: Grid coordinate directory under the requested configuration digest.

    Returns:
        The current tile, its reviewed original nearest equivalent, or None on a miss.
    """
    if entry.is_dir():
        return entry / "tile.tif"
    original = _ORIGINAL_NEAREST_CACHE.get(entry.parent.name)
    if original is not None:
        historical = entry.parent.parent / original / entry.name
        if historical.is_dir():
            return historical / "tile.tif"
    return None


# Interactive Earth Engine computations can take five minutes; allow another
# minute for network transfer before the SDK retries a stalled socket operation.
_HTTP_SOCKET_TIMEOUT_SECONDS = 360
_PROVIDER_ERRORS = (OSError, GoogleAuthError, HttpError, HttpLib2Error, ee.EEException)
_PROVIDER_SECRETS = re.compile(
    r"-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----.*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)"
    r"|\b[a-z][a-z0-9+.-]*://[^\s<>\"']+"
    r"|\b[A-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b"
    r"|\b(?:Bearer|Basic)\s+[A-Z0-9._~+/=-]+"
    r"|\b(?:ya29\.[A-Z0-9._-]+|AIza[A-Z0-9_-]{20,}|eyJ[A-Z0-9_-]+\.[A-Z0-9_-]+\.[A-Z0-9_-]+)"
    r"|\b(?:(?:access|refresh|id)[_ -]?token|api[_ -]?key|private[_ -]?key|client[_ -]?secret"
    r"|authorization|token|password|signature|credential)[\"']?\s*[:=]\s*"
    r"(?:(?:Bearer|Basic)\s+[^\s,;]+|\"[^\"]*(?:\"|$)|'[^']*(?:'|$)|[^\s,;]+)"
    r"|\b[A-Z]:[\\/][^\s<>\"']+|(?<![\w:/])/[^\s<>\"']+|\\\\[^\s<>\"']+",
    re.IGNORECASE | re.DOTALL,
)


class _HabitatEarthEngineTransport:
    """Give each Earth Engine request thread its own connection and auth state."""

    def __init__(self, credentials: CredentialsWithQuotaProject | None) -> None:
        """Keep the authorized account as a template for independent thread credentials.

        Args:
            credentials: Scoped Earth Engine credentials, or None for offline tests.
        """
        self._credentials = credentials
        self._thread = local()
        self._connections: list[Http | AuthorizedHttp] = []
        self._lock = Lock()

    def request(
        self,
        uri: str,
        method: str = "GET",
        body: str | bytes | None = None,
        headers: dict[str, str] | None = None,
        **options: object,
    ) -> tuple[Response, bytes]:
        """Send a socket-bounded request and expose tile throttling before SDK retries.

        The six-minute socket timeout also covers credential refresh. The official
        SDK owns bounded retries with backoff for transient network/server failures;
        the tile scheduler separately owns HTTP 429 retries. This is not a deadline
        for the overall preparation or calculation.

        Args:
            uri: URL produced by the official Earth Engine client.
            method: HTTP method selected by the client.
            body: Encoded request payload.
            headers: Request headers supplied by the client.
            **options: Additional options forwarded to the HTTP transport.

        Returns:
            HTTP response and body for ordinary SDK handling.

        Raises:
            HttpError: A computePixels request was throttled.
            OSError: The transport could not communicate with the server.
            GoogleAuthError: The service account could not authorize the request.
        """
        connection = getattr(self._thread, "connection", None)
        if connection is None:
            connection = Http(timeout=_HTTP_SOCKET_TIMEOUT_SECONDS)
            if self._credentials is not None:
                # Clone mutable token state and match the SDK's project billing behavior.
                connection = AuthorizedHttp(
                    self._credentials.with_quota_project(None), http=connection
                )
            self._thread.connection = connection
            with self._lock:
                self._connections.append(connection)
        try:
            response, content = connection.request(
                uri, method, body=body, headers=headers, **options
            )
        except HTTPException as error:
            # An incomplete body can leave the socket unusable for the SDK retry.
            connection.close()
            raise ConnectionError(
                "The Earth Engine HTTP response was incomplete."
            ) from error
        if (
            response.status == 429
            and method == "POST"
            and urlsplit(uri).path.endswith("/image:computePixels")
        ):
            # Raising here bypasses the SDK's internal retry for this one status.
            raise HttpError(response, content)
        return response, content

    def close(self) -> None:
        """Close all attempt-owned transports after request threads have stopped."""
        for connection in self._connections:
            connection.close()
        self._connections.clear()


@dataclass(frozen=True)
class HabitatEarthEngineSettings:
    """Server credentials used only by the Habitat acquisition process.

    Attributes:
        project: Google Cloud project registered for Earth Engine.
        credentials_file: Mounted service-account JSON key for a server worker, or
            None for an operator command using an existing Earth Engine login.
            Never include its contents in requests, provenance or logs.
    """

    project: str
    credentials_file: Path | None


class HabitatEarthEngineConnectionError(RuntimeError):
    """Report why server credentials or the Earth Engine stack could not initialize."""


class HabitatTileFailure(BaseModel):
    """Describe a failed Earth Engine request without paths or credentials.

    Attributes:
        column: Column on the stack's globally anchored acquisition grid.
        row: Row on that same grid.
        stage: Operation that failed, currently the remote tile download.
        code: Stable category of the provider failure.
        detail: Bounded, sanitized provider explanation when available.
        httpStatus: Numeric provider HTTP status when the client retained it.
    """

    model_config = ConfigDict(frozen=True)
    column: int
    row: int
    stage: Literal["download"] = "download"
    code: str
    detail: str
    httpStatus: int | None = None


@dataclass(frozen=True)
class HabitatTiles:
    """Shared cached Habitat tiles and their scientific variable definitions.

    Attributes:
        tiles: Complete grid tiles in north-to-south, west-to-east order.
            Files belong to the persistent cache, not to a calculation attempt.
        bands: Ordered GeoTIFF band names mapped to the original definitions.
            Contains predictors and responses, never computed reference sites.
        required_tiles: Number of acquisition grid tiles intersecting the AOI.
        failures: Sanitized remote errors from attempted downloads, in tile order.
        band_files: For mixed-method tiles, the full-stack file supplying each requested band.
    """

    tiles: tuple[Path, ...]
    bands: dict[str, RasterBandDefinition]
    required_tiles: int
    failures: tuple[HabitatTileFailure, ...] = ()
    band_files: dict[Path, dict[str, Path]] = field(default_factory=dict)

    def producing_configurations(self, band_name: str) -> list[str]:
        """List scientific cache digests supplying a band's pixels for run provenance.

        Args:
            band_name: Selected scientific export name.

        Returns:
            Distinct producer configuration hashes in stable order.
        """
        return sorted(
            {
                self.band_files.get(tile, {}).get(band_name, tile).parent.parent.name
                for tile in self.tiles
            }
        )

    @property
    def missing_tiles(self) -> int:
        """Count the required tiles missing from this result.

        Returns:
            The difference between required and available complete tiles.
        """
        return self.required_tiles - len(self.tiles)


@dataclass(frozen=True)
class HabitatCacheCoverage:
    """Count cached input tiles required by one Habitat AOI and source year.

    Attributes:
        configuration_sha256: Scientific stack identity, including year, grid,
            datasets, bands and stack version.
        year: Assessment year selected by the scientific configuration.
        required_tiles: Number of complete acquisition tiles intersecting the AOI.
        cached_tiles: Required tiles observed as published cache entries.
        missing_tiles: Required tiles without a published cache entry.
    """

    configuration_sha256: str
    year: int
    required_tiles: int
    cached_tiles: int
    missing_tiles: int


class HabitatCacheConfiguration(BaseModel):
    """Describe the scientific identity and source year of one cache namespace.

    This small persisted record labels completed tiles after their source
    configuration is no longer installed. It does not authorize reads or track
    source mutation, jobs, areas or individual tiles. Readers admit at most
    4 KiB of JSON metadata for this fixed record format.

    Attributes:
        configuration_sha256: Existing scientific configuration digest naming the namespace.
        year: Source assessment year selected by acquisition.
        interpolation: Effective source methods for reconstructing the scientific stack on export.
    """

    model_config = ConfigDict(extra="forbid", frozen=True)

    configuration_sha256: str = Field(pattern=r"^[a-f0-9]{64}$")
    year: int = Field(strict=True)
    interpolation: HabitatInterpolation = Field(default_factory=dict)


@dataclass(frozen=True)
class HabitatCacheInventoryEntry:
    """Count completed tiles and their stored raster bytes in one cache namespace.

    Attributes:
        configuration_sha256: Scientific identity from the namespace directory.
        configuration: Persisted or installed descriptive metadata, otherwise None.
        cached_tiles: Completed tile files observed during this snapshot.
        stored_bytes: Sum of those tile.tif file sizes, excluding metadata and staging.
    """

    configuration_sha256: str
    configuration: HabitatCacheConfiguration | None
    cached_tiles: int
    stored_bytes: int


@dataclass(frozen=True)
class HabitatEarthEngineRuntime:
    """Server-only connection and persistent storage for Habitat input acquisition.

    Attributes:
        connection: Earth Engine project and mounted credential-file path.
        cache_directory: Model-private cache beside Processing attempts/results,
            on the same filesystem for atomic publication. Run cleanup does not
            remove completed cache entries.
    """

    connection: HabitatEarthEngineSettings
    cache_directory: Path


def _get_tile_band_sources(
    tile: Path,
    band_indexes: tuple[int, ...],
    scratch: Path,
) -> dict[int, tuple[Path, int, ColorInterp]]:
    """Pin requested original or band-readable pixels from one immutable cache tile.

    Args:
        tile: Published geographic tile under its scientific configuration and year.
        band_indexes: Selected original one-based band indexes in requested order.
        scratch: Private directory for this tile's working files and retained links.

    Returns:
        Original index mapped to its path, one-based band and GDAL color interpretation.
        Derived single-band GeoTIFFs use the driver's default gray interpretation.
        Pixel-interleaved tiles publish only missing selected bands. Their v1
        values combine the declared NoData and source mask, preserving valid zero.

    Raises:
        RasterioError: If the admitted source or a private output cannot be read or written.
        OSError: If retaining or publishing a complete tile fails.
    """
    shared = tile.parent / "habitat-bands-v1"
    inputs = {}
    missing = []
    for index in band_indexes:
        cached = shared / f"{index}.tif"
        if cached.is_file():
            inputs[index] = (cached, 1, ColorInterp.gray)
        else:
            missing.append(index)
    if not missing:
        return inputs
    with rasterio.open(tile) as source:
        if source.profile.get("interleave") != "pixel" or source.count == 1:
            colors = source.colorinterp
            inputs.update(
                {index: (tile, index, colors[index - 1]) for index in missing}
            )
            return inputs
        scratch.mkdir()
        shared.mkdir(exist_ok=True)
        pixels = source.read(missing, masked=True).filled(np.nan)
        if source.nodata is not None:
            pixels[pixels == source.nodata] = np.nan
        scales, offsets = source.scales, source.offsets
        for index, values in zip(missing, pixels, strict=True):
            local = scratch / f"{index}.tif"
            with rasterio.open(
                local,
                "w",
                driver="GTiff",
                width=source.width,
                height=source.height,
                count=1,
                dtype="float32",
                crs=source.crs,
                transform=source.transform,
                nodata=np.nan,
            ) as target:
                target.scales = (scales[index - 1],)
                target.offsets = (offsets[index - 1],)
                target.write(values, 1)
            publish_band_tile(local, shared / local.name)
            inputs[index] = (local, 1, ColorInterp.gray)
    return inputs


@contextmanager
def prepare_habitat_band_views(
    tiles: HabitatTiles,
    directory: Path,
    band_names: tuple[str, ...],
    *,
    grid: RasterGrid | None = None,
    on_tile: Callable[[int], None] | None = None,
    on_band: Callable[[int], None] | None = None,
) -> Iterator[dict[str, Path]]:
    """Expose unmasked, selected cache bands on the exact grid of each calculation.

    Band-interleaved inputs are read directly. Pixel-interleaved tiles supply
    missing selected channels together for an immutable band-readable layout.
    Its lifetime is the original tile's. Each attempt discovers geographic
    coverage anew and assembles its own lightweight views.

    Args:
        tiles: Complete, immutable files admitted by Habitat acquisition.
        directory: Private attempt directory on the same volume as the cache.
        band_names: Selected names from the admitted tile band definitions.
        grid: Target extent and cell size for nearest-neighbor reads. Omit to
            expose the native mosaic extent.
        on_tile: Optional count of geographic input tiles opened for this job,
            including tiles that supplied an existing band file.
        on_band: Optional count of completed band mosaics. Zero starts assembly
            after tile reads finish. Each increment follows a closed final view.

    Yields:
        VRT paths keyed by selected name. Geographic gaps and invalid pixels
        are NoData. The views remain valid inside this context.

    Raises:
        RasterioError: If a selected source cannot be read.
        RuntimeError: If GDAL cannot construct a view.
        OSError: If temporary or shared input storage fails.
    """
    source_indexes = {name: index for index, name in enumerate(tiles.bands, start=1)}
    indexes = tuple(source_indexes[name] for name in band_names)
    with TemporaryDirectory(prefix="habitat-bands-", dir=directory) as temporary:
        root = Path(temporary)
        sources = []
        for number, tile in enumerate(tiles.tiles):
            files = tiles.band_files.get(tile, {})
            groups_by_file: dict[Path, list[int]] = {}
            for name, index in zip(band_names, indexes, strict=True):
                groups_by_file.setdefault(files.get(name, tile), []).append(index)
            selected = {}
            for part, (source, channels) in enumerate(groups_by_file.items()):
                selected.update(
                    _get_tile_band_sources(
                        source, tuple(channels), root / f"tile-{number}-{part}"
                    )
                )
            sources.append(selected)
            if on_tile is not None:
                on_tile(len(sources))
        if on_band is not None:
            on_band(0)
        paths = {}
        for name, index in zip(band_names, indexes, strict=True):
            # BuildVRT skips individual sources with different color interpretations.
            groups: dict[tuple[int, ColorInterp], list[Path]] = {}
            for selected in sources:
                path, readable_index, color = selected[index]
                groups.setdefault((readable_index, color), []).append(path)
            view = root / f"band-{index}.vrt"
            if len(groups) == 1:
                (readable_index, _), paths_for_band = next(iter(groups.items()))
                write_band_mosaic(view, paths_for_band, readable_index, grid)
            else:
                parts = []
                for (readable_index, color), paths_for_band in groups.items():
                    part = root / f"group-{index}-{readable_index}-{color.name}.vrt"
                    write_band_mosaic(part, paths_for_band, readable_index)
                    parts.append(part)
                write_band_mosaic(view, parts, 1, grid)
            paths[name] = view
            if on_band is not None:
                on_band(len(paths))
        yield paths


def load_habitat_stack(
    year: int | None = None, interpolation: HabitatInterpolation | None = None
) -> RasterStackConfiguration:
    """Load the original Habitat variables and acquisition grid for a source year.

    The upstream configuration filename names its original study area, but this
    scientific-only loader does not read that area's geometry or local settings.

    Args:
        year: Source year supported by the packaged scientific configuration,
            or None to use its configured default year.
        interpolation: Per-source method overrides. Omitted aliases use the packaged defaults.

    Returns:
        Scientific computations, effective interpolation, cache identity and acquisition grid.

    Raises:
        ValueError: If the year, dataset alias or interpolation method is unsupported.
        OSError: If the installed configuration cannot be read.
    """
    resource = files("nhi_terrestrial_integrity_modeling.config").joinpath(
        "south_africa_reference_condition_analysis.toml"
    )
    with as_file(resource) as path:
        return load_raster_stack_configuration(
            path, year=year, interpolation=interpolation
        )


def _select_tile_grids(
    area: BaseGeometry, grid: RasterCacheGrid
) -> tuple[RasterGrid, ...]:
    """Select full acquisition tiles with positive-area overlap with the AOI.

    Prepared predicates select intersecting polygon interiors and exclude contacts
    along only an edge or point without constructing intersection geometries.

    Args:
        area: Nonempty AOI already projected into the acquisition CRS.
        grid: Original stack's globally anchored tile and pixel grid.

    Returns:
        Intersecting tile grids ordered north to south, then west to east.
    """

    span = grid.pixel_size_meters * grid.tile_size_pixels
    tiles = calculate_raster_grid(
        area.bounds,
        CRS.from_string(grid.crs),
        (span, span),
        (grid.origin_x, grid.origin_y),
    )
    prepared_area = prep(area)
    selected = []
    for row in range(tiles.height):
        for column in range(tiles.width):
            left, top = tiles.transform * (column, row)
            tile = box(left, top - span, left + span, top)
            if not prepared_area.intersects(tile):
                continue
            if prepared_area.contains_properly(tile) or not prepared_area.touches(tile):
                selected.append(
                    RasterGrid(
                        tiles.crs,
                        Affine(
                            grid.pixel_size_meters,
                            0,
                            left,
                            0,
                            -grid.pixel_size_meters,
                            top,
                        ),
                        grid.tile_size_pixels,
                        grid.tile_size_pixels,
                    )
                )
    return tuple(selected)


@dataclass(frozen=True)
class HabitatTilePlan:
    """Ordered acquisition tile coordinates for one area on a specific scientific grid.

    Attributes:
        grid: Globally anchored acquisition grid used to assign column and row.
        coordinates: (column, row) pairs in north-to-south, west-to-east order.
        selection_key: Identity of the authorized selection for a queued run, when captured.
    """

    grid: RasterCacheGrid
    coordinates: tuple[tuple[int, int], ...]
    selection_key: str | None = None


def _tile_coordinate(tile: RasterGrid, grid: RasterCacheGrid) -> tuple[int, int]:
    """Return the global (column, row) address of an acquisition tile.

    Args:
        tile: Full tile aligned to the acquisition grid.
        grid: Scientific grid supplying the origin and tile span.

    Returns:
        Integer column and row used in persistent cache directory names.
    """
    span = grid.pixel_size_meters * grid.tile_size_pixels
    return round((tile.transform.c - grid.origin_x) / span), round(
        (grid.origin_y - tile.transform.f) / span
    )


def plan_habitat_tiles(area: BaseGeometry, grid: RasterCacheGrid) -> HabitatTilePlan:
    """Find every acquisition tile with a positive-area overlap in traversal order.

    Args:
        area: Area polygon already projected into the acquisition grid's CRS.
        grid: Installed scientific grid defining the pixel and geographic tile sizes.

    Returns:
        Grid and ordered global tile coordinates, independent of year and available files.
    """
    return HabitatTilePlan(
        grid,
        tuple(_tile_coordinate(tile, grid) for tile in _select_tile_grids(area, grid)),
    )


def _get_tile_cache_directory(
    tile: RasterGrid, cache_grid: RasterCacheGrid, stack_directory: Path
) -> Path:
    """Return the deterministic cache directory for one acquisition tile.

    Args:
        tile: Complete tile selected on the scientific acquisition grid.
        cache_grid: Globally anchored tile and pixel grid from the configuration.
        stack_directory: Cache directory for this scientific stack identity.

    Returns:
        Tile directory named by its grid column and row, without creating it.
    """
    column, row = _tile_coordinate(tile, cache_grid)
    return stack_directory / f"{column}_{row}"


def inspect_habitat_cache(
    area: BaseGeometry,
    configuration: RasterStackConfiguration,
    cache_directory: Path,
) -> HabitatCacheCoverage:
    """Count published Habitat input tiles for a projected AOI without fetching.

    Use this to inspect preparation needs before submitting acquisition work.
    It uses the acquisition tile planner and trusts completed, immutable cache
    entries without opening raster files or contacting Earth Engine. It does
    not create cache directories or reserve tiles; acquisition checks the cache
    again when it runs.

    Args:
        area: Valid, nonempty AOI projected to configuration.grid.crs.
        configuration: Scientific settings from load_habitat_stack.
        cache_directory: Private persistent Habitat cache, which may not exist yet.

    Returns:
        Stack identity, assessment year and required, cached and missing tile
        counts observed during this call. Concurrent publication may increase
        coverage after an entry is checked.

    Raises:
        OSError: If the filesystem cannot inspect a cache entry.
    """
    cached = get_cached_habitat_tiles(area, configuration, cache_directory)
    return HabitatCacheCoverage(
        configuration_sha256=configuration.raster_configuration_sha256,
        year=configuration.year,
        required_tiles=cached.required_tiles,
        cached_tiles=len(cached.tiles),
        missing_tiles=cached.missing_tiles,
    )


def _get_habitat_model_bands(
    configuration: RasterStackConfiguration,
) -> dict[str, RasterBandDefinition]:
    """Return ordered predictor and response bands stored in each cache tile.

    Args:
        configuration: Original scientific stack definition for one year.

    Returns:
        Cache GeoTIFF band names mapped to their scientific definitions.
    """
    return {
        name: band
        for name, band in zip(configuration.band_names(), configuration.bands)
        if band.role in ("predictor", "response")
    }


def get_cached_habitat_tiles(
    area: BaseGeometry,
    configuration: RasterStackConfiguration,
    cache_directory: Path,
) -> HabitatTiles:
    """Return the already prepared tiles that intersect a projected AOI.

    This read trusts immutable cache entries and never initializes Earth Engine,
    downloads missing tiles, opens cached rasters or creates cache directories.

    Args:
        area: Valid nonempty AOI in the scientific grid's CRS.
        configuration: Scientific stack definition for the selected year.
        cache_directory: Private persistent cache root.

    Returns:
        Complete tiles observed in grid order, the band definitions and coverage counts.

    Raises:
        OSError: If the cache entries cannot be inspected.
    """
    plan = plan_habitat_tiles(area, configuration.grid)
    return _cached_tiles_for_plan(plan, configuration, cache_directory)


def _cached_tiles_for_plan(
    plan: HabitatTilePlan,
    configuration: RasterStackConfiguration,
    cache_directory: Path,
    check_cancelled: Callable[[], None] | None = None,
) -> HabitatTiles:
    """Find complete local files at the plan's coordinates in the requested stack.

    Args:
        plan: Ordered geographic positions on this scientific grid.
        configuration: Requested stack identity and variable definitions.
        cache_directory: Private root of the published cache.
        check_cancelled: Optional cancellation check between filesystem operations.

    Returns:
        Complete current or reviewed equivalent original tiles in plan order.
    """
    stack_directory = cache_directory / configuration.raster_configuration_sha256
    paths = []
    for col, row in plan.coordinates:
        if check_cancelled is not None:
            check_cancelled()
        path = _cached_tile_file(stack_directory / f"{col}_{row}")
        if path is not None:
            paths.append(path)
    return HabitatTiles(
        tuple(paths),
        _get_habitat_model_bands(configuration),
        len(plan.coordinates),
    )


def habitat_interpolation_source(
    configuration: RasterStackConfiguration, band: RasterBandDefinition
) -> str | None:
    """Identify the source whose interpolation controls this scientific band.

    Args:
        configuration: Installed scientific configuration including effective methods.
        band: Predictor or response defined by the scientific stack.

    Returns:
        A configurable source alias, or None when the band always uses nearest.
        Mixed growing-season outputs interpolate daily ERA5 climate using fixed phenology masks.
    """
    if band.data_type != "continuous" or band.computation in (
        "growing_season_count",
        "burned_month_count",
    ):
        return None
    source = (
        band.source_dataset_keys[0]
        if len(band.source_dataset_keys) == 1
        else "era5_daily"
    )
    return source if source in configuration.interpolation else None


def habitat_band_method(
    configuration: RasterStackConfiguration, band: RasterBandDefinition
) -> str:
    """Return the effective native-source interpolation for one prepared band.

    Args:
        configuration: Scientific stack producing or requesting this variable.
        band: Predictor or response in that stack.

    Returns:
        The source method, or nearest for discrete and fixed-method products.
    """
    source = habitat_interpolation_source(configuration, band)
    return configuration.interpolation[source] if source else "nearest"


def get_prepared_habitat_tiles(
    area: BaseGeometry,
    configuration: RasterStackConfiguration,
    cache_directory: Path,
    band_names: tuple[str, ...],
) -> HabitatTiles:
    """Locate local tiles containing every requested variable with its effective method.

    Args:
        area: Authorized polygon in the cache grid CRS.
        configuration: Scientific identity requested by a map or fit.
        cache_directory: Persistent EOLab preparation cache.
        band_names: Export names needed together on each geographic tile.

    Returns:
        Complete geographic tile positions and the physical file for each selected band.
        Never opens a network connection or creates pixels.
    """
    return locate_prepared_habitat_tiles(
        plan_habitat_tiles(area, configuration.grid),
        configuration,
        cache_directory,
        band_names,
    )


def locate_prepared_habitat_tiles(
    plan: HabitatTilePlan,
    configuration: RasterStackConfiguration,
    cache_directory: Path,
    band_names: tuple[str, ...],
    *,
    check_cancelled: Callable[[], None] | None = None,
) -> HabitatTiles:
    """Look up current local files for each requested band at the plan's coordinates.

    Args:
        plan: Ordered positions computed for this configuration's acquisition grid.
        configuration: Installed scientific source settings and year.
        cache_directory: Private root containing complete published tiles.
        band_names: Scientific export names required together at each position.
        check_cancelled: Optional cancellation check between filesystem operations.

    Returns:
        Available tiles in plan order, including the producing files for mixed stacks.
    """
    exact = _cached_tiles_for_plan(
        plan, configuration, cache_directory, check_cancelled
    )
    if not exact.missing_tiles or not band_names or not cache_directory.is_dir():
        return exact
    default = load_habitat_stack(configuration.year)
    candidates = {default.raster_configuration_sha256: default}
    for metadata in sorted(cache_directory.glob("*/configuration.json")):
        if check_cancelled is not None:
            check_cancelled()
        if not re.fullmatch(r"[a-f0-9]{64}", metadata.parent.name):
            continue
        if metadata.parent.is_symlink() or metadata.is_symlink():
            raise ValueError(
                "Cache configuration metadata must be local to its namespace."
            )
        with metadata.open("rb") as stream:
            payload = stream.read(4097)
        if len(payload) > 4096:
            raise ValueError("Cache configuration metadata is too large.")
        record = HabitatCacheConfiguration.model_validate_json(payload)
        if (
            record.year != configuration.year
            or record.configuration_sha256 != metadata.parent.name
        ):
            continue
        if record.configuration_sha256 in (
            configuration.raster_configuration_sha256,
            default.raster_configuration_sha256,
        ):
            continue
        try:
            producer = load_habitat_stack(record.year, record.interpolation)
        except ValueError:
            continue  # An older stack may use retired source aliases.
        if producer.raster_configuration_sha256 == record.configuration_sha256:
            candidates[record.configuration_sha256] = producer
    bands = exact.bands
    sources = [
        (
            cache_directory / digest,
            tuple(
                name
                for name in band_names
                if habitat_band_method(producer, bands[name])
                == habitat_band_method(configuration, bands[name])
            ),
        )
        for digest, producer in candidates.items()
        if digest != configuration.raster_configuration_sha256
    ]
    present = {tile.parent.name: tile for tile in exact.tiles}
    paths = []
    band_files = {}
    for col, row in plan.coordinates:
        if check_cancelled is not None:
            check_cancelled()
        address = f"{col}_{row}"
        if address in present:
            paths.append(present[address])
            continue
        selected: dict[str, Path] = {}
        for namespace, matching in sources:
            tile = namespace / address
            if matching and tile.is_dir():
                for name in matching:
                    selected.setdefault(name, tile / "tile.tif")
                if len(selected) == len(band_names):
                    first = selected[band_names[0]]
                    paths.append(first)
                    band_files[first] = selected
                    break
    return HabitatTiles(
        tuple(paths), bands, exact.required_tiles, band_files=band_files
    )


def _describe_cache_configuration(
    configuration: RasterStackConfiguration,
) -> HabitatCacheConfiguration:
    """Return display metadata from an admitted scientific stack.

    Args:
        configuration: Installed scientific settings already admitted by the loader.

    Returns:
        Existing namespace identity and source assessment year.
    """
    return HabitatCacheConfiguration.model_construct(
        configuration_sha256=configuration.raster_configuration_sha256,
        year=configuration.year,
        interpolation=dict(configuration.interpolation),
    )


def _publish_cache_configuration(
    configuration: RasterStackConfiguration,
    stack_directory: Path,
    working_directory: Path,
) -> None:
    """Publish namespace metadata atomically before a missing tile is published.

    Concurrent acquisition preserves the first immutable metadata file. Staging
    belongs to the attempt directory, so normal native-attempt cleanup also
    removes it if the worker terminates. Existing fully cached runs do not call
    this function and require no historical backfill.

    Args:
        configuration: Scientific settings supplying the namespace identity.
        stack_directory: Existing private cache namespace on the same filesystem.
        working_directory: Existing attempt directory owning temporary files.

    Raises:
        OSError: If metadata staging or publication fails for an actual I/O reason.
    """
    destination = stack_directory / "configuration.json"
    if destination.exists():
        return
    with TemporaryDirectory(
        prefix="habitat-metadata-", dir=working_directory
    ) as temporary:
        staged = Path(temporary) / "configuration.json"
        staged.write_text(
            _describe_cache_configuration(configuration).model_dump_json(),
            encoding="utf-8",
        )
        try:
            os.link(staged, destination)
        except FileExistsError:
            pass


def inspect_habitat_cache_inventory(
    cache_directory: Path,
) -> tuple[HabitatCacheInventoryEntry, ...]:
    """Count all completed Habitat cache tiles independently of job and AOI history.

    Enumerates only scientific digest namespaces and published grid-coordinate
    entries. Raster files are statted for byte counts, never opened or hashed.
    Missing namespace metadata is matched against installed scientific identities;
    unmatched historical configurations remain explicitly unknown. The snapshot
    may include a concurrent publication or observe it on the next refresh.

    Args:
        cache_directory: Server-controlled private cache root, which may not exist.

    Returns:
        Separate configuration rows with completed tile counts and tile-file bytes.
        Empty namespaces, staging and report files are excluded.

    Raises:
        OSError: If cache enumeration, metadata or tile sizes cannot be read.
        ValueError: If persisted metadata is malformed or a cache path is a symlink.
    """
    if not cache_directory.exists():
        return ()
    installed: dict[str, HabitatCacheConfiguration] | None = None
    entries = []
    for namespace in sorted(cache_directory.iterdir()):
        if re.fullmatch(r"[a-f0-9]{64}", namespace.name) is None:
            continue
        if namespace.is_symlink():
            raise ValueError("Cache namespaces must not be symbolic links.")
        if not namespace.is_dir():
            continue
        cached_tiles = stored_bytes = 0
        for tile in namespace.iterdir():
            if re.fullmatch(r"-?\d+_-?\d+", tile.name) is None:
                continue
            if tile.is_symlink():
                raise ValueError("Cache tiles must not be symbolic links.")
            if not tile.is_dir():
                continue
            path = tile / "tile.tif"
            if path.is_symlink():
                raise ValueError("Cached raster files must not be symbolic links.")
            try:
                status = path.stat()
            except FileNotFoundError:
                continue
            if not stat.S_ISREG(status.st_mode):
                continue
            cached_tiles += 1
            stored_bytes += status.st_size
        if not cached_tiles:
            continue
        metadata = namespace / "configuration.json"
        if metadata.is_symlink():
            raise ValueError(
                "Cache configuration metadata must not be a symbolic link."
            )
        try:
            with metadata.open("rb") as stream:
                payload = stream.read(4097)
        except FileNotFoundError:
            if installed is None:
                default = load_habitat_stack()
                installed = {}
                for year in range(default.minimum_year, default.maximum_year + 1):
                    description = _describe_cache_configuration(
                        load_habitat_stack(year)
                    )
                    installed[description.configuration_sha256] = description
            configuration = installed.get(namespace.name)
        else:
            if len(payload) > 4096:
                raise ValueError("Cache configuration metadata is too large.")
            configuration = HabitatCacheConfiguration.model_validate_json(payload)
            if configuration.configuration_sha256 != namespace.name:
                raise ValueError(
                    "Cache configuration metadata names another namespace."
                )
        entries.append(
            HabitatCacheInventoryEntry(
                namespace.name, configuration, cached_tiles, stored_bytes
            )
        )
    return tuple(entries)


def _name_downloaded_bands(
    path: Path, grid: RasterGrid, names: tuple[str, ...]
) -> None:
    """Check an Earth Engine GeoTIFF against its request and name its bands.

    Args:
        path: Newly downloaded file, not yet returned to the caller.
        grid: Exact pixel grid requested from Earth Engine.
        names: Ordered predictor and response band names sent in the request.

    Raises:
        ValueError: If the downloaded raster does not match the requested stack.
        RasterioError: If the GeoTIFF cannot be read or updated.
    """
    with rasterio.open(path, "r+") as dataset:
        if (
            dataset.driver != "GTiff"
            or dataset.shape != (grid.height, grid.width)
            or dataset.count != len(names)
            or dataset.crs != grid.crs
            or dataset.transform != grid.transform
            or dataset.dtypes != ("float32",) * len(names)
        ):
            raise ValueError(
                "Earth Engine returned a raster that does not match the requested Ecosystem Condition stack."
            )
        # Decode once at download admission, so truncated pixel data is not
        # returned as a completed tile. Keep the original NoData and masks.
        dataset.read(masked=True)
        dataset.descriptions = names


def _describe_provider_failure(
    error: Exception, credentials_file: Path | None
) -> tuple[str, str, int | None]:
    """Extract a bounded safe reason and HTTP status from an Earth Engine failure.

    Args:
        error: Exception from the provider boundary. The Earth Engine client can
            translate an HTTP exception while retaining it as exception context.
        credentials_file: Configured secret-file path to redact even when it contains spaces.

    Returns:
        Stable error category, a sanitized provider reason or local explanation,
        and the HTTP status when available. Request URLs, credentials, account
        addresses and local paths are excluded. Empty-image selection failures
        have their own category without inferring which source or period is absent.
    """
    if isinstance(error, GoogleAuthError):
        return "earth_engine_access_denied", "Earth Engine authorization failed.", None
    if isinstance(error, (OSError, HttpLib2Error)):
        return (
            "earth_engine_connection_failed",
            "The Earth Engine request could not connect.",
            None,
        )

    http_error = get_provider_http_error(error)
    status = None
    message = ""
    if http_error is not None:
        if 100 <= http_error.status_code <= 599:
            status = http_error.status_code
        # The HttpError string also includes its request URL. Read only the
        # provider's structured explanation, and ignore non-JSON responses.
        if len(http_error.content) <= 65536:
            try:
                body = json.loads(http_error.content)
            except (ValueError, UnicodeError):
                body = None
            if isinstance(body, dict) and isinstance(body.get("error"), dict):
                detail = body["error"].get("message")
                if isinstance(detail, str):
                    message = detail
    elif isinstance(error, ee.EEException):
        message = str(error)

    if status in (401, 403):
        code, fallback = (
            "earth_engine_access_denied",
            "Earth Engine denied access to the request.",
        )
    elif status == 429:
        code, fallback = (
            "earth_engine_rate_limited",
            "Earth Engine limited the request rate.",
        )
    elif status is not None and 500 <= status < 600:
        code, fallback = (
            "earth_engine_service_error",
            "Earth Engine could not process the request.",
        )
    elif (
        status in (None, 400)
        and "Image.select:" in message
        and "was applied to an Image with no bands" in message
    ):
        code, fallback = (
            "earth_engine_empty_image",
            "A source calculation returned no image data.",
        )
    else:
        code, fallback = (
            "earth_engine_request_failed",
            "Earth Engine could not download the tile.",
        )
    if credentials_file is not None:
        for spelling in (str(credentials_file), credentials_file.as_posix()):
            message = message.replace(spelling, "[redacted]")
    message = _PROVIDER_SECRETS.sub("[redacted]", message[:8192])
    message = " ".join(
        "".join(char if char.isprintable() else " " for char in message).split()
    )
    return code, message[:512] or fallback, status


@contextmanager
def _build_habitat_image(
    configuration: RasterStackConfiguration,
    settings: HabitatEarthEngineSettings,
) -> Iterator[ee.Image]:
    """Connect and yield the original scientific image for one acquisition.

    Args:
        configuration: Scientific settings from load_habitat_stack.
        settings: Server-only Earth Engine project and service-account key path.

    Yields:
        Earth Engine expression for the configured bands. Finish all requests
        before leaving the context, which closes its connections.

    Raises:
        HabitatEarthEngineConnectionError: If credentials, initialization or
            expression construction fail. Only sanitized reasons are reported.
    """
    try:
        credentials = (
            ee.ServiceAccountCredentials(key_file=str(settings.credentials_file))
            if settings.credentials_file is not None
            else ee.data.get_persistent_credentials()
        )
    except (ValueError, OSError, GoogleAuthError, ee.EEException):
        if settings.credentials_file is None:
            raise HabitatEarthEngineConnectionError(
                "An existing Earth Engine login is required for this operator command."
            ) from None
        raise HabitatEarthEngineConnectionError(
            "Ecosystem Condition could not load the mounted service-account credentials. "
            "Ask the administrator to check the configured project and credentials."
        ) from None
    with closing(_HabitatEarthEngineTransport(credentials)) as transport:
        try:
            ee.Initialize(
                credentials=None, project=settings.project, http_transport=transport
            )
        except (*_PROVIDER_ERRORS, ValueError) as error:
            _, detail, _ = _describe_provider_failure(error, settings.credentials_file)
            raise HabitatEarthEngineConnectionError(
                "Ecosystem Condition could not connect to Earth Engine. Check the configured project "
                f"and the mounted service-account credentials and permissions. {detail}"
            ) from None
        try:
            image = build_earth_engine_stack(configuration)
        except _PROVIDER_ERRORS as error:
            _, detail, _ = _describe_provider_failure(error, settings.credentials_file)
            raise HabitatEarthEngineConnectionError(
                f"Ecosystem Condition could not build the configured Earth Engine inputs. {detail}"
            ) from None
        yield image


def _fetch_habitat_tile(
    image: ee.Image, names: tuple[str, ...], grid: RasterGrid
) -> bytes:
    """Request one GeoTIFF from the initialized Earth Engine client.

    Args:
        image: Original scientific image for this acquisition.
        names: Ordered predictor and response bands.
        grid: Exact projected tile with its georeferencing.

    Returns:
        GeoTIFF bytes to validate and publish in the attempt thread.

    Raises:
        ee.EEException: Earth Engine rejected the request.
        OSError: The request failed at the network boundary.
    """
    return ee.data.computePixels(
        {
            "expression": image,
            "fileFormat": "GEO_TIFF",
            "bandIds": list(names),
            "grid": {
                "dimensions": {"width": grid.width, "height": grid.height},
                "affineTransform": {
                    "scaleX": grid.transform.a,
                    "shearX": 0,
                    "translateX": grid.transform.c,
                    "shearY": 0,
                    "scaleY": grid.transform.e,
                    "translateY": grid.transform.f,
                },
                "crsWkt": grid.crs.to_wkt(version="WKT1_GDAL"),
            },
        }
    )


def _publish_tile(directory: Path, entry: Path) -> None:
    """Atomically publish a validated tile, preserving an existing winner.

    Args:
        directory: Private staging directory containing the completed tile.tif.
        entry: Deterministic cache directory on the same filesystem. Every
            published entry is nonempty, so rename cannot overwrite it.

    Raises:
        OSError: If publication fails for a reason other than another writer
            publishing the same tile first, including different filesystems.
    """
    try:
        directory.rename(entry)
    except OSError as error:
        if error.errno not in (errno.EEXIST, errno.ENOTEMPTY):
            raise


@dataclass(frozen=True)
class HabitatTileProgress:
    """Measure reusable tiles and downloads completed by this acquisition attempt.

    Attributes:
        completed: Reusable tiles, including cache hits and successful downloads.
        total: All tiles selected for the area.
        cached_tiles: Tiles reused without downloading, including concurrent cache hits.
        downloaded_tiles: Valid downloads published or reused after a publication race.
        failed_tiles: Tile requests with terminal provider failures in this attempt.
        downloaded_bytes: Response bytes of successful, validated tile downloads.
        elapsed_seconds: Monotonic seconds since starting missing-tile acquisition.
            Zero when every tile was already cached.
        observed_at: UTC timestamp of this snapshot, for aging a running rate.
        last_download_at: UTC time of the last validated download, or None before one.
    """

    completed: int
    total: int
    cached_tiles: int
    downloaded_tiles: int
    failed_tiles: int
    downloaded_bytes: int
    elapsed_seconds: float
    observed_at: str
    last_download_at: str | None


def get_habitat_tiles(
    area: BaseGeometry,
    configuration: RasterStackConfiguration,
    settings: HabitatEarthEngineSettings,
    *,
    cache_directory: Path,
    working_directory: Path,
    progress: Callable[[HabitatTileProgress], None],
    check_cancelled: Callable[[], None],
) -> HabitatTiles:
    """Reuse completed Habitat tiles and adapt download concurrency for missing tiles.

    Run in a dedicated Processing native process: Earth Engine initialization is
    process-global. The upstream scientific configuration digest includes year,
    grid, datasets, bands and stack version; globally anchored tile coordinates
    allow overlapping AOIs to reuse the same pixels. Completed entries are
    immutable and are not reopened or rehashed here. An entirely cached request
    does not connect to Earth Engine. HTTP 429 slows subsequent requests in this
    attempt and retries the throttled tile before reporting a terminal failure.
    Namespace identity and source year are recorded before publishing a missing
    tile, so the cache inventory does not depend on installed historical
    configurations. Warm historical namespaces require no metadata migration.

    Args:
        area: Valid, nonempty AOI already projected to configuration.grid.crs.
        configuration: Scientific settings from load_habitat_stack.
        settings: Server-only project and credentials, used only for cache misses.
        cache_directory: Private persistent cache, outside source mounts and
            attempt/result directories. Its files survive run expiry and restart.
            Administrators may clear it only while no calculations use it.
        working_directory: Existing private attempt directory on the same
            filesystem as the cache, allowing atomic directory publication.
        progress: Receive immutable tile counts and download measurements. Cache
            reuse and terminal failures never count toward download throughput.
        check_cancelled: Raise to cancel between requests or before publication.
            The native supervisor handles cancellation during a blocking request.

    Returns:
        Shared cached files, ordered bands and sanitized remote tile failures.
        The first completed publication wins on concurrent cache misses. Failed
        remote requests leave no cache entry for this attempt.
        Previously published tiles remain reusable after failure or cancellation.

    Raises:
        HabitatEarthEngineConnectionError: If the provider cannot initialize or
            construct the stack for any tile request.
        ValueError: If a downloaded raster differs from the requested grid/bands.
        RasterioError: If downloaded pixels or metadata cannot be read or written.
        OSError: If local reads, writes, publication or staging cleanup fail.
        Exception: Propagates exceptions from progress and cancellation callbacks.
    """
    grids = _select_tile_grids(area, configuration.grid)
    bands = _get_habitat_model_bands(configuration)
    check_cancelled()
    stack_directory = cache_directory / configuration.raster_configuration_sha256
    stack_directory.mkdir(parents=True, exist_ok=True)
    paths: dict[int, Path] = {}
    failures: dict[int, HabitatTileFailure] = {}

    pending: list[HabitatTileDownload] = []
    for index, grid in enumerate(grids):
        check_cancelled()
        entry = _get_tile_cache_directory(grid, configuration.grid, stack_directory)
        if (cached := _cached_tile_file(entry)) is not None:
            paths[index] = cached
        else:
            pending.append(HabitatTileDownload(index, grid, entry))
    cached_tiles = len(paths)
    downloaded_tiles = downloaded_bytes = 0
    last_download_at: str | None = None
    started = monotonic()

    def report_progress() -> None:
        """Publish this attempt's counts and observed successful download sizes."""
        progress(
            HabitatTileProgress(
                completed=len(paths),
                total=len(grids),
                cached_tiles=cached_tiles,
                downloaded_tiles=downloaded_tiles,
                failed_tiles=len(failures),
                downloaded_bytes=downloaded_bytes,
                elapsed_seconds=monotonic() - started if pending else 0.0,
                observed_at=datetime.now(timezone.utc).isoformat(),
                last_download_at=last_download_at,
            )
        )

    report_progress()
    if pending:
        _publish_cache_configuration(configuration, stack_directory, working_directory)
        names = tuple(bands)
        with (
            _build_habitat_image(configuration, settings) as image,
            closing(
                download_habitat_tiles(
                    iter(pending),
                    partial(_fetch_habitat_tile, image, names),
                    check_cancelled,
                )
            ) as downloaded,
        ):
            for tile, result in downloaded:
                check_cancelled()
                if isinstance(result, _PROVIDER_ERRORS):
                    column, row = map(int, tile.entry.name.split("_"))
                    code, detail, status = _describe_provider_failure(
                        result, settings.credentials_file
                    )
                    failures[tile.index] = HabitatTileFailure(
                        column=column,
                        row=row,
                        code=code,
                        detail=detail,
                        httpStatus=status,
                    )
                else:
                    if isinstance(result, Exception):
                        raise result
                    if result is not None:
                        with TemporaryDirectory(
                            prefix="habitat-gee-", dir=working_directory
                        ) as temporary:
                            directory = Path(temporary)
                            path = directory / "tile.tif"
                            path.write_bytes(result)
                            _name_downloaded_bands(path, tile.grid, names)
                            check_cancelled()
                            _publish_tile(directory, tile.entry)
                        downloaded_tiles += 1
                        downloaded_bytes += len(result)
                        last_download_at = datetime.now(timezone.utc).isoformat()
                    else:
                        cached_tiles += 1
                    paths[tile.index] = tile.entry / "tile.tif"
                report_progress()
    check_cancelled()
    return HabitatTiles(
        tuple(paths[index] for index in sorted(paths)),
        bands,
        len(grids),
        tuple(failures[index] for index in sorted(failures)),
    )

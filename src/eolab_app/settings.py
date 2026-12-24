"""Load and validate EOLab application settings from the environment."""

import json
import math
import os
import re
from dataclasses import dataclass, field
from pathlib import Path
from urllib.parse import quote

from eolab_app.processing.clip_models import RasterClipLimits
from eolab_app.processing.habitat_earth_engine import (
    HabitatEarthEngineRuntime,
    HabitatEarthEngineSettings,
)
from eolab_app.scan_source import validate_check_file, validate_scan_directories

APPLICATION_VERSION_PATH = Path("/app/version")


def scan_directories_from_environment() -> tuple[Path, ...]:
    """Read the same relative directory list for discovery and copying.

    Returns:
        Configured scan directories in operator-supplied order.

    Raises:
        ValueError: If the setting is not a JSON list of nonempty strings.
    """
    paths = json.loads(os.environ["SCAN_PATHS_WITHIN_MOUNT"])
    if not isinstance(paths, list) or not all(
        isinstance(path, str) and path for path in paths
    ):
        raise ValueError("SCAN_PATHS_WITHIN_MOUNT must be a JSON array of paths")
    return tuple(Path(path) for path in paths)


def local_data_from_environment() -> Path | None:
    """Require disjoint absolute roots on both sides of the Compose bind mounts.

    Returns:
        The optional container path without touching either filesystem.

    Raises:
        ValueError: If configured for unsafe copying or without outage protection.
    """
    destination = os.environ.get("LOCAL_DATA_PATH")
    if not destination:
        return None
    validate_check_file(os.environ.get("SCAN_CHECK_FILE", ""))
    source = os.environ["SCAN_MOUNT_PATH"]
    for origin, target in (
        (source, destination),
        (
            os.environ.get("SCAN_HOST_PATH", source),
            os.environ.get("LOCAL_HOST_PATH", destination),
        ),
    ):
        scan, local = Path(origin), Path(target)
        if (
            not scan.is_absolute()
            or not local.is_absolute()
            or ".." in scan.parts
            or ".." in local.parts
            or scan.is_relative_to(local)
            or local.is_relative_to(scan)
        ):
            raise ValueError(
                "SCAN_MOUNT_PATH and LOCAL_DATA_PATH must be separate absolute paths"
            )
    return Path(destination)


@dataclass(frozen=True)
class LocalDataWorkerSettings:
    """Provide the copy worker's storage locations and optional transfer rate.

    Attributes:
        mount: Read-only source root.
        root: Dedicated writable destination.
        directories: Configured directories relative to the source root.
        check_file: Required relative file on the NAS.
        bandwidth_mib_per_sec: Background copy limit in MiB/s, or None for unlimited.
    """

    mount: Path
    root: Path
    directories: tuple[Path, ...]
    check_file: str
    bandwidth_mib_per_sec: int | None


def load_local_data_worker_settings() -> LocalDataWorkerSettings | None:
    """Load storage and bandwidth settings only when local copying is enabled.

    Returns:
        The validated worker settings, or None for a NAS-only deployment.

    Raises:
        ValueError: If the mounts, check file, relative folders or copy rate are invalid.
        KeyError: If a required source setting is missing.
    """
    root = local_data_from_environment()
    if root is None:
        return None
    mount = Path(os.environ["SCAN_MOUNT_PATH"])
    directories = scan_directories_from_environment()
    validate_scan_directories(mount, directories, check_filesystem=False)
    raw_bandwidth = os.environ.get("LOCAL_DATA_BANDWIDTH_MIB_PER_SEC", "")
    bandwidth_mib_per_sec = None
    if raw_bandwidth:
        # rsync stores --bwlimit as a signed 32-bit count of KiB per second.
        maximum = (2**31 - 1) // 1024
        message = (
            "EOLAB_LOCAL_DATA_BANDWIDTH_MIB_PER_SEC must be empty or a whole "
            f"number from 1 to {maximum} MiB/s"
        )
        try:
            bandwidth_mib_per_sec = int(raw_bandwidth)
        except ValueError:
            raise ValueError(message) from None
        if not raw_bandwidth.isdecimal() or not 1 <= bandwidth_mib_per_sec <= maximum:
            raise ValueError(message)
    return LocalDataWorkerSettings(
        mount, root, directories, os.environ["SCAN_CHECK_FILE"], bandwidth_mib_per_sec
    )


def load_processing_limits() -> RasterClipLimits:
    """Load the site's shared worker count and Processing result-retention periods.

    Former work-size, memory, disk and execution-time environment variables are
    ignored. Their presence in an older deployment does not limit new jobs.

    Returns:
        Validated concurrency and retention settings for the app and worker.

    Raises:
        ValueError: If an active setting is blank, nonintegral or out of range.
    """
    defaults = RasterClipLimits()
    # Direct launches of older app and worker installations used this unprefixed name.
    legacy_worker_count = os.environ.get(
        "PROCESSING_WORKER_COUNT", str(defaults.worker_count)
    )
    settings = {
        "EOLAB_WORKER_COUNT": ("worker_count", legacy_worker_count, 32),
        "PROCESSING_RESULT_TTL_SECONDS": (
            "result_ttl_seconds", str(defaults.result_ttl_seconds), 31_536_000,
        ),
        "PROCESSING_METADATA_TTL_SECONDS": (
            "metadata_ttl_seconds", str(defaults.metadata_ttl_seconds), 31_536_000,
        ),
    }
    values: dict[str, int] = {}
    for environment_name, (attribute, default, maximum) in settings.items():
        raw = os.environ.get(environment_name, default)
        try:
            value = int(raw)
        except ValueError as error:
            raise ValueError(f"{environment_name} must be an integer") from error
        if not 1 <= value <= maximum:
            raise ValueError(f"{environment_name} must be between 1 and {maximum}")
        values[attribute] = value
    return RasterClipLimits(**values)


@dataclass(frozen=True)
class ProcessingWorkerSettings:
    """Validated configuration for the worker's Catalog and storage dependencies.

    Attributes:
        catalog_internal_url: Internal read-only Catalog API address.
        scan_mount_path: Absolute read-only mounted input root.
        processing_data_path: Absolute private writable artifact volume.
        vector_upload_data_path: Absolute read-only upload volume containing retained inputs.
        habitat_earth_engine: Optional Habitat-only connection and persistent cache.
        local_data_path: Optional read-only mount for synchronized GeoTIFFs.
    """

    catalog_internal_url: str
    scan_mount_path: Path
    processing_data_path: Path
    vector_upload_data_path: Path
    habitat_earth_engine: HabitatEarthEngineRuntime | None = None
    local_data_path: Path | None = None

    def __post_init__(self) -> None:
        """Require a catalog URL and absolute source and result-storage paths.

        Raises:
            ValueError: If Catalog URL is blank or a storage root is relative.
        """

        if not self.catalog_internal_url:
            raise ValueError("CATALOG_INTERNAL_URL must not be blank")
        if not all(path.is_absolute() for path in (
            self.scan_mount_path, self.processing_data_path, self.vector_upload_data_path,
        )):
            raise ValueError("Worker source and processing paths must be absolute")


def load_processing_worker_settings() -> ProcessingWorkerSettings:
    """Read only the environment values needed by the processing worker.

    Returns:
        Worker configuration with no rendering credentials or viewer settings.

    Raises:
        KeyError: If a required worker environment value is absent.
        ValueError: If a supplied value violates its owned contract.
    """
    processing_path = Path(os.environ["PROCESSING_DATA_PATH"])
    project = os.environ.get("HABITAT_EARTH_ENGINE_PROJECT", "").strip()
    credentials = os.environ.get("HABITAT_EARTH_ENGINE_CREDENTIALS_FILE", "").strip()
    habitat = None
    if project or credentials:
        if not project or not credentials or not Path(credentials).is_absolute():
            raise ValueError(
                "Set HABITAT_EARTH_ENGINE_PROJECT and an absolute "
                "HABITAT_EARTH_ENGINE_CREDENTIALS_FILE together."
            )
        habitat = HabitatEarthEngineRuntime(
            HabitatEarthEngineSettings(project, Path(credentials)),
            processing_path / "habitat-cache",
        )
    return ProcessingWorkerSettings(
        catalog_internal_url=os.environ["CATALOG_INTERNAL_URL"].strip(),
        scan_mount_path=Path(os.environ["SCAN_MOUNT_PATH"]),
        processing_data_path=processing_path,
        vector_upload_data_path=Path(os.environ.get(
            "VECTOR_UPLOAD_DATA_PATH", str(Path("/vector-uploads").absolute())
        )),
        habitat_earth_engine=habitat,
        local_data_path=local_data_from_environment(),
    )


@dataclass(frozen=True)
class Settings:
    """Validated runtime settings for the EOLab application.

    Attributes:
        app_title: Browser and API application title.
        app_subtitle: Browser and API application subtitle.
        app_version: Git-derived application version.
        catalog_url: Browser-facing STAC API URL.
        catalog_internal_url: Application-facing STAC API URL.
        wms_url: Browser-facing WMS URL.
        geoserver_internal_url: Application-facing GeoServer URL.
        geoserver_metrics_internal_url: Internal GeoServer metrics URL.
        geoserver_wms_render_count: Maximum concurrent WMS renders.
        composite_tile_cache_bytes: Composite PNG response cache capacity.
        map_render_queue_capacity: Additional upstream GetMap requests allowed to wait.
        map_render_queue_wait_seconds: Maximum wait before sending a GetMap request.
        raster_statistics_cache_entries: Completed statistics cache capacity.
        raster_statistics_queue_capacity: Additional distinct histogram reads allowed to wait.
        raster_statistics_queue_wait_seconds: Maximum histogram wait before reading starts.
        raster_statistics_max_waiters: Maximum callers awaiting histogram results, including duplicates.
        geoserver_admin_user: GeoServer administrator username.
        geoserver_admin_password: GeoServer administrator password.
        scan_mount_path: Read-only mounted dataset root.
        scan_check_file: Optional existing file relative to the read-only mount.
        local_data_path: Optional read-only mount for synchronized GeoTIFFs.
        scan_paths_within_mount: Relative mounted directories to scan.
        scan_display_path_prefix: User-facing mounted-source prefix.
        scan_writer_count: Concurrent catalog writers.
        scan_batch_size: Maximum catalog Items per bulk write.
        scan_error_detail_limit: Scan failure details retained in memory.
        scan_reconciliation_page_size: Catalog Items per reconciliation page.
        scan_reconciliation_concurrency: Concurrent mounted-file checks.
        scan_reconciliation_spool_memory_bytes: Reconciliation in-memory limit.
        scan_catalog_write_timeout_seconds: Per-operation catalog write timeout.
        scan_catalog_error_detail_limit: Upstream catalog error text limit.
        basemap_url: Browser basemap tile URL template.
        basemap_attribution: Browser basemap attribution.
        carto_basemap_api_key: Optional browser-visible CARTO basemap key.
            Blank disables the CARTO option; use a domain-restricted basemap key.
        maptiler_api_key: Optional browser-visible key for MapTiler tiles and place search.
            Blank disables satellite imagery; restrict the key to viewer domains.
        initial_latitude: Initial map-center latitude.
        initial_longitude: Initial map-center longitude.
        initial_zoom: Initial map zoom level.
        saved_map_capacity: Maximum named maps and, independently, distinct layer links retained here.
        shared_layer_capacity: Maximum retained shared layers, including deleted layers.
        shared_layer_creation_limit: Successful layer creations per site in one window.
        shared_layer_creation_window_seconds: Duration of a site-wide creation window.
        admin_password: Optional server-only password for /admin-eolab (user admin).
            Blank disables administration; never included in browser configuration.
        openai_api_key: Server-only credential for the AskEO provider.
        openai_model: Model available to the deployment for AskEO questions.
        ask_context_tokens: Portion of the model's context window available per request.
        ask_calls_per_question: Maximum provider attempts per question, including the answer.
        ask_daily_calls: Maximum provider calls funded by the site per UTC day.
        ask_key_calls_per_minute: Maximum provider calls per key in any 60 seconds.
        ask_key_daily_calls: Maximum provider calls per key per UTC day.
        processing_data_path: Persistent private clip volume shared with the worker.
        vector_upload_data_path: Persistent private vector and raster upload directory.
        vector_upload_max_bytes: Optional stricter maximum bytes per GeoPackage;
            shared upload limits apply even when this value is None.
        upload_max_bytes: Maximum original bytes per new upload across formats.
        upload_owner_max_files: Maximum number of files one browser may store
            across upload formats, including pending and retained originals.
        upload_owner_max_bytes: Maximum stored upload bytes for one browser owner.
        upload_global_max_bytes: Maximum stored upload bytes for the application.
        raster_upload_max_decoded_bytes: Maximum uncompressed Byte mask size at upload.
        raster_upload_max_block_bytes: Maximum native data and validity block bytes
            during raster upload inspection, independent of Processing limits.
        jobs_token: Server-only bearer credential identifying the
            application as a Jobs caller. Jobs uses that identity to restrict
            status, result, cancellation and deletion to the owning caller.
            Required at application startup; never sent to the browser.
        jobs_scheduler_token: Separate server credential granting the Jobs supervisor access
            to its PostgreSQL tickets. Blank disables the private scheduler interface.
        jobs_max_timeout_seconds: Deployment ceiling for queue and execution
            timeouts requested by the polygon comparison adapter.
    """

    app_title: str
    app_subtitle: str
    app_version: str
    catalog_url: str
    catalog_internal_url: str
    wms_url: str
    geoserver_internal_url: str
    geoserver_metrics_internal_url: str
    geoserver_wms_render_count: int
    composite_tile_cache_bytes: int
    raster_statistics_cache_entries: int
    geoserver_admin_user: str
    geoserver_admin_password: str = field(repr=False)
    scan_mount_path: Path
    scan_paths_within_mount: tuple[Path, ...]
    scan_display_path_prefix: str
    scan_writer_count: int
    scan_batch_size: int
    scan_error_detail_limit: int
    scan_reconciliation_page_size: int
    scan_reconciliation_concurrency: int
    scan_reconciliation_spool_memory_bytes: int
    scan_catalog_write_timeout_seconds: float
    scan_catalog_error_detail_limit: int
    basemap_url: str
    basemap_attribution: str
    initial_latitude: float
    initial_longitude: float
    initial_zoom: float
    processing_data_path: Path = Path("/processing-data").absolute()
    vector_upload_data_path: Path = Path("/vector-uploads").absolute()
    vector_upload_max_bytes: int | None = None
    upload_max_bytes: int = 100 * 1024**2
    upload_owner_max_files: int = 100
    upload_owner_max_bytes: int = 500 * 1024**2
    upload_global_max_bytes: int = 10 * 1024**3
    raster_upload_max_decoded_bytes: int = 256 * 1024**2
    raster_upload_max_block_bytes: int = 16 * 1024**2
    jobs_token: str = field(default="", repr=False)
    jobs_scheduler_token: str = field(default="", repr=False)
    admin_password: str = field(default="", repr=False)
    carto_basemap_api_key: str = field(default="", repr=False)
    maptiler_api_key: str = field(default="", repr=False)
    raster_statistics_queue_capacity: int = 32
    raster_statistics_queue_wait_seconds: float = 30
    raster_statistics_max_waiters: int = 256
    map_render_queue_capacity: int = 64
    map_render_queue_wait_seconds: float = 60
    saved_map_capacity: int = 1000
    shared_layer_capacity: int = 10000
    shared_layer_creation_limit: int = 100
    shared_layer_creation_window_seconds: int = 60
    jobs_max_timeout_seconds: float = 300
    openai_api_key: str = field(default="", repr=False)
    openai_model: str = ""
    ask_context_tokens: int = 65_536
    ask_calls_per_question: int = 25
    ask_daily_calls: int = 10_000
    ask_key_calls_per_minute: int = 16
    ask_key_daily_calls: int = 32
    scan_check_file: str = field(default="", repr=False)
    local_data_path: Path | None = field(default=None, repr=False)

    def __post_init__(self) -> None:
        """Validate the application settings contract.

        Raises:
            ValueError: If required text is blank, an administrator or Jobs credential is invalid,
                or a resource, path or map setting violates its contract.
        """
        if self.admin_password and (
            not 16 <= len(self.admin_password) <= 256
            or not self.admin_password.isascii()
            or any(character.isspace() for character in self.admin_password)
            or not self.admin_password.isprintable()
        ):
            raise ValueError(
                "ADMIN_PASSWORD must be blank or 16-256 printable ASCII characters without whitespace"
            )
        required_text_settings = {
            "APP_TITLE": self.app_title,
            "application version": self.app_version,
            "CATALOG_URL": self.catalog_url,
            "CATALOG_INTERNAL_URL": self.catalog_internal_url,
            "WMS_URL": self.wms_url,
            "GEOSERVER_INTERNAL_URL": self.geoserver_internal_url,
            "GEOSERVER_METRICS_INTERNAL_URL": self.geoserver_metrics_internal_url,
            "GEOSERVER_ADMIN_USER": self.geoserver_admin_user,
            "GEOSERVER_ADMIN_PASSWORD": self.geoserver_admin_password,
            "SCAN_DISPLAY_PATH_PREFIX": self.scan_display_path_prefix,
            "BASEMAP_URL": self.basemap_url,
            "BASEMAP_ATTRIBUTION": self.basemap_attribution,
        }
        if re.fullmatch(
            r"[A-Za-z0-9._~-]{32,256}", self.jobs_token
        ) is None:
            raise ValueError("JOBS_TOKEN must be a configured 32–256 character URL-safe Jobs credential")
        if not 0 < self.jobs_max_timeout_seconds <= 86400:
            raise ValueError(
                "JOBS_MAX_TIMEOUT_SECONDS must be positive and at most one day"
            )
        if self.ask_context_tokens < 12000:
            raise ValueError("EOLAB_ASK_CONTEXT_TOKENS must be at least 12000")
        if self.ask_calls_per_question < 1:
            raise ValueError("EOLAB_ASK_CALLS_PER_QUESTION must be positive")
        if self.ask_daily_calls < 0:
            raise ValueError("EOLAB_ASK_DAILY_CALLS must be at least zero")
        if self.ask_key_calls_per_minute < 1:
            raise ValueError("EOLAB_ASK_KEY_CALLS_PER_MINUTE must be positive")
        if self.ask_key_daily_calls < 1:
            raise ValueError("EOLAB_ASK_KEY_DAILY_CALLS must be positive")
        if self.jobs_scheduler_token and (
            self.jobs_scheduler_token == self.jobs_token
            or not re.fullmatch(r"[A-Za-z0-9._~-]{32,256}", self.jobs_scheduler_token)
        ):
            raise ValueError(
                "Use a separate 32–256 character service credential for JOBS_SCHEDULER_TOKEN"
            )
        for environment_variable_name, setting_value in required_text_settings.items():
            if not setting_value:
                raise ValueError(f"{environment_variable_name} must not be blank")

        if not -90 <= self.initial_latitude <= 90:
            raise ValueError("INITIAL_LATITUDE must be between -90 and 90")
        if self.saved_map_capacity < 1:
            raise ValueError("SAVED_MAP_CAPACITY must be greater than zero")
        for name, value in (
            ("SHARED_LAYER_CAPACITY", self.shared_layer_capacity),
            ("SHARED_LAYER_CREATION_LIMIT", self.shared_layer_creation_limit),
            (
                "SHARED_LAYER_CREATION_WINDOW_SECONDS",
                self.shared_layer_creation_window_seconds,
            ),
        ):
            if value < 1:
                raise ValueError(f"{name} must be greater than zero")
        if not self.processing_data_path.is_absolute():
            raise ValueError("PROCESSING_DATA_PATH must be an absolute path")
        if not self.vector_upload_data_path.is_absolute():
            raise ValueError("VECTOR_UPLOAD_DATA_PATH must be an absolute path")
        if self.vector_upload_max_bytes is not None and self.vector_upload_max_bytes < 1:
            raise ValueError("VECTOR_UPLOAD_MAX_BYTES must be greater than zero")
        for name, value in (
            ("UPLOAD_MAX_BYTES", self.upload_max_bytes),
            ("UPLOAD_OWNER_MAX_FILES", self.upload_owner_max_files),
            ("UPLOAD_OWNER_MAX_BYTES", self.upload_owner_max_bytes),
            ("UPLOAD_GLOBAL_MAX_BYTES", self.upload_global_max_bytes),
            ("RASTER_UPLOAD_MAX_DECODED_BYTES", self.raster_upload_max_decoded_bytes),
            ("RASTER_UPLOAD_MAX_BLOCK_BYTES", self.raster_upload_max_block_bytes),
        ):
            if value < 1:
                raise ValueError(f"{name} must be greater than zero")
        if not -180 <= self.initial_longitude <= 180:
            raise ValueError("INITIAL_LONGITUDE must be between -180 and 180")
        if not 0 <= self.initial_zoom <= 22:
            raise ValueError("INITIAL_ZOOM must be between 0 and 22")
        if self.geoserver_wms_render_count < 1:
            raise ValueError("GEOSERVER_WMS_RENDER_COUNT must be greater than zero")
        if self.map_render_queue_capacity < 0:
            raise ValueError("MAP_RENDER_QUEUE_CAPACITY must be nonnegative")
        if (
            not math.isfinite(self.map_render_queue_wait_seconds)
            or not 0 < self.map_render_queue_wait_seconds <= 60
        ):
            raise ValueError("MAP_RENDER_QUEUE_WAIT_SECONDS must be finite and between 0 (exclusive) and 60")
        if self.composite_tile_cache_bytes < 1:
            raise ValueError(
                "COMPOSITE_TILE_CACHE_BYTES must be greater than zero"
            )
        if self.raster_statistics_cache_entries < 1:
            raise ValueError(
                "RASTER_STATISTICS_CACHE_ENTRIES must be greater than zero"
            )
        if self.raster_statistics_queue_capacity < 0:
            raise ValueError("RASTER_STATISTICS_QUEUE_CAPACITY must be nonnegative")
        if self.raster_statistics_max_waiters < 1:
            raise ValueError("RASTER_STATISTICS_MAX_WAITERS must be greater than zero")
        if (
            not math.isfinite(self.raster_statistics_queue_wait_seconds)
            or self.raster_statistics_queue_wait_seconds <= 0
        ):
            raise ValueError(
                "RASTER_STATISTICS_QUEUE_WAIT_SECONDS must be finite and greater than zero"
            )
        if self.scan_writer_count < 1:
            raise ValueError("SCAN_WRITER_COUNT must be greater than zero")
        if self.scan_batch_size < 1:
            raise ValueError("SCAN_BATCH_SIZE must be greater than zero")
        positive_scan_settings = {
            "SCAN_ERROR_DETAIL_LIMIT": self.scan_error_detail_limit,
            "SCAN_RECONCILIATION_PAGE_SIZE": self.scan_reconciliation_page_size,
            "SCAN_RECONCILIATION_CONCURRENCY": (
                self.scan_reconciliation_concurrency
            ),
            "SCAN_RECONCILIATION_SPOOL_MEMORY_BYTES": (
                self.scan_reconciliation_spool_memory_bytes
            ),
            "SCAN_CATALOG_WRITE_TIMEOUT_SECONDS": (
                self.scan_catalog_write_timeout_seconds
            ),
            "SCAN_CATALOG_ERROR_DETAIL_LIMIT": (
                self.scan_catalog_error_detail_limit
            ),
        }
        for environment_variable_name, setting_value in positive_scan_settings.items():
            if not math.isfinite(setting_value) or setting_value <= 0:
                raise ValueError(
                    f"{environment_variable_name} must be greater than zero"
                )
        if self.scan_check_file:
            validate_check_file(self.scan_check_file)
        validate_scan_directories(
            self.scan_mount_path,
            self.scan_paths_within_mount,
            check_filesystem=not self.scan_check_file,
        )

    def as_public_dict(self) -> dict[str, object]:
        """Serialize settings for the public browser configuration endpoint.

        Returns:
            Browser configuration containing application identity strings,
            the browser-facing catalog and WMS URLs, user-facing scan paths,
            basemap URL and attribution strings, and numeric initial-view
            latitude, longitude, and zoom values. Configured optional basemaps
            include a tile URL with a browser-visible key, attribution, and
            native zoom limits. The satellite (basemap.maptiler) and street map
            (basemap.maptilerStreets) use the same MapTiler key as the optional
            placeSearch configuration for forward geocoding.
        """
        basemap: dict[str, object] = {
            "url": self.basemap_url,
            "attribution": self.basemap_attribution,
        }
        if self.carto_basemap_api_key:
            basemap["carto"] = {
                "url": (
                    "https://basemaps.cartocdn.com/rastertiles/light_all/"
                    "{z}/{x}/{y}.png?key=" + quote(self.carto_basemap_api_key, safe="")
                ),
                "attribution": (
                    '&copy; <a href="https://www.openstreetmap.org/copyright">'
                    "OpenStreetMap contributors</a> &copy; "
                    '<a href="https://carto.com/attributions">CARTO</a>'
                ),
                "maxNativeZoom": 20,
            }
        if self.maptiler_api_key:
            maptiler_key = quote(self.maptiler_api_key, safe="")
            maptiler_attribution = (
                '<a href="https://www.maptiler.com/">'
                '<img src="https://api.maptiler.com/resources/logo.svg" '
                'alt="MapTiler logo" width="88" height="22" '
                'class="eolab-maptiler-logo"></a> '
                '&copy; <a href="https://www.maptiler.com/copyright/">MapTiler</a> '
                '&copy; <a href="https://www.openstreetmap.org/copyright">'
                "OpenStreetMap contributors</a>"
            )
            basemap["maptiler"] = {
                "url": (
                    "https://api.maptiler.com/tiles/satellite-v2/"
                    "{z}/{x}/{y}.jpg?key=" + maptiler_key
                ),
                "attribution": maptiler_attribution,
                "maxNativeZoom": 22,
            }
            basemap["maptilerStreets"] = {
                "url": (
                    "https://api.maptiler.com/maps/streets-v4/256/"
                    "{z}/{x}/{y}.png?key=" + maptiler_key
                ),
                "attribution": maptiler_attribution,
                "maxNativeZoom": 22,
            }
        configuration: dict[str, object] = {
            "appTitle": self.app_title,
            "appSubtitle": self.app_subtitle,
            "appVersion": self.app_version,
            "catalogUrl": self.catalog_url,
            "wmsUrl": self.wms_url,
            "scanDisplayPathPrefix": self.scan_display_path_prefix,
            "scanDisplayPaths": list(self.scan_display_paths()),
            "basemap": basemap,
            "initialView": {
                "latitude": self.initial_latitude,
                "longitude": self.initial_longitude,
                "zoom": self.initial_zoom,
            },
        }
        if self.maptiler_api_key:
            configuration["placeSearch"] = {"apiKey": self.maptiler_api_key}
        return configuration

    def scan_display_paths(self) -> tuple[str, ...]:
        """Build user-facing locations for the configured scan directories.

        Returns:
            Display prefix joined to each mount-relative scan directory using
            the path separator implied by the configured display prefix. A
            root scan path is represented by the display prefix alone.
        """
        separator = "\\" if "\\" in self.scan_display_path_prefix else "/"
        display_paths: list[str] = []
        for relative_path in self.scan_paths_within_mount:
            relative_path_text = relative_path.as_posix()
            if relative_path_text == ".":
                display_paths.append(self.scan_display_path_prefix)
                continue
            normalized_relative_path = relative_path_text.replace("/", separator)
            joiner = (
                ""
                if self.scan_display_path_prefix.endswith(("/", "\\"))
                else separator
            )
            display_paths.append(
                f"{self.scan_display_path_prefix}{joiner}"
                f"{normalized_relative_path}"
            )
        return tuple(display_paths)


def load_settings(
    version_file_path: Path = APPLICATION_VERSION_PATH,
) -> Settings:
    """Load application settings from the environment and baked version file.

    Args:
        version_file_path: File containing the Git-derived application version.

    Returns:
        Validated settings with surrounding whitespace removed from text,
        map values parsed as floating-point numbers, and the application
        version read from the baked version file.

    Raises:
        FileNotFoundError: If the baked version file does not exist.
        KeyError: If a required environment variable is missing.
        ValueError: If a setting violates its type or range contract.
    """
    scan_paths = scan_directories_from_environment()

    raw_upload_max_bytes = os.environ.get("VECTOR_UPLOAD_MAX_BYTES", "").strip()
    try:
        upload_owner_max_files = int(
            os.environ.get(
                "UPLOAD_OWNER_MAX_FILES", str(Settings.upload_owner_max_files)
            )
        )
    except ValueError as error:
        raise ValueError("UPLOAD_OWNER_MAX_FILES must be a positive integer") from error

    return Settings(
        saved_map_capacity=int(os.environ.get("SAVED_MAP_CAPACITY", "1000")),
        shared_layer_capacity=int(os.environ.get("SHARED_LAYER_CAPACITY", "10000")),
        shared_layer_creation_limit=int(
            os.environ.get("SHARED_LAYER_CREATION_LIMIT", "100")
        ),
        shared_layer_creation_window_seconds=int(
            os.environ.get("SHARED_LAYER_CREATION_WINDOW_SECONDS", "60")
        ),
        jobs_token=os.environ.get("JOBS_TOKEN", ""),
        jobs_scheduler_token=os.environ.get("JOBS_SCHEDULER_TOKEN", ""),
        jobs_max_timeout_seconds=float(
            os.environ.get("JOBS_MAX_TIMEOUT_SECONDS", "300")
        ),
        admin_password=os.environ.get("ADMIN_PASSWORD", ""),
        openai_api_key=os.environ.get("EOLAB_OPENAI_API_KEY", "").strip(),
        openai_model=os.environ.get("EOLAB_OPENAI_MODEL", "").strip(),
        ask_context_tokens=int(
            os.environ.get("EOLAB_ASK_CONTEXT_TOKENS", Settings.ask_context_tokens)
        ),
        ask_calls_per_question=int(
            os.environ.get(
                "EOLAB_ASK_CALLS_PER_QUESTION", Settings.ask_calls_per_question
            )
        ),
        ask_daily_calls=int(
            os.environ.get("EOLAB_ASK_DAILY_CALLS", Settings.ask_daily_calls)
        ),
        ask_key_calls_per_minute=int(
            os.environ.get(
                "EOLAB_ASK_KEY_CALLS_PER_MINUTE", Settings.ask_key_calls_per_minute
            )
        ),
        ask_key_daily_calls=int(
            os.environ.get("EOLAB_ASK_KEY_DAILY_CALLS", Settings.ask_key_daily_calls)
        ),
        app_title=os.environ["APP_TITLE"].strip(),
        app_subtitle=os.environ.get("APP_SUBTITLE", "").strip(),
        app_version=version_file_path.read_text(encoding="utf-8").strip(),
        catalog_url=os.environ["CATALOG_URL"].strip(),
        catalog_internal_url=os.environ["CATALOG_INTERNAL_URL"].strip(),
        wms_url=os.environ["WMS_URL"].strip(),
        geoserver_internal_url=os.environ["GEOSERVER_INTERNAL_URL"].strip(),
        geoserver_metrics_internal_url=os.environ[
            "GEOSERVER_METRICS_INTERNAL_URL"
        ].strip(),
        geoserver_wms_render_count=int(os.environ["GEOSERVER_WMS_RENDER_COUNT"]),
        composite_tile_cache_bytes=int(
            os.environ["COMPOSITE_TILE_CACHE_BYTES"]
        ),
        raster_statistics_cache_entries=int(
            os.environ["RASTER_STATISTICS_CACHE_ENTRIES"]
        ),
        raster_statistics_queue_capacity=int(
            os.environ.get("RASTER_STATISTICS_QUEUE_CAPACITY", "32")
        ),
        map_render_queue_capacity=int(
            os.environ.get("MAP_RENDER_QUEUE_CAPACITY", "64")
        ),
        map_render_queue_wait_seconds=float(
            os.environ.get("MAP_RENDER_QUEUE_WAIT_SECONDS", "60")
        ),
        raster_statistics_queue_wait_seconds=float(
            os.environ.get("RASTER_STATISTICS_QUEUE_WAIT_SECONDS", "30")
        ),
        raster_statistics_max_waiters=int(
            os.environ.get("RASTER_STATISTICS_MAX_WAITERS", "256")
        ),
        geoserver_admin_user=os.environ["GEOSERVER_ADMIN_USER"].strip(),
        geoserver_admin_password=os.environ["GEOSERVER_ADMIN_PASSWORD"],
        scan_mount_path=Path(os.environ["SCAN_MOUNT_PATH"]),
        scan_paths_within_mount=scan_paths,
        local_data_path=local_data_from_environment(),
        scan_check_file=os.environ.get("SCAN_CHECK_FILE", ""),
        scan_display_path_prefix=os.environ["SCAN_DISPLAY_PATH_PREFIX"].strip(),
        scan_writer_count=int(os.environ["SCAN_WRITER_COUNT"]),
        scan_batch_size=int(os.environ["SCAN_BATCH_SIZE"]),
        scan_error_detail_limit=int(os.environ["SCAN_ERROR_DETAIL_LIMIT"]),
        scan_reconciliation_page_size=int(
            os.environ["SCAN_RECONCILIATION_PAGE_SIZE"]
        ),
        scan_reconciliation_concurrency=int(
            os.environ["SCAN_RECONCILIATION_CONCURRENCY"]
        ),
        scan_reconciliation_spool_memory_bytes=int(
            os.environ["SCAN_RECONCILIATION_SPOOL_MEMORY_BYTES"]
        ),
        scan_catalog_write_timeout_seconds=float(
            os.environ["SCAN_CATALOG_WRITE_TIMEOUT_SECONDS"]
        ),
        scan_catalog_error_detail_limit=int(
            os.environ["SCAN_CATALOG_ERROR_DETAIL_LIMIT"]
        ),
        basemap_url=os.environ["BASEMAP_URL"].strip(),
        basemap_attribution=os.environ["BASEMAP_ATTRIBUTION"].strip(),
        carto_basemap_api_key=os.environ.get("CARTO_BASEMAP_API_KEY", "").strip(),
        maptiler_api_key=os.environ.get("MAPTILER_API_KEY", "").strip(),
        initial_latitude=float(os.environ["INITIAL_LATITUDE"]),
        initial_longitude=float(os.environ["INITIAL_LONGITUDE"]),
        initial_zoom=float(os.environ["INITIAL_ZOOM"]),
        processing_data_path=Path(os.environ.get("PROCESSING_DATA_PATH", str(Path("/processing-data").absolute()))),
        vector_upload_data_path=Path(
            os.environ.get(
                "VECTOR_UPLOAD_DATA_PATH", str(Path("/vector-uploads").absolute())
            )
        ),
        vector_upload_max_bytes=(
            int(raw_upload_max_bytes) if raw_upload_max_bytes else None
        ),
        upload_max_bytes=int(os.environ.get("UPLOAD_MAX_BYTES", str(100 * 1024**2))),
        upload_owner_max_files=upload_owner_max_files,
        upload_owner_max_bytes=int(os.environ.get("UPLOAD_OWNER_MAX_BYTES", str(500 * 1024**2))),
        upload_global_max_bytes=int(os.environ.get("UPLOAD_GLOBAL_MAX_BYTES", str(10 * 1024**3))),
        raster_upload_max_decoded_bytes=int(
            os.environ.get("RASTER_UPLOAD_MAX_DECODED_BYTES", str(256 * 1024**2))
        ),
        raster_upload_max_block_bytes=int(
            os.environ.get("RASTER_UPLOAD_MAX_BLOCK_BYTES", str(16 * 1024**2))
        ),
    )

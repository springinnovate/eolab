"""Test the EOLab application and its runtime settings contract."""

import asyncio
import base64
import json
from pathlib import Path
from time import monotonic, sleep
from typing import Any
from unittest.mock import AsyncMock

import httpx2
import fiona
import numpy
import pytest
import rasterio
from fastapi.testclient import TestClient
from rasterio.transform import from_origin

from eolab_app.catalog import reconciliation
from eolab_app.main import create_app
import eolab_app.main as application_module
from eolab_app.settings import load_settings
from raster_source_support import local_request_slots
from tests.catalog_support import RecordingCatalogDatabase, RecordingCatalogWriter
from tests.app_support import (
    GeoServerPublicationMock,
    TEST_GEOTIFF_ITEM_ID,
    mounted_geotiff_item as _mounted_geotiff_item,
    write_geotiff as _write_geotiff,
)


def test_named_map_routes_serve_viewer_and_root_assets(
    configured_environment: None,
    version_file_path: Path,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Serve direct named URLs without interpreting the name as a file path.

    Args:
        configured_environment: Required application configuration.
        version_file_path: Baked application version fixture.
        tmp_path: Temporary application static directory.
        monkeypatch: Redirect only the static directory used by the factory.
    """
    static = tmp_path / "static"
    (static / "assets").mkdir(parents=True)
    (static / "index.html").write_text('<script src="/assets/app.js"></script>')
    (static / "assets" / "app.js").write_text("// application")
    monkeypatch.setattr(application_module, "__file__", str(tmp_path / "main.py"))
    client = TestClient(create_app(version_file_path))
    for path in ("/maps/amazon", "/maps/missing", "/maps/", "/maps/invalid/name"):
        response = client.get(path)
        assert response.status_code == 200
        assert "/assets/app.js" in response.text
        assert response.headers["cache-control"] == "no-cache"
    assert client.get("/assets/app.js").text == "// application"
    assert client.get("/healthz").json()["status"] == "ok"


def test_healthz(
    configured_environment: None,
    version_file_path: Path,
) -> None:
    """Report liveness using the baked Git-derived application version."""
    response = TestClient(create_app(version_file_path)).get("/healthz")

    assert response.status_code == 200
    assert response.json() == {
        "status": "ok",
        "service": "eolab",
        "version": "0.9.0-2-gabcdef0",
    }


def test_configuration_endpoint_reads_environment(
    configured_environment: None,
    monkeypatch: pytest.MonkeyPatch,
    version_file_path: Path,
) -> None:
    """Check Ask defaults and overrides while keeping server settings private.

    Args:
        configured_environment: Complete baseline environment fixture.
        monkeypatch: Isolates deployment settings for this test.
        version_file_path: Version file for the test application.
    """
    monkeypatch.delenv("EOLAB_ASK_CONTEXT_TOKENS", raising=False)
    monkeypatch.delenv("EOLAB_ASK_CALLS_PER_QUESTION", raising=False)
    monkeypatch.delenv("EOLAB_ASK_DAILY_CALLS", raising=False)
    monkeypatch.delenv("EOLAB_ASK_KEY_CALLS_PER_MINUTE", raising=False)
    monkeypatch.delenv("EOLAB_ASK_KEY_DAILY_CALLS", raising=False)
    defaults = load_settings(version_file_path)
    assert defaults.ask_context_tokens == 65_536
    assert defaults.ask_calls_per_question == 25
    assert defaults.ask_daily_calls == 10_000
    assert defaults.ask_key_calls_per_minute == 16
    assert defaults.ask_key_daily_calls == 32

    monkeypatch.setenv("APP_TITLE", "WWF EOLab")
    monkeypatch.setenv("CATALOG_URL", "https://catalog.example.test")
    monkeypatch.setenv("EOLAB_OPENAI_API_KEY", "test-only-provider-credential")
    monkeypatch.setenv("EOLAB_OPENAI_MODEL", "test-model")
    monkeypatch.setenv("EOLAB_ASK_CONTEXT_TOKENS", "48000")
    monkeypatch.setenv("EOLAB_ASK_CALLS_PER_QUESTION", "301")
    monkeypatch.setenv("EOLAB_ASK_DAILY_CALLS", "12")
    monkeypatch.setenv("EOLAB_ASK_KEY_CALLS_PER_MINUTE", "3")
    monkeypatch.setenv("EOLAB_ASK_KEY_DAILY_CALLS", "9")

    client = TestClient(create_app(version_file_path))
    response = client.get("/api/config")

    assert response.status_code == 200
    assert response.json() == {
        "appTitle": "WWF EOLab",
        "appSubtitle": "Explore, visualize, and analyze Earth observation data",
        "appVersion": "0.9.0-2-gabcdef0",
        "catalogUrl": "https://catalog.example.test",
        "wmsUrl": "/geoserver/eolab/wms",
        "scanDisplayPathPrefix": "bigboi -- Z:\\bigbucket",
        "scanDisplayPaths": ["bigboi -- Z:\\bigbucket"],
        "basemap": {
            "url": "https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png",
            "attribution": "&copy; OpenStreetMap contributors",
        },
        "initialView": {
            "latitude": 20,
            "longitude": 0,
            "zoom": 2,
        },
    }
    settings = load_settings(version_file_path)
    assert (
        settings.raster_statistics_cache_entries,
        settings.composite_tile_cache_bytes,
    ) == (32, 134217728)
    assert "valid-admin-password" not in repr(settings)
    assert settings.ask_context_tokens == 48000
    assert settings.ask_calls_per_question == 301
    assert settings.ask_daily_calls == 12
    assert settings.ask_key_calls_per_minute == 3
    assert settings.ask_key_daily_calls == 9
    assert "test-only-provider-credential" not in repr(settings)
    assert client.get("/api/ask/status").json() == {"enabled": True, "authorized": False}
    assert "http://geoserver:8080" not in response.text
    assert "http://geoserver:9404" not in response.text


def test_public_scan_paths_use_the_user_facing_prefix(
    configured_environment: None,
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    version_file_path: Path,
) -> None:
    """Expose configured scan directories without leaking the container mount.

    Args:
        configured_environment: Complete baseline environment fixture.
        monkeypatch: Pytest environment mutation fixture.
        tmp_path: Isolated mounted-directory fixture root.
        version_file_path: File containing the test application version.
    """
    scan_mount = tmp_path / "scan-source"
    (scan_mount / "incoming").mkdir(parents=True)
    (scan_mount / "archive" / "2025").mkdir(parents=True)
    monkeypatch.setenv("SCAN_MOUNT_PATH", str(scan_mount))
    monkeypatch.setenv(
        "SCAN_PATHS_WITHIN_MOUNT",
        '["incoming", "archive/2025"]',
    )

    settings = load_settings(version_file_path)

    assert settings.scan_display_paths() == (
        "bigboi -- Z:\\bigbucket\\incoming",
        "bigboi -- Z:\\bigbucket\\archive\\2025",
    )
    assert settings.as_public_dict()["scanDisplayPaths"] == [
        "bigboi -- Z:\\bigbucket\\incoming",
        "bigboi -- Z:\\bigbucket\\archive\\2025",
    ]
    assert str(scan_mount) not in str(settings.as_public_dict())


@pytest.mark.parametrize(
    "outage",
    [
        "empty",
        "missing-folder",
        "directory",
        "linked-file",
        "linked-parent",
        "escaped-folder",
        "unreadable",
        "discovery",
        "lost-during-check",
        "lost-during-indexing",
    ],
)
def test_protected_scan_preserves_catalog_until_source_recovers(
    configured_environment: None,
    local_request_slots: None,
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    version_file_path: Path,
    outage: str,
) -> None:
    """Keep the last Item across a failed scan and remove it after a healthy retry.

    Args:
        configured_environment: Baseline deployment settings.
        local_request_slots: Local scheduler for the real scan pipeline.
        monkeypatch: Configure a protected mount and in-memory Catalog.
        tmp_path: Disposable share and application storage.
        version_file_path: Version used by the application factory.
        outage: Failure at startup, discovery, indexing or removal verification.
    """
    root = tmp_path / "share"
    root.mkdir()
    folder = root / "rasters"
    # A dedicated, empty marker and an existing binary file use the same setting.
    if outage == "empty":
        relative_file, contents = ".eolab-check", b""
    else:
        relative_file, contents = "Reference data/baseline.bin", b"\xff\x00\x80"
    check_file = root / relative_file
    monkeypatch.setenv("SCAN_MOUNT_PATH", str(root))
    monkeypatch.setenv("SCAN_CHECK_FILE", relative_file)
    monkeypatch.setenv("SCAN_PATHS_WITHIN_MOUNT", '["rasters"]')
    if outage == "escaped-folder":
        outside = tmp_path / "outside"
        outside.mkdir()
        folder.symlink_to(outside, target_is_directory=True)
    elif outage != "missing-folder":
        folder.mkdir()
    if outage == "linked-parent":
        outside = tmp_path / "other share"
        outside.mkdir()
        check_file.parent.symlink_to(outside, target_is_directory=True)
    else:
        check_file.parent.mkdir(exist_ok=True)
    if outage == "directory":
        check_file.mkdir()
    elif outage == "linked-file":
        other = tmp_path / "elsewhere"
        other.write_bytes(contents)
        check_file.symlink_to(other)
    elif outage != "empty":
        check_file.write_bytes(contents)
    writer = RecordingCatalogWriter()
    database = RecordingCatalogDatabase(writer)
    key = ("eolab-mounted-geotiffs", "geotiff-old")
    writer.write_session.items[key] = {
        "type": "Feature",
        "collection": key[0],
        "id": key[1],
        "properties": {"title": "Annual rainfall"},
        "assets": {"data": {"href": (folder / "old.tif").as_uri()}},
    }
    monkeypatch.setattr(application_module, "PgStacCatalogDatabase", lambda: database)
    monkeypatch.setattr(application_module, "StacApiWriter", lambda *a, **kw: writer)

    def scan(client: TestClient) -> dict[str, Any]:
        """Run one scan to completion.

        Args:
            client: Application kept alive for both scans.

        Returns:
            Terminal public scan status.
        """
        assert client.post("/api/scans").status_code == 202
        deadline = monotonic() + 5
        while True:
            status = client.get("/api/scans/current").json()
            if status["state"] in {"failed", "completed"}:
                return status
            assert monotonic() < deadline, status
            sleep(0.01)

    catalog = httpx2.MockTransport(
        lambda _: httpx2.Response(
            200,
            json={
                "type": "FeatureCollection",
                "features": list(writer.write_session.items.values()),
            },
        )
    )
    with TestClient(create_app(version_file_path, catalog_transport=catalog)) as client:
        assert client.get("/healthz").status_code == 200
        assert relative_file not in client.get("/api/config").text
        with monkeypatch.context() as failure:
            if outage == "unreadable":
                original_open = Path.open

                def deny_read(path: Path, *args: Any, **kwargs: Any) -> Any:
                    """Deny the check file while keeping other files readable.

                    Args:
                        path: File being opened.
                        *args: Positional open options.
                        **kwargs: Named open options.

                    Returns:
                        The original stream for unrelated paths.

                    Raises:
                        PermissionError: If the existing file cannot be opened.
                    """
                    if path == check_file:
                        raise PermissionError(str(path))
                    return original_open(path, *args, **kwargs)

                failure.setattr(Path, "open", deny_read)
            elif outage == "lost-during-indexing":

                def disconnect_before_reading(root: Path) -> bool:
                    """Simulate losing the mount as the metadata reader starts.

                    Args:
                        root: Mounted tree checked for folder access rules.

                    Returns:
                        Whether a restricted subtree was found.
                    """
                    check_file.unlink()
                    return False

                failure.setattr(
                    "eolab_app.catalog.metadata.has_restricted_tree",
                    disconnect_before_reading,
                )
            elif outage == "lost-during-check":
                check = reconciliation.catalog_item_is_missing

                def disconnect(*args: Any) -> bool:
                    """Disconnect the NAS just after checking the last file.

                    Args:
                        *args: Arguments supplied by the real reconciler.

                    Returns:
                        The actual missing-file decision.
                    """
                    missing = check(*args)
                    check_file.unlink()
                    return missing

                failure.setattr(reconciliation, "catalog_item_is_missing", disconnect)
            elif outage == "discovery":
                failure.setattr(
                    "eolab_app.catalog.discovery.FilesystemDatasetDiscovery.discover",
                    lambda *_: ([], [{"path": "rasters", "error": "Access denied"}]),
                )
            status = scan(client)
        assert key in writer.write_session.items, status
        assert database.deleted_batches == []
        assert status["state"] == "failed"
        assert relative_file not in str(status)
        assert str(root) not in str(status)
        results = client.get(f"/stac/collections/{key[0]}/items")
        assert results.status_code == 200
        assert results.json()["features"][0]["properties"]["title"] == "Annual rainfall"
        if outage == "linked-file":
            check_file.unlink()
        if outage == "directory":
            check_file.rmdir()
        if outage == "linked-parent":
            check_file.parent.unlink()
            check_file.parent.mkdir()
        if outage == "escaped-folder":
            folder.unlink()
        check_file.write_bytes(contents)
        folder.mkdir(exist_ok=True)
        recovered = scan(client)
        assert recovered["state"] == "completed", recovered
        assert recovered["reconciliation"]["removed"] == 1
        assert key not in writer.write_session.items
        assert check_file.read_bytes() == contents


def test_load_settings_reads_scan_operational_limits(
    configured_environment: None,
    monkeypatch: pytest.MonkeyPatch,
    version_file_path: Path,
) -> None:
    """Load deployer-controlled scan bounds without exposing them publicly."""
    configured_limits = {
        "SCAN_ERROR_DETAIL_LIMIT": "17",
        "SCAN_RECONCILIATION_PAGE_SIZE": "211",
        "SCAN_RECONCILIATION_CONCURRENCY": "3",
        "SCAN_RECONCILIATION_SPOOL_MEMORY_BYTES": "4096",
        "SCAN_CATALOG_WRITE_TIMEOUT_SECONDS": "45.5",
        "SCAN_CATALOG_ERROR_DETAIL_LIMIT": "73",
    }
    for environment_variable_name, value in configured_limits.items():
        monkeypatch.setenv(environment_variable_name, value)

    settings = load_settings(version_file_path)

    assert settings.scan_error_detail_limit == 17
    assert settings.scan_reconciliation_page_size == 211
    assert settings.scan_reconciliation_concurrency == 3
    assert settings.scan_reconciliation_spool_memory_bytes == 4096
    assert settings.scan_catalog_write_timeout_seconds == 45.5
    assert settings.scan_catalog_error_detail_limit == 73
    assert not set(configured_limits).intersection(settings.as_public_dict())


def test_app_closes_every_http_pool_when_lifespan_exits_with_an_error(
    configured_environment: None,
    version_file_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Close HTTP and Processing database pools during abnormal shutdown.

    Args:
        configured_environment: Valid application settings.
        version_file_path: Runtime version fixture.
        monkeypatch: Observe database-pool lifecycle without requiring PostgreSQL.
    """
    from eolab_app.processing.job_store import PostgresJobStore

    database_lifecycle = []
    monkeypatch.setattr(
        PostgresJobStore, "open", lambda self: database_lifecycle.append("open")
    )
    monkeypatch.setattr(
        PostgresJobStore, "close", lambda self: database_lifecycle.append("close")
    )

    class ClosingTransport(httpx2.AsyncBaseTransport):
        def __init__(self) -> None:
            self.close_count = 0

        async def handle_async_request(
            self,
            request: httpx2.Request,
        ) -> httpx2.Response:
            raise AssertionError(f"Unexpected request: {request.url}")

        async def aclose(self) -> None:
            self.close_count += 1

    catalog_transport = ClosingTransport()
    geoserver_transport = ClosingTransport()
    diagnostics_transport = ClosingTransport()
    application = create_app(
        version_file_path,
        catalog_transport=catalog_transport,
        geoserver_transport=geoserver_transport,
        geoserver_diagnostics_transport=diagnostics_transport,
    )

    with pytest.raises(RuntimeError, match="lifespan failed"):
        with TestClient(application):
            raise RuntimeError("lifespan failed")

    assert catalog_transport.close_count == 1
    assert geoserver_transport.close_count == 2
    assert diagnostics_transport.close_count == 1
    assert database_lifecycle == ["open", "close"]


def test_scan_status_is_available_before_first_scan(
    configured_environment: None,
    monkeypatch: pytest.MonkeyPatch,
    version_file_path: Path,
) -> None:
    """Expose an idle scanner state for the browser on initial startup."""
    monkeypatch.setenv("SCAN_BATCH_SIZE", "250")
    monkeypatch.setenv("EOLAB_WORKER_COUNT", "3")
    response = TestClient(create_app(version_file_path)).get("/api/scans/current")

    assert response.status_code == 200
    assert response.json()["state"] == "not_started"
    assert response.json()["sourceDatasetsDiscovered"] == 0
    assert response.json()["workerCount"] == 3
    assert response.json()["writerCount"] == 4
    assert response.json()["batchSize"] == 250
    assert response.json()["reconciliation"] == {
        "state": "not_started",
        "checked": 0,
        "missing": 0,
        "removed": 0,
        "error": None,
    }
    assert response.json()["timing"] == {
        "elapsedSeconds": 0.0,
        "catalogInventorySeconds": 0.0,
        "discoverySeconds": 0.0,
        "metadataResultWaitSeconds": 0.0,
        "metadataWorkerSeconds": 0.0,
        "metadataProcessingSeconds": 0.0,
        "metadataIoWaitSeconds": 0.0,
        "catalogWriteSeconds": 0.0,
        "reconciliationSeconds": 0.0,
        "cacheInvalidationSeconds": 0.0,
    }


@pytest.mark.parametrize(
    "asset_media_type",
    (
        "image/tiff; application=geotiff",
        "image/tiff; application=geotiff; profile=cloud-optimized",
    ),
    ids=("geotiff", "cog"),
)
def test_catalog_geotiff_is_published_idempotently(
    configured_environment: None,
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    version_file_path: Path,
    asset_media_type: str,
) -> None:
    """Resolve STAC server-side and reuse one deterministic GeoServer layer.

    Args:
        configured_environment: Applied baseline application environment.
        monkeypatch: Environment mutation fixture for the scan mount.
        tmp_path: Temporary directory containing the controlled raster.
        version_file_path: Baked application-version fixture path.
        asset_media_type: GeoTIFF or COG Asset media type under test.

    Returns:
        None.
    """
    source_path = tmp_path / "nested" / "raster with spaces.tif"
    _write_geotiff(source_path)
    monkeypatch.setenv("SCAN_MOUNT_PATH", str(tmp_path))
    monkeypatch.setenv("SCAN_PATHS_WITHIN_MOUNT", '["."]')
    item = _mounted_geotiff_item(source_path.as_uri(), asset_media_type)
    item["bbox"] = [
        -180.000823370733,
        -90.0004116853666,
        180.000823370733,
        90.0004116853666,
    ]
    resource_name = TEST_GEOTIFF_ITEM_ID
    publication_mock = GeoServerPublicationMock(resource_name)

    def upstream_response(request: httpx2.Request) -> httpx2.Response:
        """Return the controlled catalog or GeoServer response.

        Args:
            request: Upstream request issued by the application.

        Returns:
            Catalog Item or stateful GeoServer publication response.

        Raises:
            AssertionError: If authorization or a mutation contract differs.
        """
        if request.url.host == "stac-api":
            assert request.url.path == (
                "/collections/eolab-mounted-geotiffs/items/"
                + TEST_GEOTIFF_ITEM_ID
            )
            assert "authorization" not in request.headers
            return httpx2.Response(200, json=item)

        expected_authorization = "Basic " + base64.b64encode(
            b"eolab:valid-admin-password"
        ).decode()
        assert request.headers["authorization"] == expected_authorization
        external_geotiff_path = (
            "/geoserver/rest/workspaces/eolab/coveragestores/"
            f"{resource_name}/external.geotiff"
        )
        layer_path = f"/geoserver/rest/workspaces/eolab/layers/{resource_name}"
        response = publication_mock(request)
        if request.url.path == external_geotiff_path:
            assert request.method == "PUT"
            assert request.headers["accept"] == "application/json"
            assert request.headers["content-type"] == "text/plain"
            assert request.url.params["configure"] == "first"
            assert request.url.params["coverageName"] == resource_name
            assert request.content.decode() == source_path.resolve().as_uri()
        if request.url.path == f"{layer_path}.xml":
            assert request.method == "PUT"
            assert request.headers["content-type"] == "application/xml"
            assert b"<name>dynamic-raster</name>" in request.content
            assert b"<workspace>eolab</workspace>" in request.content
        return response

    with TestClient(
        create_app(
            version_file_path,
            catalog_transport=httpx2.MockTransport(upstream_response),
            geoserver_transport=httpx2.MockTransport(upstream_response),
        )
    ) as client:
        first_response = client.post(
            "/api/rendering/layers",
            json={
                "collectionId": "eolab-mounted-geotiffs",
                "itemId": TEST_GEOTIFF_ITEM_ID,
            },
        )
        repeated_response = client.post(
            "/api/rendering/layers",
            json={
                "collectionId": "eolab-mounted-geotiffs",
                "itemId": TEST_GEOTIFF_ITEM_ID,
            },
        )

    expected_response = {
        "layerName": f"eolab:{resource_name}",
        "bbox": item["bbox"],
    }
    assert first_response.status_code == 200
    assert first_response.json() == expected_response
    assert repeated_response.json() == expected_response
    mutation_requests = [
        request
        for request in publication_mock.requests
        if request.method != "GET"
    ]
    assert [request.method for request in mutation_requests] == ["PUT"] * 5
    assert len({request.url.path for request in mutation_requests}) == 3


def test_raster_actions_reject_browser_paths_and_unsupported_items(
    configured_environment: None,
    version_file_path: Path,
) -> None:
    """Reject invalid public input before making any upstream request.

    Args:
        configured_environment: Default application settings for these requests.
        version_file_path: Version file used when creating the test application.
    """
    upstream_request = AsyncMock()
    client = TestClient(
        create_app(
            version_file_path,
            catalog_transport=httpx2.MockTransport(upstream_request),
            geoserver_transport=httpx2.MockTransport(upstream_request),
        )
    )
    cases = {
        "browser-path": {
            "collectionId": "eolab-mounted-geotiffs",
            "itemId": "geotiff-id",
            "href": "file:///etc/passwd",
        },
        "vector-layer": {
            "collectionId": "eolab-mounted-vectors",
            "itemId": "vector-id",
        },
        "collection-type": {"collectionId": 1, "itemId": "geotiff-id"},
        "unsafe-id": {
            "collectionId": "eolab-mounted-geotiffs",
            "itemId": "../geotiff?item#fragment",
        },
        "internal-names": {
            "collection_id": "eolab-mounted-geotiffs",
            "item_id": "geotiff-0123456789abcdef01234567",
        },
    }
    for case, body in cases.items():
        client.cookies.clear()
        response = client.post("/api/rendering/layers", json=body)
        assert response.status_code == 422, case
        upstream_request.assert_not_awaited()


@pytest.mark.parametrize(
    "asset_location",
    ("remote", "outside", "traversal"),
)
def test_raster_publication_rejects_assets_outside_the_scan_mount(
    configured_environment: None,
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    version_file_path: Path,
    asset_location: str,
) -> None:
    """Never let a catalog record expand GeoServer's filesystem boundary."""
    scan_mount_path = tmp_path / "scan-source"
    scan_mount_path.mkdir()
    outside_path = tmp_path / "outside.tif"
    outside_path.write_bytes(b"outside")
    monkeypatch.setenv("SCAN_MOUNT_PATH", str(scan_mount_path))
    monkeypatch.setenv("SCAN_PATHS_WITHIN_MOUNT", '["."]')
    asset_hrefs = {
        "remote": "https://example.test/raster.tif",
        "outside": outside_path.as_uri(),
        "traversal": f"{scan_mount_path.as_uri()}/../outside.tif",
    }
    item = _mounted_geotiff_item(asset_hrefs[asset_location])
    geoserver_requests = []

    def catalog_response(_: httpx2.Request) -> httpx2.Response:
        return httpx2.Response(200, json=item)

    def geoserver_response(request: httpx2.Request) -> httpx2.Response:
        geoserver_requests.append(request)
        return httpx2.Response(500)

    response = TestClient(
        create_app(
            version_file_path,
            catalog_transport=httpx2.MockTransport(catalog_response),
            geoserver_transport=httpx2.MockTransport(geoserver_response),
        )
    ).post(
        "/api/rendering/layers",
        json={
            "collectionId": "eolab-mounted-geotiffs",
            "itemId": TEST_GEOTIFF_ITEM_ID,
        },
    )

    assert response.status_code == 422
    assert geoserver_requests == []


def test_raster_publication_rejects_a_mismatched_catalog_item(
    configured_environment: None,
    version_file_path: Path,
) -> None:
    """Require the authoritative STAC response to match the requested Item."""
    item = _mounted_geotiff_item("file:///scan-source/raster.tif")
    item["id"] = "geotiff-abcdef0123456789abcdef01"
    geoserver_requests = []

    def catalog_response(_: httpx2.Request) -> httpx2.Response:
        return httpx2.Response(200, json=item)

    def geoserver_response(request: httpx2.Request) -> httpx2.Response:
        geoserver_requests.append(request)
        return httpx2.Response(500)

    response = TestClient(
        create_app(
            version_file_path,
            catalog_transport=httpx2.MockTransport(catalog_response),
            geoserver_transport=httpx2.MockTransport(geoserver_response),
        )
    ).post(
        "/api/rendering/layers",
        json={
            "collectionId": "eolab-mounted-geotiffs",
            "itemId": TEST_GEOTIFF_ITEM_ID,
        },
    )

    assert response.status_code == 502
    assert geoserver_requests == []


@pytest.mark.usefixtures("local_request_slots")
def test_pixel_probe_samples_catalog_raster_without_geoserver(
    configured_environment: None,
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    version_file_path: Path,
) -> None:
    """Read value, nodata, and bounds without a rendering dependency.

    Args:
        configured_environment: Applied baseline application environment.
        monkeypatch: Environment mutation fixture for the scan mount.
        tmp_path: Temporary directory containing the controlled raster.
        version_file_path: Baked application-version fixture path.

    Returns:
        None.
    """
    source_path = tmp_path / "raster.tif"
    with rasterio.open(
        source_path,
        "w",
        driver="GTiff",
        width=2,
        height=2,
        count=1,
        dtype="uint8",
        nodata=255,
        crs="EPSG:3857",
        transform=from_origin(-100_000, 100_000, 100_000, 100_000),
    ) as dataset:
        dataset.write(
            numpy.array([[12, 255], [34, 56]], dtype="uint8"),
            1,
        )
    monkeypatch.setenv("SCAN_MOUNT_PATH", str(tmp_path))
    monkeypatch.setenv("SCAN_PATHS_WITHIN_MOUNT", '["."]')
    item = _mounted_geotiff_item(source_path.as_uri())
    geoserver_requests: list[httpx2.Request] = []

    def catalog_response(request: httpx2.Request) -> httpx2.Response:
        """Return the controlled catalog Item.

        Args:
            request: Upstream request issued by the application.

        Returns:
            Authoritative scanner-owned Item.
        """
        assert request.url.host == "stac-api"
        return httpx2.Response(200, json=item)

    def geoserver_response(request: httpx2.Request) -> httpx2.Response:
        """Record any forbidden pixel dependency on GeoServer.

        Args:
            request: Unexpected GeoServer request.

        Returns:
            Controlled unavailable response.
        """
        geoserver_requests.append(request)
        return httpx2.Response(503)

    request_identity = {
        "collectionId": "eolab-mounted-geotiffs",
        "itemId": TEST_GEOTIFF_ITEM_ID,
    }
    with TestClient(
        create_app(
            version_file_path,
            catalog_transport=httpx2.MockTransport(catalog_response),
            geoserver_transport=httpx2.MockTransport(geoserver_response),
        )
    ) as client:
        value_response = client.post(
            "/api/raster-analysis/pixels",
            json={**request_identity, "longitude": -0.5, "latitude": 0.5},
        )
        nodata_response = client.post(
            "/api/raster-analysis/pixels",
            json={**request_identity, "longitude": 0.5, "latitude": 0.5},
        )
        outside_response = client.post(
            "/api/raster-analysis/pixels",
            json={**request_identity, "longitude": 10, "latitude": 10},
        )

    assert geoserver_requests == []
    assert value_response.status_code == 200
    assert value_response.json() == {
        "longitude": -0.5,
        "latitude": 0.5,
        "row": 0,
        "column": 0,
        "inBounds": True,
        "value": 12.0,
    }
    assert nodata_response.json() == {
        "longitude": 0.5,
        "latitude": 0.5,
        "row": 0,
        "column": 1,
        "inBounds": True,
        "value": None,
    }
    assert outside_response.json() == {
        "longitude": 10.0,
        "latitude": 10.0,
        "row": None,
        "column": None,
        "inBounds": False,
        "value": None,
    }


@pytest.mark.usefixtures("local_request_slots")
def test_raster_statistics_sample_a_projected_catalog_raster(
    configured_environment: None,
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    version_file_path: Path,
) -> None:
    """Analyze a prepared projected source without consulting GeoServer.

    Args:
        configured_environment: Applied baseline application environment.
        monkeypatch: Environment mutation fixture for the scan mount.
        tmp_path: Temporary directory containing the controlled raster.
        version_file_path: Baked application-version fixture path.

    Returns:
        None.
    """
    source_path = tmp_path / "projected.tif"
    aoi_path = tmp_path / "sampling-area.gpkg"
    with rasterio.open(
        source_path,
        "w",
        driver="GTiff",
        width=2,
        height=2,
        count=1,
        dtype="int16",
        crs="EPSG:3857",
        transform=from_origin(-100_000, 100_000, 100_000, 100_000),
    ) as dataset:
        dataset.write(
            numpy.array([[10, 20], [30, 40]], dtype="int16"),
            1,
        )
    with fiona.open(
        aoi_path,
        mode="w",
        driver="GPKG",
        layer="left-half",
        crs="EPSG:4326",
        schema={"geometry": "Polygon", "properties": {}},
    ) as dataset:
        dataset.write({
            "geometry": {
                "type": "Polygon",
                "coordinates": [[
                    (-2, -2),
                    (0, -2),
                    (0, 2),
                    (-2, 2),
                    (-2, -2),
                ]],
            },
            "properties": {},
        })
    monkeypatch.setenv("SCAN_MOUNT_PATH", str(tmp_path))
    monkeypatch.setenv("SCAN_PATHS_WITHIN_MOUNT", '["."]')
    item = _mounted_geotiff_item(source_path.as_uri())
    from eolab_app.catalog.geopackage import build_stac_items

    vector_item = build_stac_items(tmp_path, aoi_path)[0]
    geoserver_requests: list[httpx2.Request] = []

    def upstream_response(request: httpx2.Request) -> httpx2.Response:
        """Return the Item and fail any forbidden GeoServer dependency.

        Args:
            request: Upstream request issued by the application.

        Returns:
            Catalog Item or a controlled unavailable GeoServer response.
        """
        if request.url.host == "stac-api":
            return httpx2.Response(
                200,
                json=(
                    vector_item
                    if "/eolab-mounted-vectors/" in request.url.path
                    else item
                ),
            )
        geoserver_requests.append(request)
        return httpx2.Response(503)

    request_identity = {
        "collectionId": "eolab-mounted-geotiffs",
        "itemId": TEST_GEOTIFF_ITEM_ID,
    }
    def selected_area_jobs(request: httpx2.Request) -> httpx2.Response:
        """Return measurement metadata from the independent Jobs boundary.

        Args:
            request: Application-owned measurement lifecycle request.

        Returns:
            Completed metadata for the left-half polygon fixture.
        """
        job_id = "00000000-0000-0000-0000-000000000472"
        if request.method == "DELETE":
            return httpx2.Response(204)
        if request.url.path.endswith("/result"):
            return httpx2.Response(200, json={"jobId": job_id, "value": {
                "measurements": {"matched": 1, "total": 1},
                "error": None,
            }})
        return httpx2.Response(202, json={"jobId": job_id, "status": "succeeded"})

    with TestClient(
        create_app(
            version_file_path,
            catalog_transport=httpx2.MockTransport(upstream_response),
            geoserver_transport=httpx2.MockTransport(upstream_response),
            jobs_transport=httpx2.MockTransport(selected_area_jobs),
        )
    ) as client:
        response = client.post(
            "/api/raster-analysis/statistics",
            json=request_identity,
        )
        zoomed = client.post("/api/raster-analysis/statistics", json={
            **request_identity, "histogramRange": [20, 30],
        })
        filtered = client.post("/api/raster-analysis/statistics", json={
            **request_identity,
            "histogramFilter": {"direction": "below", "value": 20},
            "histogramRange": [10, 20],
        })
        selected_response = client.post(
            "/api/raster-analysis/statistics",
            json={
                **request_identity,
                "selectedBounds": {
                    "west": -2,
                    "south": -2,
                    "east": 0,
                    "north": 2,
                },
            },
        )
        outside_response = client.post(
            "/api/raster-analysis/statistics",
            json={
                **request_identity,
                "selectedBounds": {
                    "west": 10,
                    "south": 10,
                    "east": 11,
                    "north": 11,
                },
            },
        )
        selected = client.post(
            "/api/vector-sampling/areas",
            json={
                "collectionId": vector_item["collection"],
                "itemId": vector_item["id"],
                "filter": {"enabled": True, "match": "all", "rules": []},
            },
        )
        assert selected.status_code == 200, selected.text
        catalog_selection = selected.json()["selection"]
        aoi_response = client.post(
            "/api/raster-analysis/statistics",
            json={
                **request_identity,
                "catalogSelection": catalog_selection,
            },
        )
        aoi_path.unlink()
        removed_aoi_response = client.post(
            "/api/raster-analysis/statistics",
            json={
                **request_identity,
                "catalogSelection": catalog_selection,
            },
        )

    assert geoserver_requests == []
    assert response.status_code == 200
    response_document = response.json()
    assert response_document == {
        "band": 1,
        "scope": "wholeRaster",
        "selectedBounds": None,
        "sourceWidth": 2,
        "sourceHeight": 2,
        "sourcePixelCount": 4,
        "sampleWidth": 2,
        "sampleHeight": 2,
        "sampledPixelCount": 4,
        "validSampleCount": 4,
        "samplingMethod": "exactSourceWindow",
        "estimated": False,
        "sampleMinimum": 10.0,
        "sampleMaximum": 40.0,
        "sampleMean": 25.0,
        "sampleStandardDeviation": pytest.approx(125 ** 0.5),
        "percentiles": {"p05": 11.5, "p50": 25.0, "p95": 38.5},
        "histogram": response_document["histogram"],
        "suggestedRange": {
            "minimum": 11.5,
            "midpoint": 25.0,
            "maximum": 38.5,
        },
    }
    assert response_document["histogram"] == {
        "integerBinWidth": 1,
        "counts": [int(value in (10, 20, 30, 40)) for value in range(10, 41)],
        "edges": [value - 0.5 for value in range(10, 42)],
    }
    assert zoomed.status_code == 200, zoomed.text
    zoomed_document = zoomed.json()
    window = zoomed_document.pop("windowHistogram")
    assert window["edges"] == [value - 0.5 for value in range(20, 32)]
    assert window["counts"] == [1, *([0] * 9), 1]
    assert zoomed_document == response_document
    assert filtered.status_code == 200, filtered.text
    included = filtered.json()
    assert included["sampledPixelCount"] == 4
    assert included["validSampleCount"] == 3
    assert included["percentiles"] == {"p05": 21, "p50": 30, "p95": 39}
    assert included["histogram"]["integerBinWidth"] == 1
    assert included["windowHistogram"]["counts"] == [*([0] * 10), 1]

    assert selected_response.status_code == 200
    selected_document = selected_response.json()
    assert selected_document == {
        "band": 1,
        "scope": "selectedArea",
        "selectedBounds": {
            "west": -2.0,
            "south": -2.0,
            "east": 0.0,
            "north": 2.0,
        },
        "sourceWidth": 2,
        "sourceHeight": 2,
        "sourcePixelCount": 4,
        "sampleWidth": 2,
        "sampleHeight": 2,
        "sampledPixelCount": 4,
        "validSampleCount": 2,
        "samplingMethod": "exactSourceWindow",
        "estimated": False,
        "sampleMinimum": 10.0,
        "sampleMaximum": 30.0,
        "sampleMean": 20.0,
        "sampleStandardDeviation": 10.0,
        "percentiles": {"p05": 11.0, "p50": 20.0, "p95": 29.0},
        "histogram": selected_document["histogram"],
        "suggestedRange": {
            "minimum": 11.0,
            "midpoint": 20.0,
            "maximum": 29.0,
        },
    }
    assert sum(selected_document["histogram"]["counts"]) == 2

    assert aoi_response.status_code == 200
    aoi_document = aoi_response.json()
    assert aoi_document["scope"] == "catalogSelection"
    assert aoi_document["selectedBounds"] is None
    assert aoi_document["catalogSelection"] == catalog_selection
    assert aoi_document["sampleMinimum"] == 10.0
    assert aoi_document["sampleMaximum"] == 30.0
    assert sum(aoi_document["histogram"]["counts"]) == 2

    assert removed_aoi_response.status_code == 409
    assert "unavailable" in removed_aoi_response.json()["detail"]

    assert outside_response.status_code == 409
    assert outside_response.json() == {
        "detail": "The selected area does not overlap the raster"
    }


@pytest.mark.parametrize(
    ("service_method", "request_path", "request_document"),
    (
        (
            "get",
            "/api/raster-analysis/statistics",
            {
                "collectionId": "eolab-mounted-geotiffs",
                "itemId": TEST_GEOTIFF_ITEM_ID,
            },
        ),
        (
            "get_paired",
            "/api/raster-analysis/paired-statistics",
            {
                "xRaster": {
                    "collectionId": "eolab-mounted-geotiffs",
                    "itemId": TEST_GEOTIFF_ITEM_ID,
                },
                "yRaster": {
                    "collectionId": "eolab-mounted-geotiffs",
                    "itemId": "geotiff-abcdef0123456789abcdef01",
                },
            },
        ),
    ),
    ids=("single-raster", "paired-rasters"),
)
def test_raster_statistics_disconnect_cancels_the_service_waiter(
    configured_environment: None,
    monkeypatch: pytest.MonkeyPatch,
    version_file_path: Path,
    service_method: str,
    request_path: str,
    request_document: dict[str, object],
) -> None:
    """Discard queued statistics work when an aborted fetch disconnects.

    Args:
        configured_environment: Fixture configuring all application providers.
        monkeypatch: Fixture replacing the real bounded statistics service.
        version_file_path: Controlled application version file.
        service_method: Service method owned by the requested endpoint.
        request_path: Raster-analysis endpoint under test.
        request_document: Valid catalog-identity request document.

    Returns:
        None after asserting route-level cancellation behavior.
    """

    class BlockingStatisticsService:
        """Expose route cancellation through either statistics method.

        Attributes:
            started: Signal set when the expected service method begins.
            canceled: Signal set when request cancellation reaches the method.
        """

        def __init__(self) -> None:
            """Create route-observation and cancellation signals."""
            self.started = asyncio.Event()
            self.canceled = asyncio.Event()

        async def close(self) -> None:
            """Finish the route fixture after its request has observed cancellation."""

        async def invalidate_temporal_items(
            self, item_keys: tuple[tuple[str, str], ...]
        ) -> None:
            """Accept catalog refresh notifications without retaining cached results.

            Args:
                item_keys: Collection and Item IDs successfully written by the scan.

            Returns:
                None; this test double has no completed results to invalidate.
            """

        async def _block(self, method: str) -> None:
            """Block the expected route method until its task is canceled.

            Args:
                method: Name of the service method invoked by the route.

            Returns:
                None if the controlled request were allowed to finish.

            Raises:
                AssertionError: If the endpoint invokes the wrong service API.
                asyncio.CancelledError: When the browser disconnects.
            """
            assert method == service_method
            self.started.set()
            try:
                await asyncio.Event().wait()
            except asyncio.CancelledError:
                self.canceled.set()
                raise

        async def get(self, _request: object) -> None:
            """Block one ordinary-statistics request until cancellation.

            Args:
                _request: Validated ordinary-statistics request.

            Returns:
                None if the request were allowed to finish.

            Raises:
                asyncio.CancelledError: When the browser disconnects.
            """
            await self._block("get")

        async def get_paired(self, _request: object) -> None:
            """Block one paired-statistics request until cancellation.

            Args:
                _request: Validated paired-statistics request.

            Returns:
                None if the request were allowed to finish.

            Raises:
                asyncio.CancelledError: When the browser disconnects.
            """
            await self._block("get_paired")

    statistics_service = BlockingStatisticsService()
    monkeypatch.setattr(
        "eolab_app.main.RasterStatisticsService",
        lambda _registry, _read_slots, _cache_entries, **_kwargs: (statistics_service),
    )
    application = create_app(version_file_path)
    request_body = json.dumps(request_document).encode()
    scope = {
        "type": "http",
        "asgi": {"version": "3.0", "spec_version": "2.3"},
        "http_version": "1.1",
        "method": "POST",
        "scheme": "http",
        "path": request_path,
        "raw_path": request_path.encode(),
        "query_string": b"",
        "headers": [
            (b"host", b"testserver"),
            (b"content-type", b"application/json"),
            (b"content-length", str(len(request_body)).encode()),
        ],
        "client": ("127.0.0.1", 12345),
        "server": ("testserver", 80),
        "root_path": "",
        "state": {},
    }

    async def exercise_disconnect() -> list[dict[str, object]]:
        """Send an ASGI disconnect while statistics work is pending.

        Returns:
            ASGI response messages emitted after route cancellation.
        """
        request_messages: asyncio.Queue[dict[str, object]] = asyncio.Queue()
        await request_messages.put(
            {
                "type": "http.request",
                "body": request_body,
                "more_body": False,
            }
        )
        response_messages: list[dict[str, object]] = []

        async def receive() -> dict[str, object]:
            """Return the next controlled ASGI request message.

            Returns:
                Request body or disconnect message queued by this test.
            """
            return await request_messages.get()

        async def send(message: dict[str, object]) -> None:
            """Record one ASGI response message.

            Args:
                message: Response message emitted by the application.

            Returns:
                None after recording the response message.
            """
            response_messages.append(message)

        async with application.router.lifespan_context(application):
            request_task = asyncio.create_task(
                application(scope, receive, send)
            )
            await asyncio.wait_for(statistics_service.started.wait(), 1)
            await request_messages.put({"type": "http.disconnect"})
            await asyncio.wait_for(request_task, 1)
        return response_messages

    response_messages = asyncio.run(exercise_disconnect())

    assert statistics_service.canceled.is_set()
    assert next(
        message["status"]
        for message in response_messages
        if message["type"] == "http.response.start"
    ) == 499


def test_raster_statistics_require_the_catalog_identity_contract(
    configured_environment: None,
    version_file_path: Path,
) -> None:
    """Reject browser-supplied paths and invalid sampling controls.

    Args:
        configured_environment: Default application settings for these requests.
        version_file_path: Version file used when creating the test application.
    """
    client = TestClient(create_app(version_file_path))
    cases = {
        "browser-path": {
            "collectionId": "eolab-mounted-geotiffs",
            "itemId": TEST_GEOTIFF_ITEM_ID,
            "href": "file:///etc/passwd",
        },
        "reversed-longitudes": {
            "collectionId": "eolab-mounted-geotiffs",
            "itemId": TEST_GEOTIFF_ITEM_ID,
            "selectedBounds": {
                "west": 170,
                "south": -10,
                "east": -170,
                "north": 10,
            },
        },
        "zero-height": {
            "collectionId": "eolab-mounted-geotiffs",
            "itemId": TEST_GEOTIFF_ITEM_ID,
            "selectedBounds": {
                "west": -10,
                "south": 5,
                "east": 10,
                "north": 5,
            },
        },
        "custom-bins": {
            "collectionId": "eolab-mounted-geotiffs",
            "itemId": TEST_GEOTIFF_ITEM_ID,
            "histogramBins": 1_000_000,
        },
    }
    for case, body in cases.items():
        client.cookies.clear()
        response = client.post("/api/raster-analysis/statistics", json=body)
        assert response.status_code == 422, case


def test_statistics_reports_unavailable_catalog(
    configured_environment: None,
    version_file_path: Path,
) -> None:
    """Report the upstream failure for a valid raster identity.

    Args:
        configured_environment: Default application settings for the catalog client.
        version_file_path: Version file used when creating the test application.
    """
    response = TestClient(create_app(version_file_path)).post(
        "/api/raster-analysis/statistics",
        json={
            "collectionId": "eolab-mounted-geotiffs",
            "itemId": TEST_GEOTIFF_ITEM_ID,
        },
    )
    assert response.status_code == 502


def test_pixel_probe_rejects_input_outside_its_public_contract(
    configured_environment: None,
    version_file_path: Path,
) -> None:
    """Accept only mounted-raster identity and finite WGS 84 coordinates.

    Args:
        configured_environment: Default application settings for these requests.
        version_file_path: Version file used when creating the test application.
    """
    client = TestClient(create_app(version_file_path))
    cases = {
        "longitude": {
            "collectionId": "eolab-mounted-geotiffs",
            "itemId": TEST_GEOTIFF_ITEM_ID,
            "longitude": 181,
            "latitude": 0,
        },
        "latitude": {
            "collectionId": "eolab-mounted-geotiffs",
            "itemId": TEST_GEOTIFF_ITEM_ID,
            "longitude": 0,
            "latitude": -91,
        },
        "text-longitude": {
            "collectionId": "eolab-mounted-geotiffs",
            "itemId": TEST_GEOTIFF_ITEM_ID,
            "longitude": "0",
            "latitude": 0,
        },
        "browser-path": {
            "collectionId": "eolab-mounted-geotiffs",
            "itemId": TEST_GEOTIFF_ITEM_ID,
            "longitude": 0,
            "latitude": 0,
            "href": "file:///etc/passwd",
        },
        "vector-layer": {
            "collectionId": "eolab-mounted-vectors",
            "itemId": TEST_GEOTIFF_ITEM_ID,
            "longitude": 0,
            "latitude": 0,
        },
    }
    for case, body in cases.items():
        client.cookies.clear()
        response = client.post("/api/raster-analysis/pixels", json=body)
        assert response.status_code == 422, case


def test_load_settings_requires_complete_environment(
    configured_environment: None,
    monkeypatch: pytest.MonkeyPatch,
    version_file_path: Path,
) -> None:
    """Reject a deployment that omits a contracted environment variable."""
    monkeypatch.delenv("APP_TITLE")

    with pytest.raises(KeyError, match="APP_TITLE"):
        load_settings(version_file_path)


def test_load_settings_requires_version_file(
    configured_environment: None,
    tmp_path: Path,
) -> None:
    """Reject a deployment without its baked Git-derived version file."""
    with pytest.raises(FileNotFoundError):
        load_settings(tmp_path / "missing-version")


def test_load_settings_rejects_blank_version(
    configured_environment: None,
    tmp_path: Path,
) -> None:
    """Reject a deployment whose baked version file is blank."""
    blank_version_path = tmp_path / "version"
    blank_version_path.write_text("  \n", encoding="utf-8")

    with pytest.raises(ValueError, match="application version"):
        load_settings(blank_version_path)


@pytest.mark.parametrize(
    ("environment_variable_name", "invalid_value"),
    (
        ("INITIAL_ZOOM", "not-a-number"),
        ("SCAN_WRITER_COUNT", "1.5"),
        ("SCAN_BATCH_SIZE", "1.5"),
        ("SCAN_ERROR_DETAIL_LIMIT", "1.5"),
        ("SCAN_RECONCILIATION_PAGE_SIZE", "1.5"),
        ("SCAN_RECONCILIATION_CONCURRENCY", "1.5"),
        ("SCAN_RECONCILIATION_SPOOL_MEMORY_BYTES", "1.5"),
        ("SCAN_CATALOG_ERROR_DETAIL_LIMIT", "1.5"),
        ("GEOSERVER_WMS_RENDER_COUNT", "1.5"),
        ("COMPOSITE_TILE_CACHE_BYTES", "1.5"),
        ("MAP_RENDER_QUEUE_CAPACITY", "1.5"),
        ("MAP_RENDER_QUEUE_WAIT_SECONDS", "invalid"),
        ("RASTER_STATISTICS_CACHE_ENTRIES", "1.5"),
        ("RASTER_STATISTICS_QUEUE_CAPACITY", "1.5"),
        ("RASTER_STATISTICS_MAX_WAITERS", "1.5"),
        ("RASTER_STATISTICS_QUEUE_WAIT_SECONDS", "invalid"),
        ("EOLAB_ASK_DAILY_CALLS", "1.5"),
        ("EOLAB_ASK_CALLS_PER_QUESTION", "1.5"),
        ("EOLAB_ASK_CONTEXT_TOKENS", "1.5"),
        ("EOLAB_ASK_KEY_CALLS_PER_MINUTE", "1.5"),
        ("EOLAB_ASK_KEY_DAILY_CALLS", "1.5"),
    ),
)
def test_load_settings_rejects_malformed_number(
    configured_environment: None,
    monkeypatch: pytest.MonkeyPatch,
    environment_variable_name: str,
    invalid_value: str,
    version_file_path: Path,
) -> None:
    """Reject a numeric setting that cannot be parsed as a number."""
    monkeypatch.setenv(environment_variable_name, invalid_value)

    with pytest.raises(ValueError):
        load_settings(version_file_path)


def test_load_settings_requires_an_existing_absolute_scan_directory(
    configured_environment: None,
    monkeypatch: pytest.MonkeyPatch,
    version_file_path: Path,
) -> None:
    """Reject a missing or relative internal scan mount."""
    monkeypatch.setenv("SCAN_MOUNT_PATH", "relative/path")
    with pytest.raises(ValueError, match="absolute path"):
        load_settings(version_file_path)

    monkeypatch.setenv(
        "SCAN_MOUNT_PATH",
        str((Path.cwd() / "missing-scan-directory").resolve()),
    )
    with pytest.raises(ValueError, match="existing directory"):
        load_settings(version_file_path)


def test_load_settings_rejects_invalid_scan_path_lists(
    configured_environment: None,
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    version_file_path: Path,
) -> None:
    """Reject malformed, escaping, missing, duplicate, or overlapping paths."""
    (tmp_path / "first" / "nested").mkdir(parents=True)
    monkeypatch.setenv("SCAN_MOUNT_PATH", str(tmp_path))

    monkeypatch.setenv("SCAN_PATHS_WITHIN_MOUNT", "not JSON")
    with pytest.raises(ValueError):
        load_settings(version_file_path)

    invalid_path_lists = (
        ('"first"', "JSON array"),
        ("[]", "at least one"),
        (json.dumps([str(tmp_path / "first")]), "relative"),
        ('["../outside"]', "must not contain"),
        ('["missing"]', "existing directories"),
        ('["first", "first"]', "duplicated"),
        ('["first", "first/nested"]', "overlap"),
    )
    for scan_paths, expected_error in invalid_path_lists:
        monkeypatch.setenv("SCAN_PATHS_WITHIN_MOUNT", scan_paths)
        with pytest.raises(ValueError, match=expected_error):
            load_settings(version_file_path)


@pytest.mark.parametrize(
    ("environment_variable_name", "invalid_value"),
    (
        ("INITIAL_LATITUDE", "91"),
        ("INITIAL_LONGITUDE", "-181"),
        ("INITIAL_ZOOM", "23"),
        ("SCAN_WRITER_COUNT", "0"),
        ("SCAN_BATCH_SIZE", "0"),
        ("SCAN_ERROR_DETAIL_LIMIT", "0"),
        ("SCAN_RECONCILIATION_PAGE_SIZE", "0"),
        ("SCAN_RECONCILIATION_CONCURRENCY", "0"),
        ("SCAN_RECONCILIATION_SPOOL_MEMORY_BYTES", "0"),
        ("SCAN_CATALOG_WRITE_TIMEOUT_SECONDS", "0"),
        ("SCAN_CATALOG_WRITE_TIMEOUT_SECONDS", "nan"),
        ("SCAN_CATALOG_ERROR_DETAIL_LIMIT", "0"),
        ("GEOSERVER_WMS_RENDER_COUNT", "0"),
        ("COMPOSITE_TILE_CACHE_BYTES", "0"),
        ("MAP_RENDER_QUEUE_CAPACITY", "-1"),
        ("MAP_RENDER_QUEUE_WAIT_SECONDS", "0"),
        ("MAP_RENDER_QUEUE_WAIT_SECONDS", "61"),
        ("MAP_RENDER_QUEUE_WAIT_SECONDS", "nan"),
        ("MAP_RENDER_QUEUE_WAIT_SECONDS", "inf"),
        ("RASTER_STATISTICS_CACHE_ENTRIES", "0"),
        ("RASTER_STATISTICS_QUEUE_CAPACITY", "-1"),
        ("RASTER_STATISTICS_MAX_WAITERS", "0"),
        ("RASTER_STATISTICS_QUEUE_WAIT_SECONDS", "0"),
        ("RASTER_STATISTICS_QUEUE_WAIT_SECONDS", "nan"),
        ("RASTER_STATISTICS_QUEUE_WAIT_SECONDS", "inf"),
        ("EOLAB_ASK_DAILY_CALLS", "-1"),
        ("EOLAB_ASK_CALLS_PER_QUESTION", "0"),
        ("EOLAB_ASK_CONTEXT_TOKENS", "11999"),
        ("EOLAB_ASK_KEY_CALLS_PER_MINUTE", "0"),
        ("EOLAB_ASK_KEY_DAILY_CALLS", "0"),
    ),
)
def test_load_settings_rejects_out_of_range_number(
    configured_environment: None,
    monkeypatch: pytest.MonkeyPatch,
    environment_variable_name: str,
    invalid_value: str,
    version_file_path: Path,
) -> None:
    """Reject a numeric setting outside its documented range."""
    monkeypatch.setenv(environment_variable_name, invalid_value)

    with pytest.raises(ValueError, match=environment_variable_name):
        load_settings(version_file_path)


@pytest.mark.parametrize(
    "value",
    [
        "  ",
        ".",
        "dir/../../outside",
        "/outside",
        "C:/outside",
        "dir\\outside",
        "file\nname",
    ],
)
def test_invalid_scan_check_file_cannot_disable_protection(
    configured_environment: None,
    monkeypatch: pytest.MonkeyPatch,
    version_file_path: Path,
    value: str,
) -> None:
    """Reject malformed check paths without consulting the filesystem.

    Args:
        configured_environment: Valid baseline deployment.
        monkeypatch: Supply the malformed setting.
        version_file_path: Baked version fixture.
        value: Invalid file path supplied by the operator.
    """
    monkeypatch.setenv("SCAN_CHECK_FILE", value)
    with pytest.raises(ValueError, match="SCAN_CHECK_FILE"):
        load_settings(version_file_path)


def test_local_data_requires_check_file_and_separate_roots(
    configured_environment: None,
    monkeypatch: pytest.MonkeyPatch,
    version_file_path: Path,
    tmp_path: Path,
) -> None:
    """Reject overlap even when Compose gives the mounts distinct internal paths.

    Args:
        configured_environment: Valid NAS-only settings.
        monkeypatch: Supply the storage settings for each deployment.
        version_file_path: Baked application version.
        tmp_path: Isolated path prefix for the simulated storage roots.
    """
    assert load_settings(version_file_path).local_data_path is None
    mount = tmp_path / "nas"
    monkeypatch.setenv("SCAN_MOUNT_PATH", str(mount))
    monkeypatch.setenv("LOCAL_DATA_PATH", str(tmp_path / "mirror"))
    with pytest.raises(ValueError, match="SCAN_CHECK_FILE"):
        load_settings(version_file_path)
    monkeypatch.setenv("SCAN_CHECK_FILE", ".eolab-check")
    monkeypatch.setenv("SCAN_HOST_PATH", str(mount))
    for invalid in (mount, mount / "child", mount.parent, "relative", mount / ".." / "data"):
        monkeypatch.setenv("LOCAL_HOST_PATH", str(invalid))
        with pytest.raises(ValueError, match="separate absolute paths"):
            load_settings(version_file_path)


def test_local_data_worker_receives_only_validated_storage_settings(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """Pass the optional rate only to an enabled copy worker at startup.

    Args:
        monkeypatch: Replace only the long-running loop and deployment settings.
        tmp_path: Independent NAS and local paths, intentionally unavailable.
    """
    from eolab_app.local_data.worker import MirrorWorker

    workers: list[MirrorWorker] = []
    monkeypatch.setattr(MirrorWorker, "run", lambda worker: workers.append(worker))
    rate = "LOCAL_DATA_BANDWIDTH_MIB_PER_SEC"
    monkeypatch.setenv("LOCAL_DATA_PATH", "")
    monkeypatch.setenv(rate, "invalid")
    application_module.run_local_data_worker()
    assert not workers
    monkeypatch.delenv(rate)
    monkeypatch.setenv("SCAN_MOUNT_PATH", str(tmp_path / "nas"))
    monkeypatch.setenv("LOCAL_DATA_PATH", str(tmp_path / "mirror"))
    monkeypatch.setenv("SCAN_PATHS_WITHIN_MOUNT", '["rasters"]')
    monkeypatch.setenv("SCAN_CHECK_FILE", "../outside")
    with pytest.raises(ValueError, match="SCAN_CHECK_FILE"):
        application_module.run_local_data_worker()
    monkeypatch.setenv("SCAN_CHECK_FILE", ".eolab-check")
    application_module.run_local_data_worker()
    (worker,) = workers
    assert worker.store.mount == tmp_path / "nas"
    assert worker.store.root == tmp_path / "mirror"
    assert worker.directories == (Path("rasters"),)
    assert worker.check_file == ".eolab-check"
    assert worker.bandwidth_mib_per_sec is None

    for raw, expected in (("", None), ("1", 1), ("50", 50), ("2097151", 2_097_151)):
        workers.clear()
        monkeypatch.setenv(rate, raw)
        application_module.run_local_data_worker()
        (worker,) = workers
        assert worker.bandwidth_mib_per_sec == expected

    for invalid in ("0", "-1", "1.5", "5_0", "50M", "50 --delete", "2097152"):
        monkeypatch.setenv(rate, invalid)
        with pytest.raises(ValueError, match="EOLAB_LOCAL_DATA_BANDWIDTH_MIB_PER_SEC"):
            application_module.run_local_data_worker()

"""Exercise Catalog admission, real rsync and authorized reads with a disposable DB."""

import asyncio
import errno
import subprocess
from collections.abc import Iterator
from pathlib import Path
from time import monotonic, sleep
from typing import Any

import httpx2
import numpy
import psycopg
import pytest
import rasterio
from fastapi.testclient import TestClient
from psycopg.types.json import Jsonb
from rasterio.shutil import copy as copy_raster
from rasterio.transform import from_origin

import eolab_app.main as application
from eolab_app.catalog.asset_access import (
    CatalogAttachmentNotFound,
    resolve_catalog_attachment,
)
from eolab_app.catalog.geotiff import build_stac_item
from eolab_app.local_data.store import MirrorStore, catalog_version
from eolab_app.local_data.worker import MirrorWorker
from eolab_app.processing.job_store import PostgresJobStore
from eolab_app.raster.catalog_contract import COG_MEDIA_TYPE
from eolab_app.raster.local_data import LocalGeoTiff
from eolab_app.raster.sources import MountedRasterResolver
from raster_fixture_support import write_source
from raster_source_support import local_request_slots  # noqa: F401
from test_processing_jobs import store  # noqa: F401
from tests.app_support import mounted_geotiff_item
from tests.catalog_support import RecordingCatalogDatabase, RecordingCatalogWriter


@pytest.fixture
def mirror(
    store: PostgresJobStore,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    configured_environment: None,
) -> Iterator[tuple[MirrorWorker, psycopg.Connection, Path]]:
    """Use the guarded disposable database and two independent temporary mounts.

    Args:
        store: Processing fixture enforcing a disposable database name.
        tmp_path: Parent for the two storage directories.
        monkeypatch: Configure the application to use only the test database.
        configured_environment: Default application settings.

    Yields:
        Worker with the session lock, its PostgreSQL connection and a real TIFF.
    """
    for key, value in psycopg.conninfo.conninfo_to_dict(store.conninfo).items():
        if key in {"host", "port", "dbname", "user", "password"}:
            monkeypatch.setenv(
                "PG" + ("DATABASE" if key == "dbname" else key.upper()), value
            )
    mount, root = tmp_path / "nas", tmp_path / "mirror"
    mount.mkdir()
    root.mkdir()
    (mount / ".eolab-check").touch()
    source = write_source(
        mount / "annual rainfall.tif",
        numpy.array([[12, 34], [56, 78]], dtype="uint8"),
        transform=from_origin(-1, 1, 1, 1),
    )
    monkeypatch.setenv("SCAN_MOUNT_PATH", str(mount))
    monkeypatch.setenv("LOCAL_DATA_PATH", str(root))
    monkeypatch.setenv("SCAN_CHECK_FILE", ".eolab-check")
    worker = MirrorWorker(
        MirrorStore(mount, root, store.conninfo), (Path("."),), ".eolab-check"
    )
    with psycopg.connect(store.conninfo, autocommit=True) as db:
        db.execute("CREATE SCHEMA IF NOT EXISTS pgstac")
        db.execute(
            "CREATE TABLE pgstac.items (collection text, id text, content jsonb, PRIMARY KEY(collection, id))"
        )
        migration = Path("catalog/migrations/0012_local_data.sql").read_text()
        db.execute(migration)
        try:
            assert worker.start(db)
            yield worker, db, source
        finally:
            db.execute("DROP TABLE pgstac.items")
            db.execute("DROP SCHEMA eolab_local CASCADE")


def _commit(db: psycopg.Connection, item: dict[str, Any]) -> None:
    """Persist the projection read by the adapter after STAC publication.

    Args:
        db: Autocommit test connection.
        item: Private Catalog document to insert or replace.
    """
    db.execute(
        """INSERT INTO pgstac.items VALUES (%s, %s, %s)
           ON CONFLICT (collection, id) DO UPDATE SET content = excluded.content""",
        (item["collection"], item["id"], Jsonb(item)),
    )


def _admit(
    worker: MirrorWorker, db: psycopg.Connection, source: Path
) -> dict[str, Any]:
    """Send the successful scan batch notification after the Catalog commit.

    Args:
        worker: Copier owning the queue under test.
        db: Autocommit test connection.
        source: File to admit under the test Catalog identity.

    Returns:
        Stored Item with the current file identity.
    """
    item = mounted_geotiff_item(source.as_uri())
    _commit(db, item)
    asyncio.run(worker.store.items_written(((item["collection"], item["id"]),)))
    return item


def _scan(client: TestClient) -> dict[str, Any]:
    """Wait for the HTTP scan to stop writing Catalog batches.

    Args:
        client: Running application.

    Returns:
        Terminal scanner status.
    """
    assert client.post("/api/scans").status_code == 202
    deadline = monotonic() + 10
    while True:
        status = client.get("/api/scans/current").json()
        if status["state"] in {"completed", "failed"}:
            return status
        assert monotonic() < deadline, status
        sleep(0.01)


@pytest.mark.usefixtures("local_request_slots")
def test_scan_to_offline_pixel_and_admin_repair(
    mirror: tuple[MirrorWorker, psycopg.Connection, Path],
    version_file_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Copy an actual scan and analyze it with neither NAS nor GeoServer available.

    Args:
        mirror: Isolated transfer queue and mounted source.
        version_file_path: Application build identifier.
        monkeypatch: Connect the scanner and simulate the NAS outage.
    """
    worker, db, source = mirror
    store = worker.store
    writer = RecordingCatalogWriter()
    database = RecordingCatalogDatabase(writer)
    publish = writer.write_session.upsert_items

    async def persist(items: list[dict[str, Any]]) -> None:
        """Mirror a successful STAC transaction in the isolated Catalog table."""
        await publish(items)
        for item in items:
            _commit(db, item)

    def catalog(request: httpx2.Request) -> httpx2.Response:
        """Serve the scanner's published Item to the normal authorization path."""
        items = list(writer.write_session.items.values())
        if "/items/" in request.url.path:
            return httpx2.Response(200, json=items[0])
        return httpx2.Response(
            200, json={"type": "FeatureCollection", "features": items}
        )

    monkeypatch.setattr(writer.write_session, "upsert_items", persist)
    monkeypatch.setattr(application, "PgStacCatalogDatabase", lambda: database)
    monkeypatch.setattr(application, "StacApiWriter", lambda *args, **kwargs: writer)
    auth = ("admin", "private-test-password")
    monkeypatch.setenv("ADMIN_PASSWORD", auth[1])
    calls = []
    app = application.create_app(
        version_file_path,
        catalog_transport=httpx2.MockTransport(catalog),
        geoserver_transport=httpx2.MockTransport(
            lambda req: calls.append(req) or httpx2.Response(503)
        ),
    )
    url = "/api/admin/local-data"
    with TestClient(app) as client:
        assert client.get(url).status_code == 401
        assert client.post(url + "/resync", auth=auth).status_code == 403
        assert _scan(client)["state"] == "completed"
        progress = client.get(url, auth=auth)
        assert progress.json()["transfers"]["pending"]["files"] == 1
        assert progress.json()["disk_bytes"]["free"] > 0
        last_scan = progress.json()["last_healthy_scan"]
        assert last_scan and str(store.root) not in progress.text
        assert str(store.root) not in client.get("/api/config").text
        item = next(iter(writer.write_session.items.values()))
        resolver = MountedRasterResolver(store.mount, local_data_path=store.root)
        assert resolver.resolve(item) == source
        assert worker.run_once(db)
        local = resolver.resolve(item)
        assert local.is_relative_to(store.root)
        assert local.read_bytes() == source.read_bytes()
        store.mount.rename(store.mount.with_name("offline"))
        assert _scan(client)["state"] == "failed"
        assert client.get(url, auth=auth).json()["last_healthy_scan"] == last_scan
        original = Path.resolve

        def forbid_nas(path: Path, *args: Any, **kwargs: Any) -> Path:
            """Even a path resolution against the unavailable share is an error."""
            assert not path.is_relative_to(store.mount)
            return original(path, *args, **kwargs)

        with monkeypatch.context() as offline:
            offline.setattr(Path, "resolve", forbid_nas)
            response = client.post(
                "/api/raster-analysis/pixels",
                json={
                    "collectionId": item["collection"],
                    "itemId": item["id"],
                    "longitude": -0.5,
                    "latitude": 0.5,
                },
            )
            assert response.status_code == 200, response.text
            assert response.json()["value"] == 12
        assert not calls
        store.mount.with_name("offline").rename(store.mount)
        local.unlink()
        assert resolver.resolve(item) == source
        assert (
            client.post(
                url + "/resync", auth=auth, headers={"X-EOLab-Admin": "1"}
            ).status_code
            == 202
        )
        assert worker.run_once(db)
        assert resolver.resolve(item) == local
        assert len(writer.write_session.item_batches) == 1


@pytest.mark.parametrize(
    "failure", ["interrupted", "disk-full", "truncated", "offline"]
)
def test_transfer_failure_fallback_and_restart(
    mirror: tuple[MirrorWorker, psycopg.Connection, Path],
    monkeypatch: pytest.MonkeyPatch,
    failure: str,
) -> None:
    """Leave partial files invisible and recover through a fresh worker connection.

    Args:
        mirror: Isolated transfer queue and mounted source.
        monkeypatch: Interrupt the copy before publication.
        failure: Fault to inject during a transfer.
    """
    worker, db, source = mirror
    store = worker.store
    item = _admit(worker, db, source)
    _admit(worker, db, source)
    resolver = MountedRasterResolver(store.mount, local_data_path=store.root)
    marker = store.mount / worker.check_file
    original = source.read_bytes()

    def interrupt(command: list[str], *, check: bool) -> None:
        """Inspect fallback while rsync still owns an incomplete file."""
        assert failure != "offline"
        assert check and "--delete" not in command
        Path(command[-1]).write_bytes(b"part")
        assert resolver.resolve(item) == source
        if failure == "interrupted":
            raise subprocess.CalledProcessError(20, command)
        if failure == "disk-full":
            raise OSError(errno.ENOSPC, "private error")

    with monkeypatch.context() as broken:
        broken.setattr(subprocess, "run", interrupt)
        if failure == "offline":
            marker.unlink()
        worker.run_once(db)
    assert store.status()["transfers"] == {
        "failed": {"files": 1, "bytes": len(original)}
    }
    assert resolver.resolve(item) == source
    assert source.read_bytes() == original
    assert not list(store.root.rglob("*.part"))
    marker.touch()
    with psycopg.connect(store.conninfo, autocommit=True) as fresh:
        assert not worker.start(fresh)
        db.execute("UPDATE eolab_local.transfers SET state = 'copying'")
        db.execute("SELECT pg_advisory_unlock_all()")
        assert worker.start(fresh)
        assert worker.run_once(fresh)
        _admit(worker, fresh, source)
        assert not worker.run_once(fresh)
        local = resolver.resolve(item)
        assert local != source and local.read_bytes() == original
        local.write_bytes(b"short")
        assert resolver.resolve(item) == source


def test_superseded_transfer_and_private_download(
    mirror: tuple[MirrorWorker, psycopg.Connection, Path],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Discard a transfer superseded during copying and retain attachment policy.

    Args:
        mirror: Isolated transfer queue and mounted source.
        monkeypatch: Publish a replacement before rsync hands control back.
    """
    worker, db, source = mirror
    store = worker.store
    item = _admit(worker, db, source)
    version = catalog_version(store.mount, item["assets"]["data"])
    run = subprocess.run

    def replace_during_copy(command: list[str], *, check: bool) -> None:
        """Admit replacement bytes between successful rsync and publication."""
        run(command, check=check)
        source.unlink()
        write_source(source, numpy.array([[88, 76]], dtype="uint8"))
        _admit(worker, db, source)

    with monkeypatch.context() as concurrent:
        concurrent.setattr(subprocess, "run", replace_during_copy)
        assert worker.run_once(db)
    assert version and not version.destination(store.root).exists()
    assert worker.run_once(db)
    current = mounted_geotiff_item(source.as_uri())
    resolver = MountedRasterResolver(store.mount, local_data_path=store.root)
    local = resolver.resolve(current)
    assert local != source and local.read_bytes() == source.read_bytes()
    assert resolver.resolve(item) == source
    asset = current["assets"]["data"]
    asset["eolab:asset-source"] = {"href": asset["href"]}
    asset["href"] = "/api/catalog/asset"
    asset["eolab:access"] = {"kind": "guarded"}
    source.unlink()
    with pytest.raises(CatalogAttachmentNotFound):
        resolve_catalog_attachment(asset, store.mount, local_data_path=store.root)
    attachment = resolve_catalog_attachment(
        asset, store.mount, guarded_download=True, local_data_path=store.root
    )
    assert attachment.path == local and attachment.filename == source.name


@pytest.mark.usefixtures("local_request_slots")
def test_http_download_and_analysis_respect_catalog_permissions(
    mirror: tuple[MirrorWorker, psycopg.Connection, Path],
    version_file_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Deny a restricted asset before even checking the synchronized copy.

    Args:
        mirror: Isolated transfer queue and mounted source.
        version_file_path: Application build identifier.
        monkeypatch: Detect any unauthorized storage lookup.
    """
    worker, db, source = mirror
    cog = source.with_name("optimized rainfall.tif")
    copy_raster(source, cog, driver="COG", compress="DEFLATE")
    item = build_stac_item(worker.store.mount, cog)
    asset = item["assets"]["data"]
    assert asset["type"] == COG_MEDIA_TYPE
    asset["eolab:asset-source"] = {"href": asset["href"]}
    asset["href"] = "/api/catalog/asset"
    asset["eolab:access"] = {"kind": "catalog"}
    _commit(db, item)
    asyncio.run(worker.store.items_written(((item["collection"], item["id"]),)))
    assert worker.run_once(db)
    expected = cog.read_bytes()
    cog.unlink()
    params = {"collection": item["collection"], "item": item["id"], "asset": "data"}
    transport = httpx2.MockTransport(lambda _: httpx2.Response(200, json=item))
    with TestClient(
        application.create_app(version_file_path, catalog_transport=transport)
    ) as client:
        response = client.get(asset["href"], params=params)
        assert response.status_code == 200 and response.content == expected
        assert "optimized%20rainfall.tif" in response.headers["content-disposition"]
        assert "no-store" in response.headers["cache-control"]

    item["properties"]["eolab:access-rules"] = []
    asset["eolab:access"] = {"kind": "guarded"}
    _commit(db, item)

    def deny_lookup(*args: Any) -> None:
        """A closed policy must stop the request before resolving any local file."""
        pytest.fail("A denied request reached the local store")

    monkeypatch.setattr(LocalGeoTiff, "published", deny_lookup)
    with TestClient(
        application.create_app(version_file_path, catalog_transport=transport)
    ) as client:
        assert client.get(asset["href"], params=params).status_code == 403
        response = client.post(
            "/api/raster-analysis/pixels",
            json={
                "collectionId": item["collection"],
                "itemId": item["id"],
                "longitude": -0.5,
                "latitude": 0.5,
            },
        )
        assert response.status_code == 403


def test_repair_preserves_a_newer_scan(
    mirror: tuple[MirrorWorker, psycopg.Connection, Path],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Keep a newer queued version when resync finishes checking an older file.

    Args:
        mirror: Exclusive worker, PostgreSQL connection and admitted source.
        monkeypatch: Interleave a real Catalog write with the local existence check.
    """
    worker, db, source = mirror
    first = _admit(worker, db, source)
    assert worker.run_once(db)
    resolver = MountedRasterResolver(
        worker.store.mount, local_data_path=worker.store.root
    )
    old_file = resolver.resolve(first)
    assert old_file != source
    previous = old_file.read_bytes()
    published = LocalGeoTiff.published

    def rescan(version: LocalGeoTiff, root: Path) -> Path | None:
        """Admit a new version while the worker holds its old resync snapshot."""
        source.unlink()
        write_source(source, numpy.array([[8, 19]], dtype="uint8"))
        _admit(worker, db, source)
        return published(version, root)

    with monkeypatch.context() as concurrent:
        concurrent.setattr(LocalGeoTiff, "published", rescan)
        worker.store.resync(db)
    current = mounted_geotiff_item(source.as_uri())
    assert resolver.resolve(current) == source
    assert worker.run_once(db)
    replacement = resolver.resolve(current)
    assert replacement not in {source, old_file}
    assert old_file.read_bytes() == previous
    assert replacement.read_bytes() == source.read_bytes()
    replacement.unlink()
    replacement.symlink_to(old_file)
    assert resolver.resolve(current) == source


def test_resync_leaves_external_masks_on_nas(
    mirror: tuple[MirrorWorker, psycopg.Connection, Path],
) -> None:
    """Backfill the existing Catalog while excluding a TIFF with an external mask.

    Args:
        mirror: Worker, isolated Catalog database and mounted source.
    """
    worker, db, source = mirror
    with (
        rasterio.Env(GDAL_TIFF_INTERNAL_MASK=False),
        rasterio.open(source, "r+") as raster,
    ):
        raster.write_mask(numpy.array([[0, 255], [255, 255]], dtype="uint8"))
    assert Path(str(source) + ".msk").exists()
    item = mounted_geotiff_item(source.as_uri())
    _commit(db, item)
    worker.store.request_resync()
    assert worker.run_once(db)
    assert worker.store.status()["transfers"]["skipped"]["files"] == 1
    assert not list(worker.store.root.rglob("*.tif"))

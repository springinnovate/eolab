"""Exercise Catalog admission, real rsync and authorized reads with a disposable DB."""

import asyncio
import errno
import os
import shutil
import subprocess
from collections.abc import Iterator
from concurrent.futures import ThreadPoolExecutor
from dataclasses import replace
from multiprocessing import get_context
from pathlib import Path
from threading import Event
from time import monotonic, sleep
from typing import Any
from unittest.mock import AsyncMock, patch
from uuid import uuid4

import httpx2
import numpy
import psycopg
import pytest
import rasterio
from fastapi import FastAPI
from fastapi.testclient import TestClient
from psycopg import sql
from psycopg.types.json import Jsonb
from rasterio.shutil import copy as copy_raster
from rasterio.transform import from_origin

import eolab_app.main as application
from eolab_app.catalog.asset_access import (
    CatalogAttachmentNotFound,
    resolve_catalog_attachment,
)
from eolab_app.catalog.geotiff import build_stac_item
from eolab_app.catalog.models import ReconciliationStatus
from eolab_app.catalog.pgstac import PgStacCatalogDatabase
from eolab_app.catalog.reconciliation import MissingItemReconciler, RemovalPlan
from eolab_app.catalog.copy_files import CatalogCopyFiles
from eolab_app.catalog.public_metadata import copy_public_catalog_metadata
from eolab_app.catalog.stac_api import stamp_temporal_publications
from eolab_app.mounted_data import COPY_KEY, LocalDataset, file_record
from eolab_app.local_data.ownership import describe_copy
from eolab_app.local_data.review import CleanupReview
from eolab_app.local_data.store import MirrorStore, catalog_version
from eolab_app.local_data.worker import MirrorWorker
from eolab_app.processing.job_store import PostgresJobStore
from eolab_app.processing.worker import ProcessingWorker
from eolab_app.raster.catalog_contract import COG_MEDIA_TYPE
from eolab_app.raster.local_data import LocalGeoTiff
from eolab_app.raster.publication import RasterPublicationService
from eolab_app.raster.source_access import RasterSourceAccess
from eolab_app.raster.source_authorization import CatalogRasterSourceAuthorizer
from eolab_app.raster.source_models import (
    RasterSourceRequest, TemporalRasterSelection, TemporalTimeQuery,
)
from eolab_app.raster.sources import MountedRasterResolver, PublishedRasterRegistry
from eolab_app.routes.local_data import create_local_data_router
from eolab_app.vector.sources import MountedVectorResolver
from eolab_infrastructure.local_reads import local_reads, receipt_directory
from eolab_jobs.job_notifications import PostgresJobWakeup
from raster_fixture_support import write_source
from raster_source_support import SOURCE, LocalReadSlots, local_request_slots  # noqa: F401
from test_model_runs_postgres import model_request, post_model_run, submit
from test_processing_jobs import store  # noqa: F401
from tests.app_support import GeoServerPublicationMock, mounted_geotiff_item
from tests.catalog_support import RecordingCatalogDatabase, RecordingCatalogWriter
from tests.test_catalog_temporal import (
    ITEM_KEY, TEMPERATURE, create_scanner, era5_archive, scan,
)
from tests.test_temporal_source_access import populate_month
from tests.test_vector_publication import assessed_geopackage_item, assessed_shapefile_item


def _install_catalog(db: psycopg.Connection) -> None:
    """Install the Catalog projection and production transfer schema.

    Args:
        db: Connection to a disposable test database.
    """
    db.execute("CREATE SCHEMA IF NOT EXISTS pgstac")
    db.execute("CREATE TABLE pgstac.search_wheres (id integer)")
    db.execute(
        "CREATE TABLE pgstac.items (collection text, id text, content jsonb, PRIMARY KEY(collection, id))"
    )
    db.execute(Path("catalog/migrations/0012_local_data.sql").read_text())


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
        _install_catalog(db)
        try:
            assert worker.start(db)
            yield worker, db, source
        finally:
            db.execute("DROP TABLE pgstac.items")
            db.execute("DROP TABLE IF EXISTS pgstac.search_wheres")
            db.execute("DROP SCHEMA eolab_local CASCADE")


@pytest.fixture
def second_deployment(
    mirror: tuple[MirrorWorker, psycopg.Connection, Path],
) -> Iterator[tuple[MirrorWorker, psycopg.Connection]]:
    """Start an independent deployment sharing only the NAS and local files.

    Args:
        mirror: First deployment on the guarded disposable PostgreSQL server.

    Yields:
        Second worker and its own database session with a separate queue lock.
    """
    first, db, _ = mirror
    name = f"eolab_processing_test_mirror_{uuid4().hex}"
    database = sql.Identifier(name)
    dsn = psycopg.conninfo.make_conninfo(first.store.conninfo, dbname=name)
    worker = MirrorWorker(
        MirrorStore(first.store.mount, first.store.root, dsn),
        first.directories,
        first.check_file,
    )
    db.execute(sql.SQL("CREATE DATABASE {}").format(database))
    try:
        with psycopg.connect(dsn, autocommit=True) as other:
            _install_catalog(other)
            assert worker.start(other)
            yield worker, other
    finally:
        db.execute(sql.SQL("DROP DATABASE {}").format(database))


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
    worker: MirrorWorker, db: psycopg.Connection, source: Path, *, accessed: bool = True
) -> dict[str, Any]:
    """Commit a scanned raster and optionally simulate its first authorized read.

    Args:
        worker: Copier owning the queue under test.
        db: Autocommit test connection.
        source: File to admit under the test Catalog identity.
        accessed: Request a copy unless the test exercises the first read itself.

    Returns:
        Stored Item with the current file identity.
    """
    item = mounted_geotiff_item(source.as_uri())
    _commit(db, item)
    asyncio.run(worker.store.items_written(((item["collection"], item["id"]),)))
    if accessed:
        version = catalog_version(worker.store.mount, item["assets"]["data"])
        assert version is not None
        worker.store.record_access((version.key,))
    return item


def _queue_rasters(
    worker: MirrorWorker, db: psycopg.Connection, source: Path, count: int
) -> list[tuple[str, LocalGeoTiff]]:
    """Queue distinct GeoTIFFs in admission order.

    Args:
        worker: Worker with temporary NAS and mirror directories.
        db: Disposable Catalog connection.
        source: Real GeoTIFF used to populate each source.
        count: Number of separate Catalog items.

    Returns:
        The Catalog ID and admitted version for each queued file.
    """
    queued = []
    for index in range(count):
        path = source.with_name(f"rainfall-{index}.tif")
        path.write_bytes(source.read_bytes())
        item = build_stac_item(worker.store.mount, path)
        _commit(db, item)
        asyncio.run(worker.store.items_written(((item["collection"], item["id"]),)))
        version = catalog_version(worker.store.mount, item["assets"]["data"])
        assert version is not None
        queued.append((item["id"], version))
    for _, version in queued:
        worker.store.record_access((version.key,))
    return queued


@pytest.mark.parametrize("outcome", ["added", "denied", "failed", "queue_unavailable"])
def test_map_addition_prioritizes_only_a_successful_publication(
    mirror: tuple[MirrorWorker, psycopg.Connection, Path],
    version_file_path: Path,
    outcome: str,
) -> None:
    """Check which file rsync actually copies after a map publication request.

    Args:
        mirror: Isolated queue with a mounted source.
        version_file_path: Application build identifier.
        outcome: Publication result or a simulated queue outage.
    """
    worker, db, source = mirror
    ((_, older),) = _queue_rasters(worker, db, source, 1)
    item = _admit(worker, db, source, accessed=False)
    version = catalog_version(worker.store.mount, item["assets"]["data"])
    assert version is not None
    if outcome == "denied":
        item["properties"]["eolab:access-rules"] = []
        _commit(db, item)
    if outcome == "queue_unavailable":
        db.execute("ALTER TABLE eolab_local.transfers RENAME TO unavailable")
    publication = GeoServerPublicationMock()

    def geoserver(request: httpx2.Request) -> httpx2.Response:
        """Handle the versioned store write alongside standard publication.

        Args:
            request: Internal REST request for the selected layer.

        Returns:
            The configured GeoServer response.
        """
        if (
            request.method == "PUT"
            and "/coveragestores/" in request.url.path
            and request.url.path.endswith(".json")
        ):
            return httpx2.Response(503 if outcome == "failed" else 200)
        return publication(request)

    app = application.create_app(
        version_file_path,
        catalog_transport=httpx2.MockTransport(
            lambda _: httpx2.Response(200, json=item)
        ),
        geoserver_transport=httpx2.MockTransport(geoserver),
    )
    with TestClient(app) as client:
        response = client.post(
            "/api/rendering/layers",
            json={"collectionId": item["collection"], "itemId": item["id"]},
        )
        if outcome in {"added", "queue_unavailable"}:
            assert response.status_code == 200, response.text
            assert response.json()["layerName"] == "eolab:" + item["id"]
        elif outcome == "denied":
            assert response.status_code == 403
            assert not publication.requests
        else:
            assert response.is_server_error
    if outcome == "queue_unavailable":
        db.execute("ALTER TABLE eolab_local.unavailable RENAME TO transfers")
    assert worker.run_once(db)
    assert (version.published(worker.store.root) is not None) == (outcome == "added")
    assert (older.published(worker.store.root) is not None) == (outcome != "added")
    if outcome != "added":
        assert not worker.run_once(db)
        assert "on_demand" in worker.store.status()["transfers"]


def test_recent_copies_take_turns_with_the_oldest_transfer(
    mirror: tuple[MirrorWorker, psycopg.Connection, Path],
) -> None:
    """Follow the newest request, coalesce repeats and keep the backlog moving.

    Args:
        mirror: Isolated worker and queue with a mounted raster.
    """
    worker, db, source = mirror
    queue = _queue_rasters(worker, db, source, 6)
    store = worker.store
    for index in (1, 2, 3, 4, 2):
        item_id, version = queue[index]
        store.record_access((version.key,))
    assert store.status()["transfers"]["pending"]["files"] == len(queue)
    for turn, expected in enumerate((2, 4, 3, 0, 5, 1)):
        if turn == 2:
            # Recover both outstanding demand and the number of priority turns used.
            db.execute("SELECT pg_advisory_unlock_all()")
            assert worker.start(db)
        if turn == 3:
            item_id, version = queue[5]
            store.record_access((version.key,))
        assert worker.run_once(db)
        item_id, version = queue[expected]
        assert version.published(store.root) is not None, expected
        store.record_access((version.key,))
    assert not worker.run_once(db)


@pytest.mark.parametrize(
    "scenario", ["none", "reader", "missing", "peer", "insufficient", "two", "blocks", "oversize", "error"]
)
def test_cache_reclaims_only_enough_safe_versions_in_last_use_order(
    mirror: tuple[MirrorWorker, psycopg.Connection, Path],
    second_deployment: tuple[MirrorWorker, psycopg.Connection],
    scenario: str,
) -> None:
    """Use a second access to change eviction order and keep protected copies.

    Args:
        mirror: Worker with real raster inputs and a disposable queue.
        second_deployment: Independent Catalog sharing the same local disk.
        scenario: Reader or ownership protection, or a disk capacity boundary.
    """
    worker, db, source = mirror
    store = worker.store
    (_, first), (_, second) = _queue_rasters(worker, db, source, 2)
    assert worker.run_once(db) and worker.run_once(db)
    store.record_access((first.key,))
    if scenario == "peer":
        peer, other = second_deployment
        item = build_stac_item(store.mount, second.source)
        _commit(other, item)
        peer.store.resync(other)
        peer.store.record_access((second.key,))
        assert peer.run_once(other)
    elif scenario == "missing":
        second.source.rename(second.source.with_suffix(".offline"))
    incoming = _admit(worker, db, source)
    version = catalog_version(store.mount, incoming["assets"]["data"])
    assert version is not None
    disk = shutil.disk_usage(store.root)
    total, free = 100_000, 5000
    if scenario == "insufficient":
        free -= 2 * first.size_bytes
    elif scenario in {"two", "blocks", "error"}:
        free -= 1
    elif scenario == "oversize":
        total, free = version.size_bytes, 0

    def usage(path: Path) -> Any:
        """Reflect the real files removed under a simulated capacity limit.

        Args:
            path: Destination filesystem queried by the worker.

        Returns:
            Simulated filesystem totals and available bytes.
        """
        assert path == store.root
        freed = sum(v.size_bytes for v in (first, second) if not v.destination(path).exists())
        if scenario == "blocks" and freed:
            # Releasing one small file may recover an entire filesystem block.
            freed = 4096
        return disk._replace(total=total, free=free + freed)

    unlink = Path.unlink

    def remove_file(path: Path, *, missing_ok: bool = False) -> None:
        """Simulate a failed second removal after the oldest copy is gone.

        Args:
            path: Local path being removed.
            missing_ok: Allow a missing staging file.

        Raises:
            OSError: The newer copy cannot be removed.
        """
        if scenario == "error" and path == first.destination(store.root):
            raise PermissionError(errno.EACCES, "read only")
        unlink(path, missing_ok=missing_ok)

    with local_reads(), patch("shutil.disk_usage", side_effect=usage), patch.object(Path, "unlink", remove_file):
        if scenario == "reader":
            assert second.published(store.root) is not None
        assert worker.run_once(db)
    if scenario == "error":
        assert first.published(store.root) and not second.published(store.root)
        assert store.status()["transfers"]["on_demand"]["files"] == 1
        store.record_access((second.key,))
        assert worker.run_once(db) and second.published(store.root)
        return
    if scenario in {"insufficient", "oversize"}:
        assert first.published(store.root) and second.published(store.root)
        assert "waiting_for_space" in store.status()["transfers"]
        assert not version.published(store.root)
        return
    if scenario == "two":
        assert version.published(store.root)
        assert not first.published(store.root) and not second.published(store.root)
        assert store.status()["transfers"]["on_demand"]["files"] == 2
        return
    victim, kept = (second, first) if scenario in {"none", "blocks"} else (first, second)
    assert version.published(store.root) and kept.published(store.root)
    assert victim.published(store.root) is None and victim.source.exists()
    assert store.status()["transfers"]["on_demand"]["files"] == 1
    assert db.execute("SELECT count(*) FROM pgstac.items").fetchone() == (3,)
    assert not worker.run_once(db)
    db.execute("SELECT pg_advisory_unlock_all()")
    assert worker.start(db) and not worker.run_once(db)
    assert victim.published(store.root) is None
    store.record_access((victim.key,))
    assert worker.run_once(db) and victim.published(store.root)


def test_access_during_publication_keeps_the_claim(
    mirror: tuple[MirrorWorker, psycopg.Connection, Path],
) -> None:
    """Finish the transfer even when a reader updates its timestamp during publication.

    Args:
        mirror: Isolated worker, queue and mounted raster.
    """
    worker, db, source = mirror
    ((_, version),) = _queue_rasters(worker, db, source, 1)
    copied = Event()
    run = subprocess.run
    with psycopg.connect(worker.store.conninfo) as reader, ThreadPoolExecutor(1) as pool:
        def copy(command: list[str], *, check: bool) -> None:
            """Hold a concurrent access update until the worker tries to publish.

            Args:
                command: Real rsync command.
                check: Whether to propagate transfer failures.
            """
            run(command, check=check)
            reader.execute("UPDATE eolab_local.transfers SET requested_at = clock_timestamp()")
            copied.set()

        with patch.object(subprocess, "run", copy):
            pending = pool.submit(worker.run_once, db)
            try:
                assert copied.wait(10)
                deadline = monotonic() + 10
                while not reader.execute(
                    "SELECT pg_backend_pid() = ANY(pg_blocking_pids(%s))", (db.info.backend_pid,)
                ).fetchone()[0]:
                    assert monotonic() < deadline
                    sleep(0.01)
            finally:
                reader.commit()
            assert pending.result(timeout=10)
    assert version.published(worker.store.root) is not None
    assert "ready" in worker.store.status()["transfers"]


@pytest.mark.parametrize(
    "scenario", ["together", "during_reuse", "rsync_failure", "unlink_failure"]
)
def test_eviction_reclaims_shared_members_only_after_the_last_publication(
    mirror: tuple[MirrorWorker, psycopg.Connection, Path], scenario: str
) -> None:
    """Retain ownership through staging and budget shared bytes exactly once.

    Args:
        mirror: Temporary Catalog, worker and two storage roots.
        scenario: Evict copies together, during reuse or after a transfer or removal fails.
    """
    worker, db, source = mirror
    store = worker.store
    common = source.with_name("common.bin")
    common.write_bytes(b"x" * 50_000)
    versions = []
    disk = shutil.disk_usage(store.root)
    for name in ("first", "second"):
        primary = source.with_name(name + ".bin")
        primary.write_bytes(b"y" * 1000)
        asset = {"href": primary.as_uri(), COPY_KEY: file_record(primary, [primary, common])}
        version = catalog_version(store.mount, asset)
        assert isinstance(version, LocalDataset)
        versions.append(version)
        item = {"collection": "datasets", "id": name, "assets": {"data": asset}}
        _commit(db, item)
        asyncio.run(store.items_written((("datasets", name),)))
        store.record_access((version.key,))
        if name == "second" and scenario != "together":
            with patch("shutil.disk_usage", side_effect=lambda root: disk._replace(
                total=100_000, free=5000 if versions[0].directory(root).exists() else 6000
            )):
                if scenario == "rsync_failure":
                    with patch.object(subprocess, "run", side_effect=subprocess.CalledProcessError(
                        11, "rsync"
                    )):
                        assert worker.run_once(db)
                    assert version.published(store.root) is None
                    assert not any((store.root / "objects").glob("*/*"))
                else:
                    assert worker.run_once(db)
            assert versions[0].published(store.root) is None
            if scenario == "rsync_failure":
                store.request_resync()
                assert worker.run_once(db)
        else:
            assert worker.run_once(db)
        assert version.published(store.root) is not None

    # Only the shared member is large enough to make room for this raster.
    large = write_source(source.with_name("large.tif"), numpy.ones((100, 100), "uint8"))
    item = _admit(worker, db, large)
    incoming = catalog_version(store.mount, item["assets"]["data"])
    assert incoming is not None
    with patch("shutil.disk_usage", side_effect=lambda root: disk._replace(
        total=100_000, free=5000 if any((root / "objects").glob("*/*")) else 55_000
    )):
        if scenario == "unlink_failure":
            member = versions[1].directory(store.root) / common.name
            unlink = Path.unlink

            def block_removal(path: Path, *, missing_ok: bool = False) -> None:
                """Simulate losing write access after the worker removed the object link.

                Args:
                    path: File being removed.
                    missing_ok: Allow a previously removed file.

                Raises:
                    PermissionError: The publication directory is read-only.
                """
                if path == member:
                    raise PermissionError(errno.EACCES, "Read-only publication")
                unlink(path, missing_ok=missing_ok)

            with patch.object(Path, "unlink", block_removal):
                assert worker.run_once(db)
            assert member.stat().st_nlink == 1
            assert versions[1].published(store.root) is not None
            assert incoming.published(store.root) is None
            store.request_resync()
        assert worker.run_once(db)
    assert incoming.published(store.root) is not None
    assert not any((store.root / "objects").glob("*/*"))
    assert common.stat().st_size == 50_000


def test_large_priority_copy_waits_while_smaller_files_fit(
    mirror: tuple[MirrorWorker, psycopg.Connection, Path],
) -> None:
    """Keep a large priority item on the NAS and retry after space returns.

    Args:
        mirror: Isolated worker with a real GeoTIFF and a disposable queue.
    """
    worker, db, source = mirror
    store = worker.store
    ((_, small),) = _queue_rasters(worker, db, source, 1)
    large = write_source(source.with_name("large.tif"), numpy.zeros((64, 64), "uint8"))
    item = _admit(worker, db, large)
    version = catalog_version(store.mount, item["assets"]["data"])
    assert version is not None
    store.record_access((version.key,))
    resolver = MountedRasterResolver(store.mount, local_data_path=store.root)
    # Five percent of 100,001 bytes rounds up to 5,001 bytes.
    disk = shutil.disk_usage(store.root)._replace(total=100_001, free=5000 + version.size_bytes)
    with patch("shutil.disk_usage", return_value=disk) as usage:
        with patch.object(subprocess, "run", side_effect=AssertionError("unexpected rsync")):
            assert worker.run_once(db)
        assert resolver.resolve(item) == large
        status = store.status()
        assert status["disk_bytes"]["reserve"] == 5001
        assert status["transfers"] == {
            "waiting_for_space": {"files": 1, "bytes": version.size_bytes},
            "pending": {"files": 1, "bytes": small.size_bytes},
        }
        assert not status["failures"]
        assert db.execute(
            """SELECT requested_at IS NOT NULL AND next_attempt > now()
               FROM eolab_local.transfers WHERE item_id = %s""",
            (item["id"],),
        ).fetchone() == (True,)
        store.record_access((version.key,))
        assert worker.run_once(db)
        assert small.published(store.root) is not None
        assert not worker.run_once(db)
        # Advance the existing retry schedule without a scan or manual resync.
        db.execute("UPDATE eolab_local.transfers SET next_attempt = now()")
        usage.return_value = disk._replace(free=5001 + version.size_bytes)
        assert worker.run_once(db)
        assert resolver.resolve(item).read_bytes() == large.read_bytes()
        assert resolver.resolve(item).is_relative_to(store.root)
        assert store.status()["transfers"] == {
            "ready": {"files": 2, "bytes": small.size_bytes + version.size_bytes}
        }


def test_priority_respects_retries_replacement_and_removal(
    mirror: tuple[MirrorWorker, psycopg.Connection, Path],
) -> None:
    """Keep delayed and superseded versions from jumping ahead of eligible files.

    Args:
        mirror: Isolated database, worker and mounted GeoTIFF.
    """
    worker, db, source = mirror
    store = worker.store
    failed, ordinary, replaced, retired = _queue_rasters(worker, db, source, 4)
    store.record_access((failed[1].key,))
    check = store.mount / worker.check_file
    check.unlink()
    assert not worker.run_once(db)
    check.touch()
    store.record_access((failed[1].key,))
    store.record_access((replaced[1].key,))
    path = replaced[1].source
    path.unlink()
    write_source(path, numpy.array([[76, 81]], dtype="uint8"))
    item = build_stac_item(store.mount, path)
    assert item["id"] == replaced[0]
    _commit(db, item)
    asyncio.run(store.items_written(((item["collection"], item["id"]),)))
    # A delayed response to the old map request must not promote its replacement.
    store.record_access((replaced[1].key,))
    store.record_access((retired[1].key,))
    db.execute("DELETE FROM pgstac.items WHERE id = %s", (retired[0],))
    asyncio.run(store.scan_completed())
    assert worker.run_once(db)
    assert ordinary[1].published(store.root) is not None
    assert failed[1].published(store.root) is None
    assert retired[1].published(store.root) is None
    assert replaced[1].published(store.root) is None
    assert not worker.run_once(db)
    current = catalog_version(store.mount, item["assets"]["data"])
    assert current is not None
    store.record_access((current.key,))
    assert worker.run_once(db) and current.published(store.root) is not None
    assert not worker.run_once(db)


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
        assert progress.json()["transfers"]["on_demand"]["files"] == 1
        assert progress.json()["disk_bytes"]["free"] > 0
        last_scan = progress.json()["last_healthy_scan"]
        assert last_scan and str(store.root) not in progress.text
        assert str(store.root) not in client.get("/api/config").text
        item = next(iter(writer.write_session.items.values()))
        resolver = MountedRasterResolver(store.mount, local_data_path=store.root)
        assert resolver.resolve(item) == source
        assert not worker.run_once(db)
        store.request_resync()
        assert not worker.run_once(db)
        assert client.get(url, auth=auth).json()["transfers"] == progress.json()["transfers"]
        response = client.post(
            "/api/raster-analysis/pixels",
            json={"collectionId": item["collection"], "itemId": item["id"],
                  "longitude": -0.5, "latitude": 0.5},
        )
        assert response.status_code == 200 and response.json()["value"] == 12
        assert resolver.resolve(item) == source
        assert client.get(url, auth=auth).json()["transfers"]["pending"]["files"] == 1
        assert worker.run_once(db)
        local = resolver.resolve(item)
        assert local.is_relative_to(store.root)
        assert local.read_bytes() == source.read_bytes()
        initial_use = db.execute("SELECT requested_at FROM eolab_local.transfers").fetchone()[0]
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
        assert db.execute("SELECT requested_at FROM eolab_local.transfers").fetchone()[0] > initial_use
        assert not worker.run_once(db)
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
    "copy_state", ["pending", "stale", "while_queued", "before_startup"]
)
def test_processing_uses_the_current_catalog_copy(
    mirror: tuple[MirrorWorker, psycopg.Connection, Path],
    version_file_path: Path,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    copy_state: str,
) -> None:
    """Calculate and download real pixels before and after the NAS goes offline.

    Args:
        mirror: Isolated copier, disposable database and mounted GeoTIFF.
        version_file_path: Application build identifier.
        tmp_path: Parent for private Processing outputs.
        monkeypatch: Configure a single worker and replace the Catalog HTTP server.
        copy_state: Whether and when a current local copy is available.
    """
    copier, db, source = mirror
    item = _admit(copier, db, source)
    expected = [[13, 35], [57, 79]]
    if copy_state == "stale":
        assert copier.run_once(db)
        source.rename(tmp_path / "previous.tif")
        write_source(
            source,
            numpy.array([[80, 70], [60, 50]], dtype="uint8"),
            transform=from_origin(-1, 1, 1, 1),
        )
        item = _admit(copier, db, source)
        expected = [[81, 71], [61, 51]]
    elif copy_state == "before_startup":
        assert copier.run_once(db)
        source.parent.rename(tmp_path / "disconnected")
    monkeypatch.setenv("PROCESSING_DATA_PATH", str(tmp_path / "outputs"))
    monkeypatch.setenv("EOLAB_WORKER_COUNT", "1")
    catalog = httpx2.MockTransport(lambda _: httpx2.Response(200, json=item))
    app = application.create_app(version_file_path, catalog_transport=catalog)
    with TestClient(app, base_url="https://testserver") as client:

        async def calculate(
            worker: ProcessingWorker,
            wakeup: PostgresJobWakeup,
            cleanup_lock: asyncio.Lock,
        ) -> None:
            """Submit a model after worker recovery and execute one queued run.

            Args:
                worker: Fully composed Processing worker.
                wakeup: Unused notification channel for the production loop.
                cleanup_lock: Unused lock for periodic cleanup.
            """
            body = model_request(
                client,
                "raster-calculator",
                inputs={
                    "area": {
                        "kind": "selectedArea",
                        "selectedBounds": {
                            "west": -1, "south": -1, "east": 1, "north": 1
                        },
                    },
                    "calculation": {
                        "layers": [
                            {"alias": "a", "source": SOURCE, "resampling": "nearest"}
                        ],
                        "expression": "a + 1",
                        "grid": {"kind": "match", "alias": "a"},
                    },
                },
            )
            job = submit(client, body)
            if copy_state == "while_queued":
                assert copier.run_once(db)
                source.parent.rename(tmp_path / "disconnected")
            assert await worker.run_once()
            base = f"/api/processing/jobs/{job['jobId']}"
            ready = client.get(base).json()
            assert ready["status"] == "ready", ready
            assert client.get(base + "/invocation").json()["inputs"] == body["inputs"]
            download = client.get(ready["result"]["url"])
            assert download.status_code == 200
            with rasterio.MemoryFile(download.content) as file, file.open() as output:
                numpy.testing.assert_array_equal(output.read(1), expected)

        async_client = httpx2.AsyncClient
        monkeypatch.setattr(
            application.httpx2,
            "AsyncClient",
            lambda **kwargs: async_client(transport=catalog, **kwargs),
        )
        monkeypatch.setattr(application, "serve_processing", calculate)
        asyncio.run(application.run_processing_worker())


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


def test_unsupported_directory_lock_prevents_publication(
    mirror: tuple[MirrorWorker, psycopg.Connection, Path],
) -> None:
    """Leave the NAS usable when the local filesystem cannot serialize workers.

    Args:
        mirror: Worker and disposable database with a readable NAS.
    """
    worker, db, source = mirror
    item = _admit(worker, db, source)
    with patch("fcntl.flock", side_effect=OSError(errno.ENOTSUP, "unsupported")):
        assert worker.run_once(db)
    assert "failed" in worker.store.status()["transfers"]
    assert not list(worker.store.root.iterdir())
    resolver = MountedRasterResolver(
        worker.store.mount, local_data_path=worker.store.root
    )
    assert resolver.resolve(item) == source


@pytest.mark.parametrize("interrupt", [False, True], ids=["reuse", "takeover"])
def test_independent_deployments_share_one_transfer(
    mirror: tuple[MirrorWorker, psycopg.Connection, Path],
    second_deployment: tuple[MirrorWorker, psycopg.Connection],
    monkeypatch: pytest.MonkeyPatch,
    interrupt: bool,
) -> None:
    """Let a prioritized peer reuse a limited copy or take over at its own rate.

    Args:
        mirror: First worker, database and source.
        second_deployment: Other worker with its own PostgreSQL lock.
        monkeypatch: Pause rsync before the first publication.
        interrupt: Fail the first attempt so the waiting worker must take over.
    """
    first, db, source = mirror
    second, other = second_deployment
    first = replace(first, bandwidth_mib_per_sec=50)
    item = _admit(first, db, source, accessed=False)
    _commit(other, item)
    second.store.resync(other)
    version = catalog_version(first.store.mount, item["assets"]["data"])
    assert version is not None
    second.store.record_access((version.key,))
    assert (
        other.execute("SELECT requested_at FROM eolab_local.transfers").fetchone()[0]
        is not None
    )
    assert db.execute("SELECT requested_at FROM eolab_local.transfers").fetchone() == (
        None,
    )
    first.store.record_access((version.key,))
    second.store.request_resync()
    root = first.store.root
    resolver = MountedRasterResolver(first.store.mount, local_data_path=root)
    stages: list[Path] = []
    started, release, second_transfer = Event(), Event(), Event()
    run = subprocess.run

    def pause_first(command: list[str], *, check: bool) -> None:
        """Check the active writer's command and pause its first transfer.

        Args:
            command: Actual rsync arguments, including private staging.
            check: Whether a failed command must raise a transfer error.
        """
        stage = Path(command[-1])
        limit = [] if stages else ["--bwlimit=51200"]
        assert check
        assert command == [
            "rsync", "--inplace", "--ignore-times", *limit, "--", str(source), str(stage)
        ]
        stages.append(stage)
        if len(stages) == 1:
            stage.write_bytes(b"partial")
            started.set()
            assert release.wait(15)
            if interrupt:
                raise subprocess.CalledProcessError(20, command)
        else:
            second_transfer.set()
        run(command, check=check)

    with monkeypatch.context() as concurrent, ThreadPoolExecutor(max_workers=2) as pool:
        concurrent.setattr(subprocess, "run", pause_first)
        copying = pool.submit(first.run_once, db)
        try:
            assert started.wait(10)
            if not interrupt:
                # The peer can adopt the first copy even at the reserve.
                disk = shutil.disk_usage(root)._replace(total=100_000, free=5000)
                concurrent.setattr(shutil, "disk_usage", lambda path: disk)
            first.store.record_access((version.key,))
            waiting = pool.submit(second.run_once, other)
            deadline = monotonic() + 10
            while (
                "copying" not in second.store.status()["transfers"]
                and not waiting.done()
            ):
                assert monotonic() < deadline
                sleep(0.01)
            # A queued writer cannot finish by stealing the other staging file.
            assert not second_transfer.wait(0.5), f"Overlapping transfers used {stages}"
            assert not waiting.done()
            assert len(stages) == 1 and stages[0].read_bytes() == b"partial"
            assert resolver.resolve(item) == source
        finally:
            release.set()
        assert copying.result(timeout=10)
        assert waiting.result(timeout=10)

    local = resolver.resolve(item)
    assert local != source and local.read_bytes() == source.read_bytes()
    assert list(root.rglob("*.tif")) == [local]
    assert not list(root.rglob("*.part"))
    assert len(stages) == len(set(stages)) == (2 if interrupt else 1)
    assert "ready" in second.store.status()["transfers"]
    if interrupt:
        assert "failed" in first.store.status()["transfers"]
        first.store.request_resync()
        assert not first.run_once(db)
    assert "ready" in first.store.status()["transfers"]
    # A removal from one Catalog cannot withdraw the other deployment's copy.
    db.execute("DELETE FROM pgstac.items")
    first.store.request_resync()
    assert not first.run_once(db)
    assert first.store.status()["transfers"] == {}
    assert resolver.resolve(item) == local
    assert "ready" in second.store.status()["transfers"]


def _crash_during_transfer(worker: MirrorWorker) -> None:
    """Leave the lock and partial file to the OS by exiting without unwinding.

    Args:
        worker: Child's copy worker on the disposable database.
    """

    def crash(command: list[str], *, check: bool) -> None:
        """Stop this child after writing a partial destination."""
        Path(command[-1]).write_bytes(b"interrupted")
        os._exit(17)

    with psycopg.connect(worker.store.conninfo, autocommit=True) as db:
        assert worker.start(db)
        with patch("subprocess.run", crash):
            worker.run_once(db)


def test_peer_recovers_after_an_abrupt_worker_exit(
    mirror: tuple[MirrorWorker, psycopg.Connection, Path],
    second_deployment: tuple[MirrorWorker, psycopg.Connection],
) -> None:
    """Reclaim abandoned staging without removing other files or published data.

    Args:
        mirror: First deployment whose worker process will exit.
        second_deployment: Independent deployment taking over the same file.
    """
    first, db, source = mirror
    second, other = second_deployment
    item = _admit(first, db, source)
    _admit(second, other, source)
    db.execute("SELECT pg_advisory_unlock_all()")
    child = get_context("spawn").Process(target=_crash_during_transfer, args=(first,))
    child.start()
    try:
        child.join(60)
        assert child.exitcode == 17
    finally:
        if child.is_alive():
            child.kill()
            child.join()
        child.close()

    root = first.store.root
    (abandoned,) = root.rglob("*.part")
    unrelated = abandoned.with_name("unrelated.part")
    unrelated.write_bytes(b"keep")
    resolver = MountedRasterResolver(first.store.mount, local_data_path=root)
    assert resolver.resolve(item) == source
    assert second.run_once(other)
    local = resolver.resolve(item)
    assert local != source and local.read_bytes() == source.read_bytes()
    assert not abandoned.exists()
    assert unrelated.read_bytes() == b"keep"
    assert first.start(db)
    assert not first.run_once(db)
    assert "ready" in first.store.status()["transfers"]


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
    assert not worker.run_once(db)
    expected = cog.read_bytes()
    params = {"collection": item["collection"], "item": item["id"], "asset": "data"}
    transport = httpx2.MockTransport(lambda _: httpx2.Response(200, json=item))
    with TestClient(
        application.create_app(version_file_path, catalog_transport=transport)
    ) as client:
        response = client.get(asset["href"], params=params)
        assert response.status_code == 200 and response.content == expected
        assert worker.run_once(db)
        cog.unlink()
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
        body = model_request(
            client,
            inputs={
                "raster": {"collectionId": item["collection"], "itemId": item["id"]},
                "area": {"kind": "wholeRaster"},
            },
        )
        assert post_model_run(client, body).status_code == 403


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


def test_resync_leaves_unlisted_external_masks_on_nas(
    mirror: tuple[MirrorWorker, psycopg.Connection, Path],
) -> None:
    """Keep a TIFF on the NAS until a scan admits its external mask.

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
    assert not worker.run_once(db)
    version = catalog_version(worker.store.mount, item["assets"]["data"])
    assert version is not None
    worker.store.record_access((version.key,))
    assert worker.run_once(db)
    assert worker.store.status()["transfers"]["skipped"]["files"] == 1
    assert not list(worker.store.root.rglob("*.tif"))


def _queue_dataset(
    worker: MirrorWorker, db: psycopg.Connection, item: dict[str, Any]
) -> None:
    """Register the scan and request each eligible dataset in the test item.

    Args:
        worker: Copier under test.
        db: Disposable Catalog connection.
        item: Fresh Item with original mounted assets.
    """
    asyncio.run(CatalogCopyFiles(worker.store.mount).finalize(item))
    _commit(db, item)
    asyncio.run(worker.store.items_written(((item["collection"], item["id"]),)))

    worker.store.record_access(tuple(
        version.key for asset in item["assets"].values()
        if (version := catalog_version(worker.store.mount, asset)) is not None
    ))


@pytest.mark.parametrize("format_name", ["shapefile", "geopackage"])
def test_vector_copy_is_complete_before_use(
    mirror: tuple[MirrorWorker, psycopg.Connection, Path],
    format_name: str,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Use the same complete source for Jobs, vector readers and downloads.

    Args:
        mirror: Real Catalog projection and separate storage roots.
        format_name: Vector container or component set to exercise.
        monkeypatch: Observe rsync while the group is still staged.
    """
    from osgeo import ogr

    from eolab_app.vector.assessment import VectorAssessmentFinalizer, VectorAssessmentService
    from eolab_app.vector.models import CatalogVectorRequest
    from tests.test_vector_assessment import (
        MemoryVectorCatalog, RecordingVectorAssessor, compatible_reader,
    )

    worker, db, _ = mirror
    mount, root = worker.store.mount, worker.store.root
    build = assessed_shapefile_item if format_name == "shapefile" else assessed_geopackage_item
    item, path = build(mount)
    resolver = MountedVectorResolver(mount, local_data_path=root)
    _queue_dataset(worker, db, item)
    original = resolver.resolve(item)
    assert original.source_path == path and original.dataset is not None
    assert COPY_KEY not in str(copy_public_catalog_metadata(item))
    run = subprocess.run

    def check_staging(command: list[str], **options: Any) -> None:
        """Check that copied bytes are still invisible until the group is committed.

        Args:
            command: Real rsync invocation.
            options: File selection and error handling.
        """
        run(command, **options)
        assert resolver.resolve(item) == original

    with monkeypatch.context() as copying:
        copying.setattr(subprocess, "run", check_staging)
        assert worker.run_once(db)
    local = resolver.resolve(item)
    assert local.source_path == original.dataset.directory(root) / path.name
    assert local.same_binding(original)
    if format_name == "shapefile":
        assert len(local.component_paths) >= 4
        assert all(p.parent == local.source_path.parent for p in local.component_paths)
        local.source_path.with_suffix(".dbf").unlink()
        assert resolver.resolve(item) == original
        worker.store.resync(db)
        # The shared objects still exist. Rebuilding links needs no new payload.
        disk = shutil.disk_usage(root)._replace(free=0)
        with patch("shutil.disk_usage", return_value=disk), patch.object(
            subprocess, "run", side_effect=AssertionError("unexpected rsync")
        ):
            assert worker.run_once(db)
        assert resolver.resolve(item) == local
        # If one component also loses its shared object, budget only that file.
        component = local.source_path.with_suffix(".dbf")
        size = component.stat().st_size
        (shared,) = (entry for entry in (root / "objects").glob("*/*") if entry.samefile(component))
        shared.unlink()
        component.unlink()
        worker.store.resync(db)
        with patch("shutil.disk_usage", return_value=disk._replace(total=100_000, free=5000 + size)):
            assert worker.run_once(db)
        assert resolver.resolve(item) == local
        assert describe_copy(root, original.dataset.key, worker.store.owner(db))[2] == original.dataset.size_bytes
    else:
        # A different Catalog layer in the same container shares its bytes.
        _queue_dataset(worker, db, {**item, "id": "other-layer"})
        with patch.object(subprocess, "run", side_effect=AssertionError):
            assert worker.run_once(db)
        assert worker.store.status()["transfers"]["ready"]["files"] == 1

    mount.rename(mount.with_name("offline"))
    assert MountedVectorResolver(mount, local_data_path=root).resolve(item) == local
    data = ogr.Open(str(local.source_path))
    assert data.GetLayerByName(local.layer_name).GetFeatureCount() > 0
    assessor = RecordingVectorAssessor(compatible_reader("polygon"))
    service = VectorAssessmentService(
        mount, MemoryVectorCatalog(item), resolver,
        VectorAssessmentFinalizer(resolver, assessor), slots=LocalReadSlots(1),
    )
    request = CatalogVectorRequest(collectionId=item["collection"], itemId=item["id"])
    updated = asyncio.run(service.assess(request))
    assert assessor.requests[-1][1] == local.source_path
    assert updated["assets"][local.asset_key]["href"] == path.as_uri()
    assert str(root) not in str(updated)
    for asset in item["assets"].values():
        guarded = {
            **asset,
            "eolab:access": {"kind": "guarded"},
            "eolab:asset-source": {"href": asset["href"]},
            "href": "/api/catalog/asset",
        }
        with pytest.raises(CatalogAttachmentNotFound):
            resolve_catalog_attachment(guarded, mount, local_data_path=root)
        attachment = resolve_catalog_attachment(
            guarded, mount, guarded_download=True, local_data_path=root
        )
        assert attachment.path.parent == local.source_path.parent


def test_failed_component_never_publishes_a_partial_dataset(
    mirror: tuple[MirrorWorker, psycopg.Connection, Path],
) -> None:
    """Require every admitted member before any local Shapefile becomes visible.

    Args:
        mirror: Isolated source, worker and transfer queue.
    """
    worker, db, _ = mirror
    mount, root = worker.store.mount, worker.store.root
    item, path = assessed_shapefile_item(mount)
    _queue_dataset(worker, db, item)
    resolver = MountedVectorResolver(mount, local_data_path=root)
    original = resolver.resolve(item)
    rsync = subprocess.run

    def lose_component(command: list[str], **options: Any) -> None:
        """Simulate an incomplete rsync reporting success.

        Args:
            command: Actual transfer command, ending in its private staging folder.
            options: Confined source list and subprocess options.
        """
        rsync(command, **options)
        (Path(command[-1]) / path.with_suffix(".dbf").name).unlink()

    with patch.object(subprocess, "run", lose_component):
        assert worker.run_once(db)
    assert worker.store.status()["transfers"]["failed"]["files"] == len(original.dataset.files)
    assert resolver.resolve(item) == original
    assert not original.dataset.directory(root).exists()
    assert not list((root / "datasets" / ".staging").iterdir())
    worker.store.resync(db)
    assert worker.run_once(db)
    local = resolver.resolve(item)
    component = local.source_path.with_suffix(".dbf")
    component.unlink()
    component.symlink_to(path.with_suffix(".dbf"))
    assert resolver.resolve(item) == original


def test_temporal_copy_tracks_explicit_publication(
    mirror: tuple[MirrorWorker, psycopg.Connection, Path], era5_archive: Path
) -> None:
    """Refresh observations without overwriting the active reader's version.

    Args:
        mirror: Copier and database with separate NAS and local roots.
        era5_archive: Real sparse observation archive and producer index.
    """
    worker, db, _ = mirror
    mount, root = worker.store.mount, worker.store.root
    archive = era5_archive.rename(mount / "weather")
    populate_month(archive, TEMPERATURE, (10, 20, 30))
    manager, writer = create_scanner(archive)
    asyncio.run(scan(manager))
    item = stamp_temporal_publications([writer.write_session.items[ITEM_KEY]])[0]
    _queue_dataset(worker, db, item)
    resolver = MountedRasterResolver(mount, local_data_path=root)
    query = TemporalTimeQuery(
        collectionId=ITEM_KEY[0], itemId=ITEM_KEY[1], variable=TEMPERATURE
    )
    selected = TemporalRasterSelection(
        **query.model_dump(by_alias=True, exclude={"month", "include_timeline"}),
        time="2000-02-01T00:00:00Z",
    )
    nas = resolver.get_observations(item, selected)[0]
    assert nas.path.is_relative_to(mount)
    # The descriptor and index alone fit, but the observation files do not.
    archive_files = [file for file in archive.rglob("*") if file.is_file()]
    archive_bytes = sum(file.stat().st_size for file in archive_files)
    disk = shutil.disk_usage(root)._replace(total=20 * archive_bytes, free=2 * archive_bytes - 1)
    with patch("shutil.disk_usage", return_value=disk), patch.object(
        subprocess, "run", side_effect=AssertionError("unexpected rsync")
    ):
        assert worker.run_once(db)
    assert worker.store.status()["transfers"]["waiting_for_space"] == {
        "files": len(archive_files), "bytes": archive_bytes
    }
    assert resolver.get_observations(item, selected)[0].path == nas.path
    worker.store.resync(db)
    labels = resolver.get_time_choices(item, query)
    catalog = AsyncMock()
    catalog.get_item.return_value = item
    publisher = AsyncMock()
    publication = RasterPublicationService(
        catalog, resolver, publisher, PublishedRasterRegistry(), LocalReadSlots(2),
        source_access=RasterSourceAccess(CatalogRasterSourceAuthorizer(catalog, resolver)),
    )

    async def render_observation() -> None:
        """Keep the same selected date and layer as the first copy finishes."""
        layer = await publication.publish(RasterSourceRequest(source=selected))
        names = (layer.layer_name,)
        async with publication.use_layers(names):
            assert worker.run_once(db)
            assert publisher.publish.await_args.args[1] == nas.path
        async with publication.use_layers(names):
            assert publisher.publish.await_count == 2
            assert publisher.publish.await_args.args[1].is_relative_to(root)
            assert publisher.publish.await_args.args[0] == layer.layer_name.split(":")[1]

    asyncio.run(render_observation())
    first = resolver.get_observations(item, selected)[0]
    assert first.path.is_relative_to(root)
    assert publisher.publish.await_args.args[1] == first.path
    assert worker.store.status()["transfers"]["ready"]["files"] == (
        2 + len(list(archive.rglob("*.tif")))
    )
    missing = first.path.rename(first.path.with_suffix(".unavailable"))
    assert resolver.get_observations(item, selected)[0].path == nas.path
    first.path.symlink_to(missing)
    assert resolver.get_observations(item, selected)[0].path == nas.path
    first.path.unlink()
    missing.rename(first.path)
    populate_month(archive, TEMPERATURE, (40, 50, 60))
    asyncio.run(scan(manager))
    current = stamp_temporal_publications([writer.write_session.items[ITEM_KEY]])[0]
    _queue_dataset(worker, db, current)
    assert resolver.get_observations(current, selected)[0].path == nas.path
    assert worker.run_once(db)
    mount.rename(mount.with_name("offline"))
    assert resolver.get_time_choices(current, query) == labels
    second = resolver.get_observations(current, selected)[0]
    assert second.path != first.path and second.path.is_relative_to(root)
    for observation, expected in ((first, 10), (second, 40)):
        with rasterio.open(observation.path) as raster:
            assert raster.read(1)[359, 720] == expected


def test_scanned_geo_tiff_copies_external_mask_and_attachment(
    mirror: tuple[MirrorWorker, psycopg.Connection, Path],
) -> None:
    """Serve an admitted mask with its raster and an independent download.

    Args:
        mirror: Transfer queue with a standalone raster to extend.
    """
    worker, db, source = mirror
    mount, root = worker.store.mount, worker.store.root
    with rasterio.Env(GDAL_TIFF_INTERNAL_MASK=False), rasterio.open(source, "r+") as raster:
        raster.write_mask(numpy.array([[0, 255], [255, 255]], dtype="uint8"))
    item = build_stac_item(mount, source)
    readme = mount / "notes.txt"
    readme.write_text("field notes")
    asset = item["assets"]["notes"] = {
        "href": "/api/catalog/asset", "eolab:asset-source": {"href": readme.as_uri()},
        "eolab:access": {"kind": "catalog"},
    }
    _queue_dataset(worker, db, item)
    assert worker.run_once(db) and worker.run_once(db)
    mount.rename(mount.with_name("offline"))
    path = MountedRasterResolver(mount, local_data_path=root).resolve(item)
    with rasterio.open(path) as raster:
        assert raster.read_masks(1).tolist() == [[0, 255], [255, 255]]
    download = resolve_catalog_attachment(asset, mount, local_data_path=root)
    assert download.path.read_text() == "field notes"
    assert download.filename == readme.name


@pytest.mark.parametrize("kind", ["gdb", "zip"])
def test_vector_container_keeps_all_layers_offline(
    mirror: tuple[MirrorWorker, psycopg.Connection, Path], kind: str
) -> None:
    """Read features from a copied geodatabase or nested Shapefile archive.

    Args:
        mirror: Isolated NAS, database and local store.
        kind: Format to generate with the real Catalog fixtures.
    """
    import fiona
    from eolab_app.catalog import filegeodatabase, zipped_shapefile
    from tests.test_catalog_filegeodatabase import create_representative_geodatabase
    from tests.test_catalog_zipped_shapefile import create_archive, write_shapefile

    worker, db, _ = mirror
    mount, root = worker.store.mount, worker.store.root
    if kind == "gdb":
        source = create_representative_geodatabase(mount)
        items = filegeodatabase.build_stac_items(mount, source)
    else:
        files = write_shapefile(mount / "input" / "roads.shp", (1, 2))
        source = create_archive(mount / "roads.zip", ((files, "nested"),))
        items = zipped_shapefile.build_stac_items(mount, source)
    assert items
    for item in items:
        _queue_dataset(worker, db, item)
    with patch.object(subprocess, "run", side_effect=subprocess.CalledProcessError(11, "rsync")) as run:
        assert worker.run_once(db)
        assert not worker.run_once(db)
        assert run.call_count == 1
    assert len(worker.store.status()["failures"]) == 1
    worker.store.request_resync()
    assert worker.run_once(db)
    assert not worker.run_once(db)
    expected_files = len(list(source.iterdir())) if kind == "gdb" else 1
    assert worker.store.status()["transfers"]["ready"]["files"] == expected_files
    mount.rename(mount.with_name("offline"))
    resolver = MountedVectorResolver(mount, local_data_path=root)
    for item in items:
        layer = resolver.resolve(item)
        assert layer.source_path.is_relative_to(root)
        if kind == "gdb":
            with fiona.open(layer.source_path, layer=layer.layer_name) as data:
                assert len(data) > 0
        else:
            with fiona.open(f"/vsizip/{{{layer.source_path}}}/{layer.layer_name}") as data:
                assert len(data) == 1


def test_vector_map_follows_completed_group_between_renders(
    mirror: tuple[MirrorWorker, psycopg.Connection, Path],
) -> None:
    """Switch an open store after the active render and recover a missing copy.

    Args:
        mirror: Isolated NAS, database and local store.
    """
    import json
    from eolab_app.vector.errors import VectorFeatureError
    from eolab_app.vector.geoserver import GeoServerVectorPublisher
    from eolab_app.vector.models import CatalogVectorRequest
    from eolab_app.vector.publication import VectorPublicationService
    from eolab_app.vector.sources import PublishedVectorRegistry
    from tests.test_vector_publication import StaticCatalog, VectorGeoServerScenario

    worker, db, _ = mirror
    mount, root = worker.store.mount, worker.store.root
    item, original = assessed_geopackage_item(mount)
    _queue_dataset(worker, db, item)
    scenario = VectorGeoServerScenario(item["id"])
    stores = []
    reject_update = True

    def rest(request: httpx2.Request) -> httpx2.Response:
        """Persist GeoServer connection settings for each real adapter request.

        Args:
            request: Private GeoServer REST request.

        Returns:
            Simulated server response preserving the configured native layer.
        """
        nonlocal reject_update
        path = request.url.path
        if request.method == "POST" and path.endswith("/datastores"):
            stores.append(json.loads(request.content))
        if path.endswith("/featuretypes.json"):
            return httpx2.Response(
                200, json={"featureTypes": {"featureType": [{"name": item["id"]}]}}
            )
        if stores and path.endswith(f"/datastores/{item['id']}.json"):
            if request.method == "PUT":
                if reject_update:
                    reject_update = False
                    return httpx2.Response(503)
                stores.append(json.loads(request.content))
            return httpx2.Response(200, json=stores[-1])
        return scenario(request)

    async def render() -> None:
        """Keep an existing style valid while the same source changes mounts."""
        async with httpx2.AsyncClient(transport=httpx2.MockTransport(rest)) as client:
            registry = PublishedVectorRegistry()
            resolver = MountedVectorResolver(mount, local_data_path=root)
            service = VectorPublicationService(
                StaticCatalog(item), resolver,
                GeoServerVectorPublisher(
                    client, "http://geoserver/geoserver", scan_root=mount, local_root=root
                ),
                registry, count_slots=LocalReadSlots(2),
            )
            request = CatalogVectorRequest(collectionId=item["collection"], itemId=item["id"])
            layer = await service.publish(request)
            names = (layer.layer_name,)
            approved = registry.require_current(layer.layer_name)
            async with service.use_mounted_layers(names):
                assert worker.run_once(db)
                assert len(stores) == 1
            local = resolver.resolve(item).source_path
            offline = mount.rename(mount.with_name("offline"))
            with pytest.raises(VectorFeatureError):
                async with service.use_mounted_layers(names):
                    pytest.fail("GeoServer rejected the switch")
            assert len(stores) == 1
            async with service.use_mounted_layers(names):
                assert str(local) in str(stores[-1])
                assert len(stores) == 2
            assert registry.require_current(layer.layer_name) == approved
            offline.rename(mount)
            local.unlink()
            async with service.use_mounted_layers(names):
                assert len(stores) == 3
                assert str(original) in str(stores[-1])

    asyncio.run(render())


def _review_scan(
    worker: MirrorWorker,
    *,
    publications: AsyncMock | None = None,
    protected: tuple[Path, ...] = (),
    incomplete: bool = False,
) -> dict[str, Any]:
    """Run source verification, real Catalog inventory and a cleanup decision.

    Args:
        worker: Deployment whose database and mount should be inspected.
        publications: Optional GeoServer inventory result.
        protected: Folders excluded because their discovery failed.
        incomplete: Signal a dataset indexing failure during this scan.

    Returns:
        Administrator view after the transaction commits.
    """
    review = CleanupReview(
        worker.store, worker.directories, worker.check_file,
        publications or AsyncMock(return_value=False),
    )
    plan = RemovalPlan(review.begin, review.commit)
    status = ReconciliationStatus()
    inventory = MissingItemReconciler(
        worker.store.mount, PgStacCatalogDatabase(), 3, review=plan
    )
    asyncio.run(plan.start())
    database = psycopg.conninfo.conninfo_to_dict(worker.store.conninfo)["dbname"]
    with patch.dict(os.environ, PGDATABASE=database):
        asyncio.run(inventory.reconcile(
            status, protected_paths=protected,
            source_paths=tuple(worker.store.mount / path for path in worker.directories),
        ))
    assert status.state == "completed", status.error
    plan.incomplete = incomplete
    asyncio.run(plan.commit(plan))
    return worker.store.status()["cleanup"]


def _age_report(db: psycopg.Connection) -> None:
    """Move the first observation back one day without manufacturing a second scan.

    Args:
        db: Disposable Catalog connection.
    """
    db.execute("UPDATE eolab_local.cleanup SET first_missing = first_missing - interval '24 hours'")


@pytest.mark.parametrize("outcome", ["remove", "returned", "linked-claim", "unknown-entry", "invalid-peer"])
def test_orphan_review_preserves_catalog_copies_and_requires_current_approval(
    mirror: tuple[MirrorWorker, psycopg.Connection, Path], outcome: str
) -> None:
    """Find lost queue records without mistaking a missing row for permission to delete.

    Args:
        mirror: Disposable deployment with real Catalog, scanner and copy worker.
        outcome: Normal removal, a returning alias or a changed claim directory at release.
    """
    worker, db, source = mirror
    store = worker.store
    (item, version), (_, current) = _queue_rasters(worker, db, source, 2)
    assert worker.run_once(db) and worker.run_once(db)
    saved = db.execute("SELECT content FROM pgstac.items WHERE id = %s", (item,)).fetchone()[0]
    db.execute("DELETE FROM eolab_local.transfers")
    assert _review_scan(worker)["orphan_count"] == 0
    db.execute("DELETE FROM pgstac.items WHERE id = %s", (item,))
    status = _review_scan(worker)
    assert not status["enabled"] and status["items"] == 0
    assert status["orphan_count"] == status["orphan_files"] == 1
    assert status["orphan_bytes"] == version.size_bytes
    assert version.published(store.root) and not worker.run_once(db)
    app = FastAPI()
    app.include_router(create_local_data_router(store, "test-password"))
    path = "/api/admin/local-data/cleanup"
    with TestClient(app) as client:
        assert client.get(path).status_code == 401
        client.auth = ("admin", "test-password")
        page = client.get(path)
        assert str(store.mount) not in page.text and "receipt" not in page.text
        assert page.json()["orphans"] == [{"version": version.key, "files": 1}]
        assert client.get(path + "?offset=50").json()["orphans"] == []
        approval = {"action": "approve_orphans", "review_id": page.json()["orphan_review_id"]}
        assert client.post(path, json=approval).status_code == 403
        client.headers["X-EOLab-Admin"] = "1"
        assert client.post(path, json=approval).status_code == 409
        assert store.decide_cleanup("enable", status["review_id"])
        assert not _review_scan(worker)["queued"]
        assert client.post(path, json={**approval, "review_id": str(status["review_id"])}).status_code == 409
        assert client.post(path, json=approval).status_code == 204
        assert not _review_scan(worker)["queued"]
        db.execute("UPDATE eolab_local.cleanup SET orphan_since = now() - interval '25 hours'")
        published = AsyncMock(return_value=True)
        assert not _review_scan(worker, publications=published)["queued"]
        published.assert_awaited_once_with({version.key})
        assert _review_scan(worker)["queued"] == 1
        assert client.post(path, json=approval).status_code == 409

    with local_reads():
        assert version.published(store.root)
        assert not worker.run_once(db)
        assert "reader" in store.status()["cleanup"]["blocked"]
    if outcome == "returned":
        _commit(db, {**saved, "id": "restored-under-another-name"})
    elif outcome != "remove":
        directory = receipt_directory(store.root, version.key)
        claim = directory / store.owner(db).hex
        if outcome == "unknown-entry":
            unexpected = directory / "unrelated.tmp"
            unexpected.touch()
        else:
            if outcome == "linked-claim":
                claim.unlink()
            unexpected = claim if outcome == "linked-claim" else directory / ("f" * 32)
            unexpected.symlink_to(source)
        db.execute("UPDATE eolab_local.retired SET next_attempt = now()")
        assert not worker.run_once(db)
        assert version.published(store.root) and claim.exists() and unexpected.exists()
        assert store.status()["cleanup"]["queued"] == 1
        unexpected.unlink()
        if outcome == "linked-claim":
            claim.touch()
    db.execute("UPDATE eolab_local.retired SET next_attempt = now()")
    assert worker.run_once(db)
    assert bool(version.published(store.root)) == (outcome == "returned")
    assert current.published(store.root) and version.source.is_file()
    assert store.status()["cleanup"]["queued"] == 0
    assert not _review_scan(worker)["orphan_count"]


def test_orphan_and_catalog_approvals_are_independent(
    mirror: tuple[MirrorWorker, psycopg.Connection, Path],
) -> None:
    """Keep mixed report pages ordered and preserve each decision's own blockers.

    Args:
        mirror: Local storage with one missing item and one lost Catalog record.
    """
    worker, db, source = mirror
    store = worker.store
    (item, version), (missing, current) = _queue_rasters(worker, db, source, 2)
    assert worker.run_once(db) and worker.run_once(db)
    db.execute("DELETE FROM pgstac.items WHERE id = %s", (item,))
    current.source.rename(current.source.with_suffix(".saved"))
    report = _review_scan(worker)
    assert report["items"] == report["orphan_count"] == 1
    assert store.cleanup_report(0)["items"][0]["item"] == missing
    page = store.cleanup_report(1)
    assert not page["items"] and page["orphans"] == [{"version": version.key, "files": 1}]
    assert store.decide_cleanup("enable", report["review_id"])
    assert store.decide_cleanup("approve_orphans", report["orphan_review_id"])
    db.execute("UPDATE eolab_local.cleanup SET orphan_since = now() - interval '25 hours'")
    blocked = _review_scan(worker, publications=AsyncMock(return_value=True))
    assert "GeoServer" in blocked["orphan_reason"] and not blocked["approved"]
    assert store.decide_cleanup("approve", report["review_id"])
    assert store.status()["cleanup"]["orphan_reason"] == blocked["orphan_reason"]
    assert store.decide_cleanup("pause", None)
    paused = store.status()["cleanup"]
    assert not paused["orphan_approved"] and not paused["approved"]
    assert not _review_scan(worker)["queued"]


def test_orphan_bytes_require_all_shared_links_and_verified_ownership(
    mirror: tuple[MirrorWorker, psycopg.Connection, Path],
) -> None:
    """Credit shared data once across a complete proposal and ignore foreign files.

    Args:
        mirror: Worker with a managed volume and real hard links.
    """
    worker, db, source = mirror
    store = worker.store
    member = source.with_name("shared.bin")
    member.write_bytes(b"a" * 41_000)
    versions = []
    for name in ("one", "two"):
        path = source.with_name(name + ".bin")
        path.write_bytes(b"b" * 128)
        asset = {"href": path.as_uri(), COPY_KEY: file_record(path, [path, member])}
        version = catalog_version(store.mount, asset)
        assert isinstance(version, LocalDataset)
        versions.append(version)
        _commit(db, {"collection": "datasets", "id": name, "assets": {"data": asset}})
        asyncio.run(store.items_written((("datasets", name),)))
        store.record_access((version.key,))
        assert worker.run_once(db)
    db.execute("DELETE FROM pgstac.items WHERE id = 'one'")
    first = _review_scan(worker)
    assert first["orphan_count"] == 1 and first["orphan_files"] == 2
    assert first["orphan_bytes"] == 128
    assert store.decide_cleanup("enable", first["review_id"])
    assert store.decide_cleanup("approve_orphans", first["orphan_review_id"])
    db.execute("DELETE FROM pgstac.items WHERE id = 'two'")
    both = _review_scan(worker)
    assert both["orphan_count"] == 2 and both["orphan_bytes"] == 41_256
    assert not both["orphan_approved"] and both["orphan_review_id"] != first["orphan_review_id"]
    unknown = store.root / "preserve"
    os.link(versions[0].directory(store.root) / member.name, unknown)
    assert _review_scan(worker)["orphan_bytes"] == 256
    receipt = receipt_directory(store.root, versions[0].key) / "files.json"
    receipt.write_text("not json")
    assert _review_scan(worker)["orphan_count"] == 1
    assert unknown.read_bytes() == member.read_bytes()


@pytest.mark.parametrize("queued", [False, True])
def test_orphan_review_resets_on_scan_failure_and_protects_other_sites(
    mirror: tuple[MirrorWorker, psycopg.Connection, Path],
    second_deployment: tuple[MirrorWorker, psycopg.Connection],
    queued: bool,
) -> None:
    """A gap in scan evidence or a peer's claim must stop unreferenced copy removal.

    Args:
        mirror: First database and NAS.
        second_deployment: Second Catalog with the same managed volume.
        queued: Whether the approved proposal reached the worker queue before the scan failed.
    """
    worker, db, source = mirror
    other, peer = second_deployment
    item = _admit(worker, db, source)
    assert worker.run_once(db)
    version = catalog_version(worker.store.mount, item["assets"]["data"])
    assert version is not None
    db.execute("DELETE FROM pgstac.items")
    report = _review_scan(worker)
    assert worker.store.decide_cleanup("enable", report["review_id"])
    assert worker.store.decide_cleanup("approve_orphans", report["orphan_review_id"])
    db.execute("UPDATE eolab_local.cleanup SET orphan_since = now() - interval '25 hours'")
    if queued:
        assert _review_scan(worker)["queued"] == 1
    incomplete = _review_scan(worker, incomplete=True)
    assert not incomplete["queued"] and not incomplete["orphan_approved"]
    assert "scan errors" in incomplete["orphan_reason"]
    if queued:
        assert incomplete["history"][0]["action"] == "scan_incomplete"
    assert not worker.run_once(db) and version.published(worker.store.root)
    updated = _review_scan(worker)
    assert updated["orphan_review_id"] != report["orphan_review_id"]
    assert worker.store.decide_cleanup("approve_orphans", updated["orphan_review_id"])
    db.execute("UPDATE eolab_local.cleanup SET orphan_since = now() - interval '25 hours'")
    marker = worker.store.mount / worker.check_file
    missing = marker.rename(marker.with_suffix(".offline"))
    with pytest.raises(OSError):
        _review_scan(worker)
    assert not worker.run_once(db)
    missing.rename(marker)
    assert not _review_scan(worker)["orphan_approved"]
    _admit(other, peer, source)
    assert other.run_once(peer)
    assert not _review_scan(worker)["orphan_count"]
    assert version.published(worker.store.root) is not None


def test_cleanup_requires_current_admin_review_and_two_verified_scans(
    mirror: tuple[MirrorWorker, psycopg.Connection, Path],
) -> None:
    """Keep the Catalog and copy intact through previews, stale approvals and failures.

    Args:
        mirror: Independent PostgreSQL database, mounted TIFF and copier.
    """
    worker, db, source = mirror
    item = _admit(worker, db, source)
    assert worker.run_once(db)
    version = catalog_version(worker.store.mount, item["assets"]["data"])
    assert version is not None
    local = version.published(worker.store.root)
    assert local is not None
    saved = source.rename(source.with_suffix(".saved"))
    report = _review_scan(worker)
    assert not report["enabled"] and report["items"] == report["files"] == 1
    assert report["size_bytes"] == local.stat().st_size and report["checked_at"]
    _age_report(db)
    assert _review_scan(worker)["items"] == 1
    assert not worker.run_once(db)
    assert db.execute("SELECT count(*) FROM pgstac.items").fetchone() == (1,)

    app = FastAPI()
    app.include_router(create_local_data_router(worker.store, "test-password"))
    path = "/api/admin/local-data/cleanup"
    with TestClient(app) as client:
        assert client.get(path).status_code == 401
        client.auth = ("admin", "test-password")
        page = client.get(path)
        assert page.status_code == 200 and "no-store" in page.headers["cache-control"]
        assert page.json()["items"] == [{
            "item": item["id"], "collection": item["collection"], "missing": True,
            "paths": [local.relative_to(worker.store.root).as_posix()],
        }]
        assert client.get(path + "?offset=50").json()["items"] == []
        request = {"action": "enable", "review_id": page.json()["review_id"]}
        assert client.post(path, json=request).status_code == 403
        client.headers["X-EOLab-Admin"] = "1"
        assert client.post(path, json={**request, "path": "file"}).status_code == 422
        assert client.post(path, json=request).status_code == 204
        assert "10%" in _review_scan(worker)["reason"]
        assert db.execute("SELECT count(*) FROM pgstac.items").fetchone() == (1,)
        request["action"] = "approve"
        assert client.post(path, json=request).status_code == 204
        saved.rename(source)
        assert _review_scan(worker)["items"] == 0
        source.unlink()
        changed = _review_scan(worker)
        assert not changed["approved"] and changed["review_id"] != report["review_id"]
        assert client.post(path, json=request).status_code == 409
        request["review_id"] = str(changed["review_id"])
        assert client.post(path, json=request).status_code == 204
        assert "24 hours" in _review_scan(worker)["reason"]
        _age_report(db)
        assert not worker.run_once(db) and local.exists()
        assert client.post(path, json={"action": "pause"}).status_code == 204
        assert not _review_scan(worker)["enabled"]
        assert client.post(path, json={**request, "action": "enable"}).status_code == 204
        assert client.post(path, json=request).status_code == 204

    for unavailable in (AsyncMock(return_value=True), AsyncMock(side_effect=OSError)):
        assert "GeoServer" in _review_scan(worker, publications=unavailable)["reason"]
        unavailable.assert_awaited_once_with({version.key})
    db.execute("DROP TABLE pgstac.search_wheres")
    with pytest.raises(psycopg.errors.UndefinedTable):
        _review_scan(worker)
    assert db.execute("SELECT count(*) FROM pgstac.items").fetchone() == (1,)
    assert not worker.run_once(db) and local.exists()
    restarted = _review_scan(worker)
    assert restarted["queued"] == 0 and not restarted["approved"]
    assert "24 hours" in restarted["reason"]


def test_cleanup_defers_active_reads_and_rechecks_tickets_on_restart(
    mirror: tuple[MirrorWorker, psycopg.Connection, Path],
) -> None:
    """Retire exactly ten percent without bulk approval and retry after a read.

    Args:
        mirror: Temporary database and separate mounts for real rsync transfers.
    """
    worker, db, source = mirror
    queued = _queue_rasters(worker, db, source, 10)
    for _ in queued:
        assert worker.run_once(db)
    _, version = queued[0]
    admitted = db.execute("SELECT content FROM pgstac.items WHERE id = %s", (queued[0][0],)).fetchone()[0]
    original = version.source.rename(source.with_suffix(".saved"))
    report = _review_scan(worker)
    assert report["items"] == 1 and report["total"] == 10
    assert worker.store.decide_cleanup("enable", report["review_id"])
    _age_report(db)
    assert _review_scan(worker)["queued"] == 1
    assert db.execute("SELECT count(*) FROM pgstac.items").fetchone() == (9,)
    with local_reads():
        local = version.published(worker.store.root)
        assert local is not None
        assert not worker.run_once(db)
        assert "reader" in worker.store.status()["cleanup"]["blocked"]
        assert local.read_bytes() == original.read_bytes()
    marker = worker.store.mount / worker.check_file
    missing = marker.rename(marker.with_suffix(".absent"))
    db.execute("UPDATE eolab_local.retired SET next_attempt = now()")
    assert not worker.run_once(db) and local.exists()
    missing.rename(marker)
    worker.store.resync(db)
    db.execute("UPDATE eolab_local.retired SET next_attempt = now()")
    assert worker.run_once(db)
    assert not local.exists()
    outcome = worker.store.status()["cleanup"]
    assert outcome["queued"] == 0 and outcome["history"][0]["action"] == "removed"
    assert outcome["history"][0]["size_bytes"] == original.stat().st_size
    assert all(v.published(worker.store.root) for _, v in queued[1:])
    _commit(db, admitted)
    key = ((admitted["collection"], admitted["id"]),)
    asyncio.run(worker.store.items_written(key))
    assert db.execute(
        "SELECT state FROM eolab_local.transfers WHERE item_id = %s", (admitted["id"],)
    ).fetchone() == ("on_demand",)
    original.rename(version.source)
    restored = build_stac_item(worker.store.mount, version.source)
    _commit(db, restored)
    asyncio.run(worker.store.items_written(key))
    current = catalog_version(worker.store.mount, restored["assets"]["data"])
    assert current is not None and not worker.run_once(db)
    worker.store.record_access((current.key,))
    assert worker.run_once(db) and current.published(worker.store.root)


def test_cleanup_releases_only_the_last_deployments_claim(
    mirror: tuple[MirrorWorker, psycopg.Connection, Path],
    second_deployment: tuple[MirrorWorker, psycopg.Connection],
) -> None:
    """Require both Catalogs to retire a shared copy, even after one restarts.

    Args:
        mirror: First database and NAS.
        second_deployment: Second Catalog with the same managed volume.
    """
    first, db, source = mirror
    other, peer = second_deployment
    item = _admit(first, db, source)
    _admit(other, peer, source)
    assert first.run_once(db) and other.run_once(peer)
    version = catalog_version(first.store.mount, item["assets"]["data"])
    assert version is not None
    local = version.published(first.store.root)
    assert local is not None
    source.unlink()
    for worker, connection in ((first, db), (other, peer)):
        report = _review_scan(worker)
        assert report["size_bytes"] == (0 if worker is first else local.stat().st_size)
        assert worker.store.decide_cleanup("enable", report["review_id"])
        assert worker.store.decide_cleanup("approve", report["review_id"])
        _age_report(connection)
        assert _review_scan(worker)["queued"] == 1
        assert worker.run_once(connection)
        assert local.exists() is (worker is first)
    assert first.store.status()["cleanup"]["history"][0]["action"] == "shared"


def test_cleanup_resets_evidence_on_mount_scope_and_inventory_failures(
    mirror: tuple[MirrorWorker, psycopg.Connection, Path],
) -> None:
    """Never carry permission to delete through a failed scan or changed share.

    Args:
        mirror: Temporary NAS, mirror and disposable database.
    """
    worker, db, source = mirror
    item = _admit(worker, db, source)
    assert worker.run_once(db)
    version = catalog_version(worker.store.mount, item["assets"]["data"])
    assert version is not None
    local = version.published(worker.store.root)
    assert local is not None
    source.unlink()
    mount = worker.store.mount
    marker = mount / worker.check_file
    assert not _review_scan(worker, protected=(mount,))["items"]
    first = _review_scan(worker)
    assert worker.store.decide_cleanup("enable", first["review_id"])
    assert worker.store.decide_cleanup("approve", first["review_id"])
    _age_report(db)
    review = CleanupReview(worker.store, worker.directories, worker.check_file, AsyncMock())
    plan = RemovalPlan(review.begin, review.commit)
    asyncio.run(plan.start())
    plan.missing.add((item["collection"], item["id"]))
    offline = marker.rename(mount.parent / "unmounted")
    with pytest.raises(OSError):
        asyncio.run(plan.commit(plan))
    with pytest.raises(OSError):
        asyncio.run(plan.start())
    assert not worker.store.decide_cleanup("approve", first["review_id"])
    assert worker.store.cleanup_report(0)["items"] == []
    marker.touch()
    wrong = _review_scan(worker)
    assert not wrong["enabled"] and not wrong["approved"]
    assert wrong["review_id"] != first["review_id"]
    offline.replace(marker)
    assert not _review_scan(worker)["enabled"]
    folder = mount / "subset"
    folder.mkdir()
    narrower = replace(worker, directories=(Path("subset"),))
    assert _review_scan(narrower)["items"] == 0
    restored = _review_scan(worker)
    assert restored["review_id"] != first["review_id"]
    with patch("eolab_app.local_data.review.source_absent", side_effect=PermissionError):
        with pytest.raises(PermissionError):
            _review_scan(worker)
    assert worker.store.status()["cleanup"]["scanning"]
    assert not worker.run_once(db)
    assert local.exists() and db.execute("SELECT count(*) FROM pgstac.items").fetchone() == (1,)


@pytest.mark.parametrize("change", ["return", "replace", "remove"])
def test_cleanup_removes_only_verified_dataset_members(
    mirror: tuple[MirrorWorker, psycopg.Connection, Path], change: str,
) -> None:
    """Preserve neighbors, replacements and sources returning before worker cleanup.

    Args:
        mirror: Temporary mounts and running copier.
        change: Filesystem change between Catalog retirement and worker execution.
    """
    worker, db, _ = mirror
    mount, root = worker.store.mount, worker.store.root
    item, path = assessed_shapefile_item(mount)
    _queue_dataset(worker, db, item)
    assert worker.run_once(db)
    version = catalog_version(mount, item["assets"]["shp"])
    assert version is not None
    local = version.published(root)
    assert local is not None
    neighbor = local.with_name("unrelated.txt")
    neighbor.write_text("keep this")
    original = path.rename(path.with_suffix(".saved"))
    report = _review_scan(worker)
    assert report["files"] >= 4 and report["size_bytes"] > 0
    assert worker.store.decide_cleanup("enable", report["review_id"])
    assert worker.store.decide_cleanup("approve", report["review_id"])
    _age_report(db)
    assert _review_scan(worker)["queued"] == 1
    if change == "return":
        original.rename(path)
        assert worker.run_once(db) and local.exists()
        assert worker.store.status()["cleanup"]["history"][0]["action"] == "cancelled"
    elif change == "replace":
        local.rename(local.with_suffix(".old"))
        local.write_text("replacement")
        assert not worker.run_once(db)
        assert local.read_text() == "replacement"
        assert worker.store.status()["cleanup"]["blocked"]
    else:
        assert worker.run_once(db)
        assert list(local.parent.iterdir()) == [neighbor]
        assert not any(path.is_file() for path in (root / "objects").rglob("*"))
    assert neighbor.read_text() == "keep this"
    assert path.with_suffix(".dbf").exists()

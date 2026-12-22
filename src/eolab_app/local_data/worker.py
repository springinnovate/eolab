"""Copy one admitted, standalone GeoTIFF at a time into private local staging."""

import logging
import os
import stat
import subprocess
import time
from dataclasses import dataclass
from pathlib import Path

import psycopg
from rasterio.errors import RasterioError

from eolab_app.local_data.store import MirrorStore, catalog_version
from eolab_app.raster.catalog_contract import MOUNTED_GEOTIFF_COLLECTION_ID
from eolab_app.raster.local_data import LocalGeoTiff
from eolab_app.raster.reader import open_raster_data
from eolab_app.raster.source_contract import require_signed_raster_dependencies
from eolab_app.raster.source_identity import RasterSourceIdentity
from eolab_app.scan_source import (
    local_data_from_environment,
    scan_directories_from_environment,
    verify_scan_source,
)


def _standalone(source: Path) -> bool:
    """Check the dependencies used by ordinary raster readers.

    Args:
        source: Confined, admitted source path.

    Returns:
        Whether this single file contains the required raster data and metadata.

    Raises:
        RasterioError: If the raster cannot be opened.
    """
    with open_raster_data(source) as dataset:
        try:
            require_signed_raster_dependencies(dataset, source)
        except ValueError:
            return False
        return dataset.driver == "GTiff"


@dataclass(frozen=True)
class MirrorWorker:
    """Serialize transfers under a PostgreSQL session lock shared by replicas.

    Attributes:
        store: Dedicated local destination and durable work queue.
        directories: Configured scan directories relative to the NAS mount.
        check_file: Required read-only check path on the same mount.
    """

    store: MirrorStore
    directories: tuple[Path, ...]
    check_file: str

    def start(self, db: psycopg.Connection) -> bool:
        """Recover interrupted work only after claiming exclusive copy ownership.

        Args:
            db: Autocommit session kept open for the worker's lifetime.

        Returns:
            False when another replica owns the queue.

        Raises:
            psycopg.Error: If the worker cannot acquire a session or recover work.
        """
        if not db.execute(
            "SELECT pg_try_advisory_lock(hashtext('eolab_local.transfers'))"
        ).fetchone()[0]:
            return False
        self.store.resync(db)
        return True

    def run_once(self, db: psycopg.Connection) -> bool:
        """Process at most one current transfer without holding a transaction open.

        Args:
            db: Autocommit session owning the worker lock.

        Returns:
            Whether there is work to continue immediately.
        """
        (requested,) = db.execute(
            "SELECT resync_requested FROM eolab_local.progress"
        ).fetchone()
        if requested:
            self.store.resync(db)
        row = db.execute(
            """UPDATE eolab_local.transfers AS t SET state = 'copying', failure = NULL
               WHERE item_id = (
                   SELECT item_id FROM eolab_local.transfers
                   WHERE state IN ('pending', 'failed') AND next_attempt <= now()
                   ORDER BY next_attempt, item_id LIMIT 1
               ) RETURNING item_id, version"""
        ).fetchone()
        if not row:
            return False
        item_id, key = row
        version = self._current(db, item_id)
        if version is None or version.key != key:
            self._finish(db, item_id, key, "skipped")
            return True
        try:
            verify_scan_source(
                self.store.mount, self.directories, check_file=self.check_file
            )
        except OSError:
            self._finish(db, item_id, key, "failed", "Scan source unavailable")
            return False
        try:
            self._copy(db, item_id, version)
        except (
            OSError,
            ValueError,
            RuntimeError,
            RasterioError,
            subprocess.SubprocessError,
        ) as error:
            reason = "Transfer failed"
            if isinstance(error, OSError) and error.errno:
                reason = os.strerror(error.errno)
            elif isinstance(error, subprocess.CalledProcessError):
                reason = f"rsync exited with code {error.returncode}"
            self._finish(db, item_id, key, "failed", reason)
        return True

    def _current(self, db: psycopg.Connection, item_id: str) -> LocalGeoTiff | None:
        """Read the committed version, retaining a lock during final publication.

        Args:
            db: Worker connection, inside a transaction for final publication.
            item_id: Mounted GeoTIFF Item identifier.

        Returns:
            The current Catalog identity or None if retired or ineligible.
        """
        row = db.execute(
            """SELECT content->'assets'->'data' FROM pgstac.items
               WHERE collection = %s AND id = %s FOR SHARE""",
            (MOUNTED_GEOTIFF_COLLECTION_ID, item_id),
        ).fetchone()
        return catalog_version(self.store.mount, row[0]) if row else None

    def _finish(
        self,
        db: psycopg.Connection,
        item_id: str,
        key: str,
        state: str,
        failure: str | None = None,
    ) -> bool:
        """Complete an attempt only while it still owns the queued version.

        Args:
            db: Worker session.
            item_id: Catalog identifier owning the transfer.
            key: Version claimed before copying.
            state: Outcome of this attempt.
            failure: Optional path-free reason for the administrator.

        Returns:
            Whether this attempt still owned the version and updated its state.
        """
        return (
            db.execute(
                """UPDATE eolab_local.transfers
               SET state = %s, failure = %s, next_attempt = now() + interval '5 minutes'
               WHERE item_id = %s AND version = %s AND state = 'copying'""",
                (state, failure, item_id, key),
            ).rowcount
            == 1
        )

    def _copy(
        self, db: psycopg.Connection, item_id: str, version: LocalGeoTiff
    ) -> None:
        """Admit the source, stage bytes privately, then publish the current version.

        Args:
            db: Session owning the transfer queue.
            item_id: Current Catalog Item identifier.
            version: Claimed source identity and confined path.

        Raises:
            OSError: If storage fails or the transfer is incomplete.
            subprocess.CalledProcessError: If rsync did not complete successfully.
            psycopg.Error: If the database cannot confirm the current version.
        """
        root, mount = self.store.root, self.store.mount
        source = version.source
        if (
            source.resolve(strict=True) != source
            or not source.is_file()
            or not any(source.is_relative_to(mount / path) for path in self.directories)
            or not _standalone(source)
        ):
            self._finish(db, item_id, version.key, "skipped")
            return
        # Validate admission to the copier once. Readers trust Catalog identity.
        if RasterSourceIdentity.read(source) != version.identity:
            self._finish(db, item_id, version.key, "failed", "Source needs a new scan")
            return
        if root.resolve(strict=True) != root or root.samefile(mount):
            raise OSError("Invalid local mount")
        if version.published(root):
            self._finish(db, item_id, version.key, "ready")
            return
        destination = version.destination(root)
        for folder in (destination.parent.parent, destination.parent):
            folder.mkdir(exist_ok=True)
            if not stat.S_ISDIR(folder.lstat().st_mode):
                raise OSError("Invalid local directory")
        # There is a single writer. Reclaim only its unpublished staging file
        # after an abrupt shutdown, never an object visible to readers.
        stage = destination.parent.parent / ".transfer.part"
        stage.unlink(missing_ok=True)
        with stage.open("xb"):
            pass
        try:
            subprocess.run(
                ["rsync", "--inplace", "--ignore-times", "--", str(source), str(stage)],
                check=True,
            )
            if stage.stat().st_size != version.identity.size_bytes:
                raise OSError("Incomplete transfer")
            with db.transaction():
                if self._current(db, item_id) != version:
                    self._finish(db, item_id, version.key, "skipped")
                elif self._finish(db, item_id, version.key, "ready"):
                    os.replace(stage, destination)
        finally:
            stage.unlink(missing_ok=True)


def main() -> None:
    """Exit on disabled installations or run one restartable background copier."""
    root = local_data_from_environment()
    if root is None:
        return
    worker = MirrorWorker(
        MirrorStore(Path(os.environ["SCAN_MOUNT_PATH"]), root),
        scan_directories_from_environment(),
        os.environ["SCAN_CHECK_FILE"],
    )
    with psycopg.connect(autocommit=True) as db:
        while not worker.start(db):
            time.sleep(10)
        logging.info("Local GeoTIFF worker started")
        while True:
            if not worker.run_once(db):
                time.sleep(5)


if __name__ == "__main__":
    main()

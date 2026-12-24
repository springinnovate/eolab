"""Copy one admitted, standalone GeoTIFF at a time into private local staging."""

import logging
import os
import re
import stat
import subprocess
import time
from collections.abc import Iterator
from contextlib import contextmanager
from dataclasses import dataclass
from pathlib import Path
from uuid import uuid4

import psycopg
from rasterio.errors import RasterioError

from eolab_app.local_data.store import MirrorStore, catalog_version
from eolab_app.raster.catalog_contract import MOUNTED_GEOTIFF_COLLECTION_ID
from eolab_app.raster.local_data import LocalGeoTiff
from eolab_app.raster.reader import open_raster_data
from eolab_app.raster.source_contract import require_signed_raster_dependencies
from eolab_app.raster.source_identity import RasterSourceIdentity
from eolab_app.scan_source import verify_scan_source

_MAX_PRIORITY_STREAK = 3


@contextmanager
def _exclusive_writer(root: Path) -> Iterator[None]:
    """Serialize one transfer across independent databases on the same host.

    Args:
        root: Shared local directory mounted by every participating worker.

    Yields:
        Exclusive access to staging and publication. Closing the descriptor or
        exiting the process releases the lock, including after a failed copy.

    Raises:
        OSError: If the root is invalid or its filesystem cannot provide locking.
    """
    # Only the Linux copy worker needs flock. Bind mounts share the directory
    # inode even when different containers use different names for it.
    import fcntl

    if root.resolve(strict=True) != root:
        raise OSError("Invalid local mount")
    descriptor = os.open(root, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        fcntl.flock(descriptor, fcntl.LOCK_EX)
        yield
    finally:
        os.close(descriptor)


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
    """Own one database queue and coordinate publication with other deployments.

    Attributes:
        store: Local destination and this deployment's independent work queue.
        directories: Configured scan directories relative to the NAS mount.
        check_file: Required read-only check path on the same mount.
        bandwidth_mib_per_sec: Limit for this worker's rsync transfers in MiB/s.
            None leaves copies unlimited.
    """

    store: MirrorStore
    directories: tuple[Path, ...]
    check_file: str
    bandwidth_mib_per_sec: int | None = None

    def run(self) -> None:
        """Process transfers until shutdown or loss of the database session.

        Raises:
            psycopg.Error: If session ownership is lost. Compose restarts the
                worker and the next session recovers outstanding transfers.
        """
        with psycopg.connect(self.store.conninfo, autocommit=True) as db:
            while not self.start(db):
                time.sleep(10)
            logging.info("Local GeoTIFF worker started")
            while True:
                if not self.run_once(db):
                    time.sleep(5)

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
        """Copy one due file, reserving every fourth turn for the oldest eligible file.

        Claim the file and record the turn together before waiting for the
        shared directory. No transaction stays open during the transfer.

        Args:
            db: Autocommit session owning the worker lock.

        Returns:
            Whether there is work to continue immediately.

        Raises:
            psycopg.Error: If the queue cannot claim or record the transfer.
        """
        requested, streak = db.execute(
            "SELECT resync_requested, priority_streak FROM eolab_local.progress"
        ).fetchone()
        if requested:
            self.store.resync(db)
        # Lock the selected version until the claim completes so a concurrent
        # scan cannot transfer an old request's priority to replacement bytes.
        prefer_recent = streak < _MAX_PRIORITY_STREAK
        row = db.execute(
            """WITH claimed AS (
                   UPDATE eolab_local.transfers SET state = 'copying', failure = NULL
                   WHERE item_id = coalesce(
                       (SELECT item_id FROM eolab_local.transfers
                        WHERE %s AND requested_at IS NOT NULL
                          AND state IN ('pending', 'failed') AND next_attempt <= now()
                        ORDER BY requested_at DESC, item_id LIMIT 1 FOR UPDATE),
                       (SELECT item_id FROM eolab_local.transfers
                        WHERE state IN ('pending', 'failed') AND next_attempt <= now()
                        ORDER BY next_attempt, item_id LIMIT 1 FOR UPDATE)
                   ) RETURNING item_id, version, requested_at
               )
               UPDATE eolab_local.progress
               SET priority_streak = CASE WHEN claimed.requested_at IS NULL THEN 0 ELSE %s END
               FROM claimed RETURNING claimed.item_id, claimed.version""",
            (prefer_recent, streak + 1 if prefer_recent else 0),
        ).fetchone()
        if not row:
            return False
        item_id, key = row
        try:
            # Never hold a database transaction while waiting for a peer.
            with _exclusive_writer(self.store.root):
                return self._sync_claim(db, item_id, key)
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

    def _sync_claim(self, db: psycopg.Connection, item_id: str, key: str) -> bool:
        """Recheck the queue's Catalog and shared files after gaining the lock.

        Args:
            db: Session owning this deployment's queue.
            item_id: Claimed Catalog Item identifier.
            key: Version queued before waiting for the local directory.

        Returns:
            False to pause the worker when the share is unavailable.

        Raises:
            OSError: If the local store or source cannot serve the transfer.
            subprocess.CalledProcessError: If rsync fails.
            psycopg.Error: If the transfer cannot be recorded.
        """
        version = self._current(db, item_id)
        if version is None or version.key != key:
            self._finish(db, item_id, key, "skipped")
            return True
        if version.published(self.store.root):
            self._finish(db, item_id, key, "ready")
            return True
        try:
            verify_scan_source(
                self.store.mount, self.directories, check_file=self.check_file
            )
        except OSError:
            self._finish(db, item_id, key, "failed", "Scan source unavailable")
            return False
        self._copy(db, item_id, version)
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
        """Record this attempt and clear priority only for the version it claimed.

        Args:
            db: Worker session.
            item_id: Catalog identifier owning the transfer.
            key: Version claimed before copying.
            state: Outcome of this attempt.
            failure: Optional path-free reason for the administrator.

        Returns:
            Whether this attempt still owned the version and updated its state.

        Raises:
            psycopg.Error: If the queue cannot record the result.
        """
        return (
            db.execute(
                """UPDATE eolab_local.transfers
               SET state = %s, failure = %s, requested_at = NULL,
                   next_attempt = now() + interval '5 minutes'
               WHERE item_id = %s AND version = %s AND state = 'copying'""",
                (state, failure, item_id, key),
            ).rowcount
            == 1
        )

    def _copy(
        self, db: psycopg.Connection, item_id: str, version: LocalGeoTiff
    ) -> None:
        """Stage the admitted file at this worker's rate and publish it if still current.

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
        if root.samefile(mount):
            raise OSError("Invalid local mount")
        destination = version.destination(root)
        staging = destination.parent.parent / ".staging"
        for folder in (destination.parent.parent, destination.parent, staging):
            folder.mkdir(exist_ok=True)
            if not stat.S_ISDIR(folder.lstat().st_mode):
                raise OSError("Invalid local directory")
        # With the directory lock held, only abandoned transfers can remain.
        # Never visit published shards or remove unrelated temporary files.
        for part in staging.iterdir():
            if re.fullmatch(r"eolab-[0-9a-f]{32}\.part", part.name) and stat.S_ISREG(
                part.lstat().st_mode
            ):
                part.unlink()
        stage = staging / f"eolab-{uuid4().hex}.part"
        with stage.open("xb"):
            pass
        try:
            command = ["rsync", "--inplace", "--ignore-times"]
            if self.bandwidth_mib_per_sec is not None:
                command.append(f"--bwlimit={self.bandwidth_mib_per_sec * 1024}")
            command.extend(["--", str(source), str(stage)])
            subprocess.run(command, check=True)
            if stage.stat().st_size != version.identity.size_bytes:
                raise OSError("Incomplete transfer")
            with db.transaction():
                if self._current(db, item_id) != version:
                    self._finish(db, item_id, version.key, "skipped")
                elif self._finish(db, item_id, version.key, "ready"):
                    os.replace(stage, destination)
        finally:
            stage.unlink(missing_ok=True)

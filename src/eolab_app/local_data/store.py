"""PostgreSQL transfer queue populated from committed, private Catalog assets."""

import asyncio
import logging
import shutil
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import psycopg

from eolab_app.catalog.asset_access import get_asset_source_href
from eolab_app.raster.catalog_contract import MOUNTED_GEOTIFF_COLLECTION_ID
from eolab_app.raster.local_data import LocalGeoTiff

_COLLECTION = MOUNTED_GEOTIFF_COLLECTION_ID
_UPSERT = """
    INSERT INTO eolab_local.transfers AS t (item_id, version, size_bytes, state)
    VALUES (%s, %s, %s, %s)
    ON CONFLICT (item_id) DO UPDATE SET
        version = excluded.version, size_bytes = excluded.size_bytes,
        state = excluded.state, failure = NULL,
        next_attempt = CASE WHEN t.version = excluded.version AND t.state = 'pending'
                            THEN t.next_attempt ELSE now() END,
        requested_at = CASE WHEN t.version = excluded.version AND excluded.state = 'pending'
                            THEN t.requested_at END
    WHERE CASE WHEN %s THEN t.version = %s
               ELSE t.version <> excluded.version OR t.state = 'skipped' END
"""


def catalog_version(mount: Path, asset: object) -> LocalGeoTiff | None:
    """Read a stored data asset using the same private address as readers.

    Args:
        mount: Authoritative NAS root.
        asset: Data asset from the private pgSTAC projection.

    Returns:
        The version eligible for copying, or None for unsupported assets.
    """
    if isinstance(asset, dict) and (href := get_asset_source_href(asset)):
        return LocalGeoTiff.from_asset(mount, asset, href)
    return None


@dataclass(frozen=True)
class MirrorStore:
    """Keep transfer bookkeeping separate from Catalog availability and writes.

    Attributes:
        mount: Authoritative read-only NAS root used to interpret Catalog URIs.
        root: Local object store shared with application readers.
        conninfo: PostgreSQL connection string, empty to use deployment settings.
    """

    mount: Path
    root: Path
    conninfo: str = ""

    def prioritize_copy(self, item_id: str, version: str) -> None:
        """Move a waiting version ahead of ordinary copies without changing its retry time.

        Run after the map response. A queue outage leaves the published layer
        usable and the worker can still copy the file in its normal turn.

        Args:
            item_id: Authorized mounted GeoTIFF Catalog item.
            version: Opaque version key used for the successful publication.
        """
        try:
            with psycopg.connect(
                self.conninfo, connect_timeout=2, options="-c statement_timeout=2000"
            ) as db:
                db.execute(
                    """UPDATE eolab_local.transfers AS t
                       SET requested_at = statement_timestamp()
                       WHERE item_id = %s AND version = %s
                         AND state IN ('pending', 'failed')
                         AND EXISTS (SELECT FROM pgstac.items
                                     WHERE collection = %s AND id = t.item_id)""",
                    (item_id, version, _COLLECTION),
                )
        except psycopg.Error:
            logging.getLogger(__name__).exception(
                "Could not prioritize the local GeoTIFF copy."
            )

    async def items_written(self, keys: tuple[tuple[str, str], ...]) -> None:
        """Queue each committed batch without waiting for file transfers.

        Args:
            keys: Catalog identities published by the scanner.
        """
        ids = [item for collection, item in keys if collection == _COLLECTION]
        if ids:
            await self._record(ids)

    async def scan_completed(self) -> None:
        """Retire requests for removed items after a verified, reconciled scan."""
        await self._record(None)

    async def _record(self, ids: list[str] | None) -> None:
        """Keep an auxiliary queue failure from failing a successful Catalog write.

        Args:
            ids: Just-published IDs, or None for the final scan notification.
        """
        try:
            await asyncio.to_thread(self._write, ids)
        except psycopg.Error:
            logging.getLogger(__name__).exception(
                "Local copy progress is unavailable. Resync to recover missed items."
            )

    def _write(self, ids: list[str] | None) -> None:
        """Retire obsolete requests and record scan success, or queue a committed batch.

        Args:
            ids: Published GeoTIFF IDs, or None for the final scan notification.

        Raises:
            psycopg.Error: If progress cannot be persisted.
        """
        with psycopg.connect(self.conninfo, connect_timeout=5) as db:
            if ids is None:
                db.execute(
                    """UPDATE eolab_local.transfers AS t
                       SET requested_at = NULL, state = 'skipped'
                       WHERE requested_at IS NOT NULL AND state IN ('pending', 'failed')
                         AND NOT EXISTS (SELECT FROM pgstac.items
                                         WHERE collection = %s AND id = t.item_id)""",
                    (_COLLECTION,),
                )
                db.execute("UPDATE eolab_local.progress SET last_healthy_scan = now()")
                return
            rows = db.execute(
                """SELECT id, content->'assets'->'data', NULL FROM pgstac.items
                   WHERE collection = %s AND id = ANY(%s)""",
                (_COLLECTION, ids),
            )
            self._enqueue(db, rows.fetchall(), repair=False)

    def _enqueue(
        self,
        db: psycopg.Connection,
        rows: list[tuple[str, object, str | None]],
        *,
        repair: bool,
    ) -> None:
        """Deduplicate scanner writes or rebuild progress from local publications.

        Args:
            db: Queue connection owned by the caller.
            rows: Catalog IDs, private data assets and observed transfer versions.
            repair: Recover state from local files during worker resync.
        """
        changes = []
        for item_id, asset, queued_version in rows:
            version = catalog_version(self.mount, asset)
            if version is not None:
                ready = repair and version.published(self.root) is not None
                changes.append(
                    (
                        item_id,
                        version.key,
                        version.identity.size_bytes,
                        "ready" if ready else "pending",
                        repair,
                        queued_version,
                    )
                )
        with db.cursor() as cursor:
            cursor.executemany(_UPSERT, changes)

    def resync(self, db: psycopg.Connection) -> None:
        """Recover interrupted work and missing files without extracting metadata.

        Args:
            db: Autocommit connection holding the worker's exclusive session lock.
        """
        db.execute("UPDATE eolab_local.progress SET resync_requested = false")
        after = ""
        while True:
            # Compare against the observed queue version at write time. A scan
            # can supersede this snapshot while the worker checks local files.
            rows = db.execute(
                """SELECT id, content->'assets'->'data', t.version
                   FROM pgstac.items LEFT JOIN eolab_local.transfers t ON t.item_id = id
                   WHERE collection = %s AND id > %s ORDER BY id LIMIT 250""",
                (_COLLECTION, after),
            ).fetchall()
            if not rows:
                break
            self._enqueue(db, rows, repair=True)
            after = rows[-1][0]

    def request_resync(self) -> None:
        """Coalesce administrator requests until the worker takes the next one."""
        with psycopg.connect(self.conninfo) as db:
            db.execute("UPDATE eolab_local.progress SET resync_requested = true")

    def status(self) -> dict[str, Any]:
        """Read progress for current items, with path-free failure details.

        Returns:
            Counts and sizes by state, latest healthy scan, resync request,
            up to 20 failures and local disk capacity if accessible.

        Raises:
            psycopg.Error: If queue or Catalog progress cannot be read.
        """
        with psycopg.connect(self.conninfo) as db:
            last_scan, requested = db.execute(
                "SELECT last_healthy_scan, resync_requested FROM eolab_local.progress"
            ).fetchone()
            counts = db.execute(
                """SELECT state, count(*), sum(size_bytes)::bigint
                   FROM eolab_local.transfers JOIN pgstac.items
                     ON collection = %s AND id = item_id GROUP BY state""",
                (_COLLECTION,),
            ).fetchall()
            failures = db.execute(
                """SELECT item_id, failure FROM eolab_local.transfers JOIN pgstac.items
                     ON collection = %s AND id = item_id
                   WHERE state = 'failed' ORDER BY next_attempt DESC LIMIT 20""",
                (_COLLECTION,),
            ).fetchall()
        try:
            disk = shutil.disk_usage(self.root)._asdict()
        except OSError:
            disk = None
        return {
            "last_healthy_scan": last_scan,
            "resync_requested": requested,
            "disk_bytes": disk,
            "transfers": {
                state: {"files": n, "bytes": size} for state, n, size in counts
            },
            "failures": [
                {"item_id": item, "reason": reason} for item, reason in failures
            ],
        }

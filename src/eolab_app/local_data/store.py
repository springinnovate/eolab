"""PostgreSQL transfer queue populated from committed, private Catalog assets."""

import asyncio
import logging
import shutil
import sqlite3
from dataclasses import dataclass
from pathlib import Path
from typing import Any
from uuid import UUID

import psycopg
from psycopg.rows import dict_row

from eolab_app.catalog.asset_access import get_asset_source_href
from eolab_app.local_data.datasets import CopyTotals, disk_reserve_bytes, observation_paths
from eolab_app.mounted_data import COPY_KEY, LocalDataset
from eolab_app.raster.catalog_contract import MOUNTED_GEOTIFF_COLLECTION_ID
from eolab_app.raster.local_data import LocalGeoTiff
from eolab_infrastructure.local_reads import receipt_directory

_COLLECTION = MOUNTED_GEOTIFF_COLLECTION_ID
_UPSERT = """
    INSERT INTO eolab_local.transfers AS t
        (collection, item_id, asset_key, version, size_bytes, file_count, state)
    VALUES (%s, %s, %s, %s, %s, %s, %s)
    ON CONFLICT (collection, item_id, asset_key) DO UPDATE SET
        version = excluded.version,
        size_bytes = excluded.size_bytes,
        file_count = excluded.file_count,
        state = CASE WHEN excluded.state = 'on_demand' AND t.version = excluded.version
                          AND t.requested_at IS NOT NULL THEN 'pending'
                     ELSE excluded.state END,
        failure = NULL,
        next_attempt = CASE WHEN t.version = excluded.version AND t.state = 'pending'
                            THEN t.next_attempt ELSE now() END,
        requested_at = CASE WHEN t.version = excluded.version THEN t.requested_at END
    WHERE CASE WHEN %s THEN t.version = %s
               ELSE t.version <> excluded.version OR t.state = 'skipped' END
"""


def catalog_version(mount: Path, asset: object) -> LocalGeoTiff | LocalDataset | None:
    """Read a stored data asset using the same private address as readers.

    Args:
        mount: Authoritative NAS root.
        asset: Data asset from the private pgSTAC projection.

    Returns:
        The version eligible for copying, or None for unsupported assets.
    """
    if isinstance(asset, dict) and (href := get_asset_source_href(asset)):
        if COPY_KEY in asset:
            return LocalDataset.from_asset(mount, asset, href)
        return LocalGeoTiff.from_asset(mount, asset, href)
    return None


def catalog_copy_keys(mount: Path, collection: str, assets: dict[str, Any]) -> set[str]:
    """Find every local version a Catalog item can use, even without a queue row.

    Args:
        mount: Authoritative NAS root.
        collection: Catalog collection identifying standalone GeoTIFFs.
        assets: Private assets from the current Catalog item.

    Returns:
        Version keys of the admitted assets, including shared dataset aliases.

    Raises:
        ValueError: An unreadable item could conceal a live reference.
    """
    if not isinstance(assets, dict) or (collection == _COLLECTION and "data" not in assets):
        raise ValueError("Incomplete Catalog item")
    keys = set()
    for name, asset in assets.items():
        if not isinstance(asset, dict):
            raise ValueError("Incomplete Catalog asset")
        version = catalog_version(mount, asset)
        if version is not None:
            keys.add(version.key)
        elif COPY_KEY in asset or (collection == _COLLECTION and name == "data"):
            raise ValueError("Incomplete local copy identity")
    return keys


def complete_copy(version: LocalGeoTiff | LocalDataset, root: Path) -> CopyTotals | None:
    """Check the published set during background repair and peer reuse.

    Args:
        version: Admitted set to check.
        root: Local storage directory.

    Returns:
        File and byte totals or None when a member needs repair. The worker
        checks the entire temporal index here, outside interactive reads.
    """
    if version.published(root) is None:
        return None
    size = version.size_bytes
    count = len(version.files) if isinstance(version, LocalDataset) else 1
    if isinstance(version, LocalDataset) and version.temporal:
        directory = version.directory(root)
        try:
            (index,) = (p for p, _ in version.files if p.name != version.source.name)
            for name in observation_paths(directory / index):
                path = directory / name
                if not path.is_file() or path.resolve(strict=True) != path:
                    return None
                size += path.stat().st_size
                count += 1
        except (OSError, RuntimeError, ValueError, sqlite3.Error):
            return None
    return CopyTotals(count, size)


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

    @staticmethod
    def owner(db: psycopg.Connection) -> UUID:
        """Identify this Catalog across application and worker restarts.

        Args:
            db: Deployment's PostgreSQL session.

        Returns:
            Persistent deployment identifier used for shared volume claims.
        """
        return db.execute("SELECT owner_id FROM eolab_local.cleanup").fetchone()[0]

    def record_access(self, versions: tuple[str, ...]) -> None:
        """Request missing copies and refresh the recency of successful local reads.

        Each physical version can serve several Catalog layers. Repeated access
        updates their timestamp together without bypassing a failed copy's retry.
        A queue outage leaves the successful read intact.

        Args:
            versions: Opaque version keys selected during one or more authorized reads.
        """
        if not versions:
            return
        try:
            with psycopg.connect(
                self.conninfo, connect_timeout=2, options="-c statement_timeout=2000"
            ) as db:
                db.execute(
                    """UPDATE eolab_local.transfers AS t
                       SET requested_at = statement_timestamp(),
                           state = CASE WHEN state = 'on_demand' THEN 'pending' ELSE state END,
                           next_attempt = CASE WHEN state = 'on_demand' THEN statement_timestamp()
                                               ELSE next_attempt END
                       WHERE version = ANY(%s) AND state <> 'skipped'
                         AND EXISTS (SELECT FROM pgstac.items
                                     WHERE collection = t.collection AND id = t.item_id
                                       AND content->'assets' ? t.asset_key)""",
                    (list(versions),),
                )
        except psycopg.Error:
            logging.getLogger(__name__).exception(
                "Could not record local cache access."
            )

    async def items_written(self, keys: tuple[tuple[str, str], ...]) -> None:
        """Register a committed batch without requesting unused data.

        Args:
            keys: Catalog identities published by the scanner.
        """
        if keys:
            await self._record(keys)

    async def scan_completed(self) -> None:
        """Retire requests for removed items after a verified, reconciled scan."""
        await self._record(None)

    async def _record(self, ids: tuple[tuple[str, str], ...] | None) -> None:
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

    def _write(self, ids: tuple[tuple[str, str], ...] | None) -> None:
        """Retire obsolete requests and record scan success, or queue a committed batch.

        Args:
            ids: Published collection and item pairs, or None at the end of a scan.

        Raises:
            psycopg.Error: If progress cannot be persisted.
        """
        with psycopg.connect(self.conninfo, connect_timeout=5) as db:
            if ids is None:
                db.execute(
                    """UPDATE eolab_local.transfers AS t
                       SET requested_at = NULL, state = 'skipped'
                       WHERE requested_at IS NOT NULL AND state IN ('pending', 'failed', 'waiting_for_space')
                         AND NOT EXISTS (SELECT FROM pgstac.items
                                         WHERE collection = t.collection AND id = t.item_id)"""
                )
                db.execute("UPDATE eolab_local.progress SET last_healthy_scan = now()")
                return
            collections, items = zip(*ids)
            rows = db.execute(
                """SELECT i.collection, i.id, i.content->'assets', NULL
                   FROM pgstac.items i JOIN unnest(%s::text[], %s::text[]) AS keys(c, k)
                   ON i.collection = keys.c AND i.id = keys.k""",
                (list(collections), list(items)),
            )
            self._enqueue(db, rows.fetchall(), repair=False)

    def _enqueue(
        self,
        db: psycopg.Connection,
        rows: list[tuple[str, str, dict[str, Any], dict[str, str] | None]],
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
        owner = self.owner(db) if repair else None
        for collection, item_id, assets, queued in rows:
            for key, asset in assets.items():
                if not isinstance(asset, dict):
                    continue
                if COPY_KEY not in asset and (collection != _COLLECTION or key != "data"):
                    continue
                version = catalog_version(self.mount, asset)
                if version is None or version.source.as_uri() != get_asset_source_href(asset):
                    continue
                ready = complete_copy(version, self.root) if repair else None
                if ready and owner and not (
                    receipt_directory(self.root, version.key) / owner.hex
                ).is_file():
                    # The worker registers a peer's copy under the same lock as deletion.
                    ready = None
                known_files = len(version.files) if isinstance(version, LocalDataset) else 1
                changes.append(
                    (
                        collection, item_id, key,
                        version.key,
                        ready.size_bytes if ready else version.size_bytes,
                        ready.files if ready else known_files,
                        "ready" if ready else "on_demand",
                        repair,
                        (queued or {}).get(key),
                    )
                )
        with db.cursor() as cursor:
            cursor.executemany(_UPSERT, changes)

    def resync(self, db: psycopg.Connection) -> None:
        """Recover requested copies without preloading unused or evicted versions.

        Args:
            db: Autocommit connection holding the worker's exclusive session lock.
        """
        db.execute("UPDATE eolab_local.progress SET resync_requested = false")
        after = ("", "")
        while True:
            # Compare against the observed queue version at write time. A scan
            # can supersede this snapshot while the worker checks local files.
            rows = db.execute(
                """SELECT i.collection, i.id, i.content->'assets',
                       (SELECT jsonb_object_agg(t.asset_key, t.version)
                        FROM eolab_local.transfers t
                        WHERE t.collection = i.collection AND t.item_id = i.id)
                   FROM pgstac.items i
                   WHERE (i.collection, i.id) > (%s, %s)
                   ORDER BY i.collection, i.id LIMIT 250""",
                after,
            ).fetchall()
            if not rows:
                break
            self._enqueue(db, rows, repair=True)
            after = rows[-1][:2]

    def request_resync(self) -> None:
        """Coalesce administrator requests until the worker takes the next one."""
        with psycopg.connect(self.conninfo) as db:
            db.execute("UPDATE eolab_local.progress SET resync_requested = true")

    def cleanup_report(self, offset: int) -> dict[str, Any]:
        """Return a bounded page of the current administrator review.

        Args:
            offset: Zero-based position across Catalog items followed by unreferenced copies.

        Returns:
            Up to 50 entries with separate review IDs for Catalog items and
            unreferenced copies. NAS paths, claims and receipts stay private.
        """
        with psycopg.connect(self.conninfo) as db:
            token, entries, orphan_token, orphans = db.execute(
                """WITH page AS (SELECT n FROM generate_series(%s::int, %s::int) AS n)
                   SELECT review_id, ARRAY(
                       SELECT candidates->n FROM page WHERE n < jsonb_array_length(candidates)
                       ORDER BY n),
                       orphan_review_id, ARRAY(
                       SELECT orphans->(n - jsonb_array_length(candidates)) FROM page
                       WHERE n >= jsonb_array_length(candidates)
                         AND n < jsonb_array_length(candidates) + jsonb_array_length(orphans)
                       ORDER BY n)
                   FROM eolab_local.cleanup WHERE scanning IS NULL""",
                (offset, offset + 49),
            ).fetchone() or (None, [], None, [])
        return {
            "review_id": token,
            "orphan_review_id": orphan_token,
            "orphans": [{"version": row["version"], "files": row["files"]} for row in orphans],
            "items": [
                {"collection": row["collection"], "item": row["item"],
                 "missing": row["missing"],
                 "paths": [copy["path"] for copy in row["copies"]]}
                for row in entries
            ],
        }

    def decide_cleanup(self, action: str, review_id: UUID | None) -> bool:
        """Change cleanup mode or approve one Catalog or local-only removal set.

        Args:
            action: Validated administrator action.
            review_id: Opaque token from the reviewed snapshot. Pausing is unconditional.

        Returns:
            False for stale reports or an action that does not apply. Changes
            are audited and never delete files from this request.
        """
        with psycopg.connect(self.conninfo) as db:
            token, scanning, count, total, enabled, orphan_token, orphan_count = db.execute(
                """SELECT review_id, scanning, jsonb_array_length(candidates),
                   total, enabled, orphan_review_id, jsonb_array_length(orphans)
                   FROM eolab_local.cleanup FOR UPDATE"""
            ).fetchone()
            if action == "approve_orphans":
                if not enabled or scanning or not orphan_token or orphan_token != review_id:
                    return False
                db.execute(
                    """UPDATE eolab_local.cleanup SET orphan_approved = true,
                       orphan_reason = 'Scan folders again to verify unreferenced copies.'"""
                )
                db.execute(
                    """INSERT INTO eolab_local.cleanup_history (review_id, action, items)
                       VALUES (%s, %s, %s)""", (orphan_token, action, orphan_count),
                )
                return True
            if action != "pause" and (
                scanning or not token or token != review_id
                or (action == "approve" and (not enabled or count * 10 <= total))
            ):
                return False
            db.execute(
                """UPDATE eolab_local.cleanup SET enabled = %(enabled)s, approved = %(approved)s,
                   orphan_approved = orphan_approved AND %(enabled)s,
                   orphan_reason = CASE WHEN orphan_review_id IS NULL OR enabled = %(enabled)s
                                        THEN orphan_reason ELSE NULL END, reason = %(reason)s""",
                {
                    "enabled": action != "pause", "approved": action == "approve",
                    "reason": "Report only. No Catalog items or local copies will be removed."
                    if action == "pause" else "Scan folders again to verify the proposed removals.",
                },
            )
            db.execute(
                """INSERT INTO eolab_local.cleanup_history (review_id, action, items)
                   VALUES (%s, %s, %s)""", (token, action, count),
            )
        return True

    def status(self) -> dict[str, Any]:
        """Read progress for current items, with path-free failure details.

        Returns:
            Counts and sizes by state including transfers waiting for space,
            latest healthy scan, resync request, up to 20 failures and local
            disk capacity and reserve in bytes if accessible. Cleanup includes
            separate review totals for copies without Catalog references.

        Raises:
            psycopg.Error: If queue or Catalog progress cannot be read.
        """
        with psycopg.connect(self.conninfo) as db:
            last_scan, requested = db.execute(
                "SELECT last_healthy_scan, resync_requested FROM eolab_local.progress"
            ).fetchone()
            with db.cursor(row_factory=dict_row) as cursor:
                cleanup = cursor.execute(
                    """SELECT enabled, approved, scanning IS NOT NULL AS scanning,
                       review_id, checked_at, total, first_missing, reason,
                       jsonb_array_length(candidates) AS items, files, size_bytes,
                       orphan_review_id, orphan_since, orphan_approved, orphan_reason,
                       jsonb_array_length(orphans) AS orphan_count, orphan_files, orphan_bytes,
                       (SELECT count(*) FROM eolab_local.retired) AS queued,
                       (SELECT min(blocked) FROM eolab_local.retired) AS blocked
                       FROM eolab_local.cleanup"""
                ).fetchone()
                cleanup["history"] = cursor.execute(
                    """SELECT recorded_at, action, items, files, size_bytes
                       FROM eolab_local.cleanup_history ORDER BY id DESC LIMIT 5"""
                ).fetchall()
            counts = db.execute(
                """SELECT state, sum(file_count)::bigint, sum(size_bytes)::bigint FROM (
                       SELECT DISTINCT ON (t.version) t.state, t.file_count, t.size_bytes
                       FROM eolab_local.transfers t JOIN pgstac.items i
                         ON i.collection = t.collection AND i.id = t.item_id
                       WHERE i.content->'assets' ? t.asset_key
                       ORDER BY t.version, (t.state = 'ready') DESC,
                           (t.state = 'copying') DESC, t.state
                   ) AS copies GROUP BY state"""
            ).fetchall()
            failures = db.execute(
                """SELECT min(t.item_id), t.failure FROM eolab_local.transfers t
                   JOIN pgstac.items i ON i.collection = t.collection AND i.id = t.item_id
                   WHERE state = 'failed' AND i.content->'assets' ? t.asset_key
                   GROUP BY t.version, t.failure ORDER BY max(next_attempt) DESC LIMIT 20"""
            ).fetchall()
        try:
            disk = shutil.disk_usage(self.root)._asdict()
            disk["reserve"] = disk_reserve_bytes(disk["total"])
        except OSError:
            disk = None
        return {
            "cleanup": cleanup,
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

"""Review Catalog removals and unreferenced local copies on mirrored sites.

The cleanup report ties each proposal to a specific source, scan folders,
Catalog items and local copies. Automatic cleanup requires matching scans
across the waiting period, a check for published layers and administrator
approval for large proposals. One transaction removes the approved Catalog
items and queues their local copies for the worker. Copies that have
already lost every Catalog reference require a separate, explicit decision.
"""

import asyncio
import hashlib
import json
from collections.abc import Awaitable, Callable
from datetime import timedelta
from itertools import batched
from pathlib import Path
from typing import Any
from uuid import UUID, uuid4

import psycopg
from psycopg.rows import dict_row
from psycopg.types.json import Jsonb

from eolab_app.catalog.asset_access import get_asset_source_href
from eolab_app.catalog.collections import SCAN_COLLECTION_IDENTIFIERS
from eolab_app.catalog.pgstac import catalog_item_source, delete_catalog_batches
from eolab_app.catalog.reconciliation import RemovalPlan, catalog_item_is_missing
from eolab_app.local_data.ownership import describe_copy, unreferenced_copies
from eolab_app.local_data.store import MirrorStore, catalog_copy_keys, catalog_version
from eolab_app.mounted_data import LocalDataset
from eolab_app.scan_source import verify_scan_source

_GRACE = timedelta(hours=24)
ItemKey = tuple[str, str]


def verify_scope(mount: Path, directories: tuple[Path, ...], check_file: str) -> str:
    """Identify the verified mount, check file and exact set of scan folders.

    Args:
        mount: Read-only NAS mount.
        directories: Configured mount-relative scan scope.
        check_file: Operator-selected regular file on this source.

    Returns:
        Private identifier stable across scans of the same mounted folders.

    Raises:
        OSError: The source or an expected folder is missing or inaccessible.
    """
    verify_scan_source(mount, directories, check_file=check_file)
    identities = []
    for relative in (Path("."), Path(check_file), *sorted(directories)):
        status = (mount / relative).stat()
        identities.append((str(relative), status.st_dev, status.st_ino))
    return hashlib.sha256(json.dumps(identities).encode()).hexdigest()


def source_absent(mount: Path, directories: tuple[Path, ...], name: str) -> bool:
    """Confirm a retired primary path is absent without following replacement links.

    Args:
        mount: Verified NAS mount.
        directories: Current relative scan folders.
        name: Original source name relative to the mount.

    Returns:
        True only for a missing source inside the configured folders.

    Raises:
        OSError: The location could not be inspected.
    """
    relative = Path(name)
    if relative.is_absolute() or ".." in relative.parts or not any(
        relative.is_relative_to(folder) for folder in directories
    ):
        return False
    path = mount / relative
    if path.parent.resolve() != path.parent:
        return False
    try:
        path.lstat()
    except FileNotFoundError:
        return True
    return False


class CleanupReview:
    """Apply the scan grace period and bulk approval before one Catalog transaction."""

    def __init__(
        self,
        store: MirrorStore,
        directories: tuple[Path, ...],
        check_file: str,
        publications: Callable[[set[str]], Awaitable[bool]],
    ) -> None:
        """Bind a scanner's review to its mounted source and publication inventory.

        Args:
            store: Copy queue for this Catalog.
            directories: Relative scan folders.
            check_file: Required NAS health check.
            publications: Check for stores that need the proposed local versions.
        """
        self.store = store
        self.directories = directories
        self.check_file = check_file
        self.publications = publications
        self._scan = uuid4()
        self._scope = ""

    async def begin(self) -> None:
        """Suspend deletion until this scan completes, including across restarts.

        Raises:
            psycopg.Error: The cleanup state could not be reserved.
            OSError: The scan source is unavailable.
        """
        self._scan = uuid4()
        async with await psycopg.AsyncConnection.connect(self.store.conninfo) as db:
            await db.execute(
                """UPDATE eolab_local.cleanup
                   SET scanning = %s, approved = approved AND scanning IS NULL,
                       review_id = CASE WHEN scanning IS NULL THEN review_id END,
                       orphan_approved = orphan_approved AND scanning IS NULL,
                       orphan_review_id = CASE WHEN scanning IS NULL THEN orphan_review_id END,
                       reason = 'Cleanup is paused until a full scan succeeds.'""",
                (self._scan,),
            )
        self._scope = await asyncio.to_thread(
            verify_scope, self.store.mount, self.directories, self.check_file
        )

    def _inspect(
        self, key: ItemKey, assets: dict[str, Any], missing: bool, owner: UUID
    ) -> dict[str, Any]:
        """Recheck one proposed retirement and list only absent, owned copies.

        Args:
            key: Collection and Item ID being reviewed.
            assets: Locked private Catalog assets.
            missing: Whether absent files triggered this retirement.
            owner: Deployment claiming these copies.

        Returns:
            Private evidence for comparing scans, including the exact source binding.

        Raises:
            OSError: A previously missing Item returned or could not be checked.
        """
        mount = self.store.mount
        if missing and not catalog_item_is_missing(
            catalog_item_source(*key, assets), mount,
            source_paths=tuple(mount / folder for folder in self.directories),
            restrict_assets=True,
        ):
            raise OSError("A Catalog source returned. Scan folders again.")
        copies = []
        for asset in assets.values():
            version = catalog_version(mount, asset)
            if version is None or version.source.as_uri() != get_asset_source_href(asset):
                continue
            name = version.source.relative_to(mount).as_posix()
            if not source_absent(mount, self.directories, name):
                continue
            digest, count, size = describe_copy(self.store.root, version.key, owner)
            if not digest:
                continue
            local = (
                version.directory(self.store.root) / version.source.name
                if isinstance(version, LocalDataset)
                else version.destination(self.store.root)
            )
            copies.append({
                "version": version.key, "source": name, "receipt": digest,
                "path": local.relative_to(self.store.root).as_posix(),
                "files": count, "bytes": size,
            })
        return {
            "collection": key[0], "item": key[1], "missing": missing,
            "binding": hashlib.sha256(json.dumps(assets, sort_keys=True).encode()).hexdigest(),
            "copies": sorted(copies, key=lambda entry: entry["version"]),
        }

    async def _inventory(
        self, db: psycopg.AsyncConnection, plan: RemovalPlan, owner: UUID
    ) -> list[dict[str, Any]]:
        """Lock and verify the Catalog entries that would be removed together.

        Args:
            db: Catalog transaction holding this scan's cleanup state.
            plan: Complete reconciliation result.
            owner: Persistent deployment ID.

        Returns:
            Ordered review entries for the complete removal set.

        Raises:
            OSError: The Catalog changed during reconciliation.
            psycopg.Error: The inventory could not be locked.
        """
        entries = []
        for batch in batched(sorted(plan.missing | plan.replaced), 250):
            collections, items = zip(*batch)
            rows = await db.execute(
                """SELECT i.collection, i.id, i.content->'assets'
                   FROM pgstac.items i JOIN unnest(%s::text[], %s::text[]) AS keys(c,k)
                   ON i.collection = keys.c AND i.id = keys.k
                   ORDER BY i.collection, i.id FOR UPDATE OF i""",
                (list(collections), list(items)),
            )
            if rows.rowcount != len(batch):
                raise OSError("Catalog entries changed. Scan folders again.")
            for collection, item, assets in await rows.fetchall():
                key = (collection, item)
                entries.append(await asyncio.to_thread(
                    self._inspect, key, assets, key in plan.missing, owner
                ))
        return entries

    async def _review_orphans(
        self,
        db: psycopg.AsyncConnection,
        state: dict[str, Any],
        incomplete: bool,
        enabled: bool,
    ) -> None:
        """Review local versions missing from all current Catalog assets.

        Keep this decision independent of ordinary Catalog retirements. With
        no original asset to check, every set needs explicit approval.

        Args:
            db: Transaction holding the cleanup row for this completed scan.
            state: Previous scan and decisions, including this site's owner ID.
            incomplete: Some sources failed indexing during this scan.
            enabled: Cleanup is enabled for the current verified scope.

        Raises:
            psycopg.Error: The inventory or decision could not be persisted.
            OSError: A local inventory or approved receipt changed unexpectedly.
        """
        protected: set[str] = set()
        entries: list[dict[str, Any]] = []
        if not incomplete:
            async with db.cursor(name="local_catalog_references") as cursor:
                await cursor.execute("SELECT collection, content->'assets' FROM pgstac.items")
                async for collection, assets in cursor:
                    try:
                        protected.update(catalog_copy_keys(self.store.mount, collection, assets))
                    except ValueError:
                        incomplete = True
                        break

        # Cancel pending local removals if a version returned or its absence is uncertain.
        # Bind only the small set of outstanding tickets, never the full Catalog.
        rows = await db.execute("SELECT version, source FROM eolab_local.retired")
        for key, source in await rows.fetchall():
            if source is None and (key in protected or incomplete):
                await db.execute(
                    """WITH stale AS (
                        DELETE FROM eolab_local.retired WHERE version = %s RETURNING review_id, version
                    ) INSERT INTO eolab_local.cleanup_history (review_id, action, version)
                      SELECT review_id, %s, version FROM stale""",
                    (key, "scan_incomplete" if incomplete else "cancelled"),
                )
            protected.add(key)
        if not incomplete:
            entries = await asyncio.to_thread(
                unreferenced_copies, self.store.root, state["owner_id"], protected
            )
        same = (
            state["scope"] == self._scope and state["orphan_review_id"] is not None
            and entries == state["orphans"]
        )
        token = state["orphan_review_id"] if same else uuid4()
        since = state["orphan_since"] if same else state["checked"]
        approved = same and enabled and state["orphan_approved"]
        reason = None
        if incomplete:
            reason = "Couldn’t check all Catalog references. Review scan errors and scan again."
        elif entries and not enabled:
            reason = "Report only. Enable cleanup before approving unreferenced copies."
        elif entries and not approved:
            reason = "Unreferenced copies require separate approval."
        elif entries and state["checked"] - since < _GRACE:
            reason = "Scan folders again at least 24 hours after the first matching scan."
        elif entries:
            try:
                if await self.publications({entry["version"] for entry in entries}):
                    reason = "GeoServer still uses a copy. Check published layers and scan again."
            except Exception:
                reason = "Couldn’t verify published layers. Check GeoServer and scan again."
            if reason is None:
                if await asyncio.to_thread(
                    unreferenced_copies, self.store.root, state["owner_id"], protected
                ) != entries:
                    raise OSError("The proposed copies changed. Scan folders again.")
                async with db.cursor() as cursor:
                    await cursor.executemany(
                        """INSERT INTO eolab_local.retired (version, review_id, scope, receipt)
                           VALUES (%s, %s, %s, %s)""",
                        [(e["version"], token, self._scope, e["receipt"]) for e in entries],
                    )
                entries, approved = [], False
        await db.execute(
            """UPDATE eolab_local.cleanup SET orphans = %s, orphan_review_id = %s,
               orphan_since = %s, orphan_approved = %s, orphan_reason = %s,
               orphan_files = %s, orphan_bytes = %s""",
            (Jsonb(entries), token if entries else None, since if entries else None,
             approved, reason, sum(e["files"] for e in entries), sum(e["bytes"] for e in entries)),
        )

    async def commit(self, plan: RemovalPlan) -> tuple[ItemKey, ...]:
        """Record a successful scan and atomically queue approved retirements.

        Args:
            plan: Missing and superseded Items from the complete protected scan.

        Returns:
            Only keys actually removed in this transaction.

        Raises:
            OSError: A concurrent scan or changed mount invalidated the proposal.
            psycopg.Error: The transaction failed and no scan evidence was committed.
        """
        async with await psycopg.AsyncConnection.connect(self.store.conninfo) as db:
            async with db.cursor(row_factory=dict_row) as cursor:
                await cursor.execute("SELECT *, now() AS checked FROM eolab_local.cleanup FOR UPDATE")
                state = await cursor.fetchone()
            if state["scanning"] != self._scan:
                raise OSError("Another scan started. Scan folders again.")
            rows = await db.execute(
                "SELECT count(*) FROM pgstac.items WHERE collection = ANY(%s)",
                (list(SCAN_COLLECTION_IDENTIFIERS),),
            )
            total = (await rows.fetchone())[0]
            entries = await self._inventory(db, plan, state["owner_id"])
            copies = {
                copy["version"]: copy for item in entries for copy in item["copies"]
            }
            changed = state["scope"] is not None and self._scope != state["scope"]
            same = (
                not changed and state["review_id"] is not None
                and entries == state["candidates"] and total == state["total"]
            )
            token = state["review_id"] if same else uuid4()
            enabled = state["enabled"] and not changed
            approved = same and state["approved"]
            since = state["first_missing"] if same else state["checked"]
            reason = None
            retired: tuple[ItemKey, ...] = ()
            if changed:
                reason = "The source or scan folders changed. Review the new report before enabling cleanup."
            elif entries and not enabled:
                reason = "Report only. No Catalog items or local copies will be removed."
            elif entries and (not same or state["checked"] - since < _GRACE):
                reason = "Scan folders again at least 24 hours after the first matching scan."
            elif len(entries) * 10 > total and not approved:
                reason = "More than 10% of the Catalog would be removed. Review and approve these removals."
            elif entries:
                try:
                    if copies and await self.publications(set(copies)):
                        reason = "GeoServer still uses a copy. Check published layers and scan again."
                    else:
                        retired = tuple(sorted(plan.missing | plan.replaced))
                except Exception:
                    reason = "Couldn’t verify published layers. Check GeoServer and scan again."

            await self._review_orphans(db, state, plan.incomplete, enabled)
            if retired and copies and await self._inventory(db, plan, state["owner_id"]) != entries:
                raise OSError("The proposed copies changed. Scan folders again.")
            if await asyncio.to_thread(
                verify_scope, self.store.mount, self.directories, self.check_file
            ) != self._scope:
                raise OSError("The scan source changed. Check the mount and scan again.")

            # Even if the worker is paused or retrying, a source that returns
            # during this scan must never inherit an old removal decision.
            await db.execute(
                """WITH stale AS (
                       DELETE FROM eolab_local.retired r
                       WHERE r.scope <> %s OR (r.source IS NOT NULL AND EXISTS (
                           SELECT FROM eolab_local.transfers t JOIN pgstac.items i
                             ON i.collection = t.collection AND i.id = t.item_id
                           WHERE t.version = r.version AND i.content->'assets' ? t.asset_key
                       )) RETURNING review_id, version, scope
                   ) INSERT INTO eolab_local.cleanup_history (review_id, action, version)
                   SELECT review_id, CASE WHEN scope <> %s THEN 'scope_changed'
                                          ELSE 'cancelled' END, version FROM stale""",
                (self._scope, self._scope),
            )
            if retired:
                if await delete_catalog_batches(
                    db, (list(batch) for batch in batched(retired, 250))
                ) != len(retired):
                    raise OSError("The reviewed Catalog entries changed. Scan folders again.")
                await db.execute("DELETE FROM pgstac.search_wheres")
                # A restored Catalog entry must rejoin the queue even if it
                # returns with the same version after its copy was released.
                await db.execute(
                    """UPDATE eolab_local.transfers t
                       SET state = 'skipped', requested_at = NULL
                       WHERE NOT EXISTS (SELECT FROM pgstac.items i
                                         WHERE i.collection = t.collection AND i.id = t.item_id)
                         AND state <> 'skipped'"""
                )
                for key, copy in copies.items():
                    await db.execute(
                        """INSERT INTO eolab_local.retired
                           (version, review_id, scope, source, receipt)
                           VALUES (%s, %s, %s, %s, %s) ON CONFLICT DO NOTHING""",
                        (key, token, self._scope, copy["source"], copy["receipt"]),
                    )
                await db.execute(
                    """INSERT INTO eolab_local.cleanup_history (review_id, action, items)
                       VALUES (%s, 'retired', %s)""", (token, len(retired))
                )
                entries, token, approved = [], uuid4(), False
                total -= len(retired)
                copies.clear()
            await db.execute(
                """UPDATE eolab_local.cleanup SET scope = %s, scanning = NULL,
                   enabled = %s, review_id = %s, approved = %s, checked_at = now(),
                   total = %s, candidates = %s, first_missing = %s, reason = %s,
                   files = %s, size_bytes = %s""",
                (self._scope, enabled, token, approved, total, Jsonb(entries),
                 since if entries else None, reason,
                 sum(copy["files"] for copy in copies.values()),
                 sum(copy["bytes"] for copy in copies.values())),
            )
            return retired

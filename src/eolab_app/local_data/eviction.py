"""Make room for requested Catalog data without removing irreplaceable copies.

Cache replacement is separate from retiring missing Catalog items. Only an
older copy with a readable original and a single owner can free space here.
"""

import shutil
import sqlite3
from contextlib import ExitStack
from pathlib import Path

import psycopg

from eolab_app.local_data.datasets import observation_paths
from eolab_app.local_data.ownership import LockedCopy, describe_copy, lock_copy
from eolab_app.local_data.store import MirrorStore, catalog_version
from eolab_app.mounted_data import LocalDataset
from eolab_app.raster.local_data import LocalGeoTiff
from eolab_app.scan_source import verify_scan_source


def _check_original(
    version: LocalGeoTiff | LocalDataset, directories: tuple[Path, ...]
) -> None:
    """Require a readable NAS fallback for every member before eviction.

    Args:
        version: Current Catalog version under consideration.
        directories: Absolute folders admitted for this deployment.

    Raises:
        OSError: A member is unavailable or outside the configured folders.
        ValueError: An observation name is invalid.
        sqlite3.Error: The temporal observation index is unreadable.
    """
    source = version.source
    if isinstance(version, LocalDataset):
        paths = [source.parent / name for name, _ in version.files]
        if version.temporal:
            (index,) = (path for path in paths if path != source)
            if index.resolve(strict=True) != index:
                raise OSError("Unsafe observation index")
            paths.extend(source.parent / name for name in observation_paths(index))
    else:
        paths = [source]
    for path in paths:
        if not (
            any(path.is_relative_to(folder) for folder in directories)
            and path.resolve(strict=True) == path and path.is_file()
        ):
            raise OSError("No safe fallback for this copy")
        with path.open("rb", buffering=0):
            pass


def reclaim_space(
    db: psycopg.Connection,
    store: MirrorStore,
    directories: tuple[Path, ...],
    check_file: str,
    incoming: str,
    required_free: int,
) -> None:
    """Evict enough older, inactive copies for one transfer under the writer lock.

    Hold exclusive locks until the entire shortfall is covered.
    If any protection leaves too few bytes, release the locks without unlinking.
    Keep the Catalog rows so a later read can request each version again.

    Args:
        db: Worker session owning this deployment's queue.
        store: Shared local root and authoritative NAS mount.
        directories: Configured scan folders relative to the mount.
        check_file: Required read-only NAS health check.
        incoming: Version already claimed for the new transfer.
        required_free: Free bytes needed to copy the new data and keep the reserve.

    Raises:
        psycopg.Error: The queue cannot be locked or updated.
        OSError: The NAS check or a verified removal failed.
    """
    shortfall = required_free - shutil.disk_usage(store.root).free
    if shortfall <= 0:
        return
    roots = tuple(store.mount / path for path in directories)
    owner = store.owner(db)
    candidates: list[tuple[LockedCopy, str]] = []
    linked_versions: dict[str, list[str]] = {}
    selected: set[str] = set()
    removal_error = None
    with ExitStack() as locks, db.transaction():
        request = db.execute(
            """SELECT t.requested_at, i.content->'assets'->t.asset_key
               FROM eolab_local.transfers t JOIN pgstac.items i
               ON i.collection = t.collection AND i.id = t.item_id
               WHERE t.version = %s AND t.state = 'copying'
               FOR UPDATE OF t FOR SHARE OF i""",
            (incoming,),
        ).fetchone()
        current = catalog_version(store.mount, request[1]) if request else None
        if current is None or current.key != incoming:
            return
        # A delayed retry must not push out a more recently used layer.
        rows = db.execute(
            """SELECT version, max(requested_at) AS last_used
               FROM eolab_local.transfers
               WHERE state = 'ready' AND version <> %s
               GROUP BY version HAVING max(requested_at) IS NULL OR max(requested_at) < %s
               ORDER BY last_used NULLS FIRST, version""",
            (incoming, request[0]),
        )
        for key, last_used in rows:
            links: dict[str, tuple[int, int]] = {}
            digest, _, size = describe_copy(store.root, key, owner, shared_links=links)
            if not digest or not (size or links):
                continue
            row = db.execute(
                """SELECT t.requested_at, i.content->'assets'->t.asset_key
                   FROM eolab_local.transfers t JOIN pgstac.items i
                   ON i.collection = t.collection AND i.id = t.item_id
                   WHERE t.version = %s AND t.state = 'ready'
                   ORDER BY t.requested_at DESC NULLS LAST LIMIT 1
                   FOR UPDATE OF t FOR SHARE OF i""",
                (key,),
            ).fetchone()
            if not row or row[0] != last_used:
                continue
            version = catalog_version(store.mount, row[1])
            if version is None or version.key != key:
                continue
            try:
                _check_original(version, roots)
                copy = locks.enter_context(lock_copy(store.root, key))
            except (OSError, RuntimeError, ValueError, sqlite3.Error):
                continue
            if copy is None:
                continue
            candidates.append((copy, digest))
            if size:
                selected.add(key)
            for obj, (count, length) in links.items():
                versions = linked_versions.setdefault(obj, [])
                versions.append(key)
                if len(versions) == count:
                    # Only the last unlink frees the contents. Include any
                    # earlier publication that would otherwise free no bytes.
                    selected.update(versions)
                    size += length
            shortfall -= size
            if shortfall <= 0:
                break
        if shortfall > 0:
            return
        verify_scan_source(store.mount, directories, check_file=check_file)
        for copy, digest in candidates:
            if copy.key not in selected:
                continue
            try:
                if shutil.disk_usage(store.root).free >= required_free:
                    break
                copy.release(owner, digest)
            except (OSError, RuntimeError, TypeError, ValueError) as error:
                # Filesystem removals cannot roll back. Commit the completed
                # evictions and any partially removed version before reporting it.
                removal_error = error
                if describe_copy(store.root, copy.key, owner)[0] == digest:
                    break
            db.execute(
                """UPDATE eolab_local.transfers SET state = 'on_demand',
                   requested_at = NULL, failure = NULL WHERE version = %s""",
                (copy.key,),
            )
            if removal_error is not None:
                break
    if removal_error is not None:
        raise removal_error

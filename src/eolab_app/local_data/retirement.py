"""Deferred cleanup of local copies after their Catalog items are removed.

The copy worker rechecks the NAS and Catalog before releasing a claim.
A returning source cancels the removal. An active reader or an unavailable
NAS leaves it queued for retry, even across worker restarts. The cleanup
history records the outcome.
"""

from pathlib import Path

import psycopg

from eolab_app.local_data.ownership import lock_copy
from eolab_app.local_data.review import source_absent, verify_scope
from eolab_app.local_data.store import catalog_copy_keys


def _catalog_uses_copy(db: psycopg.Connection, mount: Path, key: str) -> bool:
    """Recheck every Catalog alias before releasing a copy with no known source.

    Args:
        db: Worker transaction holding the cleanup row against new scans.
        mount: Current NAS root.
        key: Reviewed version that may have returned without a queue entry.

    Returns:
        Whether any admitted asset identifies this version.

    Raises:
        ValueError: An incomplete Catalog item precludes a safe decision.
        psycopg.Error: The inventory could not be read.
    """
    with db.cursor(name="recheck_local_references") as cursor:
        cursor.execute("SELECT collection, content->'assets' FROM pgstac.items")
        return any(key in catalog_copy_keys(mount, collection, assets) for collection, assets in cursor)


def retire_one(
    db: psycopg.Connection, mount: Path, root: Path, directories: tuple[Path, ...],
    check_file: str,
) -> bool:
    """Revalidate and release one queued version under the shared writer lock.

    Args:
        db: Worker session owning this deployment's copy queue.
        mount: NAS root used only for read-only checks.
        root: Managed local volume.
        directories: Current scan scope.
        check_file: File that must still be readable on the same share.

    Returns:
        True after completing or cancelling a retirement. Blocked copies retain
        their ticket across worker restarts and return False to allow transfers.

    Raises:
        psycopg.Error: The retirement or audit entry could not be recorded.
    """
    with db.transaction():
        ticket = db.execute(
            """SELECT r.version, r.review_id, r.source, r.receipt, r.scope, c.owner_id
               FROM eolab_local.retired r CROSS JOIN eolab_local.cleanup c
               WHERE c.enabled AND c.scanning IS NULL AND c.scope = r.scope
                 AND r.next_attempt <= now()
               ORDER BY r.next_attempt, r.version LIMIT 1 FOR UPDATE OF c, r SKIP LOCKED"""
        ).fetchone()
        if ticket is None:
            return False
        key, review, source, receipt, scope, owner = ticket
        files = size = 0
        try:
            if (
                root.resolve(strict=True) != root or root.samefile(mount)
                or verify_scope(mount, directories, check_file) != scope
            ):
                raise OSError("Unverified source")
            if source is None:
                in_use = _catalog_uses_copy(db, mount, key)
            else:
                in_use = not source_absent(mount, directories, source) or db.execute(
                    """SELECT FROM eolab_local.transfers t JOIN pgstac.items i
                       ON i.collection = t.collection AND i.id = t.item_id
                       WHERE t.version = %s AND i.content->'assets' ? t.asset_key LIMIT 1""",
                    (key,),
                ).fetchone() is not None
            if in_use:
                action = "cancelled"
            else:
                with lock_copy(root, key) as copy:
                    action = "removed"
                    if copy is not None:
                        totals = copy.release(owner, receipt)
                        if totals is None:
                            action = "shared"
                        else:
                            files, size = totals.files, totals.size_bytes
        except (OSError, RuntimeError, ValueError, TypeError) as error:
            reason = (
                "A reader is using a copy. Cleanup will retry."
                if isinstance(error, BlockingIOError)
                else "Check the NAS and local file ownership. Cleanup will retry."
            )
            db.execute(
                """UPDATE eolab_local.retired SET blocked = %s,
                   next_attempt = now() + interval '5 minutes' WHERE version = %s""",
                (reason, key),
            )
            return False
        if source is None and action != "cancelled":
            db.execute(
                """UPDATE eolab_local.transfers SET state = 'skipped', requested_at = NULL
                   WHERE version = %s""", (key,),
            )
        db.execute(
            """INSERT INTO eolab_local.cleanup_history
               (review_id, action, version, files, size_bytes) VALUES (%s, %s, %s, %s, %s)""",
            (review, action, key, files, size),
        )
        db.execute("DELETE FROM eolab_local.retired WHERE version = %s", (key,))
        return True

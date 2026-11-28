"""Serialize queue decisions and manage workers' claims, leases and stopped attempts."""

from contextlib import nullcontext
from typing import Any, Final
from uuid import uuid4

import psycopg
from psycopg.types.json import Jsonb

# Deployed PostgreSQL single-bigint advisory key, shared by claims and queue writes.
JOB_QUEUE_LOCK_ID: Final = 7_610_329

_WORKER_SLOT_AVAILABLE_SQL: Final = """
SELECT count(*) < %(worker_count)s AS available
FROM processing.jobs
WHERE status IN ('running', 'cancelling')
"""

_CLAIM_NEXT_JOB_SQL: Final = """
WITH waiting AS (
    SELECT DISTINCT ON (s.owner) j.id, s.owner, s.created_at AS submitted_at, s.id AS subscriber_id
    FROM processing.jobs AS j
    JOIN processing.job_subscribers AS s ON s.job_id = j.id
    WHERE j.status = 'queued' AND s.status IS NULL
      AND j.executor_scope IS NOT DISTINCT FROM %(executor_scope)s::text
      AND (%(ticket_ranks)s::jsonb IS NULL OR
           (%(ticket_ranks)s::jsonb ? j.id AND j.expires_at > clock_timestamp()))
      AND (%(supported_operations)s::text[] IS NULL OR j.operation = ANY(%(supported_operations)s))
    ORDER BY s.owner, (%(ticket_ranks)s::jsonb ->> j.id)::integer, s.created_at, s.id
), next_job AS (
    SELECT waiting.id, waiting.owner, clock_timestamp() AS started_at
    FROM waiting
    LEFT JOIN LATERAL (
        SELECT turn.started_at
        FROM processing.job_turns AS turn
        WHERE turn.owner = waiting.owner
        ORDER BY turn.started_at DESC
        LIMIT 1
    ) AS last_served ON true
    ORDER BY last_served.started_at NULLS FIRST, waiting.submitted_at, waiting.subscriber_id
    LIMIT 1
)
UPDATE processing.jobs AS job
SET status = 'running', attempt_id = %(attempt_id)s,
    lease_until = next_job.started_at + %(lease_seconds)s * interval '1 second',
    started_at = next_job.started_at, updated_at = next_job.started_at
FROM next_job
WHERE job.id = next_job.id
RETURNING job.*, next_job.owner
"""


def lock_job_queue(cursor: psycopg.Cursor[Any]) -> None:
    """Serialize queue decisions until the caller's transaction ends.

    Args:
        cursor: Open cursor in an explicit or implicitly started transaction.

    Raises:
        psycopg.Error: If PostgreSQL cannot acquire the advisory lock.
    """
    cursor.execute("SELECT pg_advisory_xact_lock(%s)", (JOB_QUEUE_LOCK_ID,))


def claim_next_job(
    cursor: psycopg.Cursor[dict[str, Any]],
    *,
    worker_count: int,
    lease_seconds: int,
    supported_operations: list[str] | None,
    attempt_id: str | None = None,
    executor_scope: str | None = None,
    ticket_ranks: dict[str, int] | None = None,
) -> dict[str, Any] | None:
    """Claim a compatible job for the next session under the shared worker limit.

    An idle connection commits the claim on return. Inside an existing transaction
    the caller controls the final commit or rollback, including the recorded turn.
    Start native work only after commit.

    Args:
        cursor: Dictionary-row cursor on the queue database at read committed isolation.
        worker_count: Shared limit on running and cancelling jobs.
        lease_seconds: Initial lease duration measured from the recorded start.
        supported_operations: Operation IDs this worker can execute. An empty list
            claims nothing. None selects across all operations.
        attempt_id: Fresh execution token chosen by the worker before this call so
            it can identify a committed claim if the reply is lost. When omitted,
            the scheduler generates the token.
        executor_scope: Supervisor that owns these tickets. None selects durable Processing work.
        ticket_ranks: Eligible transient ticket IDs and their zero-based dispatch
            positions. The lowest position starts first. None uses session FIFO.

    Returns:
        The running job row with its selected owner and new attempt ID, or None
        when the pool is full or no compatible subscribed job is waiting.

    Raises:
        psycopg.Error: If PostgreSQL cannot lock, select or update the queue.
    """
    with cursor.connection.transaction():
        lock_job_queue(cursor)
        cursor.execute(_WORKER_SLOT_AVAILABLE_SQL, {"worker_count": worker_count})
        if not cursor.fetchone()["available"]:
            return None
        cursor.execute(
            _CLAIM_NEXT_JOB_SQL,
            {
                "attempt_id": uuid4().hex if attempt_id is None else attempt_id,
                "lease_seconds": lease_seconds,
                "supported_operations": supported_operations,
                "executor_scope": executor_scope,
                "ticket_ranks": (
                    Jsonb(ticket_ranks) if ticket_ranks is not None else None
                ),
            },
        )
        return cursor.fetchone()


def renew_job_lease(
    cursor: psycopg.Cursor[Any],
    *,
    job_id: str,
    attempt_id: str,
    lease_seconds: int,
    progress: dict[str, Any],
) -> bool:
    """Extend a running attempt's lease and optionally replace its progress.

    The database checks expiry after locking the job row. A live attempt gets
    the full duration from that check. The caller controls the transaction.

    Args:
        cursor: Open cursor on the queue database at read committed isolation.
        job_id: Identifier of the claimed job.
        attempt_id: Token returned when this worker claimed the job.
        lease_seconds: Duration of the renewed lease, in seconds.
        progress: Operation-defined progress fields. An empty mapping keeps the
            most recently recorded progress.

    Returns:
        True if renewed. False if the attempt is missing, no longer running,
        belongs to a different claim, or has expired.

    Raises:
        psycopg.Error: If PostgreSQL cannot lock or update the job.
    """
    cursor.execute(
        """
        WITH locked_attempt AS (
            SELECT id, lease_until FROM processing.jobs
            WHERE id = %(job_id)s AND attempt_id = %(attempt_id)s AND status = 'running'
            FOR NO KEY UPDATE
        ), heartbeat AS MATERIALIZED (
            SELECT id, lease_until, clock_timestamp() AS checked_at FROM locked_attempt
        )
        UPDATE processing.jobs AS job
        SET lease_until = heartbeat.checked_at + %(lease_seconds)s * interval '1 second',
            updated_at = heartbeat.checked_at,
            progress = COALESCE(%(progress)s::jsonb, job.progress)
        FROM heartbeat
        WHERE job.id = heartbeat.id AND heartbeat.lease_until > heartbeat.checked_at
        """,
        {
            "job_id": job_id,
            "attempt_id": attempt_id,
            "lease_seconds": lease_seconds,
            "progress": Jsonb(progress) if progress else None,
        },
    )
    return cursor.rowcount == 1


def acknowledge_stopped_attempt(
    cursor: psycopg.Cursor[Any],
    *,
    job_id: str,
    attempt_id: str,
    error: dict[str, str] | None = None,
) -> bool:
    """Release a worker slot after native work stopped without a successful result.

    The supervisor must confirm that no native work for this attempt is still
    running, even if its lease expired. A cancelling job becomes cancelled.
    A running job becomes interrupted for the error code `interrupted` or
    failed otherwise. Committing releases the slot and retained inputs and
    wakes waiting workers. On a regular connection the caller commits or rolls
    back. An autocommit connection groups the queue lock and update in one
    transaction.

    Args:
        cursor: Open cursor on the queue database at read committed isolation.
        job_id: Identifier of the claimed job.
        attempt_id: Token returned when the worker claimed the job.
        error: Sanitized error details to retain, or None when none were reported.

    Returns:
        True if this attempt became terminal. False for a missing, superseded
        or already finished attempt.

    Raises:
        psycopg.Error: If PostgreSQL cannot lock the queue or record the stop.
    """
    connection = cursor.connection
    transaction = connection.transaction() if connection.autocommit else nullcontext()
    with transaction:
        lock_job_queue(cursor)
        cursor.execute(
            """
            UPDATE processing.jobs
            SET status = CASE
                    WHEN status = 'cancelling' THEN 'cancelled'
                    WHEN %(error)s::jsonb ->> 'code' = 'interrupted' THEN 'interrupted'
                    ELSE 'failed'
                END,
                error = %(error)s, updated_at = clock_timestamp()
            WHERE id = %(job_id)s AND attempt_id = %(attempt_id)s
              AND status IN ('running', 'cancelling')
            """,
            {"job_id": job_id, "attempt_id": attempt_id, "error": Jsonb(error)},
        )
        return cursor.rowcount == 1

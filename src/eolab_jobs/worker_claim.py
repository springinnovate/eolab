"""Serialize queue decisions and manage workers' claims, leases and stopped attempts."""

from contextlib import nullcontext
from typing import Any, Final
from uuid import uuid4

import psycopg
from psycopg.types.json import Jsonb

from eolab_jobs.job_notifications import JOB_QUEUE_CHANNEL

# Deployed PostgreSQL single-bigint advisory key, shared by claims and queue writes.
JOB_QUEUE_LOCK_ID: Final = 7_610_329

_WORKER_SLOT_AVAILABLE_SQL: Final = """
SELECT count(*) < %(worker_count)s AS available,
       %(worker_count)s > 1 AND count(*) FILTER (WHERE NOT started_interactive)
           >= %(worker_count)s - 1 AS interactive_only
FROM processing.jobs
WHERE status IN ('running', 'cancelling')
"""

_NEXT_CANDIDATES_SQL: Final = """
WITH policy AS (
    SELECT next_opportunity, waiting.id IS NOT NULL AS waiting_for_peer,
           handoff_until <= clock_timestamp() AS handoff_expired
    FROM processing.scheduling_state state LEFT JOIN processing.jobs waiting
      ON waiting.id=state.waiting_job AND waiting.status='queued'
      AND (waiting.executor_scope IS NULL OR waiting.expires_at IS NULL OR waiting.expires_at > clock_timestamp())
    WHERE state.singleton
), opportunities AS (
    -- Take the first remaining opportunity for each class on the 4:2:1 cycle.
    SELECT DISTINCT ON (urgency) urgency, position, distance
    FROM (SELECT urgency, ordinality-1 AS position,
                 mod(ordinality-1-next_opportunity+7,7) AS distance
          FROM policy, unnest(ARRAY[0,1,0,2,0,1,0]) WITH ORDINALITY AS cycle(urgency,ordinality)) cycle
    ORDER BY urgency,distance
), subscribers AS (
    SELECT j.id, j.executor_scope, s.owner, s.created_at AS submitted_at, s.id AS subscriber_id,
           COALESCE(s.scheduling_group,'processing:' || s.owner) AS scheduling_group,
           s.urgency, min(s.urgency) OVER (PARTITION BY j.id) AS job_urgency,
           j.executor_scope IS NOT DISTINCT FROM %(executor_scope)s::text AS compatible
    FROM processing.jobs AS j
    JOIN processing.job_subscribers AS s ON s.job_id = j.id
    WHERE j.status = 'queued' AND s.status IS NULL
      AND (j.executor_scope IS NULL OR ((j.expires_at IS NULL OR j.expires_at > clock_timestamp()) AND NOT EXISTS (
          SELECT FROM processing.jobs busy WHERE busy.executor_scope=j.executor_scope
          AND busy.status IN ('running','cancelling'))))
      AND (j.executor_scope IS DISTINCT FROM %(executor_scope)s::text OR (
          (%(supported_operations)s::text[] IS NULL OR j.operation=ANY(%(supported_operations)s))
          AND (%(ticket_ranks)s::jsonb IS NULL OR %(ticket_ranks)s::jsonb ? j.id)))
), group_heads AS (
    -- Every executor sees the oldest request that puts this group in line.
    -- The supervisor can spend that turn on its highest-priority eligible ticket.
    SELECT DISTINCT ON (executor_scope,scheduling_group,urgency)
           first_value(id) OVER dispatch AS id, first_value(owner) OVER dispatch AS owner,
           compatible,scheduling_group,urgency,submitted_at,subscriber_id
    FROM subscribers WHERE urgency=job_urgency AND (NOT %(interactive_only)s OR urgency=0)
    WINDOW dispatch AS (
        PARTITION BY executor_scope,scheduling_group,urgency
        ORDER BY (%(ticket_ranks)s::jsonb ->> id)::integer,submitted_at,subscriber_id
    )
    ORDER BY executor_scope,scheduling_group,urgency,submitted_at,subscriber_id
), contenders AS (
    SELECT DISTINCT ON (g.compatible) g.id,g.owner,g.compatible,g.submitted_at,g.subscriber_id,
           g.urgency=0 AS interactive,
           o.position,o.distance,t.started_at
    FROM group_heads g JOIN opportunities o USING (urgency)
    LEFT JOIN processing.job_turns t USING (scheduling_group,urgency)
    ORDER BY g.compatible,o.distance,t.started_at NULLS FIRST,g.submitted_at,g.subscriber_id
)
SELECT contenders.*,policy.waiting_for_peer,policy.handoff_expired FROM contenders,policy
ORDER BY distance,started_at NULLS FIRST,submitted_at,subscriber_id
"""

_CLAIM_SELECTED_JOB_SQL: Final = """
UPDATE processing.jobs AS job
SET status = 'running', attempt_id = %(attempt_id)s,
    started_interactive = %(interactive)s,
    lease_until = statement_timestamp() + %(lease_seconds)s * interval '1 second',
    started_at = statement_timestamp(), updated_at = statement_timestamp()
WHERE job.id = %(id)s
RETURNING job.*, %(owner)s::text AS owner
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
    """Claim the next shared class and group turn that this worker can execute.

    An idle connection commits the claim on return. Inside an existing transaction
    the caller controls the final commit or rollback, including the recorded turn.
    At two or more slots, normal and background attempts may occupy all but one.
    Each attempt keeps its start class until native exit, including cancellation.
    A start using the reserved capacity preserves the next general class turn.
    Start native work only after commit. If the preferred request belongs to a
    peer, wake it and give it up to three seconds to claim. An unresponsive peer
    cannot indefinitely strand available capacity.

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
        ticket_ranks: Eligible transient ticket IDs and their zero-based dispatch positions
            within the winning group and class. Its oldest eligible request determines
            its place against other executors. None uses subscriber FIFO for dispatch.

    Returns:
        The running job row with its selected owner and new attempt ID, or None
        when the pool is full, the eligible peer has the next turn, or this worker
        has no subscribed job eligible for the available capacity.

    Raises:
        psycopg.Error: If PostgreSQL cannot lock, select or update the queue.
    """
    with cursor.connection.transaction():
        lock_job_queue(cursor)
        cursor.execute(_WORKER_SLOT_AVAILABLE_SQL, {"worker_count": worker_count})
        capacity = cursor.fetchone()
        if not capacity["available"]:
            return None
        cursor.execute(
            _NEXT_CANDIDATES_SQL,
            {
                "supported_operations": supported_operations,
                "executor_scope": executor_scope,
                "interactive_only": capacity["interactive_only"],
                "ticket_ranks": (
                    Jsonb(ticket_ranks) if ticket_ranks is not None else None
                ),
            },
        )
        candidates = cursor.fetchall()
        if not candidates:
            return None
        selected = candidates[0]
        if not selected["compatible"]:
            if len(candidates) == 1:
                return None
            local = candidates[1]
            # Repeated polls share the deadline while the original contender is
            # queued. Withdrawn work cannot spend a later contender's handoff.
            if not selected["waiting_for_peer"]:
                cursor.execute(
                    "UPDATE processing.scheduling_state SET waiting_job=%s, "
                    "handoff_until=clock_timestamp()+interval '3 seconds'",
                    (local["id"],),
                )
                cursor.execute("SELECT pg_notify(%s, '')", (JOB_QUEUE_CHANNEL,))
                return None
            if not selected["handoff_expired"]:
                return None
            selected = local
        cursor.execute(
            "UPDATE processing.scheduling_state SET next_opportunity="
            "CASE WHEN %s THEN next_opportunity ELSE %s END, waiting_job=NULL, handoff_until=NULL",
            (capacity["interactive_only"], (selected["position"] + 1) % 7),
        )
        cursor.execute(
            _CLAIM_SELECTED_JOB_SQL,
            {
                "id": selected["id"],
                "owner": selected["owner"],
                "interactive": selected["interactive"],
                "attempt_id": uuid4().hex if attempt_id is None else attempt_id,
                "lease_seconds": lease_seconds,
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

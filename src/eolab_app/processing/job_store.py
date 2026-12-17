"""PostgreSQL adapter for atomic job admission, leases, and owned processing state.

Operation owners validate and serialize their specifications, summaries, and
resource estimates before calling this adapter. Storage never interprets raster
grids, AOI geometry, or any other operation-specific input fields.
"""

from contextlib import contextmanager
from dataclasses import asdict
from datetime import datetime
from importlib.resources import files
from pathlib import Path
import json
from typing import Any, Iterator
from uuid import uuid4
from eolab_app.processing.artifact_manifest import (
    read_artifact_manifest,
    PrivateAttachment,
    PublishedFile,
)
from eolab_app.processing.stage_progress import (
    close_stage_progress,
    merge_stage_progress,
)

import psycopg
from psycopg.rows import dict_row
from psycopg.types.json import Jsonb
from psycopg_pool import ConnectionPool
from eolab_jobs.job_notifications import JOB_QUEUE_CHANNEL
from eolab_jobs.request_slots import PostgresRequestSlots

from eolab_app.processing.models import (
    MAX_STAGED_INPUT_BYTES,
    WORKER_STALE_SECONDS,
    Artifact,
    JobCounts,
    QueueActivity,
    WorkerReport,
    PreparedJobPlan,
    JobSubmission,
    ProcessingError,
    ProcessingLimits,
    JobInputFile,
    JobInputReference,
)
from eolab_jobs.worker_claim import (
    acknowledge_stopped_attempt,
    claim_next_job,
    lock_job_queue,
    renew_job_lease,
)
from eolab_jobs.scheduling import request_scheduling_group

UNFINISHED = ("queued", "running", "cancelling")
VIEW_LEASE_SECONDS = 300


def serialize_retained_metadata(value: dict[str, object] | None) -> Jsonb | None:
    """Check retained job details and convert them to PostgreSQL JSON.

    Args:
        value: Operation details already validated by the calling service, or None.

    Returns:
        A PostgreSQL JSON value of at most 192 KiB, or None. This leaves room for
        the final result or error within the database's combined 256 KiB limit.

    Raises:
        ProcessingError: If the details exceed the size limit or contain non-JSON values.
    """
    if value is None:
        return None
    try:
        if len(json.dumps(value, allow_nan=False).encode("utf-8")) > 192 * 1024:
            raise ValueError("Metadata too large")
    except (ValueError, TypeError) as error:
        raise ProcessingError(
            "metadata_size", "This run exceeds its retained metadata limit.", 413
        ) from error
    return Jsonb(value)


class UnsupportedProcessingSchemaError(RuntimeError):
    """Stop worker startup so an operator can migrate an incompatible Processing database."""


class PostgresJobStore:
    """Own Processing transactions and a bounded, process-local connection pool.

    Composition opens the pool before use and closes it on shutdown. Connections
    are borrowed exclusively per transaction, never retained by jobs or callers.
    """

    def __init__(self, limits: ProcessingLimits, conninfo: str = "") -> None:
        """Configure the adapter without opening a startup-time connection.

        Args:
            limits: Shared deployment admission and lifecycle policy.
            conninfo: Optional test connection string; production uses PG* env.
        """
        self.limits = limits
        self.conninfo = conninfo
        self._pool: ConnectionPool[psycopg.Connection[dict[str, Any]]] = ConnectionPool(
            conninfo,
            kwargs={
                "connect_timeout": 3,
                "row_factory": dict_row,
                "options": "-c statement_timeout=5000 -c lock_timeout=3000",
            },
            min_size=2,
            max_size=8,
            timeout=3,
            max_waiting=64,
            check=ConnectionPool.check_connection,
            open=False,
            name="processing",
        )

    def request_slots(self) -> PostgresRequestSlots:
        """Create the HTTP application's request executor over this durable queue.

        Returns:
            The executor to start once per app lifespan with this pool and worker limit.
        """
        return PostgresRequestSlots(
            self._pool,
            self.limits.worker_count,
            self.limits.lease_seconds,
            self.conninfo,
        )

    def open(self) -> None:
        """Start preparing reusable connections without waiting for the database.

        Transactions wait at most three seconds for an available connection;
        startup can therefore continue serving unrelated application capabilities.
        Calling this again while the pool is open has no effect.

        Raises:
            psycopg_pool.PoolClosed: If this store was already closed.
        """
        self._pool.open()

    def close(self) -> None:
        """Release idle connections and pool threads after consumers stop.

        A borrowed connection is closed when its transaction returns it. Calling
        this again is harmless; this store cannot be reopened after shutdown.
        """
        self._pool.close()

    @contextmanager
    def _transaction(
        self, acquire_lock: bool = False
    ) -> Iterator[psycopg.Cursor[dict[str, Any]]]:
        """Borrow a connection for one optionally locked transaction.

        Commit or roll back before returning the connection, releasing any
        transaction advisory lock. Broken connections are replaced by the pool.

        Args:
            acquire_lock: Acquire Processing's database-wide transaction advisory lock.

        Yields:
            Dictionary-row cursor; all operations are committed or rolled back.

        Raises:
            ProcessingError: If the pool is closed, saturated or unavailable,
                or a database operation fails or times out.
        """
        try:
            with self._pool.connection() as connection:
                with connection.cursor() as cursor:
                    if acquire_lock:
                        lock_job_queue(cursor)
                    yield cursor
        except psycopg.Error as error:
            raise ProcessingError(
                "processing_unavailable",
                "Job processing is temporarily unavailable. Try again shortly.",
                503,
            ) from error

    def migrate(self) -> None:
        """Install or verify the queue schema and upgrade supported queues from version 22 onward.

        Existing version 22 layouts are checked before upgrading because different
        historical Habitat layouts used the same version marker. Version 23 records
        the owners served by each job. Version 24 separates executor restart scopes.
        Version 25 keeps private vector inputs available for retained runs.
        Version 26 stores scheduling groups, class history and the next shared opportunity.
        Version 27 records whether each attempt started as interactive.
        Version 28 allows live executor requests to wait for capacity without a deadline.
        Version 29 keeps private reusable attachments outside the public result metadata.
        Version 30 retains catalog permissions independently of input files and scratch data.
        Version 32 gives view-only subscribers a renewable lifetime outside run history.
        Version 33 repairs prepared Habitat areas moved into licensed catalog folders.
        Version 34 applies analysis access to every model result and transfer.
        Version 35 keeps the latest Processing worker report.
        An up-to-date database is checked without changing its contents.

        Raises:
            UnsupportedProcessingSchemaError: If this worker cannot use the existing schema.
            ProcessingError: If the database is temporarily unavailable.
        """

        resources = files("eolab_jobs")
        latest_version = 35
        with self._transaction(acquire_lock=True) as cursor:
            cursor.execute("SELECT to_regnamespace('processing') AS namespace")
            if cursor.fetchone()["namespace"] is None:
                cursor.execute(resources.joinpath("schema.sql").read_text())
                installed_version = 22
            else:
                try:
                    cursor.execute(
                        "SELECT version FROM processing.schema_version ORDER BY version"
                    )
                    versions = [row["version"] for row in cursor.fetchall()]
                    cursor.execute(resources.joinpath("schema_check.sql").read_text())
                    cursor.nextset()  # The first SELECT binds the stored fields without reading rows.
                    mismatch = cursor.fetchone()
                except (
                    psycopg.errors.UndefinedTable,
                    psycopg.errors.UndefinedColumn,
                ) as error:
                    raise UnsupportedProcessingSchemaError(
                        f"The installed Processing schema is unsupported. {error.diag.message_primary}."
                    ) from error
                if mismatch is not None:
                    raise UnsupportedProcessingSchemaError(
                        "The installed Processing schema is unsupported. "
                        f"Check {mismatch['problem']} before starting this worker."
                    )
                installed_version = versions[-1] if versions else 0
                if not 22 <= installed_version <= latest_version or versions not in (
                    list(range(22, installed_version + 1)),
                    list(range(1, installed_version + 1)),
                ):
                    raise UnsupportedProcessingSchemaError(
                        "The installed Processing schema has an unsupported version history. "
                        f"This worker requires a supported layout from version 22 through {latest_version}."
                    )
                if installed_version >= 26:
                    cursor.execute(
                        "SELECT FROM processing.scheduling_state WHERE singleton"
                    )
                    if cursor.fetchone() is None:
                        raise UnsupportedProcessingSchemaError(
                            "The installed Processing schema is unsupported. The scheduling cursor is missing."
                        )
            for version in range(installed_version + 1, latest_version + 1):
                cursor.execute(resources.joinpath(f"schema_{version}.sql").read_text())

    def interrupt_unfinished_jobs_on_restart(self) -> int:
        """Discard pending work before the restarted worker consumes new jobs.

        Call once at worker startup, after stopping the previous worker and its
        native processes. Its queued, running and cancelling jobs become interrupted;
        completed results and cached values are unchanged. Keep attempt files and
        recorded file sizes until normal cleanup removes the files. Existing
        job notifications tell browsers to read the interrupted status.

        Returns:
            Number of unfinished jobs interrupted by this restart.

        Raises:
            ProcessingError: If PostgreSQL cannot update the jobs.
        """

        with self._transaction(acquire_lock=True) as cursor:
            cursor.execute(
                "UPDATE processing.jobs SET status='interrupted',error=%s,"
                "progress=CASE WHEN progress ? 'stages' THEN "
                "jsonb_set(progress, '{stages,-1,endedAt}', to_jsonb(statement_timestamp())) ELSE progress END,"
                "updated_at=clock_timestamp() "
                "WHERE executor_scope IS NULL AND status IN ('queued','running','cancelling')",
                (
                    Jsonb(
                        {
                            "code": "worker_restarted",
                            "detail": "EOLab restarted before the calculation finished.",
                        }
                    ),
                ),
            )
            return cursor.rowcount

    def save_input(
        self,
        owner: str,
        checksum: str,
        document: str,
    ) -> str:
        """Stage a private input for one day. A job can take ownership at admission.

        Args:
            owner: Current Processing browser-session hash.
            checksum: Operation-owned content identity.
            document: Validated compact JSON without filesystem paths or credentials.

        Returns:
            Opaque identifier usable only by the same owner.

        Raises:
            ProcessingError: If the input or shared storage capacity is exceeded.
        """
        size = len(document.encode("utf-8"))
        if size > 8 * 1024**2:
            raise ProcessingError(
                "input_size",
                "This processing input exceeds the 8 MiB storage limit.",
                413,
            )
        with self._transaction(acquire_lock=True) as cursor:
            cursor.execute(
                "DELETE FROM processing.inputs i WHERE expires_at<=now() "
                "AND NOT EXISTS (SELECT FROM processing.job_inputs r WHERE r.input_id=i.id)"
            )
            cursor.execute(
                "SELECT count(*) AS total, count(*) FILTER (WHERE owner=%s) AS owned, coalesce(sum(bytes),0) AS bytes FROM processing.inputs WHERE expires_at>now()",
                (owner,),
            )
            count = cursor.fetchone()
            if (
                count["total"] >= 128
                or count["owned"] >= 32
                or count["bytes"] + size > MAX_STAGED_INPUT_BYTES
            ):
                raise ProcessingError(
                    "input_capacity",
                    "Temporary storage for calculation inputs is full.",
                    429,
                )
            identifier = uuid4().hex
            cursor.execute(
                "INSERT INTO processing.inputs(id,owner,sha256,payload,bytes,expires_at) VALUES (%s,%s,%s,%s::jsonb,%s,now()+interval '1 day')",
                (identifier, owner, checksum, document, size),
            )
            return identifier

    def get_input(
        self, owner: str, identifier: str, checksum: str, media_type: str, *, include_geometry: bool = True
    ) -> dict[str, Any]:
        """Read a staged input owned by this session in the format its reader expects.

        Args:
            owner: Current browser-session hash.
            identifier: Opaque input ID returned by save_input.
            checksum: Expected immutable content identity.
            media_type: Format required by the caller before returning any payload.
            include_geometry: Read the saved polygons. Tile requests only need the access check.

        Returns:
            Stored JSON to validate at the operation boundary, or an empty object after an access-only check.

        Raises:
            ProcessingError: If the reference is expired, changed or belongs to someone else.
        """
        with self._transaction() as cursor:
            cursor.execute(
                "SELECT CASE WHEN %s THEN payload ELSE '{}'::jsonb END AS payload "
                "FROM processing.inputs WHERE id=%s AND owner=%s AND sha256=%s AND media_type=%s AND expires_at>now()",
                (include_geometry, identifier, owner, checksum, media_type),
            )
            row = cursor.fetchone()
        if row is None:
            raise ProcessingError(
                "input_unavailable",
                "This calculation area expired or is unavailable. Select the layer again.",
                409,
            )
        return row["payload"]

    def discard_input(self, owner: str, identifier: str) -> None:
        """Release the session's staging access while accepted jobs keep the input.

        Args:
            owner: Current browser-session hash.
            identifier: Input to delete, including an already deleted input.

        Raises:
            ProcessingError: If storage is unavailable.
        """
        with self._transaction(acquire_lock=True) as cursor:
            cursor.execute(
                "DELETE FROM processing.inputs i WHERE id=%s AND owner=%s AND expires_at IS NOT NULL "
                "AND NOT EXISTS (SELECT FROM processing.job_inputs r WHERE r.input_id=i.id)",
                (identifier, owner),
            )
            cursor.execute(
                "UPDATE processing.inputs SET expires_at=NULL WHERE id=%s AND owner=%s AND expires_at IS NOT NULL",
                (identifier, owner),
            )

    @staticmethod
    def _authorize_input_reference(
        cursor: psycopg.Cursor[dict[str, Any]], owner: str, reference: JobInputReference
    ) -> None:
        """Check a staged input or the exact input of a run still visible to this owner.

        Args:
            cursor: Locked job admission transaction.
            owner: Requesting Processing session.
            reference: Original input ID, checksum and required format.

        Raises:
            ProcessingError: If the reference is expired, unowned or the wrong format.
        """
        cursor.execute(
            "SELECT FROM processing.inputs i WHERE i.id=%s AND i.owner=%s AND i.sha256=%s "
            "AND i.media_type=%s AND (i.expires_at>now() OR EXISTS ("
            "SELECT FROM processing.job_inputs r JOIN processing.subscribed_jobs j ON j.job_id=r.job_id "
            "WHERE r.input_id=i.id AND j.owner=i.owner AND j.status<>'deleted' AND "
            "(j.status IN ('queued','running','cancelling') OR j.retained_metadata IS NOT NULL "
            "OR (j.status='ready' AND j.expires_at>now()))))",
            (reference.id, owner, reference.sha256, reference.media_type),
        )
        if cursor.fetchone() is None:
            raise ProcessingError(
                "input_unavailable",
                "This vector input is unavailable. Select the layer again.",
                409,
            )

    def find_request(self, owner: str, request_key: str) -> dict[str, Any] | None:
        """Recover a committed job after a lost submission response.

        Args:
            owner: Current session hash.
            request_key: Client idempotency key.

        Returns:
            Matching owned job, including a terminal tombstone, or None.
        """
        with self._transaction() as cursor:
            cursor.execute(
                "SELECT * FROM processing.subscribed_jobs WHERE owner=%s AND request_key=%s",
                (owner, request_key),
            )
            return cursor.fetchone()

    def _inspect_input_file(
        self, cursor: Any, owner: str, run_id: str, artifact_id: str
    ) -> tuple[dict[str, Any], JobInputFile]:
        """Read an owned, available manifest entry within a storage transaction.

        Args:
            cursor: Current transaction cursor; admission also holds the shared lock.
            owner: Requesting session hash.
            run_id: Parent public handle.
            artifact_id: Published file ID.

        Returns:
            Parent row and immutable published identity.

        Raises:
            ProcessingError: If ownership, expiry or publication denies access.
            ValueError: If persisted manifest data is malformed.
        """
        cursor.execute(
            "SELECT *,expires_at>now() AS available FROM processing.subscribed_jobs WHERE id=%s AND owner=%s",
            (run_id, owner),
        )
        row = cursor.fetchone()
        if row is None:
            raise ProcessingError(
                "job_not_found", "This input run is unavailable.", 404
            )
        if row["status"] != "ready" or not row["available"]:
            raise ProcessingError(
                "input_unavailable",
                "This raster result expired or was deleted. Choose another input.",
                409,
            )
        manifest = (row.get("artifact") or {}).get("manifest")
        file = (
            next(
                (
                    file
                    for file in read_artifact_manifest(manifest).files
                    if file.id == artifact_id
                ),
                None,
            )
            if manifest
            else None
        )
        if file is None:
            raise ProcessingError(
                "artifact_not_found", "This input file is unavailable.", 404
            )
        return row, JobInputFile(
            run_id, file.id, file.sha256, file.size, file.media_type, file.role
        )

    def inspect_input_file(
        self, owner: str, run_id: str, artifact_id: str
    ) -> JobInputFile:
        """Read an owned file's identity for a later atomic admission check.

        Args:
            owner: Requesting session hash.
            run_id: Parent public handle.
            artifact_id: Published file ID.

        Returns:
            Published identity; this inspection alone retains no file.

        Raises:
            ProcessingError: If the owned file is not currently available.
        """
        with self._transaction() as cursor:
            return self._inspect_input_file(cursor, owner, run_id, artifact_id)[1]

    def active_input_uploads(self) -> set[str]:
        """Return upload and saved raster tokens needed by unfinished computations.

        Returns:
            Tokens belonging to queued, running or cancelling jobs. The API
            serializes admission with link cleanup before using this snapshot.

        Raises:
            ProcessingError: If the database cannot read the active jobs.
        """
        with self._transaction() as cursor:
            cursor.execute(
                "SELECT token FROM processing.jobs, "
                "LATERAL jsonb_each_text(input_uploads) AS uploads(upload_id,token) "
                "WHERE status IN ('queued','running','cancelling')"
            )
            return {row["token"] for row in cursor.fetchall()}

    def read_retained_input(
        self, identifier: str, attempt: str, run_id: str, artifact_id: str
    ) -> tuple[str, PublishedFile]:
        """Read a file under an accepted job grant instead of its parent's expiry.

        Args:
            identifier: Dependent computation ID.
            attempt: Current worker fencing token.
            run_id: Parent public handle recorded at admission.
            artifact_id: Published file ID recorded at admission.

        Returns:
            Parent storage attempt and immutable published file metadata.

        Raises:
            ProcessingError: If the job stopped, grant is absent or identity changed.
            ValueError: If the stored manifest is invalid.
        """
        with self._transaction() as cursor:
            cursor.execute(
                "SELECT p.attempt_id,p.artifact,i.sha256,i.bytes FROM processing.input_files i "
                "JOIN processing.jobs j ON j.id=i.job_id JOIN processing.jobs p ON p.id=i.parent_id "
                "WHERE j.id=%s AND j.attempt_id=%s AND j.status='running' AND j.lease_until>now() "
                "AND i.run_id=%s AND i.artifact_id=%s",
                (identifier, attempt, run_id, artifact_id),
            )
            row = cursor.fetchone()
            if row is None:
                raise ProcessingError(
                    "input_unavailable",
                    "This job no longer has access to its input file.",
                    409,
                )
            manifest = read_artifact_manifest(row["artifact"]["manifest"])
            file = next(
                (file for file in manifest.files if file.id == artifact_id), None
            )
            if (
                file is None
                or file.sha256 != row["sha256"]
                or file.size != row["bytes"]
            ):
                raise ProcessingError(
                    "source_changed",
                    "An input file changed. Run the tool that created it again.",
                    409,
                )
            return row["attempt_id"], file

    def submit(
        self, owner: str, request_key: str, expected: PreparedJobPlan, request_hash: str
    ) -> dict[str, Any]:
        """Admit one request using the same transaction as batch submissions.

        Args:
            owner: Current session hash.
            request_key: Stable retry identifier scoped to this owner.
            expected: Validated operation inputs and shared-work identity.
            request_hash: Complete request identity.

        Returns:
            Owned subscriber row, including an existing idempotent retry.

        Raises:
            ProcessingError: If admission or storage fails.
            ValueError: If the internal request hash is missing.
        """
        result = self.submit_batch(
            owner,
            [JobSubmission(request_key, request_hash, expected.operation, expected)],
        )[0]
        if isinstance(result, ProcessingError):
            raise result
        return result

    def submit_batch(
        self, owner: str, submissions: list[JobSubmission]
    ) -> list[dict[str, Any] | ProcessingError]:
        """Admit up to fifty requests with one capacity snapshot and transaction.

        The shared lock protects retry and work lookups, capacity decisions and
        inserts. In-memory counts include earlier acceptances in this batch.
        Duplicate work receives separate subscribers; duplicate retry keys reuse
        their original subscriber. Rejections do not discard accepted neighbors.

        Args:
            owner: Current browser-session hash.
            submissions: Validated operation inputs or sanitized resolution errors.

        Returns:
            Owned rows or rejections in input order, after accepted rows commit.

        Raises:
            ValueError: If batch length or an internal request hash is invalid.
            ProcessingError: If the database transaction fails. No partial commit
                is attempted; callers retry with the same per-item keys.
        """
        if not 1 <= len(submissions) <= 50:
            raise ValueError("Submit between one and fifty jobs per transaction")
        if any(not item.request_hash for item in submissions):
            raise ValueError("Direct jobs require a request hash")
        work_keys = list(
            {
                item.prepared.work_key
                for item in submissions
                if isinstance(item.prepared, PreparedJobPlan) and item.prepared.work_key
            }
        )
        outcomes: list[str | ProcessingError] = []
        new_jobs: list[tuple[Any, ...]] = []
        new_subscribers: list[tuple[Any, ...]] = []
        view_subscribers: list[tuple[str, int]] = []
        new_inputs: list[tuple[Any, ...]] = []
        private_inputs: list[tuple[str, str]] = []
        documents = {
            document.reference: document.content
            for item in submissions
            if isinstance(item.prepared, PreparedJobPlan)
            for document in item.prepared.input_documents
        }
        inserted = set()
        with self._transaction(acquire_lock=not documents) as cursor:
            # Transfer each document before taking the shared queue lock. Other
            # transactions see neither the files nor the new job until commit.
            for reference in sorted(documents, key=lambda value: value.id):
                content = documents[reference]
                data = content.read_bytes() if isinstance(content, Path) else content
                cursor.execute(
                    "INSERT INTO processing.inputs(id,owner,sha256,payload,bytes,expires_at,media_type) "
                    "VALUES (%s,%s,%s,%s::jsonb,%s,NULL,%s) ON CONFLICT (id) DO NOTHING RETURNING id",
                    (
                        reference.id,
                        owner,
                        reference.sha256,
                        data.decode("utf-8"),
                        len(data),
                        reference.media_type,
                    ),
                )
                del data
                if cursor.fetchone() is not None:
                    inserted.add(reference)
            if documents:
                lock_job_queue(cursor)
            with (cursor.connection.cursor() as work_cursor,):
                with cursor.connection.pipeline():
                    cursor.execute(
                        "SELECT * FROM processing.subscribed_jobs WHERE owner=%s AND request_key=ANY(%s)",
                        (owner, [item.request_key for item in submissions]),
                    )
                    work_cursor.execute(
                        "SELECT id,work_key,status,catalog_inputs,(status='queued' OR "
                        "(lease_until>now())) AS can_join "
                        "FROM processing.jobs WHERE work_key=ANY(%s) AND status IN ('queued','running')",
                        (work_keys,),
                    )
                existing_rows = cursor.fetchall()
                requests = {row["request_key"]: row for row in existing_rows}
                work = {row["work_key"]: row for row in work_cursor.fetchall()}
            for item in submissions:
                if isinstance(
                    item.prepared, ProcessingError
                ) and item.prepared.code in {
                    "catalog_permission_denied",
                    "catalog_unavailable",
                }:
                    outcomes.append(item.prepared)
                    continue
                existing = requests.get(item.request_key)
                if existing:
                    if (
                        existing["request_hash"] != item.request_hash
                        or existing["operation"] != item.operation
                    ):
                        outcomes.append(
                            ProcessingError(
                                "request_conflict",
                                "That request ID already belongs to different job inputs.",
                                409,
                            )
                        )
                    else:
                        outcomes.append(existing["id"])
                    continue
                expected = item.prepared
                if isinstance(expected, ProcessingError):
                    outcomes.append(expected)
                    continue
                # Existing retries above retain their original grant even after expiry.
                try:
                    for reference in expected.input_references:
                        if reference not in inserted:
                            self._authorize_input_reference(cursor, owner, reference)
                    inputs = []
                    for captured in expected.input_files:
                        parent, current = self._inspect_input_file(
                            cursor, owner, captured.run_id, captured.artifact_id
                        )
                        if current != captured:
                            raise ProcessingError(
                                "source_changed",
                                "The input file changed before this job was accepted.",
                                409,
                            )
                        inputs.append((parent["job_id"], current))
                except ProcessingError as error:
                    outcomes.append(error)
                    continue
                shared = work.get(expected.work_key)
                catalog_inputs = [
                    use.model_dump(exclude_none=True) for use in expected.catalog_inputs
                ]
                if shared and (
                    shared["catalog_inputs"] is None
                    or shared["catalog_inputs"] != catalog_inputs
                ):
                    outcomes.append(
                        ProcessingError(
                            "previous_attempt_stopping",
                            "An earlier calculation is still using this data with different permissions.",
                            409,
                        )
                    )
                    continue
                if shared and not shared["can_join"]:
                    outcomes.append(
                        ProcessingError(
                            "previous_attempt_stopping",
                            "Waiting for the previous attempt to stop. Retrying shortly.",
                            429,
                        )
                    )
                    continue

                identifier = uuid4().hex
                job_id = shared["id"] if shared else identifier
                if not shared:
                    private_inputs.extend(
                        (job_id, reference.id)
                        for reference in expected.input_references
                    )
                    retained_seconds = (
                        max(
                            expected.minimum_retention_seconds,
                            self.limits.result_ttl_seconds,
                            self.limits.metadata_ttl_seconds,
                        )
                        if expected.minimum_retention_seconds is not None
                        else None
                    )
                    new_inputs.extend(
                        (
                            job_id,
                            parent,
                            file.run_id,
                            file.artifact_id,
                            file.sha256,
                            file.size,
                        )
                        for parent, file in inputs
                    )
                    new_jobs.append(
                        (
                            job_id,
                            self.limits.result_ttl_seconds,
                            Jsonb(expected.specification),
                            Jsonb(expected.summary),
                            expected.operation,
                            expected.work_key,
                            serialize_retained_metadata(expected.retained_metadata),
                            retained_seconds or self.limits.metadata_ttl_seconds,
                            retained_seconds,
                            Jsonb(expected.input_uploads),
                            Jsonb(catalog_inputs),
                        )
                    )

                    if expected.work_key:
                        work[expected.work_key] = {
                            "id": job_id,
                            "status": "queued",
                            "can_join": True,
                            "catalog_inputs": catalog_inputs,
                        }
                group = expected.scheduling_group
                if expected.view_only:
                    view_subscribers.append((identifier, VIEW_LEASE_SECONDS))
                if (
                    group is None
                    and (browser_group := request_scheduling_group.get()) is not None
                ):
                    group = browser_group()
                new_subscribers.append(
                    (
                        identifier,
                        job_id,
                        owner,
                        item.request_key,
                        item.request_hash,
                        group,
                        int(expected.urgency),
                        (
                            Jsonb(expected.presentation)
                            if expected.presentation is not None
                            else None
                        ),
                    )
                )
                requests[item.request_key] = {
                    "id": identifier,
                    "request_hash": item.request_hash,
                    "operation": item.operation,
                }

                outcomes.append(identifier)
            with cursor.connection.pipeline():
                if new_jobs:
                    cursor.executemany(
                        "INSERT INTO processing.jobs(id,expires_at,status,spec,reserved_bytes,summary,operation,work_key,retained_metadata,metadata_ttl_seconds,result_ttl_seconds,input_uploads,catalog_inputs,catalog_input_version) "
                        "VALUES (%s,now()+%s*interval '1 second','queued',%s,0,%s,%s,%s,%s,%s,%s,%s,%s,2)",
                        new_jobs,
                    )
                if new_subscribers:
                    cursor.executemany(
                        "INSERT INTO processing.job_subscribers(id,job_id,owner,request_key,request_hash,scheduling_group,urgency,presentation) "
                        "VALUES (%s,%s,%s,%s,%s,%s,%s,%s)",
                        new_subscribers,
                    )
                if new_inputs:
                    cursor.executemany(
                        "INSERT INTO processing.input_files(job_id,parent_id,run_id,artifact_id,sha256,bytes) VALUES (%s,%s,%s,%s,%s,%s)",
                        new_inputs,
                    )
                if view_subscribers:
                    cursor.executemany(
                        "INSERT INTO processing.view_leases(subscriber_id,expires_at) "
                        "VALUES (%s,now()+%s*interval '1 second')",
                        view_subscribers,
                    )
                if private_inputs:
                    cursor.executemany(
                        "INSERT INTO processing.job_inputs(job_id,input_id) VALUES (%s,%s)",
                        private_inputs,
                    )
                unused = {ref.id for ref in inserted} - {
                    input_id for _, input_id in private_inputs
                }
                if unused:
                    cursor.execute(
                        "DELETE FROM processing.inputs WHERE id=ANY(%s)",
                        (list(unused),),
                    )
                if new_jobs:
                    cursor.execute("SELECT pg_notify(%s, '')", (JOB_QUEUE_CHANNEL,))
                cursor.execute(
                    "SELECT * FROM processing.subscribed_jobs WHERE owner=%s AND id=ANY(%s)",
                    (owner, [item for item in outcomes if isinstance(item, str)]),
                )
            rows = {row["id"]: row for row in cursor.fetchall()}
        return [rows[item] if isinstance(item, str) else item for item in outcomes]

    def save_prepared_job(
        self,
        identifier: str,
        attempt: str,
        prepared: PreparedJobPlan,
    ) -> dict[str, Any]:
        """Save prepared inputs while the same worker still owns the running attempt.

        Args:
            identifier: Running computation ID.
            attempt: Current worker attempt token.
            prepared: Validated path-free inputs, display summary and retained run details.

        Returns:
            Updated running job without reserving disk or returning it to the queue.

        Raises:
            ProcessingError: If ownership was lost, cancellation won or storage failed.
        """
        with self._transaction(acquire_lock=True) as cursor:
            cursor.execute(
                "SELECT * FROM processing.jobs WHERE id=%s AND attempt_id=%s "
                "AND status='running' AND lease_until>now() FOR UPDATE",
                (identifier, attempt),
            )
            if cursor.fetchone() is None:
                raise ProcessingError(
                    "job_cancelled", "Job stopped during preparation.", 409
                )
            cursor.execute(
                "UPDATE processing.jobs SET spec=%s,summary=%s,retained_metadata=COALESCE(%s,retained_metadata),"
                "progress=CASE WHEN progress ? 'stages' THEN progress ELSE %s END,updated_at=clock_timestamp() "
                "WHERE id=%s RETURNING *",
                (
                    Jsonb(prepared.specification),
                    Jsonb(prepared.summary),
                    serialize_retained_metadata(prepared.retained_metadata),
                    Jsonb({"phase": "calculating"}),
                    identifier,
                ),
            )
            return cursor.fetchone()

    def get(
        self, identifier: str, owner: str, *, include_input_names: bool = False
    ) -> dict[str, Any]:
        """Read one owned job and optionally the layer names for its saved input details.

        Args:
            identifier: Opaque job ID.
            owner: Current session hash.
            include_input_names: Include names from the job's retained vector documents.

        Returns:
            Owned job record with a mapping of input IDs to names when requested.

        Raises:
            ProcessingError: If no owned record exists.
        """
        with self._transaction() as cursor:
            cursor.execute(
                "SELECT * FROM processing.subscribed_jobs WHERE id=%s AND owner=%s",
                (identifier, owner),
            )
            row = cursor.fetchone()
            if row and include_input_names and row["retained_metadata"]:
                cursor.execute(
                    "SELECT i.id, i.payload->>'name' AS name FROM processing.job_inputs r "
                    "JOIN processing.inputs i ON i.id=r.input_id "
                    "WHERE r.job_id=%s",
                    (row["job_id"],),
                )
                row["vector_input_names"] = {record["id"]: record["name"] for record in cursor if record["name"] is not None}
        if not row:
            raise ProcessingError(
                "job_not_found", "This processing job is unavailable.", 404
            )
        return row

    def update_presentation(
        self, identifier: str, owner: str, changes: dict[str, Any]
    ) -> dict[str, Any]:
        """Update an owner's display settings without changing the shared calculation.

        Args:
            identifier: Public job handle belonging to this owner.
            owner: Current browser-session hash.
            changes: Display fields validated by their owning application service.

        Returns:
            The updated owned job, with its execution, files and creation time unchanged.

        Raises:
            ProcessingError: If the job is unowned, deleted or storage is unavailable.
        """
        with self._transaction(acquire_lock=True) as cursor:
            cursor.execute(
                "SELECT * FROM processing.subscribed_jobs WHERE id=%s AND owner=%s",
                (identifier, owner),
            )
            row = cursor.fetchone()
            if row is None:
                raise ProcessingError(
                    "job_not_found", "This processing job is unavailable.", 404
                )
            if row["status"] == "deleted":
                raise ProcessingError("job_deleted", "This run has been deleted.", 409)
            cursor.execute(
                "UPDATE processing.job_subscribers SET "
                "presentation=COALESCE(presentation,'{}'::jsonb)||%s,"
                "updated_at=clock_timestamp() WHERE id=%s AND owner=%s",
                (Jsonb(changes), identifier, owner),
            )
            cursor.execute(
                "SELECT * FROM processing.subscribed_jobs WHERE id=%s AND owner=%s",
                (identifier, owner),
            )
            return cursor.fetchone()

    def recent_model_stage_timings(
        self, owner: str, operation: str, definition_sha256: str, build: str
    ) -> list[dict[str, Any]]:
        """Read timing observations from comparable completed jobs owned by this session.

        Args:
            owner: Processing session hash authorizing the history read.
            operation: Model calculation operation.
            definition_sha256: Digest of the selected recipe.
            build: Deployment revision that will run the calculation.

        Returns:
            Newest-first workload, grid and stage records from recent ready jobs.
            Results exclude input geometries, file paths and previous forecasts.
        """
        with self._transaction() as cursor:
            cursor.execute(
                """
                SELECT j.summary->'timingWork' AS work, j.summary->'grid' AS grid,
                       j.progress->'stages' AS stages
                FROM processing.job_subscribers s JOIN processing.jobs j ON j.id=s.job_id
                WHERE s.owner=%s AND s.status IS NULL AND j.status='ready' AND j.expires_at>now()
                  AND j.summary->>'operationId'=%s
                  AND j.summary->'model'->>'definitionSha256'=%s
                  AND j.spec->>'applicationBuild'=%s
                  AND j.summary ? 'timingWork' AND j.progress ? 'stages'
                ORDER BY s.created_at DESC LIMIT 32
                """,
                (owner, operation, definition_sha256, build),
            )
            return cursor.fetchall()

    def record_worker_report(
        self, check_in_ages: list[float], memory_bytes: int | None, cpu_cores: float | None
    ) -> None:
        """Replace the single supervisor sample independently of claims and leases.

        Args:
            check_in_ages: Seconds since each worker checked the queue or its job.
            memory_bytes: Current container memory charge, if available.
            cpu_cores: Average cores used by the container, if available.

        Raises:
            ProcessingError: If the database cannot store the report.
        """
        with self._transaction() as cursor:
            cursor.execute(
                """
                INSERT INTO processing.worker_report
                    (observed_at, check_in_ages, memory_bytes, cpu_cores)
                VALUES (statement_timestamp(), %s, %s, %s)
                ON CONFLICT (singleton) DO UPDATE
                SET observed_at=excluded.observed_at, check_in_ages=excluded.check_in_ages,
                    memory_bytes=excluded.memory_bytes, cpu_cores=excluded.cpu_cores
                """,
                (check_in_ages, memory_bytes, cpu_cores),
            )

    def read_queue_activity(self) -> QueueActivity:
        """Read one snapshot of shared slot use, waiting jobs and worker health.

        Returns:
            Counts across all executors and their Processing subset. The database
            clock ages both the supervisor sample and its individual check-ins.

        Raises:
            ProcessingError: If the job database cannot supply the snapshot.
        """
        with self._transaction() as cursor:
            cursor.execute(
                """
                WITH counts AS (
                    SELECT count(*) FILTER (WHERE status <> 'queued') AS running,
                           count(*) FILTER (WHERE status = 'cancelling') AS cancelling,
                           count(*) FILTER (WHERE status = 'queued') AS queued,
                           count(*) FILTER (WHERE status <> 'queued' AND executor_scope IS NULL) AS active_jobs,
                           count(*) FILTER (WHERE status = 'cancelling' AND executor_scope IS NULL) AS stopping_jobs,
                           count(*) FILTER (WHERE status = 'queued' AND executor_scope IS NULL) AS waiting_jobs,
                           count(*) FILTER (WHERE status <> 'queued' AND NOT started_interactive) AS general,
                           min(created_at) FILTER (WHERE status = 'queued') AS oldest
                    FROM processing.jobs WHERE status IN ('queued', 'running', 'cancelling')
                )
                SELECT counts.*, statement_timestamp() AS checked,
                       r.observed_at, r.check_in_ages, r.memory_bytes, r.cpu_cores
                FROM counts LEFT JOIN processing.worker_report r ON r.singleton
                """
            )
            row = cursor.fetchone()
        checked = row["checked"]
        report = None
        if row["observed_at"] is not None:
            age = max(0.0, (checked - row["observed_at"]).total_seconds())
            if age >= WORKER_STALE_SECONDS:
                report = WorkerReport(ageSeconds=age)
            else:
                report = WorkerReport(
                    ageSeconds=age,
                    reporting=sum(
                        elapsed + age < WORKER_STALE_SECONDS
                        for elapsed in row["check_in_ages"]
                    ),
                    memoryBytes=row["memory_bytes"],
                    cpuCores=row["cpu_cores"],
                )
        capacity = self.limits.worker_count
        return QueueActivity(
            observedAt=checked,
            capacity=capacity,
            interactiveOnly=(
                capacity > 1 and row["running"] < capacity and row["general"] == capacity - 1
            ),
            oldestQueuedSeconds=(
                max(0.0, (checked - row["oldest"]).total_seconds()) if row["oldest"] else None
            ),
            running=row["running"],
            cancelling=row["cancelling"],
            queued=row["queued"],
            processing=JobCounts(
                running=row["active_jobs"],
                cancelling=row["stopping_jobs"],
                queued=row["waiting_jobs"],
            ),
            workers=report,
        )

    def list_owned(
        self, owner: str, operations: tuple[str, ...] | None = None
    ) -> list[dict[str, Any]]:
        """Return the recent-job preview used by the existing clip/statistics UI.

        Older jobs remain readable by ID until normal retention removes them.
        Model history uses the separate paginated query instead of this preview.

        Args:
            owner: Hash of the requesting browser's Processing session cookie.
            operations: Optional job types to include before choosing the newest 50.
                None includes all types in the preview.

        Returns:
            Up to 50 matching jobs for this session, newest first.
        """
        with self._transaction() as cursor:
            cursor.execute(
                "SELECT h.* FROM processing.subscribed_jobs h WHERE owner=%s AND status<>'deleted' "
                "AND NOT EXISTS (SELECT FROM processing.view_leases WHERE subscriber_id=h.id) "
                + ("AND operation=ANY(%s) " if operations is not None else "")
                + "ORDER BY subscribed_at DESC LIMIT 50",
                (owner, list(operations)) if operations is not None else (owner,),
            )
            return cursor.fetchall()

    def read_owned_jobs(
        self, owner: str, identifiers: list[str]
    ) -> list[dict[str, Any]]:
        """Read requested session-owned jobs and renew any displayed preview for five minutes.

        Args:
            owner: Current session hash.
            identifiers: Validated public job IDs, at most 100.

        Returns:
            Matching owned records, including deleted jobs, in unspecified order.
            Foreign and nonexistent IDs are omitted.
        """
        with self._transaction() as cursor:
            cursor.execute(
                "UPDATE processing.view_leases v SET expires_at=now()+%s*interval '1 second' "
                "FROM processing.job_subscribers s WHERE s.id=v.subscriber_id AND s.owner=%s "
                "AND s.id=ANY(%s) AND s.status IS NULL AND v.expires_at>now() "
                "AND v.expires_at<now()+%s*interval '1 second'",
                (VIEW_LEASE_SECONDS, owner, identifiers, VIEW_LEASE_SECONDS - 30),
            )
            cursor.execute(
                "SELECT * FROM processing.subscribed_jobs WHERE owner=%s AND id=ANY(%s)",
                (owner, identifiers),
            )
            return cursor.fetchall()

    def list_session_jobs_page(
        self,
        owner: str,
        operations: tuple[str, ...],
        limit: int,
        before: tuple[datetime, str] | None = None,
    ) -> list[dict[str, Any]]:
        """Return one page of jobs belonging to the requesting browser session.

        The owner value is the hash of the browser's Processing cookie, not a user
        account ID. Filtering by it keeps another browser from listing these jobs.
        The continuation cursor chooses older entries but never grants access to them.

        Args:
            owner: Hash of the requesting browser's Processing session cookie.
            operations: Job types to include, such as ``model.run.v1``.
            limit: Number of rows to read, from one to 101. The caller may read one
                extra row to determine whether another page exists.
            before: Return jobs older than this creation-time and job-ID pair;
                None starts at the newest job.

        Returns:
            Matching, nondeleted jobs for this session, newest first. Equal creation
            times are ordered by job ID so page boundaries stay consistent.

        Raises:
            ValueError: If the page size or operation count is invalid.
            ProcessingError: If job storage is unavailable.
        """
        if not 1 <= limit <= 101 or not 1 <= len(operations) <= 16:
            raise ValueError("Invalid operation page limits")
        with self._transaction() as cursor:
            cursor.execute(
                "SELECT h.* FROM processing.subscribed_jobs h WHERE owner=%s "
                "AND NOT EXISTS (SELECT FROM processing.view_leases WHERE subscriber_id=h.id) "
                "AND operation=ANY(%s) AND status<>'deleted' "
                + ("AND (created_at,id)<(%s,%s) " if before else "")
                + "ORDER BY created_at DESC,id DESC LIMIT %s",
                (owner, list(operations), *(before or ()), limit),
            )
            return cursor.fetchall()

    def cancel(
        self,
        identifier: str,
        owner: str,
        delete: bool = False,
        undo_seconds: int = 0,
    ) -> dict[str, Any]:
        """Cancel only this subscriber; stop computation when nobody needs it.

        Deleting a completed handle immediately removes that caller's access.
        Files remain while other subscribers, transfers or accepted dependent
        jobs need them. Deletion does not cancel those dependent jobs. An explicit
        Undo window retains the underlying completed job until dismissal or timeout.

        Args:
            identifier: Caller-owned public job handle.
            owner: Current session hash.
            delete: Delete a terminal handle or release a view-only handle at any stage.
            undo_seconds: Optional deletion Undo window, from zero to sixty seconds.
                Retried deletion requests preserve the original window.

        Returns:
            Updated subscriber state, including cancelling while its last worker exits.

        Raises:
            ProcessingError: If the handle is unowned or deletion targets active work.
        """
        if not 0 <= undo_seconds <= 60 or undo_seconds and not delete:
            raise ProcessingError("invalid_deletion", "Invalid deletion Undo window.")
        with self._transaction(acquire_lock=True) as cursor:
            cursor.execute(
                "SELECT * FROM processing.subscribed_jobs WHERE id=%s AND owner=%s",
                (identifier, owner),
            )
            row = cursor.fetchone()
            if not row:
                raise ProcessingError(
                    "job_not_found", "This processing job is unavailable.", 404
                )
            if delete and row["status"] in UNFINISHED:
                cursor.execute(
                    "SELECT FROM processing.view_leases WHERE subscriber_id=%s",
                    (identifier,),
                )
                if undo_seconds or cursor.fetchone() is None:
                    raise ProcessingError(
                        "job_active",
                        "Cancel this job and wait for it to stop before deleting it.",
                        409,
                    )
            if delete and row["status"] == "deleted":
                return row
            if delete or row["status"] in UNFINISHED:
                cursor.execute(
                    "UPDATE processing.job_subscribers SET status=%s,"
                    "status_before_deletion=status,deletion_id=%s,"
                    "deletion_undo_until=CASE WHEN %s>0 THEN clock_timestamp()+%s*interval '1 second' END,"
                    "updated_at=clock_timestamp() WHERE id=%s",
                    (
                        "deleted" if delete else "cancelled",
                        uuid4().hex if undo_seconds else None,
                        undo_seconds,
                        undo_seconds,
                        identifier,
                    ),
                )
                stopped = self._stop_unobserved_jobs(cursor, [row["job_id"]])
                if not delete and stopped == ["cancelling"]:
                    cursor.execute(
                        "UPDATE processing.job_subscribers SET status='cancelling' WHERE id=%s",
                        (identifier,),
                    )
            cursor.execute(
                "SELECT * FROM processing.subscribed_jobs WHERE id=%s", (identifier,)
            )
            return cursor.fetchone()

    @staticmethod
    def _stop_unobserved_jobs(cursor: Any, identifiers: list[str]) -> list[str]:
        """Stop work or withdraw files once the last subscriber and undo hold are gone.

        Args:
            cursor: Cursor holding the Processing lifecycle lock.
            identifiers: Internal job IDs whose subscriber just left.

        Returns:
            New states for jobs without a remaining subscriber.
        """
        cursor.execute(
            "UPDATE processing.jobs j SET status=CASE "
            "WHEN status='queued' THEN 'cancelled' WHEN status='running' THEN 'cancelling' "
            "WHEN status='ready' THEN 'deleted' ELSE status END,updated_at=clock_timestamp() "
            "WHERE id=ANY(%s) AND NOT EXISTS (SELECT FROM processing.job_subscribers s WHERE s.job_id=j.id "
            "AND (s.status IS NULL OR s.deletion_undo_until>clock_timestamp())) RETURNING status",
            (identifiers,),
        )
        return [row["status"] for row in cursor.fetchall()]

    def resolve_deletion(
        self, identifier: str, owner: str, deletion_id: str, restore: bool
    ) -> dict[str, Any]:
        """Undo or finalize one exact deletion without changing result expiry.

        Args:
            identifier: Public job handle belonging to the requesting session.
            owner: Hash of the browser session.
            deletion_id: Identity returned by the deletion being acted on.
            restore: Restore access before the deadline; otherwise end Undo now.

        Returns:
            Current owned job state, including an idempotent repeated restoration.

        Raises:
            ProcessingError: If ownership, deletion identity or the Undo window fails.
        """
        with self._transaction(acquire_lock=True) as cursor:
            cursor.execute(
                "SELECT *,deletion_undo_until>clock_timestamp() AS can_undo "
                "FROM processing.job_subscribers WHERE id=%s AND owner=%s",
                (identifier, owner),
            )
            subscriber = cursor.fetchone()
            if subscriber is None:
                raise ProcessingError(
                    "job_not_found", "This processing job is unavailable.", 404
                )
            if subscriber["deletion_id"] != deletion_id:
                raise ProcessingError(
                    "deletion_changed",
                    "This deletion has changed. Refresh the run list.",
                    409,
                )
            if restore and subscriber["status"] == "deleted":
                if not subscriber["can_undo"]:
                    raise ProcessingError(
                        "undo_expired", "The time to undo this deletion has ended.", 409
                    )
                cursor.execute(
                    "UPDATE processing.job_subscribers SET status=status_before_deletion,"
                    "deletion_undo_until=NULL,updated_at=clock_timestamp() "
                    "WHERE id=%s AND deletion_undo_until>clock_timestamp() RETURNING id",
                    (identifier,),
                )
                if cursor.fetchone() is None:
                    raise ProcessingError(
                        "undo_expired", "The time to undo this deletion has ended.", 409
                    )
            elif not restore and subscriber["status"] == "deleted":
                cursor.execute(
                    "UPDATE processing.job_subscribers SET deletion_undo_until=NULL,"
                    "updated_at=clock_timestamp() WHERE id=%s",
                    (identifier,),
                )
                self._finalize_deleted_jobs(cursor)
            cursor.execute(
                "SELECT * FROM processing.subscribed_jobs WHERE id=%s AND owner=%s",
                (identifier, owner),
            )
            return cursor.fetchone()

    def _finalize_deleted_jobs(self, cursor: Any) -> None:
        """Release deletion holds whose Undo windows ended, within the lifecycle lock.

        Args:
            cursor: Cursor in the caller's locked Processing transaction.
        """
        cursor.execute(
            "UPDATE processing.job_subscribers SET deletion_undo_until=NULL,updated_at=clock_timestamp() "
            "WHERE deletion_undo_until<=clock_timestamp()"
        )
        cursor.execute(
            "UPDATE processing.jobs j SET status='deleted',updated_at=clock_timestamp() "
            "WHERE j.status='ready' AND EXISTS (SELECT 1 FROM processing.job_subscribers s "
            "WHERE s.job_id=j.id AND s.status='deleted' AND s.deletion_id IS NOT NULL) "
            "AND NOT EXISTS (SELECT 1 FROM processing.job_subscribers s WHERE s.job_id=j.id "
            "AND (s.status IS NULL OR s.deletion_undo_until>clock_timestamp()))"
        )

    def extend_result_lifetime(
        self, identifier: str, owner: str, seconds: int
    ) -> dict[str, Any]:
        """Keep an available result and its details until at least now plus a duration.

        Serialize renewal with deletion, expiry and cleanup. Existing later
        deadlines are preserved, and retained bytes and input grants are unchanged.
        The application owner chooses the duration; callers cannot revive expired
        results or details even while another reader still retains the files.

        Args:
            identifier: Caller-owned public job handle.
            owner: Hash of the requesting browser session.
            seconds: Positive retention duration, at most one year.

        Returns:
            The owned job with the same deadline for results and saved details.

        Raises:
            ProcessingError: If ownership, availability or the duration is invalid.
        """
        if not 1 <= seconds <= 31_536_000:
            raise ProcessingError("invalid_retention", "Invalid result lifetime.")
        with self._transaction(acquire_lock=True) as cursor:
            cursor.execute(
                "SELECT *, expires_at>clock_timestamp() AS available "
                "FROM processing.subscribed_jobs WHERE id=%s AND owner=%s",
                (identifier, owner),
            )
            row = cursor.fetchone()
            if row is None:
                raise ProcessingError(
                    "job_not_found", "This processing job is unavailable.", 404
                )
            if (
                row["status"] != "ready"
                or not row["available"]
                or row["artifact"] is None
                or row["retained_metadata"] is None
            ):
                raise ProcessingError(
                    "result_unavailable",
                    "Only a completed run with available files and details can be extended.",
                    409,
                )
            cursor.execute(
                "UPDATE processing.jobs SET "
                "expires_at=greatest(expires_at,metadata_expires_at,statement_timestamp()+%s*interval '1 second'),"
                "metadata_expires_at=greatest(expires_at,metadata_expires_at,statement_timestamp()+%s*interval '1 second'),"
                "updated_at=clock_timestamp() WHERE id=%s "
                "AND expires_at>statement_timestamp() AND metadata_expires_at>statement_timestamp() RETURNING id",
                (seconds, seconds, row["job_id"]),
            )
            if cursor.fetchone() is None:
                raise ProcessingError(
                    "result_unavailable",
                    "This run expired before it could be extended.",
                    409,
                )
            cursor.execute(
                "SELECT * FROM processing.subscribed_jobs WHERE id=%s AND owner=%s",
                (identifier, owner),
            )
            return cursor.fetchone()

    def claim_next_job(
        self,
        *,
        supported_operations: list[str] | None = None,
        attempt_id: str | None = None,
    ) -> dict[str, Any] | None:
        """Claim the next eligible session's job when a shared worker slot is available.

        The shared class cycle selects start opportunities across executors. Within
        a class the least recently served scheduling group takes the next turn.
        A shared start credits each active subscriber's group and class.
        Running and cancelling jobs retain their slots until native exit is confirmed.
        A lost heartbeat never releases capacity. Container replacement interrupts
        unfinished jobs only after the previous worker and its native children stop.
        There is no execution deadline, memory reservation or disk admission gate.

        Args:
            supported_operations: Operation IDs the worker can execute. An empty list
                claims nothing. None selects across all operations.
            attempt_id: Fresh token supplied by the worker for lost-reply recovery.
                When omitted, the scheduler assigns the token.

        Returns:
            Claimed job with a new attempt token, or None when no slot or eligible
            job is available.

        Raises:
            ProcessingError: If the database cannot complete the claim.
        """

        with self._transaction() as cursor:
            row = claim_next_job(
                cursor,
                worker_count=self.limits.worker_count,
                lease_seconds=self.limits.lease_seconds,
                supported_operations=supported_operations,
                attempt_id=attempt_id,
            )
            return self._claim_with_inputs(cursor, row) if row is not None else None

    @staticmethod
    def _claim_with_inputs(
        cursor: psycopg.Cursor[dict[str, Any]], job: dict[str, Any]
    ) -> dict[str, Any]:
        """Include the retained vector input IDs when returning a fresh or recovered claim.

        Args:
            cursor: Transaction holding the claim.
            job: Running job owned by this worker attempt.

        Returns:
            The claimed job with its input IDs in stable order.
        """
        cursor.execute(
            "SELECT input_id FROM processing.job_inputs WHERE job_id=%s ORDER BY input_id",
            (job["id"],),
        )
        return {**job, "input_ids": [row["input_id"] for row in cursor]}

    def read_job_input(self, identifier: str, attempt: str, input_id: str) -> dict[str, Any]:
        """Read one retained input for the running attempt without holding the queue lock.

        Args:
            identifier: Claimed computation ID.
            attempt: Current worker attempt token.
            input_id: Retained input to materialize next.

        Returns:
            The decoded source document.

        Raises:
            ProcessingError: The attempt stopped or does not own this input.
        """
        with self._transaction() as cursor:
            cursor.execute(
                "SELECT i.payload FROM processing.jobs j JOIN processing.job_inputs r ON r.job_id=j.id "
                "JOIN processing.inputs i ON i.id=r.input_id "
                "WHERE j.id=%s AND j.attempt_id=%s AND j.status='running' AND r.input_id=%s",
                (identifier, attempt, input_id),
            )
            row = cursor.fetchone()
        if row is None:
            raise ProcessingError("job_cancelled", "Calculation stopped before reading its input.", 409)
        return row["payload"]

    def recover_unstarted_claim(self, attempt_id: str) -> dict[str, Any] | None:
        """Recover a claim whose reply was lost before this lane launched native work.

        Take the queue lock before looking up the token so the original claim's
        commit or rollback is visible. Only this lane can certify that its native
        work never started and safely finish its cancelled or expired attempt.

        Args:
            attempt_id: Fresh token the worker supplied for the unanswered claim.

        Returns:
            The job to execute after renewing its lease, or None when this attempt
            has no work left to run.

        Raises:
            ProcessingError: If the database cannot confirm the claim outcome.
        """
        with self._transaction(acquire_lock=True) as cursor:
            cursor.execute(
                "SELECT * FROM processing.jobs WHERE attempt_id=%s "
                "AND status IN ('running','cancelling')",
                (attempt_id,),
            )
            job = cursor.fetchone()
            if job is None:
                return None
            if renew_job_lease(
                cursor,
                job_id=job["id"],
                attempt_id=attempt_id,
                lease_seconds=self.limits.lease_seconds,
                progress={},
            ):
                return self._claim_with_inputs(cursor, job)
            acknowledge_stopped_attempt(
                cursor,
                job_id=job["id"],
                attempt_id=attempt_id,
                error={
                    "code": "interrupted",
                    "detail": "The calculation was cancelled or interrupted before it started.",
                },
            )
            return None

    def heartbeat(
        self, identifier: str, attempt: str, progress: dict[str, Any]
    ) -> bool:
        """Renew one live attempt and report whether work should continue.

        Args:
            identifier: Running job.
            attempt: Current fencing token.
            progress: Bounded, owner-defined fields. An empty mapping keeps the
                last recorded progress.

        Returns:
            True if renewed, or False after cancellation or loss of the attempt
            or its lease.

        Raises:
            ProcessingError: If the database cannot complete the heartbeat.
        """
        with self._transaction() as cursor:
            if progress.get("stages"):
                cursor.execute(
                    "SELECT progress FROM processing.jobs WHERE id=%s AND attempt_id=%s AND status='running' FOR NO KEY UPDATE",
                    (identifier, attempt),
                )
                row = cursor.fetchone()
                if row is None:
                    return False
                progress = merge_stage_progress(row["progress"], progress)
            return renew_job_lease(
                cursor,
                job_id=identifier,
                attempt_id=attempt,
                lease_seconds=self.limits.lease_seconds,
                progress=progress,
            )

    def retain_private_attachments(
        self, identifier: str, attempt: str, request_key: str
    ) -> list[tuple[str, PrivateAttachment]]:
        """Retain one owned fit per resolved training identity for the current request.

        Args:
            identifier: Independent requesting computation with an active subscriber.
            attempt: Current worker lease token, checked before granting access.
            request_key: Scoped training request digest supplied by the worker.

        Returns:
            Provider attempt IDs and private descriptors. For each resolved training
            identity the newest available provider is retained. Grants last until
            native exit, including after the provider expires or is deleted.

        Raises:
            ProcessingError: Durable storage is unavailable.
            ValidationError: Persisted file metadata violates its private contract.
        """
        with self._transaction(acquire_lock=True) as cursor:
            cursor.execute(
                """
                WITH candidates AS (
                SELECT DISTINCT ON (p.private_attachment->>'training_key')
                       p.id, p.attempt_id, p.private_attachment, provider.id AS run_id
                FROM processing.jobs consumer
                JOIN processing.job_subscribers requester ON requester.job_id=consumer.id AND requester.status IS NULL
                JOIN processing.job_subscribers provider ON provider.owner=requester.owner AND provider.status IS NULL
                JOIN processing.jobs p ON p.id=provider.job_id AND p.operation=consumer.operation
                WHERE consumer.id=%s AND consumer.attempt_id=%s AND consumer.status='running'
                  AND consumer.lease_until>clock_timestamp() AND consumer.work_key IS NULL
                  AND p.status='ready' AND p.expires_at>clock_timestamp() AND p.work_key IS NULL
                  AND consumer.catalog_inputs @> COALESCE(p.summary->'fitCatalogInputs', p.catalog_inputs)
                  AND p.private_attachment IS NOT NULL AND p.private_attachment->>'request_key'=%s
                ORDER BY p.private_attachment->>'training_key', p.updated_at DESC, p.id
                ), grants AS (
                    INSERT INTO processing.input_files(job_id,parent_id,run_id,artifact_id,sha256,bytes)
                    SELECT %s, id, run_id, 'private-attachment', private_attachment->>'sha256',
                           (private_attachment->>'size')::bigint FROM candidates
                    ON CONFLICT DO NOTHING
                )
                SELECT attempt_id, private_attachment FROM candidates
                """,
                (identifier, attempt, request_key, identifier),
            )
            return [
                (row["attempt_id"], PrivateAttachment(**row["private_attachment"]))
                for row in cursor.fetchall()
            ]

    def finish(
        self,
        identifier: str,
        attempt: str,
        artifact: Artifact | None,
        error: dict[str, str] | None = None,
        reusable_results: dict[str, dict[str, object]] | None = None,
        final_progress: dict[str, Any] | None = None,
    ) -> bool:
        """Publish the result or record why the worker stopped without one.

        Results use the lifetime captured by the operation at admission, when
        supplied; ordinary jobs retain the deployment's result lifetime. Captured
        result and metadata deadlines start together on successful completion.

        Args:
            identifier: Running job.
            attempt: Execution fencing token.
            artifact: Atomically published immutable result, or None after native
                exit on failure, interruption or cancellation.
                Manifest-backed results record the retained bytes of every file and the inventory.
            error: Sanitized reason for a failed or interrupted operation.
            reusable_results: Small completed values keyed by the operation's
                input hash. Stored only if this attempt becomes ready.
            final_progress: Measurements captured after a stopped native child exits.

        Returns:
            True only if the still-current attempt reached the requested state.

        Raises:
            ProcessingError: If durable storage is unavailable.
            ValidationError: If the supplied manifest violates its storage contract.
        """
        if artifact is not None:
            with self._transaction(acquire_lock=True) as cursor:
                cursor.execute(
                    "SELECT *,clock_timestamp() AS verified_at FROM processing.jobs WHERE id=%s AND attempt_id=%s AND status IN ('running','cancelling') FOR UPDATE",
                    (identifier, attempt),
                )
                row = cursor.fetchone()
                if not row:
                    return False
                retained_bytes = artifact.size
                if artifact.manifest is not None:
                    retained_bytes = read_artifact_manifest(
                        artifact.manifest
                    ).total_bytes
                metadata = asdict(artifact)
                attachment = metadata.pop("private_attachment", None)
                if artifact.private_attachment is not None:
                    retained_bytes += artifact.private_attachment.size
                cursor.execute(
                    "UPDATE processing.jobs SET status='ready',artifact=%s,private_attachment=%s,reserved_bytes=%s,expires_at=now()+%s*interval '1 second',updated_at=now(),progress=%s WHERE id=%s AND status='running' AND lease_until>now() RETURNING id",
                    (
                        Jsonb(metadata),
                        Jsonb(attachment) if attachment is not None else None,
                        retained_bytes,
                        row["result_ttl_seconds"] or self.limits.result_ttl_seconds,
                        Jsonb(
                            {
                                **(
                                    close_stage_progress(
                                        row["progress"], row["verified_at"]
                                    )
                                    if row["progress"].get("stages")
                                    else {}
                                ),
                                "phase": "ready",
                            }
                        ),
                        identifier,
                    ),
                )
                completed = cursor.fetchone() is not None
                if (
                    completed
                    and reusable_results
                    and self.limits.calculation_cache_capacity > 0
                ):
                    cursor.execute(
                        "DELETE FROM processing.calculation_results WHERE expires_at <= now()"
                    )
                    for key, payload in reusable_results.items():
                        # Leave oversized results uncached rather than failing a completed job.
                        if (
                            len(json.dumps(payload, allow_nan=False).encode("utf-8"))
                            > 32768
                        ):
                            continue
                        cursor.execute(
                            "INSERT INTO processing.calculation_results(cache_key,payload,expires_at) "
                            "VALUES (%s,%s,now()+%s*interval '1 second') ON CONFLICT DO NOTHING",
                            (
                                key,
                                Jsonb(payload),
                                self.limits.calculation_cache_ttl_seconds,
                            ),
                        )
                    cursor.execute(
                        "DELETE FROM processing.calculation_results WHERE cache_key IN "
                        "(SELECT cache_key FROM processing.calculation_results "
                        "ORDER BY created_at DESC,cache_key OFFSET %s)",
                        (self.limits.calculation_cache_capacity,),
                    )
                return completed
        with self._transaction(acquire_lock=True) as cursor:
            acknowledged = acknowledge_stopped_attempt(
                cursor, job_id=identifier, attempt_id=attempt, error=error
            )
            if acknowledged:
                cursor.execute(
                    "SELECT progress,updated_at FROM processing.jobs WHERE id=%s AND (progress ? 'stages' OR %s)",
                    (identifier, bool(final_progress)),
                )
                if row := cursor.fetchone():
                    progress = (
                        merge_stage_progress(row["progress"], final_progress)
                        if final_progress
                        else row["progress"]
                    )
                    cursor.execute(
                        "UPDATE processing.jobs SET progress=%s WHERE id=%s",
                        (
                            Jsonb(close_stage_progress(progress, row["updated_at"])),
                            identifier,
                        ),
                    )
            return acknowledged

    def get_cached_calculation_results(
        self, keys: list[str]
    ) -> dict[str, dict[str, object]]:
        """Read unexpired numerical results for operation-generated input hashes.

        Callers must authorize the current raster and area before using these
        shared values. This method returns no job IDs or download permissions.

        Args:
            keys: At most five hashes generated from validated calculation inputs.

        Returns:
            Matching payloads by hash; missing or expired entries are omitted.

        Raises:
            ProcessingError: If PostgreSQL is unavailable.
            ValueError: If more than five keys are requested.
        """
        if len(keys) > 5:
            raise ValueError("At most five cached calculations can be requested")
        if not keys or self.limits.calculation_cache_capacity <= 0:
            return {}
        with self._transaction() as cursor:
            cursor.execute(
                "SELECT cache_key,payload FROM processing.calculation_results "
                "WHERE cache_key=ANY(%s) AND expires_at>now()",
                (keys,),
            )
            return {row["cache_key"]: row["payload"] for row in cursor.fetchall()}

    def catalog_parent(self, subscriber_id: str) -> dict[str, Any] | None:
        """Find the source permissions of a parent referenced by a retained calculation.

        Args:
            subscriber_id: Run handle read from a stored calculation's private input.

        Returns:
            The parent calculation ID and its catalog requirements, if still retained.
        """
        with self._transaction() as cursor:
            cursor.execute(
                "SELECT j.id AS job_id,j.catalog_inputs,j.catalog_input_version FROM processing.job_subscribers s "
                "JOIN processing.jobs j ON j.id=s.job_id WHERE s.id=%s",
                (subscriber_id,),
            )
            return cursor.fetchone()

    def historical_job(self, identifier: str) -> dict[str, Any] | None:
        """Read the saved worker plan and model invocation for an older calculation.

        Args:
            identifier: Internal calculation ID obtained from an authorized job,
                transfer, or a parent of that calculation.

        Returns:
            The computation record needed to identify its catalog inputs, if retained.
        """
        with self._transaction() as cursor:
            cursor.execute(
                "SELECT id,operation,spec,retained_metadata FROM processing.jobs WHERE id=%s",
                (identifier,),
            )
            return cursor.fetchone()

    def transfer_catalog_record(self, lease: str) -> dict[str, Any] | None:
        """Return a live transfer's originating session and underlying catalog permissions.

        Args:
            lease: Opaque server-issued transfer identity.

        Returns:
            Its current job and session references, or None once released or expired.
        """
        with self._transaction() as cursor:
            cursor.execute(
                "SELECT j.id AS job_id,j.catalog_inputs,j.catalog_input_version,t.catalog_subject "
                "FROM processing.transfers t JOIN processing.jobs j ON j.id=t.job_id "
                "WHERE t.id=%s AND t.expires_at>now()",
                (lease,),
            )
            return cursor.fetchone()

    def acquire_transfer(
        self,
        identifier: str,
        owner: str,
        catalog_subject: dict[str, str] | None = None,
    ) -> tuple[dict[str, Any], str]:
        """Atomically acquire a result lease before worker expiry can remove it.

        Args:
            identifier: Owned ready job.
            owner: Current session hash.
            catalog_subject: Non-redeemable browser session references for checking later reads.

        Returns:
            Job metadata and renewable opaque transfer ID.

        Raises:
            ProcessingError: If the result is unavailable or transfer capacity is full.
        """
        with self._transaction(acquire_lock=True) as cursor:
            cursor.execute("DELETE FROM processing.transfers WHERE expires_at<=now()")
            cursor.execute(
                "SELECT * FROM processing.subscribed_jobs WHERE id=%s AND owner=%s",
                (identifier, owner),
            )
            row = cursor.fetchone()
            if not row:
                raise ProcessingError(
                    "job_not_found", "This processing job is unavailable.", 404
                )
            cursor.execute(
                "SELECT id FROM processing.jobs WHERE id=%s AND status='ready' AND expires_at>now()",
                (row["job_id"],),
            )
            if not cursor.fetchone() or row["status"] != "ready":
                raise ProcessingError(
                    "result_unavailable",
                    "This job result is not ready or its download has expired.",
                    409,
                )
            cursor.execute(
                "SELECT count(*) AS total, count(*) FILTER (WHERE job_id=%s) AS count FROM processing.transfers",
                (row["job_id"],),
            )
            transfers = cursor.fetchone()
            if transfers["count"] >= 4 or transfers["total"] >= 64:
                raise ProcessingError(
                    "download_busy",
                    "Too many downloads of this job result are already open.",
                    429,
                )
            lease = uuid4().hex
            cursor.execute(
                "INSERT INTO processing.transfers(id,job_id,expires_at,catalog_subject,subscriber_id) VALUES (%s,%s,now()+%s*interval '1 second',%s,%s)",
                (
                    lease,
                    row["job_id"],
                    self.limits.transfer_seconds,
                    Jsonb(catalog_subject or {}),
                    identifier,
                ),
            )
            return row, lease

    def get_transferred_result(self, identifier: str, lease: str) -> dict[str, Any]:
        """Resolve a ready run using an existing internal read capability.

        The browser's owner was checked when acquiring the transfer. Its opaque
        capability retains that job's files; it cannot authorize another job.
        The caller must keep renewing the transfer until its reader has stopped.

        Args:
            identifier: Opaque subscribed run identity.
            lease: Server-issued transfer capability, never a browser owner hash.

        Returns:
            Ready run metadata while both the subscription and transfer are live.

        Raises:
            ProcessingError: If the capability, run or result lifetime is unavailable.
        """
        with self._transaction() as cursor:
            cursor.execute(
                "SELECT j.*,t.catalog_subject FROM processing.subscribed_jobs j "
                "JOIN processing.transfers t ON t.job_id=j.job_id AND t.subscriber_id=j.id "
                "WHERE j.id=%s AND t.id=%s AND t.expires_at>now() "
                "AND j.status='ready' AND j.expires_at>now()",
                (identifier, lease),
            )
            row = cursor.fetchone()
            if row is None:
                raise ProcessingError(
                    "result_unavailable", "This result is no longer available.", 404
                )
            return row

    def transfer_heartbeat(self, lease: str, release: bool = False) -> bool:
        """Renew or release a bounded download lease.

        Args:
            lease: Opaque transfer ID minted by acquire_transfer.
            release: Delete the lease after response completion/disconnection.

        Returns:
            Whether the transfer lease still exists.
        """
        with self._transaction() as cursor:
            if release:
                cursor.execute(
                    "DELETE FROM processing.transfers WHERE id=%s RETURNING id",
                    (lease,),
                )
            else:
                cursor.execute(
                    "UPDATE processing.transfers SET expires_at=now()+%s*interval '1 second' WHERE id=%s AND expires_at>now() RETURNING id",
                    (self.limits.transfer_seconds, lease),
                )
            return cursor.fetchone() is not None

    def available_result(self, identifier: str) -> dict[str, Any] | None:
        """Read current result metadata for trusted lifecycle reconciliation.

        This internal lookup does not authorize a user or grant file access.

        Args:
            identifier: Opaque result handle previously registered by the application.

        Returns:
            An unexpired ready result, or None after expiry, deletion or cleanup.

        Raises:
            ProcessingError: If the database is unavailable; callers must retry.
        """
        with self._transaction() as cursor:
            cursor.execute(
                "SELECT * FROM processing.subscribed_jobs WHERE id=%s AND status='ready' AND expires_at>now()",
                (identifier,),
            )
            return cursor.fetchone()

    def cleanup_candidates(self) -> list[dict[str, Any]]:
        """Prune old job records, expire inputs/results, and find removable files.

        Already-cleaned terminal jobs are forgotten seven days after their last
        update, once their saved metadata has also expired and no transfer is active.
        Pruning runs even when no files need removal; submission and individual
        cleanup acknowledgements do not prune. A withdrawn executor ticket can
        be forgotten when its original admission deadline passes.

        Returns:
            At most 100 jobs whose files have no active transfer or dependent job.
            Their byte counts are cleared after the worker removes the files.

        Raises:
            ProcessingError: If the database cannot update expiration or read jobs.
        """

        with self._transaction(acquire_lock=True) as cursor:
            cursor.execute("DELETE FROM processing.transfers WHERE expires_at<=now()")
            cursor.execute(
                "WITH expired AS (DELETE FROM processing.view_leases WHERE expires_at<=now() "
                "RETURNING subscriber_id) UPDATE processing.job_subscribers s "
                "SET status='deleted',updated_at=clock_timestamp() FROM expired "
                "WHERE s.id=expired.subscriber_id AND s.status IS DISTINCT FROM 'deleted' RETURNING s.job_id"
            )
            abandoned = [row["job_id"] for row in cursor.fetchall()]
            if abandoned:
                self._stop_unobserved_jobs(cursor, abandoned)
            self._delete_old_job_records(cursor)
            cursor.execute(
                "DELETE FROM processing.job_turns t WHERE started_at < now()-interval '1 day' "
                "AND NOT EXISTS (SELECT FROM processing.job_subscribers s "
                "JOIN processing.jobs j ON j.id=s.job_id WHERE j.status='queued' AND s.status IS NULL "
                "AND s.urgency=t.urgency AND COALESCE(s.scheduling_group,'processing:' || s.owner)=t.scheduling_group)"
            )
            cursor.execute(
                "DELETE FROM processing.jobs WHERE executor_scope IS NOT NULL "
                "AND status IN ('queued','cancelled') AND expires_at<=clock_timestamp()"
            )
            self._finalize_deleted_jobs(cursor)
            cursor.execute(
                "UPDATE processing.jobs SET retained_metadata=NULL,retained_outcome=NULL "
                "WHERE metadata_expires_at<=now() AND retained_metadata IS NOT NULL"
            )
            cursor.execute(
                "UPDATE processing.jobs SET status='expired',updated_at=now() WHERE status='ready' AND expires_at<=now()"
            )
            cursor.execute(
                "DELETE FROM processing.job_inputs r USING processing.jobs j WHERE j.id=r.job_id "
                "AND (j.status='deleted' OR (j.status NOT IN ('queued','running','cancelling','ready') "
                "AND (j.retained_metadata IS NULL OR NOT EXISTS ("
                "SELECT FROM processing.job_subscribers s WHERE s.job_id=j.id "
                "AND (s.status IS DISTINCT FROM 'deleted' OR s.deletion_undo_until IS NOT NULL)))))"
            )
            cursor.execute(
                "DELETE FROM processing.inputs i WHERE (i.expires_at<=now() OR i.expires_at IS NULL) "
                "AND NOT EXISTS (SELECT FROM processing.job_inputs r WHERE r.input_id=i.id)"
            )
            cursor.execute(
                "SELECT j.* FROM processing.jobs j WHERE j.status NOT IN ('queued','running','cancelling','ready') AND (j.reserved_bytes>0 OR j.spec IS NOT NULL) AND NOT EXISTS (SELECT 1 FROM processing.transfers t WHERE t.job_id=j.id) AND NOT EXISTS (SELECT 1 FROM processing.input_files i WHERE i.parent_id=j.id) ORDER BY j.updated_at LIMIT 100"
            )
            return cursor.fetchall()

    def cleaned(self, identifier: str) -> None:
        """Release storage and operation payloads only after successful file removal.

        Args:
            identifier: Terminal job with completed cleanup.
        """
        with self._transaction(acquire_lock=True) as cursor:
            cursor.execute(
                "UPDATE processing.jobs SET reserved_bytes=0,spec=NULL,artifact=NULL,private_attachment=NULL WHERE id=%s AND status NOT IN ('queued','running','cancelling','ready') AND NOT EXISTS (SELECT 1 FROM processing.transfers WHERE job_id=%s) AND NOT EXISTS (SELECT 1 FROM processing.input_files WHERE parent_id=jobs.id)",
                (identifier, identifier),
            )

    def _delete_old_job_records(self, cursor: Any) -> None:
        """Delete cleaned jobs once both retry history and saved metadata have expired.

        Retry records last seven days after the last update. A longer configured
        metadata lifetime keeps the record available until that deadline as well.
        An unexpired deletion Undo window retains the history row, without
        extending access to its already-expired metadata or files.

        Args:
            cursor: Cursor inside the worker maintenance transaction holding the
                Processing advisory lock.
        """

        cursor.execute(
            "DELETE FROM processing.jobs WHERE reserved_bytes=0 AND spec IS NULL "
            "AND status NOT IN ('queued','running','cancelling','ready') "
            "AND updated_at<now()-interval '7 days' "
            "AND (metadata_expires_at IS NULL OR metadata_expires_at<=now()) "
            "AND NOT EXISTS (SELECT 1 FROM processing.transfers WHERE job_id=jobs.id) "
            "AND NOT EXISTS (SELECT 1 FROM processing.input_files WHERE parent_id=jobs.id) "
            "AND NOT EXISTS (SELECT 1 FROM processing.job_subscribers WHERE job_id=jobs.id "
            "AND deletion_undo_until>clock_timestamp())"
        )

    def active_attempts(self) -> set[str]:
        """Read attempt IDs that still own files, including ready results.

        Returns:
            IDs retained for active, ready, or transfer-leased jobs.
        """
        with self._transaction() as cursor:
            cursor.execute(
                "SELECT attempt_id FROM processing.jobs WHERE attempt_id IS NOT NULL AND (reserved_bytes>0 OR status IN ('running','cancelling','ready'))"
            )
            return {row["attempt_id"] for row in cursor.fetchall()}

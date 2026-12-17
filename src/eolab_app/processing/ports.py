"""Job persistence and artifact storage contracts used by Processing workflows."""

from typing import Protocol, Any
from collections.abc import Callable
from pathlib import Path
from datetime import datetime
from threading import Event
from eolab_app.processing.artifact_manifest import (
    ArtifactManifest,
    FileDeclaration,
    PublishedFile,
    PrivateAttachment,
)
from eolab_app.processing.models import (
    Artifact,
    PreparedJobPlan,
    JobSubmission,
    ProcessingError,
    JobInputFile,
    QueueActivity,
)


class JobSubscription(Protocol):
    """A session-owned subscription that signals when job status should be reread."""

    async def wait(self, timeout: float) -> bool:
        """Consume a coalesced hint or time out for a transport heartbeat.

        Args:
            timeout: Maximum wait in seconds.

        Returns:
            True for a pending hint, False after the timeout.

        Raises:
            ProcessingError: If the subscription closes before a notification is read.
        """
        ...

    def close(self) -> None:
        """Release this subscription and its connection-capacity reservation."""
        ...


class JobChanges(Protocol):
    """Create job-change subscriptions for individual browser sessions."""

    def subscribe(self, owner: str) -> JobSubscription:
        """Register before the consumer refreshes its authoritative job state.

        Args:
            owner: Hash obtained from the existing HTTP session capability.

        Returns:
            Bounded subscription that the consumer must close.
        """
        ...


class JobWakeup(Protocol):
    """Queue hints only; callers must still use durable admission and claims."""

    async def arm(self) -> None:
        """Arm notifications before checking the queue, clearing only older hints."""
        ...

    async def wait(self, timeout: float) -> bool:
        """Wait for work without depending on notification delivery.

        Args:
            timeout: Maximum idle seconds before the caller checks storage again.

        Returns:
            Whether a hint arrived before the fallback polling deadline.
        """
        ...

    async def close(self) -> None:
        """Release listener resources when the worker shuts down."""
        ...


class JobStore(Protocol):
    """Persist Processing jobs and enforce ownership, execution slots and renewable leases."""

    def read_queue_activity(self) -> QueueActivity:
        """Return shared counts and the latest aggregate Processing worker report.

        Returns:
            Browser-safe diagnostics across all sessions.

        Raises:
            ProcessingError: If the database cannot supply the snapshot.
        """
        ...

    def record_worker_report(
        self, check_in_ages: list[float], memory_bytes: int | None, cpu_cores: float | None
    ) -> None:
        """Replace the current worker observation without changing any jobs.

        Args:
            check_in_ages: Seconds since each loop last checked the queue or its job.
            memory_bytes: Container memory charge, if available.
            cpu_cores: Average CPU cores used by the container, if available.

        Raises:
            ProcessingError: If the database cannot save the observation.
        """
        ...

    def active_input_uploads(self) -> set[str]:
        """Return upload and saved raster tokens needed by unfinished computations.

        Returns:
            Tokens belonging to queued, running or cancelling jobs. The API
            serializes admission with link cleanup before using this snapshot.

        Raises:
            ProcessingError: If the database cannot read the active jobs.
        """
        ...

    def inspect_input_file(
        self, owner: str, run_id: str, artifact_id: str
    ) -> JobInputFile:
        """Check a published file's ownership and availability before admission.

        Args:
            owner: Current session hash.
            run_id: Public handle of a completed model run.
            artifact_id: Published file identity; the operation checks its format and role.

        Returns:
            Immutable identity to recheck atomically when accepting work.

        Raises:
            ProcessingError: If the file is foreign, expired, deleted or unpublished.
        """
        ...

    def read_retained_input(
        self, identifier: str, attempt: str, run_id: str, artifact_id: str
    ) -> tuple[str, PublishedFile]:
        """Resolve an accepted input for a live worker, including expired parents.

        Args:
            identifier: Dependent computation ID.
            attempt: Current execution fencing token.
            run_id: Parent public handle recorded in the operation inputs.
            artifact_id: Published file identity recorded in those inputs.

        Returns:
            Parent storage attempt and validated immutable file metadata.

        Raises:
            ProcessingError: If the grant, attempt or published identity is invalid.
        """
        ...

    def save_input(
        self,
        owner: str,
        checksum: str,
        document: str,
    ) -> str:
        """Store an owner-private JSON input and return its expiring opaque ID.

        Args:
            owner: Browser-session hash.
            checksum: Operation-owned content identity.
            document: Validated compact JSON text to retain.

        Returns:
            Owned input identifier.

        Raises:
            ProcessingError: If storage capacity or input size is exceeded.
        """
        ...

    def get_input(
        self, owner: str, identifier: str, checksum: str, media_type: str, *, include_geometry: bool = True
    ) -> dict[str, Any]:
        """Read an owned, unexpired input with the expected identity and format.

        Args:
            owner: Browser-session hash.
            identifier: Opaque retained input identifier.
            checksum: Expected content identity.
            media_type: Format required by the reader.
            include_geometry: Return coordinates when needed by the reader.

        Returns:
            JSON input for operation validation, or an empty object after an access-only check.

        Raises:
            ProcessingError: If the input is unavailable to this owner.
        """
        ...

    def read_job_input(
        self, identifier: str, attempt: str, input_id: str
    ) -> dict[str, Any]:
        """Read one private source document held by this running attempt.

        Args:
            identifier: Claimed computation ID.
            attempt: Current worker attempt token.
            input_id: Identifier of the selected input.

        Returns:
            The decoded source document.

        Raises:
            ProcessingError: If the worker no longer owns these inputs.
        """
        ...

    def discard_input(self, owner: str, identifier: str) -> None:
        """Delete an owned input without changing accepted job snapshots.

        Args:
            owner: Current browser-session hash.
            identifier: Input to release.

        Raises:
            ProcessingError: If storage is unavailable.
        """
        ...

    def find_request(self, owner: str, request_key: str) -> dict[str, Any] | None:
        """Recover a committed job after a lost submission response.

        Args:
            owner: Current session hash.
            request_key: Client idempotency key.

        Returns:
            Matching owned job, including a terminal tombstone, or None.
        """
        ...

    def save_prepared_job(
        self,
        identifier: str,
        attempt: str,
        prepared: PreparedJobPlan,
    ) -> dict[str, Any]:
        """Store prepared inputs for the still-running worker attempt.

        Args:
            identifier: Running job ID.
            attempt: Current worker attempt, checked against cancellation and expiry.
            prepared: Validated execution inputs and public summary.

        Returns:
            Updated running job.

        Raises:
            ProcessingError: If cancellation or a lost lease prevents the attempt from continuing.
        """
        ...

    def submit(
        self,
        owner: str,
        request_key: str,
        expected: PreparedJobPlan,
        request_hash: str,
    ) -> dict[str, Any]:
        """Join matching active work or queue a computation owned by this session.

        An idempotent retry returns its existing job without queuing another.
        A work key identifies shared execution; each caller still owns a separate
        handle, cancellation and presentation. Storage does not interpret the key.

        Args:
            owner: Current session hash.
            request_key: Client idempotency key.
            expected: Validated inputs, optional work key and labels.
            request_hash: Stable input identity required for direct submissions.

        Returns:
            Owned handle with current computation state and its small public summary.

        Raises:
            ProcessingError: If the request identity conflicts or job storage is unavailable.
        """

        ...

    def submit_batch(
        self, owner: str, submissions: list[JobSubmission]
    ) -> list[dict[str, Any] | ProcessingError]:
        """Admit independent requests under one connection, lock and transaction.

        Args:
            owner: Current session hash.
            submissions: One to fifty validated requests, in admission order.

        Returns:
            One owned row or sanitized rejection per input, in the same order.
            Accepted entries commit together; an unexpected storage failure rolls
            back the transaction. Retries retain each request's original identity.

        Raises:
            ProcessingError: If the transaction fails without a known outcome.
            ValueError: If the batch size or internal request identity is invalid.
        """
        ...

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
        ...

    def update_presentation(
        self, identifier: str, owner: str, changes: dict[str, Any]
    ) -> dict[str, Any]:
        """Update an owner's display settings independently of calculation state.

        Args:
            identifier: Owned public job handle.
            owner: Browser-session hash.
            changes: Display fields validated by the application service.

        Returns:
            Updated owned job with its creation time, inputs and files unchanged.

        Raises:
            ProcessingError: If ownership, deletion or storage prevents the update.
        """
        ...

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
        ...

    def list_owned(
        self, owner: str, operations: tuple[str, ...] | None = None
    ) -> list[dict[str, Any]]:
        """Return the recent-job preview used by the existing clip/statistics UI.

        This preview contains at most 50 jobs; it does not delete older records.
        A known older job can still be read by ID. Model history uses the separate
        paginated query so users can retrieve every retained model run.

        Args:
            owner: Hash of the requesting browser's Processing session cookie.
            operations: Optional job types to include before choosing the newest 50.

        Returns:
            Up to 50 matching jobs for this session, newest first.
        """
        ...

    def read_owned_jobs(
        self, owner: str, identifiers: list[str]
    ) -> list[dict[str, Any]]:
        """Read requested session-owned jobs and renew their active view leases.

        Args:
            owner: Current session hash.
            identifiers: Validated public job IDs, at most 100.

        Returns:
            Matching owned records, including deleted jobs, in unspecified order.
            Foreign and nonexistent IDs are omitted.
        """

        ...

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
        ...

    def cancel(
        self, identifier: str, owner: str, delete: bool = False
    ) -> dict[str, Any]:
        """Request cancellation, or revoke a terminal result pending worker cleanup.

        Args:
            identifier: Owned job ID.
            owner: Current session hash.
            delete: Release a view-only handle at any stage or remove a terminal result.

        Returns:
            Updated owned job.

        Raises:
            ProcessingError: If deleting active work or an unowned job.
        """
        ...

    def claim_next_job(
        self,
        *,
        supported_operations: list[str] | None = None,
        attempt_id: str | None = None,
    ) -> dict[str, Any] | None:
        """Claim a compatible request on its shared class and scheduling-group turn.

        Within a class new groups go first, followed by the least recently served. Ties use the
        time each session subscribed. Running and cancelling jobs across all
        operations count toward capacity. A job with a lost lease holds its slot
        until the supervisor stops native work and records the terminal state.
        Container startup recovers interrupted work after the previous worker exits.

        Args:
            supported_operations: Operation IDs the worker can execute. An empty list
                claims nothing. None selects across all operations.
            attempt_id: Fresh worker-chosen token for recovering an unanswered claim.
                When omitted, storage assigns the token.

        Returns:
            Claimed job, or None when no eligible work or worker slot is available.

        Raises:
            ProcessingError: If storage cannot confirm the claim outcome.
        """

        ...

    def recover_unstarted_claim(self, attempt_id: str) -> dict[str, Any] | None:
        """Recover this worker's unanswered claim before it starts native work.

        Args:
            attempt_id: Token used by this lane for the claim whose reply was lost.

        Returns:
            The committed job with a renewed lease, or None if the claim rolled back,
            is no longer active, or was finished after cancellation or lease expiry.

        Raises:
            ProcessingError: If storage cannot confirm recovery. Retry the same token.
        """
        ...

    def heartbeat(
        self, identifier: str, attempt: str, progress: dict[str, Any]
    ) -> bool:
        """Renew one live attempt and report whether work should continue.

        Args:
            identifier: Running job.
            attempt: Current fencing token.
            progress: Bounded, owner-defined progress fields.

        Returns:
            False after cancellation or loss of the worker lease.
        """
        ...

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
        ...

    def finish(
        self,
        identifier: str,
        attempt: str,
        artifact: Artifact | None,
        error: dict[str, str] | None = None,
        reusable_results: dict[str, dict[str, object]] | None = None,
        final_progress: dict[str, Any] | None = None,
    ) -> bool:
        """Publish completed work and cache values only while this attempt owns the job.

        Args:
            identifier: Running job.
            attempt: Execution fencing token.
            artifact: Atomically published immutable result, or None on failure.
            error: Sanitized reason for a failed or interrupted operation.
            reusable_results: Small completed values keyed by the operation's
                input hash. Stored only if this attempt becomes ready.
            final_progress: Native measurements captured after a stopped child exits.

        Returns:
            True only if the still-current attempt reached the requested state.
        """
        ...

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
        ...

    def catalog_parent(self, subscriber_id: str) -> dict[str, Any] | None:
        """Find the source permissions of a parent referenced by a retained calculation.

        Args:
            subscriber_id: Run handle read from a stored calculation's private input.

        Returns:
            The parent calculation ID and its catalog requirements, if still retained.
        """
        ...

    def historical_job(self, identifier: str) -> dict[str, Any] | None:
        """Read the saved worker plan and model invocation for an older calculation.

        Args:
            identifier: Internal calculation ID obtained from an authorized job,
                transfer, or a parent of that calculation.

        Returns:
            The computation record needed to identify its catalog inputs, if retained.
        """
        ...

    def transfer_catalog_record(self, lease: str) -> dict[str, Any] | None:
        """Return a live transfer's originating session and underlying catalog permissions.

        Args:
            lease: Opaque server-issued transfer identity.

        Returns:
            Its current job and session references, or None once released or expired.
        """
        ...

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
        ...

    def get_transferred_result(self, identifier: str, lease: str) -> dict[str, Any]:
        """Return the unexpired job and originating session for an exact subscription and lease.

        Args:
            identifier: Public run ID whose file the internal reader requested.
            lease: Opaque transfer issued for this subscription.

        Returns:
            Ready result metadata and recorded catalog session references.

        Raises:
            ProcessingError: The lease, subscription or result is unavailable.
        """
        ...

    def transfer_heartbeat(self, lease: str, release: bool = False) -> bool:
        """Renew or release a bounded download lease.

        Args:
            lease: Opaque transfer ID minted by acquire_transfer.
            release: Delete the lease after response completion/disconnection.

        Returns:
            Whether the transfer lease still exists.
        """
        ...

    def available_result(self, identifier: str) -> dict[str, Any] | None:
        """Read ready result metadata for internal lifecycle reconciliation only.

        Args:
            identifier: Previously registered opaque result handle.

        Returns:
            Available result metadata, or None. This grants no user/file access.

        Raises:
            ProcessingError: If lookup fails and reconciliation must retry.
        """
        ...

    def cleanup_candidates(self) -> list[dict[str, Any]]:
        """Prune old job records, expire inputs/results, and find removable files.

        Retain cleaned terminal records for seven days after their last update
        and while a transfer is active. Run pruning even without removable files.

        Returns:
            At most 100 rows with no active transfer. File ownership remains recorded
            until the worker confirms filesystem cleanup.

        Raises:
            ProcessingError: If the database cannot update expiration or read jobs.
        """
        ...

    def cleaned(self, identifier: str) -> None:
        """Release storage and operation payloads only after successful file removal.

        Args:
            identifier: Terminal job with completed cleanup.
        """
        ...

    def active_attempts(self) -> set[str]:
        """Read attempt IDs that still own files, including ready results.

        Returns:
            IDs retained for active, ready, or transfer-leased jobs.
        """
        ...


class JobArtifactStore(Protocol):
    """Store job workspaces and publish, locate or remove their result files."""

    def prepare(self, attempt: str) -> Path:
        """Create one unique private workspace for an authorized worker attempt.

        There is no disk estimate or free-space preflight. Filesystem write errors
        propagate to the worker and its ordinary failure/cleanup workflow.

        Args:
            attempt: Fenced worker attempt ID.

        Returns:
            Empty attempt directory.

        Raises:
            ValueError: If the attempt ID or resolved path is not confined.
            OSError: If the private directory cannot be created.
        """
        ...

    def publish(
        self,
        attempt: str,
        declarations: tuple[FileDeclaration, ...],
        cancelled: Event,
        *,
        on_verified: Callable[[int], None] | None = None,
        private_attachment: PrivateAttachment | None = None,
    ) -> ArtifactManifest:
        """Validate declared files and atomically publish their immutable inventory.

        Args:
            attempt: Fenced attempt whose native operation completed successfully.
            declarations: Files explicitly approved for retention by the application.
            cancelled: Signal checked during hashing and before publication. The
                caller must wait for publication to exit before cleaning up.
            private_attachment: File verified with the public outputs and excluded from the downloadable inventory.
            on_verified: Optional count of files that have passed full verification.

        Returns:
            Verified files and exact retained bytes, including the manifest file.

        Raises:
            ProcessingError: If a declared file is missing, changed or unsafe, or work is cancelled.
            OSError: If atomic publication fails.
        """
        ...

    def artifact_path(self, attempt: str, storage_name: str) -> Path:
        """Locate a retained file after ownership and transfer authorization.

        Args:
            attempt: Owned published attempt ID.
            storage_name: Private basename from its validated manifest.

        Returns:
            Existing confined regular file.

        Raises:
            ProcessingError: If the name is unsafe or the file is unavailable.
        """
        ...

    def result_path(
        self, attempt: str, provenance: bool = False, result_name: str = "result.tif"
    ) -> Path:
        """Locate a finished file after the caller verifies owner and transfer lease.

        Args:
            attempt: Job-owned published attempt ID.
            provenance: Select the immutable provenance JSON instead of GeoTIFF.
            result_name: Server-owned artifact descriptor, defaulting to legacy clips.

        Returns:
            Confined, existing artifact path.

        Raises:
            ProcessingError: If the immutable artifact is absent or not a file.
        """
        ...

    def progress(self, attempt: str) -> dict[str, Any]:
        """Read only bounded progress fields from the private child output.

        Args:
            attempt: Current fenced execution ID.

        Returns:
            Latest complete phase/progress record, or an empty mapping.
        """
        ...

    def remove(self, attempt: str) -> None:
        """Remove only one verified attempt after native and transfer leases end.

        Args:
            attempt: Terminal job's strict internal attempt ID.

        Raises:
            OSError: If cleanup failed; the caller must retain file ownership for retry.
        """
        ...

    def remove_orphans(self, retained: set[str], minimum_age_seconds: float) -> None:
        """Remove abandoned workspaces after a short creation-race grace period.

        Args:
            retained: IDs still owned by active work, retained results or transfer leases.
            minimum_age_seconds: Minimum directory age protecting concurrent workspace creation.
        """
        ...

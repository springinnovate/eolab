"""Application workflow and supervision for explicitly supported processing jobs."""

from eolab_jobs_protocol.catalog import CATALOG_USES, worker_catalog_access
from eolab_infrastructure.local_reads import local_reads
from eolab_app.catalog.raster_pins import RasterPinCatalog
from eolab_app.catalog_selection import (
    CatalogSelectionReader,
    SelectionUnavailableError,
)
import asyncio
from collections.abc import Callable, Mapping
from contextlib import suppress
from dataclasses import replace
from datetime import datetime, timezone
from pathlib import Path, PurePath
from threading import Event
from time import monotonic
import logging
import hashlib
import json
from typing import Any
from uuid import uuid4
from pydantic import BaseModel

from eolab_app.execution.bounded_process import (
    ProcessDeadlineError,
)
from eolab_app.execution.reusable_process import ReusableProcess, run_process
from eolab_app.processing.models import PIN_INPUT_PREFIX, Artifact, ProcessingError
from eolab_app.processing.stage_progress import (
    merge_stage_progress,
    stage_snapshot,
    stage_start,
)
from eolab_app.processing.artifact_manifest import FileDeclaration
from eolab_app.processing.clip_models import RasterClipLimits
from eolab_app.processing.aggregate_models import RasterAggregateLimits
from eolab_app.raster.models import AuthorizedRaster
from eolab_app.raster.source_models import (
    PinnedRasterReference,
    RasterAnalysisSourceReference,
    TemporalRasterSelection,
    RunArtifactReference,
    UploadedRasterReference,
    TemporalIntervalSelection,
)
from eolab_app.raster.temporal import ResolvedTemporalInterval, TemporalObservation
from eolab_app.processing import model_operations
from eolab_app.processing.operation_context import OperationContext
from eolab_app.processing.vector_input_models import model_vector_input_references
from eolab_app.processing.vector_inputs import (
    RetainedVectorSelectionReader,
    write_captured_vector_input,
)
from eolab_app.source_files import SourceFileError, finish_source_task
from eolab_app.processing.ports import JobArtifactStore, JobStore, JobWakeup
from eolab_app.raster.errors import RasterFeatureError
from eolab_app.raster.ports import RasterSourceAuthorizer
from eolab_app.vector_uploads import VectorUploadStore
from eolab_app.upload_storage import UploadStorage, UploadError
from eolab_app.processing.model_definitions import ModelRegistry
from eolab_app.processing.model_run_contracts import MODEL_OPERATION, ModelRunSpec
from eolab_app.processing.model_runs import (
    get_application_build_id,
    compute_implementation_checksum,
    record_model_preparation,
    declare_model_files,
)

LOGGER = logging.getLogger(__name__)


def _attachment_request_key(spec: dict[str, Any], request_key: str) -> str:
    """Scope a model's training request to the exact worker build and implementation revision.

    Args:
        spec: Current authorized job specification established by Processing.
        request_key: Training request digest produced by the installed operation.

    Returns:
        A private lookup digest for the same model implementation, or the
        operation's digest directly for ordinary jobs.
    """
    if spec["operation"] != MODEL_OPERATION:
        return request_key
    identity = [spec["implementationRevision"], spec["applicationBuild"], request_key]
    return hashlib.sha256(
        json.dumps(identity, separators=(",", ":")).encode()
    ).hexdigest()


class ProcessingWorker:
    """Execute queued jobs, supervise their processes and publish completed results.

    Job storage controls claims and leases; registered operations prepare and
    calculate results. The worker maintains the lease and coordinates cancellation
    and cleanup throughout each attempt.

    Attributes:
        last_check_in: Monotonic time of startup, the latest queue check or a
            successful job heartbeat. Diagnostics only, independent of leases.
    """

    def __init__(
        self,
        authorizer: RasterSourceAuthorizer,
        jobs: JobStore,
        artifacts: JobArtifactStore,
        limits: RasterClipLimits,
        *,
        native: ReusableProcess | None = None,
        areas: CatalogSelectionReader | None = None,
        uploads: VectorUploadStore | None = None,
        upload_storage: UploadStorage | None = None,
        pins: RasterPinCatalog | None = None,
        operation_settings: Mapping[str, object] | None = None,
        tile_cache_path: Path | None = None,
        cleanup_operation_files: Callable[[], None] | None = None,
        on_source_read: Callable[[tuple[str, ...]], None] | None = None,
    ) -> None:
        """Configure source access, job storage, result files and calculation limits.

        Args:
            authorizer: Independent catalog source authorization.
            jobs: Durable global admission and attempt fencing.
            artifacts: Confined scratch and atomic result-file storage.
            limits: Deployment-wide concurrency, retention and cache policy.
            native: Lifecycle-managed execution lane supplied by composition.
            areas: Catalog vector reader used to resolve filtered calculation areas.
            uploads: Storage for original uploaded vectors retained by accepted jobs.
            upload_storage: Read-only shared storage for uploaded raster inputs retained by jobs.
            pins: Read-only access to saved rasters retained for accepted jobs.
            cleanup_operation_files: Reclaim expired operation-owned input files
                during the ordinary serialized worker cleanup cycle.
            operation_settings: Server-only dependencies keyed by operation ID;
                passed unchanged to the owning operation, never persisted.
            tile_cache_path: Private numerical tile store shared by the worker lanes.
            on_source_read: Optional observer of version keys used by a successful job.
        """
        self.areas = areas
        self.uploads = uploads
        self.upload_storage = upload_storage
        self.pins = pins
        self.operation_settings = operation_settings or {}
        self._cleanup_operation_files = cleanup_operation_files
        self._on_source_read = on_source_read
        self.authorizer = authorizer
        self.jobs = jobs
        self.artifacts = artifacts
        self.limits = limits
        self.native = native
        self.last_check_in = monotonic()
        self._unanswered_claim: str | None = None
        self._stopped_attempt: tuple[str, str] | None = None
        self.aggregate_limits = replace(
            RasterAggregateLimits.with_lifecycle(limits),
            tile_cache_path=tile_cache_path,
        )
        # Fail startup for invalid packaged definitions rather than hiding them
        # from discovery or accepting work the worker cannot dispatch.
        ModelRegistry.load_installed()

    def _operation_context(
        self,
        row: dict[str, Any],
        reuse_results: bool,
        source_checksum: str | None = None,
    ) -> OperationContext:
        """Supply source access and fenced preparation progress to an operation.

        Args:
            row: Claimed job with its retained file references.
            reuse_results: Whether this attempt may reuse scalar results.
            source_checksum: Published checksum when using a private file.

        Returns:
            Operation context without browser, recipe or rendering state.

        Raises:
            ProcessingError: If retained upload reading is not configured.
        """
        areas = self.areas
        if (
            self.upload_storage is None
            and (areas is None or self.uploads is None)
            and any(
                not key.startswith(PIN_INPUT_PREFIX) for key in row["input_uploads"]
            )
        ):
            raise ProcessingError(
                "uploads_unavailable",
                "Uploaded source access is unavailable.",
                503,
            )

        async def retained_file(run_id: str, file_id: str) -> Path:
            """Locate a published file retained by this worker's accepted input grant.

            Args:
                run_id: Parent run identity captured by the operation.
                file_id: Published file identity captured by the operation.

            Returns:
                Confined immutable file protected until this job stops.

            Raises:
                ProcessingError: If the grant, active attempt or file is unavailable.
            """
            parent_attempt, file = await asyncio.to_thread(
                self.jobs.read_retained_input,
                row["id"],
                row["attempt_id"],
                run_id,
                file_id,
            )
            return await asyncio.to_thread(
                self.artifacts.artifact_path, parent_attempt, file.storage_name
            )

        if areas is not None:
            areas = RetainedVectorSelectionReader(
                areas,
                self.uploads,
                row["input_uploads"],
                retained_file,
                row.get("spatial_filter_drawings"),
                row.get("captured_vector_files"),
            )

        async def find_private_attachments(request_key: str) -> dict[str, Path]:
            """Locate the owned fit for each training identity available to this attempt.

            Args:
                request_key: Training request checksum supplied by the installed operation.

            Returns:
                Confined candidate paths by exact training identity, retained until native exit.

            Raises:
                ProcessingError: The durable grant or retained file could not be read.
            """
            candidates = await asyncio.to_thread(
                self.jobs.retain_private_attachments,
                row["id"],
                row["attempt_id"],
                _attachment_request_key(row["spec"], request_key),
            )
            paths = {}
            for parent_attempt, attachment in candidates:
                paths[attachment.training_key] = await asyncio.to_thread(
                    self.artifacts.artifact_path,
                    parent_attempt,
                    attachment.storage_name,
                )
            return paths

        async def report_progress(progress: dict[str, Any]) -> None:
            """Persist preparation progress while this attempt may continue working.

            Args:
                progress: Small operation-owned snapshot without paths or secrets.
                    Use before native execution starts reporting its own progress.

            Raises:
                ProcessingError: If storage fails, the job is cancelled, or this
                    attempt no longer holds its execution lease.
                asyncio.CancelledError: If the operation is stopped while reporting.
            """
            if not await asyncio.to_thread(
                self.jobs.heartbeat, row["id"], row["attempt_id"], progress
            ):
                raise ProcessingError(
                    "interrupted",
                    "The calculation was cancelled or interrupted.",
                    409,
                )

        return OperationContext(
            self.jobs,
            areas,
            self.limits,
            self.aggregate_limits,
            self.native,
            run_process,
            reuse_results,
            source_checksum,
            report_progress=report_progress,
            find_private_attachments=find_private_attachments,
            operation_settings=self.operation_settings,
        )

    async def _resolve_source(
        self,
        row: dict[str, Any],
        source: RasterAnalysisSourceReference | TemporalIntervalSelection,
    ) -> tuple[
        AuthorizedRaster | TemporalObservation | ResolvedTemporalInterval, str | None
    ]:
        """Resolve catalog raster observations or a file retained by this accepted job.

        Args:
            row: Claimed computation with its current attempt token.
            source: Operation-owned catalog raster, temporal observation/interval,
                saved raster, upload or published-file reference.

        Returns:
            Confined raster input or temporal observations, and a checksum only for
            a private published file. A retained file survives parent expiry/deletion.

        Raises:
            ProcessingError: If an accepted source's retained file is unavailable.
            RasterFeatureError: If catalog authorization fails.
        """
        if isinstance(source, PinnedRasterReference):
            if self.pins is None:
                raise ProcessingError(
                    "source_unavailable", "Saved rasters are unavailable.", 503
                )
            try:
                token = row["input_uploads"][PIN_INPUT_PREFIX + source.pin_id]
                path = await asyncio.to_thread(self.pins.get_retained_source, token)
            except (SourceFileError, KeyError, OSError) as error:
                raise ProcessingError(
                    "source_unavailable",
                    "This calculation's saved raster is unavailable. Submit a new run.",
                    409,
                ) from error
            return AuthorizedRaster(path, None), None
        if isinstance(source, UploadedRasterReference):
            if self.upload_storage is None:
                raise ProcessingError(
                    "uploads_unavailable",
                    "Uploaded raster source access is unavailable.",
                    503,
                )
            try:
                token = row["input_uploads"][str(source.upload_id)]
                path = await asyncio.to_thread(
                    self.upload_storage.get_retained_source, token
                )
            except (UploadError, KeyError) as error:
                raise ProcessingError(
                    "source_unavailable",
                    "This calculation's uploaded raster is unavailable. Submit a new run.",
                    409,
                ) from error
            return AuthorizedRaster(path, None), None
        if isinstance(source, TemporalIntervalSelection):
            return await self.authorizer.get_temporal_interval(source), None
        if isinstance(source, TemporalRasterSelection):
            (observation,) = await self.authorizer.get_observations(source)
            return observation, None
        if not isinstance(source, RunArtifactReference):
            return await self.authorizer.authorize(source), None
        parent_attempt, file = await asyncio.to_thread(
            self.jobs.read_retained_input,
            row["id"],
            row["attempt_id"],
            source.job_id,
            source.artifact_id,
        )
        path = await asyncio.to_thread(
            self.artifacts.artifact_path, parent_attempt, file.storage_name
        )
        return (
            AuthorizedRaster(path, None),
            file.sha256,
        )

    async def _resolve_additional_sources(
        self,
        row: dict[str, Any],
        spec: Any,
        operation: Any,
    ) -> dict[str, AuthorizedRaster]:
        """Resolve each additional file or dated observation to its authorized GeoTIFF.

        Args:
            row: Claimed job with the active attempt and retained input identities.
            spec: Queued or prepared operation specification.
            operation: Registered adapter declaring the additional raster references.

        Returns:
            Authorized files for this phase. A selected observation uses its
            confined single-band GeoTIFF from the archive's observation index.

        Raises:
            ProcessingError: If a named source is unavailable.
        """

        result = {}
        for name, reference in (
            operation.extra_sources(spec) if operation.extra_sources else {}
        ).items():
            try:
                source, _ = await self._resolve_source(row, reference)
            except RasterFeatureError as error:
                raise ProcessingError(
                    "source_unavailable",
                    f"The model's {name} input is unavailable. {error.detail}",
                    422,
                ) from error
            result[name] = (
                AuthorizedRaster(source.path, None, source.catalog_publication_id)
                if isinstance(source, TemporalObservation)
                else source
            )
        return result

    async def _prepare_operation(
        self,
        row: dict[str, Any],
        calculation: BaseModel,
        model: ModelRunSpec | None,
    ) -> tuple[
        AuthorizedRaster | TemporalObservation | ResolvedTemporalInterval | None,
        str | None,
    ]:
        """Prepare the operation's inputs while the worker holds the job's execution lease.

        Args:
            row: Claimed job updated with its prepared specification.
            calculation: Validated queued specification for its registered operation.
            model: Validated recipe wrapper, or None for an ordinary raster job.

        Returns:
            Authorized primary source and published checksum reusable in this
            attempt, or (None, None) for an operation with no primary source.

        Raises:
            ProcessingError: If authorization or planning fails, or the attempt is cancelled.
        """
        operation = model_operations.get_model_operation(calculation.operation)
        if not await asyncio.to_thread(
            self.jobs.heartbeat,
            row["id"],
            row["attempt_id"],
            (
                {}
                if model is not None and operation.timed_stages
                else {"phase": "preparing"}
            ),
        ):
            raise ProcessingError(
                "job_cancelled", "Calculation stopped before preparation.", 409
            )
        authorized, checksum = (
            await self._resolve_source(row, operation.source(calculation))
            if operation.source is not None
            else (None, None)
        )
        context = self._operation_context(row, model is None, checksum)
        context.rasters.update(
            await self._resolve_additional_sources(row, calculation, operation)
        )
        prepared = await operation.prepare(context, calculation, authorized)
        if model is not None:
            prepared = record_model_preparation(row, model, prepared, self.limits)
        if drawings := row.get("spatial_filter_drawings"):
            prepared = replace(
                prepared,
                specification={
                    **prepared.specification,
                    "_spatialFilterDrawings": drawings,
                },
            )
        saved = await asyncio.to_thread(
            self.jobs.save_prepared_job, row["id"], row["attempt_id"], prepared
        )
        if drawings:
            saved["spec"].pop("_spatialFilterDrawings")
        row.update(saved)
        return authorized, checksum

    def _materialize_input(self, job_id: str, attempt: str, input_id: str, path: Path) -> None:
        """Read and write one input so its decoded geometry is released before the next read.

        Args:
            job_id: Claimed computation ID.
            attempt: Token authorizing the private input read.
            input_id: Retained drawing or boundary.
            path: Destination GeoPackage inside the attempt directory.

        Raises:
            ProcessingError: The attempt no longer owns the input.
            OSError: The scratch file cannot be written.
        """
        write_captured_vector_input(path, self.jobs.read_job_input(job_id, attempt, input_id))

    async def _execute(self, row: dict[str, Any]) -> Artifact:
        """Keep local inputs available until the supervised calculation exits.

        Args:
            row: Claimed operation and attempt identity.

        Returns:
            Published artifact for the completed job.

        Raises:
            ProcessingError: Authorization, computation or publication failed.
        """
        with local_reads() as reads:
            artifact = await self._calculate(row)
            if self._on_source_read is not None and (versions := reads.versions):
                await asyncio.to_thread(self._on_source_read, versions)
            return artifact

    async def _calculate(self, row: dict[str, Any]) -> Artifact:
        """Authorize the inputs, reuse or calculate values, and publish result files.

        Args:
            row: Job claimed with a unique execution fencing token.

        Returns:
            Metadata for the completed and published result files.

        Raises:
            ProcessingError: If the source, resources, or native operation fail.
        """
        operation = row["spec"]["operation"]
        model = (
            ModelRunSpec.model_validate(row["spec"])
            if operation == MODEL_OPERATION
            else None
        )
        if model is not None and (
            model.implementationRevision != compute_implementation_checksum()
            or model.applicationBuild != get_application_build_id()
        ):
            raise ProcessingError(
                "model_implementation_changed",
                "The model implementation changed before execution. Submit a new run.",
                409,
            )
        calculation_operation = model.calculation.operation if model else operation
        handler = model_operations.get_model_operation(calculation_operation)
        timed = model is not None and handler.timed_stages
        if timed:
            progress = stage_snapshot([stage_start("preparing", row.get("started_at"))])
            if not await asyncio.to_thread(
                self.jobs.heartbeat, row["id"], row["attempt_id"], progress
            ):
                raise ProcessingError(
                    "job_cancelled", "Calculation stopped before preparation.", 409
                )
        calculation = handler.parse_specification(
            model.calculation if model else row["spec"]
        )
        directory = await asyncio.to_thread(self.artifacts.prepare, row["attempt_id"])
        captured_files = {}
        input_ids = row.get("input_ids", ())
        if model is not None and input_ids:
            required = model_vector_input_references(row["spec"]["calculation"])
            input_ids = [input_id for input_id in input_ids if input_id in required]
        for index, input_id in enumerate(input_ids):
            path = directory / f"input-vector-{index}.gpkg"
            writing = asyncio.create_task(asyncio.to_thread(
                self._materialize_input, row["id"], row["attempt_id"], input_id, path
            ))
            try:
                await asyncio.shield(writing)
            finally:
                await finish_source_task(writing)
            captured_files[input_id] = path
        row["captured_vector_files"] = captured_files
        authorized = None
        checksum = None
        if isinstance(calculation, handler.queued_type):
            authorized, checksum = await self._prepare_operation(
                row, calculation, model
            )
            calculation = (
                ModelRunSpec.model_validate(row["spec"]).calculation
                if model
                else handler.prepared_type.model_validate(row["spec"])
            )
        spec = calculation
        target, action, limits = handler.execution(
            spec, self._operation_context(row, model is None)
        )
        if authorized is None and handler.source is not None:
            authorized, checksum = await self._resolve_source(row, handler.source(spec))
        context = self._operation_context(row, model is None, checksum)
        context.rasters.update(
            await self._resolve_additional_sources(row, spec, handler)
        )
        native_sources, spec = await handler.execution_inputs(context, spec, authorized)
        if model is None and handler.cached is not None:
            value = await handler.cached(context, spec, directory)
            if value is not None:
                return await self._publish_result(row, value)
        status, value = await run_process(
            target,
            (action, (native_sources, spec, directory, limits)),
            None,
            self.native,
        )
        if status != "ok":
            raise ProcessingError(*value)
        return await self._publish_result(row, value, timed=timed)

    async def _publish_result(
        self, row: dict[str, Any], artifact: Artifact, *, timed: bool = False
    ) -> Artifact:
        """Publish complete declared files without blocking heartbeats or racing cleanup.

        Args:
            row: Running attempt with its declared output files.
            artifact: Native result metadata; all native file handles are closed.
            timed: Persist the native stage history and report verified output files.

        Returns:
            The original scientific result with its verified immutable inventory.

        Raises:
            ProcessingError: If file validation or publication fails.
            asyncio.CancelledError: After the publication thread has stopped writing.
        """
        if row["spec"]["operation"] == MODEL_OPERATION:
            declarations = declare_model_files(row, artifact)
        else:
            declarations = (
                FileDeclaration(
                    name="result",
                    label="Result",
                    role="result",
                    storage_name=getattr(artifact, "result_name", "result.tif"),
                    filename=artifact.filename,
                    media_type=artifact.media_type,
                    size=artifact.size,
                    sha256=artifact.sha256,
                ),
            )
        declarations += (
            FileDeclaration(
                name="provenance",
                label="Provenance",
                role="provenance",
                storage_name="provenance.json",
                filename=str(PurePath(artifact.filename).with_suffix(".json")),
                media_type="application/json",
            ),
        )
        cancelled = Event()
        file_updates = {}
        if artifact.private_attachment is not None:
            attachment = replace(
                artifact.private_attachment,
                request_key=_attachment_request_key(
                    row["spec"], artifact.private_attachment.request_key
                ),
            )
            artifact = replace(artifact, private_attachment=attachment)
            file_updates["private_attachment"] = attachment
        if timed:
            attempt = row["attempt_id"]
            native_progress = await asyncio.to_thread(self.artifacts.progress, attempt)
            publishing = stage_start("publishing_outputs")
            publishing.update(completed=0, total=len(declarations), unit="files")
            progress = merge_stage_progress(
                native_progress, stage_snapshot([publishing])
            )
            if not await asyncio.to_thread(
                self.jobs.heartbeat, row["id"], attempt, progress
            ):
                raise ProcessingError(
                    "job_cancelled",
                    "The calculation stopped before results were saved.",
                    409,
                )

            def report_verified(count: int) -> None:
                """Persist a completed file after the publisher has verified its checksum.

                Args:
                    count: Number of verified files in the declared inventory.
                """
                stage = {
                    **publishing,
                    "completed": count,
                    "lastProgressAt": datetime.now(timezone.utc).isoformat(
                        timespec="microseconds"
                    ),
                }
                if not self.jobs.heartbeat(row["id"], attempt, stage_snapshot([stage])):
                    cancelled.set()

            file_updates["on_verified"] = report_verified
        publication = asyncio.create_task(
            asyncio.to_thread(
                self.artifacts.publish,
                row["attempt_id"],
                declarations,
                cancelled,
                **file_updates,
            )
        )
        try:
            manifest = await asyncio.shield(publication)
        except asyncio.CancelledError:
            cancelled.set()
            # Repeated shutdown/cancel signals must not release cleanup while the
            # underlying thread is still hashing, deleting scratch, or renaming.
            while not publication.done():
                try:
                    await asyncio.shield(publication)
                except asyncio.CancelledError:
                    continue
                except Exception:
                    break
            if not publication.cancelled():
                publication.exception()
            raise
        # Database finish still fences cancellation/late attempts after the rename.
        return replace(artifact, manifest=manifest, additional_outputs=())

    async def _finish_failed_attempt(
        self, identifier: str, attempt: str, error: dict[str, str]
    ) -> bool:
        """Persist the last native measurements when acknowledging a confirmed stop.

        Args:
            identifier: Internal job identity.
            attempt: Fencing token of the stopped native child.
            error: Sanitized reason for stopping.

        Returns:
            Whether this stopped attempt changed the durable terminal state.
        """
        progress = await asyncio.to_thread(self.artifacts.progress, attempt)
        options = {"final_progress": progress} if progress.get("stages") else {}
        return await asyncio.to_thread(
            self.jobs.finish, identifier, attempt, None, error, **options
        )

    async def _finish_stopped_attempt(self) -> None:
        """Retry the terminal acknowledgement of this lane's confirmed stopped attempt.

        Keep its job and attempt identities until durable storage answers, including
        a fenced rejection when an earlier write committed without a response.
        The ordinary queue loop supplies retry pacing after storage failures.

        Raises:
            ProcessingError: If storage still cannot acknowledge native exit.
        """
        if self._stopped_attempt is None:
            return
        identifier, attempt = self._stopped_attempt
        await self._finish_failed_attempt(
            identifier,
            attempt,
            {
                "code": "interrupted",
                "detail": "The server stopped before the calculation finished.",
            },
        )
        self._stopped_attempt = None

    async def _claim_job(self) -> dict[str, Any] | None:
        """Recover this lane's unanswered claim or claim the next compatible job.

        Returns:
            The job this lane may now execute, or None if nothing is available.

        Raises:
            ProcessingError: If storage cannot confirm the outcome. The next pass
                retries recovery with the same token before claiming new work.
            asyncio.CancelledError: If the worker shuts down while waiting for storage.
        """
        job = None
        if self._unanswered_claim is not None:
            job = await asyncio.to_thread(
                self.jobs.recover_unstarted_claim, self._unanswered_claim
            )
        if job is None:
            self._unanswered_claim = uuid4().hex
            job = await asyncio.to_thread(
                self.jobs.claim_next_job,
                supported_operations=[MODEL_OPERATION, *model_operations.OPERATIONS],
                attempt_id=self._unanswered_claim,
            )
        self._unanswered_claim = None
        return job

    async def run_once(self) -> bool:
        """Acknowledge stopped work, then claim and supervise an installed operation.

        An unanswered claim is recovered before new work begins.
        A failed terminal write retains the exact stopped attempt for the next
        call. Claims and cleanup continue to respect its durable running state
        until that acknowledgement succeeds; lease expiry never releases it.

        Returns:
            True after handling a claimed job; False when nothing can be claimed.

        Raises:
            ProcessingError: If durable storage is unavailable.
            asyncio.CancelledError: After stopping native work on worker shutdown.
        """
        await self._finish_stopped_attempt()
        row = await self._claim_job()
        self.last_check_in = monotonic()
        if row is None:
            return False
        if "_spatialFilterDrawings" in row["spec"]:
            spec = dict(row["spec"])
            row.update(
                spatial_filter_drawings=spec.pop("_spatialFilterDrawings"), spec=spec
            )
        identifier, attempt = row["id"], row["attempt_id"]
        with worker_catalog_access(
            CATALOG_USES.validate_python(row.get("catalog_inputs") or ())
        ):
            task = asyncio.create_task(self._execute(row))
        finished = False
        try:
            while not task.done():
                progress = await asyncio.to_thread(self.artifacts.progress, attempt)
                if not await asyncio.to_thread(
                    self.jobs.heartbeat, identifier, attempt, progress
                ):
                    task.cancel()
                    await asyncio.gather(task, return_exceptions=True)
                    await self._finish_failed_attempt(
                        identifier,
                        attempt,
                        {
                            "code": "interrupted",
                            "detail": "The calculation was cancelled or interrupted.",
                        },
                    )
                    finished = True
                    return True
                self.last_check_in = monotonic()
                await asyncio.wait((task,), timeout=2)
            artifact = task.result()
            reusable_results = None
            if row["spec"]["operation"] != MODEL_OPERATION:
                handler = model_operations.get_model_operation(row["spec"]["operation"])
                if handler.reusable is not None:
                    reusable_results = handler.reusable(
                        handler.prepared_type.model_validate(row["spec"]), artifact
                    )
            finished = await asyncio.to_thread(
                self.jobs.finish,
                identifier,
                attempt,
                artifact,
                reusable_results=reusable_results,
            )
            if not finished:
                await self._finish_failed_attempt(
                    identifier,
                    attempt,
                    {
                        "code": "interrupted",
                        "detail": "Cancelled before the results were saved.",
                    },
                )
                finished = True
        except asyncio.CancelledError:
            raise
        except Exception as error:
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)
            if isinstance(error, ProcessingError):
                detail = {"code": error.code, "detail": error.detail}
            elif isinstance(error, (TimeoutError, ProcessDeadlineError)):
                detail = {
                    "code": "native_process_failed",
                    "detail": "The calculation stopped without returning a result.",
                }
            elif isinstance(error, (RasterFeatureError, SelectionUnavailableError)):
                detail = {
                    "code": "source_unavailable",
                    "detail": "The input source is unavailable. Check the layer, then submit the job again.",
                }
            else:
                detail = {
                    "code": "processing_failed",
                    "detail": "The calculation couldn’t finish.",
                }
            # Log no raw source paths, session capabilities, or connection strings.
            LOGGER.warning("Processing job %s failed: %s", identifier, detail["code"])
            finished = await self._finish_failed_attempt(identifier, attempt, detail)
        finally:
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)
            if not finished:
                self._stopped_attempt = identifier, attempt
                with suppress(ProcessingError):
                    await self._finish_stopped_attempt()
        return True

    async def cleanup(self) -> None:
        """Remove terminal files/snapshots only after native and transfer leases end.

        Raises:
            ProcessingError: If storage state cannot be read safely.
            OSError: If removing the files fails. Their recorded sizes are retained.
        """

        for row in await asyncio.to_thread(self.jobs.cleanup_candidates):
            if row["attempt_id"]:
                await asyncio.to_thread(self.artifacts.remove, row["attempt_id"])
            await asyncio.to_thread(self.jobs.cleaned, row["id"])
        retained = await asyncio.to_thread(self.jobs.active_attempts)
        await asyncio.to_thread(self.artifacts.remove_orphans, retained, 30)
        if self._cleanup_operation_files is not None:
            try:
                await asyncio.to_thread(self._cleanup_operation_files)
            except (OSError, ProcessingError, UploadError):
                LOGGER.warning("Expired calculation input cache cleanup will retry.")


async def serve(
    worker: ProcessingWorker,
    wakeup: JobWakeup | None = None,
    cleanup_lock: asyncio.Lock | None = None,
) -> None:
    """Consume the queue using dependencies supplied by application composition.

    Args:
        worker: Composed worker with migrated storage and confined artifact paths.
        wakeup: Optional queue-change hints; durable claims remain authoritative.
        cleanup_lock: Shared by loops in the worker container so filesystem
            cleanup and its database acknowledgement cannot overlap.

    Raises:
        asyncio.CancelledError: After stopping active native work on shutdown.
    """
    try:
        while True:
            try:
                if wakeup is not None:
                    await wakeup.arm()
                if cleanup_lock is None:
                    await worker.cleanup()
                else:
                    async with cleanup_lock:
                        await worker.cleanup()
                if not await worker.run_once():
                    if wakeup is None:
                        await asyncio.sleep(2)
                    else:
                        await wakeup.wait(2)
            except (ProcessingError, OSError):
                LOGGER.warning(
                    "Processing worker storage is unavailable; retrying in five seconds"
                )
                await asyncio.sleep(5)
    finally:
        if wakeup is not None:
            await wakeup.close()

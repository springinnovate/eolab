"""Owned processing lifecycle and explicit raster operation commands."""

import asyncio
import hashlib
import json
import math
from dataclasses import replace
from datetime import datetime, timezone
from pathlib import PurePath
from collections.abc import Awaitable, Callable, Mapping
from typing import Any
import httpx2
from pydantic import TypeAdapter
from eolab_app.catalog.vector_contract import CatalogVectorRequest
from eolab_app.catalog.data_permissions import (
    CatalogIdentity,
    CatalogPermissionDenied,
    CatalogSubject,
)
from eolab_app.catalog.raster_pins import RasterPinCatalog
from eolab_jobs_protocol.catalog import CATALOG_USES, CatalogUse
from eolab_app.catalog.job_access import (
    CatalogInputUnavailable,
    CatalogLookup,
    SubjectGrants,
    check_catalog_inputs,
    current_catalog_subject,
    recorded_catalog_session,
)
from eolab_app.processing.catalog_access import (
    calculation_catalog_inputs,
    historical_catalog_inputs,
    parent_run_ids,
)
from eolab_app.processing.artifact_manifest import read_artifact_manifest

from eolab_app.processing.shared_calculations import (
    present_calculation_rows,
)
from eolab_app.processing.statistics_csv import statistics_csv
from eolab_jobs.scheduling import Urgency
from eolab_app.processing.models import (
    PIN_INPUT_PREFIX,
    ArtifactDownload,
    JobInputDocument,
    JobInputReference,
    JobSubmission,
    ProcessingError,
    QueueActivity,
    PreparedJobPlan,
)
from eolab_app.raster.source_models import (
    PinnedRasterReference,
    RasterAnalysisSourceReference,
    RunArtifactReference,
    UploadedRasterReference,
    TemporalIntervalSelection,
    TemporalRasterSelection,
    TemporalVariableMetadata,
)
from eolab_app.processing.clip_models import ClipJobRequest
from eolab_app.processing.aggregate_models import (
    AggregateArea,
    AggregateJobRequest,
)
from eolab_app.polygon_areas import (
    PolygonAreaReference,
    PolygonSummaryInput,
    SummaryPolygon,
    read_polygon_area_input,
)
from eolab_app.processing.ports import (
    JobArtifactStore,
    JobStore,
    JobChanges,
    JobSubscription,
)
from eolab_app.raster.errors import RasterFeatureError
from eolab_app.raster.ports import RasterSourceAuthorizer
from eolab_app.processing.model_definitions import ModelRegistry
from eolab_app.processing.vector_input_models import (
    bind_saved_drawing_filters,
    model_vector_input_references,
    private_vector_input,
)
from eolab_app.processing.model_operations import get_model_operation
from eolab_app.processing.habitat_preparation import (
    build_habitat_input_preparation_submission,
    describe_habitat_input_preparation_outcome,
    get_retained_habitat_preparation_inputs,
)
from eolab_app.processing.habitat_bulk_preparation import (
    build_habitat_bulk_preparation_submission,
    describe_habitat_bulk_preparation_outcome,
)
from eolab_app.processing.habitat_preparation_models import (
    OPERATION as HABITAT_PREPARATION_OPERATION,
    BULK_OPERATION as HABITAT_BULK_PREPARATION_OPERATION,
    HABITAT_PREPARATION_OWNER,
    HabitatBulkPreparationInputs,
    HabitatBulkPreparationMetadata,
    HabitatBulkPreparationRequest,
    HabitatInputPreparationRequest,
)
from eolab_app.processing.model_run_contracts import (
    MODEL_OPERATION,
    MODEL_DELETION_UNDO_SECONDS,
    MODEL_RUN_RETENTION_SECONDS,
    ModelRunNameRequest,
    ModelRunRequest,
)
from eolab_app.processing.model_runs import (
    ModelRasterSourceMetadata,
    build_model_job_submission,
    decode_model_run_cursor,
    encode_model_run_cursor,
    export_model_job_yaml,
    read_model_invocation,
    serialize_model_job,
    compact_model_timings,
    serialize_model_artifacts,
    build_model_download_filename,
    build_model_calculation_request,
)
from eolab_app.processing.model_yaml import (
    encode_canonical_json,
    export_yaml,
)
from eolab_app.source_files import (
    ResolvedSourceFile,
    SourceFileError,
    finish_source_task,
)
from eolab_app.catalog_selection import (
    ArtifactVectorSelection,
    CapturedVectorSelection,
    CatalogSelectionReader,
    SelectionUnavailableError,
    UploadedSelection,
    ModelVectorSelection,
    DrawingReference,
    DrawingSelection,
    SavedDrawingReference,
    referenced_layers,
)
from eolab_app.vector_uploads import VectorUploadError, VectorUploadStore
from eolab_app.upload_storage import UploadStorage, UploadError

ReceiveModelInputs = Callable[
    [dict[str, JobInputReference]], Awaitable[tuple[JobInputDocument, ...]]
]
"""Read the attachments for the private source IDs declared by a model invocation."""

HABITAT_PREPARATION_OPERATIONS = (
    HABITAT_PREPARATION_OPERATION,
    HABITAT_BULK_PREPARATION_OPERATION,
)
"""Individual and bulk jobs visible through Habitat administration."""

RASTER_DOWNLOAD_MAX_BYTES = 1_000_000_000
RASTER_JOB_OPERATIONS = ("raster.clip.v1", "raster.aggregate.v1")
"""Operations shown in the browser's recent raster job list."""

PUBLIC_JOB_OPERATIONS = (
    *RASTER_JOB_OPERATIONS,
    MODEL_OPERATION,
    *HABITAT_PREPARATION_OPERATIONS,
)
"""Stored job operations with public status and result contracts."""


def get_stored_job_operation(row: dict[str, Any]) -> str:
    """Return the stored operation that identifies an owned job's public contract.

    Args:
        row: Job record returned by the ownership check, even after input cleanup.

    Returns:
        The versioned operation used to select status fields and result links.

    Raises:
        ProcessingError: If the stored operation is missing or unsupported.
    """
    operation = row.get("operation")
    if operation not in PUBLIC_JOB_OPERATIONS:
        raise ProcessingError(
            "unsupported_job_operation",
            "This job has a missing or unsupported processing operation.",
            409,
        )
    return operation


def serialize_habitat_input_preparation(row: dict[str, Any]) -> dict[str, Any]:
    """Describe an authorized individual or bulk preparation and its retained report.

    Args:
        row: Job record already authorized to the fixed administrator scope.

    Returns:
        Lifecycle, operation-specific summary and unexpired inputs/report links,
        excluding private paths, worker settings and the internal owner scope.

    Raises:
        ValueError: If persisted preparation inputs violate their schema.
    """
    operation = row["operation"]
    if operation == HABITAT_BULK_PREPARATION_OPERATION:
        metadata = row.get("retained_metadata")
        metadata_expiry = row.get("metadata_expires_at")
        inputs = (
            HabitatBulkPreparationMetadata.model_validate(metadata).inputs
            if metadata is not None
            and (
                metadata_expiry is None or metadata_expiry > datetime.now(timezone.utc)
            )
            else None
        )
        describe_outcome = describe_habitat_bulk_preparation_outcome
    else:
        inputs = get_retained_habitat_preparation_inputs(row)
        describe_outcome = describe_habitat_input_preparation_outcome
    status = row["status"]
    if status == "ready" and row["expires_at"] <= datetime.now(timezone.utc):
        status = "expired"
    artifact = row.get("artifact")
    base = f"/api/admin/habitat/input-preparations/{row['id']}"
    return {
        "jobId": row["id"],
        "operation": operation,
        "status": status,
        "createdAt": row["created_at"],
        "updatedAt": row["updated_at"],
        "expiresAt": row["expires_at"],
        "metadataExpiresAt": row.get("metadata_expires_at"),
        "inputs": (
            inputs.model_dump(mode="json", by_alias=True)
            if inputs is not None
            else None
        ),
        "progress": row["progress"],
        "error": row["error"],
        "result": (
            {
                "url": f"{base}/report",
                "provenanceUrl": f"{base}/provenance",
                "filename": artifact["filename"],
                "bytes": artifact["size"],
                "sha256": artifact["sha256"],
                **describe_outcome(artifact),
            }
            if status == "ready" and artifact is not None
            else None
        ),
    }


def require_operation(row: dict[str, Any], operation: str | tuple[str, ...]) -> None:
    """Reject a job whose operation is not supported by the requesting endpoint.

    Args:
        row: Authorized job row.
        operation: One supported operation or the endpoint's allowed operations.

    Raises:
        ProcessingError: If the stored operation is unsupported or does not match.
    """
    actual = get_stored_job_operation(row)
    if actual not in ((operation,) if isinstance(operation, str) else operation):
        raise ProcessingError(
            "operation_mismatch",
            "This job belongs to a different processing operation.",
            409,
        )


def serialize_processing_job(row: dict[str, Any]) -> dict[str, Any]:
    """Serialize an authorized job record as its browser-visible status and result links.

    Args:
        row: An already-authorized owned job record.

    Returns:
        Public lifecycle, grid, source, area with this caller's labels, and result links.

    Raises:
        ProcessingError: If the stored operation is missing or unsupported.
    """

    operation = get_stored_job_operation(row)
    if operation == MODEL_OPERATION:
        return serialize_model_job(row)
    if operation in HABITAT_PREPARATION_OPERATIONS:
        return serialize_habitat_input_preparation(row)
    identifier = row["id"]
    spec = row.get("spec") or {}
    if "request" in spec:
        spec = row["summary"]
    presentation = row.get("presentation")
    calculation = operation == "raster.aggregate.v1"
    if calculation and presentation and spec:
        spec = {**spec, **presentation}
        if row.get("artifact"):
            artifact = dict(row["artifact"])
            artifact["rows"] = present_calculation_rows(artifact["rows"], presentation)
            content = statistics_csv(artifact["rows"])
            artifact.update(
                size=len(content), sha256=hashlib.sha256(content).hexdigest()
            )
            row = {**row, "artifact": artifact}
    status = row["status"]
    if status == "ready" and row["expires_at"] <= datetime.now(timezone.utc):
        status = "expired"
    ready = status == "ready"
    return {
        "jobId": identifier,
        "operation": operation,
        "status": status,
        "createdAt": row["created_at"],
        "updatedAt": row["updated_at"],
        "expiresAt": row["expires_at"],
        **(
            {"sources": spec.get("sources"), "calculations": spec.get("calculations")}
            if calculation
            else {"source": spec.get("source")}
        ),
        "grid": spec.get("grid"),
        "area": (
            {
                "kind": spec["area"]["kind"],
                "bounds": spec["area"]["bounds"],
                **(
                    {"polygonLabel": presentation["polygonLabel"]}
                    if operation == "raster.clip.v1" and presentation
                    else {}
                ),
                **(
                    {"samplingBox": spec["area"]["samplingBox"]}
                    if spec["area"]["kind"] == "samplingBox"
                    else {}
                ),
            }
            if spec
            else None
        ),
        "progress": row["progress"],
        "error": row["error"],
        "result": (
            {
                "url": f"/api/processing/jobs/{identifier}/result",
                "provenanceUrl": f"/api/processing/jobs/{identifier}/provenance",
                "filename": row["artifact"]["filename"],
                "bytes": row["artifact"]["size"],
                "sha256": row["artifact"]["sha256"],
                **(
                    {
                        "rows": row["artifact"]["rows"],
                        "cacheHit": row["artifact"].get("cache_hit", False),
                    }
                    if calculation
                    else {"validPixels": row["artifact"]["valid_pixels"]}
                ),
            }
            if ready and row["artifact"]
            else None
        ),
    }


class ProcessingService:
    """Submit calculations and manage browser-owned and administrator-owned jobs."""

    def __init__(
        self,
        jobs: JobStore,
        artifacts: JobArtifactStore,
        *,
        catalog_lookup: CatalogLookup | None = None,
        subject_grants: SubjectGrants | None = None,
        changes: JobChanges | None = None,
        submission_wait_seconds: float = 0.45,
        model_registry: ModelRegistry | None = None,
        model_authorizer: RasterSourceAuthorizer | None = None,
        uploads: VectorUploadStore | None = None,
        upload_storage: UploadStorage | None = None,
        pins: RasterPinCatalog | None = None,
        areas: CatalogSelectionReader | None = None,
        operation_submission_dependencies: Mapping[str, object] | None = None,
        read_filter_drawing: (
            Callable[[str, DrawingReference], Awaitable[tuple[SummaryPolygon, ...]]]
            | None
        ) = None,
    ) -> None:
        """Configure job storage, source access and the installed model library.

        Args:
            jobs: Durable job and admission adapter.
            artifacts: Confined result-file adapter.
            subject_grants: Resolve live session permissions when an internal reader presents a transfer lease.
            catalog_lookup: Read current catalog policies for the admitted input identities.
            changes: Lifecycle-managed owned-job notification provider.
            submission_wait_seconds: Observation budget per calculation submission,
                finite and non-negative; zero gives immediate acknowledgement. The final
                owned-state read also incurs the ordinary database access latency.
            model_registry: Validated installed recipes; bundled definitions load
                eagerly when omitted, failing readiness if invalid.
            model_authorizer: Catalog-only source authority for capturing model
                inputs at admission. Existing raster endpoints retain their behavior.
            uploads: Original GeoPackages and retained links for accepted jobs.
            upload_storage: Shared upload authority retaining raster originals alongside vectors.
            pins: Saved raster authority for original datasets and retained GeoTIFFs.
            areas: Existing reader authorizing Catalog and uploaded vector selections.
            read_filter_drawing: Capture the selected drawing geometry when accepting a spatial filter.
            operation_submission_dependencies: Server-only dependencies keyed by
                installed operation ID. Only that operation's before_queue callback
                interprets its value; these bindings are never persisted or exposed
                in model requests. An absent binding is passed to the callback as None.

        Raises:
            ValueError: If the submission observation budget is negative or non-finite.
        """
        if submission_wait_seconds < 0 or not math.isfinite(submission_wait_seconds):
            raise ValueError("Submission wait must be finite and non-negative")
        self.subject_grants = subject_grants
        self.catalog_lookup = catalog_lookup
        self.jobs = jobs
        self.artifacts = artifacts
        self.changes = changes
        self.submission_wait_seconds = submission_wait_seconds
        self.model_registry = (
            model_registry
            if model_registry is not None
            else ModelRegistry.load_installed()
        )
        self.model_authorizer = model_authorizer
        self.uploads = uploads
        self.upload_storage = upload_storage
        self.pins = pins
        self.areas = areas
        self.read_filter_drawing = read_filter_drawing
        self.operation_submission_dependencies = dict(
            operation_submission_dependencies or {}
        )
        self._input_admission_lock = asyncio.Lock()

    async def _require_catalog_inputs(
        self, inputs: tuple[CatalogUse, ...], *, admission: bool = False
    ) -> tuple[CatalogUse, ...]:
        """Require the current session to have each recorded catalog permission.

        Args:
            inputs: The underlying catalog items and the operations performed on them.
            admission: Report a missing source as an invalid new input, preserving the model submission contract.

        Returns:
            Exact permitted item and primary file uses for the worker or output reader.

        Raises:
            ProcessingError: A dataset is unavailable, its policy denies access, or the catalog is offline.
        """
        if not inputs:
            return ()
        if self.catalog_lookup is None:
            raise ProcessingError(
                "catalog_unavailable", "Dataset permissions are unavailable.", 503
            )
        try:
            return await check_catalog_inputs(inputs, self.catalog_lookup)
        except CatalogPermissionDenied as error:
            if admission and isinstance(error, CatalogInputUnavailable):
                raise ProcessingError("source_unavailable", str(error), 422) from error
            raise ProcessingError(
                "catalog_permission_denied", str(error), 403
            ) from error
        except (httpx2.HTTPError, ValueError) as error:
            raise ProcessingError(
                "catalog_unavailable", "Dataset permissions are unavailable.", 503
            ) from error

    async def _job_inputs(self, row: dict[str, Any]) -> tuple[CatalogUse, ...]:
        """Check current access to the original datasets of an owned job or leased result.

        Args:
            row: Job returned by the ownership or transfer boundary.

        Returns:
            The permissions a calculation using this result must inherit.

        Raises:
            ProcessingError: Access was withdrawn or an older result has unknown sources.
        """
        inputs = await self._stored_catalog_inputs(row)
        return await self._require_catalog_inputs(inputs)

    async def _stored_catalog_inputs(
        self, row: dict[str, Any]
    ) -> tuple[CatalogUse, ...]:
        """Collect the original catalog permissions for a job, following saved parent runs when needed.

        Args:
            row: A job already selected by the ownership or live transfer boundary.

        Returns:
            The catalog permissions recorded at admission or recovered from retained plans.

        Raises:
            ProcessingError: A pre-migration calculation no longer identifies all its sources.
        """
        unavailable = ProcessingError(
            "catalog_permission_denied",
            "The original dataset permissions for this older result are unavailable. Run the calculation again.",
            403,
        )
        uses: dict[CatalogUse, None] = {}
        pending = [row]
        visited: set[str] = set()
        while pending:
            current = pending.pop()
            recorded = current["catalog_inputs"]
            # PostgreSQL marks pre-file records explicitly. Current admission also supplies
            # complete permissions directly to callers before a row needs an internal job ID.
            if recorded is not None and current.get("catalog_input_version") != 1:
                uses.update(dict.fromkeys(CATALOG_USES.validate_python(recorded)))
                continue
            if current["job_id"] in visited:
                continue
            visited.add(current["job_id"])
            job = await asyncio.to_thread(self.jobs.historical_job, current["job_id"])
            try:
                dependencies = historical_catalog_inputs(job) if job else None
            except (ValueError, KeyError, TypeError, ProcessingError) as error:
                raise unavailable from error
            if recorded is not None and dependencies is None:
                # Older Habitat fit lineage is already included in its durable admission.
                uses.update(dict.fromkeys(CATALOG_USES.validate_python(recorded)))
                continue
            if dependencies is None:
                raise unavailable
            direct, parent_ids = dependencies
            uses.update(dict.fromkeys(direct))
            for identifier in parent_ids:
                parent = await asyncio.to_thread(self.jobs.catalog_parent, identifier)
                if parent is None:
                    raise unavailable
                pending.append(parent)
        return tuple(uses)

    async def _job_status(
        self, row: dict[str, Any], *, lifecycle_only_on_denial: bool = False
    ) -> dict[str, Any]:
        """Return authorized job data or acknowledge an owner's cancellation or deletion.

        Args:
            row: Result from the job ownership boundary.
            lifecycle_only_on_denial: Allow an owner to confirm cleanup after losing catalog access.

        Returns:
            Full status for an entitled caller. A cleanup acknowledgement contains only
            the job ID, operation, lifecycle state, and any outstanding undo deadline.

        Raises:
            ProcessingError: The catalog cannot be reached or does not authorize a data read.
        """
        try:
            await self._job_inputs(row)
        except ProcessingError as error:
            if not lifecycle_only_on_denial or error.code not in {
                "catalog_permission_denied",
                "catalog_unavailable",
            }:
                raise
            status = {
                "jobId": row["id"],
                "operation": row["operation"],
                "status": row["status"],
            }
            if row["status"] == "deleted" and row.get("deletion_undo_until"):
                status["deletionUndo"] = {
                    "deletionId": row["deletion_id"],
                    "expiresAt": row["deletion_undo_until"],
                }
            return status
        return serialize_processing_job(row)

    async def _accessible_rows(
        self, rows: list[dict[str, Any]]
    ) -> list[dict[str, Any]]:
        """Filter job history to the runs the caller is currently permitted to read.

        Args:
            rows: Owned job records in the requested display order.

        Returns:
            The accessible rows, preserving that order.

        Raises:
            ProcessingError: The current policies could not be checked.
        """
        accessible = []
        for row in rows:
            try:
                await self._job_inputs(row)
            except ProcessingError as error:
                if error.code != "catalog_permission_denied":
                    raise
            else:
                accessible.append(row)
        return accessible

    async def _catalog_inputs_for_request(
        self,
        owner: str,
        job_operation: str,
        rasters: tuple[RasterAnalysisSourceReference | TemporalIntervalSelection, ...],
        selections: dict[str, ModelVectorSelection],
        *,
        configured_vectors: tuple[CatalogVectorRequest, ...] = (),
    ) -> tuple[CatalogUse, ...]:
        """Authorize datasets used directly, through saved rasters or through run files.

        Args:
            owner: Processing session entitled to the selected parent runs.
            job_operation: Outer job type separating map downloads from model runs.
            rasters: All primary and additional raster inputs.
            selections: Vector inputs and selections referenced by spatial predicates.
            configured_vectors: Catalog layers fixed by the installed operation.

        Returns:
            Catalog permissions inherited by this calculation and any run using its outputs.

        Raises:
            ProcessingError: A selected dataset, saved raster or parent run is unavailable.
        """
        pin_datasets: dict[str, tuple[CatalogIdentity, ...]] = {}
        for source in rasters:
            if (
                not isinstance(source, PinnedRasterReference)
                or source.pin_id in pin_datasets
            ):
                continue
            if self.pins is None:
                raise ProcessingError(
                    "source_unavailable", "Saved rasters are unavailable.", 503
                )
            try:
                record = await asyncio.to_thread(self.pins.read, source.pin_id, owner)
            except SourceFileError as error:
                raise ProcessingError(
                    "source_unavailable", str(error), error.status
                ) from error
            pin_datasets[source.pin_id] = record.datasets
        direct = calculation_catalog_inputs(
            job_operation,
            rasters,
            selections.values(),
            configured_vectors=configured_vectors,
            pin_datasets=pin_datasets,
        )
        uses = dict.fromkeys(await self._require_catalog_inputs(direct, admission=True))
        for identifier in parent_run_ids(rasters, selections.values()):
            row = await asyncio.to_thread(self.jobs.get, identifier, owner)
            uses.update(dict.fromkeys(await self._job_inputs(row)))
        return tuple(sorted(uses, key=lambda use: (use.collection, use.item, use.action, use.asset or "")))

    async def _recover_habitat_preparation_request(
        self, request_id: str, request_hash: str
    ) -> dict[str, Any] | None:
        """Recover an accepted admin submission before checking its original inputs.

        Args:
            request_id: Administrator command's stable retry identifier.
            request_hash: Complete submission or retry-command identity.

        Returns:
            Previously accepted preparation, or None when this command is new.

        Raises:
            ProcessingError: If the identifier belongs to different inputs or an
                operation outside Habitat preparation, or storage is unavailable.
        """
        existing = await asyncio.to_thread(
            self.jobs.find_request, HABITAT_PREPARATION_OWNER, request_id
        )
        if existing is None:
            return None
        require_operation(existing, HABITAT_PREPARATION_OPERATION)
        if existing["request_hash"] != request_hash:
            raise ProcessingError(
                "request_conflict",
                "That request ID already belongs to different preparation inputs.",
                409,
            )
        await self._job_inputs(existing)
        return serialize_habitat_input_preparation(existing)

    async def _admit_habitat_input_preparation(
        self,
        request: HabitatInputPreparationRequest,
        request_hash: str,
        expected_configuration_sha256: str | None = None,
    ) -> dict[str, Any]:
        """Record an authorized Catalog selection and queue its input preparation.

        Args:
            request: Validated area, year, name and submission identifier.
            request_hash: Identity already checked against previous submissions.
            expected_configuration_sha256: Original scientific identity for an
                explicit retry, or None for a fresh preparation request.

        Returns:
            Newly accepted preparation or an atomic, unchanged concurrent retry.

        Raises:
            ProcessingError: If scientific configuration, preparation references
                or job storage are unavailable, the year is unsupported, or
                inputs conflict.
            SelectionUnavailableError: If Catalog authorization rejects the area.
        """
        if self.areas is None:
            raise ProcessingError(
                "selection_unavailable", "Catalog vector access is unavailable.", 503
            )
        try:
            prepared = replace(
                build_habitat_input_preparation_submission(request),
                urgency=Urgency.BACKGROUND,
                scheduling_group="system:habitat",
            )
        except ValueError as error:
            raise ProcessingError(
                "invalid_habitat_year",
                "Choose a supported assessment year and interpolation for the Ecosystem Condition inputs.",
                422,
            ) from error
        except OSError as error:
            raise ProcessingError(
                "habitat_inputs_unavailable",
                "Ecosystem Condition input preparation is temporarily unavailable. Try again later.",
                503,
            ) from error
        if (
            expected_configuration_sha256 is not None
            and prepared.summary["configurationSha256"] != expected_configuration_sha256
        ):
            raise ProcessingError(
                "habitat_configuration_changed",
                "The Ecosystem Condition input configuration changed. Start a new preparation request.",
                409,
            )
        prepared = replace(
            prepared,
            catalog_inputs=await self._catalog_inputs_for_request(
                HABITAT_PREPARATION_OWNER,
                prepared.operation,
                (),
                {"area": request.selection},
            ),
        )
        await self.areas.resolve_for_sampling(request.selection)
        operation = get_model_operation(HABITAT_PREPARATION_OPERATION)
        if operation.before_queue is not None:
            await operation.before_queue(
                request, self.operation_submission_dependencies.get(operation.id)
            )
        row = await asyncio.to_thread(
            self.jobs.submit,
            HABITAT_PREPARATION_OWNER,
            request.requestId,
            prepared,
            request_hash,
        )
        return serialize_habitat_input_preparation(row)

    async def submit_habitat_input_preparation(
        self, request: HabitatInputPreparationRequest
    ) -> dict[str, Any]:
        """Start preparing Habitat inputs independently of a model calculation.

        Args:
            request: One Catalog AOI, supported assessment year and job name.

        Returns:
            Queued preparation, or the original job for the same request ID and
            inputs. The server-controlled owner is independent of browser cookies
            and administrator passwords; downloads remain admin-only.

        Raises:
            ProcessingError: If inputs conflict, configuration is unavailable or
                admission fails.
            SelectionUnavailableError: If Catalog authorization rejects the AOI.
        """
        request_hash = hashlib.sha256(
            encode_canonical_json(
                request.model_dump(mode="json", exclude={"requestId"})
            )
        ).hexdigest()
        existing = await self._recover_habitat_preparation_request(
            request.requestId, request_hash
        )
        if existing is not None:
            return existing
        return await self._admit_habitat_input_preparation(request, request_hash)

    async def submit_habitat_bulk_preparation(
        self, request: HabitatBulkPreparationRequest
    ) -> dict[str, Any]:
        """Queue a durable check and retry of all retained Habitat areas and years.

        Capture only saved Catalog descriptors here. The ordinary worker checks
        current coverage and authorizes each source before submitting individual
        preparations, independently of the browser that requested the bulk job.

        Args:
            request: Stable administrator command identifier.

        Returns:
            Accepted bulk job, or the original receipt for this request ID. A
            recovered command keeps its original scope even if history changed.

        Raises:
            ProcessingError: If this identifier belongs to another command, or
                history or durable admission is unavailable.
            ValueError: If retained preparation metadata violates its contract.
        """
        request_hash = hashlib.sha256(
            encode_canonical_json({"operation": HABITAT_BULK_PREPARATION_OPERATION})
        ).hexdigest()
        existing = await asyncio.to_thread(
            self.jobs.find_request, HABITAT_PREPARATION_OWNER, request.requestId
        )
        if existing is not None:
            require_operation(existing, HABITAT_BULK_PREPARATION_OPERATION)
            if existing["request_hash"] != request_hash:
                raise ProcessingError(
                    "request_conflict",
                    "That request ID already belongs to a different bulk preparation.",
                    409,
                )
            await self._job_inputs(existing)
            return serialize_habitat_input_preparation(existing)

        areas: dict[bytes, HabitatInputPreparationRequest] = {}
        before = None
        while True:
            rows = await asyncio.to_thread(
                self.jobs.list_session_jobs_page,
                HABITAT_PREPARATION_OWNER,
                (HABITAT_PREPARATION_OPERATION,),
                100,
                before,
            )
            for row in await self._accessible_rows(rows):
                inputs = get_retained_habitat_preparation_inputs(row)
                if inputs is None:
                    continue
                identity = {
                    "selection": inputs.selection.model_dump(
                        mode="json", by_alias=True
                    ),
                    "year": inputs.year,
                    **(
                        {"interpolation": inputs.interpolation}
                        if inputs.interpolation
                        else {}
                    ),
                }
                key = encode_canonical_json(identity)
                if key not in areas:
                    child_request_id = hashlib.sha256(
                        encode_canonical_json(
                            {"requestId": request.requestId, **identity}
                        )
                    ).hexdigest()
                    areas[key] = HabitatInputPreparationRequest(
                        requestId=child_request_id,
                        name=inputs.name,
                        selection=inputs.selection,
                        year=inputs.year,
                        interpolation=inputs.interpolation,
                    )
            if len(rows) < 100:
                break
            before = (rows[-1]["created_at"], rows[-1]["id"])

        prepared = build_habitat_bulk_preparation_submission(
            HabitatBulkPreparationInputs(
                requestId=request.requestId, areas=tuple(areas.values())
            )
        )
        prepared = replace(
            prepared,
            catalog_inputs=await self._catalog_inputs_for_request(
                HABITAT_PREPARATION_OWNER,
                prepared.operation,
                (),
                {area.requestId: area.selection for area in areas.values()},
            ),
        )
        row = await asyncio.to_thread(
            self.jobs.submit,
            HABITAT_PREPARATION_OWNER,
            request.requestId,
            replace(
                prepared, urgency=Urgency.BACKGROUND, scheduling_group="system:habitat"
            ),
            request_hash,
        )
        return serialize_habitat_input_preparation(row)

    async def list_habitat_input_preparations(
        self, limit: int, cursor: str | None
    ) -> dict[str, Any]:
        """Return one page of admin-owned Habitat preparation history.

        Args:
            limit: Maximum jobs to return, from one to 100.
            cursor: Previous nextCursor value, or None for the newest jobs.

        Returns:
            Individual and bulk statuses and a continuation cursor. No browser
            owner's jobs or other administrator operations can appear here.

        Raises:
            ProcessingError: If pagination is invalid or storage is unavailable.
        """
        if not 1 <= limit <= 100:
            raise ProcessingError(
                "invalid_limit", "Choose between one and 100 input preparations."
            )
        try:
            before = decode_model_run_cursor(cursor)
        except ProcessingError as error:
            raise ProcessingError(
                "invalid_cursor", "This preparation-list cursor is invalid.", 422
            ) from error
        rows = await asyncio.to_thread(
            self.jobs.list_session_jobs_page,
            HABITAT_PREPARATION_OWNER,
            HABITAT_PREPARATION_OPERATIONS,
            limit + 1,
            before,
        )
        return {
            "jobs": [
                serialize_habitat_input_preparation(row)
                for row in await self._accessible_rows(rows[:limit])
            ],
            "nextCursor": (
                encode_model_run_cursor(rows[limit - 1]) if len(rows) > limit else None
            ),
        }

    async def get_habitat_input_preparation(self, identifier: str) -> dict[str, Any]:
        """Read one individual or bulk Habitat job in the server's admin scope.

        Args:
            identifier: Public preparation handle returned at admission.

        Returns:
            Current lifecycle, measured tile progress and retained report links.

        Raises:
            ProcessingError: If unavailable, of another operation or storage fails.
        """
        row = await asyncio.to_thread(
            self.jobs.get, identifier, HABITAT_PREPARATION_OWNER
        )
        require_operation(row, HABITAT_PREPARATION_OPERATIONS)
        await self._job_inputs(row)
        return serialize_habitat_input_preparation(row)

    async def cancel_habitat_input_preparation(self, identifier: str) -> dict[str, Any]:
        """Stop an individual preparation or further checks in a bulk preparation.

        Args:
            identifier: Public preparation handle returned at admission.

        Returns:
            Updated state; running work remains cancelling until native exit.
            Already published cache tiles remain available to later calculations.
            Stopping a bulk job does not cancel individual jobs it already queued.

        Raises:
            ProcessingError: If the job is unavailable, of another operation or
                the cancellation cannot be recorded.
        """
        row = await asyncio.to_thread(
            self.jobs.get, identifier, HABITAT_PREPARATION_OWNER
        )
        require_operation(row, HABITAT_PREPARATION_OPERATIONS)
        updated = await asyncio.to_thread(
            self.jobs.cancel, identifier, HABITAT_PREPARATION_OWNER
        )
        return await self._job_status(updated, lifecycle_only_on_denial=True)

    async def retry_habitat_input_preparation(
        self, identifier: str, request_id: str
    ) -> dict[str, Any]:
        """Retry a preparation that could have missing tiles using its saved inputs.

        Args:
            identifier: Partial, failed, cancelled, interrupted or expired preparation handle.
            request_id: Stable identifier for this retry command.

        Returns:
            New preparation using the saved Catalog descriptor, year and name,
            or this command's accepted job even if the old metadata has expired.
            Completed cached tiles are reused by ordinary Habitat acquisition.

        Raises:
            ProcessingError: If the original job is active, completed with every
                tile, unavailable, outside this operation or its saved inputs expired.
            SelectionUnavailableError: If Catalog authorization now rejects the AOI.
        """
        request_hash = hashlib.sha256(
            encode_canonical_json({"retryOf": identifier})
        ).hexdigest()
        existing = await self._recover_habitat_preparation_request(
            request_id, request_hash
        )
        if existing is not None:
            return existing
        row = await asyncio.to_thread(
            self.jobs.get, identifier, HABITAT_PREPARATION_OWNER
        )
        require_operation(row, HABITAT_PREPARATION_OPERATION)
        preparation = serialize_habitat_input_preparation(row)
        report = preparation["result"]
        if preparation["status"] not in {
            "failed",
            "cancelled",
            "interrupted",
            "expired",
        } and not (report and report["failedTileCount"]):
            raise ProcessingError(
                "preparation_not_retryable",
                "Retry an input preparation with missing tiles or an expired report.",
                409,
            )
        inputs = get_retained_habitat_preparation_inputs(row)
        if inputs is None:
            raise ProcessingError(
                "preparation_inputs_expired",
                "This preparation's saved inputs have expired. Choose the area and year again.",
                409,
            )
        return await self._admit_habitat_input_preparation(
            HabitatInputPreparationRequest(
                requestId=request_id,
                name=inputs.name,
                selection=inputs.selection,
                year=inputs.year,
                interpolation=inputs.interpolation,
            ),
            request_hash,
            inputs.configurationSha256,
        )

    async def download_habitat_input_preparation(
        self, identifier: str, provenance: bool = False
    ) -> ArtifactDownload:
        """Lease an individual or bulk preparation report through result delivery.

        Args:
            identifier: Public preparation handle.
            provenance: Select provenance instead of the primary JSON report.

        Returns:
            Confined retained file and its renewable transfer lease. Report expiry
            and transfer cleanup never remove persistent Habitat cache entries.

        Raises:
            ProcessingError: If the handle is unavailable, belongs to another
                operation or its report has expired.
        """
        row = await asyncio.to_thread(
            self.jobs.get, identifier, HABITAT_PREPARATION_OWNER
        )
        require_operation(row, HABITAT_PREPARATION_OPERATIONS)
        artifact = await self.download(
            HABITAT_PREPARATION_OWNER, identifier, provenance
        )
        return (
            replace(artifact, filename="habitat-input-preparation-provenance.json")
            if provenance
            else artifact
        )

    async def submit_model_run(
        self,
        owner: str,
        request: ModelRunRequest,
        upload_owner: str | None = None,
        *,
        receive_inputs: ReceiveModelInputs | None = None,
    ) -> dict[str, Any]:
        """Start a model run, or recover a previously accepted submission.

        Checks the selected model and its declared sources, fills in defaults,
        and copies each owned polygon input by role before queueing work.
        Repeating the same request ID and inputs returns the original run even
        if its model or source is no longer installed.
        Operation-owned submission checks run only for new requests, before any
        job is queued. The operation receives only its configured dependencies.

        Args:
            owner: Hash of the requesting browser's Processing session cookie.
            request: The chosen model, input datasets, area, parameters and run label.
            upload_owner: Separate browser identity authorizing uploaded originals.
            receive_inputs: Receive any attached documents for the model's declared
                private inputs after validating the recipe and its raster sources.

        Returns:
            The newly queued run, or the original run for an unchanged retry.

        Raises:
            ProcessingError: If the retry conflicts, model inputs are invalid,
                an additional source is unavailable, or submission cannot be admitted.
            RasterFeatureError: If the catalog cannot authorize the selected raster.
        """
        # Ordinary submissions retain their original retry identity.
        excluded = {"requestId"} if request.viewOnly else {"requestId", "viewOnly"}
        request_data = request.model_dump(mode="json", exclude=excluded)
        request_hash = hashlib.sha256(encode_canonical_json(request_data)).hexdigest()
        existing = await self._accepted_model_run(owner, request.requestId, request_hash)
        if existing is not None:
            return existing
        try:
            return await self._admit_model_run(
                owner, request.model_copy(update={"inputs": request_data["inputs"]}),
                request_hash, upload_owner, receive_inputs,
            )
        except Exception:
            # A concurrent copy can commit while this request is still reading a source.
            existing = await self._accepted_model_run(owner, request.requestId, request_hash)
            if existing is not None:
                return existing
            raise

    async def _accepted_model_run(
        self, owner: str, request_id: str, request_hash: str
    ) -> dict[str, Any] | None:
        """Recover an accepted job for this session and these exact submitted inputs.

        Args:
            owner: Processing session identity.
            request_id: Client's retry identifier.
            request_hash: Checksum of the submitted invocation.

        Returns:
            Public job details, or None if the request has not committed.

        Raises:
            ProcessingError: The request ID belongs to different work or inputs.
        """
        existing = await asyncio.to_thread(self.jobs.find_request, owner, request_id)
        if existing is not None:
            require_operation(existing, MODEL_OPERATION)
            if existing["request_hash"] != request_hash:
                raise ProcessingError(
                    "request_conflict",
                    "That request ID has different model inputs.",
                    409,
                )
            return await self._job_status(existing)
        return None

    async def _admit_model_run(
        self, owner: str, request: ModelRunRequest, request_hash: str,
        upload_owner: str | None, receive_inputs: ReceiveModelInputs | None,
    ) -> dict[str, Any]:
        """Prepare the selected sources and atomically retain them with the new job.

        Args:
            owner: Processing session identity.
            request: Invocation with detached inputs for binding private sources.
            request_hash: Identity of the request before binding sources.
            upload_owner: Session authorized to use the uploaded originals.
            receive_inputs: Reader for any attached drawing documents.

        Returns:
            Public job details after admission commits.

        Raises:
            ProcessingError: The invocation or its sources cannot be admitted.
            RasterFeatureError: A raster cannot be authorized.
        """
        saved_filters = bind_saved_drawing_filters(request.inputs)
        calculation, invocation = build_model_calculation_request(request, self.model_registry)
        operation = get_model_operation(invocation.model.definition.steps[0].operation)
        source = operation.source(calculation) if operation.source is not None else None
        additional_references = (
            operation.extra_sources(calculation) if operation.extra_sources else {}
        )
        selections = operation.vector_selections(calculation)
        raster_sources = tuple(
            reference
            for reference in (source, *additional_references.values())
            if reference is not None
        )
        catalog_inputs = await self._catalog_inputs_for_request(
            owner,
            MODEL_OPERATION,
            raster_sources,
            selections,
            configured_vectors=(
                operation.configured_vectors(calculation)
                if operation.configured_vectors
                else ()
            ),
        )
        timing_work = None
        if operation.before_queue is not None:
            timing_work = await operation.before_queue(
                calculation, self.operation_submission_dependencies.get(operation.id)
            )
        polygons: dict[str, AggregateArea] = {}
        polygons_by_reference: dict[PolygonAreaReference, AggregateArea] = {}
        for role, reference in operation.polygon_inputs(calculation).items():
            if reference not in polygons_by_reference:
                polygons_by_reference[reference] = await self.read_polygon_area(
                    owner, reference
                )
            polygons[role] = polygons_by_reference[reference]
        operation_plan = operation.queue(calculation, polygons)
        source_metadata: ModelRasterSourceMetadata | TemporalVariableMetadata | None = (
            None
        )
        if isinstance(source, TemporalIntervalSelection):
            if self.model_authorizer is None:
                raise ProcessingError(
                    "models_unavailable",
                    "Model source authorization is unavailable.",
                    503,
                )
            source_metadata = await self.model_authorizer.get_temporal_metadata(source)
        elif source is not None:
            operation_plan, source_metadata = await self._capture_model_raster_metadata(
                owner, source, operation_plan, upload_owner
            )
        additional_sources: dict[str, ModelRasterSourceMetadata] = {}
        if additional_references:
            for name, additional_source in additional_references.items():
                try:
                    operation_plan, additional_sources[name] = (
                        await self._capture_model_raster_metadata(
                            owner, additional_source, operation_plan, upload_owner
                        )
                    )
                except RasterFeatureError as error:
                    raise ProcessingError(
                        "source_unavailable",
                        f"The model's {name} input is unavailable. {error.detail}",
                        422,
                    ) from error
        prepared = build_model_job_submission(
            operation_plan,
            invocation,
            source_metadata,
            additional_sources,
            additional_bands=(
                operation.extra_source_bands(calculation)
                if operation.extra_source_bands
                else None
            ),
        )
        if operation.training_rasters:
            training_sources = operation.training_rasters(calculation)
            training_inputs = (
                catalog_inputs
                if training_sources == raster_sources
                else await self._catalog_inputs_for_request(
                    owner, MODEL_OPERATION, training_sources, selections
                )
            )
            prepared = replace(
                prepared,
                summary={
                    **prepared.summary,
                    "fitCatalogInputs": [
                        use.model_dump(exclude_none=True) for use in training_inputs
                    ],
                },
            )
        if timing_work is not None:
            records = await asyncio.to_thread(
                self.jobs.recent_model_stage_timings,
                owner,
                operation.id,
                invocation.model.definitionSha256,
                prepared.specification["applicationBuild"],
            )
            prepared = replace(
                prepared,
                summary={
                    **prepared.summary,
                    "timingWork": timing_work,
                    "timingHistory": compact_model_timings(records),
                },
            )
        prepared = replace(
            prepared,
            catalog_inputs=catalog_inputs,
            presentation={"utcOffsetMinutes": request.utcOffsetMinutes},
            view_only=request.viewOnly,
            urgency=Urgency.BACKGROUND,
        )
        references = model_vector_input_references(invocation.inputs)
        if references:
            prepared = replace(prepared, input_references=tuple(references.values()))
        if saved_filters or receive_inputs is not None:
            documents = (
                list(await receive_inputs(references))
                if receive_inputs is not None
                else []
            )
            for key, saved_filter in saved_filters.items():
                if key in references:
                    documents.append(
                        JobInputDocument(
                            references[key],
                            await self.capture_filter_polygons(owner, saved_filter),
                        )
                    )
            prepared = replace(prepared, input_documents=tuple(documents))
        row = await self._submit_job(
            owner,
            request.requestId,
            prepared,
            request_hash,
            selections,
            upload_owner,
            raster_sources,
        )
        return await self._job_status(row)

    async def _capture_model_raster_metadata(
        self,
        owner: str,
        source: RasterAnalysisSourceReference,
        prepared: PreparedJobPlan,
        upload_owner: str | None = None,
    ) -> tuple[PreparedJobPlan, ModelRasterSourceMetadata]:
        """Authorize a model raster, returning its metadata and updated job inputs.

        Args:
            owner: Processing session requesting the model run.
            source: Catalog raster, saved raster, dated observation, upload or run file.
            prepared: Queued plan containing any previously captured inputs.
            upload_owner: Separate browser identity for uploaded raster sources.

        Returns:
            Plan retaining the private input when needed, and this source's
            catalog identity, verified observation selection or private file metadata for Run YAML.

        Raises:
            ProcessingError: If model authorization is unavailable or the
                published file cannot be used by this session.
            RasterFeatureError: If the Catalog raster cannot be authorized.
        """
        if isinstance(source, PinnedRasterReference):
            # The authorized immutable ID also identifies this saved grid in Run YAML.
            return prepared, source
        if isinstance(source, UploadedRasterReference):
            if self.upload_storage is None or upload_owner is None:
                raise ProcessingError(
                    "source_unavailable",
                    "This raster upload is unavailable to this browser.",
                    404,
                )
            try:
                metadata, _ = await asyncio.to_thread(
                    self.upload_storage.get_upload_source,
                    upload_owner,
                    source.upload_id,
                    "raster",
                )
            except UploadError as error:
                raise ProcessingError(
                    "source_unavailable", str(error), error.status
                ) from error
            return prepared, metadata
        if isinstance(source, RunArtifactReference):
            prepared = await self.capture_input_file(owner, source, prepared)
            file = next(
                file
                for file in prepared.input_files
                if (file.run_id, file.artifact_id)
                == (source.job_id, source.artifact_id)
            )
            return prepared, file
        if self.model_authorizer is None:
            raise ProcessingError(
                "models_unavailable",
                "Model source authorization is unavailable.",
                503,
            )
        if isinstance(source, TemporalRasterSelection):
            await self.model_authorizer.get_observations(source)
            return prepared, source
        authorized = await self.model_authorizer.authorize(source)
        return prepared, tuple(authorized.source_signature.to_catalog())

    async def _submit_job(
        self,
        owner: str,
        request_key: str,
        prepared: PreparedJobPlan,
        request_hash: str,
        selections: dict[str, ModelVectorSelection],
        upload_owner: str | None,
        raster_sources: tuple[
            RasterAnalysisSourceReference | TemporalIntervalSelection, ...
        ] = (),
    ) -> dict[str, Any]:
        """Queue one job after retaining its saved rasters and uploaded inputs.

        Args:
            owner: Processing session that owns the submitted job.
            request_key: Stable browser retry identifier.
            prepared: Queued operation data and captured raster inputs.
            request_hash: Complete public request identity.
            selections: Vector selections keyed by the operation's input names.
            upload_owner: Browser identity for private uploaded originals.
            raster_sources: Primary and additional raster inputs to check for retention.

        Returns:
            The accepted job or its previously accepted retry.

        Raises:
            ProcessingError: If source access or job admission fails.
        """
        if not any(
            isinstance(source, (UploadedRasterReference, PinnedRasterReference))
            for source in raster_sources
        ) and not any(
            isinstance(source, UploadedSelection)
            for selection in selections.values()
            for source in (selection, *referenced_layers(selection.filter))
        ):
            prepared = await self._retain_vector_inputs(owner, prepared, selections)
            return await asyncio.to_thread(
                self.jobs.submit, owner, request_key, prepared, request_hash
            )
        results = await self._submit_jobs_with_retained_inputs(
            owner,
            [JobSubmission(request_key, request_hash, prepared.operation, prepared)],
            [selections],
            upload_owner,
            [raster_sources],
        )
        result = results[0]
        if isinstance(result, ProcessingError):
            raise result
        return result

    async def capture_filter_polygons(
        self, owner: str, saved: SavedDrawingReference
    ) -> bytes:
        """Read an editor revision once and encode its selected polygons for the job.

        Args:
            owner: Browser's Processing session identity.
            saved: Exact linked drawing revision and selected feature IDs.

        Returns:
            A private JSON document containing the accepted WGS84 polygons in source order.

        Raises:
            ProcessingError: If the editor cannot supply the requested revision or features.
        """
        if self.read_filter_drawing is None:
            raise ProcessingError(
                "drawing_unavailable", "The selected drawing is unavailable.", 409
            )
        polygons = await self.read_filter_drawing(owner, saved)
        encoded = await asyncio.to_thread(
            TypeAdapter(tuple[SummaryPolygon, ...]).dump_json, polygons
        )
        return b'{"polygons":' + encoded + b"}"

    async def _retain_vector_inputs(
        self,
        owner: str,
        prepared: PreparedJobPlan,
        selections: dict[str, ModelVectorSelection],
    ) -> PreparedJobPlan:
        """Capture private features and retain result files referenced by the calculation.

        Args:
            owner: Browser's Processing session identity.
            prepared: Operation plan containing any already captured input files.
            selections: Path-free source descriptors captured by the operation.

        Returns:
            Plan whose original GeoPackage inputs are checked and retained atomically
            with job admission, independent of parent deletion or expiry afterward.

        Raises:
            ProcessingError: If a referenced result is unavailable or not a vector file.
        """
        files = list(prepared.input_files)
        captured = {(file.run_id, file.artifact_id) for file in files}
        drawings = {}
        references = set(prepared.input_references)
        sources = [source for selection in selections.values() for source in (selection, *referenced_layers(selection.filter))]
        for selection in sources:
            reference = private_vector_input(selection)
            if reference is not None:
                references.add(reference)
                continue
            if isinstance(selection, DrawingSelection) and selection.polygonArea:
                drawing = selection.polygonArea
                key = drawing.model_dump_json()
                if key not in drawings:
                    if self.read_filter_drawing is None:
                        raise ProcessingError("drawing_unavailable", "The selected drawing is unavailable.", 409)
                    polygons = await self.read_filter_drawing(owner, drawing)
                    drawings[key] = [polygon.model_dump(mode="json") for polygon in polygons]
            if not isinstance(selection, ArtifactVectorSelection):
                continue
            identity = (selection.jobId, selection.artifactId)
            if identity in captured:
                continue
            file = await asyncio.to_thread(
                self.jobs.inspect_input_file, owner, *identity
            )
            if (
                file.media_type != "application/geopackage+sqlite3"
                or file.role not in {"result", "intermediate"}
                or file.size <= 0
            ):
                raise ProcessingError(
                    "invalid_vector_input",
                    "Choose a published vector GeoPackage result.",
                    422,
                )
            files.append(file)
            captured.add(identity)
        if drawings:
            prepared = replace(
                prepared,
                specification={
                    **prepared.specification,
                    "_spatialFilterDrawings": drawings,
                },
                work_key=None,
            )
        return (
            replace(
                prepared,
                input_files=tuple(files),
                input_references=tuple(references),
                work_key=None,
            )
            if references or len(files) != len(prepared.input_files)
            else prepared
        )

    async def _submit_jobs_with_retained_inputs(
        self,
        owner: str,
        submissions: list[JobSubmission],
        selections: list[dict[str, ModelVectorSelection]],
        upload_owner: str | None,
        raster_sources: list[
            tuple[RasterAnalysisSourceReference | TemporalIntervalSelection, ...]
        ],
    ) -> list[dict[str, Any] | ProcessingError]:
        """Keep uploaded files and saved raster originals available until their jobs stop.

        A hard link to each authorized original lets an accepted job read the
        file even if the user deletes the original. Cleanup removes that link once
        the job stops. A batch may also include jobs without files to retain.

        Link creation and job submission share a lock with cleanup. If the caller
        cancels, submission finishes before that lock is released. Failed or
        duplicate submissions can leave unused links for the next cleanup pass.

        Args:
            owner: Processing session receiving each job handle.
            submissions: Queued plans or input errors, in request order.
            selections: Each job's vector selections keyed by operation input name,
                in the same order as submissions. Every uploaded selection's
                predicate is authorized; selections sharing an upload retain one
                file per job.
            upload_owner: Browser identity used only while authorizing uploads.
            raster_sources: Each job's primary and additional raster identities, in submission order.

        Returns:
            Accepted jobs or per-item errors, including unchanged retry results.

        Raises:
            ProcessingError: If the shared database admission fails.
            asyncio.CancelledError: After file linking and job submission have stopped.
        """

        async def retain_and_submit() -> list[dict[str, Any] | ProcessingError]:
            """Retain original files for each job, then submit the batch.

            Returns:
                The store's accepted jobs and per-item failures.

            Raises:
                ProcessingError: If the admission transaction fails.
            """
            captured = []
            for submission, inputs, rasters in zip(
                submissions, selections, raster_sources, strict=True
            ):
                prepared = submission.prepared
                if isinstance(prepared, PreparedJobPlan):
                    try:
                        prepared = await self._retain_vector_inputs(
                            owner, prepared, inputs
                        )
                    except ProcessingError as error:
                        prepared = error
                uploaded = [
                    source
                    for selection in inputs.values()
                    for source in (selection, *referenced_layers(selection.filter))
                    if isinstance(source, UploadedSelection)
                ]
                raster_uploads = [
                    source
                    for source in rasters
                    if isinstance(source, UploadedRasterReference)
                ]
                pin_ids = dict.fromkeys(
                    source.pin_id
                    for source in rasters
                    if isinstance(source, PinnedRasterReference)
                )
                if (uploaded or raster_uploads or pin_ids) and isinstance(
                    prepared, PreparedJobPlan
                ):
                    try:
                        if (
                            ((uploaded or raster_uploads) and upload_owner is None)
                            or (
                                uploaded
                                and (self.uploads is None or self.areas is None)
                            )
                            or (raster_uploads and self.upload_storage is None)
                        ):
                            raise VectorUploadError(
                                404, "This upload is not available to this browser."
                            )
                        retained: dict[str, str] = {}
                        for pin_id in pin_ids:
                            token = await asyncio.to_thread(
                                self.pins.retain_source, pin_id, owner
                            )
                            retained[PIN_INPUT_PREFIX + pin_id] = token
                        for source in raster_uploads:
                            upload_id = str(source.upload_id)
                            if upload_id not in retained:
                                _, path = await asyncio.to_thread(
                                    self.upload_storage.get_upload_source,
                                    upload_owner,
                                    source.upload_id,
                                    "raster",
                                )
                                retained[upload_id] = await asyncio.to_thread(
                                    self.upload_storage.retain_source, path
                                )
                        for selection in uploaded:
                            resolve = self.areas.resolve_original_selection if selection.filter.needs_spatial_read else self.areas.resolve_for_sampling
                            resolved = await resolve(selection, upload_owner)
                            upload_id = str(selection.uploadId)
                            if upload_id not in retained:
                                retained[upload_id] = await asyncio.to_thread(
                                    self.uploads.retain_source, resolved.path
                                )
                        prepared = replace(
                            prepared,
                            input_uploads=retained,
                            work_key=None,
                        )
                    except (SourceFileError, VectorUploadError, UploadError) as error:
                        prepared = ProcessingError(
                            "source_unavailable", str(error), error.status
                        )
                    except SelectionUnavailableError as error:
                        prepared = ProcessingError(
                            "source_unavailable", error.detail, 409
                        )
                captured.append(replace(submission, prepared=prepared))
            return await asyncio.to_thread(self.jobs.submit_batch, owner, captured)

        async with self._input_admission_lock:
            task = asyncio.create_task(retain_and_submit())
            try:
                return await asyncio.shield(task)
            finally:
                await finish_source_task(task)

    async def reconcile_upload_inputs(self) -> None:
        """Release uploaded files and saved raster links once their jobs stop.

        The API is the upload volume's sole writer. Its periodic reconciliation
        shares the admission lock, so a file cannot be removed between retention
        and the database commit. Database unavailability leaves all files intact.

        Raises:
            ProcessingError: If reading active jobs or releasing saved rasters fails.
            UploadError: If shared retained files cannot be removed.
            VectorUploadError: If a vector-only store cannot remove retained files.
        """
        storage = self.upload_storage or self.uploads
        if storage is None and self.pins is None:
            return

        async def release_unused() -> None:
            """Remove retained links absent from the active job snapshot.

            Raises:
                ProcessingError: If reading active jobs or releasing saved rasters fails.
                UploadError: If the shared upload directory cannot be cleaned.
                VectorUploadError: If a vector-only upload directory cannot be cleaned.
            """
            retained = await asyncio.to_thread(self.jobs.active_input_uploads)
            if storage is not None:
                await asyncio.to_thread(storage.remove_unretained_sources, retained)
            if self.pins is not None:
                try:
                    await asyncio.to_thread(
                        self.pins.remove_unretained_sources, retained
                    )
                except (SourceFileError, OSError) as error:
                    raise ProcessingError(
                        "source_unavailable",
                        "Unable to release saved raster links.",
                        503,
                    ) from error

        async with self._input_admission_lock:
            task = asyncio.create_task(release_unused())
            try:
                await asyncio.shield(task)
            finally:
                await finish_source_task(task)

    async def capture_input_file(
        self,
        owner: str,
        source: RasterAnalysisSourceReference | TemporalIntervalSelection,
        prepared: PreparedJobPlan,
    ) -> PreparedJobPlan:
        """Add a published raster identity to the files retained at job admission.

        Args:
            owner: Requesting browser session hash.
            source: Catalog raster, temporal observation/interval or owned published-file reference.
            prepared: Operation-owned queued specification.

        Returns:
            Plan retaining each distinct private file once, including inputs
            already captured. Private work is not coalesced with another
            submission; catalog sharing stays unchanged.

        Raises:
            ProcessingError: If the file is unavailable or is not published raster data.
        """
        if not isinstance(source, RunArtifactReference):
            return prepared
        if any(
            (file.run_id, file.artifact_id) == (source.job_id, source.artifact_id)
            for file in prepared.input_files
        ):
            return prepared
        file = await asyncio.to_thread(
            self.jobs.inspect_input_file, owner, source.job_id, source.artifact_id
        )
        if (
            file.media_type != "image/tiff"
            or file.role not in {"result", "intermediate"}
            or file.size <= 0
        ):
            raise ProcessingError(
                "invalid_raster_input",
                "Choose a published raster result or scientific raster intermediate.",
                422,
            )
        return replace(
            prepared, input_files=(*prepared.input_files, file), work_key=None
        )

    async def list_models(self, *, include_guidance: bool = False) -> dict[str, Any]:
        """List every installed model recipe and its setup fields.

        Args:
            include_guidance: Include visitor instructions for the tool directory.

        Returns:
            Model definitions, versions and checksums, without accessing datasets or rendering.
        """
        return {
            "models": self.model_registry.list_models(include_guidance=include_guidance)
        }

    async def export_installed_model_yaml(self, identifier: str, version: str) -> bytes:
        """Export an installed model definition as reusable Model YAML.

        Args:
            identifier: The model ID returned by discovery.
            version: The installed model version to export.

        Returns:
            UTF-8 YAML bytes describing the recipe.

        Raises:
            ProcessingError: If the model version is unavailable or cannot be exported.
        """
        return export_yaml(self.model_registry.get(identifier, version).to_document())

    async def export_job_yaml(
        self, owner: str, identifier: str, *, run: bool
    ) -> tuple[bytes, str]:
        """Export the recipe or run details saved with this browser session's job.

        Args:
            owner: Hash of the requesting browser's Processing session cookie.
            identifier: The model run's job ID.
            run: True for Run YAML including inputs and execution details; False for
                only the reusable Model YAML recipe.

        Returns:
            UTF-8 YAML bytes and a filename using the run's current name and creation
            timestamp. The saved recipe is independent of the current library.

        Raises:
            ProcessingError: If the job is unavailable to this session or its metadata expired.
        """
        row = await asyncio.to_thread(self.jobs.get, identifier, owner)
        await self._job_inputs(row)
        document_kind = "run-yaml" if run else "model-yaml"
        return export_model_job_yaml(row, run=run), build_model_download_filename(
            row, document_kind, "document.yaml", "application/yaml"
        )

    async def rename_model_run(
        self, owner: str, identifier: str, request: ModelRunNameRequest
    ) -> dict[str, Any]:
        """Rename an owned model run without changing its calculation or retained files.

        Args:
            owner: Hash of the requesting browser's Processing session cookie.
            identifier: The model run's public job ID.
            request: Validated replacement name, without a creation timestamp.

        Returns:
            Updated run status and download names using its original creation time.

        Raises:
            ProcessingError: If the run is unowned, deleted or not a model run.
        """
        row = await asyncio.to_thread(self.jobs.get, identifier, owner)
        require_operation(row, MODEL_OPERATION)
        await self._job_inputs(row)
        updated = await asyncio.to_thread(
            self.jobs.update_presentation,
            identifier,
            owner,
            {"label": request.label},
        )
        return serialize_processing_job(updated)

    async def get_model_invocation(self, owner: str, identifier: str) -> dict[str, Any]:
        """Read a run's original setup for inspection or duplication.

        Args:
            owner: Hash of the requesting browser's Processing session cookie.
            identifier: The accepted model run's job ID.

        Returns:
            Saved setup, original vector layer names and authorized Catalog identities.

        Raises:
            ProcessingError: If the session cannot access the run or its metadata
                is no longer available.
        """
        row = await asyncio.to_thread(self.jobs.get, identifier, owner, include_input_names=True)
        uses = await self._job_inputs(row)
        invocation = read_model_invocation(row).model_dump(mode="json", by_alias=True)
        return {
            **invocation,
            "datasets": list(dict.fromkeys((use.collection, use.item) for use in uses)),
            "vectorInputNames": row["vector_input_names"],
        }

    async def pin_provenance(
        self, owner: str, identifier: str, model: str
    ) -> tuple[dict[str, Any], tuple[CatalogUse, ...]]:
        """Read the original recipe and inherited dataset permissions for a pinned result.

        Args:
            owner: Authenticated Processing session digest.
            identifier: Owned calculation supplying this raster.
            model: Expected temporal or heat calculation recipe.

        Returns:
            Validated recipe inputs and all catalog uses inherited by this output.

        Raises:
            ProcessingError: The calculation is unavailable, inaccessible or the wrong kind.
        """
        row = await asyncio.to_thread(self.jobs.get, identifier, owner)
        uses = await self._job_inputs(row)
        invocation = read_model_invocation(row)
        if invocation.model.id != model:
            raise ProcessingError("invalid_pin", "Choose a result from the active view.", 422)
        return invocation.inputs, uses

    async def list_model_runs(
        self, owner: str, limit: int, cursor: str | None
    ) -> dict[str, Any]:
        """Return one page of the requesting browser session's model runs.

        Args:
            owner: Hash of the browser's Processing session cookie.
            limit: Maximum runs to return on this page, between one and 100.
            cursor: The previous response's nextCursor, or None for the newest runs.

        Returns:
            Model run statuses and a nextCursor when older matching runs exist.

        Raises:
            ProcessingError: If pagination values are invalid or job storage is unavailable.
        """
        if not 1 <= limit <= 100:
            raise ProcessingError(
                "invalid_limit", "Choose between one and 100 model runs."
            )
        rows = await asyncio.to_thread(
            self.jobs.list_session_jobs_page,
            owner,
            (MODEL_OPERATION,),
            limit + 1,
            decode_model_run_cursor(cursor),
        )
        return {
            "jobs": [
                serialize_processing_job(row)
                for row in await self._accessible_rows(rows[:limit])
            ],
            "nextCursor": (
                encode_model_run_cursor(rows[limit - 1]) if len(rows) > limit else None
            ),
        }

    async def subscribe_jobs(self, owner: str) -> JobSubscription:
        """Subscribe to hints for the same owner used by ordinary job reads.

        Args:
            owner: Hashed session capability from the HTTP boundary.

        Returns:
            A subscription which the transport must close on every exit path.

        Raises:
            ProcessingError: If live updates are disabled or at capacity.
        """
        if self.changes is None:
            raise ProcessingError(
                "events_unavailable",
                "Live updates are unavailable; use job status polling.",
                503,
            )
        return self.changes.subscribe(owner)

    async def upload_polygon_area(
        self, owner: str, polygons: PolygonSummaryInput
    ) -> dict[str, Any]:
        """Retain submitted polygon geometry for this browser's summary calculations.

        Args:
            owner: Current Processing browser-session hash.
            polygons: Validated committed polygons after the user's filter.

        Returns:
            Small area reference, geographic envelope and polygon count.

        Raises:
            ProcessingError: If temporary input storage is full or unavailable.
        """
        checksum = polygons.geometry_hash()
        identifier = await asyncio.to_thread(
            self.jobs.save_input, owner, checksum, polygons.model_dump_json()
        )
        return {
            "polygonArea": {"id": identifier, "sha256": checksum},
            "bbox": polygons.bounds(),
            "matched": len(polygons.polygons),
        }

    async def read_polygon_area(
        self, owner: str, reference: PolygonAreaReference
    ) -> AggregateArea:
        """Load exact polygons from an input owned by the requesting browser.

        Args:
            owner: Current Processing browser-session hash.
            reference: Expiring input ID and expected geometry hash.

        Returns:
            Validated geometry copied into this calculation job.

        Raises:
            ProcessingError: If the input expired or is not owned by the caller.
            ValueError: If persisted geometry violates its input contract.
        """
        polygons = await read_polygon_area_input(self.jobs.get_input, owner, reference)
        return await asyncio.to_thread(
            AggregateArea.from_uploaded_polygons, polygons, reference
        )

    async def discard_polygon_area(self, owner: str, identifier: str) -> None:
        """Release polygons that this browser no longer uses for new calculations.

        Args:
            owner: Current Processing session hash.
            identifier: Uploaded polygon-area ID.

        Raises:
            ProcessingError: If the storage operation fails.
        """
        await asyncio.to_thread(self.jobs.discard_input, owner, identifier)

    async def submit_raster_clip(
        self, owner: str, request: ClipJobRequest, upload_owner: str | None = None,
        *, receive_inputs: ReceiveModelInputs | None = None,
    ) -> dict[str, Any]:
        """Join identical active clipping work or queue a clip with its complete inputs.

        Args:
            owner: Current browser-session hash.
            request: Validated raster or exact temporal observation, explicit area
                and retry key. Direct callers must construct ClipJobRequest through
                its normal validation, just as the HTTP boundary does.
            upload_owner: Browser identity authorizing an uploaded raster or clipping area.
            receive_inputs: Read documents attached for the clip's declared vector inputs.

        Returns:
            The caller's handle for shared/new work, or the same handle on retry.

        Raises:
            ProcessingError: If the retry changes inputs or admission is full.
        """
        request_hash = request.retry_hash()
        operation = get_model_operation("raster.clip.v1")
        prepared = operation.queue(request, {})
        try:
            if receive_inputs is not None:
                references = model_vector_input_references(request.model_dump(mode="json", by_alias=True))
                prepared = replace(prepared, input_documents=await receive_inputs(references))
            prepared = replace(
                prepared,
                catalog_inputs=await self._catalog_inputs_for_request(
                    owner,
                    operation.id,
                    (operation.source(request),),
                    operation.vector_selections(request),
                ),
            )
            prepared = await self.capture_input_file(
                owner, operation.source(request), prepared
            )
            row = await self._submit_job(
                owner,
                request.requestId,
                prepared,
                request_hash,
                operation.vector_selections(request),
                upload_owner,
                (operation.source(request),),
            )
        except ProcessingError:
            existing = await asyncio.to_thread(
                self.jobs.find_request, owner, request.requestId
            )
            if existing is None:
                raise
            require_operation(existing, operation.id)
            stored_hash = existing["request_hash"]
            if stored_hash != request_hash and stored_hash != request.retry_hash(
                alternate_catalog_form=True
            ):
                raise ProcessingError(
                    "request_conflict",
                    "That request ID has different clip inputs.",
                    409,
                )
            return await self._job_status(existing)
        require_operation(row, operation.id)
        return await self._job_status(row)

    async def submit_calculation_inputs(
        self, owner: str, request: AggregateJobRequest, upload_owner: str | None = None
    ) -> dict[str, Any]:
        """Join identical active statistics work or queue a calculation with its inputs.

        Args:
            owner: Current browser-session hash.
            request: Validated raster reference, selected area, formulas and stable
                retry key. Direct callers must construct AggregateJobRequest
                through its normal validation, just as the HTTP boundary does.
            upload_owner: Browser identity authorizing uploaded rasters and summary areas.

        Returns:
            The caller's observed job and labels, or the same handle after a retry.
            Completion observation uses the same budget as a calculation batch.

        Raises:
            ProcessingError: For conflicting retries, unavailable polygon inputs,
                or exhausted queue and job-record capacity.
        """
        inputs = request
        request_hash = hashlib.sha256(
            json.dumps(
                inputs.model_dump(mode="json", by_alias=True, exclude={"requestId"}),
                sort_keys=True,
            ).encode()
        ).hexdigest()
        existing = await asyncio.to_thread(
            self.jobs.find_request, owner, request.requestId
        )
        if existing:
            require_operation(existing, "raster.aggregate.v1")
            if existing.get("request_hash") != request_hash:
                raise ProcessingError(
                    "request_conflict",
                    "That request ID has different calculation inputs.",
                    409,
                )
        else:
            submission = await self.build_calculation_submission(
                owner, request, {}, request_hash
            )
            if isinstance(submission.prepared, ProcessingError):
                raise submission.prepared
        if existing:
            row = existing
        else:
            row = await self._submit_job(
                owner,
                request.requestId,
                replace(submission.prepared, urgency=Urgency.INTERACTIVE),
                request_hash,
                get_model_operation("raster.aggregate.v1").vector_selections(request),
                upload_owner,
                (get_model_operation("raster.aggregate.v1").source(request),),
            )
        (observed,) = await self._observe_submitted_calculations(
            owner, [await self._job_status(row)]
        )
        if isinstance(observed, ProcessingError):
            raise observed
        return observed

    async def build_calculation_submission(
        self,
        owner: str,
        request: AggregateJobRequest,
        polygon_inputs: dict[PolygonAreaReference, AggregateArea | ProcessingError],
        request_hash: str | None = None,
    ) -> JobSubmission:
        """Capture validated inputs and resolve each owned polygon reference once.

        Args:
            owner: Current session hash.
            request: Already validated calculation request.
            polygon_inputs: Request-local resolution results for repeated areas.
            request_hash: Previously computed request identity for single-request recovery.

        Returns:
            Storage admission data, or a resolution error carried with its retry
            identity so a previously accepted request can still be recovered.

        Raises:
            ValueError: If persisted polygon input violates its storage contract.
        """
        request_hash = (
            request_hash
            or hashlib.sha256(
                json.dumps(
                    request.model_dump(
                        mode="json", by_alias=True, exclude={"requestId"}
                    ),
                    sort_keys=True,
                ).encode()
            ).hexdigest()
        )
        inputs = request.for_execution()
        polygons = None
        if inputs.polygonArea:
            reference = inputs.polygonArea
            if reference not in polygon_inputs:
                try:
                    polygon_inputs[reference] = await self.read_polygon_area(
                        owner, reference
                    )
                except ProcessingError as error:
                    polygon_inputs[reference] = error
            polygons = polygon_inputs[reference]
            if isinstance(polygons, ProcessingError):
                return JobSubmission(
                    request.requestId, request_hash, "raster.aggregate.v1", polygons
                )
        operation = get_model_operation("raster.aggregate.v1")
        prepared = operation.queue(inputs, {"area": polygons} if polygons else {})
        try:
            prepared = await self.capture_input_file(
                owner, operation.source(request), prepared
            )
        except ProcessingError as error:
            return JobSubmission(request.requestId, request_hash, operation.id, error)
        try:
            prepared = replace(
                prepared,
                catalog_inputs=await self._catalog_inputs_for_request(
                    owner,
                    operation.id,
                    (operation.source(request),),
                    operation.vector_selections(request),
                ),
            )
        except ProcessingError as error:
            return JobSubmission(request.requestId, request_hash, operation.id, error)
        return JobSubmission(request.requestId, request_hash, operation.id, prepared)

    async def submit_calculation_batch(
        self,
        owner: str,
        requests: list[AggregateJobRequest],
        upload_owner: str | None = None,
    ) -> list[dict[str, Any] | ProcessingError]:
        """Submit independent calculations through one store admission transaction.

        Args:
            owner: Current browser-session hash.
            requests: One to fifty requests validated at the HTTP boundary.
            upload_owner: Browser identity authorizing uploaded rasters and summary areas.

        Returns:
            Public job snapshots or sanitized per-item rejections, in input order.
            Workers prepare and execute accepted jobs after admission commits.
            Observe accepted work within one submission budget before returning
            the same snapshots used by ordinary status reads.

        Raises:
            ProcessingError: If the shared admission transaction is unavailable.
        """
        polygon_inputs: dict[PolygonAreaReference, AggregateArea | ProcessingError] = {}
        submissions = [
            await self.build_calculation_submission(owner, request, polygon_inputs)
            for request in requests
        ]
        operation = get_model_operation("raster.aggregate.v1")
        selections = [operation.vector_selections(request) for request in requests]
        raster_sources = [(operation.source(request),) for request in requests]
        if any(
            isinstance(source, (UploadedRasterReference, PinnedRasterReference))
            for sources in raster_sources
            for source in sources
        ) or any(
            isinstance(
                source,
                (
                    UploadedSelection,
                    ArtifactVectorSelection,
                    CapturedVectorSelection,
                    DrawingSelection,
                ),
            )
            for inputs in selections
            for selection in inputs.values()
            for source in (selection, *referenced_layers(selection.filter))
        ):
            results = await self._submit_jobs_with_retained_inputs(
                owner, submissions, selections, upload_owner, raster_sources
            )
        else:
            results = await asyncio.to_thread(
                self.jobs.submit_batch, owner, submissions
            )
        outcomes = []
        for result in results:
            if isinstance(result, ProcessingError):
                outcomes.append(result)
                continue
            try:
                outcomes.append(await self._job_status(result))
            except ProcessingError as error:
                outcomes.append(error)
        return await self._observe_submitted_calculations(owner, outcomes)

    async def _observe_submitted_calculations(
        self, owner: str, outcomes: list[dict[str, Any] | ProcessingError]
    ) -> list[dict[str, Any] | ProcessingError]:
        """Observe committed jobs within one deadline, preserving admission outcomes.

        Subscribe before reading owned state so a completion between admission
        and registration is recovered by that read. Hints prompt fresh snapshots;
        a final deadline read also recovers missed hints. No transaction or result
        payload is retained by the subscription. Unavailable observation preserves
        accepted snapshots for the normal browser status/retry flow.

        Args:
            owner: Session hash that admitted the calculations.
            outcomes: Public accepted jobs and independent admission errors.

        Returns:
            Latest owned snapshots and original errors in admission order. Ready
            results and unfinished jobs retain the existing response contract.

        Raises:
            asyncio.CancelledError: After releasing subscription capacity; committed
                jobs remain recoverable through their original request keys.
        """
        active = {"queued", "running", "cancelling"}
        snapshots = {
            outcome["jobId"]: outcome
            for outcome in outcomes
            if isinstance(outcome, dict)
        }
        identifiers = [key for key, job in snapshots.items() if job["status"] in active]
        if not identifiers or not self.submission_wait_seconds:
            return outcomes
        try:
            subscription = await self.subscribe_jobs(owner)
        except ProcessingError:
            return outcomes
        loop = asyncio.get_running_loop()
        deadline = loop.time() + self.submission_wait_seconds
        try:
            while True:
                status = await self.read_job_statuses(owner, identifiers)
                for unavailable in status["unavailableJobIds"]:
                    snapshots[unavailable] = ProcessingError(
                        "job_unavailable",
                        "This calculation is no longer available.",
                        403,
                    )
                snapshots.update({job["jobId"]: job for job in status["jobs"]})
                if all(
                    isinstance(snapshots[key], ProcessingError)
                    or snapshots[key]["status"] not in active
                    for key in identifiers
                ):
                    break
                remaining = deadline - loop.time()
                if remaining <= 0:
                    break
                await subscription.wait(remaining)
        except ProcessingError:
            pass
        finally:
            subscription.close()
        return [
            snapshots[outcome["jobId"]] if isinstance(outcome, dict) else outcome
            for outcome in outcomes
        ]

    async def get(self, owner: str, identifier: str) -> dict[str, Any]:
        """Read one owner's public job state.

        Args:
            owner: Current session hash.
            identifier: Opaque job ID.

        Returns:
            Public lifecycle and ready download links.
        """
        row = await asyncio.to_thread(self.jobs.get, identifier, owner)
        return await self._job_status(row)

    async def read_queue_activity(self) -> QueueActivity:
        """Return the shared queue snapshot and Processing worker health for the map.

        Returns:
            Aggregate job counts, waiting time and the latest worker report.

        Raises:
            ProcessingError: If job storage cannot be read.
        """
        return await asyncio.to_thread(self.jobs.read_queue_activity)

    async def list_owned(self, owner: str) -> list[dict[str, Any]]:
        """Recover bounded recent jobs for the current browser session.

        Args:
            owner: Current session hash.

        Returns:
            At most 50 public job summaries, newest first.
        """
        rows = await asyncio.to_thread(
            self.jobs.list_owned, owner, RASTER_JOB_OPERATIONS
        )
        return [
            serialize_processing_job(row) for row in await self._accessible_rows(rows)
        ]

    async def read_job_statuses(
        self, owner: str, identifiers: list[str]
    ) -> dict[str, Any]:
        """Return requested job statuses without reading unrelated job history.

        Args:
            owner: Current session hash.
            identifiers: Validated public job IDs, at most 100.

        Returns:
            Public jobs and unavailable IDs, each in request order with duplicates
            removed. Foreign, nonexistent and unsupported jobs are unavailable.
        """
        rows = await asyncio.to_thread(self.jobs.read_owned_jobs, owner, identifiers)
        by_id = {
            row["id"]: row
            for row in await self._accessible_rows(rows)
            if row.get("operation") in PUBLIC_JOB_OPERATIONS
        }
        requested = list(dict.fromkeys(identifiers))
        return {
            "jobs": [
                serialize_processing_job(by_id[value])
                for value in requested
                if value in by_id
            ],
            "unavailableJobIds": [value for value in requested if value not in by_id],
        }

    async def renew_model_run(self, owner: str, identifier: str) -> dict[str, Any]:
        """Keep a completed model run and its files for at least another seven days.

        Args:
            owner: Hash of the requesting browser session.
            identifier: Owned model run's public job ID.

        Returns:
            Updated run state, with later existing expiry dates preserved.

        Raises:
            ProcessingError: If the run is unavailable, expired, or not a model run.
        """
        row = await asyncio.to_thread(self.jobs.get, identifier, owner)
        require_operation(row, MODEL_OPERATION)
        await self._job_inputs(row)
        return serialize_processing_job(
            await asyncio.to_thread(
                self.jobs.extend_result_lifetime,
                identifier,
                owner,
                MODEL_RUN_RETENTION_SECONDS,
            )
        )

    async def cancel(
        self, owner: str, identifier: str, delete: bool = False, undo: bool = False
    ) -> dict[str, Any]:
        """Request explicit cancellation or remove a terminal job's result.

        Args:
            owner: Current session hash.
            identifier: Owned opaque job ID.
            delete: Revoke a terminal result rather than cancel active work.
            undo: Offer four seconds to undo a model run deletion.

        Returns:
            Updated public state; running cancellation completes after child exit.

        Raises:
            ProcessingError: If ownership, job kind or lifecycle rejects the action.
        """
        if undo:
            require_operation(
                await asyncio.to_thread(self.jobs.get, identifier, owner),
                MODEL_OPERATION,
            )
        return await self._job_status(
            await asyncio.to_thread(
                self.jobs.cancel,
                identifier,
                owner,
                delete,
                MODEL_DELETION_UNDO_SECONDS if undo else 0,
            ),
            lifecycle_only_on_denial=True,
        )

    async def resolve_model_deletion(
        self, owner: str, identifier: str, deletion_id: str, restore: bool
    ) -> dict[str, Any]:
        """Undo or dismiss the requesting browser's exact model run deletion.

        Args:
            owner: Hash of the browser session.
            identifier: Owned model run ID.
            deletion_id: Identity captured by the original delete action.
            restore: Undo the deletion when true; end its Undo window otherwise.

        Returns:
            Updated public model run, without extending its original expiry.

        Raises:
            ProcessingError: If the run, deletion or Undo window is unavailable.
        """
        require_operation(
            await asyncio.to_thread(self.jobs.get, identifier, owner), MODEL_OPERATION
        )
        return await self._job_status(
            await asyncio.to_thread(
                self.jobs.resolve_deletion,
                identifier,
                owner,
                deletion_id,
                restore,
            ),
            lifecycle_only_on_denial=True,
        )

    async def download(
        self, owner: str, identifier: str, provenance: bool = False
    ) -> ArtifactDownload:
        """Authorize a finished artifact and acquire its transfer lifetime.

        Args:
            owner: Current session hash.
            identifier: Owned job ID.
            provenance: Download JSON provenance instead of the result file.

        Returns:
            Confined file, response metadata and transfer lease. Summary CSV/JSON
            also carries small replacement bytes using this caller's formula labels.
            Clip labels affect the job summary only. Both clip files stay unchanged.

        Raises:
            ProcessingError: If the job is unavailable, unsupported or expired,
                the finished GeoTIFF exceeds 1 GB, or transfer capacity is full.
        """
        row, lease = await asyncio.to_thread(
            self.jobs.acquire_transfer,
            identifier,
            owner,
            current_catalog_subject().model_dump(exclude_none=True),
        )
        try:
            await self._job_inputs(row)
            operation = get_stored_job_operation(row)
            artifact = row["artifact"]
            path = await asyncio.to_thread(
                self.artifacts.result_path,
                row["attempt_id"],
                provenance,
                result_name=artifact.get("result_name", "result.tif"),
            )
            if provenance:
                data = await asyncio.to_thread(path.read_bytes)
                size = len(data)
                sha256 = hashlib.sha256(data).hexdigest()
                filename = str(PurePath(artifact["filename"]).with_suffix(".json"))
                media_type = "application/json"
            else:
                size, sha256, filename = (
                    artifact["size"],
                    artifact["sha256"],
                    artifact["filename"],
                )
                media_type = artifact["media_type"]
                if operation == "raster.clip.v1" and size > RASTER_DOWNLOAD_MAX_BYTES:
                    raise ProcessingError(
                        "download_too_large",
                        "This GeoTIFF exceeds 1 GB. Choose a smaller area.",
                        413,
                    )
            content = None
            if row.get("presentation") and operation == "raster.aggregate.v1":
                rows = present_calculation_rows(artifact["rows"], row["presentation"])
                content = statistics_csv(rows)
                if provenance:
                    document = json.loads(data)
                    document.update(row["presentation"])
                    if document.get("cachedRows") is not None:
                        document["cachedRows"] = present_calculation_rows(
                            document["cachedRows"], row["presentation"]
                        )
                    document.update(
                        rows=rows,
                        size=len(content),
                        sha256=hashlib.sha256(content).hexdigest(),
                    )
                    content = json.dumps(document, allow_nan=False).encode("utf-8")
                size = len(content)
                sha256 = hashlib.sha256(content).hexdigest()
            if operation == MODEL_OPERATION:
                output_name = (
                    "provenance" if provenance else row["summary"]["output"]["name"]
                )
                filename = build_model_download_filename(
                    row, output_name, filename, media_type
                )
            return ArtifactDownload(
                path, filename, size, sha256, lease, media_type, content
            )
        except BaseException:
            await asyncio.to_thread(self.jobs.transfer_heartbeat, lease, True)
            raise

    async def list_model_artifacts(self, owner: str, identifier: str) -> dict[str, Any]:
        """List complete retained files belonging to this browser session's run.

        Args:
            owner: Current session hash.
            identifier: Public model-run ID.

        Returns:
            File metadata and availability, without private filesystem information.

        Raises:
            ProcessingError: If the model run is unavailable to this session.
            ValidationError: If persisted file metadata is malformed.
        """
        row = await asyncio.to_thread(self.jobs.get, identifier, owner)
        require_operation(row, MODEL_OPERATION)
        await self._job_inputs(row)
        return serialize_model_artifacts(row)

    async def download_model_artifact(
        self, owner: str, identifier: str, artifact_id: str
    ) -> ArtifactDownload:
        """Authorize one run file and retain all its files until transfer finishes.

        Args:
            owner: Current session hash.
            identifier: Public model-run ID.
            artifact_id: Opaque file ID from this run's manifest.

        Returns:
            Confined file and renewable transfer lease for the existing response.

        Raises:
            ProcessingError: If ownership, expiry, file identity or availability checks fail.
            ValidationError: If the persisted manifest is malformed.
        """
        row, lease = await asyncio.to_thread(
            self.jobs.acquire_transfer,
            identifier,
            owner,
            current_catalog_subject().model_dump(exclude_none=True),
        )
        try:
            await self._job_inputs(row)
            require_operation(row, MODEL_OPERATION)
            stored = row["artifact"].get("manifest")
            manifest = read_artifact_manifest(stored) if stored else None
            file = (
                next((item for item in manifest.files if item.id == artifact_id), None)
                if manifest
                else None
            )
            if file is None:
                raise ProcessingError(
                    "artifact_not_found", "This result file is unavailable.", 404
                )
            path = await asyncio.to_thread(
                self.artifacts.artifact_path, row["attempt_id"], file.storage_name
            )
            return ArtifactDownload(
                path,
                build_model_download_filename(
                    row, file.name, file.filename, file.media_type
                ),
                file.size,
                file.sha256,
                lease,
                file.media_type,
            )
        except BaseException:
            await asyncio.to_thread(self.jobs.transfer_heartbeat, lease, True)
            raise

    async def model_artifact_is_available(
        self, identifier: str, artifact_id: str
    ) -> bool:
        """Check output lifetime for internal publication cleanup, without granting access.

        Args:
            identifier: Opaque run handle recorded by the application.
            artifact_id: Opaque file identity from a registered publication.

        Returns:
            Whether the ready run still offers this original file.

        Raises:
            ProcessingError: If storage is unavailable; cleanup must retry.
            ValidationError: If persisted file metadata is malformed.
        """
        row = await asyncio.to_thread(self.jobs.available_result, identifier)
        if row is None:
            return False
        require_operation(row, MODEL_OPERATION)
        stored = (row.get("artifact") or {}).get("manifest")
        return bool(
            stored
            and any(
                file.id == artifact_id for file in read_artifact_manifest(stored).files
            )
        )

    async def resolve_model_artifact(
        self, owner: str, identifier: str, artifact_id: str
    ) -> ResolvedSourceFile:
        """Resolve an owned, unexpired output for a short original-file read.

        Published outputs are immutable and the API mounts their storage read-only.
        No transfer lease or full-file checksum is needed for an interactive read;
        callers handle a missing file if cleanup runs after this check.

        Args:
            owner: Server-derived session hash.
            identifier: Opaque model-run identity.
            artifact_id: Opaque published file identity.

        Returns:
            Confined original file and its publication metadata.

        Raises:
            ProcessingError: If ownership, expiry, format or availability fails.
            ValidationError: If persisted file metadata is invalid.
        """
        row = await asyncio.to_thread(self.jobs.get, identifier, owner)
        require_operation(row, MODEL_OPERATION)
        await self._job_inputs(row)
        if serialize_model_artifacts(row)["availability"] != "available":
            raise ProcessingError(
                "result_unavailable", "This result is no longer available.", 409
            )
        return await self._resolve_model_artifact_file(row, artifact_id)

    async def locate_transferred_model_artifact(
        self, lease: str, identifier: str, artifact_id: str
    ) -> dict[str, str]:
        """Locate a retained run file for an internal reader with a read capability.

        This does not create or extend a lease. The submitting application keeps
        its existing transfer alive until the remote reader has stopped. The
        internal response is relative to the deployment's read-only result mount;
        browser APIs and Jobs submissions continue to use opaque identities.

        Args:
            lease: Server-issued transfer capability authorizing this run's files.
            identifier: Opaque subscribed run identity.
            artifact_id: Published file identity within that run's manifest.

        Returns:
            Confined mount-relative location and published media type.

        Raises:
            ProcessingError: If the capability, run, file or lifetime is unavailable.
            ValidationError: If persisted publication metadata is malformed.
        """
        row = await asyncio.to_thread(
            self.jobs.get_transferred_result, identifier, lease
        )
        require_operation(row, MODEL_OPERATION)
        with recorded_catalog_session(
            CatalogSubject.model_validate(row.get("catalog_subject") or {}),
            self.subject_grants,
        ):
            await self._job_inputs(row)
        source = await self._resolve_model_artifact_file(row, artifact_id)
        return {
            "relativePath": source.path.relative_to(self.artifacts.root).as_posix(),
            "mediaType": source.media_type,
        }

    async def _resolve_model_artifact_file(
        self, row: dict[str, Any], artifact_id: str
    ) -> ResolvedSourceFile:
        """Resolve one published file after its caller authorizes the run and lifetime.

        Args:
            row: Run metadata returned by an owner or active-transfer boundary.
            artifact_id: Requested opaque file ID.

        Returns:
            Confined immutable file and its recorded publication metadata.

        Raises:
            ProcessingError: If the file identity or confined file is unavailable.
            ValidationError: If the persisted manifest is malformed.
        """
        manifest = read_artifact_manifest(row["artifact"]["manifest"])
        file = next((file for file in manifest.files if file.id == artifact_id), None)
        if file is None:
            raise ProcessingError(
                "artifact_not_found", "This result file is unavailable.", 404
            )
        path = await asyncio.to_thread(
            self.artifacts.artifact_path, row["attempt_id"], file.storage_name
        )
        return ResolvedSourceFile(path, file.size, file.sha256, file.media_type)

    async def check_model_artifact(
        self, owner: str, identifier: str, artifact_id: str
    ) -> None:
        """Recheck a retained file's ownership and availability before delivery.

        This does not acquire another transfer slot or authorize a new filesystem
        read. Callers already holding a lease use it before delivering a result.

        Args:
            owner: Server-derived session hash.
            identifier: Opaque run identity.
            artifact_id: Opaque published file identity.

        Raises:
            ProcessingError: If the session, run or file is no longer available.
            ValidationError: If persisted file metadata is malformed.
        """
        row = await asyncio.to_thread(self.jobs.get, identifier, owner)
        require_operation(row, MODEL_OPERATION)
        await self._job_inputs(row)
        manifest = serialize_model_artifacts(row)
        if manifest["availability"] != "available":
            raise ProcessingError(
                "result_unavailable", "This result is no longer available.", 409
            )
        if not any(file["artifactId"] == artifact_id for file in manifest["files"]):
            raise ProcessingError(
                "artifact_not_found", "This result file is unavailable.", 404
            )

    async def transfer_heartbeat(self, lease: str, release: bool = False) -> bool:
        """Renew or release a response-owned download lease.

        Args:
            lease: Opaque transfer capability from download authorization.
            release: Release after the response ends or disconnects.

        Returns:
            Whether the transfer lease existed.
        """
        if not release:
            row = await asyncio.to_thread(self.jobs.transfer_catalog_record, lease)
            if row is None:
                return False
            with recorded_catalog_session(
                CatalogSubject.model_validate(row.get("catalog_subject") or {}),
                self.subject_grants,
            ):
                try:
                    await self._job_inputs(row)
                except ProcessingError as error:
                    if error.status != 403:
                        raise
                    await asyncio.to_thread(self.jobs.transfer_heartbeat, lease, True)
                    return False
        return await asyncio.to_thread(self.jobs.transfer_heartbeat, lease, release)

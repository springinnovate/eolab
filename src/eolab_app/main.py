"""Compose the EOLab application, shared clients, and feature routers."""

from collections.abc import AsyncIterator
import asyncio
from contextlib import AsyncExitStack, asynccontextmanager, suppress
from dataclasses import replace
from functools import partial
from pathlib import Path
import logging
import signal
from typing import Any
from uuid import UUID

import httpx2
from fastapi import Depends, FastAPI, HTTPException, Request, Response
from fastapi.staticfiles import StaticFiles
from fastapi.responses import FileResponse

from eolab_app.annotation_sessions.store import AnnotationSessionStore
from eolab_app.saved_maps.store import SavedMapStore
from eolab_app.planning.store import PlanningToolStore
from eolab_app.planning.service import PlanningToolService
from eolab_app.planning.scenario_service import PlanningScenarioService
from eolab_app.drawings.models import DrawingError, DrawingLayer
from eolab_app.drawings.store import DrawingLayerStore
from eolab_app.routes.drawings import create_drawings_router
from eolab_app.routes.planning_tools import (
    create_planning_scenarios_router,
    create_planning_tools_router,
)
from eolab_app.routes.saved_maps import (
    create_saved_maps_router,
    create_saved_maps_admin_router,
)
from eolab_app.routes.admin_auth import create_administrator_dependency
from eolab_app.saved_maps.models import Slug
from eolab_app.routes.annotation_sessions import create_annotation_sessions_router
from eolab_app.routes.browser_identity import (
    BrowserSchedulingMiddleware,
    establish_browser_identity,
    get_browser_owner_hash,
)
from eolab_app.routes.vector_uploads import create_vector_uploads_router
from eolab_app.routes.raster_uploads import create_raster_uploads_router
from eolab_app.raster_uploads import RasterUploadStore
from eolab_app.routes.uploads import create_uploads_router
from eolab_app.upload_storage import (
    UPLOAD_LIFETIME,
    UploadError,
    UploadKind,
    UploadStorage,
    finish_upload_disk_operation,
)
from eolab_app.routes.vector_artifacts import create_artifact_vector_router
from eolab_app.routes.vector_calculations import create_vector_calculation_router
from eolab_app.vector.field_calculation import FieldCalculationJobs
from eolab_app.routes.shared_layer_admin import create_shared_layer_admin_router
from eolab_app.catalog.collections import (
    MOUNTED_GEOTIFF_COLLECTION_ID,
    MOUNTED_VECTOR_COLLECTION_ID,
)
from eolab_app.catalog.pgstac import PgStacCatalogDatabase
from eolab_app.catalog_keys import CatalogKeyStore
from eolab_app.ask import AskAdviser, AskAllowance, AskSettings
from eolab_app.ask_discovery import AskDiscovery, AskUploadPolicy
from eolab_app.routes.ask import create_ask_router
from eolab_app.vector_field_values import CatalogVectorFieldValueQuery, VectorFieldValuePage
from eolab_app.catalog.data_permissions import (
    CatalogIdentity,
    CatalogLayerRules,
    CatalogPermissionDenied,
    catalog_read_scope,
    require_catalog_use,
)
from eolab_app.catalog.rule_cache import CatalogRuleCache
from eolab_app.routes.catalog_permissions import (
    CatalogPermissionMiddleware,
    create_jobs_catalog_router,
    grants_for_catalog_subject,
)
from eolab_app.routes.shared_map_access import SharedMapAccess
from eolab_app.routes.catalog_keys import create_catalog_keys_router
from eolab_app.catalog.finalization import CompositeDatasetItemFinalizer
from eolab_app.catalog.copy_files import CatalogCopyFiles
from eolab_app.catalog.raster_pins import PRIVATE_PIN_LIFETIME_SECONDS, RasterPinCatalog
from eolab_app.routes.raster_pins import create_raster_pin_router
from eolab_app.catalog.reconciliation import MissingItemReconciler, RemovalPlan
from eolab_app.catalog.scanner import ScanManager
from eolab_app.catalog.search_counts import number_matched_is_estimated
from eolab_app.catalog.asset_access import (
    CatalogAttachment,
    resolve_catalog_attachment,
)
from eolab_app.catalog.job_access import sign_catalog_request
from eolab_app.catalog.stac_api import StacApiWriter, read_access_item
from eolab_app.diagnostics.service import RenderingDiagnosticsService
from eolab_app.diagnostics.tracker import GetMapRequestTracker
from eolab_app.polygon_areas import (
    PolygonAreaReference,
    PolygonSummaryInput,
    SummaryPolygon,
    read_polygon_area_input,
)
from eolab_app.catalog_selection import (
    DrawingReference,
    SavedDrawingReference,
    CatalogSelection,
)
from eolab_app.processing.habitat_raster_cache import HabitatInputCacheCleanup
from eolab_app.processing.artifacts import LocalJobArtifacts
from eolab_app.processing.job_store import PostgresJobStore
from eolab_app.processing.habitat_input_map import (
    OPERATION as HABITAT_INPUT_MAP_OPERATION,
)
from eolab_app.processing.habitat_preparation_selections import (
    HabitatSubmissionDependencies,
    PostgresHabitatPreparationSelections,
)
from eolab_app.processing.habitat_models import OPERATION as HABITAT_CONDITION_OPERATION
from eolab_jobs.job_notifications import PostgresJobWakeup
from eolab_app.execution.request_workers import CpuLimitedRequestSlots
from eolab_infrastructure.worker_cpus import (
    WorkerThreadPool,
    configured_worker_cpu_masks,
    worker_cpu_scope,
)
from eolab_app.processing.models import ProcessingError
from eolab_app.processing.native_processes import create_native_process
from eolab_app.processing.job_events import PostgresJobEvents
from eolab_app.processing.service import ProcessingService
from eolab_app.processing.worker import ProcessingWorker, serve as serve_processing
from eolab_app.processing.worker_status import report_worker_activity
from eolab_app.raster.catalog import StacRasterCatalog
from eolab_app.raster.geoserver import GeoServerRasterPublisher
from eolab_app.raster.errors import (
    RasterConflictError,
    RasterFeatureError,
    RasterUpstreamError,
)
from eolab_app.raster.pixel_service import RasterPixelService
from eolab_app.raster.publication import (
    RasterPublicationService,
    is_temporal_raster_layer,
    temporary_raster_source,
    pinned_raster_source,
    uploaded_raster_source,
)
from eolab_app.raster.source_authorization import (
    CatalogRasterSourceAuthorizer,
)
from eolab_app.raster.sources import (
    MountedRasterResolver,
    PublishedRasterRegistry,
)
from eolab_app.raster.statistics_service import RasterStatisticsService
from eolab_app.rendering.composite import CompositeMapRenderingService
from eolab_app.rendering.artifact_preview import ArtifactPreviewService
from eolab_app.rendering.errors import PublishedLayerChangedError
from eolab_app.rendering.render_queue import GeoServerRenderQueue
from eolab_app.routes.catalog import create_catalog_router
from eolab_app.routes.composite_map import create_composite_map_router
from eolab_app.routes.diagnostics import create_diagnostics_router
from eolab_app.routes.habitat import create_habitat_router
from eolab_app.routes.habitat_preparation import create_habitat_preparation_router
from eolab_app.processing.habitat_preparation_models import (
    OPERATION as HABITAT_INPUT_PREPARATION_OPERATION,
    BULK_OPERATION as HABITAT_BULK_PREPARATION_OPERATION,
)
from eolab_app.routes.habitat_admin import create_habitat_admin_router
from eolab_app.routes.raster_analysis import create_raster_analysis_router
from eolab_app.routes.raster_http import raster_http_exception
from eolab_app.routes.rasters import create_raster_feature
from eolab_app.routes.processing import (
    create_processing_router,
    get_processing_session_owner_hash,
)
from eolab_app.raster.source_access import RasterSourceAccess
from eolab_app.source_files import SourceFileError
from eolab_app.processing.source_access import create_model_source_files
from eolab_app.routes.scans import create_scan_router
from eolab_app.routes.jobs_proxy import create_jobs_proxy_router
from eolab_app.routes.job_executor import create_executor_router
from eolab_app.routes.stac_proxy import (
    NumberMatchedEstimateLookup,
    create_stac_proxy_router,
)
from eolab_app.routes.system import create_system_router
from eolab_app.routes.tools import create_tools_router
from eolab_app.map_tools import MAP_TOOLS
from eolab_app.tool_directory import ToolDirectory
from eolab_app.routes.vectors import (
    create_uploaded_vector_router,
    create_vector_feature,
)
from eolab_app.routes.wms_proxy import create_wms_proxy_router
from eolab_app.scan_source import verify_scan_source
from eolab_app.local_data.store import MirrorStore
from eolab_app.local_data.worker import MirrorWorker
from eolab_app.local_data.review import CleanupReview
from eolab_app.routes.local_data import LocalReadMiddleware, create_local_data_router
from eolab_app.settings import (
    APPLICATION_VERSION_PATH,
    ProcessingWorkerSettings,
    Settings,
    load_local_data_worker_settings,
    load_settings,
    load_processing_worker_settings,
    load_processing_limits,
)
from eolab_app.vector.assessment import (
    VectorAssessmentFinalizer,
    VectorAssessmentService,
)
from eolab_app.vector.catalog import StacVectorCatalog
from eolab_app.vector.fields import OgrVectorFieldReader
from eolab_app.vector.geoserver import (
    GeoServerVectorPublisher,
    GeoServerVectorReaderAssessor,
)
from eolab_app.vector.publication import VectorPublicationService
from eolab_app.vector.sources import (
    MountedVectorResolver,
    PublishedVectorRegistry,
)
from eolab_app.vector.sampling import VectorSamplingService
from eolab_app.vector.filters import CatalogVectorFilterRequest
from eolab_app.vector.selection_source import resolve_selection
from eolab_app.vector.errors import VectorConflictError, VectorFeatureError
from eolab_app.routes.vector_http import vector_http_exception
from eolab_app.vector.outline_jobs import OutlineJobs
from eolab_app.vector.selection_jobs import SelectionJobs, compare_selection_job
from eolab_app.vector.field_statistics_jobs import LayerStatisticsJobs
from eolab_app.vector.extent_jobs import ExtentJobs
from eolab_app.vector.parcel_jobs import ParcelJobs
from eolab_jobs.client import JobsClient
from eolab_jobs.scheduling import Urgency
from eolab_app.routes.vector_edits import create_vector_edit_router
from eolab_app.routes.vector_sampling import create_vector_sampling_router
from eolab_app.routes.spatial_filters import create_spatial_filter_router
from eolab_app.vector.styling import VectorStyleService
from eolab_app.vector.uploaded_sources import UploadedVectorSourceResolver
from eolab_app.vector.artifact_sources import ArtifactVectorSourceResolver
from eolab_app.vector_uploads import VectorUploadError, VectorUploadStore


PUBLICATION_CLEANUP_SECONDS = 30
MOUNTED_INVENTORY_SECONDS = 3600

# Operations the deployed Jobs executor is authorized to claim.
JOBS_EXECUTOR_OPERATIONS: tuple[str, ...] = (
    "diagnostic.v1",
    "vector.outline.v1",
    "vector.selection-extent.v1",
    "vector.selection-measurement.v1",
    "vector.layer-statistics.v1",
    "vector.intersection.v1",
    "vector.field-calculation.v1",
    "vector.parcel-id-validation.v1",
    "vector.parcel-rows.v1",
    "vector.parcel-lookup.v1",
)


def _processing_artifacts(
    settings: Settings | ProcessingWorkerSettings,
) -> LocalJobArtifacts:
    """Keep private Processing results separate from both Catalog input roots.

    Args:
        settings: Storage configuration for the app or Processing worker.

    Returns:
        Artifact storage for reading or publishing job results.

    Raises:
        ValueError: If the results directory overlaps application or input files.
    """
    forbidden: tuple[Path, ...] = (Path.cwd(), settings.scan_mount_path)
    if settings.local_data_path is not None:
        forbidden += (settings.local_data_path,)
    return LocalJobArtifacts(settings.processing_data_path, forbidden)


def create_app(
    version_file_path: Path = APPLICATION_VERSION_PATH,
    catalog_transport: httpx2.AsyncBaseTransport | None = None,
    geoserver_transport: httpx2.AsyncBaseTransport | None = None,
    geoserver_diagnostics_transport: httpx2.AsyncBaseTransport | None = None,
    number_matched_estimate_lookup: NumberMatchedEstimateLookup = (
        number_matched_is_estimated
    ),
    jobs_transport: httpx2.AsyncBaseTransport | None = None,
) -> FastAPI:
    """Create an application from the deployment environment.

    Args:
        version_file_path: File containing the Git-derived application version.
            The default allows Uvicorn to invoke this factory without arguments;
            tests pass a temporary version file.
        catalog_transport: HTTP transport used to reach the internal STAC API.
            The default creates a real network transport; tests pass a mock
            transport.
        geoserver_transport: HTTP transport used to reach internal GeoServer.
            The default creates a real network transport; tests pass a mock
            transport.
        geoserver_diagnostics_transport: HTTP transport used only for bounded
            internal metrics and WMS readiness probes. The default creates a
            real network transport; tests pass a mock transport.
        number_matched_estimate_lookup: Determines whether pgSTAC estimated an
            Item Search count. Tests pass a database-free implementation.
        jobs_transport: Independent Job service transport; tests may inject its
            ASGI app without starting a container or contacting other services.

    Returns:
        A FastAPI application configured from the validated deployment
        environment, with its health and public-configuration routes
        registered and its static frontend mounted.

    Raises:
        FileNotFoundError: If the baked version file does not exist.
        KeyError: If a required environment variable is missing.
        ValueError: If an environment value violates the settings contract.
    """
    app_global_configuration = load_settings(version_file_path)
    local_data_path = app_global_configuration.local_data_path
    mirror = (
        MirrorStore(app_global_configuration.scan_mount_path, local_data_path)
        if local_data_path is not None
        else None
    )
    verify_source = (
        partial(
            asyncio.to_thread,
            verify_scan_source,
            app_global_configuration.scan_mount_path,
            app_global_configuration.scan_paths_within_mount,
            check_file=app_global_configuration.scan_check_file,
        )
        if app_global_configuration.scan_check_file
        else None
    )
    catalog_client = httpx2.AsyncClient(
        transport=catalog_transport,
        timeout=10,
    )
    geoserver_wms_client = httpx2.AsyncClient(
        transport=geoserver_transport,
        timeout=30,
    )
    geoserver_rest_client = httpx2.AsyncClient(
        transport=geoserver_transport,
        timeout=30,
        auth=httpx2.BasicAuth(
            app_global_configuration.geoserver_admin_user,
            app_global_configuration.geoserver_admin_password,
        ),
    )
    geoserver_diagnostics_client = httpx2.AsyncClient(
        transport=geoserver_diagnostics_transport,
        timeout=3,
    )
    jobs_client = httpx2.AsyncClient(
        transport=jobs_transport,
        timeout=10,
        trust_env=False,
        limits=httpx2.Limits(max_connections=10, max_keepalive_connections=5),
    )
    lookup_item = partial(
        read_access_item, catalog_client, app_global_configuration.catalog_internal_url
    )
    access_rules = CatalogRuleCache(lookup_item)
    raster_catalog = StacRasterCatalog(
        catalog_client,
        app_global_configuration.catalog_internal_url,
        access_rules,
    )
    mounted_rasters = MountedRasterResolver(
        app_global_configuration.scan_mount_path, local_data_path=local_data_path
    )
    raster_source_authorizer = CatalogRasterSourceAuthorizer(
        raster_catalog, mounted_rasters
    )
    published_rasters = PublishedRasterRegistry()
    vector_catalog = StacVectorCatalog(
        catalog_client, app_global_configuration.catalog_internal_url, access_rules
    )
    vector_source_resolver = MountedVectorResolver(
        app_global_configuration.scan_mount_path, local_data_path=local_data_path
    )
    feature_jobs = partial(
        JobsClient,
        jobs_client,
        app_global_configuration.jobs_token,
        scheduler_token=app_global_configuration.jobs_scheduler_token,
        data_headers=partial(
            sign_catalog_request, app_global_configuration.jobs_scheduler_token
        ),
    )
    vector_jobs = feature_jobs()
    interactive_jobs = feature_jobs(urgency=Urgency.INTERACTIVE)
    upload_storage = UploadStorage(
        app_global_configuration.vector_upload_data_path,
        app_global_configuration.upload_max_bytes,
        app_global_configuration.upload_owner_max_bytes,
        app_global_configuration.upload_global_max_bytes,
        owner_max_files=app_global_configuration.upload_owner_max_files,
    )
    vector_uploads = VectorUploadStore(
        app_global_configuration.vector_upload_data_path,
        app_global_configuration.vector_upload_max_bytes,
        storage=upload_storage,
    )
    drawing_store = DrawingLayerStore()

    async def read_filter_drawing(owner: str, reference: DrawingReference) -> tuple[SummaryPolygon, ...]:
        """Read the selected features of a saved drawing revision or a private device input.

        Args:
            owner: Browser identity for temporary polygon inputs.
            reference: Opaque saved drawing and feature IDs, or a private input ID and checksum.

        Returns:
            Original polygons in the selected feature order, including an empty selection.

        Raises:
            ProcessingError: The drawing changed, is unavailable or belongs to another browser.
        """
        if isinstance(reference, PolygonAreaReference):
            return (await read_polygon_area_input(processing_store.get_input, owner, reference)).polygons
        try:
            drawing = await asyncio.to_thread(drawing_store.read_layer, reference.drawingLayerId)
        except DrawingError as error:
            raise ProcessingError("drawing_unavailable", str(error), error.status) from error
        if drawing.revision != reference.revision:
            raise ProcessingError("drawing_changed", "The drawing changed. Reapply its filter.", 409)
        features = {feature.id: feature for feature in drawing.collection.features}
        try:
            return tuple(SummaryPolygon(coordinates=features[fid].geometry.coordinates) for fid in reference.featureIds)
        except KeyError as error:
            raise ProcessingError("drawing_changed", "A selected drawing polygon is unavailable.", 409) from error

    processing_limits = load_processing_limits()
    processing_store = PostgresJobStore(processing_limits)
    request_scheduler = processing_store.request_slots()
    worker_masks = configured_worker_cpu_masks(processing_limits.worker_count)
    read_workers = CpuLimitedRequestSlots(request_scheduler, worker_masks) if worker_masks else None
    request_slots = read_workers or request_scheduler
    vector_selection_reader = VectorSamplingService(
        vector_catalog,
        vector_source_resolver,
        OutlineJobs(feature_jobs(urgency=Urgency.BACKGROUND)),
        selection_executor=SelectionJobs(interactive_jobs),
        comparison_executor=partial(
            compare_selection_job,
            interactive_jobs,
            max_timeout_seconds=app_global_configuration.jobs_max_timeout_seconds,
        ),
        extent_executor=ExtentJobs(interactive_jobs),
        parcel_executor=ParcelJobs(vector_jobs),
        attribute_slots=request_slots,
        layer_statistics_executor=LayerStatisticsJobs(vector_jobs),
        uploads=vector_uploads,
        artifact_sources=lambda: artifact_vectors,
        read_drawing=read_filter_drawing,
    )
    processing_events = PostgresJobEvents()
    habitat_preparation_selections = PostgresHabitatPreparationSelections()
    habitat_submission_dependencies = HabitatSubmissionDependencies(
        habitat_preparation_selections,
        vector_selection_reader,
        app_global_configuration.processing_data_path / "habitat-cache",
        request_slots,
    )
    saved_maps = SavedMapStore(capacity=app_global_configuration.saved_map_capacity)
    catalog_keys = CatalogKeyStore()
    ask_settings = AskSettings(
        api_key=app_global_configuration.openai_api_key,
        model=app_global_configuration.openai_model,
        context_tokens=app_global_configuration.ask_context_tokens,
        calls_per_question=app_global_configuration.ask_calls_per_question,
        daily_calls=app_global_configuration.ask_daily_calls,
    )
    ask_client = httpx2.AsyncClient(timeout=60)
    ask_allowance = AskAllowance(
        catalog_keys,
        daily_calls=ask_settings.daily_calls,
        key_calls_per_minute=app_global_configuration.ask_key_calls_per_minute,
        key_daily_calls=app_global_configuration.ask_key_daily_calls,
    )
    ask_adviser = AskAdviser(ask_settings, ask_client, ask_allowance.reserve)

    async def lookup_pin_rules(identity: CatalogIdentity) -> CatalogLayerRules | None:
        """Return the current provider rules for one input to a saved raster.

        Args:
            identity: Collection and item whose permissions govern the raster.

        Returns:
            Dataset and primary file rules, or None if the item was withdrawn.

        Raises:
            SourceFileError: The catalog is unavailable or returned an invalid item.
        """
        try:
            return await access_rules.for_layer(identity)
        except (httpx2.HTTPError, ValueError) as error:
            raise SourceFileError("Catalog access is unavailable.", 503) from error

    pins = RasterPinCatalog(
        app_global_configuration.vector_upload_data_path / ".raster-pins",
        lookup_pin_rules,
    )
    map_access = SharedMapAccess(
        saved_maps,
        catalog_keys,
        lookup_item,
        pins,
    )
    subject_grants = partial(
        grants_for_catalog_subject, catalog_keys, map_access.allows_session
    )
    processing_service = ProcessingService(
        processing_store,
        _processing_artifacts(app_global_configuration),
        subject_grants=subject_grants,
        catalog_lookup=lookup_item,
        changes=processing_events,
        model_authorizer=raster_source_authorizer,
        uploads=vector_uploads,
        upload_storage=upload_storage,
        pins=pins,
        areas=vector_selection_reader,
        read_filter_drawing=read_filter_drawing,
        operation_submission_dependencies={
            HABITAT_CONDITION_OPERATION: habitat_submission_dependencies,
            HABITAT_INPUT_MAP_OPERATION: habitat_submission_dependencies,
            HABITAT_INPUT_PREPARATION_OPERATION: habitat_submission_dependencies,
        },
    )
    source_files = create_model_source_files(processing_service)
    artifact_vectors = ArtifactVectorSourceResolver(source_files, request_slots)
    raster_sources = RasterSourceAccess(
        raster_source_authorizer, source_files, uploads=upload_storage, pins=pins
    )
    processing_session_ttl = max(
        PRIVATE_PIN_LIFETIME_SECONDS,
        processing_limits.result_ttl_seconds,
        processing_limits.metadata_ttl_seconds,
    )
    raster_pixel_service = RasterPixelService(raster_sources, request_slots)

    async def read_histogram_polygon_area(
        owner: str, reference: PolygonAreaReference
    ) -> PolygonSummaryInput:
        """Load histogram polygons using the existing temporary input store.

        Args:
            owner: Server-derived session hash for the browser making the request.
            reference: Expiring identifier and geometry hash supplied by that browser.

        Returns:
            Authorized, validated WGS84 polygons for a bounded read.

        Raises:
            RasterConflictError: If the polygon selection is unavailable or expired.
            RasterUpstreamError: If temporary input storage is unavailable.
        """
        try:
            return await read_polygon_area_input(
                processing_store.get_input, owner, reference
            )
        except ProcessingError as error:
            if error.code == "input_unavailable":
                raise RasterConflictError(
                    "This drawn polygon area expired or is unavailable. Choose the polygon layer again."
                ) from error
            raise RasterUpstreamError(
                "Drawn polygon areas are temporarily unavailable. Try again shortly."
            ) from error
        except ValueError as error:
            raise RasterConflictError(
                "This drawn polygon area could not be read. Choose the polygon layer again."
            ) from error

    raster_statistics_service = RasterStatisticsService(
        raster_sources,
        request_slots,
        app_global_configuration.raster_statistics_cache_entries,
        catalog_selection_reader=vector_selection_reader,
        polygon_area_reader=read_histogram_polygon_area,
        queue_capacity=app_global_configuration.raster_statistics_queue_capacity,
        queue_wait_seconds=app_global_configuration.raster_statistics_queue_wait_seconds,
        max_waiters=app_global_configuration.raster_statistics_max_waiters,
    )
    async def upload_is_available(identifier: UUID, *, kind: UploadKind) -> bool:
        """Check whether an upload still needs its GeoServer publication.

        Args:
            identifier: Opaque upload ID recovered from a server-owned layer name.
            kind: Source family published by the calling adapter.

        Returns:
            Whether its admitted original remains available and unexpired.

        Raises:
            UploadError: If storage cannot establish the file's lifetime.
        """
        return await asyncio.to_thread(upload_storage.is_available, identifier, kind)

    raster_publisher = GeoServerRasterPublisher(
        geoserver_rest_client,
        app_global_configuration.geoserver_internal_url,
        scan_root=app_global_configuration.scan_mount_path,
        local_root=local_data_path,
    )
    raster_publication = RasterPublicationService(
        raster_catalog,
        mounted_rasters,
        raster_publisher,
        published_rasters,
        request_slots,
        source_access=RasterSourceAccess(
            raster_source_authorizer, source_files, uploads=upload_storage, pins=pins
        ),
        source_available=processing_service.model_artifact_is_available,
        upload_available=partial(upload_is_available, kind="raster"),
    )
    raster_feature = create_raster_feature(
        raster_publication,
        published_rasters,
        lambda request, response: get_processing_session_owner_hash(
            request, response, processing_session_ttl
        ),
    )

    async def authorize_map_layers(
        layer_names: tuple[str, ...], request: Request
    ) -> bool:
        """Check this visitor's current grants against the registered sources' rules.

        Args:
            layer_names: Validated layer identities requested for WMS or composition.
            request: Browser request carrying its existing HttpOnly ownership cookies.

        Returns:
            Whether the response contains any private source.

        Raises:
            CatalogPermissionDenied: A dataset was withdrawn or its rules deny access.
            HTTPException: Ownership, expiry or source availability rejects access.
        """
        try:
            vector_inputs = [published_vectors.private_inputs(name) for name in layer_names]
            upload_ids = {identifier for inputs in vector_inputs for identifier in inputs.uploads}
            drawings = {drawing for inputs in vector_inputs for drawing in inputs.drawings}
            has_raster_uploads = any(uploaded_raster_source(name) for name in layer_names)
            private = bool(upload_ids or drawings) or has_raster_uploads
            predicates = {
                identity
                for inputs in vector_inputs
                for identity in inputs.predicate_catalog_items
            }
            vector_targets = {
                inputs.primary_catalog_item
                for inputs in vector_inputs
                if inputs.primary_catalog_item
            }
            targets = vector_targets | {
                identity
                for name in layer_names
                if (identity := published_rasters.catalog_item(name))
            }
            operation = getattr(request.state, "catalog_map_operation", "view")
            for identity in targets | predicates:
                try:
                    rules = await access_rules.for_layer(identity)
                except (httpx2.HTTPError, ValueError) as error:
                    raise HTTPException(503, "Catalog access is temporarily unavailable.") from error
                if rules is None:
                    raise CatalogPermissionDenied("This dataset is no longer available.")
                actions = {operation} if identity in targets else set()
                if identity in predicates:
                    actions.add("analyze")
                for action in actions:
                    guarded = await rules.require(action)
                    private = private or guarded
                if (
                    operation == "analyze"
                    and identity in vector_targets
                    and not await rules.can_download()
                ):
                    request.state.vector_feature_bounds_only = True
            upload_owner = None
            if upload_ids or has_raster_uploads:
                upload_owner = get_browser_owner_hash(
                    request, Response(), mutation_header="X-EOLab-Uploads"
                )
                for identifier in upload_ids:
                    await asyncio.to_thread(
                        vector_uploads.get_upload_source, upload_owner, identifier
                    )
            has_run_rasters = any(temporary_raster_source(name) or pinned_raster_source(name) for name in layer_names)
            if has_run_rasters or has_raster_uploads:
                owner = (
                    get_processing_session_owner_hash(
                        request, Response(), processing_session_ttl
                    ) if has_run_rasters else None
                )
                with catalog_read_scope(operation):
                    private = (
                        await raster_publication.authorize_layers(
                            layer_names, owner, upload_owner
                        )
                        or private
                    )
            if drawings or any(inputs.artifacts for inputs in vector_inputs):
                owner = get_processing_session_owner_hash(
                    request, Response(), processing_session_ttl
                )
                for drawing in drawings:
                    if isinstance(drawing, SavedDrawingReference):
                        revision = await asyncio.to_thread(drawing_store.read_revision, drawing.drawingLayerId)
                        if revision != drawing.revision:
                            raise PublishedLayerChangedError("The drawing changed. Reapply its filter.")
                    else:
                        await asyncio.to_thread(processing_store.get_input, owner, drawing.id, drawing.sha256, "application/json", include_geometry=False)
                private = (
                    await vector_publication.authorize_artifact_layers(layer_names, owner)
                    or private
                )
            request.state.raster_revision = (
                raster_publication.map_revision(layer_names)
                + vector_publication.map_revision(layer_names)
            )
            return private
        except (DrawingError, ProcessingError) as error:
            raise HTTPException(error.status, str(error), headers={"Cache-Control": "private, no-store"}) from error
        except (SourceFileError, VectorUploadError, UploadError) as error:
            raise HTTPException(
                error.status, str(error), headers={"Cache-Control": "private, no-store"}
            ) from error
        except PublishedLayerChangedError as error:
            raise HTTPException(
                409, str(error), headers={"Cache-Control": "private, no-store"}
            ) from error
        except HTTPException as error:
            error.headers = {
                **(error.headers or {}),
                "Cache-Control": "private, no-store",
            }
            raise

    @asynccontextmanager
    async def use_map_layers(
        layer_names: tuple[str, ...], request: Request
    ) -> AsyncIterator[None]:
        """Keep temporal, upload and result publications until upstream reading stops.

        Args:
            layer_names: Authorized layer identities requested by a rendering route.
            request: HTTP ownership credentials, checked again after queueing.

        Yields:
            None while the route may read the layers through GeoServer.

        Raises:
            HTTPException: If refresh, expiry or source ownership rejects a queued read.
        """
        try:
            async with AsyncExitStack() as stack:
                with catalog_read_scope(
                    getattr(request.state, "catalog_map_operation", "view")
                ):
                    await stack.enter_async_context(
                        raster_publication.use_layers(layer_names)
                    )
                    if mirror is not None:
                        await stack.enter_async_context(
                            vector_publication.use_mounted_layers(layer_names)
                        )
                inputs = [published_vectors.private_inputs(name) for name in layer_names]
                uploads = {identifier for source in inputs for identifier in source.uploads}
                if uploads:
                    await stack.enter_async_context(vector_publication.use_upload_layers(uploads))
                if any(source.artifacts for source in inputs):
                    owner = get_processing_session_owner_hash(
                        request, Response(), processing_session_ttl
                    )
                    await stack.enter_async_context(
                        vector_publication.use_artifact_layers(layer_names, owner)
                    )
                yield
        except RasterFeatureError as error:
            raise raster_http_exception(error) from error
        except VectorFeatureError as error:
            raise vector_http_exception(error) from error
        except PublishedLayerChangedError as error:
            raise HTTPException(409, str(error)) from error
        except SourceFileError as error:
            raise HTTPException(
                error.status, str(error), headers={"Cache-Control": "private, no-store"}
            ) from error

    async def reconcile_publications() -> None:
        """Clean temporary layers every 30 seconds and orphaned mounted layers hourly.

        The first background pass also checks for leftovers from previous
        deployments. A failed catalog inventory cannot authorize any removals.
        The catalog inventory runs outside the publication locks.

        Raises:
            asyncio.CancelledError: On application shutdown.
        """
        loop = asyncio.get_running_loop()
        next_inventory = loop.time()
        while True:
            await asyncio.sleep(PUBLICATION_CLEANUP_SECONDS)
            for cleanup in (raster_publication.cleanup, vector_publication.cleanup):
                try:
                    await cleanup()
                except Exception:
                    logging.getLogger(__name__).warning(
                        "Temporary publication cleanup will retry."
                    )
            if loop.time() < next_inventory:
                continue
            next_inventory = loop.time() + MOUNTED_INVENTORY_SECONDS
            try:
                keys = await catalog_database.existing_item_keys(
                    (MOUNTED_GEOTIFF_COLLECTION_ID, MOUNTED_VECTOR_COLLECTION_ID)
                )
            except Exception:
                logging.getLogger(__name__).warning(
                    "Mounted publication cleanup skipped. Catalog inventory unavailable."
                )
                continue
            if verify_source is not None:
                try:
                    await verify_source()
                except OSError as error:
                    logging.getLogger(__name__).warning(
                        "Mounted publication cleanup skipped. %s", error
                    )
                    continue
            for collection, cleanup_mounted in (
                (MOUNTED_GEOTIFF_COLLECTION_ID, raster_publication.cleanup_mounted),
                (MOUNTED_VECTOR_COLLECTION_ID, vector_publication.cleanup_mounted),
            ):
                try:
                    await cleanup_mounted(
                        {item for owner, item in keys if owner == collection},
                        app_global_configuration.scan_mount_path,
                        verify_source=verify_source,
                    )
                except Exception:
                    logging.getLogger(__name__).warning(
                        "Mounted publication cleanup will retry for %s.", collection
                    )

    async def remove_expired_uploads_and_unused_inputs() -> None:
        """Delete expired originals and release files no calculation still needs.

        Reconciles every five seconds, including unfinished cleanup after a
        restart. Original-file expiry does not require the job database. Retained
        input cleanup shares Processing's admission lock; database outages keep
        those files until active calculations can be identified safely.

        Raises:
            asyncio.CancelledError: After in-flight cleanup stops on shutdown.
        """
        while True:
            await asyncio.sleep(5)
            try:
                await finish_upload_disk_operation(upload_storage.sweep_expired)
                await finish_upload_disk_operation(pins.sweep)
            except (OSError, UploadError):
                logging.getLogger(__name__).warning(
                    "Expired upload cleanup will retry."
                )
            try:
                await processing_service.reconcile_upload_inputs()
            except (ProcessingError, VectorUploadError, UploadError):
                logging.getLogger(__name__).warning(
                    "Retained upload cleanup will retry."
                )

    vector_reader_assessor = GeoServerVectorReaderAssessor(
        geoserver_rest_client,
        app_global_configuration.geoserver_internal_url,
    )
    vector_assessment_finalizer = VectorAssessmentFinalizer(
        vector_source_resolver,
        vector_reader_assessor,
    )
    published_vectors = PublishedVectorRegistry()
    vector_publisher = GeoServerVectorPublisher(
        geoserver_rest_client,
        app_global_configuration.geoserver_internal_url,
        scan_root=app_global_configuration.scan_mount_path,
        local_root=local_data_path,
    )
    vector_field_reader = OgrVectorFieldReader()
    vector_publication = VectorPublicationService(
        vector_catalog,
        vector_source_resolver,
        vector_publisher,
        published_vectors,
        field_reader=vector_field_reader,
        count_slots=request_slots,
        artifact_sources=artifact_vectors,
        source_available=processing_service.model_artifact_is_available,
        upload_available=partial(upload_is_available, kind="vector"),
    )
    vector_styles = VectorStyleService(
        vector_catalog,
        vector_source_resolver,
        vector_publisher,
        published_vectors,
        vector_field_reader,
        field_slots=request_slots,
    )
    vector_feature = create_vector_feature(
        VectorAssessmentService(
            app_global_configuration.scan_mount_path,
            vector_catalog,
            vector_source_resolver,
            vector_assessment_finalizer,
            slots=request_slots,
        ),
        vector_publication,
        vector_styles,
        published_vectors,
    )
    get_map_request_tracker = GetMapRequestTracker(
        app_global_configuration.geoserver_wms_render_count
    )
    render_queue = GeoServerRenderQueue(
        app_global_configuration.geoserver_wms_render_count,
        app_global_configuration.map_render_queue_capacity,
        app_global_configuration.map_render_queue_wait_seconds,
    )
    rendering_diagnostics = RenderingDiagnosticsService(
        geoserver_diagnostics_client,
        app_global_configuration.geoserver_metrics_internal_url,
        app_global_configuration.geoserver_internal_url,
        get_map_request_tracker,
        render_queue.snapshot,
    )
    @asynccontextmanager
    async def lifespan(_: FastAPI) -> AsyncIterator[None]:
        """Own and close all shared upstream connection pools.

        Args:
            _: FastAPI application supplied by the lifespan protocol.

        Yields:
            Control while the application serves requests.
        """
        async with AsyncExitStack() as client_stack:
            client_stack.push_async_callback(asyncio.to_thread, processing_store.close)
            processing_store.open()
            request_scheduler.start()
            client_stack.push_async_callback(request_scheduler.close)
            if read_workers is not None:
                asyncio.get_running_loop().set_default_executor(WorkerThreadPool())
                client_stack.push_async_callback(read_workers.close)
            client_stack.push_async_callback(
                asyncio.to_thread, habitat_preparation_selections.close
            )
            habitat_preparation_selections.open()
            client_stack.push_async_callback(processing_events.close)
            processing_events.start()
            for client in (
                ask_client,
                catalog_client,
                geoserver_wms_client,
                geoserver_rest_client,
                geoserver_diagnostics_client,
                jobs_client,
            ):
                client_stack.push_async_callback(client.aclose)
            client_stack.push_async_callback(render_queue.close)
            client_stack.push_async_callback(raster_statistics_service.close)
            client_stack.push_async_callback(raster_pixel_service.close)
            client_stack.push_async_callback(scan_manager.close)
            publication_cleanup = asyncio.create_task(reconcile_publications())
            upload_cleanup = asyncio.create_task(
                remove_expired_uploads_and_unused_inputs()
            )
            try:
                yield
            finally:
                publication_cleanup.cancel()
                with suppress(asyncio.CancelledError):
                    await publication_cleanup
                upload_cleanup.cancel()
                with suppress(asyncio.CancelledError):
                    await upload_cleanup

    application = FastAPI(
        title=app_global_configuration.app_title,
        description=app_global_configuration.app_subtitle,
        version=app_global_configuration.app_version,
        lifespan=lifespan,
    )
    application.add_middleware(BrowserSchedulingMiddleware)
    if mirror is not None:
        application.add_middleware(LocalReadMiddleware, store=mirror)
    annotation_sessions = AnnotationSessionStore(
        layer_capacity=app_global_configuration.shared_layer_capacity,
        creation_limit=app_global_configuration.shared_layer_creation_limit,
        creation_window_seconds=app_global_configuration.shared_layer_creation_window_seconds,
    )
    application.include_router(create_annotation_sessions_router(annotation_sessions))
    application.include_router(create_vector_uploads_router(vector_uploads, request_slots))
    application.include_router(create_uploads_router(upload_storage))
    application.include_router(
        create_raster_uploads_router(
            RasterUploadStore(
                upload_storage,
                request_slots,
                app_global_configuration.raster_upload_max_decoded_bytes,
                app_global_configuration.raster_upload_max_block_bytes,
            )
        )
    )
    application.include_router(
        create_vector_calculation_router(
            FieldCalculationJobs(vector_jobs), source_files,
            lambda request, response: get_processing_session_owner_hash(
                request, response, processing_session_ttl
            ),
        )
    )
    application.include_router(
        create_artifact_vector_router(
            artifact_vectors,
            vector_publication,
            vector_styles,
            lambda request, response: get_processing_session_owner_hash(
                request, response, processing_session_ttl
            ),
            extent_executor=ExtentJobs(interactive_jobs),
        )
    )
    application.include_router(
        create_uploaded_vector_router(
            UploadedVectorSourceResolver(vector_uploads, request_slots),
            vector_publication,
            vector_styles,
        )
    )
    application.include_router(
        create_shared_layer_admin_router(
            annotation_sessions, app_global_configuration.admin_password
        )
    )
    catalog_database = PgStacCatalogDatabase()
    if mirror is not None:
        application.include_router(
            create_local_data_router(mirror, app_global_configuration.admin_password)
        )

    async def get_catalog_attachment(
        collection_id: str, item_id: str, asset_key: str
    ) -> CatalogAttachment:
        """Resolve a stored catalog Asset to its original downloadable file.

        Args:
            collection_id: Owning STAC Collection identity.
            item_id: Owning Item identity.
            asset_key: Asset key within the stored Item.

        Returns:
            Original file confined to the configured scan mount.

        Raises:
            CatalogAttachmentNotFound: If no downloadable local Asset is found.
            CatalogAttachmentUnavailable: If its source cannot be accessed.
            psycopg.Error: If the catalog lookup fails.
        """
        item = await catalog_database.get_catalog_item(collection_id, item_id)
        asset = item["assets"].get(asset_key) if item else None
        guarded = bool(asset and await require_catalog_use(item, "downloads", asset_key))
        return await asyncio.to_thread(
            resolve_catalog_attachment, asset, app_global_configuration.scan_mount_path,
            guarded_download=guarded,
            local_data_path=local_data_path,
        )

    async def get_field_values(query: CatalogVectorFieldValueQuery) -> VectorFieldValuePage | None:
        """Check analysis permission before returning any admitted attribute values."""
        item = await catalog_database.get_catalog_item(query.collection_id, query.item_id)
        if item is None:
            return None
        await require_catalog_use(item, "analyze")
        return await catalog_database.get_vector_field_values(query)

    async def authorize_planning_layer(
        request: CatalogVectorFilterRequest,
    ) -> CatalogSelection:
        """Authorize a Planning polygon view using its original Catalog source.

        Args:
            request: Catalog identity and ordinary filter/calculated-field settings.

        Returns:
            Authorized path-free source and predicate for the custom view.

        Raises:
            VectorFeatureError: If the Catalog source, geometry or filter is invalid.
        """
        item = await vector_catalog.get_item(request)
        properties = item.get("properties", {})
        if not isinstance(properties, dict):
            raise VectorConflictError("The Catalog layer has invalid polygon metadata.")
        primary_geometry = properties.get("table:primary_geometry")
        columns = properties.get("table:columns", [])
        if not isinstance(columns, list):
            raise VectorConflictError("The Catalog layer has invalid polygon metadata.")
        geometry = next(
            (
                column.get("type")
                for column in columns
                if isinstance(column, dict) and column.get("name") == primary_geometry
            ),
            None,
        )
        if geometry not in ("Polygon", "MultiPolygon"):
            raise VectorConflictError("Choose a Catalog polygon layer for Planning.")
        resolved = await resolve_selection(
            vector_catalog, vector_source_resolver, request
        )
        return resolved.selection

    application.include_router(create_drawings_router(drawing_store))

    async def read_drawing_source(identifier: UUID) -> DrawingLayer:
        """Read the latest polygons through an opaque shared drawing reference.

        Args:
            identifier: Drawing-source UUID retained in the Planning tool.

        Returns:
            Admitted committed polygons without source-edit permission.

        Raises:
            DrawingError: The source is missing or storage is unavailable.
        """
        return await asyncio.to_thread(drawing_store.read_layer, identifier)

    planning_store = PlanningToolStore()
    planning_tools = PlanningToolService(
        planning_store,
        authorize_layer=authorize_planning_layer,
        validate_parcel_ids=vector_selection_reader.validate_parcel_ids,
        read_drawing=read_drawing_source,
    )
    application.include_router(create_planning_tools_router(planning_tools))
    planning_scenarios = PlanningScenarioService(
        planning_store,
        lookup_parcel=vector_selection_reader.lookup_parcel,
        read_drawing=read_drawing_source,
    )
    application.include_router(create_planning_scenarios_router(planning_scenarios))
    application.include_router(create_raster_pin_router(
        pins, raster_sources, processing_service, request_slots, processing_session_ttl
    ))
    application.include_router(create_saved_maps_router(saved_maps, map_access))
    application.add_middleware(
        CatalogPermissionMiddleware, keys=catalog_keys, shared_map_allows=map_access.allows_session
    )
    application.include_router(create_catalog_keys_router(catalog_keys, app_global_configuration.admin_password))
    tool_directory = ToolDirectory(
        partial(processing_service.list_models, include_guidance=True),
        map_tools=MAP_TOOLS,
    )
    application.include_router(create_tools_router(tool_directory))
    ask_discovery = partial(
        AskDiscovery,
        client=catalog_client,
        catalog_url=app_global_configuration.catalog_internal_url,
        directory=tool_directory,
        context_tokens=ask_settings.context_tokens,
        upload_policy=AskUploadPolicy(
            lifetime_days=UPLOAD_LIFETIME.days,
            polygon_file_bytes=min(
                upload_storage.max_bytes,
                vector_uploads.max_bytes or upload_storage.max_bytes,
            ),
            mask_file_bytes=upload_storage.max_bytes,
            files_per_browser=upload_storage.owner_max_files,
            total_bytes_per_browser=upload_storage.owner_max_bytes,
        ),
    )
    application.include_router(
        create_ask_router(ask_adviser, catalog_keys, ask_discovery)
    )
    application.include_router(
        create_saved_maps_admin_router(saved_maps, app_global_configuration.admin_password, map_access)
    )
    application.include_router(
        create_catalog_router(
            raster_source_authorizer.get_time_choices,
            get_field_values,
            get_catalog_attachment,
        )
    )
    application.include_router(
        create_raster_analysis_router(
            raster_pixel_service,
            raster_statistics_service,
            describe_source=partial(raster_sources.describe, request_slots),
            session_owner=lambda request, response: get_processing_session_owner_hash(
                request, response, processing_session_ttl
            ),
        )
    )
    application.include_router(raster_feature.router)
    application.include_router(vector_feature.router)
    application.include_router(create_spatial_filter_router(
        vector_selection_reader, published_vectors,
        lambda request, response: get_processing_session_owner_hash(request, response, processing_session_ttl),
        request_slots,
    ))
    application.include_router(
        create_vector_sampling_router(
            vector_selection_reader,
            read_artifact_owner=lambda request, response: get_processing_session_owner_hash(
                request, response, processing_session_ttl
            ),
        )
    )
    application.include_router(
        create_vector_edit_router(
            vector_selection_reader.open_selection,
            vector_uploads,
            lambda request, response: get_processing_session_owner_hash(
                request, response, processing_session_ttl
            ),
            slots=request_slots,
        )
    )
    application.include_router(
        create_habitat_router(
            habitat_preparation_selections,
            vector_selection_reader,
            app_global_configuration.processing_data_path / "habitat-cache",
            request_slots,
            habitat_submission_dependencies.tile_plans,
        )
    )
    application.include_router(
        create_habitat_preparation_router(
            processing_service, app_global_configuration.admin_password
        )
    )
    application.include_router(
        create_habitat_admin_router(
            vector_selection_reader,
            app_global_configuration.processing_data_path / "habitat-cache",
            app_global_configuration.admin_password,
            request_slots,
        )
    )
    application.include_router(
        create_processing_router(
            processing_service,
            preview_artifact=ArtifactPreviewService(source_files, request_slots).read,
            session_ttl_seconds=processing_session_ttl,
        )
    )

    async def catalog_items_updated(item_keys: tuple[tuple[str, str], ...]) -> None:
        """Invalidate changed map sources, enqueue copies and refresh temporal consumers.

        Args:
            item_keys: Collection and Item IDs written or retired by the scan.
        """
        if mirror is not None:
            await raster_publication.invalidate_mounted_items(item_keys)
            await vector_publication.invalidate_mounted_items(item_keys)
            await mirror.items_written(item_keys)
        await raster_statistics_service.invalidate_temporal_items(item_keys)
        await raster_publication.invalidate_temporal_items(item_keys)

    async def copies_in_use(versions: set[str]) -> bool:
        """Protect configured stores even before the first render after a restart.

        Args:
            versions: Proposed local removals from the completed inventory.

        Returns:
            Whether either renderer still references a proposed version.
        """
        return await raster_publisher.uses_local_versions(
            versions
        ) or await vector_publisher.uses_local_versions(versions)

    removal_plan = None
    if mirror is not None:
        review = CleanupReview(
            mirror, app_global_configuration.scan_paths_within_mount,
            app_global_configuration.scan_check_file, copies_in_use,
        )
        removal_plan = RemovalPlan(review.begin, review.commit)
    scan_manager = ScanManager(
        app_global_configuration.scan_mount_path,
        tuple(
            app_global_configuration.scan_mount_path / relative_path
            for relative_path in app_global_configuration.scan_paths_within_mount
        ),
        StacApiWriter(
            app_global_configuration.catalog_internal_url,
            catalog_transport,
            write_timeout_seconds=(
                app_global_configuration.scan_catalog_write_timeout_seconds
            ),
            error_detail_limit=(
                app_global_configuration.scan_catalog_error_detail_limit
            ),
        ),
        catalog_database,
        request_slots,
        app_global_configuration.scan_writer_count,
        app_global_configuration.scan_batch_size,
        item_finalizer=CompositeDatasetItemFinalizer((
            vector_assessment_finalizer,
            *((CatalogCopyFiles(mirror.mount),) if mirror is not None else ()),
        )),
        items_updated=catalog_items_updated,
        scan_completed=mirror.scan_completed if mirror is not None else None,
        removal_plan=removal_plan,
        verify_source=verify_source,
        catalog_changes=access_rules.writing,
        reconciler=MissingItemReconciler(
            app_global_configuration.scan_mount_path,
            catalog_database,
            app_global_configuration.scan_batch_size,
            review=removal_plan,
            page_size=app_global_configuration.scan_reconciliation_page_size,
            concurrency=(
                app_global_configuration.scan_reconciliation_concurrency
            ),
            spool_memory_bytes=(
                app_global_configuration.scan_reconciliation_spool_memory_bytes
            ),
        ),
        error_detail_limit=app_global_configuration.scan_error_detail_limit,
    )
    application.include_router(create_scan_router(scan_manager))
    application.include_router(
        create_jobs_proxy_router(
            jobs_client,
            data_headers=partial(
                sign_catalog_request,
                app_global_configuration.jobs_scheduler_token,
                handoff=False,
            ),
        )
    )
    if app_global_configuration.jobs_scheduler_token:
        application.include_router(
            create_jobs_catalog_router(
                app_global_configuration.jobs_scheduler_token,
                map_access.lookup,
                subject_grants,
            )
        )
        application.include_router(
            create_executor_router(
                token=app_global_configuration.jobs_scheduler_token,
                scope="jobs",
                operations=JOBS_EXECUTOR_OPERATIONS,
                worker_count=processing_limits.worker_count,
                lease_seconds=processing_limits.lease_seconds,
            )
        )
    application.include_router(
        create_system_router(
            app_global_configuration.app_version,
            app_global_configuration.as_public_dict(),
            (
                establish_browser_identity,
                partial(
                    get_processing_session_owner_hash,
                    session_ttl_seconds=processing_session_ttl,
                ),
            ),
        )
    )
    application.include_router(create_diagnostics_router(rendering_diagnostics))
    application.include_router(
        create_stac_proxy_router(
            catalog_client,
            app_global_configuration.catalog_internal_url,
            number_matched_estimate_lookup,
        )
    )
    application.include_router(
        create_wms_proxy_router(
            geoserver_wms_client,
            app_global_configuration.geoserver_internal_url,
            (raster_feature.registry, vector_feature.registry),
            get_map_request_tracker,
            render_queue,
            authorize_layers=authorize_map_layers,
            use_layers=use_map_layers,
            hidden_layer=lambda name: (
                temporary_raster_source(name) is not None
                or pinned_raster_source(name) is not None
                or uploaded_raster_source(name) is not None
                or is_temporal_raster_layer(name)
                or published_vectors.private_inputs(name).private
            ),
        )
    )
    application.include_router(
        create_composite_map_router(
            CompositeMapRenderingService(
                (raster_feature.registry, vector_feature.registry)
            ),
            geoserver_wms_client,
            app_global_configuration.geoserver_internal_url,
            get_map_request_tracker,
            render_queue,
            app_global_configuration.composite_tile_cache_bytes,
            authorize_layers=authorize_map_layers,
            use_layers=use_map_layers,
        )
    )

    static_directory = Path(__file__).parent / "static"

    @application.get(
        "/admin-eolab/maps/{slug}/edit",
        include_in_schema=False,
        dependencies=[
            Depends(create_administrator_dependency(app_global_configuration.admin_password))
        ],
    )
    def edit_published_map(slug: Slug) -> FileResponse:
        """Open the full map editor after administrator authentication.

        Args:
            slug: Fixed URL name; the editor loads its configuration through the admin API.

        Returns:
            Existing application HTML without caching the authenticated entry page.
        """
        return FileResponse(
            static_directory / "index.html", headers={"Cache-Control": "private, no-store"}
        )

    @application.get("/maps/{slug:path}", include_in_schema=False)
    def open_named_map(slug: str) -> FileResponse:
        """Serve the existing viewer for a named-map URL, including direct reloads.

        Args:
            slug: URL name validated by the browser and saved-map API, never a file path.

        Returns:
            The application HTML. Missing or invalid map names are reported by its viewer.
        """
        return FileResponse(
            static_directory / "index.html",
            headers={"Cache-Control": "no-cache", "Referrer-Policy": "same-origin"},
        )

    application.mount(
        "/",
        StaticFiles(directory=static_directory, html=True, check_dir=False),
        name="frontend",
    )

    return application


def run_local_data_worker() -> None:
    """Start the local copy worker with this deployment's optional bandwidth limit.

    Raises:
        ValueError: If storage settings are invalid.
        psycopg.Error: If the worker cannot maintain its PostgreSQL session.
    """
    settings = load_local_data_worker_settings()
    if settings is not None:
        MirrorWorker(
            MirrorStore(settings.mount, settings.root),
            settings.directories,
            settings.check_file,
            bandwidth_mib_per_sec=settings.bandwidth_mib_per_sec,
        ).run()


async def run_processing_worker() -> None:
    """Run the Processing loops and report their check-ins and container usage.

    No web application or GeoServer client is constructed.
    Install or verify the Processing schema and interrupt unfinished jobs once
    before starting any loops. Each worker receives the size of its actual
    CPU assignment for scheduling native calculations. The container must replace
    the previous worker container, not overlap it.
    Completed results remain available. Child recycling never repeats the reset.

    Raises:
        ValueError: If source and artifact configuration is unsafe.
        UnsupportedProcessingSchemaError: If the database needs an operator migration.
        asyncio.CancelledError: After orderly native-child shutdown.
    """

    settings = load_processing_worker_settings()
    mirror = (
        MirrorStore(settings.scan_mount_path, settings.local_data_path)
        if settings.local_data_path is not None else None
    )
    limits = load_processing_limits()
    worker_masks = configured_worker_cpu_masks(limits.worker_count)
    if worker_masks:
        asyncio.get_running_loop().set_default_executor(WorkerThreadPool())
    artifacts = _processing_artifacts(settings)
    artifacts.initialize()
    jobs = PostgresJobStore(limits)
    async with httpx2.AsyncClient(timeout=10) as client, AsyncExitStack() as lifecycle:
        lifecycle.push_async_callback(asyncio.to_thread, jobs.close)
        jobs.open()
        authorizer = CatalogRasterSourceAuthorizer(
            StacRasterCatalog(client, settings.catalog_internal_url),
            MountedRasterResolver(
                settings.scan_mount_path, local_data_path=settings.local_data_path
            ),
        )
        areas = VectorSamplingService(
            StacVectorCatalog(client, settings.catalog_internal_url),
            MountedVectorResolver(
                settings.scan_mount_path, local_data_path=settings.local_data_path
            ),
        )
        uploads = VectorUploadStore(settings.vector_upload_data_path, max_bytes=None)
        task = asyncio.current_task()
        for event in (signal.SIGTERM, signal.SIGINT):
            with suppress(NotImplementedError):
                asyncio.get_running_loop().add_signal_handler(event, task.cancel)
        while True:
            try:
                await asyncio.to_thread(jobs.migrate)
                await asyncio.to_thread(jobs.interrupt_unfinished_jobs_on_restart)
                break
            except ProcessingError:
                logging.getLogger(__name__).warning(
                    "Processing startup is unavailable; retrying in five seconds"
                )
                await asyncio.sleep(5)
        cleanup_lock = asyncio.Lock()
        pins = RasterPinCatalog(settings.vector_upload_data_path / ".raster-pins")
        cleanup_habitat_inputs = HabitatInputCacheCleanup(
            settings.processing_data_path / "habitat-aligned",
            limits.calculation_cache_ttl_seconds,
            lambda identifier: uploads.storage.is_available(identifier, "raster"),
            lambda identifier: jobs.available_result(identifier) is not None,
            pins.available,
        )
        habitat_input_runtime = (
            settings.habitat_earth_engine
            or settings.processing_data_path / "habitat-cache"
        )
        async with asyncio.TaskGroup() as workers:
            worker_loops = {}
            for index in range(limits.worker_count):
                mask = worker_masks[index] if worker_masks else frozenset()
                worker_limits = replace(limits, worker_cpu_count=len(mask) or 1)
                execution_native = create_native_process(worker_limits)
                lifecycle.push_async_callback(execution_native.close)
                worker = ProcessingWorker(
                    authorizer,
                    jobs,
                    artifacts,
                    worker_limits,
                    native=execution_native,
                    areas=areas,
                    uploads=uploads,
                    upload_storage=uploads.storage,
                    pins=pins,
                    cleanup_operation_files=cleanup_habitat_inputs,
                    on_source_read=mirror.record_access if mirror is not None else None,
                    tile_cache_path=settings.processing_data_path / "map-tiles.sqlite",
                    operation_settings={
                        HABITAT_INPUT_MAP_OPERATION: habitat_input_runtime,
                        HABITAT_CONDITION_OPERATION: habitat_input_runtime,
                        HABITAT_INPUT_PREPARATION_OPERATION: settings.habitat_earth_engine,
                        HABITAT_BULK_PREPARATION_OPERATION: settings.habitat_earth_engine,
                    },
                )
                with worker_cpu_scope(mask):
                    execution_native.warm()
                    loop_task = workers.create_task(
                        serve_processing(worker, PostgresJobWakeup(), cleanup_lock)
                    )
                    worker_loops[loop_task] = worker
            await report_worker_activity(jobs, worker_loops)

"""Publish, style and filter catalog vectors and browser-owned polygon uploads."""

from collections.abc import Awaitable
from dataclasses import dataclass
from typing import Annotated, TypeVar, cast
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from eolab_app.catalog.public_metadata import copy_public_catalog_metadata
from eolab_app.routes.browser_identity import get_browser_owner_hash
from eolab_app.routes.catalog_permissions import catalog_read
from eolab_app.routes.http_disconnect import HttpClientDisconnectedError, run_until_http_disconnect
from eolab_app.vector.filters import AppliedVectorFilter, CatalogVectorDisplayFilterRequest, VectorFilterCount, VectorDisplayFilterRequest

from eolab_app.routes.vector_http import PrivateVectorRoute, vector_http_exception
from eolab_app.vector.errors import VectorFeatureError
from eolab_app.vector.assessment import VectorAssessmentService
from eolab_app.vector.models import (
    AppliedVectorStyle,
    CatalogVectorCategoryRequest,
    CatalogVectorNumericClassificationRequest,
    CatalogVectorRequest,
    CatalogVectorStyleRequest,
    PublishedVector,
    VectorCategorySummary,
    VectorNumericClassificationSummary,
    VectorCategoryRequest,
    VectorLayer,
    VectorNumericClassificationRequest,
    VectorStyleRequest,
    with_calculated_fields,
)
from eolab_app.vector.publication import VectorPublicationService
from eolab_app.vector.sources import PublishedVectorRegistry
from eolab_app.vector.styling import VectorStyleService
from eolab_app.vector.uploaded_sources import UploadedVectorSourceResolver


_Result = TypeVar("_Result")


async def _read_field_until_disconnect(
    request: Request, operation: Awaitable[_Result]
) -> _Result:
    """Cancel a queued or running field read when its browser leaves.

    Args:
        request: Browser connection that owns the native read.
        operation: Field summary, classification, or graduated style using the read.

    Returns:
        The requested result once the field reader has finished.

    Raises:
        HTTPException: If the browser disconnects before the result is ready.
    """
    try:
        return await run_until_http_disconnect(request, operation)
    except HttpClientDisconnectedError as error:
        raise HTTPException(499, "Vector field request cancelled") from error


@dataclass(frozen=True)
class VectorFeature:
    """Vector rendering routes and the registry authorizing their WMS layers.

    Attributes:
        router: HTTP routes for assessment and publication.
        registry: Process-local authorization consulted by the WMS proxy.
    """

    router: APIRouter
    registry: PublishedVectorRegistry


def create_vector_feature(
    assessment_service: VectorAssessmentService,
    publication_service: VectorPublicationService,
    style_service: VectorStyleService,
    registry: PublishedVectorRegistry,
) -> VectorFeature:
    """Create vector routes around fully constructed application services.

    Args:
        assessment_service: Authoritative selected-Item reassessment workflow.
        publication_service: Serialized exact-layer publication workflow.
        style_service: Validates styles and reads field values for classification.
        registry: Process-local vector WMS authorization registry.

    Returns:
        Vector rendering router and its layer-authorization registry.
    """
    router = APIRouter(prefix="/api/vector-rendering", tags=["rendering"])

    @router.post(
        "/assessments",
        response_model=dict[str, object],
        dependencies=[catalog_read("view")],
    )
    async def assess_vector(
        request: CatalogVectorRequest, http_request: Request
    ) -> dict[str, object]:
        """Assess and update one selected catalog vector Item.

        Args:
            request: Authoritative Collection and Item identity.
            http_request: Browser connection owning the queued or running rebuild.

        Returns:
            Updated browser-safe vector Item, with curated metadata retained and
            private source records and field inventories omitted.

        Raises:
            HTTPException: If the Item or exact source layer cannot be assessed.
        """
        try:
            item = await run_until_http_disconnect(
                http_request, assessment_service.assess(request)
            )
            return cast(dict[str, object], copy_public_catalog_metadata(item))
        except HttpClientDisconnectedError as error:
            raise HTTPException(499, "Vector assessment cancelled") from error
        except VectorFeatureError as error:
            raise vector_http_exception(error) from error

    @router.post(
        "/layers", response_model=PublishedVector, dependencies=[catalog_read("view")]
    )
    async def publish_vector(
        request: CatalogVectorRequest,
    ) -> PublishedVector:
        """Publish the selected catalog vector layer through GeoServer WMS.

        Args:
            request: Authoritative Collection and Item identity.

        Returns:
            Published WMS layer identity, bounds, and fixed default style.

        Raises:
            HTTPException: If catalog, source, or GeoServer publication fails.
        """
        try:
            return await publication_service.publish(request)
        except VectorFeatureError as error:
            raise vector_http_exception(error) from error

    @router.post(
        "/styles",
        response_model=AppliedVectorStyle,
        dependencies=[catalog_read("view")],
    )
    async def style_vector(
        request: CatalogVectorStyleRequest,
        http_request: Request,
    ) -> AppliedVectorStyle:
        """Apply one validated style to a current published vector layer.

        Args:
            request: Authoritative catalog identity and complete style state.
            http_request: Connection owning any graduated-style field read.

        Returns:
            Applied per-layer style identity and normalized state.

        Raises:
            HTTPException: If the source or style is unavailable, or the client
                disconnects during a graduated-style field read.
        """
        try:
            applying = style_service.apply(request)
            if request.style.graduated is not None:
                return await _read_field_until_disconnect(http_request, applying)
            return await applying
        except VectorFeatureError as error:
            raise vector_http_exception(error) from error

    @router.post(
        "/category-summaries",
        dependencies=[catalog_read("analyze")],
        response_model=VectorCategorySummary,
    )
    async def summarize_vector_categories(
        request: CatalogVectorCategoryRequest,
        http_request: Request,
    ) -> VectorCategorySummary:
        """Summarize one current scalar field through a bounded source read.

        Args:
            request: Authoritative Catalog identity and attribute field.
            http_request: Connection owning the category read.

        Returns:
            Typed top values, observed counts, completeness, and server limits.

        Raises:
            HTTPException: If the item or field is unavailable, the scheduler
                or reader fails, or the client disconnects.
        """
        try:
            return await _read_field_until_disconnect(
                http_request, style_service.summarize_categories(request)
            )
        except VectorFeatureError as error:
            raise vector_http_exception(error) from error

    @router.post(
        "/numeric-classifications",
        dependencies=[catalog_read("analyze")],
        response_model=VectorNumericClassificationSummary,
    )
    async def classify_vector_numeric_field(
        request: CatalogVectorNumericClassificationRequest,
        http_request: Request,
    ) -> VectorNumericClassificationSummary:
        """Classify one current numeric field through a bounded source read.

        Args:
            request: Catalog identity, numeric field, method, and class count.
            http_request: Connection owning the numeric read.

        Returns:
            Open-ended numeric classes, counts, extent, completeness, and
            server-advertised class-count limits.

        Raises:
            HTTPException: If the item or numeric field is unavailable, the
                scheduler or reader fails, or the client disconnects.
        """
        try:
            return await _read_field_until_disconnect(
                http_request, style_service.classify_numeric(request)
            )
        except VectorFeatureError as error:
            raise vector_http_exception(error) from error

    @router.post(
        "/filters",
        response_model=AppliedVectorFilter,
        dependencies=[catalog_read("view")],
    )
    async def filter_vector(request: CatalogVectorDisplayFilterRequest) -> AppliedVectorFilter:
        """Authorize one per-map attribute filter.

        Args:
            request: Authoritative Catalog identity and bounded rules.

        Returns:
            Browser-safe rendering identity and validated rules.

        Raises:
            HTTPException: If validation or current source authorization fails.
        """
        try:
            return await publication_service.apply_filter(request)
        except VectorFeatureError as error:
            raise vector_http_exception(error) from error

    @router.post(
        "/filter-counts",
        response_model=VectorFilterCount,
        dependencies=[catalog_read("analyze")],
    )
    async def count_vector_filter(request: CatalogVectorDisplayFilterRequest, http_request: Request) -> VectorFilterCount:
        """Wait for capacity and count a filtered layer independently of rendering.

        Args:
            request: Authoritative Catalog identity and bounded rules.
            http_request: Connection owning cancellable count work.

        Returns:
            Exact matched/total counts or explicit unavailable counts.

        Raises:
            HTTPException: If validation fails, the browser disconnects, the
                count queue is full (429), or its waiting deadline expires (503).
        """
        try:
            return await run_until_http_disconnect(http_request, publication_service.count_filter(request))
        except VectorFeatureError as error:
            raise vector_http_exception(error) from error
        except HttpClientDisconnectedError as error:
            raise HTTPException(status_code=499, detail="The filter count request was canceled") from error

    return VectorFeature(router=router, registry=registry)


def create_uploaded_vector_router(
    sources: UploadedVectorSourceResolver,
    publication_service: VectorPublicationService,
    style_service: VectorStyleService,
) -> APIRouter:
    """Expose ordinary vector rendering operations for browser-owned uploads.

    Args:
        sources: Upload ownership and original-file lookup.
        publication_service: Shared catalog/upload publication and filter service.
        style_service: Shared catalog/upload appearance and field-reading service.

    Returns:
        Private routes addressed by upload ID, without catalog registration.
        POST requests require the same-origin X-EOLab-Uploads: 1 header.
    """
    router = APIRouter(
        prefix="/api/vector-rendering/uploads/{identifier}",
        tags=["rendering"],
        route_class=PrivateVectorRoute,
    )

    async def upload_layer(
        identifier: UUID, request: Request, response: Response
    ) -> VectorLayer:
        """Authorize this browser's upload before any native or GeoServer work.

        Args:
            identifier: Upload ID from the route path.
            request: Request carrying the private browser cookie and upload header.
            response: Response renewing that cookie.

        Returns:
            Original file and metadata for the shared rendering services.

        Raises:
            HTTPException: If the request is not same-origin or the browser disconnects.
            VectorUploadError: If the upload is unavailable or its metadata cannot
                be scheduled or read.
        """
        owner = get_browser_owner_hash(
            request, response, mutation_header="X-EOLab-Uploads"
        )
        try:
            return await run_until_http_disconnect(
                request, sources.get_layer(owner, identifier)
            )
        except HttpClientDisconnectedError as error:
            raise HTTPException(499, "The upload metadata request was canceled") from error

    Layer = Annotated[VectorLayer, Depends(upload_layer)]

    @router.post("/layers", response_model=PublishedVector)
    async def publish_upload(layer: Layer) -> PublishedVector:
        """Publish an owned polygon upload through the ordinary GeoServer renderer.

        Args:
            layer: Upload authorized by the route dependency.

        Returns:
            WMS layer name, map extent and default polygon appearance.

        Raises:
            VectorFeatureError: If GeoServer publication fails.
        """
        await sources.prepare_publication(layer)
        return await publication_service.publish_layer(layer)

    @router.post("/styles", response_model=AppliedVectorStyle)
    async def style_upload(
        layer: Layer, request: VectorStyleRequest, http_request: Request
    ) -> AppliedVectorStyle:
        """Apply the requested appearance to an owned uploaded polygon layer.

        Args:
            layer: Upload authorized by the route dependency.
            request: Complete vector style state.
            http_request: Connection owning any graduated-style field read.

        Returns:
            Applied style name and normalized appearance.

        Raises:
            VectorFeatureError: If the style or published layer is unavailable.
            HTTPException: If the client disconnects during a graduated-style read.
        """
        applying = style_service.apply_layer_style(
            with_calculated_fields(layer, request.calculated_fields), request.style
        )
        if request.style.graduated is not None:
            return await _read_field_until_disconnect(http_request, applying)
        return await applying

    @router.post("/category-summaries", response_model=VectorCategorySummary)
    async def summarize_upload_categories(
        layer: Layer, request: VectorCategoryRequest, http_request: Request
    ) -> VectorCategorySummary:
        """Read category counts from an owned upload's original attribute field.

        Args:
            layer: Upload authorized by the route dependency.
            request: Attribute field to summarize.
            http_request: Connection owning the category read.

        Returns:
            Category values and counts within the ordinary interactive read budget.

        Raises:
            VectorFeatureError: If the field or bounded native read fails.
            HTTPException: If the client disconnects before receiving the summary.
        """
        return await _read_field_until_disconnect(
            http_request,
            style_service.summarize_layer_categories(
                with_calculated_fields(layer, request.calculated_fields), request.field
            ),
        )

    @router.post("/numeric-classifications", response_model=VectorNumericClassificationSummary)
    async def classify_upload_numbers(
        layer: Layer, request: VectorNumericClassificationRequest, http_request: Request
    ) -> VectorNumericClassificationSummary:
        """Calculate numeric style classes from an owned upload's attribute field.

        Args:
            layer: Upload authorized by the route dependency.
            request: Numeric field, classification method and class count.
            http_request: Connection owning the numeric read.

        Returns:
            Class breaks and counts within the ordinary interactive read budget.

        Raises:
            VectorFeatureError: If field validation or bounded native reading fails.
            HTTPException: If the client disconnects before receiving the classification.
        """
        return await _read_field_until_disconnect(
            http_request,
            style_service.classify_layer_numeric(
                with_calculated_fields(layer, request.calculated_fields),
                request.field,
                request.method,
                request.class_count,
            ),
        )

    @router.post("/filters", response_model=AppliedVectorFilter)
    async def filter_upload(layer: Layer, request: VectorDisplayFilterRequest) -> AppliedVectorFilter:
        """Apply attribute rules to an owned upload's displayed features.

        Args:
            layer: Upload authorized by the route dependency.
            request: Complete vector filter state.

        Returns:
            Filtered rendering identity without changing the original file.

        Raises:
            VectorFeatureError: If the predicate or published layer is invalid.
        """
        return await publication_service.apply_layer_filter(
            with_calculated_fields(layer, request.calculated_fields), request.filter
        )

    @router.post("/filter-counts", response_model=VectorFilterCount)
    async def count_upload_filter(
        layer: Layer, request: VectorDisplayFilterRequest, http_request: Request
    ) -> VectorFilterCount:
        """Count an upload's matching features through the ordinary count queue.

        Args:
            layer: Upload authorized by the route dependency.
            request: Complete vector filter state.
            http_request: Browser connection owning cancellable count work.

        Returns:
            Exact matched/total counts or explicit unavailable counts.

        Raises:
            VectorFeatureError: If the predicate, native reader or queue fails.
            HTTPException: If the browser disconnects while waiting for the count.
        """
        try:
            return await run_until_http_disconnect(
                http_request,
                publication_service.count_layer_filter(
                    with_calculated_fields(layer, request.calculated_fields),
                    request.filter,
                ),
            )
        except HttpClientDisconnectedError as error:
            raise HTTPException(499, "The filter count request was canceled") from error

    return router

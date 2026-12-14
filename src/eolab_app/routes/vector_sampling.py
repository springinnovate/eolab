"""HTTP routes for original-source vector selections, attributes and measurements."""

from collections.abc import Callable
from functools import partial
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import Any

from fastapi import APIRouter, HTTPException, Request, Response
from fastapi.responses import FileResponse
from starlette.types import Receive, Scope, Send

from eolab_app.catalog.data_permissions import catalog_read_scope
from eolab_app.routes.catalog_permissions import catalog_read
from eolab_app.routes.http_disconnect import (
    HttpClientDisconnectedError,
    run_until_http_disconnect,
)
from eolab_app.routes.vector_http import (
    PrivateVectorRoute,
    read_vector_source_owners,
    vector_http_exception,
)
from eolab_app.catalog_selection import (
    FeatureMatches,
    SelectionUnavailableError,
    ArtifactVectorSelection,
    UploadedVectorFilterRequest,
    VectorSelection,
)
from eolab_app.vector.errors import VectorFeatureError
from eolab_app.vector.extent_operation import FeatureExtent
from eolab_app.vector.field_statistics import (
    VectorFieldStatistics,
    VectorLayerStatisticsRequest,
)
from eolab_app.vector.lasso import LassoSelectionRequest, LassoSelectionResult
from eolab_app.vector.feature_attributes import (
    FeatureAttributesRequest,
    FeatureAttributesResult,
)
from eolab_app.vector.filters import CatalogVectorFilterRequest
from eolab_app.vector.geopackage import LayerTooLarge
from eolab_app.vector.sampling import VectorSamplingService
from eolab_app.vector.parcel_models import (
    ParcelIdRequest,
    ParcelIdValidationResponse,
    ParcelRowsRequest,
    ParcelRowsResponse,
)
from eolab_app.source_files import SourceFileError


class VectorDownloadResponse(FileResponse):
    """Keep a private GeoPackage until its last byte is sent or the client leaves."""

    def __init__(self) -> None:
        """Reserve a request-local file for the authorized layer."""
        self.directory = TemporaryDirectory(prefix="vector-download-")
        super().__init__(
            Path(self.directory.name) / "layer.gpkg",
            media_type="application/geopackage+sqlite3",
            filename="layer.gpkg",
        )

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        """Stream the file and remove the directory even if delivery fails.

        Args:
            scope: HTTP request metadata.
            receive: ASGI request reader.
            send: ASGI response writer.

        Raises:
            OSError: The file or the client connection is no longer available.
        """
        with self.directory:
            await super().__call__(scope, receive, send)


def create_vector_sampling_router(
    service: VectorSamplingService,
    read_artifact_owner: Callable[[Request, Response], str] | None = None,
) -> APIRouter:
    """Create selection routes that cancel source reads when the client disconnects.

    Args:
        service: Authorizes vector sources and reads their original features.
        read_artifact_owner: Composition-supplied Processing session authority.

    Returns:
        Router accepting original source identity and typed filters.
    """
    router = APIRouter(
        prefix="/api/vector-sampling",
        tags=["sampling"],
        route_class=PrivateVectorRoute,
    )
    read_source_owner = partial(
        read_vector_source_owners, read_artifact_owner=read_artifact_owner
    )

    @router.post(
        "/download",
        response_class=FileResponse,
        dependencies=[catalog_read("downloads")],
    )
    async def download_vector_layer(
        payload: VectorSelection, request: Request
    ) -> FileResponse:
        """Send every original feature and field of one authorized layer.

        Args:
            payload: Catalog, upload or run-result identity with an empty filter.
            request: Browser credentials and disconnect observer.

        Returns:
            A single-layer GeoPackage with any renewed ownership cookies.

        Raises:
            HTTPException: Invalid scope, expired source, excess size or disconnect.
            VectorFeatureError: Safe source or worker failure translated by the route.
        """
        if (
            payload.filter.rules
            or payload.filter.needs_spatial_read
            or payload.calculated_fields
        ):
            raise HTTPException(
                422, "Download the original layer without filters or calculated fields."
            )
        response = VectorDownloadResponse()
        try:
            owner = read_source_owner(payload, request, response)
            await run_until_http_disconnect(
                request, service.prepare_download(payload, owner, Path(response.path))
            )
            return response
        except BaseException as error:
            response.directory.cleanup()
            if isinstance(error, LayerTooLarge):
                raise HTTPException(
                    413, "This vector layer exceeds the 1 GB download limit."
                ) from error
            if isinstance(error, HttpClientDisconnectedError):
                raise HTTPException(499, "Download canceled.") from error
            if isinstance(error, SelectionUnavailableError):
                raise HTTPException(409, error.detail) from error
            raise

    @router.post(
        "/parcels/validate-id",
        response_model=ParcelIdValidationResponse,
        dependencies=[catalog_read("analyze")],
    )
    async def validate_parcel_ids(
        payload: ParcelIdRequest, request: Request
    ) -> ParcelIdValidationResponse:
        """Validate one original parcel ID field across an entire Catalog layer.

        Args:
            payload: Catalog identity and one original field; filters are not accepted.
            request: HTTP disconnect observer for the supervised native read.

        Returns:
            Complete-layer validation and the authoritative source descriptor.

        Raises:
            HTTPException: The client disconnected or the source/read is unavailable.
            VectorFeatureError: Safe source, validation or Jobs error translated by the route.
        """
        try:
            return await run_until_http_disconnect(
                request, service.validate_parcel_ids(payload)
            )
        except HttpClientDisconnectedError as error:
            raise HTTPException(499, "Parcel ID validation cancelled") from error
        except SelectionUnavailableError as error:
            raise HTTPException(409, error.detail) from error

    @router.post(
        "/parcels/rows",
        response_model=ParcelRowsResponse,
        dependencies=[catalog_read("analyze")],
    )
    async def parcel_rows(
        payload: ParcelRowsRequest, request: Request, response: Response
    ) -> ParcelRowsResponse:
        """Return original parcel IDs and display attributes after exact filtering.

        Args:
            payload: Catalog source, ordinary filter, original fields and page bounds.
            request: HTTP disconnect observer for the supervised native read.
            response: Renews private ownership cookies when the filter uses private sources.

        Returns:
            One complete page, including empty success, with source and next offset.

        Raises:
            HTTPException: The client disconnected or the source/read is unavailable.
            VectorFeatureError: Safe source, field or Jobs error translated by the route.
        """
        try:
            read = (service.read_parcel_rows(payload, read_source_owner(payload, request, response))
                    if payload.filter.needs_spatial_read else service.read_parcel_rows(payload))
            return await run_until_http_disconnect(request, read)
        except HttpClientDisconnectedError as error:
            raise HTTPException(499, "Parcel reading cancelled") from error
        except SelectionUnavailableError as error:
            raise HTTPException(409, error.detail) from error

    @router.post(
        "/layer-statistics",
        response_model=tuple[VectorFieldStatistics, ...],
        dependencies=[catalog_read("analyze")],
    )
    async def layer_statistics(
        payload: VectorLayerStatisticsRequest, request: Request, response: Response
    ) -> tuple[VectorFieldStatistics, ...]:
        """Return exact whole-layer benchmarks for the requested numeric fields.

        Args:
            payload: Original source identity and the fields shown in the plot.
            request: Incoming request used for source ownership and cancellation.
            response: Renews private ownership cookies when needed.

        Returns:
            Mean, minimum, maximum and numeric count per requested field.

        Raises:
            HTTPException: If the source is unavailable or the client disconnects.
        """
        owner = read_source_owner(payload.source, request, response)
        try:
            return await run_until_http_disconnect(
                request, service.layer_statistics(payload, owner)
            )
        except HttpClientDisconnectedError as error:
            raise HTTPException(499, "Reading layer statistics was cancelled.") from error
        except SelectionUnavailableError as error:
            raise HTTPException(409, error.detail) from error

    @router.api_route("/spatial-read", methods=["GET", "PUT"], include_in_schema=False)
    async def spatial_read(request: Request, stage: str | None = None) -> Response:
        """Exchange original sources, IDs or staged Lasso output with the authorized job.

        Args:
            request: Bearer-authenticated worker GET for inputs or PUT for results.
            stage: Lasso delivery step. Ordinary comparisons return their matches directly.

        Returns:
            Held inputs, or acknowledgment of an accepted delivery.

        Raises:
            HTTPException: The credential expired or the Lasso delivery is invalid.
        """
        from fastapi.responses import JSONResponse

        scheme, _, token = request.headers.get("Authorization", "").partition(" ")
        read = service.spatial_reads.get(token) if scheme.lower() == "bearer" else None
        if read is None:
            raise HTTPException(404, "This polygon filter is unavailable.")
        if read.lasso is not None:
            try:
                if request.method == "GET":
                    read.lasso.receive("intersection")
                else:
                    read.lasso.receive(stage, await request.body())
                    return Response(status_code=204)
            except ValueError as error:
                raise HTTPException(
                    409, "This Lasso result could not be accepted."
                ) from error
        if request.method == "GET":
            return JSONResponse(read.inputs)
        read.result = FeatureMatches.model_validate_json(await request.body())
        return Response(status_code=204)

    @router.post("/areas", dependencies=[catalog_read("analyze")])
    async def select_area(
        payload: (
            CatalogVectorFilterRequest
            | UploadedVectorFilterRequest
            | ArtifactVectorSelection
        ),
        request: Request,
        response: Response,
    ) -> dict[str, Any]:
        """Count filtered features and return their reusable selection descriptor.

        Args:
            payload: Original vector source source and complete filter snapshot.
            request: HTTP disconnect observer.
            response: Renews the browser cookie for the selected private layer.

        Returns:
            Feature counts and a descriptor containing the
            source identity and feature filter, without file paths or credentials.

        Raises:
            HTTPException: For cancellation, invalid source, or bounded-read failure.
        """
        source_owner = read_source_owner(payload, request, response)
        try:
            return await run_until_http_disconnect(
                request, service.select(payload, source_owner)
            )
        except HttpClientDisconnectedError as error:
            raise HTTPException(499, "Selection canceled") from error
        except VectorFeatureError as error:
            raise vector_http_exception(error) from error
        except SelectionUnavailableError as error:
            raise HTTPException(409, error.detail) from error
        except SourceFileError as error:
            raise HTTPException(error.status, str(error)) from error

    @router.post(
        "/extent", response_model=FeatureExtent, dependencies=[catalog_read("analyze")]
    )
    async def extent(
        payload: (
            CatalogVectorFilterRequest
            | UploadedVectorFilterRequest
            | ArtifactVectorSelection
        ),
        request: Request,
        response: Response,
    ) -> dict[str, Any]:
        """Return matching original-source bounds without changing an analysis area.

        Args:
            payload: Original vector source identity and complete accepted filter.
            request: HTTP disconnect observer and private source ownership.
            response: Renews the browser cookie for the selected private layer.

        Returns:
            Exact matching count and WGS84 bounds; null bounds when none exist.

        Raises:
            HTTPException: For cancellation, invalid source or bounded-read failure.
        """
        source_owner = read_source_owner(payload, request, response)
        try:
            return await run_until_http_disconnect(
                request, service.extent(payload, source_owner)
            )
        except HttpClientDisconnectedError as error:
            raise HTTPException(499, "Vector zoom cancelled") from error
        except VectorFeatureError as error:
            raise vector_http_exception(error) from error
        except SelectionUnavailableError as error:
            raise HTTPException(409, error.detail) from error
        except SourceFileError as error:
            raise HTTPException(error.status, str(error)) from error

    @router.post(
        "/lasso",
        response_model=LassoSelectionResult,
        dependencies=[catalog_read("analyze")],
    )
    async def lasso(
        payload: LassoSelectionRequest, request: Request, response: Response
    ) -> LassoSelectionResult:
        """Select original features intersecting the drawn polygon, without WMS.

        Args:
            payload: Path-free filtered target and validated WGS84 lasso.
            request: Browser ownership and disconnect observer.
            response: Renews the selected private source's browser cookie.

        Returns:
            Exact matching IDs, count and scalar rows, plus optional whole-feature highlights.

        Raises:
            HTTPException: For invalid ownership, unavailable sources or failed reads.
        """
        source_owner = read_source_owner(payload.selection, request, response)
        try:
            return await run_until_http_disconnect(
                request, service.lasso(payload.selection, payload.polygon, source_owner)
            )
        except HttpClientDisconnectedError as error:
            raise HTTPException(499, "Lasso selection cancelled") from error
        except VectorFeatureError as error:
            raise vector_http_exception(error) from error
        except SelectionUnavailableError as error:
            raise HTTPException(409, error.detail) from error
        except SourceFileError as error:
            raise HTTPException(error.status, str(error)) from error

    @router.post(
        "/features",
        response_model=FeatureAttributesResult,
        dependencies=[catalog_read("analyze")],
    )
    async def feature_attributes(
        payload: FeatureAttributesRequest, request: Request, response: Response
    ) -> FeatureAttributesResult:
        """Read identified feature attributes independently of map display geometry.

        Args:
            payload: Path-free filtered source and unique native feature IDs.
            request: Browser ownership and HTTP disconnect observer.
            response: Renews credentials for private sources used by the selection.

        Returns:
            Complete ordered scalar rows with the original source descriptor.

        Raises:
            HTTPException: If access is invalid, the source or bounded read is
                unavailable, or the browser disconnects before completion.
        """
        source_owner = read_source_owner(payload.selection, request, response)
        try:
            return await run_until_http_disconnect(
                request, service.read_feature_attributes(payload, source_owner)
            )
        except HttpClientDisconnectedError as error:
            raise HTTPException(499, "Feature attribute reading cancelled") from error
        except SelectionUnavailableError as error:
            raise HTTPException(409, error.detail) from error

    @router.post("/outline")
    async def outline(
        payload: VectorSelection, request: Request, response: Response
    ) -> dict[str, Any]:
        """Draw the selected polygons, comparing original features for spatial filters.

        Args:
            payload: Immutable catalog or upload selection descriptor.
            request: HTTP disconnect observer.
            response: Renews the browser cookie for the selected private layer.

        Returns:
            Display-only approximate polygon outline.

        Raises:
            HTTPException: For cancellation, unavailable source or display capacity.
        """
        source_owner = read_source_owner(payload, request, response)
        try:
            # Spatial filters first calculate membership. The outline worker
            # separately requires view permission to draw the selected polygons.
            with catalog_read_scope(
                "analyze" if payload.filter.needs_spatial_read else "view"
            ):
                return await run_until_http_disconnect(
                    request, service.outline(payload, source_owner)
                )
        except HttpClientDisconnectedError as error:
            raise HTTPException(499, "Outline canceled") from error
        except VectorFeatureError as error:
            raise vector_http_exception(error) from error
        except SelectionUnavailableError as error:
            raise HTTPException(409, error.detail) from error
        except SourceFileError as error:
            raise HTTPException(error.status, str(error)) from error

    return router

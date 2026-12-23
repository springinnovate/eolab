"""HTTP routes for publishing raster sources as WMS layers."""

from dataclasses import dataclass
from collections.abc import Callable
from functools import partial

from fastapi import APIRouter, BackgroundTasks, HTTPException, Request, Response

from eolab_app.raster.errors import RasterFeatureError
from eolab_app.raster.models import (
    CatalogRasterRequest,
    PublishedRaster,
)
from eolab_app.raster.publication import RasterPublicationService
from eolab_app.raster.sources import PublishedRasterRegistry
from eolab_app.routes.raster_http import raster_http_exception
from eolab_app.routes.http_disconnect import (
    HttpClientDisconnectedError,
    run_until_http_disconnect,
)
from eolab_app.raster.source_models import (
    RasterSourceRequest,
    RunArtifactReference,
    PinnedRasterReference,
    UploadedRasterReference,
)
from eolab_app.source_files import SourceFileError
from eolab_app.routes.browser_identity import get_browser_owner_hash
from eolab_app.routes.catalog_permissions import catalog_read

@dataclass(frozen=True)
class RasterFeature:
    """Raster publication routes and the registry authorizing their WMS layers.

    Attributes:
        router: Raster publication route; raster-analysis routes are separate.
        registry: Process-local authorization consulted by the WMS proxy.
    """

    router: APIRouter
    registry: PublishedRasterRegistry


def create_raster_feature(
    publication_service: RasterPublicationService,
    registry: PublishedRasterRegistry,
    session_owner: Callable[[Request, Response], str] | None = None,
    *,
    on_nas_publication: Callable[[str, str], None] | None = None,
) -> RasterFeature:
    """Create the raster router around fully constructed services.

    Args:
        publication_service: Serialized publication workflow.
        registry: Process-local layer authorization shared with WMS.
        session_owner: Composition-supplied current-session authority for run outputs.
        on_nas_publication: Optional work to run with the mounted item ID and version
            after sending a successful layer response.

    Returns:
        Raster publication router and its layer-authorization registry.
    """
    router = APIRouter(
        prefix="/api/rendering", tags=["rendering"], dependencies=[catalog_read("view")]
    )

    @router.post(
        "/layers",
        response_model=PublishedRaster,
    )
    async def publish_raster(
        request: CatalogRasterRequest | RasterSourceRequest,
        http_request: Request,
        response: Response,
        background_tasks: BackgroundTasks,
    ) -> PublishedRaster:
        """Publish an authorized raster source while its HTTP client remains connected.

        Args:
            request: Catalog raster, browser upload, run file or temporal observation.
            http_request: HTTP session and connection cancellation context.
            response: Private response headers for temporary publications.
            background_tasks: Run optional publication notifications after the response.

        Returns:
            Published WMS layer identity and raster bounds.

        Raises:
            HTTPException: If source authorization, publication or cancellation fails.
        """
        try:
            owner = None
            upload_owner = None
            if isinstance(request, RasterSourceRequest) and isinstance(
                request.source, (RunArtifactReference, PinnedRasterReference)
            ):
                if session_owner is None:
                    raise SourceFileError(
                        "Temporary raster publication is unavailable.", 503
                    )
                owner = session_owner(http_request, response)
            if isinstance(request, RasterSourceRequest) and isinstance(
                request.source, UploadedRasterReference
            ):
                upload_owner = get_browser_owner_hash(
                    http_request, response, mutation_header="X-EOLab-Uploads"
                )
                response.headers["Cache-Control"] = "private, no-store"
            if upload_owner is not None:
                operation = publication_service.publish(request, owner, upload_owner)
            elif owner is not None:
                operation = publication_service.publish(request, owner)
            elif on_nas_publication is not None:
                operation = publication_service.publish(
                    request,
                    on_nas_publication=partial(
                        background_tasks.add_task, on_nas_publication
                    ),
                )
            else:
                operation = publication_service.publish(request)
            return await run_until_http_disconnect(http_request, operation)
        except HttpClientDisconnectedError as error:
            raise HTTPException(
                499, "The raster publication request was canceled"
            ) from error
        except RasterFeatureError as error:
            raise raster_http_exception(error) from error
        except SourceFileError as error:
            raise HTTPException(
                error.status, str(error), headers={"Cache-Control": "private, no-store"}
            ) from error

    return RasterFeature(router=router, registry=registry)

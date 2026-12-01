"""Accept private polygon files using the browser identity shared with annotations."""

import asyncio
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from typing import Annotated, Literal
from uuid import UUID

from fastapi import APIRouter, Depends, FastAPI, HTTPException, Query, Request, Response

from eolab_app.routes.http_disconnect import (
    HttpClientDisconnectedError,
    run_until_http_disconnect,
)
from eolab_app.routes.uploads import upload_browser
from eolab_app.routes.vector_http import PrivateVectorRoute
from eolab_app.vector.sources import resolve_uploaded_vector
from eolab_app.vector_uploads import VectorUpload, VectorUploadError, VectorUploadStore
from eolab_app.vector_field_values import VectorFieldValuePage, VectorFieldValueQuery
from eolab_jobs.scheduling import RequestSlots


def create_vector_uploads_router(
    store: VectorUploadStore, slots: RequestSlots
) -> APIRouter:
    """Expose private upload access and clean interrupted writes at startup.

    POST accepts raw GeoPackage or GeoJSON and a display name query parameter. Both
    mutations require X-EOLab-Uploads: 1. The browser cookie is the access credential;
    it is never returned in metadata. There is no public catalog registration.

    Args:
        store: Sole writer for this application's persistent upload directory.
        slots: Interactive worker capacity for inspecting fully received uploads.

    Returns:
        Router independent of rendering, analysis and Processing services.
    """

    @asynccontextmanager
    async def lifespan(_: FastAPI) -> AsyncIterator[None]:
        """Clean abandoned staging directories before accepting uploads.

        Args:
            _: Application supplied by FastAPI.

        Yields:
            Control while upload routes serve requests.

        Raises:
            OSError: If the configured upload volume cannot be initialized.
        """
        await asyncio.to_thread(store.initialize)
        yield

    router = APIRouter(
        prefix="/api/vector-uploads",
        tags=["vector uploads"],
        route_class=PrivateVectorRoute,
        lifespan=lifespan,
    )
    Browser = Annotated[str, Depends(upload_browser)]

    @router.get("", response_model=list[VectorUpload])
    def list_uploads(browser: Browser) -> list[VectorUpload]:
        """List uploads belonging to the requesting browser.

        Args:
            browser: Identity from the validated private cookie.

        Returns:
            Only this browser's published upload records.

        Raises:
            VectorUploadError: If upload metadata cannot be read.
        """
        return store.list_uploads(browser)

    @router.get("/{identifier}", response_model=VectorUpload)
    def describe_upload(identifier: UUID, browser: Browser) -> VectorUpload:
        """Return one accessible upload's layer, CRS and attribute schema.

        Args:
            identifier: Upload ID returned by upload/list.
            browser: Identity from the validated private cookie.

        Returns:
            Admission metadata without the server-only source grant or credentials.

        Raises:
            VectorUploadError: If the upload is unavailable to this browser or
                its storage cannot be read.
        """
        metadata, _source = resolve_uploaded_vector(store, browser, identifier)
        return metadata

    @router.post(
        "",
        status_code=201,
        response_model=VectorUpload,
        openapi_extra={
            "requestBody": {
                "required": True,
                "content": {
                    "application/geopackage+sqlite3": {
                        "schema": {"type": "string", "format": "binary"}
                    },
                    "application/geo+json": {
                        "schema": {"type": "string", "format": "binary"}
                    },
                    "application/json": {
                        "schema": {"type": "string", "format": "binary"}
                    },
                },
            }
        },
    )
    async def upload(
        request: Request,
        browser: Browser,
        name: Annotated[str, Query(min_length=1, max_length=200, pattern=r"\S")],
    ) -> VectorUpload:
        """Store streamed GeoPackage or GeoJSON as an immutable polygon GeoPackage.

        Args:
            request: Raw file body. GeoJSON uses application/geo+json or
                application/json; no multipart envelope is used.
            browser: Identity from the validated private cookie.
            name: User-facing label, never interpreted as a filesystem path.

        Returns:
            Metadata and the opaque identifier for reopening this upload.

        Raises:
            VectorUploadError: If admission or storage fails.
            HTTPException: If the browser leaves while a staged upload is being admitted.
        """
        media_type = (
            request.headers.get("content-type", "").split(";", 1)[0].strip().lower()
        )
        source_format: Literal["geojson", "geopackage"] = (
            "geojson"
            if media_type in {"application/geo+json", "application/json"}
            else "geopackage"
        )
        async with store.stage(browser, request.stream()) as pending:
            try:
                return await run_until_http_disconnect(
                    request,
                    store.inspect_and_publish(
                        pending, name, slots, source_format=source_format
                    ),
                )
            except HttpClientDisconnectedError as error:
                raise HTTPException(499, "The polygon upload was canceled.") from error

    @router.get("/{identifier}/field-values", response_model=VectorFieldValuePage)
    def field_values(
        identifier: UUID,
        browser: Browser,
        response: Response,
        query: Annotated[VectorFieldValueQuery, Query()],
    ) -> VectorFieldValuePage:
        """Search this browser's prepared string values without opening the source.

        Args:
            identifier: Opaque owned upload ID.
            browser: Identity supplied by the private cookie boundary.
            response: Response receiving private no-store headers.
            query: Field, search text and bounded page.

        Returns:
            Original strings and the next offset, when more values match.

        Raises:
            VectorUploadError: If the upload or prepared field values are unavailable.
        """
        response.headers["Cache-Control"] = "private, no-store"
        return store.get_field_values(browser, identifier, query)

    @router.delete("/{identifier}", status_code=204)
    def delete_upload(identifier: UUID, browser: Browser) -> None:
        """Delete this browser's upload and its stored file.

        Args:
            identifier: Upload identifier returned by upload/list.
            browser: Identity from the validated private cookie.

        Raises:
            VectorUploadError: If the upload is unavailable or deletion fails.
        """
        store.delete(browser, identifier)

    return router

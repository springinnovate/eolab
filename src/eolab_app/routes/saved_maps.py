"""Publish and edit named maps without coupling storage to catalog or rendering."""

import asyncio
from collections.abc import AsyncIterator, Awaitable, Callable
from contextlib import asynccontextmanager, suppress
import logging
import re
from typing import Annotated, Any
from urllib.parse import urlsplit
from uuid import UUID

from fastapi import APIRouter, Depends, Header, HTTPException, Query, Request, Response
from fastapi.exceptions import RequestValidationError
from fastapi.routing import APIRoute
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer
from starlette.responses import JSONResponse

from eolab_app.routes.browser_identity import existing_processing_owner
from eolab_app.source_files import SourceFileError
from eolab_app.saved_maps.sharing_grants import ReviewedMapSharing
from eolab_app.map_layer_documents import MapDrawingLayer
from eolab_app.saved_maps.models import (
    CreateSavedMap,
    INVALID_MAP_EDIT_LINK,
    LayerLink,
    MapAdminRevision,
    MapAnnotationLayer,
    MapUploadLayer,
    MapPinnedLayer,
    MapVectorArtifactLayer,
    MAX_REQUEST_BYTES,
    PublishedMapSummary,
    PublishedSavedMap,
    SavedMap,
    SavedMapEditToken,
    SavedMapError,
    SharedLayerDefinition,
    Slug,
    SavedMapView,
)
from eolab_app.saved_maps.store import SavedMapStore
from eolab_app.routes.admin_auth import create_administrator_dependency
from eolab_app.saved_maps.sharing import (
    MapPasswordReset,
    MapPublicationRequest,
    MapRevisionRequest,
    PublicationReview,
    validate_new_map_password,
)
from eolab_app.routes.catalog_session import map_session_cookie_name
from eolab_app.routes.shared_map_access import (
    SharedMapAccess,
    MapPassword,
)


def require_map_edit_token(
    credentials: Annotated[
        HTTPAuthorizationCredentials | None, Depends(HTTPBearer(auto_error=False))
    ],
) -> str:
    """Read the private map edit credential from the Authorization header.

    Args:
        credentials: Bearer credentials supplied by the private editor.

    Returns:
        The well-formed token to check against this map in storage.

    Raises:
        SavedMapError: If the token is absent or malformed.
    """
    if credentials is None or not re.fullmatch(
        r"[0-9a-f]{64}", credentials.credentials
    ):
        raise SavedMapError(403, INVALID_MAP_EDIT_LINK)
    return credentials.credentials


def require_same_site_map_write(request: Request, message: str) -> None:
    """Reject a saved-map write initiated by a different site.

    Args:
        request: Incoming publication or private edit request.
        message: User-facing instruction if the request is cross-site.

    Raises:
        HTTPException: If the request came from another site.
    """
    origin = request.headers.get("origin")
    if request.headers.get("sec-fetch-site") == "cross-site" or (
        origin and urlsplit(origin).netloc != request.url.netloc
    ):
        raise HTTPException(403, message)


def validate_site_local_layers(payload: CreateSavedMap, request: Request) -> None:
    """Keep site-local layer references tied to the site that owns them.

    Args:
        payload: Map document to publish or save.
        request: HTTP request identifying the site.

    Raises:
        HTTPException: If a local layer reference belongs to another site.
    """
    if any(
        isinstance(
            layer,
            (
                MapAnnotationLayer,
                MapDrawingLayer,
                MapUploadLayer,
                MapPinnedLayer,
                MapVectorArtifactLayer,
            ),
        )
        for layer in payload.view.layers
    ) and (urlsplit(payload.view.viewer.origin).netloc != request.url.netloc):
        raise HTTPException(
            422,
            "Drawings, pinned layers, shared layers, uploads and run results must belong to this EOLab site.",
        )


class SavedMapRoute(APIRoute):
    """Bound uploads before JSON parsing and return safe storage errors."""

    def get_route_handler(self) -> Callable[[Request], Awaitable[Response]]:
        """Wrap FastAPI validation with a body limit and no-cache responses.

        Returns:
            Handler for a saved-map endpoint.
        """
        handler = super().get_route_handler()

        async def bounded(request: Request) -> Response:
            """Reject oversized uploads and translate saved-map storage failures.

            Args:
                request: Incoming HTTP request.

            Returns:
                Endpoint response or safe JSON error.

            Raises:
                HTTPException: If the upload is larger than the request limit.
            """
            if request.method in {"POST", "PUT"}:
                body = bytearray()
                async for chunk in request.stream():
                    if len(body) + len(chunk) > MAX_REQUEST_BYTES:
                        raise HTTPException(
                            413, "Saved-map requests must fit within 516 KiB."
                        )
                    body.extend(chunk)
                delivered = False
                original_receive = request.receive

                async def receive() -> dict[str, Any]:
                    """Replay the size-checked body once, then forward disconnect events.

                    Returns:
                        ASGI request or disconnect message.
                    """
                    nonlocal delivered
                    if not delivered:
                        delivered = True
                        return {
                            "type": "http.request",
                            "body": bytes(body),
                            "more_body": False,
                        }
                    return await original_receive()

                request = Request(request.scope, receive)
            try:
                response = await handler(request)
            except RequestValidationError as error:
                # Pydantic's input may contain the entire map and its map password.
                issues = [
                    {key: issue[key] for key in ("type", "loc", "msg")}
                    for issue in error.errors()
                ]
                response = JSONResponse({"detail": issues}, status_code=422)
            except HTTPException as error:
                response = JSONResponse(
                    {"detail": error.detail}, error.status_code, headers=error.headers
                )
            except SavedMapError as error:
                response = JSONResponse(
                    {"detail": str(error)}, status_code=error.status
                )
            except (RecursionError, UnicodeError):
                response = JSONResponse(
                    {
                        "detail": "Map JSON is too deeply nested or contains invalid text."
                    },
                    status_code=422,
                )
            response.headers["Cache-Control"] = "no-store"
            response.headers["X-Content-Type-Options"] = "nosniff"
            return response

        return bounded


def write_reviewed_map(
    store: SavedMapStore,
    access: SharedMapAccess,
    request: Request,
    payload: MapPublicationRequest | MapRevisionRequest,
    sharing: ReviewedMapSharing,
    slug: str | None = None,
    edit_token: str | None = None,
) -> SavedMap:
    """Promote selected pins for exactly one reviewed creation or revision.

    Args:
        store: Transactional saved-map store.
        access: Site authority that reviewed the original datasets.
        request: Same-origin request with the creator's private session.
        payload: Confirmed layers in map order.
        sharing: Server-prepared map grants and password settings.
        slug: Existing URL name for an edit.
        edit_token: Validated publisher edit key, omitted for admin edits.

    Returns:
        Stored map with permanent pin IDs and, on creation, its private edit key.

    Raises:
        SavedMapError: If a selected pin expires, storage fails or the write conflicts.
    """
    def persist(document: MapPublicationRequest | MapRevisionRequest) -> SavedMap:
        """Write the document using the appropriate create or revision transaction.

        Args:
            document: Complete document with only published pins.

        Returns:
            Newly stored revision.

        Raises:
            SavedMapError: If the map write fails.
        """
        if isinstance(document, MapRevisionRequest) and slug is not None:
            return store.update_saved_map(slug, document, edit_token=edit_token, sharing=sharing)
        return store.create_saved_map(document, sharing=sharing)

    ids = [layer.pinId for layer in payload.view.layers if isinstance(layer, MapPinnedLayer)]
    if not ids:
        return persist(payload)
    if access.pins is None:
        raise SavedMapError(503, "Pinned layers are unavailable.")
    try:
        with access.pins.sharing(ids, existing_processing_owner(request)) as copies:
            layers = [
                layer.model_copy(update={"pinId": copies[layer.pinId]})
                if isinstance(layer, MapPinnedLayer) else layer
                for layer in payload.view.layers
            ]
            view = payload.view.model_copy(update={"layers": layers})
            return persist(payload.model_copy(update={"view": view}))
    except SourceFileError as error:
        raise SavedMapError(error.status, str(error)) from error
    except OSError as error:
        raise SavedMapError(503, "Could not store pinned layers. Try again shortly.") from error


def create_saved_maps_router(
    store: SavedMapStore, map_access: SharedMapAccess | None = None
) -> APIRouter:
    """Register named-map endpoints and retry schema setup without blocking other APIs.

    Args:
        store: PostgreSQL persistence owned by saved maps.
        map_access: Site-owned catalog eligibility and map-scoped permission decisions.

    Returns:
        Router with independently initialized storage.
    """

    @asynccontextmanager
    async def lifespan(_: Any) -> AsyncIterator[None]:
        """Keep storage initialization alive until it succeeds or the app stops.

        Args:
            _: Application supplied by FastAPI.

        Yields:
            Control while the router serves requests.
        """

        async def initialize_storage() -> None:
            """Retry schema setup after database outages.

            Returns:
                When storage is ready; cancellation stops retries at shutdown.
            """
            while True:
                try:
                    await asyncio.to_thread(store.initialize_schema)
                    return
                except SavedMapError:
                    logging.getLogger(__name__).warning(
                        "Saved-map storage unavailable; retrying in 10 seconds"
                    )
                    await asyncio.sleep(10)

        task = asyncio.create_task(initialize_storage())
        try:
            yield
        finally:
            task.cancel()
            with suppress(asyncio.CancelledError):
                await task

    router = APIRouter(
        prefix="/api/saved-maps",
        tags=["saved maps"],
        route_class=SavedMapRoute,
        lifespan=lifespan,
        responses={
            503: {
                "description": "Saved-map storage is unavailable or site capacity is full."
            }
        },
    )

    @router.post("/layers")
    async def create_layer_link(
        definition: SharedLayerDefinition,
        request: Request,
        x_eolab_saved_maps: Annotated[str, Header(pattern="^1$")],
    ) -> LayerLink:
        """Share one layer's settings without changing a named map or granting access.

        Args:
            definition: One layer with a portable source and presentation.
            request: Same-site sender and their current catalog session.
            x_eolab_saved_maps: Required marker for a same-origin write.

        Returns:
            The existing ID if the site still retains these settings, otherwise a
            new ID. At capacity, creating a new link expires the oldest one.

        Raises:
            HTTPException: For a cross-site write.
            SavedMapError: If the source cannot be shared or the link cannot be stored.
        """
        require_same_site_map_write(request, "Create layer links from this site.")
        if map_access is None:
            raise SavedMapError(503, "Layer sharing is unavailable.")
        await map_access.require_layer_link_access(definition, request, creating=True)
        return LayerLink(id=await asyncio.to_thread(store.save_layer_link, definition))

    @router.get("/layers/{link_id:uuid}", response_model_exclude_unset=True)
    async def get_linked_layer(
        link_id: UUID, request: Request
    ) -> SharedLayerDefinition:
        """Return the single layer this recipient may add to their own map.

        Args:
            link_id: Opaque identifier from the shared URL.
            request: Recipient's browser request with their own catalog session.

        Returns:
            Current source reference and the sender's captured presentation.

        Raises:
            SavedMapError: If the link has expired, is unknown or cannot be accessed.
        """
        if map_access is None:
            raise SavedMapError(503, "Layer sharing is unavailable.")
        definition = await asyncio.to_thread(store.get_linked_layer, link_id)
        await map_access.require_layer_link_access(definition, request, creating=False)
        return definition

    @router.post("/review")
    async def review_publication(
        view: SavedMapView,
        request: Request,
        x_eolab_saved_maps: Annotated[str, Header(pattern="^1$")],
    ) -> PublicationReview:
        """List every included dataset, license and permitted use before publication.

        Args:
            view: Map captured by the creator.
            request: Creator's same-site browser request.
            x_eolab_saved_maps: Required request marker for same-origin writes.

        Returns:
            The current disclosures and any layers blocking publication.

        Raises:
            SavedMapError: If current layer permissions cannot be reviewed.
        """
        require_same_site_map_write(request, "Review map sharing on this site.")
        if map_access is None:
            raise SavedMapError(503, "Map sharing review is unavailable.")
        review, _ = await map_access.review(view, request)
        return review

    @router.post("/{slug}/unlock", status_code=204)
    def unlock_shared_map(
        slug: Slug,
        body: MapPassword,
        request: Request,
        x_eolab_saved_maps: Annotated[str, Header(pattern="^1$")],
    ) -> Response:
        """Unlock only this map for the viewer's current browser session.

        Args:
            slug: Published map's URL name.
            body: Submitted map password.
            request: Viewer's same-site browser request.
            x_eolab_saved_maps: Required request marker for same-origin writes.

        Returns:
            Empty acknowledgement with a secure session cookie.

        Raises:
            SavedMapError: If the map, password or attempt limit prevents unlocking.
        """
        require_same_site_map_write(request, "Enter the map password on this site.")
        token = store.unlock_shared_map(
            slug,
            body.password.get_secret_value(),
            request.client.host if request.client else "unknown",
        )
        response = Response(status_code=204)
        response.set_cookie(
            map_session_cookie_name(slug),
            token,
            secure=True,
            httponly=True,
            samesite="strict",
            path="/",
        )
        return response

    @router.post(
        "",
        status_code=201,
        response_model=PublishedSavedMap,
        response_model_exclude_unset=True,
        responses={
            403: {"description": "Browser request came from another origin."},
            409: {"description": "The map link name is already in use."},
            413: {"description": "The request exceeds 516 KiB."},
        },
    )
    async def create_saved_map(
        payload: MapPublicationRequest,
        request: Request,
        response: Response,
        x_eolab_saved_maps: Annotated[str, Header(pattern="^1$")],
    ) -> PublishedSavedMap:
        """Publish a named map with any required map password and layer permissions.

        Args:
            payload: Title, unique URL name and existing saved-map JSON.
            request: Request used to reject browser cross-origin writes.
            response: Response carrying the created record's API location.
            x_eolab_saved_maps: Must be 1; a browser preflight safeguard, not a credential.

        Returns:
            Created map and its private edit token. Reusing a URL name never
            overwrites its contents or returns the existing token.

        Raises:
            HTTPException: If a browser submits from another origin or a site-local
                layer reference belongs to another site.
            SavedMapError: If the name is taken, capacity is full or storage fails.
        """
        require_same_site_map_write(request, "Create saved maps from this site.")
        validate_site_local_layers(payload, request)
        if map_access is None and any(isinstance(layer, MapPinnedLayer) for layer in payload.view.layers):
            raise SavedMapError(503, "Pinned layers are unavailable.")
        if map_access is not None:
            reviewed = await map_access.prepare(payload.view, payload.sharing, request)
            result = await asyncio.to_thread(
                write_reviewed_map, store, map_access, request, payload, reviewed
            )
        elif payload.sharing is not None:
            raise SavedMapError(503, "Map sharing is unavailable.")
        else:
            result = await asyncio.to_thread(store.create_saved_map, payload)
        response.headers["Location"] = f"/api/saved-maps/{result.slug}"
        return result

    @router.get(
        "/{slug}",
        response_model=SavedMap,
        response_model_exclude_unset=True,
        responses={404: {"description": "No saved map has this URL name."}},
    )
    async def get_saved_map(slug: Slug, request: Request) -> SavedMap:
        """Retrieve a saved map without opening its layers or changing it.

        Args:
            slug: Map's lowercase URL name.

        Returns:
            Stored configuration and creation time.

        Raises:
            SavedMapError: If the map is absent or storage fails.
        """
        token = request.cookies.get(map_session_cookie_name(slug))
        saved = (
            await asyncio.to_thread(store.get_saved_map, slug, viewer_token=token)
            if token
            else await asyncio.to_thread(store.get_saved_map, slug)
        )
        if map_access is not None:
            await map_access.check_published_view(slug, saved.view, token)
        return saved

    @router.get(
        "/{slug}/edit", response_model=SavedMap, response_model_exclude_unset=True
    )
    def load_private_map_editor(
        slug: Slug, edit_token: Annotated[str, Depends(require_map_edit_token)]
    ) -> SavedMap:
        """Load the current map revision for the holder of its private edit link.

        Args:
            slug: Fixed URL name of the published map.
            edit_token: Bearer token supplied by the private edit link.

        Returns:
            Current map and revision, without any edit or contribution credentials.

        Raises:
            SavedMapError: If the link is inactive or storage is unavailable.
        """
        return store.get_saved_map(slug, edit_token=edit_token)

    @router.put(
        "/{slug}/edit", response_model=SavedMap, response_model_exclude_unset=True
    )
    async def save_private_map_changes(
        slug: Slug,
        payload: MapRevisionRequest,
        request: Request,
        edit_token: Annotated[str, Depends(require_map_edit_token)],
    ) -> SavedMap:
        """Save changes to one map using its private edit link and current revision.

        Args:
            slug: Existing map's fixed URL name.
            payload: Replacement configuration and revision opened for editing.
            request: Origin used to check the write and any site-local layer references.
            edit_token: Bearer token supplied by the private edit link.

        Returns:
            Updated map and revision at the same public URL.

        Raises:
            HTTPException: If the write or site-local layers belong to another site.
            SavedMapError: If the link is inactive, the name or revision changed,
                or storage is unavailable.
        """
        require_same_site_map_write(request, "Save map changes from this site.")
        validate_site_local_layers(payload, request)
        if map_access is None and any(isinstance(layer, MapPinnedLayer) for layer in payload.view.layers):
            raise SavedMapError(503, "Pinned layers are unavailable.")
        if map_access is not None:
            await asyncio.to_thread(store.get_saved_map, slug, edit_token=edit_token)
            reviewed = await map_access.prepare(payload.view, payload.sharing, request)
            return await asyncio.to_thread(
                write_reviewed_map, store, map_access, request, payload, reviewed, slug, edit_token,
            )
        return await asyncio.to_thread(
            store.update_saved_map, slug, payload, edit_token=edit_token
        )

    @router.delete("/{slug}/edit", status_code=204)
    def delete_published_map(
        slug: Slug,
        revision: Annotated[int, Query(ge=1)],
        request: Request,
        edit_token: Annotated[str, Depends(require_map_edit_token)],
    ) -> Response:
        """Delete the map opened with a private edit link, allowing admin recovery.

        Args:
            slug: Fixed URL name of the published map.
            revision: Map revision the editor confirmed for deletion.
            request: Incoming request used to check the origin of the write.
            edit_token: Bearer token from the private edit link.

        Returns:
            Empty response after the shared and edit links stop working.

        Raises:
            HTTPException: If the request came from another site.
            SavedMapError: If the link is inactive, the revision changed, or storage fails.
        """
        require_same_site_map_write(request, "Delete the map from this site.")
        store.delete_edited_map(slug, edit_token=edit_token, revision=revision)
        return Response(status_code=204)

    return router


def create_saved_maps_admin_router(
    store: SavedMapStore, password: str, map_access: SharedMapAccess | None = None
) -> APIRouter:
    """Administer map edits, password resets, private edit links and reversible deletion.

    Args:
        store: Saved-map storage initialized by the existing public router.
        password: Configured admin password; empty disables administration.
        map_access: Same provider policy checks as private publisher edits.

    Returns:
        Size-bounded administration API, independent of catalog and shared polygons.
    """
    router = APIRouter(
        prefix="/api/admin/saved-maps",
        route_class=SavedMapRoute,
        dependencies=[Depends(create_administrator_dependency(password))],
        tags=["Published map administration"],
    )

    @router.get("")
    def list_maps() -> list[PublishedMapSummary]:
        """List active and deleted published maps for the admin page.

        Returns:
            Map titles, URL names, revisions, deletion times and access settings.

        Raises:
            SavedMapError: If storage is unavailable.
        """
        return store.list_published_maps()

    @router.get("/{slug}", response_model=SavedMap, response_model_exclude_unset=True)
    def load_map_for_editing(slug: Slug) -> SavedMap:
        """Load the saved configuration and revision for an administrator's draft.

        Args:
            slug: Fixed URL name of the published map.

        Returns:
            Current map, without acquiring or changing its shared contributions.

        Raises:
            SavedMapError: If missing or storage is unavailable.
        """
        return store.get_saved_map(slug, administrator=True)

    @router.put("/{slug}", response_model=SavedMap, response_model_exclude_unset=True)
    async def save_map_changes(
        slug: Slug, payload: MapRevisionRequest, request: Request
    ) -> SavedMap:
        """Save an administrator's draft at the same published URL.

        Args:
            slug: Existing map's fixed URL name.
            payload: Replacement configuration and revision opened for editing.
            request: Origin used to validate site-local layer references.

        Returns:
            Updated saved configuration and revision.

        Raises:
            HTTPException: If site-local layer references belong to another site.
            SavedMapError: If missing, renamed, stale, or storage is unavailable.
        """
        validate_site_local_layers(payload, request)
        if map_access is None and any(isinstance(layer, MapPinnedLayer) for layer in payload.view.layers):
            raise SavedMapError(503, "Pinned layers are unavailable.")
        if map_access is not None:
            reviewed = await map_access.prepare(payload.view, payload.sharing, request)
            return await asyncio.to_thread(
                write_reviewed_map, store, map_access, request, payload, reviewed, slug
            )
        return await asyncio.to_thread(store.update_saved_map, slug, payload)

    @router.post("/{slug}/password", status_code=204)
    def reset_map_password(slug: Slug, payload: MapPasswordReset) -> Response:
        """Reset the visitor password without republishing the map or its layers.

        Args:
            slug: URL name of the protected map.
            payload: Selected revision and replacement password.

        Returns:
            Empty acknowledgement after previous visitor sessions lose access.

        Raises:
            SavedMapError: If the map is unavailable, unprotected or stale, the
                password is invalid or unchanged, or storage fails.
        """
        store.reset_map_password(
            slug, payload.revision, validate_new_map_password(payload.password)
        )
        return Response(status_code=204)

    @router.post("/{slug}/edit-link", response_model=SavedMapEditToken)
    def issue_map_edit_link(
        slug: Slug, reviewed: Annotated[MapAdminRevision, Query()]
    ) -> SavedMapEditToken:
        """Create a private edit link for an active map, replacing any previous link.

        Args:
            slug: Fixed URL name of the map selected by the administrator.
            reviewed: Map and private link revisions from the administrator's list.

        Returns:
            New private token to share with the publisher.

        Raises:
            SavedMapError: If the map is missing, deleted, stale or cannot be updated.
        """
        return SavedMapEditToken(editToken=store.issue_edit_token(slug, reviewed))

    @router.delete("/{slug}/edit-link", status_code=204)
    def revoke_map_edit_link(
        slug: Slug, reviewed: Annotated[MapAdminRevision, Query()]
    ) -> Response:
        """Disable the private edit link while retaining the published map.

        Args:
            slug: Fixed URL name of the map selected by the administrator.
            reviewed: Map and private link revisions from the administrator's list.

        Returns:
            Empty success response, including when the link was already revoked.

        Raises:
            SavedMapError: If the map is missing, stale or cannot be updated.
        """
        store.revoke_edit_token(slug, reviewed)
        return Response(status_code=204)

    @router.delete("/{slug}", status_code=204)
    def delete_map(slug: Slug, reviewed: Annotated[MapAdminRevision, Query()]) -> Response:
        """Make a published map unavailable while keeping its configuration for restoration.

        Args:
            slug: Fixed URL name of the map to hide.
            reviewed: Map and private link revisions from the administrator's list.

        Returns:
            Empty success response, including when already deleted.

        Raises:
            SavedMapError: If the map is missing, stale or cannot be updated.
        """
        store.set_map_deleted(slug, reviewed, deleted=True)
        return Response(status_code=204)

    @router.post("/{slug}/restore", status_code=204)
    def restore_map(slug: Slug, reviewed: Annotated[MapAdminRevision, Query()]) -> Response:
        """Restore a deleted map at its original URL without changing shared polygons.

        Args:
            slug: Fixed URL name of the map to restore.
            reviewed: Map and private link revisions from the administrator's list.

        Returns:
            Empty success response, including when already active.

        Raises:
            SavedMapError: If the map is missing, stale or cannot be updated.
        """
        store.set_map_deleted(slug, reviewed, deleted=False)
        return Response(status_code=204)

    return router

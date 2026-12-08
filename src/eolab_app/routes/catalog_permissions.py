"""Bind active browser grants and the HTTP operation to catalog source authorization."""

import asyncio
from hmac import compare_digest
import httpx2
from collections.abc import Awaitable, Callable

from fastapi import APIRouter, Header, HTTPException, Request, Response
from fastapi.responses import JSONResponse
from starlette.datastructures import MutableHeaders
from starlette.types import ASGIApp, Message, Receive, Scope, Send

from eolab_app.catalog.job_access import (
    CatalogLookup,
    JobCatalogAccess,
    SubjectGrants,
    check_catalog_inputs,
    recorded_catalog_session,
)
from eolab_app.routes.catalog_session import catalog_subject
from eolab_app.catalog_keys import CatalogKeyError, CatalogKeyStore, SESSION_COOKIE
from eolab_app.catalog.data_permissions import (
    CatalogDataRequest,
    CatalogIdentity,
    CatalogSubject,
    GrantLookup,
    CatalogPermissionDenied,
    current_catalog_request,
)
from eolab_app.catalog.folder_access import Action, FolderRule, permits

MapGrantLookup = Callable[
    [CatalogSubject, CatalogIdentity, Action, tuple[FolderRule, ...], str | None],
    Awaitable[bool],
]


def grants_for_catalog_subject(
    keys: CatalogKeyStore,
    shared_map_allows: Callable[
        [CatalogSubject, CatalogIdentity, Action, tuple[FolderRule, ...], str | None],
        Awaitable[bool],
    ],
    subject: CatalogSubject,
) -> GrantLookup:
    """Build a live catalog decision for a job's recorded session references.

    Args:
        keys: Session and current key authority.
        shared_map_allows: Checks the exact published layer in the current map revision.
        subject: Non-redeemable database references to the originating session.

    Returns:
        A permission lookup that honors key revocation and session expiry on use.
    """

    async def allows(
        identity: CatalogIdentity,
        action: Action,
        rules: tuple[FolderRule, ...],
        asset: str | None,
    ) -> bool:
        """Check the dataset against the originating browser's current key and map permissions."""
        groups = (
            await asyncio.to_thread(
                keys.groups_for_session_digest, bytes.fromhex(subject.catalog)
            )
            if subject.catalog
            else frozenset()
        )
        return permits(rules, action, groups) or await shared_map_allows(
            subject, identity, action, rules, asset
        )

    return allows


def catalog_operation(path: str) -> Action | None:
    """Classify existing public routes by the data they can return.

    Args:
        path: The application's resolved HTTP path.

    Returns:
        The permitted kind of use. Unknown data capabilities have no implicit
        access to guarded inputs. WMS uses the validated operation after parsing
        both form and query parameters.
    """
    if path in {
        "/api/rendering/layers",
        "/api/vector-rendering/layers",
        "/api/vector-rendering/assessments",
        "/api/vector-rendering/styles",
        "/api/vector-rendering/filters",
        "/api/catalog/temporal-times",
    }:
        return "view"
    if path.startswith(
        ("/api/raster-analysis/", "/api/processing/", "/api/admin/habitat/")
    ) or path in {
        "/api/catalog/vector-field-values",
        "/api/vector-rendering/category-summaries",
        "/api/vector-rendering/numeric-classifications",
        "/api/vector-rendering/filter-counts",
        "/api/vector-sampling/layer-statistics",
        "/api/vector-sampling/extent",
        "/api/vector-sampling/parcels/validate-id",
        "/api/vector-sampling/features",
    }:
        return "analyze"
    if path == "/api/catalog/asset" or path.startswith("/api/vector-sampling/"):
        return "downloads"
    return None


def create_jobs_catalog_router(
    secret: str, lookup: CatalogLookup, grants: SubjectGrants
) -> APIRouter:
    """Serve live catalog decisions to the authenticated Jobs supervisor.

    Args:
        secret: Deployment's private app-to-supervisor credential.
        lookup: Current, full catalog record by item identity.
        grants: Resolve current key and map permissions from server-issued session references.

    Returns:
        Internal authorization route. It returns no dataset contents or credentials.
    """
    router = APIRouter(include_in_schema=False)

    @router.post("/_internal/jobs/catalog-access", status_code=204)
    async def authorize(
        access: JobCatalogAccess, authorization: str = Header(default="")
    ) -> Response:
        """Check the exact catalog operations before queueing work or returning the result."""
        if not secret or not compare_digest(
            authorization.encode(), ("Bearer " + secret).encode()
        ):
            raise HTTPException(403, "Jobs service authorization is required.")
        try:
            with recorded_catalog_session(access.subject, grants):
                await check_catalog_inputs(access.inputs, lookup)
        except CatalogPermissionDenied as error:
            raise HTTPException(403, str(error)) from error
        except (httpx2.HTTPError, ValueError, CatalogKeyError) as error:
            raise HTTPException(503, "Dataset permissions are unavailable.") from error
        return Response(status_code=204)

    return router


class CatalogPermissionMiddleware:
    """Make verified session access available only during the incoming HTTP request."""

    def __init__(
        self,
        app: ASGIApp,
        keys: CatalogKeyStore,
        shared_map_allows: MapGrantLookup | None = None,
    ) -> None:
        """Check requests against catalog keys and, when supplied, shared map permissions.

        Args:
            app: Application that handles the data request.
            keys: Store used to look up the browser’s active catalog groups.
            shared_map_allows: Checks access to a layer through an unlocked shared map.
        """
        self.app = app
        self.keys = keys
        self.shared_map_allows = shared_map_allows

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        """Bind credentials to data requests and mark restricted deliveries private."""
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return
        request = Request(scope)
        subject = catalog_subject(request)
        private = False
        active_groups: frozenset[str] | None = None
        # A submission can observe a completed result after waiting for its worker.
        check_live_groups = scope["path"].startswith(("/api/processing/", "/api/admin/habitat/"))

        async def allows(
            identity: CatalogIdentity,
            action: Action,
            rules: tuple[FolderRule, ...],
            asset_key: str | None,
        ) -> bool:
            """Check this request's live group or permission to use this dataset through a shared map."""
            nonlocal private, active_groups
            private = True
            if active_groups is None or check_live_groups:
                try:
                    active_groups = await asyncio.to_thread(
                        self.keys.active_groups, request.cookies.get(SESSION_COOKIE)
                    )
                except CatalogKeyError:
                    active_groups = frozenset()
            if permits(rules, action, active_groups):
                return True
            return bool(
                self.shared_map_allows
                and await self.shared_map_allows(
                    subject, identity, action, rules, asset_key
                )
            )

        async def send_private(message: Message) -> None:
            """Prevent intermediary or browser reuse of an authorized response."""
            if private and message["type"] == "http.response.start":
                MutableHeaders(scope=message)["cache-control"] = "private, no-store"
            await send(message)

        token = current_catalog_request.set(
            CatalogDataRequest(
                catalog_operation(scope["path"]),
                allows,
                subject,
                observed=set(),
            )
        )
        try:
            await self.app(scope, receive, send_private)
        except (CatalogPermissionDenied, CatalogKeyError) as error:
            status = error.status if isinstance(error, CatalogKeyError) else 403
            await JSONResponse(
                {"detail": str(error)},
                status,
                headers={"Cache-Control": "private, no-store"},
            )(scope, receive, send)
        finally:
            current_catalog_request.reset(token)

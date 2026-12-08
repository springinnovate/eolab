"""Bind active browser grants and the HTTP operation to catalog source authorization."""

import asyncio
from collections.abc import Awaitable, Callable

from fastapi import Request
from fastapi.responses import JSONResponse
from starlette.datastructures import MutableHeaders
from starlette.types import ASGIApp, Message, Receive, Scope, Send

from eolab_app.catalog_keys import CatalogKeyError, CatalogKeyStore, SESSION_COOKIE
from eolab_app.catalog.data_permissions import (
    CatalogDataRequest,
    CatalogIdentity,
    CatalogPermissionDenied,
    current_catalog_request,
)
from eolab_app.catalog.folder_access import Action, FolderRule, permits

MapGrantLookup = Callable[
    [Request, CatalogIdentity, Action, tuple[FolderRule, ...], str | None],
    Awaitable[bool],
]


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
    if path.startswith("/api/raster-analysis/") or path in {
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
        private = False
        active_groups: frozenset[str] | None = None

        async def allows(
            identity: CatalogIdentity,
            action: Action,
            rules: tuple[FolderRule, ...],
            asset_key: str | None,
        ) -> bool:
            """Check this request's live group or permission to use this dataset through a shared map."""
            nonlocal private, active_groups
            private = True
            if active_groups is None:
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
                    request, identity, action, rules, asset_key
                )
            )

        async def send_private(message: Message) -> None:
            """Prevent intermediary or browser reuse of an authorized response."""
            if private and message["type"] == "http.response.start":
                MutableHeaders(scope=message)["cache-control"] = "private, no-store"
            await send(message)

        token = current_catalog_request.set(
            CatalogDataRequest(catalog_operation(scope["path"]), allows)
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

"""Manage administrator-issued catalog keys and the browser's catalog access session."""

from collections.abc import Awaitable, Callable
from urllib.parse import urlsplit
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from fastapi.responses import JSONResponse
from fastapi.routing import APIRoute
from pydantic import BaseModel, ConfigDict, SecretStr

from eolab_app.catalog.access_keys import (
    SESSION_COOKIE,
    CatalogKeyError,
    CatalogKeyStore,
    IssuedKey,
    KeyRecord,
    KeyRequest,
)
from eolab_app.routes.admin_auth import create_administrator_dependency


class KeyRedemption(BaseModel):
    """Accept one text block from the same-origin Catalog form."""

    model_config = ConfigDict(extra="forbid")
    block: SecretStr


class CatalogKeyRoute(APIRoute):
    """Apply private response headers to successful key requests and safe errors."""

    def get_route_handler(self) -> Callable[[Request], Awaitable[Response]]:
        """Wrap the route's browser and database boundaries with private responses."""
        handler = super().get_route_handler()

        async def respond(request: Request) -> Response:
            """Return credential-free errors and prevent storage by HTTP caches."""
            try:
                response = await handler(request)
            except CatalogKeyError as error:
                response = JSONResponse({"detail": str(error)}, error.status)
            except HTTPException as error:
                response = JSONResponse(
                    {"detail": error.detail}, error.status_code, headers=error.headers
                )
            response.headers["Cache-Control"] = "private, no-store"
            response.headers["Referrer-Policy"] = "no-referrer"
            return response

        return respond


def require_catalog_write(request: Request) -> None:
    """Require an explicitly same-site catalog session mutation.

    Args:
        request: Browser request to redeem or forget a catalog key.

    Raises:
        HTTPException: If the browser origin differs or the custom header is absent.
    """
    origin = request.headers.get("origin")
    if (
        request.headers.get("x-eolab-catalog") != "1"
        or request.headers.get("sec-fetch-site") == "cross-site"
        or (
            origin
            and (urlsplit(origin).scheme, urlsplit(origin).netloc)
            != (request.url.scheme, request.url.netloc)
        )
    ):
        raise HTTPException(403, "Use the Catalog on this site to change access.")


def create_catalog_keys_router(
    store: CatalogKeyStore, admin_password: str
) -> APIRouter:
    """Expose key inventory to site administrators and redemption to individual browsers.

    Args:
        store: Site key store, shared with data permission checks.
        admin_password: Site's existing administration credential.

    Returns:
        Administrator and session routes with independent authentication.
    """
    router = APIRouter(route_class=CatalogKeyRoute, tags=["Catalog access"])
    admin = APIRouter(
        prefix="/api/admin/catalog-keys",
        route_class=CatalogKeyRoute,
        dependencies=[Depends(create_administrator_dependency(admin_password))],
    )

    @admin.get("")
    def list_keys() -> list[KeyRecord]:
        """List key recipients, groups, dates and current status for the administrator."""
        return store.list_keys()

    @admin.get("/groups")
    def groups() -> list[str]:
        """List the folder groups currently admitted on this instance."""
        return store.list_groups()

    @admin.post("", status_code=201)
    def issue(request: KeyRequest) -> IssuedKey:
        """Return a freshly issued key block once for private delivery to its recipient."""
        if request.group_name not in store.list_groups():
            raise CatalogKeyError(
                422, "Choose a group from the scanned catalog guards."
            )
        return store.issue(request)

    @admin.post("/{key_id}/replace", status_code=201)
    def replace(key_id: UUID) -> IssuedKey:
        """Invalidate the existing key and return a new one for the same recipient."""
        return store.replace(key_id)

    @admin.delete("/{key_id}", status_code=204)
    def revoke(key_id: UUID) -> Response:
        """Revoke an issued key and every session using its access."""
        store.revoke(key_id)
        return Response(status_code=204)

    router.include_router(admin)
    path = "/api/catalog/access-session"

    @router.get(path)
    def session_groups(request: Request) -> list[str]:
        """Return the current browser's active groups without renewing any grant."""
        return sorted(store.active_groups(request.cookies.get(SESSION_COOKIE)))

    @router.post(path, dependencies=[Depends(require_catalog_write)])
    def redeem(
        body: KeyRedemption, request: Request, response: Response
    ) -> dict[str, str]:
        """Exchange a pasted key for access in this browser session."""
        block = body.block.get_secret_value()
        if len(block) > 4096:
            raise CatalogKeyError(422, "Paste one catalog key at a time.")
        cookie, group = store.redeem(block, request.cookies.get(SESSION_COOKIE))
        response.set_cookie(
            SESSION_COOKIE,
            cookie,
            secure=True,
            httponly=True,
            samesite="strict",
            path="/",
        )
        return {"group": group}

    @router.delete(path, dependencies=[Depends(require_catalog_write)], status_code=204)
    def forget(request: Request) -> Response:
        """End this browser's catalog access and clear its session cookie."""
        store.clear_session(request.cookies.get(SESSION_COOKIE))
        response = Response(status_code=204)
        response.delete_cookie(
            SESSION_COOKIE, secure=True, httponly=True, samesite="strict", path="/"
        )
        return response

    return router

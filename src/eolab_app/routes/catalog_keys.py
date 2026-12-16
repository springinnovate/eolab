"""Manage administrator-issued catalog keys and the browser's catalog access session."""

from collections.abc import Awaitable, Callable
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from fastapi.responses import JSONResponse
from fastapi.routing import APIRoute
from pydantic import BaseModel, ConfigDict, SecretStr

from eolab_app.catalog_keys import (
    BrowserKeyAccess,
    REMEMBER_BROWSER_DAYS,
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
    """Check that a browser is changing catalog access from this site's Catalog.

    Behind an HTTPS proxy the application may receive HTTP. Accept the public
    HTTPS origin for that host and port when the browser confirms a same-origin
    request.

    Args:
        request: Request to redeem, remember or forget catalog access.

    Raises:
        HTTPException: If the catalog header is missing, the browser reports a
            cross-site request, or the supplied origin does not match this site.
    """
    origin = request.headers.get("origin")
    fetch_site = request.headers.get("sec-fetch-site")
    allowed_origins = {f"{request.url.scheme}://{request.url.netloc}"}
    if fetch_site == "same-origin" and request.url.scheme == "http":
        allowed_origins.add(f"https://{request.url.netloc}")
    if (
        request.headers.get("x-eolab-catalog") != "1"
        or fetch_site == "cross-site"
        or (origin is not None and origin not in allowed_origins)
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
        if (
            request.group_name is not None
            and request.group_name not in store.list_groups()
        ):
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

    def set_browser_cookie(response: Response, cookie: str) -> None:
        """Remember the opaque catalog cookie in this browser across restarts.

        Args:
            response: Private same-origin response that sets the cookie.
            cookie: Browser token whose digest identifies the server-side grants.
        """
        response.set_cookie(
            SESSION_COOKIE,
            cookie,
            max_age=REMEMBER_BROWSER_DAYS * 86400,
            secure=True,
            httponly=True,
            samesite="strict",
            path="/",
        )

    @router.get(path)
    def session_groups(request: Request) -> list[str]:
        """Return the current browser's active groups without renewing any grant."""
        return sorted(store.active_groups(request.cookies.get(SESSION_COOKIE)))

    @router.get(path + "/permissions")
    def session_permissions(request: Request) -> BrowserKeyAccess:
        """List this browser's active keys and their combined permissions.

        Args:
            request: Request carrying the browser's Catalog cookie, if present.

        Returns:
            Key IDs, groups, AskEO access and key expirations without any secrets.

        Raises:
            CatalogKeyError: If the database is unavailable.
        """
        return store.browser_access(request.cookies.get(SESSION_COOKIE))

    @router.post(path, dependencies=[Depends(require_catalog_write)])
    def redeem(
        body: KeyRedemption, request: Request, response: Response
    ) -> dict[str, str | None]:
        """Exchange a pasted key for catalog access that survives browser restarts.

        Args:
            body: Complete catalog key block provided by the visitor.
            request: Same-origin request, optionally carrying existing grants.
            response: Private response that sets the persistent browser cookie.

        Returns:
            The key ID for confirmation and its optional folder group.

        Raises:
            CatalogKeyError: If the block is too large, invalid, expired or revoked,
                or if the database is unavailable.
        """
        block = body.block.get_secret_value()
        if len(block) > 4096:
            raise CatalogKeyError(422, "Paste one catalog key at a time.")
        cookie, key = store.redeem(block, request.cookies.get(SESSION_COOKIE))
        set_browser_cookie(response, cookie)
        return {"id": str(key.id), "group": key.group_name}

    @router.post(
        path + "/remember",
        dependencies=[Depends(require_catalog_write)],
        status_code=204,
    )
    def remember(request: Request) -> Response:
        """Renew this returning browser's live catalog access once on page load.

        Args:
            request: Same-origin browser request carrying its catalog cookie, if any.

        Returns:
            An empty private response, renewing the cookie only for active access.
        """
        response = Response(status_code=204)
        cookie = request.cookies.get(SESSION_COOKIE)
        if cookie and store.remember_browser(cookie):
            set_browser_cookie(response, cookie)
        return response

    @router.delete(
        path + "/keys/{key_id}", dependencies=[Depends(require_catalog_write)]
    )
    def forget_key(
        key_id: UUID, request: Request, response: Response
    ) -> BrowserKeyAccess:
        """Forget one key in this browser without revoking the issued key.

        Args:
            key_id: ID from this browser's permissions list.
            request: Same-origin request carrying the Catalog cookie.
            response: Removes the cookie when no active keys remain.

        Returns:
            Remaining browser permissions, unchanged if the key was already absent.

        Raises:
            CatalogKeyError: If the database is unavailable.
        """
        access = store.forget_key(request.cookies.get(SESSION_COOKIE), key_id)
        if not access.keys:
            response.delete_cookie(
                SESSION_COOKIE, secure=True, httponly=True, samesite="strict", path="/"
            )
        return access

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

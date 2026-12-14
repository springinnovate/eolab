"""Recognize browser ownership across same-origin HTTP APIs."""

import hashlib
import re
import secrets
from urllib.parse import urlsplit

from fastapi import HTTPException, Request, Response
from starlette.datastructures import MutableHeaders
from starlette.types import ASGIApp, Message, Receive, Scope, Send

from eolab_jobs.scheduling import request_scheduling_group

COOKIE = "__Host-eolab-annotations"
PROCESSING_COOKIE = "__Host-eolab-processing"


def existing_processing_owner(request: Request) -> str | None:
    """Identify an existing session when saving a map with private pins.

    Args:
        request: Same-site map request.

    Returns:
        Processing session digest or None for an absent or malformed cookie.
    """
    token = request.cookies.get(PROCESSING_COOKIE, "")
    return hashlib.sha256(token.encode()).hexdigest() if re.fullmatch(r"[a-f0-9]{64}", token) else None


def establish_browser_identity(request: Request, response: Response) -> str:
    """Set the private ownership cookie before browser features begin requests.

    The same-origin startup request establishes an identity before uploads and
    shared layers run concurrently. Existing API boundaries also use this helper
    after checking their own mutation headers.

    Args:
        request: Incoming request with an existing cookie, if any.
        response: Response that renews the Secure, HttpOnly, SameSite Strict
            cookie for one year; its caller must prevent response caching.

    Returns:
        SHA-256 of the existing valid cookie or a newly generated random token.
        The raw token is sent only in the private cookie.
    """
    token = getattr(
        request.state, "browser_identity_token", None
    ) or request.cookies.get(COOKIE, "")
    if not re.fullmatch(r"[a-f0-9]{64}", token):
        token = secrets.token_hex(32)
    request.state.browser_identity_token = token
    response.set_cookie(
        COOKIE,
        token,
        max_age=365 * 86400,
        secure=True,
        httponly=True,
        samesite="strict",
        path="/",
    )
    return hashlib.sha256(token.encode()).hexdigest()


class BrowserSchedulingMiddleware:
    """Supply one browser scheduling group to either executor during API admission."""

    def __init__(self, app: ASGIApp) -> None:
        """Wrap the application without changing its streaming or disconnect handling.

        Args:
            app: Next ASGI application.
        """
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        """Issue a common identity on first use and clear its context after the request.

        Args:
            scope: ASGI connection scope.
            receive: Original request stream.
            send: Response stream receiving a cookie only if admission needed one.
        """
        if scope["type"] != "http" or not scope["path"].startswith("/api/"):
            await self.app(scope, receive, send)
            return
        request = Request(scope)
        identity_response = Response()
        group: str | None = None

        def browser_group() -> str:
            """Return the scheduling group derived from this request's common cookie."""
            nonlocal group
            if group is None:
                group = "browser:" + establish_browser_identity(
                    request, identity_response
                )
            return group

        async def send_identity(message: Message) -> None:
            """Attach a newly issued cookie to the outgoing response headers.

            Args:
                message: ASGI response headers or unmodified body chunk.
            """
            if message["type"] == "http.response.start" and group is not None:
                if request.cookies.get(COOKIE) != request.state.browser_identity_token:
                    headers = MutableHeaders(scope=message)
                    if not any(
                        value.startswith(COOKIE + "=")
                        for value in headers.getlist("set-cookie")
                    ):
                        headers.append(
                            "set-cookie", identity_response.headers["set-cookie"]
                        )
                    headers["cache-control"] = "private, no-store"
            await send(message)

        context = request_scheduling_group.set(browser_group)
        try:
            await self.app(scope, receive, send_identity)
        finally:
            request_scheduling_group.reset(context)


def get_browser_owner_hash(
    request: Request, response: Response, *, mutation_header: str
) -> str:
    """Identify a browser with a private cookie and check its mutation header.

    Args:
        request: Incoming request, including its browser cookie and origin.
        response: Response that renews the private cookie for one year.
        mutation_header: Header selected by the owning API; non-GET requests
            must send it with the value ``1``.

    Returns:
        SHA-256 of the browser's random cookie for server-side ownership lookups.
        The raw cookie stays Secure, HttpOnly and SameSite Strict.

    Raises:
        HTTPException: If a non-GET request is cross-site, has a different origin
            host, or lacks the API's required header value.
    """
    if request.method != "GET":
        origin = request.headers.get("origin")
        if (
            request.headers.get("sec-fetch-site") == "cross-site"
            or (origin and urlsplit(origin).netloc != request.url.netloc)
            or request.headers.get(mutation_header) != "1"
        ):
            raise HTTPException(
                403, f"Use a same-origin request with {mutation_header}: 1."
            )
    return establish_browser_identity(request, response)

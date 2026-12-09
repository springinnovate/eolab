"""Forward same-origin Job service requests with request and response size limits."""

import re

import httpx2
from collections.abc import Callable
from fastapi import APIRouter, Request, Response
from fastapi.responses import JSONResponse

MAX_REQUEST_BYTES = 65536
MAX_RESPONSE_BYTES = 1048576


def proxy_error(status: int, code: str, message: str) -> JSONResponse:
    """Return a proxy error using the Job service's JSON error format.

    Args:
        status: HTTP failure status.
        code: Stable proxy error identity.
        message: Public explanation without private upstream addresses.

    Returns:
        Non-cacheable JSON error.
    """
    return JSONResponse(
        {"error": {"code": code, "message": message}},
        status_code=status,
        headers={"Cache-Control": "no-store"},
    )


def create_jobs_proxy_router(
    client: httpx2.AsyncClient,
    internal_url: str = "http://jobs:8080",
    *,
    data_headers: Callable[[str, str, bytes], dict[str, str]] | None = None,
) -> APIRouter:
    """Create routes that forward /api/jobs requests to the configured Job service.

    This proxy buffers JSON and documentation responses up to MAX_RESPONSE_BYTES.
    Event streaming and file downloads are unsupported and return JSON 501.
    Bearer authorization is relayed only to the fixed Jobs endpoint;
    cookies and arbitrary identity/response headers are not relayed.

    Args:
        client: Composition-owned Job service HTTP client.
        data_headers: Supply server-authenticated references to the current catalog session.
        internal_url: Trusted deployment/test endpoint, never request input.

    Returns:
        Prefix-isolated forwarding routes; service absence returns 502.
    """
    router = APIRouter()

    @router.api_route(
        "/api/jobs", methods=["GET", "POST", "PATCH", "DELETE"], include_in_schema=False
    )
    @router.api_route(
        "/api/jobs/{path:path}",
        methods=["GET", "POST", "PATCH", "DELETE"],
        include_in_schema=False,
    )
    async def forward(request: Request, path: str = "") -> Response:
        """Forward a bounded API request without allowing upstream path escape.

        Args:
            request: Public request and bounded body stream.
            path: Decoded suffix under the fixed API prefix.

        Returns:
            Upstream body/status and safe headers, or a structured proxy failure.
        """
        if path != "openapi.json" and not re.fullmatch(
            r"(?:[A-Za-z0-9_-]+/)*[A-Za-z0-9_-]*", path
        ):
            return proxy_error(404, "not_found", "Unknown Job service endpoint.")
        body = bytearray()
        async for chunk in request.stream():
            if len(body) + len(chunk) > MAX_REQUEST_BYTES:
                return proxy_error(
                    413, "request_too_large", "Request exceeds 65536 bytes."
                )
            body.extend(chunk)
        headers = {
            name: request.headers[name]
            for name in (
                "accept",
                "content-type",
                "idempotency-key",
                "last-event-id",
                "authorization",
            )
            if name in request.headers
        }
        if data_headers:
            headers.update(data_headers(request.method, request.url.path, bytes(body)))
        headers["accept-encoding"] = "identity"
        endpoint = f"{internal_url.rstrip('/')}/api/jobs" + (f"/{path}" if path else "")
        try:
            async with client.stream(
                request.method,
                endpoint,
                params=request.query_params,
                content=bytes(body),
                headers=headers,
                follow_redirects=False,
            ) as upstream:
                if upstream.is_redirect:
                    return proxy_error(
                        502, "jobs_unavailable", "Unexpected Job service redirect."
                    )
                content = bytearray()
                async for chunk in upstream.aiter_bytes():
                    if len(content) + len(chunk) > MAX_RESPONSE_BYTES:
                        return proxy_error(
                            502,
                            "response_too_large",
                            "Job service response exceeds the preview limit.",
                        )
                    content.extend(chunk)
                response_headers = {
                    name: upstream.headers[name]
                    for name in (
                        "content-type",
                        "allow",
                        "retry-after",
                        "www-authenticate",
                        "location",
                    )
                    if name in upstream.headers
                }
                response_headers["cache-control"] = "no-store"
                return Response(
                    bytes(content),
                    status_code=upstream.status_code,
                    headers=response_headers,
                )
        except httpx2.RequestError:
            return proxy_error(
                502,
                "jobs_unavailable",
                "Job service is unavailable; try again shortly.",
            )

    return router

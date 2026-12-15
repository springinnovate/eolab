"""Restricted public HTTP proxy for the internal read-only STAC API."""

import json
from collections.abc import Awaitable, Callable
from typing import Any

import httpx2
from fastapi import APIRouter, HTTPException, Request, Response

from eolab_app.catalog.public_metadata import public_catalog_result
from eolab_app.catalog.vector_contract import MOUNTED_VECTOR_COLLECTION_ID

NumberMatchedEstimateLookup = Callable[[bytes, int], Awaitable[bool]]

_EXCLUDE_VECTOR_SUGGESTIONS = {"exclude": ["properties.eolab:vector-field-values"]}


def _search_without_vector_suggestions(body: bytes) -> bytes | None:
    """Exclude private string suggestions before STAC serializes vector results.

    Args:
        body: Original POST Item Search body from the public client.

    Returns:
        An internal search body, or None to forward the original bytes for
        explicit projections, non-vector collections or malformed requests.
        The STAC provider owns request validation.
    """
    try:
        search = json.loads(body)
    except (ValueError, RecursionError):
        return None
    if not isinstance(search, dict) or "fields" in search:
        return None
    collections = search.get("collections")
    if collections and (
        not isinstance(collections, list)
        or MOUNTED_VECTOR_COLLECTION_ID not in collections
    ):
        return None
    search["fields"] = _EXCLUDE_VECTOR_SUGGESTIONS
    return json.dumps(search).encode("utf-8")


def _restore_search_links(page: dict[str, Any]) -> None:
    """Keep the proxy's internal field selection out of public search links.

    Args:
        page: Provider result to update in place. STAC labels projected pages
            as JSON and repeats the field selection in pagination requests.
    """
    for link in page.get("links", []):
        if link.get("rel") == "self" and link.get("type") == "application/json":
            link["type"] = "application/geo+json"
        if link.get("rel") in {"next", "previous"}:
            body = link.get("body")
            if (
                isinstance(body, dict)
                and body.get("fields") == _EXCLUDE_VECTOR_SUGGESTIONS
            ):
                del body["fields"]


def create_stac_proxy_router(
    catalog_client: httpx2.AsyncClient,
    catalog_internal_url: str,
    number_matched_estimate_lookup: NumberMatchedEstimateLookup,
) -> APIRouter:
    """Create the restricted public STAC proxy.

    Args:
        catalog_client: Shared client for the internal STAC API.
        catalog_internal_url: Internal STAC API base URL.
        number_matched_estimate_lookup: Classifies successful Item Search
            counts as exact or estimated.

    Returns:
        Router that exposes reads and STAC Item Search without catalog writes.
    """
    router = APIRouter()
    internal_catalog_url = catalog_internal_url.rstrip("/")

    @router.api_route(
        "/stac",
        methods=["GET", "POST"],
        include_in_schema=False,
    )
    @router.api_route(
        "/stac/{catalog_path:path}",
        methods=["GET", "POST"],
        include_in_schema=False,
    )
    async def stac_catalog(
        request: Request,
        catalog_path: str = "",
    ) -> Response:
        """Forward one allowed public STAC request.

        Args:
            request: Incoming catalog request.
            catalog_path: Path below the STAC landing page.

        Returns:
            Public STAC metadata with the requested fields, media type and
            pagination. Non-JSON bodies and provider status codes pass through.

        Raises:
            HTTPException: If a write is attempted or the catalog is
                unavailable.
        """
        is_post_search = (
            request.method == "POST" and catalog_path.strip("/") == "search"
        )
        if request.method == "POST" and not is_post_search:
            raise HTTPException(
                status_code=405,
                detail="Only STAC Item Search accepts POST requests",
            )

        forwarded_headers = {
            "accept": request.headers.get("accept", "application/json"),
            "x-forwarded-host": request.headers.get(
                "x-forwarded-host",
                request.headers["host"],
            ),
            "x-forwarded-proto": request.headers.get(
                "x-forwarded-proto",
                request.url.scheme,
            ),
        }
        if content_type := request.headers.get("content-type"):
            forwarded_headers["content-type"] = content_type
        if forwarded_port := request.headers.get("x-forwarded-port"):
            forwarded_headers["x-forwarded-port"] = forwarded_port

        request_body = await request.body()
        projected_body = (
            _search_without_vector_suggestions(request_body) if is_post_search else None
        )
        try:
            catalog_response = await catalog_client.request(
                request.method,
                f"{internal_catalog_url}/{catalog_path}",
                params=request.query_params,
                content=projected_body if projected_body is not None else request_body,
                headers=forwarded_headers,
            )
        except httpx2.RequestError as error:
            raise HTTPException(
                status_code=502,
                detail="The STAC catalog service is unavailable",
            ) from error

        response_headers = {}
        response_body = catalog_response.content
        response_content_type = catalog_response.headers.get("content-type", "")
        if response_content_type:
            response_headers["content-type"] = response_content_type
        media_type = response_content_type.partition(";")[0]
        is_json = media_type == "application/json" or media_type.endswith("+json")
        if is_json:
            result = catalog_response.json()
            if is_post_search and catalog_response.is_success:
                if projected_body is not None:
                    _restore_search_links(result)
                    if media_type == "application/json":
                        response_headers["content-type"] = "application/geo+json"
                response_headers["x-eolab-number-matched-estimated"] = str(
                    await number_matched_estimate_lookup(
                        request_body, result["numberMatched"]
                    )
                ).lower()
            response_body = json.dumps(await public_catalog_result(result)).encode(
                "utf-8"
            )
        return Response(
            content=response_body,
            status_code=catalog_response.status_code,
            headers=response_headers,
        )

    return router

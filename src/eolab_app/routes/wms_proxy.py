"""Restricted public WMS validation, authorization, and forwarding."""

import asyncio
import json
import re
from collections.abc import Awaitable, Callable
from contextlib import AbstractAsyncContextManager, nullcontext
from urllib.parse import parse_qsl
from xml.etree import ElementTree

import httpx2
from fastapi import APIRouter, HTTPException, Request, Response

from eolab_app.diagnostics.tracker import GetMapRequestTracker
from eolab_app.rendering.errors import (
    PublishedLayerChangedError,
    PublishedLayerNotAuthorizedError,
    PublishedLayerRequestError,
)
from eolab_app.rendering.ports import MapRenderQueue, PublishedLayerAuthorization, PublishedLayerRegistry
from eolab_app.routes.geoserver_map import (
    forward_geoserver_feature_info,
    forward_geoserver_get_map,
    geoserver_forward_headers,
    safe_geoserver_response,
)


MAX_FEATURE_INFO_FEATURES = 10
MAX_WMS_FORM_BYTES = 512 * 1024
MAX_FEATURE_INFO_RESPONSE_BYTES = 512 * 1024
MAX_FEATURE_INFO_BUFFER_PIXELS = 20
MAX_FEATURE_ID_CHARACTERS = 512
SAFE_FEATURE_ID_PATTERN = re.compile(r"[A-Za-z0-9_.:-]+")
VECTOR_HIGHLIGHT_STYLE_NAMES = frozenset(
    {
        "vector-highlight-point",
        "vector-highlight-line",
        "vector-highlight-polygon",
    }
)
VECTOR_FOCUS_STYLES = frozenset({"vector-focus-point", "vector-focus-line", "vector-focus-polygon"})


PUBLIC_WMS_COMMON_QUERY_PARAMETERS = frozenset(
    {"request", "service", "version"}
)
PUBLIC_WMS_MAP_QUERY_PARAMETERS = PUBLIC_WMS_COMMON_QUERY_PARAMETERS | {
    "bbox",
    "bgcolor",
    "crs",
    "elevation",
    "env",
    "exceptions",
    "format",
    "height",
    "layers",
    "srs",
    "styles",
    "vector_style",
    "vector_calculated_fields",
    "time",
    "transparent",
    "width",
}
PUBLIC_WMS_QUERY_PARAMETERS = {
    "getcapabilities": PUBLIC_WMS_COMMON_QUERY_PARAMETERS
    | {"acceptformats", "acceptversions", "sections", "updatesequence"},
    "getmap": PUBLIC_WMS_MAP_QUERY_PARAMETERS
    | {"featureid", "tiled", "tilesorigin", "raster_style"},
    "getfeatureinfo": PUBLIC_WMS_MAP_QUERY_PARAMETERS
    | {
        "buffer",
        "feature_count",
        "i",
        "info_format",
        "j",
        "propertyname",
        "vector_feature_bounds",
        "query_layers",
        "x",
        "y",
    },
    "getlegendgraphic": PUBLIC_WMS_COMMON_QUERY_PARAMETERS
    | {
        "bgcolor",
        "env",
        "format",
        "height",
        "layer",
        "legend_options",
        "rule",
        "scale",
        "style",
        "vector_style",
        "vector_calculated_fields",
        "transparent",
        "width",
    },
}


def validated_public_wms_query(
    query_entries: list[tuple[str, str]],
) -> tuple[list[tuple[str, str]], str | None, str]:
    """Validate an untrusted request against the public WMS contract.

    Args:
        query_entries: Untrusted WMS query or form parameters.

    Returns:
        Accepted query entries, the one requested data layer or ``None`` for
        GetCapabilities, and the normalized operation.

    Raises:
        HTTPException: If the request is not an allowed operation or uses an
            unsupported or repeated parameter.
    """
    normalized_query = {key.lower(): value for key, value in query_entries}
    if len(normalized_query) != len(query_entries):
        raise HTTPException(status_code=400, detail="WMS parameters must not repeat")
    if normalized_query.get("service", "").lower() != "wms":
        raise HTTPException(status_code=400, detail="service must be WMS")

    operation = normalized_query.get("request", "").lower()
    allowed_parameters = PUBLIC_WMS_QUERY_PARAMETERS.get(operation)
    if allowed_parameters is None:
        raise HTTPException(status_code=400, detail="Unsupported WMS operation")
    unsupported_parameters = normalized_query.keys() - allowed_parameters
    if unsupported_parameters:
        raise HTTPException(
            status_code=400,
            detail=(
                "Unsupported WMS parameter: "
                f"{sorted(unsupported_parameters)[0]}"
            ),
        )

    for dimension_name in ("width", "height"):
        if dimension_name not in normalized_query:
            continue
        try:
            dimension = int(normalized_query[dimension_name])
        except ValueError as error:
            raise HTTPException(
                status_code=400,
                detail=f"{dimension_name} must be an integer",
            ) from error
        if not 1 <= dimension <= 2048:
            raise HTTPException(
                status_code=400,
                detail=f"{dimension_name} must be between 1 and 2048",
            )
    if operation in {"getmap", "getlegendgraphic"}:
        if normalized_query.get("format", "").lower() != "image/png":
            raise HTTPException(
                status_code=400,
                detail="WMS map and legend format must be image/png",
            )
        feature_id = normalized_query.get("featureid")
        if feature_id is not None and (
            len(feature_id) > MAX_FEATURE_ID_CHARACTERS
            or SAFE_FEATURE_ID_PATTERN.fullmatch(feature_id) is None
        ):
            raise HTTPException(
                status_code=400,
                detail="featureid must identify exactly one safe feature",
            )
    elif operation == "getfeatureinfo":
        if normalized_query.get("format", "image/png").lower() != "image/png":
            raise HTTPException(
                status_code=400,
                detail="WMS map format must be image/png",
            )
        if normalized_query.get("info_format", "").lower() != "application/json":
            raise HTTPException(
                status_code=400,
                detail="WMS feature information format must be application/json",
            )
        try:
            feature_count = int(normalized_query.get("feature_count", "1"))
        except ValueError as error:
            raise HTTPException(
                status_code=400,
                detail="feature_count must be an integer",
            ) from error
        if not 1 <= feature_count <= MAX_FEATURE_INFO_FEATURES:
            raise HTTPException(
                status_code=400,
                detail=(
                    "feature_count must be between 1 and "
                    f"{MAX_FEATURE_INFO_FEATURES}"
                ),
            )
        try:
            buffer_pixels = int(normalized_query.get("buffer", "0"))
        except ValueError as error:
            raise HTTPException(
                status_code=400,
                detail="buffer must be an integer",
            ) from error
        if not 0 <= buffer_pixels <= MAX_FEATURE_INFO_BUFFER_PIXELS:
            raise HTTPException(
                status_code=400,
                detail=(
                    "buffer must be between 0 and "
                    f"{MAX_FEATURE_INFO_BUFFER_PIXELS}"
                ),
            )
    layer_name = None
    if operation == "getmap":
        layer_name = normalized_query.get("layers")
    elif operation == "getfeatureinfo":
        layer_name = normalized_query.get("layers")
        if normalized_query.get("query_layers") != layer_name:
            raise HTTPException(
                status_code=400,
                detail="query_layers must match layers",
            )
    elif operation == "getlegendgraphic":
        layer_name = normalized_query.get("layer")
    if operation != "getcapabilities" and (
        not layer_name or "," in layer_name
    ):
        raise HTTPException(
            status_code=400,
            detail="Exactly one WMS layer must be requested",
        )
    return query_entries, layer_name, operation


def create_wms_proxy_router(
    geoserver_client: httpx2.AsyncClient,
    geoserver_internal_url: str,
    published_layers: tuple[PublishedLayerRegistry, ...],
    get_map_request_tracker: GetMapRequestTracker,
    render_queue: MapRenderQueue,
    *,
    authorize_layers: (
        Callable[[tuple[str, ...], Request], Awaitable[bool]] | None
    ) = None,
    hidden_layer: Callable[[str], bool] | None = None,
    resolve_focus_id: Callable[[PublishedLayerAuthorization, str], Awaitable[str]] | None = None,
    use_layers: (
        Callable[[tuple[str, ...], Request], AbstractAsyncContextManager[None]] | None
    ) = None,
) -> APIRouter:
    """Create the restricted public WMS proxy.

    Args:
        geoserver_client: Shared unauthenticated GeoServer WMS client.
        geoserver_internal_url: Internal GeoServer base URL.
        published_layers: Feature-owned current-process layer registries.
        get_map_request_tracker: Bounded GetMap request observer.
        render_queue: Shared GetMap and GetFeatureInfo capacity, also used by
            composite map tiles.
        authorize_layers: Current-session source-access check supplied by composition.
        hidden_layer: Identifies private publications omitted from public capabilities.
        resolve_focus_id: Translate a single native feature ID for the fixed
            inspection styles after the layer and its viewer have been authorized.
        use_layers: Retain layer resources using the originating request's ownership
            credentials until the upstream HTTP operation ends, including its
            execution deadline.
            Called inside the render queue so resources outlive browser cancellation.

    Returns:
        Router exposing only EOLab's validated WMS contract.
    """
    router = APIRouter()
    internal_geoserver_url = geoserver_internal_url.rstrip("/")

    # Claim unsupported methods before the catch-all static mount so they receive
    # the WMS contract's 405 response instead of being treated as asset paths.
    @router.api_route(
        "/geoserver/eolab/wms",
        methods=["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
        include_in_schema=False,
    )
    async def wms(request: Request) -> Response:
        """Forward one validated and authorized WMS operation.

        Layer requests use global WMS to preserve qualified layer names in SLD.
        Capabilities remain limited to the EOLab workspace. Form POSTs carry
        large appearances without relying on browser or proxy URL limits.

        Args:
            request: Incoming WMS request.

        Returns:
            GeoServer response body, status, and safe headers. Successful vector
            bounds responses expose the public JSON media type while retaining
            charset parameters for unchanged bodies. Shared responses remain
            unchanged.

        Raises:
            HTTPException: If the request violates the public contract, its
                layer is not current, or GeoServer is unavailable.
        """
        if request.method not in {"GET", "POST"}:
            raise HTTPException(
                status_code=405,
                detail="The public WMS endpoint accepts GET or form POST requests",
            )
        query_entries = list(request.query_params.multi_items())
        if request.method == "POST":
            if request.headers.get("content-type", "").partition(";")[0] != "application/x-www-form-urlencoded":
                raise HTTPException(status_code=415, detail="WMS POST requires a URL-encoded form")
            body = bytearray()
            async for chunk in request.stream():
                if len(body) + len(chunk) > MAX_WMS_FORM_BYTES:
                    raise HTTPException(status_code=413, detail="WMS form exceeds 512 KiB")
                body.extend(chunk)
            try:
                query_entries.extend(parse_qsl(body.decode("utf-8"), keep_blank_values=True, errors="strict"))
            except ValueError as error:
                raise HTTPException(status_code=400, detail="WMS form is invalid") from error
        query_entries, layer_name, operation = validated_public_wms_query(query_entries)
        request.state.catalog_map_operation = (
            "analyze" if operation == "getfeatureinfo" else "view"
        )
        # Capabilities must list only the EOLab workspace. Layer requests use
        # global WMS so GeoServer keeps the qualified names in our inline SLD.
        internal_wms_url = (
            f"{internal_geoserver_url}/eolab/wms"
            if operation == "getcapabilities"
            else f"{internal_geoserver_url}/wms"
        )
        layer_names = (layer_name,) if layer_name is not None else ()
        private = bool(
            layer_name
            and authorize_layers
            and await authorize_layers((layer_name,), request)
        )
        if layer_name is not None:
            authorization = None
            for published_layer_registry in published_layers:
                try:
                    authorization = await asyncio.to_thread(
                        published_layer_registry.require_current,
                        layer_name,
                    )
                    break
                except PublishedLayerNotAuthorizedError:
                    continue
                except PublishedLayerChangedError as error:
                    raise HTTPException(status_code=409, detail=str(error)) from error
            if authorization is None:
                raise HTTPException(
                    status_code=400,
                    detail="The WMS layer has not been approved for visualization",
                )
            normalized_query = {
                key.lower(): value for key, value in query_entries
            }
            style_parameter = (
                "style" if operation == "getlegendgraphic" else "styles"
            )
            requested_style = normalized_query.get(
                style_parameter,
                "",
            ).removeprefix("eolab:")
            is_vector_highlight = (
                operation == "getmap"
                and "featureid" in normalized_query
                and (requested_style in VECTOR_HIGHLIGHT_STYLE_NAMES or requested_style in VECTOR_FOCUS_STYLES)
            )
            if (
                requested_style != ""
                and not authorization.is_style_authorized(requested_style)
                and not is_vector_highlight
            ):
                raise HTTPException(
                    status_code=400,
                    detail="WMS style is not authorized for this layer",
                )
            try:
                authorization.validate_parameters(operation, normalized_query)
                if requested_style in VECTOR_FOCUS_STYLES:
                    if not is_vector_highlight or resolve_focus_id is None or "vector_style" in normalized_query:
                        raise PublishedLayerRequestError("Inspection requires one native feature and a fixed style")
                    display_id = await resolve_focus_id(authorization, normalized_query["featureid"])
                    query_entries = [(key, display_id if key.lower() == "featureid" else value)
                                     for key, value in query_entries]
                if (
                    operation == "getfeatureinfo"
                    and getattr(request.state, "vector_feature_bounds_only", False)
                ):
                    if "vector_feature_bounds" not in normalized_query:
                        query_entries.append(("vector_feature_bounds", "true"))
                        normalized_query["vector_feature_bounds"] = "true"
                    # Only the proxy can request this private formatter option.
                    query_entries.append(("omit_point_bounds", "true"))
                query_entries = authorization.prepare_query(operation, query_entries)
            except PublishedLayerRequestError as error:
                raise HTTPException(status_code=400, detail=str(error)) from error

        forwarded_headers = geoserver_forward_headers(request)
        try:
            if operation in {"getmap", "getfeatureinfo"}:
                # Include the prepared query so server-owned vector filters and
                # every forwarded header remain part of the response identity.
                layer_request_key = json.dumps(
                    [
                        internal_wms_url,
                        sorted((name.lower(), value) for name, value in query_entries),
                        sorted(forwarded_headers.items()),
                    ]
                )
                async def send_layer_request() -> httpx2.Response:
                    """Retain source files for the admitted map or inspection HTTP operation.

                    Returns:
                        Completed upstream response under the shared render queue.

                    Raises:
                        httpx2.RequestError: If GeoServer cannot be reached.
                        HTTPException: If layer resources can no longer be prepared.
                    """
                    async with use_layers(layer_names, request) if use_layers else nullcontext():
                        if any(name.lower() == "sld_body" or (name.lower() == "cql_filter" and len(value) > 1024) for name, value in query_entries):
                            return await geoserver_client.post(
                                internal_wms_url,
                                data=dict(query_entries),
                                headers=forwarded_headers,
                            )
                        return await geoserver_client.get(
                            internal_wms_url,
                            params=query_entries,
                            headers=forwarded_headers,
                        )

                queued_request = render_queue.run(
                    send_layer_request,
                    request_key=layer_request_key,
                )
                if operation == "getmap":
                    result = await forward_geoserver_get_map(
                        request,
                        queued_request,
                        get_map_request_tracker,
                    )
                    if private:
                        result.headers["Cache-Control"] = "private, no-store"
                    return result
                geoserver_response = await forward_geoserver_feature_info(
                    request, queued_request
                )
            else:
                async with use_layers(layer_names, request) if use_layers else nullcontext():
                    if any(name.lower() == "sld_body" or (name.lower() == "cql_filter" and len(value) > 1024) for name, value in query_entries):
                        geoserver_response = await geoserver_client.post(
                            internal_wms_url, data=dict(query_entries), headers=forwarded_headers,
                        )
                    else:
                        geoserver_response = await geoserver_client.get(
                            internal_wms_url, params=query_entries, headers=forwarded_headers,
                        )
        except httpx2.RequestError as error:
            raise HTTPException(
                status_code=502,
                detail="The rendering service is unavailable",
            ) from error

        if operation == "getfeatureinfo" and geoserver_response.is_success:
            response_media_type = geoserver_response.headers.get(
                "content-type",
                "",
            ).partition(";")[0].strip().lower()
            expected_media_type = (
                "application/vnd.eolab.feature-info+json"
                if normalized_query.get("vector_feature_bounds") == "true"
                else "application/json"
            )
            if response_media_type != expected_media_type:
                raise HTTPException(
                    status_code=502,
                    detail="The rendering service returned invalid feature information",
                )
            if len(geoserver_response.content) > MAX_FEATURE_INFO_RESPONSE_BYTES:
                raise HTTPException(
                    status_code=502,
                    detail="The rendering service returned too much feature information",
                )
            if "vector_calculated_fields" in normalized_query:
                try:
                    content = authorization.prepare_feature_info(
                        geoserver_response.content, normalized_query
                    )
                except PublishedLayerRequestError as error:
                    raise HTTPException(502, str(error)) from error
                if len(content) > MAX_FEATURE_INFO_RESPONSE_BYTES:
                    raise HTTPException(
                        502,
                        "The rendering service returned too much feature information",
                    )
                geoserver_response = httpx2.Response(
                    200,
                    content=content,
                    headers={
                        "Content-Type": "application/json",
                        "Cache-Control": "no-store",
                    },
                )

        if (
            operation == "getcapabilities"
            and geoserver_response.is_success
            and hidden_layer
        ):
            try:
                document = ElementTree.fromstring(geoserver_response.content)
                removed_private_layer = False
                for parent in document.iter():
                    for child in list(parent):
                        if child.tag.rsplit("}", 1)[-1] != "Layer":
                            continue
                        names = (
                            element.text
                            for element in child
                            if element.tag.rsplit("}", 1)[-1] == "Name"
                        )
                        if any(name and hidden_layer(name) for name in names):
                            parent.remove(child)
                            removed_private_layer = True
                if removed_private_layer:
                    geoserver_response = httpx2.Response(
                        200,
                        content=ElementTree.tostring(document, encoding="utf-8"),
                        headers={
                            "Content-Type": "application/xml",
                            "Cache-Control": "no-store",
                        },
                    )
            except ElementTree.ParseError as error:
                raise HTTPException(
                    502, "The rendering service returned invalid capabilities."
                ) from error
        result = safe_geoserver_response(geoserver_response)
        if (
            operation == "getfeatureinfo"
            and geoserver_response.is_success
            and normalized_query.get("vector_feature_bounds") == "true"
        ):
            # The queue can share the upstream response between callers. Only
            # normalize this caller's new response, after any UTF-8 re-encoding.
            _, separator, parameters = result.headers["content-type"].partition(";")
            result.headers["content-type"] = f"application/json{separator}{parameters}"
        if private:
            result.headers["Cache-Control"] = "private, no-store"
        return result

    return router

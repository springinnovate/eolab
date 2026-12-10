"""Shared data builders for application integration tests."""

import asyncio
from collections.abc import Callable
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit
from urllib.request import url2pathname

from fastapi import FastAPI
import httpx2
import rasterio
from rasterio.transform import from_origin
from starlette.types import Message, Scope

from eolab_app.raster.source_identity import RasterSourceIdentity


async def public_fixture_item(collection: str, item: str) -> dict[str, Any]:
    """Return the ordinary public policy for synthetic inputs in isolated calculation tests.

    Args:
        collection: Requested fixture collection.
        item: Requested fixture item.

    Returns:
        A public item with the fixture's data asset.
    """
    return {
        "collection": collection,
        "id": item,
        "properties": {},
        "assets": {"data": {}},
    }


TEST_GEOTIFF_ITEM_ID = "geotiff-0123456789abcdef01234567"
RASTER_STYLE_ENVIRONMENT_ERROR = (
    "env requires ordered finite min, med, and max values, six-digit hex "
    "colors for cmin, cmed, and cmax, and opacities from 0 through 1 "
    "for amin, amed, and amax"
)
VALID_GEOSERVER_METRICS = """
eolab_jvm_heap_used_bytes 268435456
eolab_jvm_heap_committed_bytes 536870912
eolab_jvm_heap_max_bytes 1073741824
eolab_jvm_process_cpu_load_ratio 0.125
jvm_gc_collection_seconds_count{gc="G1 Concurrent GC"} 10
jvm_gc_collection_seconds_sum{gc="G1 Concurrent GC"} 0.056
jvm_gc_collection_seconds_count{gc="G1 Old Generation"} 0
jvm_gc_collection_seconds_sum{gc="G1 Old Generation"} 0.0
jvm_gc_collection_seconds_count{gc="G1 Young Generation"} 32
jvm_gc_collection_seconds_sum{gc="G1 Young Generation"} 0.305
eolab_jvm_live_threads 42
eolab_jvm_uptime_seconds 3600.5
""".strip()


class GeoServerPublicationMock:
    """Model clean creation and complete publication reconciliation.

    Args:
        resource_name: Stable GeoServer store, coverage, and layer name.
        on_create: Optional callback invoked during the external GeoTIFF PUT.

    Attributes:
        requests: Ordered GeoServer REST requests handled by the mock.
        complete: Whether the store, coverage, and layer currently exist.
    """

    def __init__(
        self,
        resource_name: str = TEST_GEOTIFF_ITEM_ID,
        on_create: Callable[[], None] | None = None,
    ) -> None:
        """Create an initially clean GeoServer publication mock.

        Args:
            resource_name: Stable GeoServer store, coverage, and layer name.
            on_create: Optional callback invoked during external publication.

        Returns:
            None.
        """
        self.resource_name = resource_name
        self.on_create = on_create
        self.requests: list[httpx2.Request] = []
        self.complete = False

    def __call__(self, request: httpx2.Request) -> httpx2.Response:
        """Handle one publication REST request through the state contract.

        Args:
            request: GeoServer REST request issued by the application.

        Returns:
            Exact response for clean creation or complete reconciliation.

        Raises:
            AssertionError: If the application issues an unsupported request.
        """
        self.requests.append(request)
        path = request.url.path
        if request.method == "GET":
            if path.endswith("/workspaces/eolab.json"):
                return httpx2.Response(200)
            if path.endswith("/styles/dynamic-raster.sld"):
                return httpx2.Response(200)
            if path.endswith(
                f"/coveragestores/{self.resource_name}.json"
            ):
                return httpx2.Response(200 if self.complete else 404)
            if path.endswith(
                f"/coverages/{self.resource_name}.json"
            ):
                return httpx2.Response(200 if self.complete else 404)
            if path.endswith(f"/layers/{self.resource_name}.json"):
                return httpx2.Response(200 if self.complete else 404)
        if request.method == "PUT" and path.endswith("/external.geotiff"):
            if self.on_create is not None:
                self.on_create()
            self.complete = True
            return httpx2.Response(201)
        if request.method == "PUT" and path.endswith(
            f"/layers/{self.resource_name}.xml"
        ):
            return httpx2.Response(200)
        if request.method == "PUT" and path.endswith(
            f"/gwc/rest/layers/eolab:{self.resource_name}.xml"
        ):
            return httpx2.Response(200)
        raise AssertionError(f"Unexpected GeoServer request: {request}")


def mounted_geotiff_item(
    asset_href: str,
    asset_media_type: str = "image/tiff; application=geotiff",
) -> dict[str, object]:
    """Build the scanner-owned STAC Item contract used by rendering tests.

    Args:
        asset_href: URI exposed by the Item's data asset.
        asset_media_type: Media type exposed by the data asset.

    Returns:
        A minimal mounted-GeoTIFF STAC Item.
    """
    source_uri = urlsplit(asset_href)
    source_path = (
        Path(url2pathname(source_uri.path))
        if source_uri.scheme == "file"
        else None
    )
    source_identity = (
        RasterSourceIdentity.read(source_path).to_catalog()
        if source_path is not None and source_path.is_file()
        else [0, 0, 0, 0]
    )
    return {
        "type": "Feature",
        "id": TEST_GEOTIFF_ITEM_ID,
        "collection": "eolab-mounted-geotiffs",
        "bbox": [-123.0, 48.0, -122.0, 49.0],
        "geometry": {
            "type": "Polygon",
            "coordinates": [
                [
                    [-123.0, 48.0],
                    [-122.0, 48.0],
                    [-122.0, 49.0],
                    [-123.0, 49.0],
                    [-123.0, 48.0],
                ]
            ],
        },
        "properties": {"datetime": "2025-01-01T00:00:00Z"},
        "assets": {
            "data": {
                "href": asset_href,
                "type": asset_media_type,
                "roles": ["data"],
                "eolab:source": {
                    "source_signature": source_identity,
                },
            }
        },
    }


def write_geotiff(path: Path) -> None:
    """Create a minimal prepared GeoTIFF for integration tests.

    Args:
        path: Destination path for the GeoTIFF.

    Returns:
        None.
    """
    path.parent.mkdir(parents=True, exist_ok=True)
    with rasterio.open(
        path,
        "w",
        driver="GTiff",
        width=1,
        height=1,
        count=1,
        dtype="uint8",
        crs="EPSG:4326",
        transform=from_origin(-123, 49, 1, 1),
    ):
        pass


async def post_until_disconnect(
    app: FastAPI, path: str, payload: dict[str, Any], disconnect: asyncio.Event
) -> int:
    """Send a JSON POST and deliver an ASGI disconnect when the test signals it.

    Args:
        app: Production application serving the request.
        path: Request route in the application.
        payload: JSON body sent to the route.
        disconnect: Signal to close the browser connection.

    Returns:
        The final HTTP status emitted by the route.
    """
    request = httpx2.Request("POST", f"https://testserver{path}", json=payload)
    return await send_until_disconnect(app, request, disconnect)


async def send_until_disconnect(
    app: FastAPI, request: httpx2.Request, disconnect: asyncio.Event
) -> int:
    """Send an HTTP request with its body, headers and cookies, then signal disconnect.

    Args:
        app: Application serving the request.
        request: Prepared HTTP request delivered in a single ASGI body message.
        disconnect: Signal to close the connection while the route is running.

    Returns:
        The HTTP status emitted by the application.
    """
    body = await request.aread()
    messages: asyncio.Queue[Message] = asyncio.Queue()
    messages.put_nowait({"type": "http.request", "body": body, "more_body": False})
    status = 0

    async def receive() -> Message:
        """Return the request body first, then the signaled client disconnect."""
        if not messages.empty():
            return messages.get_nowait()
        await disconnect.wait()
        return {"type": "http.disconnect"}

    async def send(message: Message) -> None:
        """Record the HTTP status returned to the disconnecting client.

        Args:
            message: Outgoing ASGI response message.
        """
        nonlocal status
        if message["type"] == "http.response.start":
            status = message["status"]

    scope: Scope = {
        "type": "http",
        "asgi": {"version": "3.0"},
        "http_version": "1.1",
        "scheme": request.url.scheme,
        "method": request.method,
        "path": request.url.path,
        "query_string": request.url.query,
        "headers": [(key.lower(), value) for key, value in request.headers.raw],
    }
    await app(scope, receive, send)
    return status

"""Temporary output publication through ordinary GeoServer, WMS and composite routes."""

import asyncio
from collections.abc import Awaitable, Callable
from functools import partial
from multiprocessing import active_children
import os
from pathlib import Path
import time
from typing import Any
from unittest.mock import AsyncMock

import httpx2
import pytest
import rasterio
from fastapi import FastAPI, HTTPException, Request, Response
from fastapi.testclient import TestClient

from eolab_app.diagnostics.tracker import GetMapRequestTracker
from eolab_app.raster.errors import RasterPublicationError
from eolab_app.raster.geoserver import GeoServerRasterPublisher
from eolab_app.raster.publication import (
    RasterPublicationService,
    temporary_raster_source,
)
from eolab_app.raster.sources import PublishedRasterRegistry
from eolab_app.raster.source_access import RasterSourceAccess
from eolab_app.rendering.composite import CompositeMapRenderingService
from eolab_app.rendering.render_queue import GeoServerRenderQueue
from eolab_app.rendering.errors import PublishedLayerNotAuthorizedError
from eolab_app.routes.rasters import create_raster_feature
from eolab_app.routes.wms_proxy import create_wms_proxy_router
from eolab_app.routes.composite_map import create_composite_map_router
from eolab_app.source_files import SourceFileError
from eolab_jobs.scheduling import RequestSlots
from raster_source_support import LocalReadSlots
from app_support import post_until_disconnect
from test_raster_source_access import FileAuthority, PRIVATE, write_source
from test_composite_map import _tile_url

ENV = "min:0;med:8;max:16;cmin:#000000;cmed:#888888;cmax:#ffffff;amin:1;amed:1;amax:1"


class OutputGeoServer:
    """Emulate only external GeoServer REST state and tile responses for boundary tests."""

    def __init__(self) -> None:
        """Start without private coverage stores and record all upstream requests."""
        self.names: set[str] = set()
        self.requests: list[httpx2.Request] = []
        self.fail_delete = False
        self.fail_configure = False

    def __call__(self, request: httpx2.Request) -> httpx2.Response:
        """Respond to publication, discovery, cleanup and ordinary map rendering.

        Args:
            request: Authenticated REST or internal WMS request.

        Returns:
            Controlled external response with no application behavior mocked.
        """
        self.requests.append(request)
        path = request.url.path
        if path in {"/geoserver/wms", "/geoserver/eolab/wms"}:
            if request.url.params.get("request", "").lower() == "getcapabilities":
                assert path == "/geoserver/eolab/wms"
                layers = "".join(
                    f"<Layer><Name>eolab:{name}</Name></Layer>" for name in self.names
                )
                return httpx2.Response(
                    200,
                    content=f"<WMS_Capabilities><Capability><Layer><Layer><Name>eolab:catalog</Name></Layer>{layers}</Layer></Capability></WMS_Capabilities>",
                    headers={"Content-Type": "application/xml"},
                )
            assert path == "/geoserver/wms"
            return httpx2.Response(
                200,
                content=b"tile",
                headers={"Content-Type": "image/png", "Cache-Control": "max-age=3600"},
            )
        if path.endswith("/coveragestores.json"):
            return httpx2.Response(
                200,
                json={
                    "coverageStores": {
                        "coverageStore": [{"name": name} for name in sorted(self.names)]
                    }
                },
            )
        if request.method == "DELETE":
            if self.fail_delete:
                return httpx2.Response(503)
            if "/coveragestores/" in path:
                self.names.discard(path.rsplit("/", 1)[-1])
            return httpx2.Response(200)
        if path.endswith("/external.geotiff"):
            self.names.add(path.split("/coveragestores/")[1].split("/")[0])
            return httpx2.Response(201)
        if request.method == "PUT":
            if self.fail_configure and "/gwc/rest/layers/" in path:
                return httpx2.Response(503)
            return httpx2.Response(200)
        if path.endswith("/workspaces/eolab.json") or path.endswith(
            "/styles/dynamic-raster.sld"
        ):
            return httpx2.Response(200)
        name = path.rsplit("/", 1)[-1].removesuffix(".json")
        return httpx2.Response(200 if name in self.names else 404)


def test_repeat_pin_publication_reuses_only_recent_complete_configuration(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Recheck live resources and retry missing, expired or failed pin setup.

    Args:
        tmp_path: Isolated saved raster directory.
        monkeypatch: Control elapsed time without sleeping.
    """
    upstream = OutputGeoServer()
    name = "pin_" + "a" * 32
    path = tmp_path / "data.tif"
    now = 100.0
    monkeypatch.setattr(
        "eolab_app.raster.geoserver.monotonic", lambda: now, raising=False
    )

    async def exercise() -> None:
        """Open the same layer repeatedly through a single GeoServer adapter."""
        nonlocal now
        async with httpx2.AsyncClient(
            transport=httpx2.MockTransport(upstream)
        ) as client:
            publisher = GeoServerRasterPublisher(client, "http://geoserver/geoserver")

            async def writes() -> int:
                """Return the number of configuration writes for this open."""
                upstream.requests.clear()
                await publisher.publish(name, path, advertised=False)
                return sum(r.method == "PUT" for r in upstream.requests)

            assert await writes() == 4
            assert await writes() == 0
            assert len(upstream.requests) == 5
            upstream.names.clear()
            assert await writes() == 4
            now += 61
            upstream.fail_configure = True
            with pytest.raises(RasterPublicationError):
                await writes()
            upstream.fail_configure = False
            assert await writes() == 3
            assert await writes() == 0
            publisher = GeoServerRasterPublisher(client, "http://geoserver/geoserver")
            assert await writes() == 3
            upstream.fail_delete = True
            with pytest.raises(RasterPublicationError):
                await publisher.remove(name)
            assert await writes() == 3
            upstream.fail_delete = False
            await publisher.remove(name)
            assert await writes() == 4

    asyncio.run(exercise())


def attach_output_rendering(
    app: FastAPI,
    sources: RasterSourceAccess,
    available: Callable[[str, str], Awaitable[bool]],
    session_owner: Callable[[Request, Response], str],
    upstream: OutputGeoServer,
    slots: RequestSlots,
) -> tuple[RasterPublicationService, PublishedRasterRegistry]:
    """Compose the real publication, WMS and tile services with external HTTP replaced.

    Args:
        app: Test HTTP application.
        sources: Real owner-checked original source resolver.
        available: Authoritative result-lifetime callback.
        session_owner: Server-side session identity boundary.
        upstream: External GeoServer REST and WMS responses.
        slots: Native metadata capacity shared with other readers in this test.

    Returns:
        Publication lifecycle and ordinary raster registry.
    """
    client = httpx2.AsyncClient(transport=httpx2.MockTransport(upstream))
    registry = PublishedRasterRegistry()
    publication = RasterPublicationService(
        None,
        None,
        GeoServerRasterPublisher(client, "http://geoserver/geoserver"),
        registry,
        slots,
        source_access=sources,
        source_available=available,
    )
    app.include_router(
        create_raster_feature(publication, registry, session_owner).router
    )

    async def authorize(names: tuple[str, ...], request: Request) -> bool:
        """Check the requesting owner before any normal tile cache or upstream read.

        Args:
            names: Server-issued layer names.
            request: Browser request with session identity.

        Returns:
            Whether this response requires private cache headers.

        Raises:
            HTTPException: When access or lifetime rejects a temporary layer.
        """
        try:
            return await publication.authorize_layers(
                names, session_owner(request, Response())
            )
        except SourceFileError as error:
            raise HTTPException(
                error.status, str(error), headers={"Cache-Control": "private, no-store"}
            ) from error

    tracker = GetMapRequestTracker(2)
    queue = GeoServerRenderQueue(2)
    app.include_router(
        create_wms_proxy_router(
            client,
            "http://geoserver/geoserver",
            (registry,),
            tracker,
            queue,
            authorize_layers=authorize,
            hidden_layer=lambda name: temporary_raster_source(name) is not None,
        )
    )
    app.include_router(
        create_composite_map_router(
            CompositeMapRenderingService((registry,)),
            client,
            "http://geoserver/geoserver",
            tracker,
            queue,
            authorize_layers=authorize,
        )
    )
    return publication, registry


def plan_request(layer_name: str) -> dict[str, Any]:
    """Build the standard raster composite descriptor.

    Args:
        layer_name: Returned WMS publication identity.

    Returns:
        Ordinary style and opacity request shared by all raster sources.
    """
    return {
        "layers": [
            {
                "layerName": layer_name,
                "styleName": "dynamic-raster",
                "styleEnvironment": ENV,
                "opacity": 1,
            }
        ]
    }


def map_query(layer_name: str) -> dict[str, str]:
    """Build an ordinary direct WMS tile query.

    Args:
        layer_name: Returned WMS layer identity.

    Returns:
        Valid normal raster style and tile parameters.
    """
    return dict(
        service="WMS",
        request="GetMap",
        layers=layer_name,
        styles="dynamic-raster",
        env=ENV,
        format="image/png",
        transparent="true",
        version="1.3.0",
        crs="EPSG:3857",
        bbox="0,0,256,256",
        width="256",
        height="256",
    )


def test_outputs_reuse_tiles_with_owner_expiry_and_retryable_cleanup(
    tmp_path: Path,
) -> None:
    """Use normal publication and cached tiles while rejecting foreign and expired access.

    Args:
        tmp_path: Isolated original raster storage.
    """
    authority = FileAuthority(write_source(tmp_path / "original.tif"))
    upstream = OutputGeoServer()
    app = FastAPI()

    async def available(run: str, file: str) -> bool:
        """Report controlled lifetime, preserving the real file for cleanup assertions.

        Args:
            run: Previously published run ID.
            file: Previously published file ID.

        Returns:
            Whether the controlled output is still available.
        """
        assert (run, file) == (PRIVATE["jobId"], PRIVATE["artifactId"])
        return authority.ready

    publication, registry = attach_output_rendering(
        app,
        RasterSourceAccess(None, authority.files()),
        available,
        lambda request, response: request.headers.get("Owner", "owner"),
        upstream,
        LocalReadSlots(1),
    )
    with TestClient(app) as client:
        unchanged = client.get(
            "/geoserver/eolab/wms",
            params={"service": "WMS", "request": "GetCapabilities"},
        )
        assert (
            unchanged.content
            == b"<WMS_Capabilities><Capability><Layer><Layer><Name>eolab:catalog</Name></Layer></Layer></Capability></WMS_Capabilities>"
        )
        assert unchanged.headers["x-content-type-options"] == "nosniff"
        published = client.post("/api/rendering/layers", json={"source": PRIVATE})
        assert published.status_code == 200, published.text
        layer = published.json()["layerName"]
        assert str(authority.path) not in published.text
        assert layer == f"eolab:model_{PRIVATE['jobId']}_{PRIVATE['artifactId']}"
        assert not authority.leases
        assert any(
            request.method == "PUT" and b'"advertised":false' in request.content
            for request in upstream.requests
        )
        assert any(
            request.url.path.endswith("external.geotiff")
            and authority.path.as_uri().encode() in request.content
            for request in upstream.requests
        )
        capabilities = client.get(
            "/geoserver/eolab/wms",
            params={"service": "WMS", "request": "GetCapabilities"},
        )
        assert "eolab:catalog" in capabilities.text and layer not in capabilities.text
        assert capabilities.headers["x-content-type-options"] == "nosniff"
        assert capabilities.headers["cache-control"] == "no-store"
        direct = client.get("/geoserver/eolab/wms", params=map_query(layer))
        assert (
            direct.content == b"tile"
            and direct.headers["cache-control"] == "private, no-store"
        )
        response = client.post("/api/map-rendering/plans", json=plan_request(layer))
        assert response.status_code == 200, response.text
        tile = _tile_url(response.json()["wmsUrl"])
        for _ in range(2):
            rendered = client.get(tile)
            assert (
                rendered.content == b"tile"
                and rendered.headers["cache-control"] == "private, no-store"
            )
        composites = [
            request
            for request in upstream.requests
            if request.method == "POST" and request.url.path.endswith("/wms")
        ]
        assert len(composites) == 1  # The existing composite cache is reused.
        count = len(upstream.requests)
        for headers in ({"Owner": "foreign"},):
            assert (
                client.post(
                    "/api/rendering/layers", json={"source": PRIVATE}, headers=headers
                ).status_code
                == 404
            )
            assert (
                client.post(
                    "/api/map-rendering/plans",
                    json=plan_request(layer),
                    headers=headers,
                ).status_code
                == 404
            )
            assert client.get(tile, headers=headers).status_code == 404
            assert (
                client.get(
                    "/geoserver/eolab/wms", params=map_query(layer), headers=headers
                ).status_code
                == 404
            )
        assert len(upstream.requests) == count
        client.portal.call(publication.cleanup)
        assert upstream.names
        authority.ready = False
        assert client.get(tile).status_code == 409
        assert (
            client.get("/geoserver/eolab/wms", params=map_query(layer)).status_code
            == 409
        )
        upstream.fail_delete = True
        with pytest.raises(Exception):
            client.portal.call(publication.cleanup)
        assert upstream.names
        upstream.fail_delete = False
        client.portal.call(publication.cleanup)
        client.portal.call(publication.cleanup)
        assert not upstream.names and authority.path.exists()
        with pytest.raises(PublishedLayerNotAuthorizedError):
            registry.require_current(layer)
        deletes = [
            request for request in upstream.requests if request.method == "DELETE"
        ]
        assert any("/gwc/rest/layers/" in request.url.path for request in deletes)
        assert deletes[-1].url.params["purge"] == "none"
        assert deletes[-1].url.params["recurse"] == "true"


def _hold_open_raster(
    started: Path, release: Path, path: Path, target_crs: str | None = None
) -> dict[str, Any]:
    """Keep a real dataset open until its native reader exits or the test releases it.

    Args:
        started: Receives the PID after GDAL opens the private GeoTIFF.
        release: Allows a subsequent publication to complete its bounds read.
        path: Retained original selected by the source authority.
        target_crs: Unused optional projection accepted by the metadata reader.

    Returns:
        The actual bounds needed to publish this EPSG:4326 fixture.
    """
    with rasterio.open(path) as raster:
        pending = started.with_suffix(".tmp")
        pending.write_text(str(os.getpid()), encoding="ascii")
        pending.replace(started)
        while not release.exists():
            time.sleep(0.01)
        return {"bounds": list(raster.bounds)}


def test_disconnect_stops_publication_reader_before_releasing_private_source(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Disconnect inside GDAL and publish the same result again after the child exits.

    Args:
        tmp_path: Immutable GeoTIFF and the reader's synchronization files.
        monkeypatch: Hold the native metadata reader immediately after the file opens.
    """
    authority = FileAuthority(write_source(tmp_path / "result.tif"))
    upstream = OutputGeoServer()
    app = FastAPI()
    attach_output_rendering(
        app,
        RasterSourceAccess(None, authority.files()),
        AsyncMock(return_value=True),
        lambda request, response: "owner",
        upstream,
        LocalReadSlots(1),
    )
    started, release = tmp_path / "opened", tmp_path / "release"
    reader = partial(_hold_open_raster, started, release)
    monkeypatch.setattr("eolab_app.raster.source_access.describe_raster_data", reader)

    async def exercise() -> None:
        """Observe the active process and source lease through a real ASGI disconnect."""
        disconnect = asyncio.Event()
        request = asyncio.create_task(
            post_until_disconnect(
                app, "/api/rendering/layers", {"source": PRIVATE}, disconnect
            )
        )
        try:
            async with asyncio.timeout(15):
                while not started.exists():
                    await asyncio.sleep(0.01)
                pid = int(started.read_text(encoding="ascii"))
                assert pid in {child.pid for child in active_children()}
                assert len(authority.leases) == 1
                disconnect.set()
                assert await request == 499
                assert pid not in {child.pid for child in active_children()}
                assert not authority.leases
                assert not upstream.requests
        finally:
            release.touch()
            disconnect.set()
            await request
        async with httpx2.AsyncClient(
            transport=httpx2.ASGITransport(app), base_url="https://testserver"
        ) as http:
            response = await http.post(
                "/api/rendering/layers", json={"source": PRIVATE}
            )
            assert response.status_code == 200, response.text
            assert response.json() == {
                "layerName": f"eolab:model_{PRIVATE['jobId']}_{PRIVATE['artifactId']}",
                "bbox": [-2, -2, 2, 2],
            }
            assert not authority.leases

    asyncio.run(exercise())

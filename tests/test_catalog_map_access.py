"""Exercise mounted-layer access at the public map and Catalog HTTP boundaries."""

import asyncio
from pathlib import Path
from queue import SimpleQueue
from typing import Any
from unittest.mock import AsyncMock, patch

import httpx2
import pytest
import rasterio
from fastapi.testclient import TestClient

from eolab_app.catalog.folder_access import RULES_KEY, FolderRule
from eolab_app.catalog.pgstac import PgStacCatalogDatabase
from eolab_app.catalog.raster_pins import PinRecord, RasterPinCatalog
from eolab_app.catalog.rule_cache import CatalogRuleCache
from eolab_app.catalog.vector_contract import CatalogVectorRequest
from eolab_app.catalog_keys import SESSION_COOKIE, CatalogKeyStore
from eolab_app.main import create_app
from eolab_app.processing.pinned_grid import write_pin_grid
from eolab_app.raster.catalog_contract import GEOTIFF_MEDIA_TYPE
from eolab_app.vector.catalog import StacVectorCatalog
from raster_source_support import local_request_slots
from test_composite_map import _tile_url
from test_raster_source_access import write_source
from test_temporary_raster_publication import OutputGeoServer, map_query, plan_request


@pytest.mark.parametrize("saved_raster", [False, True])
def test_published_raster_reuses_rules_but_rechecks_the_visitor(
    configured_environment: None,
    local_request_slots: None,
    saved_raster: bool,
    tmp_path: Path,
    version_file_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Serve direct and composite tiles without repeating the publication read.

    Args:
        configured_environment: Isolated application settings.
        local_request_slots: Local capacity for reading the saved raster's bounds.
        saved_raster: Read the original dataset or a published copy governed by it.
        tmp_path: Temporary mount for the catalog source.
        version_file_path: Application version fixture.
        monkeypatch: Set the mount and control live visitor grants.
    """
    monkeypatch.setenv("SCAN_MOUNT_PATH", str(tmp_path))
    source = tmp_path / "basins.tif"
    source.touch()
    item_id = "geotiff-0123456789abcdef01234567"
    collection = "eolab-mounted-geotiffs"
    rule = FolderRule(groups=("basins",)).model_dump(mode="json")
    item: dict[str, Any] = {
        "collection": collection,
        "id": item_id,
        "bbox": [0, 0, 1, 1],
        "properties": {},
        "assets": {
            "data": {
                "href": source.as_uri(),
                "roles": ["data"],
                "type": GEOTIFF_MEDIA_TYPE,
                RULES_KEY: [rule],
            },
        },
    }
    grants = {"holder": frozenset({"basins"})}
    monkeypatch.setattr(
        CatalogKeyStore,
        "active_groups",
        lambda self, token: grants.get(token, frozenset()),
    )
    reads: list[str] = []
    status = 200

    def catalog(request: httpx2.Request) -> httpx2.Response:
        """Record a STAC read for the current publication.

        Args:
            request: Internal request for one authoritative item.

        Returns:
            The controlled Catalog response for this read.
        """
        reads.append(request.url.path)
        return httpx2.Response(status, json=item)

    upstream = OutputGeoServer()
    publication: dict[str, Any] = {"collectionId": collection, "itemId": item_id}
    headers = {}
    if saved_raster:
        pins = RasterPinCatalog(tmp_path / "vector-uploads" / ".raster-pins")
        with rasterio.open(write_source(tmp_path / "projected.tif"), "r+") as original:
            original.crs = "EPSG:3857"
            original.transform = rasterio.transform.from_origin(0, 4000, 1000, 1000)
        with pins.stage() as directory:
            result: SimpleQueue[dict[str, Any]] = SimpleQueue()
            write_pin_grid(result, (tmp_path / "projected.tif",), directory)
            grid = result.get_nowait()
            assert grid["bounds"] == pytest.approx([0, 0, 0.03593261, 0.03593261])
            pin_id = pins.admit(
                directory,
                PinRecord(
                    owner=None,
                    expires=None,
                    datasets=((collection, item_id),),
                    metadata={"grid": grid},
                ),
            )
        publication = {"source": {"kind": "pinnedRaster", "pinId": pin_id}}
        headers = {"X-EOLab-Processing": "1"}
        monkeypatch.setattr(
            "eolab_app.raster.publication.read_raster_metadata",
            AsyncMock(side_effect=AssertionError("Reopened a verified pin grid")),
        )
    app = create_app(
        version_file_path,
        catalog_transport=httpx2.MockTransport(catalog),
        geoserver_transport=httpx2.MockTransport(upstream),
    )
    with TestClient(app, base_url="https://site.test") as browser:
        browser.cookies.set(SESSION_COOKIE, "holder")
        published = browser.post(
            "/api/rendering/layers",
            json=publication,
            headers=headers,
        )
        assert published.status_code == 200, published.text
        if saved_raster:
            assert published.json()["bbox"] == grid["bounds"]
        layer = published.json()["layerName"]
        plan = browser.post(
            "/api/map-rendering/plans", json=plan_request(layer), headers=headers
        )
        assert plan.status_code == 200, plan.text
        tile = _tile_url(plan.json()["wmsUrl"])
        direct = "/geoserver/eolab/wms"
        assert browser.get(direct, params=map_query(layer)).content == b"tile"
        first = browser.get(tile)
        assert first.content == b"tile"
        assert first.headers["cache-control"] == "private, no-store"
        rendered = len(upstream.requests)
        assert browser.get(tile).content == b"tile"
        browser.cookies.set(SESSION_COOKIE, "other")
        assert browser.get(tile).status_code == 403
        browser.cookies.set(SESSION_COOKIE, "holder")
        grants.clear()
        assert browser.get(tile).status_code == 403
        assert browser.get(direct, params=map_query(layer)).status_code == 403
        assert len(upstream.requests) == rendered
        assert reads == [f"/collections/{collection}/items/{item_id}"]

        # Even an aborted scan may have changed the authoritative Catalog.
        monkeypatch.setattr(
            PgStacCatalogDatabase,
            "existing_item_keys",
            AsyncMock(side_effect=RuntimeError("scan unavailable")),
        )
        assert browser.post("/api/scans").status_code == 202
        assert browser.get("/api/scans/current").json()["state"] == "failed"
        status = 503
        assert browser.get(tile).status_code == 503
        status = 404
        assert browser.get(tile).status_code == (404 if saved_raster else 403)
        assert len(upstream.requests) == rendered
        status = 200
        del item["assets"]["data"][RULES_KEY]
        assert browser.get(tile).content == b"tile"
        assert browser.get(tile).content == b"tile"
        assert len(reads) == 4


def test_vector_publication_read_and_assessment_use_the_same_rules() -> None:
    """Reuse a validated vector read, then reload after an assessment write."""

    async def exercise() -> None:
        """Check public and replaced dataset policies through the vector adapter."""
        identity = ("eolab-mounted-vectors", "basins")
        request = CatalogVectorRequest(collectionId=identity[0], itemId=identity[1])
        item = {"collection": identity[0], "id": identity[1], "properties": {}}
        replacement = {
            **item,
            "properties": {RULES_KEY: [FolderRule().model_dump(mode="json")]},
        }
        lookup = AsyncMock(return_value=replacement)
        cache = CatalogRuleCache(lookup)
        transport = httpx2.MockTransport(lambda req: httpx2.Response(200, json=item))
        async with httpx2.AsyncClient(transport=transport) as client:
            catalog = StacVectorCatalog(client, "http://catalog", cache)
            await catalog.get_item(request)
            before = await cache.for_layer(identity)
            assert before and not await before.require("view")
            lookup.assert_not_awaited()
            with patch("psycopg.AsyncConnection.connect", new_callable=AsyncMock):
                await catalog.save_assessment(request, {"eligible": True})
            after = await cache.for_layer(identity)
            assert after and not await after.can_download()
            lookup.assert_awaited_once_with(*identity)

    asyncio.run(exercise())


def test_concurrent_tiles_share_a_cold_read_and_discard_obsolete_rules() -> None:
    """A late response cannot undo invalidation or populate the cache during a write."""

    async def exercise() -> None:
        """Start a tile burst, change the dataset mid-read, then withdraw it."""
        key = ("eolab-mounted-vectors", "basins")
        item = {"collection": key[0], "id": key[1]}
        started = asyncio.Event()
        release = asyncio.Event()
        calls = 0

        async def read(collection: str, item_id: str) -> dict[str, Any] | None:
            """Delay the first response across a write.

            Args:
                collection: Requested collection identifier.
                item_id: Requested dataset identifier.

            Returns:
                Public data first, then guarded data, then a missing item.
            """
            nonlocal calls
            calls += 1
            if calls == 1:
                started.set()
                await release.wait()
                return item
            return (
                None
                if calls > 2
                else {
                    "collection": collection,
                    "id": item_id,
                    "properties": {RULES_KEY: [FolderRule().model_dump(mode="json")]},
                }
            )

        cache = CatalogRuleCache(read)
        revision = cache.revision
        tiles = asyncio.gather(*(cache.for_layer(key) for _ in range(8)))
        await asyncio.wait_for(started.wait(), timeout=5)
        with cache.writing():
            release.set()
        for rules in await asyncio.wait_for(tiles, timeout=5):
            assert rules and not await rules.can_download()
        cache.remember(item, revision)
        current = await cache.for_layer(key)
        assert current and not await current.can_download()
        assert calls == 2

        with cache.writing():
            with cache.writing():
                cache.remember(item, cache.revision)
            cache.remember(item, cache.revision)
            assert await cache.for_layer(key) is None
        assert await cache.for_layer(key) is None

    asyncio.run(exercise())


def test_rule_cache_bounds_entries_and_distinguishes_collections() -> None:
    """Evict old item rules and keep same-named datasets in different collections distinct."""

    async def exercise() -> None:
        """Request the evicted identity again after filling a one-entry cache."""
        lookup = AsyncMock(return_value=None)
        cache = CatalogRuleCache(lookup, capacity=1)
        for collection in ("first", "second"):
            cache.remember({"collection": collection, "id": "source"}, cache.revision)
        assert await cache.for_layer(("second", "source")) is not None
        assert await cache.for_layer(("first", "source")) is None
        lookup.assert_awaited_once_with("first", "source")

    asyncio.run(exercise())

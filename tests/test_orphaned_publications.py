"""Verify publication cleanup against GeoServer's workspace REST contract."""

import asyncio
from pathlib import Path
from unittest.mock import AsyncMock, Mock
from uuid import UUID

import httpx2
import pytest

from eolab_app import main as application
from eolab_app.raster.geoserver import GeoServerRasterPublisher
from eolab_app.raster.publication import RasterPublicationService
from eolab_app.raster.sources import PublishedRasterRegistry
from eolab_app.rendering.errors import PublishedLayerNotAuthorizedError
from eolab_app.vector.errors import VectorPublicationError
from eolab_app.vector.geoserver import GeoServerVectorPublisher
from eolab_app.vector.publication import VectorPublicationService
from eolab_app.vector.sources import PublishedVectorRegistry


@pytest.mark.parametrize(
    ("prefix", "extension"),
    [("geotiff", ".tif"), ("geopackage", ".gpkg"), ("shapefile", ".shp")],
)
def test_only_missing_unowned_mounted_layers_are_removed(
    tmp_path: Path, prefix: str, extension: str
) -> None:
    """Protect catalogued, in-use, shared, out-of-mount and surviving files.

    Args:
        tmp_path: Temporary location of the scan mount.
        prefix: Scanner-generated publication family.
        extension: Original file extension for this family.
    """
    mount = tmp_path / "scan"
    mount.mkdir()
    existing = mount / ("still here" + extension)
    existing.write_bytes(b"keep")
    missing = mount / ("gone" + extension)
    names = [prefix + "-" + digit * 24 for digit in "abcdef"]
    stale, current, live, shared, outside, registered = names
    paths = {live: existing, outside: tmp_path / ("other" + extension)}
    raster = prefix == "geotiff"
    local = tmp_path / "mirror"
    local.mkdir()
    removable = [stale]
    lost, staging, wrong_shard = (prefix + "-" + digit * 24 for digit in "123")
    names.extend((lost, staging, wrong_shard))
    removable.append(lost)
    if raster:
        filename = "a" * 64 + ".tif"
        paths[lost] = local / "geotiffs" / "aa" / filename
        paths[staging] = local / "staging" / filename
        paths[wrong_shard] = local / "geotiffs" / "bb" / filename
    else:
        version = "a" * 64
        filename = "gone" + extension
        paths[lost] = local / "datasets" / "aa" / version / filename
        paths[staging] = local / "datasets" / ".staging" / version / filename
        paths[wrong_shard] = local / "datasets" / "bb" / version / filename
    store = "coverageStore" if raster else "dataStore"
    resource = "coverage" if raster else "featureType"
    parent = "/geoserver/rest/workspaces/eolab/" + store.lower() + "s"
    deleted: list[str] = []
    inspected: list[str] = []

    def respond(request: httpx2.Request) -> httpx2.Response:
        """Serve configured store metadata without opening a native source.

        Args:
            request: GeoServer or cache operation from the real adapter.

        Returns:
            Corresponding response for the simulated workspace.
        """
        path = request.url.path
        if request.method == "DELETE":
            deleted.append(path)
            if "/gwc/" not in path:
                assert request.url.params["recurse"] == "true"
                if raster:
                    assert request.url.params["purge"] == "none"
            return httpx2.Response(200)
        assert request.method == "GET"
        if path == parent + ".json":
            inventory = names + [stale + "_custom", "unmanaged", "upload_" + "a" * 32]
            return httpx2.Response(
                200, json={store + "s": {store: [{"name": n} for n in inventory]}}
            )
        name = path.removeprefix(parent + "/").split("/")[0].removesuffix(".json")
        assert name in names
        inspected.append(name)
        if path.endswith("/" + resource.lower() + "s.json"):
            layers = [{"name": name}]
            if name == shared:
                layers.append({"name": "other"})
            return httpx2.Response(200, json={resource + "s": {resource: layers}})
        source = paths.get(name, missing)
        if raster:
            return httpx2.Response(
                200, json={store: {"name": name, "type": "GeoTIFF", "url": source.as_uri()}}
            )
        params = (
            {"dbtype": "geopkg", "database": str(source), "read_only": "true", "immutable": "true"}
            if prefix == "geopackage"
            else {"url": source.as_uri(), "create spatial index": "false"}
        )
        entries = [{"@key": key, "$": value} for key, value in params.items()]
        return httpx2.Response(
            200, json={store: {"name": name, "connectionParameters": {"entry": entries}}}
        )

    async def reconcile() -> None:
        """Run a background sweep through the real publication service and adapter."""
        async with httpx2.AsyncClient(transport=httpx2.MockTransport(respond)) as client:
            url = "http://geoserver/geoserver"
            if raster:
                rasters = PublishedRasterRegistry()
                rasters.authorize("eolab:" + registered, ("collection", registered))
                service = RasterPublicationService(
                    Mock(),
                    Mock(),
                    GeoServerRasterPublisher(client, url, local_root=local),
                    rasters,
                    Mock(),
                )
            else:
                vectors = PublishedVectorRegistry()
                vectors.authorize(
                    "eolab:" + registered, Mock(), "vector-point",
                    catalog_item=("collection", registered),
                )
                service = VectorPublicationService(
                    Mock(), Mock(), GeoServerVectorPublisher(client, url, local_root=local),
                    vectors, count_slots=Mock()
                )
            adapter = GeoServerRasterPublisher if raster else GeoServerVectorPublisher
            publisher = adapter(client, url, local_root=local)
            assert await publisher.uses_local_versions({"a" * 64})
            assert not await publisher.uses_local_versions({"b" * 64})
            assert not deleted
            inspected.clear()
            await service.cleanup_mounted({current}, mount)

    asyncio.run(reconcile())
    assert current not in inspected
    assert deleted == [
        endpoint
        for name in removable
        for endpoint in (
            "/geoserver/gwc/rest/layers/eolab:" + name + ".xml",
            parent + "/" + name,
        )
    ]
    assert existing.read_bytes() == b"keep"


def test_upload_cleanup_retains_active_reads_and_retries_after_failure() -> None:
    """Expire a private upload during two reads and recover a failed cache deletion."""
    expired = UUID(int=1)
    current = UUID(int=2)
    name = "upload_" + expired.hex
    shared = "upload_" + UUID(int=3).hex
    registry = PublishedVectorRegistry()
    registry.authorize("eolab:" + name, Mock(), "vector-point")
    deletes: list[str] = []
    ready = False

    async def available(identifier: UUID) -> bool:
        """Check the simulated upload owner's inventory.

        Args:
            identifier: UUID recovered from a managed upload name.

        Returns:
            Whether the original is still available.
        """
        return identifier == current

    def respond(request: httpx2.Request) -> httpx2.Response:
        """Record attempts to unpublish an upload left across restarts.

        Args:
            request: Real GeoServer publisher request.

        Returns:
            Workspace inventory or the outcome of a deletion.
        """
        if request.method == "GET":
            if request.url.path.endswith("/featuretypes.json"):
                store = request.url.path.split("/")[-2]
                assert store in {name, shared}
                layers = [{"name": store}]
                if store == shared:
                    layers.append({"name": "custom"})
                return httpx2.Response(200, json={"featureTypes": {"featureType": layers}})
            names = [shared, name, "upload_" + current.hex, "upload_invalid", "custom"]
            return httpx2.Response(
                200, json={"dataStores": {"dataStore": [{"name": n} for n in names]}}
            )
        assert request.method == "DELETE"
        deletes.append(request.url.path)
        return httpx2.Response(200 if ready else 503)

    async def exercise() -> None:
        """Run concurrent read protection, offline cleanup and the successful retry."""
        nonlocal ready
        async with httpx2.AsyncClient(transport=httpx2.MockTransport(respond)) as client:
            publisher = GeoServerVectorPublisher(client, "http://geoserver/geoserver")
            service = VectorPublicationService(
                Mock(), Mock(), publisher, registry, count_slots=Mock(), upload_available=available
            )
            async with service.use_upload_layers({expired}):
                async with service.use_upload_layers({expired}):
                    await service.cleanup()
                await service.cleanup()
                assert not deletes
            with pytest.raises(VectorPublicationError):
                await service.cleanup()
            with pytest.raises(PublishedLayerNotAuthorizedError):
                registry.require_current("eolab:" + name)
            ready = True
            await service.cleanup()

    asyncio.run(exercise())
    cache = "/geoserver/gwc/rest/layers/eolab:" + name + ".xml"
    assert deletes == [cache, cache, "/geoserver/rest/workspaces/eolab/datastores/" + name]


@pytest.mark.parametrize("offline", [None, "catalog", "source", "raster", "vector"])
def test_mounted_inventory_runs_once_across_temporary_cleanup_passes(
    configured_environment: None,
    version_file_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    offline: str | None,
) -> None:
    """Check that two background passes share one catalog inventory or skip on failure.

    Args:
        configured_environment: Application configuration with isolated storage.
        version_file_path: Version supplied to the real application factory.
        monkeypatch: Accelerate the loop and simulate catalog responses.
        tmp_path: Isolated share for mid-inventory outages.
        offline: Which dependency is unavailable during the mounted cleanup.
    """
    inventory = AsyncMock(return_value=set())
    if offline == "catalog":
        inventory.side_effect = OSError("catalog offline")
    lost_during_inventory = offline in {"raster", "vector"}
    if offline == "source" or lost_during_inventory:
        monkeypatch.setenv("SCAN_MOUNT_PATH", str(tmp_path))
        monkeypatch.setenv("SCAN_CHECK_FILE", "reference.dat")
    if lost_during_inventory:
        check_file = tmp_path / "reference.dat"
        check_file.touch()
        publisher = (
            GeoServerRasterPublisher
            if offline == "raster"
            else GeoServerVectorPublisher
        )

        def disconnect(*_: object) -> tuple[str, ...]:
            """Return an apparent orphan after disconnecting the share.

            Args:
                *_: Catalog IDs and source path supplied by the service.

            Returns:
                An unregistered layer whose file appears to be missing.
            """
            check_file.unlink()
            return ("unregistered",)

        candidates = AsyncMock(side_effect=disconnect)
        remove = AsyncMock()
        monkeypatch.setattr(publisher, "missing_mounted_layers", candidates)
        monkeypatch.setattr(publisher, "remove", remove)
    monkeypatch.setattr(
        application.PgStacCatalogDatabase, "existing_item_keys", inventory
    )
    monkeypatch.setattr(application, "PUBLICATION_CLEANUP_SECONDS", 0.01)
    requests: list[str] = []
    done = asyncio.Event()
    passes = 0
    cleanup = VectorPublicationService.cleanup

    async def record_pass(service: VectorPublicationService) -> None:
        """Resume the normal interval after the second temporary cleanup.

        Args:
            service: Composed vector publication owner.
        """
        nonlocal passes
        await cleanup(service)
        passes += 1
        if passes == 2:
            monkeypatch.setattr(application, "PUBLICATION_CLEANUP_SECONDS", 30)
            done.set()

    monkeypatch.setattr(VectorPublicationService, "cleanup", record_pass)

    def stores(request: httpx2.Request) -> httpx2.Response:
        """Record workspace inventories regardless of which pass requested them.

        Args:
            request: Workspace store list request.

        Returns:
            Empty GeoServer workspace inventory.
        """
        requests.append(request.url.path.rsplit("/", 1)[-1])
        return httpx2.Response(200, json={"dataStores": {}, "coverageStores": {}})

    async def exercise() -> None:
        """Run the production lifespan through two temporary cleanup ticks."""
        app = application.create_app(
            version_file_path, geoserver_transport=httpx2.MockTransport(stores)
        )
        async with app.router.lifespan_context(app):
            await asyncio.wait_for(done.wait(), 5)

    asyncio.run(exercise())
    inventory.assert_awaited_once_with(
        ("eolab-mounted-geotiffs", "eolab-mounted-vectors")
    )
    if lost_during_inventory:
        candidates.assert_awaited_once()
        remove.assert_not_awaited()
    else:
        assert requests == ["coveragestores.json", "datastores.json"] * (
            2 if offline else 3
        )

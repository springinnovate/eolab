"""Original-data equivalence and private lifetime checks at the shared raster boundary."""

import asyncio
from dataclasses import dataclass
import hashlib
from functools import partial
from pathlib import Path
from threading import Event
from typing import Any

from fastapi import FastAPI
from fastapi.testclient import TestClient
import httpx2
import numpy as np
import pytest
import rasterio
from affine import Affine
from rasterio.transform import from_origin

from eolab_app.raster.models import (
    AuthorizedRaster,
    CatalogPixelRequest,
    CatalogRasterRequest,
    CatalogRasterStatisticsRequest,
    CatalogRasterPairRequest,
)
from eolab_app.raster.pixel_service import RasterPixelService
from eolab_app.raster.errors import RasterConflictError
from eolab_app.raster.source_access import RasterSourceAccess, describe_projected_grid
from eolab_app.raster.source_identity import RasterSourceIdentity
from eolab_app.raster.source_models import (
    RasterPixelSourceRequest,
    RasterStatisticsSourceRequest,
    RasterPairSourceRequest,
    RunArtifactReference,
)
from raster_source_support import LocalReadSlots
from eolab_jobs.scheduling import RequestQueueTimeout
from eolab_app.raster.statistics_service import RasterStatisticsService
from eolab_app.routes.raster_analysis import create_raster_analysis_router
from eolab_app.source_files import (
    LeasedSourceFiles,
    ResolvedSourceFile,
    SourceFileError,
    finish_source_task,
)
from test_raster_statistics_service import _statistics
from catalog_selection_support import FixtureCatalog, write_selection
from eolab_app.calculated_fields import CalculatedField
from eolab_app.catalog_selection import ArtifactVectorSelection
from eolab_app.vector.models import ResolvedVectorSource
from eolab_app.vector.artifact_sources import ArtifactVectorSourceResolver
from eolab_app.vector.sampling import VectorSamplingService
from shapely.geometry import box, mapping

CATALOG = {
    "collectionId": "eolab-mounted-geotiffs",
    "itemId": "geotiff-0123456789abcdef01234567",
}
PRIVATE = {"kind": "runArtifact", "jobId": "a" * 32, "artifactId": "b" * 32}


def test_missing_geographic_extent_does_not_disable_numerical_capabilities(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """An extent projection failure leaves original-grid analysis metadata available.

    Args:
        tmp_path: Isolated original-raster directory.
        monkeypatch: Replace only the optional extent conversion.
    """
    from eolab_app.raster import source_access

    def unavailable(*args: Any) -> None:
        """Represent an unsupported geographic extent.

        Args:
            args: Source CRS and original bounds.

        Raises:
            ValueError: Always, to model failed extent conversion.
        """
        raise ValueError("No geographic extent")

    monkeypatch.setattr(source_access, "transform_bounds_to_wgs84", unavailable)
    result = source_access.describe_raster_data(write_source(tmp_path / "source.tif"))
    assert result["bounds"] is None
    assert result["capabilities"]["pixels"]["supported"]
    assert result["capabilities"]["statistics"]["supported"]


def write_source(path: Path, masked: bool = False) -> Path:
    """Write a small original-resolution raster with optional internal validity.

    Args:
        path: Isolated test source path.
        masked: Whether the upper-left value is invalid through an internal mask.

    Returns:
        Completed single-band GeoTIFF containing values zero through fifteen.
    """
    with (
        rasterio.Env(GDAL_TIFF_INTERNAL_MASK=True),
        rasterio.open(
            path,
            "w",
            driver="GTiff",
            width=4,
            height=4,
            count=1,
            dtype="float32",
            crs="EPSG:4326",
            transform=from_origin(-2, 2, 1, 1),
        ) as target,
    ):
        target.write(np.arange(16, dtype="float32").reshape(4, 4), 1)
        if masked:
            mask = np.full((4, 4), 255, dtype="uint8")
            mask[0, 0] = 0
            target.write_mask(mask)
    return path


@pytest.mark.parametrize(
    "crs,transform,pixel_size,origin,approximate",
    [
        ("EPSG:6933", from_origin(1230, 4560, 30, 60), (30, 60), (1230, 4560), False),
        (
            "EPSG:4326",
            from_origin(-0.5, 1, 0.25, 0.5),
            (24121.57006, 63786.44733),
            (0, 0),
            True,
        ),
        ("EPSG:6933", Affine(3, -8, 1230, 4, 6, 4560), (5, 10), (0, 0), False),
    ],
)
def test_projected_grid_uses_metadata_and_preserves_both_pixel_axes(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    crs: str,
    transform: Affine,
    pixel_size: tuple[float, float],
    origin: tuple[float, float],
    approximate: bool,
) -> None:
    """Read exact or projected grid dimensions without sampling raster values.

    Args:
        tmp_path: Original-raster storage.
        monkeypatch: Reject any attempt to read source pixels or validity masks.
        crs: Source coordinate system.
        transform: Source alignment, including rectangular or rotated pixels.
        pixel_size: Expected separate X/Y distances in metres.
        origin: Native intersection or zero for a new north-up grid.
        approximate: Whether the axes were transformed to another CRS.
    """
    path = write_source(tmp_path / "source.tif")
    with rasterio.open(path, "r+") as dataset:
        dataset.crs = crs
        dataset.transform = transform

    def reject_pixel_read(*args: Any, **kwargs: Any) -> None:
        """Fail if metadata inspection reads raster values or masks.

        Args:
            args: Unexpected positional read arguments.
            kwargs: Unexpected keyword read arguments.

        Raises:
            AssertionError: Always; projected grid metadata needs no pixel reads.
        """
        raise AssertionError("Projected grid metadata must not read pixels")

    original = path.read_bytes()
    with rasterio.open(path) as dataset:
        monkeypatch.setattr(dataset, "read", reject_pixel_read)
        monkeypatch.setattr(dataset, "read_masks", reject_pixel_read)
        grid = describe_projected_grid(dataset, "EPSG:6933")
    assert grid.crs == "EPSG:6933"
    assert grid.unit == "metre"
    assert grid.pixelSize == pytest.approx(pixel_size, rel=1e-8)
    assert grid.origin == origin
    assert grid.approximate is approximate
    assert path.read_bytes() == original


@dataclass
class FileLease:
    """A controlled authority's immutable file and its outstanding retention token."""

    path: Path
    size: int
    sha256: str
    lease_id: str
    media_type: str = "image/tiff"


class FileAuthority:
    """Track ownership, immutable metadata and active leases without a database fake reader."""

    def __init__(self, path: Path, media_type: str = "image/tiff") -> None:
        """Record one published source's metadata.

        Args:
            path: Completed immutable source file.
            media_type: Published native format used by its reader.
        """
        self.path = path
        self.media_type = media_type
        self.size = path.stat().st_size
        self.sha256 = hashlib.sha256(path.read_bytes()).hexdigest()
        self.ready = True
        self.owners = {"owner"}
        self.leases: set[str] = set()
        self.sequence = 0
        self.check_count = 0

    async def check(self, owner: str, run: str, file: str) -> None:
        """Authorize the requesting session against current source availability.

        Args:
            owner: Server-derived owner.
            run: Opaque run identity.
            file: Opaque file identity.

        Raises:
            SourceFileError: If ownership or availability fails.
        """
        self.check_count += 1
        if (
            owner not in self.owners
            or run != PRIVATE["jobId"]
            or file != PRIVATE["artifactId"]
        ):
            raise SourceFileError("Unavailable to this session", 404)
        if not self.ready:
            raise SourceFileError("Result expired or deleted", 409)

    async def acquire(self, owner: str, run: str, file: str) -> FileLease:
        """Authorize and retain a file before any native read.

        Args:
            owner: Requesting owner.
            run: Opaque run identity.
            file: Opaque file identity.

        Returns:
            Newly retained source.

        Raises:
            SourceFileError: If current authorization fails.
        """
        await self.check(owner, run, file)
        self.sequence += 1
        lease = str(self.sequence)
        self.leases.add(lease)
        return FileLease(self.path, self.size, self.sha256, lease, self.media_type)

    async def resolve(self, owner: str, run: str, file: str) -> ResolvedSourceFile:
        """Authorize a short read of the original file without retaining it.

        Args:
            owner: Requesting session.
            run: Opaque run identity.
            file: Opaque output identity.

        Returns:
            Original-file metadata after the same ownership and expiry check.

        Raises:
            SourceFileError: If current access is denied.
        """
        await self.check(owner, run, file)
        return ResolvedSourceFile(self.path, self.size, self.sha256, self.media_type)

    async def release(self, lease: str) -> bool:
        """Release one completed read's retention token.

        Args:
            lease: Acquired token.

        Returns:
            True after removal.
        """
        self.leases.remove(lease)
        return True

    async def renew(self, lease: str) -> bool:
        """Keep existing reader retention independent of new-request availability.

        Args:
            lease: Acquired token.

        Returns:
            Whether the transfer is still retained.
        """
        return lease in self.leases

    def files(self, renewal_seconds: float = 10) -> LeasedSourceFiles:
        """Compose the actual shared file-access helper.

        Args:
            renewal_seconds: Shortened only for the lease-loss fixture.

        Returns:
            Production source lifetime code with controlled authority.
        """
        return LeasedSourceFiles(
            self.acquire,
            self.release,
            self.check,
            self.renew,
            renewal_seconds=renewal_seconds,
            resolve=self.resolve,
        )


class CatalogAuthority:
    """Authorize the same original data through the existing catalog interface."""

    def __init__(self, path: Path) -> None:
        """Retain a catalog source identity.

        Args:
            path: Original source path.
        """
        self.source = AuthorizedRaster(path, RasterSourceIdentity.read(path))

    async def authorize(self, request: CatalogRasterRequest) -> AuthorizedRaster:
        """Resolve a validated catalog identity without a renderer.

        Args:
            request: Requested catalog identity.

        Returns:
            Scanner-authorized original data.
        """
        return self.source


def test_catalog_and_private_sources_use_the_same_native_analysis(
    tmp_path: Path,
) -> None:
    """Compare exact pixels and ordinary/paired distributions through both source adapters.

    Args:
        tmp_path: Isolated source directory.
    """
    path = write_source(tmp_path / "source.tif")
    authority = FileAuthority(path)
    sources = RasterSourceAccess(CatalogAuthority(path), authority.files())
    slots = LocalReadSlots(2)
    pixels = RasterPixelService(sources, slots)
    statistics = RasterStatisticsService(sources, slots, 8)

    async def exercise() -> None:
        """Use actual numerical readers and inspect cache reuse and lease cleanup."""
        location = {"longitude": -0.5, "latitude": 0.5}
        catalog_pixel = await pixels.get(CatalogPixelRequest(**CATALOG, **location))
        private_pixel = await pixels.get(
            RasterPixelSourceRequest(source=PRIVATE, **location), "owner"
        )
        assert catalog_pixel == private_pixel and private_pixel.value == 5
        request = RasterStatisticsSourceRequest(source=PRIVATE)
        expected = await statistics.get(CatalogRasterStatisticsRequest(**CATALOG))
        actual = await statistics.get(request, "owner")
        assert actual == expected and actual.valid_sample_count == 16
        assert await statistics.get(request, "owner") is actual
        window_request = RasterStatisticsSourceRequest(source=PRIVATE, histogramRange=[5, 7])
        private_window = await statistics.get(window_request, "owner")
        assert private_window == await statistics.get(
            CatalogRasterStatisticsRequest(**CATALOG, histogramRange=[5, 7])
        )
        assert private_window.window_histogram.counts == [1, *([0] * 31), 1, *([0] * 30), 1]
        categorized = await statistics.get(
            RasterStatisticsSourceRequest(source=PRIVATE, categoryValues=[0, 5, 15]),
            "owner",
        )
        assert categorized == await statistics.get(
            CatalogRasterStatisticsRequest(**CATALOG, categoryValues=[0, 5, 15])
        )
        paired = await statistics.get_paired(
            RasterPairSourceRequest(xRaster=PRIVATE, yRaster=CATALOG), "owner"
        )
        catalog_pair = await statistics.get_paired(
            CatalogRasterPairRequest(
                xRaster={**CATALOG, "itemId": "geotiff-" + "f" * 24},
                yRaster=CATALOG,
            )
        )
        assert paired == catalog_pair and paired.paired_sample_count > 0
        assert not authority.leases
        authority.ready = False
        with pytest.raises(SourceFileError):
            await statistics.get(request, "owner")
        with pytest.raises(SourceFileError):
            await statistics.get(window_request, "owner")
        authority.ready = True
        with pytest.raises(SourceFileError) as error:
            await statistics.get(request, "foreign")
        assert error.value.status == 404
        assert not authority.leases

    asyncio.run(exercise())


@pytest.mark.parametrize("masked", [False, True])
def test_metadata_and_services_support_embedded_validity_masks(
    tmp_path: Path, masked: bool
) -> None:
    """Read embedded validity consistently through private pixel/statistics services.

    Args:
        tmp_path: Isolated source directory.
        masked: Exclude the upper-left zero through an internal mask.
    """
    path = write_source(tmp_path / "source.tif", masked)
    authority = FileAuthority(path)
    sources = RasterSourceAccess(CatalogAuthority(path), authority.files())
    result = asyncio.run(
        sources.describe(LocalReadSlots(2), RunArtifactReference(**PRIVATE), "owner")
    )
    assert result["width"] == 4 and result["height"] == 4
    assert result["version"] == authority.sha256
    assert result["capabilities"]["pixels"]["supported"]
    assert result["capabilities"]["statistics"]["supported"]
    if masked:
        pixel = asyncio.run(
            RasterPixelService(sources, LocalReadSlots(1)).get(
                RasterPixelSourceRequest(source=PRIVATE, longitude=-1.5, latitude=1.5),
                "owner",
            )
        )
        assert pixel.in_bounds and pixel.value is None
        statistics = asyncio.run(
            RasterStatisticsService(sources, LocalReadSlots(1), 1).get(
                RasterStatisticsSourceRequest(source=PRIVATE), "owner"
            )
        )
        assert statistics.valid_sample_count == 15
    assert str(path) not in str(result) and not authority.leases


@pytest.mark.parametrize("categories", [None, [7]], ids=["continuous", "categorical"])
def test_sampling_box_coverage_uses_the_original_grid(
    tmp_path: Path,
    categories: list[int] | None,
) -> None:
    """Keep edge pixels, geographic misses and fully masked samples distinct over HTTP.

    Args:
        tmp_path: Directory for a four-by-four raster spanning -2 to 2 degrees.
        categories: Optional classification for the categorical reader.
    """
    path = write_source(tmp_path / "masked.tif", masked=True)
    sources = RasterSourceAccess(CatalogAuthority(path))
    app = FastAPI()
    slots = LocalReadSlots(1)
    app.include_router(
        create_raster_analysis_router(
            RasterPixelService(sources, slots),
            RasterStatisticsService(sources, slots, 8),
        )
    )
    with TestClient(app) as client:

        def sample(longitude: float, latitude: float, size_km: int) -> httpx2.Response:
            """Request a histogram of the box centered at the supplied WGS84 point.

            Args:
                longitude: Center longitude in degrees.
                latitude: Center latitude in degrees.
                size_km: Length of each box side in kilometers.

            Returns:
                The original-source statistics endpoint's response.
            """
            return client.post(
                "/api/raster-analysis/statistics",
                json={
                    **CATALOG,
                    **({"categoryValues": categories} if categories else {}),
                    "samplingBox": {
                        "center": {"longitude": longitude, "latitude": latitude},
                        "sideLengthKm": size_km,
                    },
                },
            )

        edge = sample(2.15, 0.5, 100)
        assert edge.status_code == 200, edge.text
        assert edge.json()["validSampleCount"] == 1
        assert edge.json()["sampleMinimum"] == edge.json()["sampleMaximum"] == 7

        outside = sample(2.65, 0.5, 100)  # Only the read window's padding intersects.
        assert outside.status_code == 409
        assert outside.json()["detail"]["code"] == "sampling_box_outside_raster"

        masked = sample(-1.5, 1.5, 50)
        assert masked.status_code == 409
        assert "No finite, non-nodata pixels" in masked.json()["detail"]

        if categories:
            sliver = sample(2.2, 0.5, 50)  # Overlaps, but misses every subcell center.
            assert sliver.status_code == 409
            assert "No selected ground area was represented" in sliver.json()["detail"]


def test_private_analysis_requests_are_path_free_and_keep_legacy_catalog_requests(
    tmp_path: Path,
) -> None:
    """Exercise the public analysis schemas, owner injection and private response headers.

    Args:
        tmp_path: Isolated source directory.
    """
    path = write_source(tmp_path / "source.tif")
    authority = FileAuthority(path)
    sources = RasterSourceAccess(CatalogAuthority(path), authority.files())
    slots = LocalReadSlots(2)
    app = FastAPI()
    app.include_router(
        create_raster_analysis_router(
            RasterPixelService(sources, slots),
            RasterStatisticsService(sources, slots, 8),
            describe_source=partial(sources.describe, slots),
            session_owner=lambda request, response: request.cookies.get(
                "session", "foreign"
            ),
        )
    )
    with TestClient(app) as client:
        client.cookies.set("session", "owner")
        body = {"source": PRIVATE, "longitude": -0.5, "latitude": 0.5}
        response = client.post("/api/raster-analysis/pixels", json=body)
        assert response.status_code == 200 and response.json()["value"] == 5
        assert "no-store" in response.headers["cache-control"]
        assert (
            client.post("/api/raster-analysis/statistics", json=CATALOG).status_code
            == 200
        )
        outside = client.post(
            "/api/raster-analysis/statistics",
            json={
                "source": PRIVATE,
                "samplingBox": {
                    "center": {"longitude": 40, "latitude": 0},
                    "sideLengthKm": 50,
                },
            },
        )
        assert outside.status_code == 409
        assert outside.json()["detail"]["code"] == "sampling_box_outside_raster"
        assert (
            client.post(
                "/api/raster-analysis/sources", json={"source": PRIVATE}
            ).status_code
            == 200
        )
        assert (
            client.post(
                "/api/raster-analysis/pixels",
                json={**body, "source": {**PRIVATE, "path": str(path)}},
            ).status_code
            == 422
        )
        assert (
            client.post(
                "/api/raster-analysis/pixels", json={**body, "owner": "owner"}
            ).status_code
            == 422
        )
        client.cookies.clear()
        denied = client.post("/api/raster-analysis/pixels", json=body)
        assert (
            denied.status_code == 404 and "no-store" in denied.headers["cache-control"]
        )
    assert not authority.leases


def test_projected_grid_metadata_keeps_source_authorization_and_releases_reads(
    tmp_path: Path,
) -> None:
    """Describe both source kinds through HTTP and release reads on CRS errors.

    Args:
        tmp_path: Source file used by the existing Catalog and private authorities.
    """
    path = write_source(tmp_path / "source.tif")
    authority = FileAuthority(path)
    sources = RasterSourceAccess(CatalogAuthority(path), authority.files())
    slots = LocalReadSlots(2)
    app = FastAPI()
    app.include_router(
        create_raster_analysis_router(
            RasterPixelService(sources, slots),
            RasterStatisticsService(sources, slots, 8),
            describe_source=partial(sources.describe, slots),
            session_owner=lambda request, response: request.cookies.get(
                "session", "foreign"
            ),
        )
    )
    with TestClient(app) as client:
        client.cookies.set("session", "owner")
        ordinary = client.post("/api/raster-analysis/sources", json={"source": CATALOG})
        assert ordinary.status_code == 200
        assert ordinary.json()["projectedGrid"] is None
        for reference in (CATALOG, PRIVATE):
            response = client.post(
                "/api/raster-analysis/sources",
                json={"source": reference, "targetCrs": "EPSG:6933"},
            )
            assert response.status_code == 200
            result = response.json()
            assert result["source"] == reference
            assert result["crs"] == "EPSG:4326"
            grid = result["projectedGrid"]
            assert grid["crs"] == "EPSG:6933" and grid["unit"] == "metre"
            assert 90000 < grid["pixelSize"][0] < 110000
            assert 120000 < grid["pixelSize"][1] < 140000
            assert grid["approximate"] and grid["origin"] == [0, 0]
            assert "no-store" in response.headers["cache-control"]
            assert str(path) not in response.text and not authority.leases
        for target in ("not-a-coordinate-system", "EPSG:4978"):
            response = client.post(
                "/api/raster-analysis/sources",
                json={"source": PRIVATE, "targetCrs": target},
            )
            assert response.status_code == 409
            assert "coordinate" in response.text.lower()
            assert "no-store" in response.headers["cache-control"]
            assert not authority.leases
        client.cookies.clear()
        denied = client.post(
            "/api/raster-analysis/sources",
            json={"source": PRIVATE, "targetCrs": "EPSG:6933"},
        )
        assert denied.status_code == 404 and not authority.leases
        client.cookies.set("session", "owner")
        authority.ready = False
        expired = client.post(
            "/api/raster-analysis/sources",
            json={"source": PRIVATE, "targetCrs": "EPSG:6933"},
        )
        assert expired.status_code == 409 and not authority.leases


def test_coalesced_private_read_retains_files_until_its_last_waiter_stops(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """One cancelled caller cannot release the remaining caller's source or shared read.

    Args:
        tmp_path: Isolated source directory.
        monkeypatch: Control only the supervised execution boundary.
    """
    path = write_source(tmp_path / "source.tif")
    authority = FileAuthority(path)

    async def exercise() -> None:
        """Cancel coalesced waiters in order and observe native-stop-before-release."""
        entered, stopped = asyncio.Event(), asyncio.Event()
        calls = 0

        async def native(reader: Any, *arguments: Any) -> Any:
            """Hold admitted native work until its final request cancels it.

            Args:
                reader: Existing reader selected by the service.
                arguments: Original source and sampling arguments.

            Returns:
                No result because this fixture is cancelled.
            """
            nonlocal calls
            calls += 1
            entered.set()
            try:
                await asyncio.Event().wait()
            finally:
                assert authority.leases
                stopped.set()

        monkeypatch.setattr(
            "eolab_app.raster.statistics_service.read_private_raster", native
        )
        sources = RasterSourceAccess(CatalogAuthority(path), authority.files())
        service = RasterStatisticsService(sources, LocalReadSlots(1), 8)
        request = RasterStatisticsSourceRequest(source=PRIVATE)
        first = asyncio.create_task(service.get(request, "owner"))
        await asyncio.wait_for(entered.wait(), 10)
        second = asyncio.create_task(service.get(request, "owner"))

        async def wait_for_join() -> None:
            """Wait for the second authorized request to join the shared computation."""
            while service._waiter_count < 2:
                await asyncio.sleep(0.01)

        await asyncio.wait_for(wait_for_join(), 10)
        first.cancel()
        with pytest.raises(asyncio.CancelledError):
            await first
        assert authority.leases and not stopped.is_set()
        second.cancel()
        with pytest.raises(asyncio.CancelledError):
            await second
        assert stopped.is_set() and not authority.leases and calls == 1

    asyncio.run(exercise())


def _vector_result_sampler(
    directory: Path, *, attribute_slots: LocalReadSlots | None = None,
) -> tuple[VectorSamplingService, FileAuthority, ArtifactVectorSelection]:
    """Compose original vector reading with real file leases and calculated filtering.

    Args:
        directory: Isolated directory for one immutable GeoPackage.
        attribute_slots: Worker capacity for tests that inspect individual result features.

    Returns:
        Production sampler, controlled source authority and result selection.
    """
    resolved = write_selection(directory / "polygons.gpkg", [mapping(box(0, 0, 2, 2))])
    authority = FileAuthority(resolved.path, "application/geopackage+sqlite3")
    catalog = FixtureCatalog(
        ResolvedVectorSource("mounted", "geopackage", resolved.path, "data", "polygons")
    )
    sources = ArtifactVectorSourceResolver(
        authority.files(), attribute_slots or LocalReadSlots(1)
    )
    sampler = VectorSamplingService(
        catalog,
        catalog,
        artifact_sources=lambda: sources,
        attribute_slots=attribute_slots,
    )
    selection = ArtifactVectorSelection(
        **PRIVATE,
        layerName="polygons",
        filter={"rules": [{"field": "doubled", "operator": "gt", "value": 1}]},
        calculatedFields=[CalculatedField(name="doubled", expression="'selected' * 2")],
    )
    return sampler, authority, selection


@pytest.mark.parametrize("lease_lost", [False, True])
def test_vector_metadata_cancellation_retains_file_until_native_read_finishes(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, lease_lost: bool
) -> None:
    """Keep native metadata reads leased after disconnect or renewal failure.

    Args:
        tmp_path: Isolated original GeoPackage.
        monkeypatch: Delay the native metadata reader at its actual thread boundary.
        lease_lost: Lose lease renewal instead of cancelling the caller twice.
    """
    from eolab_app.bounded_vector import read_vector_file_fields

    original_sampler, authority, selection = _vector_result_sampler(tmp_path)

    async def exercise() -> None:
        """Cancel an active native thread and observe file release ordering."""
        entered, renewal_failed = asyncio.Event(), asyncio.Event()
        finish, stopped = Event(), Event()
        loop = asyncio.get_running_loop()
        files = authority.files(renewal_seconds=0.01)
        release = files.release

        def read_metadata(path: Path, layer_name: str) -> dict[str, str]:
            """Read the real schema after the test allows the native thread to finish.

            Args:
                path: Original file retained by the production source lease.
                layer_name: Requested native layer.

            Returns:
                Original field names and types from that layer.
            """
            loop.call_soon_threadsafe(entered.set)
            try:
                assert finish.wait(5)
                assert authority.leases
                return read_vector_file_fields(path, layer_name)
            finally:
                stopped.set()

        async def release_after_read(lease: str) -> bool:
            """Release a retained file only after its native reader has stopped.

            Args:
                lease: Source lease issued to the metadata reader.

            Returns:
                Whether the authority released the source lease.
            """
            assert stopped.is_set()
            return await release(lease)

        async def lose_renewal(lease: str) -> bool:
            """Reject renewal after the reader enters its native operation.

            Args:
                lease: Active source lease whose renewal fails.

            Returns:
                False to trigger the production source-lifecycle cancellation.
            """
            await entered.wait()
            assert lease in authority.leases
            renewal_failed.set()
            return False

        files.release = release_after_read
        if lease_lost:
            files.renew = lose_renewal
        slots = LocalReadSlots(1)
        sources = ArtifactVectorSourceResolver(files, slots)
        sampler = VectorSamplingService(
            original_sampler.catalog,
            original_sampler.resolver,
            artifact_sources=lambda: sources,
        )
        monkeypatch.setattr(
            "eolab_app.bounded_vector.read_vector_file_fields", read_metadata
        )

        async def open_selection() -> None:
            """Request metadata that must never be delivered after cancellation."""
            async with sampler.open_selection(selection, "owner"):
                pytest.fail("Cancelled metadata was delivered")

        request = asyncio.create_task(open_selection())
        try:
            await asyncio.wait_for(entered.wait(), 5)
            if lease_lost:
                await asyncio.wait_for(renewal_failed.wait(), 5)
            else:
                request.cancel()
                await asyncio.sleep(0)
                request.cancel()
            with pytest.raises(asyncio.TimeoutError):
                await asyncio.wait_for(asyncio.shield(request), 0.02)
            with pytest.raises(RequestQueueTimeout):
                async with slots.acquire("competing", 0.02):
                    pytest.fail(
                        "Another reader started before the native schema read exited"
                    )
            assert authority.leases and not stopped.is_set()
        finally:
            finish.set()
            with pytest.raises(
                SourceFileError if lease_lost else asyncio.CancelledError
            ):
                await asyncio.wait_for(request, 5)
        async with slots.acquire("competing", 1):
            assert stopped.is_set() and not authority.leases

    asyncio.run(exercise())


@pytest.mark.parametrize("paired", [False, True])
def test_vector_result_lease_outlives_coalesced_statistics_and_native_cancel(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, paired: bool
) -> None:
    """Hold vector results until the final ordinary or paired native read has stopped.

    Args:
        tmp_path: Isolated original raster and vector files.
        monkeypatch: Control only the native subprocess execution boundary.
        paired: Exercise either ordinary or paired statistics over catalog rasters.
    """
    path = write_source(tmp_path / "source.tif")
    slots = LocalReadSlots(1)
    sampler, authority, selection = _vector_result_sampler(
        tmp_path, attribute_slots=slots
    )

    async def exercise() -> None:
        """Cancel coalesced callers and ensure native stop precedes the final release."""
        entered, stopped = asyncio.Event(), asyncio.Event()
        calls = 0

        async def native(reader: Any, *arguments: Any) -> Any:
            """Keep a native read active until its final waiter leaves.

            Args:
                reader: Ordinary or paired production reader selected by the service.
                arguments: Original catalog rasters and the leased vector selection.

            Raises:
                asyncio.CancelledError: When the service stops its final native read.
            """
            nonlocal calls
            calls += 1
            entered.set()
            try:
                await asyncio.Event().wait()
            finally:
                assert authority.leases
                await asyncio.sleep(0.02)
                assert authority.leases
                stopped.set()

        monkeypatch.setattr(
            "eolab_app.raster.statistics_service.read_private_raster", native
        )
        service = RasterStatisticsService(
            RasterSourceAccess(CatalogAuthority(path)), slots, 8, sampler
        )
        request = (
            CatalogRasterPairRequest(
                xRaster=CATALOG, yRaster=CATALOG, catalogSelection=selection
            )
            if paired
            else CatalogRasterStatisticsRequest(**CATALOG, catalogSelection=selection)
        )
        read = service.get_paired if paired else service.get
        first = asyncio.create_task(read(request, "owner"))
        await asyncio.wait_for(entered.wait(), 10)
        second = asyncio.create_task(read(request, "owner"))
        async with asyncio.timeout(10):
            while service._waiter_count != 2:
                await asyncio.sleep(0.01)
        assert len(authority.leases) == 2
        first.cancel()
        with pytest.raises(asyncio.CancelledError):
            await first
        assert len(authority.leases) == 1 and not stopped.is_set()
        second.cancel()
        with pytest.raises(asyncio.CancelledError):
            await second
        assert stopped.is_set() and not authority.leases and calls == 1

    asyncio.run(exercise())


def test_vector_result_statistics_recheck_owner_and_expiry_before_cached_delivery(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A cached calculation cannot bypass private vector authorization or expiry.

    Args:
        tmp_path: Isolated immutable source files.
        monkeypatch: Replace only numerical execution, retaining source boundaries.
    """
    path = write_source(tmp_path / "source.tif")
    slots = LocalReadSlots(1)
    sampler, authority, selection = _vector_result_sampler(
        tmp_path, attribute_slots=slots
    )
    calls = 0

    async def native(reader: Any, *arguments: Any) -> Any:
        """Return a completed result under an active original-vector lease.

        Args:
            reader: Production statistics reader.
            arguments: Authorized original sources and analysis parameters.

        Returns:
            Valid statistics used to exercise the service's cache delivery.
        """
        nonlocal calls
        calls += 1
        assert authority.leases
        return _statistics(4)

    monkeypatch.setattr(
        "eolab_app.raster.statistics_service.read_private_raster", native
    )
    service = RasterStatisticsService(
        RasterSourceAccess(CatalogAuthority(path)), slots, 8, sampler
    )

    async def exercise() -> None:
        """Read once, reuse while authorized and reject foreign or expired requests."""
        request = CatalogRasterStatisticsRequest(**CATALOG, catalogSelection=selection)
        first = await service.get(request, "owner")
        async with slots.acquire("occupied", None), asyncio.timeout(2):
            assert await service.get(request, "owner") is first
            with pytest.raises(SourceFileError):
                await service.get(request, "other-owner")
            authority.ready = False
            with pytest.raises(SourceFileError):
                await service.get(request, "owner")
        assert not authority.leases and calls == 1

    asyncio.run(exercise())


def test_invalid_vector_result_calculation_returns_an_analysis_conflict(
    tmp_path: Path,
) -> None:
    """Translate invalid result-view fields before numerical work and release the lease.

    Args:
        tmp_path: Isolated immutable vector and raster files.
    """
    path = write_source(tmp_path / "source.tif")
    sampler, authority, selection = _vector_result_sampler(tmp_path)
    invalid = selection.model_copy(
        update={
            "calculated_fields": (
                CalculatedField(name="doubled", expression="'missing' * 2"),
            )
        }
    )
    service = RasterStatisticsService(
        RasterSourceAccess(CatalogAuthority(path)), LocalReadSlots(1), 8, sampler
    )
    request = CatalogRasterStatisticsRequest(**CATALOG, catalogSelection=invalid)
    with pytest.raises(RasterConflictError, match="Field 'missing' is unavailable"):
        asyncio.run(service.get(request, "owner"))
    assert not authority.leases


def test_revocation_during_read_prevents_delivery_and_cache_cannot_restore_access(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Reauthorize after native completion and again before any later cache hit.

    Args:
        tmp_path: Isolated source directory.
        monkeypatch: Revoke access during the real service's numerical boundary.
    """
    path = write_source(tmp_path / "source.tif")
    authority = FileAuthority(path)

    async def read_and_revoke(reader: Any, *arguments: Any) -> Any:
        """Return numerical data after deleting access to its source.

        Args:
            reader: Existing reader selected by the service.
            arguments: Authorized native arguments.

        Returns:
            Valid statistics that must not reach the requester.
        """
        authority.ready = False
        return _statistics(4)

    monkeypatch.setattr(
        "eolab_app.raster.statistics_service.read_private_raster", read_and_revoke
    )
    sources = RasterSourceAccess(CatalogAuthority(path), authority.files())
    service = RasterStatisticsService(sources, LocalReadSlots(1), 8)

    async def exercise() -> None:
        """Reject both the completed read and a later request for its cached values."""
        for _ in range(2):
            with pytest.raises(SourceFileError):
                await service.get(
                    RasterStatisticsSourceRequest(source=PRIVATE), "owner"
                )
            assert not authority.leases

    asyncio.run(exercise())


def test_private_pixel_uses_the_original_grid_beyond_preview_resolution(
    tmp_path: Path,
) -> None:
    """Read a cell beyond column 512 from its source grid instead of a display preview.

    Args:
        tmp_path: Isolated original raster directory.
    """
    path = tmp_path / "wide.tif"
    with rasterio.open(
        path,
        "w",
        driver="GTiff",
        width=600,
        height=4,
        count=1,
        dtype="float32",
        crs="EPSG:4326",
        transform=from_origin(-3, 2, 0.01, 1),
    ) as target:
        target.write(np.arange(2400, dtype="float32").reshape(4, 600), 1)
    authority = FileAuthority(path)
    sources = RasterSourceAccess(CatalogAuthority(path), authority.files())
    pixel = asyncio.run(
        RasterPixelService(sources, LocalReadSlots(1)).get(
            RasterPixelSourceRequest(source=PRIVATE, longitude=2.995, latitude=1.5),
            "owner",
        )
    )
    assert pixel.column == 599 and pixel.row == 0 and pixel.value == 599
    assert not authority.leases


def test_private_statistics_cache_is_separate_for_each_owner(tmp_path: Path) -> None:
    """Even authorities allowing two owners must not reuse private cache entries across them.

    Args:
        tmp_path: Isolated original raster directory.
    """
    path = write_source(tmp_path / "source.tif")
    authority = FileAuthority(path)
    authority.owners.add("second-owner")
    service = RasterStatisticsService(
        RasterSourceAccess(CatalogAuthority(path), authority.files()),
        LocalReadSlots(1),
        8,
    )

    async def exercise() -> None:
        """Read equal values under distinct ownership-aware cache identities."""
        request = RasterStatisticsSourceRequest(source=PRIVATE)
        first = await service.get(request, "owner")
        second = await service.get(request, "second-owner")
        assert first == second and first is not second
        assert await service.get(request, "second-owner") is second
        assert not authority.leases

    asyncio.run(exercise())


def test_private_no_overlap_uses_the_existing_statistics_error(tmp_path: Path) -> None:
    """Keep typed numerical failures intact across the private native-process boundary.

    Args:
        tmp_path: Isolated original raster directory.
    """
    path = write_source(tmp_path / "source.tif")
    authority = FileAuthority(path)
    service = RasterStatisticsService(
        RasterSourceAccess(CatalogAuthority(path), authority.files()),
        LocalReadSlots(1),
        8,
    )
    bounds = {"west": 10, "south": 10, "east": 11, "north": 11}

    async def exercise() -> None:
        """Compare catalog and private no-overlap messages through the real readers."""
        for request, owner in (
            (CatalogRasterStatisticsRequest(**CATALOG, selectedBounds=bounds), None),
            (
                RasterStatisticsSourceRequest(source=PRIVATE, selectedBounds=bounds),
                "owner",
            ),
        ):
            with pytest.raises(
                RasterConflictError, match="selected area does not overlap"
            ):
                await service.get(request, owner)
        assert not authority.leases

    asyncio.run(exercise())


def test_source_access_trusts_published_identity_without_file_probes(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Repeated access authorizes published files without reading bytes or metadata.

    Args:
        tmp_path: Isolated immutable source fixture.
        monkeypatch: Reject filesystem access while the source scope authorizes reads.
    """
    path = write_source(tmp_path / "source.tif")
    authority = FileAuthority(path)

    def forbidden(*args: Any, **kwargs: Any) -> Any:
        """Reject an unnecessary file open or stat during source authorization.

        Args:
            args: Unexpected filesystem operation arguments.
            kwargs: Unexpected filesystem operation options.

        Raises:
            AssertionError: Always; only the consumer needs to read the source.
        """
        raise AssertionError("Immutable source access must not inspect file contents")

    async def exercise() -> None:
        """Authorize repeated reads, then translate an actual missing-file failure."""
        files = authority.files()
        with monkeypatch.context() as patch:
            patch.setattr(Path, "open", forbidden)
            patch.setattr(Path, "stat", forbidden)
            for _ in range(3):
                async with files.open(
                    "owner", PRIVATE["jobId"], PRIVATE["artifactId"]
                ) as source:
                    assert source.sha256 == authority.sha256
        assert authority.check_count == 6 and not authority.leases
        path.unlink()
        with pytest.raises(SourceFileError) as error:
            async with authority.files().open(
                "owner", PRIVATE["jobId"], PRIVATE["artifactId"]
            ) as source:
                source.path.open("rb")
        assert error.value.status == 410 and not authority.leases

    asyncio.run(exercise())


def test_private_pixel_reuses_short_reader_without_checksums_or_processes(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Private picking uses the catalog reader and handles a disappearing source.

    Args:
        tmp_path: Original-file fixture directory.
        monkeypatch: Forbid expensive verification and child-process startup.
    """
    from eolab_app.raster.pixel import read_raster_pixel

    path = write_source(tmp_path / "source.tif")
    authority = FileAuthority(path)

    async def forbidden(*args: Any, **kwargs: Any) -> Any:
        """Fail if an interactive pixel request invokes the process supervisor.

        Args:
            args: Unexpected supervisor arguments.
            kwargs: Unexpected supervisor options.

        Raises:
            AssertionError: Always; picking must use its ordinary reader.
        """
        raise AssertionError("Pixel picking must not hash files or spawn children")

    monkeypatch.setattr("eolab_app.raster.source_access.run_bounded_process", forbidden)
    sources = RasterSourceAccess(CatalogAuthority(path), authority.files())
    service = RasterPixelService(
        sources, LocalReadSlots(1), pixel_reader=read_raster_pixel
    )
    request = RasterPixelSourceRequest(source=PRIVATE, longitude=-1.5, latitude=1.5)

    async def exercise() -> None:
        """Read the same cell, then reject wrong ownership, expiry and missing data."""
        catalog = await service.get(
            CatalogPixelRequest(**CATALOG, longitude=-1.5, latitude=1.5)
        )
        assert await service.get(request, "owner") == catalog
        assert authority.sequence == 0 and not authority.leases
        with pytest.raises(SourceFileError):
            await service.get(request, "someone-else")
        authority.ready = False
        with pytest.raises(SourceFileError):
            await service.get(request, "owner")
        authority.ready = True
        path.unlink()
        with pytest.raises(RasterConflictError, match="could not be sampled"):
            await service.get(request, "owner")

    asyncio.run(exercise())


@pytest.mark.parametrize("shutdown", [False, True])
def test_cancelled_private_pixel_retains_only_reader_capacity(
    tmp_path: Path, shutdown: bool
) -> None:
    """Retain a disconnected private reader's capacity through native exit and shutdown.

    Args:
        tmp_path: Original-file fixture directory.
        shutdown: Close the service while another pick waits for the active reader.
    """
    path = write_source(tmp_path / "source.tif")
    authority = FileAuthority(path)
    entered, release = Event(), Event()
    calls = []

    def reader(source: Path, longitude: float, latitude: float) -> Any:
        """Hold one ordinary reader to observe admission and cancellation.

        Args:
            source: Original raster path.
            longitude: Requested longitude.
            latitude: Requested latitude.

        Returns:
            Existing native pixel result.
        """
        from eolab_app.raster.pixel import read_raster_pixel

        calls.append(source)
        entered.set()
        release.wait(5)
        return read_raster_pixel(source, longitude, latitude)

    async def exercise() -> None:
        """Keep a second pick queued until the cancelled first native read exits."""
        service = RasterPixelService(
            RasterSourceAccess(CatalogAuthority(path), authority.files()),
            LocalReadSlots(1),
            reader,
        )
        request = RasterPixelSourceRequest(source=PRIVATE, longitude=-1.5, latitude=1.5)
        first = asyncio.create_task(service.get(request, "owner"))
        await asyncio.to_thread(entered.wait, 3)
        first.cancel()
        with pytest.raises(asyncio.CancelledError):
            await first
        second = asyncio.create_task(service.get(request, "owner"))
        await asyncio.sleep(0.02)
        assert len(calls) == 1 and not authority.leases
        if shutdown:
            closing = asyncio.create_task(service.close())
            with pytest.raises(asyncio.CancelledError):
                await asyncio.wait_for(second, 3)
            assert not closing.done()
            release.set()
            await asyncio.wait_for(closing, 3)
            assert len(calls) == 1
        else:
            release.set()
            await asyncio.wait_for(second, 3)
            assert len(calls) == 2

    try:
        asyncio.run(exercise())
    finally:
        release.set()


def test_lost_lease_cannot_be_hidden_by_shielded_consumer_cleanup(
    tmp_path: Path,
) -> None:
    """Withhold results when final cleanup consumes a renewal-loss cancellation.

    Args:
        tmp_path: Isolated immutable source fixture.
    """
    authority = FileAuthority(write_source(tmp_path / "source.tif"))

    async def exercise() -> None:
        """Lose the lease while the consumer waits for cancellation-safe cleanup."""
        reading = False

        async def renew(lease: str) -> bool:
            """Lose retention after the consumer starts reading.

            Args:
                lease: Current file retention token.

            Returns:
                True until the consumer starts using its file.
            """
            return lease in authority.leases and not reading

        files = LeasedSourceFiles(
            authority.acquire,
            authority.release,
            authority.check,
            renew,
            renewal_seconds=0.02,
        )
        with pytest.raises(SourceFileError, match="no longer available"):
            async with files.open("owner", PRIVATE["jobId"], PRIVATE["artifactId"]):
                reading = True
                await finish_source_task(asyncio.create_task(asyncio.sleep(0.1)))
        assert not authority.leases

    asyncio.run(exercise())

"""Exercise real mask admission and the shared polygon/raster upload boundary."""

import hashlib
from pathlib import Path
import sys
from types import SimpleNamespace
from unittest.mock import Mock
from uuid import UUID

from fastapi import FastAPI
from fastapi.testclient import TestClient
import numpy
import pytest
import rasterio
from rasterio.transform import from_origin

from eolab_app.execution import bounded_process
from eolab_app.raster_uploads import RasterUploadStore, inspect_raster_mask
from eolab_app.routes.browser_identity import COOKIE
from eolab_app.routes.raster_uploads import create_raster_uploads_router
from eolab_app.routes.uploads import create_uploads_router
from eolab_app.routes.vector_uploads import create_vector_uploads_router
from eolab_app.upload_storage import PendingUpload, UploadStorage
from eolab_app.vector_uploads import (
    VectorUploadStore,
    convert_geojson,
    inspect_geopackage,
)
from raster_source_support import LocalReadSlots
from test_vector_uploads import HEADERS, write_layer


def mask_bytes(
    path: Path,
    *,
    value: int = 1,
    dtype: str = "uint8",
    count: int = 1,
    crs: str | None = "EPSG:4326",
    bigtiff: str = "NO",
    endianness: str = "NATIVE",
) -> bytes:
    """Write a small real mask containing a candidate reference and a NoData cell.

    Args:
        path: Disposable GeoTIFF fixture path.
        value: Candidate reference value in the first cell.
        dtype: Native data type for admission tests.
        count: Number of bands to write.
        crs: Declared spatial reference, or None for an invalid mask.
        bigtiff: Request BigTIFF with YES or classic TIFF with NO.
        endianness: TIFF byte order selected by the writer.

    Returns:
        Complete GeoTIFF bytes after the native writer closes.
    """
    values = numpy.zeros((count, 4, 4), dtype=dtype)
    values[:, 0, 0] = value
    values[:, 1, 1] = 255
    with rasterio.open(
        path,
        "w",
        driver="GTiff",
        width=4,
        height=4,
        count=count,
        dtype=dtype,
        crs=crs,
        transform=from_origin(-4, 4, 1, 1),
        nodata=255,
        compress="deflate",
        bigtiff=bigtiff,
        endianness=endianness,
    ) as dataset:
        dataset.write(values)
    return path.read_bytes()


def upload_client(
    storage: UploadStorage,
    *,
    decoded_bytes: int = 256 * 1024**2,
    block_bytes: int = 16 * 1024**2,
) -> TestClient:
    """Mount both real upload adapters and the common inventory with one budget.

    Args:
        storage: Shared storage rooted in the test directory.
        decoded_bytes: Raster-only decoded-source admission ceiling.
        block_bytes: Raster-only decoded native-block admission ceiling.

    Returns:
        HTTPS client whose context initializes upload storage.
    """
    application = FastAPI()
    application.include_router(
        create_vector_uploads_router(
            VectorUploadStore(storage.root, None, storage=storage), LocalReadSlots(1)
        )
    )
    application.include_router(create_uploads_router(storage))
    application.include_router(
        create_raster_uploads_router(
            RasterUploadStore(storage, LocalReadSlots(1), decoded_bytes, block_bytes)
        )
    )
    return TestClient(application, base_url="https://testserver")


@pytest.mark.parametrize("bigtiff", ["YES", "NO"])
@pytest.mark.parametrize("endianness", ["LITTLE", "BIG"])
def test_binary_mask_is_private_immutable_and_visible_in_shared_inventory(
    tmp_path: Path, bigtiff: str, endianness: str
) -> None:
    """Admit a mask once and preserve its bytes, privacy and combined usage metadata.

    Args:
        tmp_path: Disposable upload storage and GeoTIFF fixture.
        bigtiff: File format requested from the TIFF writer.
        endianness: Byte order of the uploaded mask.
    """
    storage = UploadStorage(tmp_path / "uploads")
    body = mask_bytes(
        tmp_path / "reference.tif", bigtiff=bigtiff, endianness=endianness
    )
    with upload_client(storage) as client:
        response = client.post(
            "/api/raster-uploads",
            params={"name": "Reference sites"},
            headers=HEADERS,
            content=body,
        )
        assert response.status_code == 201, response.text
        record = response.json()
        assert record["kind"] == "raster"
        assert record["reference_cells"] == 1
        assert record["sha256"] == hashlib.sha256(body).hexdigest()
        assert record["bounds"] == [-4, 0, 0, 4]
        assert response.headers["cache-control"] == "private, no-store"
        owner = hashlib.sha256(client.cookies[COOKIE].encode()).hexdigest()
        _, path = storage.get_upload_source(owner, UUID(record["id"]), "raster")
        assert path.read_bytes() == body
        summary = client.get("/api/uploads").json()
        assert summary["used_files"] == 1
        assert summary["max_files"] == 100
        assert summary["uploads"][0]["expires_at"] == record["expires_at"]
        client.cookies.clear()
        unavailable = client.get(f"/api/raster-uploads/{record['id']}")
        assert unavailable.status_code == 404
        assert str(tmp_path) not in unavailable.text
        assert client.get("/api/uploads").json()["uploads"] == []


@pytest.mark.parametrize(
    "options",
    [{"value": 2}, {"value": 0}, {"dtype": "uint16"}, {"count": 2}, {"crs": None}],
)
def test_unsupported_masks_leave_no_stored_file(
    tmp_path: Path, options: dict[str, object]
) -> None:
    """Reject unsupported or meaningless masks without consuming a shared slot.

    Args:
        tmp_path: Disposable upload storage and candidate fixture.
        options: Invalid source characteristic passed to the native writer.
    """
    storage = UploadStorage(tmp_path / "uploads")
    body = mask_bytes(tmp_path / "candidate.tif", **options)
    with upload_client(storage) as client:
        response = client.post(
            "/api/raster-uploads",
            params={"name": "Candidate"},
            headers=HEADERS,
            content=body,
        )
        assert response.status_code == 422, response.text
        assert client.get("/api/uploads").json()["used_files"] == 0
        assert list(storage.root.glob("*/.pending-*")) == []


def test_compressed_mask_is_checked_against_decoded_size(tmp_path: Path) -> None:
    """Apply raster admission limits to decoded cells before scanning values.

    Args:
        tmp_path: Disposable storage and compressed mask fixture.
    """
    storage = UploadStorage(tmp_path / "uploads")
    with upload_client(storage, decoded_bytes=8) as client:
        response = client.post(
            "/api/raster-uploads",
            params={"name": "Too many cells"},
            headers=HEADERS,
            content=mask_bytes(tmp_path / "compressed.tif"),
        )
        assert response.status_code == 422
        assert "uncompressed" in response.json()["detail"]
        assert client.get("/api/uploads").json()["used_files"] == 0


def test_unavailable_inspection_releases_staging_for_retry(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Reject disguised files before scheduling and retry valid masks after an outage.

    Args:
        tmp_path: Isolated upload volume and real binary mask fixture.
        monkeypatch: Make native worker scheduling unavailable during admission.
    """
    from eolab_jobs.scheduling import RequestSchedulerUnavailable

    storage = UploadStorage(tmp_path / "uploads")
    body = mask_bytes(tmp_path / "mask.tif")
    with upload_client(storage) as client:
        with monkeypatch.context() as unavailable:
            unavailable.setattr(
                LocalReadSlots, "acquire", Mock(side_effect=RequestSchedulerUnavailable)
            )
            disguised = client.post(
                "/api/raster-uploads?name=Mask.tif",
                headers={**HEADERS, "Content-Type": "image/tiff"},
                content=b"plain text",
            )
            assert disguised.status_code == 422, disguised.text
            assert disguised.headers["cache-control"] == "private, no-store"
            assert str(tmp_path) not in disguised.text
            assert list(storage.root.glob("*/.pending-*")) == []
            rejected = client.post(
                "/api/raster-uploads?name=Mask", headers=HEADERS, content=body
            )
            assert rejected.status_code == 503
            assert rejected.headers["cache-control"] == "private, no-store"
            assert rejected.json() == {
                "detail": "Mask inspection is unavailable. Try again shortly."
            }
            assert client.get("/api/uploads").json()["used_files"] == 0
            assert list(storage.root.glob("*/.pending-*")) == []
        accepted = client.post(
            "/api/raster-uploads?name=Mask", headers=HEADERS, content=body
        )
        assert accepted.status_code == 201
        assert accepted.json()["reference_cells"] == 1


def test_polygons_and_rasters_share_slots_and_deletion_frees_one(
    tmp_path: Path,
) -> None:
    """Enforce one allowance across both real HTTP adapters and permit replacement.

    Args:
        tmp_path: Disposable shared volume and source fixtures.
    """
    storage = UploadStorage(tmp_path / "uploads", owner_max_files=2)
    polygon = write_layer(tmp_path / "polygons.gpkg")
    raster = mask_bytes(tmp_path / "mask.tif")
    with upload_client(storage) as client:
        polygon_upload = client.post(
            "/api/vector-uploads",
            params={"name": "Polygons"},
            headers=HEADERS,
            content=polygon,
        )
        assert polygon_upload.status_code == 201, polygon_upload.text
        accepted = client.post(
            "/api/raster-uploads",
            params={"name": "Reference mask"},
            headers=HEADERS,
            content=raster,
        )
        assert accepted.status_code == 201, accepted.text
        rejected = client.post(
            "/api/vector-uploads",
            params={"name": "Extra polygons"},
            headers=HEADERS,
            content=polygon,
        )
        assert rejected.status_code == 409, rejected.text
        assert "upload limit (2)" in rejected.json()["detail"]
        summary = client.get("/api/uploads").json()
        assert summary["used_files"] == summary["max_files"] == 2
        assert {upload["kind"] for upload in summary["uploads"]} == {"vector", "raster"}
        removed = client.delete(
            f"/api/raster-uploads/{accepted.json()['id']}", headers=HEADERS
        )
        assert removed.status_code == 204
        assert client.get("/api/uploads").json()["used_files"] == 1
        replacement = client.post(
            "/api/raster-uploads",
            params={"name": "Replacement"},
            headers=HEADERS,
            content=raster,
        )
        assert replacement.status_code == 201, replacement.text


def test_workers_reject_files_if_linux_cannot_limit_memory(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Reject valid uploads if the child cannot enforce its memory ceiling.

    Args:
        tmp_path: Staged files for each native inspection entry point.
        monkeypatch: Simulate Linux resource limits without changing the test process.
    """
    mask, layer, document = (tmp_path / name for name in ("a.tif", "a.gpkg", "a.json"))
    mask_bytes(mask)
    original = write_layer(layer)
    body = b'{"type":"Polygon","coordinates":[[[0,0],[1,0],[0,1],[0,0]]]}'
    document.write_bytes(body)
    pending = PendingUpload(
        "a" * 64,
        "vector",
        tmp_path,
        document,
        len(body),
        hashlib.sha256(body).hexdigest(),
    )
    resource = Mock(RLIMIT_AS=9, RLIM_INFINITY=-1)
    resource.getrlimit.side_effect = [(-1, -1), (1024**3, -1), (1024**3, 1024**3)]
    resource.setrlimit.side_effect = OSError("limit unavailable")
    monkeypatch.setitem(sys.modules, "resource", resource)
    monkeypatch.setattr(bounded_process, "sys", SimpleNamespace(platform="linux"))
    result = Mock()
    convert_geojson(result, pending, 1024**2)
    assert result.put.call_args.args[0][0] == 422
    assert document.read_bytes() == body
    inspect_geopackage(result, layer, len(original))
    assert isinstance(result.put.call_args.args[0], str)
    inspect_raster_mask(result, mask, 1024**2, 1024**2)
    assert result.put.call_count == 3
    assert isinstance(result.put.call_args.args[0], str)
    assert [call.args for call in resource.setrlimit.call_args_list] == [
        (resource.RLIMIT_AS, (limit, limit))
        for limit in (2 * 1024**3, 1024**3, 1024**3)
    ]


def test_native_blocks_are_bounded_before_pixel_decoding(tmp_path: Path) -> None:
    """Reject a compressed TIFF whose native block exceeds inspection capacity.

    Args:
        tmp_path: Disposable source fixture and storage.
    """
    storage = UploadStorage(tmp_path / "uploads")
    with upload_client(storage, block_bytes=16) as client:
        response = client.post(
            "/api/raster-uploads",
            params={"name": "Large block"},
            headers=HEADERS,
            content=mask_bytes(tmp_path / "block.tif"),
        )
        assert response.status_code == 422
        assert "block" in response.json()["detail"]
        assert client.get("/api/uploads").json()["used_files"] == 0


def test_other_containers_and_cross_origin_uploads_are_rejected(tmp_path: Path) -> None:
    """Allow only actual GeoTIFFs received through the private same-origin boundary.

    Args:
        tmp_path: Disposable upload volume.
    """
    storage = UploadStorage(tmp_path / "uploads")
    with upload_client(storage) as client:
        response = client.post(
            "/api/raster-uploads",
            params={"name": "Not a TIFF"},
            headers=HEADERS,
            content=b'<VRTDataset rasterXSize="4" rasterYSize="4"></VRTDataset>',
        )
        assert response.status_code == 422
        denied = client.post(
            "/api/raster-uploads",
            params={"name": "Cross-site"},
            headers={**HEADERS, "Origin": "https://another.example"},
            content=b"not admitted",
        )
        assert denied.status_code == 403
        assert denied.headers["cache-control"] == "private, no-store"
        assert client.get("/api/uploads").json()["used_files"] == 0


def test_raster_admission_limits_are_configurable_positive_bytes(
    configured_environment: None,
    version_file_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Keep raster upload limits at their configured external admission boundary.

    Args:
        configured_environment: Complete application settings fixture.
        version_file_path: Disposable application version file.
        monkeypatch: Isolated administrator configuration.
    """
    from eolab_app.settings import load_settings

    monkeypatch.setenv("RASTER_UPLOAD_MAX_DECODED_BYTES", "1024")
    monkeypatch.setenv("RASTER_UPLOAD_MAX_BLOCK_BYTES", "128")
    settings = load_settings(version_file_path)
    assert settings.raster_upload_max_decoded_bytes == 1024
    assert settings.raster_upload_max_block_bytes == 128
    for variable in (
        "RASTER_UPLOAD_MAX_DECODED_BYTES",
        "RASTER_UPLOAD_MAX_BLOCK_BYTES",
    ):
        for invalid in ("0", "-1", "1.5", ""):
            monkeypatch.setenv(variable, invalid)
            with pytest.raises(ValueError):
                load_settings(version_file_path)
        monkeypatch.delenv(variable)

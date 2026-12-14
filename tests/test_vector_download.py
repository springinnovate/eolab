"""Exercise complete vector downloads from mounted and browser-owned sources."""

import asyncio
import tempfile
from pathlib import Path
from typing import Any

import fiona
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from catalog_selection_support import FixtureCatalog
from raster_source_support import LocalReadSlots
from tests.test_vector_geometry_edit import _write_parcels
from tests.test_raster_source_access import _vector_result_sampler
from eolab_app.attribute_filter import VectorFilter
from eolab_app.catalog.data_permissions import CatalogPermissionDenied
from eolab_app.routes.vector_uploads import create_vector_uploads_router
from eolab_app.routes.vector_sampling import create_vector_sampling_router
from eolab_app.source_files import SourceFileError
from eolab_app.vector.models import ResolvedVectorSource
from eolab_app.vector_uploads import VectorUploadStore
from eolab_app.vector.sampling import VectorSamplingService

URL = "/api/vector-sampling/download"
LAYER = {
    "collectionId": "eolab-mounted-vectors",
    "itemId": "sites",
    "assetKey": "data",
    "layerName": "sites",
    "filter": {},
}


@pytest.mark.parametrize("format_name", ["geopackage", "shapefile"])
def test_download_one_original_layer(
    tmp_path: Path, format_name: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Compare the delivered file with all source rows and exclude sibling layers.

    Args:
        tmp_path: Workspace for the original data and the browser's saved file.
        format_name: Mounted vector format without recorded size metadata.
        monkeypatch: Apply the byte limit at the measured size of this small package.
    """
    package = format_name == "geopackage"
    path = tmp_path / ("sites.gpkg" if package else "sites.shp")
    options = dict(
        driver="GPKG" if package else "ESRI Shapefile",
        crs="EPSG:3857",
        schema={"geometry": "Point", "properties": {"label": "str", "number": "int64"}},
        encoding="UTF-8",
    )
    if package:
        with fiona.open(path, "w", layer="private", **options):
            pass
    else:
        options["schema"]["properties"].update({"fid": "str", "geom": "str"})
    with fiona.open(path, "w", layer="sites", **options) as dataset:
        for i, number in enumerate([2**53 + 1, None]):
            properties = {"label": f"Café {i}", "number": number}
            if not package:
                properties.update(fid="f", geom="g")
            dataset.write(
                {
                    "geometry": {"type": "Point", "coordinates": (i + 0.25, 4000 + i)},
                    "properties": properties,
                }
            )
    catalog = FixtureCatalog(
        ResolvedVectorSource("mounted", format_name, path, "data", "sites")
    )
    service = VectorSamplingService(catalog, catalog, attribute_slots=LocalReadSlots(1))
    app = FastAPI()
    app.include_router(create_vector_sampling_router(service))
    monkeypatch.setattr(tempfile, "tempdir", str(tmp_path))
    with TestClient(app) as client:
        result = client.post(URL, json=LAYER)
        assert result.status_code == 200, result.text
        assert result.headers["content-type"] == "application/geopackage+sqlite3"
        assert (
            result.headers["content-disposition"] == 'attachment; filename="layer.gpkg"'
        )
        assert result.headers["cache-control"] == "private, no-store"
        saved = tmp_path / "saved.gpkg"
        saved.write_bytes(result.content)
        assert fiona.listlayers(saved) == ["sites"]
        with fiona.open(path, layer="sites") as original, fiona.open(saved) as copy:
            assert original.crs == copy.crs
            assert len(copy) == len(original) == 2
            for before, after in zip(original, copy, strict=True):
                assert before.id == after.id
                assert before.geometry == after.geometry
                assert dict(before.properties) == dict(after.properties)
        assert (
            client.post(URL, json={**LAYER, "layerName": "private"}).status_code == 409
        )
        assert client.post(URL, json={**LAYER, "path": str(path)}).status_code == 422
        predicate = {"rules": [{"field": "number", "operator": "gt", "value": 0}]}
        assert client.post(URL, json={**LAYER, "filter": predicate}).status_code == 422
        if package:
            limit = "eolab_app.vector.download.MAX_VECTOR_DOWNLOAD_BYTES"
            monkeypatch.setattr(limit, len(result.content))
            assert client.post(URL, json=LAYER).status_code == 200
            monkeypatch.setattr(limit, len(result.content) - 1)
            rejected = client.post(URL, json=LAYER)
            assert rejected.status_code == 413
            assert "1 GB" in rejected.json()["detail"]
            assert "content-disposition" not in rejected.headers

        async def guarded_item(request: Any) -> dict[str, Any]:
            """Return a catalog item whose primary asset is restricted.

            Args:
                request: Path-free original selection.

            Returns:
                Public metadata with locked original bytes.
            """
            item = await FixtureCatalog.get_item(catalog, request)
            item["assets"] = {"data": {"eolab:access": {"kind": "guarded"}}}
            return item

        monkeypatch.setattr(catalog, "get_item", guarded_item)
        with pytest.raises(CatalogPermissionDenied):
            client.post(URL, json=LAYER)
    assert not list(tmp_path.glob("vector-download-*"))


def test_download_private_upload(tmp_path: Path) -> None:
    """Deliver all original parcels to the uploading browser alone.

    Args:
        tmp_path: Isolated upload store, source and downloaded GeoPackage.
    """
    source = tmp_path / "parcels.gpkg"
    _write_parcels(source, 2**53 + 1)
    catalog = FixtureCatalog(
        ResolvedVectorSource("mounted", "geopackage", source, "data", "parcels")
    )
    slots = LocalReadSlots(1)
    store = VectorUploadStore(tmp_path / "uploads", max_bytes=None)
    sampler = VectorSamplingService(
        catalog, catalog, uploads=store, attribute_slots=slots
    )
    app = FastAPI()
    app.include_router(create_vector_uploads_router(store, slots))
    app.include_router(create_vector_sampling_router(sampler))
    headers = {"X-EOLab-Uploads": "1"}
    with TestClient(app, base_url="https://eolab.test") as client:
        client.get("/api/vector-uploads")
        uploaded = client.post(
            "/api/vector-uploads",
            params={"name": "parcels.gpkg"},
            content=source.read_bytes(),
            headers={**headers, "Content-Type": "application/geopackage+sqlite3"},
        )
        assert uploaded.status_code == 201, uploaded.text
        layer = {
            "uploadId": uploaded.json()["id"],
            "layerName": "parcels",
            "filter": {},
        }
        result = client.post(URL, headers=headers, json=layer)
        assert result.status_code == 200, result.text
        saved = tmp_path / "saved.gpkg"
        saved.write_bytes(result.content)
        with fiona.open(source) as original, fiona.open(saved) as copy:
            assert len(copy) == 2
            for before, after in zip(original, copy, strict=True):
                assert before.id == after.id
                assert before.geometry == after.geometry
                assert before.properties == after.properties
        client.cookies.clear()
        client.get("/api/vector-uploads")
        assert client.post(URL, headers=headers, json=layer).status_code == 404


def test_download_checks_private_owner_and_expiry(tmp_path: Path) -> None:
    """Only a live result's owner can create a file and each read releases its lease.

    Args:
        tmp_path: Temporary original result and destination directory.
    """
    sampler, authority, source = _vector_result_sampler(
        tmp_path, attribute_slots=LocalReadSlots(1)
    )
    layer = source.model_copy(
        update={"filter": VectorFilter(), "calculated_fields": ()}
    )
    saved = tmp_path / "download.gpkg"
    with pytest.raises(SourceFileError):
        asyncio.run(sampler.prepare_download(layer, "other", saved))
    assert not saved.exists() and not authority.leases
    asyncio.run(sampler.prepare_download(layer, "owner", saved))
    assert fiona.listlayers(saved) == ["polygons"] and not authority.leases
    authority.ready = False
    with pytest.raises(SourceFileError):
        asyncio.run(sampler.prepare_download(layer, "owner", tmp_path / "expired.gpkg"))
    assert not (tmp_path / "expired.gpkg").exists() and not authority.leases

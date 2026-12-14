"""Exercise private polygon admission and ownership through the real upload API."""

import asyncio
from collections.abc import AsyncIterator
from contextlib import closing
import hashlib
from io import FileIO
import json
from pathlib import Path
import sqlite3
from threading import Event
from typing import Any, IO
from unittest.mock import Mock
from uuid import UUID, uuid4

import fiona
from fiona.model import to_dict
from fastapi import FastAPI
from fastapi.testclient import TestClient
from pyproj import CRS
import pytest
from starlette.requests import ClientDisconnect

from eolab_app.execution.bounded_process import ProcessResultWriter, run_bounded_process
from eolab_app.routes.annotation_sessions import create_annotation_sessions_router
from eolab_app.routes.browser_identity import COOKIE
from eolab_app.routes.vector_uploads import create_vector_uploads_router
from eolab_app.settings import load_settings
from eolab_app.upload_storage import UploadStorage
from eolab_app.vector.errors import VectorConflictError
from eolab_app.vector.fields import OgrVectorFieldReader
from eolab_app.vector.models import ResolvedVectorSource
from eolab_app.vector.sources import resolve_uploaded_vector
from eolab_app.vector_uploads import VectorUploadStore
from eolab_jobs.scheduling import RequestSchedulerUnavailable
from raster_source_support import LocalReadSlots

BASE = "/api/vector-uploads"
HEADERS = {"X-EOLab-Uploads": "1"}


def _wetland_feature() -> dict[str, Any]:
    """Build a fresh polygon feature for the GeoJSON and GeoPackage uploads.

    Returns:
        Projected exterior and hole rings with string, integer and decimal fields.
    """
    return {
        "geometry": {
            "coordinates": [
                [
                    (0.0, 0.0),
                    (1000.0, 0.0),
                    (1000.0, 1000.0),
                    (0.0, 1000.0),
                    (0.0, 0.0),
                ],
                [
                    (200.0, 200.0),
                    (200.0, 400.0),
                    (400.0, 400.0),
                    (400.0, 200.0),
                    (200.0, 200.0),
                ],
            ],
            "type": "Polygon",
        },
        "properties": {"label": "Café wetlands", "count": 7, "weight": 2.5},
        "type": "Feature",
    }


def write_layer(
    path: Path,
    geometry: str = "Polygon",
    crs: str | None = "EPSG:3857",
    layer: str = "areas",
) -> bytes:
    """Create a real GeoPackage layer with attributes and a polygon hole.

    Args:
        path: Disposable GeoPackage to create or extend.
        geometry: Native geometry type to write.
        crs: CRS for admission, or None to exercise missing metadata.
        layer: Exact native layer name.

    Returns:
        Original file bytes after the writer closes.
    """
    feature = _wetland_feature()
    rings = feature["geometry"]["coordinates"]
    coordinates = rings
    if geometry == "MultiPolygon":
        coordinates = [
            rings,
            [[(3000, 0), (4000, 0), (4000, 1000), (3000, 1000), (3000, 0)]],
        ]
    if geometry == "Point":
        coordinates = (100, 200)
    with fiona.open(
        path,
        "w",
        driver="GPKG",
        layer=layer,
        crs=crs,
        schema={
            "geometry": geometry,
            "properties": {"label": "str", "count": "int", "weight": "float"},
        },
    ) as dataset:
        feature["geometry"] = {"type": geometry, "coordinates": coordinates}
        dataset.write(feature)
    return path.read_bytes()


def client_for(store: VectorUploadStore) -> TestClient:
    """Mount the real upload router without unrelated application services.

    Args:
        store: Real upload storage rooted in the test directory.

    Returns:
        HTTPS client whose context starts and stops the router lifespan.
    """
    app = FastAPI()
    app.include_router(create_vector_uploads_router(store, LocalReadSlots(1)))
    return TestClient(app, base_url="https://testserver")


def test_scheduler_outage_discards_staged_upload_and_allows_retry(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Reject disguised files before scheduling and retry valid polygons after an outage.

    Args:
        tmp_path: Isolated private storage and original GeoPackage.
        monkeypatch: Make native worker scheduling unavailable during admission.
    """
    store = VectorUploadStore(tmp_path / "uploads", None)
    body = write_layer(tmp_path / "original.gpkg")
    with client_for(store) as client:
        with monkeypatch.context() as unavailable:
            unavailable.setattr(
                LocalReadSlots, "acquire", Mock(side_effect=RequestSchedulerUnavailable)
            )
            for extension, media_type in (
                ("gpkg", "application/geopackage+sqlite3"),
                ("geojson", "application/geo+json"),
            ):
                disguised = client.post(
                    BASE,
                    params={"name": f"Wetlands.{extension}"},
                    headers={**HEADERS, "Content-Type": media_type},
                    content=b"plain text",
                )
                assert disguised.status_code == 422, disguised.text
                assert disguised.headers["Cache-Control"] == "private, no-store"
                assert str(tmp_path) not in disguised.text
                assert list(store.root.glob("*/.pending-*")) == []
            denied = client.post(
                BASE, params={"name": "Wetlands"}, headers=HEADERS, content=body
            )
            assert denied.status_code == 503, denied.text
            assert denied.headers["Cache-Control"] == "private, no-store"
            assert denied.json() == {
                "detail": "The job scheduler is unavailable. Try again shortly."
            }
            assert client.get(BASE).json() == []
            assert list(store.root.glob("*/.pending-*")) == []
        accepted = client.post(
            BASE, params={"name": "Wetlands"}, headers=HEADERS, content=body
        )
        assert accepted.status_code == 201, accepted.text
        assert accepted.json()["layer_name"] == "areas"
        assert [record["id"] for record in client.get(BASE).json()] == [
            accepted.json()["id"]
        ]


@pytest.mark.parametrize("envelope", ["FeatureCollection", "Feature", "Polygon"])
@pytest.mark.parametrize(
    "declared_crs,elevation", [(True, False), (False, False), (False, True)]
)
def test_geojson_upload_preserves_geometry_and_attributes(
    tmp_path: Path, envelope: str, declared_crs: bool, elevation: bool
) -> None:
    """Admit GeoJSON through the normal upload API and reopen its stored polygons.

    Args:
        tmp_path: Isolated source and private upload volume.
        envelope: Standard GeoJSON document form sent by the browser.
        declared_crs: Preserve an explicit projected CRS or use GeoJSON's WGS84 default.
        elevation: Preserve third coordinates when the source supplies elevations.
    """
    feature = _wetland_feature()
    if not declared_crs:
        feature["geometry"]["coordinates"] = [
            [(x / 1000, y / 1000) for x, y in ring]
            for ring in feature["geometry"]["coordinates"]
        ]
    if elevation:
        feature["geometry"]["coordinates"] = [
            [(*point, 12.5) for point in ring]
            for ring in feature["geometry"]["coordinates"]
        ]
    feature["properties"].update({"fid": "external id", "geom": "field value"})
    document = {
        "type": "FeatureCollection",
        "features": [
            feature,
            {
                **feature,
                "geometry": {
                    "type": "MultiPolygon",
                    "coordinates": [feature["geometry"]["coordinates"]],
                },
            },
        ],
    }
    if envelope == "Feature":
        document = feature
    elif envelope == "Polygon":
        document = feature["geometry"]
    if declared_crs:
        document["crs"] = {"type": "name", "properties": {"name": "EPSG:3857"}}
    body = json.dumps(document).encode()
    if envelope == "Feature" and declared_crs:
        body = b"\xef\xbb\xbf" + b" " * 80 + body
    store = VectorUploadStore(tmp_path / "uploads", None)
    with client_for(store) as client, client_for(store) as other:
        response = client.post(
            BASE,
            params={"name": "Wetlands"},
            headers={**HEADERS, "Content-Type": "application/geo+json; charset=utf-8"},
            content=body,
        )
        assert response.status_code == 201, response.text
        record = response.json()
        owner = hashlib.sha256(client.cookies[COOKIE].encode()).hexdigest()
        metadata, path = store.get_upload_source(owner, UUID(record["id"]))
        assert metadata.size_bytes == path.stat().st_size
        assert metadata.geometry_type == "MultiPolygon"
        assert CRS.from_wkt(metadata.crs_wkt).to_2d().to_epsg() == (
            3857 if declared_crs else 4326
        )
        with fiona.open(path) as dataset:
            assert dataset.driver == "GPKG"
            rows = [to_dict(row) for row in dataset]
        assert len(rows) == (2 if envelope == "FeatureCollection" else 1)
        for row in rows:
            assert row["geometry"]["coordinates"] == [
                feature["geometry"]["coordinates"]
            ]
            assert row["properties"] == (
                {} if envelope == "Polygon" else feature["properties"]
            )
        assert other.get(f"{BASE}/{record['id']}").status_code == 404
        assert client.get(BASE).json() == [record]
        assert sorted(p.name for p in path.parent.iterdir()) == [
            "metadata.json",
            "source.gpkg",
            "values.json",
        ]
        retained = store.retain_source(path)
        assert (
            client.delete(f"{BASE}/{record['id']}", headers=HEADERS).status_code == 204
        )
        assert store.get_retained_source(retained).is_file()
        store.remove_unretained_sources(set())


@pytest.mark.parametrize(
    "body",
    [
        b"not JSON",
        pytest.param(
            b'{"type":"Polygon","coordinates":[[[0,0],[1,0],[0,1],[0,0]]]} {}',
            id="extra-document",
        ),
        pytest.param(
            b'{"type":"Polygon","coordinates":[[[0,0],[1,0],[0,1],[0,0]]],"extra":'
            + b"[" * 64
            + b"]" * 64
            + b"}",
            id="deeply-nested",
        ),
        b'{"type":"FeatureCollection","features":[]}',
        b'{"type":"Feature","properties":{},"geometry":null}',
        b'{"type":"Point","coordinates":[0,0]}',
        b'{"type":"FeatureCollection","features":[{"type":"Feature","properties":{},"geometry":{"type":"Polygon","coordinates":[[[0,0],[1,0],[0,1],[0,0]]]}},{"type":"Feature","properties":{},"geometry":{"type":"Point","coordinates":[0,0]}}]}',
    ],
)
def test_invalid_geojson_cleans_staging(tmp_path: Path, body: bytes) -> None:
    """Reject unreadable or non-polygon GeoJSON without publishing partial data.

    Args:
        tmp_path: Isolated upload volume.
        body: Invalid or unsupported user-selected document.
    """
    store = VectorUploadStore(tmp_path / "uploads", None)
    with client_for(store) as client:
        response = client.post(
            BASE,
            params={"name": "Invalid"},
            headers={**HEADERS, "Content-Type": "application/geo+json"},
            content=body,
        )
        assert response.status_code == 422, response.text
        assert str(tmp_path) not in response.text
        assert client.get(BASE).json() == []
        assert not any(path.is_file() for path in store.root.rglob("*"))


@pytest.mark.parametrize("budget", ["converted-file", "owner", "global"])
def test_geojson_conversion_respects_storage_limits(
    tmp_path: Path, budget: str
) -> None:
    """Charge the converted file and clean both files when admission exceeds a quota.

    Args:
        tmp_path: Isolated upload volume.
        budget: Quota smaller than the converted GeoPackage, but larger than the input.
    """
    storage = UploadStorage(
        tmp_path / "uploads",
        max_bytes=4096 if budget == "converted-file" else 1024**2,
        owner_max_bytes=4096 if budget == "owner" else 1024**2,
        global_max_bytes=4096 if budget == "global" else 1024**2,
    )
    store = VectorUploadStore(storage.root, None, storage=storage)
    with client_for(store) as client:
        response = client.post(
            BASE,
            params={"name": "Too large"},
            headers={**HEADERS, "Content-Type": "application/geo+json"},
            content=b'{"type":"Polygon","coordinates":[[[0,0],[1,0],[0,1],[0,0]]]}',
        )
        assert response.status_code == (
            503 if budget == "global" else 413
        ), response.text
        assert client.get(BASE).json() == []
        assert not any(path.is_file() for path in store.root.rglob("*"))


@pytest.mark.parametrize("geometry", ["Polygon", "MultiPolygon"])
def test_preserves_original_file_and_reopens_after_startup_cleanup(
    tmp_path: Path,
    geometry: str,
) -> None:
    """Preserve an upload's fields, geometry, CRS and bytes across restart.

    Args:
        tmp_path: Isolated upload volume and input fixture.
        geometry: Supported polygon geometry variant.
    """
    source = tmp_path / "original.gpkg"
    body = write_layer(source, geometry)
    store = VectorUploadStore(tmp_path / "uploads", None)
    with client_for(store) as client:
        response = client.post(
            BASE,
            params={"name": "../Private wetlands.gpkg"},
            headers=HEADERS,
            content=body,
        )
        assert response.status_code == 201, response.text
        record = response.json()
        UUID(record["id"])
        assert record["name"] == "../Private wetlands.gpkg"
        assert record["geometry_type"] == geometry
        assert record["layer_name"] == "areas"
        assert set(record["fields"]) == {"label", "count", "weight"}
        assert fiona.crs.CRS.from_wkt(record["crs_wkt"]).to_epsg() == 3857
        assert record["size_bytes"] == len(body)
        assert response.headers["Cache-Control"] == "private, no-store"
        token = client.cookies[COOKIE]
        owner = hashlib.sha256(token.encode()).hexdigest()
        directory = store.root / owner / record["id"]
        stored = directory / "source.gpkg"
        assert stored.read_bytes() == body
        with fiona.open(stored) as dataset, fiona.open(source) as original:
            actual, expected = next(iter(dataset)), next(iter(original))
            assert actual.geometry == expected.geometry
            assert dict(actual.properties) == dict(expected.properties)
        assert client.get(BASE).json() == [record]
        assert str(tmp_path) not in response.text and owner not in response.text
    for name in (".pending-interrupted", ".deleting-interrupted"):
        abandoned = store.root / owner / name
        abandoned.mkdir()
        (abandoned / "partial").write_bytes(b"unfinished")
    with client_for(VectorUploadStore(store.root, None)) as reopened:
        reopened.cookies.set(COOKIE, token)
        assert reopened.get(BASE).json() == [record]
        assert stored.read_bytes() == body
        assert sorted(path.name for path in directory.parent.iterdir()) == [
            record["id"]
        ]
        assert (
            reopened.delete(f"{BASE}/{record['id']}", headers=HEADERS).status_code
            == 204
        )
        assert not directory.exists()
        assert reopened.get(BASE).json() == []


def test_annotation_identity_is_reused_and_uploads_remain_private(
    tmp_path: Path,
) -> None:
    """Reuse the existing cookie while keeping other browsers outside ownership.

    Args:
        tmp_path: Isolated GeoPackage and upload directory.
    """

    class Memberships:
        """Capture the identity delivered to the existing annotation route."""

        owner: str | None = None

        def initialize_and_clean_join_attempts(self) -> None:
            """Leave this database-free membership fixture ready for requests."""

        def list_sessions(self, browser: str) -> list[dict[str, Any]]:
            """Capture a browser hash and return its empty memberships.

            Args:
                browser: Identity supplied by the real annotation dependency.

            Returns:
                No memberships; upload admission does not require joining one.
            """
            self.owner = browser
            return []

    body = write_layer(tmp_path / "source.gpkg")
    store = VectorUploadStore(tmp_path / "uploads", len(body))
    app, memberships = FastAPI(), Memberships()
    app.include_router(create_annotation_sessions_router(memberships))
    app.include_router(create_vector_uploads_router(store, LocalReadSlots(1)))
    with (
        TestClient(app, base_url="https://testserver") as owner,
        client_for(store) as other,
    ):
        assert owner.get("/api/annotation-sessions").status_code == 200
        cookie = owner.cookies[COOKIE]
        response = owner.post(
            BASE, params={"name": "Private"}, headers=HEADERS, content=body
        )
        assert response.status_code == 201, response.text
        identifier = response.json()["id"]
        assert owner.cookies[COOKIE] == cookie
        assert store.list_uploads(memberships.owner)[0].id == UUID(identifier)
        metadata = owner.get(f"{BASE}/{identifier}")
        assert metadata.status_code == 200
        assert metadata.json() == response.json()
        assert metadata.headers["Cache-Control"] == "private, no-store"
        assert metadata.headers["X-Content-Type-Options"] == "nosniff"
        assert str(tmp_path) not in metadata.text
        assert memberships.owner not in metadata.text and cookie not in metadata.text
        untyped = owner.post(
            BASE, params={"name": "Untyped"}, headers=HEADERS, content=body
        ).json()["id"]
        metadata_path = store.root / memberships.owner / untyped / "metadata.json"
        fields = json.loads(metadata_path.read_bytes())
        del fields["kind"]
        metadata_path.write_text(json.dumps(fields))
        assert [upload["id"] for upload in owner.get(BASE).json()] == [identifier]
        assert owner.get(f"{BASE}/{untyped}").status_code == 404
        assert other.delete(f"{BASE}/{untyped}", headers=HEADERS).status_code == 404
        assert owner.delete(f"{BASE}/{untyped}", headers=HEADERS).status_code == 204
        assert other.get(BASE).json() == []
        unknown = owner.get(f"{BASE}/{uuid4()}")
        denied_read = other.get(f"{BASE}/{identifier}")
        assert denied_read.status_code == unknown.status_code == 404
        assert denied_read.json() == unknown.json()
        assert denied_read.headers["Cache-Control"] == "private, no-store"
        denied = other.delete(f"{BASE}/{identifier}", headers=HEADERS)
        assert denied.status_code == 404
        assert denied.headers["Cache-Control"] == "private, no-store"
        assert len(owner.get(BASE).json()) == 1
        assert owner.delete(f"{BASE}/{identifier}").status_code == 403
        assert owner.delete(f"{BASE}/{identifier}", headers=HEADERS).status_code == 204
        deleted = owner.get(f"{BASE}/{identifier}")
        assert deleted.status_code == 404 and deleted.json() == unknown.json()


def read_uploaded_fields(
    writer: ProcessResultWriter, source: ResolvedVectorSource
) -> None:
    """Read original attributes in a child using only its explicit source grant.

    Args:
        writer: Supervisor pipe receiving ordinary field results or a safe error.
        source: Private grant returned by the real ownership boundary.
    """
    reader = OgrVectorFieldReader()
    try:
        writer.put(
            (
                reader.read_numbers(source, "count", 10, Event()),
                reader.read_categories(source, "label", 10, Event()),
            )
        )
    except VectorConflictError as error:
        writer.put(error)


@pytest.mark.parametrize("source_format", ["geopackage", "geojson"])
def test_authorized_grant_uses_native_field_reader_and_reports_deleted_file(
    tmp_path: Path,
    source_format: str,
) -> None:
    """Use the ordinary native reader without browser credentials or rendering.

    Args:
        tmp_path: Isolated original GeoPackage and private upload volume.
        source_format: Accepted polygon file format sent through the upload API.
    """
    pytest.importorskip("osgeo")
    body = write_layer(tmp_path / "source.gpkg")
    headers = HEADERS
    if source_format == "geojson":
        with fiona.open(tmp_path / "source.gpkg") as dataset:
            collection = {
                "type": "FeatureCollection",
                "features": [to_dict(row) for row in dataset],
                "crs": {"type": "name", "properties": {"name": "EPSG:3857"}},
            }
        body = json.dumps(collection).encode()
        headers = {**HEADERS, "Content-Type": "application/json"}
    store = VectorUploadStore(tmp_path / "uploads", None)
    with client_for(store) as client:
        record = client.post(
            BASE, params={"name": "Native read"}, headers=headers, content=body
        ).json()
        owner = hashlib.sha256(client.cookies[COOKIE].encode()).hexdigest()
        metadata, grant = resolve_uploaded_vector(store, owner, UUID(record["id"]))
        assert metadata.model_dump(mode="json") == record
        numbers, categories = asyncio.run(
            run_bounded_process(read_uploaded_fields, (grant,), 30)
        )
        assert numbers.complete and numbers.values == (7.0,)
        assert categories.complete and categories.counts == (("Café wetlands", 1),)
        assert (
            client.delete(f"{BASE}/{record['id']}", headers=HEADERS).status_code == 204
        )
        failure = asyncio.run(run_bounded_process(read_uploaded_fields, (grant,), 30))
        assert isinstance(failure, VectorConflictError)
        assert str(tmp_path) not in str(failure)


@pytest.mark.parametrize(
    "case", ["missing", "outside", "other-browser", "metadata", "directory"]
)
def test_source_access_confines_files_to_the_owned_upload(
    tmp_path: Path, case: str
) -> None:
    """Deny unavailable files and symlinks into another upload or outside storage.

    Args:
        tmp_path: Isolated original file and two browsers' upload directories.
        case: Missing source or the filesystem entry redirected out of its upload.
    """
    original = tmp_path / "source.gpkg"
    body = write_layer(original)
    store = VectorUploadStore(tmp_path / "uploads", None)
    with client_for(store) as owner, client_for(store) as other:
        records = []
        for client in (owner, other):
            record = client.post(
                BASE, params={"name": "Private"}, headers=HEADERS, content=body
            ).json()
            browser = hashlib.sha256(client.cookies[COOKIE].encode()).hexdigest()
            records.append((record, store.root / browser / record["id"]))
        record, directory = records[0]
        other_directory = records[1][1]
        entry = directory / "source.gpkg"
        if case == "missing":
            entry.unlink()
        else:
            target = original if case == "outside" else other_directory / "source.gpkg"
            if case == "metadata":
                entry, target = (
                    directory / "metadata.json",
                    other_directory / "metadata.json",
                )
            elif case == "directory":
                entry, target = directory, other_directory
            entry.rename(entry.with_name(f"{entry.name}.saved"))
            try:
                entry.symlink_to(target, target_is_directory=case == "directory")
            except OSError as error:
                pytest.skip(f"Symbolic links unavailable: {error}")
        response = owner.get(f"{BASE}/{record['id']}")
        assert response.status_code == 404
        assert response.headers["Cache-Control"] == "private, no-store"
        assert response.json() == owner.get(f"{BASE}/{uuid4()}").json()
        assert str(tmp_path) not in response.text


@pytest.mark.parametrize(
    "case",
    [
        "not-gpkg",
        "multiple",
        "point",
        "missing-crs",
        "trailing-data",
        "wrong-application",
        "view",
        "generated-column",
        "other-virtual-table",
    ],
)
def test_rejected_native_inputs_leave_no_files(tmp_path: Path, case: str) -> None:
    """Reject unsupported GeoPackage containers and schemas without publishing them.

    Args:
        tmp_path: Isolated source and upload directory.
        case: Unsupported file or layer metadata to exercise.
    """
    source = tmp_path / "source.gpkg"
    body = b'{"type":"FeatureCollection","features":[]}'
    if case != "not-gpkg":
        body = write_layer(
            source,
            "Point" if case == "point" else "Polygon",
            None if case == "missing-crs" else "EPSG:3857",
        )
    if case == "multiple":
        body = write_layer(source, layer="second")
    if case == "trailing-data":
        body += b"extra data"
    changes = {
        "wrong-application": "PRAGMA application_id = 0",
        "view": "CREATE VIEW labels AS SELECT label FROM areas",
        "generated-column": "ALTER TABLE areas ADD COLUMN copy TEXT AS (label)",
        "other-virtual-table": "CREATE VIRTUAL TABLE notes USING fts5(title)",
    }
    if case in changes:
        with closing(sqlite3.connect(source)) as database:
            database.execute(changes[case])
        body = source.read_bytes()
    store = VectorUploadStore(tmp_path / "uploads", 2 * 1024 * 1024)
    with client_for(store) as client:
        response = client.post(
            BASE, params={"name": "Bad input"}, headers=HEADERS, content=body
        )
        assert response.status_code == 422, response.text
        assert response.headers["Cache-Control"] == "private, no-store"
        if case == "view":
            assert "view" in response.json()["detail"]
        if case == "other-virtual-table":
            assert "virtual table" in response.json()["detail"]
        assert str(tmp_path) not in response.text
        assert client.get(BASE).json() == []
        assert not any(path.is_file() for path in store.root.rglob("*"))


def test_http_boundaries_and_streamed_byte_limit(tmp_path: Path) -> None:
    """Reject invalid request identities, names, origins and oversized streams.

    Args:
        tmp_path: Isolated upload directory.
    """
    store = VectorUploadStore(tmp_path / "uploads", 8)
    with client_for(store) as client:
        for headers in (
            {},
            {**HEADERS, "Origin": "https://other.example"},
            {**HEADERS, "Sec-Fetch-Site": "cross-site"},
        ):
            assert (
                client.post(
                    BASE, params={"name": "Private"}, headers=headers, content=b"x"
                ).status_code
                == 403
            )
        for name in ("", " ", "x" * 201):
            assert (
                client.post(
                    BASE, params={"name": name}, headers=HEADERS, content=b"x"
                ).status_code
                == 422
            )
        assert client.delete(f"{BASE}/not-a-uuid", headers=HEADERS).status_code == 422
        assert client.delete(f"{BASE}/..%5Coutside", headers=HEADERS).status_code == 422
        response = client.post(
            BASE,
            params={"name": "Stream"},
            headers=HEADERS,
            content=iter([b"1234", b"5678", b"9"]),
        )
        assert response.status_code == 413
        assert "8 bytes" in response.json()["detail"]
        assert client.get(BASE).json() == []
        assert not any(path.is_file() for path in store.root.rglob("*"))


@pytest.mark.parametrize("cancel", [False, True])
def test_interrupted_body_cleans_staging(tmp_path: Path, cancel: bool) -> None:
    """Remove partial files after a disconnected or cancelled upload.

    Args:
        tmp_path: Isolated upload directory.
        cancel: Cancel the task externally instead of disconnecting its body.
    """
    store = VectorUploadStore(tmp_path / "uploads", 100)
    store.initialize()

    async def exercise() -> None:
        """Interrupt streaming after the first disk write has completed."""
        started = asyncio.Event()

        async def chunks() -> AsyncIterator[bytes]:
            """Yield partial data, then wait for cancellation or disconnect.

            Yields:
                A body fragment written before the connection is interrupted.

            Raises:
                ClientDisconnect: When exercising a disconnected request body.
            """
            yield b"partial"
            started.set()
            if not cancel:
                raise ClientDisconnect()
            await asyncio.Event().wait()

        task = asyncio.create_task(
            store.create("a" * 64, "Interrupted", chunks(), slots=LocalReadSlots(1))
        )
        await started.wait()
        if cancel:
            task.cancel()
        with pytest.raises(asyncio.CancelledError if cancel else ClientDisconnect):
            await task

    asyncio.run(exercise())
    assert list((store.root / ("a" * 64)).iterdir()) == []


def test_repeated_cancellation_waits_for_file_write(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Keep the upload file open until its active write finishes despite cancellation.

    Args:
        tmp_path: Isolated upload directory.
        monkeypatch: Gate only the actual staging file's write.
    """
    entered, release = Event(), Event()
    original_open = Path.open

    class GatedFile(FileIO):
        """Pause a real disk write until the upload has been cancelled twice."""

        def write(self, data: bytes) -> int:
            """Wait before writing the supplied body fragment.

            Args:
                data: Upload bytes supplied by the real store.

            Returns:
                Number of bytes written to the still-open staging file.

            Raises:
                TimeoutError: If the test does not release the write.
            """
            entered.set()
            if not release.wait(5):
                raise TimeoutError("Upload write was not released")
            return super().write(data)

    def open_upload(path: Path, mode: str = "r", **kwargs: Any) -> IO[Any]:
        """Gate the staging writer while leaving other filesystem reads unchanged.

        Args:
            path: File being opened by upload storage.
            mode: Requested file mode.
            kwargs: Text options for unrelated metadata reads and writes.

        Returns:
            A real file whose write can be paused, or the ordinary file handle.
        """
        if path.name == "source.gpkg" and mode == "wb":
            return GatedFile(path, mode)
        return original_open(path, mode, **kwargs)

    async def chunks() -> AsyncIterator[bytes]:
        """Yield a body fragment for the pending disk write.

        Yields:
            Bytes whose write is held until both cancellations are delivered.
        """
        yield b"partial"

    async def exercise() -> None:
        """Cancel twice, then release the real write and wait for cleanup."""
        store = VectorUploadStore(tmp_path / "uploads", 100)
        task = asyncio.create_task(
            store.create("a" * 64, "Interrupted", chunks(), slots=LocalReadSlots(1))
        )
        try:
            assert await asyncio.to_thread(entered.wait, 5)
            for _ in range(2):
                task.cancel()
                await asyncio.sleep(0)
            assert not task.done()
            assert list(store.root.rglob("source.gpkg"))
        finally:
            release.set()
            await asyncio.gather(task, return_exceptions=True)
        assert task.cancelled()
        assert list((store.root / ("a" * 64)).iterdir()) == []

    monkeypatch.setattr(Path, "open", open_upload)
    asyncio.run(exercise())


def test_upload_settings_and_application_wiring(
    configured_environment: None,
    version_file_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    """Expose configured shared limits and apply a stricter GeoPackage limit.

    Args:
        configured_environment: Required application environment.
        version_file_path: Disposable application version file.
        monkeypatch: Isolated deployment values and construction capture.
        tmp_path: Absolute configured upload directory.
    """
    from eolab_app.main import create_app

    monkeypatch.delenv("UPLOAD_OWNER_MAX_FILES", raising=False)
    monkeypatch.delenv("VECTOR_UPLOAD_MAX_BYTES", raising=False)
    assert load_settings(version_file_path).vector_upload_max_bytes is None
    monkeypatch.setenv("VECTOR_UPLOAD_MAX_BYTES", "")
    assert load_settings(version_file_path).vector_upload_max_bytes is None
    for value in ("0", "-1", "1.5", "invalid"):
        monkeypatch.setenv("VECTOR_UPLOAD_MAX_BYTES", value)
        with pytest.raises(ValueError):
            load_settings(version_file_path)
    monkeypatch.setenv("VECTOR_UPLOAD_MAX_BYTES", "12345")
    monkeypatch.setenv("VECTOR_UPLOAD_DATA_PATH", "relative/uploads")
    with pytest.raises(ValueError, match="absolute path"):
        load_settings(version_file_path)
    monkeypatch.setenv("VECTOR_UPLOAD_DATA_PATH", str(tmp_path))
    stores: list[VectorUploadStore] = []

    def capture(
        root: Path, max_bytes: int | None, *, storage: UploadStorage
    ) -> VectorUploadStore:
        """Capture the configured store without changing its behavior.

        Args:
            root: Configured upload volume path.
            max_bytes: Optional stricter maximum GeoPackage size.
            storage: Shared mandatory budget and lifecycle owner.

        Returns:
            The real store used by upload routes.
        """
        store = VectorUploadStore(root, max_bytes, storage=storage)
        stores.append(store)
        return store

    monkeypatch.setattr("eolab_app.main.VectorUploadStore", capture)
    application = create_app(version_file_path)
    assert len(stores) == 1
    assert stores[0].root == tmp_path
    assert stores[0].max_bytes == 12345
    assert stores[0].storage.max_bytes == 100 * 1024**2
    assert stores[0].storage.owner_max_bytes == 500 * 1024**2
    assert stores[0].storage.global_max_bytes == 10 * 1024**3
    default_summary = TestClient(application, base_url="https://testserver").get(
        "/api/uploads"
    )
    assert default_summary.status_code == 200
    assert default_summary.json()["max_files"] == 100
    monkeypatch.setenv("VECTOR_UPLOAD_MAX_BYTES", "")
    create_app(version_file_path)
    assert stores[1].max_bytes is None
    for variable in (
        "UPLOAD_MAX_BYTES",
        "UPLOAD_OWNER_MAX_BYTES",
        "UPLOAD_GLOBAL_MAX_BYTES",
        "UPLOAD_OWNER_MAX_FILES",
    ):
        for value in ("0", "-1", "1.5", "invalid", ""):
            monkeypatch.setenv(variable, value)
            with pytest.raises(ValueError):
                load_settings(version_file_path)
        monkeypatch.delenv(variable)
    monkeypatch.setenv("UPLOAD_MAX_BYTES", "1000")
    monkeypatch.setenv("UPLOAD_OWNER_MAX_BYTES", "2000")
    monkeypatch.setenv("UPLOAD_GLOBAL_MAX_BYTES", "3000")
    monkeypatch.setenv("UPLOAD_OWNER_MAX_FILES", "2")
    application = create_app(version_file_path)
    assert stores[2].storage.max_bytes == 1000
    assert stores[2].storage.owner_max_bytes == 2000
    assert stores[2].storage.global_max_bytes == 3000
    configured_summary = TestClient(application, base_url="https://testserver").get(
        "/api/uploads"
    )
    assert configured_summary.status_code == 200
    assert configured_summary.json()["max_files"] == 2
    assert configured_summary.json()["max_bytes"] == 2000

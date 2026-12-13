"""Polygon summary inputs through real HTTP routes, workers and PostgreSQL."""

import asyncio
from contextlib import closing
import json
from pathlib import Path
from threading import get_ident
from uuid import uuid4
from typing import Any

import httpx2
import numpy
import pytest
from fastapi.testclient import TestClient
from rasterio.io import MemoryFile
from shapely.geometry import Polygon

from eolab_app.main import create_app
from eolab_app.processing.job_events import PostgresJobEvents
from eolab_app.processing.job_store import PostgresJobStore
from app_support import mounted_geotiff_item
from raster_fixture_support import write_source
from raster_source_support import SOURCE
from test_model_runs_postgres import drawing_attachment, model_boundary, model_request, submit
from test_processing_jobs import boundary, store, HEADERS, submitted
from test_processing_calculations import calculation_inputs, submit_calculation
from test_polygon_summary_areas import rectangle


@pytest.mark.parametrize("count", [2, 501])
def test_drawing_clip_retains_its_pixels_after_releasing_the_selection(boundary: Any, count: int) -> None:
    """Queue original vector features, then recover the download without the editor or its attachments.

    Args:
        boundary: Real session, worker, original raster and disposable job database.
        count: Two disjoint polygons or a shared selection larger than an interactive page.
    """
    client, worker, _, _, app = boundary
    endpoint = "/api/processing/raster-clips"
    if count == 2:
        polygons = [rectangle(.001, 9.981, .019, 9.999), rectangle(.041, 9.981, .059, 9.999)]
        expected = [0, 1, 4, 5, 100, 101, 104, 105]
    else:
        expected = list(range(0, 2 * count, 2))
        polygons = []
        for value in expected:
            row, column = divmod(value, 100)
            x, y = column / 100, 10 - row / 100
            polygons.append(rectangle(x + .001, y - .009, x + .009, y - .001))
    features = [
        {"type": "Feature", "id": str(index), "properties": {"name": str(index), "note": ""}, "geometry": polygon}
        for index, polygon in enumerate(polygons)
    ]
    selection, documents = drawing_attachment({"type": "FeatureCollection", "name": "Survey", "features": features})
    inputs = {**SOURCE, "catalogSelection": selection}
    key = uuid4().hex
    payload = b"\n".join([json.dumps({**inputs, "requestId": key}).encode(),
                          json.dumps(list(documents)).encode(), *documents.values()])
    headers = {**HEADERS, "Content-Type": "application/x-ndjson"}
    if count == 2:
        oversized = client.post(endpoint + "/with-inputs", content=b" " * 16_385, headers=headers)
        assert oversized.status_code == 413, oversized.text
        changed = client.post(endpoint + "/with-inputs", content=payload.replace(b"Survey", b"Edited"), headers=headers)
        assert changed.status_code == 422, changed.text
    response = client.post(endpoint + "/with-inputs", content=payload, headers=headers)
    assert response.status_code == 202, response.text
    job = response.json()
    with TestClient(app, base_url="https://testserver") as other:
        denied = other.post(endpoint, json={**inputs, "requestId": uuid4().hex}, headers=HEADERS)
        assert denied.status_code == 409, denied.text
    features.clear()
    assert submitted(client, inputs, key)["jobId"] == job["jobId"]
    assert asyncio.run(worker.run_once())
    ready = client.get("/api/processing/jobs/" + job["jobId"]).json()
    assert ready["status"] == "ready", ready
    response = client.get(ready["result"]["url"])
    assert response.status_code == 200
    with MemoryFile(response.content) as encoded, encoded.open() as raster:
        assert raster.read(1, masked=True).compressed().tolist() == expected


def test_vector_input_accounts_for_multilingual_notes_in_utf8(
    model_boundary: Any, store: PostgresJobStore, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Retain editor-valid notes with a model using the same compact UTF-8 size as the source document.

    Args:
        model_boundary: Real Processing model routes.
        store: Disposable database holding the job input.
        monkeypatch: Observe where the original polygons are validated.
    """
    client = model_boundary[0]
    event_loop_thread = client.portal.call(get_ident)
    validation_threads = set()

    def observe_polygon(ring: list[tuple[float, float]]) -> Polygon:
        """Record the validation thread and construct the real polygon from its ring."""
        validation_threads.add(get_ident())
        return Polygon(ring)

    monkeypatch.setattr("eolab_app.editable_polygon.Polygon", observe_polygon)
    note = "森" * 8000
    collection = {
        "type": "FeatureCollection",
        "name": "Sites",
        "features": [
            {
                "type": "Feature",
                "id": str(index),
                "properties": {"name": "Site", "note": note},
                "geometry": rectangle(0.1, 9.1, 0.3, 9.3),
            }
            for index in range(200)
        ],
    }
    selection, attachments = drawing_attachment(collection)
    run = model_request(
        client, "raster-clip",
        inputs={"raster": SOURCE, "area": {"kind": "catalogSelection", "selection": selection}},
    )
    submit(client, run, attachments)
    assert validation_threads and event_loop_thread not in validation_threads
    with store._transaction() as cursor:
        cursor.execute(
            "SELECT bytes, payload FROM processing.inputs WHERE id=%s",
            (selection["reference"]["id"],),
        )
        saved = cursor.fetchone()
    assert saved["payload"] == collection
    assert saved["bytes"] == len(
        json.dumps(collection, ensure_ascii=False, separators=(",", ":")).encode(
            "utf-8"
        )
    )


def test_drawn_polygon_histograms_authorize_before_serving_cached_results(
    store: PostgresJobStore,
    configured_environment: None,
    version_file_path: Path,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Sample saved drawings through real application and PostgreSQL boundaries.

    Args:
        store: Migrated disposable PostgreSQL store for temporary inputs.
        configured_environment: Isolated application settings.
        version_file_path: Application version fixture.
        tmp_path: Original raster mount and writable processing directory.
        monkeypatch: Inject the disposable store and fixture deployment paths.
    """
    values = numpy.full((100, 100), 7, dtype=numpy.int16)
    values[:, 50:] = 23
    sources = tmp_path / "sources"
    sources.mkdir()
    path = write_source(sources / "histogram.tif", values)
    item = mounted_geotiff_item(path.as_uri())
    monkeypatch.setenv("SCAN_MOUNT_PATH", str(sources))
    monkeypatch.setenv("PROCESSING_DATA_PATH", str(tmp_path / "processing"))
    monkeypatch.setattr("eolab_app.main.PostgresJobStore", lambda _: store)
    monkeypatch.setattr(
        "eolab_app.main.PostgresJobEvents", lambda: PostgresJobEvents(store.conninfo)
    )

    def catalog(request: httpx2.Request) -> httpx2.Response:
        """Serve the fixture's raster without admitting a vector source.

        Args:
            request: Source authorization request.

        Returns:
            The Catalog item's original raster identity and asset.
        """
        assert (
            request.url.path
            == f"/collections/{SOURCE['collectionId']}/items/{SOURCE['itemId']}"
        )
        return httpx2.Response(200, json=item)

    def reject_geoserver(request: httpx2.Request) -> httpx2.Response:
        """Fail if polygon statistics contact the renderer.

        Args:
            request: Unexpected GeoServer request.

        Raises:
            AssertionError: Always because the fixture has no published layer.
        """
        raise AssertionError(f"Histogram contacted GeoServer: {request.url}")

    app = create_app(
        version_file_path,
        catalog_transport=httpx2.MockTransport(catalog),
        geoserver_transport=httpx2.MockTransport(reject_geoserver),
    )
    with (
        TestClient(app, base_url="https://testserver") as owner,
        closing(TestClient(app, base_url="https://testserver")) as other,
    ):
        upload = owner.post(
            "/api/processing/polygon-areas",
            headers=HEADERS,
            json={"polygons": [rectangle(0.1, 9.1, 0.3, 9.5)]},
        )
        assert upload.status_code == 200, upload.text
        reference = upload.json()["polygonArea"]
        ordinary = {**SOURCE, "polygonArea": reference}
        cases = [
            ("statistics", ordinary, "sampleMaximum"),
            ("statistics", {**ordinary, "categoryValues": [7, 23]}, "sampleMaximum"),
            (
                "paired-statistics",
                {"xRaster": SOURCE, "yRaster": SOURCE, "polygonArea": reference},
                "xMaximum",
            ),
        ]
        for endpoint, body, value_field in cases:
            url = f"/api/raster-analysis/{endpoint}"
            response = owner.post(url, headers=HEADERS, json=body)
            assert response.status_code == 200, response.text
            result = response.json()
            assert result["scope"] == "polygonArea"
            assert result["polygonArea"] == reference
            assert result[value_field] == 7
            assert response.headers["Cache-Control"] == "private, no-store"
            assert owner.post(url, headers=HEADERS, json=body).json() == result
            assert owner.post(url, json=body).status_code == 403
            assert (
                owner.post(
                    url,
                    headers=HEADERS,
                    json={
                        **body,
                        "selectedBounds": {
                            "west": 0.1,
                            "south": 9.1,
                            "east": 0.3,
                            "north": 9.5,
                        },
                    },
                ).status_code
                == 422
            )
            other_response = other.post(url, headers=HEADERS, json=body)
            assert other_response.status_code == 409
            assert other_response.headers["Cache-Control"] == "private, no-store"

        with store._transaction() as cursor:
            cursor.execute(
                "UPDATE processing.inputs SET expires_at=now()-interval '1 second' WHERE id=%s",
                (reference["id"],),
            )
        for endpoint, body, _ in cases:
            expired = owner.post(
                f"/api/raster-analysis/{endpoint}", headers=HEADERS, json=body
            )
            assert expired.status_code == 409, expired.text
            assert "Choose the polygon layer again" in expired.json()["detail"]


def test_polygon_upload_ownership_release_and_cached_reuse(
    boundary: Any, store: Any
) -> None:
    """Different sessions can reuse numbers only after supplying their own area.

    Args:
        boundary: Real HTTP routes, raster authorizer, worker and output store.
        store: Disposable PostgreSQL job store.
    """
    client, worker, _, _, app = boundary
    endpoint = "/api/processing/polygon-areas"
    body = {"polygons": [rectangle(0.1, 9.1, 0.5, 9.5)]}
    denied = client.post(endpoint, json=body)
    assert denied.status_code == 403
    uploaded = client.post(endpoint, json=body, headers=HEADERS)
    assert uploaded.status_code == 200, uploaded.text
    reference = uploaded.json()["polygonArea"]
    plan = calculation_inputs(client, polygonArea=reference)
    first = submit_calculation(client, plan)
    with TestClient(app, base_url="https://testserver") as other:
        from test_processing_calculations import ENDPOINT, request_body

        response = other.post(
            ENDPOINT,
            json={**request_body(polygonArea=reference), "requestId": uuid4().hex},
            headers=HEADERS,
        )
        assert response.status_code == 409
        assert (
            other.delete(endpoint + "/" + reference["id"], headers=HEADERS).status_code
            == 200
        )
    assert (
        client.delete(endpoint + "/" + reference["id"], headers=HEADERS).status_code
        == 200
    )
    assert asyncio.run(worker.run_once())
    finished = client.get(f"/api/processing/jobs/{first['jobId']}").json()
    assert finished["status"] == "ready", finished
    with store._transaction() as cursor:
        cursor.execute("SELECT payload FROM processing.calculation_results")
        entries = cursor.fetchall()
        assert entries and all(
            "geometries" not in row["payload"]["area"] for row in entries
        )
    with TestClient(app, base_url="https://testserver") as other:
        own = other.post(endpoint, json=body, headers=HEADERS).json()["polygonArea"]
        assert own["id"] != reference["id"] and own["sha256"] == reference["sha256"]
        plan = calculation_inputs(other, polygonArea=own)
        second = submit_calculation(other, plan)
        assert asyncio.run(worker.run_once())
        result = other.get(f"/api/processing/jobs/{second['jobId']}").json()
        assert result["status"] == "ready", result
        assert result["result"]["rows"] == finished["result"]["rows"]
        assert other.get(finished["result"]["url"]).status_code == 404


def test_polygon_input_expiration_capacity_and_changed_geometry(
    boundary: Any, store: Any
) -> None:
    """Bound retained uploads and reject expired or mismatched geometry references.

    Args:
        boundary: Real same-origin HTTP routes and worker.
        store: Disposable PostgreSQL input store.
    """
    from test_processing_calculations import ENDPOINT, request_body

    client, _, _, _, _ = boundary
    endpoint = "/api/processing/polygon-areas"
    first = client.post(
        endpoint, headers=HEADERS, json={"polygons": [rectangle(0.1, 9.1, 0.5, 9.5)]}
    ).json()["polygonArea"]
    changed = client.post(
        endpoint, headers=HEADERS, json={"polygons": [rectangle(0.2, 9.1, 0.5, 9.5)]}
    ).json()["polygonArea"]
    assert first["sha256"] != changed["sha256"]
    invalid = {**first, "sha256": changed["sha256"]}
    assert (
        client.post(
            ENDPOINT,
            headers=HEADERS,
            json={**request_body(polygonArea=invalid), "requestId": uuid4().hex},
        ).status_code
        == 409
    )
    with store._transaction() as cursor:
        cursor.execute(
            "UPDATE processing.inputs SET expires_at=now()-interval '1 second' WHERE id=%s",
            (first["id"],),
        )
    assert (
        client.post(
            ENDPOINT,
            headers=HEADERS,
            json={**request_body(polygonArea=first), "requestId": uuid4().hex},
        ).status_code
        == 409
    )
    for _ in range(31):
        assert (
            client.post(
                endpoint,
                headers=HEADERS,
                json={"polygons": [rectangle(0.1, 9.1, 0.5, 9.5)]},
            ).status_code
            == 200
        )
    assert (
        client.post(
            endpoint,
            headers=HEADERS,
            json={"polygons": [rectangle(0.1, 9.1, 0.5, 9.5)]},
        ).status_code
        == 429
    )
    client.delete(endpoint + "/" + changed["id"], headers=HEADERS)
    assert (
        client.post(
            endpoint,
            headers=HEADERS,
            json={"polygons": [rectangle(0.1, 9.1, 0.5, 9.5)]},
        ).status_code
        == 200
    )


def test_polygon_upload_has_its_own_body_limit(boundary: Any, store: Any) -> None:
    """Allow polygon uploads beyond command size while retaining both request ceilings.

    Args:
        boundary: HTTP routes with body-size limits enabled.
        store: Disposable PostgreSQL input store.
    """
    from test_processing_calculations import ENDPOINT

    client, _, _, _, _ = boundary
    polygon = rectangle(0.1, 9.1, 0.5, 9.5)
    # Trailing JSON whitespace puts the same valid body one byte over the command limit.
    body = json.dumps({"polygons": [polygon]}).encode().ljust(16_385, b" ")
    assert len(body) == 16_385
    headers = {**HEADERS, "Content-Type": "application/json"}
    assert (
        client.post(
            "/api/processing/polygon-areas", headers=headers, content=body
        ).status_code
        == 200
    )
    assert client.post(ENDPOINT, headers=headers, content=body).status_code == 413
    assert (
        client.post(
            "/api/processing/polygon-areas",
            headers=headers,
            content=" " * (8 * 1024 * 1024 + 1),
        ).status_code
        == 413
    )

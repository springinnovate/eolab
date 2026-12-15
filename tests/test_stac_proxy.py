"""Test the restricted public STAC proxy contract."""

import json
from pathlib import Path
from typing import Any

import httpx2
import pytest
from fastapi.testclient import TestClient

from eolab_app.main import create_app


@pytest.mark.parametrize(
    ("method", "path", "projected"),
    [
        ("GET", "/stac/collections/eolab-temporal-datasets/items/era5", False),
        ("GET", "/stac/search", False),
        ("POST", "/stac/search", False),
        ("POST", "/stac/search", True),
    ],
)
def test_stac_proxy_omits_private_source_metadata(
    configured_environment: None,
    version_file_path: Path,
    method: str,
    path: str,
    projected: bool,
) -> None:
    """Keep paths and complete string inventories out of public Item/search replies.

    Args:
        configured_environment: Application settings isolated by the fixture.
        version_file_path: Disposable application version file.
        method: Public proxy HTTP method.
        path: Item or search route.
        projected: Whether the upstream result omits Item identity.
    """
    private_path = "file:///private/mounted-weather/dataset.yaml"
    item: dict[str, Any] = {
        "assets": {
            "eolab:temporal-source": {
                "href": private_path,
                "eolab:publication_id": "private-publication",
            },
        }
    }
    if not projected:
        item.update(
            {
                "type": "Feature",
                "id": "era5",
                "collection": "eolab-temporal-datasets",
                "properties": {"eolab:source": "preserved public metadata"},
            }
        )
    item.setdefault("properties", {})["eolab:vector-field-values"] = {
        "label": {
            "values": [["private vocabulary", "private vocabulary"]],
            "truncated": False,
        }
    }
    is_search = path.endswith("/search")
    payload = (
        {"type": "FeatureCollection", "features": [item], "numberMatched": 1}
        if is_search
        else item
    )

    def catalog_response(request: httpx2.Request) -> httpx2.Response:
        """Return the same internal source metadata for reads and searches."""
        return httpx2.Response(
            200,
            json=payload,
            headers={"Content-Type": "application/geo+json"},
        )

    async def exact_count(search_request_body: bytes, number_matched: int) -> bool:
        """Keep the search count header independent of metadata projection."""
        assert number_matched == 1
        return False

    client = TestClient(
        create_app(
            version_file_path,
            catalog_transport=httpx2.MockTransport(catalog_response),
            number_matched_estimate_lookup=exact_count,
        )
    )
    fields = {"include": ["assets", "properties.eolab:vector-field-values"]}
    search = {"fields": fields} if projected else {}
    response = client.request(method, path, json=search if method == "POST" else None)

    assert response.status_code == 200
    assert response.headers["content-type"] == "application/geo+json"
    assert private_path not in response.text
    assert "eolab:temporal-source" not in response.text
    assert "private-publication" not in response.text
    assert "eolab:vector-field-values" not in response.text
    assert "private vocabulary" not in response.text
    public_item = response.json()["features"][0] if is_search else response.json()
    assert public_item["assets"] == {}
    if not projected:
        assert public_item["properties"] == {"eolab:source": "preserved public metadata"}
    if method == "POST":
        assert response.headers["x-eolab-number-matched-estimated"] == "false"
    assert item["assets"]["eolab:temporal-source"]["href"] == private_path


@pytest.mark.parametrize(("method", "body"), [("GET", b""), ("POST", b'{"filter":')])
def test_stac_proxy_preserves_non_json_error(
    configured_environment: None,
    version_file_path: Path,
    method: str,
    body: bytes,
) -> None:
    """Let the provider handle malformed requests and pass through its error.

    Args:
        configured_environment: Application settings isolated by the fixture.
        version_file_path: Disposable application version file.
        method: Public Item Search method.
        body: Original bytes to forward unchanged.
    """

    def catalog_response(request: httpx2.Request) -> httpx2.Response:
        """Represent an upstream proxy error outside the STAC JSON contract."""
        assert request.content == body
        return httpx2.Response(503, text="catalog temporarily unavailable")

    response = TestClient(
        create_app(
            version_file_path,
            catalog_transport=httpx2.MockTransport(catalog_response),
        )
    ).request(method, "/stac/search", content=body)

    assert response.status_code == 503
    assert response.headers["content-type"] == "text/plain; charset=utf-8"
    assert response.text == "catalog temporarily unavailable"


def test_stac_proxy_forwards_public_read_request(
    configured_environment: None,
    version_file_path: Path,
) -> None:
    """Expose an internal STAC response through the public catalog path."""

    def catalog_response(request: httpx2.Request) -> httpx2.Response:
        assert str(request.url) == "http://stac-api:8080/collections?limit=4"
        assert request.headers["x-forwarded-host"] == "testserver"
        assert request.headers["x-forwarded-proto"] == "http"
        return httpx2.Response(
            200,
            json={"collections": []},
            headers={"Content-Type": "application/json"},
        )

    response = TestClient(
        create_app(
            version_file_path,
            catalog_transport=httpx2.MockTransport(catalog_response),
        )
    ).get("/stac/collections?limit=4")

    assert response.status_code == 200
    assert response.headers["content-type"] == "application/json"
    assert response.json() == {"collections": []}


@pytest.mark.parametrize(
    ("options", "exclude_inventory"),
    [
        ({}, True),
        ({"collections": ["eolab-mounted-vectors"], "token": "next:page"}, True),
        ({"collections": ["eolab-mounted-geotiffs", "eolab-mounted-vectors"]}, True),
        ({"collections": ["eolab-mounted-geotiffs"]}, False),
        ({"fields": {"include": ["id"], "exclude": ["assets"]}}, False),
    ],
)
def test_stac_proxy_forwards_item_search(
    configured_environment: None,
    version_file_path: Path,
    options: dict[str, Any],
    exclude_inventory: bool,
) -> None:
    """Keep private vector suggestions out of ordinary upstream search pages.

    Args:
        configured_environment: Application settings isolated by the fixture.
        version_file_path: Disposable application version file.
        options: Public search scope, pagination or explicit field selection.
        exclude_inventory: Whether to request an internal field exclusion.
    """
    search = {
        "limit": 20,
        "filter-lang": "cql2-json",
        "filter": {"op": "like", "args": [{"property": "title"}, "%2004%"]},
        **options,
    }
    upstream = search.copy()
    if exclude_inventory:
        upstream["fields"] = {"exclude": ["properties.eolab:vector-field-values"]}
    public_type = "application/json" if "fields" in search else "application/geo+json"

    async def number_matched_is_estimated(
        search_request_body: bytes,
        number_matched: int,
    ) -> bool:
        """Verify the count lookup receives the public query and provider total."""
        assert json.loads(search_request_body) == search
        assert number_matched == 106967
        return True

    def catalog_response(request: httpx2.Request) -> httpx2.Response:
        """Echo the provider's field-dependent media type and pagination bodies."""
        assert request.method == "POST"
        assert str(request.url) == "http://stac-api:8080/search"
        assert json.loads(request.content) == upstream
        media_type = "application/json" if "fields" in upstream else public_type
        return httpx2.Response(
            200,
            json={
                "type": "FeatureCollection",
                "features": [],
                "numberMatched": 106967,
                "links": [
                    {"rel": "self", "type": media_type},
                    {"rel": "next", "body": {**upstream, "token": "next:abc"}},
                    {"rel": "previous", "body": {**upstream, "token": "prev:xyz"}},
                ],
            },
            headers={"Content-Type": media_type},
        )

    response = TestClient(
        create_app(
            version_file_path,
            catalog_transport=httpx2.MockTransport(catalog_response),
            number_matched_estimate_lookup=number_matched_is_estimated,
        )
    ).post("/stac/search", json=search)

    assert response.status_code == 200
    assert response.headers["content-type"] == public_type
    assert response.headers["x-eolab-number-matched-estimated"] == "true"
    assert response.json() == {
        "type": "FeatureCollection",
        "features": [],
        "numberMatched": 106967,
        "links": [
            {"rel": "self", "type": public_type},
            {"rel": "next", "body": {**search, "token": "next:abc"}},
            {"rel": "previous", "body": {**search, "token": "prev:xyz"}},
        ],
    }


def test_stac_proxy_rejects_catalog_writes(
    configured_environment: None,
    version_file_path: Path,
) -> None:
    """Keep STAC transaction routes private to the Compose network."""
    response = TestClient(create_app(version_file_path)).post(
        "/stac/collections",
        json={"id": "not-allowed"},
    )

    assert response.status_code == 405
    assert response.json() == {
        "detail": "Only STAC Item Search accepts POST requests"
    }


def test_stac_proxy_reports_unavailable_catalog(
    configured_environment: None,
    version_file_path: Path,
) -> None:
    """Report catalog connectivity failure without failing application startup."""

    def unavailable_catalog(request: httpx2.Request) -> httpx2.Response:
        raise httpx2.ConnectError("catalog unavailable", request=request)

    response = TestClient(
        create_app(
            version_file_path,
            catalog_transport=httpx2.MockTransport(unavailable_catalog),
        )
    ).get("/stac")

    assert response.status_code == 502
    assert response.json() == {
        "detail": "The STAC catalog service is unavailable"
    }

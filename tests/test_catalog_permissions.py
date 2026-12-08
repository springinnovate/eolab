"""Check the same guarded dataset through discovery, data delivery and original-source lookup."""

import asyncio
from pathlib import Path
from typing import Any
from unittest.mock import AsyncMock

from fastapi.testclient import TestClient
import httpx2
import pytest

from eolab_app.catalog.data_permissions import catalog_rules
from eolab_app.catalog.folder_access import CLOSED, FolderRule, RULES_KEY
from eolab_app.catalog.pgstac import PgStacCatalogDatabase
from eolab_app.catalog_keys import SESSION_COOKIE, CatalogKeyStore
from eolab_app.main import create_app


def test_search_and_direct_download_use_distinct_rights(
    configured_environment: None,
    tmp_path: Path,
    version_file_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Keep the item visible to everyone and serve original bytes only for a matching live grant."""
    monkeypatch.setenv("SCAN_MOUNT_PATH", str(tmp_path))
    source = tmp_path / "observations.csv"
    source.write_bytes(b"restricted observations")
    rule = FolderRule(
        groups=("basins", "site-admins"), downloads="key_required"
    ).model_dump(mode="json")
    item: dict[str, Any] = {
        "type": "Feature",
        "collection": "study",
        "id": "basins",
        "properties": {"title": "Workshop basins", RULES_KEY: [rule]},
        "assets": {
            "data": {
                "href": "/api/catalog/asset?collection=study&item=basins&asset=data",
                "eolab:asset-source": {"href": source.as_uri()},
                "eolab:access": {"kind": "guarded"},
                RULES_KEY: [rule],
            }
        },
    }
    monkeypatch.setattr(
        PgStacCatalogDatabase, "get_catalog_item", AsyncMock(return_value=item)
    )
    grants = {"visitor": frozenset({"basins"}), "other": frozenset({"sibling"})}
    monkeypatch.setattr(
        CatalogKeyStore,
        "active_groups",
        lambda self, session: grants.get(session, frozenset()),
    )
    app = create_app(
        version_file_path,
        catalog_transport=httpx2.MockTransport(
            lambda req: httpx2.Response(
                200,
                json={
                    "type": "FeatureCollection",
                    "numberMatched": 1,
                    "features": [item],
                },
            )
        ),
    )
    with TestClient(app, base_url="https://site.test") as client:
        for token, allowed in [
            ("other", False),
            ("visitor", True),
            ("no-grant", False),
        ]:
            client.cookies.set(SESSION_COOKIE, token)
            result = client.get("/stac/collections/study/items")
            assert result.is_success
            feature = result.json()["features"][0]
            assert (
                result.json()["numberMatched"] == 1
                and feature["properties"]["title"] == "Workshop basins"
            )
            assert (
                feature["properties"]["eolab:license-access"]["allowed"]["downloads"]
                is allowed
            )
            assert (
                "site-admins" not in result.text and source.as_uri() not in result.text
            )
            response = client.get(feature["assets"]["data"]["href"])
            assert response.status_code == (200 if allowed else 403), response.text
            if allowed:
                assert response.content == source.read_bytes()
        client.cookies.set(SESSION_COOKIE, "visitor")
        rule["downloads"] = "disabled"
        assert client.get(item["assets"]["data"]["href"]).status_code == 403
        del grants["visitor"]
        assert not client.get("/stac/collections/study/items").json()["features"][0][
            "properties"
        ]["eolab:license-access"]["allowed"]["view"]


@pytest.mark.parametrize("properties", [{}, None])
def test_pre_guard_catalog_sources_stay_locked(properties: dict[str, Any] | None) -> None:
    """Keep the legacy source locked even when its stored GeoJSON properties are null.

    Args:
        properties: Existing catalog metadata before folder guards were admitted.
    """
    item = {
        "properties": properties,
        "assets": {
            "data": {"href": "file:///scan-source/restricted_by_license/test.tif"}
        },
    }
    assert catalog_rules(item) == (CLOSED,)
    assert catalog_rules(item, "data") == (CLOSED,)

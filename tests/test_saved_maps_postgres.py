"""Verify named-map persistence and concurrent writes using real PostgreSQL."""

from concurrent.futures import ThreadPoolExecutor
from copy import deepcopy
from hashlib import sha256
import json
from pathlib import Path
from typing import Any

from fastapi import FastAPI
from fastapi.testclient import TestClient
import psycopg
from psycopg.types.json import Jsonb
import pytest

from eolab_app.catalog.data_permissions import require_catalog_use
from eolab_app.catalog.folder_access import Action, RULES_KEY
from eolab_app.catalog_keys import CatalogKeyStore, KeyRequest
from eolab_app.routes.catalog_keys import create_catalog_keys_router
from eolab_app.routes.catalog_permissions import CatalogPermissionMiddleware
from eolab_app.routes.shared_map_access import SharedMapAccess
from eolab_app.routes.saved_maps import (
    create_saved_maps_router,
    create_saved_maps_admin_router,
)
from eolab_app.saved_maps.models import (
    CreateSavedMap,
    MapAdminRevision,
    SavedMapError,
    SharedLayerDefinition,
    UpdateSavedMap,
)
from eolab_app.saved_maps.store import SavedMapStore
from eolab_app.saved_maps.migrate import main as migrate_main
from test_saved_maps import BASE, HEADERS, map_request


@pytest.fixture
def store(request: pytest.FixtureRequest) -> SavedMapStore:
    """Empty the saved-map and layer-link tables in an explicitly selected test database.

    Args:
        request: Pytest configuration containing the disposable database DSN.

    Returns:
        Initialized saved-map store.

    Raises:
        pytest.fail.Exception: If the target is not a disposable test database.
    """
    dsn = request.config.getoption("--processing-dsn")
    if dsn is None:
        pytest.skip("Pass --processing-dsn for real PostgreSQL tests")
    if (
        not psycopg.conninfo.conninfo_to_dict(dsn)
        .get("dbname", "")
        .startswith("eolab_processing_test")
    ):
        pytest.fail(
            "An explicit disposable eolab_processing_test* database is required"
        )
    with psycopg.connect(dsn) as connection:
        if not connection.info.dbname.startswith("eolab_processing_test"):
            pytest.fail("The connected database must be disposable")
    result = SavedMapStore(dsn)
    result.initialize_schema()
    result.initialize_schema()
    with result.transaction() as cursor:
        cursor.execute(
            "TRUNCATE saved_maps.workshop_sessions, saved_maps.workshop_attempts, saved_maps.maps, saved_maps.layer_links"
        )
    return result


def test_layer_links_reuse_settings_across_concurrent_shares_and_restart(
    store: SavedMapStore,
) -> None:
    """Reuse identical links and evict by creation order across restarts and concurrent shares.

    Args:
        store: Initialized disposable PostgreSQL store.
    """
    limited = SavedMapStore(store.conninfo, capacity=2)
    layer = map_request()["view"]["layers"][0]
    first, second, third, fourth = [
        SharedLayerDefinition.model_validate({"layer": {**layer, "opacity": opacity}})
        for opacity in (0.25, 0.5, 0.75, 1.0)
    ]
    with ThreadPoolExecutor(max_workers=4) as workers:
        ids = list(workers.map(limited.save_layer_link, [first] * 4))
    assert len(set(ids)) == 1
    first_id = ids[0]
    second_id = limited.save_layer_link(second)
    named_map = limited.create_saved_map(CreateSavedMap.model_validate(map_request()))

    reopened = SavedMapStore(store.conninfo, capacity=2)
    assert reopened.get_linked_layer(first_id) == first
    assert reopened.save_layer_link(first) == first_id
    third_id = reopened.save_layer_link(third)
    with pytest.raises(SavedMapError) as missing:
        reopened.get_linked_layer(first_id)
    assert missing.value.status == 404
    assert reopened.get_linked_layer(second_id) == second
    assert reopened.get_linked_layer(third_id) == third

    with ThreadPoolExecutor(max_workers=2) as workers:
        replacement_id, fourth_id = workers.map(
            reopened.save_layer_link, [first, fourth]
        )
    assert replacement_id != first_id
    assert reopened.get_linked_layer(replacement_id) == first
    assert reopened.get_linked_layer(fourth_id) == fourth
    for expired_id in (first_id, second_id, third_id):
        with pytest.raises(SavedMapError) as missing:
            reopened.get_linked_layer(expired_id)
        assert missing.value.status == 404
    assert reopened.get_saved_map(named_map.slug).view == named_map.view


def test_lower_layer_link_capacity_applies_when_the_store_starts(
    store: SavedMapStore,
) -> None:
    """Keep the newest existing links when an operator reduces the site's capacity.

    Args:
        store: Initialized disposable PostgreSQL store.
    """
    layer = map_request()["view"]["layers"][0]
    older, newer = [
        SharedLayerDefinition.model_validate({"layer": {**layer, "visible": visible}})
        for visible in (False, True)
    ]
    older_id = store.save_layer_link(older)
    newer_id = store.save_layer_link(newer)

    smaller = SavedMapStore(store.conninfo, capacity=1)
    smaller.initialize_schema()
    with pytest.raises(SavedMapError) as missing:
        smaller.get_linked_layer(older_id)
    assert missing.value.status == 404
    assert smaller.get_linked_layer(newer_id) == newer


@pytest.mark.parametrize(
    "publisher_group", ["regional-data-provider", "catalog-admins"]
)
def test_shared_map_publication_and_viewer_permissions(
    store: SavedMapStore, monkeypatch: pytest.MonkeyPatch, publisher_group: str
) -> None:
    """Exercise licensed publishing, password redemption, revision changes and live restrictions.

    Args:
        store: Saved-map store on the explicitly disposable PostgreSQL database.
        monkeypatch: Supply the groups admitted for the synthetic provider.
        publisher_group: Provider group or inherited administrator group granted by the key.
    """
    keys = CatalogKeyStore(store.conninfo)
    with keys.transaction() as cursor:
        cursor.execute(
            (
                Path(__file__).parents[1]
                / "catalog/migrations/0010_catalog_access_keys.sql"
            ).read_text()
        )
    groups = ["catalog-admins", "regional-data-provider"]
    monkeypatch.setattr(keys, "list_groups", lambda: groups)
    key = keys.issue(KeyRequest(group_name=publisher_group, recipient="Map publisher"))
    candidate = map_request("partner-map")
    layers = candidate["view"]["layers"]
    guarded = layers[1]["catalogItem"]
    layers[1]["visible"] = False
    notice = {
        "status": "documented",
        "summary": "These boundaries may be displayed in password-protected maps.",
        "url": "https://provider.example/terms",
    }
    rule = {
        "groups": groups,
        "view": "key_required",
        "analyze": "key_required",
        "shared_maps": "key_required",
        "downloads": "disabled",
        "license": notice,
    }

    async def lookup(collection: str, item: str) -> dict[str, Any]:
        """Return catalog records used by both publishing and data requests."""
        properties = None
        if collection == guarded["collection"]:
            properties = {"title": "Regional boundaries", RULES_KEY: [rule]}
        return {
            "collection": collection,
            "id": item,
            "properties": properties,
            "assets": {"data": {}, "attachment": {}},
        }

    app = FastAPI()
    map_access = SharedMapAccess(store, keys, lookup)
    app.include_router(create_catalog_keys_router(keys, "site-admin-test"))
    app.include_router(create_saved_maps_router(store, map_access))
    app.include_router(
        create_saved_maps_admin_router(store, "site-admin-test", map_access)
    )
    app.add_middleware(
        CatalogPermissionMiddleware,
        keys=keys,
        shared_map_allows=map_access.allows_session,
    )

    @app.get("/dataset/{collection}/{item}/{action}")
    async def read_dataset(
        collection: str, item: str, action: Action, asset: str | None = None
    ) -> dict[str, bool]:
        """Serve a test value through the same item authorization used by interactive data routes."""
        await require_catalog_use(
            await lookup(collection, item),
            action,
            "data" if action == "downloads" else asset,
        )
        return {"available": True}

    origin = "https://maps.example"
    url = BASE + "/partner-map"
    data = "/dataset/" + guarded["collection"] + "/" + guarded["id"] + "/"
    context = {"referer": origin + "/maps/partner-map"}
    with (
        TestClient(app, base_url=origin, headers=HEADERS) as author,
        TestClient(app, base_url=origin, headers=HEADERS) as guest,
    ):
        public = map_request("public-map")
        public["view"]["layers"] = public["view"]["layers"][:1]
        assert not guest.post(BASE + "/review", json=public["view"]).json()[
            "password_required"
        ]
        assert guest.post(BASE, json=public).status_code == 201
        assert guest.get(BASE + "/public-map").status_code == 200
        assert author.post(BASE, json=candidate).status_code == 403
        layer_endpoint = BASE + "/layers"
        linked = {
            "layer": {
                **layers[1],
                "filter": {
                    "enabled": True,
                    "match": "all",
                    "rules": [{"field": "ISO3", "operator": "eq", "value": "PER"}],
                },
            }
        }
        assert guest.post(layer_endpoint, json=linked).status_code == 403
        initial = author.post(BASE + "/review", json=candidate["view"]).json()
        assert initial["datasets"][1]["needs_access_key"]
        assert initial["datasets"][1]["layer_names"] == ["Regional boundaries"]
        assert author.post(
            "/api/catalog/access-session",
            headers={"X-EOLab-Catalog": "1"},
            json={"block": key.block},
        ).is_success
        created = author.post(layer_endpoint, json=linked)
        assert created.status_code == 200, created.text
        layer_url = layer_endpoint + "/" + created.json()["id"]
        assert author.get(layer_url).json() == linked
        assert guest.get(layer_url).status_code == 403
        public_link = guest.post(
            layer_endpoint, json={"layer": public["view"]["layers"][0]}
        )
        assert public_link.status_code == 200
        assert guest.get(layer_endpoint + "/" + public_link.json()["id"]).json() == {
            "layer": public["view"]["layers"][0]
        }
        assert (
            author.post(
                layer_endpoint, json=linked, headers={"Origin": "https://other.example"}
            ).status_code
            == 403
        )
        review = author.post(BASE + "/review", json=candidate["view"]).json()
        assert review["password_required"] and len(review["datasets"]) == 2
        assert initial["review_id"] != review["review_id"]
        restricted = review["datasets"][1]
        assert (
            restricted["title"] == "Regional boundaries" and not restricted["blocker"]
        )
        assert restricted["licenses"] == [
            {"summary": notice["summary"], "url": notice["url"]}
        ]
        assert restricted["actions"] == ["view", "analyze"]
        assert author.post(BASE, json=candidate).status_code == 409
        consent = {"confirmed": True, "review_id": review["review_id"]}
        for field in ("sharing", "workshop"):
            missing_password = author.post(BASE, json={**candidate, field: consent})
            assert missing_password.status_code == 422
            assert (
                missing_password.json()["detail"]
                == "Set a password for this shared map."
            )
        consent["password"] = "test-only map secret"
        published = author.post(BASE, json={**candidate, "sharing": consent})
        assert published.status_code == 201, published.text
        editor = {"Authorization": "Bearer " + published.json()["editToken"]}
        locked = guest.get(url)
        assert locked.status_code == 401 and "layers" not in locked.text
        assert guest.get(data + "view", headers=context).status_code == 403
        wrong_password = guest.post(url + "/unlock", json={"password": "incorrect"})
        assert wrong_password.status_code == 403
        assert wrong_password.json()["detail"] == "The map password is incorrect."
        unlocked = guest.post(url + "/unlock", json={"password": consent["password"]})
        assert (
            unlocked.status_code == 204 and "HttpOnly" in unlocked.headers["set-cookie"]
        )
        opened = guest.get(url)
        assert guest.get(layer_url, headers=context).status_code == 403
        assert opened.status_code == 200 and "editToken" not in opened.json()
        invalid_password = "invalid-private-input" * 20
        rejected = guest.post(url + "/unlock", json={"password": invalid_password})
        assert rejected.status_code == 422 and invalid_password not in rejected.text
        assert (
            "sharing" not in opened.json()["view"]
            and consent["password"] not in opened.text
        )
        for action in ("view", "analyze"):
            assert guest.get(data + action, headers=context).is_success
        assert guest.get(data + "view").status_code == 403
        assert (
            guest.get(
                data + "analyze", params={"asset": "data"}, headers=context
            ).status_code
            == 200
        )
        assert (
            guest.get(
                data + "analyze", params={"asset": "attachment"}, headers=context
            ).status_code
            == 403
        )
        assert guest.get(data + "downloads", headers=context).status_code == 403
        assert guest.get(data + "shared_maps", headers=context).status_code == 403
        assert (
            guest.get(
                "/dataset/" + guarded["collection"] + "/sibling/view", headers=context
            ).status_code
            == 403
        )
        assert guest.get(url + "/edit").status_code == 403
        assert guest.delete(url + "/edit?revision=1").status_code == 403
        assert author.get(url + "/edit", headers=editor).is_success
        public_revision = {**candidate, "view": public["view"], "revision": 1}
        silent = author.put(url + "/edit", headers=editor, json=public_revision)
        assert silent.status_code == 409, silent.text
        assert "password" in silent.json()["detail"]
        admin_url = "/api/admin/saved-maps/partner-map"
        admin = {
            "auth": ("admin", "site-admin-test"),
            "headers": {"X-EOLab-Admin": "1"},
        }
        assert author.put(admin_url, json=public_revision, **admin).status_code == 409
        unchanged = author.get(admin_url, **admin).json()
        assert unchanged["revision"] == 1
        assert unchanged["passwordProtected"] is True
        public_review = author.post(BASE + "/review", json=public["view"]).json()
        removal = {
            **public_revision,
            "sharing": {
                "confirmed": True,
                "remove_password": True,
                "review_id": public_review["review_id"],
            },
        }
        for invalid in (
            {"confirmed": False},
            {"remove_password": False},
            {"review_id": review["review_id"]},
            {"password": "conflicting choice"},
        ):
            rejected = author.put(
                url + "/edit",
                headers=editor,
                json={**removal, "sharing": {**removal["sharing"], **invalid}},
            )
            assert rejected.status_code == 409
        assert guest.get(url).is_success
        assert guest.get(data + "view", headers=context).is_success
        assert (
            guest.post(
                BASE, json={**candidate, "slug": "another-map", "sharing": consent}
            ).status_code
            == 403
        )
        changed = author.put(
            url + "/edit",
            headers=editor,
            json={
                **candidate,
                "revision": 1,
                "sharing": {**consent, "password": "changed map password"},
            },
        )
        assert changed.status_code == 200, changed.text
        assert guest.get(url).status_code == 401
        assert (
            guest.post(
                url + "/unlock", json={"password": consent["password"]}
            ).status_code
            == 403
        )
        assert guest.post(
            url + "/unlock", json={"password": "changed map password"}
        ).is_success
        if publisher_group == "catalog-admins":
            rule.update(admin_group=publisher_group, shared_maps="disabled")
            renamed = deepcopy(candidate["view"])
            renamed["layers"][1]["customName"] = "Study area"
            guest_review = guest.post(BASE + "/review", json=renamed).json()
            blocked = guest_review["datasets"][1]
            assert blocked["layer_names"] == ["Study area"]
            assert blocked["needs_access_key"] is True
            assert "administrator" in blocked["blocker"]
            assert publisher_group not in json.dumps(guest_review)
            allowed = author.post(BASE + "/review", json=renamed).json()
            assert allowed["datasets"][1]["blocker"] is None
            assert allowed["datasets"][1]["needs_access_key"] is False
            assert allowed["password_required"]
            assert author.post(layer_endpoint, json=linked).status_code == 200
            assert author.get(layer_url).json() == linked
            assert guest.get(layer_url).status_code == 403
        else:
            rule["downloads"] = "key_required"
        second = {**candidate, "slug": "download-map"}
        assert author.post(BASE, json={**second, "sharing": consent}).status_code == 409
        revised = author.post(BASE + "/review", json=second["view"]).json()
        assert revised["datasets"][1]["actions"] == ["view", "analyze", "downloads"]
        assert (
            author.post(
                BASE,
                json={
                    **second,
                    "sharing": {**consent, "review_id": revised["review_id"]},
                },
            ).status_code
            == 201
        )
        second_context = {"referer": origin + "/maps/download-map"}
        assert guest.get(data + "downloads", headers=second_context).status_code == 403
        assert guest.post(
            BASE + "/download-map/unlock", json={"password": consent["password"]}
        ).is_success
        assert guest.get(data + "downloads", headers=second_context).is_success
        assert (
            guest.get(
                data + "analyze", params={"asset": "data"}, headers=context
            ).status_code
            == 200
        )
        assert (
            guest.get(
                data + "analyze", params={"asset": "attachment"}, headers=context
            ).status_code
            == 403
        )
        assert guest.get(data + "downloads", headers=context).status_code == 403
        assert author.put(admin_url, json=removal, **admin).status_code == 409
        released = author.put(admin_url, json={**removal, "revision": 2}, **admin)
        assert released.status_code == 200, released.text
        assert released.json()["passwordProtected"] is False
        assert guest.get(url).json()["view"] == public["view"]
        assert guest.get(data + "view", headers=context).status_code == 403
        assert (
            author.put(url + "/edit", headers=editor, json=removal).status_code == 409
        )
        restricted_revision = {
            **candidate,
            "revision": 3,
            "sharing": {"confirmed": True, "review_id": revised["review_id"]},
        }
        needs_password = author.put(
            url + "/edit", headers=editor, json=restricted_revision
        )
        assert needs_password.status_code == 422
        assert guest.get(url).is_success
        restored = author.put(
            url + "/edit",
            headers=editor,
            json={
                **restricted_revision,
                "sharing": {**consent, "review_id": revised["review_id"]},
            },
        )
        assert restored.status_code == 200, restored.text
        assert restored.json()["passwordProtected"] is True
        assert guest.get(url).status_code == 401
        assert guest.post(
            url + "/unlock", json={"password": consent["password"]}
        ).is_success
        # An administrator can reset just this map without a publisher's access key.
        summaries = guest.get("/api/admin/saved-maps", **admin).json()
        summary = next(row for row in summaries if row["slug"] == "partner-map")
        assert summary == {
            "slug": "partner-map",
            "title": candidate["title"],
            "deletedAt": None,
            "hasEditLink": True,
            "editLinkRevision": 1,
            "passwordProtected": True,
            "revision": restored.json()["revision"],
        }
        reset_url = admin_url + "/password"
        reset = {"revision": summary["revision"], "password": "new visitor password"}
        same_password = {**reset, "password": consent["password"]}
        assert guest.post(reset_url, json=same_password, **admin).status_code == 422
        assert guest.get(url).is_success
        assert guest.get(data + "view", headers=context).is_success
        response = guest.post(reset_url, json=reset, **admin)
        assert response.status_code == 204 and not response.content
        assert response.headers["cache-control"] == "no-store"
        assert guest.post(reset_url, json=same_password, **admin).status_code == 409
        assert guest.get(url).status_code == 401
        assert guest.get(data + "view", headers=context).status_code == 403
        assert guest.get(data + "downloads", headers=second_context).is_success
        old_password = {"password": consent["password"]}
        assert guest.post(url + "/unlock", json=old_password).status_code == 403
        assert guest.post(
            url + "/unlock", json={"password": reset["password"]}
        ).is_success
        updated = {**restored.json(), "revision": summary["revision"] + 1}
        assert guest.get(url).json() == updated
        assert guest.get(data + "view", headers=context).is_success
        assert author.get(url + "/edit", headers=editor).json() == updated
        rule.pop("admin_group", None)
        rule["shared_maps"] = "disabled"
        blocked = author.post(BASE + "/review", json=candidate["view"]).json()
        assert not blocked["datasets"][1]["needs_access_key"]
        assert [
            (dataset["title"], dataset["blocker"])
            for dataset in blocked["datasets"]
            if dataset["blocker"]
        ] == [
            (
                "Regional boundaries",
                "Publishing is disabled. Go back and exclude these layers.",
            )
        ]
        assert guest.get(url).status_code == 403
        assert guest.get(data + "view", headers=context).status_code == 403
        assert author.get(data + "view").is_success
        assert (
            author.post(
                BASE, json={**candidate, "slug": "blocked-map", "sharing": consent}
            ).status_code
            == 403
        )

        for view_rule, share_rule, reason in (
            (
                "disabled",
                "key_required",
                "Viewing is disabled. Go back and exclude these layers.",
            ),
            (
                "public",
                "key_required",
                "Use an access key that allows publishing.",
            ),
            (
                "key_required",
                "public",
                "Use an access key that allows viewing.",
            ),
            (
                "key_required",
                "key_required",
                "Use an access key that allows viewing and publishing.",
            ),
        ):
            rule.update(view=view_rule, shared_maps=share_rule)
            review = guest.post(BASE + "/review", json=candidate["view"]).json()
            assert review["datasets"][1]["blocker"] == reason
            assert review["datasets"][1]["needs_access_key"] == (
                view_rule != "disabled"
            )

        current = {"revision": updated["revision"], "editLinkRevision": 1}
        assert author.delete(admin_url, params=current, **admin).status_code == 204
        deleted = {**reset, "revision": updated["revision"] + 1}
        assert author.post(reset_url, json=deleted, **admin).status_code == 404


def test_create_retrieve_restart_and_http_errors(store: SavedMapStore) -> None:
    """Persist Catalog and Custom presentation through a new store and API instance.

    Args:
        store: Empty disposable PostgreSQL store.
    """
    app = FastAPI()
    app.include_router(create_saved_maps_router(store))
    request = map_request()
    request["view"]["layers"][0]["isCustom"] = False
    request["view"]["layers"][1]["isCustom"] = True
    request["view"]["layers"][1]["fieldFormats"] = {
        "area_ha": {
            "displayName": "Habitat area",
            "format": "number",
            "decimals": 1,
            "unit": "ha",
        },
        "name": {"displayName": "Site name"},
    }
    request["view"]["visitorControls"] = {
        "version": 1,
        "choices": {
            "inspectAndSelect": False,
            "rasterValues": True,
            "styleEditing": False,
            "lasso": True,
            "workspacePanels": False,
            "runModels": False,
            "catalog": True,
            "mapContents": True,
            "polygonUploads": False,
            "rasterUploads": True,
        },
        "initialPanels": {"catalog": True, "mapContents": False},
        "modelIds": ["raster-summary", "raster-clip"],
    }
    with TestClient(app, headers=HEADERS) as client:
        response = client.post(BASE, json=request)
        assert response.status_code == 201, response.text
        original = response.json()
        edit_token = original.pop("editToken", None)
        assert isinstance(edit_token, str) and len(edit_token) == 64
        assert original["view"] == request["view"]
        assert response.headers["location"] == BASE + "/amazon-priorities"
        assert response.headers["cache-control"] == "no-store"
        assert client.post(BASE, json=map_request()).status_code == 409
        assert client.get(BASE + "/missing").status_code == 404
        assert client.get(BASE).status_code == 405
        assert client.delete(BASE + "/amazon-priorities").status_code == 405
    restarted = SavedMapStore(store.conninfo)
    restarted.initialize_schema()
    other = FastAPI()
    other.include_router(create_saved_maps_router(restarted))
    with TestClient(other) as client:
        assert client.get(BASE + "/amazon-priorities").json() == original
        edit = client.get(
            BASE + "/amazon-priorities/edit",
            headers={"Authorization": f"Bearer {edit_token}"},
        )
        assert edit.status_code == 200
        assert edit.json() == original
        assert edit.headers["cache-control"] == "no-store"
    with restarted.transaction() as cursor:
        cursor.execute("SELECT edit_token_digest FROM saved_maps.maps")
        assert (
            cursor.fetchone()["edit_token_digest"]
            == sha256(edit_token.encode()).digest()
        )


@pytest.mark.parametrize("slug", ["amazon-priorities", "layers"])
def test_private_edit_link_checks_map_access_and_revision(
    store: SavedMapStore, slug: str
) -> None:
    """Save and delete only the map and revision authorized by its private link.

    Args:
        store: Empty disposable PostgreSQL store.
        slug: Published map name, including the layer-link collection's path segment.
    """
    app = FastAPI()
    app.include_router(create_saved_maps_router(store))
    app.include_router(create_saved_maps_admin_router(store, "test-admin-password"))
    client = TestClient(app, headers=HEADERS)
    request = map_request(slug)
    url = f"{BASE}/{request['slug']}"
    editor_url = url + "/edit"
    published = client.post(BASE, json=request).json()
    headers = {"Authorization": f"Bearer {published.pop('editToken')}"}
    assert client.get(editor_url, headers=headers).json() == published
    second = map_request("second-map")
    assert client.post(BASE, json=second).status_code == 201
    other_editor_url = BASE + "/second-map/edit"
    changes = {**request, "title": "Publisher's new title", "revision": 1}
    for unauthorized in ({}, {"Authorization": "Bearer " + "0" * 64}):
        assert client.get(editor_url, headers=unauthorized).status_code == 403
        assert (
            client.delete(editor_url + "?revision=1", headers=unauthorized).status_code
            == 403
        )
        assert (
            client.put(editor_url, headers=unauthorized, json=changes).status_code
            == 403
        )
    assert client.get(other_editor_url, headers=headers).status_code == 403
    assert (
        client.delete(other_editor_url + "?revision=1", headers=headers).status_code
        == 403
    )
    assert (
        client.put(
            other_editor_url, headers=headers, json={**second, "revision": 1}
        ).status_code
        == 403
    )
    admin_url = f"/api/admin/saved-maps/{request['slug']}"
    assert client.put(admin_url, headers=headers, json=changes).status_code == 401
    assert client.post(admin_url + "/edit-link", headers=headers).status_code == 401
    assert client.delete(admin_url, headers=headers).status_code == 401
    assert client.put(url, headers=headers, json=changes).status_code == 405
    assert client.delete(url, headers=headers).status_code == 405
    assert client.delete(editor_url, headers=headers).status_code == 422
    assert (
        client.delete(
            editor_url + "?revision=1",
            headers={**headers, "Origin": "https://elsewhere.example"},
        ).status_code
        == 403
    )
    assert (
        client.put(
            editor_url,
            headers={**headers, "Origin": "https://elsewhere.example"},
            json=changes,
        ).status_code
        == 403
    )
    assert client.get(url, headers=headers).json() == published

    saved = client.put(editor_url, headers=headers, json=changes)
    assert saved.status_code == 200, saved.text
    assert saved.json() == {**published, "title": changes["title"], "revision": 2}
    assert client.get(url).json() == saved.json()
    assert client.put(editor_url, headers=headers, json=changes).status_code == 409
    assert (
        client.put(
            editor_url,
            headers=headers,
            json={**changes, "slug": "renamed", "revision": 2},
        ).status_code
        == 422
    )
    assert client.delete(editor_url + "?revision=1", headers=headers).status_code == 409
    assert client.get(url).json() == saved.json()
    deleted = client.delete(editor_url + "?revision=2", headers=headers)
    assert deleted.status_code == 204 and not deleted.content
    assert client.get(url).status_code == 404
    assert client.get(editor_url, headers=headers).status_code == 403
    assert client.delete(editor_url + "?revision=2", headers=headers).status_code == 403
    assert client.post(admin_url + "/restore", headers=headers).status_code == 401
    assert (
        client.post(
            admin_url + "/restore",
            params={"revision": 3, "editLinkRevision": 1},
            auth=("admin", "test-admin-password"),
            headers={"X-EOLab-Admin": "1"},
        ).status_code
        == 204
    )
    assert client.delete(editor_url + "?revision=2", headers=headers).status_code == 409
    assert client.get(url).json() == {**saved.json(), "revision": 4}
    assert client.get(BASE + "/second-map").json()["title"] == second["title"]


def test_admin_can_replace_and_revoke_private_edit_links(store: SavedMapStore) -> None:
    """Keep current links usable across stale admin changes, deletion and restoration.

    Args:
        store: Empty disposable PostgreSQL store.
    """
    app = FastAPI()
    app.include_router(create_saved_maps_router(store))
    password = "test-admin-password"
    app.include_router(create_saved_maps_admin_router(store, password))
    client = TestClient(app, headers=HEADERS)
    request = map_request()
    created = client.post(BASE, json=request).json()
    old_headers = {"Authorization": f"Bearer {created.pop('editToken')}"}
    url = BASE + "/amazon-priorities"
    editor_url = url + "/edit"
    admin_url = "/api/admin/saved-maps/amazon-priorities"
    admin = {"auth": ("admin", password), "headers": {"X-EOLab-Admin": "1"}}
    opened = client.get(editor_url, headers=old_headers).json()
    assert opened == created
    link_url = admin_url + "/edit-link"
    reviewed = {"revision": 1, "editLinkRevision": 1}
    replacement = client.post(link_url, params=reviewed, **admin)
    assert replacement.status_code == 200
    assert replacement.headers["cache-control"] == "no-store"
    new_headers = {"Authorization": f"Bearer {replacement.json()['editToken']}"}
    assert new_headers != old_headers
    for method in ("POST", "DELETE"):
        stale = client.request(method, link_url, params=reviewed, **admin)
        assert stale.status_code == 409
        assert "Refresh" in stale.json()["detail"]
        assert client.get(editor_url, headers=new_headers).json() == opened
    assert client.get(editor_url, headers=old_headers).status_code == 403
    assert (
        client.delete(editor_url + "?revision=1", headers=old_headers).status_code
        == 403
    )
    assert (
        client.put(
            editor_url,
            headers=old_headers,
            json={**request, "revision": opened["revision"]},
        ).status_code
        == 403
    )
    assert client.get(editor_url, headers=new_headers).json() == opened
    assert client.get(url).json() == opened

    current = {"revision": 1, "editLinkRevision": 2}
    assert client.delete(admin_url, params=reviewed, **admin).status_code == 409
    assert client.delete(admin_url, params=current, **admin).status_code == 204
    assert client.get(editor_url, headers=new_headers).status_code == 403
    deleted = {**current, "revision": 2}
    assert client.post(admin_url + "/restore", params=deleted, **admin).status_code == 204
    assert client.get(editor_url, headers=new_headers).json() == {
        **opened,
        "revision": 3,
    }
    restored = {**current, "revision": 3}
    assert client.delete(link_url, params=current, **admin).status_code == 409
    assert client.delete(link_url, params=restored, **admin).status_code == 204
    revoked = {**restored, "editLinkRevision": 3}
    assert client.delete(link_url, params=revoked, **admin).status_code == 204
    assert client.get(editor_url, headers=new_headers).status_code == 403
    assert (
        client.delete(editor_url + "?revision=3", headers=new_headers).status_code
        == 403
    )
    assert (
        client.put(
            editor_url, headers=new_headers, json={**request, "revision": 3}
        ).status_code
        == 403
    )
    assert client.get(url).json() == {**opened, "revision": 3}
    assert client.get(admin_url, **admin).json() == {**opened, "revision": 3}
    # Two administrators chose Create while no link was active.
    with ThreadPoolExecutor(max_workers=2) as pool:
        attempts = [
            pool.submit(client.post, link_url, params=revoked, **admin) for _ in range(2)
        ]
    responses = [attempt.result() for attempt in attempts]
    assert sorted(response.status_code for response in responses) == [200, 409]
    created_again = next(response for response in responses if response.status_code == 200)
    latest = {"Authorization": f"Bearer {created_again.json()['editToken']}"}
    assert client.get(editor_url, headers=latest).json() == {**opened, "revision": 3}


def test_admin_edit_preserves_identity_and_checks_revision(
    store: SavedMapStore,
) -> None:
    """Publish changes atomically while retaining URLs, references and creation time.

    Args:
        store: Empty disposable PostgreSQL store.
    """
    import json
    from pathlib import Path

    request = map_request()
    request["view"] = json.loads(
        (Path(__file__).parent / "fixtures/saved-map-shared.json").read_text()
    )
    request["view"]["viewer"]["origin"] = "http://testserver"
    original = store.create_saved_map(CreateSavedMap.model_validate(request))
    password = "test-administrator-password-561"
    app = FastAPI()
    app.include_router(create_saved_maps_router(store))
    app.include_router(create_saved_maps_admin_router(store, password))
    client = TestClient(app, headers={"X-EOLab-Admin": "1"})
    client.auth = ("admin", password)
    url = "/api/admin/saved-maps/amazon-priorities"
    loaded = client.get(url).json()
    assert loaded["revision"] == 1
    assert client.get("/api/admin/saved-maps").json() == [
        {
            "slug": original.slug,
            "title": original.title,
            "deletedAt": None,
            "hasEditLink": True,
            "editLinkRevision": 1,
            "passwordProtected": False,
            "revision": 1,
        }
    ]
    reset = {"revision": 1, "password": "public map password"}
    assert client.post(url + "/password", json=reset).status_code == 404
    changes = {
        **request,
        "title": "Corrected map",
        "subtitle": "Updated subtitle",
        "revision": 1,
    }
    changes["view"]["basemap"] = "none"
    changes["view"]["viewport"]["zoom"] = 7
    changes["view"]["visitorControls"] = {
        "version": 1,
        "choices": {
            "inspectAndSelect": True,
            "featurePicking": True,
            "workspacePanels": True,
            "styleEditing": True,
            "runModels": True,
            "catalog": False,
            "mapContents": True,
            "polygonUploads": True,
            "rasterUploads": False,
        },
        "initialPanels": {"catalog": True, "mapContents": False},
        "modelIds": ["raster-clip", "uninstalled-model"],
    }
    # An in-memory draft has no effect on the public record.
    assert client.get(BASE + "/amazon-priorities").json() == loaded
    saved = client.put(url, json=changes)
    assert saved.status_code == 200, saved.text
    saved = saved.json()
    assert saved["slug"] == loaded["slug"]
    assert saved["createdAt"] == loaded["createdAt"]
    assert saved["revision"] == 2
    assert saved["view"]["layers"] == loaded["view"]["layers"]
    assert saved["view"]["basemap"] == "none"
    assert saved["view"]["visitorControls"] == changes["view"]["visitorControls"]
    assert saved["subtitle"] == "Updated subtitle"
    assert client.put(url, json=changes).status_code == 409
    assert (
        client.put(url, json={**changes, "slug": "renamed", "revision": 2}).status_code
        == 422
    )
    invalid = {
        **changes,
        "revision": 2,
        "view": {
            **changes["view"],
            "viewer": {**changes["view"]["viewer"], "origin": "https://other.example"},
        },
    }
    assert client.put(url, json=invalid).status_code == 422
    assert client.get(BASE + "/amazon-priorities").json() == saved
    assert store.list_published_maps() == [
        {
            "slug": original.slug,
            "title": "Corrected map",
            "deletedAt": None,
            "hasEditLink": True,
            "editLinkRevision": 1,
            "passwordProtected": False,
            "revision": 2,
        }
    ]
    assert SavedMapStore(store.conninfo).get_saved_map(original.slug).revision == 2
    assert (
        client.put(
            "/api/admin/saved-maps/missing", json={**changes, "slug": "missing"}
        ).status_code
        == 404
    )


@pytest.mark.parametrize("private_edit", [False, True])
def test_drawing_views_persist_through_map_publication_edit_and_restart(
    store: SavedMapStore, private_edit: bool
) -> None:
    """Save drawing references through ordinary map APIs without reading their source.

    Args:
        store: Empty disposable PostgreSQL saved-map store.
        private_edit: Whether to save with the publisher link instead of administrator access.
    """
    request = map_request("drawn-parcels")
    request["view"] = json.loads(
        (Path(__file__).parent / "fixtures" / "saved-map-v5.json").read_text()
    )
    password = "test-map-administrator"
    app = FastAPI()
    app.include_router(create_saved_maps_router(store))
    app.include_router(create_saved_maps_admin_router(store, password))
    with TestClient(app, base_url="https://testserver", headers=HEADERS) as client:
        created = client.post(BASE, json=request)
        assert created.status_code == 201, created.text
        published = created.json()
        edit_token = published.pop("editToken")
        assert published["view"] == request["view"]
        assert client.get(created.headers["location"]).json() == published
        replacement = deepcopy(request)
        replacement["view"]["layers"][1]["customName"] = "Edited map view"
        replacement["view"]["layers"][1]["filter"]["rules"] = [
            {"field": "note", "operator": "contains", "value": "restore"}
        ]
        if private_edit:
            edited = client.put(
                BASE + "/drawn-parcels/edit",
                headers={"Authorization": f"Bearer {edit_token}"},
                json={**replacement, "revision": 1},
            )
        else:
            edited = client.put(
                "/api/admin/saved-maps/drawn-parcels",
                headers={"X-EOLab-Admin": "1"},
                auth=("admin", password),
                json={**replacement, "revision": 1},
            )
        assert edited.status_code == 200, edited.text
        assert edited.json()["revision"] == 2
        assert edited.json()["view"] == replacement["view"]
        assert client.get(created.headers["location"]).json() == edited.json()
    restarted = SavedMapStore(store.conninfo).get_saved_map("drawn-parcels")
    assert restarted.model_dump(mode="json", exclude_unset=True) == edited.json()


@pytest.mark.parametrize("private_edit", [False, True])
def test_only_one_concurrent_map_update_wins(
    store: SavedMapStore, private_edit: bool
) -> None:
    """An atomic revision comparison prevents two editors from overwriting each other.

    Args:
        store: Empty disposable PostgreSQL store.
        private_edit: Whether competing editors use the private link.
    """
    published = store.create_saved_map(CreateSavedMap.model_validate(map_request()))
    edit_token = published.editToken if private_edit else None

    def save(title: str) -> int:
        """Return success or conflict for an independent editor transaction.

        Args:
            title: Replacement title for this editor.

        Returns:
            HTTP-equivalent outcome code.
        """
        try:
            store.update_saved_map(
                "amazon-priorities",
                UpdateSavedMap.model_validate(
                    {**map_request(), "title": title, "revision": 1}
                ),
                edit_token=edit_token,
            )
            return 200
        except SavedMapError as error:
            return error.status

    with ThreadPoolExecutor(max_workers=2) as pool:
        assert sorted(pool.map(save, ["Editor one", "Editor two"])) == [200, 409]
    with store.transaction() as cursor:
        cursor.execute("ALTER TABLE saved_maps.maps DROP COLUMN revision")
    store.initialize_schema()
    assert store.get_saved_map("amazon-priorities").revision == 1


def test_admin_delete_and_restore_preserve_map_and_reserve_url(
    store: SavedMapStore,
) -> None:
    """Hide a map, reject stale edits and restore its exact content at the same URL.

    Args:
        store: Empty disposable PostgreSQL store.
    """
    original = store.create_saved_map(CreateSavedMap.model_validate(map_request()))
    app = FastAPI()
    app.include_router(create_saved_maps_router(store))
    app.include_router(create_saved_maps_admin_router(store, "test-admin-password-561"))
    client = TestClient(app, headers={"X-EOLab-Admin": "1"})
    client.auth = ("admin", "test-admin-password-561")
    url = "/api/admin/saved-maps/amazon-priorities"
    changes = {**map_request(), "revision": 1}
    first = {"revision": 1, "editLinkRevision": 1}
    assert client.delete(url, params=first).status_code == 204
    deleted = client.get("/api/admin/saved-maps").json()[0]
    assert deleted["deletedAt"] is not None
    hidden = {**first, "revision": 2}
    assert client.delete(url, params=hidden).status_code == 204
    assert client.post(url + "/restore", params=first).status_code == 409
    assert client.get("/api/admin/saved-maps").json()[0] == deleted
    assert client.get(BASE + "/amazon-priorities").status_code == 404
    assert client.get(url).status_code == 404
    assert client.put(url, json=changes).status_code == 404
    # Deleted maps retain their data and URL; neither can be replaced by publishing.
    with pytest.raises(SavedMapError) as duplicate:
        store.create_saved_map(CreateSavedMap.model_validate(map_request()))
    assert duplicate.value.status == 409
    with pytest.raises(SavedMapError) as full:
        SavedMapStore(store.conninfo, capacity=1).create_saved_map(
            CreateSavedMap.model_validate(map_request("another-map"))
        )
    assert full.value.status == 503
    restarted = SavedMapStore(store.conninfo)
    restarted.initialize_schema()
    assert restarted.list_published_maps()[0]["deletedAt"] is not None
    assert client.post(url + "/restore", params=hidden).status_code == 204
    restored = client.get(BASE + "/amazon-priorities").json()
    assert restored == {
        **original.model_dump(mode="json", exclude_unset=True, exclude={"editToken"}),
        "revision": 3,
    }
    active = {**first, "revision": 3}
    assert client.post(url + "/restore", params=active).status_code == 204
    assert client.get(BASE + "/amazon-priorities").json() == restored
    assert client.delete(url, params=first).status_code == 409
    assert client.get(BASE + "/amazon-priorities").json() == restored
    assert client.get("/api/admin/saved-maps").json()[0]["deletedAt"] is None
    assert client.put(url, json=changes).status_code == 409
    assert client.put(url, json={**changes, "revision": 3}).status_code == 200
    missing = "/api/admin/saved-maps/missing"
    assert client.delete(missing, params=first).status_code == 404
    assert client.post(missing + "/restore", params=first).status_code == 404


def test_additive_schema_changes_preserve_existing_maps(store: SavedMapStore) -> None:
    """Upgrade an existing saved-map table without changing its records.

    Args:
        store: Empty disposable PostgreSQL store.
    """
    store.create_saved_map(CreateSavedMap.model_validate(map_request()))
    with store.transaction() as cursor:
        cursor.execute("ALTER TABLE saved_maps.maps DROP COLUMN subtitle")
        cursor.execute("ALTER TABLE saved_maps.maps DROP COLUMN deleted_at")
        cursor.execute("ALTER TABLE saved_maps.maps DROP COLUMN edit_token_digest")
        cursor.execute("ALTER TABLE saved_maps.maps DROP COLUMN edit_link_revision")
    store.initialize_schema()
    assert store.get_saved_map("amazon-priorities").subtitle == ""
    assert store.list_published_maps()[0]["deletedAt"] is None
    assert store.list_published_maps()[0]["hasEditLink"] is False
    assert store.list_published_maps()[0]["editLinkRevision"] == 1
    legacy = store.get_saved_map("amazon-priorities")
    with pytest.raises(SavedMapError) as no_link:
        store.get_saved_map(legacy.slug, edit_token="0" * 64)
    assert no_link.value.status == 403
    edit_token = store.issue_edit_token(
        legacy.slug, MapAdminRevision(revision=legacy.revision, editLinkRevision=1)
    )
    assert store.get_saved_map(legacy.slug, edit_token=edit_token) == legacy
    request = map_request("with-subtitle")
    request["subtitle"] = "Explore habitat"
    store.create_saved_map(CreateSavedMap.model_validate(request))
    store.initialize_schema()
    assert store.get_saved_map("with-subtitle").subtitle == "Explore habitat"


def test_concurrent_duplicate_creation_preserves_winner(store: SavedMapStore) -> None:
    """Race two writers and verify that exactly one map is stored unchanged.

    Args:
        store: Empty disposable PostgreSQL store.
    """

    def create(title: str) -> int:
        """Try to store one competing title.

        Args:
            title: Distinct title associated with this writer.

        Returns:
            HTTP-equivalent success or conflict status.
        """
        try:
            store.create_saved_map(
                CreateSavedMap.model_validate({**map_request(), "title": title})
            )
            return 201
        except SavedMapError as error:
            return error.status

    with ThreadPoolExecutor(max_workers=2) as pool:
        results = list(pool.map(create, ["First", "Second"]))
    assert sorted(results) == [201, 409]
    winner = ["First", "Second"][results.index(201)]
    assert store.get_saved_map("amazon-priorities").title == winner


def test_capacity_is_atomic_across_store_instances(store: SavedMapStore) -> None:
    """Ensure simultaneous different names cannot exceed site capacity.

    Args:
        store: Empty disposable PostgreSQL store.
    """

    def create(slug: str) -> int:
        """Attempt a map insert using an independent app's store.

        Args:
            slug: Competing map URL name.

        Returns:
            Success or full-capacity status.
        """
        try:
            SavedMapStore(store.conninfo, capacity=1).create_saved_map(
                CreateSavedMap.model_validate(map_request(slug))
            )
            return 201
        except SavedMapError as error:
            return error.status

    with ThreadPoolExecutor(max_workers=2) as pool:
        results = list(pool.map(create, ["one", "two"]))
    assert sorted(results) == [201, 503]
    winner = ["one", "two"][results.index(201)]
    assert store.get_saved_map(winner).slug == winner


def test_invalid_stored_map_is_not_returned(store: SavedMapStore) -> None:
    """Revalidate persisted data rather than handing corrupted JSON to the browser.

    Args:
        store: Empty disposable PostgreSQL store.
    """
    store.create_saved_map(CreateSavedMap.model_validate(map_request()))
    with store.transaction() as cursor:
        cursor.execute("UPDATE saved_maps.maps SET view='{}'::jsonb")
    with pytest.raises(SavedMapError) as captured:
        store.get_saved_map("amazon-priorities")
    assert captured.value.status == 422
    assert "updated map" in str(captured.value)


def migration_record(store: SavedMapStore, slug: str) -> dict[str, Any]:
    """Read every stored map column without normalizing its legacy document.

    Args:
        store: Disposable PostgreSQL store.
        slug: Map to inspect.

    Returns:
        Raw map record, including deletion state and timestamps.
    """
    with store.transaction() as cursor:
        cursor.execute("SELECT * FROM saved_maps.maps WHERE slug=%s", (slug,))
        return cursor.fetchone()


def insert_legacy_map(
    store: SavedMapStore, slug: str = "nhi-site-condition-mapper"
) -> dict[str, Any]:
    """Store a pre-upgrade map with Catalog fingerprints and two label switches.

    Args:
        store: Disposable PostgreSQL store.
        slug: URL name to preserve through the migration.

    Returns:
        Exact legacy database row for preservation assertions.
    """
    request = map_request(slug)
    request["subtitle"] = "Workshop map"
    request["view"]["basemap"] = "none"
    shared = json.loads(
        (Path(__file__).parent / "fixtures" / "saved-map-shared.json").read_text()
    )["layers"][0]
    request["view"]["layers"].insert(0, shared)
    store.create_saved_map(CreateSavedMap.model_validate(request))
    request["view"]["schemaVersion"] = 3
    for index, layer in enumerate(request["view"]["layers"][1:]):
        layer["sourceRevision"] = None if index == 0 else "sha256:" + "a" * 64
    shared["appearance"].update(labels=False, notes=True)
    with store.transaction() as cursor:
        cursor.execute(
            "UPDATE saved_maps.maps SET view=%s, revision=4 WHERE slug=%s",
            (Jsonb(request["view"]), slug),
        )
    return migration_record(store, slug)


def test_source_revision_migration_preserves_map_and_shared_polygons(
    store: SavedMapStore,
) -> None:
    """Preview, migrate and retry without changing the URL, polygons or ownership.

    Args:
        store: Disposable database shared by the real map and annotation stores.
    """
    from eolab_app.annotation_sessions.models import ShareLayer
    from eolab_app.annotation_sessions.store import AnnotationSessionStore
    from test_annotation_sessions import collection

    annotations = AnnotationSessionStore(store.conninfo)
    annotations.initialize_and_clean_join_attempts()
    session = annotations.create_session("migration-owner", "Site Condition", "Owner")
    layer_id = session
    annotations.save_shared_layer(
        session,
        "migration-owner",
        layer_id,
        ShareLayer(revision=0, collection=collection()),
    )
    snapshot = annotations.get_session_snapshot(session, "migration-owner")
    invitation = {"id": str(session), "joinCode": snapshot["joinCode"]}
    before = insert_legacy_map(store)
    before["view"]["layers"][0]["sharedAnnotation"] = invitation
    with store.transaction() as cursor:
        cursor.execute(
            "UPDATE saved_maps.maps SET view=%s WHERE slug=%s",
            (Jsonb(before["view"]), before["slug"]),
        )
        cursor.execute(
            "SELECT * FROM shared_annotation_layers.contributors WHERE session_id=%s",
            (session,),
        )
        contributors = cursor.fetchall()
    polygons = annotations.export_session_geojson(session, "migration-owner")
    unrelated = insert_legacy_map(store, "unrelated-map")
    preview = store.migrate_source_revisions(before["slug"])
    assert (preview.changed_layers, preview.revision, preview.applied) == (3, 4, False)
    assert migration_record(store, before["slug"]) == before
    app = FastAPI()
    app.include_router(create_saved_maps_router(store))
    with TestClient(app) as client:
        rejected = client.get(BASE + "/" + before["slug"])
        assert rejected.status_code == 422
        assert "updated map" in rejected.json()["detail"]
        result = store.migrate_source_revisions(
            before["slug"], apply=True, expected_revision=4
        )
        assert (result.changed_layers, result.revision, result.applied) == (3, 5, True)
        response = client.get(BASE + "/" + before["slug"])
        assert response.status_code == 200, response.text
        assert response.json()["view"]["layers"][0]["sharedAnnotation"] == invitation
    expected = deepcopy(before)
    expected["revision"] = 5
    expected["view"]["schemaVersion"] = 5
    for layer in expected["view"]["layers"][1:]:
        del layer["sourceRevision"]
    appearance = expected["view"]["layers"][0]["appearance"]
    del appearance["notes"]
    appearance["labels"] = True
    assert migration_record(store, before["slug"]) == expected
    retry = store.migrate_source_revisions(
        before["slug"], apply=True, expected_revision=4
    )
    assert (retry.changed_layers, retry.revision, retry.applied) == (0, 5, False)
    assert migration_record(store, before["slug"]) == expected
    with pytest.raises(SavedMapError) as unsupported:
        store.migrate_source_revisions(
            unrelated["slug"], apply=True, expected_revision=4
        )
    assert unsupported.value.status == 422
    assert migration_record(store, unrelated["slug"]) == unrelated
    assert annotations.get_session_snapshot(session, "migration-owner") == snapshot
    assert annotations.export_session_geojson(session, "migration-owner") == polygons
    with store.transaction() as cursor:
        cursor.execute(
            "SELECT * FROM shared_annotation_layers.contributors WHERE session_id=%s",
            (session,),
        )
        assert cursor.fetchall() == contributors
    # Existing ownership and polygon revision still authorize the next edit.
    edited = collection()
    edited["features"][0]["properties"]["note"] = "Edited after migration"
    assert (
        annotations.save_shared_layer(
            session,
            "migration-owner",
            layer_id,
            ShareLayer(revision=1, collection=edited),
        )
        == 2
    )
    stale = UpdateSavedMap.model_validate(
        {
            "slug": before["slug"],
            "title": before["title"],
            "view": expected["view"],
            "revision": 4,
        }
    )
    with pytest.raises(SavedMapError) as conflict:
        store.update_saved_map(before["slug"], stale)
    assert conflict.value.status == 409


@pytest.mark.parametrize("labels,notes", [(False, False), (True, False), (True, True)])
def test_site_condition_migration_preserves_combined_label(
    store: SavedMapStore, labels: bool, notes: bool
) -> None:
    """Preserve the effective switch even when all Catalog fields are current.

    Args:
        store: Disposable database containing the protected published map.
        labels: Old name switch.
        notes: Old note switch.
    """
    before = insert_legacy_map(store)
    view = before["view"]
    view["layers"] = view["layers"][:1]
    view["layers"][0]["appearance"].update(labels=labels, notes=notes)
    with store.transaction() as cursor:
        cursor.execute(
            "UPDATE saved_maps.maps SET view=%s WHERE slug=%s",
            (Jsonb(view), before["slug"]),
        )
    preview = store.migrate_source_revisions(before["slug"])
    assert (preview.changed_layers, preview.applied) == (1, False)
    assert migration_record(store, before["slug"]) == before
    result = store.migrate_source_revisions(
        before["slug"], apply=True, expected_revision=preview.revision
    )
    assert (result.revision, result.applied) == (5, True)
    appearance = store.get_saved_map(before["slug"]).view.layers[0].appearance
    assert appearance.labels is (labels or notes)
    assert "notes" not in appearance.model_dump()


@pytest.mark.parametrize("expected_revision,status", [(None, 422), (3, 409)])
def test_source_revision_migration_requires_reviewed_revision(
    store: SavedMapStore, expected_revision: int | None, status: int
) -> None:
    """Reject unreviewed or stale application without changing the stored record.

    Args:
        store: Disposable PostgreSQL store.
        expected_revision: Missing or stale operator revision.
        status: Expected application error status.
    """
    before = insert_legacy_map(store)
    with pytest.raises(SavedMapError) as error:
        store.migrate_source_revisions(
            before["slug"], apply=True, expected_revision=expected_revision
        )
    assert error.value.status == status
    assert migration_record(store, before["slug"]) == before


@pytest.mark.parametrize(
    "invalid", ["missing-layers", "old-style", "shared-extra", "label-switch"]
)
def test_source_revision_migration_rejects_other_incompatibilities(
    store: SavedMapStore, invalid: str
) -> None:
    """Leave all legacy data intact when this narrow conversion cannot validate it.

    Args:
        store: Disposable PostgreSQL store.
        invalid: Persisted incompatibility outside the approved migration.
    """
    before = insert_legacy_map(store)
    if invalid == "missing-layers":
        del before["view"]["layers"]
    elif invalid == "old-style":
        before["view"]["layers"][1]["style"] = {
            "kind": "raster",
            "definition": {},
            "paletteName": "viridis",
        }
    elif invalid == "label-switch":
        before["view"]["layers"][0]["appearance"]["notes"] = "yes"
    else:
        before["view"]["layers"][0]["sourceRevision"] = None
    with store.transaction() as cursor:
        cursor.execute(
            "UPDATE saved_maps.maps SET view=%s WHERE slug=%s",
            (Jsonb(before["view"]), before["slug"]),
        )
    for apply in (False, True):
        with pytest.raises(SavedMapError) as error:
            store.migrate_source_revisions(
                before["slug"], apply=apply, expected_revision=4
            )
        assert error.value.status == 422
        assert migration_record(store, before["slug"]) == before


def test_source_revision_migration_cli_and_deleted_maps(
    store: SavedMapStore,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    """Run preview/apply through the CLI and refuse missing or deleted URLs.

    Args:
        store: Disposable PostgreSQL store.
        monkeypatch: Isolate standard PG connection variables.
        capsys: Capture the operator report without printing map data.
    """
    for key, value in psycopg.conninfo.conninfo_to_dict(store.conninfo).items():
        monkeypatch.setenv("PG" + {"dbname": "DATABASE"}.get(key, key.upper()), value)
    before = insert_legacy_map(store)
    arguments = ["--slug", before["slug"]]
    assert migrate_main(arguments) == 0
    assert json.loads(capsys.readouterr().out) == {
        "slug": before["slug"],
        "revision": 4,
        "changed_layers": 3,
        "applied": False,
        "upgrades_format": True,
    }
    assert migration_record(store, before["slug"]) == before
    with pytest.raises(SystemExit) as missing_revision:
        migrate_main([*arguments, "--apply"])
    assert missing_revision.value.code == 2
    capsys.readouterr()
    assert migrate_main([*arguments, "--apply", "--expected-revision", "4"]) == 0
    assert json.loads(capsys.readouterr().out)["applied"] is True
    store.set_map_deleted(
        before["slug"], MapAdminRevision(revision=5, editLinkRevision=1), deleted=True
    )
    deleted = migration_record(store, before["slug"])
    assert migrate_main(arguments) == 1
    assert "not found" in capsys.readouterr().err
    assert migration_record(store, before["slug"]) == deleted
    with pytest.raises(SavedMapError) as missing:
        store.migrate_source_revisions("missing")
    assert missing.value.status == 404

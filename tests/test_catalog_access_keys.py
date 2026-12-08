"""Verify group credentials at the browser, site administrator and PostgreSQL boundaries."""

from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any
from uuid import uuid4

from fastapi import FastAPI
from fastapi.testclient import TestClient
import psycopg
import pytest

from eolab_app.catalog.access_keys import (
    BEGIN,
    END,
    SESSION_COOKIE,
    CatalogKeyError,
    CatalogKeyStore,
    KeyRequest,
    read_key_block,
)
from eolab_app.routes.catalog_keys import create_catalog_keys_router

API = "/api/admin/catalog-keys"
SESSION = "/api/catalog/access-session"


def test_same_origin_and_administrator_routes() -> None:
    """Reject a foreign browser write and keep an anonymous catalog session public."""
    app = FastAPI()
    app.include_router(create_catalog_keys_router(CatalogKeyStore(), "test-admin"))
    with TestClient(app, base_url="https://example.test") as client:
        assert client.get(SESSION).json() == []
        assert client.get(API).status_code == 401
        assert (
            client.post(
                SESSION,
                headers={"X-EOLab-Catalog": "1", "Origin": "https://other.test"},
                json={"block": "invalid"},
            ).status_code
            == 403
        )
        assert (
            client.post(
                API,
                auth=("admin", "test-admin"),
                json={"group_name": "one", "recipient": "Person"},
            ).status_code
            == 403
        )


def test_redeem_replace_and_revoke_across_browsers(
    request: pytest.FixtureRequest, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Exercise actual transactions, replacement, group isolation, expiry and session removal."""
    dsn = request.config.getoption("--processing-dsn")
    if not dsn:
        pytest.skip("Pass --processing-dsn for disposable PostgreSQL tests")
    assert (
        psycopg.conninfo.conninfo_to_dict(dsn)
        .get("dbname", "")
        .startswith("eolab_processing_test")
    )
    store = CatalogKeyStore(dsn)
    migration = (
        Path(__file__).parents[1] / "catalog/migrations/0010_catalog_access_keys.sql"
    ).read_text()
    with store.transaction() as cur:
        cur.execute(migration)
    group = "basins-" + uuid4().hex
    monkeypatch.setattr(store, "list_groups", lambda: [group])
    app = FastAPI()
    app.include_router(create_catalog_keys_router(store, "test-admin"))
    admin = {"auth": ("admin", "test-admin"), "headers": {"X-EOLab-Admin": "1"}}
    headers = {"X-EOLab-Catalog": "1"}
    with (
        TestClient(app, base_url="https://example.test") as organizer,
        TestClient(app, base_url="https://example.test") as visitor,
    ):
        issued = organizer.post(
            API, **admin, json={"recipient": "Organizer", "group_name": group}
        )
        assert issued.status_code == 201, issued.text
        block = issued.json()["block"]
        key_id = issued.json()["key"]["id"]
        assert BEGIN in block and END in block
        assert read_key_block(block) not in organizer.get(API, **admin).text
        unlocked = visitor.post(SESSION, headers=headers, json={"block": block})
        assert unlocked.status_code == 200, unlocked.text
        cookie = unlocked.headers["Set-Cookie"].lower()
        assert (
            "httponly" in cookie and "secure" in cookie and "samesite=strict" in cookie
        )
        assert "max-age" not in cookie and "expires=" not in cookie
        assert visitor.get(SESSION).json() == [group]
        assert organizer.get(SESSION).json() == []
        assert visitor.get(API).status_code == 401
        replacement = organizer.post(f"{API}/{key_id}/replace", **admin)
        assert replacement.status_code == 201
        assert visitor.get(SESSION).json() == []
        assert (
            visitor.post(SESSION, headers=headers, json={"block": block}).status_code
            == 403
        )
        new = replacement.json()
        assert visitor.post(
            SESSION, headers=headers, json={"block": new["block"]}
        ).is_success
        assert visitor.delete(SESSION, headers=headers).is_success
        assert (
            visitor.get(SESSION).json() == [] and SESSION_COOKIE not in visitor.cookies
        )
        assert visitor.post(
            SESSION, headers=headers, json={"block": new["block"]}
        ).is_success
        with store.transaction() as cur:
            cur.execute(
                "UPDATE eolab_access.catalog_sessions SET expires_at=now() WHERE key_id=%s",
                (new["key"]["id"],),
            )
        assert visitor.get(SESSION).json() == []
        assert visitor.post(
            SESSION, headers=headers, json={"block": new["block"]}
        ).is_success
        assert organizer.delete(API + "/" + new["key"]["id"], **admin).is_success
        assert visitor.get(SESSION).json() == []
        assert (
            visitor.post(
                SESSION, headers=headers, json={"block": new["block"]}
            ).status_code
            == 403
        )
    with pytest.raises(CatalogKeyError, match="expiration"):
        store.issue(
            KeyRequest(
                group_name=group,
                recipient="Expired",
                expires_at=datetime.now(timezone.utc) - timedelta(days=1),
            )
        )

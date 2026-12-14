"""Verify group credentials at the browser, site administrator and PostgreSQL boundaries."""

from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any
from uuid import uuid4

from fastapi import FastAPI
from fastapi.testclient import TestClient
import psycopg
import pytest

from eolab_app.catalog_keys import (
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
    """Accept same-origin catalog writes across TLS termination and protect admin routes."""
    app = FastAPI()
    app.include_router(create_catalog_keys_router(CatalogKeyStore(), "test-admin"))
    remember = SESSION + "/remember"
    with TestClient(app, base_url="https://example.test") as client:
        assert client.get(SESSION).json() == []
        assert client.get(SESSION + "/permissions").json() == {
            "groups": [],
            "ask_enabled": False,
        }
        assert client.get(API).status_code == 401
        assert (
            client.post(
                remember,
                headers={"X-EOLab-Catalog": "1", "Origin": "https://example.test"},
            ).status_code
            == 204
        )
        assert (
            client.post(
                remember,
                headers={
                    "X-EOLab-Catalog": "1",
                    "Origin": "http://example.test",
                    "Sec-Fetch-Site": "same-origin",
                },
            ).status_code
            == 403
        )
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
    # The proxy preserves the public Host, but the application receives HTTP.
    with TestClient(app, base_url="http://example.test:8443") as proxied:
        headers = {
            "X-EOLab-Catalog": "1",
            "Origin": "https://example.test:8443",
            "Sec-Fetch-Site": "same-origin",
        }
        assert proxied.post(remember, headers=headers).status_code == 204
        for change in (
            {"Origin": "https://other.test:8443"},
            {"Origin": "https://example.test"},
            {"Sec-Fetch-Site": "same-site"},
            {"Sec-Fetch-Site": "cross-site"},
            {"X-EOLab-Catalog": "0"},
        ):
            assert proxied.post(remember, headers=headers | change).status_code == 403
        assert (
            proxied.post(
                remember, headers={"X-EOLab-Catalog": "1", "Origin": headers["Origin"]}
            ).status_code
            == 403
        )


def test_redeem_replace_and_revoke_across_browsers(
    request: pytest.FixtureRequest, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Check remembered access across browser restarts, replacement, expiry and forgetting.

    Args:
        request: Pytest configuration providing a disposable PostgreSQL database.
        monkeypatch: Supply the test's scanned group to the real admin route.
    """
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
        assert "max-age=31536000" in cookie
        # Age the grant thirteen hours as if this browser were reopened tomorrow.
        with store.transaction() as cur:
            cur.execute(
                "UPDATE eolab_access.catalog_sessions SET expires_at=expires_at-interval '13 hours' WHERE key_id=%s",
                (key_id,),
            )
        browser_cookie = visitor.cookies.get(SESSION_COOKIE)
        with TestClient(app, base_url="https://example.test") as reopened:
            reopened.cookies.set(SESSION_COOKIE, browser_cookie)
            assert reopened.get(SESSION).json() == [group]
            assert reopened.post(SESSION + "/remember").status_code == 403
            remembered = reopened.post(SESSION + "/remember", headers=headers)
            assert remembered.status_code == 204
            assert "Max-Age=31536000" in remembered.headers["set-cookie"]
        with store.transaction() as cur:
            cur.execute(
                "SELECT expires_at > now()+interval '364 days 23 hours' AS renewed FROM eolab_access.catalog_sessions WHERE key_id=%s",
                (key_id,),
            )
            assert cur.fetchone()["renewed"]
        assert visitor.get(SESSION).json() == [group]
        assert visitor.get(SESSION + "/permissions").json() == {
            "groups": [group],
            "ask_enabled": False,
        }
        for folder in (None, group):
            ask = organizer.post(
                API,
                **admin,
                json={
                    "recipient": "Workshop",
                    "group_name": folder,
                    "ask_enabled": True,
                },
            )
            assert ask.status_code == 201, ask.text
            grants = f"{folder}, AskEO" if folder else "AskEO"
            assert f"Access: {grants}\n" in ask.json()["block"]
            with TestClient(app, base_url="https://example.test") as participant:
                assert participant.post(
                    SESSION, headers=headers, json={"block": ask.json()["block"]}
                ).is_success
                expected_groups = [folder] if folder else []
                assert participant.get(SESSION).json() == expected_groups
                assert participant.get(SESSION + "/permissions").json() == {
                    "groups": expected_groups,
                    "ask_enabled": True,
                }
                replaced = organizer.post(
                    f"{API}/{ask.json()['key']['id']}/replace", **admin
                )
                assert (
                    replaced.status_code == 201
                    and replaced.json()["key"]["ask_enabled"]
                )
                assert not participant.get(SESSION + "/permissions").json()[
                    "ask_enabled"
                ]
                assert participant.post(
                    SESSION, headers=headers, json={"block": replaced.json()["block"]}
                ).is_success
                assert organizer.delete(
                    f"{API}/{replaced.json()['key']['id']}", **admin
                ).is_success
                assert not participant.get(SESSION + "/permissions").json()[
                    "ask_enabled"
                ]
        assert organizer.get(SESSION).json() == []
        assert visitor.get(API).status_code == 401
        expiring = store.issue(KeyRequest(group_name="seasonal", recipient="Visitor"))
        assert visitor.post(
            SESSION, headers=headers, json={"block": expiring.block}
        ).is_success
        assert visitor.get(SESSION).json() == sorted([group, "seasonal"])
        with store.transaction() as cur:
            cur.execute(
                "UPDATE eolab_access.catalog_keys SET expires_at=now() WHERE id=%s",
                (expiring.key.id,),
            )
        assert visitor.post(SESSION + "/remember", headers=headers).status_code == 204
        assert visitor.get(SESSION).json() == [group]
        replacement = organizer.post(f"{API}/{key_id}/replace", **admin)
        assert replacement.status_code == 201
        assert visitor.get(SESSION).json() == []
        assert (
            "set-cookie"
            not in visitor.post(SESSION + "/remember", headers=headers).headers
        )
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
        assert (
            "set-cookie"
            not in visitor.post(SESSION + "/remember", headers=headers).headers
        )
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

"""Exercise paid-call authorization, read-only lookups and the visitor's actual reply."""

import asyncio
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Any

import httpx2
from fastapi import FastAPI
from fastapi.testclient import TestClient
from pydantic import BaseModel
import pytest

from eolab_app.ask import (
    AskAdviser,
    AskAllowance,
    AskError,
    AskFunction,
    AskQuestion,
    AskSettings,
)
from eolab_app.catalog_keys import CatalogKeyStore, KeyRequest
from eolab_app.ask_discovery import AskDiscovery
from eolab_app.routes.ask import create_ask_router


def test_provider_loop_and_followup() -> None:
    """Correlate real function-call envelopes, preserve visible history and omit credentials."""
    import json

    requests: list[dict[str, Any]] = []
    reservations: list[str | None] = []

    def provider(request: httpx2.Request) -> httpx2.Response:
        """Return a lookup on the first round and an answer that uses its result on the next."""
        payload = json.loads(request.content)
        requests.append(payload)
        assert request.headers["authorization"] == "Bearer server-secret"
        assert "browser-secret" not in request.content.decode()
        assert payload["store"] is False
        if len(requests) == 1:
            output = [
                {
                    "type": "function_call",
                    "name": "metadata",
                    "arguments": "{}",
                    "call_id": "c1",
                }
            ]
        else:
            assert payload["input"][-1] == {
                "type": "function_call_output",
                "call_id": "c1",
                "output": '{"units": "mm"}',
            }
            output = [
                {
                    "type": "message",
                    "content": [
                        {"type": "output_text", "text": "Rainfall is measured in mm."}
                    ],
                }
            ]
        return httpx2.Response(200, json={"status": "completed", "output": output})

    async def read(_: BaseModel) -> dict[str, Any]:
        """Return public measurement metadata for the requested fixture."""
        return {"units": "mm"}

    class NoArguments(BaseModel):
        """Read the fixed measurement without additional arguments."""

    async def exercise() -> None:
        """Run the adviser with an in-process transport and two budget reservations."""
        async with httpx2.AsyncClient(
            transport=httpx2.MockTransport(provider)
        ) as client:
            adviser = AskAdviser(
                AskSettings("server-secret", "test", 10), client, reservations.append
            )
            question = AskQuestion.model_validate(
                {
                    "question": "Which units?",
                    "history": [{"role": "user", "text": "Find rainfall."}],
                }
            )
            answer = await adviser.answer(
                question,
                "browser-secret",
                (AskFunction("metadata", "Read units.", NoArguments, read),),
            )
            assert answer.answer == "Rainfall is measured in mm."
            assert requests[0]["input"][0] == {
                "role": "user",
                "content": "Find rainfall.",
            }
            assert reservations == ["browser-secret", "browser-secret"]

    asyncio.run(exercise())


@pytest.mark.parametrize(
    ("key", "grant", "expected"),
    [("", False, 503), ("configured", False, 403), ("configured", True, 429)],
)
def test_denied_turn_cannot_contact_provider(
    key: str, grant: bool, expected: int
) -> None:
    """Reject unavailable configuration, absent access and exhausted budgets before spending."""

    def reserve(_: str | None) -> None:
        """Raise the denial this test case expects from the real admission boundary."""
        raise AskError(429 if grant else 403, "Unavailable")

    async def exercise() -> None:
        """Submit through the same-origin protected HTTP route."""
        async with httpx2.AsyncClient(
            transport=httpx2.MockTransport(lambda _: pytest.fail("provider called"))
        ) as provider:
            app = FastAPI()
            app.include_router(
                create_ask_router(
                    AskAdviser(AskSettings(key, "test", 2), provider, reserve),
                    CatalogKeyStore(),
                    lambda workspace: AskDiscovery(
                        workspace,
                        provider,
                        "http://catalog",
                        lambda: pytest.fail("catalog called"),
                    ),
                )
            )
            with TestClient(app, base_url="https://example.test") as browser:
                assert (
                    browser.post(
                        "/api/ask/messages", json={"question": "Hello"}
                    ).status_code
                    == 403
                )
                reply = browser.post(
                    "/api/ask/messages",
                    headers={"X-EOLab-Ask": "1"},
                    json={"question": "Hello"},
                )
                assert reply.status_code == expected
                assert "no-store" in reply.headers["cache-control"]

    asyncio.run(exercise())


def test_shared_allowance_and_revocation(request: pytest.FixtureRequest) -> None:
    """Concurrent browsers share the site limit and a revoked grant cannot reserve a call."""
    dsn = request.config.getoption("--processing-dsn")
    if not dsn:
        pytest.skip("Pass --processing-dsn for a disposable database")
    import psycopg

    assert psycopg.conninfo.conninfo_to_dict(dsn)["dbname"].startswith(
        "eolab_processing_test"
    )
    store = CatalogKeyStore(dsn)
    migrations = Path(__file__).parents[1] / "catalog/migrations"
    with store.transaction() as cur:
        for filename in ("0010_catalog_access_keys.sql", "0011_ask_usage.sql"):
            cur.execute((migrations / filename).read_text())
        cur.execute("DELETE FROM eolab_access.ask_usage")
    key = store.issue(KeyRequest(ask_enabled=True, recipient="Workshop"))
    browser, _ = store.redeem(key.block, None)
    allowance = AskAllowance(store, 3)

    def attempt(_: int) -> int:
        """Return the admission outcome of one simultaneous attempted provider call."""
        try:
            allowance.reserve(browser)
        except AskError as error:
            return error.status
        return 200

    with ThreadPoolExecutor(max_workers=8) as pool:
        statuses = list(pool.map(attempt, range(8)))
    assert sorted(statuses) == [200] * 3 + [429] * 5
    store.revoke(key.key.id)
    assert attempt(0) == 403

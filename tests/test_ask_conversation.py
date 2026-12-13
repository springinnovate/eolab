"""Exercise paid-call authorization, read-only lookups and the visitor's actual reply."""

import asyncio
from collections.abc import AsyncIterator
from concurrent.futures import ThreadPoolExecutor
import json
from pathlib import Path
from typing import Any

import httpx2
from fastapi import FastAPI
from fastapi.testclient import TestClient
from pydantic import BaseModel
import pytest
from starlette.types import Message

from eolab_app.ask import (
    AskAdviser,
    AskAllowance,
    AskError,
    AskFunction,
    AskQuestion,
    AskSettings,
)
from eolab_app.catalog_keys import SESSION_COOKIE, CatalogKeyStore, KeyRequest
from eolab_app.ask_discovery import AskDiscovery
from eolab_app.routes.ask import create_ask_router


def provider_event(kind: str, **fields: Any) -> bytes:
    """Encode one simulated Responses event with the provider's SSE framing.

    Args:
        kind: Event name sent by the provider.
        **fields: JSON payload fields for that event.

    Returns:
        A UTF-8 event with a blank line terminator.
    """
    data = json.dumps({"type": kind, **fields}, ensure_ascii=False)
    return f"event: {kind}\r\ndata: {data}\r\n\r\n".encode()


def test_provider_loop_and_followup() -> None:
    """Correlate real function-call envelopes, preserve visible history and omit credentials."""
    requests: list[dict[str, Any]] = []
    reservations: list[str | None] = []

    def provider(request: httpx2.Request) -> httpx2.Response:
        """Return a lookup on the first round and an answer that uses its result on the next."""
        payload = json.loads(request.content)
        requests.append(payload)
        assert request.headers["authorization"] == "Bearer server-secret"
        assert "browser-secret" not in request.content.decode()
        assert payload["store"] is False
        assert payload["stream"] is True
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
        return httpx2.Response(
            200,
            content=provider_event(
                "response.completed", response={"status": "completed", "output": output}
            ),
        )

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
            (answer,) = [
                update
                async for update in adviser.stream_answer(
                    question,
                    "browser-secret",
                    (AskFunction("metadata", "Read units.", NoArguments, read),),
                )
            ]
            assert answer.answer == "Rainfall is measured in mm."
            assert requests[0]["input"][0] == {
                "role": "user",
                "content": "Find rainfall.",
            }
            instructions = requests[0]["instructions"]
            assert requests[1]["instructions"] == instructions
            assert "Find rainfall." not in instructions
            assert (
                "Ask EOLabs provides guidance on using EOLabs datasets, map tools "
                "and analytical workflows."
            ) in instructions
            assert reservations == ["browser-secret", "browser-secret"]

    asyncio.run(exercise())


@pytest.mark.parametrize(
    "ending", ["completed", "incomplete", "truncated", "disconnect", "revoked"]
)
def test_ask_stream(ending: str) -> None:
    """Observe real HTTP chunks while the provider waits for the first visible words.

    Args:
        ending: Completion, provider interruption, browser disconnect or loss of access.
    """

    async def exercise() -> None:
        """Run the production route with a paused provider and a disconnectable browser."""
        first_text = asyncio.Event()
        disconnected = asyncio.Event()
        responses: list[httpx2.Response] = []
        reservations: list[str | None] = []
        messages: list[Message] = []
        incoming: asyncio.Queue[Message] = asyncio.Queue()
        incoming.put_nowait(
            {
                "type": "http.request",
                "body": b'{"question":"What can I use?","workspace":{"run_models":false}}',
            }
        )

        def reserve(session: str | None) -> None:
            """Deny the follow-up call if the visitor's key was just revoked.

            Args:
                session: Visitor session checked for each call.

            Raises:
                AskError: The current test revoked the key after the first call.
            """
            if reservations and ending == "revoked":
                raise AskError(403, "Enter an EOLab key with Ask access.")
            reservations.append(session)

        async def provider_stream() -> AsyncIterator[bytes]:
            """Yield split UTF-8 and citation bytes, pausing until the browser sees text."""
            yield provider_event("response.reasoning_text.delta", delta="private")
            first = provider_event("response.output_text.delta", delta="Carte é")
            split = first.index("é".encode()) + 1
            yield first[:split]
            yield first[split:]
            await first_text.wait()
            if ending == "disconnect":
                disconnected.set()
                await asyncio.Event().wait()
            if ending == "truncated":
                return
            if ending == "incomplete":
                yield provider_event(
                    "response.incomplete", response={"status": "incomplete"}
                )
                return
            if len(reservations) == 1:
                output = [
                    {
                        "type": "function_call",
                        "name": "list_tools",
                        "arguments": "{}",
                        "call_id": "c1",
                    }
                ]
            else:
                for text in ["tendue [", "[T", "1]", "]."]:
                    yield provider_event("response.output_text.delta", delta=text)
                output = [
                    {
                        "type": "message",
                        "content": [
                            {"type": "output_text", "text": "Carte étendue [[T1]]."}
                        ],
                    }
                ]
            yield provider_event(
                "response.completed", response={"status": "completed", "output": output}
            )

        def provider(_: httpx2.Request) -> httpx2.Response:
            """Keep each HTTP response so the test can verify connection cleanup.

            Args:
                _: Outbound Responses API request.

            Returns:
                A stream controlled by the simulated browser.
            """
            response = httpx2.Response(200, content=provider_stream())
            responses.append(response)
            return response

        async def receive() -> Message:
            """Return the JSON request and later the simulated browser disconnect."""
            if not incoming.empty():
                return incoming.get_nowait()
            await disconnected.wait()
            return {"type": "http.disconnect"}

        async def send(message: Message) -> None:
            """Record each outgoing frame and unblock a provider waiting for delivery.

            Args:
                message: An ASGI header or body frame.
            """
            messages.append(message)
            if (
                message.get("body")
                and json.loads(message["body"]).get("text") == "Carte é"
            ):
                first_text.set()

        async with httpx2.AsyncClient(
            transport=httpx2.MockTransport(provider)
        ) as client:
            app = FastAPI()
            app.include_router(
                create_ask_router(
                    AskAdviser(AskSettings("secret", "test", 2), client, reserve),
                    CatalogKeyStore(),
                    lambda workspace: AskDiscovery(
                        workspace,
                        client,
                        "http://catalog",
                        lambda: pytest.fail("model discovery disabled"),
                    ),
                )
            )
            scope = {
                "type": "http",
                "asgi": {"version": "3.0", "spec_version": "2.4"},
                "method": "POST",
                "path": "/api/ask/messages",
                "query_string": b"",
                "scheme": "https",
                "headers": [
                    (b"content-type", b"application/json"),
                    (b"x-eolab-ask", b"1"),
                    (b"cookie", f"{SESSION_COOKIE}=visitor".encode()),
                ],
            }
            contract = app.openapi()["paths"]["/api/ask/messages"]["post"]["responses"]
            assert "application/x-ndjson" in contract["200"]["content"]
            await asyncio.wait_for(app(scope, receive, send), 3)
            assert len(responses) == len(reservations)
            assert all(response.is_closed for response in responses)
        assert messages[0]["status"] == 200
        headers = dict(messages[0]["headers"])
        assert headers[b"content-type"] == b"application/x-ndjson"
        assert b"no-store" in headers[b"cache-control"]
        assert b"set-cookie" in headers and b"content-length" not in headers
        assert headers[b"x-accel-buffering"] == b"no"
        body = b"".join(m.get("body", b"") for m in messages)
        assert body.endswith(b"\n") and b"private" not in body
        records = [json.loads(line) for line in body.splitlines()]
        first = {"type": "delta", "text": "Carte é"}
        assert records[0] == first
        if ending == "completed":
            assert reservations == ["visitor", "visitor"]
            assert records[1] == {"type": "reset"}
            preview = "".join(record["text"] for record in records[2:-1])
            assert "Carte étendue" in preview and "[[" not in preview
            assert records[-1]["type"] == "done"
            assert records[-1]["answer"] == "Carte étendue [1]."
            assert [ref["id"] for ref in records[-1]["references"]] == [
                "histogram-placement"
            ]
        elif ending == "disconnect":
            assert records == [first] and reservations == ["visitor"]
        elif ending == "revoked":
            assert reservations == ["visitor"]
            assert records[1] == {"type": "reset"}
            assert records[2] == {
                "type": "error",
                "status": 403,
                "detail": "Enter an EOLab key with Ask access.",
            }
        else:
            assert len(records) == 2 and records[-1]["type"] == "error"
            assert records[-1]["status"] == 502 and records[-1]["detail"]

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
                assert reply.json()["detail"]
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

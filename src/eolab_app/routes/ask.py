"""Expose the site-funded adviser to browsers with active EOLab Ask access."""

import asyncio
from collections.abc import AsyncGenerator, Callable
from contextlib import aclosing
import json
from typing import Any

from fastapi import APIRouter, HTTPException, Request, Response
from starlette.types import Receive, Scope, Send

from eolab_app.ask import AskAdviser, AskAnswer, AskError, AskQuestion, AskWorkspace
from eolab_app.ask_discovery import AskDiscovery
from eolab_app.catalog_keys import SESSION_COOKIE, CatalogKeyError, CatalogKeyStore
from eolab_app.routes.browser_identity import get_browser_owner_hash
from eolab_app.routes.http_disconnect import (
    HttpClientDisconnectedError,
    run_until_http_disconnect,
)


class AskResponse(Response):
    """Send provisional text and one final answer or error as newline-delimited JSON.

    Each delta adds text to the current preview. A reset discards that preview
    before a lookup. Only done contains the verified answer and references.
    Errors before the first record retain their ordinary HTTP status and body.
    """

    media_type = "application/x-ndjson"

    def __init__(
        self,
        updates: AsyncGenerator[str | None | AskAnswer, None],
        lookups: AskDiscovery,
    ) -> None:
        """Retain the cancellable answer and its per-question citation scope.

        Args:
            updates: Adviser output for this single browser request.
            lookups: Owner of verified references found during this question.
        """
        super().__init__(
            headers={
                "Cache-Control": "private, no-store, no-transform",
                "X-Accel-Buffering": "no",
                "X-Content-Type-Options": "nosniff",
            }
        )
        del self.headers["content-length"]
        self.updates = updates
        self.lookups = lookups

    async def _send(self, send: Send) -> None:
        """Wait for admission, then send each record before reading more text.

        Args:
            send: ASGI connection accepting HTTP headers and body frames.

        Raises:
            HTTPException: Access, allowance or provider failure before streaming.
        """
        started = False

        async def write(record: dict[str, Any], *, final: bool = False) -> None:
            """Write a JSON line and finish the response on a terminal record.

            Args:
                record: Browser-visible fields for one update.
                final: Whether this line completes the HTTP body.
            """
            nonlocal started
            if not started:
                await send(
                    {
                        "type": "http.response.start",
                        "status": 200,
                        "headers": self.raw_headers,
                    }
                )
                started = True
            await send(
                {
                    "type": "http.response.body",
                    "body": (json.dumps(record) + "\n").encode(),
                    "more_body": not final,
                }
            )

        try:
            async with aclosing(self.updates):
                async for update in self.updates:
                    if isinstance(update, AskAnswer):
                        answer = self.lookups.cited_answer(update)
                        await write({"type": "done", **answer.model_dump()}, final=True)
                        return
                    text = self.lookups.preview_text(update)
                    if update is None:
                        await write({"type": "reset"})
                    elif text:
                        await write({"type": "delta", "text": text})
        except (AskError, CatalogKeyError) as error:
            if not started:
                raise HTTPException(
                    error.status, str(error), headers={"Cache-Control": "no-store"}
                ) from error
            await write(
                {"type": "error", "status": error.status, "detail": str(error)},
                final=True,
            )

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        """Cancel provider reads and lookups when the browser leaves or stops.

        Args:
            scope: ASGI request metadata.
            receive: Request connection carrying disconnect notifications.
            send: Response connection for this browser.
        """
        try:
            await run_until_http_disconnect(Request(scope, receive), self._send(send))
        except HttpClientDisconnectedError:
            return


def create_ask_router(
    adviser: AskAdviser,
    keys: CatalogKeyStore,
    discovery: Callable[[AskWorkspace], AskDiscovery],
) -> APIRouter:
    """Serve private adviser status and conversation replies with live grant checks.

    Args:
        adviser: Application-owned provider and allowance.
        keys: Authority for revocable browser permissions.
        discovery: Create a fresh lookup and citation scope for this visitor's question.

    Returns:
        Same-origin status and question routes.
    """
    router = APIRouter(prefix="/api/ask", tags=["Ask EOLab"])

    @router.get("/status")
    async def status(request: Request, response: Response) -> dict[str, bool]:
        """Return site availability and whether this browser may use the adviser."""
        response.headers["Cache-Control"] = "private, no-store"
        enabled = adviser.settings.enabled
        try:
            access = (
                enabled
                and (
                    await asyncio.to_thread(
                        keys.browser_access, request.cookies.get(SESSION_COOKIE)
                    )
                ).ask_enabled
            )
        except CatalogKeyError as error:
            raise HTTPException(
                error.status, str(error), headers={"Cache-Control": "no-store"}
            ) from error
        return {"enabled": enabled, "authorized": access}

    @router.post("/messages", status_code=200, response_class=AskResponse)
    async def answer_question(question: AskQuestion, request: Request) -> AskResponse:
        """Stream an answer with tool choices and citations from the same question.

        Args:
            question: Current map, recent messages with untrusted citation hints
                and the visitor's question.
            request: Same-origin request carrying the browser's key session.

        Returns:
            Newline-delimited JSON with delta or reset records followed by done or error.

        Raises:
            HTTPException: The browser did not provide a valid same-origin request.
        """
        lookups = discovery(question.workspace)
        lookups.note_shown_datasets(question.history)
        updates = adviser.stream_answer(
            question,
            request.cookies.get(SESSION_COOKIE),
            lookups.tool_inventory,
            lookups.functions(),
        )
        response = AskResponse(updates, lookups)
        get_browser_owner_hash(request, response, mutation_header="X-EOLab-Ask")
        return response

    return router

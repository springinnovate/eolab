"""Expose the site-funded adviser to browsers with active AskEO access."""

import asyncio
from collections.abc import AsyncGenerator, AsyncIterator, Callable
from contextlib import aclosing
import json
from typing import Any

from fastapi import APIRouter, HTTPException, Request, Response
from fastapi.responses import StreamingResponse
from starlette.types import Receive, Scope, Send

from eolab_app.ask import (
    AskAdviser,
    AskAnswer,
    AskError,
    AskQuestion,
    AskWorkspace,
    CatalogSearch,
)
from eolab_app.ask_discovery import AskDiscovery
from eolab_app.catalog_keys import SESSION_COOKIE, CatalogKeyError, CatalogKeyStore
from eolab_app.routes.browser_identity import get_browser_owner_hash
from eolab_app.routes.http_disconnect import (
    HttpClientDisconnectedError,
    run_until_http_disconnect,
)

_STREAM_HEADERS = {
    "Cache-Control": "private, no-store, no-transform",
    "X-Accel-Buffering": "no",
    "X-Content-Type-Options": "nosniff",
}


class AskResponse(Response):
    """Send provisional text and one final answer or error as newline-delimited JSON.

    Each delta adds text to the current preview. A reset discards that preview
    before a lookup. Only done contains verified references, filters and any
    map additions requested for this answer.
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
        super().__init__(headers=_STREAM_HEADERS)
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
        Same-origin status, question and Catalog result routes.
    """
    router = APIRouter(prefix="/api/ask", tags=["AskEO"])

    async def has_access(request: Request) -> bool:
        """Check this browser's active AskEO permission without reserving a call.

        Args:
            request: Browser request carrying the current key session.

        Returns:
            True if the site and this session allow AskEO.

        Raises:
            HTTPException: The session's keys could not be checked.
        """
        if not adviser.settings.enabled:
            return False
        try:
            access = await asyncio.to_thread(
                keys.browser_access, request.cookies.get(SESSION_COOKIE)
            )
        except CatalogKeyError as error:
            raise HTTPException(
                error.status, str(error), headers={"Cache-Control": "no-store"}
            ) from error
        return access.ask_enabled

    @router.get("/status")
    async def status(request: Request, response: Response) -> dict[str, bool]:
        """Report site availability and the browser's current AskEO access.

        Args:
            request: Browser request with the key session.
            response: Set private cache controls on this status response.

        Returns:
            Site and browser availability flags.

        Raises:
            HTTPException: The session's keys could not be checked.
        """
        response.headers["Cache-Control"] = "private, no-store"
        return {
            "enabled": adviser.settings.enabled,
            "authorized": await has_access(request),
        }

    @router.post(
        "/results",
        response_class=StreamingResponse,
        responses={200: {"content": {AskResponse.media_type: {}}}},
    )
    async def expand_results(
        criteria: CatalogSearch, request: Request
    ) -> StreamingResponse:
        """Read current matches for one search without calling the adviser.

        Args:
            criteria: Untrusted filters from an expanded answer.
            request: Same-origin request with the browser's current key session.

        Returns:
            Private newline-delimited JSON batches. Only a final done record
            establishes completeness. Discard batches on error or disconnect.

        Raises:
            HTTPException: The request origin or AskEO access check failed.
        """

        async def records() -> AsyncIterator[bytes]:
            """Stream public matches and terminate incomplete searches with an error.

            Yields:
                Encoded batches followed by a completion or failure record.
            """
            lookups = discovery(AskWorkspace())
            try:
                async with asyncio.timeout(60):
                    async for batch in lookups.result_batches(criteria):
                        yield (
                            json.dumps({"type": "matches", "matches": batch}) + "\n"
                        ).encode()
            except (TimeoutError, AskError, CatalogKeyError):
                yield b'{"type":"error","detail":"Could not load all Catalog results."}\n'
                return
            yield b'{"type":"done"}\n'

        stream = StreamingResponse(
            records(),
            media_type=AskResponse.media_type,
            headers=_STREAM_HEADERS,
        )
        get_browser_owner_hash(request, stream, mutation_header="X-EOLab-Ask")
        if not await has_access(request):
            raise HTTPException(
                403,
                "Enter an EOLab key with AskEO access.",
                headers={"Cache-Control": "no-store"},
            )
        return stream

    @router.post("/messages", status_code=200, response_class=AskResponse)
    async def answer_question(question: AskQuestion, request: Request) -> AskResponse:
        """Stream an answer with tool choices and citations from the same question.

        Args:
            question: Current map, recent messages with untrusted citation and search hints
                and the visitor's question.
            request: Same-origin request carrying the browser's key session.

        Returns:
            Newline-delimited JSON with delta or reset records followed by done or error.

        Raises:
            HTTPException: The origin is invalid or a prior answer exceeds the
                site's limit on Catalog searches per question.
        """
        if any(
            len(message.searches) > adviser.settings.max_tool_calls
            for message in question.history
        ):
            raise HTTPException(
                422, "A previous answer has too many Catalog searches for this site."
            )
        lookups = discovery(question.workspace)
        lookups.note_shown_datasets(question.history)
        updates = adviser.stream_answer(
            question,
            request.cookies.get(SESSION_COOKIE),
            lookups.tool_inventory,
            lookups.functions(question.question),
        )
        response = AskResponse(updates, lookups)
        get_browser_owner_hash(request, response, mutation_header="X-EOLab-Ask")
        return response

    return router

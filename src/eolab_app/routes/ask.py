"""Expose the site-funded adviser to browsers with active EOLab Ask access."""

import asyncio
from collections.abc import Callable
from fastapi import APIRouter, HTTPException, Request, Response

from eolab_app.ask import AskAdviser, AskAnswer, AskError, AskQuestion, AskWorkspace
from eolab_app.ask_discovery import AskDiscovery
from eolab_app.catalog_keys import SESSION_COOKIE, CatalogKeyError, CatalogKeyStore
from eolab_app.routes.browser_identity import get_browser_owner_hash
from eolab_app.routes.http_disconnect import (
    HttpClientDisconnectedError,
    run_until_http_disconnect,
)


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
    router = APIRouter(prefix="/api/ask", tags=["Ask EOLabs"])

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

    @router.post("/messages")
    async def answer_question(
        question: AskQuestion, request: Request, response: Response
    ) -> AskAnswer:
        """Answer a visitor's question, stopping further lookups if the visitor disconnects."""
        get_browser_owner_hash(request, response, mutation_header="X-EOLab-Ask")
        response.headers["Cache-Control"] = "private, no-store"
        try:
            lookups = discovery(question.workspace)
            reply = await run_until_http_disconnect(
                request,
                adviser.answer(
                    question, request.cookies.get(SESSION_COOKIE), lookups.functions()
                ),
            )
            return lookups.cited_answer(reply)
        except (AskError, CatalogKeyError) as error:
            raise HTTPException(
                error.status, str(error), headers={"Cache-Control": "no-store"}
            ) from error
        except HttpClientDisconnectedError as error:
            raise HTTPException(499, "Question cancelled.") from error

    return router

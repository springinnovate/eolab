"""Administrator operations for the optional local Catalog mirror."""

import asyncio
from typing import Any, Literal
from uuid import UUID

import psycopg
from fastapi import APIRouter, Depends, HTTPException, Query, Response
from pydantic import BaseModel, ConfigDict
from starlette.types import ASGIApp, Message, Receive, Scope, Send

from eolab_app.local_data.store import MirrorStore
from eolab_app.routes.admin_auth import create_administrator_dependency
from eolab_infrastructure.local_reads import local_reads


class LocalReadMiddleware:
    """Protect active files and request copies after successful HTTP reads."""

    def __init__(self, app: ASGIApp, store: MirrorStore) -> None:
        """Wrap a local-storage deployment.

        Args:
            app: Remaining application middleware and routes.
            store: Deployment's local copy queue.
        """
        self.app = app
        self.store = store
        self._pending: set[str] = set()
        self._recording = asyncio.Lock()

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        """Batch concurrent access hints after sending successful responses.

        Args:
            scope: ASGI connection details.
            receive: Request event channel.
            send: Response event channel.
        """
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return
        successful = False

        async def forward(message: Message) -> None:
            """Track response status without buffering streamed content.

            Args:
                message: Response event from the authorized operation.
            """
            nonlocal successful
            if message["type"] == "http.response.start":
                successful = 200 <= message["status"] < 300
            await send(message)

        with local_reads() as reads:
            await self.app(scope, receive, forward)
            if successful and (versions := reads.versions):
                self._pending.update(versions)
                async with self._recording:
                    if self._pending:
                        batch = tuple(self._pending)
                        self._pending.clear()
                        await asyncio.to_thread(self.store.record_access, batch)


class CleanupDecision(BaseModel):
    """Approve a reviewed set or change local cleanup mode without accepting paths.

    Attributes:
        action: Enable automatic cleanup, pause it or approve a bulk removal.
        review_id: Opaque identifier of the reviewed scan, optional when pausing.
    """

    model_config = ConfigDict(extra="forbid")
    action: Literal["enable", "pause", "approve"]
    review_id: UUID | None = None


def create_local_data_router(store: MirrorStore, password: str) -> APIRouter:
    """Expose path-free progress and a durable repair request to administrators.

    Args:
        store: Configured transfer queue.
        password: Site administration password, empty when disabled.

    Returns:
        Authenticated routes without user-supplied paths or transfer arguments.
    """
    router = APIRouter(
        prefix="/api/admin/local-data",
        dependencies=[Depends(create_administrator_dependency(password))],
    )

    @router.get("")
    def progress(response: Response) -> dict[str, Any]:
        """Return current transfer totals, recent failures and storage space."""
        response.headers["Cache-Control"] = "private, no-store"
        return store.status()

    @router.post("/resync", status_code=202)
    def resync() -> Response:
        """Ask the copier to recover missing and failed versions."""
        store.request_resync()
        return Response(status_code=202, headers={"Cache-Control": "private, no-store"})

    @router.get("/orphans")
    def orphans(response: Response) -> dict[str, Any]:
        """List managed local copies missing from this site's saved Catalog.

        Args:
            response: Response carrying private cache directives.

        Returns:
            A read-only report with managed relative locations and byte estimates.

        Raises:
            HTTPException: A storage or Catalog error prevents a reliable report.
        """
        response.headers["Cache-Control"] = "private, no-store"
        try:
            return store.orphan_report()
        except (OSError, RuntimeError, ValueError, psycopg.Error) as error:
            raise HTTPException(
                503, "Could not check local copies. Check local storage and the Catalog, then try again."
            ) from error

    @router.get("/cleanup")
    def report(response: Response, offset: int = Query(0, ge=0, le=2147483597)) -> dict[str, Any]:
        """Page through the exact removal set available for review.

        Args:
            response: Response carrying private cache directives.
            offset: First Catalog item to include.

        Returns:
            Current review ID and up to 50 items with relative local paths.
        """
        response.headers["Cache-Control"] = "private, no-store"
        return store.cleanup_report(offset)

    @router.post("/cleanup", status_code=204)
    def decide(decision: CleanupDecision) -> Response:
        """Save an administrator decision for a subsequent verified scan.

        Args:
            decision: Mode or approval and the administrator's report identity.

        Returns:
            Empty confirmation with no cached state.

        Raises:
            HTTPException: The reviewed set changed or cannot be approved.
        """
        if not store.decide_cleanup(decision.action, decision.review_id):
            raise HTTPException(409, "The report changed. Review the latest scan and try again.")
        return Response(status_code=204, headers={"Cache-Control": "private, no-store"})

    return router

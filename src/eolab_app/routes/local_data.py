"""Administrator operations for the optional local GeoTIFF mirror."""

from typing import Any

from fastapi import APIRouter, Depends, Response

from eolab_app.local_data.store import MirrorStore
from eolab_app.routes.admin_auth import create_administrator_dependency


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

    return router

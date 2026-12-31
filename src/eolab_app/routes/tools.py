"""Public discovery of the installed tools, independent of map contents."""

from typing import Literal

from fastapi import APIRouter
from pydantic import BaseModel

from eolab_app.tool_directory import Tool, ToolDirectory


class ToolList(BaseModel):
    """Commands and recipes installed for interactive use on this deployment."""

    tools: list[Tool]


def create_tools_router(directory: ToolDirectory) -> APIRouter:
    """Expose the application's trusted directory without invoking a tool.

    Args:
        directory: Installed tool metadata provider.

    Returns:
        A read-only router with no access to private workspaces or datasets.
    """
    router = APIRouter(tags=["Tools"])

    @router.get("/api/tools", response_model_exclude_none=True)
    async def list_tools(kind: Literal["browser", "model"] | None = None) -> ToolList:
        """List tool descriptions and guidance, optionally for one kind.

        Args:
            kind: Select map commands or installed recipes. Omit for both.

        Returns:
            Public metadata only. The current map can restrict availability further.
        """
        return ToolList(
            tools=await directory.list_tools(
                map_tool_ids=() if kind == "model" else None,
                model_ids=() if kind == "browser" else None,
            )
        )

    return router

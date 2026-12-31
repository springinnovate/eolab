"""List user-facing tools from workbench commands and installed model versions."""

from collections.abc import Awaitable, Callable, Collection
from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field


class RelatedGuidance(BaseModel):
    """Add advice only when the referenced recipe version is also available."""

    model_id: str
    version: str
    text: str


class Tool(BaseModel):
    """Describe a command or recipe without granting access or running it.

    Name and description identify the task. Inputs and outputs are display
    labels. Setup contains the public recipe fields needed for detailed help.
    Instruction tells visitors when they must explicitly start work in Tools.
    """

    model_config = ConfigDict(frozen=True, extra="forbid", str_strip_whitespace=True)

    kind: Literal["browser", "model"]
    id: str = Field(min_length=1, max_length=100)
    name: str = Field(min_length=1)
    description: str = Field(min_length=1)
    inputs: tuple[str, ...]
    outputs: tuple[str, ...]
    version: str | None = None
    guidance: str | None = None
    instruction: str | None = None
    related: RelatedGuidance | None = Field(default=None, exclude=True)
    setup: dict[str, Any] | None = None

    def describe(self) -> dict[str, Any]:
        """Return the tool's usage notes and setup with named fields for each input.

        Returns:
            Public details with exact recipe controls where present.
        """
        details = self.model_dump(
            mode="json", exclude_none=True, exclude={"name", "kind", "setup"}
        )
        return {"title": self.name, **details, **(self.setup or {})}


def _model_tool(model: dict[str, Any]) -> Tool:
    """Describe a recipe using its installed setup, without exporting execution steps.

    Args:
        model: One validated model returned by the installed recipe registry.

    Returns:
        A versioned tool with input and output names and their setup details.
    """
    inputs = model["inputs"]
    outputs = {
        name: {
            key: output[key]
            for key in ("label", "presentation", "role")
            if key in output
        }
        for name, output in model["outputs"].items()
    }
    return Tool(
        kind="model",
        id=model["id"],
        name=model["title"],
        version=model["version"],
        description=model["description"],
        guidance=model.get("guidance"),
        inputs=tuple(item["label"] for item in inputs.values()),
        outputs=tuple(value.get("label") or name for name, value in outputs.items()),
        setup={"inputs": inputs, "parameters": model["parameters"], "outputs": outputs},
    )


class ToolDirectory:
    """Offer the same installed tools to HTTP clients and in-process consumers."""

    def __init__(
        self,
        list_models: Callable[[], Awaitable[dict[str, Any]]],
        *,
        map_tools: tuple[Tool, ...],
    ) -> None:
        """Bind the installed recipe reader and trusted map command definitions.

        Args:
            list_models: Read the recipes and their version-specific guidance.
            map_tools: Commands shipped with the workbench, in display order.

        Raises:
            ValueError: A map command has a duplicate ID or is a recipe.
        """
        if len({tool.id for tool in map_tools}) != len(map_tools) or any(
            tool.kind != "browser" for tool in map_tools
        ):
            raise ValueError("Map tools must be browser commands with unique IDs.")
        self._map_tools = map_tools
        self._list_models = list_models

    async def list_tools(
        self,
        *,
        map_tool_ids: Collection[str] | None = None,
        model_ids: Collection[str] | None = None,
    ) -> list[Tool]:
        """List standalone commands and recipes allowed by both ID filters.

        Args:
            map_tool_ids: Enabled commands. None includes all, an empty list none.
            model_ids: Allowed recipes. None includes all, an empty list skips
                the recipe lookup entirely.

        Returns:
            Ordered available tools. Unknown IDs cannot introduce commands.
        """
        models = []
        if model_ids is None or model_ids:
            for model in (await self._list_models())["models"]:
                if model_ids is not None and model["id"] not in model_ids:
                    continue
                # These inputs are prepared by other setups with no standalone form.
                if any(
                    field["type"] in {"habitat_input_map", "temporal_stack_metrics"}
                    for field in model["inputs"].values()
                ):
                    continue
                models.append(_model_tool(model))
        versions = {(m.id, m.version) for m in models}
        tools = []
        for command in self._map_tools:
            if map_tool_ids is not None and command.id not in map_tool_ids:
                continue
            related = command.related
            if related and (related.model_id, related.version) in versions:
                command = command.model_copy(
                    update={
                        "guidance": f"{command.guidance or ''} {related.text}".strip()
                    }
                )
            tools.append(command)
        return [*tools, *models]

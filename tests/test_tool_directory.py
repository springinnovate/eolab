"""Exercise the tool directory through its public HTTP and recommendation boundaries."""

import asyncio
from pathlib import Path
from unittest.mock import AsyncMock

import httpx2
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from pydantic import ValidationError

from eolab_app.ask import AskAnswer, AskWorkspace
from eolab_app.ask_discovery import AskDiscovery, DescribeReference
from eolab_app.main import create_app
from eolab_app.map_tools import MAP_TOOLS
from eolab_app.processing.model_definitions import ModelRegistry
from eolab_app.routes.tools import create_tools_router
from eolab_app.tool_directory import Tool, ToolDirectory
from test_ask_discovery import UPLOAD_POLICY


def test_registered_tools_reach_discovery_without_provider_specific_rules() -> None:
    """Offer an unfamiliar command and recipe, then retire both citations."""
    workspace = AskWorkspace(
        catalog=False,
        map_tool_ids=["measure-distance", "invented"],
        model_ids=["site-clip"],
    )

    command = Tool(
        kind="browser",
        id="measure-distance",
        name="Measure distance",
        description="Measure a line in kilometres.",
        inputs=("Line",),
        outputs=("Distance",),
        guidance="Choose two points.",
        instruction="Choose Measure distance in Tools.",
    )
    example = ModelRegistry.load_installed().get("raster-clip", "1.1.0").to_document()
    example.update(
        id="site-clip",
        title="Clip a site",
        description="Cut out one area.",
        guidance="Use the site boundary.",
    )
    installed = ModelRegistry.from_documents([example])
    library = AsyncMock(
        return_value={"models": installed.list_models(include_guidance=True)}
    )
    directory = ToolDirectory(library, map_tools=(command,))
    app = FastAPI()
    app.include_router(create_tools_router(directory))
    with TestClient(app) as client:
        response = client.get("/api/tools")
        assert response.status_code == 200
        tools = response.json()["tools"]
        assert [item["name"] for item in tools] == ["Measure distance", "Clip a site"]
        assert tools[0]["inputs"] == ["Line"] and tools[0]["outputs"] == ["Distance"]
        assert tools[1]["inputs"] == ["Raster", "Analysis area"]
        assert all(
            "steps" not in item and "definitionSha256" not in item for item in tools
        )
        library.reset_mock()
        assert client.get("/api/tools?kind=browser").json()["tools"] == tools[:1]
        library.assert_not_awaited()

    async def exercise() -> None:
        """Match every reference to the description and guidance advertised by HTTP."""
        async with httpx2.AsyncClient() as client:
            discovery = AskDiscovery(
                workspace, client, "http://catalog", directory, UPLOAD_POLICY
            )
            inventory = await discovery.tool_inventory()
            assert len(inventory) == 2
            for key, tool in zip(inventory, tools, strict=True):
                assert "guidance" not in inventory[key]
                detail = await discovery.tool(DescribeReference(reference=key))
                assert detail["description"] == tool["description"]
                assert detail["guidance"] == tool["guidance"]
                assert detail["title"] == tool["name"]
            answer = AskAnswer(answer=" ".join(f"[[{key}]]" for key in inventory))
            assert [
                (ref.kind, ref.id, ref.version)
                for ref in discovery.cited_answer(answer).references
            ] == [
                ("browser", "measure-distance", None),
                ("model", "site-clip", "1.1.0"),
            ]
            workspace.map_tool_ids = []
            workspace.run_models = False
            assert await discovery.tool_inventory() == {}
            assert not discovery.cited_answer(answer).references
            for key in inventory:
                assert "error" in await discovery.tool(DescribeReference(reference=key))

    asyncio.run(exercise())


def test_installed_directory_and_processing_exports(
    configured_environment: None,
    version_file_path: Path,
) -> None:
    """Compare both HTTP contracts without a provider, database or active map.

    Args:
        configured_environment: Local application settings.
        version_file_path: Version metadata for app startup.
    """
    client = TestClient(create_app(version_file_path))
    response = client.get("/api/tools")
    assert response.status_code == 200
    tools = response.json()["tools"]
    models = client.get("/api/processing/models").json()["models"]
    assert all("guidance" not in model for model in models)
    recipes = {(t["id"], t["version"]): t for t in tools if t["kind"] == "model"}
    assert recipes.keys() == {
        (model["id"], model["version"])
        for model in models
        if model["id"] not in {"habitat-input-map", "temporal-raster-stack"}
    }
    assert client.get("/api/tools?kind=model").json()["tools"] == list(recipes.values())
    assert client.get("/api/tools?kind=unknown").status_code == 422
    assert all(item["name"] and item["description"] for item in tools)
    assert "sum(a)" in recipes["raster-summary", "1.1.0"]["guidance"]
    commands = {t["id"]: t for t in tools if t["kind"] == "browser"}
    assert commands.keys() == {command.id for command in MAP_TOOLS}
    assert (
        "including filtered-out features"
        in commands["vector-statistics"]["instruction"]
    )
    assert "Raster calculator" in commands["histogram-placement"]["guidance"]
    assert "related" not in commands["histogram-placement"]


def test_installed_guidance_is_separate_from_calculation_identity() -> None:
    """Changing the help for a recipe leaves the exported setup and checksum intact."""
    original = ModelRegistry.load_installed().get("raster-clip", "1.1.0")
    recipe = original.to_document()
    plain = ModelRegistry.from_documents([recipe])
    annotated = ModelRegistry.from_documents(
        [{**recipe, "guidance": "Choose your area."}]
    )
    assert annotated.list_models() == plain.list_models()
    assert annotated.get(original.id, original.version) == original
    assert (
        annotated.list_models(include_guidance=True)[0]["guidance"]
        == "Choose your area."
    )
    with pytest.raises(ValueError, match="guidance"):
        ModelRegistry.from_documents([{**recipe, "guidance": " "}])


@pytest.mark.parametrize(
    "fields",
    [
        {"heat_map": True},
        {"map_tool_ids": [{"id": "point", "guidance": "Run a calculation."}]},
        {"map_tool_ids": [""]},
        {"map_tool_ids": ["x" * 101]},
        {"map_tool_ids": ["point"] * 201},
    ],
)
def test_workspace_accepts_only_bounded_ids(fields: dict[str, object]) -> None:
    """Reject legacy flags, client-provided definitions and oversized commands.

    Args:
        fields: Invalid workspace fields supplied by a client.
    """
    with pytest.raises(ValidationError):
        AskWorkspace.model_validate(fields)


def test_commands_need_unique_ids_and_descriptions() -> None:
    """Catch ambiguous or undocumented commands when registering them."""
    command = MAP_TOOLS[0]
    with pytest.raises(ValueError, match="unique"):
        ToolDirectory(AsyncMock(), map_tools=(command, command))
    with pytest.raises(ValidationError):
        Tool.model_validate({**command.model_dump(), "description": " "})

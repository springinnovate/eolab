"""Describe public Catalog records and installed tools for one Ask EOLabs turn."""

from collections.abc import Awaitable, Callable
import re
from typing import Annotated, Any, Literal
from urllib.parse import parse_qs, urlsplit

import httpx2
from pydantic import BaseModel, ConfigDict, Field

from eolab_app.ask import AskAnswer, AskFunction, AskReference, AskWorkspace
from eolab_app.catalog.public_metadata import public_catalog_result
from eolab_app.catalog.folder_access import PUBLIC_ACCESS_KEY
from eolab_app.catalog.stac_api import read_access_item

COLLECTIONS = {
    "raster": "eolab-mounted-geotiffs",
    "vector": "eolab-mounted-vectors",
    "temporal": "eolab-temporal-datasets",
    "nonspatial": "eolab-described-nonspatial",
}
SEARCH_FIELDS = (
    "title",
    "description",
    "eolab_metadata_text",
    "eolab_datetime_text",
    "eolab_end_datetime_text",
)
CATALOG_PAGE_SIZE = 8
_CITATION = re.compile(r"\[\[([A-Za-z0-9_-]+)\]\]")
_CITATION_PREFIX = re.compile(r"\[(?:\[[A-Za-z0-9_-]*\]?)?\Z")


class LookupArguments(BaseModel):
    """Accept only documented lookup parameters."""

    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)


class SearchDatasets(LookupArguments):
    """Search for words within Catalog metadata, optionally limiting the dataset type."""

    query: Annotated[str, Field(max_length=180)] = ""
    kind: Literal["any", "raster", "vector", "temporal", "nonspatial"] = "any"
    cursor: Annotated[str, Field(max_length=32)] | None = None


class DescribeReference(LookupArguments):
    """Select a reference returned by a discovery function in this turn."""

    reference: Annotated[str, Field(min_length=1, max_length=32)]


def _selected_fields(value: dict[str, Any], names: tuple[str, ...]) -> dict[str, Any]:
    """Return documented public fields that are actually present in the record."""
    return {key: value[key] for key in names if value.get(key) is not None}


def dataset_details(item: dict[str, Any]) -> dict[str, Any]:
    """Extract measurement metadata, coverage, permissions and field meanings from a public STAC item."""
    props = item["properties"]
    curated = props.get("eolab:metadata") or {}
    formats = props.get("eolab:field_formats") or {}
    columns = props.get("table:columns") or []
    bands = [
        _selected_fields(
            band, ("name", "description", "unit", "scale", "offset", "data_type")
        )
        for asset in (item.get("assets") or {}).values()
        for band in asset.get("raster:bands", [])
    ]
    variables = props.get("cube:variables") or {}
    return {
        "description": (curated.get("description") or props.get("description") or "")[
            :2000
        ]
        or None,
        "coverage_bbox": item.get("bbox"),
        "catalog_dates": _selected_fields(
            props, ("datetime", "start_datetime", "end_datetime")
        ),
        "keywords": (curated.get("keywords") or props.get("keywords") or [])[:30],
        "access": props.get(PUBLIC_ACCESS_KEY),
        "bands": bands[:24],
        "variables": {
            name: _selected_fields(
                variable, ("unit", "description", "eolab:time_support")
            )
            for name, variable in list(variables.items())[:24]
        },
        "fields": [
            {
                **_selected_fields(column, ("name", "type", "description")),
                **_selected_fields(
                    formats.get(column["name"], {}), ("displayName", "unit")
                ),
            }
            for column in columns[:80]
        ],
        "field_count": len(columns),
    }


class AskDiscovery:
    """Offer read-only lookups and bind cited references to records found in this turn."""

    def __init__(
        self,
        workspace: AskWorkspace,
        client: httpx2.AsyncClient,
        catalog_url: str,
        list_models: Callable[[], Awaitable[dict[str, Any]]],
    ) -> None:
        """Use the current map's choices, the configured STAC service and installed recipe reader."""
        self.workspace = workspace
        self.client = client
        self.url = catalog_url.rstrip("/")
        self.list_models = list_models
        self.references: dict[str, AskReference] = {}
        self.tool_details: dict[str, dict[str, Any]] = {}
        self.pages: dict[str, dict[str, Any]] = {}
        self._citation_prefix = ""

    def functions(self) -> tuple[AskFunction, ...]:
        """List read operations available to the model for this map."""
        tools = (
            AskFunction(
                "list_tools",
                "List available browser tools and installed Processing recipes.",
                LookupArguments,
                self.tools,
            ),
            AskFunction(
                "describe_tool",
                "Read accepted inputs, settings, and outputs for a tool reference.",
                DescribeReference,
                self.tool,
            ),
        )
        if self.workspace.catalog:
            tools += (
                AskFunction(
                    "search_catalog",
                    "Find real Catalog datasets by words and type. Try alternate terms. Follow a returned cursor for more results.",
                    SearchDatasets,
                    self.search,
                ),
                AskFunction(
                    "describe_dataset",
                    "Read a dataset's documented meaning, units, dates, coverage, fields and access.",
                    DescribeReference,
                    self.dataset,
                ),
            )
        return tools

    def _reference(self, ref: AskReference) -> str:
        """Reuse a citation for the same verified source within this question."""
        for key, existing in self.references.items():
            if ref == existing:
                return key
        key = ("D" if ref.kind == "dataset" else "T") + str(len(self.references) + 1)
        self.references[key] = ref
        return key

    async def search(self, args: SearchDatasets) -> dict[str, Any]:
        """Read a bounded page of actual matches and return an opaque continuation when available."""
        if args.cursor:
            body = self.pages.get(args.cursor)
            if body is None:
                return {"error": "Use a continuation from this turn."}
        else:
            body = {"limit": CATALOG_PAGE_SIZE}
            if args.kind != "any":
                body["collections"] = [COLLECTIONS[args.kind]]
            clauses = []
            for word in args.query.split()[:10]:
                literal = (
                    word.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
                )
                pattern = {"op": "casei", "args": ["%" + literal + "%"]}
                clauses.append(
                    {
                        "op": "or",
                        "args": [
                            {
                                "op": "like",
                                "args": [
                                    {"op": "casei", "args": [{"property": name}]},
                                    pattern,
                                ],
                            }
                            for name in SEARCH_FIELDS
                        ],
                    }
                )
            if clauses:
                body.update(
                    {
                        "filter-lang": "cql2-json",
                        "filter": (
                            clauses[0]
                            if len(clauses) == 1
                            else {"op": "and", "args": clauses}
                        ),
                    }
                )
        response = await self.client.post(self.url + "/search", json=body)
        response.raise_for_status()
        page = response.json()
        matches = []
        for raw in page["features"][:CATALOG_PAGE_SIZE]:
            item = await public_catalog_result(raw)
            props = item["properties"]
            title = (
                (props.get("eolab:metadata") or {}).get("title")
                or props.get("title")
                or item["id"]
            )
            ref = AskReference(
                kind="dataset",
                id=item["id"],
                collection=item["collection"],
                title=title,
            )
            matches.append(
                {
                    "reference": self._reference(ref),
                    **ref.model_dump(exclude_none=True),
                    "description": dataset_details(item)["description"],
                    "access": props.get(PUBLIC_ACCESS_KEY),
                }
            )
        cursor = None
        for link in page.get("links", []):
            if link.get("rel") == "next":
                token = (link.get("body") or {}).get("token") or parse_qs(
                    urlsplit(link.get("href", "")).query
                ).get("token", [None])[0]
                if token:
                    cursor = "page-" + str(len(self.pages) + 1)
                    self.pages[cursor] = {**body, "token": token}
                break
        return {"matches": matches, "next_cursor": cursor}

    async def dataset(self, args: DescribeReference) -> dict[str, Any]:
        """Re-read a previously found item and expose its current public measurement details."""
        ref = self.references.get(args.reference)
        if ref is None or ref.kind != "dataset":
            return {"error": "Choose a dataset reference from a catalog search."}
        item = await read_access_item(self.client, self.url, ref.collection, ref.id)
        if item is None:
            del self.references[args.reference]
            return {"error": "This dataset is no longer available."}
        return {
            "reference": args.reference,
            **ref.model_dump(exclude_none=True),
            **dataset_details(await public_catalog_result(item)),
        }

    async def tools(self, _: LookupArguments) -> dict[str, Any]:
        """List tools this map offers, using the deployment's live recipe inventory."""
        results = []
        for enabled, tool_id, title, description in (
            (
                self.workspace.histogram,
                "histogram-placement",
                "Raster histogram",
                "Plot the distribution of values in a sampling box or selected polygons.",
            ),
            (
                self.workspace.inspect_point,
                "point",
                "Inspect point",
                "Pick a map location to read available pixel values or feature attributes.",
            ),
        ):
            if enabled:
                key = self._reference(
                    AskReference(kind="browser", id=tool_id, title=title)
                )
                self.tool_details[key] = {"title": title, "description": description}
                results.append({"reference": key, **self.tool_details[key]})
        if self.workspace.run_models:
            for model in (await self.list_models())["models"]:
                if (
                    self.workspace.model_ids is not None
                    and model["id"] not in self.workspace.model_ids
                ):
                    continue
                ref = AskReference(
                    kind="model",
                    id=model["id"],
                    version=model["version"],
                    title=model["title"],
                )
                key = self._reference(ref)
                self.tool_details[key] = {
                    **_selected_fields(
                        model,
                        (
                            "id",
                            "version",
                            "title",
                            "description",
                            "inputs",
                            "parameters",
                        ),
                    ),
                    "outputs": {
                        name: _selected_fields(out, ("label", "presentation", "role"))
                        for name, out in model["outputs"].items()
                    },
                }
                results.append(
                    {
                        "reference": key,
                        **ref.model_dump(exclude_none=True),
                        "description": model["description"],
                    }
                )
        return {"tools": results}

    async def tool(self, args: DescribeReference) -> dict[str, Any]:
        """Read the public setup for a tool listed for this map."""
        return self.tool_details.get(
            args.reference, {"error": "Choose an available reference from list_tools."}
        )

    def preview_text(self, delta: str | None) -> str:
        """Withhold citation codes until the final answer has verified references.

        Args:
            delta: Provisional text or None when a lookup replaces the preview.

        Returns:
            New display text. A partial citation stays pending across chunks.
        """
        if delta is None:
            self._citation_prefix = ""
            return ""
        text = self._citation_prefix + delta
        suffix = _CITATION_PREFIX.search(text)
        self._citation_prefix = suffix[0] if suffix else ""
        return _CITATION.sub("", text[: suffix.start()] if suffix else text)

    def cited_answer(self, answer: AskAnswer) -> AskAnswer:
        """Convert citations into text and navigable references verified during this turn."""
        cited: dict[str, AskReference] = {}

        def replace(match: re.Match[str]) -> str:
            """Replace a citation marker with its verified display number."""
            key = match[1]
            if key not in self.references:
                return "(unverified reference)"
            cited[key] = self.references[key]
            return f"[{list(cited).index(key)+1}]"

        text = _CITATION.sub(replace, answer.answer)
        return AskAnswer(answer=text, references=list(cited.values()))

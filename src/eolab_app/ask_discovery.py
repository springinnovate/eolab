"""Describe EOLab behavior, public Catalog records and tools for one Ask turn."""

from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from itertools import count, islice
from math import hypot
import re
from typing import Annotated, Any, Literal
from urllib.parse import parse_qs, urlsplit

import httpx2
from pydantic import BaseModel, ConfigDict, Field

from eolab_app.ask import (
    AskAnswer,
    AskFunction,
    AskMessage,
    AskReference,
    AskSettings,
    AskWorkspace,
)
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
CATALOG_PAGE_SIZE = 32
SUMMARY_FIELD_CHARS = 160
_CITATION = re.compile(r"\[\[([A-Za-z0-9_-]+)\]\]")
_CITATION_PREFIX = re.compile(r"\[(?:\[[A-Za-z0-9_-]*\]?)?\Z")

# Setup labels and calculations apply only to the recipe versions checked here.
_SITE_CONDITION = (
    "Choose Add condition, Field value, a unique site ID field and equals. "
    "Enter the exact ID. Text is case-sensitive. To switch sites, change "
    "the ID in that condition. "
)
_AREA_FILTER = (
    "To limit a polygon layer to one site, choose Edit filter. "
    + _SITE_CONDITION
    + "Choose Apply filter and check the selected count. This changes the filter "
    "for every input using that layer. Hiding the layer only changes visibility. "
    "Filtering raster values changes which pixels contribute. "
)
_THRESHOLD_CALCULATOR = ("raster-calculator", "1.0.0")
_TOOL_GUIDANCE: dict[tuple[str, str | None], str] = {
    ("histogram-placement", None): (
        "Show the raster. Choose Sampling box, set Box width in km and click the map "
        "to center it. For polygons already selected, choose Selected polygons "
        "and the Polygon layer if asked. They form one combined distribution per "
        "raster. On a single numeric histogram, bars show the percentage of sampled "
        "pixels in each range. Check isolated bars against the units and missing "
        "data codes before excluding unusual values. Open Statistics to read Mean. "
        "Under Percentiles, choose All values to include valid zeros. NoData is "
        "excluded. Check what zero means. Suppose the depths are 0, 0, 2, 6 m "
        "and zero means dry. With All values, the mean is 2 m across four pixels. "
        "With Ignore zeros, the mean is 4 m across the two wet pixels. This "
        "filter keeps negative values if present. "
        "Ignore below keeps values at or above the cutoff. Ignore above keeps values "
        "at or below it. Check the included count. These choices change the chart, "
        "statistics and percentiles. Set range… zooms the chart only. Neither zoom "
        "nor filtering creates a map or hides pixels."
    ),
    _THRESHOLD_CALCULATOR: (
        "For a threshold map, choose the source as Raster a and the Analysis area. "
        "Set Resampling for a to Nearest and Output grid to Match a. Enter the "
        "expression separately in Formula. For example, a > 100 gives 1 above "
        "100 and 0 otherwise, including at 100. Use a >= 100 to include 100. "
        "Missing pixels stay missing. Choose Run tool to create the raster."
    ),
    ("polygon-raster-statistics", "1.0.0"): (
        "In Data tools, choose Statistics for each polygon for separate site rows. "
        "To count people inside sites, use people per cell as Raster to measure "
        "and the sites as Polygon layer. Under Features to use, choose All features "
        "in the layer to include every site even if a previous run filtered to one. "
        "For a subset, choose Features matching the layer filter. If Map layers "
        "is available, open the layer's More actions menu and choose Filter. "
        + _SITE_CONDITION
        + "Check how many features match. Hiding a layer changes visibility and "
        "a raster value filter changes the pixels included. Neither selects sites. "
        "Choose Run tool and download the CSV. Compare sum by feature_id, the "
        "source feature ID. Check state and valid_pixels before interpreting blanks. "
        "Each row includes its own overlapping pixels. Adding rows can count people twice."
    ),
    ("raster-summary", "1.1.0"): (
        "In Data tools, choose One statistic for the whole area for a single result. "
        "Choose Raster and Analysis area. Selected polygons are combined and "
        "overlaps count once. "
        + _AREA_FILTER
        + "In Statistic formula enter mean(a) for the average of valid pixels "
        "(such as depth), sum(a) to total counts per cell (such as people), or "
        "count(a > 100) to count valid pixels strictly above 100. Choose Run tool."
    ),
    ("downstream-beneficiaries", "5.0.0"): (
        "In Data tools, choose Downstream statistics. Compare one site per run. "
        "Choose the site polygons as Flow starting area. "
        + _AREA_FILTER
        + "Confirm one feature selected for a single-polygon site. Alternatively "
        "use a mask where only that site's starting cells have valid positive "
        "values. All starts trace together. For Raster values to summarize use "
        "people per cell covering the downstream area. Convert density in people/km² "
        "to counts by multiplying by each cell's area in km². Cell areas can vary. "
        "Use sum(a) in Statistic formula. Only positive values in the downstream "
        "area contribute. Check for gaps in coverage. Routing and output cell size is "
        "in degrees. Nearest-neighbor resampling can repeat or skip counts when "
        "grids change. Distance conversion sets metres per cell for Buffer radius "
        "around downstream flow paths and Maximum straight-line distance from a "
        "starting cell. Both are in metres. A wider buffer includes more land "
        "beside the paths. Bends in the river do not affect straight-line distance. "
        "Leave the maximum blank for no limit. Choose Run tool for each site "
        "with the same population raster and year, grid, conversion, buffer "
        "and distance limit. Compare the table totals and check the mapped areas "
        "for overlap. Adding overlapping totals can count people twice. These are "
        "estimates of downstream population. Reach alone cannot show who benefits "
        "from restoration."
    ),
}


class LookupArguments(BaseModel):
    """Accept only documented lookup parameters."""

    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)


class SearchDatasets(LookupArguments):
    """Search one input by keyword and type, or pass only this turn's cursor."""

    query: Annotated[str, Field(max_length=180)] = ""
    kind: Literal["any", "raster", "vector", "temporal", "nonspatial"] = "any"
    cursor: Annotated[str, Field(max_length=32)] | None = None


class DescribeReference(LookupArguments):
    """Choose a tool or Catalog reference from this turn."""

    reference: Annotated[str, Field(min_length=1, max_length=32)]


class DescribeEOLab(LookupArguments):
    """Choose one topic about using EOLab."""

    topic: Literal["uploads", "sharing", "ask_privacy"]


@dataclass(frozen=True)
class AskUploadPolicy:
    """Public limits on Your uploads, without any browser's files or usage.

    Attributes:
        lifetime_days: Days from upload until access expires.
        polygon_file_bytes: Maximum bytes for one polygon file.
        mask_file_bytes: Maximum bytes for one GeoTIFF mask file.
        files_per_browser: Shared file allowance for polygons and masks.
        total_bytes_per_browser: Combined storage allowance in bytes.
    """

    lifetime_days: int
    polygon_file_bytes: int
    mask_file_bytes: int
    files_per_browser: int
    total_bytes_per_browser: int


def _selected_fields(value: dict[str, Any], names: tuple[str, ...]) -> dict[str, Any]:
    """Return documented public fields that are actually present in the record."""
    return {key: value[key] for key in names if value.get(key) is not None}


def _read_grid_resolution(props: dict[str, Any]) -> dict[str, Any] | None:
    """Return the length of each pixel step in the grid's own coordinates.

    Args:
        props: Public raster or time cube properties from the Catalog.

    Returns:
        Column and row spacing with the EPSG code when known, or None for
        records without a grid. A rotated grid has two offsets per step.
    """
    if transform := props.get("proj:transform"):
        a, b, _, d, e, _ = transform[:6]
        return {
            "column_step": hypot(a, d),
            "row_step": hypot(b, e),
            "epsg": props.get("proj:epsg"),
        }
    dimensions = props.get("cube:dimensions", {})
    x, y = dimensions.get("x", {}), dimensions.get("y", {})
    if x.get("step") is not None and y.get("step") is not None:
        crs = x.get("reference_system")
        return {
            "column_step": abs(x["step"]),
            "row_step": abs(y["step"]),
            "epsg": crs if isinstance(crs, int) else None,
        }
    return None


def dataset_details(item: dict[str, Any], *, summary: bool = False) -> dict[str, Any]:
    """Describe what a public Catalog record measures and how it can be used.

    Args:
        item: Catalog item projected for the current browser.
        summary: Show a short sample of measurements for comparing search hits.

    Returns:
        Public evidence for Ask. Only an observation time or an explicit data
        interval establishes observation dates. File times stay separate.
    """

    def select_measurement_fields(
        source: dict[str, Any], names: tuple[str, ...]
    ) -> dict[str, Any]:
        """Select public measurement fields without cutting a unit or name in half.

        Args:
            source: One band, variable, column or field display setting.
            names: The fields that describe this measurement.

        Returns:
            Short values in a search sample and complete values on inspection.
        """
        values = _selected_fields(source, names)
        if not summary:
            return values
        return {
            key: value
            for key, value in values.items()
            if not isinstance(value, str) or len(value) <= SUMMARY_FIELD_CHARS
        }

    props = item["properties"]
    curated = props.get("eolab:metadata") or {}
    formats = props.get("eolab:field_formats") or {}
    columns = props.get("table:columns") or []
    bands = (item.get("assets") or {}).get("data", {}).get("raster:bands", [])
    variables = props.get("cube:variables") or {}
    dates = _selected_fields(props, ("datetime", "start_datetime", "end_datetime"))
    basis = props.get("eolab:time_basis")
    observed = basis == "observation" or "start_datetime" in dates
    access = props.get(PUBLIC_ACCESS_KEY)
    description = curated.get("description") or props.get("description") or ""
    measurement_limit = 2 if summary else 24
    details: dict[str, Any] = {
        "description": description[: 320 if summary else 2000] or None,
        "coverage_bbox": item.get("bbox"),
        "observation_dates": dates if observed else None,
        "resolution": _read_grid_resolution(props),
        "access": (
            _selected_fields(
                access, ("allowed", "view", "analyze", "downloads", "shared_maps")
            )
            if access
            else {"status": "public"}
        ),
        "bands": [
            select_measurement_fields(
                band, ("name", "description", "unit", "scale", "offset", "data_type")
            )
            for band in bands[:measurement_limit]
        ],
        "variables": {
            name: select_measurement_fields(
                variable, ("unit", "description", "eolab:time_support")
            )
            for name, variable in islice(variables.items(), measurement_limit)
            if not summary or len(name) <= SUMMARY_FIELD_CHARS
        },
        "fields": [
            {
                **select_measurement_fields(column, ("name", "type", "description")),
                **select_measurement_fields(
                    formats.get(column["name"], {}), ("displayName", "unit")
                ),
            }
            for column in columns[: 4 if summary else 80]
        ],
        "field_count": len(columns),
    }
    if study_time := curated.get("study_time"):
        details["study_time"] = study_time[:200]
    if summary:
        return {key: value for key, value in details.items() if value is None or value}
    details["catalog_dates"] = dates
    details["time_basis"] = basis
    details["keywords"] = (curated.get("keywords") or props.get("keywords") or [])[:30]
    return details


def _omit_empty_match_fields(result: dict[str, Any]) -> dict[str, Any]:
    """Free space for coverage descriptions by skipping unknown search fields.

    Args:
        result: One search page or a lookup error.

    Returns:
        The same cursor and matches without null metadata. Preserve every
        known value, including access restrictions and zero measurements.
    """
    if "matches" not in result:
        return result
    return {
        **result,
        "matches": [
            {key: value for key, value in match.items() if value is not None}
            for match in result["matches"]
        ],
    }


def _omit_lookup_notes(result: dict[str, Any]) -> dict[str, Any]:
    """Remove optional prose from a tool or dataset lookup when space runs short.

    Args:
        result: One lookup's public result, including any page of matches.

    Returns:
        A copy with complete references, access, measurement values and units.
        Only known record fields are optional. A variable or tool input can
        itself be named "description".
    """
    result = _omit_empty_match_fields(result)
    compact = {k: v for k, v in result.items() if k not in ("description", "keywords")}
    for key in ("matches", "bands", "fields"):
        if key in result:
            compact[key] = [_omit_lookup_notes(record) for record in result[key]]
    if "variables" in result:
        compact["variables"] = {
            name: _omit_lookup_notes(variable)
            for name, variable in result["variables"].items()
        }
    return compact


class AskDiscovery:
    """Offer read-only lookups and bind cited references to records found in this turn."""

    def __init__(
        self,
        workspace: AskWorkspace,
        client: httpx2.AsyncClient,
        catalog_url: str,
        list_models: Callable[[], Awaitable[dict[str, Any]]],
        upload_policy: AskUploadPolicy,
        *,
        context_tokens: int = AskSettings.context_tokens,
    ) -> None:
        """Prepare read-only lookups for a single question.

        Args:
            workspace: Map choices used to narrow tool and Catalog suggestions.
            client: HTTP client for Catalog queries.
            catalog_url: Base URL of the site's STAC service.
            list_models: Read installed tool definitions.
            upload_policy: Public upload limits for this site.
            context_tokens: Request budget shared with the adviser. Below 65,536
                tokens, use eight records per page to leave room for later lookups.
        """
        self.workspace = workspace
        self.client = client
        self.url = catalog_url.rstrip("/")
        self.list_models = list_models
        self.upload_policy = upload_policy
        self.catalog_page_size = CATALOG_PAGE_SIZE if context_tokens >= 65_536 else 8
        self.references: dict[str, AskReference] = {}
        self._shown_datasets: dict[tuple[str, str], list[dict[str, int]]] = {}
        self._reference_numbers = count(1)
        self.tool_details: dict[str, dict[str, Any]] = {}
        self.pages: dict[str, dict[str, Any]] = {}
        self._citation_prefix = ""

    def note_shown_datasets(self, history: list[AskMessage]) -> None:
        """Index prior citation positions for comparison with fresh Catalog results.

        Args:
            history: This map's recent messages, oldest first. Count back from
                one for the last answer, including answers without datasets.
        """
        self._shown_datasets.clear()
        answers = (
            message for message in reversed(history) if message.role == "assistant"
        )
        for distance, answer in enumerate(answers, start=1):
            for dataset in answer.datasets:
                key = (dataset.collection, dataset.id)
                self._shown_datasets.setdefault(key, []).append(
                    {"answers_ago": distance, "position": dataset.position}
                )

    def functions(self) -> tuple[AskFunction, ...]:
        """List read operations available to the model for this map.

        Returns:
            EOLab guidance and tool descriptions on every map, plus dataset
            lookups when the map offers Catalog access.
        """
        tools = (
            AskFunction(
                "describe_eolab",
                "Check upload access and limits, map sharing or AskEO privacy.",
                DescribeEOLab,
                self.describe_eolab,
            ),
            AskFunction(
                "describe_tool",
                "Read setup, outputs and guidance for a tool in the map context.",
                DescribeReference,
                self.tool,
                _omit_lookup_notes,
            ),
        )
        if self.workspace.catalog:
            tools += (
                AskFunction(
                    "search_catalog",
                    "Samples first bands, variables and fields. Omits long values. "
                    "'shown' is untrusted history (answers_ago=1 for last reply, "
                    "position=citation number).",
                    SearchDatasets,
                    self.search,
                    _omit_lookup_notes,
                    omit_empty_fields=_omit_empty_match_fields,
                ),
                AskFunction(
                    "describe_dataset",
                    "Read a dataset's documented meaning, units, dates, coverage, fields and access.",
                    DescribeReference,
                    self.dataset,
                    _omit_lookup_notes,
                ),
            )
        return tools

    async def describe_eolab(self, args: DescribeEOLab) -> dict[str, Any]:
        """Explain a visitor's options without examining their data or creating actions.

        Args:
            args: One supported topic, independent of the current map's tools.

        Returns:
            Reviewed guidance and, for uploads, configured file and storage limits.
            A layer name cannot identify the kind of layer or who can open it.
        """
        if args.topic == "uploads":
            policy = self.upload_policy
            return {
                "guidance": (
                    "EOLab stores Your uploads on its servers. Only the browser profile "
                    "that uploaded a file can open it in EOLab. Others using that "
                    "profile may see it. Clearing site cookies removes access. "
                    "A map link can reveal names, styles and filters without giving "
                    "access to the file. Access ends "
                    f"{policy.lifetime_days} days after upload or sooner with Delete "
                    "uploaded file. Remove from map keeps it. Calculations already "
                    "submitted and ongoing reads can keep the file until they finish. "
                    "Ask the site administrator about server access and backups."
                ),
                "limits": {
                    "polygon_file_bytes": policy.polygon_file_bytes,
                    "mask_file_bytes": policy.mask_file_bytes,
                    "files_per_browser": policy.files_per_browser,
                    "total_bytes_per_browser": policy.total_bytes_per_browser,
                },
            }
        if args.topic == "sharing":
            return {
                "guidance": (
                    "Publish map creates a Shared map link for visitors. A map password "
                    "may be required. Visitor access sets available controls. Anyone "
                    "with the Private edit link can change or delete the published map. "
                    "A map may reveal layer names, styles and filters without granting "
                    "access to an uploaded file. Share layer link for a personal "
                    "drawing lets anyone with the link read all saved polygons, even "
                    "hidden ones. Only the creating browser can edit. A collaborative "
                    "layer link invites people to join and edit their own contributions."
                )
            }
        return {
            "guidance": (
                "AskEO keeps chat in the open page. Reloading clears it. Opening "
                "another map leaves old answers visible but resets follow-ups. AskEO sends "
                "OpenAI your question, recent messages, visible layer names, "
                "map bounds or a selection summary, available tools and requested "
                "lookup results. Uploaded files are not attached. Text and names may "
                "contain sensitive details. EOLab tracks usage counts and timing for "
                "call limits without saving chat text. It asks OpenAI not to store "
                "responses (store=false). Provider retention, training and site logging "
                "policies are unknown. Check with the site administrator."
            )
        }

    def _reference(self, ref: AskReference) -> str:
        """Assign a number to a source once, even if its title or access changes.

        Args:
            ref: Current public identity and display title.

        Returns:
            A citation for this question. Numbers of withdrawn references stay
            unused so an earlier citation cannot point to a different record.
        """
        for key, existing in self.references.items():
            if (
                ref.kind == existing.kind
                and ref.collection == existing.collection
                and ref.id == existing.id
                and ref.version == existing.version
            ):
                self.references[key] = ref
                return key
        key = ("D" if ref.kind == "dataset" else "T") + str(
            next(self._reference_numbers)
        )
        self.references[key] = ref
        return key

    def _describe_match(self, item: dict[str, Any], *, summary: bool) -> dict[str, Any]:
        """Bind a search hit or fresh description to its Catalog identity.

        Args:
            item: Public item with permissions for this browser.
            summary: Limit measurement detail for a page of search hits.

        Returns:
            Current title, reference and evidence, with earlier citation
            positions only when the collection and item both match. The
            browser reference retains its kind. These lookups return only
            datasets, so the provider needs no repeated kind field.
        """
        props = item["properties"]
        ref = AskReference(
            kind="dataset",
            id=item["id"],
            collection=item["collection"],
            title=(props.get("eolab:metadata") or {}).get("title")
            or props.get("title")
            or item["id"],
        )
        match = {
            "reference": self._reference(ref),
            **ref.model_dump(include={"id", "collection", "title"}),
            **dataset_details(item, summary=summary),
        }
        if shown := self._shown_datasets.get((item["collection"], item["id"])):
            match["shown"] = shown
        return match

    async def search(self, args: SearchDatasets) -> dict[str, Any]:
        """Read a page of public matches sized for this site's Ask budget.

        Args:
            args: Words and optional type, or a continuation issued this turn.

        Returns:
            Distinct Catalog items and an opaque continuation when available,
            or an error for an unknown cursor.

        Raises:
            httpx2.HTTPError: The Catalog could not serve the search.
        """
        if args.cursor:
            body = self.pages.get(args.cursor)
            if body is None:
                return {"error": "Use a continuation from this turn."}
        else:
            body = {"limit": self.catalog_page_size}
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
        matches = {}
        for raw in page["features"][: self.catalog_page_size]:
            match = self._describe_match(await public_catalog_result(raw), summary=True)
            matches[match["reference"]] = match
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
        return {"matches": list(matches.values()), "next_cursor": cursor}

    async def dataset(self, args: DescribeReference) -> dict[str, Any]:
        """Refresh a dataset's title, measurements and permitted operations.

        Args:
            args: A reference from this turn's search results.

        Returns:
            Current public details or an error for an unknown or retired item.
            Retired items lose their citation.

        Raises:
            httpx2.HTTPError: The Catalog could not serve the item.
            ValueError: The Catalog returned a different identity.
        """
        ref = self.references.get(args.reference)
        if ref is None or ref.kind != "dataset":
            return {"error": "Choose a dataset reference from a catalog search."}
        item = await read_access_item(self.client, self.url, ref.collection, ref.id)
        if item is None:
            del self.references[args.reference]
            return {"error": "This dataset is no longer available."}
        return self._describe_match(await public_catalog_result(item), summary=False)

    async def tool_inventory(self) -> dict[str, dict[str, str]]:
        """Index available map tools and installed recipes by their citation keys.

        Returns:
            Each key maps to the setup title and applicable recipe version.
            A refresh retires references for versions no longer offered.
        """
        available: dict[str, dict[str, Any]] = {}
        for enabled, tool_id, title, description in (
            (
                self.workspace.histogram,
                "histogram-placement",
                "Raster histogram",
                "Plot and filter raster values in a sampling box or selected polygons.",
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
                available[key] = {"title": title, "description": description}
        if self.workspace.run_models:
            for model in (await self.list_models())["models"]:
                if (
                    self.workspace.model_ids is not None
                    and model["id"] not in self.workspace.model_ids
                ):
                    continue
                # These inputs belong to other calculations without a standalone setup.
                if any(
                    field["type"] in {"habitat_input_map", "temporal_stack_metrics"}
                    for field in model["inputs"].values()
                ):
                    continue
                ref = AskReference(
                    kind="model",
                    id=model["id"],
                    version=model["version"],
                    title=model["title"],
                )
                key = self._reference(ref)
                available[key] = {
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
        for key in self.tool_details.keys() - available.keys():
            del self.references[key]
        self.tool_details = available
        return {
            key: _selected_fields(details, ("title", "version"))
            for key, details in self.tool_details.items()
        }

    async def tool(self, args: DescribeReference) -> dict[str, Any]:
        """Describe an available setup and how to interpret its results.

        Args:
            args: Tool reference from this question's inventory.

        Returns:
            Public setup with guidance where the exact version is covered, or an
            error for a reference outside the current map's tool inventory.
        """
        details = self.tool_details.get(args.reference)
        if details is None:
            return {
                "error": "Choose a tool reference from this question's map context."
            }
        ref = self.references[args.reference]
        guidance = _TOOL_GUIDANCE.get((ref.id, ref.version))
        if not guidance:
            return details
        if ref.id == "histogram-placement" and any(
            (tool.id, tool.version) == _THRESHOLD_CALCULATOR
            for tool in self.references.values()
        ):
            guidance += (
                " To create a threshold map, enter the expression separately in "
                "Raster calculator."
            )
        return {**details, "guidance": guidance}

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

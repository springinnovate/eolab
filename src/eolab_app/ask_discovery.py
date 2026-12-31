"""Describe EOLab behavior, public Catalog records and tools for one Ask turn."""

import asyncio
from collections import Counter
from collections.abc import AsyncIterator, Awaitable, Callable
from dataclasses import dataclass
from functools import partial
from itertools import count, islice
from math import hypot
import re
from typing import Annotated, Any, Literal
from urllib.parse import parse_qs, urlsplit

import httpx2
from pydantic import BaseModel, ConfigDict, Field, ValidationError

from eolab_app.ask import (
    AskAnswer,
    AskError,
    AskFunction,
    AskMessage,
    AskReference,
    AskSettings,
    AskWorkspace,
    CatalogBounds,
    CatalogFilters,
    CatalogSearch,
    InventoryGroup,
    LookupFits,
    recent_searches,
)
from eolab_app.ask_semantic import CatalogConceptIndex
from eolab_app.catalog.public_metadata import (
    copy_public_catalog_metadata,
    public_catalog_result,
)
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
        "Show the rasters you need. For a new sample, choose Sampling box, set "
        "Box width in km and click the map to center it. For polygons already "
        "selected, choose Selected polygons and the Polygon layer if asked. "
        "They form one combined distribution per raster. "
        "In 1D, with at least two rasters in the sample, choose Compare side by side. "
        "This keeps the same sampling box or polygons. Choose a raster for X · Left "
        "and another for Y · Right. Each chart uses its own valid pixels. "
        "Choose Back to histogram to return. For paired values at the same locations, "
        "choose 2D if available. In 2D, Compare side by side shows each axis’s "
        "distribution for those pairs only. "
        "On a numeric 1D histogram, bars show the percentage of sampled "
        "pixels in each range. Check isolated bars against the units and missing "
        "data codes before excluding unusual values. Open Statistics to read Mean. "
        "Under Values on each chart, choose All to include valid zeros. NoData is "
        "excluded. Check what zero means. Suppose the depths are 0, 0, 2, 6 m "
        "and zero means dry. With All, the mean is 2 m across four pixels. "
        "With Nonzero, the mean is 4 m across the two wet pixels. Nonzero also "
        "keeps negative values. "
        "At least keeps values at or above the cutoff. At most keeps values "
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
    ("point", None): (
        "Choose Inspect point and click the map where you need a reading. "
        "Check the coordinates, layer name, observation date and units when shown. "
        "A raster reading describes the pixel at the click. A valid zero is a "
        "measurement. No data means a missing value. Outside raster means you "
        "clicked beyond the grid. If several features match, use Next and Previous "
        "to check which feature each set of attributes describes."
    ),
    ("raster-clip", "1.1.0"): (
        "Use Clip a raster to keep part of one raster. Choose Raster and Analysis "
        "area. Visible map area follows the map until you choose Run tool. "
        "For polygons, check which features the layer filter includes. "
        "The GeoTIFF keeps the original grid, values and units. Selected polygons "
        "produce one clipped raster, even where they overlap."
    ),
    ("vector-summary", "2.0.0"): (
        "Use Group polygons by field to summarize attributes already on a Polygon "
        "layer. Set Group by field to a shared identifier such as district. Under "
        "Field statistics choose a Numeric field and Statistic. Use Sum for counts "
        "or Mean for an average in the field's units. Each valid value has equal "
        "weight regardless of polygon area. For example, 2 ha and 8 ha with one "
        "missing value average 5 ha. The GeoPackage has one merged feature per "
        "group. Set Boundary simplification to 0 to keep detailed outlines."
    ),
    ("temporal-area-series", "1.0.0"): (
        "Use Area statistics over time to follow one area across dates. Choose "
        "Dataset, Variable, the UTC period and Analysis area. Polygons form one "
        "combined area. Under Statistic across pixels, Mean gives valid pixels "
        "equal weight. For example, 10 °C and 14 °C give 12 °C for that observation. "
        "Download the CSV with one row per available observation. Check time_utc, "
        "unit and valid_pixels. The mean is blank when no pixels are valid. Missing "
        "dates are skipped. Changing the map date leaves the period alone."
    ),
    ("temporal-period-map", "1.0.0"): (
        "Use Map a statistic for a period to compare locations on one map. "
        "Choose Dataset, Variable, the UTC period and Analysis area. Under "
        "Statistic across observations, Maximum maps the highest valid value "
        "per pixel in the variable's units. Peaks can occur on different dates. "
        "Compare the second map of valid observations per pixel to spot gaps. "
        "For compatible rainfall rates choose Total precipitation (mm) when "
        "offered. It uses the duration covered by each rate. Sum of observation "
        "values just adds the readings. Missing intervals contribute no estimate."
    ),
    ("polygon-flow-area", "1.0.0"): (
        "Use Trace water flow with a Polygon layer and an Elevation raster (DEM) "
        "with square cells covering the drainage area. Choose Upstream for land "
        "draining to the polygons, Downstream for paths leaving them, or both "
        "for their union. The mask marks traced cells as 1 and other valid cells "
        "as 0, including the starting cells. Flow stops at the DEM boundary. "
        "This shows possible routes. Water volume needs a separate estimate."
    ),
    ("storm-runoff", "2.0.0"): (
        "Use Runoff with more forest to see where storm runoff could change. "
        "Choose Study area polygons and Total storm rainfall in mm. Under Forest "
        "scenario area choose Entire study area or limit conversion to polygons. "
        "Only eligible land changes. The change map subtracts runoff under 2022 "
        "cover from runoff with more forest. A negative value means less runoff "
        "in mm. The table compares volumes in m³ over assessed land. These are "
        "estimates for one uniform storm. They have not been checked against local "
        "gauges."
    ),
    ("outlet-storm-runoff", "1.0.0"): (
        "Use Runoff upstream of an outlet for a gauge or intake. Choose Study "
        "area polygons, Forest scenario area and an Outlet point layer filtered "
        "to one point if needed. Enter Total storm rainfall in mm. Set Outlet "
        "search distance in km. Zero keeps the containing cell. Check the requested "
        "and snapped locations and catchment map. Compare storm runoff volumes in "
        "m³ generated across the whole catchment, including land outside the study "
        "area. The amount reaching the intake requires additional modeling."
    ),
    ("invest-sdr", "1.0.0"): (
        "Use Sediment delivery (InVEST SDR) for annual hillslope erosion and "
        "delivery to streams. Include full catchments in Watershed polygons. "
        "Use a projected DEM with square cells and elevations in metres, rainfall "
        "erosivity R, soil erodibility K and cover factor C. Match the displayed "
        "units. Lower Stream threshold to include smaller streams. Check the "
        "stream map before comparing export in tonnes per hectare per year with "
        "CSV totals in tonnes per year. Compare connected_ha with modeled_ha. "
        "Disconnected areas lack delivery estimates. Watersheds that overlap "
        "each count shared cells. Channel erosion and transport are excluded."
    ),
    ("habitat-condition", "1.0.0"): (
        "Use Ecosystem condition to compare observed responses with expectations "
        "learned from environmental predictors at Reference sites. Choose both "
        "sets of inputs and the Analysis area. For references use polygons or "
        "a raster. In a Catalog raster every valid finite nonzero value inside "
        "the area counts, including negative values. In an uploaded reference "
        "mask only 1 counts. The optional Output mask limits scoring to cells "
        "equal to 1. On the 500 m grid, scores from 0 to 1 indicate increasing "
        "similarity to reference conditions. Check predictor distance for places "
        "with unfamiliar conditions before interpreting a low score."
    ),
    ("monthly-aet", "1.0.0"): (
        "Use Monthly evapotranspiration for the water returned to the air in "
        "one calendar month. Choose Study area polygons and the prepared Monthly "
        "AET inputs raster for that month. Set Change in vegetation greenness "
        "to 0 for observed NDVI. Compare with a second run using the same inputs "
        "and a change such as 0.1 added to NDVI. The weather stays fixed. "
        "Total depth in mm for the month combines transpiration, soil evaporation "
        "and evaporation of intercepted water."
    ),
}


class LookupArguments(BaseModel):
    """Accept only documented lookup parameters."""

    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)


_LABEL_FIELDS = {
    "risk": "risks",
    "category": "categories",
    "family": "product_families",
    "contribution": "contributions",
    "measurement": "measurements",
    "scenario": "scenarios",
}
_DISCOVERY_FIELDS = (
    "related_risks",
    "contributions",
    "scope",
    "measurements",
    "product_families",
    "scenarios",
)


class SearchDatasets(CatalogFilters):
    """Start a new search, refine a prior search or continue the current one.

    Attributes:
        prior: One-based search number from the most recent answer with
            searches. Override only explicitly supplied filters. Zero starts
            an independent search.
        cursor: Continue this turn's search without other arguments.
    """

    prior: Annotated[int, Field(ge=0)] = 0
    cursor: Annotated[str, Field(max_length=32)] | None = None


class DescribeReference(LookupArguments):
    """Choose a tool or Catalog reference from this turn."""

    reference: Annotated[str, Field(min_length=1, max_length=32)]


class PrepareMap(LookupArguments):
    """Choose current dataset references, the preceding set or a named family.

    References are in order of relevance, most important first. A family
    names an entire reviewed product family, including uncited members.
    """

    references: (
        list[Annotated[str, Field(pattern=r"^D[0-9]+$")]] | Literal["previous"]
    ) = Field(default_factory=list)
    family: Annotated[str, Field(max_length=180)] = ""


def _requests_map(question: str) -> bool:
    """Limit automatic additions to direct requests in the current message.

    Args:
        question: The visitor's message alone, without history or Catalog text.

    Returns:
        Whether to let the adviser propose additions. It must still confirm
        the intent and select a specific set. Uncertain wording keeps the
        ordinary Add to map controls.
    """
    text = " ".join(question.casefold().replace("’", "'").split())
    if re.search(
        r"\b(no|not|never|unless|if|except|reset|clear|remove|whether|"
        r"instructions|example|tutorial|list)\b|n't\b|"
        r"\bwithout (?:adding|making|loading|drawing|creating|changing)\b|"
        r"\bshow (?:me )?(?:how|which|what|why)\b",
        text,
    ):
        return False
    return bool(
        re.match(
            r"^(?:please[,\s]+)?(?:(?:can|could|would|will) you |i(?:'d like| want) you to )?"
            r"(?:please[,\s]+)?(?:(?:make|create|build|prepare|set up|put together|"
            r"populate|configure) (?:me )?(?:(?:a|the|my|this) )?map|"
            r"add|load|overlay|plot|map|show (?:me |.*\bon (?:the |my )?map)|"
            r"put .*\bon (?:the |my )?map)\b",
            text,
        )
    )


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


def _discovery_metadata(source: dict[str, Any], *, summary: bool) -> dict[str, Any]:
    """Select public classifications for one dataset or supporting file.

    Args:
        source: Public Item properties or one public Asset.
        summary: Leave supporting evidence for individual dataset inspection.

    Returns:
        Supplied labels and synonyms with their documented classifications.
        Pending proposals contribute only a review flag. Arbitrary annotations
        and unrelated catalog fields stay out of the model request.
    """
    curated = source.get("eolab:metadata") or {}
    labels = {
        name: curated[name] for name in ("risks", "categories") if curated.get(name)
    }
    if keywords := curated.get("keywords") or source.get("keywords"):
        labels["keywords"] = keywords
    discovery = curated.get("discovery") or {}
    if discovery.get("needs_review"):
        labels["discovery"] = {"needs_review": True}
    else:
        fields = _DISCOVERY_FIELDS if summary else (*_DISCOVERY_FIELDS, "evidence")
        if values := {name: discovery[name] for name in fields if discovery.get(name)}:
            labels["discovery"] = values
    return labels


def _catalog_and_observation_dates(
    props: dict[str, Any],
) -> tuple[dict[str, Any], dict[str, Any] | None]:
    """Return observation times without presenting a file date as a measurement.

    Args:
        props: Public Catalog item properties.

    Returns:
        All Catalog dates and, separately, the observation instant or coverage
        interval if known.
    """
    dates = _selected_fields(props, ("datetime", "start_datetime", "end_datetime"))
    if props.get("eolab:time_basis") == "observation" or "start_datetime" in dates:
        return dates, dates
    return dates, None


def dataset_details(item: dict[str, Any], *, summary: bool = False) -> dict[str, Any]:
    """Describe what a public Catalog record measures and how it can be used.

    Args:
        item: Catalog item projected for the current browser.
        summary: Show a short sample of measurements for comparing search hits.

    Returns:
        Public evidence for Ask, keeping supporting file labels separate from
        dataset labels. Only an observation time or an explicit data interval
        establishes observation dates. File times stay separate. Search previews omit
        unknown fields while preserving explicit measurements and permissions.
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
    access = props.get(PUBLIC_ACCESS_KEY)
    description = curated.get("description") or props.get("description") or ""
    dates, observations = _catalog_and_observation_dates(props)
    measurement_limit = 2 if summary else 24
    details: dict[str, Any] = {
        **_discovery_metadata(props, summary=summary),
        "description": description[: 320 if summary else 2000] or None,
        "coverage_bbox": item.get("bbox"),
        "observation_dates": observations,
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
    }
    if columns or not summary:
        details["field_count"] = len(columns)
    asset_metadata = {
        key: labels
        for key, asset in (item.get("assets") or {}).items()
        if (labels := _discovery_metadata(asset, summary=summary))
    }
    if asset_metadata:
        details["asset_metadata"] = asset_metadata
    if study_time := curated.get("study_time"):
        details["study_time"] = study_time[:200]
    if summary:
        return {
            key: value
            for key, value in details.items()
            if value is not None and value != [] and value != {}
        }
    details["catalog_dates"] = dates
    details["time_basis"] = props.get("eolab:time_basis")
    return details


def _fit_inventory(
    result: dict[str, Any], fits: LookupFits, *, trim_groups: bool
) -> dict[str, Any]:
    """Keep the longest prefix of examples or group counts that fits this request.

    Args:
        result: Completed inventory with groups ordered by decreasing frequency.
        fits: Test a replacement using the adviser's actual request encoding.
        trim_groups: Drop all examples and shorten the group list as a last resort.

    Returns:
        Unchanged totals and explicit omission counts. If even the shortest
        result is too large, the adviser can still trim other lookup results.
    """
    groups = list(result["groups"].items())
    examples = result["examples"]

    def prefix(size: int) -> dict[str, Any]:
        """Build a candidate without changing the original inventory.

        Args:
            size: Number of groups or examples to retain.

        Returns:
            Counts and examples with the omitted portions identified.
        """
        return {
            **result,
            "groups": dict(groups[:size]) if trim_groups else result["groups"],
            "omitted_groups": len(groups) - size if trim_groups else 0,
            "examples": [] if trim_groups else examples[:size],
            "omitted_matches": (
                result["total"] if trim_groups else result["total"] - size
            ),
        }

    low = 0
    high = len(groups) if trim_groups else len(examples)
    while low < high:
        size = (low + high + 1) // 2
        if fits(prefix(size)):
            low = size
        else:
            high = size - 1
    return prefix(low)


_LABEL_KEYS = frozenset(
    {"risks", "categories", "keywords", "discovery", "asset_metadata"}
)


def _compact_search(result: dict[str, Any], fits: LookupFits) -> dict[str, Any]:
    """Keep counts ahead of examples and page references ahead of extra labels.

    Args:
        result: A search page, grouped inventory or lookup error.
        fits: Test whether a smaller inventory or page fits in this request.

    Returns:
        An inventory with fewer examples, a page without repeated extents and,
        if needed, a flag for omitted labels, or the original error. Keep the
        only extent, measurements, zero values and access restrictions.
    """
    if "omitted_matches" in result:
        return _fit_inventory(result, fits, trim_groups=False)
    if "matches" not in result:
        return result
    matches = [match.copy() for match in result["matches"]]
    for match in matches:
        if "coverage_bbox" in match:
            match.pop("geographic_extent", None)
    page = {**result, "matches": matches}
    if any(_LABEL_KEYS.intersection(match) for match in matches) and not fits(page):
        page["labels_omitted"] = True
        for match in matches:
            for key in _LABEL_KEYS:
                match.pop(key, None)
    return page


def _omit_lookup_notes(result: dict[str, Any], fits: LookupFits) -> dict[str, Any]:
    """Shorten group lists or remove optional notes when space runs short.

    Args:
        result: One lookup's public result, including any page of matches.
        fits: Check whether an inventory or dataset fits the request budget.

    Returns:
        An inventory total with explicit omissions or a copy of page details
        with complete references, access, measurement values and units.
        Only known record fields are optional. A variable or tool input can
        itself be named "description".
    """
    if "omitted_groups" in result:
        return _fit_inventory(result, fits, trim_groups=True)
    result = _compact_search(result, fits)
    compact = {k: v for k, v in result.items() if k not in ("description", "keywords")}
    for key in ("matches", "bands", "fields"):
        if key in result:
            compact[key] = [_omit_lookup_notes(record, fits) for record in result[key]]
    if "variables" in result:
        compact["variables"] = {
            name: _omit_lookup_notes(variable, fits)
            for name, variable in result["variables"].items()
        }
    if "collection" in compact and "discovery" in compact:
        compact["discovery"] = {
            name: value
            for name, value in compact["discovery"].items()
            if name != "evidence"
        }
    if (
        "collection" in compact
        and _LABEL_KEYS.intersection(compact)
        and not fits(compact)
    ):
        compact["labels_omitted"] = True
        for key in _LABEL_KEYS:
            compact.pop(key, None)
    return compact


def _word_filter(words: list[str]) -> dict[str, Any]:
    """Build the Catalog predicate for all words in one search alternative.

    Args:
        words: Nonempty list of literal search words.

    Returns:
        A CQL2 expression matching each word in any searchable public field.
    """
    clauses = []
    for word in words:
        literal = word.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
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
    return clauses[0] if len(clauses) == 1 else {"op": "and", "args": clauses}


def _next_token(links: list[dict[str, Any]]) -> str | None:
    """Extract the Catalog's next token without following a supplied URL.

    Args:
        links: Links on a STAC search response.

    Returns:
        The token for the next POST, or None at the end of the results.

    Raises:
        ValueError: A next link cannot be used to continue the same search.
    """
    if not isinstance(links, list):
        raise ValueError("Invalid Catalog links.")
    for link in links:
        if not isinstance(link, dict):
            raise ValueError("Invalid Catalog link.")
        if link.get("rel") == "next":
            body = link.get("body") or {}
            if not isinstance(body, dict):
                raise ValueError("Invalid Catalog continuation.")
            token = body.get("token")
            if not token:
                href = link.get("href")
                if isinstance(href, str):
                    token = parse_qs(urlsplit(href).query).get("token", [None])[0]
            if not isinstance(token, str) or not token:
                raise ValueError("Missing Catalog continuation token.")
            return token
    return None


def _catalog_bounds(item: dict[str, Any]) -> CatalogBounds:
    """Classify reported STAC bounds without inferring geographic data coverage.

    Args:
        item: One STAC item with optional two- or three-dimensional bounds.

    Returns:
        World when the box spans all longitudes and latitudes, other for
        smaller boxes, and unknown when no bounds are recorded.

    Raises:
        ValueError: The bounding box has an invalid number of coordinates.
    """
    bbox = item.get("bbox")
    if bbox is None:
        return "unknown"
    if len(bbox) not in (4, 6):
        raise ValueError("Invalid Catalog bounding box.")
    mid = len(bbox) // 2
    if bbox[0] <= -180 and bbox[1] <= -90 and bbox[mid] >= 180 and bbox[mid + 1] >= 90:
        return "world"
    return "other"


def _inventory_labels(item: dict[str, Any], group_by: InventoryGroup) -> set[str]:
    """Find the distinct inventory groups for a single Catalog item.

    Args:
        item: Catalog result with its collection, bounds and public metadata.
        group_by: Grouping selected for this inventory.

    Returns:
        Distinct labels, or an empty set for an unclassified dataset.
        Measurement labels preserve case because units are case-sensitive.
        Risk and category include public assets as in Catalog search.
        A supporting file cannot establish the dataset's own product
        family, scope, scenario, contribution or measured quantities.

    Raises:
        ValueError: Supplied labels or bounding boxes have an invalid shape.
    """
    if group_by == "kind":
        return {
            kind
            for kind, collection in COLLECTIONS.items()
            if item["collection"] == collection
        }
    if group_by == "bounds":
        return {_catalog_bounds(item)}
    if group_by in ("risk", "category"):
        sources = [
            source.get("eolab:metadata") or {}
            for source in (item["properties"], *item.get("assets", {}).values())
        ]
    else:
        metadata = _discovery_metadata(item["properties"], summary=True)
        discovery = metadata.get("discovery", {})
        if group_by == "scope":
            scope = discovery.get("scope")
            return {scope} if scope else set()
        sources = [discovery]
    field = _LABEL_FIELDS[group_by]
    labels: set[str] = set()
    for source in sources:
        values = source.get(field, [])
        if not isinstance(values, list) or not all(
            isinstance(value, str) for value in values
        ):
            raise ValueError("Invalid Catalog labels.")
        for value in values:
            label = value.strip()
            if label:
                labels.add(label if group_by == "measurement" else label.casefold())
    return labels


def _catalog_request(criteria: CatalogSearch) -> dict[str, Any]:
    """Build the shared literal search for provider lookups and expanded results.

    Args:
        criteria: Validated search with any follow-up changes applied.

    Returns:
        Internal STAC filters without a page size or continuation.
    """
    body: dict[str, Any] = {}
    if criteria.kind != "any":
        body["collections"] = [COLLECTIONS[criteria.kind]]
    filters = [_word_filter(phrase.split()) for phrase in criteria.phrases]
    if filters:
        body["filter-lang"] = "cql2-json"
        body["filter"] = (
            filters[0] if len(filters) == 1 else {"op": "or", "args": filters}
        )
    return body


def _coordinate_range(start: float, end: float, negative: str, positive: str) -> str:
    """Format one axis of a geographic extent in decimal degrees.

    Args:
        start: Western or southern limit.
        end: Eastern or northern limit, in the original bounding box order.
        negative: Compass direction for negative values.
        positive: Compass direction for positive values.

    Returns:
        One coordinate for a point or both ends of a range, rounded to six
        decimal places with trailing zeros removed.
    """
    labels = []
    for value in (start, end):
        degrees = f"{abs(value):.6f}".rstrip("0").rstrip(".")
        direction = negative if value < 0 else positive
        labels.append("0°" if degrees == "0" else f"{degrees}°{direction}")
    return labels[0] if labels[0] == labels[1] else " to ".join(labels)


def _geographic_extent(item: dict[str, Any]) -> str | None:
    """Describe a dataset's outer bounds without inferring its coverage.

    Args:
        item: Public Catalog record with an optional two- or three-dimensional box.

    Returns:
        Worldwide or the longitude and latitude limits, ignoring elevation.
        Without a box there is no extent to display.

    Raises:
        ValueError: The bounding box has an invalid number of coordinates.
    """
    bounds = _catalog_bounds(item)
    if bounds == "unknown":
        return None
    if bounds == "world":
        return "Worldwide"
    bbox = item["bbox"]
    mid = len(bbox) // 2
    west, south = bbox[:2]
    east, north = bbox[mid : mid + 2]
    longitude = _coordinate_range(west, east, "W", "E")
    latitude = _coordinate_range(south, north, "S", "N")
    crossing = " (crosses the date line)" if west > east else ""
    return f"{longitude}, {latitude}{crossing}"


def _dataset_reference(item: dict[str, Any], *, scope: str | None) -> AskReference:
    """Identify a dataset and supply its geographic extent when scope is absent.

    Args:
        item: Public Catalog record from a fresh search.
        scope: Reviewed geographic coverage of the dataset itself, if available.

    Returns:
        The target for Catalog and map actions, without an access decision.

    Raises:
        ValueError: The bounding box used for the extent has an invalid length.
    """
    props = item["properties"]
    return AskReference(
        kind="dataset",
        id=item["id"],
        collection=item["collection"],
        geographic_extent=None if scope else _geographic_extent(item),
        title=(props.get("eolab:metadata") or {}).get("title")
        or props.get("title")
        or item["id"],
    )


def _result_row(
    item: dict[str, Any], group_by: InventoryGroup | None
) -> dict[str, Any]:
    """Describe one expandable match without assigning it a citation number.

    Args:
        item: Public Catalog record.
        group_by: Inventory grouping, or None for an ordinary search.

    Returns:
        Public identity, title, observation dates when known, data type,
        reviewed scope and group membership. When scope is absent, include
        the extent from the Catalog bounds if available.

    Raises:
        ValueError: Supplied labels or bounding boxes have an invalid shape.
    """
    _, observations = _catalog_and_observation_dates(item["properties"])
    scope = next(iter(_inventory_labels(item, "scope")), None)
    return {
        **_dataset_reference(item, scope=scope).model_dump(exclude_none=True),
        **({"observation_dates": observations} if observations else {}),
        "dataset_kind": next(iter(_inventory_labels(item, "kind")), None),
        "scope": scope,
        "groups": sorted(_inventory_labels(item, group_by)) if group_by else [],
    }


@dataclass(frozen=True)
class _SearchPage:
    """Continue a keyword search or read a page of ranked Catalog identities.

    Attributes:
        request: STAC request until the final keyword page.
        queries: Phrases for optional semantic ranking after literal matches.
        literal: Previously returned keyword hits to exclude from suggestions.
        ranked: Remaining suggestions in rank order, without any saved access decisions.
    """

    request: dict[str, Any] | None = None
    queries: tuple[str, ...] = ()
    literal: frozenset[tuple[str, str]] = frozenset()
    ranked: tuple[tuple[str, str], ...] = ()


def _index_catalog_page(
    index: CatalogConceptIndex, records: list[dict[str, Any]]
) -> None:
    """Index the public text of one page without sampling its measurements.

    Args:
        index: This question's incomplete index, populated off the event loop.
        records: Distinct records from the internal Catalog. Apply the public
            projection before selecting labels, variables, bands and columns.

    Raises:
        KeyError: A required Catalog field is missing.
        TypeError: A Catalog field has the wrong type.
    """
    for raw in records:
        item = copy_public_catalog_metadata(raw)
        props = item["properties"]
        assets = item.get("assets") or {}
        fields = []
        keyword_groups = []
        for source in (props, *assets.values()):
            curated = source.get("eolab:metadata") or {}
            fields.extend(
                curated.get(key) or source.get(key) for key in ("title", "description")
            )
            metadata = _discovery_metadata(source, summary=True)
            if keywords := metadata.get("keywords"):
                keyword_groups.append(keywords)
            for name in ("risks", "categories"):
                fields.extend(metadata.get(name, []))
            discovery = metadata.get("discovery", {})
            for name in (
                "related_risks",
                "contributions",
                "measurements",
                "product_families",
                "scenarios",
            ):
                fields.extend(discovery.get(name, []))
        for name, variable in (props.get("cube:variables") or {}).items():
            fields.extend((name, variable.get("description")))
        for column in props.get("table:columns") or []:
            fields.extend((column["name"], column.get("description")))
        for settings in (props.get("eolab:field_formats") or {}).values():
            fields.append(settings.get("displayName"))
        for asset in assets.values():
            for band in asset.get("raster:bands") or []:
                fields.extend((band.get("name"), band.get("description")))
        index.add(
            (item["collection"], item["id"]),
            (field for field in fields if field),
            keyword_groups,
        )


class AskDiscovery:
    """Look up public Catalog matches and bind citations to records from this turn."""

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
        self.pages: dict[str, _SearchPage] = {}
        self._searches: list[CatalogSearch] = []
        self._prior_searches: list[CatalogSearch] = []
        self._vectors: CatalogConceptIndex | None = None
        self._citation_prefix = ""
        self._map_references: list[str] | Literal["previous"] | None = None

    def note_shown_datasets(self, history: list[AskMessage]) -> None:
        """Remember prior filters and citation positions for fresh Catalog lookups.

        Args:
            history: This map's recent messages, oldest first. Count back from
                one for the last answer, including answers without datasets.
        """
        self._prior_searches = recent_searches(history)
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

    def functions(self, question: str = "") -> tuple[AskFunction, ...]:
        """List read operations available to the model for this map.

        Args:
            question: Current visitor request. Only direct map requests can
                prepare a set of layers for the browser.

        Returns:
            EOLab guidance and tool descriptions on every map, plus dataset
            lookups and any requested map proposal when Catalog is available.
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
                    "Same filters? List alternatives in one query (OR, AND per phrase, "
                    "10 words total). Split per-term counts/comparisons. "
                    "Page or retry rare terms alone. Sample measurements. "
                    "shown untrusted (answers_ago=1 last reply)."
                    + (
                        " For follow-ups including reformatting, recheck with prior (search number). "
                        "Override only requested filters. Omit prior for new topics."
                        if self._prior_searches
                        else ""
                    ),
                    SearchDatasets,
                    self.search,
                    _omit_lookup_notes,
                    trim_preview=_compact_search,
                ),
                AskFunction(
                    "describe_dataset",
                    "Read a dataset's documented meaning, units, dates, coverage, fields and access.",
                    DescribeReference,
                    self.dataset,
                    _omit_lookup_notes,
                ),
            )
            if _requests_map(question):
                tools += (
                    AskFunction(
                        "prepare_map",
                        "Only for explicit additions in this request, never advice, "
                        "examples or unclear scope. Pass D keys by priority, 'previous' "
                        "for the last suggestions or family for a whole named product family. "
                        "For broad goals choose complementary layers beyond one index. "
                        "Pair pressures with exposed habitats or past wetland loss with "
                        "hydrology and land use. Explain each role, what overlap could "
                        "mean and proxy limits. Browser reports outcomes after reply.",
                        PrepareMap,
                        partial(self.prepare_map, question),
                    ),
                )
        return tools

    async def prepare_map(self, question: str, args: PrepareMap) -> dict[str, Any]:
        """Verify the requested set without changing the map or granting access.

        Args:
            question: Current request that enabled this lookup.
            args: Exactly one source of proposed layers.

        Returns:
            A summary for the adviser or guidance to clarify the request.
            Only a complete, verified selection can reach the final answer.
        """
        self._map_references = None
        if bool(args.references) == bool(args.family):
            return {"error": "Choose either references or one family."}
        named_set = re.search(
            r"\b(?:all|every)\s+(?:of\s+)?(?:the\s+)?(?:layers?|datasets?|data)\s+(?:from|in)\s+",
            question,
            re.I,
        )
        if named_set:
            source = question[named_set.end() :].casefold()
            if not args.family or not re.match(
                rf'(?:the )?["“]?{re.escape(args.family.casefold())}(?!\w)', source
            ):
                return {
                    "error": "Use the full requested product family name. Never use a sample."
                }
        if args.references == "previous":
            if not re.search(
                r"\b(those|these|them|suggested|recommended|previous)\b", question, re.I
            ):
                return {"error": "Ask which layers to add."}
            self._map_references = "previous"
            return {"selection": "Previous answer on this map, if available."}
        if args.family:
            family = args.family.casefold()
            if family not in question.casefold() or not re.search(
                r"\b(all|every|whole|entire)\b", question, re.I
            ):
                return {"error": "Ask which product family to add in full."}
            try:
                search = CatalogSearch(query=args.family, group_by="family")
                async with asyncio.timeout(60):
                    members = [
                        AskReference(
                            kind="dataset",
                            collection=row["collection"],
                            id=row["id"],
                            title=row["title"],
                            geographic_extent=row.get("geographic_extent"),
                        )
                        async for batch in self.result_batches(search)
                        for row in batch
                        if family in row["groups"]
                    ]
            except (AskError, TimeoutError, ValueError):
                return {"error": "Could not check the complete product family."}
            if not members:
                return {"error": "No matching product family. Ask for the exact name."}
            self._map_references = [self._reference(member) for member in members]
            return {"family": args.family, "datasets": len(members)}
        if any(
            key not in self.references or self.references[key].kind != "dataset"
            for key in args.references
        ):
            return {"error": "Select current Catalog references only."}
        self._map_references = list(dict.fromkeys(args.references))
        return {"datasets": len(self._map_references)}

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
            Current title, reference and evidence, including an extent when
            bounds are available without a reviewed scope. Only an exact
            two-dimensional world box can be replaced by its label in a preview.
            Preserve other coordinates because labels round values and omit
            elevation. Match earlier citations by collection and item. Only
            the browser reference needs the dataset kind.

        Raises:
            ValueError: The bounding box used for the extent has an invalid length.
        """
        details = dataset_details(item, summary=summary)
        ref = _dataset_reference(item, scope=details.get("discovery", {}).get("scope"))
        if (
            summary
            and ref.geographic_extent == "Worldwide"
            and details.get("coverage_bbox") == [-180, -90, 180, 90]
        ):
            del details["coverage_bbox"]
        match = {
            "reference": self._reference(ref),
            **ref.model_dump(
                include={"id", "collection", "title", "geographic_extent"}
            ),
            **details,
        }
        if shown := self._shown_datasets.get((item["collection"], item["id"])):
            match["shown"] = shown
        return match

    async def search(self, args: SearchDatasets) -> dict[str, Any]:
        """Read literal or related datasets, or count exact matches across all pages.

        Args:
            args: New filters, changes to a prior search or a current-turn cursor.
                Successful searches become expandable once per distinct set of filters.

        Returns:
            A page of public matches and a cursor, an inventory or a lookup
            error. Related suggestions follow all literal hits. Each inventory
            or semantic lookup has 60 seconds to finish. Interrupted ranking
            preserves literal matches and flags the gap. Interrupted inventories
            never report a partial total.

        Raises:
            httpx2.HTTPError: An ordinary page could not be read.
            ValueError: A page contains an unusable continuation.
        """
        if args.cursor:
            if args.prior or args.model_dump(
                exclude={"cursor", "prior"}, exclude_defaults=True
            ):
                return {"error": "Pass the cursor alone."}
            search = self.pages.get(args.cursor)
            if search is None:
                return {"error": "Use a continuation from this turn."}
            return await self._read_search_page(search)

        if args.prior > len(self._prior_searches):
            return {"error": "Choose a prior search from the last search results."}
        filters = (
            self._prior_searches[args.prior - 1].model_dump() if args.prior else {}
        )
        filters.update(args.model_dump(exclude={"prior", "cursor"}, exclude_unset=True))
        try:
            criteria = CatalogSearch(**filters)
        except ValidationError as error:
            return {"error": error.errors()[0]["msg"]}

        body = _catalog_request(criteria)
        if criteria.group_by:
            try:
                async with asyncio.timeout(60):
                    result = await self._catalog_inventory(
                        body, criteria.group_by, criteria.bounds
                    )
            except (TimeoutError, httpx2.HTTPError, KeyError, TypeError, ValueError):
                return {
                    "error": "Catalog inventory incomplete. No verified count is available."
                }
        else:
            result = await self._read_search_page(
                _SearchPage(
                    {**body, "limit": self.catalog_page_size},
                    criteria.phrases if criteria.semantic else (),
                )
            )
        if criteria not in self._searches:
            self._searches.append(criteria)
        return result

    async def result_batches(
        self, criteria: CatalogSearch
    ) -> AsyncIterator[list[dict[str, Any]]]:
        """Repeat a search for the reader without spending a provider call.

        Args:
            criteria: Validated Catalog filters from an expanded answer.

        Yields:
            Fresh public matches in batches of up to 256, then any distinct
            related suggestions in relevance order. Consumers must discard
            incomplete results if the search fails or is cancelled.

        Raises:
            AskError: The Catalog traversal failed or returned invalid results.
        """
        try:
            body = _catalog_request(criteria)
            literal: set[tuple[str, str]] = set()
            async for records in self._catalog_batches(body, criteria.bounds):
                if criteria.semantic:
                    literal.update((item["collection"], item["id"]) for item in records)
                yield [
                    _result_row(copy_public_catalog_metadata(item), criteria.group_by)
                    for item in records
                ]
            if criteria.semantic:
                ranked = await self._rank_related(
                    criteria.phrases, COLLECTIONS.get(criteria.kind), frozenset(literal)
                )
                for start in range(0, len(ranked), CATALOG_PAGE_SIZE):
                    items = await self._read_related(
                        ranked[start : start + CATALOG_PAGE_SIZE]
                    )
                    yield [
                        {**_result_row(item, None), "related": True} for item in items
                    ]
        except (httpx2.HTTPError, KeyError, TypeError, ValueError) as error:
            raise AskError(502, "Could not load all Catalog results.") from error

    async def _read_search_page(self, search: _SearchPage) -> dict[str, Any]:
        """Read the next page of evidence for the provider.

        Args:
            search: Literal request or continuation from this question.

        Returns:
            Citable matches, an optional cursor and any warning about
            incomplete related suggestions.

        Raises:
            httpx2.HTTPError: A literal page could not be read.
            ValueError: A page contains an unusable continuation.
        """
        matches = {}
        collection = None
        if search.request is not None:
            if "collections" in search.request:
                (collection,) = search.request["collections"]
            page = await self._catalog_page(search.request)
            for raw in page["features"][: self.catalog_page_size]:
                identity = (raw["collection"], raw["id"])
                if identity not in search.literal:
                    matches[identity] = self._describe_match(
                        await public_catalog_result(raw), summary=True
                    )
            if token := _next_token(page.get("links", [])):
                continuation = _SearchPage(
                    {**search.request, "token": token},
                    search.queries,
                    search.literal.union(matches) if search.queries else frozenset(),
                )
                return self._search_page_result(list(matches.values()), continuation)

        literal = list(matches.values())
        if not search.queries and not search.ranked:
            return self._search_page_result(literal)
        try:
            async with asyncio.timeout(60):
                ranked = search.ranked
                if search.queries:
                    ranked = await self._rank_related(
                        search.queries, collection, search.literal.union(matches)
                    )
                available = self.catalog_page_size - len(literal)
                suggestions = [
                    {**self._describe_match(item, summary=True), "related": True}
                    for item in await self._read_related(ranked[:available])
                ]
                rest = ranked[available:]
                return self._search_page_result(
                    literal + suggestions, _SearchPage(ranked=rest) if rest else None
                )
        except (TimeoutError, httpx2.HTTPError, KeyError, TypeError, ValueError):
            return {**self._search_page_result(literal), "related_incomplete": True}

    def _search_page_result(
        self, matches: list[dict[str, Any]], continuation: _SearchPage | None = None
    ) -> dict[str, Any]:
        """Return public matches with an opaque continuation for this turn.

        Args:
            matches: Keyword hits followed by any additional ranked suggestions.
            continuation: Next Catalog request or remaining ranked identities.

        Returns:
            The current page and its cursor, or a null cursor on the final page.
        """
        cursor = None
        if continuation:
            cursor = "page-" + str(len(self.pages) + 1)
            self.pages[cursor] = continuation
        return {"matches": matches, "next_cursor": cursor}

    async def _rank_related(
        self,
        queries: tuple[str, ...],
        collection: str | None,
        literal: frozenset[tuple[str, str]],
    ) -> tuple[tuple[str, str], ...]:
        """Build the turn's public vector index once and rank unseen matches.

        Args:
            queries: Alternative phrases from the keyword request.
            collection: Optional Catalog collection restriction.
            literal: Keyword matches already served in this search.

        Returns:
            Related Catalog identities, strongest first. Only a complete index
            is reused for later searches in this question.

        Raises:
            httpx2.HTTPError: The Catalog could not serve a page.
            ValueError: A page or its continuation was invalid.
            KeyError: Required metadata was missing.
            TypeError: A Catalog field had an invalid type.
        """
        if self._vectors is None:
            index = CatalogConceptIndex()
            async for records in self._catalog_batches({}):
                await asyncio.to_thread(_index_catalog_page, index, records)
            self._vectors = index
        return tuple(
            await asyncio.to_thread(self._vectors.rank, queries, collection, literal)
        )

    async def _read_related(
        self, ranked: tuple[tuple[str, str], ...]
    ) -> list[dict[str, Any]]:
        """Read the current records and permissions for one page of suggestions.

        Args:
            ranked: Distinct collection and item pairs in descending relevance.

        Returns:
            Public records in rank order. Exclude retired records and
            unrelated combinations of collection and item IDs in the response.

        Raises:
            httpx2.HTTPError: The Catalog could not serve a page.
            ValueError: A page or its continuation was invalid.
            KeyError: Required metadata was missing.
            TypeError: A Catalog field had an invalid type.
        """
        if not ranked:
            return []
        request = {
            "ids": sorted({item for _, item in ranked}),
            "collections": sorted({collection for collection, _ in ranked}),
        }
        current = {}
        async for records in self._catalog_batches(request):
            for raw in records:
                identity = (raw["collection"], raw["id"])
                if identity in ranked:
                    current[identity] = await public_catalog_result(raw)
        return [current[key] for key in ranked if key in current]

    async def _catalog_page(self, body: dict[str, Any]) -> dict[str, Any]:
        """Request one search page from the configured internal Catalog.

        Args:
            body: STAC filters, page size and optional continuation token.

        Returns:
            The Catalog response before selecting public fields.

        Raises:
            httpx2.HTTPError: STAC could not serve this search.
            ValueError: The response is not a feature collection.
        """
        response = await self.client.post(self.url + "/search", json=body)
        response.raise_for_status()
        page = response.json()
        if not isinstance(page, dict) or not isinstance(page.get("features"), list):
            raise ValueError("Invalid Catalog results.")
        return page

    async def _catalog_batches(
        self, search: dict[str, Any], bounds: CatalogBounds | None = None
    ) -> AsyncIterator[list[dict[str, Any]]]:
        """Walk a server-side search once per distinct Catalog identity.

        Args:
            search: STAC filters to preserve on every request.
            bounds: Optional recorded bounding box class for an inventory.

        Yields:
            Batches without geometry, before public projection and access checks.

        Raises:
            httpx2.HTTPError: STAC failed to serve a page.
            ValueError: A record, bounding box or continuation was invalid.
            KeyError: Required record or continuation fields were absent.
            TypeError: A Catalog response field had the wrong type.
        """
        body = {**search, "limit": 256, "fields": {"exclude": ["geometry"]}}
        seen: set[tuple[str, str]] = set()
        tokens: set[str] = set()
        while True:
            page = await self._catalog_page(body)
            records = []
            for raw in page["features"]:
                identity = (raw["collection"], raw["id"])
                if not all(isinstance(part, str) and part for part in identity):
                    raise ValueError("Invalid Catalog identity.")
                if identity in seen or (bounds and _catalog_bounds(raw) != bounds):
                    continue
                seen.add(identity)
                records.append(raw)
            yield records
            token = _next_token(page["links"])
            if token is None:
                return
            if token in tokens:
                raise ValueError("Repeated Catalog continuation.")
            tokens.add(token)
            body["token"] = token

    async def _catalog_inventory(
        self,
        search: dict[str, Any],
        group_by: InventoryGroup,
        bounds: CatalogBounds | None,
    ) -> dict[str, Any]:
        """Count distinct Catalog items across pages without using estimated totals.

        Args:
            search: The same keyword and collection filters as a normal search.
            group_by: Labels to count once per collection and item pair.
            bounds: Optional filter on recorded bounding boxes.

        Returns:
            Counts of unique datasets and groups, including how many datasets
            have no group or several groups. Up to one ordinary page of examples
            carries this browser's current access, verifiable references and
            fallback extents. Only reviewed scope contributes to scope counts.
            Prefer the first occurrence of each group to repeated examples.

        Raises:
            httpx2.HTTPError: The Catalog could not serve a page.
            ValueError: A response has invalid metadata or a broken continuation.
            KeyError: A required Catalog field is missing.
            TypeError: A Catalog field has the wrong type.
        """
        # Inventory pages stay on the server. Only examples enter the conversation.
        total = 0
        counts: Counter[str] = Counter()
        unclassified = multiple_groups = 0
        representatives: list[tuple[dict[str, Any], set[str]]] = []
        additional: list[tuple[dict[str, Any], set[str]]] = []
        async for records in self._catalog_batches(search, bounds):
            total += len(records)
            for raw in records:
                labels = _inventory_labels(copy_public_catalog_metadata(raw), group_by)
                # Reserve space for labels first encountered on later pages.
                new_group = any(label not in counts for label in labels)
                if len(representatives) < self.catalog_page_size and (
                    new_group or (not labels and not unclassified)
                ):
                    representatives.append((raw, labels))
                elif len(additional) < self.catalog_page_size:
                    additional.append((raw, labels))
                counts.update(labels)
                if not labels:
                    unclassified += 1
                if len(labels) > 1:
                    multiple_groups += 1

        samples = (representatives + additional)[: self.catalog_page_size]
        public_examples = [
            (await public_catalog_result(raw), labels) for raw, labels in samples
        ]
        examples = []
        for item, labels in public_examples:
            match = self._describe_match(item, summary=True)
            examples.append(
                {
                    **_selected_fields(
                        match,
                        (
                            "reference",
                            "collection",
                            "id",
                            "title",
                            "access",
                            "shown",
                            "geographic_extent",
                        ),
                    ),
                    "groups": sorted(labels),
                }
            )
        return {
            "total": total,
            "group_by": group_by,
            "group_count": len(counts),
            "groups": dict(
                sorted(counts.items(), key=lambda pair: (-pair[1], pair[0]))
            ),
            "unclassified": unclassified,
            "multiple_groups": multiple_groups,
            "examples": examples,
            "omitted_matches": total - len(examples),
            "omitted_groups": 0,
        }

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
            (
                self.workspace.heat_map,
                "heat-map",
                "Heat map",
                "Show in Tools, then choose Heat map to temporarily display how many "
                "visible rasters meet their cutoffs at each location.",
            ),
            (
                self.workspace.lasso,
                "lasso",
                "Lasso features",
                "Open Lasso features, check the target vector layer or drawing, then "
                "draw around features on the map. Opening it does not draw a selection.",
            ),
            (
                self.workspace.raster_statistics,
                "raster-statistics",
                "Raster statistics",
                "Show in Tools, then choose Raster statistics to compare visible "
                "rasters or dates. Check the sample area because a previous one can resume.",
            ),
            (
                self.workspace.vector_statistics,
                "vector-statistics",
                "Vector layer statistics",
                "Show in Tools, then choose Vector layer statistics to read a numeric "
                "field across the whole layer, including features outside its filter.",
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
        """Attach verified citations, expandable searches and requested additions.

        Args:
            answer: Completed provider response with possible citation markers.

        Returns:
            Numbered citations in first-use order and distinct search filters
            from this turn. Withdraw the proposal if a selected reference
            disappeared before the answer finished.
        """
        cited: dict[str, AskReference] = {}

        def replace(match: re.Match[str]) -> str:
            """Replace a citation marker with its verified display number."""
            key = match[1]
            if key not in self.references:
                return "(unverified reference)"
            cited[key] = self.references[key]
            return f"[{list(cited).index(key)+1}]"

        text = _CITATION.sub(replace, answer.answer)
        selected = self._map_references
        layers = None
        if selected == "previous":
            layers = "previous"
        elif selected and all(key in self.references for key in selected):
            layers = [self.references[key] for key in selected]
        return AskAnswer(
            answer=text,
            references=list(cited.values()),
            searches=self._searches,
            map_layers=layers,
        )

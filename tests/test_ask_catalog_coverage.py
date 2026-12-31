"""Measure Ask EOLab Catalog coverage with a scripted provider and synthetic data.

Run ``python -m pytest -s tests/test_ask_catalog_coverage.py`` for per-turn results.
The provider uses fixed search terms, follows each cursor and cites global rows
from its last request. This measures the evidence and citation pipeline. Choosing
search terms and judging relevance in natural language require a live evaluation.
"""

import asyncio
from dataclasses import dataclass
import json
import re
from typing import Any
from unittest.mock import AsyncMock

import httpx2
import pytest

from eolab_app.map_tools import MAP_TOOLS
from eolab_app.tool_directory import ToolDirectory
from eolab_app.ask import (
    AskAdviser,
    AskAnswer,
    AskMessage,
    AskQuestion,
    AskSettings,
    AskWorkspace,
    ShownDataset,
)
from eolab_app.ask_discovery import AskDiscovery, AskUploadPolicy, SearchDatasets
from eolab_app.ask_semantic import CatalogConceptIndex
from eolab_app.catalog.data_permissions import CatalogIdentity

RASTER = "eolab-mounted-geotiffs"
TEMPORAL = "eolab-temporal-datasets"
VECTOR = "eolab-mounted-vectors"

# Titles drive the mock Catalog's keyword matches. Descriptions state the scope
# and topic so the scripted provider never needs the expected identities.
CATALOG = {
    **{
        (RASTER, f"{years}-{scenario}"): (
            f"River flood return period, {years}-year event, {scenario}",
            "Global river flooding",
        )
        for years in (10, 30, 100)
        for scenario in ("ssp245", "ssp585")
    },
    (TEMPORAL, "past"): (
        "ISIMIP historical river flood extent",
        "Global river flooding",
    ),
    (TEMPORAL, "ssp126"): ("ISIMIP river flood extent", "Global river flooding"),
    (TEMPORAL, "ssp370"): ("ISIMIP river flood extent", "Global river flooding"),
    (RASTER, "past"): ("Historical fire frequency", "Global wildfire"),
    (TEMPORAL, "burned"): ("Annual burned area fraction", "Global wildfire"),
    (TEMPORAL, "season"): ("Fire season with observed burning", "Global wildfire"),
    (TEMPORAL, "weather"): ("Extreme fire weather", "Global wildfire"),
    (TEMPORAL, "fuel"): ("Fire fuel load", "Global wildfire"),
    (RASTER, "heat"): ("Dangerous heat days", "Global extreme heat"),
    (RASTER, "shaking"): ("Ground shaking hazard", "Global earthquakes"),
    (VECTOR, "vents"): ("Confirmed eruptions", "Global volcanoes"),
    (RASTER, "local"): ("Months with a detected burn", "Regional wildfire"),
    (RASTER, "slides"): ("Rainfall-triggered landslides", "Near-global landslides"),
    (VECTOR, "unknown"): ("Flood observations", "Unverified river flooding"),
}

# Score against the complete inventory, independent of match order and budgets.
FLOODS = {
    (RASTER, "10-ssp245"),
    (RASTER, "10-ssp585"),
    (RASTER, "30-ssp245"),
    (RASTER, "30-ssp585"),
    (RASTER, "100-ssp245"),
    (RASTER, "100-ssp585"),
    (TEMPORAL, "past"),
    (TEMPORAL, "ssp126"),
    (TEMPORAL, "ssp370"),
}
FIRES = {
    (RASTER, "past"),
    (TEMPORAL, "burned"),
    (TEMPORAL, "season"),
    (TEMPORAL, "weather"),
    (TEMPORAL, "fuel"),
}
HAZARDS = {
    "river flooding": FLOODS,
    "wildfire": FIRES,
    "extreme heat": {(RASTER, "heat")},
    "earthquakes": {(RASTER, "shaking")},
    "volcanoes": {(VECTOR, "vents")},
}


@dataclass
class InventoryTurn:
    """One completed Ask turn and the evidence available for its final reply."""

    question: str
    answer: AskAnswer
    fetched: set[CatalogIdentity]
    evidence: set[CatalogIdentity]
    calls: int


def search_results(inputs: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Read only the lookup results that survived the adviser's input budget.

    Args:
        inputs: Messages in the current outbound model request.

    Returns:
        Search pages in order, including lookups repacked for a final reply.
    """
    pages = []
    for item in inputs:
        if item.get("type") == "function_call_output":
            pages.append(json.loads(item["output"]))
        elif item.get("content", "").startswith("Lookup search_catalog("):
            pages.append(json.loads(item["content"].split(") returned: ", 1)[1]))
    return pages


def scripted_summary(pages: list[dict[str, Any]], concise: bool) -> str:
    """Cite the global entries supplied in the final request, grouped by hazard.

    Args:
        pages: Search results available to the simulated provider.
        concise: Omit dataset titles for the counts-only follow-up.

    Returns:
        A total and one line per hazard using this turn's citation codes.
    """
    groups: dict[str, dict[str, str]] = {}
    for page in pages:
        for match in page["matches"]:
            scope, _, hazard = (match.get("description") or "").partition(" ")
            if scope == "Global":
                entries = groups.setdefault(hazard, {})
                entries[match["reference"]] = match["title"]
    lines = [f"{sum(map(len, groups.values()))} datasets"]
    for hazard, matches in groups.items():
        citations = " ".join(
            f"[[{ref}]]" if concise else f"{title} [[{ref}]]"
            for ref, title in matches.items()
        )
        lines.append(f"- {hazard} ({len(matches)}) {citations}")
    return "\n".join(lines)


def title_matches(title: str, predicate: dict[str, Any]) -> bool:
    """Evaluate the fixture's literal search against its only indexed field.

    Args:
        title: Dataset title in the synthetic Catalog.
        predicate: CQL2 search for words within a phrase or alternative phrases.

    Returns:
        Whether any phrase has all its words in the title.
    """
    clauses = predicate["args"]
    if predicate["op"] == "like":
        return clauses[1]["args"][0].strip("%") in title.lower()
    combine = {"and": all, "or": any}[predicate["op"]]
    return combine(title_matches(title, clause) for clause in clauses)


async def run_inventory(
    question: str,
    terms: tuple[str | list[str], ...],
    catalog: dict[CatalogIdentity, tuple[str, str]] = CATALOG,
    history: tuple[AskMessage, ...] = (),
    *,
    semantic: bool = False,
    context_tokens: int = AskSettings.context_tokens,
) -> InventoryTurn:
    """Send one question through Ask with a fixed search plan and no network.

    Args:
        question: Current question, sent separately from earlier answers.
        terms: Queries in order. Lists combine alternatives and an empty query
            lists the Catalog.
        catalog: Synthetic identities mapped to public titles and descriptions.
        history: Earlier messages and bounded citation hints from this map.
        semantic: Ask for related datasets alongside each literal search.
        context_tokens: Request budget shared by discovery and the provider.

    Returns:
        Verified answer, fetched and retained identities and provider call count.
    """
    remaining = iter(terms)
    fetched: set[CatalogIdentity] = set()
    evidence: set[CatalogIdentity] = set()
    reservations: list[str | None] = []

    def transport(request: httpx2.Request) -> httpx2.Response:
        """Serve one Catalog page or one scripted Responses event.

        Args:
            request: Actual HTTP request assembled by discovery or the adviser.

        Returns:
            The requested page, a lookup call or a grouped answer with citations.
        """
        body = json.loads(request.content)
        if request.url.host == "catalog":
            assert request.url.path == "/search"
            rows = [
                {
                    "collection": collection,
                    "id": item_id,
                    "properties": {"title": title, "description": description},
                }
                for (collection, item_id), (title, description) in catalog.items()
                if ("filter" not in body or title_matches(title, body["filter"]))
                and ("ids" not in body or item_id in body["ids"])
                and ("collections" not in body or collection in body["collections"])
            ]
            start = int(body.get("token", 0))
            end = start + body["limit"]
            fetched.update((row["collection"], row["id"]) for row in rows[start:end])
            links = (
                [{"rel": "next", "body": {"token": str(end)}}]
                if end < len(rows)
                else []
            )
            return httpx2.Response(
                200, json={"features": rows[start:end], "links": links}
            )

        assert len(request.content) + body["max_output_tokens"] + 1024 <= context_tokens
        if semantic:
            assert "semantic=true" in body["input"][0]["content"]
        if len(reservations) == 1:
            assert body["input"][-1]["content"] == question
            assert body["input"][1:-2] == [
                {"role": message.role, "content": message.text} for message in history
            ]
        pages = search_results(body["input"])
        if pages:
            assert "error" not in pages[-1], pages[-1]
        cursor = pages[-1]["next_cursor"] if pages else None
        args = {"cursor": cursor} if cursor else {"query": next(remaining, None)}
        if semantic and not cursor:
            args["semantic"] = True
        if body["tool_choice"] != "none" and None not in args.values():
            output = {
                "type": "function_call",
                "call_id": str(len(reservations)),
                "name": "search_catalog",
                "arguments": json.dumps(args),
            }
        else:
            evidence.update(
                (m["collection"], m["id"]) for page in pages for m in page["matches"]
            )
            summary = scripted_summary(pages, concise=bool(history))
            output = {
                "type": "message",
                "content": [{"type": "output_text", "text": summary}],
            }
        event = {
            "type": "response.completed",
            "response": {"status": "completed", "output": [output]},
        }
        return httpx2.Response(200, content=f"data: {json.dumps(event)}\n\n")

    workspace = AskWorkspace(run_models=False, map_tool_ids=[])
    async with httpx2.AsyncClient(transport=httpx2.MockTransport(transport)) as client:
        discovery = AskDiscovery(
            workspace,
            client,
            "http://catalog",
            ToolDirectory(AsyncMock(), map_tools=MAP_TOOLS),
            AskUploadPolicy(7, 10, 10, 1, 10),
            context_tokens=context_tokens,
        )
        turn = AskQuestion(
            question=question, workspace=workspace, history=list(history)
        )
        discovery.note_shown_datasets(turn.history)
        adviser = AskAdviser(
            AskSettings("test", "test", 100, context_tokens=context_tokens),
            client,
            reservations.append,
        )
        (reply,) = [
            update
            async for update in adviser.stream_answer(
                turn, None, discovery.tool_inventory, discovery.functions()
            )
        ]
        assert isinstance(reply, AskAnswer)
        return InventoryTurn(
            question,
            discovery.cited_answer(reply),
            fetched,
            evidence,
            len(reservations),
        )


def check_inventory(
    turn: InventoryTurn,
    expected: dict[str, set[CatalogIdentity]],
    *,
    allowed_missing: frozenset[CatalogIdentity] = frozenset(),
) -> None:
    """Report retrieval and answer coverage and verify every displayed group.

    Args:
        turn: Completed reply using the benchmark's fixed count and bullet format.
        expected: Independently specified Catalog identities per hazard.
        allowed_missing: Known gap at the end of the oversized inventory.

    Raises:
        AssertionError: A total, citation, group or expected identity differs.
    """
    wanted = set.union(*expected.values())
    refs = [(ref.collection, ref.id) for ref in turn.answer.references]
    found = set(refs)
    correct = len(found & wanted)
    total, *lines = turn.answer.answer.splitlines()
    precision = f"{correct}/{len(found)}" if found else "undefined"
    print(
        f"\n{turn.question} | {turn.calls} calls | "
        f"fetched {len(wanted & turn.fetched)}/{len(wanted)} | "
        f"evidence {len(wanted & turn.evidence)}/{len(wanted)} | "
        f"recall {correct}/{len(wanted)} | precision {precision} | "
        f"reported {total} | "
        f"missing {sorted(wanted - found)} | unexpected {sorted(found - wanted)}"
    )
    assert total == f"{len(found)} datasets", "Total disagrees with citations"
    assert len(refs) == len(found)
    assert not found - wanted, "Unexpected datasets"
    assert wanted - found <= allowed_missing, "Missing datasets"
    assert found <= turn.evidence <= turn.fetched
    assert len(lines) == len(expected)
    displayed = {}
    for line in lines:
        group = re.fullmatch(r"- (.+?) \((\d+)\) (.+)", line)
        assert group
        hazard, count, citations = group.groups()
        positions = re.findall(r"\[(\d+)\]", citations)
        assert all(1 <= int(position) <= len(refs) for position in positions)
        items = {refs[int(position) - 1] for position in positions}
        assert int(count) == len(items) == len(positions), "Wrong group count"
        displayed[hazard] = items
    assert displayed == {group: items & found for group, items in expected.items()}


def test_river_flood_inventory() -> None:
    """Include later-page ISIMIP scenarios even when they have identical titles."""
    turn = asyncio.run(
        run_inventory("List all global river flood datasets.", ("flood",))
    )
    check_inventory(turn, {"river flooding": FLOODS})


def test_wildfire_inventory() -> None:
    """Combine fire and burned-area results, counting the shared season once."""
    question = "List global fire risk and burned area datasets."
    turn = asyncio.run(run_inventory(question, ("fire", "burn")))
    check_inventory(turn, {"wildfire": FIRES})
    combined = asyncio.run(run_inventory(question, (["fire", "burn"],)))
    check_inventory(combined, {"wildfire": FIRES})
    assert combined.calls == 2 and turn.calls == 3
    assert combined.evidence == turn.evidence == FIRES | {(RASTER, "local")}

    # A page of common regional hits pushes the burned-area data onto page two.
    crowded = {
        **{
            (RASTER, f"local-{i}"): ("Fire weather", "Regional wildfire")
            for i in range(8)
        },
        **CATALOG,
    }
    paged = asyncio.run(
        run_inventory(question, (["fire", "burn"],), crowded, context_tokens=32768)
    )
    check_inventory(paged, {"wildfire": FIRES})
    assert paged.calls == 3


def test_wildfire_counts() -> None:
    """Distinguish the number of distinct matches from each term's count."""

    def catalog(request: httpx2.Request) -> httpx2.Response:
        """Return matching public titles for an exact inventory.

        Args:
            request: Catalog query generated for the requested terms.

        Returns:
            One complete page of matching datasets.
        """
        predicate = json.loads(request.content)["filter"]
        rows = [
            {"collection": collection, "id": key, "properties": {"title": title}}
            for (collection, key), (title, _) in CATALOG.items()
            if title_matches(title, predicate)
        ]
        return httpx2.Response(200, json={"features": rows, "links": []})

    async def exercise() -> None:
        """Count the shared fire season once in the union and once per term."""
        async with httpx2.AsyncClient(
            transport=httpx2.MockTransport(catalog)
        ) as client:
            discovery = AskDiscovery(
                AskWorkspace(),
                client,
                "http://catalog",
                ToolDirectory(AsyncMock(), map_tools=MAP_TOOLS),
                AskUploadPolicy(7, 10, 10, 1, 10),
            )
            for query, expected in ((["fire", "burn"], 6), ("fire", 4), ("burn", 3)):
                counts = await discovery.search(
                    SearchDatasets(query=query, group_by="kind")
                )
                assert counts["total"] == expected

    asyncio.run(exercise())


def test_global_hazards_followup() -> None:
    """Keep global hazards and counts when a short follow-up reverses result order."""
    question = "Which datasets cover disaster risks globally?"
    first = asyncio.run(run_inventory(question, ("",)))
    check_inventory(first, HAZARDS)
    history = (
        AskMessage(role="user", text=question),
        AskMessage(
            role="assistant",
            text=first.answer.answer,
            datasets=[
                ShownDataset(collection=ref.collection, id=ref.id, position=i)
                for i, ref in enumerate(first.answer.references[:8], 1)
            ],
        ),
    )
    second = asyncio.run(
        run_inventory(
            "Just give me the counts by risk in bullets.",
            ("",),
            dict(reversed(CATALOG.items())),
            history,
        )
    )
    check_inventory(second, HAZARDS)
    assert "ISIMIP" in first.answer.answer
    assert "ISIMIP" not in second.answer.answer


BIODIVERSITY_THREATS = {
    "human pressure": {(RASTER, "hmi")},
    "habitat change": {(TEMPORAL, "loss"), (RASTER, "patches")},
    "biodiversity": {(VECTOR, "protected")},
    "bird diversity": {(RASTER, "richness")},
}
WETLAND_RESTORATION = {
    "wetlands": {(TEMPORAL, "drained"), (VECTOR, "mangroves")},
    "hydrology": {(TEMPORAL, "water")},
    "soils": {(RASTER, "hydric")},
    "land use": {(RASTER, "cover")},
}


@pytest.mark.parametrize(
    "query, expected",
    [
        ("disaster risk", HAZARDS),
        ("risk layers", HAZARDS),
        (
            "climate resilience",
            {
                key: HAZARDS[key]
                for key in ("river flooding", "wildfire", "extreme heat")
            },
        ),
        (
            "food security",
            {
                "agriculture": {(RASTER, "maize"), (VECTOR, "canals")},
                "soil moisture": {(TEMPORAL, "moisture")},
            },
        ),
        (
            "water security",
            {
                "hydrology": {
                    (TEMPORAL, "streamflow"),
                    (VECTOR, "intakes"),
                    (TEMPORAL, "water"),
                },
                "pollution": {("eolab-described-nonspatial", "quality")},
            },
        ),
        ("biodiversity threats", BIODIVERSITY_THREATS),
        ("threats to biodiversity", BIODIVERSITY_THREATS),
        ("wetland restoration", WETLAND_RESTORATION),
        ("restoration of wetlands", WETLAND_RESTORATION),
        ("inundation", {"river flooding": FLOODS}),
        ("burned area", {"wildfire": FIRES}),
        ("burned areas", {"wildfire": FIRES}),
        ("flood risk", {"river flooding": FLOODS}),
    ],
)
def test_concept_search_coverage(
    query: str, expected: dict[str, set[CatalogIdentity]]
) -> None:
    """Measure incremental recall and false positives on identical public metadata.

    Args:
        query: Wording that only some relevant records use literally.
        expected: Independently labeled global data, grouped by hazard.
    """
    catalog = {
        key: value for key, value in CATALOG.items() if value[1].startswith("Global")
    }
    catalog.update(
        {
            (VECTOR, "museums"): ("Museum attendance", "Global tourism"),
            (RASTER, "signal"): ("Mobile signal strength", "Global communications"),
            (VECTOR, "footprints"): ("Building floor area", "Global buildings"),
            (VECTOR, "protected"): ("Protected areas", "Global biodiversity"),
            (VECTOR, "temperature-plot"): (
                "Population heat map",
                "Global demographics",
            ),
            (RASTER, "maize"): ("Crop yields", "Global agriculture"),
            (VECTOR, "canals"): ("Irrigation canals", "Global agriculture"),
            (TEMPORAL, "moisture"): ("Root zone water content", "Global soil moisture"),
            (TEMPORAL, "streamflow"): ("Mean river discharge", "Global hydrology"),
            (VECTOR, "intakes"): ("Water withdrawal permits", "Global hydrology"),
            ("eolab-described-nonspatial", "quality"): (
                "River contamination",
                "Global pollution",
            ),
            (VECTOR, "network"): ("Network security events", "Global infrastructure"),
            (RASTER, "hmi"): ("Human Modification Index", "Global human pressure"),
            (TEMPORAL, "loss"): ("Annual forest loss", "Global habitat change"),
            (RASTER, "patches"): ("Habitat fragmentation", "Global habitat change"),
            (RASTER, "richness"): ("Bird species richness", "Global bird diversity"),
            (TEMPORAL, "drained"): ("Historical wetland loss", "Global wetlands"),
            (VECTOR, "mangroves"): ("Mangrove extent", "Global wetlands"),
            (TEMPORAL, "water"): ("Surface water availability", "Global hydrology"),
            (RASTER, "hydric"): ("Hydric soils", "Global soils"),
            (RASTER, "cover"): ("Current land cover", "Global land use"),
            (VECTOR, "buildings"): ("Building restoration permits", "Global buildings"),
            (VECTOR, "alerts"): ("Network threats", "Global infrastructure"),
        }
    )
    question = f"Find global datasets about {query}."
    budget = 12_000 if query == "food security" else AskSettings.context_tokens
    literal = asyncio.run(
        run_inventory(question, (query,), catalog, context_tokens=budget)
    )
    hybrid = asyncio.run(
        run_inventory(question, (query,), catalog, semantic=True, context_tokens=budget)
    )
    wanted = set.union(*expected.values())
    print(
        f"\n{query} | keyword {len(literal.evidence & wanted)}/{len(wanted)} | "
        f"hybrid {len(hybrid.evidence & wanted)}/{len(wanted)} | "
        f"unrelated {len(hybrid.evidence - wanted)}"
    )
    assert literal.evidence == (
        {(TEMPORAL, "burned")} if query == "burned area" else set()
    )
    assert hybrid.evidence == wanted
    assert hybrid.calls == literal.calls == 2
    check_inventory(hybrid, expected)


def test_related_hazards_need_more_than_shared_keywords_or_modifiers() -> None:
    """Keep useful suggestions when hazards share a climate model or a word."""
    index = CatalogConceptIndex()
    climate = ["climate change", "CMIP6"]
    index.add(
        (RASTER, "heat"),
        ["Dangerous heat days"],
        [["dangerous heat", "heat stress", "wet bulb temperature", *climate]],
    )
    index.add((RASTER, "wave"), ["Heatwave days per year"], [])
    index.add((RASTER, "bulb"), ["Wet-bulb globe temperature"], [])
    peak = "Hottest-day temperature, 2081–2100"
    index.add((RASTER, "peak"), [peak], [["CMIP6"]])
    index.add((RASTER, "change"), [f"Change in {peak}"], [["CMIP6"]])
    index.add((VECTOR, "population"), ["Population heat map"], [])
    index.add((VECTOR, "wet"), ["Wet season rainfall"], [])
    index.add((VECTOR, "stress"), ["Tree stress"], [])
    index.add((VECTOR, "gauges"), ["River gauges"], [])
    index.add((VECTOR, "stations"), ["Weather stations"], [])
    index.add((TEMPORAL, "extent"), ["River inundation extent"], [])
    index.add((TEMPORAL, "burn"), ["Annual burned area"], [])
    index.add((TEMPORAL, "fire"), ["Fire season length"], [["fire weather", *climate]])
    floods = frozenset(key for key in FLOODS if key[0] == RASTER)
    for identity in floods:
        index.add(identity, CATALOG[identity], [["flooding", *climate]])

    heat_hits = frozenset({(RASTER, "heat"), (RASTER, "bulb")})
    suggestions = index.rank(
        ("dangerous heat", "heat stress", "wet bulb"), None, heat_hits
    )
    peak_hits = frozenset({(RASTER, "peak"), (RASTER, "change")})
    assert set(suggestions) == {(RASTER, "wave"), *peak_hits}
    assert index.rank((peak,), RASTER, peak_hits) == []
    assert index.rank(("river flood",), None, floods) == [(TEMPORAL, "extent")]
    assert set(index.rank(("fire weather",), None, frozenset())) == {
        (TEMPORAL, "fire"),
        (TEMPORAL, "burn"),
    }
    assert set(index.rank(("hazards",), None, frozenset())) == {
        *floods,
        (RASTER, "heat"),
        (RASTER, "wave"),
        (TEMPORAL, "extent"),
        (TEMPORAL, "fire"),
        (TEMPORAL, "burn"),
    }


def test_large_inventory() -> None:
    """Measure the seven-page baseline without making incomplete coverage mandatory."""
    catalog = {
        (RASTER, str(i)): (f"Flood {i}", "Global river flooding") for i in range(1, 58)
    }
    turn = asyncio.run(
        run_inventory("List every global flood dataset.", ("flood",), catalog)
    )
    check_inventory(
        turn,
        {"river flooding": set(catalog)},
        allowed_missing=frozenset({(RASTER, "57")}),
    )


def test_detect_inconsistent_answers(capsys: pytest.CaptureFixture[str]) -> None:
    """Check that missing hazards, incorrect counts and substitutions score poorly.

    Args:
        capsys: Separate deliberately faulty responses from the baseline report.
    """
    partial = asyncio.run(
        run_inventory("List global disaster risks.", ("flood", "fire", "burn"))
    )
    with pytest.raises(AssertionError, match="Missing datasets"):
        check_inventory(partial, HAZARDS)
    report = capsys.readouterr().out
    assert "recall 14/17" in report
    assert all(item in report for item in ("heat", "shaking", "vents"))

    turn = asyncio.run(run_inventory("Show global river floods.", ("flood",)))
    reply = turn.answer
    original = reply.answer
    reply.answer = original.replace("9 datasets", "8 datasets")
    with pytest.raises(AssertionError, match="Total disagrees"):
        check_inventory(turn, {"river flooding": FLOODS})
    reply.answer = original.replace("(9)", "(8)")
    with pytest.raises(AssertionError, match="Wrong group count"):
        check_inventory(turn, {"river flooding": FLOODS})
    reply.answer = original
    reply.references[-1] = reply.references[-1].model_copy(
        update={"collection": VECTOR, "id": "unknown"}
    )
    with pytest.raises(AssertionError, match="Unexpected datasets"):
        check_inventory(turn, {"river flooding": FLOODS})
    assert "precision 8/9" in capsys.readouterr().out

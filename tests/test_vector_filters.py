"""Exercise vector filter semantics, exact reads, authorization, and delivery."""

import asyncio
from contextlib import closing
from functools import partial
from pathlib import Path
import sqlite3
from threading import Event
from typing import Any
from unittest.mock import patch
from xml.etree import ElementTree as ET

import fiona
import httpx2
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from pydantic import ValidationError

from eolab_app.catalog.geopackage import build_stac_items
from eolab_app.execution.request_workers import (
    CpuLimitedRequestSlots,
    NativeReadStop,
    run_worker_read,
)
from eolab_app.rendering.errors import PublishedLayerChangedError
from eolab_app.rendering.render_queue import GeoServerRenderQueue
from eolab_app.diagnostics.tracker import GetMapRequestTracker
from eolab_app.routes.wms_proxy import create_wms_proxy_router
from eolab_app.routes.vectors import create_vector_feature
from eolab_app.vector import fields as field_reader_module
from eolab_app.vector.assessment import VectorAssessmentFinalizer
from eolab_app.vector.errors import VectorConflictError
from eolab_app.vector.fields import OgrVectorFieldReader
from eolab_app.vector.filters import (
    OGC, SLD, CatalogVectorFilterRequest, VectorFilter, VectorFilterCount,
    filter_ecql, filter_vector_sld, matches_filter, validate_filter,
)
from eolab_app.vector.models import (
    CatalogVectorRequest,
    PublishedVector,
    ResolvedVectorSource,
)
from eolab_app.vector.ports import VectorFieldReader
from eolab_app.vector.publication import VectorPublicationService
from eolab_app.vector.sources import MountedVectorResolver, PublishedVectorRegistry
from eolab_app.vector.styles import build_vector_sld, default_vector_style
from eolab_app.vector.wms_authorization import resolve_focus_id
from eolab_jobs.scheduling import RequestSlots
from raster_source_support import LocalReadSlots
from tests.test_vector_assessment import RecordingVectorAssessor, compatible_reader
from tests.test_vector_categories import assessed_category_item
from tests.test_vector_publication import StaticCatalog, RecordingPublisher


def predicate(*rules, match="all", enabled=True):
    """Construct a bounded test predicate.

    Args:
        *rules: Field/operator/value triples.
        match: Boolean group mode.
        enabled: Whether the rule set restricts the view.

    Returns:
        Validated structural filter model.
    """
    return VectorFilter(enabled=enabled, match=match, rules=[
        {"field": field, "operator": operator, "value": value}
        for field, operator, value in rules
    ])


def context(
    tmp_path: Path,
    reader: VectorFieldReader | None = None,
    *,
    count_slots: RequestSlots | None = None,
    queue_capacity: int = 32,
    queue_wait_seconds: float = 30,
) -> tuple[
    VectorPublicationService,
    PublishedVectorRegistry,
    dict[str, Any],
    PublishedVector,
    Path,
]:
    """Publish a real assessed fixture through the vector application boundary.

    Args:
        tmp_path: Isolated mounted source root.
        reader: Optional bounded reader override.
        count_slots: Controlled or real shared capacity for native count misses.
        queue_capacity: Maximum allowed queue length for count misses.
        queue_wait_seconds: Time allowed for a count to start before reporting timeout.

    Returns:
        Service, registry, authoritative Item, publication, and source path.
    """
    item, path = assessed_category_item(tmp_path)
    registry = PublishedVectorRegistry()
    service = VectorPublicationService(
        StaticCatalog(item),
        MountedVectorResolver(tmp_path),
        RecordingPublisher(),
        registry,
        field_reader=reader or OgrVectorFieldReader(),
        count_slots=count_slots if count_slots is not None else LocalReadSlots(2),
        filter_count_queue_capacity=queue_capacity,
        filter_count_queue_wait_seconds=queue_wait_seconds,
    )
    publication = asyncio.run(service.publish(CatalogVectorRequest(
        collectionId=item["collection"], itemId=item["id"],
    )))
    return service, registry, item, publication, path


def request_for(item, candidate):
    """Build a browser-safe request for an authoritative fixture.

    Args:
        item: Assessed Catalog Item.
        candidate: Bounded rule builder state.

    Returns:
        Public filter request with no source path.
    """
    return CatalogVectorFilterRequest(collectionId=item["collection"], itemId=item["id"], filter=candidate)


def test_boolean_groups_nulls_literal_text_and_disabled_rules():
    """Keep logical/null behavior explicit and treat expression-like text literally."""
    fields = {"year": "int", "mag": "float", "name": "str", "ok": "bool", "date": "date"}
    candidate = validate_filter(predicate(("year", "gt", 2020), ("mag", "ge", 5)), fields)
    assert matches_filter(candidate, {"year": 2021, "mag": 5})
    assert not matches_filter(candidate, {"year": 2020, "mag": 9})
    assert not matches_filter(candidate, {"year": 2021, "mag": None})
    assert matches_filter(candidate.model_copy(update={"enabled": False}), {})
    assert matches_filter(predicate(("year", "gt", 2020), ("mag", "missing", None), match="any"), {"year": 1990})
    assert not matches_filter(predicate(("name", "ne", "A")), {"name": None})
    literal = "O'Brien %_ *? AND year > 2020"
    text = validate_filter(predicate(("name", "contains", literal)), fields)
    assert matches_filter(text, {"name": f"prefix {literal} suffix"})
    assert not matches_filter(text, {"name": literal.lower()})
    assert "O''Brien" in filter_ecql(text)
    assert "strIndexOf" in filter_ecql(text)
    assert matches_filter(validate_filter(predicate(("ok", "eq", False)), fields), {"ok": False})
    assert matches_filter(validate_filter(predicate(("date", "gt", "2020-01-01")), fields), {"date": "2021-01-01"})


@pytest.mark.parametrize("rule", [
    ("absent", "eq", 1), ("year", "contains", "2"), ("year", "eq", "2020"),
    ("year", "eq", True), ("name", "gt", "A"), ("ok", "eq", "true"),
    ("date", "eq", "2021-02-30"), ("year", "missing", 0),
])
def test_catalog_rejects_unknown_fields_and_type_mismatches(rule):
    """Reject incompatible rules before any rendering or count.

    Args:
        rule: Invalid Catalog comparison triple.
    """
    with pytest.raises(VectorConflictError):
        validate_filter(predicate(rule), {"year": "int", "name": "str", "ok": "bool", "date": "date"})


def test_public_filter_contract_rejects_expressions_unbounded_input_and_nonfinite_values():
    """Reject executable extensions, unsafe numbers, control text, and excess rules."""
    for value in [float("inf"), float("nan"), 2**54, "a" * 257, "a\x00b"]:
        with pytest.raises(ValidationError):
            predicate(("field", "eq", value))
    with pytest.raises(ValidationError):
        VectorFilter(expression="year > 2020")
    with pytest.raises(ValidationError):
        predicate(*[("year", "gt", 2020)] * 13)
    quoted = predicate(('strange"field', "eq", "' OR INCLUDE"))
    assert '"strange""field"' in filter_ecql(quoted)
    assert "''' OR INCLUDE'" in filter_ecql(quoted)


def _count_at_deadline(
    source: ResolvedVectorSource, candidate: VectorFilter, stop: Event
) -> VectorFilterCount:
    """Count a real GeoPackage with the first feature arriving at the deadline.

    Args:
        source: Mounted fixture with eight features.
        candidate: Numeric and category rules that require an OGR scan.
        stop: Cancellation event received by the worker.

    Returns:
        The count reported when the scan runs out of time.
    """
    with patch.object(field_reader_module, "monotonic", side_effect=(0.0, 20.0)):
        return OgrVectorFieldReader().count_filter(source, candidate, 8, stop)


def test_exact_counts_and_partial_counts_share_bounded_field_reader(tmp_path: Path) -> None:
    """Count the complete source, omit partial numbers, and honor cancellation.

    Args:
        tmp_path: Isolated vector source fixture root.
    """
    item, _ = assessed_category_item(tmp_path)
    source = MountedVectorResolver(tmp_path).resolve(item)
    reader = OgrVectorFieldReader()
    candidate = predicate(("category", "eq", "A"), ("score", "ge", 1))
    exact = reader.count_filter(source, candidate, 8, Event())
    assert exact == VectorFilterCount(matched=2, total=8, complete=True)
    assert reader.count_filter(source, candidate, 4, Event()) == VectorFilterCount()
    cancel = Event(); cancel.set()
    assert reader.count_filter(source, candidate, 8, cancel) == VectorFilterCount()
    assert reader.count_filter(source, predicate(("observed", "ge", "2026-08-01")), 8, Event()).matched == 8

    async def count_in_worker() -> VectorFilterCount:
        """Run the deadline case through the same process boundary as a deployed read."""
        slots = CpuLimitedRequestSlots(LocalReadSlots(1), (frozenset(),))
        stop = NativeReadStop()
        try:
            async with slots.acquire("vector.filter-count.v1", None):
                return await run_worker_read(_count_at_deadline, source, candidate, stop)
        finally:
            stop.set()
            await slots.close()

    assert asyncio.run(count_in_worker()) == VectorFilterCount()


def test_filtered_publications_are_isolated_current_bounded_and_style_preserving(
    tmp_path: Path,
) -> None:
    """Keep base authorization unchanged and expire evicted filter aliases.

    Args:
        tmp_path: Isolated assessed mounted source.
    """
    service, registry, item, publication, path = context(tmp_path)
    candidate = predicate(("score", "ge", 1))
    applied = asyncio.run(service.apply_filter(request_for(item, candidate)))
    other = asyncio.run(service.apply_filter(request_for(item, predicate(("score", "ge", 2)))))
    assert applied.layerName != other.layerName != publication.layer_name
    assert registry.require_current(publication.layer_name).filter is None
    authorization = registry.require_current(applied.layerName)
    assert authorization.filter == candidate
    assert authorization.upstream_layer_name == publication.layer_name
    assert authorization.is_style_authorized(publication.style_name)
    document = authorization.build_composite_sld(applied.layerName, publication.style_name, None,
        publication.style.model_dump(by_alias=True), 1)
    root = ET.fromstring(document)
    assert root.find(f"{{{SLD}}}NamedLayer/{{{SLD}}}Name").text == publication.layer_name
    assert all(rule.find(f"{{{OGC}}}Filter") is not None for rule in root.iter(f"{{{SLD}}}Rule"))
    result = asyncio.run(service.count_filter(request_for(item, candidate)))
    assert result == VectorFilterCount(matched=5, total=8, complete=True)
    assert asyncio.run(service.count_filter(request_for(item, candidate))) == result
    disabled = asyncio.run(service.apply_filter(request_for(item, candidate.model_copy(update={"enabled": False}))))
    assert disabled.layerName == publication.layer_name
    for number in range(257):
        registry.authorize_filter(publication.layer_name, predicate(("score", "ge", number + 1000)))
    with pytest.raises(PublishedLayerChangedError, match="expired"):
        registry.require_current(other.layerName)
    current = registry.authorize_filter(publication.layer_name, candidate)
    path.touch()
    assert registry.require_current(current).filter == candidate
    assert asyncio.run(service.count_filter(request_for(item, candidate))) == result


def test_selection_intersects_category_else_rules_and_label_rules():
    """Preserve the category complement and restrict the independent label rule."""
    document = f'''<sld:StyledLayerDescriptor xmlns:sld="{SLD}" xmlns:ogc="{OGC}">
      <sld:NamedLayer><sld:UserStyle><sld:FeatureTypeStyle>
      <sld:Rule><sld:Name>A</sld:Name><ogc:Filter><ogc:PropertyIsEqualTo><ogc:PropertyName>category</ogc:PropertyName><ogc:Literal>A</ogc:Literal></ogc:PropertyIsEqualTo></ogc:Filter><sld:PolygonSymbolizer/></sld:Rule>
      <sld:Rule><sld:Name>Other</sld:Name><sld:ElseFilter/><sld:PolygonSymbolizer/></sld:Rule>
      </sld:FeatureTypeStyle><sld:FeatureTypeStyle><sld:Rule><sld:Name>Label</sld:Name><sld:TextSymbolizer/></sld:Rule></sld:FeatureTypeStyle>
      </sld:UserStyle></sld:NamedLayer></sld:StyledLayerDescriptor>'''.encode()
    root = ET.fromstring(filter_vector_sld(document, predicate(("score", "gt", 1))))
    rules = list(root.iter(f"{{{SLD}}}Rule"))
    assert len(rules) == 3
    assert all(rule.find(f"{{{OGC}}}Filter") is not None for rule in rules)
    assert rules[1].find(f"{{{SLD}}}ElseFilter") is None
    assert rules[1].find(f"{{{OGC}}}Filter/{{{OGC}}}And/{{{OGC}}}Not/{{{OGC}}}PropertyIsEqualTo") is not None
    assert [child.tag for child in rules[2]] == [f"{{{SLD}}}Name", f"{{{OGC}}}Filter", f"{{{SLD}}}TextSymbolizer"]


def test_filter_wms_boundary_translates_render_inspection_and_highlight(tmp_path):
    """Apply one server-owned predicate through the real restricted WMS route.

    Args:
        tmp_path: Isolated assessed vector fixture.
    """
    service, registry, item, publication, _ = context(tmp_path)
    applied = asyncio.run(service.apply_filter(request_for(item, predicate(("score", "ge", 1)))))
    captured = []

    def upstream(request):
        """Record authorized requests without allowing arbitrary filter input.

        Args:
            request: Internal GeoServer HTTP request.

        Returns:
            Bounded test map or feature information response.
        """
        captured.append(dict(request.url.params))
        if request.url.params.get("request") == "GetFeatureInfo":
            return httpx2.Response(200, json={"type": "FeatureCollection", "features": []})
        return httpx2.Response(200, content=b"png", headers={"content-type": "image/png"})

    app = FastAPI()
    client = httpx2.AsyncClient(transport=httpx2.MockTransport(upstream))
    app.include_router(create_wms_proxy_router(
        client, "http://geoserver/geoserver", (registry,), GetMapRequestTracker(2), GeoServerRenderQueue(2),
        resolve_focus_id=partial(resolve_focus_id, slots=LocalReadSlots(1)),
    ))
    params = {"service": "WMS", "version": "1.1.1", "request": "GetMap", "layers": applied.layerName,
        "styles": publication.style_name, "srs": "EPSG:4326", "bbox": "-1,-1,2,2", "width": "256", "height": "256", "format": "image/png", "tiled": "true"}
    with TestClient(app) as browser:
        assert browser.get("/geoserver/eolab/wms", params=params).status_code == 200
        assert captured[-1]["layers"] == publication.layer_name
        assert "tiled" not in captured[-1]
        assert '"score" >= 1' in captured[-1]["cql_filter"]
        info = {**params, "request": "GetFeatureInfo", "query_layers": applied.layerName, "info_format": "application/json", "feature_count": "5", "x": "128", "y": "128"}
        info.pop("tiled")
        assert browser.get("/geoserver/eolab/wms", params=info).status_code == 200
        assert captured[-1]["query_layers"] == publication.layer_name
        assert browser.get("/geoserver/eolab/wms", params={**params, "styles": "vector-highlight-polygon", "featureid": "categories.1"}).status_code == 200
        assert "AND IN ('categories.1')" in captured[-1]["cql_filter"]
        assert "featureid" not in captured[-1]
        active = {**params, "styles": "vector-focus-polygon", "featureid": "9007199254740993"}
        assert browser.get("/geoserver/eolab/wms", params=active).status_code == 200
        assert '"score" >= 1' in captured[-1]["cql_filter"]
        assert "eolabFeatureInRanges('9007199254740993')" in captured[-1]["cql_filter"]
        assert "featureid" not in captured[-1]
        for invalid in ("categories.1", "01", "9223372036854775808"):
            assert browser.get("/geoserver/eolab/wms", params={**active, "featureid": invalid}).status_code == 400
        assert browser.get("/geoserver/eolab/wms", params={**params, "cql_filter": "INCLUDE"}).status_code == 400
    asyncio.run(client.aclose())


def test_count_cancellation_holds_capacity_until_worker_exits(tmp_path: Path) -> None:
    """Keep the canceled caller and reader slot waiting until native work exits.

    Args:
        tmp_path: Isolated mounted source fixture.
    """
    started, release = Event(), Event()

    class BlockingReader:
        """Simulate a reader inside a bounded native read when canceled."""

        def count_filter(
            self,
            source: ResolvedVectorSource,
            candidate: VectorFilter,
            feature_limit: int,
            cancel_event: Event,
        ) -> VectorFilterCount:
            """Retain the worker until the controlled native read completes.

            Args:
                source: Authorized source.
                candidate: Validated filter.
                feature_limit: Bounded row count.
                cancel_event: Cooperative cancellation signal.

            Returns:
                Unavailable count after cancellation.
            """
            started.set()
            release.wait(3)
            assert cancel_event.is_set()
            return VectorFilterCount()

    slots = LocalReadSlots(1)
    service, _, item, _, _ = context(tmp_path, BlockingReader(), count_slots=slots)
    request = request_for(item, predicate(("score", "ge", 1)))

    async def exercise() -> None:
        """Cancel the HTTP owner and verify a second caller cannot start a scan.

        Returns:
            None after the worker has released its held slot.
        """
        task = asyncio.create_task(service.count_filter(request))
        assert await asyncio.to_thread(started.wait, 2)
        task.cancel()
        await asyncio.sleep(0.05)
        assert not task.done()
        waiting = asyncio.create_task(service.count_filter(request))
        await asyncio.sleep(0.05)
        assert not waiting.done() and slots.waiting["vector.filter-count.v1"] == 1
        waiting.cancel()
        with pytest.raises(asyncio.CancelledError):
            await waiting
        assert not task.done()
        release.set()
        with pytest.raises(asyncio.CancelledError):
            await task

    asyncio.run(exercise())


def test_filter_routes_validate_catalog_fields_and_return_exact_counts(tmp_path):
    """Exercise thin HTTP filter/count delivery with the production vector owner.

    Args:
        tmp_path: Isolated assessed source fixture.
    """
    service, registry, item, _, _ = context(tmp_path)
    app = FastAPI()
    app.include_router(create_vector_feature(None, service, None, registry).router)
    body = request_for(item, predicate(("score", "ge", 1))).model_dump(by_alias=True, mode="json")
    with TestClient(app) as browser:
        applied = browser.post("/api/vector-rendering/filters", json=body)
        assert applied.status_code == 200
        assert applied.json()["layerName"].startswith("eolab:filtered-")
        count = browser.post("/api/vector-rendering/filter-counts", json=body)
        assert count.status_code == 200
        assert count.json() == {"matched": 5, "total": 8, "complete": True}
        outside = {"type": "Polygon", "coordinates": [[[90, 10], [91, 10], [91, 11], [90, 10]]]}
        for membership in ({"featureIds": []}, {"featureIds": ["7"]}, {"lasso": outside}):
            for endpoint in ("filters", "filter-counts"):
                response = browser.post(f"/api/vector-rendering/{endpoint}", json={**body, "filter": membership})
                assert response.status_code == 422, (endpoint, membership, response.json())
        assert browser.post("/api/vector-rendering/filters", json={**body, "path": "/tmp/other.gpkg"}).status_code == 422
        body["filter"]["rules"][0]["field"] = "untrusted_field"
        assert browser.post("/api/vector-rendering/filters", json=body).status_code == 409


def test_catalog_text_filter_counts_geopackage_above_row_limit(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Return the exact case-sensitive match count beyond a million original rows.

    Args:
        tmp_path: Isolated mount where the original GeoPackage is admitted.
        monkeypatch: Advances the field reader's clock during an uncached query.
    """
    path = tmp_path / "pad-counts.gpkg"
    with fiona.open(
        path,
        "w",
        driver="GPKG",
        layer="pad_managers",
        crs="EPSG:4326",
        schema={"geometry": "Point", "properties": {"Mang_Type": "str:16"}},
        SPATIAL_INDEX="NO",
    ) as dataset:
        dataset.write(
            {
                "geometry": {"type": "Point", "coordinates": (1, 2)},
                "properties": {"Mang_Type": "FED"},
            }
        )
    with closing(sqlite3.connect(path)) as database, database:
        database.execute("""
            WITH RECURSIVE rows(n) AS (
                VALUES (2) UNION ALL SELECT n + 1 FROM rows WHERE n < 1000003
            )
            INSERT INTO pad_managers (Mang_Type)
            SELECT CASE n
                WHEN 2 THEN 'fed'
                WHEN 3 THEN 'FED '
                WHEN 4 THEN NULL
                WHEN 5 THEN 'FED' || char(0) || 'trailing bytes'
                WHEN 6 THEN CAST('FED' AS BLOB)
                WHEN 1000003 THEN 'FED'
                ELSE 'STATE'
            END FROM rows
            """)

    resolver = MountedVectorResolver(tmp_path)
    item = asyncio.run(
        VectorAssessmentFinalizer(
            resolver, RecordingVectorAssessor(compatible_reader("point"))
        ).finalize(build_stac_items(tmp_path, path)[0])
    )
    registry = PublishedVectorRegistry()
    service = VectorPublicationService(
        StaticCatalog(item),
        resolver,
        RecordingPublisher(),
        registry,
        field_reader=OgrVectorFieldReader(),
        count_slots=LocalReadSlots(2),
    )
    app = FastAPI()
    app.include_router(create_vector_feature(None, service, None, registry).router)
    source = {"collectionId": item["collection"], "itemId": item["id"]}
    body = request_for(item, predicate(("Mang_Type", "eq", "FED"))).model_dump(
        by_alias=True, mode="json"
    )
    with TestClient(app) as browser:
        published = browser.post("/api/vector-rendering/layers", json=source)
        assert published.status_code == 200
        count = browser.post("/api/vector-rendering/filter-counts", json=body)
        assert count.status_code == 200
        assert count.json() == {"matched": 4, "total": 1_000_003, "complete": True}

        body["filter"]["rules"][0]["value"] = "Absent's category"
        with monkeypatch.context() as expired:
            before_deadline = iter([0.0] * 10)
            expired.setattr(
                field_reader_module,
                "monotonic",
                lambda: next(before_deadline, 21.0),
            )
            timed_out = browser.post("/api/vector-rendering/filter-counts", json=body)
        assert timed_out.status_code == 200
        assert timed_out.json() == {"matched": None, "total": None, "complete": False}

        retry = browser.post("/api/vector-rendering/filter-counts", json=body)
        assert retry.status_code == 200
        assert retry.json() == {"matched": 0, "total": 1_000_003, "complete": True}

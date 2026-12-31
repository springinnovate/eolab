"""Preserve admitted study metadata through the existing vector assessment route."""

import asyncio
from copy import deepcopy
from pathlib import Path
from typing import Any
from unittest.mock import AsyncMock

from fastapi import FastAPI
from fastapi.testclient import TestClient
import pytest
import yaml

from eolab_app.catalog.asset_access import ASSET_SOURCE_KEY
from eolab_app.catalog.descriptors import DESCRIPTOR_SOURCE_KEY
from eolab_app.routes.vectors import create_vector_feature
from eolab_app.vector.assessment import (
    VectorAssessmentFinalizer,
    VectorAssessmentService,
)
from eolab_app.vector.errors import VectorConflictError
from eolab_app.vector.metadata import get_catalog_vector_layer
from eolab_app.vector.models import CatalogVectorRequest, VECTOR_RENDERING_METADATA_KEY
from eolab_app.vector.sources import MountedVectorResolver, PublishedVectorRegistry
from tests.catalog_support import RecordingCatalogWriter
from tests.test_catalog_descriptors import scan
from tests.test_vector_assessment import (
    MemoryVectorCatalog,
    RecordingVectorAssessor,
    compatible_reader,
    write_geopackage,
)


def admitted_vector(
    tmp_path: Path, writer: RecordingCatalogWriter
) -> tuple[dict[str, Any], Path]:
    """Admit a real GeoPackage with a paper and a local supporting table.

    Args:
        tmp_path: Source mount used by admission and the existing vector reader.
        writer: Catalog retaining the scanned Item for reassessment or rescan.

    Returns:
        Stored Item with public identity links/private source records, and the
        descriptor path whose later edits must not affect reassessment.
    """
    path = tmp_path / "survey.gpkg"
    write_geopackage(path, "selected")
    (tmp_path / "methods.csv").write_text("method,count\nsurvey,0\n", encoding="utf-8")
    document = {
        "schema": "eolab/item/v1",
        "id": "survey-study",
        "kind": "vector",
        "primary_asset": "data",
        "source": {"format": "geopackage", "layer": "selected"},
        "temporal": {
            "mode": "interval",
            "start_datetime": "2020-01-01T00:00:00Z",
            "end_datetime": "2020-12-31T23:59:59Z",
        },
        "metadata": {
            "title": "Admitted survey",
            "description": None,
            "keywords": ["forest"],
            "license": "CC-BY-4.0",
            "publications": [{"id": "paper-1", "title": "Admitted paper"}],
            "annotations": {"reviewed": False, "count": 0, "unknown": None},
        },
        "assets": {
            "data": {
                "location": "local",
                "path": path.name,
                "media_type": "application/geopackage+sqlite3",
                "roles": ["data"],
                "metadata": {
                    "title": "Survey layer",
                    "description": None,
                    "annotations": {"layer_note": "Admitted layer annotation"},
                },
            },
            "methods": {
                "location": "local",
                "path": "methods.csv",
                "media_type": "text/csv",
                "roles": ["metadata"],
                "metadata": {
                    "title": "Methods table",
                    "annotations": {"units": "samples"},
                },
            },
            "paper": {
                "location": "external",
                "href": "https://example.org/paper",
                "media_type": "text/html",
                "roles": ["metadata"],
                "metadata": {"title": "Publication source"},
            },
        },
    }
    descriptor_path = tmp_path / "survey.eolab.yaml"
    descriptor_path.write_text(yaml.safe_dump(document), encoding="utf-8")
    assert scan(tmp_path, writer)["failed"] == 0
    (item,) = writer.write_session.items.values()
    return item, descriptor_path


def assessment_service(
    tmp_path: Path, item: dict[str, Any]
) -> tuple[VectorAssessmentService, MemoryVectorCatalog, RecordingVectorAssessor]:
    """Construct the existing source/reader/assessment path with a recording catalog.

    Args:
        tmp_path: Authorized source mount.
        item: Last admitted Item returned by the catalog.

    Returns:
        Service, rendering decision recorder, and deployed-reader recorder.
    """
    catalog = MemoryVectorCatalog(item)
    resolver = MountedVectorResolver(tmp_path)
    assessor = RecordingVectorAssessor(compatible_reader("polygon"))
    finalizer = VectorAssessmentFinalizer(resolver, assessor)
    service = VectorAssessmentService(catalog, finalizer)
    return service, catalog, assessor


@pytest.mark.parametrize("count", [999, None], ids=["stale", "missing"])
def test_only_a_catalog_scan_repairs_the_admitted_feature_count(
    tmp_path: Path, count: int | None
) -> None:
    """Preserve the admitted study through reassessment and repair it on rescan.

    Args:
        tmp_path: Isolated source mount.
        count: Stale count, or None to remove the stored count.
    """
    writer = RecordingCatalogWriter()
    item, descriptor_path = admitted_vector(tmp_path, writer)
    inventory = item["properties"].pop("eolab:vector-field-values")
    if count is None:
        del item["properties"]["table:row_count"]
    else:
        item["properties"]["table:row_count"] = count
    original = deepcopy(item)
    descriptor = descriptor_path.read_bytes()
    descriptor_path.write_text("invalid: changed since the last scan", encoding="utf-8")
    service, catalog, assessor = assessment_service(tmp_path, item)
    request = CatalogVectorRequest(collectionId=item["collection"], itemId=item["id"])

    result = asyncio.run(service.assess(request))

    assert item == original
    assert result["id"] == item["id"]
    assert result["collection"] == item["collection"]
    assert result["properties"].get("table:row_count") == count
    rendering = result["properties"][VECTOR_RENDERING_METADATA_KEY]
    assert rendering is catalog.assessment
    assert rendering["eligible"] is True
    assert result["properties"] == {
        **original["properties"],
        VECTOR_RENDERING_METADATA_KEY: rendering,
    }
    assert result["assets"] == original["assets"]
    assert result["properties"]["title"] == "Admitted survey"
    assert "description" not in result["properties"]
    assert "description" not in result["assets"]["data"]
    source = MountedVectorResolver(tmp_path).resolve(result)
    assert source.source_path == (tmp_path / "survey.gpkg").resolve()
    assert assessor.requests == [("geopackage", source.source_path, "selected")]
    if count is None:
        with pytest.raises(VectorConflictError, match="Scan folders"):
            get_catalog_vector_layer(result, source, "Visualization")

    descriptor_path.write_bytes(descriptor)
    key = item["collection"], item["id"]
    item["properties"][VECTOR_RENDERING_METADATA_KEY] = catalog.assessment
    assert scan(tmp_path, writer)["failed"] == 0
    repaired = writer.write_session.items[key]["properties"]
    assert repaired["table:row_count"] == 1
    assert repaired["eolab:vector-field-values"] == inventory


@pytest.mark.parametrize("invalid_source", [False, True])
def test_assessment_route_hides_private_records_for_valid_and_invalid_sources(
    tmp_path: Path, invalid_source: bool
) -> None:
    """Return study metadata and public links on both assessment outcomes.

    Args:
        tmp_path: Isolated source mount.
        invalid_source: Whether to take the invalid-source assessment fallback.
    """
    item, _ = admitted_vector(tmp_path, RecordingCatalogWriter())
    if invalid_source:
        item["assets"]["data"][ASSET_SOURCE_KEY] = None
    service, catalog, _ = assessment_service(tmp_path, item)
    feature = create_vector_feature(
        service, AsyncMock(), AsyncMock(), PublishedVectorRegistry()
    )
    app = FastAPI()
    app.include_router(feature.router)
    response = TestClient(app).post(
        "/api/vector-rendering/assessments",
        json={"collectionId": item["collection"], "itemId": item["id"]},
    )

    assert response.status_code == 200
    public = response.json()
    assert (
        public["properties"]["eolab:metadata"] == item["properties"]["eolab:metadata"]
    )
    assert public["assets"]["data"]["href"] == item["assets"]["data"]["href"]
    assert DESCRIPTOR_SOURCE_KEY not in public["assets"]
    assert ASSET_SOURCE_KEY not in response.text
    assert "eolab:vector-field-values" not in response.text
    assert str(tmp_path) not in response.text
    assert "file://" not in response.text
    assert DESCRIPTOR_SOURCE_KEY in catalog.item["assets"]
    assert ASSET_SOURCE_KEY in catalog.item["assets"]["data"]
    assert public["properties"][VECTOR_RENDERING_METADATA_KEY] == catalog.assessment
    assert (
        public["properties"][VECTOR_RENDERING_METADATA_KEY]["eligible"]
        is not invalid_source
    )

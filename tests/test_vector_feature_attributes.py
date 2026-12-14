"""Check exact scalar observations from original sources without display geometry."""

import asyncio
import sqlite3
from contextlib import closing
from dataclasses import replace
from functools import partial
from pathlib import Path
from typing import Any

import fiona
import httpx2
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from osgeo import gdal, ogr
from shapely.affinity import translate
from shapely.geometry import LineString, MultiLineString, Polygon, box, mapping

from catalog_selection_support import FixtureCatalog
from raster_source_support import LocalReadSlots
from eolab_app.attribute_filter import VectorFilter
from eolab_app.bounded_vector import VectorReadLimits
from eolab_app.calculated_fields import CalculatedField
from eolab_app.catalog_selection import (
    CatalogSelection,
    ResolvedCatalogSelection,
)
from eolab_app.execution.bounded_process import ProcessResultWriter
from eolab_app.feature_intersection import iter_original_features, match_features
from eolab_app.routes.vector_sampling import create_vector_sampling_router
from eolab_app.source_files import SourceFileError
from eolab_app.vector import feature_attributes, lasso, selection_operation
from eolab_app.vector.errors import VectorConflictError
from eolab_app.vector.feature_attributes import (
    FeatureAttributesRequest,
    collect_feature_attributes,
    read_feature_attributes,
)
from eolab_app.vector.models import ResolvedVectorSource
from eolab_app.vector.sampling import VectorSamplingService
from eolab_jobs.scheduling import RequestQueueFull
from tests.test_raster_source_access import _vector_result_sampler


@pytest.mark.parametrize(
    "geometry",
    [
        box(0, 8, 0.5, 10),
        LineString([(0, 8), (0.5, 10)]),
        MultiLineString([[(0, 8), (0.25, 8)], [(0.5, 9), (0.5, 10)]]),
    ],
    ids=["basin", "road", "multipart-road"],
)
def test_indexed_geographic_features_return_the_bounds_of_each_authorized_row(
    tmp_path: Path, geometry: Polygon | LineString | MultiLineString
) -> None:
    """Return each selected feature's full bounds even when IDs arrive out of order.

    Args:
        tmp_path: Directory for the indexed WGS84 GeoPackage.
        geometry: Basin or road to repeat at three distinct longitudes.
    """
    path = tmp_path / "features.gpkg"
    with fiona.open(
        path,
        "w",
        driver="GPKG",
        layer="features",
        crs="EPSG:4326",
        schema={"geometry": geometry.geom_type, "properties": {"n": "int"}},
    ) as dataset:
        for index in range(3):
            dataset.write(
                {
                    "properties": {"n": index},
                    "geometry": mapping(translate(geometry, xoff=index)),
                }
            )
    selection = CatalogSelection(
        collectionId="eolab-mounted-vectors",
        itemId="features",
        layerName="features",
        assetKey="data",
        filter=VectorFilter(),
    )
    source = ResolvedCatalogSelection(selection, path, "GPKG", None)
    rows = collect_feature_attributes(source, (3, 1), VectorReadLimits()).model_dump(
        mode="json"
    )["features"]
    assert [(row["id"], row.get("bbox")) for row in rows] == [
        ("3", [2, 8, 2.5, 10]),
        ("1", [0, 8, 0.5, 10]),
    ]


@pytest.fixture(scope="module", params=["GPKG", "GPKG-wide-ids", "ESRI Shapefile"])
def original_features(
    tmp_path_factory: pytest.TempPathFactory, request: pytest.FixtureRequest
) -> tuple[ResolvedVectorSource, tuple[int, ...]]:
    """Write three distinguishable features with their exact native IDs.

    Args:
        tmp_path_factory: Provides a separate directory for each original.
        request: Supported native format and feature ID variant.

    Returns:
        Read-only source descriptor and its native IDs in original order.
    """
    is_gpkg = request.param.startswith("GPKG")
    ids = (
        (-(2**53 + 1), 2**31, 2**53 + 1)
        if request.param == "GPKG-wide-ids"
        else (-7, 2, 3) if is_gpkg else (0, 1, 2)
    )
    directory = tmp_path_factory.mktemp("feature-attributes")
    path = directory / ("features.gpkg" if is_gpkg else "features.shp")
    with fiona.open(
        path,
        "w",
        driver="GPKG" if is_gpkg else "ESRI Shapefile",
        layer="features",
        crs="EPSG:3857",
        encoding="UTF-8",
        schema={
            "geometry": "Polygon",
            "properties": {
                "label": "str",
                "x": "float",
                "y": "float",
                "count": "int64",
                "parcel": "int64",
            },
        },
        SPATIAL_INDEX="NO",
    ) as dataset:
        for index, (label, x, y) in enumerate(
            [("First CO2", 1.25, 4.0), ("Second CO2", 2.5, None), ("Café", -3.0, 0.5)]
        ):
            dataset.write(
                {
                    "geometry": mapping(box(index * 1000, 0, index * 1000 + 100, 100)),
                    "properties": {
                        "label": label,
                        "x": x,
                        "y": y,
                        "count": 2**40 + index,
                        "parcel": (2**53, 2**53 + 1, -(2**53 + 1))[index],
                    },
                }
            )
    if is_gpkg:
        with closing(sqlite3.connect(path)) as database, database:
            for previous_id, native_id in enumerate(ids, 1):
                database.execute(
                    "UPDATE features SET fid = ? WHERE fid = ?",
                    (native_id, previous_id),
                )
    original = ResolvedVectorSource(
        "mounted",
        "geopackage" if is_gpkg else "shapefile",
        path,
        "data",
        "features",
    )
    return original, ids


@pytest.fixture
def source(
    original_features: tuple[ResolvedVectorSource, tuple[int, ...]],
) -> tuple[VectorSamplingService, ResolvedCatalogSelection, tuple[int, ...]]:
    """Authorize the original features with a new sampling service and calculated field.

    Args:
        original_features: Immutable native layer and its ordered feature IDs.

    Returns:
        Per-test service, authorized selection and native IDs.
    """
    layer, ids = original_features
    catalog = FixtureCatalog(layer)
    service = VectorSamplingService(catalog, catalog, attribute_slots=LocalReadSlots(1))
    selection = CatalogSelection(
        collectionId="eolab-mounted-vectors",
        itemId="features",
        assetKey="data",
        layerName="features",
        filter=VectorFilter(),
        calculatedFields=(CalculatedField(name="product", expression="'x' * 'y'"),),
    )
    original = asyncio.run(service.resolve_for_sampling(selection))
    return service, original, ids


def test_http_rows_preserve_identity_values_order_and_exact_filters(
    source: tuple[VectorSamplingService, ResolvedCatalogSelection, tuple[int, ...]],
) -> None:
    """Return the same X/Y pairs and nulls under their own native identities.

    Args:
        source: Three original features and their authorized Catalog service.
    """
    service, original, ids = source
    wire_ids = tuple(str(feature_id) for feature_id in ids)
    app = FastAPI()
    app.include_router(create_vector_sampling_router(service))
    selection = original.selection.model_dump(mode="json", by_alias=True)
    matches = match_features(
        original, {}, VectorFilter(), required_area=box(-1, -1, 1, 1)
    )
    selected_ids = [str(feature_id) for feature_id in sorted(matches.ids)]
    assert selected_ids == list(wire_ids)
    with TestClient(app) as client:
        round_trip = client.post(
            "/api/vector-sampling/features",
            json={"selection": selection, "featureIds": selected_ids},
        )
        assert round_trip.status_code == 200, round_trip.text
        assert [row["id"] for row in round_trip.json()["features"]] == list(wire_ids)
        response = client.post(
            "/api/vector-sampling/features",
            json={
                "selection": selection,
                "featureIds": [wire_ids[2], wire_ids[0], wire_ids[1]],
            },
        )
        assert response.status_code == 200, response.text
        assert response.json()["features"][0]["id"] == str(ids[2])
        assert response.json() == {
            "selection": selection,
            "features": [
                {
                    "id": wire_ids[2],
                    "properties": {
                        "label": "Café",
                        "x": -3.0,
                        "y": 0.5,
                        "count": 2**40 + 2,
                        "parcel": {"integer": "-9007199254740993"},
                        "product": -1.5,
                    },
                },
                {
                    "id": wire_ids[0],
                    "properties": {
                        "label": "First CO2",
                        "x": 1.25,
                        "y": 4.0,
                        "count": 2**40,
                        "parcel": {"integer": "9007199254740992"},
                        "product": 5.0,
                    },
                },
                {
                    "id": wire_ids[1],
                    "properties": {
                        "label": "Second CO2",
                        "x": 2.5,
                        "y": None,
                        "count": 2**40 + 1,
                        "parcel": {"integer": "9007199254740993"},
                        "product": None,
                    },
                },
            ],
        }
        assert str(original.path) not in response.text
        filtered = {
            **selection,
            "filter": {
                "match": "any",
                "rules": [
                    {"field": "product", "operator": "gt", "value": 0},
                    {"field": "label", "operator": "eq", "value": "Café"},
                ],
            },
        }
        allowed = client.post(
            "/api/vector-sampling/features",
            json={"selection": filtered, "featureIds": [wire_ids[2], wire_ids[0]]},
        )
        assert allowed.status_code == 200, allowed.text
        assert [row["id"] for row in allowed.json()["features"]] == [
            wire_ids[2],
            wire_ids[0],
        ]
        map_ids = tuple(str(fid + 1) for fid in ids) if original.driver == "ESRI Shapefile" else wire_ids
        map_pick = client.post(
            "/api/vector-sampling/features",
            json={"selection": filtered, "featureIds": [map_ids[2], map_ids[0]], "idSource": "map"},
        )
        assert map_pick.status_code == 200, map_pick.text
        assert map_pick.json()["features"] == allowed.json()["features"]
        excluded = client.post(
            "/api/vector-sampling/features",
            json={"selection": filtered, "featureIds": [map_ids[1]], "idSource": "map"},
        )
        assert excluded.status_code == 409 and "features" not in excluded.json()
        for requested_ids, expected_rows in [("allMatching", allowed.json()["features"]), ([], [])]:
            matching = client.post(
                "/api/vector-sampling/features",
                json={"selection": filtered, "featureIds": requested_ids},
            )
            assert matching.status_code == 200, matching.text
            assert sorted(matching.json()["features"], key=lambda row: row["id"]) == sorted(
                expected_rows, key=lambda row: row["id"]
            )
        for requested in [list(wire_ids), ["99999"]]:
            denied = client.post(
                "/api/vector-sampling/features",
                json={"selection": filtered, "featureIds": requested},
            )
            assert denied.status_code == 409 and "features" not in denied.json()
        for invalid in [
            [True],
            [1.5],
            [1],
            ["01"],
            ["+1"],
            ["-0"],
            ["bad"],
            [str(-(2**63) - 1)],
            [str(2**63)],
            [wire_ids[0], wire_ids[0]],
        ]:
            assert (
                client.post(
                    "/api/vector-sampling/features",
                    json={"selection": selection, "featureIds": invalid},
                ).status_code
                == 422
            )
        assert (
            client.post(
                "/api/vector-sampling/features",
                json={
                    "selection": {**selection, "path": "untrusted.gpkg"},
                    "featureIds": [],
                },
            ).status_code
            == 422
        )


def test_http_round_trip_preserves_native_ids_outside_javascript_integer_range(
    source: tuple[VectorSamplingService, ResolvedCatalogSelection, tuple[int, ...]],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Check complete scalar rows and exact IDs across both public feature-reading routes.

    Args:
        source: Original projected features, including signed-64-bit GeoPackage IDs.
        monkeypatch: Share the fixture Catalog with the worker and omit optional outlines.
    """
    service, original, ids = source
    app = FastAPI()
    slots = LocalReadSlots(1)

    async def open_original(
        client: httpx2.AsyncClient,
        inputs: selection_operation.SelectionMeasurementInput,
    ) -> ResolvedCatalogSelection:
        """Resolve the worker's path-free descriptor through the fixture Catalog.

        Args:
            client: Internal worker connection, supplied by the production reader.
            inputs: The source description authorized for this job.

        Returns:
            Fixture original with its applied predicate and calculated fields.
        """
        return await service.resolve_for_sampling(inputs.selection)

    async def run_job(token: str, execution_seconds: int) -> None:
        """Deliver the real comparison and attributes through the private worker routes.

        Args:
            token: One-request credential held by the feature selection service.
            execution_seconds: Outer native deadline supplied by the service.
        """
        async with (
            asyncio.timeout(10),
            slots.acquire("vector.lasso", None),
            httpx2.AsyncClient(
                mounts={"http://app:8000": httpx2.ASGITransport(app=app)},
                trust_env=False,
            ) as client,
        ):
            await selection_operation.deliver_intersection_result(
                client, selection_operation.ComparisonInput(spatialRead=token)
            )

    monkeypatch.setattr(selection_operation, "_open_job_selection", open_original)
    monkeypatch.setattr(lasso, "MAX_DISPLAY_COORDINATES", 0)
    reader = VectorSamplingService(
        service.catalog,
        service.resolver,
        comparison_executor=run_job,
        attribute_slots=slots,
    )
    app.include_router(create_vector_sampling_router(reader))
    selection = original.selection.model_dump(mode="json", by_alias=True)
    with TestClient(app) as client:
        picked = client.post(
            "/api/vector-sampling/lasso",
            json={"selection": selection, "polygon": mapping(box(-1, -1, 1, 1))},
        )
        assert picked.status_code == 200, picked.text
        result = picked.json()
        assert result["matched"] == 3
        assert result["featureIds"] == [str(fid) for fid in ids]
        assert result["geometry"] is None
        inspected = client.post(
            "/api/vector-sampling/features",
            json={"selection": selection, "featureIds": result["featureIds"]},
        )
        assert inspected.status_code == 200, inspected.text
        assert result["features"] == inspected.json()["features"]
        assert [row["properties"]["x"] for row in result["features"]] == [
            1.25,
            2.5,
            -3.0,
        ]
        assert result["features"][-1]["properties"]["parcel"] == {
            "integer": "-9007199254740993"
        }


def test_attribute_reader_does_not_decode_geometry(
    source: tuple[VectorSamplingService, ResolvedCatalogSelection, tuple[int, ...]],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Observe native records with geometry omitted and a late ID under a one-row budget.

    Args:
        source: Authorized original features, including projected polygons.
        monkeypatch: Instrument the real native random-access read.
    """
    _service, original, ids = source
    from osgeo import ogr

    get_feature = ogr.Layer.GetFeature
    visited: list[int] = []

    def read_without_geometry(collection: ogr.Layer, feature_id: int) -> ogr.Feature:
        """Observe the native result before the consumer can discard its geometry.

        Args:
            collection: Open native source with geometry disabled.
            feature_id: Exact requested native ID.

        Returns:
            Original record with no decoded geometry.
        """
        feature = get_feature(collection, feature_id)
        assert feature.GetGeometryRef() is None
        visited.append(feature_id)
        return feature

    monkeypatch.setattr(ogr.Layer, "GetFeature", read_without_geometry)
    assert (
        tuple(
            row[0]
            for row in iter_original_features(original, None, None, read_geometry=False)
        )
        == ids
    )
    rows = list(
        iter_original_features(
            original,
            VectorReadLimits(features=1, coordinates_per_feature=1),
            None,
            feature_ids=(ids[-1],),
            read_geometry=False,
        )
    )
    assert visited == [ids[-1]]
    assert (
        rows[0][0] == ids[-1] and rows[0][1]["product"] == -1.5 and rows[0][2] is None
    )


def test_scalar_attributes_preserve_booleans_dates_and_missing_numbers(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Keep native and JSON scalars, filter JSON nulls, and omit nonscalar values.

    Args:
        tmp_path: Original GeoPackage directory.
        monkeypatch: Observe whether reading binary fields allocates a hex string.
    """
    path = tmp_path / "scalars.gpkg"
    with fiona.open(
        path,
        "w",
        driver="GPKG",
        layer="scalars",
        crs="EPSG:4326",
        schema={
            "geometry": "Point",
            "properties": {
                "flag": "bool",
                "missing": "float",
                "infinite": "float",
                "date": "date",
                "blob": "bytes",
                "empty_blob": "bytes",
                "null_blob": "bytes",
            },
        },
    ) as dataset:
        dataset.write(
            {
                "geometry": None,
                "properties": {
                    "flag": True,
                    "missing": float("nan"),
                    "infinite": float("inf"),
                    "date": "2026-11-23",
                    "blob": b"binary data",
                    "empty_blob": b"",
                    "null_blob": None,
                },
            }
        )
    json_values = {
        "json_null": "null",
        "json_number": "2.5",
        "json_boolean": "true",
        "json_string": '"001"',
        "json_object": '{"value":7}',
        "json_array": "[1,2]",
    }
    with (
        gdal.ExceptionMgr(),
        ogr.ExceptionMgr(),
        gdal.OpenEx(str(path), gdal.OF_VECTOR | gdal.OF_UPDATE) as dataset,
    ):
        layer = dataset.GetLayerByName("scalars")
        for name in json_values:
            field = ogr.FieldDefn(name, ogr.OFTString)
            field.SetSubType(ogr.OFSTJSON)
            layer.CreateField(field)
        layer.CreateField(ogr.FieldDefn("text", ogr.OFTString))
        feature = layer.GetFeature(1)
        for name, value in json_values.items():
            feature.SetField(name, value)
        feature.SetField("text", '{"keep":"text"}')
        layer.SetFeature(feature)
    catalog = FixtureCatalog(
        ResolvedVectorSource("mounted", "geopackage", path, "data", "scalars")
    )
    service = VectorSamplingService(catalog, catalog, attribute_slots=LocalReadSlots(1))
    selection = CatalogSelection(
        collectionId="eolab-mounted-vectors",
        itemId="scalars",
        assetKey="data",
        layerName="scalars",
        filter=VectorFilter(),
    )
    result = asyncio.run(
        service.read_feature_attributes(
            FeatureAttributesRequest(selection=selection, featureIds=("1",))
        )
    )
    assert result.features[0].properties == {
        "flag": True,
        "missing": None,
        "infinite": None,
        "date": "2026-11-23",
        "null_blob": None,
        "text": '{"keep":"text"}',
        "json_null": None,
        "json_number": 2.5,
        "json_boolean": True,
        "json_string": "001",
    }
    assert result.features[0].properties["flag"] is True
    assert result.features[0].properties["json_boolean"] is True
    binary_fields_read_as_text = []
    get_field_as_string = ogr.Feature.GetFieldAsString

    def record_string_read(feature: ogr.Feature, index: int) -> str:
        """Record any hex copy produced by the real native accessor.

        Args:
            feature: Original row containing null, empty and populated binary fields.
            index: Native field index being read as text.

        Returns:
            Text from the original GDAL accessor.
        """
        if feature.GetFieldType(index) == ogr.OFTBinary:
            binary_fields_read_as_text.append(feature.GetFieldDefnRef(index).GetName())
        return get_field_as_string(feature, index)

    monkeypatch.setattr(ogr.Feature, "GetFieldAsString", record_string_read)
    original = asyncio.run(service.resolve_for_sampling(selection))
    raw_features = list(
        iter_original_features(
            original, None, None, feature_ids=(1,), read_geometry=False
        )
    )
    properties = raw_features[0][1]
    assert properties["blob"] == b"binary data"
    assert properties["empty_blob"] == b""
    assert properties["null_blob"] is None
    assert binary_fields_read_as_text == []
    for operator, expected_ids in [("present", []), ("missing", [1])]:
        predicate = VectorFilter.model_validate(
            {"rules": [{"field": "json_null", "operator": operator}]}
        )
        original = asyncio.run(
            service.resolve_for_sampling(
                selection.model_copy(update={"filter": predicate})
            )
        )
        assert [
            fid
            for fid, _, _ in iter_original_features(
                original, None, None, feature_ids=(1,), read_geometry=False
            )
        ] == expected_ids


def _read_with_byte_budget(
    byte_limit: int,
    writer: ProcessResultWriter,
    target: ResolvedCatalogSelection,
    feature_ids: tuple[int, ...],
    limits: VectorReadLimits,
    map_ids: bool = False,
) -> None:
    """Run the attribute worker with a fixture-sized response budget in its child.

    Args:
        byte_limit: Maximum encoded response size for this read.
        writer: Supervised process result pipe.
        target: Authorized original vector layer.
        feature_ids: Requested native IDs in response order.
        map_ids: Whether to resolve display IDs to their original records.
        limits: Ordinary interactive limits, including the child's memory limit.
    """
    feature_attributes.MAX_FEATURE_ATTRIBUTE_BYTES = byte_limit
    feature_attributes._read_feature_attributes(writer, target, feature_ids, limits, map_ids)


@pytest.mark.parametrize("failure", ["output", "wire-bytes", "features", "deadline"])
def test_failed_attribute_reads_never_return_partial_rows(
    source: tuple[VectorSamplingService, ResolvedCatalogSelection, tuple[int, ...]],
    monkeypatch: pytest.MonkeyPatch,
    failure: str,
) -> None:
    """Reject a complete read when its owning interactive budget cannot be met.

    Args:
        source: Authorized source with three requested rows.
        monkeypatch: Reduce only the relevant read budget.
        failure: The resource boundary exhausted by this case.
    """
    service, original, ids = source

    # A worker's address-space limit must never apply to pytest or its HTTP threads.
    monkeypatch.setattr(
        feature_attributes,
        "_limit_memory",
        lambda _: pytest.fail(
            "The attribute worker applied its memory limit in pytest"
        ),
    )

    if failure == "wire-bytes":
        app = FastAPI()
        app.include_router(create_vector_sampling_router(service))
        selection = original.selection.model_dump(mode="json", by_alias=True)
        selection["filter"] = {
            "rules": [{"field": "x", "operator": "gt", "value": 1e-5}]
        }
        payload = {"selection": selection, "featureIds": [str(ids[0])]}
        with TestClient(app) as client:
            response = client.post("/api/vector-sampling/features", json=payload)
            assert response.status_code == 200, response.text
            size = len(response.content)
            monkeypatch.setattr(
                feature_attributes,
                "_read_feature_attributes",
                partial(_read_with_byte_budget, size),
            )
            assert (
                client.post("/api/vector-sampling/features", json=payload).content
                == response.content
            )
            monkeypatch.setattr(
                feature_attributes,
                "_read_feature_attributes",
                partial(_read_with_byte_budget, size - 1),
            )
            too_large = client.post("/api/vector-sampling/features", json=payload)
            assert too_large.status_code == 409
            assert "too much attribute data" in too_large.json()["detail"]
        return
    if failure == "output":
        monkeypatch.setattr(
            feature_attributes,
            "_read_feature_attributes",
            partial(_read_with_byte_budget, 1),
        )
        message = "too much attribute data"
    elif failure == "features":
        monkeypatch.setattr(
            feature_attributes, "VectorReadLimits", lambda: VectorReadLimits(features=1)
        )
        last_match = match_features(original, {}, VectorFilter(), required_area=box(0.0179, -0.001, 0.019, 0.002))
        assert last_match.ids == {ids[-1]}
        matched = asyncio.run(read_feature_attributes(replace(original, matches=last_match), None, LocalReadSlots(1)))
        assert [(row.id, row.properties["product"]) for row in matched.features] == [(str(ids[-1]), -1.5)]
        message = "interactive feature limit"
    else:
        monkeypatch.setattr(
            feature_attributes,
            "VectorReadLimits",
            lambda: VectorReadLimits(seconds=1e-6),
        )
        message = "took too long"
    with pytest.raises(VectorConflictError, match=message):
        asyncio.run(read_feature_attributes(original, ids, LocalReadSlots(1)))


def test_result_attributes_keep_ownership_expiry_and_cancellation(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Keep the result lease until cancelled native work has stopped.

    Args:
        tmp_path: Original result file and controlled source authority.
        monkeypatch: Pause supervised work while observing the real lease owner.
    """
    slots = LocalReadSlots(1)
    service, authority, selection = _vector_result_sampler(
        tmp_path, attribute_slots=slots
    )
    request = FeatureAttributesRequest(selection=selection, featureIds=("1",))

    async def exercise() -> None:
        """Read a real result, reject other owners, and cancel under its live lease."""
        result = await service.read_feature_attributes(request, "owner")
        assert result.features[0].id == "1" and not authority.leases
        map_request = FeatureAttributesRequest(selection=selection, featureIds=("1",), idSource="map")
        assert (await service.read_feature_attributes(map_request, "owner")).features == result.features
        with pytest.raises(SourceFileError):
            await service.read_feature_attributes(map_request, "other")
        with pytest.raises(SourceFileError):
            await service.read_feature_attributes(request, "other")
        authority.ready = False
        with pytest.raises(SourceFileError):
            await service.read_feature_attributes(request, "owner")
        authority.ready = True
        entered, cleaning, finished = asyncio.Event(), asyncio.Event(), asyncio.Event()

        async with slots.acquire("occupied", None), asyncio.timeout(10):
            waiting = asyncio.create_task(
                service.read_feature_attributes(request, "owner")
            )
            while not slots.waiting["vector.feature-attributes.v1"]:
                await asyncio.sleep(0.01)
            assert authority.leases
            waiting.cancel()
            with pytest.raises(asyncio.CancelledError):
                await waiting
            assert not authority.leases

        async def supervised_read(*args: Any) -> None:
            """Delay cancellation completion while the source lease must remain live.

            Args:
                args: Production process target, arguments, and deadline.

            Raises:
                asyncio.CancelledError: After the controlled native cleanup completes.
            """
            entered.set()
            try:
                await asyncio.Event().wait()
            finally:
                cleaning.set()
                await finished.wait()
                assert authority.leases

        monkeypatch.setattr(feature_attributes, "run_bounded_process", supervised_read)
        pending = asyncio.create_task(service.read_feature_attributes(request, "owner"))
        await entered.wait()
        pending.cancel()
        await cleaning.wait()
        assert authority.leases
        with pytest.raises(RequestQueueFull):
            async with slots.acquire("next", None, max_waiting=0):
                pytest.fail("A second read started before the first finished cleanup")
        finished.set()
        with pytest.raises(asyncio.CancelledError):
            await pending
        assert not authority.leases
        async with slots.acquire("next", None, max_waiting=0):
            pass

    asyncio.run(exercise())

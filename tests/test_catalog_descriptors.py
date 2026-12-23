"""Exercise sidecar admission through discovery, existing readers and reconciliation."""

import asyncio
from concurrent.futures import ThreadPoolExecutor
from copy import deepcopy
import json
from pathlib import Path
from typing import Any, IO
from unittest.mock import AsyncMock, patch

import numpy
import pytest
import rasterio
from rasterio.transform import from_origin
import yaml

from raster_source_support import LocalReadSlots
from eolab_app.catalog.field_display import read_field_display_csv
from eolab_app.catalog.public_metadata import copy_public_catalog_metadata
from eolab_app.catalog.asset_access import ASSET_SOURCE_KEY
from eolab_app.catalog.descriptor_contract import NONSPATIAL_COLLECTION_ID
from eolab_app.catalog.descriptors import (
    DESCRIPTOR_SOURCE_KEY,
    preserve_admitted_descriptor_metadata,
)
from eolab_app.catalog.handlers import (
    DatasetHandler,
    DatasetHandlerRegistry,
    create_default_dataset_handler_registry,
)
from eolab_app.catalog.metadata import MetadataPipeline
from eolab_app.catalog.models import DatasetCandidate
from eolab_app.catalog.scanner import ScanManager
from tests.catalog_support import RecordingCatalogDatabase, RecordingCatalogWriter


def write_raster(path: Path) -> None:
    """Write a small real source for the ordinary GeoTIFF admission handler.

    Args:
        path: New raster location inside the test mount.
    """
    with rasterio.open(
        path,
        "w",
        driver="GTiff",
        height=2,
        width=2,
        count=1,
        dtype="float32",
        crs="EPSG:4326",
        transform=from_origin(10, 20, 1, 1),
    ) as dataset:
        dataset.write(numpy.ones((1, 2, 2), dtype="float32"))


def descriptor_document(
    path: str, *, kind: str = "nonspatial", identifier: str = "study"
) -> dict[str, Any]:
    """Return one authoring document with metadata that must survive ingestion.

    Args:
        path: Relative primary Asset path.
        kind: Declared Item capability.
        identifier: Stable descriptor ID.

    Returns:
        Mutable YAML document for the admission boundary.
    """
    result = {
        "schema": "eolab/item/v1",
        "id": identifier,
        "kind": kind,
        "primary_asset": "data",
        "temporal": {"mode": "modified"},
        "metadata": {
            "title": "Study data",
            "categories": ["Water"],
            "annotations": {"zero": 0, "reviewed": False, "missing": None},
            "publications": [
                {"id": "paper-1", "title": "Study paper", "doi": "10.1234/paper"}
            ],
        },
        "assets": {
            "data": {
                "location": "local",
                "path": path,
                "media_type": "application/octet-stream",
                "roles": ["data"],
                "metadata": {"title": "Source data"},
            }
        },
    }
    if kind != "nonspatial":
        result["source"] = {"format": "geotiff" if kind == "raster" else "geopackage"}
    return result


def write_descriptor(path: Path, document: dict[str, Any]) -> None:
    """Serialize authoring metadata as a descriptor on the mounted source.

    Args:
        path: Recognizable sidecar filename.
        document: External authoring document to validate during admission.
    """
    path.write_text(yaml.safe_dump(document), encoding="utf-8")


def scan(
    root: Path,
    writer: RecordingCatalogWriter,
    *,
    protected: bool = False,
    paths: tuple[Path, ...] | None = None,
    registry: DatasetHandlerRegistry | None = None,
    production_workers: bool = False,
    expected_state: str = "completed",
) -> dict[str, Any]:
    """Run a complete scan against the persistent in-memory catalog.

    Args:
        root: Authorized mounted source root.
        writer: Inventory retained between scans.
        protected: Simulate a healthy verified share with deferred cleanup.
        paths: Optional partial scan scope.
        registry: Existing-handler registry, optionally with one controlled reader.
        production_workers: Use actual spawned metadata processes when true.
        expected_state: Terminal state expected from publication success or failure.

    Returns:
        Terminal scan report including admission and reconciliation errors.
    """
    handlers = registry or create_default_dataset_handler_registry()
    slots = LocalReadSlots(1)
    manager = ScanManager(
        root,
        paths or (root,),
        writer,
        RecordingCatalogDatabase(writer),
        slots,
        1,
        2,
        dataset_handlers=handlers,
        verify_source=AsyncMock() if protected else None,
        metadata_pipeline=MetadataPipeline(
            root,
            slots,
            2,
            handlers,
            executor_factory=None if production_workers else ThreadPoolExecutor,
        ),
    )

    async def finish() -> dict[str, Any]:
        """Wait for this test-owned scan to finish or fail within its deadline.

        Returns:
            Terminal scanner status.
        """
        await manager.start()
        async with asyncio.timeout(20):
            while manager.status()["state"] in {"discovering", "scanning"}:
                await asyncio.sleep(0.001)
        return manager.status()

    status = asyncio.run(finish())
    assert status["state"] == expected_state, status
    return status


def test_raster_adopts_sidecar_without_changing_identity_or_physical_metadata(
    tmp_path: Path,
) -> None:
    """Keep source identity across annotation, replacement and sidecar removal.

    Args:
        tmp_path: Isolated mounted source tree.
    """
    source = tmp_path / "depth.tif"
    write_raster(source)
    writer = RecordingCatalogWriter()
    assert scan(tmp_path, writer)["failed"] == 0
    key, ordinary = next(iter(writer.write_session.items.items()))
    (tmp_path / "observations.csv").write_bytes(b"not interpreted as a table")
    sidecar = tmp_path / "depth.tif.eolab.yaml"
    document = descriptor_document(source.name, kind="raster")
    document["assets"]["observations"] = {
        "location": "local",
        "path": "observations.csv",
        "media_type": "text/csv",
        "roles": ["data"],
        "metadata": {"title": "Observations", "annotations": {"rows": 0}},
    }
    write_descriptor(sidecar, document)
    assert scan(tmp_path, writer)["failed"] == 0
    described = writer.write_session.items[key]
    assert set(writer.write_session.items) == {key}
    assert described["geometry"] == ordinary["geometry"]
    assert described["properties"]["proj:epsg"] == ordinary["properties"]["proj:epsg"]
    assert (
        described["properties"]["eolab:metadata"]["annotations"]
        == document["metadata"]["annotations"]
    )
    assert described["assets"]["data"][ASSET_SOURCE_KEY] == {"href": source.as_uri()}
    assert described["assets"]["data"]["type"] == ordinary["assets"]["data"]["type"]
    assert described["assets"]["observations"]["href"].startswith("/api/catalog/asset?")
    document["metadata"]["annotations"] = {"replacement": True}
    document["assets"].pop("observations")
    write_descriptor(sidecar, document)
    assert scan(tmp_path, writer)["failed"] == 0
    assert writer.write_session.items[key]["properties"]["eolab:metadata"][
        "annotations"
    ] == {"replacement": True}
    assert "observations" not in writer.write_session.items[key]["assets"]
    sidecar.unlink()
    assert scan(tmp_path, writer)["failed"] == 0
    assert "eolab:metadata" not in writer.write_session.items[key]["properties"]
    assert writer.write_session.items[key]["assets"]["data"]["href"] == source.as_uri()


@pytest.mark.parametrize("described", [False, True])
def test_guarded_raster_remains_searchable_after_guard_edit(
    tmp_path: Path, described: bool
) -> None:
    """Exercise guard inheritance and fail-closed refresh on a real scanner result."""
    root = tmp_path / "restricted_by_license"
    group = root / "basins"
    group.mkdir(parents=True)
    (root / "eolab-access.yaml").write_text(
        "schema: eolab/access/v1\nadmin_group: data-admins\nrecursive: true\n"
        "defaults: {view: key_required, analyze: key_required, downloads: disabled, shared_maps: disabled}\n"
    )
    guard = group / "eolab-access.yaml"
    guard.write_text(
        "schema: eolab/access/v1\naccess_group: basins\nrecursive: true\n"
        "provider: Example provider\nlicense: {status: documented, summary: Workshop use only, url: 'https://example.org/terms'}\n"
    )
    source = group / "depth.tif"
    write_raster(source)
    if described:
        write_descriptor(
            group / "depth.tif.eolab.yaml",
            descriptor_document(source.name, kind="raster"),
        )
    writer = RecordingCatalogWriter()
    assert scan(tmp_path, writer)["failed"] == 0
    key, item = next(iter(writer.write_session.items.items()))
    public = copy_public_catalog_metadata(item)
    access = public["properties"]["eolab:license-access"]
    assert access["view"] == "key_required"
    assert access["downloads"] == "disabled"
    assert access["terms"][0]["license"]["summary"] == "Workshop use only"
    assert access["terms"][0]["license"]["url"] == "https://example.org/terms"
    assert source.as_uri() not in json.dumps(public)
    assert "data-admins" not in json.dumps(public)
    assert "basins" in item["properties"]["eolab:access-rules"][0]["groups"]
    guard.write_text("schema: invalid\n")
    assert scan(tmp_path, writer)["failed"] == 0
    assert set(writer.write_session.items) == {key}
    assert (
        writer.write_session.items[key]["properties"]["eolab:license-access"]["view"]
        == "disabled"
    )


def test_nonspatial_admission_never_reads_payload_and_retires_changed_ids(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Use only YAML and file metadata for standalone arbitrary payloads.

    Args:
        tmp_path: Isolated mounted source tree.
        monkeypatch: Controlled external filesystem failure or payload-read guard.
    """
    source = tmp_path / "measurements.csv"
    source.write_bytes(b"\x00\xffnot a parseable table")
    sidecar = tmp_path / "measurements.csv.eolab.yaml"
    document = descriptor_document(source.name)
    write_descriptor(sidecar, document)
    original_open = Path.open

    def guarded_open(path: Path, *args: Any, **kwargs: Any) -> IO[Any]:
        """Reject a payload read while allowing the descriptor's real YAML parse.

        Args:
            path: File selected by production admission.
            *args: File-open positional options.
            **kwargs: File-open keyword options.

        Returns:
            Open descriptor stream.
        """
        if path == source:
            raise AssertionError("Nonspatial payload must not be opened")
        return original_open(path, *args, **kwargs)

    monkeypatch.setattr(Path, "open", guarded_open)
    writer = RecordingCatalogWriter()
    assert scan(tmp_path, writer)["failed"] == 0
    item = writer.write_session.items[(NONSPATIAL_COLLECTION_ID, "study")]
    assert item["geometry"] is None and "bbox" not in item
    assert item["properties"]["eolab:time_basis"] == "source-modified"
    document["id"] = "study-replaced"
    write_descriptor(sidecar, document)
    assert scan(tmp_path, writer)["failed"] == 0
    assert set(writer.write_session.items) == {
        (NONSPATIAL_COLLECTION_ID, "study-replaced")
    }
    sidecar.unlink()
    assert scan(tmp_path, writer)["failed"] == 0
    assert not writer.write_session.items


@pytest.mark.parametrize("failure", ["malformed", "unreadable", "missing-asset"])
def test_failed_cross_directory_sidecar_keeps_claims_and_last_good_item(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, failure: str
) -> None:
    """Avoid bare reindexing through both full and partial source scans.

    Args:
        tmp_path: Isolated mounted source tree.
        monkeypatch: Controlled external filesystem failure or payload-read guard.
        failure: Admission failure exercised by this case.
    """
    metadata = tmp_path / "metadata"
    payload = tmp_path / "payload"
    metadata.mkdir()
    payload.mkdir()
    write_raster(payload / "depth.tif")
    sidecar = metadata / "depth.eolab.yaml"
    document = descriptor_document("../payload/depth.tif", kind="raster")
    write_descriptor(sidecar, document)
    writer = RecordingCatalogWriter()
    assert scan(tmp_path, writer)["failed"] == 0
    original = deepcopy(writer.write_session.items)
    if failure == "malformed":
        sidecar.write_text("schema: [", encoding="utf-8")
    elif failure == "missing-asset":
        document["assets"]["missing"] = {
            "location": "local",
            "path": "absent.csv",
            "media_type": "text/csv",
            "roles": ["data"],
            "metadata": {"title": "Missing"},
        }
        write_descriptor(sidecar, document)
    else:
        read_text = Path.read_text

        def deny_descriptor(path: Path, *args: Any, **kwargs: Any) -> str:
            """Simulate a filesystem permission failure at descriptor admission.

            Args:
                path: Requested file.
                *args: Encoding options.
                **kwargs: Encoding options.

            Returns:
                Text for unrelated files.

            Raises:
                PermissionError: For the test descriptor.
            """
            if path == sidecar:
                raise PermissionError("descriptor cannot be read")
            return read_text(path, *args, **kwargs)

        monkeypatch.setattr(Path, "read_text", deny_descriptor)
    assert scan(tmp_path, writer)["failed"] == 1
    assert writer.write_session.items == original
    assert scan(tmp_path, writer, paths=(payload,))["failed"] == 0
    assert writer.write_session.items == original


def test_removed_cross_directory_descriptor_restores_spatial_item_in_partial_scope(
    tmp_path: Path,
) -> None:
    """Restore native metadata when the descriptor scope excludes its primary.

    Args:
        tmp_path: Isolated mounted source tree.
    """
    metadata = tmp_path / "metadata"
    metadata.mkdir()
    payload = tmp_path / "payload"
    payload.mkdir()
    write_raster(payload / "depth.tif")
    sidecar = metadata / "depth.eolab.yaml"
    write_descriptor(
        sidecar, descriptor_document("../payload/depth.tif", kind="raster")
    )
    writer = RecordingCatalogWriter()
    assert scan(tmp_path, writer)["failed"] == 0
    key = next(iter(writer.write_session.items))
    sidecar.unlink()
    assert scan(tmp_path, writer, paths=(payload,))["failed"] == 0
    assert DESCRIPTOR_SOURCE_KEY in writer.write_session.items[key]["assets"]
    with patch.object(
        Path, "iterdir", side_effect=PermissionError("cannot list payload")
    ):
        status = scan(tmp_path, writer, paths=(metadata,))
    assert status["errors"] == [
        {"path": "metadata/depth.eolab.yaml", "error": "cannot list payload"}
    ]
    assert DESCRIPTOR_SOURCE_KEY in writer.write_session.items[key]["assets"]
    assert scan(tmp_path, writer, paths=(metadata,))["failed"] == 0
    assert DESCRIPTOR_SOURCE_KEY not in writer.write_session.items[key]["assets"]


def test_new_invalid_same_name_sidecar_suppresses_ordinary_fallback(
    tmp_path: Path,
) -> None:
    """Report unparseable metadata instead of silently dropping its meaning.

    Args:
        tmp_path: Isolated mounted source tree.
    """
    write_raster(tmp_path / "depth.tif")
    (tmp_path / "depth.tif.eolab.yaml").write_text("schema: [", encoding="utf-8")
    writer = RecordingCatalogWriter()
    status = scan(tmp_path, writer)
    assert status["failed"] == 1
    assert "only the same-name source" in status["errors"][0]["error"]
    assert not writer.write_session.items


def test_descriptor_paths_cannot_escape_mount(tmp_path: Path) -> None:
    """Reject traversal before interpreting the referenced payload.

    Args:
        tmp_path: Isolated mounted source tree.
    """
    outside = tmp_path.parent / "outside-source.csv"
    outside.write_text("external", encoding="utf-8")
    write_descriptor(
        tmp_path / "outside.eolab.yaml", descriptor_document("../outside-source.csv")
    )
    writer = RecordingCatalogWriter()
    status = scan(tmp_path, writer)
    assert status["failed"] == 1
    assert "escapes" in status["errors"][0]["error"]
    assert not writer.write_session.items


def test_duplicate_descriptor_ids_preserve_previous_admission(tmp_path: Path) -> None:
    """Reject both colliding declarations without replacing prior ownership.

    Args:
        tmp_path: Isolated mounted source tree.
    """
    (tmp_path / "one.csv").touch()
    (tmp_path / "two.csv").touch()
    write_descriptor(tmp_path / "one.eolab.yaml", descriptor_document("one.csv"))
    writer = RecordingCatalogWriter()
    assert scan(tmp_path, writer)["failed"] == 0
    previous = deepcopy(writer.write_session.items)
    write_descriptor(tmp_path / "two.eolab.yaml", descriptor_document("two.csv"))
    assert scan(tmp_path, writer)["failed"] == 2
    assert writer.write_session.items == previous


def test_catalog_and_inspector_field_csv_contract(tmp_path: Path) -> None:
    """Read the browser-exported template and reject the same invalid rows.

    Args:
        tmp_path: Directory for the exact UTF-8 spreadsheet bytes.
    """
    fixture = json.loads(
        Path("tests/fixtures/catalog-field-display.json").read_text(encoding="utf-8")
    )
    csv_path = tmp_path / "fields.csv"
    csv_path.write_bytes(fixture["csv"].encode("utf-8"))
    formats = read_field_display_csv(csv_path, fixture["fields"])
    assert {
        name: value.model_dump(exclude_none=True) for name, value in formats.items()
    } == fixture["formats"]
    header = fixture["csv"].splitlines()[0]
    for row in fixture["invalidRows"]:
        csv_path.write_bytes(f"{header}\n{row}".encode("utf-8"))
        with pytest.raises(ValueError):
            read_field_display_csv(csv_path, fixture["fields"])
    csv_path.write_bytes(b" " * (512 * 1024 + 1))
    with pytest.raises(ValueError, match="512 KiB"):
        read_field_display_csv(csv_path, fixture["fields"])


def test_geojson_numeric_display_defaults_preserve_original_data(
    tmp_path: Path,
) -> None:
    """Admit nullable GeoJSON numeric formats and keep text/number mixtures unformatted.

    Args:
        tmp_path: Data mount holding a real GeoJSON source, CSV and descriptor.
    """
    source = tmp_path / "parcels.geojson"
    source.write_text(
        json.dumps(
            {
                "type": "FeatureCollection",
                "features": [
                    {
                        "type": "Feature",
                        "geometry": {"type": "Point", "coordinates": [index, index]},
                        "properties": {"cost": cost, "parcel": parcel},
                    }
                    for index, (cost, parcel) in enumerate([(12.5, 1), (None, "North")])
                ],
            }
        ),
        encoding="utf-8",
    )
    original = source.read_bytes()
    document = descriptor_document(source.name, kind="vector")
    document["source"]["format"] = "geojson"
    document["assets"]["fields"] = {
        "location": "local",
        "path": "parcels.csv",
        "media_type": "text/csv",
        "roles": ["metadata"],
    }
    document["field_display_asset"] = "fields"
    write_descriptor(tmp_path / "parcels.eolab.yaml", document)
    csv_path = tmp_path / "parcels.csv"
    header = "field,display_name,format,decimals,unit,currency\n"
    csv_path.write_text(
        header + "cost,Price,currency,2,,USD\nparcel,Parcel,,,,\n", encoding="utf-8"
    )
    writer = RecordingCatalogWriter()
    admitted = scan(tmp_path, writer)
    assert admitted["failed"] == 0, admitted["errors"]
    item = next(iter(writer.write_session.items.values()))
    assert item["properties"]["eolab:field_formats"] == {
        "cost": {
            "displayName": "Price",
            "format": "currency",
            "decimals": 2,
            "currency": "USD",
        },
        "parcel": {"displayName": "Parcel"},
    }
    types = {
        column["name"]: column["type"] for column in item["properties"]["table:columns"]
    }
    assert types["cost"] == "number | null"
    assert types["parcel"] == "integer | string"
    assert source.read_bytes() == original
    csv_path.write_text(header + "parcel,,number,0,,\n", encoding="utf-8")
    failed = scan(tmp_path, writer)
    assert failed["failed"] == 1
    assert "not a numeric field" in failed["errors"][0]["error"]
    assert next(iter(writer.write_session.items.values())) == item


def test_container_uses_one_existing_reader_and_layer_overrides(tmp_path: Path) -> None:
    """Fan out reader identities, common metadata and exact per-layer overrides.

    Args:
        tmp_path: Isolated mounted source tree.
    """
    (tmp_path / "study.gpkg").touch()
    field_csv = tmp_path / "shared.csv"
    header = "field,display_name,format,decimals,unit,currency\n"
    field_csv.write_text(header + "site_code,Site code,,,,\n", encoding="utf-8")
    calls: list[Path] = []

    def read_layers(
        root: Path, candidate: DatasetCandidate
    ) -> tuple[dict[str, Any], ...]:
        """Represent a container reader's established multi-Item output contract.

        Args:
            root: Authorized mount passed by the existing registry.
            candidate: Ordinary container input selected by discovery.

        Returns:
            Two native layer identities with physical source metadata.
        """
        assert root == tmp_path
        calls.append(candidate.path)
        return tuple(
            {
                "type": "Feature",
                "stac_version": "1.0.0",
                "id": "geopackage-" + layer,
                "collection": "eolab-mounted-vectors",
                "geometry": {"type": "Point", "coordinates": [0, 0]},
                "properties": {
                    "title": layer,
                    "table:columns": [
                        {"name": "geometry", "type": "Point"},
                        {
                            "name": "site_code" if layer == "sites" else "region_name",
                            "type": "str",
                        },
                    ],
                    "table:primary_geometry": "geometry",
                    "datetime": "2020-01-01T00:00:00Z",
                    "eolab:vector_source": {
                        "format": "geopackage",
                        "asset_key": "data",
                        "layer_name": layer,
                    },
                },
                "assets": {
                    "data": {
                        "href": candidate.path.as_uri(),
                        "type": "application/geopackage+sqlite3",
                        "roles": ["data"],
                    }
                },
                "links": [],
            }
            for layer in ("sites", "regions")
        )

    original = create_default_dataset_handler_registry()
    registry = DatasetHandlerRegistry(
        handlers=tuple(
            DatasetHandler(
                handler.name,
                handler.discover,
                read_layers if handler.name == "geopackage" else handler.build_items,
                handler.prepare_candidate,
            )
            for handler in original.handlers
        )
    )
    document = descriptor_document("study.gpkg", kind="vector")
    document["vector_style"] = {
        "geometryKind": "point",
        "fillColor": "#2B83BA",
        "fillOpacity": 0.7,
        "pointSize": 9,
        "strokeColor": "#000000",
        "strokeOpacity": 1,
        "strokeWidth": 1,
        "opacity": 0,
        "categorical": {
            "field": "site_code",
            "limit": 5,
            "rules": [{"value": {"kind": "string", "value": "01"}, "color": "#e0ab00"}],
        },
    }
    document["item_overrides"] = {
        "regions": {"vector_style": None},
        "sites": {
            "metadata": {"title": "Site measurements", "annotations": {"count": 0}},
            "field_display_asset": "support",
            "assets": {
                "support": {
                    "location": "local",
                    "path": "shared.csv",
                    "media_type": "text/csv",
                    "roles": ["data"],
                    "metadata": {"title": "Shared support"},
                }
            },
        },
    }
    sidecar = tmp_path / "study.gpkg.eolab.yaml"
    write_descriptor(sidecar, document)
    writer = RecordingCatalogWriter()
    assert scan(tmp_path, writer, registry=registry)["failed"] == 0
    assert calls == [tmp_path / "study.gpkg"]
    items = {item["id"]: item for item in writer.write_session.items.values()}
    assert items["geopackage-sites"]["properties"]["title"] == "Site measurements"
    assert items["geopackage-regions"]["properties"]["title"] == "Study data"
    assert "support" in items["geopackage-sites"]["assets"]
    assert "support" not in items["geopackage-regions"]["assets"]
    expected = {"site_code": {"displayName": "Site code"}}
    assert items["geopackage-sites"]["properties"]["eolab:field_formats"] == expected
    assert "eolab:field_formats" not in items["geopackage-regions"]["properties"]
    style = items["geopackage-sites"]["properties"]["eolab:vector_style"]
    assert style["opacity"] == 0
    assert style["fillColor"] == "#2b83ba"
    assert style["categorical"]["rules"][0]["value"] == {
        "kind": "string",
        "value": "01",
    }
    assert "eolab:vector_style" not in items["geopackage-regions"]["properties"]
    clean_item = deepcopy(items["geopackage-sites"])
    del clean_item["properties"]["eolab:vector_style"]
    del clean_item["properties"]["eolab:field_formats"]
    restored = preserve_admitted_descriptor_metadata(
        clean_item, items["geopackage-sites"]
    )
    assert (
        copy_public_catalog_metadata(restored)["properties"]["eolab:field_formats"]
        == expected
    )

    assert (
        copy_public_catalog_metadata(restored)["properties"]["eolab:vector_style"]
        == style
    )
    previous = deepcopy(writer.write_session.items)
    original_style = document["vector_style"]
    for changes in (
        {"geometryKind": "polygon", "pointSize": None},
        {"categorical": {"field": "region_name", "limit": 5}},
        {
            "categorical": {
                "field": "site_code",
                "limit": 5,
                "rules": [
                    {"value": {"kind": "integer", "value": 1}, "color": "#123456"}
                ],
            }
        },
        {
            "categorical": None,
            "graduated": {
                "field": "site_code",
                "method": "quantile",
                "classCount": 2,
                "palette": "blues",
            },
        },
    ):
        document["vector_style"] = {**original_style, **changes}
        write_descriptor(sidecar, document)
        rejected = scan(tmp_path, writer, registry=registry)
        assert rejected["failed"] == 1
        assert "sites" in rejected["errors"][0]["error"]
        assert writer.write_session.items == previous
    document["vector_style"] = original_style
    write_descriptor(sidecar, document)
    field_csv.write_text(header + "region_name,Wrong layer,,,,\n", encoding="utf-8")
    assert scan(tmp_path, writer, registry=registry)["failed"] == 1
    assert writer.write_session.items == previous
    field_csv.unlink()
    assert scan(tmp_path, writer, registry=registry)["failed"] == 1
    assert writer.write_session.items == previous
    field_csv.write_text(header + "site_code,Updated site,,,,\n", encoding="utf-8")
    assert scan(tmp_path, writer, registry=registry)["failed"] == 0
    assert writer.write_session.items[("eolab-mounted-vectors", "geopackage-sites")][
        "properties"
    ]["eolab:field_formats"] == {"site_code": {"displayName": "Updated site"}}
    previous = deepcopy(writer.write_session.items)
    document["item_overrides"]["absent"] = {"metadata": {"title": "Unknown layer"}}
    write_descriptor(sidecar, document)
    assert scan(tmp_path, writer, registry=registry)["failed"] == 1
    assert writer.write_session.items == previous
    document["item_overrides"] = {}
    del document["vector_style"]
    document["source"]["layer"] = "sites"
    write_descriptor(sidecar, document)
    assert scan(tmp_path, writer, registry=registry)["failed"] == 0
    regions = writer.write_session.items[
        ("eolab-mounted-vectors", "geopackage-regions")
    ]
    assert "eolab:metadata" not in regions["properties"]
    assert (
        "eolab:field_formats"
        not in writer.write_session.items[
            ("eolab-mounted-vectors", "geopackage-sites")
        ]["properties"]
    )
    other = descriptor_document("study.gpkg", kind="vector", identifier="other-study")
    other["source"]["layer"] = "regions"
    other["metadata"]["title"] = "Regional study"
    write_descriptor(tmp_path / "regions.eolab.yaml", other)
    before = len(calls)
    assert scan(tmp_path, writer, registry=registry)["failed"] == 0
    assert len(calls) == before + 1
    assert len(writer.write_session.items) == 2
    assert (
        writer.write_session.items[("eolab-mounted-vectors", "geopackage-regions")][
            "properties"
        ]["title"]
        == "Regional study"
    )


@pytest.mark.parametrize("protected", [False, True])
def test_nonspatial_descriptor_move_keeps_declared_identity(
    tmp_path: Path, protected: bool
) -> None:
    """Keep a stable ID when the descriptor moves, including with deferred cleanup.

    Args:
        tmp_path: Isolated mounted source tree.
        protected: Whether to verify the share before cleanup.
    """
    (tmp_path / "data.csv").touch()
    old = tmp_path / "old.eolab.yaml"
    document = descriptor_document("data.csv")
    write_descriptor(old, document)
    writer = RecordingCatalogWriter()
    assert scan(tmp_path, writer)["failed"] == 0
    old.rename(tmp_path / "new.eolab.yaml")
    assert scan(tmp_path, writer, protected=protected)["failed"] == 0
    assert set(writer.write_session.items) == {(NONSPATIAL_COLLECTION_ID, "study")}
    item = next(iter(writer.write_session.items.values()))
    assert (
        item["assets"][DESCRIPTOR_SOURCE_KEY]["href"]
        == (tmp_path / "new.eolab.yaml").as_uri()
    )


def test_moved_raster_directory_retires_the_old_catalog_item(tmp_path: Path) -> None:
    """Keep only the raster at its new location after a full catalog rescan.

    Args:
        tmp_path: Isolated mount containing the raster and its sidecar.
    """
    old = tmp_path / "old"
    old.mkdir()
    write_raster(old / "depth.tif")
    write_descriptor(
        old / "depth.tif.eolab.yaml", descriptor_document("depth.tif", kind="raster")
    )
    writer = RecordingCatalogWriter()
    assert scan(tmp_path, writer)["failed"] == 0
    (old_key,) = writer.write_session.items

    moved = old.rename(tmp_path / "moved")
    status = scan(tmp_path, writer)
    assert status["errors"] == []
    assert old_key not in writer.write_session.items
    (item,) = writer.write_session.items.values()
    assert item["properties"]["title"] == "Study data"
    assert (
        item["assets"]["data"][ASSET_SOURCE_KEY]["href"]
        == (moved / "depth.tif").as_uri()
    )


def test_shared_support_asset_is_not_independently_admitted(tmp_path: Path) -> None:
    """Resolve cross-directory supporting claims before any ordinary payload read.

    Args:
        tmp_path: Isolated mounted source tree.
    """
    metadata = tmp_path / "z_metadata"
    metadata.mkdir()
    payload = tmp_path / "a_payload"
    payload.mkdir()
    support = payload / "support.tif"
    support.write_bytes(b"deliberately unreadable GIS payload")
    writer = RecordingCatalogWriter()
    for identifier in ("one", "two"):
        (metadata / (identifier + ".csv")).touch()
        document = descriptor_document(identifier + ".csv", identifier=identifier)
        document["assets"]["support"] = {
            "location": "local",
            "path": "../a_payload/support.tif",
            "media_type": "image/tiff",
            "roles": ["data"],
            "metadata": {"title": "Shared support"},
        }
        write_descriptor(metadata / (identifier + ".eolab.yaml"), document)
    status = scan(tmp_path, writer)
    assert status["failed"] == 0, status
    assert len(writer.write_session.items) == 2
    assert all(item["geometry"] is None for item in writer.write_session.items.values())
    assert all(
        item["assets"]["support"][ASSET_SOURCE_KEY]["href"] == support.as_uri()
        for item in writer.write_session.items.values()
    )


@pytest.mark.parametrize("support_owner_first", [False, True])
def test_primary_support_conflicts_reject_both_descriptors(
    tmp_path: Path, support_owner_first: bool
) -> None:
    """Reject a primary/support collision regardless of descriptor scan order.

    Args:
        tmp_path: Isolated mount containing real sidecars and local payloads.
        support_owner_first: Whether the supporting owner sorts before the primary.
    """
    (tmp_path / "shared.csv").touch()
    (tmp_path / "other.csv").touch()
    support_owner = descriptor_document("other.csv", identifier="support-owner")
    support_owner["assets"]["support"] = {
        "location": "local",
        "path": "shared.csv",
        "media_type": "text/csv",
        "roles": ["data"],
        "metadata": {"title": "Shared source"},
    }
    primary_owner = descriptor_document("shared.csv", identifier="primary-owner")
    documents = (
        (support_owner, primary_owner)
        if support_owner_first
        else (primary_owner, support_owner)
    )
    for name, document in zip(("a", "b"), documents, strict=True):
        write_descriptor(tmp_path / f"{name}.eolab.yaml", document)
    writer = RecordingCatalogWriter()

    status = scan(tmp_path, writer)

    assert status["failed"] == 2
    assert status["catalogItemsWritten"] == 0
    assert writer.write_session.items == {}


def test_new_primary_claim_survives_missing_support_on_rejected_edit(
    tmp_path: Path,
) -> None:
    """Suppress both prior and newly declared primaries when an Asset is absent.

    Args:
        tmp_path: Isolated mounted source tree.
    """
    write_raster(tmp_path / "old.tif")
    write_raster(tmp_path / "new.tif")
    sidecar = tmp_path / "metadata.eolab.yaml"
    document = descriptor_document("old.tif", kind="raster")
    write_descriptor(sidecar, document)
    writer = RecordingCatalogWriter()
    assert scan(tmp_path, writer)["failed"] == 0
    previous = deepcopy(writer.write_session.items)
    document["assets"]["data"]["path"] = "new.tif"
    document["assets"]["support"] = {
        "location": "local",
        "path": "missing.csv",
        "media_type": "text/csv",
        "roles": ["data"],
        "metadata": {"title": "Missing support"},
    }
    write_descriptor(sidecar, document)
    status = scan(tmp_path, writer)
    assert status["failed"] == 1
    assert status["catalogItemsWritten"] == 0
    assert writer.write_session.items == previous


@pytest.mark.parametrize(
    "relationship", ["primary-primary", "primary-support", "support-primary"]
)
def test_partial_scan_rejects_retained_primary_support_conflicts(
    tmp_path: Path, relationship: str
) -> None:
    """Keep out-of-scope primary and supporting ownership authoritative.

    Args:
        tmp_path: Isolated mounted source tree.
        relationship: Roles of the colliding source in the new and retained owners.
    """
    first = tmp_path / "first"
    first.mkdir()
    second = tmp_path / "second"
    second.mkdir()
    (first / "one.csv").touch()
    (first / "support.csv").touch()
    (second / "two.csv").touch()
    retained = descriptor_document("one.csv", identifier="one")
    retained["assets"]["support"] = {
        "location": "local",
        "path": "support.csv",
        "media_type": "text/csv",
        "roles": ["data"],
        "metadata": {"title": "Retained support"},
    }
    write_descriptor(first / "one.eolab.yaml", retained)
    writer = RecordingCatalogWriter()
    assert scan(tmp_path, writer)["failed"] == 0
    previous = deepcopy(writer.write_session.items)
    primary = {
        "primary-primary": "../first/one.csv",
        "primary-support": "../first/support.csv",
        "support-primary": "two.csv",
    }[relationship]
    document = descriptor_document(primary, identifier="two")
    if relationship == "support-primary":
        document["assets"]["support"] = {
            "location": "local",
            "path": "../first/one.csv",
            "media_type": "text/csv",
            "roles": ["data"],
            "metadata": {"title": "Already another Item"},
        }
    write_descriptor(second / "two.eolab.yaml", document)
    assert scan(tmp_path, writer, paths=(second,))["failed"] == 1
    assert writer.write_session.items == previous


def test_explicit_rescan_rebuilds_after_source_mount_relocation(tmp_path: Path) -> None:
    """Use admitted relative ownership to rebuild sources without deleting old data.

    Args:
        tmp_path: Isolated mounted source tree.
    """
    import shutil

    old = tmp_path / "old"
    old.mkdir()
    new = tmp_path / "new"
    (old / "table.csv").touch()
    write_raster(old / "depth.tif")
    write_descriptor(
        old / "table.eolab.yaml", descriptor_document("table.csv", identifier="table")
    )
    write_descriptor(
        old / "depth.eolab.yaml",
        descriptor_document("depth.tif", kind="raster", identifier="depth"),
    )
    writer = RecordingCatalogWriter()
    assert scan(old, writer)["failed"] == 0
    keys = set(writer.write_session.items)
    shutil.copytree(old, new)
    assert scan(new, writer)["failed"] == 0
    assert set(writer.write_session.items) == keys
    for item in writer.write_session.items.values():
        assert item["assets"][DESCRIPTOR_SOURCE_KEY]["href"].startswith(
            new.as_uri() + "/"
        )
        assert item["assets"]["data"][ASSET_SOURCE_KEY]["href"].startswith(
            new.as_uri() + "/"
        )


def test_described_raster_runs_in_production_spawn_worker(tmp_path: Path) -> None:
    """Serialize prepared descriptors and reader callbacks through spawned workers.

    Args:
        tmp_path: Isolated source mount containing a real raster.
    """
    write_raster(tmp_path / "depth.tif")
    write_descriptor(
        tmp_path / "depth.tif.eolab.yaml",
        descriptor_document("depth.tif", kind="raster"),
    )
    writer = RecordingCatalogWriter()
    assert scan(tmp_path, writer, production_workers=True)["failed"] == 0
    item = next(iter(writer.write_session.items.values()))
    assert item["properties"]["eolab:metadata"]["title"] == "Study data"


def test_failed_nonspatial_replacement_keeps_previous_item(tmp_path: Path) -> None:
    """Retire a changed descriptor ID only after replacement publication succeeds.

    Args:
        tmp_path: Isolated mounted source tree.
    """
    (tmp_path / "data.csv").touch()
    path = tmp_path / "data.eolab.yaml"
    document = descriptor_document("data.csv")
    write_descriptor(path, document)
    writer = RecordingCatalogWriter()
    assert scan(tmp_path, writer)["failed"] == 0
    previous = deepcopy(writer.write_session.items)
    document["id"] = "replacement"
    write_descriptor(path, document)
    writer.write_session.item_error = RuntimeError("catalog unavailable")
    scan(tmp_path, writer, expected_state="failed")
    assert writer.write_session.items == previous


def test_attaching_an_existing_spatial_item_retires_its_standalone_entry(
    tmp_path: Path,
) -> None:
    """Publish associated GIS data as an Asset without a duplicate catalog Item.

    Args:
        tmp_path: Isolated mounted source tree.
    """
    write_raster(tmp_path / "primary.tif")
    write_raster(tmp_path / "support.tif")
    writer = RecordingCatalogWriter()
    assert scan(tmp_path, writer)["failed"] == 0
    assert len(writer.write_session.items) == 2
    document = descriptor_document("primary.tif", kind="raster")
    document["assets"]["support"] = {
        "location": "local",
        "path": "support.tif",
        "media_type": "image/tiff",
        "roles": ["data"],
        "metadata": {"title": "Supporting GIS data"},
    }
    write_descriptor(tmp_path / "primary.eolab.yaml", document)
    assert scan(tmp_path, writer)["failed"] == 0
    assert len(writer.write_session.items) == 1
    assert "support" in next(iter(writer.write_session.items.values()))["assets"]

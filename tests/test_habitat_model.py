"""Run Habitat model requests through native calculation and result publication."""

import asyncio
from dataclasses import asdict, replace
from datetime import datetime, timedelta, timezone
from functools import cache
import hashlib
import json
from pathlib import Path
from types import SimpleNamespace
from typing import Any, Literal
from unittest.mock import Mock, patch
from uuid import UUID
from zipfile import ZipFile

import numpy as np
import pytest
from pydantic import ValidationError
import rasterio
from rasterio.features import geometry_mask
from rasterio.io import MemoryFile
from rasterio.transform import from_origin
from rasterio.warp import transform, transform_geom
from shapely.geometry import Point, box, mapping

from nhi_terrestrial_integrity_modeling import prepared_runner
from nhi_terrestrial_integrity_modeling.habitat_training import IntegrityConfiguration
from nhi_terrestrial_integrity_modeling.prepared_rasters import RasterBand
from nhi_terrestrial_integrity_modeling.prepared_runner import (
    apply_habitat_condition,
    run_habitat_condition,
)

from eolab_app.catalog_selection import ResolvedCatalogSelection, VectorSelection
from eolab_app.processing.aggregate_models import AggregateArea, RasterAggregateLimits
from eolab_app.processing.artifacts import LocalJobArtifacts
from eolab_app.processing.clip_models import RasterClipLimits
from eolab_app.processing.habitat_calculation import (
    HabitatSources,
    calculate_habitat,
    prepare_habitat_inputs,
    read_habitat_area,
    write_habitat_map_cogs,
)
from eolab_app.processing.habitat_fit import (
    SavedHabitatFit,
    habitat_fit_request_key,
    habitat_training_key,
)
from eolab_app.processing.habitat_models import HabitatEarthEngineStack
from eolab_app.processing.model_definitions import ModelDefinition, ModelRegistry
from eolab_app.processing.model_operations import get_model_operation
from eolab_app.processing.model_run_contracts import (
    ModelInvocation,
    ModelJobResponse,
    ModelRunRequest,
    RunDocument,
)
from eolab_app.processing.model_runs import (
    build_model_calculation_request,
    build_model_job_submission,
    export_model_job_yaml,
)
from eolab_app.processing.model_yaml import parse_yaml
from eolab_app.processing.models import JobInputFile, ProcessingError
from eolab_app.processing.native_processes import create_native_process
from eolab_app.polygon_areas import PolygonSummaryInput
from eolab_app.processing.service import serialize_processing_job
from eolab_app.processing.worker import ProcessingWorker
from eolab_app.raster.models import AuthorizedRaster, CatalogRasterRequest
from eolab_app.raster.source_identity import RasterSourceIdentity
from eolab_app.raster.source_models import UploadedRasterReference
from eolab_app.routes.browser_identity import COOKIE
from eolab_app.upload_storage import UploadStorage
from eolab_app.vector.filters import VectorFilter
from catalog_selection_support import write_selection
from test_processing_worker_results import configure_prepared_job_store
from test_raster_uploads import upload_client
from test_vector_uploads import HEADERS as UPLOAD_HEADERS


def test_automatic_dataset_defaults_and_selections_survive_saved_roundtrip() -> None:
    """Expand default roles and retain independent canonical choices when persisted."""
    defaults = HabitatEarthEngineStack(kind="earthEngine", year=2018)
    assert len(defaults.predictorBands) == 20
    assert len(defaults.responseBands) == 18
    assert "d25" in defaults.predictorBands
    assert "d04" in defaults.responseBands
    assert HabitatEarthEngineStack.model_validate(defaults) == defaults
    assert (
        HabitatEarthEngineStack.model_validate_json(defaults.model_dump_json())
        == defaults
    )

    selected = HabitatEarthEngineStack(
        kind="earthEngine",
        year=2018,
        predictorBands=("d35", "d20"),
        responseBands=("d03",),
        predictorWeights={"d20": 0.25},
    )
    assert selected.predictorBands == ("d20", "d35")
    assert selected.responseBands == ("d03",)
    assert (
        HabitatEarthEngineStack.model_validate_json(selected.model_dump_json())
        == selected
    )


@pytest.mark.parametrize(
    "selection",
    [
        {"predictorBands": []},
        {"responseBands": []},
        {"predictorBands": ["modis_phenology"]},
        {"responseBands": ["d02", "d02"]},
        {"responseBands": ["d20"]},
        {"predictorBands": ["d35", "unknown"]},
        {"predictorWeights": {"d35": 2}},
        {"predictorWeights": {"d03": 1}},
        {"predictorWeights": {"d20": 0}},
        {"predictorWeights": {"d20": float("inf")}},
        {"predictorBands": ["d35"], "predictorWeights": {"d20": 2}},
    ],
)
def test_automatic_dataset_selection_rejects_invalid_role_choices(
    selection: dict[str, object],
) -> None:
    """Reject empty, duplicate, unknown, wrong-role or incomplete band selections.

    Args:
        selection: One invalid public selection field; the other uses its default.
    """
    with pytest.raises(ValidationError):
        HabitatEarthEngineStack.model_validate(
            {"kind": "earthEngine", "year": 2018, **selection}
        )


@cache
def _installed_habitat_model() -> ModelDefinition:
    """Load the installed Habitat recipe once for all consumers of the fixture.

    Returns:
        The immutable model used to export a fresh document for each test.

    Raises:
        ProcessingError: If the installed recipe is unavailable or invalid.
    """
    return ModelRegistry.load_installed().get("habitat-condition", "1.0.0")


@pytest.fixture
def habitat_definition() -> ModelDefinition:
    """Use the installed 500 m recipe with fitting settings for a small test area.

    Returns:
        Habitat recipe retaining its actual inputs, outputs and operation binding.
    """
    document = _installed_habitat_model().to_document()
    document["steps"][0]["inputs"]["settings"]["value"].update(
        fold_count=3,
        sampling_block_size_meters=2000,
        validation_block_size_meters=4000,
        maximum_row_missing_fraction=0.5,
        spline_knot_count=3,
        random_seed=17,
        tile_size_pixels=8,
        window_size_pixels=5,
    )
    return ModelDefinition.model_validate(document)


def test_whole_raster_aoi_preserves_curved_projected_edges(tmp_path: Path) -> None:
    """Keep source pixels beyond the straight lines between projected corners.

    Args:
        tmp_path: Original UTM raster whose north edge curves in EPSG:6933.
    """
    path = tmp_path / "utm.tif"
    with rasterio.open(
        path,
        "w",
        driver="GTiff",
        count=1,
        width=24,
        height=28,
        dtype="float32",
        crs="EPSG:32613",
        transform=from_origin(200000, 5500000, 25000, 25000),
    ):
        pass
    aoi = read_habitat_area(
        AggregateArea(kind="wholeRaster"),
        HabitatSources(rasters={"predictor_0": path}, vectors={}),
        rasterio.crs.CRS.from_epsg(6933),
        (25000, 25000),
    )
    x, y = transform("EPSG:32613", "EPSG:6933", [500000, 500000], [5499900, 5500000])
    assert aoi.contains(Point(x[0], y[0]))
    assert aoi.bounds[3] == pytest.approx(y[1])


def test_habitat_map_cogs_have_overviews_and_distinct_response_names(
    tmp_path: Path,
) -> None:
    """Keep large maps zoomable and distinguish responses with similar names.

    Args:
        tmp_path: Attempt directory containing original scientific TIFFs and map COGs.
    """
    responses = ("Canopy / cover", "canopy-cover", "植" * 90)
    profile = dict(
        driver="GTiff",
        width=1025,
        height=64,
        crs="EPSG:6933",
        dtype="float32",
        transform=from_origin(0, 32000, 500, 500),
        nodata=-9999,
    )
    score_path = tmp_path / "score.tif"
    difference_path = tmp_path / "differences.tif"
    distance_path = tmp_path / "distance.tif"
    pixels = np.linspace(-2, 2, 64 * 1025, dtype="float32").reshape(64, 1025)
    with (
        rasterio.open(score_path, "w", count=1, **profile) as score,
        rasterio.open(difference_path, "w", count=3, **profile) as differences,
        rasterio.open(distance_path, "w", count=1, **profile) as source,
    ):
        score.write(np.abs(pixels) / 2, 1)
        distances = np.abs(pixels)
        distances[0, :4] = [-9999, 0.25, -9999, -9999]
        source.write(distances, 1)
        differences.descriptions = responses
        for band in differences.indexes:
            differences.write(pixels * band, band)
    distance, *members = write_habitat_map_cogs(
        score_path, difference_path, distance_path, tmp_path
    )
    assert distance.name == "environmental_distance"
    with (
        rasterio.open(tmp_path / distance.storage_name) as layer,
        rasterio.open(distance_path) as original,
    ):
        assert layer.count == 1
        assert layer.overviews(1)
        np.testing.assert_array_equal(layer.read(1), original.read(1))
        np.testing.assert_array_equal(layer.read_masks(1), original.read_masks(1))
    assert len({member.name for member in members}) == len(responses)
    assert [member.member_label for member in members[:2]] == list(responses[:2])
    paths = [
        tmp_path / "result.tif",
        *(tmp_path / member.storage_name for member in members),
    ]
    for band, path in enumerate(paths):
        with rasterio.open(path) as cog:
            assert cog.tags(ns="IMAGE_STRUCTURE")["LAYOUT"] == "COG"
            assert cog.overviews(1)
            if band:
                assert cog.descriptions == (responses[band - 1],)
                np.testing.assert_array_equal(cog.read(1), pixels * band)


@pytest.mark.parametrize(
    ("reference_kind", "family"),
    [
        ("raster", None),
        ("uploadedRaster", "lasso"),
        ("vector", "random_forest"),
        ("polygonArea", "xgboost"),
    ],
)
def test_habitat_worker_matches_library_and_publishes_outputs(
    tmp_path: Path,
    habitat_definition: ModelDefinition,
    reference_kind: Literal["raster", "uploadedRaster", "vector", "polygonArea"],
    family: str | None,
) -> None:
    """Match nonzero raster references and polygons to an independent binary run.

    Args:
        tmp_path: Isolated source files, direct library outputs and worker artifacts.
        habitat_definition: Installed recipe with settings suitable for this fixture.
        family: Submitted response estimator, or None to exercise the recipe default.
        reference_kind: Coarse catalog/uploaded raster, filtered vector, or drawing.
            The drawn case uses independent polygons for both area and references.
            The upload case admits a Byte mask and deletes its public source before execution.
            The catalog case includes negative references and invalid nonzero cells.
    """
    rows, columns = np.indices((16, 24))
    environment = rows * 0.3 + columns * 0.07
    habitat_type = (rows // 2 + columns // 2) % 3
    references = rows < 6
    values = {
        "environment": environment,
        "habitat_type": habitat_type,
        "canopy": 1
        + 0.3 * environment
        + 0.1 * habitat_type
        + 0.04 * np.sin(rows + columns)
        + 0.2 * (columns % 3) * ~references,
        "productivity": 2
        + 0.2 * environment
        - 0.15 * habitat_type
        + 0.03 * np.cos(rows * 2 + columns)
        + 0.1 * (rows % 3) * ~references,
        "references": references.astype("float64"),
        "assessment": np.where(columns < 22, 1, 2),
    }
    grid = from_origin(0, 8000, 500, 500)
    response_bands = {
        "productivity": 2 if reference_kind == "vector" else 1,
        "canopy": 1,
    }
    aoi = box(50, 50, 11950, 7950).difference(box(3000, 1000, 5000, 2500))
    outside = geometry_mask([mapping(aoi)], (16, 24), grid)
    paths = {name: tmp_path / f"{name}.tif" for name in values}
    prepared_paths = {name: tmp_path / f"prepared-{name}.tif" for name in values}
    for name, data in values.items():
        prepared = data.astype("float64")
        prepared[outside] = np.nan
        if name == "environment":
            prepared[:, 20:] = np.nan
        with rasterio.open(
            prepared_paths[name],
            "w",
            driver="GTiff",
            count=1,
            width=24,
            height=16,
            dtype="float64",
            crs="EPSG:6933",
            transform=grid,
            nodata=np.nan,
        ) as destination:
            destination.write(prepared, 1)
        spacing = 500
        if name == "environment":
            data = data[:, :20]
        elif name in {"habitat_type", "references", "assessment"}:
            data = data[::2, ::2]
            spacing = 1000
        if name == "references" and reference_kind == "raster":
            # Expected membership above is independent of these source encodings.
            data = data.copy()
            data[:3] = np.resize([1, 2, -3], data[:3].shape)
            data[3:, :5] = [-9999, np.nan, np.inf, -np.inf, 7]
        source_dtype = (
            "uint8"
            if reference_kind == "uploadedRaster" and name == "references"
            else "float64"
        )
        with rasterio.open(
            paths[name],
            "w",
            driver="GTiff",
            count=response_bands.get(name, 1),
            width=data.shape[1],
            height=data.shape[0],
            dtype=source_dtype,
            crs="EPSG:6933",
            transform=from_origin(0, 8000, spacing, spacing),
            nodata=(
                -9999 if name == "references" and reference_kind == "raster" else None
            ),
        ) as destination:
            if destination.count == 2:
                destination.write(np.full_like(data, -5), 1)
            destination.write(data.astype(source_dtype), destination.count)
            if name == "references" and reference_kind == "raster":
                valid = np.full(data.shape, 255, dtype="uint8")
                valid[3:, 4] = 0
                destination.write_mask(valid)
    sources = {
        name: {
            "collectionId": "eolab-mounted-geotiffs",
            "itemId": f"geotiff-{index:024x}",
        }
        for index, name in enumerate(paths)
    }
    catalog_paths = {sources[name]["itemId"]: path for name, path in paths.items()}
    upload_storage: UploadStorage | None = None
    retained_uploads: dict[str, str] = {}
    if reference_kind == "uploadedRaster":
        upload_storage = UploadStorage(tmp_path / "uploads")
        upload_storage.initialize()

        with upload_client(upload_storage) as http:
            admitted = http.post(
                "/api/raster-uploads",
                params={"name": "Reference sites"},
                headers=UPLOAD_HEADERS,
                content=paths["references"].read_bytes(),
            )
            admitted.raise_for_status()
            upload_id = UUID(admitted.json()["id"])
            owner = hashlib.sha256(http.cookies[COOKIE].encode()).hexdigest()
        upload_record, uploaded_path = upload_storage.get_upload_source(
            owner, upload_id, "raster"
        )
        sources["references"] = {"kind": "uploadedRaster", "uploadId": str(upload_id)}
        retained_uploads[str(upload_id)] = upload_storage.retain_source(uploaded_path)
        upload_storage.delete(owner, upload_id)
        assert not upload_storage.is_available(upload_id, "raster")
    area = write_selection(tmp_path / "area.gpkg", [mapping(aoi)], crs="EPSG:6933")
    selected_references = write_selection(
        tmp_path / "references.gpkg",
        [mapping(box(0, 5000, 12000, 8000)), mapping(box(0, 0, 12000, 5000))],
        crs="EPSG:6933",
        values=[1, 2],
        candidate=VectorFilter(
            enabled=True,
            match="all",
            rules=[{"field": "selected", "operator": "eq", "value": 1}],
        ),
    )
    uses_assessment_mask = reference_kind in {"vector", "polygonArea"}
    selections = {item.selection.item_id: item for item in (area, selected_references)}
    inputs = {
        "stack": {
            "predictors": [
                {"name": name, "source": sources[name]}
                for name in ("environment", "habitat_type")
            ],
            "responses": [
                {
                    "name": name,
                    "source": sources[name],
                    "band": response_bands[name],
                }
                for name in ("productivity", "canopy")
            ],
            "categoricalPredictor": "habitat_type",
        },
        "area": {
            "kind": "catalogSelection",
            "selection": area.selection.model_dump(mode="json", by_alias=True),
        },
        "references": (
            {
                "kind": "vector",
                "selection": selected_references.selection.model_dump(
                    mode="json", by_alias=True
                ),
            }
            if uses_assessment_mask
            else {"kind": "raster", "source": sources["references"]}
        ),
        "habitat_mask": sources["assessment"] if uses_assessment_mask else None,
        "preparation": {
            "resampling": {
                "predictor_0": "bilinear",
                "predictor_1": "nearest",
                "response_0": "nearest",
                "response_1": "nearest",
                (
                    "habitat_mask" if uses_assessment_mask else "reference_mask"
                ): "nearest",
            },
        },
    }
    polygon_inputs = {}
    if reference_kind == "polygonArea":
        # Four drawable polygons reproduce the vector AOI's single interior hole.
        assessment_polygons = (
            box(50, 50, 3000, 7950),
            box(5000, 50, 11950, 7950),
            box(3000, 50, 5000, 1000),
            box(3000, 2500, 5000, 7950),
        )
        for field, role, identifier, shapes in (
            ("area", "area", "a" * 32, assessment_polygons),
            ("references", "reference_sites", "b" * 32, (box(0, 5000, 12000, 8000),)),
        ):
            geometries = tuple(
                transform_geom("EPSG:6933", "EPSG:4326", mapping(polygon))
                for polygon in shapes
            )
            payload = PolygonSummaryInput(polygons=geometries)
            checksum = payload.geometry_hash()
            inputs[field] = {
                "kind": "polygonArea",
                "reference": {"id": identifier, "sha256": checksum},
            }
            polygon_inputs[role] = AggregateArea(
                kind="polygons",
                bounds=payload.bounds(),
                geometryHash=checksum,
                geometries=geometries,
            )
    request = ModelRunRequest(
        requestId="habitat-boundary-run",
        label="Habitat fixture",
        utcOffsetMinutes=0,
        model={
            "id": habitat_definition.id,
            "version": habitat_definition.version,
            "definitionSha256": habitat_definition.digest,
        },
        inputs=inputs,
        parameters={} if family is None else {"family": family},
    )
    calculation, invocation = build_model_calculation_request(
        request, ModelRegistry((habitat_definition,))
    )
    expected_family = family or "ridge"
    assert invocation.parameters == {"family": expected_family}
    assert calculation.settings.family == expected_family
    assert calculation.settings.output_grid.model_dump(mode="json") == {
        "crs": "EPSG:6933",
        "pixel_size": [500, 500],
        "origin": [0, 0],
    }
    operation = get_model_operation("habitat.condition.v1")
    identities = {
        item_id: RasterSourceIdentity.read(path)
        for item_id, path in catalog_paths.items()
    }
    submission = build_model_job_submission(
        operation.queue(calculation, polygon_inputs),
        invocation,
        None,
        {
            name: (
                upload_record
                if isinstance(source, UploadedRasterReference)
                else tuple(identities[source.item_id].to_catalog())
            )
            for name, source in operation.extra_sources(calculation).items()
        },
    )

    assert (
        submission.summary["model"]["title"]
        == "Map ecosystem similarity to reference conditions"
    )
    assert submission.summary["model"]["id"] == "habitat-condition"
    assert submission.summary["label"] == "Habitat fixture"

    async def authorize(source: CatalogRasterRequest) -> AuthorizedRaster:
        """Return the fixture's admitted raster identity and native file.

        Args:
            source: Catalog identity supplied by the production worker.

        Returns:
            Authorized fixture raster without a second metadata inspection.
        """
        return AuthorizedRaster(
            catalog_paths[source.item_id], identities[source.item_id]
        )

    async def resolve_selection(selection: VectorSelection) -> ResolvedCatalogSelection:
        """Return the separately authorized AOI or filtered reference source.

        Args:
            selection: Public descriptor requested by the operation.

        Returns:
            The corresponding real GeoPackage and compiled filter.
        """
        resolved = selections[selection.item_id]
        assert resolved.selection == selection
        return resolved

    now = datetime.now(timezone.utc)
    row: dict[str, Any] = {
        "id": "a" * 32,
        "input_uploads": retained_uploads,
        "attempt_id": "b" * 32,
        "operation": "model.run.v1",
        "spec": submission.specification,
        "summary": submission.summary,
        "retained_metadata": submission.retained_metadata,
        "presentation": {"utcOffsetMinutes": 0},
        "reserved_bytes": 0,
        "created_at": now,
        "updated_at": now,
        "expires_at": now + timedelta(hours=1),
        "status": "running",
        "progress": {},
        "error": None,
    }
    if family is None:
        registry = ModelRegistry.load_installed()
        previous = invocation.model.model_dump(mode="json", by_alias=True)
        previous["definition"] = registry.get(
            "habitat-condition", "1.0.0"
        ).to_document()
        # Reconstruct the stored recipe before the output labels and family selector changed.
        retired_output = {
            **previous["definition"]["outputs"]["environmental_distance"],
            "source": "calculate.environmental_applicability",
            "label": "Environmental support",
        }
        previous["definition"]["outputs"][
            "environmental_applicability"
        ] = retired_output
        for output, label in {
            "reference_similarity": "Reference similarity score (0–1)",
            "environmental_distance": "Distance to the nearest reference environment",
        }.items():
            previous["definition"]["outputs"][output]["label"] = label
        for parameters in ({"family": "lasso"}, {}):
            if not parameters:
                previous["definition"]["parameters"] = {}
                previous["definition"]["steps"][0]["parameters"] = {}
            stale_digest = ModelDefinition.model_validate(previous["definition"]).digest
            previous["definitionSha256"] = stale_digest
            saved = ModelInvocation.model_validate(
                {**invocation.model_dump(), "model": previous, "parameters": parameters}
            )
            stale_request = request.model_copy(
                update={
                    "model": request.model.model_copy(
                        update={"definitionSha256": saved.model.definitionSha256}
                    ),
                    "parameters": parameters,
                }
            )
            with pytest.raises(
                ProcessingError, match="Reopen it to use the latest settings"
            ) as failure:
                build_model_calculation_request(stale_request, registry)
            assert failure.value.code == "model_changed"
        # Exercise the exact queued shapes written before family selection.
        queued_invocation = row["retained_metadata"]["invocation"]
        old_recipe = queued_invocation["model"]["definition"]
        old_recipe["outputs"]["environmental_applicability"] = retired_output
        row["summary"]["outputs"]["environmental_applicability"] = {
            **row["summary"]["outputs"]["environmental_distance"],
            "name": "environmental_applicability",
            "label": "Environmental support",
        }
        old_recipe["parameters"] = {}
        old_recipe["steps"][0]["parameters"] = {}
        old_digest = ModelDefinition.model_validate(old_recipe).digest
        queued_invocation["model"]["definitionSha256"] = old_digest
        queued_invocation["parameters"] = {}
        row["summary"]["model"]["definitionSha256"] = old_digest
        del row["spec"]["calculation"]["request"]["settings"]["family"]
    store = Mock()
    configure_prepared_job_store(store, row)
    store.claim_next_job.return_value = row
    store.heartbeat.return_value = True
    store.finish.return_value = True
    artifacts = LocalJobArtifacts(tmp_path / "artifacts")
    artifacts.initialize()
    limits = RasterClipLimits()
    native = create_native_process(limits)
    worker = ProcessingWorker(
        SimpleNamespace(authorize=authorize),
        store,
        artifacts,
        limits,
        native=native,
        areas=SimpleNamespace(resolve_for_sampling=resolve_selection),
        upload_storage=upload_storage,
        operation_settings={operation.id: tmp_path / "habitat-cache"},
    )

    async def execute() -> bool:
        """Run the queued operation and close its supervised native process.

        Returns:
            Whether the worker handled the queued attempt.
        """
        try:
            return await worker.run_once()
        finally:
            await native.close()

    assert asyncio.run(execute())
    artifact = store.finish.call_args.args[2]
    assert artifact is not None, store.finish.call_args
    reported = [
        stage
        for call in store.heartbeat.call_args_list
        for stage in call.args[2].get("stages", ())
    ]
    phases = list(dict.fromkeys(stage["phase"] for stage in reported))
    assert phases == [
        "preparing",
        "preparing_habitat_grid",
        "opening_habitat_inputs",
        "preparing_rasters",
        "preparing_habitat_references",
        "Selecting sample pixels",
        "Reading sample values",
        "Preparing model samples",
        "Fitting response models",
        "Calibrating reference departures",
        "Predicting raster windows",
        "finalizing_habitat_outputs",
        "publishing_outputs",
    ]
    fits = [stage for stage in reported if stage["phase"] == "Fitting response models"][
        -1
    ]
    assert fits["completed"] == fits["total"] and fits["unit"] == "fits"

    ready = {
        **row,
        "status": "ready",
        "artifact": asdict(artifact),
        "retained_outcome": {"status": "ready", "artifact": asdict(artifact)},
    }
    response = ModelJobResponse.model_validate(serialize_processing_job(ready))
    assert response.result.name == "reference_similarity"
    assert response.result.label == "Reference similarity score"
    labels = {file.name: file.label for file in response.artifacts.files}
    assert (
        labels["environmental_distance"]
        == "Predictor distance to nearest reference (in standard deviations)"
    )
    assert "environmental_applicability" not in labels
    assert response.result.presentation == "map"
    assert response.result.preparedInputCoverage is None
    assert "preparedInputCoverage" not in response.model_dump(mode="json")["result"]
    differences = [
        file
        for file in response.artifacts.files
        if file.name.endswith("_observed_minus_expected")
    ]
    assert [file.label for file in differences] == [
        "Observed minus expected · productivity",
        "Observed minus expected · canopy",
    ]
    assert all(
        file.role == "result" and file.mediaType == "image/tiff" for file in differences
    )
    assert {file.name for file in response.artifacts.files} == {
        "reference_similarity",
        "environmental_distance",
        "diagnostics",
        "provenance",
        *(file.name for file in differences),
    }
    diagnostics = next(
        file for file in response.artifacts.files if file.name == "diagnostics"
    )
    assert diagnostics.role == "intermediate"
    assert diagnostics.mediaType == "application/zip"
    assert habitat_definition.outputs["diagnostics"].presentation == "download"
    provenance = json.loads(
        artifacts.artifact_path(row["attempt_id"], "provenance.json").read_text()
    )
    assert provenance["inputs"]["settings"]["family"] == expected_family
    assert provenance["inputs"]["settings"]["output_grid"] == {
        "crs": "EPSG:6933",
        "pixel_size": [500, 500],
        "origin": [0, 0],
    }
    run_yaml = export_model_job_yaml(ready, run=True).decode()
    assert str(tmp_path) not in run_yaml
    assert "coordinates:" not in run_yaml

    settings = calculation.settings
    expected = run_habitat_condition(
        [
            RasterBand(name, prepared_paths[name])
            for name in ("environment", "habitat_type")
        ],
        [RasterBand(name, prepared_paths[name]) for name in ("productivity", "canopy")],
        RasterBand("references", prepared_paths["references"]),
        aoi,
        tmp_path / "direct",
        IntegrityConfiguration(
            family=expected_family,
            **settings.model_dump(
                include=set(IntegrityConfiguration.__dataclass_fields__) - {"family"}
            ),
        ),
        categorical_predictor_name="habitat_type",
        samples_per_class_per_block=settings.samples_per_class_per_block,
        random_seed=settings.random_seed,
        tile_size_pixels=settings.tile_size_pixels,
        tile_origin=settings.tile_origin,
        window_size_pixels=settings.window_size_pixels,
        covariance_shrinkage=settings.covariance_shrinkage,
        assessment_mask=(
            RasterBand("assessment", prepared_paths["assessment"])
            if uses_assessment_mask
            else None
        ),
    )
    private = artifact.private_attachment
    assert private is not None
    private_path = artifacts.artifact_path(row["attempt_id"], private.storage_name)
    fit = SavedHabitatFit.read_attachment(private_path)
    assert private.storage_name not in json.dumps(provenance)
    assert private.storage_name not in run_yaml
    reapplied = apply_habitat_condition(
        fit.calibration,
        [
            RasterBand(name, prepared_paths[name])
            for name in ("environment", "habitat_type")
        ],
        [RasterBand(name, prepared_paths[name]) for name in ("productivity", "canopy")],
        RasterBand("references", prepared_paths["references"]),
        aoi,
        tmp_path / "reapplied",
        window_size_pixels=settings.window_size_pixels,
        assessment_mask=(
            RasterBand("assessment", prepared_paths["assessment"])
            if uses_assessment_mask
            else None
        ),
    )
    diagnostic_names = (
        "expected_reference",
        "observed_minus_expected",
        "standardized_deviation",
        "inference_status",
    )
    actual_path = artifacts.artifact_path(row["attempt_id"], "result.tif")
    with rasterio.open(actual_path) as similarity:
        assert similarity.tags(ns="IMAGE_STRUCTURE")["LAYOUT"] == "COG"
        assert similarity.shape == (16, 24)
        assert similarity.transform == grid
        assert similarity.crs == rasterio.crs.CRS.from_epsg(6933)
        assert similarity.dtypes == (response.result.grid.dtype,) == ("float32",)
        assert similarity.nodata == float(row["summary"]["grid"]["nodata"]) == -9999.0
        similarity_values = similarity.read(1, masked=True)
        assert similarity_values[6:, 20:22].count() > 0
        assert 0 <= similarity_values.min() <= similarity_values.max() <= 1
        assert similarity_values.mask[outside].all()
        assert similarity_values.mask[references].all()
        if uses_assessment_mask:
            assert similarity_values.mask[:, 22:].all()
    with ZipFile(
        artifacts.artifact_path(row["attempt_id"], "diagnostics.zip")
    ) as archive:
        assert set(archive.namelist()) == {f"{name}.tif" for name in diagnostic_names}
        for name in ("reference_similarity", *diagnostic_names):
            data = (
                actual_path.read_bytes()
                if name == "reference_similarity"
                else archive.read(f"{name}.tif")
            )
            with (
                MemoryFile(data) as memory,
                memory.open() as actual,
                rasterio.open(getattr(expected, name)) as original,
                rasterio.open(getattr(reapplied, name)) as reused,
            ):
                assert actual.transform == original.transform
                assert actual.descriptions == original.descriptions
                np.testing.assert_array_equal(actual.read(), original.read())
                np.testing.assert_array_equal(reused.read(), original.read())
                np.testing.assert_array_equal(
                    reused.read_masks(), original.read_masks()
                )
    with rasterio.open(expected.observed_minus_expected) as multiband:
        published = {file.id: file for file in artifact.manifest.files}
        for band, file in enumerate(differences, start=1):
            stored = published[file.artifactId]
            with rasterio.open(actual_path.parent / stored.storage_name) as layer:
                assert layer.tags(ns="IMAGE_STRUCTURE")["LAYOUT"] == "COG"
                assert layer.count == 1
                assert layer.descriptions == (multiband.descriptions[band - 1],)
                assert (
                    layer.crs == multiband.crs
                    and layer.transform == multiband.transform
                )
                assert layer.dtypes == (multiband.dtypes[band - 1],)
                assert layer.nodata == multiband.nodata
                np.testing.assert_array_equal(layer.read(1), multiband.read(band))
                np.testing.assert_array_equal(
                    layer.read_masks(1), multiband.read_masks(band)
                )
    distance = next(
        file
        for file in response.artifacts.files
        if file.name == "environmental_distance"
    )
    assert (
        distance.role == "result"
        and habitat_definition.outputs[distance.name].saveEligible
    )
    with (
        rasterio.open(expected.environmental_distance) as original,
        rasterio.open(reapplied.environmental_distance) as reused,
        rasterio.open(
            actual_path.parent / published[distance.artifactId].storage_name
        ) as layer,
    ):
        assert layer.tags(ns="IMAGE_STRUCTURE")["LAYOUT"] == "COG"
        assert layer.count == 1
        assert layer.descriptions == original.descriptions
        np.testing.assert_array_equal(layer.read(1), original.read(1))
        np.testing.assert_array_equal(layer.read_masks(1), original.read_masks(1))
        np.testing.assert_array_equal(reused.read(), original.read())
        np.testing.assert_array_equal(reused.read_masks(), original.read_masks())
    assert all(path.is_file() for path in actual_path.parent.iterdir())


@pytest.mark.parametrize(
    "invalid",
    [
        "duplicate-name",
        "missing-category",
        "reserved-name",
        "sample-row-predictor",
        "sample-weight-response",
        "unknown-family",
        "missing-resampling",
        "grid-crs",
        "grid-pixel-size",
        "grid-origin",
        "automatic-grid-crs",
        "automatic-grid-pixel-size",
        "automatic-grid-origin",
        "automatic-whole-raster",
        "automatic-mask-method",
        "reference-bilinear",
        "reference-cubic",
        "reference-average",
        "reference-mode",
    ],
)
def test_habitat_rejects_ambiguous_stack_or_preparation(
    habitat_definition: ModelDefinition, invalid: str
) -> None:
    """Reject ambiguous variables, invalid resampling and user grid overrides.

    Args:
        habitat_definition: Installed Habitat recipe with fixture settings.
        invalid: Invalid variable choices or preparation submitted by the caller.
    """
    layer = {
        "name": {
            "reserved-name": "spatial_fold",
            "sample-row-predictor": "row",
        }.get(invalid, "environment"),
        "source": {
            "collectionId": "eolab-mounted-geotiffs",
            "itemId": "geotiff-aaaaaaaaaaaaaaaaaaaaaaaa",
        },
    }
    preparation: dict[str, Any] = {
        "resampling": {
            "predictor_0": "nearest",
            "response_0": "nearest",
            "reference_mask": "nearest",
        },
    }
    if invalid == "missing-resampling":
        del preparation["resampling"]["reference_mask"]
    elif invalid.startswith("reference-"):
        preparation["resampling"]["reference_mask"] = invalid.removeprefix("reference-")
    elif invalid.removeprefix("automatic-") == "grid-crs":
        preparation["crs"] = "EPSG:6933"
    elif invalid.removeprefix("automatic-") == "grid-pixel-size":
        preparation["pixelSize"] = [750, 750]
    elif invalid.removeprefix("automatic-") == "grid-origin":
        preparation["origin"] = [0, 0]
    request = ModelRunRequest(
        requestId="invalid-habitat-run",
        label="Invalid stack",
        utcOffsetMinutes=0,
        model={
            "id": habitat_definition.id,
            "version": habitat_definition.version,
            "definitionSha256": habitat_definition.digest,
        },
        inputs={
            "stack": {
                "predictors": [layer],
                "responses": [
                    {
                        **layer,
                        "name": {
                            "duplicate-name": layer["name"],
                            "sample-weight-response": "area_weight_m2",
                        }.get(invalid, "condition"),
                    }
                ],
                "categoricalPredictor": (
                    "missing" if invalid == "missing-category" else layer["name"]
                ),
            },
            "area": {"kind": "wholeRaster"},
            "references": {"kind": "raster", "source": layer["source"]},
            "habitat_mask": None,
            "preparation": preparation,
        },
        parameters={},
    )
    if invalid == "unknown-family":
        request.parameters["family"] = "linear"
    if invalid.startswith("automatic-"):
        request.inputs["stack"] = {"kind": "earthEngine", "year": 2018}
        if invalid == "automatic-whole-raster":
            request.inputs["preparation"]["resampling"] = {"reference_mask": "nearest"}
        else:
            request.inputs["area"] = {
                "kind": "selectedArea",
                "selectedBounds": {
                    "west": -110,
                    "south": 45,
                    "east": -109,
                    "north": 46,
                },
            }
            if invalid.startswith("automatic-grid-"):
                request.inputs["preparation"]["resampling"] = {
                    "reference_mask": "nearest"
                }
    if "grid-" in invalid:
        baseline = request.model_copy(deep=True)
        baseline.inputs["preparation"] = {
            "resampling": request.inputs["preparation"]["resampling"]
        }
        build_model_calculation_request(baseline, ModelRegistry((habitat_definition,)))
    with pytest.raises(ProcessingError) as error:
        build_model_calculation_request(request, ModelRegistry((habitat_definition,)))
    assert error.value.code == "invalid_model_inputs"


def test_habitat_exports_private_predictor_source(
    habitat_definition: ModelDefinition,
) -> None:
    """Keep a published predictor's identity when it is nested inside a stack.

    Args:
        habitat_definition: Installed recipe with small-fixture scientific settings.
    """
    file = JobInputFile("c" * 32, "d" * 32, "e" * 64, 321, "image/tiff", "result")
    private = {
        "kind": "runArtifact",
        "jobId": file.run_id,
        "artifactId": file.artifact_id,
    }
    catalog = {
        "collectionId": "eolab-mounted-geotiffs",
        "itemId": "geotiff-aaaaaaaaaaaaaaaaaaaaaaaa",
    }
    request = ModelRunRequest(
        requestId="private-habitat-run",
        label="Private predictor",
        utcOffsetMinutes=0,
        model={
            "id": habitat_definition.id,
            "version": habitat_definition.version,
            "definitionSha256": habitat_definition.digest,
        },
        inputs={
            "stack": {
                "predictors": [{"name": "environment", "source": private}],
                "responses": [{"name": "condition", "source": catalog, "band": 2}],
                "assessmentYear": 2025,
                "categoricalPredictor": "environment",
            },
            "area": {"kind": "wholeRaster"},
            "references": {"kind": "raster", "source": catalog},
            "habitat_mask": None,
            "preparation": {
                "resampling": {
                    "predictor_0": "nearest",
                    "response_0": "nearest",
                    "reference_mask": "nearest",
                },
            },
        },
        parameters={},
    )
    calculation, invocation = build_model_calculation_request(
        request, ModelRegistry((habitat_definition,))
    )
    operation = get_model_operation("habitat.condition.v1")
    submission = build_model_job_submission(
        operation.queue(calculation, {}),
        invocation,
        None,
        {
            name: file if name == "predictor_0" else (1, 2, 3, 4)
            for name in operation.extra_sources(calculation)
        },
        operation.extra_source_bands(calculation),
    )
    document = RunDocument.model_validate(
        parse_yaml(
            export_model_job_yaml(
                {
                    "id": "a" * 32,
                    "operation": "model.run.v1",
                    "status": "queued",
                    "created_at": datetime.now(timezone.utc),
                    "presentation": {"utcOffsetMinutes": 0},
                    "retained_metadata": submission.retained_metadata,
                },
                run=True,
            ),
            run=True,
        )
    )
    assert document.invocation.inputs["stack"]["predictors"][0]["source"] == private
    assert document.invocation.inputs["preparation"] == request.inputs["preparation"]
    assert document.execution.sources == {}
    assert document.execution.additionalSources["response_0"].band == 2
    assert document.invocation.inputs["stack"]["assessmentYear"] == 2025
    assert document.execution.additionalSources["predictor_0"].sha256 == file.sha256
    assert document.execution.additionalSources["predictor_0"].bytes == file.size


def test_response_selection_refits_samples_with_newly_eligible_pixels(
    tmp_path: Path,
    habitat_definition: ModelDefinition,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Refit for new response coverage and reuse those samples for distance edits.

    Args:
        tmp_path: Local admitted rasters and outputs for the original and edited requests.
        habitat_definition: Installed recipe configured for this small assessment area.
        monkeypatch: Record the actual sample table passed from the sampler to the fit.
    """
    rows, cols = np.indices((16, 24))
    environment = rows * 0.3 + cols * 0.07
    values = {
        "environment": np.where(cols < 22, environment, np.nan),
        "canopy": np.where(
            cols < 22, 1 + 0.3 * environment + 0.04 * np.sin(rows + cols), np.nan
        ),
        "productivity": 2 + 0.2 * environment + 0.03 * np.cos(rows * 2 + cols),
        "reference": rows < 6,
    }
    paths = {}
    references = {}
    for index, (name, data) in enumerate(values.items()):
        path = tmp_path / f"{name}.tif"
        with rasterio.open(
            path,
            "w",
            driver="GTiff",
            width=24,
            height=16,
            count=1,
            crs="EPSG:6933",
            transform=from_origin(0, 8000, 500, 500),
            dtype="float64",
            nodata=np.nan,
        ) as dataset:
            dataset.write(data.astype("float64"), 1)
        paths[name] = path
        references[name] = {
            "collectionId": "eolab-mounted-geotiffs",
            "itemId": f"geotiff-{index:024x}",
        }

    actual_sampler = prepared_runner.sample_prepared_rasters
    sampled_columns = []

    def record_columns(*args: Any, **kwargs: Any) -> Any:
        """Return the upstream samples and retain their source columns for comparison.

        Args:
            *args: Actual reader and AOI supplied by the production runner.
            **kwargs: Sampling configuration and progress arguments.

        Returns:
            The original sample table passed to model fitting.
        """
        table = actual_sampler(*args, **kwargs)
        sampled_columns.append(set(table["column"]))
        return table

    monkeypatch.setattr(prepared_runner, "sample_prepared_rasters", record_columns)
    registry = ModelRegistry((habitat_definition,))
    prior: dict[str, Path] = {}
    previous_key = None
    for response_names in (("canopy",), ("canopy", "productivity")):
        roles = {
            "predictor_0": "environment",
            "reference_mask": "reference",
            **{f"response_{index}": name for index, name in enumerate(response_names)},
        }
        inputs = {
            "stack": {
                "predictors": [
                    {"name": "environment", "source": references["environment"]}
                ],
                "responses": [
                    {"name": name, "source": references[name]}
                    for name in response_names
                ],
            },
            "area": {"kind": "wholeRaster"},
            "references": {"kind": "raster", "source": references["reference"]},
            "habitat_mask": None,
            "preparation": {"resampling": {role: "nearest" for role in roles}},
        }
        request = ModelRunRequest(
            requestId=f"response-selection-{len(response_names)}",
            label="Response selection",
            utcOffsetMinutes=0,
            model={
                "id": habitat_definition.id,
                "version": habitat_definition.version,
                "definitionSha256": habitat_definition.digest,
            },
            inputs=inputs,
            parameters={},
        )
        bound, _ = build_model_calculation_request(request, registry)
        sources = HabitatSources(
            {role: paths[name] for role, name in roles.items()}, {}
        )
        prepared = prepare_habitat_inputs(
            sources, bound, AggregateArea(kind="wholeRaster"), None
        )
        admitted = {
            role: AuthorizedRaster(path, RasterSourceIdentity.read(path))
            for role, path in sources.rasters.items()
        }
        key = habitat_fit_request_key(prepared, admitted)
        assert key is not None and key != previous_key
        settings = bound.settings.model_copy(
            update={"random_seed": bound.settings.random_seed + 1}
        )
        assert key != habitat_fit_request_key(
            prepared.model_copy(
                update={"inputs": bound.model_copy(update={"settings": settings})}
            ),
            admitted,
        )
        for role, replacement in (
            ("response_0", "predictor_0"),
            ("predictor_0", "reference_mask"),
        ):
            assert key != habitat_fit_request_key(
                prepared, {**admitted, role: admitted[replacement]}
            )
        masked_inputs = {
            **inputs,
            "habitat_mask": references["reference"],
            "preparation": {
                "resampling": {
                    **inputs["preparation"]["resampling"],
                    "habitat_mask": "nearest",
                }
            },
        }
        masked, _ = build_model_calculation_request(
            request.model_copy(update={"inputs": masked_inputs}), registry
        )
        assert key == habitat_fit_request_key(
            prepared.model_copy(update={"inputs": masked}), admitted
        )
        full_area = box(0, 0, 12000, 8000)
        cutout = full_area.difference(box(2000, 1000, 3000, 2000))
        training_key = habitat_training_key(
            key, full_area, (mapping(full_area),), None, ()
        )
        assert training_key != habitat_training_key(
            key, cutout, (mapping(full_area),), None, ()
        )
        assert training_key != habitat_training_key(
            key, full_area, (mapping(cutout),), None, ()
        )
        directory = tmp_path / f"run-{len(response_names)}"
        directory.mkdir()
        artifact = calculate_habitat(
            replace(sources, fit_request_key=key, prior_fits=prior),
            prepared,
            directory,
            RasterAggregateLimits(),
        )
        attachment = artifact.private_attachment
        assert attachment is not None
        prior[attachment.training_key] = directory / attachment.storage_name
        previous_key = key
    assert len(sampled_columns) == 2
    assert max(sampled_columns[0]) < 22
    assert max(sampled_columns[1]) == 23

    stack = bound.stack.model_copy(update={"predictorWeights": {"environment": 2.5}})
    edited = prepared.model_copy(
        update={"inputs": bound.model_copy(update={"stack": stack})}
    )
    assert habitat_fit_request_key(edited, admitted) == key
    leased = replace(sources, fit_request_key=key, prior_fits=prior)
    cancelled = tmp_path / "interrupted"
    cancelled.mkdir()
    with (
        patch.object(
            prepared_runner.CalibratedHabitatFit,
            "with_distance_weights",
            side_effect=InterruptedError,
        ),
        pytest.raises(InterruptedError),
    ):
        calculate_habitat(leased, edited, cancelled, RasterAggregateLimits())
    assert not (cancelled / "provenance.json").exists()
    assert not (cancelled / "habitat-fit.bin").exists()

    reused, fresh = tmp_path / "reused", tmp_path / "fresh"
    reused.mkdir()
    fresh.mkdir()
    result = calculate_habitat(leased, edited, reused, RasterAggregateLimits())
    assert result.private_attachment is None and len(sampled_columns) == 2
    calculate_habitat(sources, edited, fresh, RasterAggregateLimits())
    assert len(sampled_columns) == 3
    original_fit = json.loads((directory / "provenance.json").read_bytes())["fit"]
    edited_fit = json.loads((reused / "provenance.json").read_bytes())["fit"]
    assert edited_fit["environmentalDistance"] != original_fit["environmentalDistance"]
    assert edited_fit == json.loads((fresh / "provenance.json").read_bytes())["fit"]
    assert {p.name for p in reused.glob("*.tif")} == {
        p.name for p in fresh.glob("*.tif")
    }
    for path in fresh.glob("*.tif"):
        assert (reused / path.name).read_bytes() == path.read_bytes()
    with (
        ZipFile(fresh / "diagnostics.zip") as expected,
        ZipFile(reused / "diagnostics.zip") as actual,
    ):
        assert actual.namelist() == expected.namelist()
        for name in expected.namelist():
            assert actual.read(name) == expected.read(name)

"""Model boundary tests: bounded YAML, immutable recipes and real input contracts."""

import copy
from dataclasses import replace
from pathlib import Path
from typing import Any

import pytest
from pydantic import BaseModel, ConfigDict, Field, TypeAdapter, ValidationError

from eolab_app.processing.model_definitions import (
    ChoiceParameter,
    ModelDefinition,
    ModelRegistry,
)
from eolab_app.processing.model_run_contracts import (
    ModelInvocation,
    ModelLibrary,
    ModelRunRequest,
    RunDocument,
)
from eolab_app.processing.model_runs import build_model_calculation_request
from eolab_app.processing.model_yaml import (
    encode_canonical_json,
    export_yaml,
    parse_yaml,
)
from eolab_app.processing.models import ProcessingError
from model_recipe_support import multiple_output_recipe
from eolab_app.processing.model_operations import OperationOutput
import eolab_app.processing.model_operations as operation_registry
import eolab_app.processing.model_definitions as definitions


@pytest.mark.parametrize(
    "change",
    [
        {"choices": []},
        {"choices": [{"value": "2", "label": "Two"}] * 2},
        {"default": "missing"},
        {"default": 2},
        {"choices": [{"value": 2, "label": "Two"}]},
        {"choices": [{"value": "2", "label": ""}]},
    ],
)
def test_choice_parameter_rejects_invalid_recipe_values(change: dict[str, Any]) -> None:
    """Reject ambiguous choices and defaults outside the recipe's string values.

    Args:
        change: Invalid fields applied to a valid neutral choice definition.
    """
    document = {
        "type": "choice",
        "label": "Resolution",
        "choices": [{"value": "2", "label": "Two meters"}],
        "default": "2",
    }
    assert ChoiceParameter.model_validate(document).default == "2"
    with pytest.raises(ValidationError):
        ChoiceParameter.model_validate({**document, **change})


@pytest.fixture(scope="module")
def installed_models() -> ModelRegistry:
    """Load the read-only model library once for validation tables.

    Returns:
        Installed definitions whose to_document method creates independent edits.

    Raises:
        ProcessingError: If any installed definition cannot be loaded.
    """
    return ModelRegistry.load_installed()


@pytest.mark.parametrize("missing_field", ["source", "primary_input"])
def test_registry_requires_matching_primary_source_declarations(
    installed_models: ModelRegistry, monkeypatch: pytest.MonkeyPatch, missing_field: str
) -> None:
    """Require the primary-source callback and its input name together or neither.

    Args:
        installed_models: Read-only source of validated recipe templates.
        monkeypatch: Isolated trusted-operation registration.
        missing_field: Half of the primary-source declaration to remove.
    """
    definition = installed_models.get("raster-clip", "1.1.0")
    original = operation_registry.get_model_operation("raster.clip.v1")
    monkeypatch.setattr(
        definitions,
        "OPERATIONS",
        {
            **operation_registry.OPERATIONS,
            original.id: replace(original, **{missing_field: None}),
        },
    )
    with pytest.raises(ProcessingError, match="operation contract"):
        ModelRegistry((definition,))


@pytest.mark.parametrize("explicit_type", [False, True])
@pytest.mark.parametrize(
    ("output_kind", "media_type"),
    [
        ("vector", "application/json"),
        ("report", "application/json"),
        ("statistics", "text/csv"),
        ("timeSeries", "application/json"),
    ],
)
def test_registry_rejects_an_unsupported_primary_result(
    installed_models: ModelRegistry,
    monkeypatch: pytest.MonkeyPatch,
    explicit_type: bool,
    output_kind: str,
    media_type: str,
) -> None:
    """Reject primary formats or presentations that cannot appear in a public result.

    Args:
        installed_models: Read-only source of validated recipe templates.
        monkeypatch: Isolated trusted-operation registration.
        explicit_type: Whether YAML declares the type or uses the operation's default.
        output_kind: Registered primary output kind.
        media_type: Declared file format for the download presentation.
    """
    document = installed_models.get("raster-clip", "1.1.0").to_document()
    original = operation_registry.get_model_operation("raster.clip.v1")
    registry = {
        **operation_registry.OPERATIONS,
        original.id: replace(
            original,
            output=OperationOutput(
                "features", output_kind, "download", media_type, "Result"
            ),
        ),
    }
    monkeypatch.setattr(definitions, "OPERATIONS", registry)
    document["outputs"] = {
        "features": {
            "source": "clip.features",
            "role": "result",
            "presentation": "download",
            "saveEligible": False,
        }
    }
    if explicit_type:
        document["outputs"]["features"]["type"] = output_kind
    if explicit_type and output_kind == "report":
        with pytest.raises(ValidationError):
            ModelDefinition.model_validate(document)
        return
    model = ModelDefinition.model_validate(document)
    with pytest.raises(ProcessingError) as error:
        ModelRegistry((model,))
    assert error.value.code == "unsupported_model_operation"


def test_bulk_preparation_cannot_bind_from_a_public_model_recipe() -> None:
    """Reject recipe binding to the operation that may submit admin-owned child jobs."""
    operation = operation_registry.get_model_operation(
        "habitat.retry-missing-inputs.v1"
    )
    with pytest.raises(ProcessingError) as error:
        operation.bind({}, {}, "public-model-request", "Attempted bulk preparation")
    assert error.value.code == "administration_required"
    assert error.value.status == 403


def test_recipe_can_retain_a_registered_geojson_output(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A registered vector file uses the ordinary YAML output binding and map presentation.

    Args:
        monkeypatch: Isolated trusted-operation registration.
    """
    original = operation_registry.get_model_operation("raster.clip.v1")
    registry = {
        **operation_registry.OPERATIONS,
        original.id: replace(
            original,
            additional_outputs=(
                OperationOutput(
                    "area",
                    "vector",
                    "map",
                    "application/geo+json",
                    "Starting area",
                    "intermediate",
                ),
            ),
        ),
    }
    monkeypatch.setattr(operation_registry, "OPERATIONS", registry)
    monkeypatch.setattr(definitions, "OPERATIONS", registry)
    document = ModelRegistry.load_installed().get("raster-clip", "1.1.0").to_document()
    document["outputs"]["starting_area"] = {
        "source": "clip.area",
        "type": "vector",
        "role": "intermediate",
        "presentation": "map",
        "saveEligible": False,
    }
    model = ModelDefinition.model_validate(document)
    assert (
        ModelRegistry((model,))
        .get(model.id, model.version)
        .outputs["starting_area"]
        .type
        == "vector"
    )


def test_recipe_selects_registered_outputs_and_roles(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """YAML names retained intermediates without changing model-name dispatch.

    Args:
        monkeypatch: Scoped fixture operation registry.
    """
    recipe = multiple_output_recipe(monkeypatch)
    assert ModelRegistry((recipe,)).get(recipe.id, recipe.version) == recipe
    for name, change in (
        ("inspected_coverage", {"role": "result"}),
        ("habitat_totals", {"source": "evaluate.unknown"}),
        ("habitat_totals", {"type": "raster"}),
    ):
        document = recipe.to_document()
        document["outputs"][name].update(change)
        with pytest.raises(ProcessingError):
            ModelRegistry((ModelDefinition.model_validate(document),))
    document = recipe.to_document()
    document["outputs"].pop("inspected_coverage")
    assert ModelRegistry((ModelDefinition.model_validate(document),))
    document["outputs"].pop("habitat_result")
    with pytest.raises(ProcessingError):
        ModelRegistry((ModelDefinition.model_validate(document),))


@pytest.mark.parametrize("model_count", [1, 101])
def test_discovery_and_recipe_export_need_no_catalog_or_renderer(
    model_count: int,
) -> None:
    """Expose the full library without a count ceiling or execution dependencies.

    Args:
        model_count: Installed versions, including a library beyond the former cap.
    """
    from fastapi import FastAPI
    from fastapi.testclient import TestClient
    from eolab_app.processing.service import ProcessingService
    from eolab_app.routes.processing import create_processing_router

    definition = ModelRegistry.load_installed().get("raster-summary", "1.1.0")
    definitions = tuple(
        ModelDefinition.model_validate({**definition.to_document(), "version": version})
        for version in [*(f"1.0.{index}" for index in range(model_count)), "20261204.202612041230.1234567890"]
    )
    registry = ModelRegistry(definitions)
    app = FastAPI()
    app.include_router(
        create_processing_router(
            ProcessingService(object(), object(), model_registry=registry)
        )
    )
    with TestClient(app, base_url="https://testserver") as client:
        response = client.get("/api/processing/models")
        assert response.status_code == 200, response.text
        models = response.json()["models"]
        assert len(models) == model_count + 1
        assert {model["version"]: model["definitionSha256"] for model in models} == {
            item.version: item.digest for item in definitions
        }
        model = next(item for item in models if len(item["version"]) == 32)
        assert model["outputFiles"] == {
            "statistics": {
                "label": "Raster statistic for the chosen area",
                "mediaType": "text/csv",
                "multipleFiles": False,
            }
        }
        recipe = client.get(
            f"/api/processing/models/raster-summary/versions/{model['version']}/yaml"
        )
        assert recipe.status_code == 200
        assert "no-store" in recipe.headers["cache-control"]
        assert int(recipe.headers["content-length"]) == len(recipe.content)
        assert (
            ModelDefinition.model_validate(parse_yaml(recipe.content)).digest
            == model["definitionSha256"]
        )


def test_setup_describes_file_names_without_changing_the_exported_recipe() -> None:
    """Expose aliases, default labels and collections only in model discovery."""
    installed = ModelRegistry.load_installed()
    document = installed.get("raster-calculator", "1.0.0").to_document()
    document["outputs"]["gain"] = document["outputs"].pop("raster")
    calculator = ModelDefinition.model_validate(document)
    downstream = installed.get("downstream-beneficiaries", "5.0.0")
    registry = ModelRegistry((calculator, downstream))
    library = ModelLibrary.model_validate({"models": registry.list_models()})
    outputs = {model.id: model.output_files for model in library.models}
    assert set(outputs[calculator.id]) == {"gain"}
    assert outputs[calculator.id]["gain"].label == "Calculated raster"
    assert outputs[calculator.id]["gain"].mediaType == "image/tiff"
    assert (
        outputs[downstream.id]["coverage"].label
        == "Downstream area including the buffer"
    )
    assert outputs[downstream.id]["routing_dem"].multipleFiles
    for model in library.models:
        assert model.to_document() == registry.get(model.id, model.version).to_document()
        assert model.digest == model.definitionSha256


def summary_request() -> dict[str, Any]:
    """Load the reviewed synthetic submission used for boundary-only tests.

    Returns:
        Independent path-free request data.
    """
    import json

    return json.loads(
        Path("docs/model-examples/raster-summary.request.json").read_text()
    )


def test_installed_summary_matches_approved_example_and_round_trips() -> None:
    """Installed package discovery and YAML round trips preserve definition identity."""
    definition = ModelRegistry.load_installed().get("raster-summary", "1.1.0")
    example = parse_yaml(
        Path("docs/model-examples/raster-summary.model.yaml").read_bytes()
    )
    assert definition.to_document() == example
    reloaded = ModelDefinition.model_validate(
        parse_yaml(export_yaml(definition.to_document()))
    )
    assert encode_canonical_json(reloaded.to_document()) == encode_canonical_json(
        definition.to_document()
    )
    assert definition.digest == summary_request()["model"]["definitionSha256"]
    with pytest.raises(TypeError):
        definition.inputs["other"] = definition.inputs["raster"]
    with pytest.raises(TypeError):
        definition.steps[0].inputs["other"] = definition.steps[0].inputs["raster"]
    with pytest.raises(ValidationError):
        definition.inputs["raster"].label = "Changed"


def test_run_example_has_typed_path_free_execution_and_round_trips() -> None:
    """Validate the complete Run YAML example, including its resolved grid policy."""
    document = RunDocument.model_validate(
        parse_yaml(
            Path("docs/model-examples/raster-summary.run.yaml").read_bytes(), run=True
        )
    )
    normalized = document.model_dump(mode="json", by_alias=True, exclude_unset=True)
    reloaded = RunDocument.model_validate(
        parse_yaml(export_yaml(normalized, run=True), run=True)
    )
    assert normalized == reloaded.model_dump(
        mode="json", by_alias=True, exclude_unset=True
    )
    assert normalized["execution"]["limits"] == {"resultTtlSeconds": 86_400}
    assert normalized["execution"]["grid"]["width"] == 10
    assert "grid" not in normalized["execution"]["sources"]["raster"]
    incomplete = copy.deepcopy(normalized)
    incomplete["execution"].pop("grid")
    with pytest.raises(
        ValidationError, match="Prepared execution must include its grid"
    ):
        RunDocument.model_validate(incomplete)
    missing_source = copy.deepcopy(normalized)
    missing_source["execution"]["sources"] = {}
    with pytest.raises(ValidationError, match="Execution sources do not match"):
        RunDocument.model_validate(missing_source)
    for field in ("runtimeSeconds", "processMemoryBytes", "reservedBytes"):
        retired = copy.deepcopy(normalized)
        retired["execution"]["limits"][field] = 600
        with pytest.raises(ValidationError, match="Extra inputs are not permitted"):
            RunDocument.model_validate(retired)
    normalized["execution"]["source_path"] = "/private/raster.tif"
    with pytest.raises(ValidationError):
        RunDocument.model_validate(normalized)


@pytest.mark.parametrize(
    "document",
    [
        b"key: 1\nkey: 2",
        b"key: &x [1,2]\nother: *x",
        b"key: !!python/object:object {}",
        b"key: 2026-10-08",
        b"key: .inf",
        b"1: value",
        b"<<: {}",
        b"{}\n---\n{}",
        b"%YAML 1.1\n---\n{}",
        b"key: " + b"[" * 40 + b"]" * 40,
        b"key: [" + b"1," * 2050 + b"]",
        b"key: " + b"a" * 65536,
        b"\xff",
    ],
    ids=[
        "duplicate",
        "alias",
        "tag",
        "timestamp",
        "nonfinite",
        "nonstring-key",
        "merge",
        "multidocument",
        "directive",
        "depth",
        "nodes",
        "bytes",
        "encoding",
    ],
)
def test_yaml_rejects_unsupported_or_unbounded_documents(document: bytes) -> None:
    """Reject structure and content hazards before model construction.

    Args:
        document: Invalid or excessive YAML fixture.
    """
    with pytest.raises(ProcessingError, match="YAML document"):
        parse_yaml(document)


@pytest.mark.parametrize(
    "change",
    [
        {"schema": "eolab.model/v99"},
        {"unknown": True},
        {"steps": []},
        {"executionProfile": "/tmp/profile"},
        {"id": "../model"},
        {"version": "20261204.202612041230.12345678901"},
    ],
)
def test_definition_rejects_invalid_contract_fields(
    installed_models: ModelRegistry, change: dict[str, Any]
) -> None:
    """Reject unknown fields and unsupported schema shapes.

    Args:
        installed_models: Read-only source of validated recipe templates.
        change: Top-level invalid replacement fields.
    """
    value = installed_models.get("raster-summary", "1.1.0").to_document()
    with pytest.raises(ValidationError):
        ModelDefinition.model_validate({**value, **change})


@pytest.mark.parametrize(
    "kind", ["operation", "input", "output", "default", "parameter", "duplicate"]
)
def test_registry_rejects_definitions_that_cannot_execute(
    installed_models: ModelRegistry, kind: str
) -> None:
    """Fail library readiness rather than hide incompatible installed recipes.

    Args:
        installed_models: Read-only source of validated recipe templates.
        kind: ModelSchema mismatch introduced into a valid recipe.
    """
    definition = installed_models.get("raster-summary", "1.1.0")
    value = definition.to_document()
    if kind == "operation":
        value["steps"][0]["operation"] = "python.shell.v1"
    elif kind == "input":
        value["inputs"]["raster"]["type"] = "mask_source"
    elif kind == "output":
        value["outputs"]["statistics"]["source"] = "calculate.unknown"
    elif kind == "default":
        value["parameters"]["summary"]["default"] = "pixelValue(a)"
    elif kind == "parameter":
        value["steps"][0]["parameters"]["expression"] = {"parameter": "missing"}
    with pytest.raises((ProcessingError, ValidationError)):
        replacement = ModelDefinition.model_validate(value)
        ModelRegistry(
            (replacement, replacement) if kind == "duplicate" else (replacement,)
        )


def test_model_defaults_bind_to_existing_aggregate_contract() -> None:
    """A real summary request uses native aggregate validation, with explicit defaults."""
    value = summary_request()
    value["parameters"] = {}
    calculation, invocation = build_model_calculation_request(
        ModelRunRequest.model_validate(value), ModelRegistry.load_installed()
    )
    assert calculation.calculations[0].expression == "sum(a)"
    assert invocation.parameters == {"summary": "sum(a)"}
    assert calculation.selectedBounds.west == -1
    assert invocation.model.definition.digest == value["model"]["definitionSha256"]


@pytest.mark.parametrize(
    "kind", ["path", "parameter", "formula", "digest", "area", "input", "nan"]
)
def test_model_submission_rejects_invalid_bindings(
    installed_models: ModelRegistry, kind: str
) -> None:
    """Reject arbitrary paths, unknown fields, unavailable identities and bad formulas.

    Args:
        installed_models: Read-only source of validated recipe templates.
        kind: Invalid public input to exercise.
    """
    value = summary_request()
    if kind == "path":
        value["inputs"]["raster"]["path"] = "/private/input.tif"
    elif kind == "parameter":
        value["parameters"]["memory"] = 100000
    elif kind == "formula":
        value["parameters"]["summary"] = "__import__('os')"
    elif kind == "digest":
        value["model"]["definitionSha256"] = "0" * 64
    elif kind == "area":
        value["inputs"]["area"]["wholeRaster"] = True
    elif kind == "input":
        del value["inputs"]["raster"]
    else:
        value["parameters"]["summary"] = float("nan")
    with pytest.raises((ProcessingError, ValidationError)):
        build_model_calculation_request(
            ModelRunRequest.model_validate(value), installed_models
        )


def test_saved_model_input_endpoint_preserves_ownership_and_expiry() -> None:
    """Expose exact setup JSON only to the owning session during metadata retention."""
    import hashlib
    from datetime import datetime, timedelta, timezone
    from fastapi import FastAPI
    from fastapi.testclient import TestClient
    from eolab_app.processing.service import ProcessingService
    from eolab_app.routes.processing import COOKIE, create_processing_router

    _, invocation = build_model_calculation_request(
        ModelRunRequest.model_validate(summary_request()),
        ModelRegistry.load_installed(),
    )
    owner = hashlib.sha256(b"a" * 64).hexdigest()
    row = {
        "catalog_inputs": [],
        "operation": "model.run.v1",
        "presentation": {"utcOffsetMinutes": 0},
        "status": "ready",
        "metadata_expires_at": None,
        "retained_metadata": {
            "invocation": invocation.model_dump(mode="json", by_alias=True)
        },
    }

    class SessionJobStore:
        """Supply a saved run only to the test's authorized browser session."""

        def get(
            self, identifier: str, requesting_owner: str, *, include_input_names: bool = False
        ) -> dict[str, Any]:
            """Read the test run after matching its job ID and session.

            Args:
                identifier: Requested public job ID.
                requesting_owner: Hash of the requesting session cookie.
                include_input_names: Include names for this fixture's retained vector inputs.

            Returns:
                The test's saved job record.

            Raises:
                ProcessingError: If the requested job is not owned by this session.
            """
            if identifier != "1" * 32 or requesting_owner != owner:
                raise ProcessingError("job_not_found", "Job unavailable", 404)
            return {**row, "vector_input_names": {}} if include_input_names else row

    app = FastAPI()
    app.include_router(
        create_processing_router(ProcessingService(SessionJobStore(), object()))
    )
    with TestClient(app, base_url="https://testserver") as client:
        path = f"/api/processing/jobs/{'1' * 32}/invocation"
        assert client.get(path).status_code == 404
        client.cookies.set(COOKIE, "a" * 64)
        response = client.get(path)
        assert response.status_code == 200, response.text
        assert response.json() == invocation.model_dump(mode="json", by_alias=True)
        assert "no-store" in response.headers["cache-control"]
        row["metadata_expires_at"] = datetime.now(timezone.utc) - timedelta(seconds=1)
        assert client.get(path).status_code == 410
        row["metadata_expires_at"] = None
        row["status"] = "deleted"
        assert client.get(path).status_code == 410


@pytest.mark.parametrize("kind", ["selectedArea", "catalogSelection", "polygonGroup"])
def test_clip_recipe_records_explicit_area_inputs(
    installed_models: ModelRegistry, kind: str
) -> None:
    """Record each explicit Raster clip area in the execution request and run.

    Args:
        installed_models: Read-only source of validated recipe templates.
        kind: Supported box, filtered polygon layer or polygon group area.
    """
    from eolab_app.processing.clip_models import ClipJobRequest
    from eolab_app.processing.model_run_contracts import ModelInvocation

    definition = installed_models.get("raster-clip", "1.1.0")
    assert (
        ModelDefinition.model_validate(
            parse_yaml(export_yaml(definition.to_document()))
        ).digest
        == definition.digest
    )
    body = summary_request()
    body["model"] = {
        "id": definition.id,
        "version": definition.version,
        "definitionSha256": definition.digest,
    }
    body["parameters"] = {}
    selection = {
        "collectionId": "eolab-mounted-vectors",
        "itemId": "countries",
        "assetKey": "data",
        "layerName": "countries",
        "filter": {"enabled": True, "match": "all", "rules": []},
    }
    if kind == "catalogSelection":
        body["inputs"]["area"] = {"kind": kind, "selection": selection}
    elif kind == "polygonGroup":
        body["inputs"]["area"] = {
            "kind": kind,
            "name": "AOI layers",
            "members": [
                {"label": "Countries", "selection": selection},
                {
                    "label": "Watersheds",
                    "selection": {**selection, "itemId": "watersheds"},
                },
            ],
        }
    request, invocation = build_model_calculation_request(
        ModelRunRequest.model_validate(body), installed_models
    )
    assert isinstance(request, ClipJobRequest)
    if kind == "polygonGroup":
        from eolab_app.processing.model_operations import get_model_operation

        selections = get_model_operation("raster.clip.v1").vector_selections(request)
        assert [
            source.model_dump(mode="json", by_alias=True)
            for source in selections.values()
        ] == [member["selection"] for member in body["inputs"]["area"]["members"]]
    assert invocation.parameters == {} and invocation.inputs == body["inputs"]
    assert (
        ModelInvocation.model_validate_json(invocation.model_dump_json(by_alias=True))
        == invocation
    )


@pytest.mark.parametrize(
    "area",
    [
        {"kind": "wholeRaster"},
        {"kind": "polygonArea", "reference": {"id": "a" * 32, "checksum": "b" * 64}},
        {"kind": "polygonGroup", "name": "No members", "members": []},
    ],
)
def test_clip_model_rejects_unsupported_area_kinds(
    installed_models: ModelRegistry, area: dict[str, Any]
) -> None:
    """Models cannot bypass the clip operation's explicit-area contract.

    Args:
        installed_models: Read-only source of validated recipe templates.
        area: An area supported by summaries but not by clip submission.
    """
    definition = installed_models.get("raster-clip", "1.1.0")
    body = summary_request()
    body["parameters"] = {}
    body["model"] = {
        "id": definition.id,
        "version": definition.version,
        "definitionSha256": definition.digest,
    }
    body["inputs"]["area"] = area
    with pytest.raises(ProcessingError, match="inputs"):
        build_model_calculation_request(
            ModelRunRequest.model_validate(body), installed_models
        )


def test_clip_recipe_rejects_extra_parameters_and_mismatched_output_contract() -> None:
    """A clip model cannot accept formulas or declare a scalar table result."""
    registry = ModelRegistry.load_installed()
    definition = registry.get("raster-clip", "1.1.0")
    body = summary_request()
    body["model"] = {
        "id": definition.id,
        "version": definition.version,
        "definitionSha256": definition.digest,
    }
    body["parameters"] = {"summary": "sum(a)"}
    with pytest.raises(ProcessingError, match="declared parameters"):
        build_model_calculation_request(ModelRunRequest.model_validate(body), registry)
    document = definition.to_document()
    document["outputs"]["raster"]["presentation"] = "table"
    with pytest.raises(ProcessingError, match="operation contract"):
        ModelRegistry((ModelDefinition.model_validate(document),))


@pytest.mark.parametrize(
    "model_id,wrong_type", [("raster-summary", "raster"), ("raster-clip", "statistics")]
)
def test_recipe_cannot_mislabel_its_operation_output(
    installed_models: ModelRegistry, model_id: str, wrong_type: str
) -> None:
    """YAML labels may change, but its declared scientific type must match execution.

    Args:
        installed_models: Read-only source of validated recipe templates.
        model_id: Installed recipe to change.
        wrong_type: Type inconsistent with the registered operation.
    """
    document = installed_models.get(model_id, "1.1.0").to_document()
    next(iter(document["outputs"].values()))["type"] = wrong_type
    with pytest.raises(ProcessingError, match="operation contract"):
        ModelRegistry((ModelDefinition.model_validate(document),))


@pytest.mark.parametrize("policy", [{}, {"version": "raster.clip.v1"}])
def test_saved_policy_must_include_the_registered_numerical_facts(
    policy: dict[str, Any],
) -> None:
    """Incomplete or different operation policies cannot masquerade as summary execution.

    Args:
        policy: Incomplete or incompatible persisted numerical policy.
    """
    from eolab_app.processing.model_run_contracts import ModelExecution

    with pytest.raises(ValidationError):
        ModelExecution.model_validate(
            {
                "state": "pending",
                "applicationBuild": "test",
                "operations": {
                    "calculate": {
                        "id": "raster.aggregate.v1",
                        "implementationRevision": "a" * 64,
                    }
                },
                "sources": {"raster": {"sourceSignature": "b" * 64, "band": 1}},
                "numericalPolicy": policy,
            }
        )


def test_downstream_recipe_binds_fixed_sources_and_settings(tmp_path: Path) -> None:
    """Bind the admitted watershed and numerical settings while users supply mask and values.

    Args:
        tmp_path: Catalog mount containing the watershed in its licensed folder.
    """
    from eolab_app.catalog.geopackage import build_stac_items
    from eolab_app.processing.downstream_models import DownstreamRequest
    from eolab_app.processing.model_definitions import FixedInputBinding
    from eolab_app.processing.model_run_contracts import ModelInvocation
    from test_catalog_geopackage import write_geopackage_layer

    registry = ModelRegistry.load_installed()
    definition = registry.get("downstream-beneficiaries", "5.0.0")
    assert set(definition.inputs) == {"starting_mask", "values"}
    binding = definition.steps[0].inputs["hydrology"]
    assert isinstance(binding, FixedInputBinding)
    settings = definition.steps[0].inputs["settings"]
    assert isinstance(settings, FixedInputBinding)
    assert settings.value.pit_fill_search_limit == 1000
    submitted = ModelRunRequest(
        utcOffsetMinutes=0,
        requestId="a" * 32,
        label="Configured source run",
        model={
            "id": definition.id,
            "version": definition.version,
            "definitionSha256": definition.digest,
        },
        inputs={
            "starting_mask": {
                "kind": "raster",
                "source": {
                    "collectionId": "eolab-mounted-geotiffs",
                    "itemId": "geotiff-" + "1" * 24,
                },
            },
            "values": {
                "collectionId": "eolab-mounted-geotiffs",
                "itemId": "geotiff-" + "2" * 24,
            },
        },
    )
    calculation, invocation = build_model_calculation_request(submitted, registry)
    assert isinstance(calculation, DownstreamRequest)
    assert calculation.hydrology == binding.value
    watershed = (
        tmp_path
        / "restricted_by_license/hydrobasins_level_6/merged_lev06_repaired.gpkg"
    )
    write_geopackage_layer(watershed, "merged_lev06")
    (item,) = build_stac_items(tmp_path, watershed)
    assert calculation.hydrology.watersheds.model_dump(by_alias=True) == {
        "collectionId": item["collection"],
        "itemId": item["id"],
    }
    assert calculation.settings == settings.value
    assert "hydrology" not in invocation.model_dump(mode="json", by_alias=True)
    saved_invocation = invocation.model_dump(mode="json", by_alias=True)
    with pytest.raises(ValidationError, match="hydrology"):
        ModelInvocation.model_validate({**saved_invocation, "hydrology": {}})
    assert (
        ModelInvocation.model_validate_json(invocation.model_dump_json(by_alias=True))
        == invocation
    )
    configured = definition.to_document()["steps"][0]["inputs"]["hydrology"]["value"]
    assert set(configured) == {"dem", "watersheds", "topology"}
    assert set(configured["dem"]) == {"collectionId", "itemId"}
    for unknown in ("hydrology", "dem", "watersheds", "settings"):
        changed = submitted.model_copy(
            update={"inputs": {**submitted.inputs, unknown: configured}}
        )
        with pytest.raises(ProcessingError, match="exactly the model's inputs"):
            build_model_calculation_request(changed, registry)


@pytest.mark.parametrize(
    "problem",
    [
        "missing_source",
        "path",
        "unknown_field",
        "wrong_argument",
        "missing_settings",
        "missing_cutoff",
        "invalid_cutoff",
    ],
)
def test_fixed_downstream_inputs_reject_invalid_recipe_contracts(
    installed_models: ModelRegistry, problem: str
) -> None:
    """Reject invalid configured sources or numerical settings when loading a recipe.

    Args:
        installed_models: Read-only source of validated recipe templates.
        problem: Missing configuration, invalid value or mismatched operation argument.
    """
    document = installed_models.get("downstream-beneficiaries", "5.0.0").to_document()
    binding = document["steps"][0]["inputs"]["hydrology"]
    if problem == "missing_source":
        del binding["value"]["dem"]
    elif problem == "path":
        binding["value"]["dem"] = {"path": "/private/terrain.tif"}
    elif problem == "unknown_field":
        binding["value"]["eligibility"] = True
    elif problem == "missing_settings":
        del document["steps"][0]["inputs"]["settings"]
    elif problem == "missing_cutoff":
        document["steps"][0]["inputs"]["settings"]["value"] = {}
    elif problem == "invalid_cutoff":
        document["steps"][0]["inputs"]["settings"]["value"][
            "pit_fill_search_limit"
        ] = True
    else:
        document["steps"][0]["inputs"]["values"] = binding
        document["inputs"].pop("values")
    with pytest.raises((ValidationError, ProcessingError)):
        ModelRegistry((ModelDefinition.model_validate(document),))


class CalibrationSettings(BaseModel):
    """Supply an integer multiplier to a fixture operation's calibration argument."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    multiplier: int = Field(strict=True, ge=1)


@pytest.fixture
def calibration_recipe(
    installed_models: ModelRegistry,
    monkeypatch: pytest.MonkeyPatch,
) -> tuple[dict[str, Any], list[Any]]:
    """Register a non-hydrology operation with its own configurable input schema.

    Args:
        installed_models: Read-only source of validated recipe templates.
        monkeypatch: Isolated operation registration restored after the test.

    Returns:
        Recipe document and the calibration arguments received by its binder.
    """
    from eolab_app.processing.aggregate_models import AggregateJobRequest

    document = installed_models.get("raster-summary", "1.1.0").to_document()
    original = operation_registry.get_model_operation("raster.aggregate.v1")
    captured: list[Any] = []

    def bind_calibrated_summary(
        inputs: dict[str, Any],
        parameters: dict[str, Any],
        request_id: str,
        label: str,
    ) -> AggregateJobRequest:
        """Record the validated calibration argument before binding ordinary summary inputs.

        Args:
            inputs: User-selected rasters and area plus the calibration configuration.
            parameters: Summary formula values supplied by the generic model binder.
            request_id: Submission retry identity.
            label: User-visible name for the calculation.

        Returns:
            Existing summary request after removing the fixture-only argument.

        Raises:
            ValidationError: If the calibration does not match the registered schema.
        """
        captured.append(inputs["calibration"])
        CalibrationSettings.model_validate(inputs["calibration"])
        return original.bind(
            {name: value for name, value in inputs.items() if name != "calibration"},
            parameters,
            request_id,
            label,
        )

    operation = replace(
        original,
        id="fixture.calibrated_summary.v1",
        inputs=(*original.inputs, ("calibration", "fixture_calibration")),
        fixed_input_models=(("calibration", CalibrationSettings),),
        input_adapters=(("fixture_calibration", TypeAdapter(CalibrationSettings)),),
        bind=bind_calibrated_summary,
    )
    registry = {**operation_registry.OPERATIONS, operation.id: operation}
    monkeypatch.setattr(operation_registry, "OPERATIONS", registry)
    monkeypatch.setattr(definitions, "OPERATIONS", registry)
    document["id"] = "calibrated-summary"
    document["steps"][0]["operation"] = operation.id
    document["steps"][0]["inputs"]["calibration"] = {"value": {"multiplier": 3}}
    return document, captured


@pytest.mark.parametrize("binding_kind", ["fixed", "user"])
def test_operation_owns_fixed_and_user_input_schemas(
    calibration_recipe: tuple[dict[str, Any], list[Any]], binding_kind: str
) -> None:
    """Bind an unfamiliar operation's configuration through its registered schemas.

    Args:
        calibration_recipe: Fixture operation, YAML recipe and captured binder arguments.
        binding_kind: Supply calibration from the recipe or a declared user input.
    """
    document, captured = calibration_recipe
    body = summary_request()
    if binding_kind == "user":
        document["inputs"]["adjustment"] = {
            "type": "fixture_calibration",
            "label": "Calibration",
        }
        document["steps"][0]["inputs"]["calibration"] = {"input": "adjustment"}
        body["inputs"]["adjustment"] = {"multiplier": 3}
    definition = ModelDefinition.model_validate(parse_yaml(export_yaml(document)))
    registry = ModelRegistry((definition,))
    body["model"] = {
        "id": definition.id,
        "version": definition.version,
        "definitionSha256": definition.digest,
    }
    calculation, invocation = build_model_calculation_request(
        ModelRunRequest.model_validate(body), registry
    )
    assert calculation.calculations[0].expression == "sum(a)"
    assert invocation.inputs == body["inputs"]
    assert len(captured) == 1
    assert CalibrationSettings.model_validate(captured[0]).multiplier == 3
    if binding_kind == "fixed":
        assert isinstance(captured[0], CalibrationSettings)
        with pytest.raises(ValidationError):
            captured[0].multiplier = 4
    restored = ModelInvocation.model_validate(
        parse_yaml(
            export_yaml(invocation.model_dump(mode="json", by_alias=True), run=True),
            run=True,
        )
    )
    assert restored.model.definition.to_document() == definition.to_document()
    assert restored.model.definition.digest == definition.digest
    assert restored.inputs == invocation.inputs
    if binding_kind == "user":
        body["inputs"]["adjustment"]["multiplier"] = "3"
        with pytest.raises(ProcessingError, match="invalid"):
            build_model_calculation_request(
                ModelRunRequest.model_validate(body), registry
            )


@pytest.mark.parametrize(
    "problem", ["unknown_field", "missing_field", "wrong_type", "undeclared_argument"]
)
def test_operation_rejects_fixed_configuration_outside_its_schema(
    calibration_recipe: tuple[dict[str, Any], list[Any]], problem: str
) -> None:
    """Reject malformed or undeclared fixed arguments without a domain-specific branch.

    Args:
        calibration_recipe: Recipe and registered calibration schema.
        problem: Unsupported setting, absent value, invalid type or unregistered argument.
    """
    document, _ = calibration_recipe
    bindings = document["steps"][0]["inputs"]
    value = bindings["calibration"]["value"]
    if problem == "unknown_field":
        value["unrecognized"] = True
    elif problem == "missing_field":
        value.pop("multiplier")
    elif problem == "wrong_type":
        value["multiplier"] = "3"
    else:
        bindings["unregistered"] = bindings.pop("calibration")
    with pytest.raises((ProcessingError, ValidationError)):
        ModelRegistry((ModelDefinition.model_validate(document),))


@pytest.mark.parametrize("extra", ["hydrology", "arbitrary"])
def test_saved_invocation_rejects_extra_fields(
    installed_models: ModelRegistry,
    extra: str,
) -> None:
    """Saved model inputs reject fields outside the invocation schema.

    Args:
        installed_models: Read-only source of validated recipe templates.
        extra: Undeclared metadata field.
    """
    _, invocation = build_model_calculation_request(
        ModelRunRequest.model_validate(summary_request()),
        installed_models,
    )
    saved = invocation.model_dump(mode="json", by_alias=True)
    saved[extra] = {}
    with pytest.raises(ValidationError):
        ModelInvocation.model_validate(saved)


def test_temporal_stack_recipe_binds_formulas_and_only_the_area_they_use() -> None:
    """Preserve temporal identity and metrics through binding and queued job storage."""
    from eolab_app.processing.temporal_stack_models import TemporalStackRequest
    from eolab_app.processing.temporal_stack_operation import build_stack_submission

    registry = ModelRegistry.load_installed()
    definition = registry.get("temporal-raster-stack", "1.0.0")
    body = {
        "requestId": "temporal-stack-binding",
        "utcOffsetMinutes": 0,
        "model": {
            "id": definition.id,
            "version": definition.version,
            "definitionSha256": definition.digest,
        },
        "inputs": {
            "source": {
                "collectionId": "eolab-temporal-datasets",
                "itemId": "weather",
                "variable": "temperature",
                "startTime": "2000-02-01T00:00:00Z",
                "endTime": "2000-02-01T03:00:00Z",
            },
            "area": {
                "kind": "selectedArea",
                "selectedBounds": {
                    "west": -1,
                    "south": -1,
                    "east": 1,
                    "north": 1,
                },
            },
            "metrics": {
                "calculations": [
                    {"label": "Area mean", "expression": "mean(a)"},
                    {"label": "Clicked pixel", "expression": "pixelValue(a)"},
                ],
                "pixelPoint": {"longitude": 0.0, "latitude": 0.0},
            },
        },
        "parameters": {},
        "label": "Temporal formulas",
    }
    request, invocation = build_model_calculation_request(
        ModelRunRequest.model_validate(body), registry
    )
    assert isinstance(request, TemporalStackRequest)
    assert request.metrics.model_dump(mode="json") == body["inputs"]["metrics"]
    assert (
        request.selectedBounds.model_dump() == body["inputs"]["area"]["selectedBounds"]
    )
    assert request.wholeRaster is None
    assert invocation.inputs == body["inputs"]
    plan = build_stack_submission(request, None)
    operation = operation_registry.get_model_operation(definition.steps[0].operation)
    restored = operation.parse_specification(plan.specification)
    assert restored.request == request
    assert plan.specification["request"]["source"] == body["inputs"]["source"]
    assert plan.summary["source"] == body["inputs"]["source"]
    assert (
        ModelInvocation.model_validate_json(invocation.model_dump_json(by_alias=True))
        == invocation
    )
    body["inputs"]["metrics"]["calculations"].pop(0)
    point_request, _ = build_model_calculation_request(
        ModelRunRequest.model_validate(body), registry
    )
    assert point_request.wholeRaster is True
    assert point_request.selectedBounds is None
    body["inputs"]["metrics"].pop("pixelPoint")
    with pytest.raises(ProcessingError, match="invalid"):
        build_model_calculation_request(ModelRunRequest.model_validate(body), registry)

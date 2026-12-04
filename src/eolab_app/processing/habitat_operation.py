"""Run Habitat condition through existing Processing source and worker contracts."""

from dataclasses import replace
from pathlib import Path
from typing import Any, Callable, cast

from nhi_terrestrial_integrity_modeling.spatial_sampling import (
    build_sample_weight_columns,
)

from eolab_app.bounded_vector import summary_process
from eolab_app.catalog_selection import ModelVectorSelection
from eolab_app.processing.stage_progress import stage_snapshot, stage_start
from eolab_app.sampling_box import sampling_box_bounds
from eolab_app.processing.aggregate_models import AggregateArea, RasterAggregateLimits
from eolab_app.processing.habitat_calculation import (
    HabitatSources,
    habitat_process_target,
)
from eolab_app.processing.habitat_earth_engine import (
    HabitatEarthEngineRuntime,
    nearest_habitat_interpolation,
)
from eolab_app.processing.habitat_runtime import describe_habitat_workload
from eolab_app.processing.habitat_models import (
    OPERATION,
    HabitatCalculationInputs,
    HabitatEarthEngineStack,
    HabitatRequest,
    HabitatSettings,
    PolygonReferenceSites,
    QueuedHabitat,
    VectorReferenceSites,
)
from eolab_app.processing.habitat_preparation_selections import (
    HabitatSubmissionDependencies,
    validate_habitat_preparation_selection,
)
from eolab_app.processing.habitat_raster_cache import manual_band_cache_directory
from eolab_app.processing.habitat_fit import habitat_fit_request_key
from eolab_app.processing.models import PreparedJobPlan, ProcessingError
from eolab_app.processing.operation_context import OperationContext
from eolab_app.polygon_areas import PolygonAreaReference
from eolab_app.processing.raster_operations import bind_area_arguments
from eolab_app.raster.source_models import RasterSourceReference

_SAMPLE_COLUMN_NAMES = frozenset(
    {"row", "column", *build_sample_weight_columns([], {}, pixel_area_m2=1.0)}
)
"""Raster coordinates and the scientific sampler's metadata columns for each pixel."""


async def validate_habitat_submission(
    request: HabitatRequest, dependencies: object | None
) -> dict[str, Any]:
    """Check prepared-input eligibility and describe the admitted calculation workload.

    Args:
        request: Validated Habitat calculation inputs from the model binder.
        dependencies: Composition's HabitatSubmissionDependencies for this operation,
            or None when the operation is not configured. Manual raster inputs do
            not require preparation dependencies.

    Returns:
        Counts for comparing the requested work with completed runs.

    Raises:
        ProcessingError: If Earth Engine inputs lack an authorized prepared Catalog
            selection or cannot be inspected.
        asyncio.CancelledError: After the native coverage reader has stopped.
    """
    plan = await validate_habitat_preparation_selection(
        request, cast(HabitatSubmissionDependencies | None, dependencies)
    )
    request.retain_tile_plan(plan)
    return describe_habitat_workload(
        request, len(plan.coordinates) if plan is not None else None
    )


def bind_habitat(
    inputs: dict[str, Any], parameters: dict[str, Any], request_id: str, label: str
) -> HabitatRequest:
    """Bind the recipe's explicit layer choices and settings to a Habitat request.

    Args:
        inputs: Validated layers, area, preparation choices and fixed settings.
        parameters: Selected response model family, including the recipe default.
        request_id: Submission identifier retained by the model-run service.
        label: Run name retained by the model-run service.

    Returns:
        Path-free operation inputs using the existing assessment-area fields.

    Raises:
        ValidationError: If the selected layers or settings are invalid.
        ProcessingError: If a manual variable uses a sample metadata name or a
            prepared fit explicitly asks for interpolated inputs.
    """
    request = HabitatRequest(
        stack=inputs["stack"],
        references=inputs["references"],
        habitat_mask=inputs["habitat_mask"],
        preparation=inputs["preparation"],
        settings=HabitatSettings(**inputs["settings"].model_dump(), **parameters),
        **bind_area_arguments(inputs["area"]),
    )
    if isinstance(request.stack, HabitatEarthEngineStack):
        if any(method != "nearest" for method in request.stack.interpolation.values()):
            raise ProcessingError(
                "invalid_interpolation",
                "New Habitat runs use nearest-neighbor inputs.",
                422,
            )
        stack = request.stack.model_copy(
            update={"interpolation": nearest_habitat_interpolation()}
        )
        return request.model_copy(update={"stack": stack})
    conflicts = _SAMPLE_COLUMN_NAMES.intersection(
        band.name for band in (*request.stack.predictors, *request.stack.responses)
    )
    if conflicts:
        names = ", ".join(sorted(conflicts))
        raise ProcessingError(
            "invalid_model_inputs",
            f"The model uses {names} for sample data. Rename the conflicting variables.",
        )
    return request


def get_habitat_request(
    value: HabitatRequest | QueuedHabitat | HabitatCalculationInputs,
) -> HabitatRequest:
    """Return the Habitat request from submitted, queued or prepared inputs.

    Args:
        value: Validated Habitat inputs at any stage of the job.

    Returns:
        The request containing the selected layer identities and fixed settings.
    """
    if isinstance(value, QueuedHabitat):
        return value.request
    return value.inputs if isinstance(value, HabitatCalculationInputs) else value


def get_habitat_raster_sources(
    value: HabitatRequest | QueuedHabitat | HabitatCalculationInputs,
) -> dict[str, RasterSourceReference]:
    """Declare all selected rasters for ordinary authorization and retention.

    Keys identify captured stack positions and selected mask roles. Automatic
    inputs have no pre-existing raster source except any user-selected masks.

    Args:
        value: Validated request or saved specification.

    Returns:
        Manual predictors/responses, raster references and optional habitat mask.
    """
    return get_habitat_request(value).get_raster_sources()


def get_habitat_vector_selections(
    request: HabitatRequest,
) -> dict[str, ModelVectorSelection]:
    """Return independently selected AOI and reference vectors for upload retention.

    Args:
        request: Validated Habitat inputs.

    Returns:
        Vector descriptors keyed by area or reference_sites, when selected.
    """
    selections = {}
    if request.catalogSelection is not None:
        selections["area"] = request.catalogSelection
    if isinstance(request.references, VectorReferenceSites):
        selections["reference_sites"] = request.references.selection
    return selections


def get_habitat_polygon_inputs(
    request: HabitatRequest,
) -> dict[str, PolygonAreaReference]:
    """Identify the drawn assessment and reference polygons for admission.

    Args:
        request: Validated Habitat inputs.

    Returns:
        Owned polygon references keyed by area or reference_sites when selected.
    """
    inputs = {}
    if request.polygonArea is not None:
        inputs["area"] = request.polygonArea
    if isinstance(request.references, PolygonReferenceSites):
        inputs["reference_sites"] = request.references.reference
    return inputs


def build_habitat_submission(
    request: HabitatRequest, polygons: dict[str, AggregateArea]
) -> PreparedJobPlan:
    """Queue selected Habitat inputs without opening raster or vector data.

    Args:
        request: Validated layer selections and scientific settings.
        polygons: Owned assessment and reference polygons copied at admission.

    Returns:
        A durable, path-free request for an independent model run.
    """
    queued = QueuedHabitat(
        request=request,
        prepareMissingInputs=isinstance(request.stack, HabitatEarthEngineStack),
        tilePlan=request.admitted_tile_plan,
        polygonArea=polygons.get("area"),
        referencePolygons=polygons.get("reference_sites"),
    )
    return PreparedJobPlan(
        operation=queued.operation,
        specification=queued.model_dump(mode="json", by_alias=True),
        summary={},
    )


async def resolve_habitat_sources(
    context: OperationContext, request: HabitatRequest
) -> HabitatSources:
    """Resolve the selected vectors and collect authorized raster paths for native work.

    Args:
        context: Existing worker capabilities and authorized additional rasters.
        request: Captured layer and area selections.

    Returns:
        Ephemeral native sources; no paths or resolved vectors enter stored inputs.

    Raises:
        ProcessingError: If vector reading is unavailable.
        SelectionUnavailableError: If a selected vector cannot be read.
    """
    selections = get_habitat_vector_selections(request)
    if selections and context.areas is None:
        raise ProcessingError(
            "selection_unavailable", "Vector selection reader is unavailable.", 409
        )
    vectors = {
        name: await context.areas.resolve_for_sampling(selection)
        for name, selection in selections.items()
    }
    return HabitatSources(
        rasters={name: source.source_path for name, source in context.rasters.items()},
        vectors=vectors,
    )


async def prepare_habitat(
    context: OperationContext, queued: QueuedHabitat, primary: None
) -> PreparedJobPlan:
    """Prepare the selected area on the model's grid in the supervised worker process.

    Args:
        context: Existing source, lifecycle and native-execution capabilities.
        queued: Accepted inputs and any retained assessment or reference polygons.
        primary: None; all selected raster roles use ordinary additional sources.

    Returns:
        Saved calculation inputs with the area descriptor and calculated output grid.

    Raises:
        ProcessingError: If selected features cannot be read or the grid cannot
            be calculated.
        SelectionUnavailableError: If a selected vector is unavailable.
    """
    await context.report_progress(
        stage_snapshot([stage_start("preparing_habitat_grid")])
    )
    request = queued.request
    sources = await resolve_habitat_sources(context, request)
    if queued.polygonArea is not None:
        area = queued.polygonArea
    elif request.wholeRaster:
        area = AggregateArea(kind="wholeRaster")
    elif request.samplingBox is not None:
        area = AggregateArea(
            kind="samplingBox",
            bounds=sampling_box_bounds(request.samplingBox),
            samplingBox=request.samplingBox,
        )
    elif request.selectedBounds is not None:
        area = AggregateArea(
            kind="bounds", bounds=request.selectedBounds.canonical_tuple()
        )
    else:
        resolved = sources.vectors["area"]
        success, summary = await context.run_native(
            summary_process, (resolved, None), None, context.native
        )
        if not success:
            raise ProcessingError("selection_unavailable", summary, 409)
        area = AggregateArea(
            kind="catalogSelection",
            bounds=summary["bbox"],
            catalogSelection=request.catalogSelection,
        )
    status, prepared = await context.run_native(
        habitat_process_target,
        (
            "prepare",
            (
                sources,
                request,
                area,
                queued.referencePolygons,
                queued.prepareMissingInputs,
                queued.tilePlan,
            ),
        ),
        None,
        context.native,
    )
    if status != "ok":
        raise ProcessingError(*prepared)
    return PreparedJobPlan(
        operation=prepared.operation,
        specification=prepared.model_dump(mode="json", by_alias=True),
        summary={},
    )


async def prepare_habitat_execution(
    context: OperationContext, spec: HabitatCalculationInputs, primary: None
) -> tuple[HabitatSources, HabitatCalculationInputs]:
    """Resolve current input access and look up the owner's compatible private fit.

    Args:
        context: Worker capabilities and authorized additional rasters.
        spec: Saved area, grid and scientific settings.
        primary: None; Habitat declares its individual raster roles explicitly.

    Returns:
        Authorized paths and vector readers, privately leased candidate fits,
        and the saved calculation inputs. The native runner checks the actual
        polygons and available tile publications before applying a candidate.

    Raises:
        ProcessingError: If vector reading or the prepared-input cache is unavailable.
        SelectionUnavailableError: If a selected vector cannot be read.
    """
    sources = await resolve_habitat_sources(context, spec.inputs)
    runtime = context.operation_settings.get(OPERATION)
    cache_directory = (
        runtime.cache_directory
        if isinstance(runtime, HabitatEarthEngineRuntime)
        else cast(Path | None, runtime)
    )
    if isinstance(spec.inputs.stack, HabitatEarthEngineStack):
        if cache_directory is None:
            raise ProcessingError(
                "habitat_cache_unavailable",
                "The Ecosystem Condition input cache is unavailable. "
                "Ask your administrator to check the server configuration.",
                503,
            )
        sources = HabitatSources(
            sources.rasters,
            sources.vectors,
            cache_directory,
        )
    elif cache_directory is not None:
        root = cache_directory.parent / "habitat-aligned"
        scopes = {}
        for name, reference in spec.inputs.get_raster_sources().items():
            if name.startswith(("predictor_", "response_")):
                scope = manual_band_cache_directory(
                    root, reference, context.rasters[name]
                )
                if scope is not None:
                    scopes[name] = scope
        sources = HabitatSources(
            sources.rasters, sources.vectors, band_cache_directories=scopes
        )
    if context.find_private_attachments is not None:
        key = habitat_fit_request_key(spec, context.rasters)
        if key is not None:
            candidates = await context.find_private_attachments(key)
            sources = replace(sources, fit_request_key=key, prior_fits=candidates)
    return sources, spec


def select_habitat_execution(
    spec: HabitatCalculationInputs, context: OperationContext
) -> tuple[Callable[..., None], str, RasterAggregateLimits]:
    """Select the Habitat native target and existing Processing lifecycle settings.

    Args:
        spec: Saved Habitat calculation inputs.
        context: Worker execution capabilities.

    Returns:
        Native calculation target, action and shared lifecycle settings.
    """
    return habitat_process_target, "calculate", context.aggregate_limits


def describe_habitat_policy(spec: HabitatCalculationInputs) -> HabitatSettings:
    """Return the scientific settings captured for Run YAML provenance.

    Args:
        spec: Saved Habitat calculation inputs.

    Returns:
        The selected estimator and settings used for sampling, fitting and prediction.
    """
    return spec.inputs.settings


def describe_habitat_result(
    summary: dict[str, Any],
    artifact: dict[str, Any],
    numerical_policy: dict[str, Any] | None,
) -> dict[str, Any]:
    """Describe the map, its prepared input coverage and any local spatial validation.

    Args:
        summary: Persisted public output grid.
        artifact: Completed map metadata. Newly calculated cached-input runs
            include coverage; manual stacks and older saved results do not.
        numerical_policy: Captured fitting settings, unused for these file counts.

    Returns:
        Raster result fields with localValidation for adapted spatial holdouts and
        preparedInputCoverage for cached-input runs. inputMaps identifies the
        scientific configuration and individual bands used by an on-demand fit.
        Counts describe available files, not the coverage of valid source pixels.
    """
    result = {"grid": summary["grid"], "validPixels": artifact["valid_pixels"]}
    if artifact.get("local_validation") is not None:
        result["localValidation"] = artifact["local_validation"]
    coverage = artifact.get("prepared_input_coverage")
    if coverage is not None:
        result["preparedInputCoverage"] = {
            "requiredTiles": coverage["required_tiles"],
            "cachedTiles": coverage["cached_tiles"],
            "missingTiles": coverage["missing_tiles"],
        }
    if artifact.get("input_map_bands"):
        result["inputMaps"] = {
            "configurationSha256": coverage["configuration_sha256"],
            "bands": artifact["input_map_bands"],
        }
    return result

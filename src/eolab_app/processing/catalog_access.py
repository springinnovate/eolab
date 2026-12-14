"""Identify the original catalog datasets a queued calculation uses, including spatial filters."""

from collections.abc import Iterable
from typing import Any, TYPE_CHECKING

from pydantic import BaseModel

from eolab_app.catalog.selection_permissions import (
    catalog_layer_uses,
    selected_catalog_uses,
)
from eolab_app.catalog.vector_contract import CatalogVectorRequest

from eolab_app.catalog_selection import (
    ArtifactVectorSelection,
    ModelVectorSelection,
    referenced_layers,
)
from eolab_app.processing.aggregate_models import AggregateSpec
from eolab_app.processing.clip_models import ClipSpec
from eolab_app.raster.models import CatalogRasterRequest
from eolab_app.raster.source_models import (
    RasterAnalysisSourceReference,
    RunArtifactReference,
    TemporalIntervalSelection,
    TemporalVariableSelection,
)
from eolab_jobs_protocol.catalog import CatalogUse

if TYPE_CHECKING:
    from eolab_app.processing.model_operations import ModelOperation


def calculation_catalog_inputs(
    operation: str,
    rasters: Iterable[RasterAnalysisSourceReference | TemporalIntervalSelection],
    selections: Iterable[ModelVectorSelection],
    *,
    calculation: BaseModel | None = None,
    configured_vectors: Iterable[CatalogVectorRequest] = (),
) -> tuple[CatalogUse, ...]:
    """Identify catalog reads from the installed operation's selected raster and vector inputs.

    Args:
        operation: Registered calculation, including the operation inside a model run.
        rasters: Primary and additional rasters used by that operation.
        selections: Vectors used as data or as spatial predicates.
        calculation: Bound request used to distinguish derived pixels from
            original values. Without it the operation's export rules apply.
        configured_vectors: Original vector layers bound directly by the recipe.

    Returns:
        Permissions to retain with the calculation. Clips and formulas that can
        export original values require download access. Verified match counts,
        polygon masks and summary statistics require analysis permission.
        Private run files contribute their own catalog requirements at admission.
    """
    from eolab_app.processing.model_operations import get_model_operation

    installed = get_model_operation(operation)
    requires_download = installed.exported_input_kind == "raster" and not (
        calculation is not None
        and installed.is_derived_raster is not None
        and installed.is_derived_raster(calculation)
    )
    uses: dict[CatalogUse, None] = {}
    for raster in rasters:
        if isinstance(raster, (CatalogRasterRequest, TemporalVariableSelection)):
            read = CatalogUse(
                collection=raster.collection_id, item=raster.item_id, action="analyze"
            )
            uses[read] = None
            if requires_download:
                uses[read.model_copy(update={"action": "downloads"})] = None
    for selection in selections:
        uses.update(
            dict.fromkeys(
                selected_catalog_uses(
                    selection,
                    "analyze",
                    includes_source_geometry=installed.exported_input_kind == "vector",
                )
            )
        )
    for layer in configured_vectors:
        uses.update(dict.fromkeys(catalog_layer_uses(layer, "analyze")))
    return tuple(uses)


def parent_artifacts(
    rasters: Iterable[RasterAnalysisSourceReference | TemporalIntervalSelection],
    selections: Iterable[ModelVectorSelection],
) -> tuple[tuple[str, str], ...]:
    """Identify the exact private files read by a calculation, including spatial predicates.

    Args:
        rasters: Primary and additional rasters.
        selections: Vector targets and the layers referenced by their spatial filters.

    Returns:
        Distinct pairs of public run ID and artifact ID.
    """
    files = dict.fromkeys(
        (raster.job_id, raster.artifact_id)
        for raster in rasters
        if isinstance(raster, RunArtifactReference)
    )
    for selection in selections:
        for layer in (selection, *referenced_layers(selection.filter)):
            if isinstance(layer, ArtifactVectorSelection):
                files[layer.jobId, layer.artifactId] = None
    return tuple(files)


def model_output_catalog_uses(
    operation: "ModelOperation[Any, Any, Any]",
    request: Any,
    outputs: dict[str, dict[str, Any]],
) -> dict[str, tuple[CatalogUse, ...]]:
    """Identify original dataset permissions for the particular file a recipe publishes.

    Args:
        operation: Installed operation that declares which outputs reproduce their inputs.
        request: Bound input identities after recipe constants and arguments are combined.
        outputs: Requested canonical outputs and their recipe aliases.

    Returns:
        Download permissions by published file name. Private inputs already contribute
        their specific file requirements to the job when admitted.
    """
    if not operation.original_output_sources:
        return {}
    sources = dict(operation.vector_selections(request))
    if operation.source is not None:
        sources[operation.primary_input] = operation.source(request)
    policies = {}
    for output, role in operation.original_output_sources:
        if (
            output != "provenance"
            and output not in outputs
            and output != operation.output.name
        ):
            continue
        source = sources[role]
        uses = ()
        if isinstance(source, CatalogVectorRequest):
            uses = catalog_layer_uses(source, "downloads")
        elif isinstance(source, (CatalogRasterRequest, TemporalVariableSelection)):
            uses = (
                CatalogUse(
                    collection=source.collection_id,
                    item=source.item_id,
                    action="downloads",
                ),
            )
        if uses:
            if output == operation.output.name:
                policies["$result"] = uses
            if output == "provenance" or output in outputs:
                name = (
                    "provenance" if output == "provenance" else outputs[output]["name"]
                )
                policies[name] = uses
    return policies


def stored_output_catalog_uses(
    job: dict[str, Any], selector: str
) -> tuple[CatalogUse, ...]:
    """Return additional catalog permissions for a public result, provenance, or manifest file.

    Args:
        job: Owned job or live transfer row containing its output manifest and retained invocation.
        selector: An opaque file ID, "$result", "$provenance", or "$legacy" for a transfer
            created before individual files were recorded.

    Returns:
        Additional permissions for the selected output, including older model runs.

    Raises:
        ProcessingError: The file is unknown or its original input cannot be established.
    """
    from eolab_app.processing.artifact_manifest import read_artifact_manifest
    from eolab_app.processing.model_operations import get_model_operation
    from eolab_app.processing.model_run_contracts import (
        MODEL_OPERATION,
        ModelInvocation,
    )
    from eolab_app.processing.model_runs import bind_model_invocation
    from eolab_app.processing.models import ProcessingError
    from eolab_jobs_protocol.catalog import CATALOG_USES

    if job["operation"] != MODEL_OPERATION:
        return ()
    summary = job["summary"]
    policies = summary.get("catalogOutputUses")
    if policies is None:
        try:
            installed = get_model_operation(summary["operationId"])
            if not installed.original_output_sources:
                return ()
            invocation = ModelInvocation.model_validate(
                job["retained_metadata"]["invocation"]
            )
            if invocation.model.definition.steps[0].operation != installed.id:
                raise ValueError("The saved recipe identifies another operation.")
            request = bind_model_invocation(invocation, job["job_id"])
            policies = model_output_catalog_uses(installed, request, summary["outputs"])
        except (KeyError, ValueError, TypeError, ProcessingError) as error:
            raise ProcessingError(
                "catalog_permission_denied",
                "The original inputs for this file are unavailable.",
                403,
            ) from error
    if not policies:
        return ()
    if selector == "$legacy":
        return tuple(
            dict.fromkeys(
                use
                for values in policies.values()
                for use in CATALOG_USES.validate_python(values)
            )
        )
    if selector == "$provenance":
        name = "provenance"
    elif selector == "$result":
        name = selector
    else:
        stored = (job.get("artifact") or {}).get("manifest")
        if not stored:
            raise ProcessingError(
                "result_unavailable", "This result is no longer available.", 409
            )
        file = next(
            (
                entry
                for entry in read_artifact_manifest(stored).files
                if entry.id == selector
            ),
            None,
        )
        if file is None:
            raise ProcessingError(
                "artifact_not_found", "This result file is unavailable.", 404
            )
        name = file.name
    return CATALOG_USES.validate_python(policies.get(name, ()))


def historical_catalog_inputs(
    job: dict[str, Any],
) -> tuple[tuple[CatalogUse, ...], tuple[tuple[str, str], ...]] | None:
    """Identify the original datasets and parent runs in a pre-migration calculation.

    Args:
        job: Stored operation, worker plan and retained model invocation from the database.

    Returns:
        Exact catalog uses and references to earlier runs, or None when the retained
        record cannot establish the complete set of original inputs.
    """
    operation, specification = job["operation"], job["spec"]
    from eolab_app.processing.habitat_preparation_models import (
        BULK_OPERATION,
        OPERATION,
        HabitatBulkPreparationMetadata,
        HabitatInputPreparationSpec,
        QueuedHabitatBulkPreparation,
        QueuedHabitatInputPreparation,
    )

    if operation == OPERATION:
        if metadata := job.get("retained_metadata"):
            inputs = HabitatInputPreparationSpec.model_validate(metadata).inputs
        elif specification and "request" in specification:
            inputs = QueuedHabitatInputPreparation.model_validate(specification).request
        elif specification:
            inputs = HabitatInputPreparationSpec.model_validate(specification).inputs
        else:
            return None
        selections = (inputs.selection,)
        return calculation_catalog_inputs(operation, (), selections), parent_artifacts(
            (), selections
        )
    if operation == BULK_OPERATION:
        if specification and "request" in specification:
            areas = QueuedHabitatBulkPreparation.model_validate(
                specification
            ).request.areas
            selections = tuple(area.selection for area in areas)
            return calculation_catalog_inputs(
                operation, (), selections
            ), parent_artifacts((), selections)
        metadata = job.get("retained_metadata")
        if (
            metadata
            and HabitatBulkPreparationMetadata.model_validate(metadata).inputs.areaCount
            == 0
        ):
            return (), ()
        return None
    if operation == "model.run.v1":
        calculation = specification["calculation"] if specification else None
        if metadata := job.get("retained_metadata"):
            from eolab_app.processing.model_operations import get_model_operation
            from eolab_app.processing.model_run_contracts import ModelInvocation
            from eolab_app.processing.model_runs import bind_model_invocation

            invocation = ModelInvocation.model_validate(metadata["invocation"])
            operation = invocation.model.definition.steps[0].operation
            # Older Habitat runs could reuse a private fit without retaining its lineage.
            if operation == "habitat.condition.v1" or (
                calculation and calculation["operation"] != operation
            ):
                return None
            installed = get_model_operation(operation)
            request = bind_model_invocation(invocation, job["id"])
            primary = installed.source(request) if installed.source else None
            additional = (
                installed.extra_sources(request) if installed.extra_sources else {}
            )
            rasters = tuple(
                source
                for source in (primary, *additional.values())
                if source is not None
            )
            vectors = tuple(installed.vector_selections(request).values())
            uses = calculation_catalog_inputs(
                operation,
                rasters,
                vectors,
                configured_vectors=(
                    installed.configured_vectors(request)
                    if installed.configured_vectors
                    else ()
                ),
            )
            return uses, parent_artifacts(rasters, vectors)
        if not calculation:
            return None
        operation, specification = calculation["operation"], calculation
    if specification is None or operation not in {
        "raster.clip.v1",
        "raster.aggregate.v1",
    }:
        return None
    selections = []
    if operation == "raster.clip.v1":
        plan = ClipSpec.model_validate(specification)
        rasters = (plan.source,)
    else:
        plan = AggregateSpec.model_validate(specification)
        rasters = tuple(plan.sources.values())
    if plan.area.catalogSelection:
        selections.append(plan.area.catalogSelection)
    return calculation_catalog_inputs(operation, rasters, selections), parent_artifacts(
        rasters, selections
    )

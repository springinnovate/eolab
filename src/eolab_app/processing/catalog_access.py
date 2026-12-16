"""Identify the original catalog datasets a queued calculation uses, including spatial filters."""

from collections.abc import Iterable, Mapping
from typing import Any

from eolab_app.catalog.data_permissions import CatalogIdentity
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
    PinnedRasterReference,
    RasterAnalysisSourceReference,
    RunArtifactReference,
    TemporalIntervalSelection,
    TemporalVariableSelection,
)
from eolab_jobs_protocol.catalog import CatalogUse, current_worker_catalog


def calculation_catalog_inputs(
    job_operation: str,
    rasters: Iterable[RasterAnalysisSourceReference | TemporalIntervalSelection],
    selections: Iterable[ModelVectorSelection],
    *,
    configured_vectors: Iterable[CatalogVectorRequest] = (),
    pin_datasets: Mapping[str, tuple[CatalogIdentity, ...]] | None = None,
) -> tuple[CatalogUse, ...]:
    """List the source permissions required by a Processing job.

    Args:
        job_operation: Outer job operation. A map download uses raster.clip.v1.
            All Data tools use model.run.v1, including Clip a raster.
        rasters: Original raster layers or observations required by the job.
        selections: Vector inputs and their spatial filters.
        configured_vectors: Catalog layers supplied by the recipe.
        pin_datasets: Original datasets from the saved raster authority, keyed by pin ID.

    Returns:
        Analysis uses for every Catalog input, plus download uses for rasters
        requested through the map download endpoint. Private run files inherit
        their parent jobs' permissions separately. A worker submitting a child
        retains only overrides for the exact reads that child needs.

    Raises:
        ValueError: A saved raster lacks its recorded dataset permissions.
    """
    uses: dict[CatalogUse, None] = {}
    for raster in rasters:
        if isinstance(raster, PinnedRasterReference):
            if pin_datasets is None:
                raise ValueError(
                    "The saved raster's original datasets are unavailable."
                )
            datasets = pin_datasets[raster.pin_id]
        elif isinstance(raster, (CatalogRasterRequest, TemporalVariableSelection)):
            datasets = ((raster.collection_id, raster.item_id),)
        else:
            continue
        for collection, item in datasets:
            read = CatalogUse(collection=collection, item=item, action="analyze")
            uses[read] = None
            if job_operation == "raster.clip.v1":
                uses[read.model_copy(update={"action": "downloads"})] = None
    for selection in selections:
        uses.update(dict.fromkeys(selected_catalog_uses(selection, "analyze")))
    for layer in configured_vectors:
        uses.update(dict.fromkeys(catalog_layer_uses(layer, "analyze")))
    if worker := current_worker_catalog.get():
        return tuple(use.with_worker_override(worker[1]) for use in uses)
    return tuple(uses)


def parent_run_ids(
    rasters: Iterable[RasterAnalysisSourceReference | TemporalIntervalSelection],
    selections: Iterable[ModelVectorSelection],
) -> tuple[str, ...]:
    """Identify the runs whose Catalog permissions this calculation inherits.

    Args:
        rasters: Primary and additional raster inputs.
        selections: Vector targets and the layers referenced by their spatial filters.

    Returns:
        Distinct public run IDs containing the selected input files.
    """
    runs = dict.fromkeys(
        raster.job_id for raster in rasters if isinstance(raster, RunArtifactReference)
    )
    for selection in selections:
        for layer in (selection, *referenced_layers(selection.filter)):
            if isinstance(layer, ArtifactVectorSelection):
                runs[layer.jobId] = None
    return tuple(runs)


def historical_catalog_inputs(
    job: dict[str, Any],
) -> tuple[tuple[CatalogUse, ...], tuple[str, ...]] | None:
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
        return calculation_catalog_inputs(operation, (), selections), parent_run_ids(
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
            ), parent_run_ids((), selections)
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
                job["operation"],
                rasters,
                vectors,
                configured_vectors=(
                    installed.configured_vectors(request)
                    if installed.configured_vectors
                    else ()
                ),
            )
            return uses, parent_run_ids(rasters, vectors)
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
    return calculation_catalog_inputs(
        job["operation"], rasters, selections
    ), parent_run_ids(rasters, selections)

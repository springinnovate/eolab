"""Identify the original catalog datasets a queued calculation uses, including spatial filters."""

from collections.abc import Iterable
from typing import Any

from eolab_app.catalog_selection import (
    ArtifactVectorSelection,
    CatalogSelection,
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


def calculation_catalog_inputs(
    operation: str,
    rasters: Iterable[RasterAnalysisSourceReference | TemporalIntervalSelection],
    selections: Iterable[ModelVectorSelection],
    *,
    primary_raster: (
        RasterAnalysisSourceReference | TemporalIntervalSelection | None
    ) = None,
) -> tuple[CatalogUse, ...]:
    """Identify catalog reads from the installed operation's selected raster and vector inputs.

    Args:
        operation: Registered calculation, including the operation inside a model run.
        rasters: Primary and additional rasters used by that operation.
        selections: Vectors used as data or as spatial predicates.
        primary_raster: The main raster when an operation handles it differently from additional inputs.

    Returns:
        Permissions to retain with the calculation. A clip and raster expressions
        can export original pixel values. Their input rasters also require download
        permission. Polygon masks and summary statistics require analysis permission.
        Private run files contribute their own catalog requirements at admission.
    """
    uses: dict[CatalogUse, None] = {}
    for raster in rasters:
        if isinstance(raster, (CatalogRasterRequest, TemporalVariableSelection)):
            read = CatalogUse(
                collection=raster.collection_id, item=raster.item_id, action="analyze"
            )
            uses[read] = None
            if (
                operation == "hydrology.downstream_beneficiaries.v1"
                and raster == primary_raster
            ) or operation in {
                "raster.clip.v1",
                "raster.calculator.v1",
                "temporal.reduce.v1",
            }:
                uses[read.model_copy(update={"action": "downloads"})] = None
    for selection in selections:
        for source in (selection, *referenced_layers(selection.filter)):
            if isinstance(source, CatalogSelection):
                read = CatalogUse(
                    collection=source.collection_id,
                    item=source.item_id,
                    action="analyze",
                )
                uses[read] = None
                asset = read.model_copy(update={"asset": source.assetKey})
                uses[asset] = None
                if operation == "vector.summary.v1" and source is selection:
                    # The output GeoPackage includes dissolved source geometry and group attributes.
                    uses[read.model_copy(update={"action": "downloads"})] = None
                    uses[asset.model_copy(update={"action": "downloads"})] = None
    return tuple(uses)


def parent_run_ids(
    rasters: Iterable[RasterAnalysisSourceReference | TemporalIntervalSelection],
    selections: Iterable[ModelVectorSelection],
) -> tuple[str, ...]:
    """Identify the parent run handles referenced by private rasters, vectors and spatial predicates.

    Args:
        rasters: Every raster read by the operation.
        selections: Vectors selected directly and used by spatial filters.

    Returns:
        Unique public identifiers of the runs whose source permissions must be inherited.
    """
    parents = dict.fromkeys(
        raster.job_id for raster in rasters if isinstance(raster, RunArtifactReference)
    )
    for selection in selections:
        for vector in (selection, *referenced_layers(selection.filter)):
            if isinstance(vector, ArtifactVectorSelection):
                parents[vector.jobId] = None
    return tuple(parents)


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
    if specification is None:
        return None
    if operation == "model.run.v1":
        specification = specification["calculation"]
        operation = specification["operation"]
        if metadata := job["retained_metadata"]:
            # Old Habitat fits could be reused without recording the originating datasets.
            if operation == "habitat.condition.v1":
                return None
            from eolab_app.processing.model_operations import get_model_operation
            from eolab_app.processing.model_run_contracts import ModelInvocation
            from eolab_app.processing.model_runs import bind_model_invocation

            invocation = ModelInvocation.model_validate(metadata["invocation"])
            if invocation.model.definition.steps[0].operation != operation:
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
                primary_raster=primary,
            )
            return uses, parent_run_ids(rasters, vectors)
    if operation not in {"raster.clip.v1", "raster.aggregate.v1"}:
        return None
    selections = []
    if operation == "raster.clip.v1":
        plan = ClipSpec.model_validate(specification)
        rasters = (plan.source,)
        if plan.area.polygonGroup:
            selections.extend(
                member.selection for member in plan.area.polygonGroup.members
            )
    else:
        plan = AggregateSpec.model_validate(specification)
        rasters = tuple(plan.sources.values())
    if plan.area.catalogSelection:
        selections.append(plan.area.catalogSelection)
    return calculation_catalog_inputs(operation, rasters, selections), parent_run_ids(
        rasters, selections
    )

"""Identify the original catalog datasets a queued calculation uses, including spatial filters."""

from collections.abc import Iterable
from typing import Any

from eolab_app.processing.aggregate_models import AggregateSpec
from eolab_app.processing.clip_models import ClipSpec
from eolab_app.raster.source_models import RunArtifactReference
from eolab_app.catalog_selection import ArtifactVectorSelection

from eolab_jobs_protocol.catalog import CatalogUse
from eolab_app.catalog_selection import (
    CatalogSelection,
    ModelVectorSelection,
    referenced_layers,
)
from eolab_app.raster.models import CatalogRasterRequest
from eolab_app.raster.source_models import (
    RasterAnalysisSourceReference,
    TemporalIntervalSelection,
    TemporalVariableSelection,
)


def calculation_catalog_inputs(
    operation: str,
    rasters: Iterable[RasterAnalysisSourceReference | TemporalIntervalSelection],
    selections: Iterable[ModelVectorSelection],
    *,
    copied_raster: RasterAnalysisSourceReference | None = None,
) -> tuple[CatalogUse, ...]:
    """Identify catalog reads from the installed operation's selected raster and vector inputs.

    Args:
        operation: Registered calculation, including the operation inside a model run.
        rasters: Primary and additional rasters used by that operation.
        selections: Vectors used as data or as spatial predicates.
        copied_raster: An operation-specific source whose original values appear in a published output.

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
            if raster == copied_raster or operation in {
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


def historical_catalog_inputs(
    operation: str, specification: dict[str, Any] | None
) -> tuple[CatalogUse, ...] | None:
    """Recover permissions from a complete pre-migration clip or summary plan.

    Args:
        operation: Operation recorded by Processing.
        specification: Original worker plan from the job, never its public summary.

    Returns:
        Verified original sources, or None if the saved plan cannot establish the
        full history. Older run-file inputs can outlive their parent records.
    """
    if specification is None:
        return None
    if operation == "model.run.v1":
        specification = specification["calculation"]
        operation = specification["operation"]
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
    if any(isinstance(raster, RunArtifactReference) for raster in rasters) or any(
        isinstance(vector, ArtifactVectorSelection)
        for selection in selections
        for vector in (selection, *referenced_layers(selection.filter))
    ):
        return None
    return calculation_catalog_inputs(operation, rasters, selections)

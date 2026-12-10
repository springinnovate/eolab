"""Explicit registration of code-installed operation functions and schemas."""

from dataclasses import dataclass
from typing import Callable

from pydantic import BaseModel
from eolab_app.catalog.selection_permissions import selected_catalog_uses
from eolab_jobs_protocol.catalog import CatalogUse
from typing import Literal

from job_service.models import Operation
from job_service.operations.diagnostic import (
    DiagnosticInput,
    DiagnosticResult,
    diagnostic,
)
from eolab_app.vector.outline_operation import (
    OutlineInput,
    OutlineResult,
    calculate_outline,
)
from eolab_app.vector.extent_operation import (
    ExtentInput,
    SelectionExtentResult,
    measure_selected_extent,
)
from eolab_app.vector.selection_operation import (
    ComparisonInput,
    ComparisonResult,
    compare_selected_features,
    LayerStatisticsInput,
    LayerStatisticsResult,
    measure_layer_statistics,
    SelectionMeasurementInput,
    SelectionMeasurementResult,
    measure_selected_features,
)
from eolab_app.vector.field_calculation_operation import (
    FieldCalculationInput,
    FieldCalculationOutcome,
    calculate_vector_fields,
)
from eolab_app.vector.parcel_models import (
    ParcelIdInput,
    ParcelLookupInput,
    ParcelRowsInput,
)
from eolab_app.vector.parcel_operation import (
    ParcelIdResult,
    ParcelLookupResult,
    ParcelRowsResult,
    validate_catalog_parcel_ids,
    lookup_catalog_parcel,
    read_catalog_parcel_rows,
)


@dataclass(frozen=True)
class InstalledOperation:
    """Code-installed schemas and an algorithm returning its constructed result model.

    The child runner passes validated input_model instances to execute, which
    returns a validated result_model instance ready for serialization. The parent
    validates decoded subprocess output against result_model before publishing it.
    """

    name: str
    description: str
    input_model: type[BaseModel]
    result_model: type[BaseModel]
    execute: Callable[[BaseModel], BaseModel]

    def describe(self) -> Operation:
        """Publish JSON schemas for discovery.

        Returns:
            Public operation contract without executable code or paths.
        """
        return Operation(
            name=self.name,
            description=self.description,
            inputSchema=self.input_model.model_json_schema(),
            resultSchema=self.result_model.model_json_schema(),
        )


def vector_data_action(operation: str) -> Literal["view", "analyze"]:
    """Identify the use a registered operation makes of the original vector data.

    Args:
        operation: Installed Jobs operation name.

    Returns:
        View permission for a display outline and analysis permission for interactive
        feature selection, inspection, and calculations.
    """
    if operation == "vector.outline.v1":
        return "view"
    return "analyze"


def vector_catalog_inputs(operation: str, inputs: BaseModel) -> tuple[CatalogUse, ...]:
    """Identify catalog layers and spatial predicates in validated native vector inputs.

    Args:
        operation: Registered operation deciding how the primary layer will be used.
        inputs: Its installed input model, including exact layer and asset selections.

    Returns:
        Direct catalog permissions. The submitting app separately identifies the
        original inputs of private run-file and spatial-read handoffs.
    """
    if isinstance(inputs, LayerStatisticsInput):
        selection = inputs.request.source
    elif isinstance(inputs, FieldCalculationInput):
        selection = inputs.source
    else:
        selection = getattr(inputs, "selection", None)
    return selected_catalog_uses(
        selection,
        vector_data_action(operation),
        includes_source_geometry=isinstance(inputs, OutlineInput)
        and not inputs.locationsOnly,
    )


OPERATIONS = {
    "diagnostic.v1": InstalledOperation(
        "diagnostic.v1",
        "Echo a value, delay then echo, or raise a controlled exception.",
        DiagnosticInput,
        DiagnosticResult,
        diagnostic,
    ),
    "vector.outline.v1": InstalledOperation(
        "vector.outline.v1",
        "Build a simplified display outline from an immutable catalog selection.",
        OutlineInput,
        OutlineResult,
        calculate_outline,
    ),
    "vector.selection-extent.v1": InstalledOperation(
        "vector.selection-extent.v1",
        "Measure original-source bounds of matching catalog, uploaded or run-file features.",
        ExtentInput,
        SelectionExtentResult,
        measure_selected_extent,
    ),
    "vector.selection-measurement.v1": InstalledOperation(
        "vector.selection-measurement.v1",
        "Count matching features in a catalog or uploaded vector layer for an analysis area.",
        SelectionMeasurementInput,
        SelectionMeasurementResult,
        measure_selected_features,
    ),
    "vector.layer-statistics.v1": InstalledOperation(
        "vector.layer-statistics.v1",
        "Summarize numeric fields across every original feature in a vector layer.",
        LayerStatisticsInput,
        LayerStatisticsResult,
        measure_layer_statistics,
    ),
    "vector.intersection.v1": InstalledOperation(
        "vector.intersection.v1",
        "Find whole features intersecting the filtered polygons of an authorized layer.",
        ComparisonInput,
        ComparisonResult,
        compare_selected_features,
    ),
    "vector.field-calculation.v1": InstalledOperation(
        "vector.field-calculation.v1",
        "Calculate whole-layer numeric attributes without changing original sources.",
        FieldCalculationInput,
        FieldCalculationOutcome,
        calculate_vector_fields,
    ),
    "vector.parcel-id-validation.v1": InstalledOperation(
        "vector.parcel-id-validation.v1",
        "Validate one original parcel ID field across an entire Catalog polygon layer.",
        ParcelIdInput,
        ParcelIdResult,
        validate_catalog_parcel_ids,
    ),
    "vector.parcel-rows.v1": InstalledOperation(
        "vector.parcel-rows.v1",
        "Page exact filtered Catalog parcel IDs and original display attributes.",
        ParcelRowsInput,
        ParcelRowsResult,
        read_catalog_parcel_rows,
    ),
    "vector.parcel-lookup.v1": InstalledOperation(
        "vector.parcel-lookup.v1",
        "Find an exact typed ID in the original Catalog parcel layer.",
        ParcelLookupInput,
        ParcelLookupResult,
        lookup_catalog_parcel,
    ),
}

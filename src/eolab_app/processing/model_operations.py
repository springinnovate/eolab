"""Register trusted operations available to YAML models and the Processing worker.

Adding a recipe reuses this registry. Adding an algorithm requires an operation
adapter with its own contracts; YAML never imports or executes arbitrary Python.
"""

from collections.abc import Mapping
from pathlib import Path
from dataclasses import dataclass
from datetime import datetime
from types import MappingProxyType
from typing import Any, Awaitable, Callable, Generic, Literal, TypeVar
from pydantic import BaseModel, TypeAdapter

from eolab_app.catalog.vector_contract import CatalogVectorRequest
from eolab_app.catalog_selection import ModelVectorSelection
from eolab_app.processing.models import Artifact, PreparedJobPlan, ProcessingError
from eolab_app.polygon_areas import PolygonAreaReference
from eolab_app.processing.aggregate_models import (
    AggregateJobRequest,
    AggregateSpec,
    UnpreparedCalculation,
    AggregateArea,
)
from eolab_app.processing.clip_models import ClipJobRequest, ClipSpec, UnpreparedClip
from eolab_app.raster.models import AuthorizedRaster
from eolab_app.raster.source_models import (
    RasterSourceReference,
    RasterAnalysisSourceReference,
    TemporalIntervalSelection,
)
from eolab_app.raster.temporal import ResolvedTemporalInterval, TemporalObservation
from eolab_app.processing import polygon_statistics as zones
from eolab_app.processing import temporal_operation as temporal
from eolab_app.processing import temporal_series_operation as series
from eolab_app.processing import temporal_stack_operation as stack
from eolab_app.processing import vector_summary_operation as vector_summary
from eolab_app.processing.vector_summary import vector_summary_process_target
from eolab_app.processing.vector_summary_models import (
    OPERATION as VECTOR_SUMMARY_OPERATION,
    QueuedVectorSummary,
    VectorSummaryDetails,
    VectorSummaryPolicy,
    VectorSummaryRequest,
    VectorSummarySpec,
)
from eolab_app.processing.temporal_stack_models import (
    QueuedTemporalStack,
    TemporalStackMetrics,
    TemporalStackRequest,
    TemporalStackSpec,
)
from eolab_app.processing.temporal_series_models import (
    AreaStatistic,
    QueuedTemporalSeries,
    TemporalSeriesRequest,
    TemporalSeriesSpec,
)
from eolab_app.processing.temporal_models import (
    PrecipitationConversion,
    TemporalMapRequest,
    QueuedTemporalMap,
    TemporalMapSpec,
    TemporalReduction,
)
from eolab_app.processing import raster_operations as raster
from eolab_app.processing import raster_calculator as calculator
from eolab_app.processing.raster_calculator_models import (
    OPERATION as RASTER_CALCULATOR_OPERATION,
    INPUT_TYPE as RASTER_FORMULA_INPUT,
    QueuedRasterCalculator,
    RasterCalculatorPolicy,
    RasterCalculatorRequest,
    RasterCalculatorSpec,
    RasterFormulaInput,
)
from eolab_app.processing.operation_context import OperationContext
from eolab_app.processing import downstream_operation as downstream
from eolab_app.processing.downstream_models import (
    DownstreamRequest,
    DownstreamSettings,
    QueuedDownstream,
    DownstreamPlan,
    ClosedEdgeDownstreamNumericalPolicy,
    StartingMask,
    VectorStartingMask,
)
from eolab_app.processing.prepared_hydrology import HydrologySources
from eolab_app.processing import flow_area, flow_area_operation as flow
from eolab_app.processing import monthly_aet as aet
from eolab_app.processing import sdr
from eolab_app.processing import forest_runoff
from eolab_app.processing import outlet_runoff
from eolab_app.processing.habitat_runtime import estimate_habitat_completion
from eolab_app.processing import habitat_input_map as input_map
from eolab_app.processing import habitat_operation as habitat
from eolab_app.processing import habitat_preparation as habitat_inputs
from eolab_app.processing import habitat_bulk_preparation as habitat_bulk
from eolab_app.processing.habitat_preparation_models import (
    BULK_OPERATION as HABITAT_BULK_PREPARATION_OPERATION,
    OPERATION as HABITAT_INPUT_PREPARATION_OPERATION,
    HabitatBulkPreparationInputs,
    HabitatBulkPreparationSpec,
    HabitatBulkPreparationSummary,
    QueuedHabitatBulkPreparation,
    HabitatInputPreparationInputs,
    HabitatInputPreparationRequest,
    HabitatInputPreparationSpec,
    QueuedHabitatInputPreparation,
)
from eolab_app.processing.habitat_models import (
    HabitatRequest,
    QueuedHabitat,
    HabitatCalculationInputs,
    HabitatStack,
    HabitatReferences,
    HabitatRecipeSettings,
    HabitatSettings,
    HabitatPreparation,
)

Request = TypeVar("Request", bound=BaseModel)
Queued = TypeVar("Queued", bound=BaseModel)
Prepared = TypeVar("Prepared", bound=BaseModel)


def _area_polygon_inputs(
    reference: PolygonAreaReference | None,
) -> dict[str, PolygonAreaReference]:
    """Name the single polygon input accepted by an area-only operation.

    Args:
        reference: An owned polygon reference, or None for another area kind.

    Returns:
        The reference under the area role, or an empty mapping.
    """
    return {"area": reference} if reference is not None else {}


@dataclass(frozen=True)
class OperationOutput:
    """The result type a registered operation produces, independent of recipe naming.

    Attributes:
        name: Operation output referenced by a recipe's step.output binding.
        kind: Shared result contract, including acquisition completion reports.
        presentation: Supported display mode for that type.
        media_type: Format written by the operation.
        label: Default display label, overridable by the recipe.
        role: Whether this is a final result or a retained scientific intermediate.
        multiple_files: Whether the output contains individually named files.
            Each member keeps its operation-supplied name and appends its member
            label to the recipe's display label.
    """

    name: str
    kind: Literal["statistics", "raster", "vector", "timeSeries", "featureTable", "report"]
    presentation: Literal["table", "map", "download"]
    media_type: str
    label: str
    role: Literal["result", "intermediate"] = "result"
    multiple_files: bool = False


@dataclass(frozen=True)
class VectorPickerRoles:
    """Name the required picker roles an operation reads from one vector argument.

    Attributes:
        argument: Operation input name, before the recipe binds its own input.
        fields: Required single-field picker names.
        row_fields: Required field names in every repeated row.
        row_parameters: Required choice parameter names in every repeated row.
    """

    argument: str
    fields: tuple[str, ...] = ()
    row_fields: tuple[str, ...] = ()
    row_parameters: tuple[str, ...] = ()


@dataclass(frozen=True)
class ModelOperation(Generic[Request, Queued, Prepared]):
    """One installed calculation's contracts and application-level adapters.

    Attributes:
        id: Versioned operation identity selected by YAML.
        inputs: Operation argument names and supported model input types.
        parameters: Parameter names and supported setting types.
        optional_parameters: Arguments an older recipe can omit to use the operation default.
        output: Primary result contract, required by every recipe using this operation.
        additional_outputs: Other complete files recipes may explicitly retain.
        configured_vectors: Catalog layers specified by the recipe and read directly by the worker.
        retired_outputs: Files that older queued recipes requested and the worker no longer produces.
        execution_profile: Server resource policy required by compatible recipes.
        queued_type: Persisted input schema before preparation.
        prepared_type: Persisted execution schema after preparation.
        policy_type: Schema validating recorded numerical implementation facts.
        bind: Translate recipe-bound arguments into the existing request contract.
        before_queue: Optional operation-owned submission check or recording step.
            Admission invokes it after accepted-request recovery and before job
            persistence, with the validated request and only this operation's
            composition-supplied dependencies (or None). It may raise ProcessingError
            or be cancelled; native work must finish cleanup before cancellation
            releases an operation-owned concurrency gate. Shared admission continues
            to own ordinary session/source authorization and queued-job persistence.
            A forecasting operation may return workload counts already available at admission.
        source: Extract the primary Catalog or owned run-file reference. None
            declares that the operation needs no pre-existing primary raster;
            primary_input must also be None.
        polygon_inputs: Return owned polygon references by input role so
            admission can copy their geometry into the queued plan.
        vector_selections: Return selected vectors keyed by operation input name;
            admission retains their uploaded sources. Return an empty mapping
            when the request has no vector selections.
        queue: Capture inputs, including copied polygons keyed by role, and
            ordinary sharing identity. Model admission removes sharing identity.
        prepare: Resolve captured inputs into a native calculation plan. Receives
            None as its primary source when source is None.
        execution: Select the native target, action and execution settings.
        policy: Report effective numerical settings from a prepared plan.
        result: Describe completed values and grid metadata using the saved
            summary, published artifact and recorded numerical policy, when
            that metadata remains available.
        outcome: Describe retained scientific metadata in Run YAML.
        outcome_details_type: Optional operation-owned schema for the outcome's
            details section. Operations without this schema cannot publish details.
        cached: Optional cache reader; None means the operation always computes results.
        reusable: Optional cache-value extractor; None disables result-cache writes.
        primary_input: Argument bound to the primary raster or temporal source,
            or None when source is None.
        primary_raster_band: Whether the calculation reads band one or all
            bands of the primary GeoTIFF, as recorded in Run YAML.
        extra_sources: Named raster files or exact observations to authorize for the run.
        extra_source_bands: One-based band by additional source for run provenance.
        training_rasters: Original rasters used to build a reusable fitted model.
        execution_inputs: Resolve ephemeral native arguments from the stored plan.
            Operations without a primary source supply a callback accepting None;
            the default callback requires an authorized raster.
        fixed_input_models: Argument names and schemas for values fixed in Model YAML.
        input_adapters: Additional operation-owned types accepted by selected inputs.
        vector_picker_roles: Required picker names read by the operation binder.
        requires_raster_grid: Whether preparation must record a raster calculation
            grid. Vector-only operations set False and retain their own policy.
        timed_stages: Retain the operation's measured stage history through publication.
        completion_estimate: Optional remaining-time forecast from this run's saved
            workload, ordered stage observations and the server clock.
        progress_descriptions: Native phase names and their plain user-facing
            descriptions, each containing non-whitespace text up to 200 characters.
            Missing phases use the client's generic running-state description.
            Native progress writers supply the measured work units separately.
        describe_active_work: Format the current stage's private measurements
            and the server time as a running description, never a run forecast.
    """

    id: str
    inputs: tuple[tuple[str, str], ...]
    parameters: tuple[tuple[str, str], ...]
    output: OperationOutput
    execution_profile: str
    queued_type: type[Queued]
    prepared_type: type[Prepared]
    policy_type: type[BaseModel]
    bind: Callable[[dict[str, Any], dict[str, Any], str, str], Request]
    source: (
        Callable[
            [Request | Queued | Prepared],
            RasterAnalysisSourceReference | TemporalIntervalSelection,
        ]
        | None
    )
    polygon_inputs: Callable[[Request], dict[str, PolygonAreaReference]]
    vector_selections: Callable[[Request], dict[str, ModelVectorSelection]]
    queue: Callable[[Request, dict[str, AggregateArea]], PreparedJobPlan]
    prepare: Callable[
        [
            OperationContext,
            Queued,
            AuthorizedRaster | TemporalObservation | ResolvedTemporalInterval | None,
        ],
        Awaitable[PreparedJobPlan],
    ]
    execution: Callable[
        [Prepared, OperationContext],
        tuple[Callable[..., None], str, Any],
    ]
    policy: Callable[[Prepared], BaseModel]
    result: Callable[
        [dict[str, Any], dict[str, Any], dict[str, Any] | None], dict[str, Any]
    ]
    outcome: Callable[[dict[str, Any]], dict[str, Any]]
    outcome_details_type: type[BaseModel] | None = None
    cached: (
        Callable[[OperationContext, Prepared, Path], Awaitable[Artifact | None]] | None
    ) = None
    reusable: (
        Callable[[Prepared, Artifact], dict[str, dict[str, object]] | None] | None
    ) = None
    optional_parameters: tuple[str, ...] = ()
    additional_outputs: tuple[OperationOutput, ...] = ()
    configured_vectors: Callable[[Request], tuple[CatalogVectorRequest, ...]] | None = (
        None
    )
    retired_outputs: tuple[str, ...] = ()
    primary_input: str | None = "raster"
    primary_raster_band: Literal[1, "all"] = 1
    requires_raster_grid: bool = True
    training_rasters: Callable[[Request], tuple[RasterSourceReference, ...]] | None = (
        None
    )
    extra_source_bands: Callable[[Request], dict[str, int]] | None = None
    extra_sources: (
        Callable[
            [Request | Queued | Prepared], Mapping[str, RasterAnalysisSourceReference]
        ]
        | None
    ) = None
    execution_inputs: Callable[
        [
            OperationContext,
            Prepared,
            AuthorizedRaster | TemporalObservation | ResolvedTemporalInterval | None,
        ],
        Awaitable[tuple[Any, Prepared]],
    ] = raster.prepare_raster_execution
    vector_picker_roles: tuple[VectorPickerRoles, ...] = ()
    fixed_input_models: tuple[tuple[str, type[BaseModel]], ...] = ()
    input_adapters: tuple[tuple[str, TypeAdapter[Any]], ...] = ()
    progress_descriptions: tuple[tuple[str, str], ...] = ()
    describe_active_work: Callable[[dict[str, Any], datetime], str] | None = None
    timed_stages: bool = False
    before_queue: (
        Callable[[Request, object | None], Awaitable[dict[str, Any] | None]] | None
    ) = None
    completion_estimate: (
        Callable[
            [dict[str, Any], list[dict[str, Any]], datetime], dict[str, int | None]
        ]
        | None
    ) = None

    def parse_specification(
        self, value: BaseModel | dict[str, Any]
    ) -> Queued | Prepared:
        """Parse stored operation data or reuse its validated specification.

        Args:
            value: Persisted operation specification or its validated model instance.

        Returns:
            Validated queued inputs or prepared execution plan.

        Raises:
            ValueError: If persisted fields or operation identity are invalid.
        """
        if isinstance(value, (self.queued_type, self.prepared_type)):
            return value
        return (
            self.queued_type if "request" in value else self.prepared_type
        ).model_validate(value)


OPERATIONS = MappingProxyType(
    {
        operation.id: operation
        for operation in (
            ModelOperation[
                RasterCalculatorRequest, QueuedRasterCalculator, RasterCalculatorSpec
            ](
                id=RASTER_CALCULATOR_OPERATION,
                inputs=(
                    ("calculation", RASTER_FORMULA_INPUT),
                    ("area", "explicit_area"),
                ),
                parameters=(),
                output=OperationOutput(
                    "raster", "raster", "map", "image/tiff", "Calculated raster"
                ),
                execution_profile="raster-calculator",
                queued_type=QueuedRasterCalculator,
                prepared_type=RasterCalculatorSpec,
                policy_type=RasterCalculatorPolicy,
                bind=calculator.bind_raster_calculator,
                source=None,
                polygon_inputs=calculator.calculator_polygon_inputs,
                vector_selections=calculator.calculator_vector_selections,
                queue=calculator.queue_raster_calculator,
                prepare=calculator.prepare_raster_calculator,
                execution=lambda spec, context: (
                    calculator.raster_calculator_process,
                    "calculate",
                    context.aggregate_limits,
                ),
                policy=RasterCalculatorPolicy.for_spec,
                result=raster.describe_raster_result,
                outcome=raster.describe_raster_outcome,
                primary_input=None,
                extra_sources=calculator.calculator_raster_sources,
                execution_inputs=calculator.prepare_raster_calculator_execution,
                input_adapters=(
                    (RASTER_FORMULA_INPUT, TypeAdapter(RasterFormulaInput)),
                ),
                progress_descriptions=(
                    ("preparing_rasters", "Aligning input rasters"),
                    ("calculating_raster", "Calculating raster values"),
                    ("creating_cog", "Preparing the GeoTIFF"),
                ),
            ),
            ModelOperation[
                input_map.InputMapRequest,
                input_map.QueuedInputMap,
                input_map.InputMapPlan,
            ](
                id=input_map.OPERATION,
                inputs=(("variable", "habitat_input_map"),),
                parameters=(),
                output=OperationOutput(
                    "input_map", "raster", "map", "image/tiff", "Ecosystem input"
                ),
                execution_profile="habitat-condition",
                queued_type=input_map.QueuedInputMap,
                prepared_type=input_map.InputMapPlan,
                policy_type=input_map.InputMapPolicy,
                bind=lambda inputs, parameters, request_id, label: input_map.InputMapRequest.model_validate(
                    inputs["variable"]
                ),
                before_queue=input_map.validate_input_map,
                source=None,
                primary_input=None,
                polygon_inputs=lambda request: {},
                vector_selections=lambda request: {"area": request.selection},
                queue=lambda request, polygons: input_map.queue_input_map(request),
                prepare=input_map.prepare_input_map,
                execution_inputs=input_map.prepare_map_execution,
                execution=lambda spec, context: (
                    input_map.input_map_target,
                    "map",
                    context.aggregate_limits,
                ),
                policy=lambda spec: spec.policy,
                result=raster.describe_raster_result,
                outcome=raster.describe_raster_outcome,
                input_adapters=(
                    ("habitat_input_map", TypeAdapter(input_map.InputMapRequest)),
                ),
                progress_descriptions=(
                    ("creating_input_map", "Writing the selected input map"),
                ),
            ),
            ModelOperation[
                HabitatBulkPreparationInputs,
                QueuedHabitatBulkPreparation,
                HabitatBulkPreparationSpec,
            ](
                id=HABITAT_BULK_PREPARATION_OPERATION,
                inputs=(),
                parameters=(),
                output=OperationOutput(
                    "report",
                    "report",
                    "download",
                    "application/json",
                    "Ecosystem Condition bulk preparation report",
                ),
                execution_profile="habitat-condition",
                queued_type=QueuedHabitatBulkPreparation,
                prepared_type=HabitatBulkPreparationSpec,
                policy_type=HabitatBulkPreparationSummary,
                bind=habitat_bulk.bind_habitat_bulk_preparation,
                source=None,
                polygon_inputs=lambda request: {},
                vector_selections=lambda request: {},
                queue=lambda request, polygons: habitat_bulk.build_habitat_bulk_preparation_submission(
                    request
                ),
                prepare=habitat_bulk.prepare_habitat_bulk_preparation,
                execution=lambda spec, context: (
                    habitat_bulk.habitat_bulk_preparation_process_target,
                    "report",
                    None,
                ),
                policy=lambda spec: HabitatBulkPreparationSummary(
                    areaCount=spec.report.areaCount
                ),
                result=lambda summary, artifact, policy: habitat_bulk.describe_habitat_bulk_preparation_outcome(
                    artifact
                ),
                outcome=habitat_bulk.describe_habitat_bulk_preparation_outcome,
                primary_input=None,
                execution_inputs=habitat_bulk.prepare_habitat_bulk_preparation_execution,
            ),
            ModelOperation[
                zones.PolygonStatisticsInputs,
                zones.QueuedPolygonStatistics,
                zones.PolygonStatisticsPlan,
            ](
                id=zones.OPERATION,
                inputs=(("raster", "raster"), ("polygons", "vector")),
                parameters=(),
                output=OperationOutput(
                    "summary",
                    "featureTable",
                    "download",
                    "text/csv",
                    "Polygon statistics",
                ),
                execution_profile="raster-summary",
                queued_type=zones.QueuedPolygonStatistics,
                prepared_type=zones.PolygonStatisticsPlan,
                policy_type=zones.PolygonStatisticsPolicy,
                bind=lambda inputs, parameters, request_id, label: zones.PolygonStatisticsInputs(
                    raster=inputs["raster"], polygons=inputs["polygons"]["selection"]
                ),
                source=lambda value: (
                    value.request
                    if isinstance(value, zones.QueuedPolygonStatistics)
                    else value
                ).raster,
                primary_input="raster",
                polygon_inputs=lambda request: {},
                vector_selections=lambda request: {"polygons": request.polygons},
                queue=lambda request, polygons: PreparedJobPlan(
                    operation=zones.OPERATION,
                    specification=zones.QueuedPolygonStatistics(
                        request=request
                    ).model_dump(mode="json", by_alias=True),
                    summary={},
                ),
                prepare=zones.prepare_polygon_statistics,
                execution=lambda spec, context: (
                    zones.polygon_statistics_target,
                    "calculate",
                    context.aggregate_limits,
                ),
                execution_inputs=zones.resolve_polygon_statistics_inputs,
                requires_raster_grid=False,
                timed_stages=True,
                progress_descriptions=(
                    ("preparing", "Checking the raster and polygon layer"),
                    ("opening_inputs", "Opening the raster and selected polygons"),
                    ("measuring_polygons", "Calculating raster statistics"),
                    ("finishing_csv", "Finishing the statistics CSV"),
                    ("publishing_outputs", "Checking and saving results"),
                ),
                describe_active_work=zones.describe_polygon_work,
                policy=lambda spec: zones.PolygonStatisticsPolicy(),
                result=lambda summary, artifact, policy: {
                    "featureCount": artifact["feature_count"]
                },
                outcome=lambda artifact: {"statistics": None},
            ),
            ModelOperation[
                VectorSummaryRequest, QueuedVectorSummary, VectorSummarySpec
            ](
                id=VECTOR_SUMMARY_OPERATION,
                inputs=(("vector", "vector"),),
                parameters=(("boundary_tolerance_m", "number"),),
                output=OperationOutput(
                    "summary",
                    "vector",
                    "map",
                    "application/geopackage+sqlite3",
                    "Vector summary",
                ),
                execution_profile="vector-summary",
                queued_type=QueuedVectorSummary,
                prepared_type=VectorSummarySpec,
                policy_type=VectorSummaryPolicy,
                bind=vector_summary.bind_vector_summary,
                vector_picker_roles=(
                    VectorPickerRoles(
                        "vector",
                        fields=("group",),
                        row_fields=("value",),
                        row_parameters=("statistic",),
                    ),
                ),
                source=None,
                polygon_inputs=lambda request: {},
                vector_selections=lambda request: {"vector": request.vector.selection},
                queue=vector_summary.build_vector_summary_submission,
                prepare=vector_summary.prepare_vector_summary,
                execution=lambda spec, context: (
                    vector_summary_process_target,
                    "summarize",
                    None,
                ),
                policy=lambda spec: VectorSummaryPolicy(
                    boundaryToleranceMeters=spec.inputs.boundary_tolerance_m
                ),
                result=vector_summary.describe_vector_summary_result,
                outcome=vector_summary.describe_vector_summary_outcome,
                outcome_details_type=VectorSummaryDetails,
                primary_input=None,
                requires_raster_grid=False,
                execution_inputs=vector_summary.prepare_vector_summary_execution,
                progress_descriptions=(
                    ("reading_vector_features", "Reading polygon features"),
                    (
                        "merging_vector_groups",
                        "Merging polygons and writing group statistics",
                    ),
                ),
            ),
            ModelOperation[
                HabitatInputPreparationRequest,
                QueuedHabitatInputPreparation,
                HabitatInputPreparationSpec,
            ](
                id=HABITAT_INPUT_PREPARATION_OPERATION,
                inputs=(("area", "summary_area"),),
                parameters=(("year", "number"),),
                output=OperationOutput(
                    "report",
                    "report",
                    "download",
                    "application/json",
                    "Ecosystem Condition input preparation report",
                ),
                execution_profile="habitat-condition",
                queued_type=QueuedHabitatInputPreparation,
                prepared_type=HabitatInputPreparationSpec,
                policy_type=HabitatInputPreparationInputs,
                bind=habitat_inputs.bind_habitat_input_preparation,
                before_queue=habitat_inputs.record_habitat_preparation_selection,
                source=None,
                polygon_inputs=lambda request: {},
                vector_selections=lambda request: {"area": request.selection},
                queue=lambda request, polygons: (
                    habitat_inputs.build_habitat_input_preparation_submission(request)
                ),
                prepare=habitat_inputs.prepare_habitat_input_preparation,
                execution=lambda spec, context: (
                    habitat_inputs.habitat_input_preparation_process_target,
                    "acquire",
                    None,
                ),
                policy=lambda spec: spec.inputs,
                result=lambda summary, artifact, policy: (
                    habitat_inputs.describe_habitat_input_preparation_outcome(artifact)
                ),
                outcome=habitat_inputs.describe_habitat_input_preparation_outcome,
                primary_input=None,
                execution_inputs=habitat_inputs.prepare_habitat_input_preparation_execution,
                progress_descriptions=(
                    (
                        "fetching_habitat_tiles",
                        "Preparing Ecosystem Condition input tiles",
                    ),
                ),
            ),
            ModelOperation[HabitatRequest, QueuedHabitat, HabitatCalculationInputs](
                id="habitat.condition.v1",
                inputs=(
                    ("stack", "habitat_stack"),
                    ("area", "summary_area"),
                    ("references", "habitat_references"),
                    ("habitat_mask", "optional_raster"),
                    ("preparation", "raster_preparation"),
                    ("settings", "habitat_settings"),
                ),
                parameters=(("family", "choice"),),
                optional_parameters=("family",),
                output=OperationOutput(
                    "reference_similarity",
                    "raster",
                    "map",
                    "image/tiff",
                    "Reference similarity score",
                ),
                additional_outputs=(
                    OperationOutput(
                        "environmental_distance",
                        "raster",
                        "map",
                        "image/tiff",
                        "Predictor distance to nearest reference (in standard deviations)",
                    ),
                    OperationOutput(
                        "observed_minus_expected",
                        "raster",
                        "map",
                        "image/tiff",
                        "Observed minus expected",
                        multiple_files=True,
                    ),
                    OperationOutput(
                        "diagnostics",
                        "raster",
                        "download",
                        "application/zip",
                        "Response diagnostics",
                        "intermediate",
                    ),
                ),
                retired_outputs=("environmental_applicability",),
                execution_profile="habitat-condition",
                queued_type=QueuedHabitat,
                prepared_type=HabitatCalculationInputs,
                policy_type=HabitatSettings,
                bind=habitat.bind_habitat,
                before_queue=habitat.validate_habitat_submission,
                completion_estimate=estimate_habitat_completion,
                source=None,
                polygon_inputs=habitat.get_habitat_polygon_inputs,
                vector_selections=habitat.get_habitat_vector_selections,
                queue=habitat.build_habitat_submission,
                prepare=habitat.prepare_habitat,
                execution=habitat.select_habitat_execution,
                policy=habitat.describe_habitat_policy,
                result=habitat.describe_habitat_result,
                outcome=raster.describe_raster_outcome,
                primary_input=None,
                extra_sources=habitat.get_habitat_raster_sources,
                extra_source_bands=HabitatRequest.get_raster_bands,
                training_rasters=lambda request: tuple(
                    source
                    for role, source in habitat.get_habitat_raster_sources(
                        request
                    ).items()
                    if role != "habitat_mask"
                ),
                execution_inputs=habitat.prepare_habitat_execution,
                fixed_input_models=(("settings", HabitatRecipeSettings),),
                input_adapters=(
                    ("habitat_stack", TypeAdapter(HabitatStack)),
                    ("habitat_references", TypeAdapter(HabitatReferences)),
                    ("optional_raster", TypeAdapter(RasterSourceReference | None)),
                    ("raster_preparation", TypeAdapter(HabitatPreparation)),
                ),
                timed_stages=True,
                progress_descriptions=(
                    ("preparing", "Checking access to model inputs"),
                    (
                        "preparing_habitat_grid",
                        "Reading the analysis area and building the model grid",
                    ),
                    ("opening_habitat_inputs", "Opening the selected input rasters"),
                    (
                        "assembling_habitat_bands",
                        "Combining input tiles for each selected band",
                    ),
                    ("preparing_rasters", "Preparing model rasters"),
                    ("preparing_habitat_references", "Preparing reference sites"),
                    (
                        "finalizing_habitat_outputs",
                        "Saving rasters and diagnostics",
                    ),
                    ("publishing_outputs", "Checking and saving results"),
                    (
                        "Predicting raster windows",
                        "Calculating similarity to the reference sites",
                    ),
                )
                + tuple(
                    (phase, phase)
                    for phase in (
                        "Selecting sample pixels",
                        "Reading sample values",
                        "Preparing model samples",
                        "Fitting response models",
                        "Calibrating reference departures",
                    )
                ),
            ),
            ModelOperation[
                TemporalStackRequest, QueuedTemporalStack, TemporalStackSpec
            ](
                id="temporal.stack.v1",
                inputs=(
                    ("source", "temporal_interval"),
                    ("area", "summary_area"),
                    ("metrics", "temporal_stack_metrics"),
                ),
                parameters=(),
                output=OperationOutput(
                    "series",
                    "timeSeries",
                    "download",
                    "text/csv",
                    "Temporal raster stack",
                ),
                execution_profile="temporal-area-series",
                queued_type=QueuedTemporalStack,
                prepared_type=TemporalStackSpec,
                policy_type=stack.TemporalStackNumericalPolicy,
                bind=stack.bind_temporal_stack,
                source=series.get_series_source,
                polygon_inputs=lambda request: _area_polygon_inputs(
                    series.get_series_polygon(request)
                ),
                vector_selections=lambda request: (
                    {"area": request.catalogSelection}
                    if request.catalogSelection is not None
                    else {}
                ),
                queue=lambda request, polygons: stack.build_stack_submission(
                    request, polygons.get("area")
                ),
                prepare=stack.prepare_temporal_stack,
                execution=stack.select_stack_execution,
                policy=stack.describe_stack_policy,
                result=stack.describe_stack_result,
                outcome=series.describe_series_outcome,
                primary_input="source",
                execution_inputs=series.prepare_series_execution,
                input_adapters=(
                    ("temporal_interval", TypeAdapter(TemporalIntervalSelection)),
                    ("temporal_stack_metrics", TypeAdapter(TemporalStackMetrics)),
                ),
                progress_descriptions=(
                    ("summarizing", "Calculating each observation"),
                ),
            ),
            ModelOperation[
                TemporalSeriesRequest, QueuedTemporalSeries, TemporalSeriesSpec
            ](
                id="temporal.series.v1",
                inputs=(
                    ("source", "temporal_interval"),
                    ("area", "summary_area"),
                    ("statistic", "area_statistic"),
                ),
                parameters=(),
                output=OperationOutput(
                    "series", "timeSeries", "download", "text/csv", "Area time series"
                ),
                execution_profile="temporal-area-series",
                queued_type=QueuedTemporalSeries,
                prepared_type=TemporalSeriesSpec,
                policy_type=series.TemporalSeriesNumericalPolicy,
                bind=series.bind_temporal_series,
                source=series.get_series_source,
                polygon_inputs=lambda request: _area_polygon_inputs(
                    series.get_series_polygon(request)
                ),
                vector_selections=lambda request: (
                    {"area": request.catalogSelection}
                    if request.catalogSelection is not None
                    else {}
                ),
                queue=lambda request, polygons: series.build_series_submission(
                    request, polygons.get("area")
                ),
                prepare=series.prepare_temporal_series,
                execution=series.select_series_execution,
                policy=series.describe_series_policy,
                result=series.describe_series_result,
                outcome=series.describe_series_outcome,
                primary_input="source",
                execution_inputs=series.prepare_series_execution,
                input_adapters=(
                    ("temporal_interval", TypeAdapter(TemporalIntervalSelection)),
                    ("area_statistic", TypeAdapter(AreaStatistic)),
                ),
                progress_descriptions=(
                    ("summarizing", "Summarizing each observation"),
                ),
            ),
            ModelOperation[TemporalMapRequest, QueuedTemporalMap, TemporalMapSpec](
                id="temporal.reduce.v1",
                inputs=(
                    ("source", "temporal_interval"),
                    ("area", "summary_area"),
                    ("reduction", "temporal_reduction"),
                    ("precipitation", "precipitation_conversion"),
                ),
                parameters=(),
                output=OperationOutput(
                    "raster", "raster", "map", "image/tiff", "Period map"
                ),
                additional_outputs=(
                    OperationOutput(
                        "count",
                        "raster",
                        "map",
                        "image/tiff",
                        "Valid observation count",
                    ),
                ),
                execution_profile="temporal-period-map",
                queued_type=QueuedTemporalMap,
                prepared_type=TemporalMapSpec,
                policy_type=temporal.TemporalMapNumericalPolicy,
                bind=temporal.bind_temporal_map,
                source=temporal.get_temporal_source,
                polygon_inputs=lambda request: _area_polygon_inputs(
                    temporal.get_temporal_polygon(request)
                ),
                vector_selections=lambda request: (
                    {"area": request.catalogSelection}
                    if request.catalogSelection is not None
                    else {}
                ),
                queue=lambda request, polygons: temporal.build_temporal_submission(
                    request, polygons.get("area")
                ),
                prepare=temporal.prepare_temporal_map,
                execution=temporal.select_temporal_execution,
                policy=temporal.describe_temporal_policy,
                result=temporal.describe_temporal_result,
                outcome=temporal.describe_temporal_outcome,
                primary_input="source",
                execution_inputs=temporal.prepare_temporal_execution,
                fixed_input_models=(("precipitation", PrecipitationConversion),),
                input_adapters=(
                    ("temporal_interval", TypeAdapter(TemporalIntervalSelection)),
                    ("temporal_reduction", TypeAdapter(TemporalReduction)),
                ),
                progress_descriptions=(
                    ("reducing", "Calculating the period map"),
                    ("ordering", "Calculating the period statistic"),
                    ("creating_cog", "Preparing result rasters"),
                ),
            ),
            ModelOperation[DownstreamRequest, QueuedDownstream, DownstreamPlan](
                id="hydrology.downstream_beneficiaries.v1",
                configured_vectors=lambda request: (request.hydrology.watersheds,),
                inputs=(
                    ("starting_mask", "mask_source"),
                    ("hydrology", "hydrology_sources"),
                    ("settings", "downstream_settings"),
                    ("values", "raster"),
                ),
                parameters=(
                    ("buffer_m", "number"),
                    ("cutoff_m", "optional_number"),
                    ("summary", "summary_expression"),
                    ("wgs84_pixel_size", "number"),
                    ("travel_time_pixel_size_m", "number"),
                ),
                output=OperationOutput(
                    "statistics",
                    "statistics",
                    "table",
                    "text/csv",
                    "Downstream statistics",
                ),
                additional_outputs=(
                    OperationOutput(
                        "masked_values",
                        "raster",
                        "map",
                        "image/tiff",
                        "Values within downstream coverage",
                    ),
                    OperationOutput(
                        "coverage", "raster", "map", "image/tiff", "Downstream coverage"
                    ),
                    OperationOutput(
                        "starting_mask",
                        "raster",
                        "map",
                        "image/tiff",
                        "Starting mask",
                        "intermediate",
                    ),
                    OperationOutput(
                        "routing_dem",
                        "raster",
                        "map",
                        "image/tiff",
                        "Routing DEM (pit-filled)",
                        "intermediate",
                        multiple_files=True,
                    ),
                ),
                execution_profile="downstream-small-region",
                queued_type=QueuedDownstream,
                prepared_type=DownstreamPlan,
                policy_type=ClosedEdgeDownstreamNumericalPolicy,
                bind=downstream.bind_downstream,
                source=downstream.get_values_source,
                polygon_inputs=lambda request: {},
                vector_selections=lambda request: (
                    {"starting_mask": request.starting_mask.selection}
                    if isinstance(request.starting_mask, VectorStartingMask)
                    else {}
                ),
                queue=lambda request, polygons: downstream.build_downstream_submission(
                    request, None
                ),
                prepare=downstream.prepare_downstream,
                execution=downstream.select_downstream_execution,
                policy=downstream.describe_downstream_policy,
                result=downstream.describe_downstream_result,
                outcome=downstream.describe_downstream_outcome,
                primary_input="values",
                extra_sources=downstream.get_additional_sources,
                execution_inputs=downstream.resolve_downstream_execution_inputs,
                fixed_input_models=(
                    ("hydrology", HydrologySources),
                    ("settings", DownstreamSettings),
                ),
                input_adapters=(("mask_source", TypeAdapter(StartingMask)),),
                progress_descriptions=downstream.DOWNSTREAM_PROGRESS_DESCRIPTIONS,
            ),
            ModelOperation[
                flow_area.FlowAreaInputs,
                flow_area.QueuedFlowArea,
                flow_area.FlowAreaPlan,
            ](
                id=flow_area.OPERATION,
                inputs=(("polygon", "vector"), ("dem", "raster")),
                parameters=(("upstream", "boolean"), ("downstream", "boolean")),
                output=OperationOutput(
                    "mask", "raster", "map", "image/tiff", "Raster mask"
                ),
                execution_profile="polygon-flow-area",
                queued_type=flow_area.QueuedFlowArea,
                prepared_type=flow_area.FlowAreaPlan,
                policy_type=flow_area.FlowAreaPolicy,
                bind=flow.bind_flow_area,
                source=flow.get_dem_reference,
                polygon_inputs=lambda request: {},
                vector_selections=lambda request: {"polygon": request.polygon},
                queue=lambda request, polygons: flow.queue_flow_area(request),
                prepare=flow.prepare_flow_area,
                execution=flow.select_flow_execution,
                policy=flow.describe_flow_policy,
                result=flow.describe_flow_result,
                outcome=flow.describe_flow_outcome,
                primary_input="dem",
                execution_inputs=flow.resolve_flow_sources,
                progress_descriptions=flow.PROGRESS_DESCRIPTIONS,
            ),
            ModelOperation[sdr.SdrInputs, sdr.QueuedSdr, sdr.SdrPlan](
                id=sdr.OPERATION,
                inputs=(
                    ("area", "vector"),
                    ("dem", "raster"),
                    ("erosivity", "raster"),
                    ("erodibility", "raster"),
                    ("usle_c", "raster"),
                    ("usle_p", "optional_raster"),
                    ("drainage", "optional_raster"),
                ),
                input_adapters=(
                    ("optional_raster", TypeAdapter(RasterSourceReference | None)),
                ),
                parameters=(
                    ("threshold_flow_accumulation", "number"),
                    ("k_param", "number"),
                    ("ic_0_param", "number"),
                    ("sdr_max", "number"),
                    ("l_max", "number"),
                ),
                output=OperationOutput(
                    "sed_export",
                    "raster",
                    "map",
                    "image/tiff",
                    sdr.OUTPUT_LABELS["sed_export"],
                ),
                additional_outputs=tuple(
                    OperationOutput(name, "raster", "map", "image/tiff", label)
                    for name, label in sdr.OUTPUT_LABELS.items()
                    if name != "sed_export"
                )
                + (
                    OperationOutput(
                        "watersheds",
                        "featureTable",
                        "download",
                        "text/csv",
                        "Annual sediment totals by watershed (t/yr)",
                    ),
                ),
                execution_profile="invest-sdr",
                queued_type=sdr.QueuedSdr,
                prepared_type=sdr.SdrPlan,
                policy_type=sdr.SdrPolicy,
                bind=lambda inputs, parameters, request_id, label: sdr.SdrInputs(
                    **{**inputs, "area": inputs["area"]["selection"]}, **parameters
                ),
                primary_input="dem",
                source=lambda value: (
                    value.request if isinstance(value, sdr.QueuedSdr) else value
                ).dem,
                extra_sources=sdr.factor_sources,
                polygon_inputs=lambda request: {},
                vector_selections=lambda request: {"area": request.area},
                queue=lambda request, polygons: PreparedJobPlan(
                    operation=sdr.OPERATION,
                    specification=sdr.QueuedSdr(request=request).model_dump(
                        mode="json", by_alias=True
                    ),
                    summary={},
                ),
                prepare=sdr.prepare_sdr,
                execution_inputs=sdr.resolve_sources,
                execution=lambda spec, context: (
                    sdr.sdr_target,
                    "calculate",
                    context.aggregate_limits,
                ),
                policy=lambda spec: sdr.SdrPolicy(),
                result=raster.describe_raster_result,
                outcome=raster.describe_raster_outcome,
                timed_stages=True,
                progress_descriptions=(
                    ("preparing", "Checking watershed and sediment inputs"),
                    ("preparing_rasters", "Aligning inputs to the elevation grid"),
                    ("sdr_routing", "Routing sediment to streams with D8"),
                    ("sdr_watersheds", "Calculating annual totals by watershed"),
                    ("creating_cog", "Writing sediment and stream maps"),
                    ("publishing_outputs", "Checking and saving the sediment results"),
                ),
            ),
            ModelOperation[
                aet.MonthlyAetInputs, aet.QueuedMonthlyAet, aet.MonthlyAetPlan
            ](
                id=aet.OPERATION,
                primary_raster_band="all",
                inputs=(("raster", "raster"), ("area", "vector")),
                parameters=(("ndvi_change", "number"),),
                output=OperationOutput(
                    "aet",
                    "raster",
                    "map",
                    "image/tiff",
                    "Actual evapotranspiration (mm)",
                ),
                additional_outputs=tuple(
                    OperationOutput(
                        name, "raster", "map", "image/tiff", f"{label} (mm)"
                    )
                    for name, label in aet.OUTPUT_LABELS.items()
                    if name != "aet"
                ),
                execution_profile="monthly-aet",
                queued_type=aet.QueuedMonthlyAet,
                prepared_type=aet.MonthlyAetPlan,
                policy_type=aet.MonthlyAetPolicy,
                bind=lambda inputs, parameters, request_id, label: aet.MonthlyAetInputs(
                    raster=inputs["raster"],
                    area=inputs["area"]["selection"],
                    ndvi_change=parameters["ndvi_change"],
                ),
                source=lambda value: (
                    value.request if isinstance(value, aet.QueuedMonthlyAet) else value
                ).raster,
                polygon_inputs=lambda request: {},
                vector_selections=lambda request: {"area": request.area},
                queue=lambda request, polygons: PreparedJobPlan(
                    operation=aet.OPERATION,
                    specification=aet.QueuedMonthlyAet(request=request).model_dump(
                        mode="json", by_alias=True
                    ),
                    summary={},
                ),
                prepare=aet.prepare_aet,
                execution_inputs=aet.resolve_aet_sources,
                execution=lambda spec, context: (
                    aet.monthly_aet_target,
                    "calculate",
                    context.aggregate_limits,
                ),
                policy=aet.numerical_policy,
                result=raster.describe_raster_result,
                outcome=raster.describe_raster_outcome,
                progress_descriptions=(
                    ("monthly_aet", "Estimating water loss from plants and soil"),
                    ("creating_cog", "Writing monthly water-depth maps"),
                ),
            ),
            ModelOperation[
                forest_runoff.ForestStormInputs,
                forest_runoff.QueuedForestStorm,
                forest_runoff.ForestStormPlan,
            ](
                id=forest_runoff.OPERATION,
                inputs=(
                    ("area", "vector"),
                    ("forest_area", "optional_vector"),
                    ("landscape", "landscape_rasters"),
                ),
                parameters=(("rainfall_mm", "number"),),
                output=OperationOutput(
                    "statistics",
                    "statistics",
                    "table",
                    "text/csv",
                    "Storm runoff comparison",
                ),
                additional_outputs=tuple(
                    OperationOutput(name, "raster", "map", "image/tiff", label)
                    for name, label in forest_runoff.DEPTH_MAPS.items()
                ),
                execution_profile="storm-runoff",
                queued_type=forest_runoff.QueuedForestStorm,
                prepared_type=forest_runoff.ForestStormPlan,
                policy_type=forest_runoff.ForestRunoffPolicy,
                bind=forest_runoff.bind_forest_storm,
                source=None,
                primary_input=None,
                polygon_inputs=lambda request: {},
                vector_selections=lambda request: {
                    "area": request.area,
                    **(
                        {"forest_area": request.forest_area}
                        if request.forest_area is not None
                        else {}
                    ),
                },
                extra_sources=forest_runoff.landscape_sources,
                fixed_input_models=(("landscape", forest_runoff.LandscapeRasters),),
                queue=lambda request, polygons: PreparedJobPlan(
                    operation=forest_runoff.OPERATION,
                    specification=forest_runoff.QueuedForestStorm(
                        request=request
                    ).model_dump(mode="json", by_alias=True),
                    summary={},
                ),
                prepare=forest_runoff.prepare_forest_storm,
                execution_inputs=forest_runoff.resolve_forest_sources,
                execution=lambda spec, context: (
                    forest_runoff.forest_storm_target,
                    "calculate",
                    context.aggregate_limits,
                ),
                policy=lambda spec: forest_runoff.ForestRunoffPolicy(),
                result=raster.describe_summary_result,
                outcome=raster.describe_summary_outcome,
                progress_descriptions=(
                    (
                        "forest_runoff",
                        "Comparing runoff under 2022 cover and the forest scenario",
                    ),
                    ("creating_cog", "Writing runoff maps"),
                ),
            ),
            ModelOperation[
                outlet_runoff.OutletStormInputs,
                outlet_runoff.QueuedOutletStorm,
                outlet_runoff.OutletStormPlan,
            ](
                id=outlet_runoff.OPERATION,
                inputs=(
                    ("area", "vector"),
                    ("forest_area", "optional_vector"),
                    ("outlet", "vector"),
                    ("landscape", "landscape_rasters"),
                    ("routing", "routing_rasters"),
                ),
                parameters=(("rainfall_mm", "number"), ("radius_km", "number")),
                output=OperationOutput(
                    "statistics",
                    "statistics",
                    "table",
                    "text/csv",
                    "Upstream storm runoff",
                ),
                additional_outputs=(
                    OperationOutput(
                        "catchment", "raster", "map", "image/tiff", "Upstream catchment"
                    ),
                    OperationOutput(
                        "locations",
                        "vector",
                        "map",
                        "application/geopackage+sqlite3",
                        "Requested and snapped outlet",
                    ),
                ),
                execution_profile="storm-runoff",
                queued_type=outlet_runoff.QueuedOutletStorm,
                prepared_type=outlet_runoff.OutletStormPlan,
                policy_type=outlet_runoff.OutletRunoffPolicy,
                bind=outlet_runoff.bind_outlet_runoff,
                primary_input=None,
                source=None,
                requires_raster_grid=False,
                polygon_inputs=lambda request: {},
                vector_selections=lambda request: {
                    "area": request.area,
                    "outlet": request.outlet,
                    **(
                        {"forest_area": request.forest_area}
                        if request.forest_area is not None
                        else {}
                    ),
                },
                extra_sources=outlet_runoff.outlet_raster_sources,
                fixed_input_models=(
                    ("landscape", forest_runoff.LandscapeRasters),
                    ("routing", outlet_runoff.RoutingRasters),
                ),
                queue=lambda request, polygons: PreparedJobPlan(
                    operation=outlet_runoff.OPERATION,
                    specification=outlet_runoff.QueuedOutletStorm(
                        request=request
                    ).model_dump(mode="json", by_alias=True),
                    summary={},
                ),
                prepare=outlet_runoff.prepare_outlet_storm,
                execution_inputs=outlet_runoff.resolve_outlet_sources,
                execution=lambda spec, context: (
                    outlet_runoff.outlet_runoff_target,
                    "calculate",
                    context.aggregate_limits,
                ),
                policy=lambda spec: outlet_runoff.OutletRunoffPolicy(),
                result=raster.describe_summary_result,
                outcome=raster.describe_summary_outcome,
                progress_descriptions=(
                    ("outlet_snap", "Locating the outlet on the river network"),
                    ("outlet_catchment", "Tracing all land upstream of the outlet"),
                    ("outlet_runoff", "Comparing storm runoff across the catchment"),
                    ("outlet_maps", "Writing the catchment and outlet locations"),
                ),
            ),
            ModelOperation[AggregateJobRequest, UnpreparedCalculation, AggregateSpec](
                id="raster.aggregate.v1",
                inputs=(("raster", "raster"), ("area", "summary_area")),
                parameters=(("expression", "summary_expression"),),
                output=OperationOutput(
                    "statistics", "statistics", "table", "text/csv", "Statistics"
                ),
                execution_profile="raster-summary",
                queued_type=UnpreparedCalculation,
                prepared_type=AggregateSpec,
                policy_type=raster.SummaryNumericalPolicy,
                bind=raster.bind_summary,
                source=raster.get_summary_source,
                polygon_inputs=lambda request: _area_polygon_inputs(
                    raster.get_summary_polygon(request)
                ),
                vector_selections=lambda request: (
                    {"area": request.catalogSelection}
                    if request._uses_area and request.catalogSelection is not None
                    else {}
                ),
                queue=lambda request, polygons: raster.build_summary_submission(
                    request, polygons.get("area")
                ),
                prepare=raster.prepare_summary,
                execution=raster.select_summary_execution,
                policy=raster.describe_summary_policy,
                result=raster.describe_summary_result,
                outcome=raster.describe_summary_outcome,
                cached=raster.restore_summary_result,
                reusable=raster.collect_summary_cache_values,
                progress_descriptions=raster.SUMMARY_PROGRESS_DESCRIPTIONS,
            ),
            ModelOperation[ClipJobRequest, UnpreparedClip, ClipSpec](
                id="raster.clip.v1",
                inputs=(("raster", "raster"), ("area", "clip_area")),
                parameters=(),
                output=OperationOutput(
                    "raster", "raster", "map", "image/tiff", "Raster"
                ),
                execution_profile="raster-clip",
                queued_type=UnpreparedClip,
                prepared_type=ClipSpec,
                policy_type=raster.ClipNumericalPolicy,
                bind=raster.bind_clip,
                source=raster.get_clip_source,
                polygon_inputs=lambda request: {},
                vector_selections=lambda request: (
                    {"area": request.catalogSelection}
                    if request.catalogSelection is not None
                    else {}
                ),
                queue=lambda request, polygons: raster.build_clip_submission(
                    request, None
                ),
                prepare=raster.prepare_clip,
                execution=raster.select_clip_execution,
                policy=raster.describe_clip_policy,
                result=raster.describe_raster_result,
                outcome=raster.describe_raster_outcome,
                progress_descriptions=raster.CLIP_PROGRESS_DESCRIPTIONS,
            ),
        )
    }
)


def get_model_operation(identifier: str) -> ModelOperation[Any, Any, Any]:
    """Look up the trusted adapter for a versioned operation.

    Args:
        identifier: Operation ID supplied by a validated recipe or stored job.

    Returns:
        Registered contracts and application adapters.

    Raises:
        ProcessingError: If no installed implementation supports this operation.
    """
    try:
        return OPERATIONS[identifier]
    except KeyError as error:
        raise ProcessingError(
            "unsupported_model_operation", "This operation is not installed.", 422
        ) from error

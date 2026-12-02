"""Prepare Habitat's shared Earth Engine inputs through ordinary Processing jobs."""

from dataclasses import asdict, dataclass
import asyncio
from datetime import datetime, timezone
import json
from pathlib import Path
from typing import Any, Literal, cast

import rasterio
from rasterio.crs import CRS
from shapely.geometry import shape
from shapely.ops import unary_union

from eolab_app.catalog_selection import (
    CatalogSelection,
    ResolvedCatalogSelection,
    SelectionUnavailableError,
)
from eolab_app.execution.bounded_process import ProcessResultWriter
from eolab_app.processing.aggregate_models import AggregateArea
from eolab_app.processing.artifacts import write_progress
from eolab_app.processing.habitat_calculation import (
    describe_habitat_file,
    read_habitat_polygons,
)
from eolab_app.processing.habitat_earth_engine import (
    HabitatEarthEngineConnectionError,
    HabitatEarthEngineRuntime,
    get_habitat_tiles,
    load_habitat_stack,
)
from eolab_app.processing.habitat_preparation_models import (
    OPERATION,
    HabitatInputPreparationArtifact,
    HabitatInputPreparationInputs,
    HabitatInputPreparationReport,
    HabitatInputPreparationRequest,
    HabitatInputPreparationSpec,
    QueuedHabitatInputPreparation,
)
from eolab_app.processing.models import PreparedJobPlan, ProcessingError
from eolab_app.processing.habitat_preparation_selections import (
    HabitatSubmissionDependencies,
)
from eolab_app.processing.operation_context import OperationContext


async def record_habitat_preparation_selection(
    request: HabitatInputPreparationRequest, dependencies: object | None
) -> None:
    """Remember the authorized Catalog selection before its preparation is queued.

    The administrator admission boundary has already authorized this source.
    Recording means preparation was requested, not that downloads succeeded;
    model admission independently checks current coverage. Duplicate requests
    retain the same Catalog descriptor without creating a new area identity.

    Args:
        request: Validated preparation request with an authorized Catalog selection.
        dependencies: Composition's HabitatSubmissionDependencies for this operation,
            or None when preparation storage is not configured.

    Raises:
        ProcessingError: If preparation references are not configured or unavailable.
    """
    resources = cast(HabitatSubmissionDependencies | None, dependencies)
    if resources is None:
        raise ProcessingError(
            "habitat_preparation_selections_unavailable",
            "Prepared Catalog selections are temporarily unavailable. Try again later.",
            503,
        )
    await asyncio.to_thread(resources.preparation_selections.record, request.selection)


@dataclass(frozen=True)
class HabitatPreparationSources:
    """Supply authorized source access for one tile preparation attempt.

    Attributes:
        area: Original Catalog polygon source and exact selection predicate.
        runtime: Private Earth Engine settings and the shared tile cache root.
    """

    area: ResolvedCatalogSelection
    runtime: HabitatEarthEngineRuntime


def get_retained_habitat_preparation_inputs(
    row: dict[str, Any],
) -> HabitatInputPreparationInputs | None:
    """Read a preparation's saved inputs while its metadata remains available.

    Args:
        row: Authorized persisted job record, including retained metadata.

    Returns:
        Validated path-free inputs, or None after their metadata lifetime ends.
        The physical summary never extends access beyond that lifetime.

    Raises:
        ValueError: If persisted preparation metadata violates its schema.
    """
    metadata = row.get("retained_metadata")
    expires_at = row.get("metadata_expires_at")
    if metadata is None or (
        expires_at is not None and expires_at <= datetime.now(timezone.utc)
    ):
        return None
    return HabitatInputPreparationSpec.model_validate(metadata).inputs


def bind_habitat_input_preparation(
    inputs: dict[str, Any],
    parameters: dict[str, Any],
    request_id: str,
    name: str,
) -> HabitatInputPreparationRequest:
    """Bind an existing Catalog area argument and year to preparation inputs.

    Args:
        inputs: Existing summary-area argument under the literal key "area".
        parameters: Assessment year under the literal key "year".
        request_id: Stable Processing submission identifier.
        name: Administrator's description of the area being prepared.

    Returns:
        Validated preparation request for one Catalog source and predicate.

    Raises:
        ValueError: If the area is not a Catalog selection or inputs are invalid.
    """
    area = inputs["area"]
    if area["kind"] != "catalogSelection":
        raise ValueError(
            "Ecosystem Condition input preparation requires a Catalog polygon area."
        )
    return HabitatInputPreparationRequest(
        requestId=request_id,
        name=name,
        selection=CatalogSelection.model_validate(area["selection"]),
        year=parameters["year"],
    )


def build_habitat_input_preparation_submission(
    request: HabitatInputPreparationRequest, polygons: AggregateArea | None = None
) -> PreparedJobPlan:
    """Capture scientific identity and queue a path-free input-preparation job.

    Args:
        request: Named Catalog selection, assessment year and submission identifier.
        polygons: Unused ordinary operation argument; this request is Catalog-only.

    Returns:
        Queued inputs with independent execution and the configured job retention.
        Summary and retained metadata contain descriptors, never AOI geometry.

    Raises:
        ValueError: If the packaged scientific configuration rejects the year or source methods.
        OSError: If the packaged scientific configuration cannot be read.
    """
    configuration = load_habitat_stack(request.year, request.interpolation)
    inputs = HabitatInputPreparationInputs(
        name=request.name,
        selection=request.selection,
        year=request.year,
        interpolation=request.interpolation,
        configurationSha256=configuration.raster_configuration_sha256,
    )
    captured = inputs.model_dump(mode="json", by_alias=True)
    queued = QueuedHabitatInputPreparation(request=inputs)
    return PreparedJobPlan(
        operation=OPERATION,
        specification=queued.model_dump(mode="json", by_alias=True),
        summary=captured,
        retained_metadata={"inputs": captured},
    )


async def prepare_habitat_input_preparation(
    context: OperationContext, queued: QueuedHabitatInputPreparation, primary: None
) -> PreparedJobPlan:
    """Prepare the captured descriptor for execution without scanning its source.

    Args:
        context: Existing worker execution and lifecycle capabilities.
        queued: Admitted named selection, year and scientific configuration identity.
        primary: None; acquisition does not require an existing primary raster.

    Returns:
        Typed native input specification preserving the original retained metadata.
    """
    spec = HabitatInputPreparationSpec(inputs=queued.request)
    captured = queued.request.model_dump(mode="json", by_alias=True)
    return PreparedJobPlan(
        operation=OPERATION,
        specification=spec.model_dump(mode="json", by_alias=True),
        summary=captured,
        retained_metadata={"inputs": captured},
    )


async def prepare_habitat_input_preparation_execution(
    context: OperationContext, spec: HabitatInputPreparationSpec, primary: None
) -> tuple[HabitatPreparationSources, HabitatInputPreparationSpec]:
    """Resolve the original Catalog source and server-only acquisition settings.

    Args:
        context: Worker-owned source reader and operation-specific server settings.
        spec: Persisted preparation inputs without paths or reusable geometry.
        primary: None; this operation has no pre-existing primary raster.

    Returns:
        Authorized native area source and Habitat runtime, plus the unchanged inputs.

    Raises:
        ProcessingError: If source reading or Earth Engine configuration is unavailable.
        SelectionUnavailableError: If the original Catalog identity cannot be resolved.
    """
    if context.areas is None:
        raise ProcessingError(
            "selection_unavailable", "Catalog selection reader is unavailable.", 409
        )
    runtime = cast(
        HabitatEarthEngineRuntime | None, context.operation_settings.get(OPERATION)
    )
    if runtime is None:
        raise ProcessingError(
            "habitat_earth_engine_unavailable",
            "Earth Engine inputs are not configured. Ask the administrator to "
            "configure Ecosystem Condition's Earth Engine project and credentials.",
            503,
        )
    resolved = await context.areas.resolve_for_sampling(spec.inputs.selection)
    return HabitatPreparationSources(resolved, runtime), spec


def prepare_habitat_input_cache(
    sources: HabitatPreparationSources,
    spec: HabitatInputPreparationSpec,
    directory: Path,
) -> HabitatInputPreparationArtifact:
    """Attempt the area's Habitat tiles and write a report of coverage and failures.

    Args:
        sources: Authorized original Catalog polygons and server acquisition runtime.
        spec: Captured selection, year and scientific configuration identity.
        directory: Ordinary worker attempt directory beside the persistent cache.

    Returns:
        JSON report metadata for ordinary atomic publication, including partial
        coverage or no completed tiles after remote request failures.

    Raises:
        ProcessingError: If scientific identity changed or Earth Engine cannot initialize.
        SelectionUnavailableError: If original selected polygons cannot be read.
        ValueError: If selected geometry or a downloaded tile is invalid.
        RasterioError: If downloaded raster data cannot be admitted.
        OSError: If cache, staging or report files cannot be written.
    """
    inputs = spec.inputs
    configuration = load_habitat_stack(inputs.year, inputs.interpolation)
    if configuration.raster_configuration_sha256 != inputs.configurationSha256:
        raise ProcessingError(
            "habitat_configuration_changed",
            "The Ecosystem Condition input configuration changed. Submit a new preparation request.",
            409,
        )
    runtime = sources.runtime
    polygons = read_habitat_polygons(
        sources.area, CRS.from_string(configuration.grid.crs)
    )
    area = unary_union([shape(polygon) for polygon in polygons])
    try:
        tiles = get_habitat_tiles(
            area,
            configuration,
            runtime.connection,
            cache_directory=runtime.cache_directory,
            working_directory=directory,
            progress=lambda update: write_progress(
                directory,
                "fetching_habitat_tiles",
                update.completed,
                update.total,
                unit="tiles",
                details={
                    "cachedTiles": update.cached_tiles,
                    "downloadedTiles": update.downloaded_tiles,
                    "failedTiles": update.failed_tiles,
                    "downloadedBytes": update.downloaded_bytes,
                    "elapsedSeconds": update.elapsed_seconds,
                    "observedAt": update.observed_at,
                    "lastDownloadAt": update.last_download_at,
                },
            ),
            # The existing supervisor stops and joins blocked native acquisition.
            check_cancelled=lambda: None,
        )
    except HabitatEarthEngineConnectionError as error:
        raise ProcessingError("habitat_earth_engine_failed", str(error), 502) from error
    report = HabitatInputPreparationReport(
        **inputs.model_dump(),
        tileCount=len(tiles.tiles),
        requiredTileCount=tiles.required_tiles,
        failedTileCount=len(tiles.failures),
        tileFailures=tiles.failures,
    )
    path = directory / "result.json"
    path.write_text(report.model_dump_json(by_alias=True), encoding="utf-8")
    produced = describe_habitat_file(path, "report", "application/json")
    artifact = HabitatInputPreparationArtifact(
        size=produced.size,
        sha256=produced.sha256,
        filename="habitat-input-preparation-report.json",
        year=inputs.year,
        configuration_sha256=inputs.configurationSha256,
        tile_count=report.tileCount,
        required_tile_count=report.requiredTileCount,
        failed_tile_count=report.failedTileCount,
    )
    provenance = {
        "operation": OPERATION,
        "inputs": inputs.model_dump(mode="json", by_alias=True),
        "report": report.model_dump(
            mode="json", by_alias=True, exclude={"tileFailures"}
        ),
        **asdict(artifact),
    }
    (directory / "provenance.json").write_text(
        json.dumps(provenance, allow_nan=False), encoding="utf-8"
    )
    return artifact


def habitat_input_preparation_process_target(
    writer: ProcessResultWriter,
    action: Literal["acquire"],
    arguments: tuple[
        HabitatPreparationSources, HabitatInputPreparationSpec, Path, None
    ],
) -> None:
    """Run acquisition and return safe errors through the ordinary native supervisor.

    Args:
        writer: Worker-owned result channel receiving an artifact or safe failure.
        action: Registered acquisition action, supplied by the operation adapter.
        arguments: Authorized sources, captured inputs, attempt directory and settings.
    """
    sources, spec, directory, _ = arguments
    try:
        writer.put(("ok", prepare_habitat_input_cache(sources, spec, directory)))
    except ProcessingError as error:
        writer.put(("error", (error.code, error.detail, error.status)))
    except SelectionUnavailableError as error:
        writer.put(("error", ("selection_unavailable", error.detail, 409)))
    except ValueError as error:
        detail = str(error)
        runtime = sources.runtime
        for path, label in (
            (sources.area.path, "selected polygon source"),
            (directory, "preparation files"),
            (runtime.cache_directory, "Ecosystem Condition input cache"),
            (runtime.connection.credentials_file, "Earth Engine credentials"),
        ):
            if path is not None:
                detail = detail.replace(str(path), label).replace(
                    path.as_posix(), label
                )
        writer.put(("error", ("invalid_habitat_inputs", detail, 422)))
    except (OSError, rasterio.errors.RasterioError):
        writer.put(
            (
                "error",
                (
                    "habitat_preparation_read_failed",
                    "The selected area or Ecosystem Condition cache files could not be read or written. "
                    "Check the polygon source and available cache storage before retrying.",
                    409,
                ),
            )
        )
    except Exception:
        writer.put(
            (
                "error",
                (
                    "habitat_preparation_failed",
                    "Ecosystem Condition inputs could not be prepared. Try again later.",
                    500,
                ),
            )
        )


def describe_habitat_input_preparation_outcome(
    artifact: dict[str, Any],
) -> dict[str, Any]:
    """Return the scientific identity and measured tile counts in a retained report.

    Args:
        artifact: Metadata from a published preparation report. Earlier reports
            existed only when every required tile succeeded.

    Returns:
        Public report facts without cache paths, pixels or credential settings.
    """
    return {
        "year": artifact["year"],
        "configurationSha256": artifact["configuration_sha256"],
        "tileCount": artifact["tile_count"],
        "requiredTileCount": artifact.get(
            "required_tile_count", artifact["tile_count"]
        ),
        "failedTileCount": artifact.get("failed_tile_count", 0),
    }

"""Verify on-demand Habitat maps use the scientific tiles, fit grid and polygon mask."""

import asyncio
from dataclasses import asdict
from pathlib import Path
from types import SimpleNamespace
from typing import Any, Literal
from unittest.mock import AsyncMock, Mock

import numpy as np
import pytest
import rasterio
from rasterio.features import geometry_mask
from shapely.geometry import box, mapping

from catalog_selection_support import write_selection
from eolab_app.execution.bounded_process import ProcessResultWriter
from eolab_app.execution.reusable_process import ReusableProcess
from eolab_app.processing import habitat_input_map
from eolab_app.processing.artifacts import LocalJobArtifacts
from eolab_app.processing.clip_models import RasterClipLimits
from eolab_app.processing.habitat_earth_engine import (
    HabitatEarthEngineRuntime,
    HabitatEarthEngineSettings,
    get_habitat_tiles,
)
from eolab_app.processing.habitat_input_map import input_map_target
from eolab_app.processing.model_definitions import ModelRegistry
from eolab_app.processing.model_operations import get_model_operation
from eolab_app.processing.model_run_contracts import ModelJobResponse, ModelRunRequest
from eolab_app.processing.model_runs import (
    build_model_calculation_request,
    build_model_job_submission,
)
from eolab_app.processing.models import ProcessingError
from eolab_app.processing.service import serialize_processing_job
from eolab_app.processing.worker import ProcessingWorker
from test_habitat_earth_engine import _use_offline_earth_engine
from test_habitat_earth_engine_model import (
    _fixture_configuration,
    _fixture_values,
    _tile_response,
)
from test_habitat_input_preparation import _claimed_job
from test_processing_worker_results import configure_prepared_job_store


def _local_map_target(
    writer: ProcessResultWriter,
    action: Literal["grid", "map"],
    arguments: tuple[Any, ...],
) -> None:
    """Run the native map stages with deterministic scientific pixels.

    Args:
        writer: Actual worker result channel.
        action: Production grid or raster stage.
        arguments: Resolved worker inputs and optional attempt directory.
    """
    with pytest.MonkeyPatch.context() as patch:
        patch.setattr(habitat_input_map, "load_habitat_stack", _fixture_configuration)
        if action == "map":
            import ee

            patch.setattr(
                ee,
                "Initialize",
                Mock(side_effect=AssertionError("Maps must use the local cache")),
            )
            patch.setattr(
                ee.data,
                "computePixels",
                Mock(side_effect=AssertionError("Maps must use the local cache")),
            )
        input_map_target(writer, action, arguments)


def test_input_map_requires_prepared_pixels_and_reads_the_selected_band(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Reject a cold map even with credentials, then map a prepared predictor and a saved-fit response.

    Args:
        tmp_path: Isolated polygons, cache and run artifacts.
        monkeypatch: Substitute small scientific fixtures through the native boundary.
    """
    aoi = box(0, 0, 24000, 16000).difference(box(12000, 2500, 15000, 5000))
    area = write_selection(tmp_path / "area.gpkg", [mapping(aoi)], crs="EPSG:6933")
    methods = {"landsat_ndvi": "bicubic", "era5_daily": "nearest"}
    digest = _fixture_configuration(2018, methods).raster_configuration_sha256
    registry = ModelRegistry.load_installed()
    definition = registry.get("habitat-input-map", "1.0.0")
    op = get_model_operation(habitat_input_map.OPERATION)
    cache = tmp_path / "cache"
    artifacts = LocalJobArtifacts(tmp_path / "artifacts")
    artifacts.initialize()
    runtime = HabitatEarthEngineRuntime(
        HabitatEarthEngineSettings("test", tmp_path / "credentials.json"), cache
    )
    native = ReusableProcess((_local_map_target,), recycle_bytes=1024**3)
    store = Mock()
    store.heartbeat.return_value = store.finish.return_value = True
    settings = {op.id: runtime}
    worker = ProcessingWorker(
        Mock(),
        store,
        artifacts,
        RasterClipLimits(),
        native=native,
        areas=SimpleNamespace(resolve_for_sampling=AsyncMock(return_value=area)),
        operation_settings=settings,
    )
    monkeypatch.setattr(habitat_input_map, "input_map_target", _local_map_target)
    monkeypatch.setattr(habitat_input_map, "load_habitat_stack", _fixture_configuration)

    async def run_maps() -> None:
        """Run the installed recipe through publication and compare every pixel."""
        try:
            for index, band in enumerate(("d20", "d20", "d03")):
                variable = {
                    "selection": area.selection.model_dump(mode="json", by_alias=True),
                    "year": 2018,
                    "band": band,
                    "grid": {
                        "crs": "EPSG:6933",
                        "pixel_size": [500, 500],
                        "origin": [0, 0],
                    },
                }
                if index == 1:
                    config = _fixture_configuration(2018, methods)
                    with pytest.MonkeyPatch.context() as patch:
                        _use_offline_earth_engine(
                            patch,
                            [
                                ({"status": "200"}, _tile_response(col, row))
                                for row in range(2)
                                for col in range(3)
                            ],
                        )
                        get_habitat_tiles(
                            aoi,
                            config,
                            runtime.connection,
                            cache_directory=cache,
                            working_directory=tmp_path,
                            progress=lambda _: None,
                            check_cancelled=lambda: None,
                        )
                if index == 2:
                    variable["configurationSha256"] = digest
                    variable["interpolation"] = methods
                    worker.operation_settings[op.id] = cache
                request = ModelRunRequest(
                    requestId="input-map-test-0001",
                    utcOffsetMinutes=0,
                    label="Input map",
                    model={
                        "id": definition.id,
                        "version": definition.version,
                        "definitionSha256": definition.digest,
                    },
                    inputs={"variable": variable},
                )
                bound, invocation = build_model_calculation_request(request, registry)
                if index == 0:
                    for stale_methods in (methods, {"unknown_dataset": "nearest"}):
                        with pytest.raises(ProcessingError, match="nearest-neighbor"):
                            op.queue(
                                bound.model_copy(
                                    update={"interpolation": stale_methods}
                                ),
                                {},
                            )
                if index == 2:
                    with pytest.raises(ProcessingError, match="no longer installed"):
                        op.queue(
                            bound.model_copy(update={"configurationSha256": "0" * 64}),
                            {},
                        )
                queued = op.queue(bound, {})
                effective = queued.specification["request"]["interpolation"]
                if index == 2:
                    assert effective == methods  # Exact inputs from the historical fit.
                else:
                    assert set(effective.values()) == {"nearest"}
                plan = build_model_job_submission(queued, invocation, None)
                row = _claimed_job(plan, index + 1)
                configure_prepared_job_store(store, row)
                store.claim_next_job.return_value = row
                assert await worker.run_once()
                artifact = store.finish.call_args.args[2]
                if index == 0:
                    error = store.finish.call_args.args[3]
                    assert (
                        artifact is None
                        and error["code"] == "habitat_inputs_not_prepared"
                    )
                    assert not list(cache.rglob("tile.tif"))
                    continue
                assert artifact is not None, store.finish.call_args
                prepared = store.save_prepared_job.call_args.args[2]
                row.update(
                    presentation={"utcOffsetMinutes": 0},
                    summary=prepared.summary,
                    retained_metadata=prepared.retained_metadata,
                    status="ready",
                    artifact=asdict(artifact),
                    retained_outcome={"status": "ready", "artifact": asdict(artifact)},
                )
                result = ModelJobResponse.model_validate(serialize_processing_job(row))
                file = next(
                    item for item in result.artifacts.files if item.name == "input_map"
                )
                assert file.artifactId and file.url.endswith(file.artifactId)
                with rasterio.open(artifacts.result_path(row["attempt_id"])) as dataset:
                    expected = (
                        _fixture_values()[band].repeat(2, axis=0).repeat(2, axis=1)
                    )
                    expected[
                        geometry_mask([mapping(aoi)], expected.shape, dataset.transform)
                    ] = np.nan
                    np.testing.assert_array_equal(dataset.read(1), expected)
                    assert result.result.validPixels == np.isfinite(expected).sum()
                    assert dataset.tags(ns="IMAGE_STRUCTURE")["LAYOUT"] == "COG"
                assert len(list(cache.rglob("tile.tif"))) == 6
        finally:
            await native.close()

    asyncio.run(run_maps())

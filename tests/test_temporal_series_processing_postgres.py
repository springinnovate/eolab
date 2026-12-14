"""Run temporal area summaries through admission, native execution and CSV download."""

import asyncio
import csv
from io import StringIO
import json
import time
from typing import Any, Literal
from unittest.mock import Mock
from uuid import uuid4

from fastapi.testclient import TestClient
import pytest

from eolab_app.execution.bounded_process import ProcessResultWriter
from eolab_app.processing.model_run_contracts import RunDocument
from eolab_app.processing.model_yaml import parse_yaml
from eolab_app.processing.temporal_series import (
    create_temporal_series,
    temporal_series_process_target,
)
from eolab_app.raster import sources
from test_model_runs_postgres import drawing_input, submit
from test_polygon_summary_areas import rectangle
from test_processing_jobs import HEADERS, boundary, store
from tests.test_catalog_temporal import (
    ITEM_KEY,
    PRECIPITATION,
    TEMPERATURE,
    era5_archive,
    scan,
)
from tests.test_temporal_processing_postgres import (
    BOUNDS,
    TemporalBoundary,
    temporal_boundary,
)


def test_snapshot_calculations_use_original_observations_and_refresh_without_scalar_cache(
    temporal_boundary: TemporalBoundary,
) -> None:
    """Run ordinary snapshot jobs with exact selections and no GeoServer dependency.

    Args:
        temporal_boundary: Real Catalog, HTTP, PostgreSQL and native worker boundaries.
    """
    from tests.test_temporal_source_access import populate_month

    client, worker, _, archive, scanner = temporal_boundary
    endpoint = "/api/processing/raster-calculations"
    snapshot = {
        "collectionId": ITEM_KEY[0],
        "itemId": ITEM_KEY[1],
        "variable": TEMPERATURE,
        "time": "2000-02-01T00:00:00Z",
    }
    request = {
        "sources": {"a": snapshot},
        "selectedBounds": BOUNDS,
        "calculations": [
            {"label": "Mean", "expression": "mean(a)"},
            {"label": "Pixel", "expression": "pixelValue(a)"},
        ],
        "pixelPoint": {"longitude": 0, "latitude": 0},
    }
    first = client.post(
        endpoint, json={**request, "requestId": uuid4().hex}, headers=HEADERS
    )
    assert first.status_code == 202, first.text
    first_id = first.json()["jobId"]
    peer = client.post(
        endpoint, json={**request, "requestId": uuid4().hex}, headers=HEADERS
    )
    assert peer.status_code == 202, peer.text
    assert client.portal.call(worker.run_once)
    assert not client.portal.call(
        worker.run_once
    ), "identical in-flight work remains shared"
    first_ready = client.get(f"/api/processing/jobs/{first_id}").json()
    assert first_ready["status"] == "ready", first_ready
    assert [float(row["value"]) for row in first_ready["result"]["rows"]] == [11, 10]
    assert (
        client.get(f"/api/processing/jobs/{peer.json()['jobId']}").json()["status"]
        == "ready"
    )
    provenance = client.get(first_ready["result"]["provenanceUrl"]).json()
    assert provenance["sources"]["a"] == {**snapshot, "time": "2000-02-01T00:00:00Z"}
    foreign = TestClient(client.app, base_url="https://testserver")
    assert foreign.get(first_ready["result"]["url"]).status_code == 404

    later = {**request, "sources": {"a": {**snapshot, "time": "2000-02-01T02:00:00Z"}}}
    other = client.post(
        endpoint, json={**later, "requestId": uuid4().hex}, headers=HEADERS
    )
    assert other.status_code == 202, other.text
    assert client.portal.call(worker.run_once)
    other_ready = client.get(f"/api/processing/jobs/{other.json()['jobId']}").json()
    assert [float(row["value"]) for row in other_ready["result"]["rows"]] == [31, 30]

    # The operating contract allows replacement between calculations, followed by refresh.
    populate_month(archive, TEMPERATURE, (100, 200, 300))
    assert client.portal.call(scan, scanner)["errors"] == []
    refreshed = client.post(
        endpoint, json={**request, "requestId": uuid4().hex}, headers=HEADERS
    )
    assert refreshed.status_code == 202, refreshed.text
    assert client.portal.call(worker.run_once)
    ready = client.get(f"/api/processing/jobs/{refreshed.json()['jobId']}").json()
    assert [float(row["value"]) for row in ready["result"]["rows"]] == [
        100 + 2 / 3,
        100,
    ]
    assert not ready["result"]["cacheHit"]
    assert (
        client.get(f"/api/processing/jobs/{first_id}").json()["result"]["rows"]
        == first_ready["result"]["rows"]
    )

    unavailable = {
        **request,
        "sources": {"a": {**snapshot, "time": "2000-02-01T03:00:00Z"}},
    }
    rejected = client.post(
        endpoint, json={**unavailable, "requestId": uuid4().hex}, headers=HEADERS
    )
    assert rejected.status_code == 202, rejected.text
    assert client.portal.call(worker.run_once)
    failure = client.get(f"/api/processing/jobs/{rejected.json()['jobId']}").json()
    assert failure["status"] == "failed"


def series_request(client: TestClient, variable: str = TEMPERATURE) -> dict[str, Any]:
    """Select the available February observations through the discovered recipe.

    Args:
        client: Browser-session client owning the requested calculation.
        variable: Admitted variable to summarize without temporal integration.

    Returns:
        Path-free submission requesting one area mean for each available timestamp.
    """
    definition = next(
        model
        for model in client.get("/api/processing/models").json()["models"]
        if model["id"] == "temporal-area-series"
    )
    return {
        "requestId": uuid4().hex,
        "model": {
            key: definition[key] for key in ("id", "version", "definitionSha256")
        },
        "inputs": {
            "source": {
                "collectionId": ITEM_KEY[0],
                "itemId": ITEM_KEY[1],
                "variable": variable,
                "startTime": "2000-02-01T00:00:00Z",
                "endTime": "2000-02-01T03:00:00Z",
            },
            "area": {"kind": "selectedArea", "selectedBounds": BOUNDS},
            "statistic": "mean",
        },
        "parameters": {},
        "label": "February area means",
        "utcOffsetMinutes": 0,
    }


def submit_series(client: TestClient, request: dict[str, Any]) -> dict[str, Any]:
    """Submit a series through the existing same-origin model-run endpoint.

    Args:
        client: Browser-session client owning the requested run.
        request: Recipe identity, variable, period, area and statistic or formulas.

    Returns:
        Queued Processing job after successful HTTP admission.
    """
    response = client.post("/api/processing/model-runs", json=request, headers=HEADERS)
    assert response.status_code == 202, response.text
    return response.json()


def stack_request(client: TestClient) -> dict[str, Any]:
    """Select February observations and named formulas through recipe discovery.

    Args:
        client: Browser-session client owning the requested calculation.

    Returns:
        Path-free submission with an area mean, clicked pixel and custom formula.
    """
    request = series_request(client)
    definition = next(
        model
        for model in client.get("/api/processing/models").json()["models"]
        if model["id"] == "temporal-raster-stack"
    )
    request["model"] = {
        key: definition[key] for key in ("id", "version", "definitionSha256")
    }
    request["inputs"].pop("statistic")
    request["inputs"]["metrics"] = {
        "calculations": [
            {"label": "Area mean", "expression": "mean(a)"},
            {"label": "Clicked pixel", "expression": "pixelValue(a)"},
            {"label": "One third of mean", "expression": "mean(a) / 3"},
        ],
        "pixelPoint": {"longitude": 0.0, "latitude": 0.0},
    }
    request["label"] = "February raster stack"
    return request


def test_series_csv_preserves_values_lineage_and_session_ownership(
    temporal_boundary: TemporalBoundary,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Publish native area means with exact coverage and owned downloadable files.

    Args:
        temporal_boundary: Real catalog admission, PostgreSQL, HTTP and native worker.
        monkeypatch: Count observation lookups while retaining the actual source reader.
    """
    client, worker, _, archive, _ = temporal_boundary
    observations = Mock(wraps=sources.get_temporal_observations)
    monkeypatch.setattr(sources, "get_temporal_observations", observations)
    request = series_request(client)
    job = submit_series(client, request)
    assert observations.call_count == 0
    base = f"/api/processing/jobs/{job['jobId']}"
    pending = parse_yaml(client.get(base + "/run-yaml").content, run=True)
    assert pending["execution"]["sources"]["source"] == {
        "kind": "temporalInterval",
        "unit": "K",
        "timeSupport": "instantaneous",
    }
    assert client.portal.call(worker.run_once)
    assert observations.call_count == 1
    ready = client.get(base).json()
    assert ready["status"] == "ready", ready
    result = ready["result"]
    assert (result["kind"], result["presentation"], result["mediaType"]) == (
        "timeSeries",
        "download",
        "text/csv",
    )
    assert result["calculations"] == [{"label": "mean", "expression": "mean(a)"}]
    assert "rows" not in result
    assert result["temporalCoverage"] == {
        "unit": "K",
        "observationCount": 3,
        "firstObservation": "2000-02-01T00:00:00Z",
        "lastObservation": "2000-02-01T02:00:00Z",
    }
    download = client.get(result["url"])
    assert download.status_code == 200
    rows = list(csv.DictReader(StringIO(download.text)))
    assert [float(row["value"]) for row in rows] == [11, 22, 31]
    assert [int(row["valid_pixels"]) for row in rows] == [2, 1, 2]
    assert {row["state"] for row in rows} == {"ok"}
    assert {row["unit"] for row in rows} == {"K"}
    assert {row["variable"] for row in rows} == {TEMPERATURE}
    assert list(rows[0]) == [
        "time_utc",
        "interval_start_utc",
        "interval_end_utc",
        "variable",
        "statistic",
        "value",
        "unit",
        "valid_pixels",
        "state",
    ]
    assert all(
        row["time_utc"] == row["interval_start_utc"] == row["interval_end_utc"]
        for row in rows
    )
    files = ready["artifacts"]["files"]
    csv_file = next(file for file in files if file["mediaType"] == "text/csv")
    assert client.get(csv_file["url"]).content == download.content
    assert {file["mediaType"] for file in files} == {"text/csv", "application/json"}
    exported_response = client.get(base + "/run-yaml")
    exported = parse_yaml(exported_response.content, run=True)
    RunDocument.model_validate(exported)
    assert exported["invocation"] == pending["invocation"]
    assert exported["invocation"]["inputs"] == request["inputs"]
    assert exported["execution"]["state"] == "prepared"
    provenance_response = client.get(result["provenanceUrl"])
    assert provenance_response.status_code == 200
    provenance = provenance_response.json()
    assert provenance["weighting"] == "equal_valid_pixel"
    assert provenance["temporalAggregation"] == "none"
    assert provenance["inputUnit"] == provenance["unit"] == "K"
    assert [observation["time"] for observation in provenance["observations"]] == [
        row["time_utc"] for row in rows
    ]
    assert str(archive) not in exported_response.text + provenance_response.text
    with TestClient(client.app, base_url="https://testserver") as stranger:
        for url in (base, csv_file["url"], result["url"], result["provenanceUrl"]):
            assert stranger.get(url).status_code == 404
    assert client.delete(base, headers=HEADERS).status_code == 200
    client.portal.call(worker.cleanup)
    assert client.get(csv_file["url"]).status_code == 409
    assert not list((worker.artifacts.root / "results").iterdir())
    assert not list((worker.artifacts.root / "attempts").iterdir())


def test_stack_publishes_named_formulas_in_one_owned_job(
    temporal_boundary: TemporalBoundary,
) -> None:
    """Retain formula identity, exact scalar strings and NoData through CSV publication.

    Args:
        temporal_boundary: Real catalog admission, PostgreSQL, HTTP and native worker.
    """
    client, worker, _, archive, _ = temporal_boundary
    request = stack_request(client)
    job = submit_series(client, request)
    assert submit_series(client, request)["jobId"] == job["jobId"]
    assert client.portal.call(worker.run_once)
    base = f"/api/processing/jobs/{job['jobId']}"
    ready = client.get(base).json()
    assert ready["status"] == "ready", ready
    assert len(client.get("/api/processing/model-runs").json()["jobs"]) == 1
    result = ready["result"]
    calculations = request["inputs"]["metrics"]["calculations"]
    assert result["calculations"] == calculations
    assert result["temporalCoverage"]["unit"] == ""
    assert result["temporalCoverage"]["observationCount"] == 3
    download = client.get(result["url"])
    assert download.status_code == 200
    rows = list(csv.DictReader(StringIO(download.text)))
    assert len(rows) == 9
    for offset in range(0, len(rows), 3):
        assert [
            {"label": row["calculation"], "expression": row["expression"]}
            for row in rows[offset : offset + 3]
        ] == calculations
        assert len({row["time_utc"] for row in rows[offset : offset + 3]}) == 1
    assert [float(row["value"]) for row in rows[::3]] == [11, 22, 31]
    assert [row["value"] for row in rows[1::3]] == ["10.0", "", "30.0"]
    assert [row["state"] for row in rows[1::3]] == ["ok", "no_valid_data", "ok"]
    assert [row["value"] for row in rows[2::3]] == [
        "3.6666666666666665",
        "7.333333333333333",
        "10.333333333333334",
    ]
    assert {row["value_type"] for row in rows[2::3]} == {"float"}
    assert [row["unit"] for row in rows] == ["K", "K", ""] * 3
    assert {row["variable"] for row in rows} == {TEMPERATURE}
    assert [json.loads(row["aggregates"])[0]["validPixels"] for row in rows[::3]] == [
        2,
        1,
        2,
    ]
    csv_file = next(
        file for file in ready["artifacts"]["files"] if file["mediaType"] == "text/csv"
    )
    assert client.get(csv_file["url"]).content == download.content
    run = parse_yaml(client.get(base + "/run-yaml").content, run=True)
    RunDocument.model_validate(run)
    assert run["invocation"]["inputs"] == request["inputs"]
    provenance = client.get(result["provenanceUrl"])
    assert provenance.json()["metrics"] == request["inputs"]["metrics"]
    assert str(archive) not in provenance.text
    with TestClient(client.app, base_url="https://testserver") as stranger:
        for url in (base, result["url"], csv_file["url"], result["provenanceUrl"]):
            assert stranger.get(url).status_code == 404


@pytest.mark.parametrize("attached", [False, True], ids=["unavailable-catalog", "fresh-drawing"])
def test_point_only_stack_does_not_authorize_an_unused_vector_area(
    temporal_boundary: TemporalBoundary,
    boundary: Any,
    attached: bool,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Calculate the clicked cell when an unrelated selected vector is unavailable.

    Args:
        temporal_boundary: Admitted observations and a catalog without the selected vector.
        boundary: Shared vector reader available when the duplicate uses its area.
        attached: Submit a fresh drawing to retain with the invocation.
        monkeypatch: Observe reads during execution and duplication.
    """
    client, worker, _, _, _ = temporal_boundary
    request = stack_request(client)
    request["inputs"]["metrics"]["calculations"] = [
        {"label": "Clicked pixel", "expression": "pixelValue(a)"}
    ]
    request["inputs"]["area"] = {
        "kind": "catalogSelection",
        "selection": {
            "collectionId": "eolab-mounted-vectors",
            "itemId": "unavailable",
            "assetKey": "data",
            "layerName": "unavailable",
            "filter": {"enabled": False, "match": "all", "rules": []},
        },
    }

    documents = {}
    if attached:
        selection, documents = drawing_input(rectangle(-0.5, -0.5, 0.5, 0.5))
        request["inputs"]["area"]["selection"] = selection
    reads = Mock(wraps=worker.jobs.read_job_input)
    monkeypatch.setattr(worker.jobs, "read_job_input", reads)
    job = submit(client, request, documents)
    assert client.portal.call(worker.run_once)
    reads.assert_not_called()
    ready = client.get(f"/api/processing/jobs/{job['jobId']}").json()
    assert ready["status"] == "ready", ready
    rows = list(csv.DictReader(StringIO(client.get(ready["result"]["url"]).text)))
    assert ready["result"]["temporalCoverage"]["unit"] == "K"
    assert {row["unit"] for row in rows} == {"K"}
    assert [row["value"] for row in rows] == ["10.0", "", "30.0"]
    assert [row["state"] for row in rows] == ["ok", "no_valid_data", "ok"]
    if attached:
        duplicate = {**request, "requestId": uuid4().hex}
        duplicate["inputs"] = client.get(f"/api/processing/jobs/{job['jobId']}/invocation").json()["inputs"]
        duplicate["inputs"]["metrics"]["calculations"] = [{"label": "Area mean", "expression": "mean(a)"}]
        worker.areas = boundary[1].areas
        copied = submit(client, duplicate)
        assert client.portal.call(worker.run_once)
        result = client.get(f"/api/processing/jobs/{copied['jobId']}").json()
        assert result["status"] == "ready", result
        reads.assert_called_once()


def test_rate_series_keeps_original_units_intervals_and_observation_gaps(
    temporal_boundary: TemporalBoundary,
) -> None:
    """Summarize each rate independently without converting it into a period total.

    Args:
        temporal_boundary: Admitted rate observations with one missing hourly label.
    """
    client, worker, _, _, _ = temporal_boundary
    request = series_request(client, PRECIPITATION)
    request["inputs"]["source"]["startTime"] = "2000-01-31T23:30:00Z"
    job = submit_series(client, request)
    assert client.portal.call(worker.run_once)
    ready = client.get(f"/api/processing/jobs/{job['jobId']}").json()
    assert ready["status"] == "ready", ready
    rows = list(csv.DictReader(StringIO(client.get(ready["result"]["url"]).text)))
    assert [float(row["value"]) for row in rows] == pytest.approx([5 / 3, 11 / 3])
    assert [row["time_utc"] for row in rows] == [
        "2000-02-01T00:00:00+00:00",
        "2000-02-01T02:00:00+00:00",
    ]
    assert [row["interval_start_utc"] for row in rows] == [
        "2000-01-31T23:00:00+00:00",
        "2000-02-01T01:00:00+00:00",
    ]
    assert all(row["interval_end_utc"] == row["time_utc"] for row in rows)
    assert {row["unit"] for row in rows} == {"kg m**-2 s**-1"}
    assert ready["result"]["temporalCoverage"]["observationCount"] == 2
    provenance = client.get(ready["result"]["provenanceUrl"]).json()
    assert provenance["timeSupport"] == "mean_rate"
    assert provenance["temporalAggregation"] == "none"
    assert provenance["inputUnit"] == provenance["unit"] == "kg m**-2 s**-1"


@pytest.mark.parametrize("statistic,unit", [("mean", "K"), ("count", "cells")])
def test_series_retains_nodata_observations(
    temporal_boundary: TemporalBoundary,
    statistic: str,
    unit: str,
) -> None:
    """Keep timestamps with no valid selected cells, distinguishing them from gaps.

    Args:
        temporal_boundary: Native observations containing an all-NoData column.
        statistic: Spatial statistic requested for each observation.
        unit: Original measurement unit, or cells for a count.
    """
    client, worker, _, _, _ = temporal_boundary
    request = series_request(client)
    request["inputs"]["statistic"] = statistic
    request["inputs"]["area"]["selectedBounds"] = {
        "west": 0.2,
        "south": -0.1,
        "east": 0.3,
        "north": 0.1,
    }
    job = submit_series(client, request)
    assert client.portal.call(worker.run_once)
    ready = client.get(f"/api/processing/jobs/{job['jobId']}").json()
    assert ready["status"] == "ready", ready
    rows = list(csv.DictReader(StringIO(client.get(ready["result"]["url"]).text)))
    assert len(rows) == 3
    assert {row["value"] for row in rows} == {""}
    assert {row["valid_pixels"] for row in rows} == {"0"}
    assert {row["state"] for row in rows} == {"no_valid_data"}
    assert {row["unit"] for row in rows} == {unit}


def pause_after_series_csv(
    queue: ProcessResultWriter,
    operation: Literal["plan", "series"],
    arguments: tuple[Any, ...],
) -> None:
    """Pause the native child after writing its CSV so cancellation races publication.

    Args:
        queue: Supervisor-owned channel receiving the completed artifact.
        operation: Native grid planning or per-observation calculation.
        arguments: Real authorized observations, area, output directory and limits.
    """
    if operation == "plan":
        temporal_series_process_target(queue, operation, arguments)
        return
    artifact = create_temporal_series(*arguments)
    (arguments[2] / "checkpoint").touch()
    time.sleep(5)
    queue.put(("ok", artifact))


def test_cancelled_series_never_publishes_its_completed_csv(
    temporal_boundary: TemporalBoundary,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Remove private CSV and progress files when cancellation wins publication.

    Args:
        temporal_boundary: Real native calculation, HTTP session and durable job store.
        monkeypatch: Pause the actual child after CSV creation, before publication.
    """
    client, worker, _, _, _ = temporal_boundary
    job = submit_series(client, series_request(client))
    base = f"/api/processing/jobs/{job['jobId']}"
    monkeypatch.setattr(
        "eolab_app.processing.temporal_series_operation.temporal_series_process_target",
        pause_after_series_csv,
    )

    async def cancel_after_csv_write() -> None:
        """Wait for the child checkpoint, cancel through HTTP and verify cleanup."""
        task = asyncio.create_task(worker.run_once())
        try:
            async with asyncio.timeout(15):
                while not list(
                    (worker.artifacts.root / "attempts").glob("*/checkpoint")
                ):
                    await asyncio.sleep(0.05)
            stopped = client.post(base + "/cancel", headers=HEADERS)
            assert stopped.status_code == 202, stopped.text
            assert stopped.json()["status"] == "cancelling"
            await task
            state = client.get(base).json()
            assert state["status"] == "cancelled"
            assert state["result"] is None and state["artifacts"]["files"] == []
            assert client.get(base + "/result").status_code == 409
            await worker.cleanup()
            assert not list((worker.artifacts.root / "results").iterdir())
            assert not list((worker.artifacts.root / "attempts").iterdir())
        finally:
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)

    asyncio.run(cancel_after_csv_write())

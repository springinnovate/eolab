"""Check whole-run forecasts using the same stage snapshots as model status."""

from datetime import datetime, timedelta, timezone
import json

from typing import Any
from unittest.mock import patch

import pytest

from eolab_app.processing.habitat_runtime import estimate_habitat_completion
from eolab_app.processing.model_runs import compact_model_timings
from eolab_app.processing.model_run_contracts import ModelJobResponse
from eolab_app.processing.model_runs import serialize_model_job
from test_model_progress import model_row


def completed_alignment() -> dict[str, Any]:
    """Build an active alignment and three completed analogs for a deterministic forecast.

    Returns:
        An owned Habitat row with measured alignment, fitting, prediction and publication.
    """
    row = model_row("habitat.condition.v1", {})
    now = datetime.now(timezone.utc)
    start = now - timedelta(seconds=20)
    work = {
        "mode": "earthEngine",
        "predictors": 5,
        "responses": 2,
        "folds": 5,
        "masks": 1,
        "tiles": 4,
        "tileCells": 16384,
        "sourceArea": "a",
    }
    grid = {"width": 256, "height": 256}
    cursor = start
    stages = []
    for phase, seconds, total in (
        ("preparing_rasters", 20, 8),
        ("Fitting response models", 10, 12),
        ("Predicting raster windows", 28, 4),
        ("publishing_outputs", 8, 1),
    ):
        end = cursor + timedelta(seconds=seconds)
        stages.append(
            {
                "phase": phase,
                "startedAt": cursor.isoformat(),
                "endedAt": end.isoformat(),
                "total": total,
            }
        )
        cursor = end
    records = [{"work": work, "grid": grid, "stages": stages} for _ in range(3)]
    row["summary"].update(
        timingWork=work, grid=grid, timingHistory=compact_model_timings(records)
    )
    row["progress"] = {
        "phase": "preparing_rasters",
        "completedBlocks": 8,
        "totalBlocks": 8,
        "stages": [
            {
                "phase": "preparing_rasters",
                "startedAt": start.isoformat(),
                "lastProgressAt": now.isoformat(),
                "endedAt": None,
                "completed": 8,
                "total": 8,
                "unit": "blocks",
            }
        ],
    }
    return row


def test_completed_alignment_still_forecasts_fitting_prediction_and_publication() -> (
    None
):
    """Show a whole-run range when the final alignment block has been counted."""
    row = completed_alignment()
    response = ModelJobResponse.model_validate(serialize_model_job(row)).model_dump()
    estimate = response["completionEstimate"]
    assert 0 < estimate["lowerSeconds"] <= 46 <= estimate["upperSeconds"]


@pytest.mark.parametrize(
    "status", ["cancelling", "cancelled", "failed", "interrupted", "expired", "deleted"]
)
def test_terminal_or_stopping_runs_end_the_forecast(status: str) -> None:
    """End the forecast as soon as a run no longer promises results.

    Args:
        status: Owned stopping or terminal status.
    """
    row = completed_alignment()
    row["status"] = status
    assert serialize_model_job(row)["completionEstimate"] is None


def test_sparse_history_queue_and_stalled_publication() -> None:
    """Only forecast comparable work; silent heartbeats cannot invent publication progress."""
    row = completed_alignment()
    summary = row["summary"]
    now = datetime(2026, 1, 1, tzinfo=timezone.utc)
    unknown = {"lowerSeconds": None, "upperSeconds": None}
    assert (
        estimate_habitat_completion({**summary, "timingHistory": []}, [], now)
        == unknown
    )
    assert (
        estimate_habitat_completion(
            {**summary, "timingHistory": summary["timingHistory"][:2]}, [], now
        )
        == unknown
    )
    larger = {**summary["timingWork"], "responses": 25}
    assert (
        estimate_habitat_completion({**summary, "timingWork": larger}, [], now)
        == unknown
    )
    row["status"] = "queued"
    row["progress"] = {}
    assert serialize_model_job(row)["completionEstimate"]["upperSeconds"] >= 66
    stages = [
        {
            "phase": phase,
            "startedAt": now.isoformat(),
            "lastProgressAt": now.isoformat(),
            "endedAt": now.isoformat(),
        }
        for phase in summary["timingHistory"][0]["stages"]
    ]
    stages[-1].update(endedAt=None, completed=0, total=1)
    soon = estimate_habitat_completion(summary, stages, now + timedelta(seconds=2))
    assert soon["lowerSeconds"] <= 6 <= soon["upperSeconds"]
    first = estimate_habitat_completion(summary, stages, now)
    assert soon["upperSeconds"] == first["upperSeconds"]
    assert (
        estimate_habitat_completion(summary, stages, now + timedelta(seconds=60))
        == unknown
    )
    # A vector-reference run can reach publication without warping any raster masks.
    # Store timing maps in a different key order, as a PostgreSQL JSONB round trip can.
    for sample in summary["timingHistory"]:
        sample["stages"] = dict(sorted(sample["stages"].items()))
    without_alignment = estimate_habitat_completion(summary, stages[1:], now)
    assert without_alignment == first
    # A final counted file still awaits verification and the authoritative ready transition.
    stages[-1]["completed"] = 1
    assert (
        estimate_habitat_completion(summary, stages, now + timedelta(seconds=60))
        == unknown
    )


@pytest.mark.parametrize("prior_runs", [0, 1, 2])
def test_sparse_history_uses_only_measured_prediction_and_stops_when_overdue(
    prior_runs: int,
) -> None:
    """An owner can get a whole-run range late in prediction from this attempt.

    Args:
        prior_runs: Number of eligible comparable past runs, below the history threshold.
    """
    row = completed_alignment()
    summary = row["summary"]
    summary["timingHistory"] = summary["timingHistory"][:prior_runs]
    start = datetime(2026, 1, 1, tzinfo=timezone.utc)
    at = start + timedelta(seconds=10)
    unknown = {"lowerSeconds": None, "upperSeconds": None}
    prediction = {
        "phase": "Predicting raster windows",
        "startedAt": start.isoformat(),
        "lastProgressAt": start.isoformat(),
        "endedAt": None,
        "completed": 0,
        "total": 9,
        "unit": "windows",
    }
    assert estimate_habitat_completion(summary, [prediction], at) == unknown
    prediction.update(completed=1, lastProgressAt=at.isoformat())
    assert estimate_habitat_completion(summary, [prediction], at) == unknown
    prediction["completed"] = 5
    progress = {"phase": prediction["phase"], "stages": [prediction]}
    row["progress"] = progress
    with patch("eolab_app.processing.model_runs.datetime", wraps=datetime) as clock:
        clock.now.return_value = at
        public = ModelJobResponse.model_validate(serialize_model_job(row))
        estimate = public.completionEstimate
        assert estimate is not None and estimate.lowerSeconds is not None
        assert estimate.lowerSeconds <= 10 <= estimate.upperSeconds
        assert (
            public.progress.description
            == "Calculating similarity to the reference sites"
        )
        row["progress"] = json.loads(json.dumps(progress))
        assert serialize_model_job(row)["completionEstimate"] == estimate.model_dump()
        clock.now.return_value += timedelta(seconds=1)
        assert (
            serialize_model_job(row)["completionEstimate"]["upperSeconds"]
            == estimate.upperSeconds
        )
        clock.now.return_value += timedelta(seconds=30)
        stalled = serialize_model_job(row)
        assert stalled["completionEstimate"] == unknown
        assert stalled["progress"]["description"] == public.progress.description
        for stopped in ("cancelling", "failed"):
            assert (
                serialize_model_job({**row, "status": stopped})["completionEstimate"]
                is None
            )

    finished = start + timedelta(seconds=18)
    prediction.update(
        completed=9, lastProgressAt=finished.isoformat(), endedAt=finished.isoformat()
    )
    for phase in ("finalizing_habitat_outputs", "publishing_outputs"):
        active = {
            "phase": phase,
            "startedAt": finished.isoformat(),
            "lastProgressAt": finished.isoformat(),
            "endedAt": None,
        }
        live = estimate_habitat_completion(summary, [prediction, active], finished)
        assert live["lowerSeconds"] == 0 < live["upperSeconds"]
        assert (
            estimate_habitat_completion(
                summary, [prediction, active], finished + timedelta(seconds=12)
            )
            == unknown
        )


def test_screened_responses_and_observed_prediction_windows_change_the_forecast() -> (
    None
):
    """Use the actual fit and window totals, including work still due after the last fit."""
    row = completed_alignment()
    summary = row["summary"]
    now = datetime(2026, 1, 1, tzinfo=timezone.utc)
    before = now - timedelta(seconds=10)
    alignment = {
        **row["progress"]["stages"][0],
        "startedAt": before.isoformat(),
        "lastProgressAt": before.isoformat(),
        "endedAt": before.isoformat(),
    }
    fit = {
        "phase": "Fitting response models",
        "startedAt": before.isoformat(),
        "lastProgressAt": now.isoformat(),
        "endedAt": None,
        "completed": 12,
        "total": 12,
    }
    both = estimate_habitat_completion(summary, [alignment, fit], now)
    one = estimate_habitat_completion(
        summary, [alignment, {**fit, "completed": 6, "total": 6}], now
    )
    assert both["lowerSeconds"] <= 36 <= both["upperSeconds"]
    assert 0 < one["upperSeconds"] < both["upperSeconds"]
    fit["endedAt"] = now.isoformat()
    prediction = {
        "phase": "Predicting raster windows",
        "startedAt": now.isoformat(),
        "lastProgressAt": now.isoformat(),
        "endedAt": None,
        "completed": 0,
        "total": 9,
    }
    compact = estimate_habitat_completion(summary, [alignment, fit, prediction], now)
    fragmented = estimate_habitat_completion(
        summary, [alignment, fit, {**prediction, "total": 27}], now
    )
    assert fragmented["lowerSeconds"] > compact["upperSeconds"]


def test_partial_training_records_never_supply_time_to_ready() -> None:
    """Exclude incomplete timing records and samples without observed publication."""
    row = completed_alignment()
    raw = {
        "work": row["summary"]["timingWork"],
        "grid": row["summary"]["grid"],
        "stages": row["progress"]["stages"],
    }
    assert compact_model_timings([raw, {**raw, "stages": []}]) == []
    samples = row["summary"]["timingHistory"]
    for sample in samples:
        del sample["stages"]["publishing_outputs"]
    assert serialize_model_job(row)["completionEstimate"] == {
        "lowerSeconds": None,
        "upperSeconds": None,
    }

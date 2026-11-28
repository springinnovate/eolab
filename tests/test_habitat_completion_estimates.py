"""Check whole-run forecasts using the same stage snapshots as model status."""

from datetime import datetime, timedelta, timezone

from typing import Any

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


@pytest.mark.parametrize("predictors,responses", [(5, 2), (20, 18)])
@pytest.mark.parametrize("masks", [0, 1, 2])
def test_forecast_charges_only_for_raster_masks(
    predictors: int, responses: int, masks: int
) -> None:
    """Price mask alignment independently of the selected prediction and response bands.

    Args:
        predictors: Selected predictor count in this run.
        responses: Selected response count in this run.
        masks: Reference and output rasters that must actually be aligned.
    """
    summary = completed_alignment()["summary"]
    now = datetime(2026, 1, 1, tzinfo=timezone.utc)
    cells = 760 * 760
    work = {
        **summary["timingWork"],
        "predictors": predictors,
        "responses": responses,
        "masks": masks,
        "tiles": 36,
    }
    # Both selected stacks can use this history. Hold publication fixed so its
    # separate response-dependent cost does not obscure the mask contribution.
    previous = {**work, "predictors": 10, "responses": 6, "masks": 2}
    stages = {
        "preparing_rasters": {"seconds": 40, "total": 8, "position": 0},
        "preparing_habitat_references": {"seconds": 10, "total": None, "position": 1},
        "publishing_outputs": {"seconds": 0, "total": 3, "position": 2},
    }
    sample = {"work": previous, "cells": cells, "stages": stages}
    history = {"timingWork": work, "timingHistory": [sample] * 3}
    expected = {"lowerSeconds": 8 + 16 * masks, "upperSeconds": 13 + 25 * masks}
    assert estimate_habitat_completion(history, [], now) == expected
    summary = {**history, "grid": {"width": 760, "height": 760, "nativeBlocks": 4}}
    assert estimate_habitat_completion(summary, [], now) == expected
    # The same number of cells in a narrow grid requires eight blocks per mask.
    summary["grid"] = {"width": 152, "height": 3800, "nativeBlocks": 8}
    expected_narrow = {"lowerSeconds": 8 + 32 * masks, "upperSeconds": 13 + 50 * masks}
    assert estimate_habitat_completion(summary, [], now) == expected_narrow
    if masks == 0:
        del stages["preparing_rasters"]
        previous["masks"] = 0
        assert estimate_habitat_completion(summary, [], now) == expected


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

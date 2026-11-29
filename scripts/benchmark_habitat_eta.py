"""Replay Wisconsin worker timings against completed jobs from the same owner and build.

Run `python scripts/benchmark_habitat_eta.py` from an EOLab environment. Each
series reserves its earliest runs for calibration. Each later run is evaluated
once at admission, at the final mask-alignment block when present, and at the
first recorded prediction observation at or above half the windows. All errors
are measured against the actual database transition to verified availability.
"""

from datetime import datetime, timedelta
import json
from pathlib import Path
from statistics import median
from typing import Any

import numpy as np

from eolab_app.processing.habitat_runtime import estimate_habitat_completion

PREDICTION = "Predicting raster windows"


def checkpoint(
    run: dict[str, Any], name: str
) -> tuple[list[dict[str, Any]], datetime, float] | None:
    """Reconstruct only the information observable at a measured checkpoint.

    Args:
        run: One measured job with offsets relative to its worker claim.
        name: Admission, alignment completion, or mid-prediction.

    Returns:
        Current stage snapshots, observation time and actual seconds until verified
        availability. A skipped phase or missing midpoint has no such checkpoint.
    """
    claim = datetime.fromisoformat(run["claimedAt"])
    ready = datetime.fromisoformat(run["readyAt"])
    if name == "admission":
        return [], claim, (ready - claim).total_seconds()
    target = "preparing_rasters" if name == "aligned" else PREDICTION
    observed = []
    for phase, start, end, last, total in run["stages"]:
        active = phase == target
        done = total
        if active and target == PREDICTION:
            midpoint = run["midPrediction"]
            if midpoint is None:
                return None
            done, last = midpoint
        when = claim + timedelta(milliseconds=last)
        observed.append(
            {
                "phase": phase,
                "startedAt": (claim + timedelta(milliseconds=start)).isoformat(),
                "endedAt": (
                    None
                    if active
                    else (claim + timedelta(milliseconds=end)).isoformat()
                ),
                "lastProgressAt": when.isoformat(),
                "completed": done,
                "total": total,
            }
        )
        if active:
            return observed, when, (ready - when).total_seconds()
    return None


def historical_profile(run: dict[str, Any]) -> dict[str, Any]:
    """Build the private timing history that an already completed job supplies.

    Args:
        run: Measured calibration job from the same capture series.

    Returns:
        Its admitted workload, bounding grid size and sealed, ordered phase timings.
    """
    grid = run["grid"]
    return {
        "work": run["work"],
        "cells": grid["width"] * grid["height"],
        "stages": {
            phase: {"seconds": (end - start) / 1000, "total": total, "position": i}
            for i, (phase, start, end, _, total) in enumerate(run["stages"])
        },
    }


def score_checkpoint(runs: list[dict[str, Any]], name: str) -> dict[str, Any]:
    """Compare held-out whole-run ranges and a historical-median benchmark.

    Args:
        runs: Measured jobs in chronological worker-claim order.
        name: Admission, aligned, or prediction checkpoint.

    Returns:
        Counts per independent held-out job, absolute errors and interval statistics.
        The baseline uses prior calibration jobs with matching predictor and response
        counts when possible, otherwise all earlier calibration jobs in the series.
    """
    eligible = numeric = hits = 0
    errors = []
    widths = []
    baseline_errors = []
    for run in runs:
        if run["calibration"]:
            continue
        point = checkpoint(run, name)
        if point is None:
            continue
        eligible += 1
        stages, when, actual = point
        earlier = [
            other
            for other in runs
            if other["calibration"]
            and other["series"] == run["series"]
            and other["readyAt"] <= run["requestedAt"]
        ]
        summary = {
            "timingWork": run["work"],
            "timingHistory": [historical_profile(other) for other in reversed(earlier)],
        }
        if stages:
            summary["grid"] = run["grid"]
        estimate = estimate_habitat_completion(summary, stages, when)
        lower, upper = estimate["lowerSeconds"], estimate["upperSeconds"]
        if lower is not None:
            numeric += 1
            hits += int(lower <= actual <= upper)
            errors.append(abs((lower + upper) / 2 - actual))
            widths.append(upper - lower)
        baselines = [
            (other["work"], other_point[2])
            for other in earlier
            if (other_point := checkpoint(other, name)) is not None
        ]
        matched = [
            value
            for work, value in baselines
            if all(work[k] == run["work"][k] for k in ("predictors", "responses"))
        ]
        if baselines:
            baseline = median(matched or [value for _, value in baselines])
            baseline_errors.append(abs(baseline - actual))
    return {
        "checkpoint": name,
        "jobs": eligible,
        "estimates": numeric,
        "unavailable": eligible - numeric,
        "inapplicable": sum(not r["calibration"] for r in runs) - eligible,
        "covered": hits,
        "absoluteErrorSecondsP50P90": (
            np.percentile(errors, [50, 90]).round(3).tolist() if errors else None
        ),
        "intervalWidthSecondsP50": median(widths) if widths else None,
        "baselineJobs": len(baseline_errors),
        "baselineAbsoluteErrorSecondsP50P90": (
            np.percentile(baseline_errors, [50, 90]).round(3).tolist()
            if baseline_errors
            else None
        ),
    }


def report_holdout(fixture: Path) -> None:
    """Print per-checkpoint coverage, errors, widths and unavailable estimate counts.

    Args:
        fixture: Version-two JSON capture containing measured independent jobs.
    """
    data = json.loads(fixture.read_text(encoding="utf-8"))
    for name in ("admission", "aligned", "prediction"):
        print(json.dumps(score_checkpoint(data["runs"], name), sort_keys=True))


if __name__ == "__main__":
    report_holdout(
        Path(__file__).resolve().parents[1]
        / "tests/fixtures/habitat-eta-wisconsin.json"
    )

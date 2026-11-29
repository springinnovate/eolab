"""Check that the offline ETA replay exercises the worker's current schedule."""

import json
from pathlib import Path

from scripts.benchmark_habitat_eta import checkpoint, score_checkpoint


def test_measured_windows_and_mask_alignment_cover_the_held_out_scenarios() -> None:
    """Exercise both equal-area shapes and the actual per-mask alignment schedule."""
    data = json.loads(
        (Path(__file__).parent / "fixtures/habitat-eta-wisconsin.json").read_text()
    )
    assert data.get("formatVersion") == 2, "Expected per-run measured phase schedules"
    runs = data["runs"]
    assert len({run["id"] for run in runs}) == len(runs)
    schedules = set()
    equal_area = {}
    for run in runs:
        work = run["work"]
        totals = {phase: total for phase, _, _, _, total in run["stages"]}
        assert (
            run["requestedAt"]
            <= run["admittedAt"]
            <= run["claimedAt"]
            <= run["readyAt"]
        )
        assert totals["publishing_outputs"] == 3
        assert (
            totals.get("preparing_rasters", 0)
            == run["grid"]["nativeBlocks"] * work["masks"]
        )
        if run["grid"]["width"] == 760:
            schedules.add((work["predictors"], work["responses"], work["masks"]))
        if (
            not run["calibration"]
            and run.get("occupiedCells") == 760**2
            and work["masks"] == 1
            and run["referenceKind"] == "raster"
        ):
            equal_area[totals["Predicting raster windows"]] = run["scoredCells"]
    assert schedules == {(p, r, m) for p, r in ((20, 18), (5, 2)) for m in (0, 1, 2)}
    assert set(equal_area) == {9, 27}
    assert equal_area[9] == equal_area[27] > 0


def test_replay_uses_only_available_same_owner_history() -> None:
    """A future calibration job and a different owner's job cannot inform a forecast."""
    runs = json.loads(
        (Path(__file__).parent / "fixtures/habitat-eta-wisconsin.json").read_text()
    )["runs"]
    held = next(
        run for run in runs if not run["calibration"] and not run["work"]["masks"]
    )
    assert checkpoint(held, "aligned") is None
    assert score_checkpoint([held], "aligned")["inapplicable"] == 1
    future = dict(held, calibration=True)
    unrelated = dict(runs[0], series="another-owner", calibration=True)
    admission = score_checkpoint([unrelated, future, held], "admission")
    assert admission["jobs"] == 1
    assert admission["baselineJobs"] == 0
    assert admission["estimates"] + admission["unavailable"] == 1
    past = dict(runs[0], series=held["series"], calibration=True)
    assert score_checkpoint([past, future, held], "admission")["baselineJobs"] == 1

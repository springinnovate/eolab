"""Export installed-calculator survey rasters for the native GeoServer reader."""

from pathlib import Path
import shutil
import sys

import pytest

SURVEY = (
    "tests/test_raster_calculator.py::"
    "test_published_survey_grid_preserves_numeric_meridian_and_height"
)
CASES = {
    f"{SURVEY}[degrees]": "degrees.tif",
    f"{SURVEY}[arcminutes]": "arcminutes.tif",
    f"{SURVEY}[height]": "height.tif",
    "tests/test_raster_calculator.py::"
    "test_matched_survey_retains_datum_shift_and_height[survey_reference0]": "helmert.tif",
    "tests/test_projected_raster_calculator.py::"
    "test_matched_mercator_cog_preserves_survey_grid[False]": "mercator.tif",
}
results: dict[str, Path] = {}


@pytest.fixture(autouse=True)
def record_result(request: pytest.FixtureRequest, tmp_path: Path) -> None:
    """Track each survey output by test ID independently of directory naming.

    Args:
        request: Survey case running in this export session.
        tmp_path: Private directory supplied to its calculator test.
    """
    results[request.node.nodeid] = tmp_path / "result.tif"


if __name__ == "__main__":
    destination = Path(sys.argv[1])
    status = pytest.main(
        [*CASES, "-o", "pythonpath=services/jobs", "-p", "no:cacheprovider", "-q"],
        plugins=[sys.modules[__name__]],
    )
    if status:
        raise SystemExit(status)
    for case, filename in CASES.items():
        shutil.copyfile(results[case], destination / filename)

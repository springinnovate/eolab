"""Exercise the installed Habitat condition runner with EOlab's dependencies."""

from pathlib import Path
from typing import Literal

import numpy as np
import pytest
import rasterio
from rasterio.transform import from_origin
from shapely.geometry import box

from nhi_terrestrial_integrity_modeling.habitat_training import IntegrityConfiguration
from nhi_terrestrial_integrity_modeling.prepared_rasters import RasterBand
from nhi_terrestrial_integrity_modeling.prepared_runner import run_habitat_condition


@pytest.mark.parametrize("reference_layout", ["complete", "missing", "compact"])
def test_installed_runner_fits_and_writes_condition_maps(
    tmp_path: Path, reference_layout: Literal["complete", "missing", "compact"]
) -> None:
    """Fit reference sites and read the runner's six completed GeoTIFF outputs.

    Args:
        tmp_path: Directory for the aligned input stack and calculated maps.
        reference_layout: A measured regional strip, a strip with a missing
            validation group, or a four-by-four reference patch inside one block.
    """
    rows, columns = np.indices((16, 24))
    environment = rows * 0.3 + columns * 0.07
    habitat_type = (rows + columns) % 3
    reference_sites = rows < 6
    if reference_layout == "compact":
        reference_sites = (rows < 4) & (columns < 4)
    observed_condition = (
        1
        + 0.3 * environment
        + 0.1 * habitat_type
        + 0.04 * np.sin(rows + columns)
        + 0.2 * (columns % 3) * ~reference_sites
    )
    if reference_layout == "missing":
        observed_condition[reference_sites & ((columns // 4) % 3 == 0)] = np.nan
    observed_condition[-1, -1] = np.nan
    grid = from_origin(0, 16000, 1000, 1000)
    path = tmp_path / "inputs.tif"
    with rasterio.open(
        path,
        "w",
        driver="GTiff",
        count=4,
        width=24,
        height=16,
        dtype="float64",
        crs="EPSG:6933",
        transform=grid,
    ) as source:
        source.write(
            np.stack((environment, habitat_type, observed_condition, reference_sites))
        )
    configuration = IntegrityConfiguration(
        fold_count=3,
        sampling_block_size_meters=2000,
        validation_block_size_meters=4000,
        minimum_predictor_coverage=0.8,
        maximum_row_missing_fraction=0.5,
        minimum_response_coverage=0.5,
        spline_knot_count=3,
        ridge_alpha=1.0,
    )
    result = run_habitat_condition(
        [RasterBand("environment", path), RasterBand("habitat_type", path, 2)],
        [RasterBand("observed_condition", path, 3)],
        RasterBand("reference_sites", path, 4),
        box(100, 100, 23900, 15900),
        tmp_path / "output",
        configuration,
        categorical_predictor_name="habitat_type",
        samples_per_class_per_block=100,
        random_seed=17,
        tile_size_pixels=8,
        window_size_pixels=5,
        covariance_shrinkage=0.1,
        allow_local_validation=True,
    )
    if reference_layout == "compact":
        assert result.fitted.prepared_data.local_validation_block_pixels == 2
    else:
        assert result.fitted.prepared_data.local_validation_block_pixels is None

    for output, band_count, nodata in (
        (result.reference_similarity, 1, -9999),
        (result.environmental_distance, 1, -9999),
        (result.expected_reference, 1, -9999),
        (result.observed_minus_expected, 1, -9999),
        (result.standardized_deviation, 1, -9999),
        (result.inference_status, 2, 255),
    ):
        with rasterio.open(output) as source:
            assert source.shape == (16, 24)
            assert source.crs == "EPSG:6933"
            assert source.transform == grid
            assert source.count == band_count
            assert source.nodata == nodata
            values = source.read(masked=True)
            assert values.count() > 0
            assert np.isfinite(values.compressed()).all()

    with rasterio.open(result.reference_similarity) as source:
        similarity = source.read(1, masked=True)
        assert similarity.min() >= 0
        assert similarity.max() <= 1
        assert similarity.mask[reference_sites].all()
        assert similarity.mask[-1, -1]
    with rasterio.open(result.environmental_distance) as source:
        distance = source.read(1, masked=True)
        assert distance.mask[reference_sites].all()
        assert distance[-1, -1] >= 0
        assert source.descriptions == (
            "Predictor distance to nearest reference (in standard deviations)",
        )

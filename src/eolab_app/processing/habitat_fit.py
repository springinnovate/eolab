"""Identify, save and restore a calibrated Habitat fit for its owner's next prediction."""

from dataclasses import dataclass, replace
from functools import lru_cache
import hashlib
from importlib.metadata import distribution, PackageNotFoundError, version
import json
from pathlib import Path
import pickle
from typing import Any, Mapping

import pandas as pd
from nhi_terrestrial_integrity_modeling.habitat_training import FittedHabitatCondition
from nhi_terrestrial_integrity_modeling.prepared_runner import CalibratedHabitatFit
from shapely.geometry.base import BaseGeometry

from eolab_app.processing.artifact_manifest import PrivateAttachment
from eolab_app.processing.habitat_earth_engine import HabitatTiles
from eolab_app.processing.habitat_models import (
    HabitatCalculationInputs,
    HabitatSettings,
)
from eolab_app.processing.model_yaml import compute_document_checksum
from eolab_app.raster.models import AuthorizedRaster, CatalogRasterRequest


@lru_cache(maxsize=1)
def _fit_software_revision() -> str:
    """Identify the installed scientific package, estimator versions and private fit format.

    Returns:
        Digest of the runner wheel inventory and the versions used by its prediction objects.
    """
    runner = distribution("nhi-terrestrial-integrity-modeling")
    packages = {}
    for name in ("numpy", "pandas", "scipy", "scikit-learn", "xgboost"):
        try:
            packages[name] = version(name)
        except PackageNotFoundError:
            packages[name] = None
    return compute_document_checksum(
        [1, runner.version, runner.read_text("RECORD"), packages]
    )


def _use_drawing_checksums(value: object) -> None:
    """Identify separately staged copies of a drawing by their admitted content.

    Args:
        value: Detached, validated Habitat input JSON. Its ProcessingInputReference
            objects identify private polygons or captured feature sets, including
            drawings referenced recursively by spatial predicates. All other
            properties, source identities and predicate configuration remain intact.
    """
    if isinstance(value, dict):
        if value.keys() == {"id", "sha256"}:
            del value["id"]
        else:
            for child in value.values():
                _use_drawing_checksums(child)
    elif isinstance(value, list):
        for child in value:
            _use_drawing_checksums(child)


def habitat_fit_request_key(
    prepared: HabitatCalculationInputs, rasters: Mapping[str, AuthorizedRaster]
) -> str | None:
    """Identify a training request after the worker authorizes its original inputs.

    Args:
        prepared: Captured scientific recipe, selected bands, sources, sampling and fitted grid.
        rasters: Authorized sources with their catalog admission identity or private reference.

    Returns:
        A lookup key independent of the prediction mask and distance weights,
        or None when a catalog raster lacks an admitted identity. The calculation
        checks polygons and tile publications before applying the requested weights.
    """
    sources = {}
    for role, reference in prepared.inputs.get_raster_sources().items():
        if role != "habitat_mask" and isinstance(reference, CatalogRasterRequest):
            signature = rasters[role].source_signature
            if signature is None:
                return None
            sources[role] = signature.to_catalog()
    inputs = prepared.inputs.model_dump(
        mode="json",
        by_alias=True,
        exclude={
            "habitat_mask": True,
            "preparation": {"resampling": {"habitat_mask"}},
            "stack": {"predictorWeights"},
        },
    )
    _use_drawing_checksums(inputs)
    return compute_document_checksum(
        [
            _fit_software_revision(),
            inputs,
            sources,
            prepared.grid.model_dump(mode="json"),
            (
                prepared.earthEngine.raster_configuration_sha256
                if prepared.earthEngine
                else None
            ),
        ]
    )


def habitat_training_key(
    request_key: str,
    area: BaseGeometry,
    references: tuple[dict[str, object], ...],
    tiles: HabitatTiles | None,
    band_names: tuple[str, ...],
) -> str:
    """Match a candidate fit to the precise area, reference sites and available data.

    Args:
        request_key: Identity of the authorized training request and software.
        area: Projected polygon used by the sampler.
        references: Projected reference features used to rasterize membership; raster
            reference identities are already part of the request.
        tiles: Actual geographic tile publications used for the selected stack, if automatic.
        band_names: Ordered selected automatic variable names.

    Returns:
        An opaque digest. Neither geometry nor tile paths are kept in the attachment.
    """
    publications = []
    if tiles is not None:
        for tile in tiles.tiles:
            files = tiles.band_files.get(tile, {})
            publications.append(
                [
                    tile.parent.name,
                    [files.get(band, tile).parent.parent.name for band in band_names],
                ]
            )
    return compute_document_checksum(
        [
            request_key,
            hashlib.sha256(area.normalize().wkb).hexdigest(),
            compute_document_checksum(references),
            publications,
        ]
    )


@dataclass(frozen=True)
class SavedHabitatFit:
    """Prediction state and reported diagnostics retained privately with a completed run.

    Attributes:
        calibration: Upstream prediction models, preprocessing, error scales and reference distribution.
        diagnostics: Numerical fit summaries published in ordinary run provenance.
        local_validation: Observed validation block dimensions when the fit adapted them.
    """

    calibration: CalibratedHabitatFit
    diagnostics: dict[str, Any]
    local_validation: dict[str, float | int] | None

    @classmethod
    def from_fitted(
        cls, fitted: FittedHabitatCondition, settings: HabitatSettings
    ) -> "SavedHabitatFit":
        """Capture the state and diagnostics needed to change output masks or distances.

        Args:
            fitted: Completed scientific result, including its transient training tables.
            settings: Requested validation and output-grid settings.

        Returns:
            Prediction state including the reference data required to recalibrate
            distances, without source geometries, masks or paths.
        """
        data = fitted.prepared_data
        patch = data.local_validation_block_pixels
        folds = int(data.block_summary["spatial_fold"].nunique())
        local = None
        if patch is not None or folds != settings.fold_count:
            local = {
                "blockWidthMeters": (
                    settings.validation_block_size_meters
                    if patch is None
                    else patch * settings.output_grid.pixel_size[0]
                ),
                "foldCount": folds,
            }
        return cls(
            CalibratedHabitatFit.from_fitted(fitted),
            {
                "environmentalDistance": {
                    "validation": fitted.environmental_applicability.validation
                },
                "predictorCoverage": json.loads(
                    data.predictor_coverage.to_json(orient="records")
                ),
                "responseCoverage": json.loads(
                    fitted.response_coverage.to_json(orient="records")
                ),
                "validationMetrics": json.loads(
                    pd.DataFrame(
                        {
                            name: response.overall_metrics
                            for name, response in fitted.responses.items()
                        }
                    ).to_json()
                ),
            },
            local,
        )

    def with_distance_weights(self, weights: dict[str, float]) -> "SavedHabitatFit":
        """Apply the requested weights to a matching fit and its published diagnostics.

        Args:
            weights: Positive distance multipliers keyed by scientific predictor name.
                Omitted predictors revert to unit weight.

        Returns:
            This fit when the effective weights match, otherwise a new calibration
            and validation report sharing the original response models.

        Raises:
            ValueError: If the scientific runner rejects a predictor or weight.
        """
        calibration = self.calibration.with_distance_weights(weights)
        if calibration is self.calibration:
            return self
        return replace(
            self,
            calibration=calibration,
            diagnostics={
                **self.diagnostics,
                "environmentalDistance": {
                    "validation": calibration.environmental_applicability.validation
                },
            },
        )

    def write_attachment(
        self, directory: Path, request_key: str, training_key: str
    ) -> PrivateAttachment:
        """Write the calibrated fit to the attempt for fenced private publication.

        Args:
            directory: Worker-owned scratch directory shared with the output publisher.
            request_key: Authorized training request used for owner-scoped lookup.
            training_key: Complete identity including the polygons and actual tile publications.

        Returns:
            Private file declaration for publication after successful execution.

        Raises:
            OSError: If the worker cannot store or read its private attachment.
        """
        path = directory / "habitat-fit.bin"
        with path.open("xb") as stream:
            pickle.dump(self, stream, protocol=5)
        with path.open("rb") as stream:
            checksum = hashlib.file_digest(stream, "sha256").hexdigest()
        return PrivateAttachment(
            request_key=request_key,
            training_key=training_key,
            storage_name=path.name,
            size=path.stat().st_size,
            sha256=checksum,
        )

    @classmethod
    def read_attachment(cls, path: Path) -> "SavedHabitatFit":
        """Restore a matching, worker-produced fit from its private publication lease.

        Args:
            path: Confined private file granted by the worker for this owner and software revision.
                Browser uploads, public results and arbitrary paths cannot supply this input.

        Returns:
            The prediction state and original numerical diagnostics.

        Raises:
            OSError: If the worker cannot read the leased file.
            pickle.UnpicklingError: If the persisted prediction state cannot be decoded.
        """
        with path.open("rb") as stream:
            return pickle.load(stream)

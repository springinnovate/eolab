"""Pre-cache three Habitat interpolation profiles over an existing year's EOLab tile footprint."""

import argparse
import json
from pathlib import Path
import re
from tempfile import TemporaryDirectory

import rasterio
from shapely.geometry import box
from shapely.geometry.base import BaseGeometry
from nhi_terrestrial_integrity_modeling.analysis_config import RasterStackConfiguration
from shapely.ops import unary_union

from eolab_app.processing.habitat_earth_engine import (
    HabitatEarthEngineSettings,
    HabitatTileProgress,
    get_habitat_tiles,
    load_habitat_stack,
)


def published_footprint(
    manifest: Path, stack: RasterStackConfiguration
) -> BaseGeometry:
    """Recover the exported geographic tile set from the publisher's tiles.json.

    Args:
        manifest: Inventory next to at least one completed annual Catalog mosaic.
        stack: Target year and acquisition grid.

    Returns:
        Union of the recorded tile footprints, preserving holes and disconnected regions.

    Raises:
        ValueError: If the inventory, year or published grid does not match.
        OSError: If inventory or mosaic metadata cannot be read.
    """
    record = json.loads(manifest.read_text(encoding="utf-8"))
    digest = record["configuration"]
    expected = f"ecosystem-condition-{stack.year}-{digest[:12]}"
    if not re.fullmatch(r"[a-f0-9]{64}", digest) or manifest.parent.name not in (
        expected,
        expected + "-methods",
    ):
        raise ValueError(
            "The published inventory does not identify the requested assessment year."
        )
    grid = stack.grid
    span = grid.pixel_size_meters * grid.tile_size_pixels
    boxes = []
    for coordinate in record["tiles"]:
        if not re.fullmatch(r"-?\d+_-?\d+", coordinate):
            raise ValueError("Invalid tile coordinate in the published inventory.")
        col, row = map(int, coordinate.split("_"))
        left = grid.origin_x + col * span
        top = grid.origin_y - row * span
        boxes.append(box(left, top - span, left + span, top))
    sample = next(manifest.parent.glob(f"y{stack.year}_*.tif"), None)
    if not boxes or sample is None:
        raise ValueError(
            "The published footprint needs tile coordinates and a completed year mosaic."
        )
    area = unary_union(boxes)
    with rasterio.open(sample) as source:
        if (
            source.crs != grid.crs
            or tuple(source.bounds) != area.bounds
            or source.res != (grid.pixel_size_meters, grid.pixel_size_meters)
        ):
            raise ValueError(
                "Published mosaic extent or resolution differs from the footprint grid."
            )
    return area


def prepare_variants(
    footprint: Path, cache: Path, year: int, settings: HabitatEarthEngineSettings
) -> None:
    """Prepare nearest, bilinear and bicubic stacks using the EOLab worker's downloader.

    Args:
        footprint: One year's exported cache directory or the publisher's tiles.json.
            Only its coverage is used, so it may come from an older scientific version.
        cache: Persistent destination in EOLab's ordinary preparation cache format.
        year: Assessment year to prepare.
        settings: Operator's Earth Engine project and service-account key.

    Raises:
        ValueError: If the footprint is empty, has the wrong CRS or names a different year.
        RuntimeError: If Earth Engine leaves tiles missing. A rerun reuses published tiles.
        OSError: If cache files cannot be read or written.
    """
    default = load_habitat_stack(year)
    if footprint.is_file():
        area = published_footprint(footprint, default)
    else:
        metadata = footprint / "configuration.json"
        if (
            metadata.exists()
            and json.loads(metadata.read_text(encoding="utf-8"))["year"] != year
        ):
            raise ValueError(
                "The footprint's recorded assessment year differs from --year."
            )
        bounds = []
        for tile in sorted(footprint.glob("*/tile.tif")):
            if re.fullmatch(r"-?\d+_-?\d+", tile.parent.name):
                with rasterio.open(tile) as source:
                    if source.crs != default.grid.crs:
                        raise ValueError(
                            "The footprint is outside the installed Habitat grid CRS."
                        )
                    bounds.append(box(*source.bounds))
        if not bounds:
            raise ValueError(
                "Choose one year's exported cache directory containing completed tiles."
            )
        area = unary_union(bounds)
    cache.mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory(dir=cache, prefix="preparing-variants-") as staging:
        for method in ("nearest", "bilinear", "bicubic"):
            stack = load_habitat_stack(
                year, dict.fromkeys(default.interpolation, method)
            )
            print(f"{year} {method} · {stack.raster_configuration_sha256}", flush=True)
            result = get_habitat_tiles(
                area,
                stack,
                settings,
                cache_directory=cache,
                working_directory=Path(staging),
                check_cancelled=lambda: None,
                progress=report_progress,
            )
            if result.failures:
                raise RuntimeError(
                    f"{method}: {len(result.failures)} failed tiles. {result.failures[0].detail}"
                )


def report_progress(update: HabitatTileProgress) -> None:
    """Print completed and reused geographic tiles for this preparation profile.

    Args:
        update: Snapshot reported by the shared Habitat tile downloader.
    """
    print(
        f"  {update.completed}/{update.total} tiles · {update.cached_tiles} cached",
        flush=True,
    )


def main() -> None:
    """Prepare all supported methods for the specified year and existing tile footprint."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "footprint",
        type=Path,
        help="An exported cache namespace or its published tiles.json",
    )
    parser.add_argument("cache", type=Path, help="Destination Habitat cache root")
    parser.add_argument("--year", required=True, type=int)
    parser.add_argument("--project", required=True, help="Earth Engine project")
    parser.add_argument(
        "--credentials-file",
        type=Path,
        help="Service-account JSON (defaults to the operator’s existing Earth Engine login)",
    )
    args = parser.parse_args()
    prepare_variants(
        args.footprint,
        args.cache,
        args.year,
        HabitatEarthEngineSettings(args.project, args.credentials_file),
    )


if __name__ == "__main__":
    main()

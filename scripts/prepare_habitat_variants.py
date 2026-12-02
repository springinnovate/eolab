"""Pre-cache three Habitat interpolation profiles over an existing year's EOLab tile footprint."""

import argparse
import json
from pathlib import Path
import re
from tempfile import TemporaryDirectory

import rasterio
from shapely.geometry import box
from shapely.ops import unary_union

from eolab_app.processing.habitat_earth_engine import (
    HabitatEarthEngineSettings,
    HabitatTileProgress,
    get_habitat_tiles,
    load_habitat_stack,
)


def prepare_variants(
    footprint: Path, cache: Path, year: int, settings: HabitatEarthEngineSettings
) -> None:
    """Prepare nearest, bilinear and bicubic stacks using the EOLab worker's downloader.

    Args:
        footprint: One exported year's digest directory containing completed geographic tiles.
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
        "footprint", type=Path, help="An existing year's EOLab cache namespace"
    )
    parser.add_argument("cache", type=Path, help="Destination Habitat cache root")
    parser.add_argument("--year", required=True, type=int)
    parser.add_argument("--project", required=True, help="Earth Engine project")
    parser.add_argument(
        "--credentials-file", required=True, type=Path, help="Service-account JSON"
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

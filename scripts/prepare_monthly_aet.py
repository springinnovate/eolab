"""Prepare monthly PT-JPL forcing from public MODIS, ERA5-Land and OpenET images.

Run this operator tool with Earth Engine credentials before scanning the output
GeoTIFF into the EOLab catalog. The Processing worker never contacts Earth Engine.
"""

import argparse
from calendar import monthrange
from datetime import date, timedelta
from math import ceil, floor
import os
from pathlib import Path
from tempfile import TemporaryDirectory

from affine import Affine
import ee
import numpy as np
import rasterio
from rasterio.crs import CRS
from rasterio.warp import transform as project_points
from rasterio.windows import from_bounds

from eolab_app.processing.monthly_aet_physics import INPUT_BANDS

MODIS = "MODIS/061/MOD13A3"
ERA5 = "ECMWF/ERA5_LAND/MONTHLY_AGGR"
OPTIMUM = "projects/openet/assets/ptjpl/ancillary/Topt_from_max_convolved"
MAX_FAPAR = "projects/openet/assets/ptjpl/ancillary/fAPARmax"
MODIS_CRS = CRS.from_proj4("+proj=sinu +lon_0=0 +R=6371007.181 +units=m +no_defs")
BAND_UNITS = ("1", "degC", "1", "MJ m-2 day-1", "degC", "1")


def monthly_image(start: date) -> tuple[ee.Image, dict[str, str], ee.Projection]:
    """Build the prepared forcing image on the observation month's MODIS projection.

    Args:
        start: First day of the requested calendar month.

    Returns:
        Six named physical-unit bands, upstream dataset identities, and the
        native vegetation grid used for the output GeoTIFF.

    Raises:
        ValueError: If either monthly observation is unavailable.
        ee.EEException: If Earth Engine cannot read the sources.
    """
    days = monthrange(start.year, start.month)[1]
    end = start + timedelta(days=days)
    observations = []
    for dataset in (MODIS, ERA5):
        collection = ee.ImageCollection(dataset).filterDate(
            start.isoformat(), end.isoformat()
        )
        if collection.size().getInfo() != 1:
            raise ValueError(f"Expected one {dataset} observation for {start:%Y-%m}.")
        observations.append(ee.Image(collection.first()))
    vi, weather = observations
    qa = vi.select("DetailedQA")
    land = qa.rightShift(11).bitwiseAnd(7).eq(1)
    good = vi.select("SummaryQA").eq(0).And(land).And(qa.bitwiseAnd(1 << 14).eq(0))
    ndvi = vi.select("NDVI").multiply(0.0001).updateMask(good)
    temperature = weather.select("temperature_2m").subtract(273.15)
    dewpoint = weather.select("dewpoint_temperature_2m").subtract(273.15)
    # The 0.6108 coefficient cancels in the ratio of saturation vapor pressures.
    relative_humidity = (
        dewpoint.multiply(17.27)
        .divide(dewpoint.add(237.3))
        .subtract(temperature.multiply(17.27).divide(temperature.add(237.3)))
        .exp()
        .clamp(0, 1)
    )
    radiation = (
        weather.select("surface_net_solar_radiation_sum")
        .add(weather.select("surface_net_thermal_radiation_sum"))
        .divide(1_000_000 * days)
    )
    bands = [ndvi] + [
        band.resample("bilinear")
        for band in (
            temperature,
            relative_humidity,
            radiation,
            ee.Image(OPTIMUM),
            ee.Image(MAX_FAPAR),
        )
    ]
    image = (
        ee.Image.cat(*bands)
        .rename(list(INPUT_BANDS))
        .toFloat()
        .unmask(-9999, sameFootprint=False)
    )
    sources = {
        "MODIS_IMAGE": f"{MODIS}/{vi.get('system:index').getInfo()}",
        "ERA5_IMAGE": f"{ERA5}/{weather.get('system:index').getInfo()}",
        "OPTIMUM_SOURCE": OPTIMUM,
        "MAX_FAPAR_SOURCE": MAX_FAPAR,
    }
    return image, sources, vi.select("NDVI").projection()


def write_forcing(
    output: Path, start: date, bounds: tuple[float, float, float, float]
) -> None:
    """Download native vegetation-grid tiles and publish one complete monthly GeoTIFF.

    Args:
        output: New local GeoTIFF to place under a catalog scan root.
        start: First day of the requested calendar month.
        bounds: West, south, east and north WGS84 degrees, without an antimeridian
            crossing. EOLab applies the user's exact polygon at calculation time.

    Raises:
        ValueError: If the bounds or month are invalid or the observations are absent.
        FileExistsError: If a file already exists at the destination.
        ee.EEException: If Earth Engine cannot supply a tile.
        OSError: If the raster cannot be written or published.
    """
    west, south, east, north = bounds
    if not (-180 <= west < east <= 180 and -90 <= south < north <= 90):
        raise ValueError("Use west, south, east, north bounds within WGS84 degrees.")
    if start.day != 1:
        raise ValueError("Use the first day of the month.")
    if output.exists():
        raise FileExistsError(output)
    image, sources, projection = monthly_image(start)
    grid = projection.getInfo()
    native = Affine(*grid["transform"])
    # Sinusoidal eastings are proportional to cos(latitude). A region spanning
    # the equator can be wider there than at any of its four corners.
    latitudes = [south, north]
    if south < 0 < north:
        latitudes.append(0)
    x, y = project_points(
        "EPSG:4326",
        MODIS_CRS,
        [lon for lon in (west, east) for _ in latitudes],
        latitudes * 2,
    )
    extent = from_bounds(min(x), min(y), max(x), max(y), native)
    left, top = floor(extent.col_off), floor(extent.row_off)
    width = ceil(extent.col_off + extent.width) - left
    height = ceil(extent.row_off + extent.height) - top
    transform = native * Affine.translation(left, top)
    output.parent.mkdir(parents=True, exist_ok=True)
    # Publish atomically without replacing an already admitted source.
    with TemporaryDirectory(dir=output.parent) as directory:
        stage = Path(directory) / "forcing.partial"
        with rasterio.open(
            stage,
            "w",
            driver="GTiff",
            dtype="float32",
            count=len(INPUT_BANDS),
            width=width,
            height=height,
            crs=MODIS_CRS,
            transform=transform,
            tiled=True,
            blockxsize=512,
            blockysize=512,
            interleave="band",
            compress="deflate",
            predictor=3,
            BIGTIFF="IF_SAFER",
            nodata=np.nan,
        ) as raster:
            raster.update_tags(AET_MONTH=start.strftime("%Y-%m"), **sources)
            for index, (name, unit) in enumerate(
                zip(INPUT_BANDS, BAND_UNITS, strict=True), 1
            ):
                raster.set_band_description(index, name)
                raster.set_band_unit(index, unit)
            for _, tile in raster.block_windows(1):
                affine = raster.window_transform(tile)
                pixels = ee.data.computePixels(
                    {
                        "expression": image,
                        "fileFormat": "NUMPY_NDARRAY",
                        "grid": {
                            "crsCode": grid["crs"],
                            "dimensions": {
                                "width": int(tile.width),
                                "height": int(tile.height),
                            },
                            "affineTransform": {
                                "scaleX": affine.a,
                                "shearX": affine.b,
                                "translateX": affine.c,
                                "shearY": affine.d,
                                "scaleY": affine.e,
                                "translateY": affine.f,
                            },
                        },
                    }
                )
                for index, name in enumerate(INPUT_BANDS, 1):
                    values = pixels[name].copy()
                    values[values == -9999] = np.nan
                    raster.write(values, index, window=tile)
        os.link(stage, output)


def main() -> None:
    """Prepare the month and geographic extent specified on the command line."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--project",
        required=True,
        help="Earth Engine project for the operator's credentials",
    )
    parser.add_argument("--month", required=True, help="Calendar month, YYYY-MM")
    parser.add_argument(
        "--bounds",
        nargs=4,
        type=float,
        metavar=("WEST", "SOUTH", "EAST", "NORTH"),
        required=True,
    )
    parser.add_argument(
        "--output", type=Path, required=True, help="New monthly input GeoTIFF"
    )
    args = parser.parse_args()
    try:
        start = date.fromisoformat(args.month + "-01")
    except ValueError:
        parser.error("Use a calendar month in YYYY-MM form.")
    ee.Initialize(project=args.project)
    write_forcing(args.output, start, tuple(args.bounds))


if __name__ == "__main__":
    main()

"""Estimate monthly terrestrial water loss with the PT-JPL vegetation constraints.

The vegetation relations follow Fisher et al. (2008), doi:10.1016/j.rse.2007.06.025,
and the OpenET PT-JPL implementation. This monthly adaptation uses mean weather,
zero monthly ground heat storage, and fixed latent heat and psychrometric constants.
"""

import numpy as np
from numpy.typing import NDArray

INPUT_BANDS = (
    "ndvi",
    "air_temperature_c",
    "relative_humidity",
    "net_radiation_mj_m2_day",
    "optimum_temperature_c",
    "maximum_fapar",
)
OUTPUT_LABELS = {
    "aet": "Actual evapotranspiration",
    "transpiration": "Plant transpiration",
    "soil_evaporation": "Soil evaporation",
    "interception": "Wet-canopy evaporation",
}


def monthly_water_depths(
    forcing: NDArray[np.float64], days: int, ndvi_change: float
) -> dict[str, NDArray[np.float64]]:
    """Estimate water returned to the atmosphere by each process in one month.

    Args:
        forcing: Six physical-unit bands in INPUT_BANDS order. Missing values are
            NaN. Net radiation is mean daily energy, and humidity is a fraction.
        days: Actual number of days in the calendar month being modeled.
        ndvi_change: Additive greenness sensitivity applied to observed NDVI,
            clipped to its physical range after checking the original inputs.

    Returns:
        Total and component water depths in mm. Every map uses the same valid
        terrestrial pixels. Negative net energy produces zero upward water loss.
    """
    ndvi, air_c, rh, radiation, optimum_c, max_fapar = forcing
    valid = (
        np.all(np.isfinite(forcing), axis=0)
        & (ndvi >= -1)
        & (ndvi <= 1)
        & (air_c >= -90)
        & (air_c <= 65)
        & (rh >= 0)
        & (rh <= 1)
        & (optimum_c > 0)
        & (optimum_c <= 65)
        & (max_fapar > 0)
        & (max_fapar <= 1)
    )
    # Evaluate only usable cells, including observed zero-radiation cells.
    ndvi = np.clip(ndvi[valid] + ndvi_change, -1, 1)
    air_c, rh, optimum_c = air_c[valid], rh[valid], optimum_c[valid]
    intercepted_light = np.clip(ndvi - 0.05, 0, 1)
    absorbed_light = np.clip(1.3632 * (0.45 * ndvi + 0.132) - 0.048, 0, 1)
    green = np.clip(
        np.divide(
            absorbed_light,
            intercepted_light,
            out=np.zeros_like(ndvi),
            where=intercepted_light > 0,
        ),
        0,
        1,
    )
    moisture = np.minimum(absorbed_light / max_fapar[valid], 1)
    temperature = np.exp(-np.square((air_c - optimum_c) / optimum_c))
    saturation_kpa = 0.6108 * np.exp(17.27 * air_c / (air_c + 237.3))
    slope = 4098 * saturation_kpa / np.square(air_c + 237.3)
    wet = rh**4
    soil_moisture = rh ** ((1 - rh) * saturation_kpa)
    # exp(-0.6 * LAI) with LAI = -log(1 - intercepted_light) / 0.5.
    soil_fraction = (1 - intercepted_light) ** (0.6 / 0.5)
    potential_mm = (
        1.26 * slope / (slope + 0.0662) * np.maximum(radiation[valid], 0) * days / 2.45
    )
    canopy_mm = potential_mm * (1 - soil_fraction)
    transpiration = canopy_mm * (1 - wet) * green * temperature * moisture
    soil = potential_mm * soil_fraction * (wet + (1 - wet) * soil_moisture)
    interception = canopy_mm * wet
    depths = {}
    for name, values in {
        "aet": transpiration + soil + interception,
        "transpiration": transpiration,
        "soil_evaporation": soil,
        "interception": interception,
    }.items():
        depth = np.full(valid.shape, np.nan)
        depth[valid] = values
        depths[name] = depth
    return depths

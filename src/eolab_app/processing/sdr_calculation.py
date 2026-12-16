"""Calculate InVEST SDR on EOLab's single-receiver D8 graph.

The InVEST user guide defines the LS and connectivity factors. For trapping
we follow the upstream implementation in natcap/invest's sediment_deposition.h.
Only incoming flux can settle at a cell. Its own unexported soil joins the
outgoing flux after trapping. All loads here are in tonnes per hectare per
year on a uniform grid, so the same area conversion applies at every cell.
"""

import math
from typing import TYPE_CHECKING

import numpy as np
from numba import njit
from numpy.typing import NDArray
from scipy.special import expit

from eolab_app.processing.d8 import build_d8_flow_graph
from eolab_app.processing.models import ProcessingError

if TYPE_CHECKING:
    from affine import Affine
    from eolab_app.processing.sdr import SdrInputs

type Grid = NDArray[np.float64]
type Indices = NDArray[np.integer]


@njit
def _fill_pits(elevation: Grid, order: Indices, downstream: Indices) -> None:
    """Raise pits in place to their D8 spill elevations before measuring slope.

    Args:
        elevation: Flat array of elevations in metres with NaN outside the area.
        order: Valid cells in downstream-first order, including outlets.
        downstream: Linear index of each cell's receiver, or itself at outlets.
    """
    for i in order:
        elevation[i] = max(elevation[i], elevation[downstream[i]])


@njit
def _gradient(window: Grid) -> float:
    """Estimate the elevation change per cell across a three-by-three window.

    Use the InVEST slope stencil. At a missing edge use the available half of
    the row, or the diagonal to the centre when the middle value is missing.

    Args:
        window: Elevations across the requested axis with NaN for missing cells.
    Returns:
        Weighted difference per grid step, or zero without usable neighbours.
    """
    change = 0.0
    steps = 0
    for row in range(3):
        left, middle, right = window[row]
        weight = 2 if row == 1 else 1
        if np.isfinite(left) and np.isfinite(right):
            change += weight * (right - left)
            steps += 2 * weight
        elif np.isfinite(left) or np.isfinite(right):
            if np.isfinite(middle):
                change += weight * (
                    right - middle if np.isfinite(right) else middle - left
                )
            else:
                center = window[1, 1]
                change += math.sqrt(2) * (
                    right - center if np.isfinite(right) else center - left
                )
            steps += weight
    return change / steps if steps else 0.0


@njit
def _slope(padded: Grid, cell_size: float) -> Grid:
    """Measure rise over run on the filled terrain, excluding the padding.

    Args:
        padded: DEM with a one-cell border of NaN.
        cell_size: Width and height of a DEM pixel in metres.
    Returns:
        Slope in m/m on the original grid, with missing elevations preserved.
    """
    slope = np.full((padded.shape[0] - 2, padded.shape[1] - 2), np.nan)
    for row, col in np.ndindex(slope.shape):
        if np.isfinite(padded[row + 1, col + 1]):
            window = padded[row : row + 3, col : col + 3]
            slope[row, col] = (
                math.hypot(_gradient(window), _gradient(window.T)) / cell_size
            )
    return slope


def slope_length_factor(
    slope: Grid, count: Grid, cell_size: float, l_max: float
) -> Grid:
    """Calculate the InVEST RUSLE length and steepness multiplier.

    Args:
        slope: Unclipped rise over run in m/m.
        count: Contributing cell count including the current cell.
        cell_size: Side of a square grid cell in metres.
        l_max: Upper bound on the length term before multiplying by steepness.
    Returns:
        Dimensionless LS values on the DEM grid.
    """
    angle = np.arctan(slope)
    sine = np.sin(angle)
    aspect = sine + np.cos(angle)
    steepness = np.where(slope < 0.09, 10.8 * sine + 0.03, 16.8 * sine - 0.5)
    beta = (sine / 0.0896) / (3 * sine**0.8 + 0.56)
    exponent = np.select(
        [slope <= 0.01, slope <= 0.035, slope <= 0.05, slope <= 0.09],
        [0.2, 0.3, 0.4, 0.5],
        default=beta / (1 + beta),
    )
    # InVEST estimates specific catchment area from the square root of
    # *strictly* upslope area. The cell itself counts only in connectivity.
    upstream = np.sqrt(count - 1) * cell_size
    length = (
        (upstream + cell_size**2) ** (exponent + 1) - upstream ** (exponent + 1)
    ) / (cell_size ** (exponent + 2) * (22.13 * aspect) ** exponent)
    return np.minimum(length, l_max) * steepness


@njit
def downslope_distance(
    order: Indices, downstream: Indices, stream: NDArray[np.bool_], cost: Grid
) -> Grid:
    """Accumulate weighted D8 distances back from the first stream or drain.

    Args:
        order: Linear indices from outlets to headwaters.
        downstream: Linear index of each cell's receiver.
        stream: Two-dimensional mask of stream and artificial drainage cells.
        cost: Inverse cover times inverse slope at each departing cell.
    Returns:
        Accumulated cost to the first channel, with NaN on disconnected paths.
    """
    distance = np.full(cost.shape, np.nan)
    for i in order:
        j = downstream[i]
        if stream.flat[i]:
            distance.flat[i] = 0
        elif i != j:
            # InVEST passes a weight raster to PyGeoprocessing D8. That
            # weight is the entire step cost, including on diagonal steps.
            distance.flat[i] = distance.flat[j] + cost.flat[i]
    return distance


@njit
def route_deposition(
    order: Indices,
    downstream: Indices,
    stream: NDArray[np.bool_],
    sdr: Grid,
    unexported: Grid,
) -> Grid:
    """Trap incoming sediment once at each cell and pass the remainder downstream.

    Args:
        order: Valid cells in downstream-first order.
        downstream: Linear index of the single D8 receiver for each cell.
        stream: True at stream and drain boundaries, independent of the SDR value.
        sdr: Delivery ratios, 1 at channels and NaN on disconnected paths.
        unexported: Local soil loss minus export, in tonnes per hectare per year.
    Returns:
        Deposition in the same units and shape as the local load. A channel
        receives the residual from its immediate banks and passes nothing on.
    """
    # Upstream cells accumulate their flux in the receiver's slot. Once all
    # tributaries have arrived, replace it with the final trapped amount.
    # A channel already holds its full deposit and needs no further work.
    deposition = np.zeros_like(unexported)
    deposition[np.isnan(sdr)] = np.nan
    for i in order[::-1]:
        if stream[i] or np.isnan(sdr[i]):
            continue
        j = downstream[i]
        # A local decrease in connectivity cannot produce negative trapping.
        fraction = 1.0 if sdr[i] == 1 else max(0.0, (sdr[j] - sdr[i]) / (1 - sdr[i]))
        incoming = deposition[i]
        deposition[i] = fraction * incoming
        deposition[j] += (incoming - deposition[i]) + unexported[i]
    return deposition


def sediment_maps(
    rasters: dict[str, Grid],
    transform: "Affine",
    inputs: "SdrInputs",
) -> dict[str, Grid]:
    """Estimate annual hillslope erosion and delivery on the common DEM grid.

    Args:
        rasters: Aligned physical values, masked to the requested polygons.
        transform: North-up DEM transform in metres.
        inputs: Calibrated curve, length cap and channel threshold.
    Returns:
        Annual sediment rates, delivery ratios and the channel mask. Rates
        that depend on delivery are missing where flow leaves the study area
        without reaching a channel.
    Raises:
        ProcessingError: For missing coverage, invalid factors, incomplete
            routing, absent channels or nonfinite computed rates.
    """
    valid = np.logical_and.reduce([np.isfinite(values) for values in rasters.values()])
    if not valid.any():
        raise ProcessingError(
            "no_overlap", "Choose polygons where all SDR rasters have data.", 422
        )
    for role, label in (
        ("erosivity", "Rainfall erosivity"),
        ("erodibility", "Soil erodibility"),
    ):
        if np.any(valid & (rasters[role] < 0)):
            raise ProcessingError(
                "invalid_factor", f"{label} must be zero or greater.", 422
            )
    for role, label in (("usle_c", "Cover"), ("usle_p", "Support practice")):
        if role in rasters and np.any(
            valid & ((rasters[role] < 0) | (rasters[role] > 1))
        ):
            raise ProcessingError(
                "invalid_factor", f"{label} factors must be between 0 and 1.", 422
            )
    if "drainage" in rasters and np.any(valid & ~np.isin(rasters["drainage"], [0, 1])):
        raise ProcessingError(
            "invalid_drainage", "Use 1 for drains and 0 elsewhere.", 422
        )

    cell_size = transform.a
    elevation = np.where(valid, rasters["dem"], np.nan)
    # PyFlwDir requires at least two raster positions. A lone cell can
    # only be a channel or an unconnected outlet.
    if elevation.size == 1:
        elevation = np.pad(elevation, ((0, 0), (0, 1)), constant_values=np.nan)
    flow = build_d8_flow_graph(elevation, transform, latlon=False)
    order = flow.idxs_seq
    downstream = flow.idxs_ds
    if order.size != np.count_nonzero(valid):
        raise ProcessingError(
            "invalid_flow_graph", "D8 routing missed valid elevation cells.", 422
        )

    _fill_pits(elevation.ravel(), order, downstream)
    slope = _slope(np.pad(elevation, 1, constant_values=np.nan), cell_size)
    count = flow.accuflux(np.where(np.isfinite(elevation), 1.0, np.nan))
    if valid.size == 1:
        count = count[:, :1]
        slope = slope[:, :1]
    stream = count >= inputs.threshold_flow_accumulation
    if "drainage" in rasters:
        stream |= valid & (rasters["drainage"] == 1)
    if not stream.any():
        raise ProcessingError(
            "no_stream",
            "No streams formed. Lower the stream threshold, add drainage or include more of the watershed.",
            422,
        )

    cover = rasters["usle_c"]
    ls = slope_length_factor(slope, count, cell_size, inputs.l_max)
    rkls = rasters["erosivity"] * rasters["erodibility"] * ls
    rkls[stream] = 0
    usle = rkls * cover * rasters.get("usle_p", 1.0)

    # Clamp only the connectivity terms. Actual zero cover still prevents erosion.
    weight = np.maximum(cover, 0.001)
    gradient = np.clip(slope, 0.005, 1.0)
    distance = downslope_distance(order, downstream, stream, 1.0 / (weight * gradient))
    ratio = np.full(valid.shape, np.nan)
    ratio[stream] = 1.0
    connected = distance > 0
    if connected.any():
        up = (flow.accuflux(weight) / count) * (flow.accuflux(gradient) / count)
        up *= cell_size * np.sqrt(count)
        ic = np.log10(up[connected] / distance[connected])
        ratio[connected] = inputs.sdr_max * expit(
            (ic - inputs.ic_0_param) / inputs.k_param
        )

    exported = usle * ratio
    deposited = route_deposition(
        order, downstream, stream.ravel(), ratio.ravel(), (usle - exported).ravel()
    ).reshape(valid.shape)
    avoided = rkls - usle
    maps = {
        "sed_export": exported,
        "sed_deposition": deposited,
        "usle": usle,
        "rkls": rkls,
        "avoided_erosion": avoided,
        "avoided_export": avoided * ratio + deposited,
        "sdr": ratio,
        "stream": np.where(valid, stream, np.nan),
    }
    for name, values in maps.items():
        expected = (
            valid
            if name in {"stream", "usle", "rkls", "avoided_erosion"}
            else connected | stream
        )
        if np.any(expected & ~np.isfinite(values)):
            raise ProcessingError(
                "invalid_result",
                "The SDR calculation exceeded the numeric range. Check the input units and factors.",
                422,
            )
    return maps

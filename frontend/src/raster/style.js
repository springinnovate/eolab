/**
 * Domain model and calculations for continuous raster appearance.
 *
 * This module validates the canonical three-stop style, derives thresholds
 * from statistics, applies palettes, and builds legend/color values. WMS
 * serialization, control elements, and layer updates are intentionally separate.
 */
import { DEFAULT_RASTER_PERCENTILES, estimateRasterHistogramPercentile } from "./statistics.js";

/**
 * Numeric thresholds and colors for the dynamic raster color map.
 *
 * @typedef {Object} RasterStyle
 * @property {number} minimum Lowest color-map quantity.
 * @property {number} midpoint Middle color-map quantity.
 * @property {number} maximum Highest color-map quantity.
 * @property {string} minimumColor Six-digit hex color for the minimum.
 * @property {string} midpointColor Six-digit hex color for the midpoint.
 * @property {string} maximumColor Six-digit hex color for the maximum.
 * @property {number} [minimumOpacity=1] Minimum-stop opacity, zero through one.
 * @property {number} [midpointOpacity=1] Midpoint-stop opacity, zero through one.
 * @property {number} [maximumOpacity=1] Maximum-stop opacity, zero through one.
 * @property {{value:number,color:string,opacity:number}} [valueOverride] Color
 * and opacity for one exact finite sample, taking precedence over ranges.
 * @property {ReadonlyArray<RasterColorRange>} [rangeOverrides] Inclusive ranges
 * in priority order. Samples outside all overrides use the gradient.
 */

/**
 * An inclusive range with its own pixel color and opacity.
 * @typedef {Object} RasterColorRange
 * @property {number|null} minimum Lowest matching sample, or null for no lower bound.
 * @property {number|null} maximum Highest matching sample, or null for no upper bound.
 * @property {string} color Six-digit hex color for matching samples.
 * @property {number} opacity Fraction from transparent (0) to opaque (1).
 */

/** Maximum range rows in one WMS appearance, in addition to the optional exact value. */
export const MAX_RASTER_COLOR_RANGES = 16;

/** Default three-stop raster style shown before statistics are available. */
export const DEFAULT_RASTER_STYLE = Object.freeze({
    minimum: 0,
    midpoint: 50,
    maximum: 100,
    minimumColor: "#2b83ba",
    midpointColor: "#ffffbf",
    maximumColor: "#d7191c",
    minimumOpacity: 1,
    midpointOpacity: 1,
    maximumOpacity: 1
});

/** Named palette applied to newly created and explicitly reset raster styles. */
export const DEFAULT_RASTER_PALETTE_NAME = "blue-yellow-red";

/** Named color palettes available from the raster appearance controls. */
export const RASTER_COLOR_PALETTES = Object.freeze({
    "yellow-red": Object.freeze({
        label: "Yellow–red",
        minimumColor: "#ffffcc",
        midpointColor: "#fd8d3c",
        maximumColor: "#800026"
    }),
    "blue-yellow-red": Object.freeze({
        label: "Blue–yellow–red",
        minimumColor: "#2b83ba",
        midpointColor: "#ffffbf",
        maximumColor: "#d7191c"
    }),
    viridis: Object.freeze({
        label: "Viridis",
        minimumColor: "#440154",
        midpointColor: "#21918c",
        maximumColor: "#fde725"
    }),
    magma: Object.freeze({
        label: "Magma",
        minimumColor: "#000004",
        midpointColor: "#b73779",
        maximumColor: "#fcfdbf"
    }),
    grayscale: Object.freeze({
        label: "Grayscale",
        minimumColor: "#000000",
        midpointColor: "#808080",
        maximumColor: "#ffffff"
    }),
    terrain: Object.freeze({
        label: "Terrain",
        minimumColor: "#1a9850",
        midpointColor: "#fee08b",
        maximumColor: "#8c510a"
    }),
    "dry-wet": Object.freeze({
        label: "Dry–wet",
        minimumColor: "#914612",
        midpointColor: "#f7f2df",
        maximumColor: "#006d71"
    }),
    blues: Object.freeze({
        label: "Blues",
        minimumColor: "#dceff9",
        midpointColor: "#50a6d4",
        maximumColor: "#073a78"
    }),
    greens: Object.freeze({
        label: "Greens",
        minimumColor: "#eef5c6",
        midpointColor: "#77ba64",
        maximumColor: "#00553f"
    }),
    plum: Object.freeze({
        label: "Plum",
        minimumColor: "#f3eaf7",
        midpointColor: "#b17ac3",
        maximumColor: "#501762"
    }),
    "rust-indigo": Object.freeze({
        label: "Rust–indigo",
        minimumColor: "#b74315",
        midpointColor: "#f5f3ee",
        maximumColor: "#504198"
    })
});

/** Exact color syntax accepted by the GeoServer dynamic style contract. */
const RASTER_COLOR_PATTERN = /^#[0-9a-f]{6}$/i;

/**
 * Build a style-validation error with the affected control group.
 *
 * @param {string} message User-facing validation message.
 * @param {string} fieldGroup Style control group that failed validation.
 * @return {Error & {fieldGroup: string}} Annotated validation error.
 */
function rasterStyleContractError(message, fieldGroup) {
    return Object.assign(new Error(message), { fieldGroup });
}

/**
 * Identify the range and input fields for a browser validation message.
 * @param {string} message Correction the user can make in the range editor.
 * @param {number} index Zero-based range position.
 * @param {string[]} fields Inputs that need correction.
 * @return {Error & {fieldGroup:string,rangeIndex:number,rangeFields:string[]}} Localized error.
 */
function rasterRangeError(message, index, fields) {
    return Object.assign(rasterStyleContractError(`Range ${index + 1} — ${message}`, "ranges"),
        {rangeIndex: index, rangeFields: fields});
}

/**
 * Validate the canonical numeric and color fields of a raster style.
 *
 * @param {RasterStyle} style Candidate numeric thresholds and colors.
 * @return {RasterStyle} The validated style.
 * @throws {Error} If any gradient stop, override bounds, color or opacity is invalid.
 */
export function validateRasterStyle(style) {
    const thresholds = [style.minimum, style.midpoint, style.maximum];
    if (!thresholds.every(Number.isFinite)) {
        throw rasterStyleContractError(
            "Enter a number for each color stop.",
            "thresholds"
        );
    }
    if (style.minimum > style.midpoint || style.midpoint > style.maximum) {
        throw rasterStyleContractError(
            "Midpoint must be between the minimum and maximum.",
            "thresholds"
        );
    }
    const colors = [
        style.minimumColor,
        style.midpointColor,
        style.maximumColor
    ];
    if (!colors.every((color) => RASTER_COLOR_PATTERN.test(color))) {
        throw rasterStyleContractError(
            "Raster colors must use six-digit hex values.",
            "colors"
        );
    }
    const opacities = ["minimum", "midpoint", "maximum"].map(
        (stop) => style[`${stop}Opacity`] === undefined ? 1 : style[`${stop}Opacity`]
    );
    if (!opacities.every((value) => Number.isFinite(value) && value >= 0 && value <= 1)) {
        throw rasterStyleContractError(
            "Color opacity must be a number from 0 to 100 percent.",
            "opacities"
        );
    }
    if (Object.hasOwn(style, "valueOverride")) {
        const override = style.valueOverride;
        if (!Number.isFinite(override?.value)) {
            throw rasterStyleContractError("Enter a pixel value.", "overrideValue");
        }
        if (typeof override.color !== "string" || !RASTER_COLOR_PATTERN.test(override.color)) {
            throw rasterStyleContractError("Choose a six-digit hex color for the pixel value.", "overrideColor");
        }
        if (!Number.isFinite(override.opacity) || override.opacity < 0 || override.opacity > 1) {
            throw rasterStyleContractError("Enter a pixel opacity from 0 to 100 percent.", "overrideOpacity");
        }
    }
    if (Object.hasOwn(style, "rangeOverrides")) {
        if (!Array.isArray(style.rangeOverrides) || style.rangeOverrides.length < 1 ||
            style.rangeOverrides.length > MAX_RASTER_COLOR_RANGES) {
            throw rasterStyleContractError(`Choose 1 to ${MAX_RASTER_COLOR_RANGES} ranges.`, "ranges");
        }
        for (const [index, range] of style.rangeOverrides.entries()) {
            if (!range || (range.minimum === null && range.maximum === null)) {
                throw rasterRangeError("enter a lower or upper bound.", index, ["minimum", "maximum"]);
            }
            for (const field of ["minimum", "maximum"]) {
                if (range[field] !== null && !Number.isFinite(range[field])) {
                    throw rasterRangeError("enter a number or leave the bound blank.", index, [field]);
                }
            }
            if (range.minimum !== null && range.maximum !== null && range.minimum > range.maximum) {
                throw rasterRangeError("the lower bound must be at or below the upper bound.", index, ["minimum", "maximum"]);
            }
            if (typeof range.color !== "string" || !RASTER_COLOR_PATTERN.test(range.color)) {
                throw rasterRangeError("choose a six-digit hex color.", index, ["color"]);
            }
            if (!Number.isFinite(range.opacity) || range.opacity < 0 || range.opacity > 1) {
                throw rasterRangeError("enter an opacity from 0 to 100 percent.", index, ["opacity"]);
            }
        }
    }
    return style;
}

/**
 * Set the style to the selected histogram values, including coincident stops.
 *
 * @param {RasterStyle} style Current colors and thresholds.
 * @param {Object} statistics Validated raster statistics.
 * @param {RasterPercentileRanks} [percentiles=DEFAULT_RASTER_PERCENTILES] Ranks to match, normally 5, 50 and 95.
 * @return {RasterStyle} Style with bounded histogram-derived thresholds.
 * @throws {Error} If percentiles are nonfinite, unordered, or out of range.
 */
export function deriveRasterStyleFromStatistics(
    style,
    statistics,
    percentiles = DEFAULT_RASTER_PERCENTILES
) {
    const { lower, middle, upper } = percentiles;
    if (!(
        Number.isFinite(lower) &&
        Number.isFinite(middle) &&
        Number.isFinite(upper) &&
        0 <= lower &&
        lower < middle &&
        middle < upper &&
        upper <= 100
    )) {
        throw rasterStyleContractError(
            "Lower, middle, and upper percentiles must be in increasing order.",
            "percentiles"
        );
    }

    return {
        ...style,
        minimum: estimateRasterHistogramPercentile(statistics, lower),
        midpoint: estimateRasterHistogramPercentile(statistics, middle),
        maximum: estimateRasterHistogramPercentile(statistics, upper)
    };
}

/**
 * Return an initial style only when the user has not edited the appearance.
 *
 * @param {RasterStyle} style Current colors and thresholds.
 * @param {Object} statistics Validated whole-raster statistics.
 * @param {boolean} styleWasEdited Whether the user changed the appearance.
 * @return {RasterStyle|null} Histogram-derived style, or null after an edit.
 * @throws {Error} If the statistics cannot form a strict raster style.
 */
export function deriveInitialRasterStyleFromStatistics(
    style,
    statistics,
    styleWasEdited
) {
    if (styleWasEdited) {
        return null;
    }
    return deriveRasterStyleFromStatistics(style, statistics);
}

/**
 * Apply one named color palette without changing numeric thresholds.
 *
 * @param {RasterStyle} style Current raster style.
 * @param {string} paletteName Name from RASTER_COLOR_PALETTES.
 * @return {RasterStyle} New style with the selected colors.
 * @throws {Error} If paletteName is not part of the application contract.
 */
export function applyRasterColorPalette(style, paletteName) {
    const palette = Object.hasOwn(RASTER_COLOR_PALETTES, paletteName)
        ? RASTER_COLOR_PALETTES[paletteName]
        : undefined;
    if (palette === undefined) {
        throw new Error(`Unknown raster palette: ${paletteName}`);
    }
    return {
        ...style,
        minimumColor: palette.minimumColor,
        midpointColor: palette.midpointColor,
        maximumColor: palette.maximumColor
    };
}

/** @typedef {{lower:number,middle:number,upper:number}} RasterPercentileRanks Ordered histogram ranks from 0 to 100. */
/** @typedef {"minimum"|"midpoint"|"maximum"} RasterColorStop Named gradient stop in a raster style. */

const ordinalRules = new Intl.PluralRules("en", {type: "ordinal"});
const labelList = new Intl.ListFormat("en");

/**
 * Label a shared numeric stop with the ranks that produced it, or its manual stop names.
 * @param {number} value Shared threshold.
 * @param {Array<"lower"|"middle"|"upper">} names Coincident stops in ascending order.
 * @param {RasterPercentileRanks|null} ranks Applied percentile ranks, when known.
 * @return {string} One numeric label naming all coincident stops.
 */
function tiedValueLabel(value, names, ranks) {
    const manualNames = {lower: "minimum", middle: "midpoint", upper: "maximum"};
    const suffixes = {one: "st", two: "nd", few: "rd", other: "th"};
    const labels = names.map(name => ranks
        ? ranks[name] + suffixes[ordinalRules.select(ranks[name])] : manualNames[name]);
    return `${value} (${labelList.format(labels)}${ranks ? " percentiles" : ""})`;
}

/**
 * Return the fractional position within two distinct finite stops, even if their width overflows.
 * @param {number} value Sample between the endpoints, inclusive.
 * @param {number} low Lower endpoint.
 * @param {number} high Upper endpoint.
 * @return {number} Position from zero through one.
 */
function rampFraction(value, low, high) {
    const width = high - low;
    return Number.isFinite(width) ? (value - low) / width : (value / 2 - low / 2) / (high / 2 - low / 2);
}

/**
 * Build the visible and accessible legend from a validated raster style.
 *
 * @param {RasterStyle} style Committed raster style.
 * @param {RasterPercentileRanks|null} [ranks=null] Ranks used to set this style, when known.
 * @return {{midpointPosition:number,gradient:string,description:string,
 * valueLabels?:Array<string|null>,
 * overrides?:Array<{label:string,color:string,opacity:number}>}}
 * Gradient and text alternative, with swatches in matching priority order.
 */
export function buildRasterLegend(style, ranks = null) {
    const {minimum, midpoint, maximum} = style;
    const flat = minimum === maximum;
    // The center swatch represents exactly one sample, so its winning override is known.
    const centerOverride = flat && (style.valueOverride?.value === midpoint ? style.valueOverride
        : style.rangeOverrides?.find(range => (range.minimum === null || range.minimum <= midpoint) &&
            (range.maximum === null || midpoint <= range.maximum)));
    const legendStyle = centerOverride
        ? {...style, midpointColor: centerOverride.color, midpointOpacity: centerOverride.opacity} : style;
    const midpointPosition = flat ? 50 : rampFraction(midpoint, minimum, maximum) * 100;
    const stops = ["minimum", "midpoint", "maximum"];
    let valueLabels;
    if (flat) {
        valueLabels = [`Below ${minimum}`, tiedValueLabel(midpoint, ["lower", "middle", "upper"], ranks), `Above ${maximum}`];
    } else if (minimum === midpoint) {
        valueLabels = [tiedValueLabel(minimum, ["lower", "middle"], ranks), null, String(maximum)];
    } else if (midpoint === maximum) {
        valueLabels = [String(minimum), null, tiedValueLabel(maximum, ["middle", "upper"], ranks)];
    }
    const visibleStops = valueLabels && !flat ? ["minimum", "maximum"] : stops;
    const transparent = visibleStops.some(stop => (legendStyle[stop + "Opacity"] ?? 1) !== 1);
    let colors;
    if (flat) {
        const bands = ["0% 33.333%", "33.333% 66.667%", "66.667% 100%"];
        colors = stops.map((stop, index) => {
            const alpha = Math.round((legendStyle[stop + "Opacity"] ?? 1) * 255).toString(16).padStart(2, "0");
            return `${legendStyle[stop + "Color"]}${alpha} ${bands[index]}`;
        });
    } else if (transparent) {
        // Sample RGB and alpha independently, as GeoServer does.
        const positions = [...new Set([...Array.from({length: 33}, (_, i) => i / 32), midpointPosition / 100])];
        colors = positions.sort((a, b) => a - b).map(position => {
            const value = (1 - position) * minimum + position * maximum;
            const alpha = Math.round(getRasterStyleOpacity(style, value) * 255).toString(16).padStart(2, "0");
            return `${getRasterStyleColor(style, value)}${alpha} ${position * 100}%`;
        });
    } else {
        const positions = {minimum: 0, midpoint: midpointPosition, maximum: 100};
        colors = visibleStops.map(stop => `${style[stop + "Color"]} ${positions[stop]}%`);
    }
    const overrides = [];
    if (style.valueOverride) {
        const {value, color, opacity} = style.valueOverride;
        overrides.push({label: `Value ${value}`, color, opacity});
    }
    for (const {minimum, maximum, color, opacity} of style.rangeOverrides ?? []) {
        let label = `${minimum} ≤ value ≤ ${maximum}`;
        if (minimum === null) label = `Value ≤ ${maximum}`;
        else if (maximum === null) label = `Value ≥ ${minimum}`;
        else if (minimum === maximum) label = `Value ${minimum}`;
        overrides.push({label, color, opacity});
    }
    for (const entry of overrides) {
        entry.label += entry.opacity === 0 ? " · Transparent" :
            ` · ${Number((entry.opacity * 100).toPrecision(12))}% opacity`;
    }
    return {
        midpointPosition,
        ...(overrides.length ? { overrides } : {}),
        ...(valueLabels ? {valueLabels} : {}),
        gradient: `linear-gradient(90deg, ${colors.join(", ")})`,
        description: "Color ramp: " + labelList.format(visibleStops.map(stop =>
            `${valueLabels?.[stops.indexOf(stop)] ?? style[stop]} at ${legendStyle[stop + "Color"]}`)) + "." +
            (transparent ? ` Color opacity (${visibleStops.join(", ")}): ` +
                visibleStops.map(
                    (stop) => `${Math.round((legendStyle[`${stop}Opacity`] ?? 1) * 100)}%`
                ).join(", ") + "." : "") +
            overrides.map(entry => ` ${entry.label} (${entry.color}).`).join("")
    };
}

/**
 * Interpolate a six-digit RGB color between two ramp stops.
 *
 * @param {string} startColor Lower six-digit hex color.
 * @param {string} endColor Upper six-digit hex color.
 * @param {number} position Interpolation fraction from zero through one.
 * @return {string} Interpolated six-digit hex color.
 */
function interpolateRasterColor(startColor, endColor, position) {
    const start = Number.parseInt(startColor.slice(1), 16);
    const end = Number.parseInt(endColor.slice(1), 16);
    const channels = [16, 8, 0].map((shift) => Math.round(
        ((start >> shift) & 0xff) * (1 - position) +
        ((end >> shift) & 0xff) * position
    ));
    return `#${channels.map((channel) =>
        channel.toString(16).padStart(2, "0")
    ).join("")}`;
}

/**
 * Locate a sample between the color stops that actually define its gradient.
 * At a three-way tie, samples below, equal to and above it select one stop each.
 * @param {RasterStyle} style Committed thresholds.
 * @param {number} value Finite sample to color.
 * @return {{start:RasterColorStop,end:RasterColorStop,fraction:number}} Stop names and the fraction between them.
 */
function rasterColorSegment(style, value) {
    const {minimum, midpoint, maximum} = style;
    if (minimum === maximum && value === midpoint) return {start: "midpoint", end: "midpoint", fraction: 0};
    if (value <= minimum) return {start: "minimum", end: "minimum", fraction: 0};
    if (value >= maximum) return {start: "maximum", end: "maximum", fraction: 0};
    let start = "minimum";
    let end = "maximum";
    if (minimum < midpoint && midpoint < maximum) {
        if (value <= midpoint) end = "midpoint";
        else start = "midpoint";
    }
    const low = style[start];
    const high = style[end];
    return {start, end, fraction: rampFraction(value, low, high)};
}

/**
 * Return the gradient color for a sample, clamped to the two endpoint colors.
 * @param {RasterStyle} style Committed numeric thresholds and colors.
 * @param {number} value Raster value to color.
 * @return {string} Six-digit RGB color before any explicit value or range override.
 */
export function getRasterStyleColor(style, value) {
    const {start, end, fraction} = rasterColorSegment(style, value);
    const first = style[start + "Color"];
    return start === end ? first : interpolateRasterColor(first, style[end + "Color"], fraction);
}

/**
 * Interpolate stop opacity independently of RGB and whole-layer opacity.
 * @param {RasterStyle} style Committed gradient. Omitted stop opacities default to one.
 * @param {number} value Finite raster sample.
 * @return {number} Gradient opacity from zero through one, before explicit overrides.
 */
export function getRasterStyleOpacity(style, value) {
    const {start, end, fraction} = rasterColorSegment(style, value);
    const first = style[start + "Opacity"] ?? 1;
    return first + ((style[end + "Opacity"] ?? 1) - first) * fraction;
}

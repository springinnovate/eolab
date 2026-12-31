/**
 * Domain model and calculations for continuous raster appearance.
 *
 * This module validates ordered color stops, derives thresholds
 * from statistics, applies palettes, and builds legend/color values. WMS
 * serialization, control elements, and layer updates are intentionally separate.
 */
import { DEFAULT_RASTER_PERCENTILES, estimateRasterHistogramPercentile } from "./statistics.js";

/**
 * An editable position on a continuous color gradient.
 * @typedef {Object} RasterStop
 * @property {number} value Raster value in the band's units.
 * @property {string} color Six-digit RGB hex color.
 * @property {number} opacity Fraction from transparent (0) to opaque (1).
 */

/**
 * Numeric thresholds and colors for the dynamic raster color map.
 * A three-stop style uses the named midpoint for histogram matching and
 * the GeoServer palette. Other sizes store only the stops between the ends.
 *
 * @typedef {Object} RasterStyle
 * @property {number} minimum Lowest color-map quantity.
 * @property {number} [midpoint] Middle value for a three-stop gradient.
 * @property {ReadonlyArray<RasterStop>} [interiorStops] Empty for two stops,
 * otherwise two or more strictly ordered stops between the endpoints.
 * @property {number} maximum Highest color-map quantity.
 * @property {string} minimumColor Six-digit hex color for the minimum.
 * @property {string} [midpointColor] Six-digit hex color for the midpoint.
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

/** Maximum UTF-8 bytes per structured continuous style for a saved layer or map request. */
export const MAX_CONTINUOUS_RASTER_STYLE_BYTES = 65_536;

/** Maximum range rows in one WMS appearance, in addition to the optional exact value. */
export const MAX_RASTER_COLOR_RANGES = 16;

/** Three-stop template for the editor and for applying a source's starting palette. */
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

/** Palette matching the template before a raster is selected. */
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
export const RASTER_COLOR_PATTERN = /^#[0-9a-f]{6}$/i;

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
 * Read a named color stop, using full opacity when the layer omits alpha.
 * @param {RasterStyle} style Continuous layer style.
 * @param {RasterColorStop} name Name of a stop in this gradient.
 * @return {RasterStop} Independent value, color and opacity.
 */
function namedRasterStop(style, name) {
    const opacity = style[name + "Opacity"];
    return {value: style[name], color: style[name + "Color"], opacity: opacity === undefined ? 1 : opacity};
}

/**
 * Copy all color stops in gradient order for editing or serialization.
 * The three percentile stops keep their identities even when their values coincide.
 * @param {RasterStyle} style Continuous raster style.
 * @return {RasterStop[]} Independent stops, including the two endpoints.
 */
export function getRasterStops(style) {
    const interior = style.interiorStops?.map(stop => ({...stop})) ?? [namedRasterStop(style, "midpoint")];
    return [namedRasterStop(style, "minimum"), ...interior, namedRasterStop(style, "maximum")];
}

/**
 * Replace the gradient while retaining exact-value and range rules.
 * The editor may pass an unfinished numeric value for normal style validation.
 * @param {Pick<RasterStyle,"valueOverride"|"rangeOverrides">} style Source of the color rules.
 * @param {ReadonlyArray<RasterStop>} stops Two or more stops in display order.
 * @return {RasterStyle} Independent candidate gradient with the same color rules.
 * @throws {Error} If fewer than two stops are supplied.
 */
export function withRasterStops(style, stops) {
    if (stops.length < 2) throw rasterStyleContractError("Keep at least two color stops.", "thresholds");
    const first = stops[0];
    const last = stops.at(-1);
    return {
        minimum: first.value, minimumColor: first.color, minimumOpacity: first.opacity,
        maximum: last.value, maximumColor: last.color, maximumOpacity: last.opacity,
        ...(stops.length === 3 ? {
            midpoint: stops[1].value, midpointColor: stops[1].color, midpointOpacity: stops[1].opacity,
        } : {interiorStops: stops.slice(1, -1).map(({value, color, opacity}) => ({value, color, opacity}))}),
        ...(style.valueOverride && {valueOverride: style.valueOverride}),
        ...(style.rangeOverrides && {rangeOverrides: style.rangeOverrides}),
    };
}

/**
 * Validate all gradient stops and color rules before applying a raster style.
 * @param {RasterStyle} style Candidate numeric thresholds and colors.
 * @return {RasterStyle} The validated style.
 * @throws {Error} If any gradient stop, override bounds, color or opacity is invalid.
 */
export function validateRasterStyle(style) {
    const variable = Object.hasOwn(style, "interiorStops");
    if (variable && (!Array.isArray(style.interiorStops) || style.interiorStops.length === 1 ||
        ["midpoint", "midpointColor", "midpointOpacity"].some(key => Object.hasOwn(style, key)))) {
        throw rasterStyleContractError("The color stop list is invalid.", "thresholds");
    }
    const stops = getRasterStops(style);
    if (!stops.every(stop => Number.isFinite(stop.value))) {
        throw rasterStyleContractError("Enter a number for each color stop.", "thresholds");
    }
    if (variable ? stops.some((stop, i) => i > 0 && stops[i - 1].value >= stop.value)
        : style.minimum > style.midpoint || style.midpoint > style.maximum) {
        throw rasterStyleContractError(variable ? "Enter distinct color stop values in increasing order." :
            "Midpoint must be between the minimum and maximum.", "thresholds");
    }
    if (!stops.every(stop => typeof stop.color === "string" && RASTER_COLOR_PATTERN.test(stop.color))) {
        throw rasterStyleContractError("Raster colors must use six-digit hex values.", "colors");
    }
    if (!stops.every(({opacity}) => Number.isFinite(opacity) && opacity >= 0 && opacity <= 1)) {
        throw rasterStyleContractError("Color opacity must be a number from 0 to 100 percent.", "opacities");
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
 * Stretch the gradient to the selected histogram values.
 * Three named stops can coincide. With more stops, distribute them in list
 * order on each side of the middle value. Two stops use the outer values.
 *
 * @param {RasterStyle} style Current colors and thresholds.
 * @param {Object} statistics Validated raster statistics.
 * @param {RasterPercentileRanks} [percentiles=DEFAULT_RASTER_PERCENTILES] Ranks to match, normally 5, 50 and 95.
 * @return {RasterStyle} Style with bounded histogram-derived thresholds.
 * @throws {Error} If ranks are invalid or the sample cannot separate the custom stops.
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

    const minimum = estimateRasterHistogramPercentile(statistics, lower);
    const midpoint = estimateRasterHistogramPercentile(statistics, middle);
    const maximum = estimateRasterHistogramPercentile(statistics, upper);
    if (!style.interiorStops) return {...style, minimum, midpoint, maximum};

    const stops = getRasterStops(style);
    for (const [i, stop] of stops.entries()) {
        const part = 2 * i / (stops.length - 1);
        stop.value = part <= 1 ? (1 - part) * minimum + part * midpoint
            : (2 - part) * midpoint + (part - 1) * maximum;
        if (i > 0 && stop.value <= stops[i - 1].value) {
            throw rasterStyleContractError(
                "These values would merge color stops. Choose different percentiles or reset the style.",
                "percentiles"
            );
        }
    }
    return withRasterStops(style, stops);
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
 * Spread a named palette across the list without changing stop positions or opacity.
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
    if (style.interiorStops) {
        const stops = getRasterStops(style);
        const ramp = {...DEFAULT_RASTER_STYLE, ...palette};
        stops.forEach((stop, i) => {
            stop.color = getRasterStyleColor(ramp, 100 * i / (stops.length - 1));
        });
        return withRasterStops(style, stops);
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
const opacityPercentFormat = new Intl.NumberFormat("en-US", {
    style: "percent", useGrouping: false, maximumSignificantDigits: 17,
});

/**
 * Show the full saved opacity as a decimal percentage in style controls and legends.
 * @param {number} opacity Fraction from zero through one.
 * @return {string} Decimal percentage without the percent sign.
 */
export function formatOpacityPercent(opacity) {
    return opacityPercentFormat.format(opacity).slice(0, -1);
}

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
export function rampFraction(value, low, high) {
    const width = high - low;
    return Number.isFinite(width) ? (value - low) / width : (value / 2 - low / 2) / (high / 2 - low / 2);
}

/**
 * Build the visible and accessible legend from a validated raster style.
 *
 * @param {RasterStyle} style Committed raster style.
 * @param {RasterPercentileRanks|null} [ranks=null] Ranks used to set this style, when known.
 * @param {{low:number,high:number}} [ruler] Optional outer bounds for the editor gradient only.
 * @return {{midpointPosition:number,gradient:string,description:string,
 * valueLabels?:Array<string|null>,
 * overrides?:Array<{label:string,color:string,opacity:number}>}}
 * Gradient and text alternative, with swatches in matching priority order.
 * Custom stop lists show endpoint labels and describe all stops in the text.
 */
export function buildRasterLegend(style, ranks = null, ruler) {
    const {minimum, midpoint, maximum} = style;
    const flat = minimum === maximum;
    // The center swatch represents exactly one sample, so its winning override is known.
    const centerOverride = flat && (style.valueOverride?.value === midpoint ? style.valueOverride
        : style.rangeOverrides?.find(range => (range.minimum === null || range.minimum <= midpoint) &&
            (range.maximum === null || midpoint <= range.maximum)));
    const legendStyle = centerOverride
        ? {...style, midpointColor: centerOverride.color, midpointOpacity: centerOverride.opacity} : style;
    const midpointPosition = flat || style.interiorStops ? 50 : rampFraction(midpoint, minimum, maximum) * 100;
    const stops = getRasterStops(legendStyle);
    let valueLabels;
    if (style.interiorStops) {
        valueLabels = [String(minimum), null, String(maximum)];
    } else if (flat) {
        valueLabels = [`Below ${minimum}`, tiedValueLabel(midpoint, ["lower", "middle", "upper"], ranks), `Above ${maximum}`];
    } else if (minimum === midpoint) {
        valueLabels = [tiedValueLabel(minimum, ["lower", "middle"], ranks), null, String(maximum)];
    } else if (midpoint === maximum) {
        valueLabels = [String(minimum), null, tiedValueLabel(maximum, ["middle", "upper"], ranks)];
    }
    // A coincident named midpoint contributes no separate color unless all three are tied.
    if (!flat && (minimum === midpoint || midpoint === maximum)) stops.splice(1, 1);
    const labels = valueLabels && !style.interiorStops
        ? valueLabels.filter(label => label !== null) : stops.map(stop => String(stop.value));
    const transparent = stops.some(stop => stop.opacity !== 1);
    let colors;
    if (flat) {
        const bands = ["0% 33.333%", "33.333% 66.667%", "66.667% 100%"];
        colors = stops.map(({color, opacity}, index) => {
            const alpha = Math.round(opacity * 255).toString(16).padStart(2, "0");
            return `${color}${alpha} ${bands[index]}`;
        });
    } else {
        const samples = stops.map(({value, color, opacity}) => ({
            position: rampFraction(value, minimum, maximum), value, color, opacity,
        }));
        if (transparent) {
            // Preserve the exact stops and sample RGB and alpha independently between them, as GeoServer does.
            const exact = new Set(samples.map(sample => sample.position));
            for (let i = 1; i < 32; i++) {
                const position = i / 32;
                if (exact.has(position)) continue;
                const value = (1 - position) * minimum + position * maximum;
                samples.push({position, value, color: getRasterStyleColor(style, value), opacity: getRasterStyleOpacity(style, value)});
            }
            samples.sort((a, b) => a.position - b.position);
        }
        colors = samples.map(({position, value, color, opacity}) => {
            const fraction = ruler ? rampFraction(value, ruler.low, ruler.high) : position;
            const alpha = transparent ? Math.round(opacity * 255).toString(16).padStart(2, "0") : "";
            return `${color}${alpha} ${fraction * 100}%`;
        });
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
        description: "Color ramp: " + labelList.format(stops.map((stop, i) =>
            `${labels[i]} at ${stop.color}`)) + "." +
            (transparent ? ` Color opacity (${labels.join(", ")}): ` +
                stops.map(stop => `${formatOpacityPercent(stop.opacity)}%`).join(", ") + "." : "") +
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
export function interpolateRasterColor(startColor, endColor, position) {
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
 * @return {{start:RasterStop,end:RasterStop,fraction:number}} The two neighboring stops and the fraction between them.
 */
function rasterColorSegment(style, value) {
    const {minimum, midpoint, maximum, interiorStops} = style;
    if (value <= minimum || value >= maximum) {
        const name = minimum === maximum && value === midpoint ? "midpoint" :
            value <= minimum ? "minimum" : "maximum";
        const stop = namedRasterStop(style, name);
        return {start: stop, end: stop, fraction: 0};
    }
    let start, end;
    if (interiorStops) {
        // Find the first stop at or above the sample without rebuilding the list for each histogram bin.
        let low = 0, high = interiorStops.length;
        while (low < high) {
            const mid = Math.floor((low + high) / 2);
            if (interiorStops[mid].value < value) low = mid + 1;
            else high = mid;
        }
        start = interiorStops[low - 1] ?? namedRasterStop(style, "minimum");
        end = interiorStops[low] ?? namedRasterStop(style, "maximum");
    } else {
        const distinctMiddle = minimum < midpoint && midpoint < maximum;
        start = namedRasterStop(style, distinctMiddle && value > midpoint ? "midpoint" : "minimum");
        end = namedRasterStop(style, distinctMiddle && value <= midpoint ? "midpoint" : "maximum");
    }
    if (value === end.value) return {start: end, end, fraction: 0};
    return {start, end, fraction: rampFraction(value, start.value, end.value)};
}

/**
 * Return the gradient color for a sample, clamped to the two endpoint colors.
 * @param {RasterStyle} style Committed numeric thresholds and colors.
 * @param {number} value Raster value to color.
 * @return {string} Six-digit RGB color before any explicit value or range override.
 */
export function getRasterStyleColor(style, value) {
    const {start, end, fraction} = rasterColorSegment(style, value);
    return start === end ? start.color : interpolateRasterColor(start.color, end.color, fraction);
}

/**
 * Interpolate stop opacity independently of RGB and whole-layer opacity.
 * @param {RasterStyle} style Committed gradient. Omitted stop opacities default to one.
 * @param {number} value Finite raster sample.
 * @return {number} Gradient opacity from zero through one, before explicit overrides.
 */
export function getRasterStyleOpacity(style, value) {
    const {start, end, fraction} = rasterColorSegment(style, value);
    return start.opacity + (end.opacity - start.opacity) * fraction;
}

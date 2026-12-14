/**
 * WMS protocol adapter for dynamic raster styling.
 *
 * Three-stop ramps use GeoServer's named ENV parameters. Variable ramps and
 * categorical tables use the application WMS raster_style parameter. This module does
 * not publish Catalog rasters, manage Leaflet layers, or own style-editing state.
 */
import { getRasterStops, MAX_CONTINUOUS_RASTER_STYLE_BYTES, validateRasterStyle } from "./style.js";
import { normalizeCategoricalRasterStyle } from "./categorical-style.js";

/**
 * Build the native GeoServer dynamic-SLD environment for a three-stop ramp.
 *
 * @param {import("./style.js").RasterStyle} style Numeric thresholds and
 * six-digit hex colors.
 * @return {string} Gradient assignments and optional exact and range overrides.
 * Each range carries lower bound, upper bound, color and opacity in display order.
 * An empty bound leaves that side open.
 * @throws {Error} If a gradient stop, override bounds, color or opacity is invalid.
 */
export function buildRasterStyleEnvironment(style) {
    validateRasterStyle(style);
    const fields = [
        `min:${style.minimum}`,
        `med:${style.midpoint}`,
        `max:${style.maximum}`,
        `cmin:${style.minimumColor.toLowerCase()}`,
        `cmed:${style.midpointColor.toLowerCase()}`,
        `cmax:${style.maximumColor.toLowerCase()}`,
        `amin:${style.minimumOpacity ?? 1}`,
        `amed:${style.midpointOpacity ?? 1}`,
        `amax:${style.maximumOpacity ?? 1}`
    ];
    if (style.valueOverride) {
        const { value, color, opacity } = style.valueOverride;
        fields.push(`vexact:${value}`, `cexact:${color.toLowerCase()}`, `aexact:${opacity}`);
    }
    if (style.rangeOverrides) {
        const ranges = style.rangeOverrides.map(({minimum, maximum, color, opacity}) =>
            [minimum, maximum, color.toLowerCase(), opacity].join(","));
        fields.push(`ranges:${ranges.join("|")}`);
    }
    return fields.join(";");
}

/**
 * Describe a continuous style for the same GeoServer color map in composite and direct requests.
 * The named style has three slots. Other sizes need the full ordered list, including both ends.
 * @param {import("./style.js").RasterStyle} style Committed ramp or candidate from the editor.
 * @return {{styleEnvironment:string}|{styleDefinition:Object}} Exactly one rendering representation.
 * @throws {Error} When the thresholds, stops or color rules are invalid.
 */
export function continuousRasterDescriptor(style) {
    if (!style.interiorStops) return {styleEnvironment: buildRasterStyleEnvironment(style)};
    validateRasterStyle(style);
    return {styleDefinition: {
        mode: "continuous",
        stops: getRasterStops(style),
        ...(style.valueOverride && {valueOverride: style.valueOverride}),
        ...(style.rangeOverrides && {rangeOverrides: style.rangeOverrides}),
    }};
}

/**
 * Convert a raster rendering descriptor into the mutually exclusive WMS parameters for a tile or thumbnail.
 * @param {{styleEnvironment?:string,styleDefinition?:Object}} descriptor Raster appearance for composition.
 * @return {{env:string}|{raster_style:string}} Parameters before URL encoding.
 * @throws {Error} If the structured style exceeds the request budget or the category table is invalid.
 */
export function rasterWmsParameters({styleDefinition, styleEnvironment}) {
    if (!styleDefinition) return {env: styleEnvironment};
    if (styleDefinition.mode !== "continuous") {
        return {raster_style: buildCategoricalRasterStyleParameter(styleDefinition)};
    }
    const serialized = JSON.stringify(styleDefinition);
    if (new TextEncoder().encode(serialized).length > MAX_CONTINUOUS_RASTER_STYLE_BYTES) {
        throw new Error("This style is too large to display. Remove some color stops or rules.");
    }
    return {raster_style: serialized};
}

/**
 * Build the application WMS raster_style parameter for categorical appearance.
 *
 * The caller passes this JSON as one query-parameter value; URL encoding belongs
 * to the request transport. The existing continuous ENV parameter is separate.
 *
 * @param {unknown} style Candidate categorical style.
 * @return {string} Bounded canonical JSON preserving category table order.
 * @throws {Error} If the candidate violates the categorical style contract.
 */
export function buildCategoricalRasterStyleParameter(style) {
    return JSON.stringify(normalizeCategoricalRasterStyle(style));
}

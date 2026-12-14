/** Layer-local raster appearance shared by saved maps and style copy/paste. */
import { normalizeCategoricalRasterStyle } from "./categorical-style.js";
import { MAX_CONTINUOUS_RASTER_STYLE_BYTES, RASTER_COLOR_PALETTES, validateRasterStyle } from "./style.js";

/**
 * Both committed style configurations and the mode selected for one raster.
 *
 * @typedef {Object} RasterAppearanceState
 * @property {"raster"} kind Layer appearance discriminator.
 * @property {1} appearanceVersion Portable appearance contract version.
 * @property {"continuous"|"categorical"} mode Active style configuration.
 * @property {Readonly<{definition:Readonly<import("./style.js").RasterStyle>,
 * paletteName:string,styleWasEdited:boolean}>} continuous Retained ramp state.
 * @property {Readonly<import("./categorical-style.js").CategoricalRasterStyle>|null}
 * categorical Retained category table, or null before categories are configured.
 */

const CONTINUOUS_STYLE_FIELDS = Object.freeze([
    "minimum", "maximum", "minimumColor", "maximumColor", "minimumOpacity", "maximumOpacity"
]);

/**
 * Check that an appearance object contains exactly the expected fields.
 *
 * @param {unknown} candidate Untrusted record.
 * @param {string[]} fields Exact required own field names.
 * @param {string} label User-facing record name.
 * @return {Record<string,unknown>} Shape-validated record.
 * @throws {TypeError} If the value is not a plain object or its fields differ.
 */
function validateAppearanceFields(candidate, fields, label) {
    if (candidate === null || typeof candidate !== "object" ||
        ![Object.prototype, null].includes(Object.getPrototypeOf(candidate))) {
        throw new TypeError(`${label} must be an object.`);
    }
    const keys = Reflect.ownKeys(candidate);
    if (keys.length !== fields.length || keys.some(key => !fields.includes(key))) {
        throw new TypeError(`${label} contains missing or unsupported fields.`);
    }
    return candidate;
}

/**
 * Validate and copy a continuous style for the layer clipboard or a saved map.
 * Each complete style definition must fit in 64 KiB of UTF-8 JSON.
 *
 * @param {unknown} candidate Untrusted complete ramp state.
 * @return {Readonly<import("./style.js").RasterStyle>} Independent frozen ramp.
 * @throws {Error} If any field, threshold, color, or opacity is invalid.
 */
function normalizeContinuousDefinition(candidate) {
    const variable = candidate && Object.hasOwn(candidate, "interiorStops");
    const fields = [...CONTINUOUS_STYLE_FIELDS,
        ...(variable ? ["interiorStops"] : ["midpoint", "midpointColor", "midpointOpacity"]),
        ...["valueOverride", "rangeOverrides"].filter(key => candidate && Object.hasOwn(candidate, key))];
    const record = validateAppearanceFields(candidate, fields, "Saved raster style");
    const definition = { ...record };
    if (Object.hasOwn(record, "valueOverride")) {
        const override = validateAppearanceFields(record.valueOverride, ["value", "color", "opacity"], "Single-value style");
        definition.valueOverride = Object.freeze({ ...override });
    }
    const named = variable ? ["minimum", "maximum"] : ["minimum", "midpoint", "maximum"];
    if (named.some(stop => definition[stop + "Opacity"] === undefined)) {
        throw new TypeError("Saved raster colors and opacities are invalid.");
    }
    validateRasterStyle(definition);
    if (variable) {
        definition.interiorStops = Object.freeze(definition.interiorStops.map(stop => Object.freeze({
            ...validateAppearanceFields(stop, ["value", "color", "opacity"], "Color stop"),
        })));
    }
    if (definition.rangeOverrides) {
        definition.rangeOverrides = Object.freeze(definition.rangeOverrides.map(range => Object.freeze({
            ...validateAppearanceFields(range, ["minimum", "maximum", "color", "opacity"], "Raster range"),
        })));
    }
    if (variable && new TextEncoder().encode(JSON.stringify(definition)).byteLength > MAX_CONTINUOUS_RASTER_STYLE_BYTES) {
        throw new Error("The raster style exceeds 64 KiB. Remove some color stops.");
    }
    return Object.freeze(definition);
}

/**
 * Validate and copy a raster style loaded from a saved map or the style clipboard.
 *
 * Continuous and categorical settings both survive mode changes. The current
 * versioned appearance requires every field, and categorical mode
 * requires a nonempty category table. Source identity and whole-layer opacity are
 * stored separately from these style settings.
 *
 * @param {unknown} candidate Version-one portable raster appearance.
 * @return {Readonly<RasterAppearanceState>} Independent immutable appearance.
 * @throws {Error} If the appearance fields or either saved style are invalid.
 */
export function normalizeRasterAppearanceState(candidate) {
    const appearanceFields = validateAppearanceFields(candidate,
        ["kind", "appearanceVersion", "mode", "continuous", "categorical"],
    "Raster appearance");
    if (appearanceFields.kind !== "raster") {
        throw new TypeError("Saved style does not belong to a raster.");
    }
    if (appearanceFields.appearanceVersion !== 1) {
        throw new TypeError("Raster appearance version is not supported.");
    }
    const mode = appearanceFields.mode;
    if (mode !== "continuous" && mode !== "categorical") {
        throw new TypeError("Raster appearance mode must be continuous or categorical.");
    }
    const continuous = validateAppearanceFields(appearanceFields.continuous,
        ["definition", "paletteName", "styleWasEdited"], "Continuous appearance");
    if (typeof continuous.paletteName !== "string" ||
        (continuous.paletteName !== "custom" &&
            !Object.hasOwn(RASTER_COLOR_PALETTES, continuous.paletteName))) {
        throw new TypeError("Saved raster palette is invalid.");
    }
    if (typeof continuous.styleWasEdited !== "boolean") {
        throw new TypeError("Continuous style edit state must be boolean.");
    }
    const categorical = appearanceFields.categorical === null ? null
        : normalizeCategoricalRasterStyle(appearanceFields.categorical);
    if (mode === "categorical" && categorical === null) {
        throw new TypeError("Categorical mode requires a category table.");
    }
    return Object.freeze({
        kind: "raster",
        appearanceVersion: 1,
        mode,
        continuous: Object.freeze({
            definition: normalizeContinuousDefinition(continuous.definition),
            paletteName: continuous.paletteName,
            styleWasEdited: continuous.styleWasEdited
        }),
        categorical
    });
}

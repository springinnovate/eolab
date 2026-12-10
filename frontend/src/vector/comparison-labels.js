/** Display exact observation identities, field names and units in Compare features. */
import { isNumericFeatureValue } from "./inspection-observation.js";

/** @typedef {import("./inspection-observation.js").VectorInspectionObservation} Observation */
/** @typedef {import("../feature-field-formats.js").FeatureFieldFormats} FieldFormats */

/**
 * Return the exact scalar to display for an axis, identifier or table reading.
 * @param {unknown} value Original inspected attribute.
 * @return {string} Text that preserves wide integers and distinguishes missing values.
 */
export function comparisonValue(value) {
    if (value == null || value === "") return "No value";
    if (typeof value === "boolean") return value ? "True" : "False";
    return String(value);
}

/**
 * Label each original observation once, qualifying only ambiguous or missing labels.
 * @param {readonly Observation[]} observations Original selection in inspector order.
 * @param {string|null} field Label attribute, or null for the original feature ID.
 * @return {string[]} Unique visible identities indexed by original observation position.
 */
export function comparisonFeatureLabels(observations, field) {
    const nativeIds = observations.map((o, i) => String(o.featureId ?? (o.layerLabel + " · Feature " + (i + 1))));
    const labels = observations.map((o, i) => {
        const value = field === null ? null : o.properties[field];
        return value == null || value === "" ? nativeIds[i] : comparisonValue(value);
    });
    const counts = new Map();
    for (const label of labels) counts.set(label, (counts.get(label) ?? 0) + 1);
    const qualified = labels.map((label, i) => {
        if (counts.get(label) === 1) return label;
        return [label, observations[i].layerLabel, ...(label === nativeIds[i] ? [] : [nativeIds[i]])].join(" · ");
    });
    const collisions = new Set(), seen = new Set();
    for (const label of qualified) {
        if (seen.has(label)) collisions.add(label);
        seen.add(label);
    }
    return qualified.map((label, i) => collisions.has(label)
        ? label + " · " + observations[i].sourceId + " · " + (i + 1) : label);
}

/**
 * Use common configured names and units for plot titles and each source's own units for exact values.
 * @param {readonly Observation[]} observations Current inspection sample.
 * @param {(sourceId:string)=>{formats:FieldFormats}|null} describe Look up the map layer's display metadata.
 * @return {{fieldName:(observation:Observation,field:string)=>string,fieldLabel:(field:string)=>string,formatValue:(observation:Observation,field:string,value:unknown)=>string}}
 * Formatters shared by the plots, readout and values table.
 */
export function comparisonFieldDisplay(observations, describe) {
    const formats = new Map();
    for (const {sourceId} of observations) {
        if (!formats.has(sourceId)) formats.set(sourceId, describe(sourceId)?.formats ?? {});
    }
    const titles = new Map();
    return {
        /** Return the name used for an attribute on this particular layer.
         * @param {Observation} observation Feature being inspected. @param {string} field Original field.
         * @return {string} Configured name or the original field name.
         */
        fieldName(observation, field) {
            return formats.get(observation.sourceId)?.[field]?.displayName ?? field;
        },
        /** Return the title shared by the layers displayed on a plot or table column.
         * @param {string} field Original field. @return {string} Common name and unit, when available.
         */
        fieldLabel(field) {
            if (titles.has(field)) return titles.get(field);
            const names = new Set(), units = new Set();
            for (const settings of formats.values()) {
                names.add(settings[field]?.displayName ?? field);
                units.add(settings[field]?.unit ?? settings[field]?.currency ?? "");
            }
            const [unit] = units;
            const name = names.size === 1 ? [...names][0] : field;
            const title = unit && units.size === 1 ? name + " (" + unit + ")" : name;
            titles.set(field, title);
            return title;
        },
        /** Display the original scalar and any unit configured for its source.
         * @param {Observation} observation Feature being inspected. @param {string} field Original field.
         * @param {unknown} value Original scalar or null. @return {string} The exact reading and known unit.
         */
        formatValue(observation, field, value) {
            const format = formats.get(observation.sourceId)?.[field];
            const unit = format?.unit ?? format?.currency;
            return comparisonValue(value) + (unit && isNumericFeatureValue(value) ? " " + unit : "");
        },
    };
}

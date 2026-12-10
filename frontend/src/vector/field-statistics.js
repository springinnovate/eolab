/** Compute field statistics from the numeric readings in a feature selection. */
import { fsum } from "d3";
import { isNumericFeatureValue } from "./inspection-observation.js";

/** Summarize only numeric observations, preserving extrema and wide integer arithmetic.
 * @param {ReadonlyArray<import("./inspection-observation.js").VectorInspectionObservation>} rows Original features across the complete selection.
 * @param {string} field Selected numeric field.
 * @return {{count:number,mean:string|number|null,minimum:number|bigint|null,maximum:number|bigint|null}} Numeric results and contributing count.
 */
export function summarizeSelectedField(rows, field) {
    const values = rows.map(row => row.properties[field]).filter(isNumericFeatureValue);
    if (!values.length) return {count: 0, mean: null, minimum: null, maximum: null};
    let minimum = values[0], maximum = values[0], mean;
    for (const value of values) {
        if (value < minimum) minimum = value;
        if (value > maximum) maximum = value;
    }
    if (values.some(value => typeof value === "bigint") && values.every(value => typeof value === "bigint" || Number.isInteger(value))) {
        const sum = values.reduce((total, value) => total + BigInt(value), 0n), count = BigInt(values.length);
        mean = sum % count === 0n ? String(sum / count) : String(sum) + "/" + String(count);
    } else {
        const total = fsum(values, Number);
        mean = Number.isFinite(total) ? total / values.length : fsum(values, value => Number(value) / values.length);
    }
    return {count: values.length, mean, minimum, maximum};
}

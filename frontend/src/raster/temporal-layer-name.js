/** Describe the data selected in a cube layer independently of its editable name. */
import {hasExclusiveEnd, observationDate, observationDisplayPeriod} from "../observation-period.js";
import {formatObservationTime} from "./observation-time.js";

const monthFormat = new Intl.DateTimeFormat("en-GB", {year: "numeric", month: "long", timeZone: "UTC"});
const dayFormat = new Intl.DateTimeFormat("en-GB", {year: "numeric", month: "short", day: "numeric", timeZone: "UTC"});
const statistics = {sum: "sum", mean: "mean value", min: "minimum value", max: "maximum value"};

/** Omit a trailing year span only when it describes the cube's published coverage.
 * @param {Object} item Catalog cube with observation precision and time extent.
 * @return {string} Default editable name, leaving all other title text intact.
 */
function getCubeBaseName(item) {
    const properties = item.properties;
    const title = properties.title ?? item.id;
    const match = title.match(/^(.+?)\s+(\()?(\d{4})\s*[-–—]\s*(\d{4})(\))?$/);
    if (!match) return title;
    const [, base, open, firstYear, lastYear, close] = match;
    if (Boolean(open) !== Boolean(close)) return title;
    const period = properties["eolab:time_labels"];
    const [first, last] = properties["cube:dimensions"].time.extent;
    const start = properties.start_datetime ?? observationDate(first, period);
    const end = observationDate(last, period);
    return start.startsWith(firstYear) && end.startsWith(lastYear) ? base : title;
}

/** Format a covered calendar date or UTC instant at the cube's precision.
 * @param {string} value Covered year, month, day or ISO date and time in UTC.
 * @param {string|undefined} period Catalog precision or calendar interval type.
 * @return {string} Date or timestamp as shown in a layer name.
 */
function formatCubeDate(value, period) {
    switch (period) {
    case "year": case "calendar_year": return value.slice(0, 4);
    case "month": case "calendar_month": return monthFormat.format(new Date(value));
    case "day": case "calendar_day": return dayFormat.format(new Date(value));
    default: return formatObservationTime(value.endsWith("Z") ? value : value + "Z") + " UTC";
    }
}

/** Describe the covered interval without presenting the excluded end as a snapshot.
 * @param {string|undefined} start Inclusive UTC start, once the observation is loaded.
 * @param {string} end Exclusive UTC end.
 * @return {string} Interval or the known end during date lookup.
 */
function formatExplicitInterval(start, end) {
    const until = formatObservationTime(end) + " UTC";
    return start ? formatObservationTime(start) + " to " + until + ", end excluded" : "period ending " + until;
}

/** Describe the submitted range, retaining calendar bounds even when observations are missing.
 * @param {{metric:"sum"|"mean"|"min"|"max",start:string,end:string}} selection Statistic and inclusive timeline fields.
 * @param {import("./observation-axis.js").ObservationAxis} axis Admitted observations for this variable.
 * @param {number} first First included ordinal.
 * @param {number} last Last included ordinal.
 * @return {string} Statistic and dates retained with the result, independent of subsequent edits.
 */
export function formatRangeDescription({metric, start, end}, axis, first, last) {
    const statistic = statistics[metric] + ", ";
    if (axis.period === "explicit") return statistic + formatExplicitInterval(axis.start(first), axis.time(last));
    const from = formatCubeDate(start, axis.period);
    return statistic + from + (start === end ? "" : "–" + formatCubeDate(end, axis.period));
}

/** Supply an editable cube name and the selection details that survive a custom rename.
 * @param {Object} item Catalog cube with variable descriptions and time coverage.
 * @param {{variable:string,time?:string}} selection Selected variable and exact observation when available.
 * @param {string} [start] Inclusive start of an explicit interval.
 * @param {string} [range] Statistic and dates for a calculated range replacing this observation.
 * @return {{sourceName:string,nameSuffix:string,measurement:Readonly<{variable:string,period:string}>}} Map name parts and the variable and time shown with a point reading.
 */
export function getTemporalNameParts(item, selection, start, range) {
    const variables = item.properties["cube:variables"];
    const variable = variables[selection.variable];
    const support = variable?.["eolab:time_support"];
    const extreme = support === "minimum" || support === "maximum" ? support : "";
    const period = observationDisplayPeriod(item.properties["eolab:time_labels"], variable);
    let timeLabel = extreme ? " (" + extreme + ")" : "";
    let readingPeriod = "";
    if (range) {
        readingPeriod = (extreme ? extreme + ", " : "") + range;
        timeLabel = " (" + readingPeriod + ")";
    } else if (selection.time) {
        const statistic = extreme || (support === "accumulation" ? "total" : support === "mean_rate" ? "mean value" :
            hasExclusiveEnd(period) ? "period" : "snapshot");
        const date = period === "explicit" || period === "ending" ? formatExplicitInterval(start, selection.time) :
            formatCubeDate(hasExclusiveEnd(period) ? observationDate(selection.time, period) : selection.time, period);
        timeLabel = " (" + statistic + (statistic === "snapshot" ? " at " : ", ") + date + ")";
        readingPeriod = date + " · " + statistic[0].toUpperCase() + statistic.slice(1);
    }
    // Fit the editable name in the same 160 characters allowed by Rename.
    const base = [...getCubeBaseName(item)];
    const sourceName = base.length > 160 ? base.slice(0, 159).join("").trimEnd() + "…" : base.join("");
    const description = variable?.description ?? selection.variable;
    const measurement = Object.freeze({variable: description, period: readingPeriod});
    if (Object.keys(variables).length === 1) return {sourceName, nameSuffix: timeLabel, measurement};
    // A calculation label has 512 UTF-16 units. Keep room for a full custom name,
    // the separator, a copy number and the complete time description.
    const maxCustomNameUnits = 2 * 160;
    const maxCopyNumberUnits = (" #" + Number.MAX_SAFE_INTEGER).length;
    const limit = 512 - maxCustomNameUnits - " · ".length - maxCopyNumberUnits - timeLabel.length;
    const variableName = description.length > limit ? description.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/, "") + "…" : description;
    return {sourceName, nameSuffix: " · " + variableName + timeLabel, measurement};
}

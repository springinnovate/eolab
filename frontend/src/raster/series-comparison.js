/** Compare the same measurement across visible layers without changing the calculation or map style. */
import {formatSeriesNumber} from "../charts/series-chart.js";
import {formatRasterUnit, formatRasterValue} from "./value-format.js";
import {STATISTIC_STYLES} from "./series-plots-view.js";

/** @typedef {import("./series-view.js").SeriesValueRow} Row */
/** @typedef {import("./series-view.js").SeriesStatistic} Statistic */
/** @typedef {{label:string,color:string,values:Row[]}} LayerReading */
/** @typedef {{ticks:number[],position:(value:number)=>number}} Scale */

/** Text shared with the full values table, including incomplete and failed calculations. */
export const RESULT_STATES = {waiting: "Waiting", error: "Unavailable", no_matches: "No matches",
    no_valid_data: "No valid data", invalid_arithmetic: "Invalid arithmetic", overflow: "Overflow"};

/** Fit long fractional readings into a layer column while keeping integer text exact.
 * @param {Row} row Numeric result.
 * @return {string} Display digits without units or status.
 */
function comparisonNumber(row) {
    const raw = row.rawValue ?? String(row.value);
    return raw.length > 9 && row.valueType !== "integer" && !Number.isInteger(row.value)
        ? formatSeriesNumber(row.value) : raw;
}

/** Format a scalar or its reason for absence, keeping provisional measurements identifiable.
 * @param {Row} row One measurement.
 * @param {boolean} [compact] Shorten fractional readings for a narrow table cell.
 * @return {string} A value with its unit and precision, or a status.
 */
function reading(row, compact = false) {
    if (row.state !== "value") return row.errorMessage || (row.state === "no_valid_data" ? "NoData" : RESULT_STATES[row.state]);
    const value = formatRasterValue(compact ? comparisonNumber(row) : row.rawValue ?? String(row.value), row.unit);
    return [row.method === "estimated" ? "Estimated" : "", value, row.errorMessage].filter(Boolean).join(" ");
}

/** Start magnitude bars at zero. Fit distant intervals to their measured extent so the ends remain distinguishable.
 * @param {number[]} values Plottable samples in one unit.
 * @param {boolean} range Whether each mark represents a range between measurements.
 * @return {Scale|null} Percent coordinates or null when the numeric extent cannot be drawn.
 */
function comparisonScale(values, range) {
    let low = values[0], high = values[0];
    for (const value of values) {
        low = Math.min(low, value);
        high = Math.max(high, value);
    }
    const extent = high - low;
    if (!range || !extent || Math.min(Math.abs(low), Math.abs(high)) <= extent / 2) {
        low = Math.min(0, low);
        high = Math.max(0, high);
    }
    const target = (high - low || 1) / 5;
    const magnitude = 10 ** Math.floor(Math.log10(target));
    const step = [1, 2, 5, 10].find(factor => factor * magnitude >= target) * magnitude;
    const start = Math.floor(low / step), end = Math.ceil(high / step) || (low === 0 ? 1 : 0);
    const span = (end - start) * step;
    if (!Number.isFinite(span) || span <= 0 || !Number.isFinite(start * step) || !Number.isFinite(end * step)) return null;
    return {
        ticks: Array.from({length: end - start + 1}, (_, i) => (start + i) * step),
        position: value => 100 * ((value - start * step) / span),
    };
}

/** Draw compact layer comparisons and a table using the same ordered statistic rows. */
export class RasterComparisonView {
    /** Retain layer colors independently of display order and late results.
     * @param {Document} doc Panel document.
     */
    constructor(doc) {
        this.doc = doc;
        this.root = doc.querySelector("#raster-series-comparison");
        this.colors = new Map();
        this.nextColor = 0;
        this.signature = "";
    }

    /** Create a named element with plain user or dataset text.
     * @param {string} tag Element name.
     * @param {string} className Panel style.
     * @param {string} [text] Optional label.
     * @return {HTMLElement} Detached element.
     */
    element(tag, className, text = "") {
        const node = this.doc.createElement(tag);
        node.className = className;
        node.textContent = text;
        return node;
    }

    /** Refresh only when displayed measurements change. An empty selection returns to the full plot or scalar.
     * @param {Statistic[]} statistics Selected columns, primary first for the range plot.
     * @param {{table:boolean,previous:boolean,highest:boolean,scope:string,range:boolean}} options Result view and captured sample.
     * @return {void}
     */
    render(statistics, {table, previous, highest, scope, range}) {
        if (this.root.hidden !== !statistics.length) this.root.hidden = !statistics.length;
        if (!statistics.length) return;
        const columns = statistics.map(stat => previous ? stat.previousRows : stat.rows);
        const signature = JSON.stringify([columns, statistics.map(s => [s.label, s.expression]), table, highest, previous, scope, range]);
        if (this.signature === signature) return;
        this.signature = signature;
        const keys = new Set(columns[0].map(row => row.key));
        for (const key of this.colors.keys()) if (!keys.has(key)) this.colors.delete(key);
        const used = new Set(this.colors.values());
        const layers = columns[0].map(({key, label}, index) => {
            if (!this.colors.has(key)) {
                const unused = STATISTIC_STYLES.find(style => !used.has(style.color));
                const style = unused ?? STATISTIC_STYLES[this.nextColor++ % STATISTIC_STYLES.length];
                this.colors.set(key, style.color);
                used.add(style.color);
            }
            return {label, color: this.colors.get(key), values: columns.map(column => column[index])};
        });
        if (table) {
            this.root.replaceChildren(this.matrix(layers, statistics, scope));
            return;
        }
        const measured = columns.flat().filter(row => row.state === "value");
        const units = new Set(measured.map(row => formatRasterUnit(row.unit, "dimensionless")));
        const mixed = units.size > 1;
        if (highest && !mixed) layers.sort((a, b) => {
            const left = a.values[0], right = b.values[0];
            if (left.state !== "value" || right.state !== "value") return Number(right.state === "value") - Number(left.state === "value");
            if (left.valueType === "integer" && right.valueType === "integer") {
                const difference = BigInt(right.rawValue) - BigInt(left.rawValue);
                return Number(difference);
            }
            return right.value - left.value;
        });
        const scale = mixed || !measured.length ? null : comparisonScale(measured.map(row => row.value), range);
        const rows = layers.map(layer => this.layerRow(layer, scale, range));
        if (mixed) rows.unshift(this.element("p", "series-note", "Different units · Values shown without a common scale"));
        if (scale) {
            const axis = this.element("div", "series-axis");
            axis.setAttribute("aria-hidden", "true");
            const ticks = scale.ticks.map(tick => formatSeriesNumber(tick));
            const last = formatRasterValue(ticks.at(-1), measured[0].unit);
            if (last.length <= 7) ticks[ticks.length - 1] = last;
            const sparse = ticks.some(text => text.length > 6);
            for (const [index, tick] of scale.ticks.entries()) {
                if (sparse && index && index !== ticks.length - 1) continue;
                const text = ticks[index];
                const label = this.element("span", "", text.length > 12 ? tick.toExponential(3) : text);
                label.style.left = scale.position(tick) + "%";
                axis.append(label);
            }
            rows.push(axis);
        }
        this.root.replaceChildren(...rows);
    }

    /** Show a complete layer name and exact value beside a signed bar or labeled interval.
     * @param {LayerReading} layer Measurements for one map layer.
     * @param {Scale|null} scale Linear scale, absent for mixed units or nonnumeric rows.
     * @param {boolean} range Whether the primary value is a dot on a range plot.
     * @return {HTMLElement} One accessible result row.
     */
    layerRow(layer, scale, range) {
        const article = this.element("article", "series-layer");
        article.style.setProperty("--layer-color", layer.color);
        const [primary, ...others] = layer.values;
        const line = this.element("div", "series-line");
        const value = this.element("span", primary.state === "value" ? "series-number" : "series-note", reading(primary));
        if (primary.state === "value" && !primary.errorMessage) {
            const unit = formatRasterUnit(primary.unit);
            const number = comparisonNumber(primary);
            if (number !== primary.rawValue) {
                value.title = reading(primary);
                value.setAttribute("aria-label", value.title);
            }
            value.textContent = (primary.method === "estimated" ? "Estimated " : "") + number;
            if (unit) value.append(this.element("span", "series-unit", " " + unit));
        }
        line.append(this.element("strong", "series-layer-name", layer.label), value);
        article.append(line);
        if (!scale || layer.values.some(row => row.state !== "value")) {
            for (const row of others) article.append(this.element("p", "series-note", row.statisticLabel + " · " + reading(row)));
            return article;
        }
        const track = this.element("div", range ? "series-interval" : "series-track");
        track.setAttribute("aria-hidden", "true");
        const positions = layer.values.map(row => scale.position(row.value));
        if (!range) positions.push(scale.position(0));
        const start = Math.min(...positions), end = Math.max(...positions);
        const mark = this.element("span", "series-fill");
        mark.style.left = start + "%";
        mark.style.width = (end - start) + "%";
        track.append(mark);
        article.append(track);
        if (range) {
            article.setAttribute("aria-label", [layer.label, ...layer.values.map(row => row.statisticLabel + " " + reading(row))].join(", "));
            const labels = this.element("div", "series-endpoints");
            const compact = end - start < 16 || others.some(row => formatSeriesNumber(row.value).length > 8);
            for (const [index, x] of positions.entries()) {
                const marker = this.element("span", index ? "series-edge" : "series-dot");
                marker.style.left = x + "%";
                track.append(marker);
                if (index && !compact) {
                    const label = this.element("span", "", formatSeriesNumber(layer.values[index].value));
                    label.style.left = "clamp(4ch, " + x + "%, 100% - 4ch)";
                    labels.append(label);
                }
            }
            if (others.length && compact) {
                labels.textContent = others.map(row => row.statisticLabel + " " + formatSeriesNumber(row.value)).join(" · ");
            }
            if (others.length) article.append(labels);
        }
        return article;
    }

    /** Compare a few visible layers by column. Larger stacks use the ordinary scrolling values table.
     * @param {LayerReading[]} layers Layers in map or user-selected order.
     * @param {Statistic[]} statistics All selected statistics, including ones hidden from advanced plots.
     * @param {string} scope Area used for non-point rows.
     * @return {HTMLTableElement} Table with headers for every measurement and layer.
     */
    matrix(layers, statistics, scope) {
        const table = this.doc.createElement("table");
        table.className = "series-matrix";
        table.setAttribute("aria-label", "Statistics for each visible raster");
        const header = this.doc.createElement("tr");
        header.append(this.element("th", "", "Statistic"));
        for (const layer of layers) {
            const [first, ...parts] = layer.label.split(/(?<=_)/);
            const title = this.element("th", "series-column", first);
            for (const part of parts) title.append(this.doc.createElement("wbr"), part);
            title.scope = "col";
            title.style.setProperty("--layer-color", layer.color);
            header.append(title);
        }
        table.append(header);
        const ordered = statistics.map((stat, index) => ({stat, index})).sort((a, b) =>
            Number(b.stat.preset === "pixel") - Number(a.stat.preset === "pixel"));
        let section;
        for (const {stat, index} of ordered) {
            const group = stat.preset === "pixel" ? "Point at the last click" : scope;
            if (section !== group && ordered.length > 1) {
                const separator = this.doc.createElement("tr");
                const caption = this.element("td", "series-group", group);
                caption.colSpan = layers.length + 1;
                separator.append(caption);
                table.append(separator);
                section = group;
            }
            const row = this.doc.createElement("tr");
            const heading = this.element("th", "", stat.label || stat.expression);
            heading.scope = "row";
            row.append(heading);
            for (const layer of layers) {
                const result = layer.values[index];
                const cell = this.element("td", "", reading(result, true));
                if (cell.textContent !== reading(result)) cell.title = reading(result);
                row.append(cell);
            }
            table.append(row);
        }
        return table;
    }
}

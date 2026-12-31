/** Compare the same measurement across visible layers without changing the calculation or map style. */
import {formatSeriesNumber} from "../charts/series-chart.js";
import {comparisonLabels} from "../comparison-labels.js";
import {formatRasterUnit, formatRasterValue} from "./value-format.js";
import {STATISTIC_STYLES} from "./series-plots-view.js";

/** @typedef {import("./series-view.js").SeriesValueRow} Row */
/** @typedef {import("./series-view.js").SeriesStatistic} Statistic */
/** @typedef {{key:string,label:string,color:string,values:Row[]}} LayerReading */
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
 * @param {boolean} [separateUnit] Place a shared unit in its own table column.
 * @return {string} A value with its unit and precision, or a status.
 */
function reading(row, compact = false, separateUnit = false) {
    if (row.state !== "value") return row.errorMessage || (row.state === "no_valid_data" ? "NoData" : RESULT_STATES[row.state]);
    const value = formatRasterValue(compact ? comparisonNumber(row) : row.rawValue ?? String(row.value), separateUnit ? "" : row.unit);
    return [row.method === "estimated" ? "Estimated" : "", value, row.errorMessage].filter(Boolean).join(" ");
}

/** Copy one explicitly named projection scenario from a catalog title.
 * A comparison between scenarios or an arbitrary number is not a scenario label.
 * @param {string} label Full display name, including any manual rename.
 * @return {string} Literal SSP label in the projection or parenthesis, or empty text.
 */
function scenarioLabel(label) {
    const matches = label.match(/\bSSP\d-\d+(?:\.\d+)?\b/g);
    if (matches?.length !== 1) return "";
    const [scenario] = matches;
    return label.includes("(" + scenario + ")") || label.includes(" — Projected " + scenario + " ") ? scenario : "";
}

/** Fit a shared axis to all three measurements, including hidden markers.
 * @param {number[]} values Plottable samples in one unit.
 * @return {Scale|null} Percent coordinates or null when the numeric extent cannot be drawn.
 */
function comparisonScale(values) {
    let low = values[0], high = values[0];
    for (const value of values) {
        low = Math.min(low, value);
        high = Math.max(high, value);
    }
    const extent = high - low;
    if (!extent || Math.min(Math.abs(low), Math.abs(high)) <= extent / 2) {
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

/** Place endpoint labels on opposite sides when they would overlap. Keep their ticks at the measured positions.
 * @param {HTMLElement} track Range with one to three labels.
 * @return {void}
 */
function positionLabels(track) {
    const width = track.clientWidth;
    if (!width) return;
    const labels = [...track.querySelectorAll(".series-annotation")].map(el => {
        const size = el.getBoundingClientRect().width;
        const x = Number(el.dataset.position) * width / 100 - size / 2;
        return {el, size, left: Math.max(0, Math.min(width - size, x))};
    });
    const [min, max] = labels.filter(label => !label.el.classList.contains("is-mean"));
    if (max) {
        const gap = 10;
        const overlap = min.left + min.size + gap - max.left;
        if (overlap > 0) {
            min.left = Math.max(0, Math.min(min.left - overlap / 2, width - min.size - max.size - gap));
            max.left = min.left + min.size + gap;
        }
    }
    for (const {el, left} of labels) el.style.left = left + "px";
}

/** Explain a mean close to one of the displayed endpoints, in the raster's units.
 * @param {Row[]} rows Minimum, mean and maximum in the same units.
 * @param {boolean[]} markers Markers currently shown, in the same order.
 * @return {string} Difference from the nearer visible end or empty text without a comparison.
 */
function meanDistance([min, mean, max], markers) {
    if (!markers[1] || !(markers[0] || markers[2])) return "";
    const lower = markers[0] ? mean.value - min.value : Infinity;
    const upper = markers[2] ? max.value - mean.value : Infinity;
    const distance = Math.min(lower, upper);
    if (distance < 0 || !Number.isFinite(distance)) return "";
    if (lower === 0 && upper === 0) return "All values equal";
    const digits = distance >= 1 && distance < 10000 ? distance.toFixed(2) : formatSeriesNumber(distance);
    return "Mean " + formatRasterValue(digits, mean.unit) + (lower <= upper ? " above min" : " below max");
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
        this.unit = "";
        this.pinnedKey = null;
        this.labelObserver = new doc.defaultView.ResizeObserver(entries => {
            for (const entry of entries) positionLabels(entry.target);
        });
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
     * @param {Statistic[]} statistics One scalar, the three range statistics in order, or table columns.
     * @param {{table:boolean,previous:boolean,highest:boolean,scope:string,markers:boolean[]|null}} options Display and sample settings.
     * @return {string} Common unit for the range heading, or empty text.
     */
    render(statistics, {table, previous, highest, scope, markers}) {
        if (this.root.hidden !== !statistics.length) this.root.hidden = !statistics.length;
        if (!statistics.length) return "";
        const columns = statistics.map(stat => previous ? stat.previousRows : stat.rows);
        const signature = JSON.stringify([columns, statistics.map(s => [s.label, s.expression]), table, highest, previous, scope, markers]);
        if (this.signature === signature) return this.unit;
        this.signature = signature;
        this.unit = "";
        this.labelObserver.disconnect();
        const keys = new Set(columns[0].map(row => row.key));
        if (!keys.has(this.pinnedKey)) this.pinnedKey = null;
        for (const key of this.colors.keys()) if (!keys.has(key)) this.colors.delete(key);
        const used = new Set(this.colors.values());
        const layers = columns[0].map(({key, label}, index) => {
            if (!this.colors.has(key)) {
                const unused = STATISTIC_STYLES.find(style => !used.has(style.color));
                const style = unused ?? STATISTIC_STYLES[this.nextColor++ % STATISTIC_STYLES.length];
                this.colors.set(key, style.color);
                used.add(style.color);
            }
            return {key, label, color: this.colors.get(key), values: columns.map(column => column[index])};
        });
        if (table) {
            this.root.replaceChildren(this.matrix(layers, statistics, scope));
            return "";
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
        const scale = !markers || mixed || !measured.length ? null : comparisonScale(measured.map(row => row.value));
        const rows = layers.map(layer => markers ? this.rangeRow(layer, scale, markers) : this.layerRow(layer));
        if (mixed) rows.unshift(this.element("p", "series-note", "Different units · Values shown without a common scale"));
        if (scale) {
            this.unit = formatRasterUnit(measured[0].unit);
            const axis = this.element("div", "series-axis");
            axis.setAttribute("aria-hidden", "true");
            const ticks = scale.ticks.map(tick => formatSeriesNumber(tick));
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
        const focusedKey = this.doc.activeElement?.dataset?.rangeKey;
        this.root.replaceChildren(...rows);
        if (focusedKey) rows.find(row => row.dataset.rangeKey === focusedKey)?.focus({preventScroll: true});
        return this.unit;
    }

    /** Show a layer chip and a single numeric readout or status without a chart.
     * @param {LayerReading} layer Measurement for one map layer.
     * @return {HTMLElement} Labeled row.
     */
    layerRow(layer) {
        const article = this.element("article", "series-layer");
        article.style.setProperty("--layer-color", layer.color);
        const [primary] = layer.values;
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
        return article;
    }

    /** Draw the selected caps above the line and the mean below, or retain each status if no scale applies.
     * @param {LayerReading} layer One raster's minimum, mean and maximum.
     * @param {Scale|null} scale Shared numeric axis, absent for incomplete or incompatible units.
     * @param {boolean[]} markers Selected measurements in minimum, mean, maximum order.
     * @return {HTMLElement} Keyboard and pointer accessible range or its text equivalent.
     */
    rangeRow(layer, scale, markers) {
        const visible = layer.values.filter((_, i) => markers[i]);
        const plotted = scale && visible.every(row => row.state === "value" && !row.errorMessage);
        const distance = plotted && visible.every(row => row.method !== "estimated") ? meanDistance(layer.values, markers) : "";
        const row = this.element(distance ? "button" : "article", "series-layer series-profile");
        row.style.setProperty("--layer-color", layer.color);
        const title = this.element("span", "series-line");
        title.append(this.element("strong", "series-layer-name", layer.label));
        row.append(title);
        const readings = visible.map(value => value.statisticLabel + " " + reading(value));
        if (!plotted) {
            for (const text of readings) row.append(this.element("p", "series-note", text));
            return row;
        }
        row.setAttribute("aria-label", [layer.label, ...readings, distance].filter(Boolean).join(", "));
        if (distance) {
            title.append(this.element("span", "series-distance", distance));
            this.bindRange(row, layer.key);
        }
        const track = this.element("span", "series-interval");
        track.setAttribute("aria-hidden", "true");
        const rail = this.element("span", "series-rail");
        for (const tick of scale.ticks) {
            const guide = this.element("span", "series-guide");
            guide.style.left = scale.position(tick) + "%";
            rail.append(guide);
        }
        track.append(rail);
        const positions = visible.map(value => scale.position(value.value));
        if (visible.length > 1) {
            const span = this.element("span", "series-span");
            span.style.left = Math.min(...positions) + "%";
            span.style.width = (Math.max(...positions) - Math.min(...positions)) + "%";
            track.append(span);
        }
        const captions = ["Min", "Mean", "Max"];
        for (const [index, value] of layer.values.entries()) {
            if (!markers[index]) continue;
            const position = scale.position(value.value);
            const tick = this.element("span", index === 1 ? "series-average" : "series-cap");
            tick.style.left = position + "%";
            const label = this.element("span", "series-annotation");
            label.dataset.position = String(position);
            if (index === 1) label.classList.add("is-mean");
            const name = value.method === "estimated" ? "Estimated mean" : captions[index];
            const text = formatSeriesNumber(value.value);
            label.append(this.element("span", "series-caption", name), text.length > 12 ? value.value.toExponential(3) : text);
            track.append(tick, label);
        }
        row.append(track);
        this.labelObserver.observe(track);
        return row;
    }

    /** Highlight one range for inspection, restoring the pinned row after a temporary hover.
     * @param {string|null} key Raster to inspect, or null to clear the highlight.
     * @return {void}
     */
    highlightRange(key) {
        for (const row of this.root.children) {
            const layer = row.dataset.rangeKey;
            if (!layer) continue;
            row.classList.toggle("is-active", layer === key);
            row.setAttribute("aria-pressed", String(layer === this.pinnedKey));
        }
    }

    /** Let a click or tap keep the nearest endpoint difference visible after hover ends.
     * @param {HTMLButtonElement} button Interactive range row.
     * @param {string} key Stable raster identity.
     * @return {void}
     */
    bindRange(button, key) {
        button.type = "button";
        button.dataset.rangeKey = key;
        button.setAttribute("aria-pressed", String(this.pinnedKey === key));
        button.classList.toggle("is-active", this.pinnedKey === key);
        button.addEventListener("pointerenter", event => {
            if (event.pointerType !== "touch") this.highlightRange(key);
        });
        button.addEventListener("pointerleave", () => this.highlightRange(this.pinnedKey));
        button.addEventListener("focus", () => this.highlightRange(key));
        button.addEventListener("blur", () => this.highlightRange(this.pinnedKey));
        button.addEventListener("click", () => {
            this.pinnedKey = this.pinnedKey === key ? null : key;
            this.highlightRange(this.pinnedKey);
        });
        button.addEventListener("keydown", event => {
            if (event.key === "Escape" && this.pinnedKey) {
                event.stopPropagation();
                this.pinnedKey = null;
                this.highlightRange(null);
            }
        });
    }

    /** Give each layer its own row for long stacks and comparisons with four or more measurements.
     * @param {LayerReading[]} layers Layers in map or user-selected order.
     * @param {Statistic[]} statistics All selected statistics, including ones hidden from advanced plots.
     * @param {string} scope Area used for non-point rows.
     * @return {HTMLTableElement} Table with headers for every measurement and layer.
     */
    matrix(layers, statistics, scope) {
        if (layers.length > 3 || statistics.length >= 4) return this.layerTable(layers, statistics, scope);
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

    /** Align formulas by raster and show explicit scenarios beside each layer.
     * Keep per-cell units whenever formulas in one row measure different quantities.
     * @param {LayerReading[]} layers Map copies in result order.
     * @param {Statistic[]} statistics Formula columns in result order.
     * @param {string} scope Captured area for non-point statistics.
     * @return {HTMLTableElement} Comparison with full names and values on demand.
     */
    layerTable(layers, statistics, scope) {
        const table = this.doc.createElement("table");
        table.className = "series-layer-table";
        table.style.setProperty("--statistic-count", String(statistics.length));
        const point = statistics.some(stat => stat.preset === "pixel");
        const area = statistics.some(stat => stat.preset !== "pixel");
        const caption = [point && "Pixel at last click", area && scope].filter(Boolean).join(" · ");
        table.append(this.element("caption", "", caption));
        const header = this.doc.createElement("tr");
        const names = statistics.map(stat => stat.label || stat.expression);
        const labels = names.map((name, i) => names.indexOf(name) === names.lastIndexOf(name)
            ? name : name + " · " + statistics[i].expression);
        const scenarios = layers.map(layer => scenarioLabel(layer.label));
        const projections = scenarios.some(Boolean);
        const headings = projections ? ["Layer", "Scenario", "Unit"] : ["Layer"];
        for (const [i, label] of [...headings, ...labels].entries()) {
            const column = this.element("th", i > 0 && i < headings.length ? "series-context-column" : "", label);
            column.scope = "col";
            header.append(column);
        }
        table.append(header);
        const captions = comparisonLabels(layers.map(layer => layer.label));
        layers.forEach((layer, index) => {
            const row = this.doc.createElement("tr");
            const scenario = scenarios[index], caption = captions[index];
            const title = scenario && caption.parts.length > 1 && caption.parts.includes(scenario)
                ? caption.parts.filter(part => part !== scenario).join(" · ") : caption.text;
            const name = this.element("th", "", title);
            if (scenario && !title.includes(scenario)) name.append(this.element("span", "series-inline-context", " " + scenario));
            name.scope = "row";
            name.title = layer.label;
            name.setAttribute("aria-label", layer.label);
            row.append(name);
            const units = new Set(layer.values.map(result => formatRasterUnit(result.unit)));
            const unit = projections && units.size === 1 ? formatRasterUnit(layer.values[0].unit) : "";
            if (projections) {
                row.append(this.element("td", "series-context-column", scenario), this.element("td", "series-context-column", unit));
            }
            for (const result of layer.values) {
                const cell = this.element("td", "", reading(result, true, Boolean(unit)));
                if (cell.textContent !== reading(result)) cell.title = reading(result);
                if (unit && result.state === "value") cell.append(this.element("span", "series-inline-context", " " + unit));
                row.append(cell);
            }
            table.append(row);
        });
        return table;
    }
}

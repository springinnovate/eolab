/** Present heat-map cutoff choices with the same chart, axes, navigator and statistics as raster histograms. */
import {ContinuousHistogramControls} from "../raster/continuous-histogram-controls.js";
import {HistogramStatisticsMenu} from "../raster/histogram-statistics-menu.js";
import {clearRasterHistogramChart, renderRasterHistogramChart} from "../raster/histogram-view.js";
import {formatHistogramMagnitude} from "../raster/histogram-axes.js";
import {DEFAULT_RASTER_STYLE, RASTER_COLOR_PALETTES} from "../raster/style.js";
import {heatCutoff, heatMapStyle, heatPercentileLabel} from "./heat-map-calculation.js";

/** Reserve both mode bars in the map layout and notify the map when its drawable area changes.
 * @param {HTMLElement} map Map canvas container between the matching bars.
 * @param {()=>void} invalidateSize Refresh the map's viewport measurements.
 * @return {ResizeObserver} Disconnect this observer when the map is removed.
 */
export function observeHeatMapViewport(map, invalidateSize) {
    const doc = map.ownerDocument, topBar = doc.getElementById("heat-mode-bar"), app = doc.getElementById("app");
    const observer = new ResizeObserver(() => {
        app.style.setProperty("--heat-bar-height", topBar.offsetHeight + "px");
        invalidateSize();
    });
    observer.observe(topBar); observer.observe(map);
    return observer;
}

/** Bind range and number inputs to one cutoff while allowing an unfinished number to be typed.
 * @param {HTMLInputElement} range Slider. @param {HTMLInputElement} number Numeric input.
 * @param {(value:number)=>void} change Store the latest valid value. @param {()=>void} restore Reset an invalid draft on blur. @return {void} */
function bindPair(range, number, change, restore) {
    range.addEventListener("input", () => change(range.valueAsNumber));
    number.addEventListener("input", () => { if (number.validity.valid) change(number.valueAsNumber); });
    number.addEventListener("blur", restore);
}

/** Present the cutoff controls, one expanded histogram and matching mode bars above and below the map. */
export class HeatMapView {
    /** @param {{doc:Document,edit:(action:string,value:number|string|boolean,key?:string)=>void,leave:()=>void,open:()=>void,
     * loadWindow:(source:Object,range:number[],signal:AbortSignal)=>Promise<Object>}} options Native DOM, tool actions and histogram recount.
     */
    constructor({doc, edit, leave, open, loadWindow}) {
        Object.assign(this, {doc, edit, loadWindow});
        this.get = id => doc.getElementById(id);
        this.cards = new Map(); this.chart = null;
        const by = this.get;
        const template = by("heat-mode-controls");
        this.bars = Array.from(doc.querySelectorAll(".heat-mode-bar"), bar => {
            bar.replaceChildren(template.content.cloneNode(true));
            const editButton = bar.querySelector(".heat-mode-edit"), status = bar.querySelector(".heat-mode-status");
            editButton.addEventListener("click", open);
            bar.querySelector(".heat-mode-exit").addEventListener("click", leave);
            if (bar.id === "heat-mode-bar") status.setAttribute("role", "status");
            return {bar, editButton, status, summary: bar.querySelector(".map-filter-summary"), timing: bar.querySelector(".heat-mode-timing")};
        });
        this.timingInterval = null; this.timingStart = null; this.previousDuration = null;
        bindPair(by("heat-overall"), by("heat-overall-number"), n => edit("overall", n),
            () => { by("heat-overall-number").value = this.state.overall; });
        const minimum = by("heat-minimum");
        this.minimumTimer = null;
        /** Apply the last preview after a pause or immediately on release. @return {void} */
        const commitMinimum = () => {
            clearTimeout(this.minimumTimer);
            this.minimumTimer = null;
            edit("minimum", minimum.value === minimum.max ? "all" : minimum.value);
        };
        minimum.addEventListener("input", () => {
            this.showMinimum(minimum.valueAsNumber, Number(minimum.max));
            clearTimeout(this.minimumTimer);
            this.minimumTimer = setTimeout(commitMinimum, 150);
        });
        minimum.addEventListener("change", commitMinimum);
        by("heat-show-all").addEventListener("click", () => edit("includeAll", true));
        by("heat-hide-all").addEventListener("click", () => edit("includeAll", false));
        by("heat-retry").addEventListener("click", () => edit("retry", true));
    }

    /** Explain how to add a raster when the map has none to compare.
     * @param {{catalog:boolean,rasterUploads:boolean}} sources Available Add data choices.
     * @returns {void}
     */
    setRasterSources({catalog, rasterUploads}) {
        const sources = [];
        if (catalog) sources.push("Catalog");
        if (rasterUploads) sources.push("Your uploads");
        sources.push("View runs");
        const choices = new Intl.ListFormat("en", {type: "disjunction"}).format(sources);
        this.get("heat-empty").textContent = "Exit heat map, then add a numeric raster from " + choices + ".";
    }

    /** Update the visible threshold and mask the colors below it while the thumb moves.
     * @param {number} value Fewest matching rasters to shade.
     * @param {number} count Number of included rasters. @return {void} */
    showMinimum(value, count) {
        const slider = this.get("heat-minimum");
        const summary = !count ? "" : !value ? "Include zero matches" :
            value < count ? "At least " + value + " of " + count :
            count === 1 ? "1 match" : count === 2 ? "Both rasters" : "All " + count;
        this.get("heat-match-label").textContent = summary;
        slider.setAttribute("aria-valuetext", summary);
        slider.style.setProperty("--match-position", (count ? value / count * 100 : 0) + "%");
    }

    /** Keep a drag in progress across background updates. Rebuild the scale only when the stack changes.
     * @param {number} count Number of included rasters.
     * @param {string} minimum Requested count or "all" to follow the stack size. @return {void} */
    syncMinimum(count, minimum) {
        const slider = this.get("heat-minimum");
        if (slider.dataset.count !== String(count)) {
            clearTimeout(this.minimumTimer);
            this.minimumTimer = null;
            slider.dataset.count = String(count);
            slider.max = String(count);
            slider.disabled = count === 0;
            this.get("heat-match-range").hidden = count === 0;
            const ticks = this.get("heat-match-ticks");
            ticks.replaceChildren();
            if (count) {
                slider.style.setProperty("--match-scale", heatMapStyle(count, 0).legend.gradient);
                const intervals = Math.min(4, count);
                for (let i = 0; i <= intervals; i++) {
                    const tick = this.doc.createElement("span");
                    const point = Math.round(i * count / intervals);
                    tick.textContent = String(point);
                    tick.style.left = (100 * point / count) + "%";
                    ticks.append(tick);
                }
            }
        }
        if (this.minimumTimer !== null) return;
        slider.value = minimum === "all" ? slider.max : minimum;
        this.showMinimum(slider.valueAsNumber, count);
    }

    /** Build a row from trusted static form markup and insert source labels as text.
     * @param {Object} row Retained raster choice. @return {HTMLElement} Stable, keyboard-accessible form row. */
    makeRow(row) {
        const card = this.doc.createElement("section");
        card.className = "raster-histogram-summary heat-layer";
        card.innerHTML = '<div class="heat-row"><input type="checkbox"><button type="button" class="raster-histogram-summary-select"><span class="raster-histogram-summary-name"></span><span class="raster-histogram-summary-status"></span></button></div>' +
            '<div class="heat-detail" hidden><div class="histogram-bar-height-scale" role="group" aria-label="Cutoff source"><button type="button" class="secondary-button" data-mode="overall">Use default</button><button type="button" class="secondary-button" data-mode="custom">Custom cutoff</button></div>' +
            '<div class="heat-custom"><div class="histogram-range-fields"><label>Match values<select class="heat-direction"><option value="ge">At least</option><option value="le">At most</option></select></label><label>Cutoff type<select class="heat-unit"><option value="percentile">Percentile</option><option value="value">Layer value</option></select></label></div>' +
            '<div class="raster-percentile-controls heat-cutoff"><label><span class="heat-unit-label"></span><input type="range"></label><label><span class="visually-hidden">Custom cutoff</span><input type="number" required></label></div></div><article class="heat-chart raster-histogram-summary"></article></div>';
        const on = (selector, event, func) => card.querySelector(selector).addEventListener(event, func);
        const update = (action, value) => this.edit(action, value, row.key);
        on('[type="checkbox"]', "change", e => update("included", e.target.checked));
        on(".raster-histogram-summary-select", "click", () => update("open", true));
        on('[data-mode="overall"]', "click", () => update("custom", false));
        on('[data-mode="custom"]', "click", () => update("custom", true));
        on(".heat-direction", "change", e => update("atMost", e.target.value === "le"));
        on(".heat-unit", "change", e => update("unit", e.target.value));
        const number = card.querySelector('[type="number"]');
        bindPair(card.querySelector('[type="range"]'), number, value => update(row.unit, value),
            () => { number.value = row[row.unit] ?? ""; });
        return card;
    }

    /** Mount the production histogram, including its viewport recount and draggable cutoff marker.
     * @param {HTMLElement} host Chart container. @param {Object} row Layer whose statistics populate the plot. @return {Object} Chart controls and disposer.
     */
    mountChart(host, row) {
        const doc = this.doc, stats = row.stats, unit = row.valueUnit ?? "";
        const svg = doc.createElementNS("http://www.w3.org/2000/svg", "svg");
        svg.classList.add("raster-histogram-chart");
        const title = doc.createElement("span"); title.className = "raster-histogram-summary-name"; title.textContent = "Value distribution";
        const measures = new Set();
        const menu = new HistogramStatisticsMenu(doc, stats, unit, measures, () => controls.redraw());
        const style = {...DEFAULT_RASTER_STYLE, ...RASTER_COLOR_PALETTES["yellow-red"], minimum: stats.sampleMinimum,
            midpoint: stats.percentiles.p50, maximum: stats.sampleMaximum};
        const controls = new ContinuousHistogramControls(doc, stats, unit, {},
            (range, signal) => this.loadWindow(row.source, range, signal),
            (histogram, axes) => {
                const cutoff = heatCutoff(row, this.state.overall);
                renderRasterHistogramChart(svg, {...stats, histogram}, style, doc, unit,
                    cutoff === null ? [] : [{value: cutoff, label: "Cutoff", color: "#005e95"}], axes,
                    {measures: menu.visibleMeasures(axes.x.minimum, axes.x.maximum), copy: (value, target) => menu.copy(value, target)});
            });
        host.replaceChildren(title, menu.root, controls.createChartToolbar(), svg, controls.navigator.root);
        let drag = null;
        svg.addEventListener("pointerdown", event => {
            if (event.button !== 0 || !event.target.closest(".raster-histogram-threshold-marker")) return;
            drag = event.pointerId; svg.setPointerCapture(drag); event.preventDefault();
        });
        svg.addEventListener("pointermove", event => {
            if (drag !== event.pointerId) return;
            const rect = svg.querySelector(".series-chart-x-axis .domain")?.getBoundingClientRect();
            if (rect?.width) this.edit("marker", controls.valueAxis.valueAt(Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width))), row.key);
        });
        svg.addEventListener("lostpointercapture", () => { drag = null; });
        return {row, controls, dispose() { controls.dispose(); menu.dispose(); clearRasterHistogramChart(svg); host.replaceChildren(); }};
    }

    /** Synchronize one row without recreating focused controls or its histogram.
     * @param {Object} row Current raster choice and cutoff settings.
     * @param {HTMLElement} card Retained row element.
     * @param {Object} state Heat map settings and expanded row key.
     * @return {void}
     */
    showRow(row, card, state) {
        const get = s => card.querySelector(s), cutoff = heatCutoff(row, state.overall), unit = row.valueUnit ?? "";
        const label = row.custom ? "Custom" : "Default";
        const enteredValue = row.custom && row.unit === "value";
        const percentile = row.custom ? row.percentile : state.overall;
        const rank = enteredValue ? "" : " " + heatPercentileLabel(percentile);
        let estimate = "";
        if (!enteredValue && cutoff !== null) {
            const stats = row.stats;
            if (stats.estimated) {
                estimate = ` · estimated from ${stats.validSampleCount.toLocaleString()} valid ${stats.validSampleCount === 1 ? "pixel" : "pixels"}`;
            } else if (stats.sampleMinimum !== stats.sampleMaximum && stats.histogram.integerBinWidth !== 1 &&
                ![0, 5, 50, 95, 100].includes(percentile)) {
                estimate = " · estimated from the histogram";
            }
        }
        get(".raster-histogram-summary-name").textContent = row.label;
        const open = state.openKey === row.key;
        const waiting = row.included || open ? "Waiting for histogram" : "";
        const detail = cutoff === null ? row.failure ?? (row.stats ? "No valid values" : waiting) :
            (row.custom && row.atMost ? "≤ " : "≥ ") + formatHistogramMagnitude(cutoff, 17, unit) + estimate;
        get(".raster-histogram-summary-status").textContent = row.analysisRestriction ||
            [row.included ? "" : "Excluded", label + rank, detail].filter(Boolean).join(" · ");
        const check = get('[type="checkbox"]'); check.checked = row.included;
        check.disabled = get(".raster-histogram-summary-select").disabled = Boolean(row.analysisRestriction);
        check.setAttribute("aria-label", ["Include " + row.label, row.analysisRestriction].filter(Boolean).join(" · "));
        get(".raster-histogram-summary-select").setAttribute("aria-expanded", String(open));
        get(".heat-detail").hidden = !open;
        if (!open) return;
        get('[data-mode="overall"]').setAttribute("aria-pressed", String(!row.custom));
        get('[data-mode="custom"]').setAttribute("aria-pressed", String(row.custom));
        get(".heat-custom").hidden = !row.custom;
        get(".heat-unit").value = row.unit; get(".heat-direction").value = row.atMost ? "le" : "ge";
        get(".heat-unit-label").textContent = row.unit === "value" ? "Layer value" + (unit ? " (" + unit + ")" : "") : "Percentile";
        const range = get('[type="range"]'), number = get('[type="number"]');
        for (const input of [range, number]) {
            input.setAttribute("aria-label", row.label + " · " + get(".heat-unit-label").textContent);
        }
        range.min = row.unit === "value" ? row.stats?.sampleMinimum ?? 0 : 0;
        range.max = row.unit === "value" ? row.stats?.sampleMaximum ?? 1 : 100;
        range.step = row.unit === "percentile" ? "0.1" : "any";
        range.disabled = row.unit === "value" && !row.stats?.validSampleCount;
        if (row.unit === "percentile") { number.min = 0; number.max = 100; number.step = "0.1"; }
        else { number.removeAttribute("min"); number.removeAttribute("max"); number.step = "any"; }
        range.value = row[row.unit] ?? 0;
        if (number !== this.doc.activeElement) number.value = row[row.unit] ?? "";
        if (row.stats?.validSampleCount) {
            if (!this.chart) this.chart = this.mountChart(get(".heat-chart"), row);
            this.chart.controls.redraw();
        }
    }

    /** Update the elapsed clock on the map and show the last completed calculation's duration in both bars.
     * @param {number|null} start Monotonic start time in milliseconds, or null after completion or cancellation.
     * @param {number|null} previousMs Duration of the previous displayed calculation, if available.
     * @return {void}
     */
    showUpdateTime(start, previousMs) {
        if (start === this.timingStart && previousMs === this.previousDuration) return;
        this.timingStart = start; this.previousDuration = previousMs;
        clearInterval(this.timingInterval);
        const previous = previousMs === null ? "" : "Last update took " +
            (previousMs < 1000 ? "under 1 s" : Math.round(previousMs / 1000) + " s");
        const update = () => {
            const elapsed = start === null ? "" : Math.floor((performance.now() - start) / 1000) + " s elapsed";
            const text = [elapsed, previous].filter(Boolean).join(" · ");
            for (const {timing} of this.bars) timing.textContent = text;
            this.get("heat-map-progress-time").textContent = elapsed;
        };
        update();
        this.timingInterval = start === null ? null : setInterval(update, 1000);
    }

    /** Show progress or an error in both mode bars and list layers in map order in the open cutoff panel.
     * Errors use the timing line so the map keeps its height when a long dataset name wraps.
     * @param {import("./heat-map-controller.js").HeatMapController} state Current cutoffs, map mode and displayed result. @return {void} */
    render(state) {
        this.state = state;
        const by = this.get, included = state.rows.filter(row => row.included).length;
        const updating = state.active && state.updateStartedAt !== null;
        const restyling = state.shown && state.shown === state.result;
        by("heat-map-progress").hidden = !updating || state.navigating || Boolean(restyling);
        if (updating) by("heat-map-progress-stage").textContent = state.message;
        const message = updating && state.shown ? state.message + " · Showing the previous result" : state.message;
        by("open-heat-map").hidden = !state.available;
        const summary = included ? included + (included === 1 ? " raster included" : " rasters included") : "";
        for (const {bar, editButton, summary: count, status} of this.bars) {
            bar.hidden = !state.active;
            editButton.hidden = state.panel;
            count.textContent = summary;
            status.classList.toggle("is-error", state.error);
            if (status.textContent !== message) {
                status.textContent = message;
                status.title = message;
            }
        }
        this.showUpdateTime(state.updateStartedAt, state.shown && !state.error ? state.lastUpdateMs : null);
        by("heat-error").hidden = !state.error;
        if (state.error) by("heat-error").textContent = state.message;
        by("heat-retry").hidden = !state.error;
        const panelRows = state.panel && state.active ? new Set(state.rows) : null;
        if (this.chart && (!panelRows?.has(this.chart.row) || this.chart.row.key !== state.openKey)) {
            this.chart.dispose();
            this.chart = null;
        }
        if (!panelRows) {
            clearTimeout(this.minimumTimer);
            this.minimumTimer = null;
            return;
        }
        by("heat-overall").value = state.overall;
        const percentile = heatPercentileLabel(state.overall) + " or higher";
        by("heat-percentile-label").textContent = percentile;
        by("heat-overall").setAttribute("aria-valuetext", percentile);
        if (by("heat-overall-number") !== this.doc.activeElement) by("heat-overall-number").value = state.overall;
        this.syncMinimum(included, state.minimum);
        by("heat-empty").hidden = state.rows.length > 0;
        const showAll = by("heat-show-all"), hideAll = by("heat-hide-all");
        const focused = this.doc.activeElement;
        showAll.disabled = !state.rows.some(row => !row.analysisRestriction && !row.included);
        hideAll.disabled = included === 0;
        if (focused === showAll && showAll.disabled && !hideAll.disabled) hideAll.focus();
        if (focused === hideAll && hideAll.disabled && !showAll.disabled) showAll.focus();
        const list = by("heat-layers");
        for (const [row, card] of this.cards) if (!panelRows.has(row)) { card.remove(); this.cards.delete(row); }
        state.rows.forEach((row, index) => {
            let card = this.cards.get(row);
            if (!card) { card = this.makeRow(row); this.cards.set(row, card); }
            if (list.children[index] !== card) list.insertBefore(card, list.children[index] ?? null);
            this.showRow(row, card, state);
        });
    }
}

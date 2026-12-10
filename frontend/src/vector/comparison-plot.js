/** Plot the selected fields against a shared X axis in Compare features. */
import { createChartTooltip, createSvgElement } from "../charts/chart-presentation.js";
import { appendPlotHeightControl, appendPlotStatisticsControl, COMPARISON_HEIGHT, showFieldStatistics } from "./comparison-plot-controls.js";
import { summarizeSelectedField } from "./field-statistics.js";
import { renderVectorFieldChart, VECTOR_PLOT_RANGE_MESSAGE } from "./plot-panel.js";
import { VectorLayerBenchmarks } from "./plot-statistics.js";

/** @typedef {import("./inspection-observation.js").VectorInspectionObservation} Observation */
/** @typedef {{sourceIndex:number,observation:Observation,xLabel:string,xValue:number|bigint|string|boolean|null,yValue:number|bigint|null}} ComparisonPoint */
/** @typedef {{field:string,points:ComparisonPoint[],finiteCount:number}} FieldPlot */
/**
 * @typedef {Object} ComparisonPresentation
 * @property {FieldPlot[]} plots One field per chart on the current page, sharing all available X coordinates.
 * @property {ReadonlyArray<Observation>} observations Full selection, in original order, including missing X or Y.
 * @property {string} xLabel Name of the chosen X field or Feature order.
 * @property {"numeric"|"ordinal"} xScale Coordinate semantics established by the selection owner.
 * @property {boolean} descending Whether the horizontal numeric scale runs right to left.
 * @property {boolean} connected Connect adjacent readings when X is numeric.
 * @property {number} width Width of the visible plot host in CSS pixels.
 * @property {(observation:Observation,index:number)=>string} labelFeature Display identity of the original observation.
 * @property {(field:string)=>string} [fieldLabel] Field display name, with units when available.
 * @property {(observation:Observation,field:string,value:number|bigint)=>string} [formatValue] Display the exact Y reading and its source's unit.
 */
/**
 * @typedef {Object} PlotCard
 * @property {HTMLElement} root Mounted section for the field.
 * @property {HTMLElement} title Field name and known unit.
 * @property {HTMLElement} count Current plotted/selected feature counts.
 * @property {SVGSVGElement} chart SVG of the currently rendered points.
 * @property {HTMLDivElement} menu Anchored selection and whole-layer statistics.
 * @property {HTMLElement} note Missing or unrepresentable data message.
 * @property {HTMLElement} meanNote Readable mean-guide results.
 * @property {ReturnType<typeof createChartTooltip>} tooltip Point inspection popover.
 * @property {FieldPlot} plot Current field readings.
 * @property {ReturnType<typeof renderVectorFieldChart>} rendered Current mark identities and guide coordinates.
 * @property {SVGGElement|null} guides Current horizontal mean lines.
 */

/** Retain independent plot heights, source benchmarks and chart controls across comparison edits. */
export class ComparisonPlotsView {
    /** Connect the chart host to original feature identities and their layer statistics.
     * @param {Object} options Comparison presentation dependencies.
     * @param {Document} options.documentContext Document containing the inspection dock.
     * @param {HTMLElement} options.host Element containing only the comparison's chart cards.
     * @param {import("./plot-statistics.js").DescribeStatisticsSource} options.describeStatisticsSource Look up the original source and numeric schema of one retained vector layer.
     * @param {(sourceIndex:number,field:string)=>void} options.onSelect Highlight a reading in the comparison.
     */
    constructor({documentContext, host, describeStatisticsSource, onSelect}) {
        this.document = documentContext;
        this.host = host;
        this.onSelect = onSelect;
        this.benchmarks = new VectorLayerBenchmarks(describeStatisticsSource, () => this.#showStatistics());
        /** @type {Map<string,PlotCard>} Mounted plots in display order. */
        this.cards = new Map();
        /** @type {Map<string,number>} This comparison's remembered field heights. */
        this.heights = new Map();
        /** @type {Map<string,Set<string>>} Fields that have requested statistics, with their visible layer means. */
        this.statistics = new Map();
        /** @type {Map<string,ReturnType<typeof summarizeSelectedField>>} Summaries of the current full selection. */
        this.selectionSummaries = new Map();
        /** @type {import("./plot-statistics.js").PlotLayerResult[]} Source readouts with unambiguous display names. */
        this.layers = [];
        /** @type {ComparisonPresentation|null} */
        this.state = null;
        /** @type {number|null} */
        this.selected = null;
    }

    /** Render the requested page without losing per-field sizes or changing the selected feature.
     * @param {ComparisonPresentation} state Current chart fields, sorting and full selection.
     * @return {void}
     */
    render(state) {
        if (this.state?.observations !== state.observations) this.selectionSummaries.clear();
        this.state = state;
        const fields = new Set(state.plots.map(plot => plot.field));
        for (const [field, card] of this.cards) {
            if (fields.has(field)) continue;
            card.root.remove();
            this.cards.delete(field);
        }
        for (const [index, plot] of state.plots.entries()) {
            let card = this.cards.get(plot.field);
            if (!card) {
                card = this.#createCard(plot);
                this.cards.set(plot.field, card);
            }
            if (this.host.children[index] !== card.root) this.host.insertBefore(card.root, this.host.children[index] ?? null);
            card.plot = plot;
            this.#draw(card);
        }
        this.#requestStatistics();
    }

    /** Build accessible field controls once so a chart redraw preserves their focus.
     * @param {FieldPlot} plot Field whose readings and statistics this section displays.
     * @return {PlotCard} Detached card ready for measurement after mounting in the host.
     */
    #createCard(plot) {
        const doc = this.document;
        const root = doc.createElement("section");
        root.className = "comparison-plot";
        root.setAttribute("data-field", plot.field);
        const heading = doc.createElement("div");
        heading.className = "comparison-plot-heading";
        const title = doc.createElement("h3");
        title.className = "comparison-plot-title";
        const count = doc.createElement("span");
        count.className = "comparison-plot-count";
        heading.append(title, count);
        const menu = appendPlotStatisticsControl(heading, plot.field, () => {
            if (!this.statistics.has(plot.field)) this.statistics.set(plot.field, new Set());
            this.#requestStatistics();
        });
        const chart = createSvgElement(doc, "svg", {class:"comparison-plot-chart", role:"group"});
        const note = doc.createElement("p");
        note.className = "comparison-plot-note";
        const meanNote = doc.createElement("p");
        meanNote.className = "comparison-plot-mean-note";
        root.append(heading, chart, note, meanNote);
        const tooltip = createChartTooltip(doc, root);
        const card = {root, title, count, menu, chart, note, meanNote, tooltip, plot, rendered:null, guides:null};
        appendPlotHeightControl(root, plot.field, this.heights.get(plot.field) ?? COMPARISON_HEIGHT.initial, height => {
            this.heights.set(plot.field, height);
            this.#draw(card);
            this.#drawGuides(card);
        });
        return card;
    }

    /** Draw one Y field with the same ordered X positions as its peers and its own Y scale.
     * @param {PlotCard} card Mounted card, including the latest points and field name.
     * @return {void}
     */
    #draw(card) {
        const {plot, chart} = card;
        const state = this.state;
        const title = state.fieldLabel?.(plot.field) ?? plot.field;
        const fullCount = state.observations.length;
        card.title.textContent = title;
        card.count.textContent = plot.finiteCount.toLocaleString() + " of " + fullCount.toLocaleString()
            + (fullCount === 1 ? " feature plotted" : " features plotted");
        const active = this.document.activeElement;
        const focused = chart.contains(active) ? active.getAttribute("data-source-index") : null;
        chart.replaceChildren();
        card.tooltip.hide();
        card.rendered = null;
        card.guides = null;
        if (plot.finiteCount) {
            chart.removeAttribute("hidden");
            const height = this.heights.get(plot.field) ?? COMPARISON_HEIGHT.initial;
            /** Describe exact X and Y readings and the identity selected through the mark.
             * @param {ComparisonPoint} point Feature at this shared X position.
             * @return {string} Multiline tooltip and accessible description.
             */
            const describe = point => {
                const identity = state.labelFeature(point.observation, point.sourceIndex);
                const y = state.formatValue?.(point.observation, plot.field, point.yValue) ?? String(point.yValue);
                return identity + "\n" + state.xLabel + " · " + point.xLabel + "\n" + title + " · " + y;
            };
            card.rendered = renderVectorFieldChart({
                documentContext:this.document, chart, points:plot.points, xScale:state.xScale,
                chartType: state.connected && state.xScale === "numeric" ? "line" : "scatter",
                xReverse: state.xScale === "numeric" && state.descending,
                width: chart.clientWidth || state.width || undefined, height, horizontalTicks:true,
                xTickLabelLimit: 12, axisFontSize: 11, yAxisLabelPosition:"top", pointSize:8,
                xAxisLabel:state.xLabel, yAxisLabel:"", ariaLabel:title + " by " + state.xLabel,
                pointAccessibleLabel:describe, pointTooltip:describe,
                onInspect: value => value?.point ? card.tooltip.show(describe(value.point)) : card.tooltip.hide(),
                onPointSelect: point => this.onSelect(point.sourceIndex, plot.field),
            });
        }
        const message = !plot.finiteCount ? "No selected features have values for both axes." :
            !card.rendered ? VECTOR_PLOT_RANGE_MESSAGE : "";
        card.note.textContent = message;
        card.note.hidden = !message;
        if (!card.rendered) {
            chart.setAttribute("hidden", "");
            return;
        }
        for (const {circle,point} of card.rendered.pointElements) {
            circle.setAttribute("data-source-index", String(point.sourceIndex));
            this.#highlight(circle, point.sourceIndex);
            if (focused === String(point.sourceIndex)) circle.focus({preventScroll:true});
        }
    }

    /** Mark a reading as selected based on its original inspection index.
     * @param {SVGElement} mark Selectable point.
     * @param {number} index Original feature position.
     * @return {void}
     */
    #highlight(mark, index) {
        const selected = index === this.selected;
        mark.classList.toggle("is-selected", selected);
        mark.setAttribute("aria-pressed", String(selected));
    }

    /** Highlight the same original observation in every visible field plot.
     * @param {number|null} sourceIndex Original feature position, or null to clear the highlight.
     * @return {void}
     */
    select(sourceIndex) {
        this.selected = sourceIndex;
        for (const card of this.cards.values()) {
            for (const {circle, point} of card.rendered?.pointElements ?? []) this.#highlight(circle, point.sourceIndex);
        }
    }

    /** Reveal a feature chosen in Values and focus its mark in the preferred field when available.
     * @param {number} sourceIndex Original feature position.
     * @param {string|null} field Preferred Y field.
     * @return {boolean} Whether a visible plot contains a mark for the feature.
     */
    focusSelected(sourceIndex, field) {
        const preferred = this.cards.get(field);
        const cards = [...this.cards.values()];
        if (preferred) {
            cards.splice(cards.indexOf(preferred), 1);
            cards.unshift(preferred);
        }
        for (const card of cards) {
            const mark = card.rendered?.pointElements.find(({point}) => point.sourceIndex === sourceIndex);
            if (!mark) continue;
            mark.circle.focus({preventScroll:true});
            mark.circle.scrollIntoView({block:"nearest", inline:"nearest"});
            return true;
        }
        return false;
    }

    /** Start or reuse only the fields that have requested original-layer benchmarks. @return {void} */
    #requestStatistics() {
        const fields = [...this.cards.keys()].filter(field => this.statistics.has(field));
        this.benchmarks.update(this.state.observations, fields);
        this.#showStatistics();
    }

    /** Update readouts and guides without redrawing points or dispatching a calculation. @return {void} */
    #showStatistics() {
        const layers = this.benchmarks.results;
        const names = new Map();
        for (const layer of layers) names.set(layer.label, (names.get(layer.label) ?? 0) + 1);
        this.layers = layers.map(layer => names.get(layer.label) === 1
            ? layer : {...layer, label:layer.label + " · " + layer.id});
        for (const [field,card] of this.cards) {
            const guides = this.statistics.get(field);
            if (!guides) continue;
            if (!this.selectionSummaries.has(field)) {
                this.selectionSummaries.set(field, summarizeSelectedField(this.state.observations, field));
            }
            showFieldStatistics(card.menu, field, this.selectionSummaries.get(field), this.layers, guides, (id, checked) => {
                if (checked) guides.add(id);
                else guides.delete(id);
                this.#drawGuides(card);
            });
            this.#drawGuides(card);
        }
    }

    /** Draw visible original-layer means and explain any that cannot fit the selected Y range.
     * @param {PlotCard} card Field plot to annotate.
     * @return {void}
     */
    #drawGuides(card) {
        card.guides?.remove();
        card.guides = null;
        const notes = [];
        const selected = this.statistics.get(card.plot.field);
        if (selected?.size && card.rendered) {
            const lines = createSvgElement(this.document, "g", {"aria-hidden":"true", "pointer-events":"none"});
            for (const layer of this.layers) {
                if (!selected.has(layer.id) || !("summaries" in layer)) continue;
                const summary = layer.summaries.find(row => row.field === card.plot.field);
                if (!summary?.count) continue;
                const guide = card.rendered.horizontalGuide(summary.mean);
                const name = "Whole-layer mean · " + layer.label + " · " + String(summary.mean);
                notes.push(guide ? name : name + " (outside plot range)");
                if (guide) lines.append(createSvgElement(this.document, "line", {
                    class:"comparison-plot-mean-guide", x1:guide.x1, x2:guide.x2, y1:guide.y, y2:guide.y,
                }));
            }
            card.chart.insertBefore(lines, card.chart.querySelector("defs"));
            card.guides = lines;
        }
        card.meanNote.textContent = notes.join("\n");
        card.meanNote.hidden = !notes.length;
    }

    /** Release displayed cards and pending source reads while remembering field sizes and guide choices.
     * @param {boolean} [awaitingLayers=false] Keep pending reads until a replacement selection identifies its sources.
     * @return {void}
     */
    clear(awaitingLayers = false) {
        this.benchmarks.update([], [], awaitingLayers);
        this.cards.clear();
        this.layers = [];
        this.selectionSummaries.clear();
        this.host.replaceChildren();
        this.state = null;
    }

    /** Release original-source requests and all state when the comparison is destroyed. @return {void} */
    destroy() {
        this.clear();
        this.benchmarks.destroy();
        this.heights.clear();
        this.statistics.clear();
    }
}

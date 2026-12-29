/** Plot the selected fields against a shared X axis in Compare features. */
import { createChartTooltip, createSvgElement } from "../charts/chart-presentation.js";
import { appendPlotHeightControl, appendPlotStatisticsControl, COMPARISON_HEIGHT, formatPlotStatistic, showFieldStatistics, showMeanChoices } from "./comparison-plot-controls.js";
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
 * @property {number} rangeCount Features in the displayed range before excluding missing values.
 * @property {string} xLabel Name of the chosen X field or Feature order.
 * @property {"numeric"|"ordinal"} xScale Coordinate semantics established by the selection owner.
 * @property {boolean} descending Whether the horizontal numeric scale runs right to left.
 * @property {boolean} connected Connect adjacent readings when X is numeric.
 * @property {number} width Width of the visible plot host in CSS pixels.
 * @property {boolean} [compactPlot] Fit a short desktop dock unless the user resized the field.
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
 * @property {(height:number)=>void} showHeight Keep the grip and slider aligned with the plotted height.
 * @property {HTMLDivElement} statistics Inline selection and whole-layer statistics.
 * @property {HTMLDivElement} meanChoices Always-visible whole-layer mean switches.
 * @property {HTMLElement} note Missing or unrepresentable data message.
 * @property {HTMLElement} meanNote Readable mean-guide results.
 * @property {HTMLDivElement} footer Local inspection controls below this field's height grip.
 * @property {HTMLDivElement} summary Compact readout when another graph owns the editable label.
 * @property {HTMLElement} reading Selected feature and this field's value.
 * @property {HTMLButtonElement} zoom Zoom the main map to the highlighted feature.
 * @property {ReturnType<typeof createChartTooltip>} tooltip Point inspection popover.
 * @property {FieldPlot} plot Current field readings.
 * @property {ReturnType<typeof renderVectorFieldChart>} rendered Current mark identities and guide coordinates.
 * @property {SVGGElement|null} guides Current horizontal mean lines.
 * @property {SVGElement|null} halo Outer ring identifying the selected feature above the other marks.
 */

/** Retain independent plot heights, source benchmarks and chart controls across comparison edits. */
export class ComparisonPlotsView {
    /** Connect the chart host to original feature identities and their layer statistics.
     * @param {Object} options Comparison presentation dependencies.
     * @param {Document} options.documentContext Document containing the inspection dock.
     * @param {HTMLElement} options.host Element containing only the comparison's chart cards.
     * @param {import("./plot-statistics.js").DescribeStatisticsSource} options.describeStatisticsSource Look up the original source and numeric schema of one retained vector layer.
     * @param {(sourceIndex:number,field:string)=>void} options.onSelect Highlight a reading in the comparison.
     * @param {()=>void} [options.onZoom] Fit the currently highlighted original feature.
     */
    constructor({documentContext, host, describeStatisticsSource, onSelect, onZoom}) {
        this.document = documentContext;
        this.host = host;
        this.onSelect = onSelect;
        this.onZoom = onZoom;
        this.benchmarks = new VectorLayerBenchmarks(describeStatisticsSource, () => this.#showStatistics());
        /** @type {Map<string,PlotCard>} Mounted plots in display order. */
        this.cards = new Map();
        /** @type {Map<string,number>} This comparison's remembered field heights. */
        this.heights = new Map();
        /** @type {Set<string>} Fields with an expanded statistics table. */
        this.expanded = new Set();
        /** @type {Map<string,Set<string>>} Independently selected layer means for each field. */
        this.meanSources = new Map();
        /** @type {Map<string,string>} IDs and distinct display labels of the sources in the current selection. */
        this.sourceLabels = new Map();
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
        const newSelection = this.state?.observations !== state.observations;
        if (newSelection) {
            this.selectionSummaries.clear();
            this.sourceLabels.clear();
            for (const {sourceId,layerLabel} of state.observations) this.sourceLabels.set(sourceId, layerLabel);
            const counts = new Map();
            for (const label of this.sourceLabels.values()) counts.set(label, (counts.get(label) ?? 0) + 1);
            for (const [id,label] of this.sourceLabels) {
                if (counts.get(label) > 1) this.sourceLabels.set(id, label + " · " + id);
            }
        }
        this.state = state;
        const fields = new Set(state.plots.map(plot => plot.field));
        for (const [field, card] of this.cards) {
            if (fields.has(field)) continue;
            card.root.remove();
            this.cards.delete(field);
        }
        for (const [index, plot] of state.plots.entries()) {
            let card = this.cards.get(plot.field);
            const existing = Boolean(card);
            if (!card) {
                card = this.#createCard(plot);
                this.cards.set(plot.field, card);
            }
            if (!existing || newSelection) {
                const field = plot.field;
                if (!this.meanSources.has(field)) this.meanSources.set(field, new Set());
                const selected = this.meanSources.get(field);
                showMeanChoices(card.meanChoices, this.sourceLabels, selected, (id, checked) => {
                    if (checked) selected.add(id);
                    else selected.delete(id);
                    this.#requestStatistics();
                });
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
        const statistics = appendPlotStatisticsControl(root, heading, plot.field, this.expanded.has(plot.field), open => {
            if (open) this.expanded.add(plot.field);
            else this.expanded.delete(plot.field);
            this.#requestStatistics();
        });
        const meanChoices = doc.createElement("div");
        meanChoices.className = "comparison-plot-mean-choices";
        const chart = createSvgElement(doc, "svg", {class:"comparison-plot-chart", role:"group"});
        const note = doc.createElement("p");
        note.className = "comparison-plot-note";
        const meanNote = doc.createElement("p");
        meanNote.className = "comparison-plot-mean-note";
        const plotArea = doc.createElement("div");
        plotArea.className = "comparison-plot-area";
        plotArea.append(chart);
        root.append(heading, meanChoices, statistics, plotArea, note, meanNote);
        const tooltip = createChartTooltip(doc, plotArea);
        // The point's focus handler has populated the reading before focusin.
        // Reveal the mark last so it remains visible even for a very tall reading.
        chart.addEventListener("focusin", () => {
            const mark = doc.activeElement;
            // Keep the point under a pressed pointer until the click completes.
            if (mark.getAttribute("data-source-index") === null || mark.matches(":active")) return;
            tooltip.element.scrollIntoView({block:"nearest", inline:"nearest"});
            mark.scrollIntoView({block:"nearest", inline:"nearest"});
        });
        const footer = doc.createElement("div");
        footer.setAttribute("class", "comparison-graph-reading");
        const summary = doc.createElement("div");
        summary.className = "comparison-reading";
        const reading = doc.createElement("span");
        const zoom = doc.createElement("button");
        zoom.type = "button";
        zoom.className = "histogram-text-action";
        zoom.textContent = "Zoom to feature";
        zoom.setAttribute("aria-controls", "map");
        zoom.addEventListener("click", () => this.onZoom?.());
        summary.append(reading, zoom);
        footer.append(summary);
        const showHeight = appendPlotHeightControl(root, plot.field, height => {
            if (height === null) this.heights.delete(plot.field);
            else this.heights.set(plot.field, height);
            this.#draw(card);
            this.#drawGuides(card);
        });
        const card = {root, title, count, statistics, meanChoices, chart, note, meanNote, tooltip, plot,
            footer, summary, reading, zoom, showHeight, rendered:null, guides:null, halo:null};
        root.append(footer);
        return card;
    }

    /** Place the editable point readout under its graph and identify the same feature under the other graphs.
     * @param {HTMLElement} detail Editable ID, exact readings and actions for the active field.
     * @param {string|null} field Most recently picked measurement.
     * @param {number|null} index Selected source row, or null before picking a point.
     * @param {boolean} busy Whether a zoom to this feature is in progress.
     * @return {void}
     */
    showFeatureReading(detail, field, index, busy) {
        const active = this.cards.get(field) ?? this.cards.get(this.state?.plots[0]?.field);
        for (const card of this.cards.values()) {
            card.summary.hidden = card === active;
            if (card === active) {
                if (detail.parentElement !== card.footer) card.footer.append(detail);
                continue;
            }
            const observation = index === null ? null : this.state.observations[index];
            const hasPoint = index !== null && card.rendered?.pointElements.some(({point}) => point.sourceIndex === index);
            card.zoom.disabled = !hasPoint || busy;
            card.reading.textContent = observation
                ? "Feature " + this.state.labelFeature(observation, index) + " · " + (hasPoint
                    ? this.state.formatValue(observation, card.plot.field, observation.properties[card.plot.field])
                    : "No plotted point")
                : "Select a point to inspect a feature.";
        }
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
        card.halo = null;
        const height = this.heights.get(plot.field) ?? (state.compactPlot ? COMPARISON_HEIGHT.min : COMPARISON_HEIGHT.initial);
        card.showHeight(height);
        if (plot.finiteCount) {
            chart.removeAttribute("hidden");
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
                xTickLabelLimit:12, axisFontSize:11, yTickCount:Math.max(3, Math.round((height - 50) / 52)), pointSize:8,
                yAxisLabelPosition:"top",
                xAxisLabel:state.xLabel, yAxisLabel:"", ariaLabel:title + " by " + state.xLabel,
                pointAccessibleLabel:describe, pointTooltip:describe,
                /** Keep the reading on the side of the point with more space in the plot.
                 * @param {{point:ComparisonPoint|null}|null} value Inspected mark or line, or null on dismissal.
                 * @return {void}
                 */
                onInspect: value => {
                    if (!value?.point) {
                        card.tooltip.hide();
                        return;
                    }
                    const {y} = card.rendered.horizontalGuide(value.point.yValue);
                    const chartHeight = Number(chart.getAttribute("viewBox").split(" ")[3]);
                    card.tooltip.element.style.top = 100 * y / chartHeight + "%";
                    card.tooltip.element.classList.toggle("above-point", y > chartHeight / 2);
                    card.tooltip.show(describe(value.point));
                },
                onPointSelect: point => this.onSelect(point.sourceIndex, plot.field),
            });
        }
        const emptyMessage = state.rangeCount < fullCount
            ? "No features in this range have values for both axes. Choose another range or plot all features."
            : "No selected features have values for both axes.";
        const message = !plot.finiteCount ? emptyMessage :
            !card.rendered ? VECTOR_PLOT_RANGE_MESSAGE : "";
        card.note.textContent = message;
        card.note.hidden = !message;
        if (!card.rendered) {
            chart.setAttribute("hidden", "");
            return;
        }
        for (const {circle,point} of card.rendered.pointElements) {
            circle.setAttribute("data-source-index", String(point.sourceIndex));
            if (focused === String(point.sourceIndex)) circle.focus({preventScroll:true});
        }
        this.#highlight(card);
    }

    /** Highlight the same feature in each graph, with a visible ring even among overlapping points.
     * @param {PlotCard} card Chart to update without changing its plotted coordinates.
     * @return {void}
     */
    #highlight(card) {
        card.halo?.remove();
        card.halo = null;
        for (const {circle, point} of card.rendered?.pointElements ?? []) {
            const selected = point.sourceIndex === this.selected;
            circle.classList.toggle("is-selected", selected);
            circle.setAttribute("aria-pressed", String(selected));
            if (selected) {
                card.halo = createSvgElement(this.document, "circle", {class:"comparison-plot-halo",
                    cx:circle.getAttribute("cx"), cy:circle.getAttribute("cy"), r:7.2, "aria-hidden":"true"});
                card.chart.append(card.halo);
            }
        }
    }

    /** Highlight the same original observation in every visible field plot.
     * @param {number|null} sourceIndex Original feature position, or null to clear the highlight.
     * @return {void}
     */
    select(sourceIndex) {
        if (this.selected === sourceIndex) return;
        this.selected = sourceIndex;
        for (const card of this.cards.values()) this.#highlight(card);
    }

    /** Reveal a table feature and its reading, prioritizing the mark if the panel cannot fit both.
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
            return true;
        }
        return false;
    }

    /** Request benchmarks only for an expanded table or a mean enabled for a current source. @return {void} */
    #requestStatistics() {
        const fields = [...this.cards.keys()].filter(field => this.expanded.has(field) ||
            [...this.meanSources.get(field)].some(id => this.sourceLabels.has(id)));
        this.benchmarks.update(this.state.observations, fields);
        this.#showStatistics();
    }

    /** Update readouts and guides without redrawing points or dispatching a calculation. @return {void} */
    #showStatistics() {
        this.layers = this.benchmarks.results.map(layer => ({...layer, label:this.sourceLabels.get(layer.id)}));
        for (const [field,card] of this.cards) {
            if (this.expanded.has(field)) {
                if (!this.selectionSummaries.has(field)) {
                    this.selectionSummaries.set(field, summarizeSelectedField(this.state.observations, field));
                }
                showFieldStatistics(card.statistics, field, this.selectionSummaries.get(field), this.layers);
            }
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
        const selected = this.meanSources.get(card.plot.field);
        if (selected?.size) {
            const lines = createSvgElement(this.document, "g", {"aria-hidden":"true", "pointer-events":"none"});
            for (const layer of this.layers) {
                if (!selected.has(layer.id)) continue;
                const prefix = this.layers.length > 1 ? layer.label + " · " : "";
                if (!("summaries" in layer)) {
                    notes.push(prefix + ("message" in layer ? layer.message : "Reading whole-layer mean…"));
                    continue;
                }
                const summary = layer.summaries.find(row => row.field === card.plot.field);
                if (!summary?.count) {
                    notes.push(prefix + "No whole-layer mean is available for this field.");
                    continue;
                }
                const guide = card.rendered?.horizontalGuide(summary.mean);
                const name = prefix + "Whole-layer mean " + formatPlotStatistic(summary.mean);
                if (!guide) {
                    notes.push(name + (card.rendered ? " (outside plot range)" : " (no plotted values)"));
                    continue;
                }
                lines.append(createSvgElement(this.document, "line", {
                    class:"comparison-plot-mean-guide", x1:guide.x1, x2:guide.x2, y1:guide.y, y2:guide.y,
                }));
                if (this.layers.length === 1) {
                    lines.removeAttribute("aria-hidden");
                    lines.setAttribute("role", "img");
                    lines.setAttribute("aria-label", name);
                    const caption = createSvgElement(this.document, "text", {class:"comparison-plot-mean-label",
                        x:guide.x2 - 3, y:guide.y < 30 ? guide.y + 14 : guide.y - 5, "text-anchor":"end"}, name);
                    lines.append(caption);
                } else notes.push(name);
            }
            if (lines.children.length) {
                card.chart.insertBefore(lines, card.chart.querySelector("defs"));
                card.guides = lines;
            }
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
        this.expanded.clear();
        this.meanSources.clear();
        this.sourceLabels.clear();
    }
}

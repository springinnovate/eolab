/** Local axes and debounced sample recounts for a single continuous raster chart. */
import { createHistogramAxis } from "./histogram-axis-scale.js";
import { formatHistogramMagnitude, HISTOGRAM_PLOT_HEIGHT } from "./histogram-axes.js";
import { HistogramRangeNavigator } from "./histogram-range-navigator.js";
import { histogramValueRange } from "./histogram-bins.js";

/** @typedef {import("./histogram-bins.js").HistogramBins} HistogramBins */
/** @typedef {ReturnType<typeof createHistogramAxis>} HistogramAxis */

/** Keep the displayed bins, value axis, and bar heights together across asynchronous edits. */
export class ContinuousHistogramControls {
    /** Create a full-range chart and restore any range retained by this layer.
     * @param {Document} doc Owning document.
     * @param {{histogram:HistogramBins,validSampleCount:number}} statistics Full distribution and sample size.
     * @param {string} valueUnit Display unit of the sampled raster band.
     * @param {{scale?:"auto"|"linear"|"log",range?:number[]|null}} state Per-layer scale choice and zoom interval.
     *     Defaults to Auto, which chooses a scale for each displayed range.
     * @param {(range:number[],signal:AbortSignal)=>Promise<HistogramBins>} loadWindow Recount this source and area.
     * @param {(bins:HistogramBins,axes:{x:HistogramAxis,y:HistogramAxis})=>void} draw Paint bins with current colors and markers.
     */
    constructor(doc, statistics, valueUnit, state, loadWindow, draw) {
        this.state = state;
        this.state.scale ??= "auto";
        this.valueUnit = valueUnit;
        this.document = doc;
        this.enabled = true;
        this.scaleButtons = [];
        this.full = statistics.histogram;
        this.total = statistics.validSampleCount;
        this.bins = this.full;
        this.valueAxis = createHistogramAxis({...this.full, total: this.total});
        this.heightAxis = this.#barHeightAxis();
        this.loadWindow = loadWindow;
        this.draw = draw;
        this.request = null;
        this.navigator = new HistogramRangeNavigator(doc, this.full, valueUnit, range => this.setValueWindow(range), () => this.#cancel());
        this.binWidth = doc.createElement("span");
        this.binWidth.className = "histogram-bin-width";
        this.#select();
        if (this.request) this.redraw();
    }

    /** Show the sample size, bin width and scale choices, including the scale selected by Auto.
     * @return {HTMLDivElement} Chart toolbar with the current sample metadata and scale buttons.
     */
    createChartToolbar() {
        const toolbar = this.document.createElement("div");
        toolbar.className = "histogram-chart-toolbar";
        const pixelCount = this.document.createElement("span");
        pixelCount.className = "histogram-sample-count";
        pixelCount.textContent = `${this.total.toLocaleString()} sampled pixels · `;
        pixelCount.append(this.binWidth);
        const group = this.document.createElement("div");
        group.className = "histogram-bar-height-scale";
        group.setAttribute("role", "group");
        group.setAttribute("aria-label", "Bar height scale");
        const label = this.document.createElement("span");
        label.textContent = "Sampled pixels (%)";
        group.append(label);
        for (const [value, caption] of [["linear", "Linear"], ["log", "Log"], ["auto", "Auto"]]) {
            const button = this.document.createElement("button");
            button.type = "button";
            button.className = "secondary-button";
            button.value = value;
            button.textContent = caption;
            button.addEventListener("click", () => {
                if (!this.enabled) return;
                this.state.scale = value;
                this.heightAxis = this.#barHeightAxis();
                this.#updateScaleButtons();
                this.redraw();
            });
            this.scaleButtons.push(button);
            group.append(button);
        }
        this.#updateScaleButtons();
        toolbar.append(pixelCount, group);
        return toolbar;
    }

    /** Mark the user's choice and name the current scale when Auto is selected.
     * @return {void}
     */
    #updateScaleButtons() {
        for (const button of this.scaleButtons) {
            const selected = button.value === this.state.scale;
            button.setAttribute("aria-pressed", String(selected));
            if (button.value === "auto") button.textContent = selected ? `Auto (${this.heightAxis.scale})` : "Auto";
        }
    }

    /** Fit bar heights to the displayed bins using percentages of the full sample.
     * Auto uses Log when most nonempty bars would be shorter than two CSS pixels
     * on the rounded linear axis. An empty window retains the full sample's limits.
     * @return {HistogramAxis} The scale for drawing bar heights.
     */
    #barHeightAxis() {
        const nonemptyCounts = this.bins.counts.filter(count => count > 0);
        const bins = nonemptyCounts.length ? this.bins : this.full;
        const distribution = {...bins, total: this.total, frequency: true, nice: true};
        if (this.state.scale !== "auto") return createHistogramAxis(distribution, this.state.scale);

        const linear = createHistogramAxis(distribution);
        const shortBars = nonemptyCounts.filter(count =>
            linear.position(count / this.total * 100) * HISTOGRAM_PLOT_HEIGHT < 2);
        return shortBars.length > nonemptyCounts.length / 2 ? createHistogramAxis(distribution, "log") : linear;
    }

    /** Zoom into a validated range from the navigator or restore the full sample.
     * @param {number[]|null} range Value limits or null to show all bins.
     * @return {boolean} Whether the foreground chart accepted the change.
     */
    setValueWindow(range) {
        if (!this.enabled) return false;
        this.state.range = range;
        this.#select();
        return true;
    }

    /** Update metadata and repaint the last complete result using the latest display settings.
     * @return {void}
     */
    redraw() {
        const {edges, counts, integerBinWidth} = this.bins;
        const width = (edges.at(-1) - edges[0]) / counts.length;
        const size = integerBinWidth === 1 ? "one per value" : integerBinWidth
            ? `up to ${integerBinWidth.toLocaleString()} values each` : `width ${formatHistogramMagnitude(width, 4, this.valueUnit)}`;
        this.binWidth.textContent = `${counts.length} ${counts.length === 1 ? "bin" : "bins"} · ${size}`;
        this.draw(this.bins, {x: this.valueAxis, y: this.heightAxis});
    }

    /** Synchronize accepted bounds and coalesce changes before requesting the new bins.
     * @return {void}
     */
    #select() {
        const [first, last] = histogramValueRange(this.full);
        const range = this.state.range;
        if (range && (range[0] < first || range[1] > last || (this.full.integerBinWidth && !range.every(Number.isInteger)) ||
            (range[0] === first && range[1] === last))) {
            this.state.range = null;
        }
        const [minimum, maximum] = this.state.range ?? [first, last];
        this.navigator.show([minimum, maximum]);
        if (this.request?.minimum === minimum && this.request.maximum === maximum) return;
        this.#cancel();
        const [displayedMinimum, displayedMaximum] = histogramValueRange(this.bins);
        if (displayedMinimum === minimum && displayedMaximum === maximum) {
            this.#showCountStatus();
            this.redraw();
            return;
        }
        if (first === minimum && last === maximum) {
            this.#display(this.full);
            return;
        }
        const controller = new AbortController();
        const timer = setTimeout(async () => {
            try {
                const bins = await this.loadWindow([minimum, maximum], controller.signal);
                if (!controller.signal.aborted) this.#display(bins);
            } catch (error) {
                if (!controller.signal.aborted) {
                    this.navigator.status.textContent = `Could not update the histogram. ${error.message}`;
                }
            } finally {
                if (!controller.signal.aborted) {
                    this.request = null;
                    this.navigator.root.setAttribute("aria-busy", "false");
                }
            }
        }, 200);
        this.request = {minimum, maximum, controller, timer};
        this.navigator.root.setAttribute("aria-busy", "true");
        this.navigator.status.textContent = "";
    }

    /** Show the newly counted distribution using a bar-height scale fitted to it.
     * @param {HistogramBins} bins Full sample or accepted window.
     * @return {void}
     */
    #display(bins) {
        this.bins = bins;
        this.heightAxis = this.#barHeightAxis();
        this.#updateScaleButtons();
        this.valueAxis = createHistogramAxis({...bins, total: this.total});
        this.#showCountStatus();
        this.redraw();
    }

    /** Explain an empty window while keeping the navigator available.
     * @return {void}
     */
    #showCountStatus() {
        this.navigator.status.textContent = this.bins.counts.some(count => count > 0) ? "" : "No sampled pixels in this range.";
    }

    /** Cancel both the debounce and any outstanding response for the old window.
     * @return {void}
     */
    #cancel() {
        if (!this.request) return;
        clearTimeout(this.request.timer);
        this.request.controller.abort();
        this.request = null;
        this.navigator.root.setAttribute("aria-busy", "false");
    }

    /** Enable range controls with the axes and discard work for a superseded sample.
     * @param {boolean} enabled Whether the sample can be edited.
     * @return {void}
     */
    setEnabled(enabled) {
        const resume = enabled && !this.enabled;
        this.enabled = enabled;
        for (const button of this.scaleButtons) button.disabled = !enabled;
        this.navigator.setEnabled(enabled);
        if (!enabled) this.#cancel();
        if (resume) this.#select();
    }

    /** Disable this chart’s controls and cancel any outstanding zoom recount.
     * @return {void}
     */
    dispose() {
        this.setEnabled(false);
    }
}

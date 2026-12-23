/** Range controls for a single ordered pair of sampled rasters. */
import { HistogramRangeNavigator } from "./histogram-range-navigator.js";

/** @typedef {import("./paired-statistics.js").PairedHistogramWindow} PairedHistogramWindow */

/** Keep both overviews fixed on the full sample while recounting their intersection. */
export class PairedHistogramControls {
    /** Mount the two axes for this sample and keep the existing visibility preference.
     * @param {Document} doc Owning document.
     * @param {{sliders:HTMLElement,toolbar:HTMLElement,limits:HTMLElement}} hosts Chart and action containers.
     * @param {Object} sample Validated original paired statistics.
     * @param {Object} presentation Current units for both rasters.
     * @param {(limits:PairedHistogramWindow,signal:AbortSignal)=>Promise<Object>} loadWindow Request counts for this pair and area.
     * @param {(histogram:Object)=>void} draw Display a complete matrix and its marginals.
     */
    constructor(doc, hosts, sample, presentation, loadWindow, draw) {
        this.sample = sample;
        this.loadWindow = loadWindow;
        this.draw = draw;
        this.request = null;
        this.hosts = hosts;
        const {sliders, toolbar, limits} = hosts;
        this.status = doc.createElement("span");
        this.status.setAttribute("role", "status");
        this.toggle = doc.createElement("button");
        this.toggle.type = "button";
        this.toggle.className = "histogram-text-action histogram-zoom-toggle";
        this.toggle.textContent = "Zoom";
        this.toggle.setAttribute("aria-label", "Zoom controls for both axes");
        this.toggle.setAttribute("aria-controls", sliders.id);
        this.toggle.addEventListener("click", () => this.#showSliders(sliders.hidden));
        this.reset = doc.createElement("button");
        this.reset.type = "button";
        this.reset.className = "secondary-button";
        this.reset.textContent = "Reset both axes";
        this.reset.addEventListener("click", () => {
            for (const nav of [this.x, this.y]) nav.show([nav.low, nav.high]);
            this.#recount();
        });
        toolbar.replaceChildren(this.toggle);
        this.x = this.#createAxis(doc, "x", presentation.xUnit);
        this.y = this.#createAxis(doc, "y", presentation.yUnit);
        sliders.replaceChildren(this.x.root, this.y.root);
        limits.replaceChildren(this.x.rangeTrigger, this.x.rangePanel, this.y.rangeTrigger, this.y.rangePanel, this.reset, this.status);
        this.reset.disabled = true;
        this.#showSliders(!sliders.hidden);
    }

    /** Build an overview from one marginal of the complete paired sample.
     * @param {Document} doc Owning document.
     * @param {"x"|"y"} axis Horizontal or vertical axis.
     * @param {string} unit Measurement unit.
     * @return {HistogramRangeNavigator} Axis editor that recounts the two ranges together.
     */
    #createAxis(doc, axis, unit) {
        const {histogram} = this.sample;
        const nav = new HistogramRangeNavigator(doc, {
            edges: histogram[axis + "Edges"], counts: histogram[axis + "MarginalCounts"],
        }, unit, range => {
            nav.show(range ?? [nav.low, nav.high]);
            if (!nav.typing) nav.status.textContent = "";
            this.#recount();
            return true;
        }, () => this.#cancel(), axis);
        return nav;
    }

    /** Show or reclaim the two plot margins without changing their values.
     * @param {boolean} visible Whether to show the draggable ranges.
     * @return {void}
     */
    #showSliders(visible) {
        this.hosts.sliders.hidden = !visible;
        this.toggle.setAttribute("aria-expanded", String(visible));
    }

    /** Carry a manual axis swap across a change of reference grid.
     * @param {PairedHistogramControls} previous Previous pair with the same sources in reverse order.
     * @return {void}
     */
    restoreSwappedRanges(previous) {
        for (const [nav, source] of [[this.x, previous.y], [this.y, previous.x]]) {
            if (source.fullRange) continue;
            const low = Math.max(nav.low, source.range[0]);
            const high = Math.min(nav.high, source.range[1]);
            if (low < high) nav.show([low, high]);
        }
        if (!this.x.fullRange || !this.y.fullRange) this.#recount();
    }

    /** Cancel a superseded or incomplete edit before it can change the plot.
     * @return {void}
     */
    #cancel() {
        if (!this.request) return;
        clearTimeout(this.request.timer);
        this.request.controller.abort();
        this.request = null;
        this.hosts.sliders.removeAttribute("aria-busy");
        this.status.textContent = "";
    }

    /** Combine edits on either axis into one recount and restore full counts locally on reset.
     * @return {void}
     */
    #recount() {
        this.#cancel();
        this.status.textContent = "";
        this.reset.disabled = this.x.fullRange && this.y.fullRange;
        if (this.reset.disabled) {
            this.draw(this.sample.histogram);
            return;
        }
        const limits = {x: this.x.range, y: this.y.range};
        const controller = new AbortController();
        const {signal} = controller;
        this.hosts.sliders.setAttribute("aria-busy", "true");
        const timer = setTimeout(async () => {
            this.status.textContent = "Updating histogram…";
            try {
                const histogram = await this.loadWindow(limits, signal);
                if (signal.aborted) return;
                this.status.textContent = "";
                this.draw(histogram);
            } catch (error) {
                if (!signal.aborted) this.status.textContent = "Could not update the histogram. " + error.message;
            } finally {
                if (!signal.aborted) {
                    this.request = null;
                    this.hosts.sliders.removeAttribute("aria-busy");
                }
            }
        }, 200);
        this.request = {timer, controller};
    }

    /** Stop work and detach controls for the previous sample.
     * @return {void}
     */
    dispose() {
        this.#cancel();
        for (const host of Object.values(this.hosts)) host.replaceChildren();
    }
}

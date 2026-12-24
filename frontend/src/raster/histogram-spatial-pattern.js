/** Inspect sampled pixel locations without changing any map or analysis settings. */
import { histogramValueRange } from "./histogram-bins.js";
import { formatHistogramBinRange, integerBinLabel } from "./histogram-axes.js";
import { formatBinShare } from "./histogram-view.js";
import { formatRasterValue } from "./value-format.js";
import { getRasterStyleColor } from "./style.js";

/** @typedef {import("./histogram-bins.js").HistogramBins} HistogramBins */
/** @typedef {import("./histogram-view.js").HistogramPlot} HistogramPlot */
/** @typedef {(sample:Object,bins:HistogramBins,signal:AbortSignal)=>Promise<Uint8Array>} LoadPattern */
/** @typedef {{anchor:number,end:number}} BinRange */

/** Link a continuous histogram to a single optional sample grid for its lifetime. */
export class HistogramSpatialPattern {
    /** Build the opt-in control below the plot. No grid is requested on construction.
     * @param {Document} doc Workbench document.
     * @param {SVGSVGElement} chart Existing histogram.
     * @param {Object} sample Authorized statistics for this card.
     * @param {string} label Map copy name.
     * @param {string} unit Measurement unit.
     * @param {LoadPattern} load Request the visible bins on this sample.
     * @param {(enabled:boolean)=>void} onChange Retain the choice while inspecting other samples.
     */
    constructor(doc, chart, sample, label, unit, load, onChange) {
        this.chart = chart;
        this.sample = sample;
        this.unit = unit;
        this.load = load;
        this.visible = false;
        this.active = false;
        this.toggle = doc.createElement("label");
        this.toggle.className = "histogram-pattern-toggle";
        this.toggle.hidden = true;
        this.checkbox = doc.createElement("input");
        this.checkbox.type = "checkbox";
        this.checkbox.setAttribute("aria-label", "Show spatial pattern for " + label);
        this.toggle.append(this.checkbox, "Show spatial pattern");
        this.panel = doc.createElement("section");
        this.panel.className = "histogram-pattern";
        this.panel.setAttribute("aria-label", "Spatial pattern for " + label);
        this.panel.hidden = true;
        this.elements = [this.toggle, this.panel];
        this.canvas = doc.createElement("canvas");
        this.canvas.setAttribute("role", "img");
        this.canvas.setAttribute("aria-label", "Sampled pixels for " + label +
            ". Hatching marks excluded pixels.");
        this.canvas.title = "Hatching marks pixels outside this distribution or without data.";
        this.details = doc.createElement("div");
        this.scope = doc.createElement("strong");
        this.scope.textContent = {
            samplingBox:"Sampling box", polygonArea:"Selected polygons", catalogSelection:"Polygon layer",
            selectedArea:"Selected area", wholeRaster:"Whole raster",
        }[sample.scope];
        this.size = doc.createElement("span");
        this.size.textContent = (sample.estimated ? "Estimated" : "Exact") +
            " · " + sample.sampleWidth + " × " + sample.sampleHeight;
        this.range = doc.createElement("strong");
        this.count = doc.createElement("span");
        this.action = doc.createElement("button");
        this.action.type = "button";
        this.action.className = "histogram-text-action";
        this.hint = doc.createElement("span");
        this.status = doc.createElement("span");
        this.status.setAttribute("role", "status");
        this.status.className = "visually-hidden";
        this.details.append(this.scope, this.size, this.range, this.count, this.action, this.hint, this.status);
        this.panel.append(this.canvas, this.details);
        this.band = doc.createElementNS("http://www.w3.org/2000/svg", "path");
        this.band.setAttribute("class", "histogram-pattern-band");
        this.band.setAttribute("aria-hidden", "true");
        this.checkbox.addEventListener("change", () => {
            onChange(this.checkbox.checked);
            this.setVisible(this.visible, this.checkbox.checked, this.active);
        });
        this.action.addEventListener("click", () => {
            this.checkbox.focus({preventScroll:true});
            if (this.cells) this.#commit(null);
            else this.#requestGrid();
        });
        this.#bindInspection();
    }

    /** Synchronize the one displayed card with the inspector's choice and activity.
     * @param {boolean} visible True only for the inspected 1D distribution.
     * @param {boolean} enabled Current checkbox choice.
     * @param {boolean} active Whether the inspector is in the foreground.
     * @return {void}
     */
    setVisible(visible, enabled, active) {
        this.visible = visible;
        this.active = active;
        this.toggle.hidden = !visible;
        this.checkbox.checked = enabled;
        this.panel.hidden = !visible || !enabled;
        if (this.panel.hidden) this.#release();
        else if (!active) {
            this.request?.abort();
            this.request = null;
            this.#cancelDrag();
            if (this.cells) this.#paint(this.selection);
        } else if (!this.cells && !this.request && !this.failed) this.#requestGrid();
    }

    /** Follow the rendered bar edges. Resizing and changing palettes keep the selection.
     * @param {HistogramBins} bins Full distribution or accepted zoom result.
     * @param {HistogramPlot} plot Bar rectangles in the new SVG coordinates.
     * @param {import("./style.js").RasterStyle} style Current bin palette.
     * @return {void}
     */
    setPlot(bins, plot, style) {
        const changed = this.bins !== bins;
        if (changed) this.#release();
        this.bins = bins;
        this.plot = plot;
        this.style = style;
        if (this.panel.hidden) return;
        if (changed && this.active) this.#requestGrid();
        else if (this.cells) this.#paint(this.selection);
    }

    /** Cancel work and release positions as soon as these bins leave the single view.
     * @return {void}
     */
    #release() {
        this.request?.abort();
        this.request = null;
        this.failed = false;
        this.#cancelDrag();
        this.selection = null;
        if (this.cells) {
            this.band.remove();
            for (const {bar, fill} of this.plot.bars) {
                bar.style.fill = fill;
                bar.classList.remove("is-pattern-match");
            }
            this.chart.classList.remove("has-spatial-pattern");
            this.chart.removeAttribute("aria-description");
            this.canvas.width = 0;
            this.cells = this.image = null;
        }
    }

    /** Stop pending work when a sample is replaced and detach its controls.
     * @return {void}
     */
    dispose() {
        this.#release();
        this.toggle.remove();
        this.panel.remove();
    }

    /** Request a bounded grid for this sample once. Keep failures local and retryable.
     * @return {Promise<void>} Resolves after the result is drawn, cancelled or reported.
     */
    async #requestGrid() {
        const request = this.request = new AbortController();
        this.failed = false;
        this.canvas.hidden = this.action.hidden = true;
        this.range.textContent = this.count.textContent = "";
        this.panel.classList.remove("has-highlight");
        this.status.textContent = this.hint.textContent = "Loading spatial pattern…";
        try {
            const cells = await this.load(this.sample, this.bins, request.signal);
            if (request.signal.aborted) return;
            this.cells = cells;
            this.canvas.width = this.sample.sampleWidth;
            this.canvas.height = this.sample.sampleHeight;
            this.canvas.style.setProperty("--sample-aspect", String(this.canvas.width / this.canvas.height));
            this.canvas.hidden = false;
            this.image = this.canvas.getContext("2d").createImageData(this.canvas.width, this.canvas.height);
            this.chart.classList.add("has-spatial-pattern");
            this.chart.setAttribute("aria-description", "Drag across bars or use Shift and the arrow keys to highlight a range. Press Escape to clear.");
            this.action.textContent = "Clear";
            this.action.setAttribute("aria-label", "Clear highlighted pixels");
            this.#paint(null);
            this.status.textContent = "Spatial pattern ready. " + this.hint.textContent;
        } catch {
            if (request.signal.aborted) return;
            this.#release();
            this.failed = true;
            this.canvas.hidden = true;
            this.status.textContent = this.hint.textContent = "Could not load the spatial pattern.";
            this.action.hidden = false;
            this.action.textContent = "Retry";
            this.action.setAttribute("aria-label", "Retry spatial pattern");
        } finally {
            if (this.request === request) this.request = null;
        }
    }

    /** Paint one frame for any number of pointer events within the same refresh.
     * @param {BinRange|null} range Inclusive range or the full-color sample.
     * @return {void}
     */
    #schedule(range) {
        if (range?.anchor === this.pending?.anchor && range?.end === this.pending?.end) return;
        this.pending = range;
        if (this.frame == null) this.frame = requestAnimationFrame(() => {
            this.frame = null;
            if (this.cells) this.#paint(this.pending);
        });
    }

    /** Recolor the small grid and indicate the same interval on the existing plot.
     * @param {BinRange|null} range Selected or hovered bins, or null for all values.
     * @return {void}
     */
    #paint(range) {
        this.pending = range;
        const {counts, edges, integerBinWidth} = this.bins;
        const {top, bottom, bars} = this.plot;
        const lo = range ? Math.min(range.anchor, range.end) : -1;
        const hi = range ? Math.max(range.anchor, range.end) : -1;
        const matches = index => index >= lo && index <= hi;
        for (const {bar, binIndex, fill} of bars) {
            bar.classList.toggle("is-pattern-match", matches(binIndex));
            bar.style.fill = matches(binIndex) ? "var(--pattern-highlight)" : fill;
        }
        const left = bars.find(item => item.binIndex === lo);
        const right = bars.find(item => item.binIndex === hi);
        if (left && right) {
            this.band.setAttribute("d", `M${left.left} ${bottom} V${top} H${right.right} V${bottom}`);
            if (!this.band.parentNode) this.chart.insertBefore(this.band, bars[0].bar);
        } else this.band.remove();
        const colors = new Uint8ClampedArray((counts.length + 1) * 4);
        for (let i = 0; i < counts.length; ++i) {
            const rgb = parseInt(getRasterStyleColor(this.style, edges[i] / 2 + edges[i + 1] / 2).slice(1), 16);
            const r = rgb >> 16, g = rgb >> 8 & 255, b = rgb & 255;
            const gray = 151 + (r * .2 + g * .69 + b * .11) * .39;
            colors.set(!range ? [r,g,b,255] : matches(i) ? [207,0,95,255] : [gray-3,gray,gray+3,255], (i+1)*4);
        }
        const palette = new Uint32Array(colors.buffer);
        const pixels = new Uint32Array(this.image.data.buffer);
        for (let i = 0; i < pixels.length; ++i) pixels[i] = palette[this.cells[i]];
        this.canvas.getContext("2d").putImageData(this.image, 0, 0);
        this.panel.classList.toggle("has-highlight", Boolean(range));
        this.action.hidden = !this.selection;
        const total = this.sample.validSampleCount;
        const count = range ? counts.slice(lo, hi+1).reduce((a,b) => a+b, 0) : counts.reduce((a,b) => a+b, 0);
        this.range.textContent = !range ? (this.bins === this.sample.histogram ? "All values" : "Visible range")
            : !integerBinWidth ? formatHistogramBinRange(edges[lo], edges[hi+1], this.unit)
            : formatRasterValue(lo === hi ? integerBinLabel(this.bins, lo) :
                histogramValueRange(this.bins, lo)[0] + "–" + histogramValueRange(this.bins, hi)[1], this.unit);
        this.count.textContent = count.toLocaleString() + (count === 1 ? " pixel" : " pixels") +
            (range ? " · " + formatBinShare(count / total * 100) : "");
        this.hint.textContent = this.sample.estimated && total < 5 ? "Few sampled pixels. Try a smaller area." :
            this.selection ? "Drag again to change the range." : "Drag across bars to highlight a range.";
    }

    /** Keep a completed highlight until the next explicit selection or reset.
     * @param {BinRange|null} range New selection, or null to clear.
     * @return {void}
     */
    #commit(range) {
        this.#cancelDrag();
        this.selection = range;
        this.#paint(range);
        this.status.textContent = range ? this.range.textContent + ", " + this.count.textContent : "Highlight cleared.";
    }

    /** Drop any unpainted preview and release a captured pointer without committing.
     * @return {void}
     */
    #cancelDrag() {
        if (this.frame != null) cancelAnimationFrame(this.frame);
        this.frame = null;
        const pointer = this.drag?.pointer;
        this.drag = null;
        if (pointer != null && this.chart.hasPointerCapture(pointer)) this.chart.releasePointerCapture(pointer);
    }

    /** Resolve a column even over short or empty bins. A captured drag may leave the plot.
     * @param {PointerEvent} event Pointer in screen coordinates.
     * @return {number|null} Bar index or null outside the plot before capture.
     */
    #binAt(event) {
        const {bars, top, bottom} = this.plot;
        const transform = this.chart.getScreenCTM();
        if (!transform || !bars.length) return null;
        const {x, y} = new DOMPoint(event.clientX, event.clientY).matrixTransform(transform.inverse());
        if (!this.drag && (y < top || y > bottom || x < bars[0].left || x > bars.at(-1).right)) return null;
        return bars.find(({right}, i) => x < (right + (bars[i + 1]?.left ?? right)) / 2)?.binIndex
            ?? bars.at(-1).binIndex;
    }

    /** Inspect by column and support keyboard extension without stealing map or editor keys.
     * @return {void}
     */
    #bindInspection() {
        const chart = this.chart;
        chart.addEventListener("pointerdown", event => {
            if (!this.cells || !event.isPrimary || event.button !== 0 || this.drag) return;
            const anchor = this.#binAt(event);
            if (anchor === null) return;
            event.preventDefault();
            this.plot.bars.find(item => item.binIndex === anchor).bar.focus({preventScroll:true});
            chart.setPointerCapture(event.pointerId);
            this.drag = {pointer:event.pointerId, anchor};
            this.#schedule({anchor, end:anchor});
        });
        chart.addEventListener("pointermove", event => {
            if (!this.cells || !event.isPrimary || (!this.drag && (this.selection || event.pointerType === "touch"))) return;
            const end = this.#binAt(event);
            this.#schedule(end === null ? null : {anchor:this.drag?.anchor ?? end, end});
        });
        chart.addEventListener("pointerup", event => {
            if (event.pointerId !== this.drag?.pointer) return;
            const {anchor} = this.drag;
            this.#commit({anchor, end:this.#binAt(event) ?? anchor});
        });
        for (const name of ["pointercancel", "lostpointercapture"]) {
            chart.addEventListener(name, event => {
                if (event.pointerId === this.drag?.pointer) this.#commit(this.selection);
            });
        }
        for (const name of ["pointerleave", "focusout"]) {
            chart.addEventListener(name, () => {
                if (this.cells && !this.drag && !this.selection) this.#schedule(null);
            });
        }
        chart.addEventListener("focusin", event => {
            const index = event.target.getAttribute("data-bin-index");
            if (this.cells && !this.selection && index !== null) this.#schedule({anchor:+index, end:+index});
        });
        chart.addEventListener("keydown", event => {
            if (!this.cells || event.defaultPrevented || event.isComposing ||
                event.metaKey || event.ctrlKey || event.altKey) return;
            const index = event.target.getAttribute("data-bin-index");
            if (index === null) return;
            if (event.key === "Escape" && (this.drag || this.selection)) {
                event.preventDefault();
                event.stopPropagation();
                if (!event.repeat) this.#commit(this.drag ? this.selection : null);
                return;
            }
            if (this.drag) return;
            const step = event.key === "ArrowLeft" ? -1 : event.key === "ArrowRight" ? 1 : 0;
            if (step) {
                event.preventDefault();
                const end = +index + step;
                const target = this.plot.bars.find(item => item.binIndex === end)?.bar;
                if (!target) return;
                const anchor = this.selection?.end === +index ? this.selection.anchor : +index;
                if (event.shiftKey) this.#commit({anchor, end});
                else if (this.selection) this.#commit(null);
                target.focus({preventScroll:true});
            } else if (event.key === "Enter" || event.key === " ") {
                event.preventDefault();
                this.#commit(this.selection?.end === +index ? this.selection : {anchor:+index, end:+index});
            }
        }, true);
    }
}

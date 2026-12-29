/** Full-sample overview, draggable value window, and its numeric inputs. */
import { formatHistogramMagnitude } from "./histogram-axes.js";
import { formatRasterLabelWithUnit, formatRasterValue } from "./value-format.js";
import { createHistogramPopover } from "./histogram-popover.js";
import { histogramOverviewEdges, histogramValueRange } from "./histogram-bins.js";

/** Format a raster limit for compact, editable display without dropping precision.
 * @param {number} value Finite raster value.
 * @return {string} Grouped decimal or scientific notation.
 */
function formatLimit(value) {
    return String(value).includes("e") ? String(value) :
        value.toLocaleString("en-US", {maximumSignificantDigits: 17});
}

/** Keep a value between two ordered limits.
 * @param {number} value Requested value.
 * @param {number} low Lower limit.
 * @param {number} high Upper limit.
 * @return {number} Value clipped to the interval.
 */
function clamp(value, low, high) {
    return Math.min(high, Math.max(low, value));
}

/** Select a value interval within the fixed overview of one continuous raster sample. */
export class HistogramRangeNavigator {
    /** Create controls for resizing and panning the window.
     * @param {Document} doc Owning document.
     * @param {import("./histogram-bins.js").HistogramBins} histogram Original full distribution.
     * @param {string} valueUnit Display unit for both limits of the window.
     * @param {(range:number[]|null)=>boolean} onChange Apply limits or restore the full range.
     * @param {()=>void} onInvalid Cancel a pending recount while a numeric edit is incomplete.
     * @param {"x"|"y"|null} [axis=null] Paired axis, or null for the standalone chart.
     */
    constructor(doc, histogram, valueUnit, onChange, onInvalid, axis = null) {
        this.valueUnit = valueUnit;
        this.integer = Boolean(histogram.integerBinWidth);
        [this.low, this.high] = histogramValueRange(histogram);
        this.span = histogram.edges.at(-1) - histogram.edges[0];
        this.range = [this.low, this.high];
        this.onChange = onChange;
        this.onInvalid = onInvalid;
        this.root = doc.createElement("div");
        this.root.className = "histogram-navigator";
        this.root.setAttribute("role", "group");
        const prefix = axis ? axis.toUpperCase() + " " : "";
        this.root.setAttribute("aria-label", axis ? prefix + "axis value range" : "Histogram value range");
        if (axis) this.root.dataset.axis = axis;
        const vertical = axis === "y";
        this.track = doc.createElement("div");
        this.track.className = "histogram-overview";
        const svg = doc.createElementNS("http://www.w3.org/2000/svg", "svg");
        const overviewEdges = histogramOverviewEdges(histogram);
        svg.setAttribute("viewBox", `0 0 ${overviewEdges.at(-1)} 24`);
        svg.setAttribute("preserveAspectRatio", "none");
        svg.setAttribute("aria-hidden", "true");
        const peak = Math.max(...histogram.counts);
        const bars = doc.createElementNS("http://www.w3.org/2000/svg", "path");
        bars.setAttribute("d", histogram.counts.map((count, i) => {
            const left = overviewEdges[i], width = overviewEdges[i + 1] - left;
            return `M${left},24v-${count / peak * 22}h${width}V24z`;
        }).join(""));
        svg.append(bars);
        this.track.append(svg);
        this.grips = new Map();
        for (const [part, label] of [["minimum", "Drag minimum value"], ["pan", "Move visible range"], ["maximum", "Drag maximum value"]]) {
            const grip = doc.createElement("button");
            grip.type = "button";
            grip.className = `histogram-grip histogram-grip-${part}`;
            grip.setAttribute("role", "slider");
            grip.setAttribute("aria-label", prefix + label);
            grip.setAttribute("aria-orientation", vertical ? "vertical" : "horizontal");
            grip.addEventListener("keydown", event => this.#key(event, part));
            grip.addEventListener("pointerdown", event => {
                if (event.button !== 0 || this.drag || grip.disabled) return;
                this.drag = {pointer: event.pointerId, start: vertical ? -event.clientY : event.clientX, range: [...this.range]};
                grip.setPointerCapture(event.pointerId);
                event.preventDefault();
                grip.focus({preventScroll: true});
            });
            grip.addEventListener("pointermove", event => {
                if (this.drag?.pointer !== event.pointerId) return;
                const bounds = this.track.getBoundingClientRect();
                const delta = (vertical ? -event.clientY : event.clientX) - this.drag.start;
                this.#move(part, this.drag.range, delta / (vertical ? bounds.height : bounds.width) * this.span);
            });
            grip.addEventListener("lostpointercapture", () => { this.drag = null; });
            this.grips.set(part, grip);
            this.track.append(grip);
        }
        const ticks = doc.createElement("div");
        ticks.className = "histogram-overview-ticks";
        const limits = [this.low, this.high];
        const labels = limits.map(value => this.integer ? formatLimit(value) : formatHistogramMagnitude(value, 6));
        const distinct = new Set(labels).size === limits.length;
        if (axis) {
            this.root.dataset.low = formatHistogramMagnitude(this.low, 4);
            this.root.dataset.high = formatHistogramMagnitude(this.high, 4);
        }
        const rangeLabel = axis ? prefix + "axis range" : "Display range";
        const {trigger, panel} = createHistogramPopover(doc, "Set " + prefix + "range…", rangeLabel);
        this.rangeTrigger = trigger;
        this.rangePanel = panel;
        panel.classList.add("histogram-range-popover");
        for (const [index, value] of limits.entries()) {
            if (index === 1 && !axis) ticks.append(trigger);
            const tick = doc.createElement("span");
            tick.textContent = formatRasterValue(distinct ? labels[index] : value, valueUnit);
            tick.title = formatRasterValue(formatLimit(value), valueUnit);
            ticks.append(tick);
        }
        const fields = doc.createElement("div");
        fields.className = "histogram-range-fields";
        this.limitReadouts = [];
        this.inputs = ["Min", "Max"].map((label, index) => {
            const wrapper = doc.createElement("label");
            const caption = doc.createElement("span");
            caption.textContent = formatRasterLabelWithUnit(label, valueUnit);
            const input = doc.createElement("input");
            input.type = "text";
            input.inputMode = "decimal";
            input.setAttribute("aria-label", formatRasterLabelWithUnit(prefix + (index === 0 ? "Minimum raster value" : "Maximum raster value"), valueUnit));
            input.addEventListener("input", () => this.#edit());
            input.addEventListener("blur", () => {
                if (input.getAttribute("aria-invalid") !== "true") input.value = formatLimit(this.range[index]);
            });
            const field = doc.createElement("span");
            field.className = "histogram-limit-field";
            const readout = doc.createElement("span");
            readout.setAttribute("aria-hidden", "true");
            this.limitReadouts.push(readout);
            field.append(input, readout);
            wrapper.append(caption, field);
            fields.append(wrapper);
            return input;
        });
        this.reset = doc.createElement("button");
        this.reset.type = "button";
        this.reset.className = "secondary-button";
        this.reset.textContent = "Reset to full range";
        this.reset.setAttribute("aria-label", "Reset " + prefix + "to full range");
        this.reset.addEventListener("click", () => this.onChange(null));
        const heading = doc.createElement("strong");
        heading.textContent = rangeLabel;
        const actions = doc.createElement("div");
        actions.className = "histogram-range-actions";
        const done = doc.createElement("button");
        done.type = "button";
        done.className = "secondary-button";
        done.textContent = "Done";
        /** Commit a valid window and return focus to the overview.
         * @return {void}
         */
        const finish = () => {
            const invalid = this.inputs.find(input => input.getAttribute("aria-invalid") === "true");
            if (invalid) { invalid.focus(); return; }
            this.rangePanel.hidePopover();
            this.rangeTrigger.focus({preventScroll:true});
        };
        done.addEventListener("click", finish);
        this.rangePanel.addEventListener("keydown", event => {
            if (event.key === "Enter" && this.inputs.includes(event.target)) { event.preventDefault(); finish(); }
        });
        actions.append(this.reset, done);
        this.rangePanel.append(heading);
        if (axis) this.rangePanel.append(ticks);
        const hint = doc.createElement("p");
        hint.className = "histogram-range-hint";
        hint.textContent = "The plot updates as you edit. The sample stays the same.";
        this.rangePanel.append(fields, hint, actions);
        this.status = doc.createElement("p");
        this.status.className = "histogram-range-status";
        this.status.setAttribute("role", "status");
        this.root.append(this.track);
        if (!axis) {
            const toggle = doc.createElement("button");
            toggle.type = "button";
            toggle.className = "histogram-text-action histogram-zoom-toggle";
            this.track.hidden = true;
            toggle.textContent = "Zoom";
            toggle.setAttribute("aria-label", "Zoom controls");
            this.track.id = this.rangePanel.id + "-track";
            toggle.setAttribute("aria-controls", this.track.id);
            toggle.setAttribute("aria-expanded", "false");
            toggle.addEventListener("click", () => {
                this.track.hidden = !this.track.hidden;
                toggle.setAttribute("aria-expanded", String(!this.track.hidden));
            });
            this.root.append(ticks, this.rangePanel, this.status, toggle);
        }
        this.inputs[0].autofocus = true;
        this.rangePanel.addEventListener("beforetoggle", event => {
            if (event.newState === "open") this.rangePanel.insertBefore(this.status, actions);
            else {
                if (!axis) this.root.append(this.status);
                if (this.inputs.some(input => input.getAttribute("aria-invalid") === "true")) {
                    this.status.textContent = "";
                    this.show(this.range);
                    this.onChange(this.range);
                }
            }
        });
        this.show(this.range);
        if (this.low === this.high) this.setEnabled(false);
    }

    /** Apply complete numeric drafts within the full sample's range.
     * @return {void}
     */
    #edit() {
        const range = this.inputs.map(input => {
            const draft = input.value.trim();
            return /^[+-]?(?:(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(draft)
                ? Number(draft.replaceAll(",", "")) : NaN;
        });
        let error = "";
        if (!range.every(Number.isFinite)) error = "Enter a number for both limits.";
        else if (this.integer && !range.every(Number.isInteger)) error = "Enter whole numbers for both limits.";
        else if (this.integer ? range[0] > range[1] : range[0] >= range[1]) {
            error = this.integer ? "Minimum must be at or below maximum." : "Minimum must be below maximum.";
        } else if (range[0] < this.low || range[1] > this.high) {
            error = `Choose limits between ${formatLimit(this.low)} and ${formatLimit(this.high)}.`;
        }
        if (!error) {
            this.typing = true;
            if (!this.onChange(range)) error = "Choose limits that fit the selected axis scale.";
            this.typing = false;
        }
        if (error) this.onInvalid();
        for (const input of this.inputs) input.setAttribute("aria-invalid", String(Boolean(error)));
        this.status.textContent = error;
    }

    /** Move a grip by keyboard, with larger steps when Shift is held.
     * @param {KeyboardEvent} event Focused slider's key event.
     * @param {string} part Minimum edge, maximum edge or middle.
     * @return {void}
     */
    #key(event, part) {
        const direction = {ArrowLeft: -1, ArrowDown: -1, ArrowRight: 1, ArrowUp: 1, Home: -Infinity, End: Infinity}[event.key];
        if (direction === undefined) return;
        event.preventDefault();
        const step = (this.range[1] - this.range[0]) * (event.shiftKey ? 0.1 : 0.01);
        this.#move(part, this.range, direction * (this.integer ? Math.max(1, Math.round(step)) : step));
    }

    /** Apply an edge displacement or translate both bounds by the same amount.
     * @param {string} part Grip being moved.
     * @param {number[]} range Limits at the start of the movement.
     * @param {number} delta Requested offset in raster units.
     * @return {void}
     */
    #move(part, [min, max], delta) {
        // Pointer coordinates rarely land on readable values. Preserve finer precision on zoom.
        const step = this.integer ? 1 : 10 ** Math.floor(Math.log10((max - min) / 1000));
        if (Number.isFinite(delta) && step > 0) delta = Math.round(delta / step) * step;
        const gap = this.integer ? 0 : Math.min(max - min, Math.max((this.high - this.low) * 1e-9,
            Math.max(Math.abs(min), Math.abs(max)) * Number.EPSILON * 64));
        if (part === "minimum") min = clamp(min + delta, this.low, max - gap);
        else if (part === "maximum") max = clamp(max + delta, min + gap, this.high);
        else {
            const shift = clamp(delta, this.low - min, this.high - max);
            min += shift;
            max += shift;
        }
        this.onChange([min, max]);
    }

    /** Synchronize grips, values and accessible limits with the accepted value range.
     * @param {number[]} range Current numeric minimum and maximum.
     * @return {void}
     */
    show(range) {
        this.range = range;
        const [min, max] = range;
        this.fullRange = min === this.low && max === this.high;
        this.track.style.setProperty("--window-left", `${100 * clamp((min - this.low) / this.span, 0, 1)}%`);
        this.track.style.setProperty("--window-right", `${100 * clamp((this.high - max) / this.span, 0, 1)}%`);
        for (const [part, grip] of this.grips) {
            grip.setAttribute("aria-valuemin", String(part === "maximum" ? min : this.low));
            grip.setAttribute("aria-valuemax", String(part === "minimum" ? max : part === "pan" ? this.high - (max - min) : this.high));
            grip.setAttribute("aria-valuenow", String(part === "maximum" ? max : min));
            const text = part === "pan" ? `${formatLimit(min)} to ${formatLimit(max)}` : formatLimit(part === "maximum" ? max : min);
            grip.setAttribute("aria-valuetext", formatRasterValue(text, this.valueUnit));
        }
        const limits = range.map(value => this.integer ? formatLimit(value) : formatHistogramMagnitude(value, 4));
        this.limitReadouts.forEach((readout, i) => {
            const exact = formatLimit(range[i]);
            readout.textContent = limits[0] === limits[1] ? exact : limits[i];
            this.inputs[i].title = formatRasterValue(exact, this.valueUnit);
        });
        if (!this.typing) this.inputs.forEach((input, i) => {
            input.value = formatLimit(range[i]);
            input.removeAttribute("aria-invalid");
        });
    }

    /** Enable or disable range editing when the chart's sample changes.
     * @param {boolean} enabled Whether these controls may change the chart.
     * @return {void}
     */
    setEnabled(enabled) {
        for (const control of [...this.inputs, ...this.grips.values(), this.reset, this.rangeTrigger]) control.disabled = !enabled || this.low === this.high;
        if (!enabled) this.drag = null;
    }
}

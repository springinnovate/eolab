/** The 1D histogram and each paired axis share the same editable percentile scale. */
import { DEFAULT_RASTER_PERCENTILES } from "./statistics.js";

/** @typedef {"lower"|"middle"|"upper"} Stop */
/** @typedef {Record<Stop, number>} Ranks */
/** @typedef {Record<Stop, HTMLInputElement>} Inputs */

/** Handles stay in reading order even when two estimates coincide. */
const STOPS = /** @type {const} */ (["lower", "middle", "upper"]);
/** Shared names for fixed drag targets and their L/M/H plot annotations. */
export const PERCENTILE_LABELS = Object.freeze({lower: "Low", middle: "Mid", upper: "High"});

/** Present three ordered percentile ranks without owning the sample or its colors. */
export class HistogramPercentileBar {
    /**
     * Create one scale with native sliders and fixed drag labels and editable percentages below it.
     * @param {Document} doc Document containing the histogram.
     * @param {"x"|"y"} [axis] Identify the paired axis in control names and status descriptions.
     * @param {string} [layer] Distinguish 1D charts shown together.
     */
    constructor(doc, axis, layer = "") {
        this.root = doc.createElement("div");
        this.root.className = "percentile-bar";
        this.track = doc.createElement("div");
        this.track.className = "percentile-track";
        this.track.setAttribute("aria-hidden", "true");
        this.root.append(this.track);
        /** @type {Inputs} */
        this.inputs = {};
        /** @type {Inputs} */
        this.ranks = {};
        /** @type {Record<Stop, HTMLOutputElement>} */
        this.values = {};
        for (const name of STOPS) {
            const target = axis ? axis.toUpperCase() : layer;
            const title = PERCENTILE_LABELS[name] + " percentile" + (target ? " for " + target : "");
            const stop = doc.createElement("div");
            stop.className = `percentile-stop percentile-${name}`;
            const handle = doc.createElement("span");
            handle.className = "percentile-handle";
            const grip = doc.createElement("span");
            grip.textContent = PERCENTILE_LABELS[name];
            grip.setAttribute("aria-hidden", "true");
            const slider = doc.createElement("input");
            slider.type = "range";
            slider.min = "0";
            slider.max = "100";
            slider.step = "1";
            slider.setAttribute("aria-label", title);
            handle.append(grip, slider);

            const edit = doc.createElement("label");
            edit.className = "percentile-edit";
            const rank = doc.createElement("input");
            rank.type = "number";
            rank.inputMode = "numeric";
            rank.step = "1";
            rank.setAttribute("aria-label", title + " rank");
            edit.append(rank, "%");
            const value = doc.createElement("output");
            value.setAttribute("aria-live", "off");
            if (axis) {
                slider.setAttribute("aria-describedby", `bivariate-${axis}-range-status`);
                rank.setAttribute("aria-describedby", `bivariate-${axis}-range-status`);
            }
            const mark = doc.createElement("span");
            mark.className = "percentile-mark";
            mark.setAttribute("aria-hidden", "true");
            stop.append(handle, edit, value, mark);
            this.root.append(stop);
            this.inputs[name] = slider;
            this.ranks[name] = rank;
            this.values[name] = value;
        }
        this.render(DEFAULT_RASTER_PERCENTILES, null, false, false);
    }

    /** Return the accepted ranks for the caller's sample and matching choice.
     * @return {Ranks} Whole percentages in increasing order.
     */
    read() {
        const {lower, middle, upper} = this.inputs;
        return {lower: Number(lower.value), middle: Number(middle.value), upper: Number(upper.value)};
    }

    /**
     * Display the current sample without replacing focused controls or partial edits on redraw.
     * @param {Ranks} settings Accepted ranks.
     * @param {Record<Stop, string>|null} estimates Formatted values with units, or null while unavailable.
     * @param {boolean} available Whether the current sample permits edits.
     * @param {boolean} invalid Whether to mark an invalid rank order.
     * @return {void}
     */
    render(settings, estimates, available, invalid) {
        if (!available) this.drag = null;
        for (const [index, name] of STOPS.entries()) {
            const input = this.inputs[name];
            const rank = this.ranks[name];
            const percent = String(settings[name]);
            const reading = "≈ " + (estimates?.[name] ?? "—");
            if (!available || rank.ownerDocument.activeElement !== rank || input.value !== percent) rank.value = percent;
            if (input.value !== percent) input.value = percent;
            input.disabled = rank.disabled = !available;
            rank.min = String(index === 0 ? 0 : settings[STOPS[index - 1]] + 1);
            rank.max = String(index === 2 ? 100 : settings[STOPS[index + 1]] - 1);
            // At consecutive ranks there may be no legal move until a neighbor moves first.
            const hint = name === "lower" ? "Move Mid right to make room for Low."
                : name === "upper" ? "Move Mid left to make room for High."
                : rank.min === "1" ? "Move High right to make room for Mid."
                : rank.max === "99" ? "Move Low left to make room for Mid."
                : "Move Low left or High right to make room for Mid.";
            for (const field of [input, rank]) {
                if (available && rank.min === rank.max) {
                    field.title = hint;
                    field.setAttribute("aria-description", hint);
                } else {
                    field.title = "";
                    field.removeAttribute("aria-description");
                }
            }
            input.setAttribute("aria-valuetext", `${percent}% ${reading}`);
            input.setAttribute("aria-invalid", String(invalid));
            if (this.values[name].textContent !== reading) this.values[name].textContent = reading;
            this.root.style.setProperty("--" + name, String(settings[name] / 100));
        }
    }

    /**
     * Report edits through the same ordered inputs for dragging, keyboard and exact entry.
     * @param {()=>void} onInput Notify the owning view after accepting a rank.
     * @return {void}
     */
    bind(onInput) {
        this.unbind();
        this.onInput = onInput;
        this.listeners = new AbortController();
        const options = {signal: this.listeners.signal};
        for (const name of STOPS) {
            const slider = this.inputs[name];
            const rank = this.ranks[name];
            slider.addEventListener("input", () => {
                slider.value = this.#boundedRank(name, Number(slider.value));
                onInput();
            }, options);
            slider.addEventListener("pointerdown", event => this.#startDrag(event, name), options);
            rank.addEventListener("focus", () => rank.select(), options);
            rank.addEventListener("pointerup", () => rank.select(), options);
            /** Apply a complete number or restore the last rank if the field is empty. @return {void} */
            const commit = () => {
                if (rank.value !== "") this.#setRank(name, Number(rank.value));
                rank.value = slider.value;
            };
            rank.addEventListener("change", commit, options);
            rank.addEventListener("keydown", event => {
                if (event.key === "ArrowUp" || event.key === "ArrowDown") {
                    event.preventDefault();
                    this.#setRank(name, Number(rank.value || slider.value) + (event.key === "ArrowUp" ? 1 : -1));
                    rank.value = slider.value;
                } else if (event.key === "Enter" || event.key === "Escape") {
                    event.preventDefault();
                    event.stopPropagation();
                    if (event.key === "Enter") commit();
                    else rank.value = slider.value;
                    slider.focus({preventScroll: true});
                }
            }, options);
        }
        this.track.addEventListener("pointerdown", event => this.#startDrag(event), options);
        this.track.addEventListener("pointermove", event => {
            if (this.drag?.id !== event.pointerId) return;
            const {name, start, x, width} = this.drag;
            this.#setRank(name, start + (event.clientX - x) * 100 / width);
        }, options);
        for (const type of ["pointerup", "pointercancel", "lostpointercapture"]) {
            this.track.addEventListener(type, event => {
                if (this.drag?.id !== event.pointerId) return;
                if (type === "pointercancel") this.#setRank(this.drag.name, this.drag.original);
                this.drag = null;
            }, options);
        }
    }

    /** Detach listeners and forget any pointer held by a replaced chart. @return {void} */
    unbind() {
        this.listeners?.abort();
        this.onInput = null;
        this.drag = null;
    }

    /** Clamp a whole percentage between the two unchanged neighbors.
     * @param {Stop} name Handle being edited.
     * @param {number} requested Candidate rank on the shared 0–100 scale.
     * @return {string} Accepted input value.
     */
    #boundedRank(name, requested) {
        const {min, max} = this.ranks[name];
        return String(Math.max(Number(min), Math.min(Number(max), Math.round(requested))));
    }

    /** Notify the owner once per changed rank, even when a drag sends many events between ticks.
     * @param {Stop} name Edited handle.
     * @param {number} requested Percentage before rounding and ordering.
     * @return {void}
     */
    #setRank(name, requested) {
        const input = this.inputs[name];
        const next = this.#boundedRank(name, requested);
        if (input.disabled || next === input.value) return;
        input.value = next;
        this.onInput();
    }

    /** Drag relative to the fixed label or move the nearest mark to a track press.
     * @param {PointerEvent} event Primary press on a handle or the scale.
     * @param {Stop} [handle] Pressed handle, or use the closest rank for a track click.
     * @return {void}
     */
    #startDrag(event, handle) {
        if (event.button !== 0 || this.drag || this.inputs.lower.disabled) return;
        event.preventDefault();
        const {left, width} = this.track.getBoundingClientRect();
        const position = (event.clientX - left) * 100 / width;
        const ranks = this.read();
        const name = handle ?? STOPS.reduce((a, b) =>
            Math.abs(ranks[a] - position) <= Math.abs(ranks[b] - position) ? a : b);
        this.inputs[name].focus({preventScroll: true});
        const original = Number(this.inputs[name].value);
        this.drag = {id: event.pointerId, name, width, original, x: event.clientX, start: handle ? original : position};
        this.track.setPointerCapture(event.pointerId);
        if (!handle) this.#setRank(name, position);
    }
}

/** Edit the color, opacity and position of any stop on a continuous raster gradient. */
import {requireRasterControl} from "./required-control.js";
import {
    RASTER_COLOR_PATTERN,
    formatOpacityPercent, getRasterStops, getRasterStyleColor, getRasterStyleOpacity, interpolateRasterColor, rampFraction, withRasterStops,
} from "./style.js";

/** @typedef {import("./style.js").RasterStop} RasterStop */
/** @typedef {import("./style.js").RasterStyle} RasterStyle */
/** @typedef {{pointerId:number, index:number, x:number, value:number, low:number, high:number, width:number}} MarkerDrag */

/**
 * Convert percent text to a fraction before rounding it to a JavaScript number.
 * @param {HTMLInputElement} input Numeric percentage, optionally in scientific notation.
 * @return {number} Opacity fraction, or NaN for an empty field.
 */
export function readOpacityPercent(input) {
    const [digits, exponent = "0"] = String(input.value).toLowerCase().split("e");
    return digits === "" ? NaN : Number(`${digits}e${Number(exponent) - 2}`);
}

/**
 * Insert halfway between neighbors or extend the scale with the nearest endpoint's appearance.
 * Sample at exactly one half before rounding the suggested value for the number field.
 * @param {RasterStop[]} stops Current ordered stops.
 * @param {number} index Number of stops before the new one.
 * @return {RasterStop} Suggested value and appearance for the new stop.
 */
function insertionStop(stops, index) {
    const left = stops[index - 1], right = stops[index];
    const position = !left ? right.value - (stops[1].value / 2 - right.value / 2)
        : !right ? left.value + (left.value / 2 - stops.at(-2).value / 2) : left.value / 2 + right.value / 2;
    const rounded = Number(position.toPrecision(14));
    const value = rounded > (left?.value ?? -Infinity) && rounded < (right?.value ?? Infinity) ? rounded : position;
    if (!left || !right) return {...(left ?? right), value};
    return {value, color: interpolateRasterColor(left.color, right.color, 0.5), opacity: (left.opacity + right.opacity) / 2};
}

/**
 * Keep enough significant digits to distinguish nearby pointer positions, even across zero.
 * @param {number} value Value estimated from the pointer.
 * @param {number} step Smallest difference the gesture can resolve.
 * @return {number} Editable number rounded to the scale of the gesture.
 */
function roundedPosition(value, step) {
    const digits = Math.max(0, Math.ceil(-Math.log10(step)));
    return digits > 100 ? value : Number(value.toFixed(digits));
}

/** @typedef {{root:HTMLTableRowElement,choice:HTMLButtonElement,value:HTMLInputElement,color:HTMLInputElement,hex:HTMLInputElement,opacity:HTMLInputElement,remove:HTMLButtonElement}} StopRow */

/** Read one row in raster units, keeping invalid drafts for the style validator.
 * @param {StopRow} row Editable value, color and opacity for one stop.
 * @return {RasterStop} Candidate stop with opacity as a fraction.
 */
function readStopRow({value, hex, opacity}) {
    return {value: value.valueAsNumber, color: hex.value.toLowerCase(), opacity: readOpacityPercent(opacity)};
}

/** Keep the editable stop table and draggable markers on one continuous scale. */
export class RasterColorStopEditor {
    /** @type {RasterStop[]} Ordered draft, separate from the layer's committed appearance. */
    #stops = [];
    /** @type {StopRow[]} Editable rows, including incomplete input. */
    #rows = [];
    /** @type {number} Row highlighted in the table and on the ramp. */
    #selected = 0;
    /** @type {MarkerDrag|null} Original scale and value for the active pointer gesture. */
    #drag = null;
    /** @type {AbortController|null} Listeners shared by the current table rows and ramp markers. */
    #rowEvents = null;
    /** @type {AbortController|null} Listeners for the fixed controls while bound. */
    #events = null;
    /** @type {string} Band unit used in the gradient readout. */
    #unit = "";
    /** @type {{low:number,high:number}|null} Display bounds, independent of the style endpoints. */
    #ruler = null;

    /**
     * Locate the gradient and the table for editing all of its color stops.
     * @param {Document} doc Document owning the Style raster panel.
     * @param {() => void} preview Redraw the legend from the current draft during a drag.
     * @throws {Error} If an editor element is missing.
     */
    constructor(doc, preview) {
        this.doc = doc;
        this.preview = preview;
        this.track = requireRasterControl(doc, "#raster-legend");
        this.markers = requireRasterControl(doc, "#raster-stop-markers");
        this.choices = requireRasterControl(doc, "#raster-stop-choices");
        this.details = requireRasterControl(doc, "#raster-stop-editor");
        this.count = requireRasterControl(doc, "#raster-stop-count");
        this.position = requireRasterControl(doc, "#raster-stop-position");
        this.add = requireRasterControl(doc, "#add-raster-stop");
        this.before = requireRasterControl(doc, "#add-raster-stop-before");
        this.after = requireRasterControl(doc, "#add-raster-stop-after");
        this.error = requireRasterControl(doc, "#raster-style-error");
        this.heading = requireRasterControl(doc, "#raster-stop-heading");
    }

    /**
     * Send manual edits through the viewer's ordinary validation and commit handlers.
     * @param {import("./appearance-controls-view.js").RasterAppearanceHandlers} handlers Appearance callbacks.
     * @return {void}
     */
    bind(handlers) {
        this.handlers = handlers;
        this.#events = new AbortController();
        const {signal} = this.#events;
        this.add.addEventListener("click", () => {
            const next = Math.min(this.#selected + 1, this.#stops.length - 1);
            this.#insert(insertionStop(this.#stops, next));
        }, {signal});
        // Cancel the captured gesture before the enclosing sheet handles Escape.
        this.doc.defaultView.addEventListener("keydown", event => {
            if (event.key !== "Escape" || !this.#drag) return;
            event.preventDefault();
            event.stopImmediatePropagation();
            this.#cancelDrag();
        }, {capture: true, signal});
        this.before.addEventListener("click", () => this.#insert(insertionStop(this.#stops, this.#selected)), {signal});
        this.after.addEventListener("click", () => this.#insert(insertionStop(this.#stops, this.#selected + 1)), {signal});
        this.track.addEventListener("pointermove", event => {
            if (!this.#stops.length || this.add.disabled || this.#drag) return;
            const value = this.#pointerValue(event);
            const {low, high} = this.#ruler;
            const at = low === high ? 0.5 : rampFraction(value, low, high);
            this.track.style.setProperty("--ruler-position", at * 100 + "%");
            this.#showPosition(value, this.#stops.some(stop => stop.value === value) ? "Select" : "+ Add at");
        }, {signal});
        this.track.addEventListener("pointerleave", () => {
            this.track.style.setProperty("--ruler-position", "");
            if (this.#stops.length && !this.#blocked()) this.#showPosition(this.#stops[this.#selected].value);
        }, {signal});
        this.track.addEventListener("click", event => {
            if (this.add.disabled || this.#drag || !this.#stops.length) return;
            if (this.#blocked()) {
                this.details.open = true;
                this.position.textContent = "Correct the highlighted value before adding a stop.";
                return;
            }
            const value = this.#pointerValue(event);
            const index = this.#stops.findIndex(stop => stop.value === value);
            if (index >= 0) {
                this.details.open = true;
                this.#select(index);
                this.#showPosition(value, "Selected stop " + (index + 1) + " at");
                return;
            }
            const style = withRasterStops({}, this.#stops);
            this.#insert({value, color: getRasterStyleColor(style, value), opacity: getRasterStyleOpacity(style, value)});
        }, {signal});
        this.#buildControls();
    }

    /** Release pointer state and all direct listeners. @return {void} */
    unbind() {
        this.#cancelDrag();
        this.#events?.abort();
        this.#rowEvents?.abort();
        this.handlers = null;
    }

    /**
     * Restore the target's editable stop rows and keep the selection on palette changes.
     * @param {RasterStyle} style Committed appearance to display.
     * @param {string} [valueUnit] Unit of this layer, unchanged for a palette or range update.
     * @return {void}
     */
    setStyle(style, valueUnit) {
        this.#drag = null;
        if (valueUnit !== undefined) {
            this.#unit = valueUnit;
            this.heading.textContent = valueUnit ? "Value (" + valueUnit + ")" : "Value";
        }
        const stops = getRasterStops(style);
        if (valueUnit !== undefined || this.#stops[0]?.value !== style.minimum ||
            this.#stops.at(-1)?.value !== style.maximum) this.#ruler = null;
        const sameValues = stops.length === this.#stops.length &&
            stops.every((stop, i) => stop.value === this.#stops[i].value);
        this.#stops = stops;
        this.#selected = sameValues ? this.#selected : Math.floor(stops.length / 2);
        if (this.#rows.length !== stops.length) this.#buildControls();
        else this.#writeRows();
    }

    /**
     * Return every field in gradient order, including invalid drafts for ordinary style validation.
     * @return {RasterStop[]} Numeric values with their own colors and opacities.
     */
    readStops() {
        return this.#orderedRows().map(readStopRow);
    }

    /** Sort complete rows so crossing a neighbor carries both color and opacity.
     * @return {StopRow[]} Candidate order, leaving fields mounted during validation.
     */
    #orderedRows() {
        return this.#rows.slice().sort((a, b) => a.value.valueAsNumber - b.value.valueAsNumber);
    }

    /** Mark the input that needs correction after validating the whole appearance.
     * @param {(Error & {fieldGroup?:string})|null} error Stop validation failure or null to clear the feedback.
     * @return {void}
     */
    markError(error) {
        for (const {value, hex, opacity} of this.#rows) {
            for (const input of [value, hex, opacity]) input.removeAttribute("aria-invalid");
        }
        if (!error) return;
        const key = error.fieldGroup === "colors" ? "hex" : error.fieldGroup === "opacities" ? "opacity" : "value";
        const invalid = this.#rows.filter(row => key === "hex" ? !RASTER_COLOR_PATTERN.test(row.hex.value)
            : !row[key].value || row[key].validity?.valid === false);
        if (key === "value" && this.#rows.length !== 3 && !invalid.length) {
            const sorted = this.#orderedRows();
            sorted.forEach((row, i) => {
                if (row.value.valueAsNumber === sorted[i - 1]?.value.valueAsNumber ||
                    row.value.valueAsNumber === sorted[i + 1]?.value.valueAsNumber) invalid.push(row);
            });
        }
        if (!invalid.length && this.#rows.length) invalid.push(this.#rows[this.#selected]);
        for (const row of invalid) row[key].setAttribute("aria-invalid", "true");
    }

    /** Keep the last valid gradient while the user corrects incomplete input.
     * @return {boolean} Whether insertion, removal and marker gestures are unavailable.
     */
    #blocked() {
        return this.before.disabled || Boolean(this.#drag) || this.#rows.some(({value, hex, opacity}) =>
            [value, hex, opacity].some(input => input.getAttribute("aria-invalid") === "true"));
    }

    /** Apply the normal preview or commit policy and move other rows around the focused field.
     * @param {StopRow} row Edited stop.
     * @param {HTMLInputElement} input Changed field.
     * @param {boolean} commit Whether the user completed the change.
     * @return {void}
     */
    #edit(row, input, commit) {
        this.#selected = this.#rows.indexOf(row);
        if (input === row.color) row.hex.value = row.color.value;
        if (input === row.hex && RASTER_COLOR_PATTERN.test(row.hex.value)) row.color.value = row.hex.value.toLowerCase();
        if (commit) this.handlers.onStyleChange();
        else this.handlers.onStyleInput(input === row.color || input === row.hex);
        if (this.#blocked()) return;
        this.#rows = this.#orderedRows();
        this.#stops = this.#rows.map(readStopRow);
        this.#selected = this.#rows.indexOf(row);
        // Moving the edited input itself would blur it and end an unfinished number.
        for (let i = 0; i < this.#selected; i++) {
            const target = this.choices.children[i];
            if (target !== this.#rows[i].root) this.choices.insertBefore(this.#rows[i].root, target);
        }
        for (let i = this.#rows.length - 1; i > this.#selected; i--) {
            if (this.choices.children[i] !== this.#rows[i].root) {
                this.choices.insertBefore(this.#rows[i].root, this.#rows[i + 1]?.root ?? null);
            }
        }
        this.#drawButtons();
        if (!commit) this.preview();
    }

    /** Reverse the colors, preserving positions, opacity and incomplete number fields. @return {void} */
    reverseColors() {
        const colors = this.#rows.map(row => row.hex.value).reverse();
        this.#rows.forEach((row, i) => {
            row.hex.value = colors[i];
            row.color.value = this.#stops[i].color = colors[i].toLowerCase();
        });
        this.#drawButtons();
    }

    /** Enable or disable keyboard, table and pointer edits together.
     * @param {boolean} enabled Whether the viewer accepts manual style edits.
     * @return {void}
     */
    setEnabled(enabled) {
        if (!enabled) this.#cancelDrag();
        this.track.setAttribute("aria-disabled", String(!enabled));
        this.add.disabled = this.before.disabled = this.after.disabled = !enabled;
        for (const marker of this.markers.children) marker.disabled = !enabled;
        for (const {choice, value, color, hex, opacity, remove} of this.#rows) {
            for (const field of [choice, value, color, hex, opacity]) field.disabled = !enabled;
            remove.disabled = !enabled || this.#rows.length <= 2;
        }
    }

    /** Select a row without touching unfinished input or the current caret.
     * @param {number} index Row in the displayed order.
     * @return {void}
     */
    #select(index) {
        this.#selected = index;
        this.#drawButtons();
    }

    /** Populate the table after a change to the stop count or a new committed style. @return {void} */
    #writeRows() {
        this.#stops.forEach((stop, i) => {
            const row = this.#rows[i];
            row.value.value = String(stop.value);
            row.color.value = row.hex.value = stop.color;
            row.opacity.value = formatOpacityPercent(stop.opacity);
        });
        this.#drawButtons();
    }

    /** Create a numbered row whose fields always edit that stop, including after sorting.
     * @param {AbortSignal} signal Listener lifetime for this set of rows.
     * @return {StopRow} Mounted fields and commands in table order.
     */
    #addRow(signal) {
        const root = this.doc.createElement("tr");
        const choice = this.doc.createElement("button"), remove = this.doc.createElement("button");
        choice.type = remove.type = "button";
        choice.className = "raster-stop-choice";
        remove.className = "sheet-action";
        remove.textContent = "×";
        const value = this.doc.createElement("input"), opacity = this.doc.createElement("input");
        value.type = opacity.type = "number";
        value.step = opacity.step = "any";
        opacity.min = "0";
        opacity.max = "100";
        const color = this.doc.createElement("input"), hex = this.doc.createElement("input");
        color.type = "color";
        hex.type = "text";
        hex.spellcheck = false;
        hex.autocomplete = "off";
        hex.title = "Enter a six-digit hex color, such as #21918c.";
        const row = {root, choice, value, color, hex, opacity, remove};
        for (const controls of [[choice], [value], [color, hex], [opacity], [remove]]) {
            const cell = this.doc.createElement(controls[0] === choice ? "th" : "td");
            if (controls[0] === choice) cell.scope = "row";
            cell.append(...controls);
            root.append(cell);
        }
        this.choices.append(root);
        for (const input of [value, color, hex, opacity]) {
            input.setAttribute("aria-describedby", "raster-style-error");
            if (!this.handlers) continue;
            input.addEventListener("focus", () => {
                this.#cancelDrag();
                this.#select(this.#rows.indexOf(row));
            }, {signal});
            input.addEventListener("input", () => this.#edit(row, input, false), {signal});
            input.addEventListener("change", () => this.#edit(row, input, true), {signal});
        }
        if (this.handlers) {
            choice.addEventListener("click", () => {
                this.#cancelDrag();
                this.#select(this.#rows.indexOf(row));
            }, {signal});
            remove.addEventListener("click", () => {
                if (this.#blocked()) return;
                this.#selected = this.#rows.indexOf(row);
                this.#removeSelected();
            }, {signal});
        }
        return row;
    }

    /** Rebuild the rows and corresponding marker gestures when the stop count changes. @return {void} */
    #buildControls() {
        this.#rowEvents?.abort();
        this.#rowEvents = new AbortController();
        const {signal} = this.#rowEvents;
        this.markers.replaceChildren();
        this.choices.replaceChildren();
        this.count.textContent = "(" + this.#stops.length + ")";
        this.#rows = this.#stops.map(() => this.#addRow(signal));
        for (const index of this.#stops.keys()) {
            const marker = this.doc.createElement("button");
            marker.className = "raster-stop-marker";
            marker.type = "button";
            this.markers.append(marker);
            marker.setAttribute("aria-describedby", "raster-stop-help");
            if (!this.handlers) continue;
            marker.addEventListener("click", () => {
                if (this.#blocked()) return;
                this.details.open = true;
                this.#select(index);
            }, {signal});
            marker.addEventListener("keydown", event => this.#moveByKey(index, event), {signal});
            marker.addEventListener("pointerdown", event => this.#startDrag(index, event), {signal});
            marker.addEventListener("pointermove", event => this.#movePointer(event), {signal});
            marker.addEventListener("pointerup", event => {
                if (event.pointerId !== this.#drag?.pointerId) return;
                const moved = this.#drag.value !== this.#stops[index].value;
                this.#drag = null;
                if (moved) this.#commit(false);
            }, {signal});
            marker.addEventListener("lostpointercapture", () => this.#cancelDrag(), {signal});
        }
        this.setEnabled(!this.before.disabled);
        this.#writeRows();
    }

    /** Keep the ruler still until a new range or a typed value needs more space.
     * Reserve a fifth of the track beyond each endpoint for dragging. Coincident
     * stops retain the named percentile or class labels until separated.
     * @param {number} minimum First stop in the current preview.
     * @param {number} maximum Last stop in the current preview.
     * @return {{low:number,high:number}} The scale shared by painting, insertion and movement.
     */
    rulerFor(minimum, maximum) {
        if (!this.#ruler || minimum < this.#ruler.low || maximum > this.#ruler.high || minimum === maximum) {
            const padding = maximum / 3 - minimum / 3;
            const low = minimum - padding, high = maximum + padding;
            this.#ruler = {low: Number.isFinite(low) ? low : minimum, high: Number.isFinite(high) ? high : maximum};
        }
        return this.#ruler;
    }

    /** Convert the pointer to the same value for the hover readout and insertion.
     * @param {MouseEvent} event Pointer over the continuous ramp.
     * @return {number} Raster value rounded to the pixel spacing on the fixed ruler.
     */
    #pointerValue(event) {
        const {left, width} = this.track.getBoundingClientRect();
        const fraction = (event.clientX - left) / width;
        const {low, high} = this.#ruler;
        if (high === low) return low;
        // Treat a click on a stop's own pixel as selection, even for a long decimal.
        const hit = this.#stops.find(stop => Math.abs(rampFraction(stop.value, low, high) - fraction) * width <= 0.5);
        if (hit) return hit.value;
        if (fraction <= 0) return low;
        if (fraction >= 1) return high;
        const rounded = roundedPosition((1 - fraction) * low + fraction * high, high / width - low / width);
        return Math.max(low, Math.min(high, rounded));
    }

    /** Show the current value and relative position without editing the style.
     * @param {number} value Value under the pointer or at the selected stop.
     * @param {string} [action] Pending pointer action or confirmed edit.
     * @return {void}
     */
    #showPosition(value, action = "") {
        const {low, high} = this.#ruler;
        const label = [action, value, this.#unit].filter(part => part !== "").join(" ");
        this.position.textContent = low === high ? label :
            label + " · " + Math.round(rampFraction(value, low, high) * 1000) / 10 + "%";
    }

    /** Reflect the current order and mark the selected position in both controls. @return {void} */
    #drawButtons() {
        if (!this.#stops.length) return;
        const {low, high} = this.rulerFor(this.#stops[0].value, this.#stops.at(-1).value);
        this.#stops.forEach(({value, color}, i) => {
            const {root, choice, value: field, color: swatch, hex, opacity, remove} = this.#rows[i];
            const marker = this.markers.children[i];
            const tied = this.#stops[i - 1]?.value === value || this.#stops[i + 1]?.value === value;
            const label = tied ? value + " (" + ["minimum", "midpoint", "maximum"][i] + ")" : String(value);
            const stop = "color stop " + (i + 1);
            choice.textContent = String(i + 1);
            choice.title = label;
            field.title = label;
            choice.setAttribute("aria-label", "Select " + stop + ", " + label);
            field.setAttribute("aria-label", this.heading.textContent + " for " + stop);
            swatch.setAttribute("aria-label", "Color for " + stop);
            hex.setAttribute("aria-label", "Hex color for " + stop);
            opacity.setAttribute("aria-label", "Opacity % for " + stop);
            remove.title = "Remove " + stop;
            remove.setAttribute("aria-label", remove.title);
            root.classList.toggle("is-selected", this.#selected === i);
            choice.setAttribute("aria-pressed", String(this.#selected === i));
            marker.setAttribute("aria-pressed", String(this.#selected === i));
            marker.style.setProperty("--stop-color", color);
            marker.title = label;
            marker.setAttribute("aria-label", "Move color stop " + label);
            const fraction = low === high ? (i + 0.5) / 3 : rampFraction(value, low, high);
            marker.style.left = fraction * 100 + "%";
        });
        this.#showPosition(this.#stops[this.#selected].value);
        this.fitMarkers();
        const viewport = this.choices.closest("div");
        if (viewport && viewport.scrollHeight > viewport.clientHeight) {
            const table = viewport.getBoundingClientRect();
            const selected = this.#rows[this.#selected].root.getBoundingClientRect();
            if (selected.top < table.top + this.heading.offsetHeight || selected.bottom > table.bottom) {
                viewport.scrollTop += selected.top - table.top + (selected.height - table.height) / 2;
            }
        }
    }

    /** Keep nearby stops selectable in the list when they would overlap on the gradient.
     * @return {void}
     */
    fitMarkers() {
        const width = this.track.clientWidth;
        if (!width || !this.#stops.length) return;
        const spacing = this.doc.defaultView.matchMedia("(pointer: coarse)").matches ? 44 : 24;
        const visible = [];
        const priority = new Set([this.#selected, 0, this.#stops.length - 1, ...this.#stops.keys()]);
        for (const i of priority) {
            const marker = this.markers.children[i];
            const x = parseFloat(marker.style.left) * width / 100;
            const crowded = visible.some(position => Math.abs(position - x) < spacing);
            marker.toggleAttribute("data-crowded", crowded);
            marker.tabIndex = crowded ? -1 : 0;
            if (!crowded) visible.push(x);
        }
    }

    /**
     * Insert an interpolated stop without changing the existing gradient outside rounding precision.
     * @param {RasterStop} stop Position and initial appearance sampled from the gradient.
     * @return {void}
     */
    #insert(stop) {
        if (this.#blocked()) return;
        if (this.#stops.some((stop, i) => stop.value === this.#stops[i - 1]?.value)) {
            this.error.textContent = "Two stops share a value. Give them different values before adding a stop.";
            return;
        }
        if (!Number.isFinite(stop.value) || this.#stops.some(existing => existing.value === stop.value)) {
            this.error.textContent = "Choose a different value. The new stop needs space between its neighbors.";
            return;
        }
        this.#stops.push(stop);
        this.#stops.sort((a, b) => a.value - b.value);
        this.#changeCount(this.#stops.indexOf(stop));
        this.#showPosition(stop.value, "Added stop at");
    }

    /** Remove a stop without leaving an unusable two-stop ramp. @return {void} */
    #removeSelected() {
        const other = this.#stops.filter((_, i) => i !== this.#selected);
        if (other[0].value === other.at(-1).value) {
            this.error.textContent = "The two remaining stops would have the same value. Change one value first.";
            return;
        }
        this.#stops = other;
        this.#changeCount(Math.min(this.#selected, other.length - 1));
    }

    /** Reveal and focus the new selection after inserting or removing a color.
     * @param {number} index Index in the updated list.
     * @return {void}
     */
    #changeCount(index) {
        this.details.open = true;
        this.#selected = index;
        this.#buildControls();
        this.#commit(true);
        const field = this.#rows[index].value;
        field.focus();
        field.select();
    }

    /** Forward a completed gesture to ordinary manual style handling.
     * @param {boolean} colors Whether the palette now has custom colors.
     * @return {void}
     */
    #commit(colors) {
        this.handlers.onStyleInput(colors);
        this.handlers.onStyleChange();
    }

    /** Delete a stop or adjust its value without crossing a neighbor.
     * @param {number} index Focused position.
     * @param {KeyboardEvent} event Delete or an arrow key, optionally with Shift for ten steps.
     * @return {void}
     */
    #moveByKey(index, event) {
        if (event.key === "Delete" && !this.#blocked() && !this.#drag) {
            event.preventDefault();
            event.stopPropagation();
            if (this.#stops.length > 2) {
                this.#selected = index;
                this.#removeSelected();
            }
            return;
        }
        const sign = {ArrowLeft: -1, ArrowDown: -1, ArrowRight: 1, ArrowUp: 1}[event.key];
        if (!sign || this.#blocked()) return;
        event.preventDefault();
        const span = this.#stops.at(-1).value - this.#stops[0].value;
        const step = span > 0 ? 10 ** Math.min(0, Math.floor(Math.log10(span / 100))) : 1;
        const value = this.#stops[index].value + sign * step * (event.shiftKey ? 10 : 1);
        if (this.#move(index, value)) {
            this.details.open = true;
            this.#commit(false);
        }
    }

    /** Capture one pointer against the initial scale, independent of subsequent panel redraws.
     * @param {number} index Dragged stop.
     * @param {PointerEvent} event Pointer press on a marker.
     * @return {void}
     */
    #startDrag(index, event) {
        if (event.button !== 0 || this.#blocked()) return;
        this.details.open = true;
        this.#select(index);
        const {low, high} = this.#ruler;
        if (low === high) return;
        this.#drag = {pointerId: event.pointerId, index, x: event.clientX, value: this.#stops[index].value,
            low, high, width: this.track.clientWidth};
        event.currentTarget.setPointerCapture(event.pointerId);
    }

    /** Preview a drag without starting map updates for intermediate pointer positions.
     * @param {PointerEvent} event Motion of the captured pointer.
     * @return {void}
     */
    #movePointer(event) {
        const drag = this.#drag;
        if (!drag || drag.pointerId !== event.pointerId) return;
        const step = drag.high / drag.width - drag.low / drag.width;
        const delta = event.clientX - drag.x;
        const value = delta === 0 ? drag.value : roundedPosition(drag.value + step * delta, step);
        if (this.#move(drag.index, Math.max(drag.low, Math.min(drag.high, value)))) this.preview();
    }

    /** Restore the original value when capture is lost without a release. @return {void} */
    #cancelDrag() {
        if (!this.#drag) return;
        const {index, value} = this.#drag;
        this.#stops[index].value = value;
        this.#rows[index].value.value = String(value);
        this.#drag = null;
        this.#select(index);
        this.preview();
    }

    /** Move a marker to a representable position while keeping its two neighbors in order.
     * @param {number} index Marker being edited.
     * @param {number} value Candidate position.
     * @return {boolean} Whether the position changed.
     */
    #move(index, value) {
        if (!Number.isFinite(value) || value === this.#stops[index].value ||
            value <= this.#stops[index - 1]?.value || value >= this.#stops[index + 1]?.value) return false;
        this.#stops[index].value = value;
        this.#rows[index].value.value = String(value);
        this.#select(index);
        return true;
    }
}

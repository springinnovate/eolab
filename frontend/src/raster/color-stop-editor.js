/** Edit the color, opacity and position of any stop on a continuous raster gradient. */
import {requireRasterControl} from "./required-control.js";
import {
    getRasterStops, getRasterStyleColor, getRasterStyleOpacity, interpolateRasterColor, rampFraction, withRasterStops,
} from "./style.js";

/** @typedef {import("./style.js").RasterStop} RasterStop */
/** @typedef {import("./style.js").RasterStyle} RasterStyle */
/** @typedef {{pointerId:number, x:number, value:number, low:number, high:number, width:number}} MarkerDrag */

const opacityPercentFormat = new Intl.NumberFormat("en-US", {
    style: "percent", useGrouping: false, maximumSignificantDigits: 17,
});

/**
 * Show the full saved opacity as a decimal percentage in a number input.
 * @param {number} opacity Fraction from zero through one.
 * @return {string} Input text without the percent sign already in the label.
 */
export function formatOpacityPercent(opacity) {
    return opacityPercentFormat.format(opacity).slice(0, -1);
}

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

/** Present one selected stop and keep every value accessible when gradient markers overlap. */
export class RasterColorStopEditor {
    /** @type {RasterStop[]} Ordered draft, separate from the layer's committed appearance. */
    #stops = [];
    /** @type {number} Index represented by the editable fields. */
    #selected = 0;
    /** @type {MarkerDrag|null} Original scale and value for the active pointer gesture. */
    #drag = null;
    /** @type {AbortController|null} Direct listeners for the current list of positions. */
    #buttons = null;
    /** @type {AbortController|null} Listeners for the fixed controls while bound. */
    #events = null;

    /**
     * Locate the shared gradient and the fields that edit one selected position.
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
        this.before = requireRasterControl(doc, "#add-raster-stop-before");
        this.after = requireRasterControl(doc, "#add-raster-stop-after");
        this.remove = requireRasterControl(doc, "#remove-raster-stop");
        this.error = requireRasterControl(doc, "#raster-style-error");
        this.inputs = {
            thresholds: requireRasterControl(doc, "#raster-stop-value"),
            colors: requireRasterControl(doc, "#raster-stop-color"),
            opacities: requireRasterControl(doc, "#raster-stop-opacity"),
        };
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
        for (const input of Object.values(this.inputs)) {
            input.addEventListener("input", () => {
                handlers.onStyleInput(input === this.inputs.colors);
                this.#acceptInput();
            }, {signal});
            input.addEventListener("change", () => {
                this.#acceptInput();
                handlers.onStyleChange();
            }, {signal});
        }
        this.before.addEventListener("click", () => this.#insert(insertionStop(this.#stops, this.#selected)), {signal});
        this.after.addEventListener("click", () => this.#insert(insertionStop(this.#stops, this.#selected + 1)), {signal});
        this.remove.addEventListener("click", () => this.#removeSelected(), {signal});
        this.track.addEventListener("click", event => {
            const {left, width} = this.track.getBoundingClientRect();
            const fraction = (event.clientX - left) / width;
            const low = this.#stops[0].value, high = this.#stops.at(-1).value;
            const value = roundedPosition((1 - fraction) * low + fraction * high, high / width - low / width);
            const style = withRasterStops({}, this.#stops);
            this.#insert({value, color: getRasterStyleColor(style, value), opacity: getRasterStyleOpacity(style, value)});
        }, {signal});
        this.#buildButtons();
    }

    /** Release pointer state and all direct listeners. @return {void} */
    unbind() {
        this.#cancelDrag();
        this.#events?.abort();
        this.#buttons?.abort();
        this.handlers = null;
    }

    /**
     * Restore all stops, retaining the selection on palette changes.
     * @param {RasterStyle} style Committed appearance to display.
     * @return {void}
     */
    setStyle(style) {
        this.#drag = null;
        const stops = getRasterStops(style);
        const sameValues = stops.length === this.#stops.length &&
            stops.every((stop, i) => stop.value === this.#stops[i].value);
        this.#stops = stops;
        this.#select(sameValues ? this.#selected : Math.floor(stops.length / 2));
    }

    /**
     * Read the exact field text, including unfinished numeric edits, for style validation.
     * @return {RasterStop[]} Candidate order with colors and opacity attached to their values.
     */
    readStops() {
        return this.#readDraft().stops;
    }

    /** Move the selected stop with its color and opacity when its value passes a neighbor.
     * @return {{stops:RasterStop[],selected:number}} Candidate stops and new position of the active fields.
     */
    #readDraft() {
        const {thresholds, colors, opacities} = this.inputs;
        const edited = {
            value: thresholds.value === "" ? NaN : Number(thresholds.value),
            color: colors.value,
            opacity: readOpacityPercent(opacities),
        };
        const stops = this.#stops.slice();
        stops[this.#selected] = edited;
        stops.sort((a, b) => a.value - b.value);
        return {stops, selected: stops.indexOf(edited)};
    }

    /** Update the ordered draft while leaving the user's active input and caret alone. @return {void} */
    #acceptInput() {
        if (this.#blocked()) return;
        const {stops, selected} = this.#readDraft();
        this.#stops = stops;
        this.#selected = selected;
        this.#drawButtons();
    }

    /** Keep an invalid field available for correction before switching to another stop.
     * @return {boolean} Whether the editor is unavailable or has an invalid stop.
     */
    #blocked() {
        return this.before.disabled || Object.values(this.inputs).some(input => input.getAttribute("aria-invalid") === "true");
    }

    /** Reverse the list of colors without changing positions, opacity or unfinished numeric inputs. @return {void} */
    reverseColors() {
        const colors = this.#stops.map(stop => stop.color).reverse();
        this.#stops.forEach((stop, i) => { stop.color = colors[i]; });
        this.inputs.colors.value = colors[this.#selected];
        this.#drawButtons();
    }

    /**
     * Enable or disable the whole editor, including keyboard and pointer actions.
     * @param {boolean} enabled Whether the viewer accepts manual style edits.
     * @return {void}
     */
    setEnabled(enabled) {
        if (!enabled) this.#cancelDrag();
        this.track.setAttribute("aria-disabled", String(!enabled));
        for (const element of [this.before, this.after, ...Object.values(this.inputs),
            ...this.markers.children, ...this.choices.children]) element.disabled = !enabled;
        this.remove.disabled = !enabled || this.#stops.length <= 2;
    }

    /**
     * Make one numeric field set the editor for the selected stop.
     * @param {number} index Current stop position.
     * @return {void}
     */
    #select(index) {
        this.#selected = index;
        const {value, color, opacity} = this.#stops[index];
        this.inputs.thresholds.value = String(value);
        this.inputs.colors.value = color;
        this.inputs.opacities.value = formatOpacityPercent(opacity);
        if (this.choices.children.length !== this.#stops.length) this.#buildButtons();
        else this.#drawButtons();
    }

    /** Create one selection button and one draggable marker for each value.
     * @return {void}
     */
    #buildButtons() {
        this.#buttons?.abort();
        this.#buttons = new AbortController();
        const {signal} = this.#buttons;
        this.markers.replaceChildren();
        this.choices.replaceChildren();
        this.count.textContent = "(" + this.#stops.length + ")";
        this.remove.disabled = this.before.disabled || this.#stops.length <= 2;
        for (const index of this.#stops.keys()) {
            const choice = this.doc.createElement("button");
            const marker = this.doc.createElement("button");
            choice.className = "raster-stop-choice";
            marker.className = "raster-stop-marker";
            this.choices.append(choice);
            this.markers.append(marker);
            for (const button of [choice, marker]) {
                button.type = "button";
                button.disabled = this.before.disabled;
                if (!this.handlers) continue;
                button.addEventListener("click", () => {
                    if (!this.#blocked()) {
                        this.details.open = true;
                        this.#select(index);
                    }
                }, {signal});
            }
            marker.setAttribute("aria-describedby", "raster-stop-help");
            if (!this.handlers) continue;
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
        this.#drawButtons();
    }

    /** Reflect the current order and mark the selected position in both controls. @return {void} */
    #drawButtons() {
        const low = this.#stops[0]?.value, high = this.#stops.at(-1)?.value;
        this.#stops.forEach(({value, color}, i) => {
            const choice = this.choices.children[i], marker = this.markers.children[i];
            const tied = this.#stops[i - 1]?.value === value || this.#stops[i + 1]?.value === value;
            const label = tied ? value + " (" + ["minimum", "midpoint", "maximum"][i] + ")" : String(value);
            choice.textContent = label;
            for (const button of [choice, marker]) {
                button.style.setProperty("--stop-color", color);
                button.setAttribute("aria-pressed", String(this.#selected === i));
            }
            marker.title = label;
            marker.setAttribute("aria-label", "Move color stop " + label);
            const fraction = low === high ? (i + 0.5) / 3 : rampFraction(value, low, high);
            marker.style.left = fraction * 100 + "%";
        });
        this.fitMarkers();
        if (this.choices.scrollHeight > this.choices.clientHeight) {
            const list = this.choices.getBoundingClientRect();
            const selected = this.choices.children[this.#selected].getBoundingClientRect();
            if (selected.top < list.top || selected.bottom > list.bottom) {
                this.choices.scrollTop += selected.top - list.top + (selected.height - list.height) / 2;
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
        this.#select(index);
        this.#commit(true);
        this.inputs.thresholds.focus();
        this.inputs.thresholds.select();
    }

    /** Forward a completed gesture to ordinary manual style handling.
     * @param {boolean} colors Whether the palette now has custom colors.
     * @return {void}
     */
    #commit(colors) {
        this.handlers.onStyleInput(colors);
        this.handlers.onStyleChange();
    }

    /** Adjust a stop in raster units without crossing a neighbor.
     * @param {number} index Focused position.
     * @param {KeyboardEvent} event Arrow key, optionally with Shift for ten steps.
     * @return {void}
     */
    #moveByKey(index, event) {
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
        if (event.button !== 0 || this.#drag || this.#blocked()) return;
        this.details.open = true;
        this.#select(index);
        const low = this.#stops[0].value, high = this.#stops.at(-1).value;
        if (low === high) return;
        this.#drag = {pointerId: event.pointerId, x: event.clientX, value: this.#stops[index].value,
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
        if (this.#move(this.#selected, value)) this.preview();
    }

    /** Restore the original value when capture is lost without a release. @return {void} */
    #cancelDrag() {
        if (!this.#drag) return;
        this.#stops[this.#selected].value = this.#drag.value;
        this.#drag = null;
        this.#select(this.#selected);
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
        this.#select(index);
        return true;
    }
}

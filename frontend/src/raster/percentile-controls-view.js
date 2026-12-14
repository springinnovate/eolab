/** Inspect histogram percentiles and opt into rescaling one raster view. */
import { estimateRasterHistogramPercentile } from "./statistics.js";
import { getRasterStyleColor } from "./style.js";
import { formatHistogramMagnitude } from "./histogram-axes.js";
import { clampHistogramPercentileInput } from "./percentile-slider-input.js";
import { formatRasterLabelWithUnit, formatRasterUnit } from "./value-format.js";

/** @typedef {{lower:number,middle:number,upper:number,rescale:boolean}} HistogramPercentileSettings */
/** @typedef {{mode:"all"|"nonzero"|"below"|"above",cutoff:string}} HistogramFilterChoice */
/** @typedef {HistogramFilterChoice & {total:number,included:number|null}} HistogramFilterPresentation */

/** Percentile names and the committed colors used by their chart markers. */
const PERCENTILE_STOPS = Object.freeze([
    ["lower", "Lower (L)", "minimumColor"],
    ["middle", "Middle (M)", "midpointColor"],
    ["upper", "Upper (U)", "maximumColor"],
]);

/** Own one histogram's percentile sliders, estimates and rescale choice. */
export class RasterPercentileControlsView {
    /**
     * Create controls that report edits without requesting data or applying styles.
     * @param {Document} documentContext Document owning the histogram.
     * @param {(settings:HistogramPercentileSettings)=>void} onInput Report each slider or checkbox edit.
     * @param {string} [valueUnit=""] Display unit of percentile estimates for this band.
     * @param {(choice:HistogramFilterChoice)=>void} [onFilter] Report changes to the values included in the sample.
     */
    constructor(documentContext, onInput, valueUnit = "", onFilter) {
        this.valueUnit = valueUnit;
        this.root = documentContext.createElement("fieldset");
        this.root.className = "raster-percentile-controls raster-histogram-percentiles";
        const legend = documentContext.createElement("legend");
        legend.textContent = "Percentiles";
        this.count = documentContext.createElement("span");
        this.count.className = "histogram-included-count";
        this.count.setAttribute("role", "status");
        this.root.append(legend, this.count);
        this.filterRow = documentContext.createElement("div");
        this.filterRow.className = "histogram-value-filter";
        this.filterRow.setAttribute("role", "group");
        this.filterRow.setAttribute("aria-label", "Values to include in the histogram and percentiles");
        this.filterButtons = [];
        this.onFilter = onFilter;
        this.handleFilter = this.#handleFilter.bind(this);
        for (const [mode, caption] of [["all", "All values"], ["nonzero", "Ignore zeros"]]) {
            const button = documentContext.createElement("button");
            button.type = "button";
            button.className = "secondary-button";
            button.textContent = caption;
            button.value = mode;
            button.addEventListener("click", this.handleFilter);
            this.filterButtons.push(button);
            this.filterRow.append(button);
        }
        const threshold = documentContext.createElement("span");
        threshold.className = "histogram-cutoff";
        this.direction = documentContext.createElement("select");
        this.direction.setAttribute("aria-label", "Which values to ignore");
        for (const [value, caption] of [["", "Use a cutoff"], ["below", "Ignore below"], ["above", "Ignore above"]]) {
            const option = documentContext.createElement("option");
            option.value = value;
            option.textContent = caption;
            option.disabled = !value;
            this.direction.append(option);
        }
        this.direction.addEventListener("change", this.handleFilter);
        this.cutoff = documentContext.createElement("input");
        this.cutoff.type = "number";
        this.cutoff.step = "any";
        this.cutoff.placeholder = "Cutoff";
        this.cutoff.setAttribute("aria-label", formatRasterLabelWithUnit("Histogram cutoff", valueUnit));
        this.cutoff.addEventListener("input", this.handleFilter);
        threshold.append(this.direction, this.cutoff);
        if (formatRasterUnit(valueUnit)) {
            const unit = documentContext.createElement("span");
            unit.textContent = formatRasterUnit(valueUnit);
            threshold.append(unit);
        }
        this.filterRow.append(threshold);
        this.root.append(this.filterRow);
        this.inputs = {};
        this.values = {};
        this.onInput = onInput;
        this.handleInput = this.#handleInput.bind(this);
        const rescaleLabel = documentContext.createElement("label");
        rescaleLabel.className = "raster-histogram-rescale";
        this.rescaleInput = documentContext.createElement("input");
        this.rescaleInput.type = "checkbox";
        this.rescaleInput.addEventListener("change", this.handleInput);
        const rescaleText = documentContext.createElement("span");
        rescaleText.textContent = "Match map colors to percentiles";
        rescaleLabel.append(this.rescaleInput, rescaleText);
        this.rescaleLabel = rescaleLabel;
        for (const [name, labelText] of PERCENTILE_STOPS) {
            const label = documentContext.createElement("label");
            const nameElement = documentContext.createElement("span");
            nameElement.textContent = labelText;
            const input = documentContext.createElement("input");
            input.type = "range";
            input.min = "0";
            input.max = "100";
            input.step = "1";
            input.setAttribute("aria-label", `${labelText} percentile`);
            input.addEventListener("input", this.handleInput);
            const output = documentContext.createElement("output");
            label.append(nameElement, input, output);
            this.root.append(label);
            this.inputs[name] = input;
            this.values[name] = output;
        }
        this.status = documentContext.createElement("p");
        this.status.className = "raster-percentile-status";
        this.status.setAttribute("role", "status");
        this.help = documentContext.createElement("p");
        this.help.textContent = "Excluded values remain visible on the map.";
        this.root.append(rescaleLabel, this.help, this.status);
    }

    /** Show color matching independently of the sliders used to read percentile estimates.
     * @param {boolean} enabled Whether this histogram may change the raster's colors.
     * @return {void}
     */
    setStyleEditingEnabled(enabled) {
        this.rescaleLabel.hidden = !enabled;
        if (this.settings) this.#renderValues();
    }

    /**
     * Update estimates and availability while retaining focused inputs.
     * @param {Object|null} statistics Current validated histogram, or null while unavailable.
     * @param {import("./style.js").RasterStyle} style Current colors for chart markers.
     * @param {HistogramPercentileSettings} settings This view's percentile positions and rescale choice.
     * @param {boolean} canRescale Whether the current result can set map colors.
     * @param {string} message Reason rescaling is unavailable, or empty text.
     * @param {HistogramFilterPresentation|null} [filter=null] Layer's filter and original valid sample size.
     * @return {void}
     */
    render(statistics, style, settings, canRescale, message, filter = null) {
        this.statistics = statistics;
        this.style = style;
        this.settings = { ...settings };
        this.canRescale = canRescale;
        this.message = message;
        if (statistics && this.status.parentElement !== this.root) {
            this.status.style.minHeight = "";
            this.root.append(this.status);
        }
        const mode = filter?.mode ?? "all";
        const total = filter ? filter.total : statistics?.validSampleCount;
        const included = filter ? filter.included : total;
        this.filterRow.hidden = !total;
        this.count.textContent = !total ? "" : included == null ? `— of ${total.toLocaleString()} pixels`
            : `${included.toLocaleString()} of ${total.toLocaleString()} pixels (${(included / total).toLocaleString(
                undefined, {style: "percent", maximumSignificantDigits: 4})})`;
        for (const button of this.filterButtons) button.setAttribute("aria-pressed", String(mode === button.value));
        const cutoffActive = mode === "below" || mode === "above";
        this.direction.value = cutoffActive ? mode : "";
        const cutoff = filter?.cutoff ?? "";
        if (this.cutoff.value !== cutoff) this.cutoff.value = cutoff;
        this.cutoff.setAttribute("aria-invalid", String(cutoffActive && !cutoff));
        for (const [name] of PERCENTILE_STOPS) {
            const value = String(settings[name]);
            if (this.inputs[name].value !== value) this.inputs[name].value = value;
        }
        this.rescaleInput.checked = settings.rescale && !this.rescaleLabel.hidden;
        this.#renderValues();
    }

    /**
     * Show the filter message in the plot's space so editing does not move the cutoff.
     * @param {HTMLElement} toolbar First row about to be removed with the old distribution.
     * @param {HTMLElement} navigator Last row of the plot being replaced.
     * @return {void}
     */
    replacePlotWithStatus(toolbar, navigator) {
        const height = navigator.getBoundingClientRect().bottom - toolbar.getBoundingClientRect().top;
        if (height > 0) {
            this.status.style.minHeight = `${height}px`;
            this.root.parentElement.insertBefore(this.status, this.root);
        }
    }

    /**
     * Return raw percentile estimates for the existing histogram marker renderer.
     * Coincident estimates share the same position. Custom gradients use the
     * color at each estimated value because they have no dedicated middle stop.
     * @return {Array<{label:string,value:number,color:string}>} Markers, or an empty list for invalid ordering.
     */
    get markers() {
        if (!this.ordered || this.statistics === null) return [];
        const {minimum, midpoint, maximum} = this.style;
        const sampleGradient = this.style.interiorStops !== undefined ||
            (this.settings.rescale && (minimum === midpoint || midpoint === maximum));
        return PERCENTILE_STOPS.map(([name, , colorName]) => ({
            label: `${name} ${this.settings[name]}%`,
            value: this.estimates[name],
            color: sampleGradient ? getRasterStyleColor(this.style, this.estimates[name]) : this.style[colorName],
        }));
    }

    /** Remove owned listeners when the histogram is replaced. @return {void} */
    dispose() {
        for (const button of this.filterButtons) button.removeEventListener("click", this.handleFilter);
        this.direction.removeEventListener("change", this.handleFilter);
        this.cutoff.removeEventListener("input", this.handleFilter);
        for (const input of Object.values(this.inputs)) input.removeEventListener("input", this.handleInput);
        this.rescaleInput.removeEventListener("change", this.handleInput);
    }

    /**
     * Start a cutoff when typing a value and keep the draft when switching sides.
     * @param {Event} event Native preset, direction or cutoff edit.
     * @return {void}
     */
    #handleFilter(event) {
        const target = event.currentTarget;
        const mode = target === this.cutoff ? this.direction.value || "below" : target.value;
        const cutoff = mode === "all" || mode === "nonzero" ? "" : this.cutoff.value;
        this.onFilter?.({mode, cutoff});
    }

    /**
     * Keep the active slider ordered, update estimates and report accepted values.
     * @param {Event} event Native slider input or color-matching checkbox change.
     * @return {void}
     */
    #handleInput(event) {
        clampHistogramPercentileInput(this.inputs, event.currentTarget);
        this.settings = {
            lower: Number(this.inputs.lower.value),
            middle: Number(this.inputs.middle.value),
            upper: Number(this.inputs.upper.value),
            rescale: !this.rescaleLabel.hidden && this.rescaleInput.checked,
        };
        this.#renderValues();
        this.onInput({ ...this.settings });
    }

    /** Present estimated values and keep invalid input from applying colors. @return {void} */
    #renderValues() {
        const { lower, middle, upper } = this.settings;
        this.ordered = lower < middle && middle < upper;
        this.estimates = {};
        for (const [name] of PERCENTILE_STOPS) {
            const value = this.statistics === null ? null
                : estimateRasterHistogramPercentile(this.statistics, this.settings[name]);
            this.estimates[name] = value;
            const text = `${this.settings[name]}% ≈ ${value === null ? "—" : formatHistogramMagnitude(value, 4, this.valueUnit)}`;
            this.values[name].textContent = text;
            this.inputs[name].disabled = this.statistics === null;
            this.inputs[name].setAttribute("aria-valuetext", text);
            if (this.ordered) this.inputs[name].removeAttribute("aria-invalid");
            else this.inputs[name].setAttribute("aria-invalid", "true");
        }
        // A selected checkbox remains operable while its result is unavailable.
        this.rescaleInput.disabled = this.rescaleLabel.hidden || (!this.settings.rescale && (!this.canRescale || !this.ordered));
        this.status.textContent = !this.ordered
            ? "Choose lower, middle, and upper percentiles in increasing order."
            : this.statistics === null ? this.message
            : this.rescaleLabel.hidden ? "" : this.message;
        this.status.hidden = this.status.textContent === "";
        this.help.hidden = this.rescaleLabel.hidden || !this.settings.rescale || !this.status.hidden;
    }
}

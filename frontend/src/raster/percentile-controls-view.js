/** Inspect histogram percentiles and opt into rescaling one raster view. */
import { estimateRasterHistogramPercentile } from "./statistics.js";
import { getRasterStyleColor } from "./style.js";
import { formatHistogramMagnitude } from "./histogram-axes.js";
import { createHistogramChoices } from "./histogram-choices.js";
import { HistogramPercentileBar, PERCENTILE_LABELS } from "./percentile-slider-input.js";
import { formatRasterLabelWithUnit, formatRasterUnit } from "./value-format.js";

/** @typedef {{lower:number,middle:number,upper:number,rescale:boolean}} HistogramPercentileSettings */
/** @typedef {{mode:"all"|"nonzero"|"below"|"above",cutoff:string}} HistogramFilterChoice */
/** @typedef {HistogramFilterChoice & {total:number,included:number|null}} HistogramFilterPresentation */

/** Percentile names and the committed colors used by their chart markers. */
const PERCENTILE_STOPS = Object.freeze([
    ["lower", "minimumColor"],
    ["middle", "midpointColor"],
    ["upper", "maximumColor"],
]);

/** Own one histogram's percentile sliders, estimates and rescale choice. */
export class RasterPercentileControlsView {
    /**
     * Create controls that report edits without requesting data or applying styles.
     * @param {Document} documentContext Document owning the histogram.
     * @param {(settings:HistogramPercentileSettings)=>void} onInput Report each slider or checkbox edit.
     * @param {string} [valueUnit=""] Display unit of percentile estimates for this band.
     * @param {(choice:HistogramFilterChoice)=>void} [onFilter] Report changes to the values included in the sample.
     * @param {string} [layer] Layer name for controls repeated in the overview.
     */
    constructor(documentContext, onInput, valueUnit = "", onFilter, layer = "") {
        this.target = layer ? " for " + layer : "";
        this.valueUnit = valueUnit;
        this.root = documentContext.createElement("fieldset");
        this.root.className = "raster-percentile-controls raster-histogram-percentiles";
        this.root.setAttribute("aria-label", "Percentiles");
        this.count = documentContext.createElement("span");
        this.count.className = "histogram-included-count";
        this.count.setAttribute("role", "status");
        this.filterRow = documentContext.createElement("div");
        this.filterRow.className = "histogram-value-filter";
        const label = documentContext.createElement("span");
        label.textContent = "Values";
        const choices = createHistogramChoices(documentContext, "Values included in the histogram" + this.target, [
            ["all", "All"], ["nonzero", "Nonzero"], ["below", "At least"], ["above", "At most"],
        ]);
        this.filterInputs = choices.inputs;
        this.onFilter = onFilter;
        this.handleFilter = this.#handleFilter.bind(this);
        for (const input of this.filterInputs) input.addEventListener("change", this.handleFilter);
        this.threshold = documentContext.createElement("label");
        this.threshold.className = "histogram-cutoff";
        this.boundName = documentContext.createElement("span");
        this.cutoff = documentContext.createElement("input");
        this.cutoff.type = "number";
        this.cutoff.step = "any";
        this.cutoff.inputMode = "decimal";
        this.cutoff.addEventListener("change", this.handleFilter);
        this.editCutoff = this.#editCutoff.bind(this);
        this.cutoff.addEventListener("keydown", this.editCutoff);
        this.threshold.append(this.boundName, this.cutoff);
        if (formatRasterUnit(valueUnit)) {
            const unit = documentContext.createElement("span");
            unit.textContent = formatRasterUnit(valueUnit);
            this.threshold.append(unit);
        }
        this.filterRow.append(label, choices.root, this.threshold);
        this.onInput = onInput;
        this.bar = new HistogramPercentileBar(documentContext, undefined, layer);
        this.handleInput = this.#handleInput.bind(this);
        this.bar.bind(this.handleInput);
        const rescaleLabel = documentContext.createElement("label");
        rescaleLabel.className = "raster-histogram-rescale";
        this.rescaleInput = documentContext.createElement("input");
        this.rescaleInput.type = "checkbox";
        this.rescaleInput.addEventListener("change", this.handleInput);
        const rescaleText = documentContext.createElement("span");
        rescaleText.textContent = "Rescale map colors to these percentiles";
        this.rescaleInput.setAttribute("aria-label", rescaleText.textContent + this.target);
        const help = "The low, middle and high colors follow the sampled values. Turn off to keep the last scale.";
        rescaleLabel.title = help;
        this.rescaleInput.setAttribute("aria-description", help);
        rescaleLabel.append(this.rescaleInput, rescaleText);
        this.rescaleLabel = rescaleLabel;
        this.status = documentContext.createElement("p");
        this.status.className = "raster-percentile-status";
        this.status.setAttribute("role", "status");
        this.help = documentContext.createElement("p");
        this.help.textContent = "Excluded values remain visible on the map.";
        this.root.append(this.bar.root, rescaleLabel, this.help, this.status);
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
        const count = !total ? "" : mode === "all" ? `${total.toLocaleString()} sampled pixels`
            : included == null ? `— of ${total.toLocaleString()} pixels`
            : `${included.toLocaleString()} of ${total.toLocaleString()} pixels (${(included / total).toLocaleString(
                undefined, {style: "percent", maximumSignificantDigits: 4})})`;
        if (this.count.textContent !== count) this.count.textContent = count;
        if (!statistics && this.count.parentElement !== this.filterRow) this.filterRow.append(this.count);
        this.mode = mode;
        for (const input of this.filterInputs) input.checked = mode === input.value;
        this.threshold.hidden = mode !== "below" && mode !== "above";
        this.boundName.textContent = mode === "below" ? "Minimum" : "Maximum";
        this.cutoff.setAttribute("aria-label",
            formatRasterLabelWithUnit(this.boundName.textContent + " included", this.valueUnit) + this.target);
        const cutoff = filter?.cutoff ?? "";
        if (this.acceptedCutoff !== cutoff || this.cutoff.ownerDocument.activeElement !== this.cutoff) {
            if (this.cutoff.value !== cutoff) this.cutoff.value = cutoff;
        }
        this.acceptedCutoff = cutoff;
        this.cutoff.setAttribute("aria-invalid", String(!this.threshold.hidden && !cutoff && this.cutoffCommitted === true));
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
        return PERCENTILE_STOPS.map(([name, colorName]) => ({
            label: `${PERCENTILE_LABELS[name]} ${this.settings[name]}%`,
            value: this.estimates[name],
            color: sampleGradient ? getRasterStyleColor(this.style, this.estimates[name]) : this.style[colorName],
        }));
    }

    /** Remove owned listeners when the histogram is replaced. @return {void} */
    dispose() {
        for (const input of this.filterInputs) input.removeEventListener("change", this.handleFilter);
        this.cutoff.removeEventListener("change", this.handleFilter);
        this.cutoff.removeEventListener("keydown", this.editCutoff);
        this.bar.unbind();
        this.rescaleInput.removeEventListener("change", this.handleInput);
    }

    /**
     * Commit on focus change or cancel a draft before the workbench handles Escape.
     * @param {KeyboardEvent} event Key pressed inside the numeric cutoff.
     * @return {void}
     */
    #editCutoff(event) {
        if (event.key !== "Enter" && event.key !== "Escape") return;
        event.preventDefault();
        event.stopPropagation();
        if (event.key === "Escape") this.cutoff.value = this.acceptedCutoff;
        this.filterInputs.find(input => input.checked).focus({preventScroll: true});
    }

    /**
     * Apply one inclusion rule, keeping the cutoff when switching between bounds.
     * @param {Event} event Native preset, direction or cutoff edit.
     * @return {void}
     */
    #handleFilter(event) {
        const target = event.currentTarget;
        this.cutoffCommitted = target === this.cutoff;
        const mode = this.cutoffCommitted ? this.mode : target.value;
        const cutoff = mode === "all" || mode === "nonzero" ? "" : this.cutoff.value;
        this.onFilter?.({mode, cutoff});
    }

    /**
     * Report the accepted ranks and matching choice after updating the plot markers.
     * @return {void}
     */
    #handleInput() {
        this.settings = {
            ...this.bar.read(),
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
        const readings = {};
        for (const [name] of PERCENTILE_STOPS) {
            const value = this.statistics === null ? null
                : estimateRasterHistogramPercentile(this.statistics, this.settings[name]);
            this.estimates[name] = value;
            if (value !== null) readings[name] = formatHistogramMagnitude(value, 4, this.valueUnit);
        }
        this.bar.render(this.settings, readings, this.statistics !== null, !this.ordered);
        // A selected checkbox remains operable while its result is unavailable.
        this.rescaleInput.disabled = this.rescaleLabel.hidden || (!this.settings.rescale && (!this.canRescale || !this.ordered));
        this.status.textContent = !this.ordered
            ? "Choose Low, Mid and High percentiles in increasing order."
            : this.statistics === null ? this.message
            : this.rescaleLabel.hidden ? "" : this.message;
        this.status.hidden = this.status.textContent === "";
        this.help.hidden = this.mode === "all" || this.rescaleLabel.hidden || !this.settings.rescale || !this.status.hidden;
    }
}

/**
 * DOM presentation adapter for raster appearance controls.
 *
 * This adapter owns palette and color-stop lookup, appearance listeners,
 * candidate-style reads, legend rendering, and validation presentation. It
 * contains no raster lifecycle, renderer, statistics, or request decisions.
 */
import { requireRasterControl } from "./required-control.js";
import { applyRasterColorPalette, buildRasterLegend, formatOpacityPercent, MAX_RASTER_COLOR_RANGES, withRasterStops } from "./style.js";
import { showPalettePreviews } from "./palette-previews.js";
import { RasterColorStopEditor, readOpacityPercent } from "./color-stop-editor.js";
import { CategoricalRasterEditorView } from "./categorical-editor-view.js";

/**
 * Read an optional numeric bound while preserving an unfinished number for validation.
 * @param {HTMLInputElement} input Inclusive lower or upper bound.
 * @return {number|null} Finite input, null for an open bound, or NaN for invalid text.
 */
function readRangeBound(input) {
    if (input.validity?.badInput) return NaN;
    return input.value === "" ? null : Number(input.value);
}

/**
 * @typedef {Object} RangeRow
 * @property {HTMLFieldSetElement} root Editable range.
 * @property {HTMLSpanElement} caption Range position in matching order.
 * @property {Record<"minimum"|"maximum"|"color"|"opacity",HTMLInputElement>} inputs Style fields.
 * @property {HTMLButtonElement} remove Button for removing this rule.
 */

/**
 * @typedef {Object} RasterAppearanceHandlers
 * @property {(isColor: boolean) => void} onStyleInput Handles style edits.
 * @property {() => void} onValueOverrideInput Previews exact-value and range edits independently of the gradient.
 * @property {() => void} onStyleChange Commits a completed style edit.
 * @property {() => void} onPaletteChange Applies a selected color palette.
 * @property {() => void} onResetStyle Restores the initial raster style.
 * @property {(mode: "continuous"|"categorical") => void} onAppearanceModeChange
 * Selects a retained appearance mode or starts a categorical draft.
 * @property {() => void} onCategoricalStyleInput Validates a category draft.
 * @property {() => void} onCategoricalStyleChange Commits a completed category edit.
 */

/**
 * Own the DOM contract and direct listeners for raster appearance controls.
 */
export class RasterAppearanceControlsView {
    #root;
    /** @type {ResizeObserver|undefined} Aligns the scale when its card opens or resizes. */
    #legendResize;

    /**
     * Resolve the required raster-appearance elements once at startup.
     *
     * @param {Pick<Document,"querySelector"|"createElement">} [documentContext=globalThis.document]
     * Document or scoped DOM adapter that owns this instance's controls.
     * @throws {Error} If any required appearance element is missing.
     */
    constructor(documentContext = globalThis.document) {
        this.documentContext = documentContext;
        this.#root = requireRasterControl(
            documentContext,
            "#raster-appearance-controls"
        );
        this.palette = requireRasterControl(documentContext, "#raster-palette");
        this.reverseColorsButton = requireRasterControl(documentContext, "#reverse-raster-colors");
        this.appearanceMode = requireRasterControl(documentContext, "#raster-appearance-mode");
        this.continuousControls = requireRasterControl(documentContext, "#raster-continuous-controls");
        this.categoricalEditor = new CategoricalRasterEditorView(documentContext);
        this.addExact = requireRasterControl(documentContext, "#add-raster-exact-value");
        this.removeExact = requireRasterControl(documentContext, "#remove-raster-exact-value");
        this.overrideFields = requireRasterControl(documentContext, "#raster-value-override-fields");
        this.overrideError = requireRasterControl(documentContext, "#raster-override-error");
        this.rangeList = requireRasterControl(documentContext, "#raster-color-ranges");
        this.rangeGuidance = requireRasterControl(documentContext, "#raster-range-guidance");
        this.rangeError = requireRasterControl(documentContext, "#raster-range-error");
        this.addRange = requireRasterControl(documentContext, "#add-raster-color-range");
        /** @type {RangeRow[]} */
        this.rangeRows = [];
        this.overrideInputs = {
            overrideValue: requireRasterControl(documentContext, "#raster-override-value"),
            overrideColor: requireRasterControl(documentContext, "#raster-override-color"),
            overrideOpacity: requireRasterControl(documentContext, "#raster-override-opacity"),
        };
        this.stopEditor = new RasterColorStopEditor(documentContext, () => this.renderLegend(this.readStyle()));
        this.legend = this.stopEditor.track;
        this.overrideLegend = requireRasterControl(documentContext, "#raster-override-legend");
        const Resize = documentContext.defaultView.ResizeObserver;
        if (Resize) this.#legendResize = new Resize(() => {
            this.#alignLegendMidpoint();
            this.stopEditor.fitMarkers();
        });
        this.legendLabels = {
            minimum: requireRasterControl(
                documentContext,
                "#raster-legend-minimum"
            ),
            midpoint: requireRasterControl(
                documentContext,
                "#raster-legend-midpoint"
            ),
            maximum: requireRasterControl(
                documentContext,
                "#raster-legend-maximum"
            ),
        };
        this.styleError = requireRasterControl(
            documentContext,
            "#raster-style-error"
        );
        this.status = requireRasterControl(
            documentContext,
            "#raster-appearance-status"
        );
        this.resetStyleButton = requireRasterControl(
            documentContext,
            "#reset-raster-style"
        );
        this.handlers = null;
        this.boundStyleChange = this.#handleStyleChange.bind(this);
        this.boundOverrideInput = () => {
            this.handlers.onValueOverrideInput();
        };
        this.boundExactChange = event => {
            const adding = event.currentTarget === this.addExact;
            this.overrideFields.hidden = !adding;
            this.#refreshRangeControls();
            (adding ? this.overrideInputs.overrideValue : this.addExact).focus();
            this.handlers.onStyleChange();
        };
        this.boundAddRange = () => {
            const row = this.#appendRange();
            this.#refreshRangeControls();
            row.inputs.minimum.focus();
            this.handlers.onValueOverrideInput();
        };
        this.boundRemoveRange = event => {
            const index = this.rangeRows.findIndex(row => row.remove === event.target);
            if (index < 0) return;
            const [row] = this.rangeRows.splice(index, 1);
            row.root.remove();
            this.#refreshRangeControls();
            (this.rangeRows[index]?.remove ?? this.addRange).focus();
            this.handlers.onStyleChange();
        };
        this.boundPaletteChange = this.#handlePaletteChange.bind(this);
        this.boundReverseColors = this.#reverseColors.bind(this);
        this.boundResetStyle = this.#handleResetStyle.bind(this);
        this.boundAppearanceModeChange = () => {
            this.setAppearanceMode(this.appearanceMode.value);
            this.handlers?.onAppearanceModeChange?.(this.appearanceMode.value);
        };
    }

    /**
     * Add the supported palettes and the user-edited custom option.
     *
     * @param {Object<string, {label: string}>} palettes Palette definitions.
     * @return {void}
     */
    populatePalettes(palettes) {
        for (const [paletteName, palette] of Object.entries(palettes)) {
            const option = this.documentContext.createElement("option");
            option.value = paletteName;
            option.textContent = palette.label;
            this.palette.append(option);
        }
        const customOption = this.documentContext.createElement("option");
        customOption.value = "custom";
        customOption.textContent = "Custom";
        this.palette.append(customOption);
    }

    /**
     * Attach direct appearance-control listeners to semantic handlers.
     *
     * @param {RasterAppearanceHandlers} handlers Appearance event handlers.
     * @return {void}
     */
    bind(handlers) {
        this.#legendResize?.observe(this.legend);
        this.handlers = handlers;
        this.stopEditor.bind(handlers);
        this.palette.addEventListener("change", this.boundPaletteChange);
        this.addRange.addEventListener("click", this.boundAddRange);
        for (const button of [this.addExact, this.removeExact]) button.addEventListener("click", this.boundExactChange);
        this.rangeList.addEventListener("click", this.boundRemoveRange);
        this.rangeList.addEventListener("input", this.boundOverrideInput);
        this.rangeList.addEventListener("change", this.boundStyleChange);
        for (const input of Object.values(this.overrideInputs)) {
            input.addEventListener("input", this.boundOverrideInput);
            input.addEventListener("change", this.boundStyleChange);
        }
        this.reverseColorsButton.addEventListener("click", this.boundReverseColors);
        this.resetStyleButton.addEventListener("click", this.boundResetStyle);
        this.appearanceMode.addEventListener("change", this.boundAppearanceModeChange);
        this.categoricalEditor.bind(handlers);
    }

    /**
     * Remove every direct listener installed by {@link bind}.
     *
     * @return {void}
     */
    unbind() {
        this.#legendResize?.disconnect();
        this.stopEditor.unbind();
        this.palette.removeEventListener("change", this.boundPaletteChange);
        this.addRange.removeEventListener("click", this.boundAddRange);
        for (const button of [this.addExact, this.removeExact]) button.removeEventListener("click", this.boundExactChange);
        this.rangeList.removeEventListener("click", this.boundRemoveRange);
        this.rangeList.removeEventListener("input", this.boundOverrideInput);
        this.rangeList.removeEventListener("change", this.boundStyleChange);
        for (const input of Object.values(this.overrideInputs)) {
            input.removeEventListener("input", this.boundOverrideInput);
            input.removeEventListener("change", this.boundStyleChange);
        }
        this.reverseColorsButton.removeEventListener("click", this.boundReverseColors);
        this.resetStyleButton.removeEventListener("click", this.boundResetStyle);
        this.appearanceMode.removeEventListener("change", this.boundAppearanceModeChange);
        this.categoricalEditor.unbind();
        this.handlers = null;
    }

    /**
     * Show appearance controls for a styleable raster, or hide them when no
     * raster owns the shared controls and cancel its transient CSV import.
     *
     * @param {boolean} isAvailable Whether an active raster can be styled.
     * @return {void}
     */
    setActiveRasterAvailable(isAvailable) {
        if (!isAvailable) this.cancelCategoricalImport();
        this.#root.hidden = !isAvailable;
        this.#root.setAttribute("aria-hidden", String(!isAvailable));
    }

    /**
     * Read a candidate raster style from the appearance controls.
     *
     * @return {import("./style.js").RasterStyle} Gradient stops and the enabled
     * exact-value and range rules. A blank range bound leaves that end open.
     */
    readStyle() {
        const {overrideValue, overrideColor, overrideOpacity} = this.overrideInputs;
        return withRasterStops({
            ...(this.rangeRows.length ? {rangeOverrides: this.rangeRows.map(({inputs}) => ({
                minimum: readRangeBound(inputs.minimum),
                maximum: readRangeBound(inputs.maximum),
                color: inputs.color.value,
                opacity: readOpacityPercent(inputs.opacity),
            }))} : {}),
            ...(!this.overrideFields.hidden ? {valueOverride: {
                value: overrideValue.value === "" ? NaN : Number(overrideValue.value),
                color: overrideColor.value,
                opacity: readOpacityPercent(overrideOpacity),
            }} : {}),
        }, this.stopEditor.readStops());
    }

    /**
     * Display one committed style and palette in the appearance controls.
     *
     * @param {import("./style.js").RasterStyle} style Committed ramp and optional exact-value and range styles.
     * @param {string} paletteName Selected palette name.
     * @param {import("./style.js").RasterPercentileRanks|null} [ranks=null] Ranks that produced the committed stops.
     * @param {string} [valueUnit] Band unit on target changes, including an empty string for unspecified units.
     * @return {void}
     */
    setStyle(style, paletteName, ranks = null, valueUnit) {
        const override = style.valueOverride;
        this.overrideFields.hidden = !override;
        this.overrideInputs.overrideValue.value = override?.value ?? 0;
        this.overrideInputs.overrideColor.value = override?.color ?? "#e57149";
        this.overrideInputs.overrideOpacity.value = formatOpacityPercent(override?.opacity ?? 0);
        this.rangeList.replaceChildren();
        this.rangeRows = [];
        for (const range of style.rangeOverrides ?? []) this.#appendRange(range);
        this.#refreshRangeControls();
        this.stopEditor.setStyle(style, valueUnit);
        this.palette.value = paletteName;
        this.renderLegend(style, ranks);
        this.renderStyleError();
    }

    /**
     * Append the inputs for an inclusive color range in matching order.
     * @param {import("./style.js").RasterColorRange} [range] Saved range, or a new blank draft.
     * @return {RangeRow} Attached controls for reading, validation, and focus.
     */
    #appendRange(range = {minimum: null, maximum: null, color: "#ff00ff", opacity: 1}) {
        const doc = this.documentContext;
        const root = doc.createElement("fieldset");
        root.className = "raster-rule";
        root.setAttribute("aria-describedby", "raster-range-guidance raster-range-error");
        const legend = doc.createElement("legend");
        const caption = doc.createElement("span");
        const fields = doc.createElement("div");
        fields.className = "raster-category-fields";
        const inputs = {};
        for (const [key, caption] of Object.entries({
            minimum: "From", maximum: "Through", color: "Color", opacity: "Opacity %",
        })) {
            const label = doc.createElement("label");
            label.textContent = caption;
            const input = doc.createElement("input");
            input.type = key === "color" ? "color" : "number";
            if (input.type === "number") input.step = "any";
            if (key === "opacity") {
                input.min = "0";
                input.max = "100";
                input.value = formatOpacityPercent(range.opacity);
            } else {
                input.value = range[key] ?? "";
                if (key === "minimum") input.placeholder = "No minimum";
                if (key === "maximum") input.placeholder = "No maximum";
            }
            input.setAttribute("aria-describedby", "raster-range-error");
            label.append(input);
            fields.append(label);
            inputs[key] = input;
        }
        const remove = doc.createElement("button");
        remove.type = "button";
        remove.className = "sheet-action";
        remove.textContent = "Remove";
        legend.append(caption, remove);
        root.append(legend, fields);
        this.rangeList.append(root);
        const row = {root, caption, inputs, remove};
        this.rangeRows.push(row);
        return row;
    }

    /** Update row numbering and availability after a range or editing target changes. @return {void} */
    #refreshRangeControls() {
        this.addExact.disabled = this.removeExact.disabled || !this.overrideFields.hidden;
        this.rangeGuidance.hidden = this.rangeRows.length === 0;
        this.addRange.disabled = this.removeExact.disabled || this.rangeRows.length >= MAX_RASTER_COLOR_RANGES;
        for (const [index, row] of this.rangeRows.entries()) {
            row.caption.textContent = `Range ${index + 1}`;
            row.remove.setAttribute("aria-label", `Remove range ${index + 1}`);
            row.root.disabled = this.removeExact.disabled;
        }
    }

    /**
     * Select the editor presentation without deciding which style is rendered.
     * A categorical draft may be shown while the last valid style remains active.
     * Leaving categorical mode cancels its preview and any pending CSV read.
     * @param {"continuous"|"categorical"} mode Selected appearance editor.
     * @return {void}
     */
    setAppearanceMode(mode) {
        this.appearanceMode.value = mode;
        const categorical = mode === "categorical";
        if (!categorical) this.cancelCategoricalImport();
        this.continuousControls.hidden = categorical;
        this.categoricalEditor.root.hidden = !categorical;
        this.resetStyleButton.hidden = categorical;
    }

    /**
     * Restore one layer's retained categorical appearance or empty starter draft.
     * @param {Readonly<import("./categorical-style.js").CategoricalRasterStyle>|null}
     * style Committed appearance, or null when no categories have been defined.
     * @return {void}
     */
    setCategoricalStyle(style) {
        this.categoricalEditor.setStyle(style);
    }

    /**
     * Discard a pending CSV preview or read without changing category drafts.
     * @return {void}
     */
    cancelCategoricalImport() {
        this.categoricalEditor.cancelCategoricalImport();
    }

    /**
     * Read a complete, validated category draft without changing rendered state.
     * @return {Readonly<import("./categorical-style.js").CategoricalRasterStyle>}
     * Normalized immutable categorical appearance.
     * @throws {Error} If the category table or unmapped appearance is invalid.
     */
    readCategoricalStyle() {
        return this.categoricalEditor.readStyle();
    }

    /**
     * Present category-table validation feedback beside the editor.
     * @param {Error|null} [error=null] Validation error, or null to clear it.
     * @return {void}
     */
    renderCategoricalError(error = null) {
        this.categoricalEditor.renderError(error);
    }

    /**
     * Return the currently selected palette name.
     *
     * @return {string} Selected palette name or `custom`.
     */
    getPaletteName() {
        return this.palette.value;
    }

    /**
     * Select one palette without changing any raster style fields.
     *
     * @param {string} paletteName Palette name or `custom`.
     * @return {void}
     */
    setPaletteName(paletteName) {
        this.palette.value = paletteName;
    }

    /**
     * Present a style validation error on the fields it describes.
     *
     * @param {(Error & {fieldGroup?: string,rangeIndex?:number,rangeFields?:string[]})|null} [styleError=null] Error to
     * show.
     * @return {void}
     */
    renderStyleError(styleError = null) {
        const overrideInput = this.overrideInputs[styleError?.fieldGroup];
        const rangeError = styleError?.fieldGroup === "ranges";
        this.styleError.textContent = overrideInput || rangeError ? "" : styleError?.message ?? "";
        this.overrideError.textContent = overrideInput ? styleError.message : "";
        this.rangeError.textContent = rangeError ? styleError.message : "";
        for (const {inputs} of this.rangeRows) {
            for (const input of Object.values(inputs)) input.removeAttribute("aria-invalid");
        }
        this.stopEditor.markError(overrideInput || rangeError ? null : styleError);
        this.reverseColorsButton.disabled = this.palette.disabled || styleError?.fieldGroup === "colors";
        for (const input of Object.values(this.overrideInputs)) {
            input.removeAttribute("aria-invalid");
        }
        if (overrideInput) {
            overrideInput.setAttribute("aria-invalid", "true");
            return;
        }
        if (rangeError) {
            for (const key of styleError.rangeFields ?? []) {
                this.rangeRows[styleError.rangeIndex].inputs[key].setAttribute("aria-invalid", "true");
            }
        }
    }

    /**
     * Show the committed legend and preview each palette with the same thresholds and opacity.
     *
     * @param {import("./style.js").RasterStyle} style Committed gradient and optional override swatches.
     * @param {import("./style.js").RasterPercentileRanks|null} [ranks=null] Ranks to name at coincident stops.
     * @return {void}
     */
    renderLegend(style, ranks = null) {
        const legend = buildRasterLegend(style, ranks);
        showPalettePreviews(this.palette, name => name === "custom" || name === this.palette.value
            ? legend.gradient : buildRasterLegend(applyRasterColorPalette(style, name)).gradient);
        this.legend.classList.toggle("raster-legend-classes", style.minimum === style.maximum);
        const ruler = this.stopEditor.rulerFor(style.minimum, style.maximum);
        this.legend.style.backgroundImage = buildRasterLegend(style, ranks, ruler).gradient +
            ", repeating-conic-gradient(#ddd 0% 25%, #fff 0% 50%)";
        this.legend.style.backgroundSize = "100% 100%, 10px 10px";
        this.legend.setAttribute("aria-label", legend.description);
        this.overrideLegend.hidden = !legend.overrides;
        this.overrideLegend.replaceChildren();
        for (const {label, color, opacity} of legend.overrides ?? []) {
            const doc = this.documentContext;
            const item = doc.createElement("li");
            const swatch = doc.createElement("span");
            swatch.className = "map-layer-legend-gradient";
            swatch.setAttribute("aria-hidden", "true");
            const fill = doc.createElement("span");
            fill.style.backgroundColor = color;
            fill.style.opacity = String(opacity);
            swatch.append(fill);
            const text = doc.createElement("span");
            text.textContent = label;
            item.append(swatch, text);
            this.overrideLegend.append(item);
        }
        const ticks = [ruler.low, ruler.low / 2 + ruler.high / 2, ruler.high];
        const short = ticks.map(value => String(Number(value.toPrecision(6))));
        const labels = new Set(short).size === 3 ? short : ticks.map(String);
        const tied = style.midpoint === style.minimum || style.midpoint === style.maximum;
        Object.values(this.legendLabels).forEach((label, index) => {
            const text = tied ? legend.valueLabels[index] : labels[index];
            label.hidden = text === null;
            label.textContent = text ?? "";
        });
        this.#alignLegendMidpoint();
    }

    /** Center the middle ruler label and wrap it when the axis needs a second line.
     * @returns {void}
     */
    #alignLegendMidpoint() {
        const width = this.legend.clientWidth;
        if (!width) return;
        const {minimum, midpoint, maximum} = this.legendLabels;
        if (midpoint.hidden || this.legend.classList.contains("raster-legend-classes")) {
            midpoint.parentElement.classList.remove("staggered");
            return;
        }
        const center = width / 2;
        const half = midpoint.offsetWidth / 2;
        const wraps = center - half < minimum.offsetWidth + 4 || center + half > width - maximum.offsetWidth - 4;
        midpoint.parentElement.classList.toggle("staggered", wraps);
        midpoint.style.left = `${Math.max(half, Math.min(width - half, center))}px`;
    }

    /**
     * Set whether ordinary single-raster appearance editing is available.
     *
     * @param {boolean} isEnabled Whether ordinary appearance inputs may edit.
     * @return {void}
     */
    setEnabled(isEnabled) {
        this.stopEditor.setEnabled(isEnabled);
        for (const input of [this.removeExact, ...Object.values(this.overrideInputs)]) {
            input.disabled = !isEnabled;
        }
        this.palette.disabled = !isEnabled;
        this.reverseColorsButton.disabled = !isEnabled;
        this.appearanceMode.disabled = !isEnabled;
        this.categoricalEditor.setEnabled(isEnabled);
        this.#refreshRangeControls();
        this.resetStyleButton.disabled = !isEnabled;
    }

    /** Forward one completed style edit to the raster viewer. @return {void} */
    #handleStyleChange() {
        this.handlers.onStyleChange();
    }

    /** Forward one palette selection to the raster viewer. @return {void} */
    #handlePaletteChange() {
        this.handlers.onPaletteChange();
    }

    /**
     * Reverse the stop colors and commit through the ordinary color-edit handlers.
     * Other input values, including any unfinished numeric edits, are unchanged.
     *
     * @return {void}
     */
    #reverseColors() {
        this.stopEditor.reverseColors();
        this.setStatus("");
        this.handlers.onStyleInput(true);
        this.handlers.onStyleChange();
    }

    /** Forward the reset-style action to the raster viewer. @return {void} */
    #handleResetStyle() {
        this.handlers.onResetStyle();
    }

    /**
     * Announce the result of an appearance action beside the style controls.
     *
     * @param {string} message Concise result, or an empty string to clear it.
     * @return {void}
     * @throws {TypeError} If the message is not a string.
     */
    setStatus(message) {
        if (typeof message !== "string") {
            throw new TypeError("Raster appearance status must be a string");
        }
        this.status.textContent = message;
    }

}

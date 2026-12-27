/** Focused DOM owner for geometry-specific vector symbol controls. */

import {
    categoryValueKey,
    formatCategoryValue,
    normalizeVectorStyle,
    qualitativeCategoryColor,
    sequentialPaletteColors,
    vectorCategoricalFields,
    vectorNumericFields,
} from "./style.js";
import { VectorCategoryCsvImport } from "./category-csv-import.js";

import {
    defaultVectorLabelField,
    defaultVectorLabelPlacement,
    VECTOR_LABEL_DEFAULTS,
    VECTOR_NUMERIC_DEFAULTS,
} from "./defaults.js";
const LONG_LABEL_NOTE = "Labels may overlap to keep names visible.";
const VECTOR_STYLE_DEBOUNCE_MILLISECONDS = 450;
const DEFAULT_NO_VALUE_COLOR = "#d1d5db";

/**
 * Return editable bounds for the current classification, leaving the final range open.
 * @param {import("./style.js").VectorNumericClassification} summary Current field and method results.
 * @return {string[]} Exact upper bounds in increasing order.
 */
function suggestedUpperBounds(summary) {
    return summary.classes.slice(0, -1).map(({ maximum }) => String(maximum));
}

/** A complete valid style and the retained layer that will apply it.
 * @typedef {{target:{key:string,apply:(style:Object)=>Promise<Object>},style:ReturnType<typeof normalizeVectorStyle>}} VectorStyleEdit
 */

/** Own vector style form state without knowing map or raster implementations. */
export class VectorStyleControls {
    /** Return the selected feature-color rendering mode. @return {string} Color mode value. */
    get selectedColorMode() {
        return this.mode.querySelector("input:checked").value;
    }

    /** Select the controls for the retained style without applying a new style.
     * @param {string} value Existing single, categories or graduated mode.
     */
    set selectedColorMode(value) {
        this.mode.querySelector(`input[value="${value}"]`).checked = true;
    }

    /**
     * Bind the fixed vector symbol controls.
     *
     * @param {Document} [documentContext=globalThis.document] Owning document.
     * @param {{schedule?:(callback:()=>void,delay:number)=>any,
     * cancel?:(handle:any)=>void,debounceMilliseconds?:number}} [timing]
     * Injectable timeout functions and delay for deterministic browser tests.
     */
    constructor(documentContext = globalThis.document, {
        schedule = (callback, delay) => globalThis.setTimeout(callback, delay),
        cancel = (handle) => globalThis.clearTimeout(handle),
        debounceMilliseconds = VECTOR_STYLE_DEBOUNCE_MILLISECONDS,
    } = {}) {
        this.document = documentContext;
        this.root = documentContext.querySelector("#layer-vector-style");
        this.heading = documentContext.querySelector("#vector-style-heading");
        this.mode = documentContext.querySelector("#vector-style-mode");
        this.categoryFieldsRoot = documentContext.querySelector("#vector-category-fields");
        this.categoryField = documentContext.querySelector("#vector-category-field");
        this.categoryLimit = documentContext.querySelector("#vector-category-limit");
        this.categoryRegenerate = documentContext.querySelector("#vector-category-regenerate");
        this.categoryStatus = documentContext.querySelector("#vector-category-status");
        this.categoryList = documentContext.querySelector("#vector-category-list");
        this.categoryCsv = new VectorCategoryCsvImport(documentContext);
        /** @type {{field:string,rules:import("./style.js").VectorCategoryRule[]}|null} */
        this.categoryTable = null;
        this.graduatedFieldsRoot = documentContext.querySelector("#vector-graduated-fields");
        this.graduatedField = documentContext.querySelector("#vector-graduated-field");
        this.graduatedMethod = documentContext.querySelector("#vector-graduated-method");
        this.graduatedClassCount = documentContext.querySelector("#vector-graduated-class-count");
        this.graduatedPalette = documentContext.querySelector("#vector-graduated-palette");
        this.graduatedStatus = documentContext.querySelector("#vector-graduated-status");
        this.graduatedList = documentContext.querySelector("#vector-graduated-list");
        this.restoreControls = documentContext.querySelector("#vector-graduated-restore-controls");
        this.restoreNote = documentContext.querySelector("#vector-graduated-restore-note");
        this.restoreRanges = documentContext.querySelector("#vector-graduated-restore");
        this.categoryNoValueSlot = documentContext.querySelector("#vector-category-no-value-slot");
        this.graduatedNoValueSlot = documentContext.querySelector("#vector-graduated-no-value-slot");
        this.noValueStyle = documentContext.querySelector("#vector-no-value-style");
        this.noValueSeparate = documentContext.querySelector("#vector-no-value-separate");
        this.noValueColor = documentContext.querySelector("#vector-no-value-color");
        this.noValueCount = documentContext.querySelector("#vector-no-value-count");
        this.fillGroup = documentContext.querySelector("#vector-style-fill-group");
        this.pointGroup = documentContext.querySelector("#vector-style-point-group");
        this.fillColorControl = documentContext.querySelector("#vector-style-fill-color-control");
        this.strokeColorControl = documentContext.querySelector("#vector-style-stroke-color-control");
        this.fillColor = documentContext.querySelector("#vector-style-fill-color");
        this.fillOpacity = documentContext.querySelector("#vector-style-fill-opacity");
        this.fillOpacityValue = documentContext.querySelector("#vector-style-fill-opacity-value");
        this.strokeColor = documentContext.querySelector("#vector-style-stroke-color");
        this.strokeOpacity = documentContext.querySelector("#vector-style-stroke-opacity");
        this.strokeOpacityValue = documentContext.querySelector("#vector-style-stroke-opacity-value");
        this.strokeWidth = documentContext.querySelector("#vector-style-stroke-width");
        this.pointSize = documentContext.querySelector("#vector-style-point-size");
        this.labelEnabled = documentContext.querySelector("#vector-label-enabled");
        this.labelFieldsRoot = documentContext.querySelector("#vector-label-fields");
        this.labelField = documentContext.querySelector("#vector-label-field");
        this.labelFontFamily = documentContext.querySelector("#vector-label-font-family");
        this.labelFontSize = documentContext.querySelector("#vector-label-font-size");
        this.labelFontWeight = documentContext.querySelector("#vector-label-font-weight");
        this.labelFontColor = documentContext.querySelector("#vector-label-font-color");
        this.labelHaloColor = documentContext.querySelector("#vector-label-halo-color");
        this.labelHaloWidth = documentContext.querySelector("#vector-label-halo-width");
        this.labelPlacement = documentContext.querySelector("#vector-label-placement");
        this.labelMinimumZoom = documentContext.querySelector("#vector-label-minimum-zoom");
        this.labelNote = documentContext.querySelector("#vector-label-note");
        this.status = documentContext.querySelector("#vector-style-status");
        this.symbolInputs = [
            this.fillColor,
            this.fillOpacity,
            this.strokeColor,
            this.strokeOpacity,
            this.strokeWidth,
            this.pointSize,
        ];
        this.labelInputs = [
            this.labelField,
            this.labelFontFamily,
            this.labelFontSize,
            this.labelFontWeight,
            this.labelFontColor,
            this.labelHaloColor,
            this.labelHaloWidth,
            this.labelPlacement,
            this.labelMinimumZoom,
        ];
        this.labelFields = [];
        this.categoryFields = [];
        this.graduatedFields = [];
        this.categorySummary = null;
        this.graduatedSummary = null;
        this.categoryColors = new Map();
        this.categoryColorInputs = [];
        this.otherColor = "#9ca3af";
        /** @type {Map<string, {separate:boolean, color:string}>} */
        this.noValueStyles = new Map();
        this.paletteGeneration = 0;
        this.categoryLoading = false;
        this.categoryRequest = 0;
        this.graduatedLoading = false;
        this.graduatedRequest = 0;
        this.graduatedBreakValues = [];
        this.graduatedBoundaryInputs = [];
        this.graduatedRangePrefixes = [];
        this.graduatedCountOutputs = [];
        this.graduatedRuleSeed = null;
        /** @type {string} Named palette for recalculation even when the current range colors are custom. */
        this.graduatedPaletteName = VECTOR_NUMERIC_DEFAULTS.palette;
        /** @type {string[]|null} Exact colors until the user selects a palette or recalculates. */
        this.graduatedColors = null;
        this.target = null;
        this.generation = 0;
        this.scheduleTimeout = schedule;
        this.cancelTimeout = cancel;
        this.debounceMilliseconds = Math.max(0, Number(debounceMilliseconds) || 0);
        this.debounceTimer = null;
        this.editRevision = 0;
        this.applyInFlight = false;
        /** @type {Map<string,VectorStyleEdit>} Latest style for each layer awaiting a reply or its turn to write. */
        this.outstandingStyles = new Map();
        /** @type {VectorStyleEdit|null} Current validated draft during its debounce. */
        this.pendingStyle = null;
        /** Render symbol feedback and queue the latest complete style. @return {void} */
        this.onSymbolInput = () => {
            this.#renderRangeValues();
            this.#recordStyleChange();
        };
        /** Synchronize label controls and guidance after a label input. @return {void} */
        this.onLabelInput = () => {
            this.#synchronizeLabelInputs();
            this.#renderLabelNote();
            this.#recordStyleChange();
        };
        /** Start the asynchronous color-mode transition. @return {void} */
        this.onModeChange = () => {
            this.#recordStyleChange(true);
            void this.#changeColorMode().then(() => this.#scheduleStyleApply());
        };
        /** Reset and reload categories after the selected field changes. @return {void} */
        this.onCategoryFieldChange = () => {
            this.categoryCsv.cancel();
            this.categoryTable = null;
            this.otherColor ??= "#9ca3af";
            this.categorySummary = null;
            this.categoryColors.clear();
            this.paletteGeneration = 0;
            this.#recordStyleChange(true);
            void this.#loadCategories().then(() => this.#scheduleStyleApply());
        };
        /** Re-render retained category values after the limit changes. @return {void} */
        this.onCategoryLimitInput = () => {
            this.#renderCategories();
            this.#recordStyleChange();
        };
        /** Replace generated category colors on explicit user request. @return {void} */
        this.onCategoryRegenerate = () => {
            if (this.#regenerateCategoryColors()) this.#recordStyleChange();
        };
        /** Reload numeric classes after a server-controlled option changes. @return {void} */
        this.onGraduatedClassificationChange = () => {
            this.graduatedSummary = null;
            this.graduatedBreakValues = [];
            this.graduatedRuleSeed = null;
            this.graduatedColors = null;
            this.graduatedPalette.value = this.graduatedPaletteName;
            this.#recordStyleChange(true);
            void this.#loadGraduated().then(() => this.#scheduleStyleApply());
        };
        /** Replace custom bounds with the current field's suggested ranges and counts. @return {void} */
        this.onRestoreRanges = () => {
            if (!this.#graduatedSummaryMatchesControls()) return;
            this.graduatedBreakValues = suggestedUpperBounds(this.graduatedSummary);
            if (this.graduatedPalette.value !== "custom") this.graduatedColors = null;
            this.#renderGraduated();
            this.#recordStyleChange();
            (this.graduatedBoundaryInputs[0] ?? this.graduatedMethod).focus();
        };
        /** Repaint current ranges after the palette changes. @return {void} */
        this.onGraduatedPaletteChange = () => {
            this.graduatedPaletteName = this.graduatedPalette.value;
            this.graduatedColors = null;
            this.#renderGraduated();
            this.#recordStyleChange();
        };
        /**
         * Retain the chosen missing-value style for the selected field and queue a map update.
         * @param {Event} event Checkbox change or color input from the active style mode.
         * @return {void}
         */
        this.onNoValueInput = (event) => {
            const categorical = this.selectedColorMode === "categories";
            const field = categorical ? this.categoryField.value : this.graduatedField.value;
            this.noValueStyles.set(field, {
                separate: this.noValueSeparate.checked,
                color: this.noValueColor.value,
            });
            if (categorical) {
                if (event.type === "change") this.#renderCategories();
                else this.#synchronizeCategoryInputs();
            } else {
                this.noValueColor.disabled = !this.noValueSeparate.checked;
            }
            this.#recordStyleChange();
        };
        this.mode.addEventListener("change", this.onModeChange);
        this.categoryField.addEventListener("change", this.onCategoryFieldChange);
        this.categoryLimit.addEventListener("input", this.onCategoryLimitInput);
        this.categoryRegenerate.addEventListener("click", this.onCategoryRegenerate);
        this.graduatedField.addEventListener("change", this.onGraduatedClassificationChange);
        this.graduatedMethod.addEventListener("change", this.onGraduatedClassificationChange);
        this.graduatedClassCount.addEventListener("change", this.onGraduatedClassificationChange);
        this.graduatedPalette.addEventListener("change", this.onGraduatedPaletteChange);
        this.restoreRanges.addEventListener("click", this.onRestoreRanges);
        this.noValueSeparate.addEventListener("change", this.onNoValueInput);
        this.noValueColor.addEventListener("input", this.onNoValueInput);
        for (const input of this.symbolInputs) {
            input.addEventListener("input", this.onSymbolInput);
        }
        this.labelEnabled.addEventListener("change", this.onLabelInput);
        for (const input of this.labelInputs) {
            input.addEventListener("input", this.onLabelInput);
            input.addEventListener("change", this.onLabelInput);
        }
    }

    /**
     * Show controls for one composition-provided vector style target.
     * Restore the saved No value choice and apply edits made during initial discovery.
     *
     * @param {{key:string,style:Object,fields:ReadonlyArray<{name:string,type:string}>,notice?:string,explicitRules?:boolean,
     * summarize:(field:string)=>ReturnType<typeof import("./api.js").summarizeVectorCategories>,
     * classify:(field:string,method:string,classCount:number)=>ReturnType<typeof import("./api.js").classifyVectorNumbers>,
     * apply:(style:Object)=>Promise<Object>}} target
     * Narrow vector target contract. Summary and classification callbacks return
     * the API's frozen results, already validated against their requests.
     * @return {void}
     * @throws {TypeError|RangeError} If the target style is invalid.
     */
    show(target) {
        const outstanding = this.outstandingStyles.get(target.key);
        const style = outstanding?.style ?? normalizeVectorStyle(target.style);
        const changedTarget = this.target?.key !== target.key;
        const changedFields = JSON.stringify(this.labelFields) !== JSON.stringify(target.fields);
        if (changedTarget) {
            this.categoryCsv.cancel({collapse: true});
            this.generation += 1;
            this.editRevision += 1;
            this.#cancelDebouncedApply();
            this.categoryRequest += 1;
            this.categoryLoading = false;
            this.graduatedRequest += 1;
            this.graduatedLoading = false;
            this.root.removeAttribute("aria-busy");
        }
        this.labelFields = Array.isArray(target.fields) ? target.fields : [];
        this.categoryFields = vectorCategoricalFields(this.labelFields);
        this.graduatedFields = vectorNumericFields(this.labelFields);
        const nextTarget = { ...target, fields: this.labelFields };
        if (changedTarget) this.target = nextTarget;
        else Object.assign(this.target, nextTarget);
        this.root.hidden = false;
        if (!changedTarget) {
            if (changedFields) {
                const selected = [this.labelField.value, this.categoryField.value, this.graduatedField.value];
                this.#renderLabelFields(); this.#renderCategoryFields(); this.#renderGraduatedFields();
                this.labelField.value = selected[0] || this.labelFields[0]?.name || "";
                this.categoryField.value = selected[1] || this.categoryFields[0]?.name || "";
                this.graduatedField.value = selected[2] || this.graduatedFields[0]?.name || "";
                this.#synchronizeLabelInputs(); this.#renderColorMode();
            }
            return;
        }
        this.heading.textContent = `${style.geometryKind[0].toUpperCase()}${style.geometryKind.slice(1)} style`;
        this.fillGroup.hidden = style.geometryKind === "line";
        this.pointGroup.hidden = style.geometryKind !== "point";
        if (style.fillColor !== null) this.fillColor.value = style.fillColor;
        if (style.fillOpacity !== null) {
            this.fillOpacity.value = String(Math.round(style.fillOpacity * 100));
        }
        this.strokeColor.value = style.strokeColor;
        this.strokeOpacity.value = String(Math.round(style.strokeOpacity * 100));
        this.strokeWidth.value = String(style.strokeWidth);
        if (style.pointSize !== null) this.pointSize.value = String(style.pointSize);
        this.#renderLabelFields();
        this.#renderCategoryFields();
        this.#renderGraduatedFields();
        this.#renderPlacementOptions(style.geometryKind);
        const label = style.label;
        const labelFieldAvailable = label !== null && this.labelFields.some(
            ({ name }) => name === label.field
        );
        this.labelEnabled.checked = labelFieldAvailable;
        this.labelField.value = labelFieldAvailable
            ? label.field : defaultVectorLabelField(this.labelFields) ?? this.labelFields[0]?.name ?? "";
        this.labelFontFamily.value =
            label?.fontFamily ?? VECTOR_LABEL_DEFAULTS.fontFamily;
        this.labelFontSize.value = String(
            label?.fontSize ?? VECTOR_LABEL_DEFAULTS.fontSize,
        );
        this.labelFontWeight.value =
            label?.fontWeight ?? VECTOR_LABEL_DEFAULTS.fontWeight;
        this.labelFontColor.value =
            label?.fontColor ?? VECTOR_LABEL_DEFAULTS.fontColor;
        this.labelHaloColor.value =
            label?.haloColor ?? VECTOR_LABEL_DEFAULTS.haloColor;
        this.labelHaloWidth.value = String(
            label?.haloWidth ?? VECTOR_LABEL_DEFAULTS.haloWidth,
        );
        this.labelPlacement.value = labelFieldAvailable
            ? label.placement : defaultVectorLabelPlacement(style.geometryKind);
        this.labelMinimumZoom.value = String(
            label?.minimumZoom ?? VECTOR_LABEL_DEFAULTS.minimumZoom,
        );
        const categorical = style.categorical;
        this.categoryTable = categorical && (target.explicitRules ||
            categorical.rules.some(rule => rule.label !== null || rule.opacity !== 1))
            ? { field: categorical.field, rules: categorical.rules.map(rule => ({ ...rule })) } : null;
        const graduated = style.graduated;
        this.graduatedColors = target.explicitRules && graduated
            ? graduated.rules.map(rule => rule.color) : null;
        this.selectedColorMode = categorical !== null
            ? "categories" : graduated !== null ? "graduated" : "single";
        this.categorySummary = null;
        this.graduatedSummary = null;
        this.categoryColors.clear();
        this.paletteGeneration = 0;
        this.noValueStyles.clear();
        const classifiedStyle = categorical ?? graduated;
        if (classifiedStyle !== null) {
            this.noValueStyles.set(classifiedStyle.field, {
                separate: classifiedStyle.missingColor !== null,
                color: classifiedStyle.missingColor ?? DEFAULT_NO_VALUE_COLOR,
            });
        }
        this.categoryLimit.removeAttribute("aria-invalid");
        if (categorical !== null) {
            this.categoryField.value = categorical.field;
            this.categoryLimit.value = String(categorical.limit);
            for (const rule of categorical.rules) {
                this.categoryColors.set(categoryValueKey(rule.value), rule.color);
            }
            this.otherColor = categorical.otherColor;
        } else {
            this.categoryField.value = this.categoryFields[0]?.name ?? "";
            this.categoryLimit.value = "20";
            this.otherColor = "#9ca3af";
        }
        this.graduatedField.value = graduated?.field ?? this.graduatedFields[0]?.name ?? "";
        this.graduatedMethod.value = graduated?.method ?? VECTOR_NUMERIC_DEFAULTS.method;
        this.graduatedClassCount.value = String(graduated?.classCount ?? 5);
        this.graduatedPaletteName = graduated?.palette ?? VECTOR_NUMERIC_DEFAULTS.palette;
        this.graduatedPalette.value = this.graduatedPaletteName;
        if (this.graduatedColors?.length) {
            const palette = sequentialPaletteColors(this.graduatedPaletteName, this.graduatedColors.length);
            if (this.graduatedColors.some((color, index) => color.toLowerCase() !== palette[index].toLowerCase())) {
                this.graduatedPalette.value = "custom";
            }
        }
        this.graduatedBreakValues = graduated === null
            ? []
            : graduated.rules.slice(0, -1).map((rule) => String(rule.maximum));
        this.graduatedRuleSeed = graduated === null ? null : {
            field: graduated.field,
            method: graduated.method,
            classCount: graduated.classCount,
            breakValues: [...this.graduatedBreakValues],
        };
        this.status.textContent = outstanding ? "Updating map…" : target.notice ?? "";
        if (outstanding) this.root.setAttribute("aria-busy", "true");
        this.categoryStatus.textContent = "";
        this.categoryList.replaceChildren();
        this.graduatedStatus.textContent = "";
        this.graduatedList.replaceChildren();
        this.#renderRangeValues();
        this.#renderColorMode();
        this.#synchronizeLabelInputs();
        this.#renderLabelNote();
        const mode = this.selectedColorMode;
        const generation = this.generation;
        const revision = this.editRevision;
        const discovery = mode === "categories" ? this.#loadCategories()
            : mode === "graduated" ? this.#loadGraduated() : null;
        void discovery?.then(() => {
            if (
                this.generation === generation && this.selectedColorMode === mode &&
                this.editRevision !== revision && this.debounceTimer === null
            ) {
                this.#scheduleStyleApply();
            }
        });
    }

    /** Release this form, optionally submitting its last valid draft to the layer that owns it.
     * @param {boolean} [commitPending=false] Commit on an intentional layer switch. Discard on removal or loss of permission.
     * @return {void}
     */
    hide(commitPending = false) {
        if (commitPending) this.#flushPendingStyle();
        else if (this.target) this.outstandingStyles.delete(this.target.key);
        this.categoryCsv.cancel();
        this.categoryCsv.enabled = false;
        this.categoryTable = null;
        if (this.target !== null) this.generation += 1;
        this.editRevision += 1;
        this.#cancelDebouncedApply();
        this.categoryRequest += 1;
        this.graduatedRequest += 1;
        this.target = null;
        this.categoryLoading = false;
        this.graduatedLoading = false;
        this.graduatedBreakValues = [];
        this.graduatedBoundaryInputs = [];
        this.graduatedRangePrefixes = [];
        this.graduatedCountOutputs = [];
        this.graduatedRuleSeed = null;
        this.root.removeAttribute("aria-busy");
        this.root.hidden = true;
    }

    /** Release queued edits and detach the form's listeners. @return {void} */
    destroy() {
        this.hide();
        this.outstandingStyles.clear();
        this.categoryCsv.destroy();
        this.mode.removeEventListener("change", this.onModeChange);
        this.categoryField.removeEventListener("change", this.onCategoryFieldChange);
        this.categoryLimit.removeEventListener("input", this.onCategoryLimitInput);
        this.categoryRegenerate.removeEventListener("click", this.onCategoryRegenerate);
        this.graduatedField.removeEventListener("change", this.onGraduatedClassificationChange);
        this.graduatedMethod.removeEventListener("change", this.onGraduatedClassificationChange);
        this.graduatedClassCount.removeEventListener("change", this.onGraduatedClassificationChange);
        this.graduatedPalette.removeEventListener("change", this.onGraduatedPaletteChange);
        this.restoreRanges.removeEventListener("click", this.onRestoreRanges);
        this.noValueSeparate.removeEventListener("change", this.onNoValueInput);
        this.noValueColor.removeEventListener("input", this.onNoValueInput);
        for (const input of this.symbolInputs) {
            input.removeEventListener("input", this.onSymbolInput);
        }
        this.labelEnabled.removeEventListener("change", this.onLabelInput);
        for (const input of this.labelInputs) {
            input.removeEventListener("input", this.onLabelInput);
            input.removeEventListener("change", this.onLabelInput);
        }
    }

    /**
     * Record one user edit and reset the quiet-period timer.
     *
     * @param {boolean} [waitingForData=false] Whether an asynchronous summary
     * must finish before the complete style can be validated.
     * @return {void}
     */
    #recordStyleChange(waitingForData = false) {
        if (this.target === null) return;
        this.editRevision += 1;
        this.outstandingStyles.delete(this.target.key);
        if (waitingForData) {
            this.#cancelDebouncedApply();
            this.status.textContent = "Updating map…";
            return;
        }
        this.#scheduleStyleApply();
    }

    /** Cancel the current quiet-period timer, if any. @return {void} */
    #cancelDebouncedApply() {
        this.pendingStyle = null;
        if (this.debounceTimer === null) return;
        const cancel = this.cancelTimeout;
        cancel(this.debounceTimer);
        this.debounceTimer = null;
    }

    /**
     * Validate and schedule the latest complete style after the quiet period.
     *
     * @return {void}
     */
    #scheduleStyleApply() {
        if (this.target === null) return;
        this.#cancelDebouncedApply();
        if (this.categoryLoading || this.graduatedLoading) {
            this.status.textContent = "Updating map…";
            return;
        }
        let style;
        try {
            style = this.#completeStyleState();
        } catch (error) {
            this.status.textContent = error.message;
            return;
        }
        this.pendingStyle = {target: this.target, style};
        this.status.textContent = "Updating map…";
        const schedule = this.scheduleTimeout;
        this.debounceTimer = schedule(() => this.#flushPendingStyle(), this.debounceMilliseconds);
    }

    /** Send the latest validated edit to its captured layer, preserving per-layer order across swatch switches.
     * @return {void}
     */
    #flushPendingStyle() {
        const edit = this.pendingStyle;
        if (!edit) return;
        this.#cancelDebouncedApply();
        this.outstandingStyles.set(edit.target.key, edit);
        if (this.applyInFlight) {
            this.status.textContent = "Updating map…";
        } else void this.#applyStyle(edit);
    }

    /**
     * Build one normalized complete style from the current form.
     *
     * @return {Object} Complete validated vector style.
     * @throws {TypeError|RangeError} If active style fields are incomplete or invalid.
     */
    #completeStyleState() {
        return normalizeVectorStyle({
            geometryKind: this.target.style.geometryKind,
            fillColor: this.fillGroup.hidden ? null : this.fillColor.value,
            fillOpacity: this.fillGroup.hidden
                ? null : Number(this.fillOpacity.value) / 100,
            strokeColor: this.strokeColor.value,
            strokeOpacity: Number(this.strokeOpacity.value) / 100,
            strokeWidth: this.strokeWidth.valueAsNumber,
            pointSize: this.pointGroup.hidden ? null : this.pointSize.valueAsNumber,
            categorical: this.selectedColorMode === "categories"
                ? this.#categoricalState() : null,
            graduated: this.selectedColorMode === "graduated"
                ? this.#graduatedState() : null,
            label: this.labelEnabled.checked ? this.#labelState() : null,
        });
    }

    /**
     * Serialize one complete style through the existing narrow target callback.
     *
     * @param {VectorStyleEdit} edit Validated style with its original destination.
     * @return {Promise<void>} Completion of this layer's write. The next queued layer is then started.
     */
    async #applyStyle(edit) {
        const {target, style} = edit;
        /** @return {boolean} Whether this edit still belongs to the visible form and has no newer draft. */
        const isDisplayed = () => this.target?.key === target.key && this.outstandingStyles.get(target.key) === edit;
        this.applyInFlight = true;
        if (isDisplayed()) {
            this.root.setAttribute("aria-busy", "true");
            this.status.textContent = "Updating map…";
        }
        try {
            const appliedStyle = normalizeVectorStyle(await target.apply(style));
            if (!isDisplayed()) return;
            this.target.style = appliedStyle;
            this.status.textContent = "";
            if (appliedStyle.categorical !== null) {
                this.categoryLimit.value = String(appliedStyle.categorical.limit);
            }
            if (appliedStyle.graduated !== null) {
                this.graduatedClassCount.value = String(appliedStyle.graduated.classCount);
            }
            this.#renderLabelNote();
        } catch (error) {
            if (isDisplayed()) this.status.textContent = error.message;
        } finally {
            this.applyInFlight = false;
            this.root.removeAttribute("aria-busy");
            if (this.outstandingStyles.get(target.key) === edit) this.outstandingStyles.delete(target.key);
            const next = this.outstandingStyles.values().next().value;
            if (next) void this.#applyStyle(next);
        }
    }

    /**
     * Update visible percentage labels from the current range controls.
     *
     * @return {void}
     */
    #renderRangeValues() {
        this.fillOpacityValue.textContent = `${this.fillOpacity.value}%`;
        this.strokeOpacityValue.textContent = `${this.strokeOpacity.value}%`;
    }

    /**
     * Switch between single-color and field-category controls.
     *
     * @return {Promise<void>} Resolves after any required bounded category
     * summary finishes loading.
     */
    async #changeColorMode() {
        this.#renderColorMode();
        if (this.selectedColorMode !== "graduated") {
            this.graduatedRequest += 1;
            this.graduatedLoading = false;
            this.#synchronizeGraduatedInputs();
        }
        if (this.selectedColorMode !== "categories") {
            this.categoryRequest += 1;
            this.categoryLoading = false;
            this.#synchronizeCategoryInputs();
        } else if (this.categoryFields.length === 0) {
            this.categoryStatus.textContent =
                "This layer has no fields available for categories.";
        } else if (
            this.categorySummary === null ||
            this.categorySummary.field !== this.categoryField.value
        ) {
            await this.#loadCategories();
        } else {
            this.#renderCategories();
        }
        if (this.selectedColorMode === "graduated" && this.graduatedFields.length === 0) {
            this.graduatedStatus.textContent = "This layer has no numeric fields.";
        } else if (
            this.selectedColorMode === "graduated" &&
            !this.#graduatedSummaryMatchesControls()
        ) {
            await this.#loadGraduated();
        } else if (this.selectedColorMode === "graduated") {
            this.#renderGraduated();
        }
        this.#synchronizeCategoryInputs();
        this.#synchronizeGraduatedInputs();
    }

    /**
     * Display the selected field's API-validated category summary through the target.
     *
     * @return {Promise<void>} Resolves after the latest request renders or its
     * safe error is presented; stale requests leave current state unchanged.
     */
    async #loadCategories() {
        if (this.categoryTable?.field === this.categoryField.value) {
            this.#renderCategories();
            return;
        }
        if (
            this.target === null || this.selectedColorMode !== "categories" ||
            !this.categoryFields.some(({ name }) => name === this.categoryField.value)
        ) {
            this.#synchronizeCategoryInputs();
            return;
        }
        const target = this.target;
        const generation = this.generation;
        const categoryRequest = ++this.categoryRequest;
        const field = this.categoryField.value;
        this.categoryLoading = true;
        this.categoryStatus.textContent = "Reading attribute values...";
        this.categoryColorInputs = [];
        this.categoryList.replaceChildren();
        this.#synchronizeCategoryInputs();
        try {
            const summary = await target.summarize(field);
            if (
                this.generation !== generation ||
                this.categoryRequest !== categoryRequest ||
                this.target !== target ||
                this.categoryField.value !== field
            ) return;
            this.categorySummary = summary;
            this.categoryLimit.max = String(summary.maximumLimit);
            this.categoryLimit.setAttribute("max", String(summary.maximumLimit));
            for (const [index, entry] of summary.values.entries()) {
                const key = categoryValueKey(entry.value);
                if (!this.categoryColors.has(key)) {
                    this.categoryColors.set(
                        key,
                        qualitativeCategoryColor(index, this.paletteGeneration),
                    );
                }
            }
            this.#renderCategories();
        } catch (error) {
            if (
                this.generation === generation &&
                this.categoryRequest === categoryRequest
            ) {
                this.categorySummary = null;
                this.categoryStatus.textContent = error.message;
            }
        } finally {
            if (
                this.generation === generation &&
                this.categoryRequest === categoryRequest
            ) {
                this.categoryLoading = false;
                this.#synchronizeCategoryInputs();
            }
        }
    }

    /**
     * Display API-validated ranges for the selected numeric field and method.
     *
     * @return {Promise<void>} Resolves after the latest classification renders
     * or its safe error is presented; stale requests do not mutate the form.
     */
    async #loadGraduated() {
        const requestedClassCount = Number(this.graduatedClassCount.value);
        if (
            this.target === null || this.selectedColorMode !== "graduated" ||
            !this.graduatedFields.some(({ name }) => name === this.graduatedField.value) ||
            !Number.isInteger(requestedClassCount)
        ) {
            this.#synchronizeGraduatedInputs();
            return;
        }
        const target = this.target;
        const generation = this.generation;
        const graduatedRequest = ++this.graduatedRequest;
        const field = this.graduatedField.value;
        const method = this.graduatedMethod.value;
        this.graduatedLoading = true;
        this.graduatedStatus.textContent = "Finding numeric ranges...";
        this.graduatedBoundaryInputs = [];
        this.graduatedRangePrefixes = [];
        this.graduatedCountOutputs = [];
        this.graduatedList.replaceChildren();
        this.#synchronizeGraduatedInputs();
        try {
            const summary = await target.classify(field, method, requestedClassCount);
            if (
                this.generation !== generation ||
                this.graduatedRequest !== graduatedRequest ||
                this.target !== target ||
                this.graduatedField.value !== field ||
                this.graduatedMethod.value !== method ||
                Number(this.graduatedClassCount.value) !== requestedClassCount
            ) return;
            this.graduatedSummary = summary;
            const seeded = this.graduatedRuleSeed;
            const preserveSeed = seeded !== null &&
                seeded.field === field && seeded.method === method &&
                seeded.classCount === requestedClassCount;
            this.graduatedBreakValues = preserveSeed
                ? [...seeded.breakValues]
                : suggestedUpperBounds(summary);
            this.graduatedRuleSeed = null;
            this.graduatedClassCount.min = String(summary.minimumClassCount);
            this.graduatedClassCount.max = String(summary.maximumClassCount);
            this.#renderGraduated();
        } catch (error) {
            if (
                this.generation === generation &&
                this.graduatedRequest === graduatedRequest
            ) {
                this.graduatedSummary = null;
                this.graduatedStatus.textContent = error.message;
            }
        } finally {
            if (
                this.generation === generation &&
                this.graduatedRequest === graduatedRequest
            ) {
                this.graduatedLoading = false;
                this.#synchronizeGraduatedInputs();
            }
        }
    }

    /**
     * Build the complete graduated style block from current editable ranges.
     *
     * @return {import("./style.js").VectorGraduatedStyle} Current range colors
     * and separate missing color, including styles with zero ranges.
     * @throws {TypeError} If the current classification is unavailable.
     */
    #graduatedState() {
        const summary = this.graduatedSummary;
        if (summary === null || !this.#graduatedSummaryMatchesControls()) {
            throw new TypeError("Wait for current numeric classes before applying.");
        }
        const rules = this.#graduatedRules();
        const colors = this.graduatedColors ?? sequentialPaletteColors(this.graduatedPaletteName, rules.length);
        return {
            field: summary.field,
            method: summary.method,
            classCount: summary.requestedClassCount,
            palette: this.graduatedPaletteName,
            rules: rules.map((range, index) => ({
                minimum: range.minimum,
                maximum: range.maximum,
                color: colors[index],
            })),
            missingColor: this.#missingColorFor(summary.field),
        };
    }

    /**
     * Check whether current numeric controls identify the retained summary.
     *
     * @return {boolean} Whether the summary is safe to render and apply.
     */
    #graduatedSummaryMatchesControls() {
        return this.graduatedSummary !== null &&
            this.graduatedSummary.field === this.graduatedField.value &&
            this.graduatedSummary.method === this.graduatedMethod.value &&
            this.graduatedSummary.requestedClassCount === Number(
                this.graduatedClassCount.value
            );
    }

    /**
     * Parse the shared internal class boundaries in display order.
     *
     * @return {number[]} Finite, strictly increasing numeric boundaries.
     * @throws {TypeError|RangeError} If a value is absent, non-finite, or not
     * strictly greater than the preceding boundary.
     */
    #graduatedBreaks() {
        const breaks = this.graduatedBreakValues.map((value) => {
            if (String(value).trim() === "") {
                throw new TypeError("Enter a number for each upper bound.");
            }
            const numeric = Number(value);
            if (!Number.isFinite(numeric)) {
                throw new TypeError("Enter a number for each upper bound.");
            }
            return numeric;
        });
        if (breaks.some((value, index) => index > 0 && value <= breaks[index - 1])) {
            throw new RangeError("Upper bounds must increase from top to bottom.");
        }
        return breaks;
    }

    /**
     * Build adjacent open-ended rules from the shared boundary controls.
     *
     * @return {import("./style.js").VectorNumericRange[]} Complete numeric ranges,
     * or an empty list for explicit empty rules or a field with only missing values.
     * @throws {TypeError|RangeError} If an editable break is invalid.
     */
    #graduatedRules() {
        if (this.graduatedColors?.length === 0 ||
            (this.graduatedColors === null && this.graduatedSummary?.actualClassCount === 0)) return [];
        const breaks = this.#graduatedBreaks();
        return breaks.length === 0
            ? [{ minimum: null, maximum: null }]
            : [
                { minimum: null, maximum: breaks[0] },
                ...breaks.slice(1).map((maximum, index) => ({
                    minimum: breaks[index],
                    maximum,
                })),
                { minimum: breaks.at(-1), maximum: null },
            ];
    }

    /**
     * Report whether editable boundaries currently reproduce the suggestion.
     *
     * @return {boolean} Whether generated class counts still describe each row.
     */
    #graduatedUsesSuggestedRanges() {
        if (!this.#graduatedSummaryMatchesControls()) return false;
        let rules;
        try {
            rules = this.#graduatedRules();
        } catch {
            return false;
        }
        return rules.length === this.graduatedSummary.classes.length && rules.every(
            (rule, index) =>
                rule.minimum === this.graduatedSummary.classes[index].minimum &&
                rule.maximum === this.graduatedSummary.classes[index].maximum
        );
    }

    /**
     * Return the current boundary error without throwing through DOM events.
     *
     * @return {string|null} User-facing validation error or null.
     */
    #graduatedBreakError() {
        try {
            this.#graduatedBreaks();
            return null;
        } catch (error) {
            return error.message;
        }
    }

    /**
     * Include Other when any discovered feature can use the fallback color.
     * A blank field uses Other unless No value has a separate color.
     *
     * @param {number} styledCount Number of named categories in the rule list.
     * @return {boolean} Whether to offer and submit the fallback for this discovery.
     */
    #hasOtherCategories(styledCount) {
        const summary = this.categorySummary;
        return !summary.complete || summary.observedDistinctCount > styledCount ||
            summary.unsupportedValueCount > 0 ||
            (summary.nullCount > 0 && this.#missingColorFor(summary.field) === null);
    }

    /**
     * Build categorical state from an explicit table or current discovery.
     * Imported values do not require source counts to authorize their rules.
     *
     * @return {{field:string,limit:number,rules:ReadonlyArray<{value:import("./style.js").VectorCategoryValue,color:string,label?:string|null,opacity?:number}>,otherColor:string|null,missingColor:string|null}}
     * Category values and fallback colors, with an empty rule list when no
     * categories were found.
     * @throws {TypeError} If current values are unavailable or the limit is
     * invalid.
     */
    #categoricalState() {
        if (this.categoryTable?.field === this.categoryField.value) {
            if (this.categoryTable.rules.some(rule => !(rule.opacity >= 0 && rule.opacity <= 1))) {
                throw new TypeError("Enter a category opacity between 0 and 100%.");
            }
            return { field: this.categoryTable.field, limit: Number(this.categoryLimit.value),
                rules: this.categoryTable.rules.map(rule => ({ ...rule, color: this.categoryColors.get(categoryValueKey(rule.value)) })),
                otherColor: this.otherColor, missingColor: this.#missingColorFor(this.categoryTable.field) };
        }
        const summary = this.categorySummary;
        if (summary === null || summary.field !== this.categoryField.value) {
            throw new TypeError("Wait for current category values before applying.");
        }
        const limit = this.#readCategoryLimit();
        if (limit === null) {
            throw new TypeError("Enter a valid category count to update the map.");
        }
        const selectedValues = summary.values.slice(0, limit);
        const hasOther = this.#hasOtherCategories(selectedValues.length);
        return {
            field: summary.field,
            limit,
            rules: selectedValues.map(({ value }) => ({
                value,
                color: this.categoryColors.get(categoryValueKey(value)),
            })),
            otherColor: hasOther ? this.otherColor : null,
            missingColor: this.#missingColorFor(summary.field),
        };
    }

    /**
     * Render the selected color mode without changing retained form state.
     *
     * @return {void}
     */
    #renderColorMode() {
        const categorical = this.selectedColorMode === "categories";
        const graduated = this.selectedColorMode === "graduated";
        const classified = categorical || graduated;
        this.categoryFieldsRoot.hidden = !categorical;
        this.graduatedFieldsRoot.hidden = !graduated;
        this.fillColorControl.hidden = classified;
        this.strokeColorControl.hidden = classified && this.fillGroup.hidden;
        this.#synchronizeCategoryInputs();
        this.#synchronizeGraduatedInputs();
    }

    /**
     * Apply category control availability and show No value for the active field.
     *
     * @return {void}
     */
    #synchronizeCategoryInputs() {
        const categorical = this.selectedColorMode === "categories";
        const unavailable = this.categoryFields.length === 0;
        const disabled = this.categoryLoading || unavailable;
        this.mode.disabled = false;
        this.categoryField.disabled = disabled;
        this.categoryLimit.disabled = disabled || !categorical || this.categoryTable !== null;
        const canRegenerate = this.categoryTable !== null ||
            (this.categorySummary?.values.length && this.#readCategoryLimit() !== null);
        this.categoryRegenerate.disabled = disabled || !categorical || !canRegenerate;
        for (const input of this.categoryColorInputs) input.disabled = disabled;
        const field = this.categoryFields.find(entry => entry.name === this.categoryField.value) ?? null;
        if (categorical) this.#renderNoValueStyle(this.categoryNoValueSlot, field?.name ?? "");
        this.categoryCsv.configure(field, { otherColor: this.otherColor,
            missingColor: field === null ? null : this.#missingColorFor(field.name) },
            categorical && field !== null && this.target !== null, table => this.#replaceCategoryTable(table));
    }

    /**
     * Apply numeric control availability and show No value for the active field.
     *
     * @return {void}
     */
    #synchronizeGraduatedInputs() {
        const graduated = this.selectedColorMode === "graduated";
        const unavailable = this.graduatedFields.length === 0;
        const disabled = this.graduatedLoading || unavailable;
        this.mode.disabled = false;
        this.graduatedField.disabled = disabled;
        this.graduatedMethod.disabled = disabled || !graduated;
        this.graduatedClassCount.disabled = disabled || !graduated;
        this.graduatedPalette.disabled = unavailable || !graduated;
        this.restoreControls.hidden = disabled || !graduated || !this.#graduatedSummaryMatchesControls() ||
            this.graduatedSummary.actualClassCount === 0 || this.graduatedColors?.length === 0 ||
            this.#graduatedUsesSuggestedRanges();
        if (!this.restoreControls.hidden) {
            const needsPalette = this.graduatedPalette.value === "custom" &&
                this.graduatedColors.length !== this.graduatedSummary.actualClassCount;
            this.restoreRanges.disabled = needsPalette;
            this.restoreNote.textContent = needsPalette
                ? "Choose a palette first. The suggested ranges need a different number of colors."
                : "Restoring replaces your custom bounds and shows feature counts.";
        }
        for (const input of this.graduatedBoundaryInputs) {
            input.disabled = disabled || !graduated;
        }
        if (graduated) {
            this.#renderNoValueStyle(this.graduatedNoValueSlot, this.graduatedField.value);
        }
    }

    /**
     * Return a field's chosen No value appearance and any discovered count.
     * New fields use a separate gray symbol when the scan finds missing values.
     * @param {string} field Selected attribute shared by both color modes.
     * @return {{separate:boolean,color:string,summary:{field:string,nullCount:number,complete:boolean}|null}}
     */
    #noValueAppearance(field) {
        const summary = [this.categorySummary, this.graduatedSummary].find(
            candidate => candidate?.field === field,
        ) ?? null;
        const draft = this.noValueStyles.get(field);
        return {
            separate: draft?.separate ?? ((summary?.nullCount ?? 0) > 0),
            color: draft?.color ?? DEFAULT_NO_VALUE_COLOR,
            summary,
        };
    }

    /**
     * Return the color to send for the attribute's missing-value rule.
     * @param {string} field Selected attribute.
     * @return {string|null} Separate color, or null when the rule is off.
     */
    #missingColorFor(field) {
        const appearance = this.#noValueAppearance(field);
        return appearance.separate ? appearance.color : null;
    }

    /**
     * Place the same No value controls under the active mode's attribute picker.
     * @param {HTMLDivElement} slot Placement directly below the picker.
     * @param {string} field Eligible selected attribute, or an empty string.
     * @return {void}
     */
    #renderNoValueStyle(slot, field) {
        slot.hidden = field === "";
        if (slot.hidden) return;
        if (this.noValueStyle.parentElement !== slot) slot.appendChild(this.noValueStyle);
        const { separate, color, summary } = this.#noValueAppearance(field);
        this.noValueSeparate.checked = separate;
        this.noValueColor.disabled = !separate;
        if (this.noValueColor.value !== color) this.noValueColor.value = color;
        const count = summary === null ? "" : summary.complete
            ? `${summary.nullCount} ${summary.nullCount === 1 ? "feature" : "features"}`
            : `${summary.nullCount} in scanned features`;
        if (this.noValueCount.textContent !== count) this.noValueCount.textContent = count;
    }

    /**
     * Replace the category selector with the retained eligible Catalog fields.
     *
     * @return {void}
     */
    #renderCategoryFields() {
        const options = this.categoryFields.map(({ name, type }) => {
            const option = this.document.createElement("option");
            option.value = name;
            option.textContent = `${name} (${type})`;
            return option;
        });
        this.categoryField.replaceChildren(...options);
    }

    /**
     * Replace the numeric selector with retained eligible Catalog fields.
     *
     * @return {void}
     */
    #renderGraduatedFields() {
        const options = this.graduatedFields.map(({ name, type }) => {
            const option = this.document.createElement("option");
            option.value = name;
            option.textContent = `${name} (${type})`;
            return option;
        });
        this.graduatedField.replaceChildren(...options);
    }

    /**
     * Replace every generated color while retaining values and ordering.
     *
     * @return {boolean} Whether colors were regenerated.
     */
    #regenerateCategoryColors() {
        if ((this.categorySummary === null && this.categoryTable === null) || this.categoryLoading) return false;
        this.paletteGeneration += 1;
        for (const [index, entry] of (this.categoryTable?.rules ?? this.categorySummary.values).entries()) {
            this.categoryColors.set(
                categoryValueKey(entry.value),
                qualitativeCategoryColor(index, this.paletteGeneration),
            );
        }
        this.#renderCategories();
        return true;
    }

    /**
     * Read the number of discovered values to color individually.
     * @return {number|null} A whole number within the current field's limit, or null during an invalid edit.
     */
    #readCategoryLimit() {
        const count = Number(this.categoryLimit.value);
        return Number.isInteger(count) && count >= 1 && count <= this.categorySummary.maximumLimit
            ? count : null;
    }

    /**
     * Render imported or discovered category rows and keep the previous rows while the count is invalid.
     *
     * @return {void}
     */
    #renderCategories() {
        this.categoryLimit.removeAttribute("aria-invalid");
        if (this.categoryTable?.field === this.categoryField.value) {
            this.#renderCategoryTable();
            return;
        }
        const summary = this.categorySummary;
        if (summary === null) {
            this.categoryList.replaceChildren();
            this.#synchronizeCategoryInputs();
            return;
        }
        const limit = this.#readCategoryLimit();
        if (limit === null) {
            this.categoryLimit.setAttribute("aria-invalid", "true");
            this.categoryStatus.textContent = `Enter a whole number from 1 to ${summary.maximumLimit}.`;
            this.#synchronizeCategoryInputs();
            return;
        }
        const selectedValues = summary.values.slice(0, limit);
        this.categoryColorInputs = [];
        const rows = selectedValues.map(({ value, count }) => {
            const key = categoryValueKey(value);
            return this.#categoryRow(
                formatCategoryValue(value),
                String(count),
                this.categoryColors.get(key),
                (nextColor) => this.categoryColors.set(key, nextColor),
            );
        });
        const hasOther = this.#hasOtherCategories(selectedValues.length);
        if (hasOther && this.otherColor === null) {
            const showOther = this.document.createElement("button");
            showOther.type = "button";
            showOther.className = "secondary-button";
            showOther.textContent = "Show Other values";
            showOther.addEventListener("click", () => {
                this.otherColor = "#9ca3af";
                this.#renderCategories();
                this.categoryColorInputs.at(-1).focus();
                this.#recordStyleChange();
            });
            this.categoryColorInputs.push(showOther);
            rows.push(showOther);
        } else if (hasOther) {
            const selectedCount = selectedValues.reduce(
                (total, entry) => total + entry.count, 0
            );
            const separatelyStyledNulls = this.#missingColorFor(summary.field) === null
                ? 0 : summary.nullCount;
            const observedOther = Math.max(
                0,
                summary.scannedFeatureCount - separatelyStyledNulls - selectedCount,
            );
            rows.push(this.#categoryRow(
                "Other",
                summary.complete ? String(observedOther) : `${observedOther}+`,
                this.otherColor,
                (nextColor) => { this.otherColor = nextColor; },
            ));
        }
        this.categoryList.replaceChildren(...rows);
        this.#renderCategoryStatus(selectedValues.length);
        this.#synchronizeCategoryInputs();
    }

    /**
     * Replace the category draft atomically through the existing apply queue.
     * Pending discovery cannot overwrite the imported table. A finished count
     * for the same field is still available to the No value control.
     * @param {Readonly<import("./style.js").VectorCategoricalStyle>} table Validated preview.
     * @return {void}
     */
    #replaceCategoryTable(table) {
        this.categoryRequest += 1;
        this.categoryLoading = false;
        this.categoryTable = { field: table.field, rules: table.rules.map(rule => ({ ...rule })) };
        this.categoryColors = new Map(table.rules.map(rule => [categoryValueKey(rule.value), rule.color]));
        this.categoryLimit.value = String(table.rules.length);
        this.#renderCategories();
        this.#recordStyleChange();
    }

    /**
     * Render editable imported labels, colors and opacity in retained order.
     * Values retain their type. Show Other separately from the imported values.
     * @return {void}
     */
    #renderCategoryTable() {
        this.categoryColorInputs = [];
        const rows = this.categoryTable.rules.map(rule => {
            const valueLabel = formatCategoryValue(rule.value);
            const key = categoryValueKey(rule.value);
            const container = this.document.createElement("div");
            container.className = "vector-category-table-row";
            container.append(this.#categoryRow(valueLabel, "", this.categoryColors.get(key), color => this.categoryColors.set(key, color)));
            const fields = this.document.createElement("div");
            fields.className = "vector-category-table-fields";
            for (const [property, caption] of [["label", "Legend label"], ["opacity", "Opacity (%)"]]) {
                const label = this.document.createElement("label");
                const text = this.document.createElement("span"); text.textContent = caption;
                const input = this.document.createElement("input");
                input.type = property === "label" ? "text" : "number";
                input.value = String(property === "opacity" ? Number((rule.opacity * 100).toPrecision(15)) : rule[property] ?? valueLabel);
                input.setAttribute("aria-label", `${valueLabel} ${caption.toLowerCase()}`);
                if (property === "label") input.maxLength = 256;
                else { input.min = "0"; input.max = "100"; input.step = "any"; }
                input.addEventListener("input", () => {
                    rule[property] = property === "label" ? input.value : input.value.trim() === "" ? NaN : Number(input.value) / 100;
                    this.#recordStyleChange();
                });
                this.categoryColorInputs.push(input);
                label.append(text, input); fields.append(label);
            }
            container.append(fields);
            return container;
        });
        if (this.otherColor !== null) {
            rows.push(this.#categoryRow("Other", "", this.otherColor, color => { this.otherColor = color; }));
        }
        this.categoryList.replaceChildren(...rows);
        this.categoryStatus.textContent = this.categoryTable.rules.length + " categories. " +
            (this.otherColor === null ? "Other values are hidden." : "Other values use Other.");
        this.#synchronizeCategoryInputs();
    }

    /**
     * Create one compact category color row using text-only presentation.
     *
     * @param {string} label User-visible bounded category label.
     * @param {string} count User-visible exact or lower-bound feature count.
     * @param {string} currentColor Current validated six-digit hex color.
     * @param {(nextColor:string)=>void} onColor Retained-state color updater.
     * @return {HTMLLabelElement} Detached row ready for the category list.
     */
    #categoryRow(label, count, currentColor, onColor) {
        const row = this.document.createElement("label");
        row.className = "vector-category-row";
        const input = this.document.createElement("input");
        input.type = "color";
        input.value = currentColor;
        input.setAttribute("aria-label", `${label} color`);
        input.addEventListener("input", () => {
            onColor(input.value);
            this.#recordStyleChange();
        });
        this.categoryColorInputs.push(input);
        const name = this.document.createElement("span");
        name.className = "vector-category-name";
        name.textContent = label;
        name.title = label;
        const featureCount = this.document.createElement("span");
        featureCount.className = "vector-category-count";
        featureCount.textContent = count;
        row.append(input, name, featureCount);
        return row;
    }

    /**
     * Explain category coverage, including a complete read of an all-null field.
     *
     * @param {number} styledCount Number of explicit value rows being styled.
     * @return {void}
     */
    #renderCategoryStatus(styledCount) {
        const summary = this.categorySummary;
        if (summary === null) return;
        if (summary.complete && summary.nullCount > 0 && summary.nullCount === summary.featureCount) {
            this.categoryStatus.textContent = "This field is empty.";
            return;
        }
        const coverage = summary.complete
            ? `${summary.observedDistinctCount} distinct values across ` +
                `${summary.featureCount} features.`
            : `Observed ${summary.observedDistinctCount} values in the first ` +
                `${summary.scannedFeatureCount} of ${summary.featureCount} features.`;
        const unsupported = summary.unsupportedValueCount > 0
            ? ` ${summary.unsupportedValueCount} long or unsupported values ${this.otherColor === null ? "are hidden" : "use Other"}.`
            : "";
        const hidden = this.otherColor === null;
        let remaining = "";
        if (!summary.complete || summary.observedDistinctCount > styledCount) {
            remaining = hidden ? " Other values are hidden." : " Remaining values use Other.";
        } else if (summary.nullCount && this.#missingColorFor(summary.field) === null) {
            remaining = summary.nullCount === 1
                ? ` 1 feature with no value ${hidden ? "is hidden" : "uses Other"}.`
                : ` ${summary.nullCount} features with no value ${hidden ? "are hidden" : "use Other"}.`;
        }
        this.categoryStatus.textContent = `${coverage} Styling ${styledCount}.` + remaining + unsupported;
    }

    /**
     * Render current numeric ranges and palette swatches, or explain why none are available.
     *
     * @return {void}
     */
    #renderGraduated() {
        const summary = this.graduatedSummary;
        if (summary === null || !this.#graduatedSummaryMatchesControls()) {
            this.graduatedBoundaryInputs = [];
            this.graduatedRangePrefixes = [];
            this.graduatedCountOutputs = [];
            this.graduatedList.replaceChildren();
            this.#synchronizeGraduatedInputs();
            return;
        }
        let rules;
        try {
            rules = this.#graduatedRules();
        } catch {
            rules = this.graduatedBreakValues.map((value, index) => ({
                minimum: index === 0 ? null : this.graduatedBreakValues[index - 1],
                maximum: value,
            }));
            rules.push({
                minimum: this.graduatedBreakValues.at(-1) ?? null,
                maximum: null,
            });
        }
        const colors = this.graduatedColors ?? sequentialPaletteColors(this.graduatedPaletteName, rules.length);
        const suggested = this.#graduatedUsesSuggestedRanges();
        this.graduatedBoundaryInputs = [];
        this.graduatedRangePrefixes = [];
        this.graduatedCountOutputs = [];
        const rows = rules.map((range, index) => this.#graduatedRow(
            range,
            index,
            suggested
                ? (summary.complete
                    ? String(summary.classes[index].count)
                    : `${summary.classes[index].count}+`)
                : "—",
            colors[index],
        ));
        this.graduatedList.replaceChildren(...rows);
        if (this.graduatedColors?.length === 0 && summary.actualClassCount > 0) {
            this.graduatedStatus.textContent = "Numeric values are hidden. Change the classification to show them.";
            this.#synchronizeGraduatedInputs();
            return;
        }
        if (summary.actualClassCount === 0) {
            this.graduatedStatus.textContent = summary.complete
                ? (summary.nullCount === summary.featureCount
                    ? "This field is empty."
                    : "No numeric values were found in this field.")
                : "No numeric values were found in the scanned features.";
            this.#synchronizeGraduatedInputs();
            return;
        }
        const coverage = summary.complete
            ? `${summary.numericValueCount} numeric values across ${summary.featureCount} features.`
            : `Classified ${summary.numericValueCount} numeric values in the first ` +
                `${summary.scannedFeatureCount} of ${summary.featureCount} features.`;
        const collapsed = summary.actualClassCount < summary.requestedClassCount
            ? ` Only ${summary.actualClassCount} different ranges are available.`
            : "";
        const unsupported = summary.unsupportedValueCount > 0
            ? ` ${summary.unsupportedValueCount} non-numeric or non-finite values are not styled.`
            : "";
        const custom = suggested
            ? " Edit an upper bound to use exact custom ranges."
            : " Using custom ranges.";
        const error = this.#graduatedBreakError();
        if (error !== null) {
            for (const input of this.graduatedBoundaryInputs) {
                input.setAttribute("aria-invalid", "true");
            }
        }
        this.graduatedStatus.textContent = error ?? coverage + collapsed + unsupported + custom;
        this.#synchronizeGraduatedInputs();
    }

    /**
     * Create one numeric class row with a shared editable upper boundary.
     *
     * @param {{minimum:number|string|null,maximum:number|string|null}} range Range values.
     * @param {number} index Zero-based class index.
     * @param {string} count Exact or lower-bound feature count.
     * @param {string} currentColor Sequential palette color.
     * @return {HTMLDivElement} Detached row ready for the numeric list.
     */
    #graduatedRow(range, index, count, currentColor) {
        const row = this.document.createElement("div");
        row.className = "vector-category-row vector-graduated-row";
        const swatch = this.document.createElement("span");
        swatch.className = "vector-graduated-swatch";
        swatch.style.backgroundColor = currentColor;
        swatch.setAttribute("aria-hidden", "true");
        const name = this.document.createElement(
            range.maximum === null ? "span" : "label"
        );
        name.className = "vector-category-name vector-graduated-range";
        const prefix = this.document.createElement("span");
        prefix.textContent = range.maximum === null
            ? (range.minimum === null ? "All values" : `Values > ${range.minimum}`)
            : (range.minimum === null ? "Values ≤" : `Values > ${range.minimum} and ≤`);
        name.append(prefix);
        this.graduatedRangePrefixes.push(prefix);
        if (range.maximum !== null) {
            const boundary = this.document.createElement("input");
            boundary.type = "number";
            boundary.step = "any";
            boundary.value = String(this.graduatedBreakValues[index]);
            boundary.setAttribute(
                "aria-label",
                `Upper bound for numeric class ${index + 1}`,
            );
            boundary.setAttribute("aria-describedby", "vector-graduated-status");
            boundary.addEventListener("input", () => {
                this.graduatedBreakValues[index] = boundary.value;
                const error = this.#graduatedBreakError();
                for (const input of this.graduatedBoundaryInputs) {
                    if (error === null) input.removeAttribute("aria-invalid");
                    else input.setAttribute("aria-invalid", "true");
                }
                this.#refreshGraduatedRows();
                this.#renderGraduatedStatus();
                this.#synchronizeGraduatedInputs();
                this.#recordStyleChange();
            });
            name.append(boundary);
            this.graduatedBoundaryInputs.push(boundary);
        } else {
            name.title = range.minimum === null
                ? "All values" : `Values > ${range.minimum}`;
        }
        const featureCount = this.document.createElement("span");
        featureCount.className = "vector-category-count";
        featureCount.textContent = count;
        this.graduatedCountOutputs.push(featureCount);
        row.append(swatch, name, featureCount);
        return row;
    }

    /**
     * Keep adjacent labels and generated-count visibility current while typing.
     *
     * @return {void}
     */
    #refreshGraduatedRows() {
        for (const [index, prefix] of this.graduatedRangePrefixes.entries()) {
            if (this.graduatedBreakValues.length === 0) {
                prefix.textContent = "All values";
            } else if (index === 0) {
                prefix.textContent = "Values ≤";
            } else if (index < this.graduatedRangePrefixes.length - 1) {
                prefix.textContent =
                    `Values > ${this.graduatedBreakValues[index - 1]} and ≤`;
            } else {
                prefix.textContent = `Values > ${this.graduatedBreakValues.at(-1)}`;
            }
        }
        const suggested = this.#graduatedUsesSuggestedRanges();
        for (const [index, output] of this.graduatedCountOutputs.entries()) {
            const numericClass = this.graduatedSummary?.classes[index];
            output.textContent = suggested && numericClass !== undefined
                ? (this.graduatedSummary.complete
                    ? String(numericClass.count) : `${numericClass.count}+`)
                : "—";
        }
    }

    /**
     * Refresh numeric coverage guidance after an in-place boundary edit.
     *
     * @return {void}
     */
    #renderGraduatedStatus() {
        const summary = this.graduatedSummary;
        if (summary === null) return;
        const error = this.#graduatedBreakError();
        if (error !== null) {
            this.graduatedStatus.textContent = error;
            return;
        }
        const coverage = summary.complete
            ? `${summary.numericValueCount} numeric values across ${summary.featureCount} features.`
            : `Classified ${summary.numericValueCount} numeric values in the first ` +
                `${summary.scannedFeatureCount} of ${summary.featureCount} features.`;
        const custom = this.#graduatedUsesSuggestedRanges()
            ? " Edit an upper bound to use exact custom ranges."
            : " Using custom ranges.";
        this.graduatedStatus.textContent = coverage + custom;
    }

    /**
     * Build complete label state from enabled form fields.
     *
     * @return {Object} Validated-input label field, typography, placement, and
     * minimum zoom for the complete style request.
     * @throws {TypeError} If the selected field is no longer in Catalog data.
     */
    #labelState() {
        if (!this.labelFields.some(({ name }) => name === this.labelField.value)) {
            throw new TypeError("Choose a field from this layer.");
        }
        return {
            field: this.labelField.value,
            fontFamily: this.labelFontFamily.value,
            fontSize: this.labelFontSize.valueAsNumber,
            fontWeight: this.labelFontWeight.value,
            fontColor: this.labelFontColor.value,
            haloColor: this.labelHaloColor.value,
            haloWidth: this.labelHaloWidth.valueAsNumber,
            placement: this.labelPlacement.value,
            minimumZoom: this.labelMinimumZoom.valueAsNumber,
        };
    }

    /**
     * Replace label-field options with current Catalog metadata.
     *
     * @return {void}
     */
    #renderLabelFields() {
        const options = this.labelFields.map(({ name, type }) => {
            const option = this.document.createElement("option");
            option.value = name;
            option.textContent = `${name} (${type})`;
            return option;
        });
        this.labelField.replaceChildren(...options);
    }

    /**
     * Replace placement options for the current geometry class.
     *
     * @param {string} geometryKind Point, line, or polygon geometry class.
     * @return {void}
     */
    #renderPlacementOptions(geometryKind) {
        const placements = geometryKind === "line"
            ? [
                ["follow-line", "Follow line"],
                ["center", "Centered"],
                ["above", "Above line"],
                ["below", "Below line"],
            ]
            : [
                ["center", "Centered"],
                ["above", geometryKind === "point" ? "Above point" : "Above center"],
                ["below", geometryKind === "point" ? "Below point" : "Below center"],
            ];
        this.labelPlacement.replaceChildren(...placements.map(([value, text]) => {
            const option = this.document.createElement("option");
            option.value = value;
            option.textContent = text;
            return option;
        }));
    }

    /**
     * Reveal retained label settings only when labels are available and enabled.
     *
     * @return {void}
     */
    #synchronizeLabelInputs() {
        const unavailable = this.labelFields.length === 0;
        this.labelEnabled.disabled = unavailable;
        const fieldsDisabled = unavailable || !this.labelEnabled.checked;
        this.labelFieldsRoot.hidden = fieldsDisabled;
        for (const input of this.labelInputs) input.disabled = fieldsDisabled;
    }

    /**
     * Explain unavailable fields or enabled label behavior, hiding off-state guidance.
     *
     * @return {void}
     */
    #renderLabelNote() {
        if (this.labelFields.length === 0) {
            this.labelNote.textContent = "This layer has no fields available for labels.";
        } else if (!this.labelEnabled.checked) {
            this.labelNote.textContent = "";
        } else {
            this.labelNote.textContent = LONG_LABEL_NOTE;
        }
        this.labelNote.hidden = this.labelNote.textContent === "";
    }
}

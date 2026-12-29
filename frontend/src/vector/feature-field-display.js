/** Download, preview and apply a vector view's field formatting CSV. */

import { makeFieldFormatTemplate, MAX_FIELD_FORMAT_CSV_BYTES, parseFieldFormatCsv } from "./field-format-csv.js";

/** @typedef {import("../feature-field-formats.js").FeatureFieldFormats} FeatureFieldFormats */
/** @typedef {import("../feature-field-formats.js").FeatureFieldFormat} FeatureFieldFormat */

/**
 * Editable display settings for one retained vector layer view.
 * @typedef {Object} FeatureFieldDisplay
 * @property {string} label Layer name shown in the editor.
 * @property {readonly string[]} fields Exact non-geometry field names.
 * @property {readonly string[]} numericFields Field names that accept numeric formatting.
 * @property {FeatureFieldFormats} formats Current field display settings.
 * @property {(formats:FeatureFieldFormats)=>boolean} apply Store the settings if this view is still current.
 */

/** @typedef {FeatureFieldDisplay & {sourceId:string,properties:Object<string,unknown>|null}} FieldDisplaySelection */

/**
 * Describe numeric settings when the preview has no sample or the sample obscures a change.
 * @param {FeatureFieldFormat|undefined} settings Current or proposed field settings.
 * @return {string} Number format, precision and unit, or the default display.
 */
function describeNumberFormat(settings) {
    if (!settings?.format) return "Default";
    const parts = [settings.format === "currency" ? `Currency (${settings.currency})` : "Number"];
    if (settings.decimals !== undefined) {
        parts.push(`${settings.decimals} decimal place${settings.decimals === 1 ? "" : "s"}`);
    }
    if (settings.unit) parts.push(settings.unit);
    return parts.join(", ");
}

/** Edit one vector view's field names and units with an optional feature for the value preview. */
export class VectorFeatureFieldDisplay {
    /**
     * Bind the shared layer editor's download, preview and apply controls.
     * @param {Document} documentContext Document containing the Feature inspector.
     * @param {(value:unknown,format?:import("../feature-field-formats.js").FeatureFieldFormat)=>string} formatValue
     * Inspector value formatter used for the preview.
     * @param {()=>void} refreshAttributes Redisplay the feature using the layer's latest fields and formats.
     */
    constructor(documentContext, formatValue, refreshAttributes) {
        this.document = documentContext;
        this.formatValue = formatValue;
        this.refreshAttributes = refreshAttributes;
        this.root = documentContext.querySelector("#vector-field-editor");
        this.layerName = documentContext.querySelector("#vector-field-editor-layer");
        this.currentHeading = documentContext.querySelector("#vector-format-current-heading");
        this.proposedHeading = documentContext.querySelector("#vector-format-proposed-heading");
        this.download = documentContext.querySelector("#download-vector-field-template");
        this.file = documentContext.querySelector("#import-vector-field-formats");
        this.status = documentContext.querySelector("#vector-field-format-status");
        this.preview = documentContext.querySelector("#vector-field-format-preview");
        this.rows = documentContext.querySelector("#vector-field-format-rows");
        this.unchanged = documentContext.querySelector("#vector-field-format-unchanged");
        this.allLabel = documentContext.querySelector("#vector-field-format-all-label");
        this.showAll = documentContext.querySelector("#vector-field-format-all");
        this.actions = documentContext.querySelector("#vector-field-format-actions");
        this.apply = documentContext.querySelector("#apply-vector-field-formats");
        this.cancel = documentContext.querySelector("#cancel-vector-field-formats");
        this.selection = null;
        this.previewFormats = null;
        this.generation = 0;
        /** Download the template for the current layer view. @return {void} */
        this.onDownload = () => this.#downloadTemplate();
        /** Read and preview the selected CSV file. @return {void} */
        this.onFile = () => { void this.#previewImport(); };
        /** Reveal or hide the unchanged fields below the proposed edits. @return {void} */
        this.onShowAll = () => { this.unchanged.hidden = !this.showAll.checked; };
        /** Apply the displayed preview and refresh the inspector. @return {void} */
        this.onApply = () => this.#applyPreview();
        /** Discard the preview and return focus to the file input. @return {void} */
        this.onCancel = () => { this.#resetImport(); this.file.focus(); };
        /** Invalidate pending file reads when the dialog is dismissed. @return {void} */
        this.onClose = () => {
            if (this.root.open) return;
            this.selection = null;
            this.#resetImport();
        };
        this.root.addEventListener("close", this.onClose);
        this.download.addEventListener("click", this.onDownload);
        this.file.addEventListener("change", this.onFile);
        this.showAll.addEventListener("change", this.onShowAll);
        this.apply.addEventListener("click", this.onApply);
        this.cancel.addEventListener("click", this.onCancel);
    }

    /**
     * Open this layer's editor. A feature supplies actual values for the preview when available.
     * @param {FieldDisplaySelection} selection Layer fields, settings and optional feature attributes.
     * @return {void}
     */
    open(selection) {
        this.#resetImport();
        this.selection = selection;
        this.layerName.textContent = selection.label;
        this.currentHeading.textContent = selection.properties ? "Current value" : "Current format";
        this.proposedHeading.textContent = selection.properties ? "Proposed value" : "Proposed format";
        if (!this.root.open) this.root.showModal();
    }

    /**
     * Follow layer renames and dismiss a preview whose source fields have changed.
     * @param {(key:string)=>FeatureFieldDisplay|null} getLayer Read the current retained view by key.
     * @return {void}
     */
    refreshLayer(getLayer) {
        if (!this.selection) return;
        const {sourceId, fields, numericFields} = this.selection;
        const layer = getLayer(sourceId);
        if (!layer || layer.fields.length !== fields.length || layer.fields.some((name, i) => name !== fields[i]) ||
            layer.numericFields.length !== numericFields.length || layer.numericFields.some((name, i) => name !== numericFields[i])) {
            this.close();
            return;
        }
        this.layerName.textContent = layer.label;
    }

    /** Close the editor and immediately invalidate pending previews. @return {void} */
    close() {
        if (this.root.open) this.root.close();
        this.selection = null;
        this.#resetImport();
    }

    /** Download the current layer's prefilled spreadsheet template. @return {void} */
    #downloadTemplate() {
        if (!this.selection) return;
        const csv = makeFieldFormatTemplate(this.selection.fields, this.selection.formats);
        const url = URL.createObjectURL(new Blob([csv], {type: "text/csv;charset=utf-8"}));
        const link = this.document.createElement("a");
        link.href = url;
        link.download = "vector-field-display.csv";
        link.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
    }

    /** Clear the pending file, preview and any obsolete read. @return {void} */
    #resetImport() {
        this.generation += 1;
        this.previewFormats = null;
        this.file.value = "";
        this.status.textContent = "";
        this.preview.hidden = true;
        this.rows.replaceChildren();
        this.unchanged.replaceChildren();
        this.unchanged.hidden = true;
        this.allLabel.hidden = true;
        this.showAll.checked = false;
        this.actions.hidden = true;
    }

    /**
     * Show a field name or value with a second line when a reset or format change needs explanation.
     * @param {string} text Source label, formatted value or number format.
     * @param {string} [detail] Additional visible context.
     * @return {HTMLTableCellElement} Plain text comparison cell.
     */
    #previewCell(text, detail) {
        const cell = this.document.createElement("td");
        cell.textContent = text;
        if (detail) {
            const note = this.document.createElement("small");
            note.textContent = detail;
            cell.append(note);
        }
        return cell;
    }

    /**
     * Build a comparison row with the source field, proposed name and number settings or sample values.
     * @param {string} field Original field name.
     * @param {FeatureFieldFormat|undefined} current Applied settings.
     * @param {FeatureFieldFormat|undefined} proposed Settings after replacing this layer's display.
     * @param {boolean} nameChanged Whether the label will change.
     * @param {boolean} formatChanged Whether the numeric settings differ, even for identical sample values.
     * @return {HTMLTableRowElement} Row with a reset marker when the field will return to defaults.
     */
    #previewRow(field, current, proposed, nameChanged, formatChanged) {
        const {properties} = this.selection;
        const value = properties && Object.hasOwn(properties, field) ? properties[field] : undefined;
        const before = properties ? this.formatValue(value, current) : describeNumberFormat(current);
        const after = properties ? this.formatValue(value, proposed) : describeNumberFormat(proposed);
        const row = this.document.createElement("tr");
        const heading = this.document.createElement("th");
        heading.setAttribute("scope", "row");
        heading.textContent = field;
        const showFormat = properties && formatChanged && before === after;
        const nameCell = this.#previewCell(proposed?.displayName ?? field, current && !proposed ? "Returns to defaults" : undefined);
        const valueCell = this.#previewCell(after, showFormat ? describeNumberFormat(proposed) : undefined);
        if (nameChanged) nameCell.classList.add("is-changed");
        if (formatChanged) valueCell.classList.add("is-changed");
        row.append(heading, this.#previewCell(current?.displayName ?? field), nameCell,
            this.#previewCell(before, showFormat ? describeNumberFormat(current) : undefined), valueCell);
        return row;
    }

    /**
     * Validate the CSV and preview field names alongside numeric settings or actual feature values.
     * @return {Promise<void>} Completion after preview, validation error or supersession.
     */
    async #previewImport() {
        const file = this.file.files?.[0];
        this.#resetImport();
        if (!file || !this.selection) return;
        const generation = this.generation;
        const {fields, numericFields, formats} = this.selection;
        this.status.textContent = "Reading field formats…";
        try {
            if (file.size > MAX_FIELD_FORMAT_CSV_BYTES) {
                throw new Error("Choose a CSV file no larger than 512 KiB.");
            }
            const bytes = await file.arrayBuffer();
            if (generation !== this.generation) return;
            let text;
            try { text = new TextDecoder("utf-8", {fatal: true}).decode(bytes); }
            catch { throw new Error("Save the spreadsheet as CSV UTF-8, then try importing it again."); }
            const proposed = parseFieldFormatCsv(text, fields, numericFields);
            const resets = [];
            for (const name of fields) {
                const current = Object.hasOwn(formats, name) ? formats[name] : undefined;
                const replacement = Object.hasOwn(proposed, name) ? proposed[name] : undefined;
                const formatChanged = current?.format !== replacement?.format || current?.unit !== replacement?.unit ||
                    current?.currency !== replacement?.currency || current?.decimals !== replacement?.decimals;
                const nameChanged = current?.displayName !== replacement?.displayName;
                const row = this.#previewRow(name, current, replacement, nameChanged, formatChanged);
                if (current && !replacement) resets.push(row);
                else if (formatChanged || nameChanged) this.rows.append(row);
                else this.unchanged.append(row);
            }
            for (const row of resets) this.rows.append(row);
            const count = this.rows.children.length;
            this.unchanged.hidden = count > 0;
            this.allLabel.hidden = !count || !this.unchanged.children.length;
            this.previewFormats = proposed;
            this.preview.hidden = false;
            this.preview.scrollTop = 0;
            this.actions.hidden = false;
            const affected = `${count} field${count === 1 ? "" : "s"}`;
            if (!count) this.status.textContent = "No field settings will change.";
            else if (count === resets.length) this.status.textContent = `${affected} will return to defaults.`;
            else this.status.textContent = `${affected} will change.` +
                (resets.length ? ` ${resets.length} will return to defaults.` : "");
            if (this.root.open) this.preview.focus();
        } catch (error) {
            if (generation === this.generation) this.status.textContent = error.message;
        }
    }

    /** Commit the displayed formats to the selected layer view. @return {void} */
    #applyPreview() {
        if (this.previewFormats === null) return;
        const applied = this.selection.apply(this.previewFormats);
        if (applied) this.selection.formats = this.previewFormats;
        this.#resetImport();
        if (applied) this.refreshAttributes();
        this.status.textContent = applied ? "Field formats applied." : "The layer changed. Download a new prefilled CSV.";
        this.file.focus();
    }

    /** Release file and button listeners and invalidate any pending read. @return {void} */
    destroy() {
        this.close();
        this.root.removeEventListener("close", this.onClose);
        this.download.removeEventListener("click", this.onDownload);
        this.file.removeEventListener("change", this.onFile);
        this.showAll.removeEventListener("change", this.onShowAll);
        this.apply.removeEventListener("click", this.onApply);
        this.cancel.removeEventListener("click", this.onCancel);
    }
}

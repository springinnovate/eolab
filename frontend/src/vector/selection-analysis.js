/** Choose a vector inspection scope and hand its original features to an analysis. */
import { fsum } from "d3";
import { getVectorLayerStatistics } from "./api.js";
import { isNumericFeatureValue } from "./inspection-observation.js";
import { readPickedFeatureIds } from "./lasso.js";

const METHODS = {click: "Point pick", lasso: "Lasso", filter: "Layer filter"};

/** Summarize only numeric observations, preserving extrema and wide integer arithmetic.
 * @param {Object[]} rows Features from one original layer.
 * @param {string} field Selected numeric field.
 * @return {{count:number,mean:string|number|null,minimum:number|bigint|null,maximum:number|bigint|null}} Numeric results and contributing count.
 */
export function summarizeSelectedField(rows, field) {
    const values = rows.map(row => row.properties[field]).filter(isNumericFeatureValue);
    if (!values.length) return {count: 0, mean: null, minimum: null, maximum: null};
    let minimum = values[0], maximum = values[0], mean;
    for (const value of values) {
        if (value < minimum) minimum = value;
        if (value > maximum) maximum = value;
    }
    if (values.some(value => typeof value === "bigint") && values.every(value => typeof value === "bigint" || Number.isInteger(value))) {
        const sum = values.reduce((total, value) => total + BigInt(value), 0n), count = BigInt(values.length);
        mean = sum % count === 0n ? String(sum / count) : String(sum) + "/" + String(count);
    } else {
        const total = fsum(values, Number);
        mean = Number.isFinite(total) ? total / values.length : fsum(values, value => Number(value) / values.length);
    }
    return {count: values.length, mean, minimum, maximum};
}

/** Present feature-set statistics and emit explicit requests with captured original membership. */
export class FeatureSelectionAnalysis {
    /** Bind the fields and task actions inside the feature inspector.
     * @param {Object} options View dependencies supplied by map composition.
     * @param {Document} options.documentContext Document containing the controls.
     * @param {()=>Object} options.getAvailability Effective published-map capabilities.
     * @param {(source:Object,signal:AbortSignal)=>Promise<void>} options.selectFiltered Inspect the complete active filter.
     * @param {(source:Object,action:string)=>Promise<void>|void} options.openAnalysis Open a histogram, compatible library or per-polygon recipe.
     */
    constructor({documentContext, getAvailability, selectFiltered, openAnalysis}) {
        Object.assign(this, {document: documentContext, getAvailability, selectFiltered, openAnalysis});
        const get = id => documentContext.getElementById(id);
        this.layer = get("feature-analysis-layer");
        this.scope = get("feature-statistic-scope");
        this.field = get("feature-statistic-field");
        this.sourceLabel = get("feature-selection-source");
        this.result = get("feature-statistic-result");
        this.status = get("feature-selection-feedback");
        this.filterButton = get("select-filtered-features");
        this.calculate = get("calculate-feature-statistics");
        this.actions = new Map([["histogram", get("feature-selection-histogram")], ["means", get("feature-polygon-means")], ["tools", get("feature-selection-tools")]]);
        this.targets = null;
        this.sample = null;
        this.read = null;
        this.filterRead = null;
        this.listeners = new AbortController();
        const on = (node, type, action) => node.addEventListener(type, action, {signal: this.listeners.signal});
        on(this.layer, "change", () => { this.filterRead?.abort(); this.refresh(); });
        on(this.scope, "change", () => this.refresh());
        on(this.field, "change", () => this.refresh());
        on(this.filterButton, "click", async () => {
            if (this.filterButton.disabled || this.filterButton.hidden) return;
            this.filterRead?.abort();
            const read = this.filterRead = new AbortController();
            try { await this.selectFiltered(this.target, read.signal); }
            catch (error) { if (!read.signal.aborted && error.name !== "AbortError") this.feedback(error.message); }
        });
        on(this.calculate, "click", () => this.summarize());
        for (const [action, button] of this.actions) on(button, "click", () => this.open(action));
    }

    /** Look up the layer currently named by the inspector's selector. @return {Object|undefined} Authorized source metadata. */
    get target() { return this.targets?.find(target => target.key === this.layer.value); }

    /** Return this layer's original inspected observations. @return {Object[]} Matching scalar rows. */
    get rows() { return this.sample?.observations.filter(row => row.sourceId === this.layer.value) ?? []; }

    /** Update a select while retaining its choice when the field or source is still offered.
     * @param {HTMLSelectElement} select Owning control.
     * @param {Array<[string,string]>} choices Values and names.
     * @return {void}
     */
    options(select, choices) {
        const previous = select.value;
        select.replaceChildren(...choices.map(([value, text]) => {
            const option = this.document.createElement("option");
            option.value = value; option.textContent = text; return option;
        }));
        if (choices.some(([value]) => value === previous)) select.value = previous;
    }

    /** Update original layer choices after a map or availability change.
     * @param {Object[]} targets Retained catalog, uploaded and result views with field metadata.
     * @return {void}
     */
    setTargets(targets) {
        if (JSON.stringify(this.targets) === JSON.stringify(targets)) return;
        this.filterRead?.abort();
        this.targets = targets;
        this.options(this.layer, targets.map(source => [source.key, source.label]));
        this.refresh();
    }

    /** Follow completed selections and history restores while preserving layer-specific counts.
     * @param {Object} sample Scalar observations, acquisition method and optional original-source selection.
     * @return {void}
     */
    setSample(sample) {
        this.sample = sample;
        if (sample.observations.length && !this.rows.length) this.layer.value = sample.observations[0].sourceId;
        this.refresh();
    }

    /** Show usable actions for the chosen geometry, source and visitor settings. @return {void} */
    refresh() {
        this.read?.abort();
        const source = this.target, rows = this.rows, access = this.getAvailability();
        if (!access.lasso) this.filterRead?.abort();
        const ready = this.sample?.state === "ready" && rows.length > 0;
        const ways = [access.featurePicking && "Inspect point", access.lasso && "Lasso features", access.lasso && "the layer filter"].filter(Boolean);
        this.feedback("");
        this.result.textContent = "";
        this.sourceLabel.textContent = source && ready ? this.selectionLabel(source, rows.length) :
            source ? (ways.length ? "Select features with " + ways.join(" or ") + "." : "Choose a field to see whole-layer statistics.") :
                "Add a vector layer to inspect its features.";
        this.filterButton.hidden = !access.lasso;
        if (!ways.length) this.scope.value = "layer";
        this.filterButton.disabled = !source;
        const selectedFields = source?.numericFields?.map(field => field.name) ?? [];
        const fieldNames = this.scope.value === "layer" ? selectedFields :
            [...new Set([...selectedFields, ...rows.flatMap(row => Object.keys(row.properties).filter(key => isNumericFeatureValue(row.properties[key])))])];
        this.options(this.field, fieldNames.map(name => [name, name]));
        this.calculate.disabled = !source || !this.field.value || (this.scope.value !== "layer" && !ready);
        for (const [action, button] of this.actions) {
            const available = action === "histogram" ? source?.geometryKind === "polygon" && access.histogramBox :
                Boolean(access.runModels && (access.allowedModelIds === null || access.allowedModelIds?.length) &&
                    (action !== "means" || source?.geometryKind === "polygon" && (access.allowedModelIds === null || access.allowedModelIds.includes("polygon-raster-statistics"))));
            button.hidden = !ready || !available;
        }
    }

    /** Describe the features entering a result or a new setup.
     * @param {Object} source Original view.
     * @param {number} count Number of selected features on that view.
     * @return {string} Layer name, selection method and feature count.
     */
    selectionLabel(source, count) {
        return [source.label, METHODS[this.sample.method] ?? "Selection", count.toLocaleString() + (count === 1 ? " feature" : " features")].join(" · ");
    }

    /** Show feedback for this feature analysis. @param {string} message Action status. @return {void} */
    feedback(message) { this.status.textContent = message; this.status.hidden = !message; }

    /** Display statistics from the selected rows or the original whole-layer statistics reader.
     * @return {Promise<void>} Completes after the named field's result is displayed or superseded.
     */
    async summarize() {
        if (this.calculate.disabled) return;
        this.read?.abort();
        const read = this.read = new AbortController();
        const source = this.target, field = this.field.value, whole = this.scope.value === "layer", rows = this.rows;
        this.result.textContent = "Calculating…";
        try {
            const summary = whole ? (await getVectorLayerStatistics(source.selection, [field], read.signal))[0] : summarizeSelectedField(rows, field);
            if (read.signal.aborted) return;
            const scope = whole ? source.label + " · Whole layer" : this.selectionLabel(source, rows.length);
            const values = summary.count + (summary.count === 1 ? " numeric value" : " numeric values");
            this.result.textContent = scope + " · " + field + " · " + values + (summary.count ?
                " · Mean " + summary.mean + " · Min " + summary.minimum + " · Max " + summary.maximum : "");
        } catch (error) { if (!read.signal.aborted) this.result.textContent = error.message; }
    }

    /** Bind the source and membership visible at activation before handing them to another task.
     * @param {"histogram"|"means"|"tools"} action Desired analysis.
     * @return {Promise<void>} Completes when the captured input is opened, superseded or rejected.
     */
    async open(action) {
        if (this.actions.get(action).hidden) return;
        this.read?.abort();
        const read = this.read = new AbortController();
        const source = this.target, rows = this.rows, label = this.selectionLabel(source, rows.length);
        try {
            let selection = this.sample.selection;
            if (this.sample.method === "click") {
                this.feedback("Identifying picked features in the original layer…");
                const ids = await readPickedFeatureIds(source.selection, rows.map(row => row.featureId), read.signal);
                selection = {...source.selection, filter: {...source.selection.filter, featureIds: ids}};
            }
            if (read.signal.aborted || !selection) return;
            this.feedback("");
            await this.openAnalysis({...structuredClone(source), label, selection, allSelection: selection, featureCounts: {matched: rows.length, total: rows.length}}, action);
        } catch (error) { if (!read.signal.aborted) this.feedback(error.message); }
    }

    /** Cancel original reads and dispose all bound UI commands. @return {void} */
    destroy() { this.read?.abort(); this.filterRead?.abort(); this.listeners.abort(); }
}

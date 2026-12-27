/** Choose a vector inspection scope and hand its original features to an analysis. */
import { lassoCount } from "../lasso-labels.js";
import { summarizeSelectedField } from "./field-statistics.js";
import { getVectorLayerStatistics } from "./api.js";
import { vectorFilterSummary } from "./filter.js";
import { isNumericFeatureValue } from "./inspection-observation.js";
import { readPickedSelection } from "./lasso.js";

const METHODS = {click: "Map click", lasso: "Lasso", filter: "Layer filter"};

/** @typedef {{key:string,label:string,identity:string,selection:Object,filterSummary:string,counts:{matched:number,total:number}|null}} PolygonLayerChoice One retained polygon view with its applied predicate, independent of point picks and lassos. */

/** @typedef {{key:string,label:string,count:number,identity?:string,scope:'selection'|'layer',read:(signal:AbortSignal)=>Promise<Object>}} SelectedPolygonLayer Polygon membership keyed by layer and scope. A layer must be chosen explicitly after a selection clears. */

/** Return the original source and predicate for the selected rows in one layer.
 * @param {Object} source Map layer with its applied source filter.
 * @param {import("./inspection-observation.js").VectorInspectionSample} sample Completed selection that supplied the rows.
 * @param {ReadonlyArray<import("./inspection-observation.js").VectorInspectionObservation>} rows Selected rows from this layer.
 * @param {AbortSignal} signal Cancels original-ID lookup for a point pick.
 * @return {Promise<Object>} Path-free source descriptor restricted to the selected features.
 * @throws {Error} If the original IDs of picked features cannot be identified.
 */
async function readSelectedMembership(source, sample, rows, signal) {
    if (sample.method !== "click") return sample.selection;
    return readPickedSelection(source.selection, rows.map(row => row.featureId), signal);
}

/** Present selected-feature actions separately from the original whole-layer statistics. */
export class FeatureSelectionAnalysis {
    /** Bind the two scopes and their explicit handoffs to the map composition.
     * @param {Object} options View and source dependencies.
     * @param {Document} options.documentContext Document containing the task pages.
     * @param {()=>Object} options.getAvailability Published-map capabilities.
     * @param {(source:Object,signal:AbortSignal)=>Promise<void>} options.selectFiltered Acquire all original features matching the applied filter.
     * @param {(sourceId:string,position:{lng:number,lat:number})=>void} options.selectPointLayer Open one layer from a mixed point result.
     * @param {(source:Object,action:string)=>Promise<void>|void} options.openAnalysis Open a data tool with captured membership.
     * @param {(choices:SelectedPolygonLayer[],layers:PolygonLayerChoice[])=>void} options.onPolygonChoices Publish selected membership and independently selectable map layers.
     * @param {(key:string)=>void} options.openPolygonHistogram Open the histogram for the chosen feature layer.
     */
    constructor({documentContext, getAvailability, selectFiltered, selectPointLayer, openAnalysis, onPolygonChoices, openPolygonHistogram}) {
        Object.assign(this, {document: documentContext, getAvailability, selectFiltered, selectPointLayer, openAnalysis, onPolygonChoices, openPolygonHistogram});
        const get = id => documentContext.getElementById(id);
        this.selectedLayer = get("feature-analysis-layer");
        this.layerChoice = get("feature-analysis-layer-choice");
        this.field = get("feature-statistic-field");
        this.result = get("feature-statistic-result");
        this.summaryScope = get("feature-summary-source");
        this.heading = get("selected-feature-heading");
        this.sourceLabel = get("feature-selection-source");
        this.detailsLabel = get("inspected-selection-source");
        this.selectionPages = [get("vector-feature-inspector"), get("vector-feature-details-page")];
        this.inspectHelp = get("inspect-feature-help");
        this.homeButton = get("open-features");
        this.homeContext = get("selected-feature-context");
        this.returnButton = get("show-lasso-selection");
        this.drawButton = get("draw-another-lasso");
        this.clearLasso = get("clear-lasso-results");
        this.attributes = get("feature-attribute-actions");
        this.compare = get("open-vector-time-series");
        this.summarizeButton = get("open-selected-field-summary");
        this.areaActions = get("feature-area-actions");
        this.areaTitle = get("feature-area-title");
        this.status = get("feature-selection-feedback");
        this.actions = new Map([["histogram", get("feature-selection-histogram")], ["means", get("feature-polygon-means")], ["tools", get("feature-selection-tools")]]);
        this.layer = get("vector-statistics-layer");
        this.layerField = get("vector-statistics-field");
        this.layerScope = get("vector-statistics-scope");
        this.layerResult = get("vector-statistics-result");
        this.filterGroup = get("vector-filter-analysis");
        this.filterDescription = get("vector-filter-description");
        this.filterButton = get("select-filtered-features");
        this.filterStatus = get("vector-filter-analysis-status");
        /** @type {{key:string, field:string}|null} Last whole-layer input shown, retained across removal and Undo. */
        this.statisticsChoice = null;
        this.targets = [];
        this.sample = null;
        this.activePage = null;
        this.listeners = new AbortController();
        const on = (node, type, action) => node.addEventListener(type, action, {signal: this.listeners.signal});
        on(this.selectedLayer, "change", () => {
            if (this.selectedLayer.value && this.sample?.position) this.selectPointLayer(this.selectedLayer.value, this.sample.position);
        });
        on(this.layer, "change", () => { this.filterRead?.abort(); this.refreshLayer(); });
        on(this.layerField, "change", () => this.readLayerField());
        on(this.field, "change", () => this.summarizeSelection());
        on(this.filterButton, "click", () => this.inspectFilter());
        for (const [action, button] of this.actions) on(button, "click", () => this.open(action));
    }

    /** Original layer containing the selected features. @return {Object|undefined} Single-layer metadata, when chosen. */
    get selectedSource() { return this.targets.find(target => target.key === (this.sample?.sourceId ?? this.selectedLayer.value)); }

    /** Keep valid choices and ask before replacing an unavailable statistics input.
     * @param {HTMLSelectElement} select Owning control.
     * @param {Array<[string,string]>} choices Values and labels.
     * @param {string} [retained] Last displayed statistics input to restore on Undo.
     * @param {string} [prompt] Disabled placeholder when the retained input is unavailable.
     * @return {void}
     */
    options(select, choices, retained, prompt) {
        const preferred = retained || select.value;
        const available = choices.some(([value]) => value === preferred);
        const needsChoice = Boolean(retained) && !available && choices.length > 0;
        const entries = needsChoice ? [["", prompt], ...choices] : choices;
        select.replaceChildren(...entries.map(([value, label]) => {
            const option = this.document.createElement("option");
            option.value = value; option.textContent = label; return option;
        }));
        if (needsChoice) select.firstElementChild.disabled = true;
        select.value = available ? preferred : entries[0]?.[0] ?? "";
        select.disabled = !choices.length;
    }

    /** Keep whole-layer statistics on the chosen copy until it returns or the user replaces it.
     * @param {Object[]} targets Vector source descriptions with applied predicates and any committed drawing membership.
     * @return {void}
     */
    setTargets(targets) {
        if (JSON.stringify(this.targets) === JSON.stringify(targets)) return;
        this.filterRead?.abort();
        this.targets = targets;
        this.options(this.layer, targets.map(source => [source.key, source.label]),
            this.statisticsChoice?.key, "Choose a vector layer…");
        this.refresh();
    }

    /** Publish a completed, partial or restored selection without changing the whole-layer statistics.
     * @param {import("./inspection-observation.js").VectorInspectionSample} sample Latest immutable selection.
     * @return {void}
     */
    setSample(sample) {
        this.sample = sample;
        this.refreshSelection();
    }

    /** Read statistics when their task opens and release a superseded whole-layer read on departure.
     * @param {string|null} page Visible workspace task, or null for a hidden workspace.
     * @return {void}
     */
    setActivePage(page) {
        if (page === this.activePage) return;
        if (this.activePage === "feature") this.actionRead?.abort();
        this.activePage = page;
        if (page === "vector-statistics") this.refreshLayer();
        else this.layerRead?.abort();
        if (page === "feature-summary") this.summarizeSelection();
    }

    /** Update controls and in-flight requests when published access or source metadata changes. @return {void} */
    refresh() {
        if (!this.getAvailability().lasso) this.filterRead?.abort();
        this.refreshSelection();
        this.refreshLayer();
    }

    /** Present only the actions supported by this selection, its geometry, and visitor settings. @return {void} */
    refreshSelection() {
        this.actionRead?.abort();
        this.status.textContent = ""; this.status.hidden = true;
        const sample = this.sample, rows = sample?.observations ?? [], access = this.getAvailability();
        const byLayer = new Map(rows.map(row => [row.sourceId, row.layerLabel]));
        // A mixed point pick retains its original labels, but map copies can move or be renamed.
        for (const {key, label} of this.targets) if (byLayer.has(key)) byLayer.set(key, label);
        const ready = sample?.state === "ready" && rows.length > 0 &&
            (sample.method === "click" ? access.featurePicking : access.lasso);
        this.layerChoice.hidden = !ready || byLayer.size < 2;
        this.options(this.selectedLayer, byLayer.size > 1 ? [["", "All selected layers"], ...byLayer] : [...byLayer]);
        this.selectedLayer.value = sample?.sourceId ?? (byLayer.size === 1 ? byLayer.keys().next().value : "");
        const source = this.selectedSource;
        const label = source ? this.selectionLabel(source.label, rows.length) :
            byLayer.size > 1 ? this.selectionLabel(byLayer.size + " layers", rows.length) : "";
        this.heading.textContent = sample?.state === "empty" ? "No features selected" : "Analyze selected features";
        const lasso = ready && sample.method === "lasso" && source;
        this.detailsLabel.hidden = !lasso;
        for (const page of this.selectionPages) {
            page.classList.toggle("is-lasso-selection", !!lasso);
            page.dataset.lasso = lasso ? source.geometryKind : "";
        }
        this.inspectHelp.textContent = lasso ? "Highlight one feature on the map and read its attributes." :
            "Find a feature on the map, read its attributes or plot its values.";
        for (const banner of [this.sourceLabel, this.detailsLabel]) {
            if (lasso) {
                const total = this.document.createElement("strong");
                total.textContent = lassoCount(source, rows.length);
                const layer = this.document.createElement("span");
                layer.textContent = source.label;
                banner.replaceChildren(total, layer);
            } else banner.textContent = label || sample?.message || "Inspect a point or draw a lasso to select features.";
        }
        this.summaryScope.textContent = label;
        this.homeButton.hidden = !ready;
        this.returnButton.hidden = this.clearLasso.hidden = !lasso;
        this.homeContext.textContent = ready ? label : "";
        this.drawButton.hidden = !access.lasso;
        this.attributes.hidden = !ready;
        this.compare.hidden = !ready || rows.length < 2;
        const numeric = new Set(source?.numericFields.map(field => field.name));
        if (source && ready) for (const row of rows) for (const [name, value] of Object.entries(row.properties)) {
            if (isNumericFeatureValue(value)) numeric.add(name);
        }
        this.options(this.field, [...numeric].map(name => [name, name]));
        this.summarizeButton.hidden = !ready || !source || !numeric.size;
        if (this.activePage === "feature-summary") this.summarizeSelection();
        const polygons = source?.geometryKind === "polygon";
        const canRun = access.runModels && (access.allowedModelIds === null || access.allowedModelIds?.length > 0);
        this.actions.get("histogram").hidden = !ready || !polygons || !access.histogramBox;
        /** @type {SelectedPolygonLayer[]} */
        const choices = [];
        if (ready) {
            for (const target of this.targets) {
                if (target.geometryKind !== "polygon" || !byLayer.has(target.key)) continue;
                const members = byLayer.size === 1 ? rows : rows.filter(row => row.sourceId === target.key);
                choices.push({key: target.key, scope: "selection", label: target.label, count: members.length,
                    identity: JSON.stringify([target.identity ?? target.selection, sample.selection, members.map(row => row.featureId)]),
                    read: signal => readSelectedMembership(target, sample, members, signal)});
            }
        }
        const canChooseLayer = !sample?.method || sample.method === "click" && sample.state === "empty";
        if (canChooseLayer && sample?.state !== "loading" && (access.featurePicking || access.lasso)) {
            for (const target of this.targets) {
                const {selection, featureCounts} = target;
                if (target.geometryKind === "polygon" && featureCounts?.matched) {
                    choices.push({key: "layer:" + target.key, scope: "layer", label: target.label,
                        count: featureCounts.matched, identity: target.identity, read: async () => selection});
                }
            }
        }
        const layers = access.histogramBox && (access.featurePicking || access.lasso)
            ? this.targets.filter(target => target.geometryKind === "polygon").map(target => ({
                key: target.key, label: target.label, selection: target.selection,
                identity: target.identity ?? JSON.stringify(target.selection),
                counts: target.featureCounts ?? target.layerCounts ?? null,
                filterSummary: target.filter.enabled && target.filter.rules.length ? vectorFilterSummary(target.filter) : "",
            })) : [];
        this.onPolygonChoices(choices, layers);
        this.actions.get("means").hidden = !ready || !polygons || rows.length < 2 || !canRun ||
            (access.allowedModelIds !== null && !access.allowedModelIds.includes("polygon-raster-statistics"));
        this.actions.get("tools").hidden = !ready || !source || !canRun;
        this.areaActions.hidden = [...this.actions.values()].every(button => button.hidden);
        this.areaTitle.textContent = polygons ? (rows.length === 1 ? "Use this polygon" : "Use these polygons") : "Use these features";
    }

    /** Name the layer, acquisition method, and number of original features entering an action.
     * @param {string} label Source name or number of layers.
     * @param {number} count Number of original features.
     * @return {string} Human-readable selection scope.
     */
    selectionLabel(label, count) {
        return [label, METHODS[this.sample.method] ?? "Selection", count.toLocaleString() + (count === 1 ? " feature" : " features")].join(" · ");
    }

    /** Restore the original field on Undo and clear results while its layer is unavailable. @return {void} */
    refreshLayer() {
        this.layerRead?.abort();
        const source = this.targets.find(target => target.key === this.layer.value);
        const field = source && source.key === this.statisticsChoice?.key ? this.statisticsChoice.field : undefined;
        this.options(this.layerField, (source?.numericFields ?? []).map(item => [item.name, item.name]),
            field, "Choose a numeric field…");
        if (source) {
            this.layerScope.textContent = "Whole layer · " + source.label +
                (source.filter?.enabled && source.filter.rules.length ? ". Includes features outside the map filter." : "");
        } else {
            this.layerResult.replaceChildren();
            this.layerScope.textContent = this.targets.length ? "The previous layer is unavailable. Choose another vector layer." :
                "Add a vector layer to see its statistics.";
        }
        this.filterGroup.hidden = !source || !this.getAvailability().lasso;
        this.filterButton.disabled = this.filterGroup.hidden;
        this.filterDescription.textContent = source ? vectorFilterSummary(source.filter) : "";
        this.filterStatus.textContent = ""; this.filterStatus.hidden = true;
        if (source && this.activePage === "vector-statistics") void this.readLayerField();
    }

    /** Show numeric values and their contributing count without rounding exact integers.
     * @param {HTMLElement} output Result container.
     * @param {{count:number,mean:string|number|null,minimum:bigint|number|null,maximum:bigint|number|null}} values Computed statistics.
     * @return {void}
     */
    showStatistics(output, values) {
        const count = this.document.createElement("p");
        count.textContent = values.count.toLocaleString() + (values.count === 1 ? " numeric value" : " numeric values");
        output.replaceChildren(count);
        if (!values.count) return;
        const list = this.document.createElement("dl");
        list.className = "task-statistics";
        for (const [label, value] of [["Mean", values.mean], ["Minimum", values.minimum], ["Maximum", values.maximum]]) {
            const name = this.document.createElement("dt"), result = this.document.createElement("dd");
            name.textContent = label; result.textContent = String(value);
            list.append(name, result);
        }
        output.append(list);
    }

    /** Summarize the field for the original selected rows shown on the task. @return {void} */
    summarizeSelection() {
        if (this.summarizeButton.hidden) { this.result.textContent = "Select features with a numeric field."; return; }
        this.showStatistics(this.result, summarizeSelectedField(this.sample.observations, this.field.value));
    }

    /** Remember the displayed layer and field and read statistics without the map filter.
     * @return {Promise<void>} Completes after the result appears or a newer task or field supersedes it.
     */
    async readLayerField() {
        this.layerRead?.abort();
        const source = this.targets.find(target => target.key === this.layer.value), field = this.layerField.value;
        if (!source) return;
        if (field || this.statisticsChoice?.key !== source.key) this.statisticsChoice = {key: source.key, field};
        if (!field) {
            this.layerResult.textContent = this.layerField.disabled ? "This layer has no numeric fields." :
                "The previous field is unavailable. Choose another numeric field.";
            return;
        }
        const read = this.layerRead = new AbortController();
        this.layerResult.textContent = "Reading layer statistics…";
        try {
            const [summary] = await getVectorLayerStatistics(source.selection, [field], read.signal);
            if (!read.signal.aborted) this.showStatistics(this.layerResult, summary);
        } catch (error) { if (!read.signal.aborted) this.layerResult.textContent = error.message; }
    }

    /** Analyze the complete map filter on the named whole-layer task using the original feature reader.
     * @return {Promise<void>} Completes after the matching features open or the request is superseded.
     */
    async inspectFilter() {
        if (this.filterButton.disabled || !this.getAvailability().lasso) return;
        this.filterRead?.abort();
        const read = this.filterRead = new AbortController();
        this.filterStatus.textContent = "Reading matching features…"; this.filterStatus.hidden = false;
        try { await this.selectFiltered(this.targets.find(target => target.key === this.layer.value), read.signal); }
        catch (error) { if (!read.signal.aborted && error.name !== "AbortError") this.filterStatus.textContent = error.message; return; }
        if (!read.signal.aborted) this.filterStatus.hidden = true;
    }

    /** Bind the displayed membership to a new histogram or model setup.
     * @param {"histogram"|"means"|"tools"} action Desired analysis.
     * @return {Promise<void>} Completes when the captured input opens, is superseded or fails.
     */
    async open(action) {
        if (this.actions.get(action).hidden) return;
        if (action === "histogram") { this.openPolygonHistogram(this.selectedSource.key); return; }
        this.actionRead?.abort();
        const read = this.actionRead = new AbortController();
        const source = this.selectedSource, rows = this.sample.observations, label = this.selectionLabel(source.label, rows.length);
        try {
            if (this.sample.method === "click") {
                this.status.textContent = "Finding selected features…"; this.status.hidden = false;
            }
            const selection = await readSelectedMembership(source, this.sample, rows, read.signal);
            if (read.signal.aborted || !selection) return;
            this.status.hidden = true;
            await this.openAnalysis({...structuredClone(source), label, selection, allSelection: selection, featureCounts: {matched: rows.length, total: rows.length}}, action);
        } catch (error) { if (!read.signal.aborted) { this.status.textContent = error.message; this.status.hidden = false; } }
    }

    /** Cancel source reads and release the three task pages' controls. @return {void} */
    destroy() { this.actionRead?.abort(); this.layerRead?.abort(); this.filterRead?.abort(); this.listeners.abort(); }
}

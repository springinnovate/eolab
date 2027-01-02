/** Own Habitat setup choices, coverage policy and request lifetime. */
import { needsSourceLayerForSelection, vectorSelectionsEqual } from "../selected-area.js";
import { habitatRows, regionalVariables, regionalYears, resolveRegionalVariables } from "./habitat-catalog.js";
import { HabitatInputMapPicker } from "./habitat-input-map-picker.js";
import { habitatBandChoices, HabitatStackView } from "./habitat-stack-view.js";
import { describePreparationAreas, HabitatPreparationSelectionView } from "./habitat-preparation-selection-view.js";

/** Names for the resampling methods accepted by Habitat's input preparation.
 * @type {Record<string,string>}
 */
const RESAMPLING_LABELS = {nearest: "Nearest neighbor", bilinear: "Bilinear interpolation", cubic: "Cubic interpolation",
    average: "Average", mode: "Most common value (mode)"};

/** List selected Habitat raster roles and the state holding each resampling method.
 * @param {Object} draft Habitat draft with named stack, reference and mask inputs.
 * @return {Array<{key:string,state:Object}>} Active raster roles in the calculation's input order.
 */
function getRasterResamplingStates(draft) {
    const sources = [];
    const preparationName = Object.keys(draft.model.inputs).find(name => draft.model.inputs[name].type === "raster_preparation");
    const step = draft.model.steps.find(value => value.inputs.preparation?.input === preparationName);
    for (const [argument, binding] of Object.entries(step.inputs)) {
        if (!binding.input) continue;
        const definition = draft.model.inputs[binding.input], state = draft.inputs[binding.input];
        if (definition.type === "habitat_stack" && state.kind !== "earthEngine") {
            for (const [role, prefix] of [["predictors", "predictor"], ["responses", "response"]]) {
                habitatRows(state, role).forEach((row, index) => {
                    if (row.raster) sources.push({key: `${prefix}_${index}`, state: row});
                });
            }
        } else if (definition.type === "habitat_references" && state.areaMode === "raster" && state.maskRaster) {
            sources.push({key: "reference_mask", state});
        } else if (["raster", "optional_raster"].includes(definition.type) && state.raster) {
            sources.push({key: argument, state});
        }
    }
    return sources;
}

/** Identify a setup that uses the administrator's list of Catalog areas.
 * @param {Object} draft Model draft with named inputs.
 * @return {boolean} Whether the selected input mode uses a configured area.
 */
function usesConfiguredArea(draft) {
    const name = Object.keys(draft.model.inputs).find(key => draft.model.inputs[key].type === "habitat_stack");
    return ["catalog", "earthEngine"].includes(draft.inputs[name]?.kind);
}

/** Find the active Earth Engine stack in this model's editable inputs.
 * @param {Object} draft Model draft with named input state.
 * @return {Object|undefined} Habitat stack state, absent when manual rasters are selected.
 */
export function getHabitatEarthEngineInput(draft) {
    const name = Object.keys(draft.model.inputs).find(key => draft.model.inputs[key].type === "habitat_stack");
    const input = draft.inputs[name];
    return input?.kind === "earthEngine" ? input : undefined;
}

/** Capture existing Catalog features after checking this draft's preparation coverage.
 * The server independently checks preparation membership and source access at admission.
 * Manual area state remains separate and is never used for Earth Engine capture.
 * @param {Object} draft Habitat draft with model-owned preparation selections and coverage.
 * @return {{kind:"catalogSelection",selection:Object}} Detached original Catalog selection.
 * @throws {Error} If choices or coverage are pending, unavailable, empty or unselected.
 */
export function captureHabitatPreparationSelection(draft) {
    const state = draft.setupState;
    if (state.loading || !state.loaded) throw new Error(state.error || "Loading analysis areas…");
    if (state.error) throw new Error(state.error);
    const prepared = getHabitatEarthEngineInput(draft);
    if (!state.selections.length) throw new Error(prepared ? "No areas have prepared inputs. Ask an administrator to prepare an area." :
        "No analysis areas are configured. Ask an administrator to add one.");
    const selection = state.selections.find(value => vectorSelectionsEqual(value, state.selectedSelection));
    if (!selection) throw new Error(state.unavailable
        ? "The original area is unavailable. Choose another area."
        : prepared ? "Choose an area with prepared inputs." : "Choose an analysis area.");
    if (!prepared) return {kind: "catalogSelection", selection: structuredClone(selection)};
    if (state.coverageError) throw new Error(state.coverageError);
    if (state.coverageLoading || !state.coverage) throw new Error("Checking prepared inputs…");
    if (state.coverage.missingTiles) throw new Error(`The selected inputs are missing for ${state.coverage.missingTiles} of ${state.coverage.requiredTiles} tiles. Ask an administrator to prepare the missing inputs.`);
    return {kind: "catalogSelection", selection: structuredClone(selection)};
}

/** Capture non-default weights for the selected continuous predictors.
 * @param {Array<[string,string|number|undefined]>} entries Predictor IDs (or manual names) and edited weights.
 * @return {{predictorWeights?:Record<string,number>}} Validated distance multipliers, omitting unit weights.
 * @throws {Error} If a selected predictor has an invalid weight.
 */
function captureDistanceWeights(entries) {
    const weights = [];
    for (const [name, value] of entries) {
        const weight = Number(value ?? 1);
        if (!Number.isFinite(weight) || weight <= 0) throw new Error("Enter a weight greater than zero for each continuous predictor.");
        if (weight !== 1) weights.push([name, weight]);
    }
    return weights.length ? {predictorWeights: Object.fromEntries(weights)} : {};
}

/** Capture selected Earth Engine bands for a year or named Habitat rasters.
 * @param {Object} state Editable mode, year, band selections, server options and manual rows.
 * @param {Object[]} sources Current source choices in this model setup.
 * @param {(raster:Object,sources:Object[])=>Object} captureRaster Ordinary authorized-source value capture.
 * @return {Object} Earth Engine year and band IDs, or named predictors/responses with ordinary raster references.
 * @throws {Error} If choices have not loaded, or the year, band selections, roles, names or raster selections are invalid.
 */
export function captureHabitatStack(state, sources, captureRaster) {
    if (state.kind === "earthEngine") {
        if (!state.configuration) throw new Error("Loading years…");
        if (!Number.isInteger(state.year) || state.year < state.configuration.minimumYear || state.year > state.configuration.maximumYear)
            throw new Error("Choose an assessment year from the available years.");
        const selected = {};
        for (const [role, field, label] of [["predictor", "predictorBands", "predictor"], ["response", "responseBands", "observed response"]]) {
            const choices = state.configuration.bands[role];
            const ids = state[field];
            if (!ids.length) throw new Error(`Select at least one ${label} band.`);
            if (ids.some(id => !choices.some(band => band.id === id))) throw new Error(`A selected ${label} band is unavailable. Review the band choices.`);
            selected[field] = choices.filter(band => ids.includes(band.id)).map(band => band.id);
        }
        return {kind: "earthEngine", year: state.year, ...selected,
            ...captureDistanceWeights(selected.predictorBands.map(id => [id, state.predictorWeights[id]]))};
    }
    const regional = state.kind === "catalog";
    if (regional) {
        if (state.regionalError) throw new Error(state.regionalError);
        if (state.regionalLoading || !state.regionalRows) throw new Error("Loading Catalog rasters…");
        const invalid = state.regionalRows.find(row => row.selected && row.problem);
        if (invalid) throw new Error(`${invalid.label} · ${invalid.problem}`);
    }
    const predictors = habitatRows(state, "predictors"), responses = habitatRows(state, "responses");
    if (!predictors.length || !responses.length) throw new Error("Choose at least one predictor and one observed response.");
    const names = [...predictors, ...responses].map(row => row.name.trim());
    if (names.some(name => !name)) throw new Error("Name each predictor and observed response.");
    if (new Set(names).size !== names.length) throw new Error("Give each predictor and observed response a different name.");
    const categoricalPredictor = state.categoricalPredictor.trim() || null;
    if (categoricalPredictor && !state.predictors.some(row => row.name.trim() === categoricalPredictor)) throw new Error("Choose the categorical predictor.");
    const choices = regional ? state.regionalRows.filter(row => row.selected).map(row => row.raster) : [];
    /** Capture the primary Catalog asset or an ordinary user-selected layer.
     * @param {Object} row Validated row from the corresponding source picker.
     * @return {Object} Named, path-free raster identity with a one-based band.
     * @throws {Error} If the selected source cannot be used for analysis.
     */
    const capture = row => ({name: row.name.trim(), source: captureRaster(row.raster, row.descriptorId ? choices : sources),
        ...(row.band > 1 && {band: row.band})});
    return {...(regional && {assessmentYear: state.regionalYear}),
        ...captureDistanceWeights(predictors.filter(row => row.name.trim() !== categoricalPredictor)
            .map(row => [row.name.trim(), row.weight])),
        predictors: predictors.map(capture), responses: responses.map(capture), categoricalPredictor};
}

/** Load and validate Habitat setup for one draft without accessing its shared controller. */
class HabitatSetupSession {
    /** Bind only the services and UI notifications needed by Habitat setup.
     * @param {Object} draft Editable Habitat inputs and model-owned setup state.
     * @param {import("./model-setup.js").ModelSetupDependencies} dependencies Explicit transport and UI callbacks.
     * @param {Object} dependencies.api Processing transport for Habitat metadata and coverage.
     * @param {(selection:Object,signal:AbortSignal)=>Promise<Object>} dependencies.getCatalogItem Read display metadata for an exact Item.
     * @param {import("./model-setup.js").ModelSetupDependencies["findCatalogRasters"]} [dependencies.findCatalogRasters] Look up published regional sources for a year.
     * @param {import("./model-setup.js").ModelSetupDependencies["addAreaToMap"]} dependencies.addAreaToMap Add the selected Catalog polygons to Map layers and zoom to them.
     * @param {()=>void} dependencies.render Notify the host that draft presentation changed.
     * @param {()=>void} dependencies.closeInputEditor Close an active editor before mode changes.
     */
    constructor(draft, {api, getCatalogItem, findCatalogRasters, addAreaToMap, render, closeInputEditor}) {
        Object.assign(this, {draft, api, getCatalogItem, findCatalogRasters, addAreaToMap, render, closeInputEditor});
        this.disposed = false;
    }

    /** Load model options and preparation choices after the draft has been restored.
     * @return {Promise<void>} Completion after initial choices and coverage settle.
     */
    async start() {
        const name = Object.keys(this.draft.model.inputs).find(key => this.draft.model.inputs[key].type === "habitat_stack");
        const input = this.draft.inputs[name];
        input.supportsRegional = Boolean(this.findCatalogRasters);
        if (input.supportsRegional && !this.draft.setupState.restored)
            Object.assign(input, {kind: "catalog", predictors: [], responses: []});
        const options = input.kind === "catalog" ? this.loadRegional(input) :
            input.kind === "earthEngine" ? this.loadOptions(this.draft, name) : null;
        await Promise.all([options, this.loadSelections(this.draft)]);
    }

    /** Resolve just the selected year's descriptors without consulting the prepared tile cache.
     * @param {Object} input Stack on the current draft. A retry retains the exact previous choices.
     * @return {Promise<void>} Completion after displaying choices or actionable lookup errors.
     */
    async loadRegional(input) {
        this.regionalAbort?.abort();
        const abort = new AbortController();
        this.regionalAbort = abort;
        const year = input.regionalYear;
        input.regionalLoading = true;
        input.regionalError = "";
        this.render();
        try {
            if (!regionalYears.includes(year)) throw new Error("Choose a listed assessment year.");
            const variables = regionalVariables(year);
            const ids = [...new Set(variables.map(row => row.descriptorId))];
            const rasters = await this.findCatalogRasters(ids, abort.signal);
            if (abort.signal.aborted) return;
            input.regionalRows = resolveRegionalVariables(variables, rasters, input.regionalRows);
        } catch (error) {
            if (!abort.signal.aborted) input.regionalError = `Could not load Catalog rasters for ${year}. ${error.message}`;
        } finally {
            if (!abort.signal.aborted) {
                input.regionalLoading = false;
                this.render();
            }
        }
    }

    /** Apply Habitat's mode/year dependencies after the host edits one input.
     * @param {string} name Recipe input whose value changed.
     * @param {Object} change Edited fields from that input's control.
     * @return {void}
     */
    inputChanged(name, change) {
        if (this.draft.model.inputs[name].type !== "habitat_stack") return;
        if (change.kind) {
            for (const [key, definition] of Object.entries(this.draft.model.inputs)) {
                if (definition.type === "summary_area" && this.draft.inputs[key].filterEditing) this.closeInputEditor();
            }
            this.cancelPreparationReads();
            this.regionalAbort?.abort();
            if (change.kind === "earthEngine" && !this.draft.inputs[name].configuration && !this.draft.inputs[name].error) void this.loadOptions(this.draft, name);
            if (usesConfiguredArea(this.draft) && !this.draft.setupState.loaded) void this.loadSelections(this.draft);
        }
        const stack = this.draft.inputs[name];
        if (change.regionalYear !== undefined) stack.regionalRows = null;
        if (change.kind === "catalog" || change.regionalYear !== undefined) void this.loadRegional(stack);
        void this.refreshCoverage();
    }

    /** Dispatch an action emitted by Habitat's own setup controls.
     * @param {string} action Area selection, map display or dataset-options action from the Habitat view.
     * @param {unknown} value Selected descriptor or stack input name, when required.
     * @return {Promise<void>|void} Completion for reads, or immediate selection change.
     */
    action(action, value) {
        if (action === "refresh-options") {
            const stack = this.draft.inputs[value];
            if (stack.kind === "catalog") {
                if (!this.draft.setupState.loaded) void this.loadSelections(this.draft);
                return this.loadRegional(stack);
            }
            return this.loadOptions(this.draft, value);
        }
        if (action === "select-preparation") return this.chooseSelection(value);
        if (action === "add-area-to-map") return this.addSelectedAreaToMap();
    }

    /** Cancel setup reads so replaced drafts cannot receive late updates.
     * @return {void}
     */
    dispose() {
        this.disposed = true;
        this.optionsAbort?.abort();
        this.regionalAbort?.abort();
        this.cancelPreparationReads();
    }

    /** Load Habitat's assessment years and dataset choices for model setup.
     * Manual raster setup remains usable if this request fails. Replaced drafts
     * ignore late replies. New drafts select every band; refreshes and duplicated
     * runs retain their existing year and band selections.
     * @param {Object} draft Draft requesting the configuration.
     * @param {string} name Habitat stack input declared by that recipe.
     * @return {Promise<void>} Resolves after choices or retry guidance are displayed.
     */
    async loadOptions(draft, name) {
        const input = draft.inputs[name];
        if (input.loading) return;
        input.loading = true; input.error = ""; this.render();
        const abort = new AbortController(); this.optionsAbort = abort;
        try {
            const options = await this.api.getHabitatEarthEngineOptions(abort.signal);
            if (abort.signal.aborted || this.disposed) return;
            input.configuration = {...options, bands: habitatBandChoices(options.datasets)}; input.year ??= options.defaultYear;
            for (const [role, field] of [["predictor", "predictorBands"], ["response", "responseBands"]])
                input[field] ??= input.configuration.bands[role].map(band => band.id);
        } catch (error) {
            if (abort.signal.aborted || this.disposed) return;
            input.error = `Could not load Earth Engine choices: ${error.message}`;
        } finally {
            input.loading = false;
            if (!abort.signal.aborted && !this.disposed) {
                void this.refreshCoverage(); this.render();
            }
        }
    }

    /** Cancel unfinished map additions, area-list reads and coverage checks.
     * Draft replacement, input mode changes and disposal invalidate their late responses.
     * @return {void}
     */
    cancelPreparationReads() {
        this.cancelMapAddition();
        this.selectionsAbort?.abort(); this.coverageAbort?.abort();
        this.coverageKey = null;
        const state = this.draft?.setupState;
        if (state) { state.loading = false; state.coverageLoading = false; state.coverage = null; }
    }

    /** Load Catalog selections used for preparation and retain only an exact selection match.
     * Catalog titles load separately and never authorize or delay coverage checks.
     * @param {Object} draft Habitat draft whose preparation selections are being loaded.
     * @return {Promise<void>} Completion after selections and selected-year coverage settle.
     */
    async loadSelections(draft) {
        if (!draft || this.disposed || !usesConfiguredArea(draft)) return;
        this.selectionsAbort?.abort(); this.coverageAbort?.abort();
        this.coverageKey = null;
        const abort = new AbortController(); this.selectionsAbort = abort;
        const state = draft.setupState;
        Object.assign(state, {loading: true, error: "", coverage: null, coverageLoading: false, coverageError: ""});
        const isCurrent = () => !abort.signal.aborted && !this.disposed && usesConfiguredArea(draft);
        this.render();
        try {
            const {selections} = await this.api.getHabitatPreparationSelections(abort.signal);
            if (!isCurrent()) return;
            state.selections = selections; state.loaded = true;
            const previous = state.restoreSelection;
            if (previous) {
                const restored = selections.find(selection => vectorSelectionsEqual(selection, previous));
                state.selectedSelection = restored ?? null; state.unavailable = !restored;
                if (restored) state.restoreSelection = null;
            }
            void this.loadTitles(draft, selections, abort);
        } catch (error) {
            if (isCurrent()) state.error = "Couldn’t load analysis areas. " + error.message;
        } finally {
            if (isCurrent()) {
                state.loading = false; this.render(); await this.refreshCoverage();
            }
        }
    }

    /** Read each distinct Catalog Item's title without gating a preparation selection.
     * Unavailable metadata leaves the layer name as the display fallback. Late replies
     * cannot replace titles after mode changes or draft replacement.
     * @param {Object} draft Habitat draft receiving presentation-only titles.
     * @param {Object[]} selections Validated Catalog selections, possibly sharing an Item.
     * @param {AbortController} abort Cancellation owned by the selection-list request.
     * @return {Promise<void>} Completion after all current title reads settle.
     */
    async loadTitles(draft, selections, abort) {
        const items = new Map(selections.map(selection => [JSON.stringify([selection.collectionId, selection.itemId]), selection]));
        await Promise.all([...items].map(async ([key, selection]) => {
            try {
                const item = await this.getCatalogItem(selection, abort.signal);
                if (abort.signal.aborted || this.disposed) return;
                draft.setupState.titles[key] = item.properties?.title ?? item.id;
                this.render();
            } catch { /* The exact Catalog identity remains a usable display fallback. */ }
        }));
    }

    /** Choose an existing Catalog selection independently of the manual analysis area.
     * @param {Object|null} selection Descriptor chosen from preparation selections, or null to clear it.
     * @return {void}
     */
    chooseSelection(selection) {
        const draft = this.draft;
        if (!draft || !usesConfiguredArea(draft)) return;
        this.cancelMapAddition();
        Object.assign(draft.setupState, {selectedSelection: selection, restoreSelection: null, unavailable: false});
        if (!getHabitatEarthEngineInput(draft)) this.render();
        void this.refreshCoverage();
    }

    /** Cancel an unfinished map addition when the chosen area or draft changes.
     * @return {void}
     */
    cancelMapAddition() {
        this.mapAbort?.abort();
        this.mapAbort = null;
        Object.assign(this.draft.setupState, {addingToMap: false, mapMessage: ""});
    }

    /** Add the chosen area to Map layers and zoom, independently of model readiness.
     * @return {Promise<void>} Completion after display or retry feedback for the current area.
     */
    async addSelectedAreaToMap() {
        const state = this.draft.setupState;
        if (!state.selectedSelection || this.mapAbort) return;
        const abort = new AbortController();
        this.mapAbort = abort;
        state.addingToMap = true;
        state.mapMessage = "Opening area on the map…";
        this.render();
        try {
            await this.addAreaToMap(state.selectedSelection, abort.signal);
            if (!abort.signal.aborted) state.mapMessage = needsSourceLayerForSelection(state.selectedSelection.filter)
                ? "Zoomed to the selection. The whole layer is in Map layers."
                : "";
        } catch (error) {
            if (!abort.signal.aborted) state.mapMessage = `Could not show this area on the map. ${error.message}`;
        } finally {
            if (!abort.signal.aborted) {
                this.mapAbort = null;
                state.addingToMap = false;
                this.render();
            }
        }
    }

    /** Check the selected Catalog features and year, ignoring superseded replies.
     * Unrelated edits reuse the current check. Changing area, year or mode starts a new one.
     * @return {Promise<void>} Completion after coverage or an error is displayed.
     */
    async refreshCoverage() {
        const draft = this.draft;
        const stack = draft && getHabitatEarthEngineInput(draft), state = draft?.setupState;
        if (!stack || !state) return;
        const ready = stack.configuration && state.loaded && !state.loading && !state.error &&
            state.selections.some(selection => vectorSelectionsEqual(selection, state.selectedSelection)) && Number.isInteger(stack.year);
        const selectedBands = ready ? [...stack.predictorBands, ...stack.responseBands] : [];
        const key = ready && stack.predictorBands.length && stack.responseBands.length ? JSON.stringify([draft.id, state.selectedSelection, stack.year, selectedBands]) : null;
        if (key && key === this.coverageKey) return;
        this.coverageAbort?.abort(); this.coverageKey = key;
        state.coverage = null; state.coverageError = ""; state.coverageLoading = Boolean(key);
        if (!key) { this.render(); return; }
        const selection = state.selectedSelection, year = stack.year, abort = new AbortController();
        this.coverageAbort = abort;
        const isCurrent = () => !abort.signal.aborted && !this.disposed &&
            getHabitatEarthEngineInput(draft) === stack && state.selectedSelection === selection && stack.year === year;
        this.render();
        try {
            const coverage = await this.api.getHabitatPreparationCoverage(selection, year, abort.signal, undefined, selectedBands);
            if (isCurrent()) state.coverage = coverage;
        } catch (error) {
            if (isCurrent()) state.coverageError = "Couldn’t check prepared inputs. " + error.message;
        } finally {
            if (isCurrent()) { state.coverageLoading = false; this.render(); }
        }
    }

}

/** Initialize Habitat's raster methods and preparation choices without replacing a selected manual AOI.
 * @param {Object} model Installed Habitat recipe.
 * @param {Object} inputs Input drafts receiving resampling defaults and the default manual AOI.
 * @param {Object} context Initial source and viewport choices.
 * @param {{viewportArea:(bounds:Object)=>Object}} helpers Ordinary viewport-area capture.
 * @return {Object} Empty asynchronous choices, exact selection and coverage state.
 */
function createState(model, inputs, context, {viewportArea}) {
    for (const [name, definition] of Object.entries(model.inputs)) {
        const input = inputs[name];
        if (["raster", "optional_raster", "habitat_references"].includes(definition.type)) input.resampling = "nearest";
        if (definition.type !== "summary_area" || input.area?.kind !== "wholeRaster") continue;
        input.areaMode = "viewport"; input.area = null;
        try { input.area = viewportArea(context.viewportBounds); }
        catch (error) { input.selectionError = error.message; }
        input.capturedArea = structuredClone(input.area);
    }
    return {selections: [], titles: {}, loaded: false, loading: false, error: "",
        selectedSelection: null, restoreSelection: null, unavailable: false, addingToMap: false, mapMessage: "",
        coverage: null, coverageLoading: false, coverageError: ""};
}

/** Create Habitat's raster-stack choices or its input-preparation state.
 * @param {Object} definition Recipe input definition.
 * @return {Object|undefined} Stack choices, empty preparation state with no editable grid, or undefined for another input family.
 */
function createInput(definition) {
    if (definition.type === "raster_preparation") return {};
    if (definition.type !== "habitat_stack") return undefined;
    return {kind: "earthEngine", regionalYear: 2025, regionalRows: null, year: null, configuration: null, loading: false, error: "", predictorBands: null, responseBands: null, predictorWeights: {},
        predictors: [{name: "predictor_1", raster: null, resampling: "nearest"}], responses: [{name: "response_1", raster: null, resampling: "nearest"}], categoricalPredictor: ""};
}

/** Capture Habitat's stack, prepared AOI or raster resampling through the invocation contract.
 * Reference masks always use nearest neighbor to preserve reference membership.
 * @param {Object} draft Editable Habitat inputs and preparation state.
 * @param {string} name Recipe input to capture.
 * @param {{captureRaster:(raster:Object,sources:Object[])=>Object}} helpers Ordinary source-value capture.
 * @return {Object|undefined} Captured value, or undefined to use ordinary input capture.
 * @throws {Error} If stack choices or preparation coverage are incomplete.
 */
function captureInput(draft, name, {captureRaster}) {
    const definition = draft.model.inputs[name];
    if (definition.type === "raster_preparation")
        return {resampling: Object.fromEntries(getRasterResamplingStates(draft).map(source =>
            [source.key, source.key === "reference_mask" ? "nearest" : source.state.resampling]))};
    if (definition.type === "habitat_stack") return captureHabitatStack(draft.inputs[name], draft.sources, captureRaster);
    if (definition.type === "summary_area" && usesConfiguredArea(draft)) return captureHabitatPreparationSelection(draft);
    return undefined;
}

/** Restore Habitat's stack and defer raster methods until all source inputs are restored.
 * @param {Object} draft New editable Habitat draft.
 * @param {string} name Recipe input receiving its saved invocation value.
 * @param {Object} value Saved stack or preparation value.
 * @return {boolean} Whether this integration restored the input.
 */
function restoreInput(draft, name, value) {
    if (draft.model.inputs[name].type === "raster_preparation") return true;
    if (draft.model.inputs[name].type !== "habitat_stack") return false;
    const input = draft.inputs[name];
    draft.setupState.restored = true;
    if (value.kind === "earthEngine") Object.assign(input, {kind: value.kind, year: value.year,
        predictorWeights: {...value.predictorWeights},
        predictorBands: value.predictorBands ?? (value.predictorDatasets ? [] : null),
        responseBands: value.responseBands ?? (value.responseDatasets ? [] : null)});
    else {
        const regional = value.assessmentYear !== undefined;
        const variables = regional ? regionalVariables(value.assessmentYear) : [];
        Object.assign(input, {kind: regional ? "catalog" : "manual", regionalYear: value.assessmentYear ?? input.regionalYear,
            regionalRows: regional ? [] : null, predictors: [], responses: [], categoricalPredictor: value.categoricalPredictor ?? ""});
        for (const role of ["predictors", "responses"]) for (const row of value[role]) {
            const variable = variables.find(candidate => candidate.name === row.name && candidate.role === role);
            const restored = {name: row.name, raster: structuredClone(row.source), band: row.band ?? 1,
                weight: value.predictorWeights?.[row.name] ?? 1};
            if (variable) input.regionalRows.push({...variable, ...restored, selected: true});
            else input[role].push(restored);
        }
    }
    return true;
}

/** Restore selected raster methods and require an Earth Engine AOI to match current prepared selections.
 * Duplicated reference masks use nearest neighbor even if the saved method differs.
 * @param {Object} draft Draft after its ordinary inputs have been restored.
 * @param {Object} inputs Saved invocation values keyed by recipe input name.
 * @return {void}
 */
function restoreState(draft, inputs) {
    const preparationName = Object.keys(draft.model.inputs).find(name => draft.model.inputs[name].type === "raster_preparation");
    for (const source of getRasterResamplingStates(draft))
        source.state.resampling = source.key === "reference_mask" ? "nearest" : inputs[preparationName].resampling[source.key];
    if (!usesConfiguredArea(draft)) return;
    const name = Object.keys(draft.model.inputs).find(key => draft.model.inputs[key].type === "summary_area");
    const area = inputs[name];
    draft.setupState.restoreSelection = area.kind === "catalogSelection" ? structuredClone(area.selection) : null;
    draft.setupState.unavailable = true;
}

/** Identify the authorized coverage check for a newly captured prepared stack.
 * @param {Object} draft Habitat setup at the instant its submission was captured.
 * @param {{sourceKey:(source:Object)=>string,describeFilter:(filter:Object)=>string}} helpers Format the same area label used in setup.
 * @return {import("./model-setup.js").ModelSubmissionWait|null} Action and selection being checked, or null for manual inputs.
 */
function describeSubmissionWait(draft, helpers) {
    const stack = getHabitatEarthEngineInput(draft);
    if (!stack) return null;
    const state = draft.setupState;
    const index = state.selections.findIndex(selection => vectorSelectionsEqual(selection, state.selectedSelection));
    const area = describePreparationAreas(state, helpers)[index].label;
    return {buttonLabel: "Checking prepared inputs…", message: `Checking prepared inputs for ${area} (assessment year ${stack.year})…`};
}

/** Describe the grid and raster methods actually recorded in a saved Habitat run.
 * @param {Object} invocation Captured recipe definition and accepted input values.
 * @param {string} name Recipe input being described.
 * @return {Array<{label:string,value:string}>|null} Preparation rows, or null for an input described by its ordinary owner.
 */
function describeInput(invocation, name) {
    const definition = invocation.model.definition, input = definition.inputs[name];
    if (input.type !== "raster_preparation") return null;
    const step = definition.steps.find(item => item.inputs.preparation?.input === name);
    const grid = step.inputs.settings.value.output_grid, value = invocation.inputs[name];
    const rows = [{label: input.label, value: `${grid.crs} · pixel size ${grid.pixel_size.join(" × ")} · origin ${grid.origin.join(", ")}`}];
    if (!definition.parameters.family) rows.push({label: "Response model family", value: "Ridge"});
    const stack = invocation.inputs[step.inputs.stack.input];
    if (stack.kind !== "earthEngine") for (const [role, label, prefix] of [["predictors", "Predictor", "predictor"], ["responses", "Observed response", "response"]]) {
        stack[role].forEach((row, index) => rows.push({label: `${label}: ${row.name} resampling`, value: RESAMPLING_LABELS[value.resampling[`${prefix}_${index}`]]}));
    }
    for (const [key, label] of [["reference_mask", "Reference raster resampling"], ["habitat_mask", "Output mask resampling"]]) {
        if (value.resampling[key]) rows.push({label, value: RESAMPLING_LABELS[value.resampling[key]]});
    }
    return rows;
}

/** Build one Habitat-owned resampling choice next to its raster selector.
 * @param {import("./model-setup.js").ModelSetupUi} ui Neutral element and field builders.
 * @param {HTMLElement} fields Host for this raster's controls.
 * @param {string} name Input identity used in the accessible label.
 * @param {(method:string)=>void} onChange Store this raster's resampling method.
 * @return {{resampling:HTMLSelectElement,resamplingField:HTMLLabelElement}} Stable controls for this raster.
 */
function buildResamplingInput(ui, fields, name, onChange) {
    const resampling = ui.element("select");
    ui.options(resampling, Object.entries(RESAMPLING_LABELS).map(([value, label]) => ({value, label})), "nearest");
    resampling.addEventListener("change", () => onChange(resampling.value));
    const resamplingField = ui.field(`models-${name}-resampling`, "Resampling", resampling);
    fields.append(resamplingField);
    return {resampling, resamplingField};
}

/** Add Habitat resampling to an ordinary raster chooser without changing source handling.
 * @param {import("./model-setup.js").ModelSetupUi} ui Ordinary raster chooser and neutral field builders.
 * @param {HTMLElement} fields Host for the source, method and source guidance.
 * @param {string} name Input identity used in accessible labels.
 * @param {Object} definition Declared raster input.
 * @param {(raster:Object|null)=>void} onChange Store the selected raster.
 * @param {(method:string)=>void} onResampling Store this raster's method.
 * @return {Object} Ordinary chooser controls with Habitat's resampling controls attached.
 */
function buildRasterInput(ui, fields, name, definition, onChange, onResampling) {
    const controls = ui.buildRasterInput(fields, name, definition, onChange);
    Object.assign(controls, buildResamplingInput(ui, fields, name, onResampling));
    fields.insertBefore(controls.resamplingField, controls.reason);
    return controls;
}

/** Render Habitat's selected raster and its independent resampling choice.
 * @param {import("./model-setup.js").ModelSetupUi} ui Ordinary raster presentation.
 * @param {Object} controls Source and resampling controls.
 * @param {Object} definition Declared raster input.
 * @param {Object} value Selected raster and preparation method.
 * @param {Object} state Current model-page state.
 * @return {boolean} Whether the ordinary raster input is ready.
 */
function renderRasterInput(ui, controls, definition, value, state) {
    const ready = ui.renderRasterInput(controls, definition, value, state);
    controls.resampling.value = value.resampling;
    controls.resamplingField.hidden = !value.raster;
    return ready;
}

/** Build Habitat setup with reference sites and its optional output mask in the main form.
 * Reuse ordinary source controls and Habitat's own per-raster resampling controls.
 * @param {import("./model-setup.js").ModelSetupUi} ui Element, formatting and ordinary input builders supplied by the host view.
 * @param {{onInput:(name:string,change:Object)=>void,onSetupAction:(action:string,value?:unknown,editsSetup?:boolean)=>void}} handlers Generic input edits and integration actions.
 * @param {string} name Recipe input name.
 * @param {Object} definition Declared input type and label.
 * @param {Object} draft Current Habitat draft.
 * @return {import("./model-setup.js").ModelSetupControls|null} Owned controls with renderModelInput, or null for ordinary controls.
 */
function buildInput(ui, handlers, name, definition, draft) {
    if (definition.type === "raster_preparation") return {renderModelInput: () => true};
    if (definition.type === "habitat_stack") {
        const controls = new HabitatStackView({...ui,
            methods: Object.entries(RESAMPLING_LABELS).map(([value, label]) => ({value, label})),
            buildRasterInput: (fields, id, input, onChange, onResampling) => buildRasterInput(ui, fields, id, input, onChange, onResampling),
            renderRasterInput: (raster, input, value, state) => renderRasterInput(ui, raster, input, value, state),
            captureStack: (value, sources) => captureHabitatStack(value, sources, ui.captureRaster)}, {onInput: handlers.onInput,
            onRefreshHabitat: inputName => handlers.onSetupAction("refresh-options", inputName)}, name, definition);
        ui.append(controls.root);
        controls.renderModelInput = (value, state) => controls.render(value, state);
        return controls;
    }
    if (["raster", "optional_raster"].includes(definition.type)) {
        const isOutputMask = name === "habitat_mask" && definition.type === "optional_raster";
        const fields = ui.element(isOutputMask ? "fieldset" : "div", "", "models-vector");
        const displayDefinition = isOutputMask ? {...definition, label: "Output mask (optional) — calculate scores only where the mask is 1"} : definition;
        const controls = buildRasterInput(ui, fields, name, displayDefinition, raster => handlers.onInput(name, {raster}),
            resampling => handlers.onInput(name, {resampling}));
        if (isOutputMask) {
            fields.setAttribute("aria-label", displayDefinition.label);
            controls.root = fields;
        }
        ui.append(fields);
        controls.renderModelInput = (value, state) => renderRasterInput(ui, controls, definition, value.inputs[name], state);
        return controls;
    }
    if (definition.type === "habitat_references") {
        const controls = ui.buildSpatialInput(name, definition);
        controls.renderModelInput = (value, state) => ui.renderSpatialInput(controls, definition, value.inputs[name], state);
        return controls;
    }
    if (definition.type !== "summary_area") return null;
    const controls = ui.buildSpatialInput(name, definition);
    controls.preparationSelection = new HabitatPreparationSelectionView({...ui, captureSelection: captureHabitatPreparationSelection}, {
        onHabitatPreparationSelection: selection => handlers.onSetupAction("select-preparation", selection, true),
        onAddToMap: () => handlers.onSetupAction("add-area-to-map"),
    }, name, definition.label);
    ui.append(controls.preparationSelection.root);
    controls.renderModelInput = (value, state) => {
        const prepared = usesConfiguredArea(value);
        controls.group.hidden = prepared;
        controls.source.disabled = prepared;
        controls.preparationSelection.root.hidden = !prepared;
        controls.preparationSelection.source.disabled = !prepared;
        return prepared ? controls.preparationSelection.render(value, Boolean(getHabitatEarthEngineInput(value)))
            : ui.renderSpatialInput(controls, definition, value.inputs[name], state);
    };
    return controls;
}

/** Bind one draft's Habitat-owned asynchronous lifetime.
 * @param {Object} draft Editable model inputs and opaque setup state.
 * @param {import("./model-setup.js").ModelSetupDependencies} dependencies Explicit transport and UI callbacks documented by HabitatSetupSession.
 * @return {import("./model-setup.js").ModelSetupSession} Draft-owned integration session.
 */
function createSession(draft, dependencies) { return new HabitatSetupSession(draft, dependencies); }

/** Create the map action for exact scientific inputs captured by a completed fit.
 * @param {Object} ui Host's element, field, button and select builders.
 * @return {HabitatInputMapPicker} Variable picker using the saved area's grid, year and scientific digest.
 */
function buildRunInputMap(ui) {
    const picker = new HabitatInputMapPicker(ui, "models-run-input-map", "Raster used in this run");
    picker.renderResult = (invocation, inputMaps, maps) => {
        const step = invocation.model.definition.steps.find(value => value.operation === "habitat.condition.v1");
        const area = invocation.inputs[step.inputs.area.input], stack = invocation.inputs[step.inputs.stack.input];
        picker.render({selection: area.selection, year: stack.year, interpolation: stack.interpolation ?? {},
            grid: step.inputs.settings.value.output_grid, configurationSha256: inputMaps.configurationSha256}, inputMaps.bands, maps);
    };
    return picker;
}

/** List the selected observed responses while final band names await calculation.
 * @param {Object} draft Editable Habitat setup with prepared or manual rasters.
 * @return {string[]} Response labels in the order used for submission.
 */
function getOutputBandLabels(draft) {
    const stack = draft.inputs[draft.model.steps[0].inputs.stack.input];
    if (stack.kind !== "earthEngine") return habitatRows(stack, "responses").map(row => row.name.trim() || "Unnamed response");
    return stack.configuration?.bands.response.filter(band => stack.responseBands.includes(band.id)).map(band => band.label) ?? [];
}

/** Habitat integration registered once at the model setup boundary.
 * @type {import("./model-setup.js").ModelSetupIntegration}
 */
export const habitatSetup = Object.freeze({buildRunInputMap, getOutputBandLabels, createState, createInput, captureInput, restoreInput, restoreState, describeInput, describeSubmissionWait, buildInput, createSession});

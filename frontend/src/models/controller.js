/** Own model setup and run navigation while accepted work remains on the server. */
import { loadSourceDatasets } from "../provenance.js";
import { getNumberedRasterLabels } from "../raster-choice-labels.js";
import { ACTIVE_JOB_STATES } from "../processing/jobs.js";
import { createModelInputMaps, getModelSetupIntegration } from "./model-setup.js";
import { ProcessingRequestError } from "../processing/api.js";
import { createModelDraft, captureModelSubmission, modelRunNameError, describeModelFilter, modelSourceKey, modelAreaInput, modelViewportArea, isRunRasterAvailable, getModelRasterFields, getModelRasterSources, isModelSpatialInput } from "./inputs.js";
import { getTemporalStatistics, temporalDatasetKey } from "./temporal-inputs.js";
import { rasterInputName } from "./raster-input.js";
import { getModelInputHandler, supportsModelInput } from "./input-handlers.js";
import { eligibleVectorSources } from "./vector-input.js";
import { snapTemporalHour } from "../temporal-period.js";
import { observationPeriod } from "../observation-period.js";

const RECOVERY_KEY = "eolab.models.pending.v1";
const DELETIONS_KEY = "eolab.models.deletions.v1";

/** Messages for a run's pending request and any failure reported by its server action. */
const RUN_ACTION_FEEDBACK = {
    cancel: {pending: "Requesting cancellation…", failure: "Cancellation could not be confirmed"},
    renew: {pending: "Extending result availability…", failure: "Could not extend this run"},
    rename: {pending: "Saving run name…", failure: "Could not rename this run"},
    delete: {pending: "Deleting run and results…", failure: "Deletion could not be confirmed"},
};

/** The finished runs presented together for confirmation and any subsequent retry.
 * @typedef {Object} FinishedRunDeletion
 * @property {Set<string>|null} remainingRunIds Finished run IDs still awaiting deletion, or null while counting.
 * @property {number} total Number of finished runs found across all history pages.
 * @property {boolean} deleting Whether the confirmed requests are in progress.
 * @property {string} error First failure from the latest deletion attempt.
 */

/** Compare the filter and calculated fields captured from the same vector view.
 * @param {Object|null|undefined} left Previous view or accepted selection.
 * @param {Object|null|undefined} right Current view or accepted selection.
 * @return {boolean} Whether both use the same predicate and arithmetic definitions.
 */
function vectorAreaInputsEqual(left, right) {
    return JSON.stringify([left?.filter, left?.calculatedFields ?? []]) ===
        JSON.stringify([right?.filter, right?.calculatedFields ?? []]);
}

/** Keep editable model drafts separate from accepted, session-owned runs. */
export class ModelsController {
    /** The latest action and feedback for each run this person has changed.
     * @type {Map<string,{pending:keyof typeof RUN_ACTION_FEEDBACK|null,message:string,error:string}>}
     */
    #runActions = new Map();

    /** @type {boolean} User edits since the last new setup or accepted run. */
    #setupEdited = false;
    /** @type {number} Latest setup choice or edit, including while discovery is pending. */
    #setupRequest = 0;
    /** @type {import("./vector-input.js").VectorInputSource|null} Original map binding, if explicitly supplied. */
    #setupSelection = null;
    /** @type {{target:string,model:Object,revision:number,open:()=>void}|null} Replacement awaiting a decision. */
    #replacement = null;

    /** Connect the Models view to API transport and composed catalog inputs.
     * @param {Object} dependencies Component dependencies.
     * @param {Object} dependencies.api Processing API client.
     * @param {Object} dependencies.jobs Existing shared Processing job observer.
     * @param {Object} dependencies.view Models view.
     * @param {()=>Object} dependencies.getContext Current raster, vector and area choices.
     * @param {(inputs:Object,onCaptured:(id:string)=>void,isCurrent:()=>boolean)=>(Promise<void>|undefined)} [dependencies.bindVectorInputs] Return pending work only when a selected drawing needs capture.
     * @param {import("./model-setup.js").ModelSetupDependencies["findCatalogRasters"]} [dependencies.findCatalogRasters] Resolve regional raster descriptors for model setup.
     * @param {(identity:{collectionId:string,itemId:string},signal?:AbortSignal)=>Promise<Object>} dependencies.getCatalogItem Read an exact Catalog Item for input metadata and display titles.
     * @param {import("./model-setup.js").ModelSetupDependencies["addAreaToMap"]} dependencies.addAreaToMap Retain a model’s selected Catalog polygons in Map layers and zoom to them.
     * @param {(item:Object,variable:string,month?:string,signal?:AbortSignal)=>Promise<Object>} dependencies.loadTemporalTimes Read actual observation labels for one month.
     * @param {(source:Object,signal:AbortSignal)=>Promise<Object>} dependencies.prepareVector Read a captured vector predicate and counts.
     * @param {(request:{host:HTMLElement,source:Object,filter:Object,isCurrent:()=>boolean,apply:(filter:Object)=>Promise<Object|null>,complete:()=>void,cancel:()=>void,close:()=>void})=>Promise<void>|void} dependencies.editVectorFilter Open the composed filter editor inside model setup.
     * @param {()=>void} dependencies.closeVectorFilter Close the composed inline editor.
     * @param {(source:Object,area:Object)=>Promise<Object|null>} dependencies.applyMapFilter Commit checked features to their vector view before updating its rendering; display failure must not block analysis.
     * @param {Storage|null} [dependencies.storage=null] Per-tab submission recovery storage.
     * @param {readonly string[]|null} [dependencies.allowedModelIds=null] Recipe IDs this map
     * offers for new runs. Null offers every installed recipe supported by setup.
     * @param {string} [dependencies.recoveryScope=""] Published map identifier for recovering
     * its selected recipes' unconfirmed submissions in this tab.
     * @param {()=>void} dependencies.onOpen Open the composed Analysis panel.
     * @param {()=>void} dependencies.onClose Hide the panel without cancelling jobs.
     * @param {(page:{key:string|object,label:string,available:()=>boolean,restore:()=>void},
     * setup:{key:string,label:string,detail:string,restore:()=>void}|null)=>void}
     * [dependencies.onPageLocation] Present the current Back destination and the independently open setup.
     * @param {(job:Object,file:Object)=>Promise<void>} [dependencies.showOutput] Show one chosen file through composition.
     * @param {(jobId:string,artifactId:string,file:Object)=>Object} [dependencies.outputState] Display-only map capability, inclusion and feedback.
     * @param {(job:Object)=>void} [dependencies.onRunChange] Notify composition of authoritative run availability and expiry.
     * @param {(jobId:string)=>Object[]} [dependencies.captureRunLayers] Capture display state through composition before deletion.
     * @param {(layers:Object[],isCurrent:()=>boolean)=>Promise<void>} [dependencies.restoreRunLayers] Restore captured displays through their existing owners.
     * @param {(signal?:AbortSignal)=>Promise<{uploads:{id:string,kind:string,name:string,created_at:string}[]}>} [dependencies.listUploads] Browser-owned upload metadata for naming saved raster masks.
     * @param {Object} [dependencies.clock=globalThis] Timeout scheduler for deletion notices.
     * @param {()=>string} [dependencies.newId] Generate draft and request identities.
     * @param {(model:Object)=>import("./model-setup.js").ModelSetupIntegration|null} [dependencies.getSetupIntegration] Resolve the installed setup adapter.
     */
    constructor({api, jobs, view, getContext, listUploads, getCatalogItem, findCatalogRasters, addAreaToMap, loadTemporalTimes, prepareVector, bindVectorInputs, editVectorFilter, closeVectorFilter, applyMapFilter, storage = null, onOpen, onClose,
        showOutput = async () => {}, outputState = () => ({}), onRunChange = () => {}, onPageLocation = () => {},
        captureRunLayers = () => [], restoreRunLayers = async () => {}, clock = globalThis,
        allowedModelIds = null, recoveryScope = "",
        newId = () => globalThis.crypto.randomUUID().replaceAll("-", ""), getSetupIntegration = getModelSetupIntegration}) {
        Object.assign(this, {api, jobs, view, getContext, prepareVector, bindVectorInputs, editVectorFilter, closeVectorFilter, applyMapFilter, storage, onOpen, onClose, newId});
        Object.assign(this, {getCatalogItem, findCatalogRasters, listUploads, addAreaToMap, loadTemporalTimes});
        this.getSetupIntegration = getSetupIntegration;
        this.allowedModelIds = allowedModelIds === null ? null : new Set(allowedModelIds);
        this.recoveryScope = recoveryScope;
        this.installedModels = null;
        this.outputState = outputState;
        this.onRunChange = onRunChange;
        this.onPageLocation = onPageLocation;
        Object.assign(this, {captureRunLayers, restoreRunLayers, clock});
        this.deletions = new Map();
        this.state = {page: "library", active: false, library: [], missingModels: false, loading: false, libraryError: "", error: "", query: "", draft: null, setupOpen: false,
            runs: [], nextCursor: null, historyLoading: false, historyError: "", selectedRun: null, invocation: null, invocationError: "", yaml: null,
            clearRunsConfirmation: null, clearRunsMessage: "",
            habitatDatasetLabels: null,
            pending: null, submitting: false, submissionWait: null, deleteConfirmation: null};
        this.runSnapshots = new Map(); this.revision = 0; this.historyRevision = 0; this.temporalRevision = 0;
        /** @type {Set<string>} Runs no longer available to this session, including when an older read arrives. */
        this.unavailableRunIds = new Set();
        this.vectorSelectionRequests = new Map();
        /** @type {string[]} Device attachments for the currently recoverable request. */
        this.pendingInputIds = [];
        this.habitatInputMaps = createModelInputMaps({api, newId, showOutput, outputState, render: () => this.render(),
            accept: job => { this.rememberRun(job); this.jobs.accept(job); }});
        this.tracked = new Set(); this.destroyed = false;
        this.unsubscribe = jobs.subscribe(() => this.observeJobs());
        view.bind({onOpen: () => this.open(), onClose: () => {
            this.#setupRequest += 1;
            this.state.setupOpen = false;
            if (this.state.page === "setup") onClose();
            this.render();
        }, onPage: page => this.navigate(page),
            onQuery: query => { this.state.query = query; this.render(); }, onChoose: model => this.#openSetup(model),
            onSetupDecision: discard => this.#decideReplacement(discard),
            onEdit: change => this.editDraft(change), onInput: (name, change) => this.editInput(name, change),
            onSetupAction: (action, value, editsSetup = false) => {
                if (!this.state.draft || this.state.submitting) return;
                if (editsSetup) this.#markSetupEdited();
                this.state.error = ""; return this.setupSession?.action(action, value);
            },
            onArea: (name, mode) => this.chooseArea(name, mode),
            onTemporalDataset: key => { this.#markSetupEdited(); void this.chooseTemporalDataset(key); },
            onTemporalVariable: variable => { this.#markSetupEdited(); void this.chooseTemporalVariable(variable); },
            onTemporalMonth: month => void this.loadTemporalDates(month),
            onRetryTemporalDataset: () => void this.loadTemporalDates(undefined, true),
            onUseTemporalMonth: () => this.useTemporalMonth(),
            onTemporalEdit: change => {
                Object.assign(this.state.draft.temporal, change); this.editDraft({});
            },
            onVector: (name, key) => void this.chooseVector(name, key), onEditFilter: name => void this.openVectorFilter(name),
            onSubmit: () => void this.submit(), onRetry: () => void this.submit(true),
            onRefreshRuns: () => void this.loadRuns("refresh"), onMore: () => void this.loadRuns("more"), onRun: id => void this.showRun(id),
            onClearRuns: () => this.requestClearFinishedRuns(), onConfirmClearRuns: () => this.deleteFinishedRuns(),
            onKeepRuns: () => {
                if (!this.state.clearRunsConfirmation?.deleting) { this.state.clearRunsConfirmation = null; this.render(); }
            },
            onCancel: () => void this.cancelRun(), onDuplicate: () => {
                const model = this.state.invocation?.model;
                if (model) this.#requestReplacement(model, `a copy of “${this.state.invocation.label}”`, () => void this.duplicateRun());
            }, onYaml: () => void this.showYaml(),
            onRename: label => this.renameRun(label),
            onRenew: () => void this.renewRun(), onDelete: () => this.requestRunDeletion(), onConfirmDelete: () => void this.deleteRun(),
            onUndoDelete: id => void this.resolveDeletion(id, true), onDismissDelete: id => void this.resolveDeletion(id, false),
            onKeepRun: () => { this.state.deleteConfirmation = null; this.render(); this.view.focusRunDelete?.(); },
            onShowOutput: artifactId => {
                const job = this.runSnapshots.get(this.state.selectedRun);
                const file = job?.artifacts?.files.find(value => value.artifactId === artifactId);
                if (file) void showOutput(job, file);
            }});
    }

    /** Recover an unconfirmed request without automatically executing it.
     * @return {void}
     */
    start() {
        this.#restorePendingSubmission();
        void this.recoverDeletions();
        this.render();
    }

    /** Return the tab's retry slot for a recipe. Configured maps keep separate slots
     * so a restricted retry cannot block or overwrite another map or model's work.
     * @param {string|null} id Recipe identifier, or null to read the unrestricted slot.
     * @return {string} Session storage key.
     */
    #recoveryKey(id) {
        return this.allowedModelIds === null ? RECOVERY_KEY : `${RECOVERY_KEY}.${this.recoveryScope}.${id}`;
    }

    /** Find the first permitted unconfirmed request in this tab without submitting it.
     * @param {string|null} [finishedKey=null] Ignore the completed request if storage cleanup failed.
     * @return {void}
     */
    #restorePendingSubmission(finishedKey = null) {
        this.state.pending = null;
        this.pendingInputIds = [];
        for (const id of this.allowedModelIds ?? [null]) {
            const key = this.#recoveryKey(id);
            if (key === finishedKey) continue;
            try {
                const value = JSON.parse(this.storage?.getItem(key) ?? "null");
                if (value && typeof value.requestId === "string" && /^[A-Za-z0-9_-]{16,80}$/.test(value.requestId) &&
                    value.model && value.inputs && value.parameters && (id === null || value.model.id === id)) {
                    const {attachmentIds = [], ...submission} = value;
                    this.state.pending = submission;
                    this.pendingInputIds = attachmentIds;
                    return;
                }
            } catch (error) {
                this.state.error = "A saved submission could not be read from this tab. Check Runs before starting it again.";
                // Malformed JSON affects one recipe. A storage access failure affects the tab.
                if (!(error instanceof SyntaxError)) return;
            }
        }
    }

    /** Apply a map's new-run choices before setup, retry or duplication can start work.
     * Close superseded input editors and restore any permitted retry in this tab.
     * @param {readonly string[]|null} ids Allowed recipe identifiers, or null for unrestricted setup.
     * @return {void}
     */
    setAllowedModelIds(ids) {
        this.allowedModelIds = ids === null ? null : new Set(ids);
        this.#restorePendingSubmission();
        this.#updateSetupLibrary();
        this.render();
    }

    /** Check the active map's choice for all installed versions of a recipe.
     * @param {string|undefined} id Recipe identifier, or undefined while run details load.
     * @return {boolean} Whether the map offers this model. A configured map requires a known ID.
     */
    #allowsModel(id) {
        return this.allowedModelIds === null || this.allowedModelIds.has(id);
    }

    /** Return the offered recipe with the exact version and definition used by a setup or run.
     * @param {{id:string,version:string,definitionSha256:string}} recipe Captured model identity.
     * @return {Object|undefined} Matching installed recipe, when available on this map.
     */
    #findSetupVersion(recipe) {
        return this.state.library.find(model => model.id === recipe.id && model.version === recipe.version &&
            model.definitionSha256 === recipe.definitionSha256);
    }

    /** Check a model choice against the map and, once loaded, the current recipe library.
     * @param {{id:string,version:string,definitionSha256:string}} recipe Model chosen for setup.
     * @return {boolean} Whether this version can open or retain an editable setup.
     */
    #canSetUp(recipe) {
        return this.installedModels === null ? this.#allowsModel(recipe.id) : Boolean(this.#findSetupVersion(recipe));
    }

    /** Update the picker after discovery or a map choice changes. Close a superseded
     * draft through normal navigation so its input jobs stop being observed.
     * @return {void}
     */
    #updateSetupLibrary() {
        const installed = this.installedModels ?? [];
        const allowed = this.allowedModelIds;
        const library = allowed === null ? installed : installed.filter(model => allowed.has(model.id));
        this.state.library = library;
        this.state.missingModels = this.installedModels !== null && allowed !== null &&
            new Set(library.map(model => model.id)).size < allowed.size;

        const draft = this.state.draft;
        if (!draft || this.#canSetUp(draft.model)) return;
        this.#discardSetup();
        if (this.state.page !== "setup") return;
        this.state.yaml = null;
        this.navigate("library");
        if (this.#allowsModel(draft.model.id)) {
            this.state.error = `This version of ${draft.model.title} is no longer available. Choose a tool from the library.`;
        }
        if (this.state.active) this.view.focusPage();
    }

    /** Find an input that can consume exactly the selected features.
     * @param {Object} model Installed recipe on this map.
     * @param {import("./vector-input.js").VectorInputSource} source Captured original vector and field metadata.
     * @return {[string,Object]|undefined} Input name and declaration for this selection.
     */
    selectionInput(model, source) {
        return Object.entries(model.inputs).find(([, input]) =>
            getModelInputHandler(input)?.acceptsSelection?.(input, source) ||
            source.geometryKind === "polygon" && ["summary_area", "clip_area", "explicit_area"].includes(input.type));
    }

    /** Start an unfiltered list of compatible tools or open a setup for a fixed map selection.
     * @param {import("./vector-input.js").VectorInputSource} source Layer identity, captured membership and available fields.
     * @param {string|null} [recipeId=null] Specific installed recipe to prepare, or null to browse compatible tools.
     * @return {Promise<void>} Completes when the chooser or the requested setup is ready.
     */
    async openForSelection(source, recipeId = null) {
        const selection = structuredClone(source);
        this.state.query = "";
        this.navigate("library", selection);
        const request = ++this.#setupRequest;
        await this.open();
        if (this.librarySelection !== selection || this.state.page !== "library" || request !== this.#setupRequest) return;
        if (recipeId) {
            const model = this.state.library.find(item => item.id === recipeId && this.selectionInput(item, selection));
            if (model) this.#openSetup(model);
            else this.state.error = "This data tool is unavailable on this map.";
        }
        this.render();
    }

    /** Open the retained Models page and refresh its library and history.
     * @return {Promise<void>} Completion of the library and history refresh requested here.
     */
    async open() {
        this.onOpen();
        await Promise.all([this.loadLibrary(), this.loadRuns()]);
    }

    /** Open the selected installed version's normal editable setup from a recommendation.
     * @param {string} id Installed recipe identifier.
     * @param {string} version Exact version recommended to the visitor.
     * @return {Promise<void>} Completes after opening, asking before replacement or yielding to a later choice.
     * @throws {Error} If discovery failed or this map no longer offers the version.
     */
    async openRecipeVersion(id, version) {
        const request = ++this.#setupRequest, revision = this.revision;
        await this.loadLibrary();
        if (this.destroyed || request !== this.#setupRequest) return;
        if (this.state.libraryError) throw new Error(this.state.libraryError);
        const recipe = this.state.library.find(item => item.id === id && item.version === version);
        if (!recipe) throw new Error("This version of the data tool is unavailable on this map.");
        if (revision === this.revision) this.#openSetup(recipe, true);
    }

    /** Change visibility and refresh a map-linked setup without changing server work.
     * @param {boolean} active Whether Models is the visible Analysis tool.
     * @return {void}
     */
    setActive(active) {
        if (this.state.active && !active) this.#setupRequest += 1;
        this.state.active = active;
        if (!active) this.closeVectorFilter();
        if (active) { this.refreshMapLayers(); this.refreshMapArea(); }
        this.#updateRunTracking();
        this.render();
    }

    /** Discover the installed recipe versions that Data tools can set up.
     * Publisher settings use these same choices before applying a map's selection.
     * @return {Promise<Object[]>} Installed recipe documents with supported input types.
     * @throws {Error} If model discovery fails.
     */
    async listSetupModels() {
        return (await this.api.discoverModels()).filter(model =>
            Object.values(model.inputs).every(supportsModelInput));
    }

    /** Find tools offered by this map without navigating or selecting a setup.
     * @param {string} query Text entered in the tool directory.
     * @return {Promise<string[]>} Matching library names in display order.
     * @throws {Error} If discovery failed and the directory cannot determine matches.
     */
    async findToolNames(query) {
        if (this.allowedModelIds?.size === 0) return [];
        if (!this.installedModels || this.libraryRead || this.state.libraryError) await this.loadLibrary();
        if (this.state.libraryError) throw new Error(this.state.libraryError);
        return this.view.findToolNames(this.state.library, query);
    }

    /** Load installed recipes whose inputs this setup form can edit.
     * Other recipes remain available through the API and existing run history.
     * @return {Promise<void>}
     */
    loadLibrary() {
        if (this.libraryRead) return this.libraryRead;
        this.state.loading = true; this.state.libraryError = "";
        this.libraryRead = this.listSetupModels().then(models => {
            this.installedModels = models;
            this.#updateSetupLibrary();
        }).catch(error => { this.state.libraryError = "Data tools unavailable: " + error.message; })
            .finally(() => { this.libraryRead = null; this.state.loading = false; this.render(); });
        this.render();
        return this.libraryRead;
    }

    /** Switch pages and observe the runs used by the newly visible page.
     * @param {string} page Library, setup, runs or run.
     * @param {import("./vector-input.js").VectorInputSource|null} [librarySelection=null] Captured features to offer compatible tools for.
     * @return {void}
     */
    navigate(page, librarySelection = null) {
        this.librarySelection = librarySelection;
        if (page === "setup" && !this.state.draft) return;
        if (page === "setup") this.state.setupOpen = true;
        if (page !== "setup" && this.state.draft) this.closeVectorFilter();
        this.revision += 1;
        this.state.page = page;
        this.state.error = "";
        this.#updateRunTracking();
        if (page === "setup") this.refreshMapArea();
        this.render();
        if (page === "runs") void this.loadRuns();
    }

    /** Dispose the draft and cancel its input requests before replacing or closing setup.
     * @return {void}
     */
    #discardSetup() {
        this.#setupEdited = false;
        this.#setupSelection = null;
        this.#replacement = null;
        this.setupSession?.dispose();
        this.setupSession = null;
        this.closeVectorFilter();
        this.cancelVectorSelections();
        this.temporalAbort?.abort();
        this.temporalRevision += 1;
        this.state.draft = null;
        this.state.setupOpen = false;
    }

    /** Protect user input against both a pending recommendation and future replacements.
     * @return {void}
     */
    #markSetupEdited() {
        this.#setupEdited = true;
        this.#setupRequest += 1;
        this.#replacement = null;
    }

    /** Ask before replacing edited inputs, leaving their session intact until the user agrees.
     * @param {Object} model Exact installed recipe requested for the new setup.
     * @param {string} target Destination shown alongside the current run name.
     * @param {()=>void} open Open the new setup without submitting it.
     * @return {void}
     */
    #requestReplacement(model, target, open) {
        this.#setupRequest += 1;
        if (!this.#setupEdited) return open();
        this.#replacement = {target, model, revision: this.revision, open};
        this.render();
    }

    /** Close the prompt before moving focus to an explicitly approved replacement.
     * @param {boolean} discard Whether the user chose to discard their setup.
     * @return {void}
     */
    #decideReplacement(discard) {
        const replacement = this.#replacement;
        this.#replacement = null;
        this.render();
        if (discard && replacement) replacement.open();
    }

    /** Resume the same recipe unless the caller supplied a different feature selection.
     * @param {Object} model Installed recipe chosen by the user.
     * @param {boolean} [recommended=false] Open Data tools after following a recommendation from outside the library.
     * @return {void}
     */
    #openSetup(model, recommended = false) {
        const draft = this.state.draft;
        const source = recommended ? null : this.librarySelection;
        const sameBinding = !source || source.key === this.#setupSelection?.key &&
            JSON.stringify(source.selection) === JSON.stringify(this.#setupSelection.selection);
        if (sameBinding && (this.state.setupOpen || this.#setupEdited) &&
            draft.model.id === model.id && draft.model.version === model.version &&
            draft.model.definitionSha256 === model.definitionSha256) {
            this.navigate("setup");
            if (recommended) this.onOpen();
            this.view.focusPage();
            return;
        }
        const target = `${model.title} ${model.version}` + (source ? ` for ${source.label}` : "");
        this.#requestReplacement(model, target, () => {
            this.librarySelection = source;
            this.chooseModel(model);
            if (recommended) { this.onOpen(); this.view.focusPage(); }
        });
    }

    /** Create a draft with independent manual areas and load model-specific Catalog choices.
     * @param {Object} model Installed recipe chosen by the user.
     * @return {void}
     */
    chooseModel(model) {
        if (!this.#canSetUp(model)) return;
        this.revision += 1;
        this.#discardSetup();
        const context = this.inputContext();
        const source = this.librarySelection;
        this.#setupSelection = source;
        const input = source && this.selectionInput(model, source);
        const handler = input && getModelInputHandler(input[1]);
        this.state.draft = createModelDraft(model, context, this.newId(), this.getSetupIntegration(model));
        this.state.setupOpen = true;
        if (input) {
            const state = this.state.draft.inputs[input[0]];
            if (handler) handler.useSelection(state, source);
            else {
                const area = modelAreaInput({kind: "catalogSelection", catalogSelection: source.selection});
                Object.assign(state, {area, capturedArea: area, areaMode: "captured", areaDescription: source.label, selectionError: ""});
            }
        }
        this.librarySelection = null;
        this.state.page = "setup"; this.state.error = ""; this.state.yaml = null;
        this.#updateRunTracking();
        this.render(); this.view.focusPage();
        const draft = this.state.draft;
        if (draft.temporal?.datasets.length === 1 && draft.temporal.datasets[0].available !== false)
            void this.chooseTemporalDataset(temporalDatasetKey(draft.temporal.datasets[0]));
        this.bindModelSetup(draft);
        void this.setupSession?.start();
    }

    /** Stop vector checks when their entire model draft is replaced or destroyed.
     * @return {void}
     */
    cancelVectorSelections() {
        for (const request of this.vectorSelectionRequests.values()) request.abort();
        this.vectorSelectionRequests.clear();
    }

    /** Bind one model-owned setup session using only explicit host capabilities.
     * Draft replacement disposes its predecessor before the new session starts.
     * @param {Object} draft Current editable model draft.
     * @return {void}
     */
    bindModelSetup(draft) {
        const current = () => !this.destroyed && this.state.draft === draft;
        this.setupSession = draft.integration?.createSession(draft, {
            api: this.api, getCatalogItem: this.getCatalogItem, addAreaToMap: this.addAreaToMap,
            ...(this.findCatalogRasters && {findCatalogRasters: this.findCatalogRasters}),
            render: () => { if (current()) this.render(); },
            closeInputEditor: () => { if (current()) this.closeVectorFilter(); },
        }) ?? null;
    }

    /** Change one named input and notify its model-owned setup session.
     * An explicit raster choice replaces its copied-run provenance.
     * @param {string} name Input name declared by the recipe.
     * @param {Object} change Edited source, area or model-specific choices.
     * @return {void}
     */
    editInput(name, change) {
        if (!this.state.draft || this.state.submitting) return;
        this.#markSetupEdited();
        const input = this.state.draft.inputs[name];
        if ("raster" in change) input.copiedFromRun = false;
        Object.assign(input, change);
        this.setupSession?.inputChanged(name, change);
        this.#refreshEditedInputs();
    }

    /** Refresh source choices and status tracking after an input or area mode changes.
     * A pending submission retains its captured sources while the form displays the edit.
     * @return {void}
     */
    #refreshEditedInputs() {
        this.state.error = "";
        this.#updateRunTracking();
        if (this.state.pending) this.render();
        else this.refreshMapLayers();
    }

    /** Update the draft name, parameters or temporal settings and render the edited form.
     * Selecting Precipitation total rounds the visible period to whole UTC hours.
     * @param {Object} change Edited model choices, including the statistic or parameters.
     * @return {void}
     */
    editDraft(change) {
        if (!this.state.draft || this.state.submitting) return;
        this.#markSetupEdited();
        Object.assign(this.state.draft, change);
        if (change.reduction?.reducer === "precipitation_total") {
            const temporal = this.state.draft.temporal;
            temporal.startTime = snapTemporalHour(temporal.startTime);
            temporal.endTime = snapTemporalHour(temporal.endTime);
        }
        this.state.error = ""; this.render();
    }

    /** Load a chosen dataset without inheriting the map's displayed variable or date.
     * @param {string} key Dataset choice identity, or empty to clear it.
     * @return {Promise<void>} Completion after Catalog metadata is available or its error is displayed.
     */
    async chooseTemporalDataset(key) {
        const temporal = this.state.draft?.temporal;
        if (!temporal || this.state.submitting) return;
        this.temporalAbort?.abort(); this.temporalRevision += 1;
        Object.assign(temporal, {datasetKey: key, item: null, variable: "", choices: null, loading: false, error: "", datesError: ""});
        this.state.error = ""; this.render();
        if (key) await this.loadTemporalDates(undefined, true);
    }

    /** Choose a variable and its supported statistic, then load date guidance.
     * @param {string} variable Catalog variable identifier from the setup control.
     * @return {Promise<void>} Completion after monthly guidance or a visible discovery error.
     */
    async chooseTemporalVariable(variable) {
        const temporal = this.state.draft?.temporal;
        if (!temporal || this.state.submitting) return;
        Object.assign(temporal, {variable, choices: null, error: "", datesError: ""});
        this.configureTemporalVariable(this.state.draft);
        await this.loadTemporalDates();
    }

    /** Keep the selected statistic or choose Mean when the new variable does not support it.
     * Refreshing guidance and copying a saved run preserve their existing choices instead.
     * @param {Object} draft Current temporal model setup with its chosen variable.
     * @return {void}
     */
    configureTemporalVariable(draft) {
        const temporal = draft.temporal, variable = temporal.item.properties["cube:variables"][temporal.variable];
        const statistics = getTemporalStatistics(variable, temporal);
        if (statistics.length && !statistics.some(choice => choice.value === draft.reduction.reducer))
            draft.reduction.reducer = statistics[0].value;
    }

    /** Read one month's actual dates, optionally reloading the current Catalog metadata.
     * This guidance does not preflight the requested interval or submit a calculation.
     * Refresh preserves the chosen variable and period, including removed choices that
     * need the user's attention. Superseded replies cannot change a later draft.
     * @param {string} [month] UTC month to inspect; omission asks for the latest available month.
     * @param {boolean} [reloadItem=false] Whether to reload Catalog metadata before reading dates.
     * @return {Promise<void>} Completion after the guidance or read error is shown.
     */
    async loadTemporalDates(month, reloadItem = false) {
        const draft = this.state.draft, temporal = draft?.temporal;
        if (!temporal?.datasetKey || this.state.submitting) return;
        const source = temporal.datasets.find(value => temporalDatasetKey(value) === temporal.datasetKey);
        if (!source || source.available === false) return;
        this.temporalAbort?.abort(); const revision = ++this.temporalRevision;
        const abort = new AbortController(); this.temporalAbort = abort;
        const isCurrent = () => !this.destroyed && this.state.draft === draft && this.temporalRevision === revision;
        temporal.requestedMonth = month;
        temporal.loading = true; temporal.error = ""; temporal.datesError = ""; this.render();
        try {
            if (reloadItem) {
                const item = await this.getCatalogItem(source, abort.signal);
                if (!isCurrent()) return;
                temporal.item = item;
                if (!temporal.variable) {
                    const variables = Object.keys(item.properties["cube:variables"]);
                    if (variables.length === 1) {
                        temporal.variable = variables[0];
                        this.configureTemporalVariable(draft);
                    }
                }
            }
            const variable = temporal.item.properties["cube:variables"][temporal.variable];
            if (!variable) { temporal.choices = null; return; }
            try {
                const choices = await this.loadTemporalTimes(temporal.item, temporal.variable, month, abort.signal);
                if (isCurrent()) temporal.choices = choices;
            } catch (error) {
                if (isCurrent() && !abort.signal.aborted) {
                    temporal.choices = null;
                    temporal.datesError = `Available dates could not be loaded: ${error.message} You can still enter a period.`;
                }
            }
        } catch (error) {
            if (isCurrent()) temporal.error = `Couldn’t load this dataset. ${error.message}`;
        } finally { if (isCurrent()) { temporal.loading = false; this.render(); } }
    }

    /** Apply the covered period of the displayed availability group to the model inputs.
     * @return {void}
     */
    useTemporalMonth() {
        const temporal = this.state.draft?.temporal;
        if (!temporal?.choices?.times.length || this.state.submitting) return;
        const {times, interval_starts} = temporal.choices;
        Object.assign(temporal, observationPeriod(times[0], times.at(-1), temporal.item.properties["eolab:time_labels"], interval_starts));
        this.editDraft({});
    }

    /** Choose the source of an analysis area and refresh the setup controls.
     * @param {string} name Input name declared by the recipe.
     * @param {string} mode Area source chosen in the setup form.
     * @return {void}
     */
    chooseArea(name, mode) {
        const draft = this.state.draft; if (!draft || this.state.submitting) return;
        this.#markSetupEdited();
        const input = draft.inputs[name];
        if (input.filterEditing) this.closeVectorFilter();
        this.vectorSelectionRequests.get(name)?.abort(); this.vectorSelectionRequests.delete(name); input.selecting = false;
        input.areaMode = mode;
        input.vectorInfo = null; input.vectorKey = ""; input.selectionError = ""; this.state.error = "";
        if (mode === "whole") input.area = {kind: "wholeRaster"};
        else if (mode === "captured") input.area = structuredClone(input.capturedArea);
        else if (["viewport", "samplingArea", "mapPolygons"].includes(mode)) { this.refreshMapArea(); return; }
        else input.area = null;
        this.#refreshEditedInputs();
    }

    /** Refresh a map-linked setup from composition's latest area and viewport.
     * Called after map changes and immediately before Run. Pending submissions,
     * duplicated fixed areas and explicitly selected vector views remain unchanged.
     * @return {void}
     */
    refreshMapArea() {
        const draft = this.state.draft;
        if (!draft || this.destroyed || this.state.page !== "setup" || this.state.submitting || this.state.pending) return;
        const context = this.getContext();
        for (const input of Object.values(draft.inputs)) {
            if (!["viewport", "samplingArea", "mapPolygons"].includes(input.areaMode)) continue;
            input.area = null; input.selectionError = "";
            try {
                if (input.areaMode === "viewport") {
                    input.area = modelViewportArea(context.viewportBounds);
                    input.areaDescription = "Visible map area";
                } else {
                    const kinds = input.areaMode === "samplingArea" ? ["selectedArea", "samplingBox"] : ["polygonArea"];
                    if (!kinds.includes(context.area?.kind)) throw new Error(input.areaMode === "samplingArea"
                        ? "Open Histogram on the toolbar and choose Sampling box. Click the map to set the box, then choose Tools → Resume tool setup. If Histogram is unavailable, choose another area."
                        : "Choose a drawing on the map for this analysis.");
                    input.area = modelAreaInput(context.area);
                    input.areaDescription = input.areaMode === "samplingArea" ? "Sampling box" : "Drawn polygons";
                }
            } catch (error) { input.selectionError = error.message; }
        }
        this.render();
    }

    /** Read a vector view's current filter and show any feature-selection failure in setup.
     * @param {string} name Input name declared by the recipe.
     * @param {string} key Choice-list identity, or empty to clear the choice.
     * @return {Promise<void>}
     */
    async chooseVector(name, key) {
        try { await this.selectVectorFeatures(name, key); }
        catch { /* The selection owner has already put the failure in setup. */ }
    }

    /** Read matching features and commit their predicate only after a successful selection.
     * Failed candidate edits preserve the previous selection while its calculated
     * fields still match. Changed view filters or formulas invalidate the old area
     * until its replacement has been read successfully.
     * @param {string} name Input name declared by the recipe.
     * @param {string} key Map view identity from the vector choice list.
     * @param {Object|null} [filter=null] Candidate edited filter, otherwise the view's current filter.
     * @return {Promise<Object|null>} Reviewed selection, or null for a cleared or superseded request.
     * @throws {Error} If reading or validating the selected features fails.
     */
    async selectVectorFeatures(name, key, filter = null) {
        const draft = this.state.draft;
        if (!draft) return null;
        const input = draft.inputs[name];
        const source = input.vectors.find(value => value.key === key);
        if (input.vectorKey !== key) { if (input.filterEditing) this.closeVectorFilter(); input.mapFilterMessage = ""; }
        this.vectorSelectionRequests.get(name)?.abort(); this.vectorSelectionRequests.delete(name);
        const sameCalculatedFields = JSON.stringify(input.area?.selection?.calculatedFields ?? []) ===
            JSON.stringify(source?.calculatedFields ?? []);
        const previous = input.vectorKey === key &&
            (filter !== null ? sameCalculatedFields : vectorAreaInputsEqual(input.area?.selection, source))
            ? {area: input.area, info: input.vectorInfo} : {area: null, info: null};
        input.vectorKey = source ? key : ""; input.area = source ? previous.area : null; input.vectorInfo = source ? previous.info : null; input.selectionError = "";
        if (!source) { input.selecting = false; this.render(); return null; }
        const abort = new AbortController(); this.vectorSelectionRequests.set(name, abort);
        const isCurrent = () => this.vectorSelectionRequests.get(name) === abort && this.state.draft === draft;
        input.selecting = true; this.render();
        try {
            const area = filter === null && source.featureCounts ? {selection: source.selection, ...source.featureCounts} :
                await this.prepareVector({...structuredClone(source), filter: structuredClone(filter ?? source.filter)}, abort.signal);
            if (!isCurrent()) return null;
            if (abort.signal.aborted) {
                input.area = previous.area; input.vectorInfo = previous.info; return null;
            }
            input.area = area.matched ? {kind: "catalogSelection", selection: area.selection} : null;
            if (!area.matched) input.selectionError = "No features match. Add a feature or change the layer filter.";
            input.vectorInfo = {label: source.label, matched: area.matched, total: area.total};
            if (filter !== null) void this.updateMapFilter(source, area, draft, name, abort);
            else input.mapFilterMessage = "";
            return area;
        } catch (error) {
            if (!isCurrent()) return null;
            input.area = previous.area; input.vectorInfo = previous.info;
            if (abort.signal.aborted) return null;
            input.selectionError = `${error.message}${previous.area ? " The previous selection is unchanged." : ""}`;
            throw error;
        } finally { if (isCurrent()) { input.selecting = false; this.render(); } }
    }

    /** Share a checked selection with its vector view and report rendering separately.
     * @param {Object} source Chosen vector view and its Catalog or uploaded source identity.
     * @param {Object} area Checked source predicate and exact feature counts.
     * @param {Object} draft Setup that requested this change.
     * @param {string} name Input whose selected filter changed.
     * @param {AbortController} request Selection request, used to ignore obsolete display feedback.
     * @return {Promise<void>}
     */
    async updateMapFilter(source, area, draft, name, request) {
        const input = draft.inputs[name];
        input.mapFilterMessage = "Updating the map filter…"; this.render();
        let message;
        try {
            const applied = await this.applyMapFilter(structuredClone(source), structuredClone(area));
            if (!applied) this.refreshMapLayers();
            message = applied ? "Filter applied to the map layer." : "The map filter changed before this update finished.";
        } catch (error) { message = `Features selected for this tool. Could not update the map filter: ${error.message}`; }
        if (this.state.draft === draft && this.vectorSelectionRequests.get(name) === request) {
            input.mapFilterMessage = message; this.render();
        }
    }

    /** Open the rule editor inside model setup, using fields already supplied by Map contents.
     * Editing is available while the initial geometry check runs. Applying rules
     * checks the selection, then updates the map separately without submitting a run.
     * @param {string} name Input whose vector filter will be edited.
     * @return {Promise<void>}
     */
    async openVectorFilter(name) {
        const draft = this.state.draft;
        if (!draft) return;
        const input = draft.inputs[name];
        const source = input.vectors.find(value => value.key === input.vectorKey);
        if (!source || input.filterEditing || this.state.submitting) return;
        this.closeVectorFilter();
        const key = input.vectorKey, openingRequest = this.vectorSelectionRequests.get(name);
        const isCurrent = () => !this.destroyed && this.state.draft === draft && this.state.page === "setup" &&
            input.areaMode === "vector" && input.vectorKey === key && !this.state.submitting;
        input.filterOpening = true; input.filterEditing = true; this.state.error = ""; this.render();
        try {
            await this.editVectorFilter({host: this.view.getVectorFilterHost(name), source: structuredClone(source),
                filter: structuredClone(input.area?.selection?.filter ?? source.filter), isCurrent: () => isCurrent() && this.state.active,
                apply: candidate => {
                    if (!isCurrent()) throw new Error("This tool setup changed. Open its filter again.");
                    this.#markSetupEdited();
                    return this.selectVectorFeatures(name, key, candidate);
                },
                complete: () => { if (isCurrent()) { input.filterEditing = false; this.render(); } },
                cancel: () => {
                    if (!isCurrent()) return;
                    if (this.vectorSelectionRequests.get(name) !== openingRequest) this.vectorSelectionRequests.get(name)?.abort();
                },
                close: () => {
                    if (!isCurrent()) return;
                    if (this.vectorSelectionRequests.get(name) !== openingRequest) this.vectorSelectionRequests.get(name)?.abort();
                    input.filterEditing = false; this.render();
                },
            });
        } catch (error) {
            if (isCurrent()) { input.filterEditing = false; this.state.error = `Could not open the vector filter: ${error.message}`; }
        } finally { input.filterOpening = false; this.render(); }
    }

    /** Offer each raster once and count it as visible when any map copy is visible.
     * Name time series by dataset, including map aliases but excluding the displayed observation.
     * Number identical names by original identity so reordering the map preserves the choices.
     * A restored layer can precede its run's history page. When the run is known,
     * use its status and expiry without adding its other files to the picker.
     * @return {Object} Map inputs, eligible rasters and their sorted layer names and visible counts keyed by source.
     * @throws {TypeError} If a map raster has an invalid identity.
     */
    inputContext() {
        const context = this.getContext();
        const rasters = new Map();
        const rasterCopies = new Map();
        for (const source of context.rasters ?? []) {
            const key = modelSourceKey(source);
            let choice = source;
            if (source.kind === "runArtifact") {
                if (this.unavailableRunIds.has(source.jobId)) continue;
                const run = this.runSnapshots.get(source.jobId);
                if (run && !isRunRasterAvailable(run, source.artifactId)) continue;
                if (run) choice = {...source, expiresAt: run.expiresAt};
            }
            rasters.set(key, choice);
            if (!rasterCopies.has(key)) rasterCopies.set(key, {mapNames: [], visibleCount: 0});
            const copies = rasterCopies.get(key);
            copies.mapNames.push(source.label);
            if (source.visible) copies.visibleCount++;
        }
        for (const [key, {mapNames, visibleCount}] of rasterCopies) {
            if (mapNames.length === 1) continue;
            mapNames.sort();
            const source = rasters.get(key);
            rasters.set(key, {...source, label: source.sourceName || mapNames[0], visible: visibleCount > 0});
        }
        for (const [key, label] of getNumberedRasterLabels(rasters)) rasters.set(key, {...rasters.get(key), label});
        const temporalDatasets = new Map();
        for (const dataset of context.temporalDatasets ?? []) {
            const names = [dataset.label, ...(dataset.mapNames ?? [])].sort();
            temporalDatasets.set(temporalDatasetKey(dataset), {...dataset, label: rasterInputName(dataset, names)});
        }
        for (const [key, label] of getNumberedRasterLabels(temporalDatasets)) temporalDatasets.get(key).label = label;
        return {...context, rasters: [...rasters.values()], rasterCopies, temporalDatasets: [...temporalDatasets.values()]};
    }

    /** Look up current input names for calculation settings in run and layer details.
     * @return {Map<string,string>} Names shown in setup, keyed by original raster identity.
     * @throws {TypeError} If a map raster has an invalid identity.
     */
    mapRasterNames() {
        return new Map(this.inputContext().rasters.map(source => [modelSourceKey(source), source.label]));
    }

    /** Refresh map choices and recheck live vector inputs when their filter or formulas change.
     * Drawn layer choices read the latest committed shapes matching the layer filter.
     * A live Raster clip group resolves its member views and their current selections.
     * Captured run areas and accepted submissions retain their original filters and formulas.
     * Removed live inputs must be added to the map again or replaced before a new run.
     * @return {void}
     */
    refreshMapLayers() {
        const draft = this.state.draft;
        if (!draft || this.destroyed || this.state.submitting || this.state.pending) return;
        const context = this.inputContext();
        if (draft.temporal) {
            draft.temporal.datasets = structuredClone(context.temporalDatasets ?? []);
            const selected = draft.temporal.datasets.find(source => temporalDatasetKey(source) === draft.temporal.datasetKey);
            if (draft.temporal.datasetKey && (!selected || selected.available === false)) {
                this.temporalAbort?.abort(); this.temporalRevision += 1;
                draft.temporal.loading = false;
                if (!selected) Object.assign(draft.temporal, {datasetKey: "", item: null, choices: null,
                    error: "Add the temporal dataset to Map layers, or choose another dataset."});
            }
        }
        draft.sources = structuredClone(context.rasters ?? []);
        draft.rasterCopies = context.rasterCopies;
        for (const {state, field, optional} of getModelRasterFields(draft)) {
            const selected = state[field];
            state[field] = draft.sources.find(source => selected && modelSourceKey(source) === modelSourceKey(selected)) ?? null;
            if (!state[field] && selected && (optional || selected.kind)) {
                state[field] = {...selected, available: false,
                    label: selected.label ?? (selected.kind === "uploadedRaster" ? "Uploaded raster" :
                        selected.collectionId ? `${selected.collectionId} / ${selected.itemId}` : "Raster from original run")};
            }
        }
        for (const [name, input] of Object.entries(draft.inputs)) {
            const definition = draft.model.inputs[name], type = definition.type;
            const handler = getModelInputHandler(definition);
            if (handler) { handler.refresh(input, definition, context); continue; }
            if (!isModelSpatialInput(type)) continue;
            const previous = input.vectors.find(source => source.key === input.vectorKey);
            input.vectors = structuredClone(eligibleVectorSources({geometry: "polygon"}, context.vectors ?? []));
            const selected = input.vectors.find(source => source.key === input.vectorKey);
            if (input.vectorKey && !selected) {
                if (input.filterEditing) this.closeVectorFilter();
                this.vectorSelectionRequests.get(name)?.abort(); this.vectorSelectionRequests.delete(name);
                input.vectorKey = ""; input.area = null; input.vectorInfo = null; input.selecting = false;
                input.selectionError = "Add the vector dataset to Map layers, or choose another dataset.";
            } else if (input.areaMode === "vector" && selected &&
                (JSON.stringify(previous?.featureCounts) !== JSON.stringify(selected.featureCounts) ||
                !vectorAreaInputsEqual(previous, selected) && !vectorAreaInputsEqual(input.area?.selection, selected))) {
                void this.chooseVector(name, selected.key);
            }
        }
        this.render();
    }

    /** Start an allowed model or retry its unconfirmed request with the original ID and inputs.
     * Bind vector sources after capturing the whole setup. Release temporary
     * inputs when preparation fails or admission is rejected. Accepted and uncertain
     * requests keep their references for the input store's ordinary lifetime.
     * @param {boolean} [retry=false] Retry the saved immutable request.
     * @return {Promise<void>}
     */
    async submit(retry = false) {
        if (this.state.submitting || this.state.pending && !retry) return;
        const draft = this.state.draft; const revision = this.revision;
        const model = retry ? this.state.pending?.model : draft?.model;
        if (!model || !this.#allowsModel(model.id)) return;
        const recoveryKey = this.#recoveryKey(model.id);
        const capturedInputIds = [];
        let attachmentIds = retry ? this.pendingInputIds : [];
        this.state.error = "";
        try {
            if (!retry && Object.values(draft.inputs).some(input => input.filterEditing)) throw new Error("Apply or close the filter before running the tool.");
            if (!retry) { this.refreshMapLayers(); this.refreshMapArea(); }
            const submission = retry ? this.state.pending : captureModelSubmission(draft, this.newId());
            if (!submission) return;
            if (!this.storage) throw new Error("Enable session storage in this browser to run the tool.");
            const wait = retry ? {buttonLabel: "Confirming run…", message: `Confirming whether “${submission.label}” started…`}
                : draft.integration?.describeSubmissionWait?.(draft, {sourceKey: modelSourceKey, describeFilter: describeModelFilter})
                    ?? {buttonLabel: "Starting run…", message: `Starting run “${submission.label}”…`};
            if (!retry && this.bindVectorInputs) {
                const isCurrent = () => !this.destroyed && revision === this.revision && draft === this.state.draft;
                const capture = this.bindVectorInputs(submission.inputs, id => capturedInputIds.push(id), isCurrent);
                if (capture) {
                    this.state.submissionWait = {buttonLabel: "Saving drawn polygons…", message: `Saving drawn polygons for “${submission.label}”…`};
                    this.state.submitting = true; this.render();
                    await capture;
                    if (!isCurrent()) return;
                }
            }
            const serialized = JSON.stringify(submission);
            if (new TextEncoder().encode(serialized).length > 256 * 1024) throw new Error("The inputs exceed 256 KiB. Reduce the size of the inputs.");
            if (!retry) {
                this.storage.setItem(recoveryKey, capturedInputIds.length
                    ? JSON.stringify({...submission, attachmentIds: capturedInputIds}) : serialized);
                attachmentIds = capturedInputIds.splice(0);
                this.pendingInputIds = attachmentIds;
            }
            this.state.pending = submission; this.state.submitting = true; this.state.submissionWait = wait; this.render();
            const job = await this.api.submitModelRun(submission, attachmentIds);
            this.state.submissionWait = null;
            this.discardVectorInputs(attachmentIds);
            this.#finishRecovery(recoveryKey);
            if (!retry && this.state.draft === draft) {
                this.state.setupOpen = false;
                this.#setupEdited = false;
            }
            this.rememberRun(job); this.jobs.accept(job);
            if (revision === this.revision) await this.showRun(job.jobId);
        } catch (error) {
            // A definite rejection allows editing. Transport/5xx failures retain
            // the exact request because the server may already have accepted it.
            if (error instanceof ProcessingRequestError && error.status >= 400 && error.status < 500) {
                this.discardVectorInputs(attachmentIds);
                this.#finishRecovery(recoveryKey);
            }
            if (revision === this.revision && !this.destroyed)
                this.state.error = error.message;
        } finally {
            this.discardVectorInputs(capturedInputIds);
            this.state.submissionWait = null; this.state.submitting = false; this.render();
        }
    }

    /** Remove a settled retry and offer the next permitted request, if any.
     * @param {string} key Tab storage slot of the completed or definitely rejected request.
     * @return {void}
     */
    #finishRecovery(key) {
        try { this.storage?.removeItem(key); } catch { /* Retrying the same request ID is idempotent. */ }
        this.#restorePendingSubmission(key);
    }

    /** Release vector inputs captured by this tab after an abandoned or rejected submission.
     * The pending input store expires abandoned documents if local cleanup fails.
     * @param {string[]} ids Private input IDs created by this controller.
     * @return {void}
     */
    discardVectorInputs(ids) {
        for (const id of ids) void this.api.discardVectorInput(id).catch(() => {});
    }

    /** Observe active jobs and the runs shown in the current detail or setup form.
     * A status response updates one job. A view or input change reconciles previously
     * tracked jobs with the new selection and reschedules the shared observer.
     * @param {string|null} [changedJobId=null] Run whose status just arrived, or null after a UI change.
     * @return {void}
     */
    #updateRunTracking(changedJobId = null) {
        const {active, page, draft, selectedRun} = this.state;
        const visibleRunIds = new Set();
        if (active && page === "run" && selectedRun) visibleRunIds.add(selectedRun);
        if (active && page === "setup" && draft) {
            for (const {jobId: id} of getModelRasterSources(draft)) {
                if (this.runSnapshots.has(id)) visibleRunIds.add(id);
            }
        }
        const affectedIds = changedJobId === null ? new Set([...this.tracked, ...visibleRunIds]) : [changedJobId];
        for (const id of affectedIds) {
            if (visibleRunIds.has(id) || ACTIVE_JOB_STATES.has(this.runSnapshots.get(id)?.status)) {
                this.jobs.tracked.add(id); this.tracked.add(id);
            } else {
                this.jobs.tracked.delete(id); this.tracked.delete(id);
            }
        }
        if (changedJobId === null) this.jobs.schedule();
    }

    /** Retain an authoritative run, notify map output consumers and order the visible history.
     * @param {Object} job Authoritative run status.
     * @return {void}
     */
    rememberRun(job) {
        if (job.operation !== "model.run.v1" || this.unavailableRunIds.has(job.jobId)) return;
        const previous = this.runSnapshots.get(job.jobId);
        if (job === previous && job.status === "deleted" && !job.deletionUndo) return;
        if (previous && (previous.updatedAt > job.updatedAt || previous.status === "deleted" && job.status !== "deleted" && previous.updatedAt === job.updatedAt)) return;
        this.runSnapshots.set(job.jobId, job);
        this.rememberDeletion(job);
        this.onRunChange(job);
        this.habitatInputMaps.observe(job);
        if (job.status === "deleted") this.#closeUnavailableRun(job.jobId);
        this.#updateRunTracking(job.jobId);
        this.state.runs = [...this.runSnapshots.values()].filter(value => value.status !== "deleted")
            .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.jobId.localeCompare(a.jobId));
    }

    /** Apply observed progress without editing the current setup.
     * @return {void}
     */
    observeJobs() {
        for (const job of this.jobs.jobs) if (job.operation === "model.run.v1") this.rememberRun(job);
        this.refreshMapLayers();
        this.state.observationError = this.jobs.error; this.render();
    }

    /** Close the details of a deleted or pruned run and ignore its outstanding reads.
     * @param {string} id Run ID confirmed unavailable to this browser.
     * @return {void}
     */
    #closeUnavailableRun(id) {
        if (this.state.selectedRun !== id) return;
        this.revision += 1;
        this.state.selectedRun = null; this.state.invocation = null; this.state.invocationError = "";
        this.state.yaml = null; this.state.deleteConfirmation = null;
        if (this.state.page === "run") {
            this.state.page = "runs";
            this.render();
            if (this.state.active) this.view.focusPage("runs");
        }
    }

    /** Check retained runs missing from a history page before updating their status or removing them.
     * Only the session's status response can distinguish a deleted run, pruned metadata, and a
     * run that is still available on another page. Preserve newer local changes during either read.
     * @param {Map<string,Object>} unlisted Snapshots displayed before the history request, excluding listed IDs.
     * @param {()=>boolean} isCurrent Whether the history refresh or deletion count still owns this response.
     * @return {Promise<void>} Completion after any confirmed changes reach the model and shared jobs views.
     * @throws {Error} If the status request fails. The caller presents a retry message.
     */
    async #recheckUnlistedRuns(unlisted, isCurrent) {
        const ids = [...unlisted.keys()].filter(id => this.runSnapshots.get(id) === unlisted.get(id));
        if (!ids.length) return;
        const {jobs, unavailableJobIds} = await this.api.readJobStatuses(ids);
        if (!isCurrent()) return;
        const updates = jobs.filter(job => {
            const previous = unlisted.get(job.jobId);
            return this.runSnapshots.get(job.jobId) === previous &&
                (job.status !== previous.status || job.updatedAt !== previous.updatedAt);
        });
        for (const id of unavailableJobIds) {
            if (this.runSnapshots.get(id) !== unlisted.get(id)) continue;
            this.unavailableRunIds.add(id);
            this.runSnapshots.delete(id);
            this.#closeUnavailableRun(id);
            this.#updateRunTracking(id);
        }
        if (unavailableJobIds.length) this.state.runs = this.state.runs.filter(job => !this.unavailableRunIds.has(job.jobId));
        for (const job of updates) this.jobs.accept(job);
    }

    /** Load a model history page or refresh all runs already displayed in this browser.
     * @param {"latest"|"refresh"|"more"} [action="latest"] Open the newest page, check all displayed runs, or append an older page.
     * @return {Promise<void>} Completion after history, confirmed removals, or a retry message appears.
     */
    async loadRuns(action = "latest") {
        if (this.state.historyLoading) return;
        const revision = ++this.historyRevision;
        const isCurrent = () => revision === this.historyRevision && !this.destroyed;
        const retained = this.state.runs;
        this.state.historyLoading = true; this.state.historyError = ""; this.state.clearRunsMessage = ""; this.render();
        try {
            const page = await this.api.listModelRuns(action === "more" ? this.state.nextCursor : null);
            if (!isCurrent()) return;
            for (const job of page.jobs) {
                const current = this.runSnapshots.get(job.jobId);
                if (!current || current.updatedAt <= job.updatedAt) this.rememberRun(job);
            }
            this.state.nextCursor = page.nextCursor; this.jobs.schedule();
            if (action === "refresh" || (action === "latest" && page.nextCursor === null)) {
                const unlisted = new Map(retained.map(job => [job.jobId, job]));
                for (const job of page.jobs) unlisted.delete(job.jobId);
                await this.#recheckUnlistedRuns(unlisted, isCurrent);
            }
        } catch (error) { this.state.historyError = `Data tool runs unavailable: ${error.message}`; }
        finally { this.state.historyLoading = false; this.refreshMapLayers(); this.render(); }
    }

    /** Count finished runs across this session's history before offering to delete those exact runs.
     * Dismissing the dialog discards the count, including any pages still arriving.
     * @return {Promise<void>} Completion when the confirmation, empty history or read error is displayed.
     */
    async requestClearFinishedRuns() {
        if (this.destroyed || !this.state.active || this.state.page !== "runs" || this.state.clearRunsConfirmation) return;
        /** @type {FinishedRunDeletion} */
        const confirmation = {remainingRunIds: null, total: 0, deleting: false, error: ""};
        this.state.clearRunsConfirmation = confirmation;
        this.state.clearRunsMessage = ""; this.state.historyError = ""; this.render();
        const finishedRunIds = new Set();
        const unlisted = new Map(this.state.runs.map(job => [job.jobId, job]));
        const isCurrent = () => !this.destroyed && this.state.clearRunsConfirmation === confirmation;
        let cursor = null;
        try {
            do {
                const page = await this.api.listModelRuns(cursor);
                if (!isCurrent()) return;
                for (const job of page.jobs) {
                    unlisted.delete(job.jobId);
                    if (!ACTIVE_JOB_STATES.has(job.status)) finishedRunIds.add(job.jobId);
                }
                cursor = page.nextCursor;
            } while (cursor);
            await this.#recheckUnlistedRuns(unlisted, isCurrent);
            if (!isCurrent()) return;
            if (finishedRunIds.size) {
                confirmation.remainingRunIds = finishedRunIds;
                confirmation.total = finishedRunIds.size;
            } else {
                this.state.clearRunsConfirmation = null;
                this.state.clearRunsMessage = "There are no finished runs to delete.";
            }
        } catch (error) {
            if (this.destroyed || this.state.clearRunsConfirmation !== confirmation) return;
            this.state.clearRunsConfirmation = null;
            this.state.historyError = `Couldn’t list all finished runs. ${error.message}`;
        }
        this.render();
    }

    /** Permanently delete the confirmed runs and update their outputs through the shared job observer.
     * Failed requests stay in the confirmation so a retry targets only the outstanding runs.
     * @return {Promise<void>} Completion after refreshing history or showing the remaining deletion count.
     */
    async deleteFinishedRuns() {
        const confirmation = this.state.clearRunsConfirmation;
        if (!confirmation?.remainingRunIds?.size || confirmation.deleting || this.destroyed) return;
        confirmation.deleting = true; confirmation.error = ""; this.render();
        for (const id of confirmation.remainingRunIds) {
            try {
                const job = await this.api.deleteModelRun(id, {offerUndo: false});
                if (this.destroyed) return;
                confirmation.remainingRunIds.delete(id);
                this.jobs.accept(job);
            } catch (error) {
                if (this.destroyed) return;
                confirmation.error ||= error.message;
            }
        }
        confirmation.deleting = false;
        if (!confirmation.remainingRunIds.size) {
            this.state.clearRunsConfirmation = null;
            await this.loadRuns();
            const total = confirmation.total;
            this.state.clearRunsMessage = total === 1 ? "Deleted 1 finished run and its results." : `Deleted ${total} finished runs and their results.`;
        }
        this.render();
    }

    /** Show a run's current status and actions as soon as its status arrives.
     * Load its saved setup concurrently and apply both replies only to the open run.
     * @param {string} id Session-owned model run to open.
     * @return {Promise<void>} Completion after the saved inputs or a read error are shown,
     * or after the run is superseded.
     */
    async showRun(id) {
        if (this.runSnapshots.get(id)?.status === "deleted") { this.navigate("runs"); return; }
        this.closeVectorFilter();
        const revision = ++this.revision;
        const previous = this.state.selectedRun;
        if (previous && !ACTIVE_JOB_STATES.has(this.runSnapshots.get(previous)?.status)) {
            this.jobs.tracked.delete(previous); this.tracked.delete(previous);
        }
        this.state.selectedRun = id; this.state.page = "run"; this.state.invocation = null; this.state.invocationError = "";
        this.state.deleteConfirmation = null;
        this.state.error = ""; this.state.yaml = null; this.jobs.tracked.add(id); this.tracked.add(id); this.jobs.schedule();
        this.render(); this.view.focusPage();
        try {
            const jobRequest = this.api.getJob(id);
            const savedInputsRequest = this.api.readModelInvocation(id).catch(error => ({readError: error.message}));
            const job = await jobRequest;
            if (revision !== this.revision || this.destroyed) return;
            this.rememberRun(job);
            this.render();
            const invocation = await savedInputsRequest;
            if (revision !== this.revision || this.destroyed) return;
            if (invocation.readError) this.state.invocationError = invocation.readError;
            else {
                this.state.invocation = invocation;
                this.state.maskNames = new Map();
                this.state.rasterNames = this.mapRasterNames();
                this.state.sourceDatasets = null;
                void this.loadRunRasterNames(invocation, revision);
            }
        } catch (error) { if (revision === this.revision) this.state.invocationError = `This run is unavailable: ${error.message}`; }
        this.render();
        void this.loadRunDatasetLabels(revision);
    }

    /** Update the open run with Catalog and private input names as they arrive.
     * @param {Object} invocation Run setup with distinct source identities.
     * @param {number} revision Navigation revision that opened this run.
     * @return {Promise<void>} Completion of upload naming. Catalog titles load independently.
     */
    async loadRunRasterNames(invocation, revision) {
        void loadSourceDatasets(invocation.datasets, this.getCatalogItem).then(items => {
            if (revision !== this.revision || this.destroyed) return;
            this.state.sourceDatasets = items;
            this.render();
        });
        const names = await this.loadMaskNames(invocation.inputs);
        if (revision !== this.revision || this.destroyed || !names.size) return;
        this.state.maskNames = names;
        this.render();
    }

    /** Look up this browser's available raster masks for run or layer details.
     * @param {Object} inputs Saved calculation inputs, including formula and habitat layers.
     * @param {AbortSignal} [signal] Cancel an upload inventory read when layer details close.
     * @return {Promise<Map<string,string>>} Display names by upload ID. Missing entries keep the saved ID suffix.
     */
    async loadMaskNames(inputs, signal) {
        const ids = new Set();
        for (const value of Object.values(inputs)) {
            const rows = [value, ...(value?.layers ?? []), ...(value?.predictors ?? []), ...(value?.responses ?? [])];
            for (const row of rows) {
                const source = row?.source ?? row;
                if (source?.kind === "uploadedRaster") ids.add(source.uploadId);
            }
        }
        if (!ids.size || !this.listUploads) return new Map();
        try {
            const {uploads} = await this.listUploads(signal);
            const masks = uploads.filter(file => file.kind === "raster");
            const choices = new Map();
            for (const file of masks) {
                if (!ids.has(file.id)) continue;
                const repeated = masks.some(other => other.id !== file.id && other.name === file.name);
                const label = repeated ? `${file.name} · uploaded ${new Date(file.created_at).toLocaleString()}` : file.name;
                choices.set(file.id, {label});
            }
            // Two uploads can have the same name and displayed timestamp.
            const numbered = getNumberedRasterLabels(choices);
            return new Map([...choices].map(([id, {label}]) => [id, numbered.get(id) ?? label]));
        } catch {
            // Unavailable private names must not hide the rest of the saved calculation.
            return new Map();
        }
    }

    /** Add optional display names after the saved run's exact inputs are visible.
     * Successful labels are reused for this controller's lifetime; they never
     * determine a historical run's membership. Failed reads leave saved IDs visible.
     * @param {number} revision Navigation revision that opened the run.
     * @return {Promise<void>} Completion after current labels render or an obsolete/failed read is ignored.
     */
    async loadRunDatasetLabels(revision) {
        const invocation = this.state.invocation;
        if (revision !== this.revision || this.destroyed || !invocation || this.state.habitatDatasetLabels !== null) return;
        const usesEarthEngine = Object.entries(invocation.model.definition.inputs).some(([name, input]) =>
            input.type === "habitat_stack" && invocation.inputs[name].kind === "earthEngine");
        if (!usesEarthEngine) return;
        try {
            const options = await this.api.getHabitatEarthEngineOptions();
            if (revision !== this.revision || this.destroyed) return;
            this.state.habitatDatasetLabels = new Map(options.datasets.flatMap(dataset => [
                [dataset.id, dataset.label], ...Object.values(dataset.inputsByRole).flat().map(band => [band.id, band.variable]),
            ]));
            this.render();
        } catch {
            // Display names are optional; the saved dataset IDs already identify the inputs.
        }
    }

    /** Show an action's progress and outcome with its run, including after navigation.
     * A run accepts one action at a time. Other runs can accept actions independently.
     * @param {string|null} id Selected run receiving the request.
     * @param {keyof typeof RUN_ACTION_FEEDBACK} action Action shown while the request is pending.
     * @param {()=>Promise<string|void>} perform Apply the server response and optionally return a success message.
     * @return {Promise<boolean>} Whether the requested action succeeded.
     */
    async #performRunAction(id, action, perform) {
        if (!id || this.#runActions.get(id)?.pending) return false;
        const feedback = {pending: action, message: RUN_ACTION_FEEDBACK[action].pending, error: ""};
        this.#runActions.set(id, feedback);
        this.state.error = ""; this.render();
        try {
            feedback.message = await perform() ?? "";
            return true;
        } catch (error) {
            feedback.message = "";
            feedback.error = `${RUN_ACTION_FEEDBACK[action].failure}: ${error.message}`;
            return false;
        } finally {
            feedback.pending = null;
            if (!feedback.message && !feedback.error) this.#runActions.delete(id);
            this.render();
        }
    }

    /** Request cancellation and show its progress or failure with the selected run.
     * @return {Promise<void>} Completion after the shared observer updates or the request fails.
     */
    async cancelRun() {
        const id = this.state.selectedRun;
        await this.#performRunAction(id, "cancel", async () => {
            const job = await this.jobs.action(id, "cancel");
            if (job) this.rememberRun(job);
        });
    }

    /** Ask for confirmation before deleting the selected run and every output.
     * @return {void}
     */
    requestRunDeletion() {
        const job = this.runSnapshots.get(this.state.selectedRun);
        if (!job || this.#runActions.get(job.jobId)?.pending || ACTIVE_JOB_STATES.has(job.status) || job.status === "deleted") return;
        this.#runActions.delete(job.jobId);
        this.state.deleteConfirmation = job.jobId; this.render();
        this.view.focusDeleteConfirmation?.();
    }

    /** Renew the selected run without changing another run if navigation changes.
     * @return {Promise<void>} Completion after renewal or visible failure.
     */
    async renewRun() {
        const id = this.state.selectedRun;
        await this.#performRunAction(id, "renew", async () => {
            const job = await this.api.renewModelRun(id);
            this.jobs.accept(job); this.rememberRun(job); this.refreshMapLayers();
            return `Results kept until ${new Date(job.expiresAt).toLocaleString()}.`;
        });
    }

    /** Rename the selected run and refresh its existing output labels through composition.
     * @param {string} label New user-entered name without the creation timestamp.
     * @return {Promise<boolean>} Whether renaming succeeded, allowing the view to close its editor.
     */
    async renameRun(label) {
        const id = this.state.selectedRun;
        return this.#performRunAction(id, "rename", async () => {
            const nameError = modelRunNameError(label);
            if (nameError) throw new Error(nameError);
            const job = await this.api.renameModelRun(id, label.trim());
            this.jobs.accept(job); this.rememberRun(job); this.refreshMapLayers();
            if (this.state.selectedRun === id) {
                const current = this.runSnapshots.get(id);
                if (this.state.invocation) this.state.invocation = {...this.state.invocation, label: current.name};
            }
            return "Run renamed.";
        });
    }

    /** Delete the confirmed run and offer server-backed Undo for four seconds.
     * @return {Promise<void>} Completion after deletion or visible failure.
     */
    async deleteRun() {
        const id = this.state.deleteConfirmation;
        if (!id || id !== this.state.selectedRun) return;
        await this.#performRunAction(id, "delete", async () => {
            const layers = this.captureRunLayers(id);
            const job = await this.api.deleteModelRun(id);
            this.jobs.accept(job); this.rememberRun(job);
            const notice = this.deletions.get(id);
            if (notice) notice.layers = layers;
            this.refreshMapLayers();
        });
    }

    /** Keep one Undo notice per deletion, using only the server's original deadline.
     * @param {Object} job Authoritative model run, possibly deleted.
     * @return {void}
     */
    rememberDeletion(job) {
        const offer = job.status === "deleted" ? job.deletionUndo : null;
        if (offer && Date.parse(offer.expiresAt) > Date.now()) {
            const previous = this.deletions.get(job.jobId);
            if (previous?.deletionId !== offer.deletionId) this.deletions.set(job.jobId,
                {jobId: job.jobId, label: job.label, ...offer, busy: false, layers: []});
        } else this.deletions.delete(job.jobId);
        this.scheduleDeletions();
    }

    /** Remove expired notices and save only identities needed to recover offers after reload.
     * Server cleanup owns the deadline; browser timers never extend file lifetime.
     * @return {void}
     */
    scheduleDeletions() {
        this.clock.clearTimeout(this.deletionTimer);
        for (const [id, notice] of this.deletions) {
            if (Date.parse(notice.expiresAt) <= Date.now()) this.deletions.delete(id);
        }
        try {
            if (this.deletions.size) this.storage?.setItem(DELETIONS_KEY, JSON.stringify([...this.deletions.values()]
                .map(({jobId, expiresAt}) => ({jobId, expiresAt}))));
            else this.storage?.removeItem(DELETIONS_KEY);
        } catch { /* The current notice still works when tab storage is unavailable. */ }
        if (this.deletions.size && !this.destroyed) this.deletionTimer = this.clock.setTimeout(() => {
            this.scheduleDeletions(); this.render();
        }, Math.max(1, Math.min(...[...this.deletions.values()].map(value => Date.parse(value.expiresAt))) - Date.now()));
    }

    /** Recover unexpired Undo offers from the server after this tab reloads.
     * Saved identifiers do not grant access; the normal session check still applies.
     * @return {Promise<void>} Completion after recovery or a visible retry message.
     */
    async recoverDeletions() {
        try {
            const saved = JSON.parse(this.storage?.getItem(DELETIONS_KEY) ?? "[]");
            if (!Array.isArray(saved)) return;
            const ids = saved.filter(value => /^[A-Za-z0-9_-]{16,80}$/.test(value?.jobId) && Date.parse(value.expiresAt) > Date.now())
                .map(value => value.jobId);
            for (let offset = 0; offset < ids.length; offset += 100) {
                const result = await this.api.readJobStatuses(ids.slice(offset, offset + 100));
                if (this.destroyed) return;
                for (const job of result.jobs) this.rememberRun(job);
            }
            this.scheduleDeletions();
        } catch { this.state.error = "Couldn’t check which deletions you can still undo. Undo is available for 4 seconds after deletion."; }
        this.render();
    }

    /** Undo or dismiss one exact deletion without changing another run or its expiry.
     * @param {string} id Run identified by the notice.
     * @param {boolean} restore Whether to restore instead of dismissing Undo.
     * @return {Promise<void>} Completion after the server action and optional display restoration.
     */
    async resolveDeletion(id, restore) {
        const notice = this.deletions.get(id);
        if (!notice || notice.busy) return;
        notice.busy = true; this.state.error = ""; this.render();
        try {
            const job = restore ? await this.api.undoModelDeletion(id, notice.deletionId)
                : await this.api.dismissModelDeletion(id, notice.deletionId);
            this.jobs.accept(job); this.rememberRun(job); this.refreshMapLayers();
            const isCurrent = () => !this.destroyed && this.runSnapshots.get(id)?.status === "ready" &&
                this.runSnapshots.get(id)?.updatedAt === job.updatedAt;
            if (restore && isCurrent()) {
                try { await this.restoreRunLayers(notice.layers, isCurrent); }
                catch (error) { this.state.error = `Run restored. Open the run to add missing layers again. ${error.message}`; }
            }
        } catch (error) { this.state.error = `${restore ? "Could not undo deletion" : "Couldn’t dismiss the notice"}: ${error.message}`; }
        finally { notice.busy = false; this.scheduleDeletions(); this.render(); }
    }

    /** Copy a permitted run's inputs into editable setup, including dataset and polygon choices.
     * The library must offer the saved recipe with its exact checksum.
     * Choosing a vector view explicitly
     * switches a captured area to that view's current filter. Registered setup
     * integrations restore their own values before asynchronous choices reload.
     * @return {Promise<void>} Completion after the copied setup loads its current source choices.
     */
    async duplicateRun() {
        const saved = this.state.invocation;
        if (!saved || this.state.loading || this.state.libraryError || !this.#allowsModel(saved.model.id)) return;
        const model = this.#findSetupVersion(saved.model);
        if (!model) { this.state.error = "This tool version is not available in setup. Its YAML remains available until metadata expires."; this.render(); return; }
        this.revision += 1;
        this.#discardSetup();
        const draft = createModelDraft(model, this.inputContext(), this.newId(), this.getSetupIntegration(model));
        this.state.draft = draft; this.state.setupOpen = true; this.state.page = "setup"; this.state.error = ""; this.state.yaml = null;
        draft.label = this.runSnapshots.get(this.state.selectedRun)?.name ?? saved.label;
        Object.assign(draft.parameters, structuredClone(saved.parameters));
        for (const [name, definition] of Object.entries(model.inputs)) {
            const input = draft.inputs[name];
            const handler = getModelInputHandler(definition);
            if (draft.integration?.restoreInput(draft, name, saved.inputs[name])) continue;
            if (handler) handler.restore(input, saved.inputs[name], definition);
            else if (["raster", "optional_raster"].includes(definition.type)) {
                input.raster = structuredClone(saved.inputs[name]);
                input.copiedFromRun = true;
            } else if (definition.type === "temporal_interval") {
                const value = saved.inputs[name];
                Object.assign(draft.temporal, {datasetKey: temporalDatasetKey(value), variable: value.variable,
                    periodMode: "times", startTime: new Date(value.startTime).toISOString().slice(0, -1), endTime: new Date(value.endTime).toISOString().slice(0, -1)});
            } else if (definition.type === "temporal_reduction") {
                draft.reduction = {...draft.reduction, ...saved.inputs[name]};
            } else if (definition.type === "area_statistic") {
                draft.reduction.reducer = saved.inputs[name];
            } else if (["mask_source", "habitat_references"].includes(definition.type) && saved.inputs[name].kind === "raster") {
                input.area = null; input.areaMode = "raster";
                input.maskRaster = structuredClone(saved.inputs[name].source);
            } else if (isModelSpatialInput(definition.type)) {
                const value = saved.inputs[name];
                input.area = definition.type === "habitat_references" && value.kind === "vector"
                    ? {kind: "catalogSelection", selection: structuredClone(value.selection)} : structuredClone(value);
                input.capturedArea = structuredClone(input.area); input.areaMode = input.area.kind === "wholeRaster" ? "whole" : "captured"; input.areaOrigin = "run";
                input.areaDescription = "From the original run";
            }
        }
        draft.integration?.restoreState(draft, saved.inputs);
        this.#updateRunTracking();
        this.refreshMapLayers();
        this.render(); this.view.focusPage();
        this.bindModelSetup(draft);
        await this.setupSession?.start();
        if (draft.temporal?.datasetKey) await this.loadTemporalDates(undefined, true);
    }

    /** Show the reusable YAML for the current draft or accepted run.
     * @return {Promise<void>}
     */
    async showYaml() {
        const revision = this.revision;
        const run = this.state.page === "run" ? this.runSnapshots.get(this.state.selectedRun) : null;
        const model = run?.model ?? this.state.draft?.model; if (!model) return;
        try { const yaml = await this.api.readModelYaml(model, run?.jobId ?? null); if (revision === this.revision) this.state.yaml = yaml; }
        catch (error) { if (revision === this.revision) this.state.error = error.message; }
        this.render();
    }

    /** Describe the page the user can return to without recreating a draft or starting a run.
     * @param {Object|undefined} job Latest display details for the selected run.
     * @return {{key:string|object,label:string,available:()=>boolean,restore:()=>void}} A location that expires with its draft or run.
     */
    #pageLocation(job) {
        const { page, draft, selectedRun } = this.state;
        if (page === "setup" && draft) {
            const id = draft.id;
            return { key: "setup:" + id, label: draft.model.title,
                available: () => this.state.draft?.id === id,
                restore: () => this.navigate("setup") };
        }
        if (page === "run" && selectedRun) {
            return { key: "run:" + selectedRun, label: job?.label ?? "Data tool run",
                available: () => !this.unavailableRunIds.has(selectedRun) && this.runSnapshots.get(selectedRun)?.status !== "deleted",
                restore: () => { void this.showRun(selectedRun); } };
        }
        if (page === "runs") {
            return { key: "runs", label: "Runs", available: () => true, restore: () => this.navigate("runs") };
        }
        const selection = this.librarySelection;
        return { key: selection ?? "library", label: selection ? "Tools for " + selection.label : "Data tools",
            available: () => true, restore: () => this.navigate("library", selection) };
    }

    /** Present the map's allowed recipes, session-owned runs and the selected run's action feedback.
     * The deletion dialog hides the inspector while it counts finished runs. Leaving the
     * history page cancels an unconfirmed request, but hiding the inspector keeps it open.
     * @return {void}
     */
    render() {
        if (this.destroyed) return;
        if (this.#replacement && (this.#replacement.revision !== this.revision || !this.#canSetUp(this.#replacement.model))) {
            this.#replacement = null;
        }
        if (this.state.page !== "runs" && !this.state.clearRunsConfirmation?.deleting) this.state.clearRunsConfirmation = null;
        const job = this.runSnapshots.get(this.state.selectedRun);
        const {draft, setupOpen} = this.state;
        this.onPageLocation(this.#pageLocation(job), setupOpen ? {
            key: "setup:" + draft.id, label: draft.model.title,
            detail: "Unfinished setup · " + (draft.label.trim() || "Untitled run"),
            restore: () => this.navigate("setup"),
        } : null);
        const savedModel = this.state.invocation?.model;
        const runAllowed = this.#allowsModel(savedModel?.id ?? job?.model.id);
        const missingSetup = Boolean(savedModel && !this.#findSetupVersion(savedModel));
        const action = this.state.page === "run" ? this.#runActions.get(this.state.selectedRun) : null;
        this.view.render({...this.state,
            replacementTarget: this.#replacement?.target,
            library: this.librarySelection ? this.state.library.filter(model => this.selectionInput(model, this.librarySelection)) : this.state.library,
            selectionLabel: this.librarySelection?.label,
            actionBusy: Boolean(action?.pending), renamingRun: action?.pending === "rename" ? this.state.selectedRun : null,
            actionMessage: action?.message ?? "", error: this.state.error || action?.error || "",
            setupInputMaps: this.#allowsModel(this.state.draft?.model.id) ? this.habitatInputMaps : null,
            runInputMaps: runAllowed ? this.habitatInputMaps : null,
            noModelsSelected: this.allowedModelIds?.size === 0, duplicateRestricted: !runAllowed || missingSetup,
            repeatInRasterStatistics: runAllowed && missingSetup && savedModel.id === "temporal-raster-stack",
            deletions: [...this.deletions.values()], outputPreviews: Object.fromEntries((job?.artifacts?.files ?? [])
            .map(file => [file.artifactId, this.outputState(job.jobId, file.artifactId, file)]))});
    }

    /** Release UI observation only; accepted jobs continue until explicit cancellation.
     * @return {void}
     */
    destroy() {
        this.setupSession?.dispose();
        this.closeVectorFilter();
        this.destroyed = true; this.revision += 1; this.cancelVectorSelections();
        this.temporalAbort?.abort(); this.temporalRevision += 1;
        this.clock.clearTimeout(this.deletionTimer);
        this.unsubscribe(); for (const id of this.tracked) this.jobs.tracked.delete(id); this.view.destroy();
    }
}

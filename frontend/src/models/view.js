/** Present data tools, their editable setup and one run's results in Analysis. */
import { interpolationLabels } from "../habitat-interpolation.js";
import { describePolygonScope } from "../selected-area.js";
import { savedVectorLayerName } from "./vector-input.js";
import { ACTIVE_JOB_STATES } from "../processing/jobs.js";
import { processingDownloadUrl } from "../processing/api.js";
import { createSourceDatasets } from "../provenance.js";
import { describeCompletionEstimate, describeModelProgress, describeStageCounts } from "../processing/presentation.js";
import { renderModelResult, updateModelFileActions, describeAreaStatistic, describeSeriesCalculations } from "./result-view.js";
import { modelSourceKey, describeModelFilter, modelSupportsArea, modelHasInput, captureModelRaster, isModelSpatialInput } from "./inputs.js";
import { describeRasterVisibility, rasterChoiceLabel, rasterCopyNames, rasterInputName } from "./raster-input.js";
import { TemporalModelInputsView } from "./temporal-view.js";
import { buildOutputNames } from "./output-names.js";
import { getModelSetupIntegration } from "./model-setup.js";
import { getModelInputHandler, supportsModelInput } from "./input-handlers.js";
import { buildToolIntroduction, groupToolChoices, toolDiagram } from "./tool-library.js";
import { describeTemporalInterval, describeTemporalReduction, describeTemporalResult, temporalDatasetKey } from "./temporal-inputs.js";

const UPLOADED_REFERENCE_RULE = "1 marks a reference site. 0 and NoData exclude a cell.";
const CATALOG_REFERENCE_RULE = "Nonzero cells inside the analysis area are reference sites, including negative values. Excludes NoData and nonfinite values.";

/** Show the creation time in the timezone captured when this run was started.
 * @param {Object} job Model run with its fixed naming timestamp.
 * @return {string} Readable date and time, without changing the stored suffix.
 */
function formatModelRunCreatedTime(job) {
    return job.nameTimestamp?.replace(/^(\d{4})_(\d{2})_(\d{2})_(\d{2})_(\d{2})_(\d{2})$/, "$1-$2-$3 $4:$5:$6") ?? new Date(job.createdAt).toLocaleString();
}

/** Describe the explicit area shown in setup and saved run details.
 * @param {Object|null} area Model area descriptor.
 * @param {Object<string,string>} [names] Original names of retained vector inputs.
 * @param {string} [areaMode] Live setup choice when a sampling box is represented by bounds.
 * @return {string} Source, bounds rounded to four decimal places, or predicate description.
 */
export function describeModelArea(area, names, areaMode) {
    if (!area) return "No analysis area selected.";
    if (area.kind === "wholeRaster") return "Entire raster";
    if (area.kind === "samplingBox") return `Sampling box · ${area.samplingBox.sideLengthKm} × ${area.samplingBox.sideLengthKm} km · center ${area.samplingBox.center.latitude.toFixed(4)}°, ${area.samplingBox.center.longitude.toFixed(4)}°`;
    if (area.kind === "selectedArea") {
        const b = Object.fromEntries(Object.entries(area.selectedBounds).map(([key, value]) =>
            [key, Number.isFinite(value) ? value.toFixed(4) : "—"]));
        const label = areaMode === "samplingArea" ? "Sampling box" : "Visible map area";
        return `${label} · W ${b.west}°, S ${b.south}°, E ${b.east}°, N ${b.north}°`;
    }
    if (area.kind === "catalogSelection") return `${savedVectorLayerName(area.selection, names)} · ${describeModelFilter(area.selection.filter, names)}`;
    return "Drawn polygons";
}

/** Keep a missing raster visible only in the field that selected it.
 * @param {Object[]} sources Current raster choices from Map layers.
 * @param {Object|null} selected Raster previously selected or copied into this field.
 * @return {Object[]} Map choices plus a disabled entry for a missing selection.
 */
function rasterChoicesForField(sources, selected) {
    if (!selected || sources.some(source => modelSourceKey(source) === modelSourceKey(selected))) return sources;
    return [...sources, {...selected, available: false}];
}

/** Show the current map names and visibility below a selected raster.
 * @param {Object|null} source Original raster choice or the current selection.
 * @param {Map<string,{mapNames:string[],visibleCount:number}>} [rasterCopies] Sorted map names and visibility by source.
 * @return {string} Description of multiple views, or an empty string for a missing or single view.
 * @throws {TypeError} If the source identity is invalid.
 */
function describeRasterCopies(source, rasterCopies) {
    if (!source || source.available === false) return "";
    const copies = rasterCopies?.get(modelSourceKey(source));
    if (!copies || copies.mapNames.length < 2) return "";
    return [describeRasterVisibility(copies), rasterCopyNames(source, copies.mapNames)].filter(Boolean).join(" · ");
}

/** Identify a raster in a raster-only field or alongside other kinds of area.
 * @param {Object} source Current or previously selected raster choice.
 * @param {Map<string,{mapNames:string[],visibleCount:number}>} [rasterCopies] Map views keyed by original source.
 * @param {boolean} [spatial] Include the raster type and prefix its key in a mixed area selector.
 * @return {{value:string,label:string,group:string,disabled:boolean}} Choice with visibility and access warnings.
 * @throws {TypeError} If the raster identity is invalid.
 */
function rasterOption(source, rasterCopies, spatial = false) {
    const key = modelSourceKey(source);
    const name = rasterInputName(source, rasterCopies?.get(key)?.mapNames);
    const type = source.kind === "uploadedRaster" ? "Raster mask" : "Raster";
    const hidden = source.available !== false && source.visible === false;
    return {
        value: spatial ? `raster:${key}` : key,
        label: rasterChoiceLabel(source, spatial ? `${name} · ${type}` : name) + (hidden ? " (hidden on map)" : ""),
        group: source.kind === "uploadedRaster" ? "Your uploads" : source.kind === "runArtifact" ? "Completed runs" : "Map layers",
        disabled: source.available === false,
    };
}

/** Identify an uploaded mask even when its name is no longer available to this browser.
 * @param {Object} source Uploaded raster in the saved invocation.
 * @param {Map<string,string>} [names] Current browser-owned mask names.
 * @return {string} File name or a short file reference for a missing name.
 */
function savedMaskName(source, names) {
    return names?.get(source.uploadId) ?? `Mask ending in ${source.uploadId.slice(-8)} (name unavailable)`;
}

/** Group submitted raster roles beside the single link for each original Catalog dataset.
 * @param {Object} invocation Saved definition and actual input bindings for the producing run.
 * @return {Map<string,string[]>} Catalog identities with their roles in definition and formula order.
 * @throws {TypeError} If a recorded Catalog reference is invalid.
 */
export function calculationSourceRoles(invocation) {
    const roles = new Map();
    /** Keep the role of each use, including multiple observations from the same dataset.
     * @param {Object|null} source Submitted raster or omitted optional input.
     * @param {string} label Input label or formula alias.
     * @return {void}
     */
    function addRole(source, label) {
        if (!source?.collectionId) return;
        const key = temporalDatasetKey(source);
        if (!roles.has(key)) roles.set(key, []);
        roles.get(key).push(label);
    }
    for (const [name, input] of Object.entries(invocation.model.definition.inputs)) {
        const value = invocation.inputs[name];
        if (input.type === "raster_formula") {
            for (const layer of value.layers) addRole(layer.source, "Raster " + layer.alias);
        } else if (input.type === "raster" || input.type === "optional_raster") {
            addRole(value, input.label);
        } else if (value?.kind === "raster") {
            addRole(value.source, input.label);
        }
    }
    return roles;
}

/** Describe a recorded raster input in run and layer details.
 * @param {Object} source Path-free raster reference captured with the calculation.
 * @param {Object} state Map input names, run statuses, artifact manifests and exact Catalog titles.
 * @return {string} Readable source identity without a filesystem path.
 * @throws {TypeError} If the source identity is malformed.
 */
function describeModelRaster(source, state) {
    if (source.kind === "uploadedRaster") return "Uploaded by you · Raster mask";
    if (source.collectionId) {
        const title = state.sourceDatasets?.get(temporalDatasetKey(source))?.properties?.title ?? `${source.collectionId} / ${source.itemId}`;
        return source.time ? `${title} · ${source.variable} · ${source.time}` : title;
    }
    if (source.kind !== "runArtifact") {
        return state.rasterNames?.get(modelSourceKey(source)) ?? `Saved raster ending in ${source.pinId.slice(-8)} (name unavailable)`;
    }
    const run = state.runs.find(value => value.jobId === source.jobId);
    const file = run?.artifacts?.files.find(value => value.artifactId === source.artifactId);
    return `${run?.label ?? "Previous run"} · ${file?.displayName ?? file?.label ?? source.artifactId}`;
}

/** Present the retained measurements for one run without changing its live status.
 * @param {HTMLElement} details Disclosure for measured stages.
 * @param {HTMLOListElement} list Ordered measurements belonging to this run.
 * @param {Object|undefined} job Owned job snapshot with optional timed stages.
 * @return {void}
 */
function renderStageTimings(details, list, job) {
    const stages = job?.progress.stages ?? [];
    details.hidden = !stages.length;
    const rows = stages.map(stage => {
        const end = stage.endedAt ?? (job.status === "running" ? Date.now() : stage.lastProgressAt);
        const milliseconds = Math.max(0, new Date(end) - new Date(stage.startedAt));
        const seconds = Math.floor(milliseconds / 1000);
        let duration = `${seconds} sec`;
        if (seconds >= 60) duration = `${Math.floor(seconds / 60)} min ${seconds % 60} sec`;
        if (milliseconds > 0 && seconds === 0) duration = "Under 1 sec";
        const parts = [stage.description ?? "Tool stage", duration];
        const counts = describeStageCounts(stage);
        if (counts) parts.push(counts);
        parts.push(`Started ${new Date(stage.startedAt).toLocaleTimeString()}`,
            `Last progress ${new Date(stage.lastProgressAt).toLocaleTimeString()}`);
        if (stage.endedAt) parts.push(`Ended ${new Date(stage.endedAt).toLocaleTimeString()}`);
        return parts.join(" · ");
    });
    for (const [index, text] of rows.entries()) {
        if (!list.children[index]) list.append(list.ownerDocument.createElement("li"));
        if (list.children[index].textContent !== text) list.children[index].textContent = text;
    }
    while (list.children.length > rows.length) list.children[list.children.length - 1].remove();
}

/** Keep setup fields and run controls stable while progress updates arrive. */
export class ModelsView {
    /** Bind the existing Models panel markup.
     * @param {Document} [documentContext=globalThis.document] Owning document.
     * @param {Object} [dependencies={}] Registered model presentation dependencies.
     * @param {import("../provenance.js").SourceDatasetActions} [dependencies.sourceActions] Open and add the original datasets.
     * @param {(id:string)=>{element:HTMLElement,update:(sources:Map<string,Object>)=>void}} [dependencies.analysisControls] Optional permission controls for raster inputs.
     * @param {{section:HTMLDetailsElement,name:string,keywords:string}|null} [dependencies.libraryEntry] Optional workspace tool offered outside selection-specific setup.
     * @param {(model:Object)=>import("./model-setup.js").ModelSetupIntegration|null} [dependencies.getSetupIntegration] Resolve descriptions from the saved model definition.
     */
    constructor(documentContext = globalThis.document, {getSetupIntegration = getModelSetupIntegration, libraryEntry = null, sourceActions, analysisControls} = {}) {
        this.sourceActions = sourceActions;
        this.analysisControls = analysisControls;
        this.libraryEntry = libraryEntry;
        this.document = documentContext; this.listeners = []; this.runCards = new Map();
        this.getSetupIntegration = getSetupIntegration;
        this.deletionNotices = new Map(); this.waitStarted = null; this.waitTimer = null;
        this.elements = Object.fromEntries(["page", "heading", "back", "setup-heading", "close", "library", "setup", "run", "runs", "error", "feedback-home", "feedback", "recovery", "recovery-message", "submission-elapsed", "recover", "query",
            "panel", "library-items", "library-count", "library-status", "show-all-tools", "runs-list", "runs-status", "more", "refresh-runs", "clear-runs", "clear-dialog",
            "clear-progress", "clear-error", "keep-runs", "confirm-clear", "yaml", "deletions",
            "replace-dialog", "replace-warning", "keep-setup", "discard-setup"]
            .map(name => [name, documentContext.querySelector(`#models-${name}`)]));
        this.resumeLabel = documentContext.querySelector("#resume-model-label");
        this.selectionSource = documentContext.querySelector("#models-selected-source");
        this.openers = ["open-models", "open-model-runs", "resume-model-setup"].map(id => documentContext.querySelector(`#${id}`));
    }

    /** Create a text-only element.
     * @param {string} tag HTML tag.
     * @param {string} [text=""] Visible text.
     * @param {string} [className=""] Presentation class.
     * @return {HTMLElement} New element.
     */
    element(tag, text = "", className = "") {
        const node = this.document.createElement(tag); node.textContent = text; node.className = className; return node;
    }

    /** Create a native button for a semantic action.
     * @param {string} label Visible and accessible action name.
     * @param {()=>void} action Click callback.
     * @param {string} [className="secondary-button"] Appearance of this action.
     * @return {HTMLButtonElement} Button.
     */
    button(label, action, className = "secondary-button") { const button = this.element("button", label, className); button.type = "button"; button.addEventListener("click", action); return button; }

    /** Connect navigation and persistent controls to controller actions.
     * Return focus to search when the user clears an unsuccessful query.
     * @param {Object<string,Function>} handlers Semantic user actions.
     * @return {void}
     */
    bind(handlers) {
        this.handlers = handlers;
        this.listeners = [...["library", "runs", "setup"].map((page, index) => [this.openers[index], "click", () => this.#openPage(page)]),
            [this.elements.setup, "focusin", () => this.#rememberSetupPosition()],
            [this.elements.panel, "scroll", () => this.#rememberSetupPosition()],
            [this.elements.close, "click", handlers.onClose], [this.elements.query, "input", () => handlers.onQuery(this.elements.query.value)],
            [this.elements["show-all-tools"], "click", () => {
                this.elements.query.value = "";
                handlers.onQuery("");
                this.elements.query.focus();
            }],
            [this.elements["refresh-runs"], "click", handlers.onRefreshRuns],
            [this.elements["clear-runs"], "click", handlers.onClearRuns], [this.elements["confirm-clear"], "click", handlers.onConfirmClearRuns],
            [this.elements["keep-runs"], "click", handlers.onKeepRuns],
            [this.elements["clear-dialog"], "cancel", event => { event.preventDefault(); handlers.onKeepRuns(); }],
            [this.elements["replace-dialog"], "cancel", event => { event.preventDefault(); handlers.onSetupDecision(false); }],
            [this.elements["keep-setup"], "click", () => handlers.onSetupDecision(false)],
            [this.elements["discard-setup"], "click", () => handlers.onSetupDecision(true)],
            [this.elements.more, "click", handlers.onMore], [this.elements.recover, "click", handlers.onRetry],
            [this.elements.back, "click", () => {
                handlers.onPage(this.state.page === "setup" ? "library" : "runs");
                this.focusPage();
            }]];
        for (const [node, event, callback] of this.listeners) node.addEventListener(event, callback);
    }

    /** Keep the last visible editor and its position with this form when the shared panel scrolls.
     * @return {void}
     */
    #rememberSetupPosition() {
        if (!this.state?.active || this.state.page !== "setup" || !this.setup) return;
        const {panel, setup} = this.elements;
        const bounds = panel.getBoundingClientRect();
        if (!bounds.height) return;
        const field = setup.contains(this.document.activeElement) ? this.document.activeElement : this.setup.position?.field;
        const rect = field?.getBoundingClientRect();
        const visible = rect && rect.bottom > bounds.top && rect.top < bounds.bottom;
        this.setup.position = {scroll: panel.scrollTop, field: visible ? field : null,
            offset: visible ? rect.top - bounds.top : 0};
    }

    /** Reposition the same editor after reflow, leaving validation and explicit focus changes alone.
     * @return {void}
     */
    #restoreSetupPosition() {
        const setup = this.setup;
        if (!setup?.position) return;
        const {panel} = this.elements;
        const {scroll, field, offset} = setup.position;
        const rect = field?.getBoundingClientRect();
        if (!rect?.height) {
            panel.scrollTop = scroll;
            return;
        }
        const bounds = panel.getBoundingClientRect();
        const top = Math.min(offset, bounds.height - rect.height);
        panel.scrollTop += rect.top - bounds.top - Math.max(0, top);
        // Wait for the navigation click to finish bubbling. The dock focuses the heading on its way up.
        this.document.defaultView.requestAnimationFrame(() => {
            if (this.setup === setup && this.state.active && this.state.page === "setup" &&
                this.document.activeElement === this.elements["setup-heading"]) field.focus({preventScroll: true});
        });
    }

    /** Navigate from the tool directory and focus the destination heading.
     * @param {"library"|"setup"|"runs"} page Destination of the chosen command.
     * @return {void}
     */
    #openPage(page) {
        this.handlers.onPage(page);
        this.handlers.onOpen();
        this.focusPage(page);
    }

    /** Open the regular library with the directory's current search text.
     * @param {string} query Text to show in the library search field.
     * @return {void}
     */
    openLibrarySearch(query) {
        this.elements.query.value = query;
        this.handlers.onQuery(query);
        this.#openPage("library");
    }

    /** Focus a visible page destination: the setup, run, library or history heading.
     * @param {"library"|"setup"|"runs"|"run"} [page=this.state.page] Destination, including a list transition before its render.
     * @return {void}
     */
    focusPage(page = this.state.page) {
        const target = page === "setup" ? this.elements["setup-heading"] : page === "run" ? this.run.title : this.elements.heading;
        target.focus();
    }

    /** Focus the safe choice when asking to delete a run. @return {void} */
    focusDeleteConfirmation() { this.run?.keep.focus(); }

    /** Return focus to the run's deletion action after dismissing confirmation. @return {void} */
    focusRunDelete() { this.run?.remove.focus(); }

    /** Build a labelled input with a stable ID for keyboard users.
     * @param {string} id Unique control ID.
     * @param {string} caption Field label.
     * @param {HTMLElement} input Native field.
     * @return {HTMLLabelElement} Field wrapper.
     */
    field(id, caption, input) {
        input.id = id; const label = this.element("label", caption, "models-field"); label.htmlFor = id; label.append(input); return label;
    }

    /** Replace choice options only when their labels or values change.
     * @param {HTMLSelectElement} select Native select.
     * @param {{value:string,label:string,group?:string,disabled?:boolean}[]} options Choices, optionally grouped by source.
     * @param {string} selected Selected value.
     * @return {void}
     */
    options(select, options, selected) {
        const signature = JSON.stringify(options);
        if (select.optionsSignature !== signature) {
            const children = [], groups = new Map();
            for (const choice of options) {
                const node = this.element("option", choice.label); node.value = choice.value; node.disabled = Boolean(choice.disabled);
                if (choice.group) {
                    if (!groups.has(choice.group)) { const group = this.element("optgroup"); group.label = choice.group; groups.set(choice.group, group); children.push(group); }
                    groups.get(choice.group).append(node);
                } else children.push(node);
            }
            select.replaceChildren(...children);
            select.optionsSignature = signature;
        }
        select.value = selected;
    }

    /** Build one named raster chooser using the available original sources.
     * @param {HTMLElement} fields Owning setup fieldset.
     * @param {string} name Recipe input name.
     * @param {{type:string,label:string}} input Declared raster input.
     * @param {(raster:Object|null)=>void} [onChange] Update a raster nested inside another input; otherwise update this named input.
     * @return {Object} Stable controls for this input.
     */
    buildRasterInput(fields, name, input, onChange = raster => this.handlers.onInput(name, {raster})) {
        const source = this.element("select"); source.required = input.type !== "optional_raster";
        source.addEventListener("change", () => onChange(this.state.draft.sources.find(value => modelSourceKey(value) === source.value) ?? null));
        const reason = this.element("p", "", "models-help"); reason.id = `models-${name}-source-reason`;
        source.setAttribute("aria-describedby", reason.id);
        fields.append(this.field(`models-${name}-raster`, input.label, source));
        fields.append(reason);
        return {source, reason};
    }

    /** Build one spatial-source chooser with mutually exclusive raster or vector controls.
     * @param {HTMLElement} fields Owning setup fieldset.
     * @param {string} name Recipe input name.
     * @param {{type:string,label:string}} input Declared area, mask or reference input.
     * @return {Object} Stable controls for this input only.
     */
    buildSpatialInput(fields, name, input) {
        const references = input.type === "habitat_references";
        const group = this.element("div", "", references ? "models-spatial-input models-spatial-reference" : "models-spatial-input");
        const source = this.element("select"); source.required = true;
        source.addEventListener("change", () => {
            const choice = source.value;
            if (choice.startsWith("vector:")) {
                this.handlers.onArea(name, "vector");
                this.handlers.onVector(name, choice.slice(7));
            } else if (choice.startsWith("raster:")) {
                const raster = this.state.draft.sources.find(value => modelSourceKey(value) === choice.slice(7)) ?? null;
                this.handlers.onArea(name, "raster");
                this.handlers.onInput(name, {maskRaster: raster});
            } else this.handlers.onArea(name, choice || "vector");
        });
        const sourceField = this.field(`models-${name}-source`, input.label, source);
        sourceField.id = `models-${name}-source-label`;
        group.setAttribute("role", "group"); group.setAttribute("aria-labelledby", sourceField.id);
        group.append(sourceField); fields.append(group);
        const choiceHint = references ? this.element("p", "Choose either polygon features or a raster for the reference sites.", "models-help") : null;
        if (choiceHint) { choiceHint.id = `models-${name}-choice-help`; group.append(choiceHint); }
        const sourceOrigin = this.element("p", "", "models-help");
        sourceOrigin.id = `models-${name}-source-origin`;
        sourceOrigin.hidden = true;
        group.append(sourceOrigin);
        const maskGroup = this.element("div", "", "models-vector");
        const rasterReason = this.element("p", "", "models-help"); rasterReason.id = `models-${name}-raster-reason`;
        const maskHint = this.element("p", references ? "" : "Flow starts in valid cells greater than zero.", "models-help");
        maskHint.id = `models-${name}-raster-help`;
        maskGroup.append(rasterReason, maskHint);
        maskGroup.hidden = true; group.append(maskGroup);
        const vectorGroup = this.element("div", "", "models-vector");
        const selectionCard = this.element("section", "", "models-selection");
        selectionCard.setAttribute("aria-label", `${input.label}: selected features`);
        const selectionHeader = this.element("div", "", "models-selection-header");
        const selectedCount = this.element("strong"); selectedCount.setAttribute("role", "status");
        const editFilter = this.button("Edit filter", () => this.handlers.onEditFilter(name)); editFilter.classList.add("models-edit-filter");
        editFilter.setAttribute("aria-label", `Edit filter for ${input.label}`);
        editFilter.setAttribute("aria-controls", `models-${name}-filter-editor`);
        selectionHeader.append(selectedCount, editFilter);
        const filterDescription = this.element("p", "", "models-selection-filter");
        const vectorStatus = this.element("p", "", "models-help"); vectorStatus.setAttribute("role", "status");
        const mapFilterStatus = this.element("p", "", "models-help"); mapFilterStatus.setAttribute("role", "status");
        selectionCard.append(selectionHeader, filterDescription, vectorStatus, mapFilterStatus);
        const filterHost = this.element("div", "", "models-filter-editor"); filterHost.id = `models-${name}-filter-editor`;
        vectorGroup.append(selectionCard, filterHost);
        const areaDescription = this.element("p", "", "models-help"); areaDescription.setAttribute("role", "status");
        areaDescription.id = `models-${name}-area-description`;
        const mapHelp = this.element("p", "", "models-help");
        group.append(vectorGroup, areaDescription, mapHelp);
        if (input.type === "mask_source") group.append(this.element("p", "Flow starts from all selected polygons or positive cells together, including those hidden on the map.", "models-help"));
        return {group, source, choiceHint, sourceOrigin, maskGroup, rasterReason, maskHint, vectorGroup, selectionCard, selectedCount, editFilter,
            filterDescription, vectorStatus, mapFilterStatus, filterHost, areaDescription, mapHelp};
    }

    /** Put the illustrated guide behind a native disclosure without hiding the setup's instructions.
     * @param {ReturnType<typeof buildToolIntroduction>} introduction Guide for this recipe version.
     * @return {HTMLDetailsElement} Keyboard-operable guide with the matching diagram and full description.
     */
    buildSetupGuide(introduction) {
        const details = this.element("details", "", "models-guide");
        const summary = this.element("summary", "Tool guide");
        const book = this.document.createElementNS("http://www.w3.org/2000/svg", "svg");
        book.setAttribute("viewBox", "0 0 20 20"); book.setAttribute("aria-hidden", "true");
        const path = this.document.createElementNS("http://www.w3.org/2000/svg", "path");
        path.setAttribute("d", "M10 5Q6 2 2 4V16Q6 14 10 17Q14 14 18 16V4Q14 2 10 5V17");
        book.append(path); summary.append(book);
        details.append(summary, introduction.root);
        return details;
    }

    /** Build the recipe introduction, inputs and parameters, retaining their DOM identities.
     * Choice parameters preserve string values and checkboxes preserve boolean values.
     * A cleared number is null. Unfinished numeric text stays in the control and
     * its native NaN value blocks submission until the user finishes or clears it.
     * Registered setup integrations own any specialized input controls and readiness.
     * @param {Object} draft New draft with validated recipe settings and current parameter values.
     * @return {void}
     */
    buildSetup(draft) {
        for (const controls of Object.values(this.setup?.inputs ?? {})) controls.dispose?.();
        const calculator = draft.model.id === "raster-calculator";
        const introduction = buildToolIntroduction(this, draft.model);
        const {guide} = introduction;
        const heading = this.elements["setup-heading"];
        heading.replaceChildren();
        heading.textContent = draft.model.title;
        if (guide) heading.append(toolDiagram(this.document, guide));
        const form = this.element("form", "", calculator ? "models-form models-calculator" : "models-form models-setup");
        const fields = this.element("fieldset"); fields.setAttribute("aria-labelledby", "models-setup-heading");
        if (!calculator) {
            if (guide) fields.append(this.element("p", guide.brief ?? guide.output, "models-brief"), this.buildSetupGuide(introduction));
            else fields.append(introduction.root);
            fields.append(this.element("h3", "Inputs", "models-section"));
        }
        const temporal = draft.temporal ? new TemporalModelInputsView({element: this.element.bind(this), field: this.field.bind(this),
            button: this.button.bind(this), options: this.options.bind(this), document: this.document}, this.handlers,
            Object.values(draft.model.inputs).find(input => ["temporal_reduction", "area_statistic"].includes(input.type)).label) : null;
        if (temporal) fields.append(temporal.sourceRoot);
        const inputs = {};
        for (const [name, input] of Object.entries(draft.model.inputs)) {
            const handler = getModelInputHandler(input);
            const owned = draft.integration?.buildInput({element: this.element.bind(this), field: this.field.bind(this),
                options: this.options.bind(this), button: this.button.bind(this), document: this.document,
                describeFilter: describeModelFilter, sourceKey: modelSourceKey, captureRaster: captureModelRaster,
                append: root => fields.append(root),
                buildRasterInput: this.buildRasterInput.bind(this), renderRasterInput: this.renderRasterInput.bind(this),
                buildSpatialInput: (inputName, definition) => this.buildSpatialInput(fields, inputName, definition),
                renderSpatialInput: this.renderSpatialInput.bind(this)},
            {onInput: this.handlers.onInput, onSetupAction: this.handlers.onSetupAction}, name, input, draft);
            if (owned) inputs[name] = owned;
            else if (handler) {
                inputs[name] = handler.buildView({element: this.element.bind(this), field: this.field.bind(this),
                    analysisControls: this.analysisControls,
                    options: this.options.bind(this), describeFilter: describeModelFilter}, this.handlers, name, input);
                fields.append(inputs[name].root);
            }
            else if (["raster", "optional_raster"].includes(input.type)) inputs[name] = this.buildRasterInput(fields, name, input);
            else if (isModelSpatialInput(input.type)) inputs[name] = this.buildSpatialInput(fields, name, input);
        }
        if (temporal) fields.append(temporal.reductionRoot);
        const parameters = {};
        let checks = null;
        for (const [name, parameter] of Object.entries(draft.model.parameters)) {
            if (parameter.type === "boolean") {
                const input = this.element("input");
                input.type = "checkbox";
                input.addEventListener("change", () => this.handlers.onEdit({parameters: {
                    ...this.state.draft.parameters, [name]: input.checked,
                }}));
                parameters[name] = input;
                const field = this.field("models-parameter-" + name, parameter.label, input);
                field.classList.add("models-boolean");
                if (!checks) {
                    checks = this.element("div", "", "models-checks");
                    fields.append(checks);
                }
                checks.append(field);
                continue;
            }
            checks = null;
            const choice = parameter.type === "choice";
            const input = this.element(choice ? "select" : parameter.type === "summary_expression" ? "textarea" : "input");
            if (choice) { input.required = true; this.options(input, parameter.choices, draft.parameters[name]); }
            else if (parameter.type === "summary_expression") { input.rows = 2; input.maxLength = 4096; input.spellcheck = false; }
            else { input.type = "number"; input.step = "any"; input.required = parameter.type !== "optional_number"; if (parameter.minimum != null) input.min = String(parameter.minimum); }
            input.addEventListener(choice ? "change" : "input", () => {
                const value = input.type !== "number" ? input.value
                    : input.value === "" && !input.validity.badInput ? null : input.valueAsNumber;
                this.handlers.onEdit({parameters: {...this.state.draft.parameters, [name]: value}});
            });
            parameters[name] = input;
            fields.append(this.field(`models-parameter-${name}`, `${parameter.label}${parameter.unit ? ` (${parameter.unit})` : ""}${parameter.type === "optional_number" ? " — optional" : ""}`, input));
            if (modelHasInput(draft.model, "mask_source") && parameter.type === "optional_number") fields.append(this.element("p", "Straight-line distance from the starting cells. Leave blank for no limit.", "models-help"));
            if (parameter.type === "summary_expression") fields.append(this.element("p", "Use a for raster values. For example, mean(a) averages them and sum(a, where=a > 10) adds values above 10. Other functions include min, max, count, stdev (population) and areaha (hectares).", "models-help"));
        }
        const runLabel = "Run tool";
        const run = this.button(runLabel, () => {}, "models-primary"); run.type = "submit";
        const names = buildOutputNames({element: this.element.bind(this), button: this.button.bind(this)},
            draft.model, label => this.handlers.onEdit({label}));
        form.append(fields);
        /** @type {{select: HTMLSelectElement, value: HTMLSpanElement}[]} Top-level fields with a wrapped native selection. */
        const choices = [];
        if (calculator) {
            names.root.append(names.previews);
            fields.append(names.root, run);
            const details = this.element("details", "", "models-details");
            details.append(this.element("summary", "Calculator guide"), introduction.root);
            form.append(details);
        } else {
            // As in the calculator, the native selector stays in charge of focus and interaction.
            const rows = ":scope > .models-field, :scope > :is(.models-spatial-input, .models-vector) > .models-field";
            for (const row of fields.querySelectorAll(rows)) {
                row.classList.add("models-input-row");
                const select = row.querySelector("select");
                if (!select) continue;
                const value = this.element("span", "", "models-choice-value");
                value.setAttribute("aria-hidden", "true");
                row.append(value);
                choices.push({select, value});
            }
            if (guide?.caution) {
                const caution = this.element("div", "", "models-caution");
                caution.append(this.element("h3", "Interpreting the estimates"), this.element("p", guide.caution));
                fields.append(caution);
            }
            const submit = this.element("div", "", "models-submit");
            submit.append(names.previews, run);
            fields.append(this.element("h3", "Output", "models-section"), names.root, submit);
        }
        form.addEventListener("submit", event => { event.preventDefault(); this.handlers.onSubmit(); });
        const details = this.recipeDetails();
        this.elements.setup.replaceChildren(form, details.root);
        // Focusing the dock heading no longer scrolls a new setup back to its first input.
        if (this.state.page === "setup") this.elements.panel.scrollTop = 0;
        this.setup = {id: draft.id, form, fields, names, label: names.input, inputs, parameters, run, details, temporal, introduction, choices};
    }

    /** Provide an inline location for the independently owned vector filter editor.
     * @param {string} name Recipe input whose filter will be edited.
     * @return {HTMLElement} Stable host belonging to that input.
     */
    getVectorFilterHost(name) { return this.setup.inputs[name].filterHost; }

    /** Build a collapsed recipe disclosure with YAML preview and download actions.
     * @return {{root:HTMLDetailsElement,preview:HTMLButtonElement,model:HTMLAnchorElement,run:HTMLAnchorElement,message:HTMLParagraphElement}} Stable disclosure and YAML action controls.
     */
    recipeDetails() {
        const root = this.element("details", "", "models-details"); root.append(this.element("summary", "Tool definition (YAML)"));
        const actions = this.element("div", "", "models-actions");
        const preview = this.button("View definition", this.handlers.onYaml, "models-action");
        const model = this.element("a", "Download definition"); model.download = "";
        const run = this.element("a", "Download run record"); run.download = "";
        const message = this.element("p", "", "models-help");
        actions.append(preview, model, run); root.append(actions, message);
        return {root, preview, model, run, message};
    }

    /** Refresh one raster chooser with its availability, map copies and original run context.
     * @param {Object} controls Stable controls for this raster input.
     * @param {{type:string,label:string}} input Declared raster input.
     * @param {{raster:Object|null,copiedFromRun:boolean}} value Selected raster and copied-run provenance.
     * @param {Object} state Controller snapshot supplying shared source choices.
     * @return {boolean} Whether an available raster is selected, or an optional input is unset.
     * @throws {TypeError} If a raster identity is invalid.
     */
    renderRasterInput(controls, input, value, state) {
        const optional = input.type === "optional_raster";
        const sources = rasterChoicesForField(state.draft.sources, value.raster);
        this.options(controls.source, [{value: "", label: optional ? "None" : "Choose a raster…"},
            ...sources.map(source => rasterOption(source, state.draft.rasterCopies))], value.raster ? modelSourceKey(value.raster) : "");
        if (value.raster?.available === false) {
            controls.reason.textContent = value.raster.analysisRestriction ?
                `${value.raster.analysisRestriction}. Choose another input.` : "This raster is no longer available. Choose another input.";
        } else if (value.raster) {
            const copies = describeRasterCopies(value.raster, state.draft.rasterCopies);
            controls.reason.textContent = [value.copiedFromRun && "From the original run", copies].filter(Boolean).join(" · ");
        } else {
            controls.reason.textContent = optional || sources.length ? "" :
                "Add a raster to Map layers, upload a mask or add a result from View runs.";
        }
        controls.reason.hidden = !controls.reason.textContent;
        return optional && !value.raster || Boolean(value.raster) && value.raster.available !== false;
    }

    /** Present areas and identify raster masks by their map names before and after selection.
     * @param {Object} controls Stable controls for this spatial input.
     * @param {{type:string,label:string}} input Declared area, mask or reference input.
     * @param {Object} value This input's area, filter and selection feedback.
     * @param {Object} state Controller snapshot with source choices and result-history status.
     * @return {boolean} Whether this input has a usable area or raster mask.
     * @throws {TypeError} If a raster identity is invalid.
     */
    renderSpatialInput(controls, input, value, state) {
        const draft = state.draft;
        const references = input.type === "habitat_references";
        const usesRasterOrVector = input.type === "mask_source" || references;
        const runLabel = "Run tool";
        const areaChoices = [{value: "", label: references ? "Choose reference sites…" : input.type === "mask_source" ? "Choose a starting area…" : "Choose an area…"}];
        if (!usesRasterOrVector) areaChoices.push({value: "viewport", label: "Visible map area"}, {value: "samplingArea", label: "Sampling box"});
        if (modelSupportsArea(input.type, {kind: "wholeRaster"})) areaChoices.splice(1, 0, {value: "whole", label: "Entire raster"});
        if (value.capturedArea?.kind === "polygonArea" && value.areaOrigin === "map" && modelSupportsArea(input.type, value.capturedArea)) {
            areaChoices.push({value: "mapPolygons", label: "Drawn polygons"});
        }
        if (value.capturedArea && value.capturedArea.kind !== "wholeRaster" &&
            (value.areaOrigin === "run" || value.capturedArea.kind === "catalogSelection")) {
            const originalLabel = references && value.capturedArea.kind === "polygonArea" ? "Reference sites from original run" : "Area from original run";
            const label = value.areaOrigin === "run" ? originalLabel : describePolygonScope(value.capturedArea.selection.filter);
            areaChoices.push({value: "captured", label});
        }
        areaChoices.push(...value.vectors.map(source => ({value: `vector:${source.key}`, label: `${source.label} · Polygons`,
            group: source.originLabels?.group})));
        const maskRaster = value.maskRaster;
        if (usesRasterOrVector) {
            const rasters = rasterChoicesForField(draft.sources, maskRaster);
            for (const source of rasters) areaChoices.push(rasterOption(source, draft.rasterCopies, true));
        }
        let selected = value.areaMode;
        if (value.areaMode === "vector") selected = value.vectorKey ? `vector:${value.vectorKey}` : "";
        else if (value.areaMode === "raster") selected = maskRaster ? `raster:${modelSourceKey(maskRaster)}` : "";
        this.options(controls.source, areaChoices, selected);
        const rasterActive = usesRasterOrVector && value.areaMode === "raster";
        controls.maskGroup.hidden = !rasterActive;
        if (references && rasterActive) {
            const rule = maskRaster?.kind === "uploadedRaster" ? UPLOADED_REFERENCE_RULE : CATALOG_REFERENCE_RULE;
            controls.maskHint.textContent = rule + " Uses the nearest neighboring cell.";
        }
        const selectedVector = value.areaMode === "vector" ? value.vectors.find(source => source.key === value.vectorKey) : null;
        controls.sourceOrigin.textContent = selectedVector?.originLabels?.label ?? "";
        controls.sourceOrigin.hidden = !controls.sourceOrigin.textContent;
        const needsBox = value.areaMode === "samplingArea" && !value.area;
        controls.source.setAttribute("aria-describedby", [controls.choiceHint?.id ?? "", controls.sourceOrigin.hidden ? "" : controls.sourceOrigin.id,
            needsBox ? controls.areaDescription.id : "",
            rasterActive ? `${controls.rasterReason.id} ${controls.maskHint.id}` : ""].filter(Boolean).join(" "));
        const maskCopies = describeRasterCopies(maskRaster, draft.rasterCopies);
        controls.rasterReason.textContent = maskRaster?.analysisRestriction ? `${maskRaster.analysisRestriction}. Choose another input.` :
            maskRaster?.available === false ? "This raster is no longer available. Choose another input." :
                maskCopies ? `${maskRaster.label} · ${maskCopies}` : "";
        const rasterReady = Boolean(maskRaster) && maskRaster.available !== false;
        controls.vectorGroup.hidden = value.areaMode !== "vector";
        controls.mapHelp.hidden = needsBox || !["viewport", "samplingArea", "mapPolygons", "captured"].includes(value.areaMode);
        let capturedHelp = "Uses the original area even if you move the map.";
        if (value.capturedArea?.kind === "polygonArea") {
            capturedHelp = "Choose the drawing again if its polygons have expired.";
        } else if (value.capturedArea?.kind === "catalogSelection") {
            capturedHelp = value.areaOrigin === "run"
                ? "Choose the layer again to use its current filter."
                : "Choose the layer to follow its current filter.";
        }
        controls.mapHelp.textContent = ({
            viewport: `Uses the area visible when you choose ${runLabel}.`,
            samplingArea: `Click the map in Raster histogram to move the box. ${runLabel} uses its latest size and position.`,
            mapPolygons: `Uses the drawn polygons that match the layer’s filter when you choose ${runLabel}.`,
            captured: capturedHelp,
        })[value.areaMode] ?? "";
        const vectorSource = value.vectors.find(source => source.key === value.vectorKey);
        controls.selectionCard.hidden = !vectorSource;
        controls.editFilter.disabled = !vectorSource || Boolean(value.filterEditing);
        controls.editFilter.textContent = value.filterOpening ? "Opening filter…" : "Edit filter";
        controls.editFilter.setAttribute("aria-expanded", String(Boolean(value.filterEditing)));
        controls.filterHost.hidden = !value.filterEditing;
        controls.selectedCount.textContent = value.selecting ? "Counting features…" : value.vectorInfo ?
            `${value.vectorInfo.matched} of ${value.vectorInfo.total} features selected` : value.area?.kind === "catalogSelection" ? "Features from original run" : "";
        controls.filterDescription.textContent = vectorSource ? describeModelFilter(value.area?.selection?.filter ?? vectorSource.filter) : "";
        controls.vectorStatus.textContent = value.selectionError || "";
        controls.mapFilterStatus.textContent = value.mapFilterMessage ?? "";
        const wholeRaster = value.areaMode === "whole" && value.area?.kind === "wholeRaster";
        const needsVector = value.areaMode === "vector" && !vectorSource;
        controls.areaDescription.textContent = value.selectionError || (needsVector ? "" :
            `${describeModelArea(value.area, undefined, value.areaMode)}${value.areaMode === "captured" ? ` · ${value.areaDescription}` : ""}`);
        controls.areaDescription.hidden = !controls.areaDescription.textContent || value.areaMode === "vector" && Boolean(vectorSource) ||
            usesRasterOrVector && value.areaMode === "raster" || wholeRaster && !value.selectionError;
        const areaReady = usesRasterOrVector && value.areaMode === "raster" ? rasterReady : Boolean(value.area);
        return areaReady && !value.selecting && !value.filterEditing;
    }

    /** Refresh the setup without overwriting focused fields or unfinished numbers.
     * @param {Object} state Controller snapshot.
     * @return {void}
     */
    renderSetup(state) {
        const draft = state.draft;
        if (!draft) {
            if (this.setup) {
                this.elements.setup.replaceChildren();
                this.elements["setup-heading"].replaceChildren();
            }
            this.setup = null;
            return;
        }
        if (this.setup?.id !== draft.id) this.buildSetup(draft);
        const setupControls = this.setup;
        const {related, alternative} = setupControls.introduction;
        if (related) related.hidden = !state.library.some(model => model.id === alternative.id && model.version === alternative.version);
        const temporalError = setupControls.temporal?.render(draft.temporal, draft.reduction) ?? "";
        const runLabel = "Run tool";
        setupControls.fields.disabled = state.submitting;
        const nameReady = setupControls.names.render(draft);
        let inputsReady = !temporalError;
        for (const [name, input] of Object.entries(draft.model.inputs)) {
            if (setupControls.inputs[name]?.renderModelInput) inputsReady = setupControls.inputs[name].renderModelInput(draft, state) && inputsReady;
            else if (getModelInputHandler(input)) inputsReady = setupControls.inputs[name].render(draft.inputs[name]) && inputsReady;
            else if (["raster", "optional_raster"].includes(input.type)) inputsReady = this.renderRasterInput(setupControls.inputs[name], input, draft.inputs[name], state) && inputsReady;
            else if (isModelSpatialInput(input.type)) inputsReady = this.renderSpatialInput(setupControls.inputs[name], input, draft.inputs[name], state) && inputsReady;
        }
        for (const [name, input] of Object.entries(setupControls.parameters)) {
            const value = draft.parameters[name];
            if (input.type === "checkbox") input.checked = value;
            else if (this.document.activeElement !== input && !Number.isNaN(value)) input.value = value ?? "";
        }
        for (const {select, value} of setupControls.choices) {
            const label = select.selectedOptions[0]?.textContent ?? "";
            if (value.textContent !== label) value.textContent = label;
        }
        const supported = Object.values(draft.model.inputs).every(supportsModelInput);
        setupControls.run.disabled = state.submitting || Boolean(state.pending) || !inputsReady || !supported || !nameReady;
        setupControls.run.textContent = state.submissionWait?.buttonLabel ?? runLabel;
        setupControls.details.model.href = `/api/processing/models/${draft.model.id}/versions/${draft.model.version}/yaml`;
        setupControls.details.run.hidden = true;
        setupControls.details.message.textContent = supported ? `Version ${draft.model.version} · Temporary results` : "This version of the tool needs inputs you can’t set here.";
    }

    /** Build stable run controls with deletion confirmation at its action's location.
     * @param {string} id Run identity.
     * @return {void}
     */
    buildRun(id) {
        const heading = this.element("div", "", "models-run-heading");
        const title = this.element("h3", "", "models-name"); title.tabIndex = -1;
        const rename = this.button("", () => this.openRunNameEditor(), "models-action models-rename");
        rename.title = "Rename run"; rename.setAttribute("aria-label", "Rename run");
        const pencil = this.document.createElementNS("http://www.w3.org/2000/svg", "svg");
        pencil.setAttribute("viewBox", "0 0 24 24"); pencil.setAttribute("aria-hidden", "true"); pencil.setAttribute("focusable", "false");
        const pencilPath = this.document.createElementNS("http://www.w3.org/2000/svg", "path");
        pencilPath.setAttribute("d", "m15 4 5 5M4 20l5-1L21 7a2 2 0 0 0-5-5L4 14v6Z");
        pencilPath.setAttribute("fill", "none"); pencilPath.setAttribute("stroke", "currentColor");
        pencilPath.setAttribute("stroke-width", "1.7"); pencilPath.setAttribute("stroke-linecap", "round"); pencilPath.setAttribute("stroke-linejoin", "round");
        pencil.append(pencilPath); rename.append(pencil); heading.append(title, rename);
        const created = this.element("p", "", "models-help");
        const nameEditor = this.element("form", "", "models-run-name-editor"); nameEditor.hidden = true;
        const nameInput = this.element("input"); nameInput.type = "text"; nameInput.required = true;
        const saveName = this.element("button", "Save name", "secondary-button"); saveName.type = "submit";
        const cancelName = this.button("Cancel", () => this.closeRunNameEditor(), "models-action");
        const nameActions = this.element("div", "", "models-actions"); nameActions.append(saveName, cancelName);
        nameEditor.append(this.field("models-edit-run-name", "Run name", nameInput), nameActions);
        nameEditor.addEventListener("submit", event => { event.preventDefault(); void this.saveRunName(); });
        nameEditor.addEventListener("keydown", event => {
            if (event.key === "Escape" && !this.state.actionBusy) { event.preventDefault(); event.stopPropagation(); this.closeRunNameEditor(); }
        });
        const status = this.element("p"); status.setAttribute("role", "status");
        const estimate = this.element("p", "", "models-help");
        const progress = this.element("progress"); progress.setAttribute("aria-label", "Current run stage progress");
        const stageTimings = this.element("details", "", "models-details"), stageList = this.element("ol");
        stageTimings.append(this.element("summary", "Stage timings"), stageList);
        const error = this.element("p", "", "models-error"); const result = this.element("div", "", "models-results");
        const actions = this.element("div", "", "models-actions");
        const cancel = this.button("Cancel run", this.handlers.onCancel, "models-action"); const duplicate = this.button("Duplicate with changes", this.handlers.onDuplicate, "models-action");
        const renew = this.button("Keep for at least 7 days from today", this.handlers.onRenew, "models-action");
        actions.append(cancel, duplicate, renew);
        const deletion = this.element("div", "", "models-delete");
        const remove = this.button("Delete run and results", this.handlers.onDelete, "models-action models-action-danger");
        const confirmation = this.element("div", "", "models-delete-confirmation"); confirmation.setAttribute("role", "group");
        confirmation.setAttribute("aria-label", "Confirm run deletion");
        const warning = this.element("p");
        warning.id = "models-delete-warning"; confirmation.setAttribute("aria-describedby", warning.id);
        const confirmActions = this.element("div", "", "models-delete-actions");
        const confirm = this.button("Delete run and results", this.handlers.onConfirmDelete, "models-action models-action-danger models-delete-confirm");
        const keep = this.button("Keep run", this.handlers.onKeepRun, "models-action");
        confirmActions.append(keep, confirm); confirmation.append(warning, confirmActions);
        confirmation.addEventListener("keydown", event => {
            if (event.key === "Escape" && !this.state.actionBusy) {
                event.preventDefault(); event.stopPropagation(); this.handlers.onKeepRun();
            }
        });
        deletion.append(remove, confirmation);
        const feedback = this.element("p", "", "models-help"); feedback.setAttribute("role", "status");
        const expiry = this.element("p", "", "models-help");
        const repeatHelp = this.element("p", "To repeat this calculation, open Raster statistics and choose the dataset, period and statistics.", "models-help");
        const inputs = this.element("details", "", "models-details provenance");
        const sources = this.element("div");
        const inputsBody = this.element("div");
        inputs.append(this.element("summary", "Provenance"), sources, this.element("h4", "Calculation settings"), inputsBody);
        const details = this.recipeDetails();
        const inputMapHost = this.element("div");
        this.elements.run.replaceChildren(heading, created, nameEditor, status, progress, estimate, stageTimings, error, result, inputMapHost, actions, repeatHelp, deletion, feedback, expiry, inputs, details.root);
        this.run = {id, inputMapHost, title, created, rename, nameEditor, nameInput, saveName, cancelName, editingName: false,
            status, progress, estimate, stageTimings, stageList, error, result, cancel, duplicate, repeatHelp, renew, deletion, remove, confirmation, warning, confirm, keep, feedback, expiry, inputs, sources, inputsBody, details};
    }

    /** Open the selected run's name while keeping its creation timestamp fixed.
     * @return {void}
     */
    openRunNameEditor() {
        const job = this.state.runs.find(run => run.jobId === this.run?.id);
        if (!job || this.state.actionBusy) return;
        this.run.editingName = true; this.run.nameInput.value = job.name ?? job.label;
        this.renderRun(this.state); this.run.nameInput.focus(); this.run.nameInput.select?.();
    }

    /** Discard an unsaved name and return focus to its Rename action.
     * @return {void}
     */
    closeRunNameEditor() {
        if (!this.run) return;
        this.run.editingName = false; this.renderRun(this.state); this.run.rename.focus();
    }

    /** Save the entered name and keep the editor open if the server rejects it.
     * @return {Promise<void>} Completion after saving and restoring focus when still on this run.
     */
    async saveRunName() {
        const run = this.run;
        if (!run?.editingName || this.state.actionBusy) return;
        const saved = await this.handlers.onRename(run.nameInput.value);
        if (saved && this.run === run) this.closeRunNameEditor();
    }

    /** Render run progress, results, saved inputs and deletion confirmation without replacing controls.
     * Saved choice parameters display their labels from the run's captured recipe.
     * A pending action on this run is announced when its message changes.
     * @param {Object} state Controller snapshot with validated saved inputs and parameter values.
     * @return {void}
     */
    renderRun(state) {
        const id = state.selectedRun; if (!id) return;
        if (this.run?.id !== id) this.buildRun(id);
        const r = this.run; const job = state.runs.find(run => run.jobId === id);
        r.title.textContent = job?.name ?? "Data tool run"; r.title.title = job?.label ?? "Data tool run";
        r.title.setAttribute("aria-label", job?.label ?? "Data tool run");
        r.created.textContent = job ? `Created ${formatModelRunCreatedTime(job)}` : "";
        r.rename.hidden = !job || job.status === "deleted" || r.editingName;
        r.rename.disabled = Boolean(state.actionBusy);
        r.nameEditor.hidden = !r.editingName || !job || job.status === "deleted";
        r.nameInput.disabled = r.saveName.disabled = r.cancelName.disabled = Boolean(state.actionBusy);
        r.saveName.textContent = state.renamingRun === id ? "Saving…" : "Save name";
        r.status.textContent = job ? describeModelProgress(job) : "Loading run…";
        renderStageTimings(r.stageTimings, r.stageList, job);
        r.error.textContent = state.invocationError || job?.error?.message || job?.error?.detail || ""; r.error.hidden = !r.error.textContent;
        r.cancel.hidden = !job || !ACTIVE_JOB_STATES.has(job.status); r.cancel.disabled = state.actionBusy || job?.status === "cancelling";
        r.duplicate.hidden = Boolean(state.duplicateRestricted);
        r.repeatHelp.hidden = !state.repeatInRasterStatistics;
        r.duplicate.disabled = !state.invocation || r.duplicate.hidden || Boolean(state.loading || state.libraryError || state.actionBusy);
        r.estimate.textContent = job ? describeCompletionEstimate(job, Date.now(), {showElapsed: true}) : "";
        r.estimate.hidden = !r.estimate.textContent;
        r.progress.hidden = job?.status !== "running";
        if (job?.progress.total > 0) { r.progress.max = job.progress.total; r.progress.value = job.progress.completed ?? 0; }
        else r.progress.removeAttribute("value");
        const available = job?.status === "ready" && Date.parse(job.expiresAt) > Date.now();
        r.renew.hidden = !available; r.renew.disabled = Boolean(state.actionBusy);
        r.remove.hidden = !job || ACTIVE_JOB_STATES.has(job.status) || job.status === "deleted" || state.deleteConfirmation === job.jobId;
        r.remove.disabled = Boolean(state.actionBusy);
        r.confirmation.hidden = !job || job.status === "deleted" || state.deleteConfirmation !== job.jobId;
        r.deletion.hidden = r.remove.hidden && r.confirmation.hidden;
        r.warning.textContent = `Delete “${job?.label ?? "this run"}” and all its result files? Its outputs will be removed from the map. You can undo this for 4 seconds.`;
        r.confirmation.setAttribute("aria-busy", String(Boolean(state.actionBusy)));
        r.confirm.textContent = state.actionBusy ? "Deleting…" : "Delete run and results";
        r.confirm.disabled = Boolean(state.actionBusy); r.keep.disabled = Boolean(state.actionBusy);
        const feedback = state.actionMessage ?? "";
        if (r.feedback.textContent !== feedback) r.feedback.textContent = feedback;
        r.feedback.hidden = !feedback;
        const invocation = state.invocation;
        let result = job?.result;
        if (result?.kind === "raster" && invocation) {
            const inputs = Object.entries(invocation.model.definition.inputs);
            const interval = inputs.find(([, input]) => input.type === "temporal_interval");
            const reduction = inputs.find(([, input]) => input.type === "temporal_reduction");
            if (interval && reduction) result = {...result, label: describeTemporalResult(invocation.inputs[interval[0]], invocation.inputs[reduction[0]])};
        }
        r.inputMapHost.hidden = !(available && result?.inputMaps && invocation && state.runInputMaps);
        if (!r.inputMapHost.hidden) {
            if (!r.inputMap) {
                const ui = {element: this.element.bind(this), field: this.field.bind(this),
                    button: this.button.bind(this), options: this.options.bind(this)};
                r.inputMap = this.getSetupIntegration(invocation.model.definition)?.buildRunInputMap?.(ui);
                if (r.inputMap) r.inputMapHost.append(r.inputMap.root);
            }
            r.inputMap?.renderResult(invocation, result.inputMaps, state.runInputMaps);
        }
        const modelId = job?.model.id;
        const signature = JSON.stringify([available, result, job?.artifacts, modelId]);
        if (r.resultSignature !== signature) {
            r.resultSignature = signature; r.result.replaceChildren();
            r.fileActions = [];
            if (available && result) r.fileActions = renderModelResult(r.result, result,
                job.artifacts?.availability === "available" ? job.artifacts : null, this.element.bind(this), this.handlers.onShowOutput, modelId);
        }
        updateModelFileActions(r.fileActions, state.outputPreviews);
        r.expiry.hidden = job?.status === "deleted";
        r.inputs.hidden = job?.status === "deleted";
        const sameExpiry = job?.expiresAt && job.expiresAt === job.metadataExpiresAt;
        r.expiry.textContent = job ? "Clearing this browser’s cookies removes your access." +
            (job.expiresAt ? ` ${sameExpiry ? "Results and inputs" : "Results"} expire ${new Date(job.expiresAt).toLocaleString()}.` : "") +
            (job.metadataExpiresAt && !sameExpiry ? ` Inputs expire ${new Date(job.metadataExpiresAt).toLocaleString()}.` : "") : "";
        if (invocation && (r.invocation !== invocation || r.datasetLabels !== state.habitatDatasetLabels || r.maskNames !== state.maskNames ||
            r.sourceDatasets !== state.sourceDatasets)) {
            if (this.sourceActions && (r.invocation !== invocation || r.sourceDatasets !== state.sourceDatasets)) {
                r.sourceView = state.sourceDatasets && createSourceDatasets(this.document, state.sourceDatasets, this.sourceActions);
                if (r.sourceView) r.sources.replaceChildren(r.sourceView.element);
                else r.sources.textContent = "Loading source datasets…";
            }
            r.maskNames = state.maskNames;
            r.sourceDatasets = state.sourceDatasets;
            r.invocation = invocation; r.datasetLabels = state.habitatDatasetLabels;
            r.inputsBody.replaceChildren(this.createCalculationSettings(invocation, state));
        } else if (!invocation) {
            r.sources.replaceChildren();
            r.sourceView = null;
            r.inputsBody.textContent = state.invocationError || "Loading inputs…";
            r.invocation = null;
        }
        r.sourceView?.refresh();
        const metadataAvailable = job && job.status !== "deleted" && (!job.metadataExpiresAt || Date.parse(job.metadataExpiresAt) > Date.now());
        r.details.preview.disabled = !metadataAvailable; r.details.model.hidden = r.details.run.hidden = !metadataAvailable;
        r.details.model.href = processingDownloadUrl(`/api/processing/jobs/${id}/model-yaml`, id, "model-yaml");
        r.details.run.href = processingDownloadUrl(`/api/processing/jobs/${id}/run-yaml`, id, "run-yaml");
        r.details.message.textContent = metadataAvailable ? `${job.model.title} · ${job.model.version}` : "The tool definition and inputs have expired.";
    }

    /** Describe the captured inputs and parameters in both run and raster details.
     * @param {Object} invocation Authorized saved model definition and effective inputs.
     * @param {Object} state Source datasets, available runs and private input names for display.
     * @param {boolean} [state.multiline] Put formula input roles on separate lines in the inspector.
     * @return {HTMLDListElement} A new definition list for this result.
     */
    createCalculationSettings(invocation, state) {
        const list = this.element("dl");
        const integration = this.getSetupIntegration(invocation.model.definition);
        const definitions = Object.entries(invocation.model.definition.inputs);
        const metricsName = definitions.find(([, input]) => input.type === "temporal_stack_metrics")?.[0];
        const metrics = metricsName && invocation.inputs[metricsName];
        const point = metrics?.pixelPoint;
        const pixelOnly = point && metrics.calculations.every(({expression}) =>
            !/\b(?:count|sum|mean|stdev|min|max|areaha)\s*\(/.test(expression));
        for (const [name, input] of definitions) {
            const value = invocation.inputs[name];
            const owned = integration?.describeInput?.(invocation, name);
            if (owned != null) {
                for (const row of owned) list.append(this.element("dt", row.label), this.element("dd", row.value));
                continue;
            }
            if (pixelOnly && input.type === "summary_area") continue;
            if (input.type === "temporal_stack_metrics") {
                if (point) list.append(this.element("dt", "Clicked pixel"),
                    this.element("dd", `latitude ${point.latitude}°, longitude ${point.longitude}°`));
                for (const {label, expression} of describeSeriesCalculations(value.calculations, invocation.model.id)) {
                    list.append(this.element("dt", "Statistic"), this.element("dd", label === expression
                        ? label : `${label} · ${expression}`));
                }
                continue;
            }
            if (input.type === "habitat_input_map") {
                list.append(this.element("dt", "Input raster"), this.element("dd", `${value.band} · ${value.year}`),
                    this.element("dt", "Analysis area"), this.element("dd", describeModelArea({kind: "catalogSelection", selection: value.selection}, invocation.vectorInputNames)));
                for (const [alias, method] of Object.entries(value.interpolation ?? {}))
                    list.append(this.element("dt", `Interpolation for ${alias}`), this.element("dd", interpolationLabels[method]));
                continue;
            }
            if (input.type === "habitat_stack") {
                for (const [key, weight] of Object.entries(value.predictorWeights ?? {})) {
                    const label = value.kind === "earthEngine" ? state.habitatDatasetLabels?.get(key) ?? key : key;
                    list.append(this.element("dt", `Predictor distance weight for ${label}`), this.element("dd", String(weight)));
                }
                if (value.kind === "earthEngine") {
                    list.append(this.element("dt", input.label), this.element("dd", `Prepared Earth Engine rasters · Assessment year ${value.year}`));
                    const groups = value.predictorDatasets || value.responseDatasets
                        ? [["predictorDatasets", "Predictor datasets"], ["responseDatasets", "Observed response datasets"]]
                        : [["predictorBands", "Predictor bands"], ["responseBands", "Observed response bands"]];
                    for (const [field, label] of groups)
                        list.append(this.element("dt", label), this.element("dd", value[field] == null ? "All configured bands"
                            : value[field].map(id => state.habitatDatasetLabels?.get(id) ?? id).join(", ")));
                    for (const [alias, method] of Object.entries(value.interpolation ?? {})) {
                        list.append(this.element("dt", `Interpolation for ${state.habitatDatasetLabels?.get(alias) ?? alias}`),
                            this.element("dd", interpolationLabels[method]));
                    }
                    continue;
                }
                if (value.assessmentYear !== undefined)
                    list.append(this.element("dt", input.label), this.element("dd", `Regional Catalog rasters · Assessment year ${value.assessmentYear}`));
                for (const [role, label] of [["predictors", "Predictor"], ["responses", "Observed response"]]) {
                    for (const row of value[role]) list.append(this.element("dt", `${label}: ${row.name}${row.band ? ` · Band ${row.band}` : ""}${role === "predictors" && row.name === value.categoricalPredictor ? " (categorical)" : ""}`),
                        this.element("dd", row.source.kind === "uploadedRaster" ? savedMaskName(row.source, state.maskNames) : describeModelRaster(row.source, state)));
                }
                continue;
            }
            const handler = getModelInputHandler(input);
            const description = handler ? handler.describe(value, input, {
                describeFilter: describeModelFilter, vectorInputNames: invocation.vectorInputNames, multiline: state.multiline,
                describeRaster: source => source.kind === "uploadedRaster" ? savedMaskName(source, state.maskNames) : describeModelRaster(source, state),
            }) :
                input.type === "optional_raster" ? value ? describeModelRaster(value, state) : "None" :
                input.type === "habitat_references" ? value.kind === "raster" ? `${describeModelRaster(value.source, state)} · ${value.source.kind === "uploadedRaster" ? UPLOADED_REFERENCE_RULE : CATALOG_REFERENCE_RULE}` :
                    describeModelArea(value.kind === "vector" ? {kind: "catalogSelection", selection: value.selection} : value, invocation.vectorInputNames) :
                input.type === "mask_source" && value.kind === "raster" ?
                `${describeModelRaster(value.source, state)} · valid cells greater than zero` :
                input.type === "raster" ? describeModelRaster(value, state) :
                    input.type === "temporal_interval" ? describeTemporalInterval(value) :
                        input.type === "temporal_reduction" ? describeTemporalReduction(value) :
                            input.type === "area_statistic" ? describeAreaStatistic(value) : describeModelArea(value, invocation.vectorInputNames);
            const raster = value?.kind === "raster" ? value.source : value;
            const label = raster?.kind === "uploadedRaster" ? `${input.label} · ${savedMaskName(raster, state.maskNames)}` : input.label;
            list.append(this.element("dt", label), this.element("dd", description));
        }
        for (const [name, parameter] of Object.entries(invocation.model.definition.parameters)) {
            const value = invocation.parameters[name];
            const description = parameter.type === "boolean" ? (value ? "On" : "Off")
                : parameter.type === "choice" ? parameter.choices.find(choice => choice.value === value).label
                : value === null ? "Not set" : `${value}${parameter.unit ? ` ${parameter.unit}` : ""}`;
            list.append(this.element("dt", parameter.label), this.element("dd", description));
        }
        return list;
    }

    /** Present compact, separate Undo status rows while keeping focused buttons stable.
     * @param {Object[]} notices Unexpired server-backed deletion offers.
     * @return {void}
     */
    renderDeletions(notices) {
        const ids = new Set(notices.map(value => value.deletionId));
        for (const [id, notice] of this.deletionNotices) {
            if (ids.has(id)) continue;
            if (notice.root.contains(this.document.activeElement)) this.focusPage();
            notice.root.remove(); this.deletionNotices.delete(id);
        }
        for (const deletion of notices) {
            let notice = this.deletionNotices.get(deletion.deletionId);
            if (!notice) {
                const root = this.element("div", "", "models-deletion-notice");
                const message = this.element("p");
                message.setAttribute("role", "status");
                const actions = this.element("div", "", "models-delete-actions");
                const undo = this.button("Undo", () => this.handlers.onUndoDelete(deletion.jobId), "models-action");
                const dismiss = this.button("Delete permanently", () => this.handlers.onDismissDelete(deletion.jobId), "models-action");
                undo.setAttribute("aria-label", `Undo deletion of ${deletion.label}`);
                dismiss.setAttribute("aria-label", `Delete permanently: ${deletion.label}`);
                actions.append(undo, dismiss); root.append(message, actions);
                notice = {root, message, undo, dismiss}; this.deletionNotices.set(deletion.deletionId, notice);
                this.elements.deletions.append(root);
            }
            const message = `“${deletion.label}” deleted. Undo until ${new Date(deletion.expiresAt).toLocaleTimeString()}.${deletion.busy ? " Updating…" : ""}`;
            if (notice.message.textContent !== message) notice.message.textContent = message;
            notice.root.setAttribute("aria-busy", String(Boolean(deletion.busy)));
            notice.undo.disabled = deletion.busy; notice.dismiss.disabled = deletion.busy;
        }
    }

    /** List matching library choices for the tool directory without changing the visible search.
     * @param {Object[]} library Recipes offered on this map.
     * @param {string} query Directory search text.
     * @return {string[]} Names in library order, including any workspace tool.
     */
    findToolNames(library, query) {
        const search = query.trim().toLowerCase();
        const groups = groupToolChoices(library, search);
        const names = [...groups.values()].flat().map(({model, guide}) => guide?.name ?? model.title);
        if (this.libraryEntry?.keywords.includes(search)) names.push(this.libraryEntry.name);
        return names;
    }

    /** Count matches against the available tools and show them in library order. Preserve the caret
     * while typing, collapsed topics outside search and focus on equivalent results.
     * @param {Object[]} library Recipes offered by the controller.
     * @param {string} query Current search text.
     * @param {Object|null} [openModel=null] Recipe with an open setup in this workspace.
     * @param {boolean} [selectionOnly=false] Offer only recipes compatible with the supplied selection.
     * @return {void}
     */
    renderLibraryItems(library, query, openModel = null, selectionOnly = false) {
        if (this.elements.query.value !== query) this.elements.query.value = query;
        const search = query.trim().toLowerCase();
        const extra = this.libraryEntry;
        const showExtra = Boolean(extra && !selectionOnly && extra.keywords.includes(search));
        if (extra) {
            extra.section.hidden = !showExtra;
            if (showExtra && search) extra.section.open = true;
        }
        const available = library.length + Number(Boolean(extra && !selectionOnly));
        if (library === this.pickerLibrary && search === this.pickerSearch &&
            openModel === this.pickerOpenModel && showExtra === this.pickerExtra && available === this.pickerCount) return;
        this.pickerCount = available;
        this.pickerOpenModel = openModel;
        this.pickerExtra = showExtra;
        if (search !== this.pickerSearch) this.elements.panel.scrollTop = 0;
        this.pickerLibrary = library;
        this.pickerSearch = search;
        const groups = groupToolChoices(library, search);
        const signature = JSON.stringify([search, showExtra, available, selectionOnly, openModel?.id, openModel?.version, ...groups]);
        if (signature === this.librarySignature) return;
        this.librarySignature = signature;
        this.topicVisibility ??= new Map();
        let count = showExtra ? 1 : 0;
        const sections = [];
        for (const [title, choices] of groups) {
            const section = this.element("details", "", "models-topic");
            const heading = this.element("summary", title);
            heading.append(this.element("span", String(choices.length)));
            section.append(heading);
            section.open = Boolean(search) || selectionOnly || (this.topicVisibility.get(title) ?? true);
            if (!search && !selectionOnly) {
                section.addEventListener("toggle", () => this.topicVisibility.set(title, section.open));
            }
            for (const {model, guide} of choices) {
                const name = guide?.name ?? model.title;
                const open = this.button("", () => this.handlers.onChoose(model), "task-row models-tool");
                const description = this.element("span");
                const result = this.element("small", guide?.result ?? model.description);
                result.id = "models-tool-purpose-" + count++;
                const title = this.element("strong", name);
                const resumed = openModel?.id === model.id && openModel.version === model.version;
                if (resumed) {
                    const badge = this.element("span", "Open", "panel-open");
                    badge.id = result.id + "-open";
                    title.append(badge);
                }
                description.append(title, result);
                if (guide) open.append(toolDiagram(this.document, guide));
                open.append(description);
                open.setAttribute("aria-label", name);
                open.setAttribute("aria-describedby", resumed ? result.id + "-open " + result.id : result.id);
                section.append(open);
            }
            sections.push(section);
        }
        this.elements["library-items"].replaceChildren(...sections);
        this.elements["library-count"].textContent =
            (search ? count + " of " : "") + available + (available === 1 ? " tool" : " tools");
    }

    /** Present the selected Data tools page and keep the match count in the library.
     * Update run history while visible and before returning focus from its modal dialog.
     * Preserve keyboard focus on a run button when other runs are added or removed.
     * An offered retry remains visible and focusable while its request is in progress.
     * @param {Object} state Controller snapshot.
     * @return {void}
     */
    render(state) {
        const resumeSetup = state.active && state.page === "setup" &&
            (!this.state?.active || this.state.page !== "setup") && this.setup?.id === state.draft?.id;
        this.state = state;
        for (const page of ["library", "setup", "runs", "run"]) this.elements[page].hidden = state.page !== page;
        const setupTitle = state.draft?.model.title ?? "";
        this.selectionSource.hidden = !state.selectionLabel || state.page !== "library";
        this.selectionSource.textContent = state.selectionLabel ?? "";
        this.openers[0].hidden = Boolean(state.noModelsSelected);
        this.openers[2].hidden = !state.draft || state.noModelsSelected;
        this.resumeLabel.textContent = state.draft?.label || setupTitle;
        this.elements.back.hidden = state.page !== "setup" && state.page !== "run";
        this.elements.back.textContent = state.page === "setup" ? "Data tools" : "View runs";
        this.elements.heading.hidden = state.page === "setup" || state.page === "run";
        this.elements.heading.textContent = state.page === "runs" ? "View runs" : "Data tools";
        this.elements.page.setAttribute("aria-label", {library: "Data tools", setup: setupTitle,
            runs: "View runs", run: "Run details"}[state.page]);
        this.elements["setup-heading"].hidden = state.page !== "setup";
        const pageError = state.page === "runs" ? state.historyError : state.libraryError;
        const error = state.error || (state.page === "setup" ? "" : pageError || state.observationError) || "";
        this.elements.error.textContent = error; this.elements.error.hidden = !error;
        this.renderDeletions(state.deletions ?? []);
        const openModel = state.setupOpen && !state.selectionLabel ? state.draft.model : null;
        this.renderLibraryItems(state.library, state.query, openModel, Boolean(state.selectionLabel));
        this.elements["library-count"].hidden = state.page !== "library" || state.loading || Boolean(state.libraryError);
        const noMatches = !this.pickerExtra && !this.elements["library-items"].children.length && !state.libraryError;
        this.elements["show-all-tools"].hidden = !noMatches || (!state.library.length && !this.libraryEntry) || Boolean(state.loading);
        let libraryStatus = noMatches ? "No matching tools." : "";
        if (state.noModelsSelected) libraryStatus = "This map has no data tools. Choose View runs to see earlier work.";
        if (state.missingModels) libraryStatus = "One of this map’s data tools is unavailable.";
        this.elements["library-status"].textContent = state.loading ? "Loading data tools…" : libraryStatus;
        this.renderSetup(state); this.renderSubmissionStatus(state); this.renderRun(state);
        const closingClearDialog = this.elements["clear-dialog"].open && !state.clearRunsConfirmation;
        if (state.page === "runs" && (state.active || closingClearDialog)) this.renderRunHistory(state);
        this.renderClearRunsDialog(state);
        this.renderSetupDecision(state);
        if (resumeSetup) this.#restoreSetupPosition();
        this.elements.yaml.hidden = !state.yaml; this.elements.yaml.textContent = state.yaml ?? "";
    }

    /** Show the current submission or recovery action next to its control.
     * Keep the live message stable as the elapsed timer ticks. Time spent with
     * Data tools closed counts toward the wait when the user returns.
     * @param {Object} state Controller snapshot, including any pre-acceptance action.
     * @return {void}
     */
    renderSubmissionStatus(state) {
        const feedback = this.elements.feedback;
        const host = state.page === "setup" && this.setup ? this.setup.form : this.elements["feedback-home"];
        if (feedback.parentElement !== host) host.append(feedback);
        const wait = state.submissionWait, status = this.elements["recovery-message"];
        this.elements.recovery.hidden = !wait && !state.pending;
        const retry = this.elements.recover;
        retry.setAttribute("aria-disabled", String(state.submitting));
        if (!state.submitting) retry.hidden = !state.pending;
        const message = wait?.message ?? (state.pending
            ? `Couldn’t confirm whether “${state.pending.label}” started. Check run resends the same inputs. It opens the existing run or starts it if the first request never arrived.` : "");
        if (status.textContent !== message) status.textContent = message;

        const elapsed = this.elements["submission-elapsed"];
        if (wait) this.waitStarted ??= performance.now();
        else this.waitStarted = null;
        elapsed.hidden = !wait || !state.active;
        if (elapsed.hidden) {
            clearInterval(this.waitTimer); this.waitTimer = null;
        } else if (this.waitTimer === null) {
            const update = () => {
                const seconds = Math.floor((performance.now() - this.waitStarted) / 1000);
                const minutes = Math.floor(seconds / 60);
                elapsed.textContent = seconds ? `${minutes ? `${minutes} min ` : ""}${seconds % 60} sec` : "";
            };
            update(); this.waitTimer = setInterval(update, 1000);
        }
    }

    /** Show the latest run names, progress and order, and update the history controls.
     * @param {Object} state Controller snapshot with ordered runs and pagination state.
     * @return {void}
     */
    renderRunHistory(state) {
        const retainedRuns = new Set(state.runs.map(job => job.jobId));
        for (const [id, card] of this.runCards) {
            if (retainedRuns.has(id)) continue;
            card.root.remove(); this.runCards.delete(id);
        }
        const runList = this.elements["runs-list"];
        for (const [index, job] of state.runs.entries()) {
            let card = this.runCards.get(job.jobId);
            if (!card) {
                const root = this.element("article", "", "models-card");
                const heading = this.element("h3"); const button = this.button(job.name, () => this.handlers.onRun(job.jobId), "models-card-open models-name");
                heading.append(button);
                const status = this.element("small", "", "models-help"); root.append(heading, status); card = {root, button, status}; this.runCards.set(job.jobId, card);
                // Creation time and job ID fix the relative order of the retained cards.
                runList.insertBefore(root, runList.children[index] ?? null);
            }
            card.button.textContent = job.name; card.button.title = job.label; card.button.setAttribute("aria-label", job.label);
            card.status.textContent = `${describeModelProgress(job)} · ${formatModelRunCreatedTime(job)}`;
        }
        this.elements["runs-status"].textContent = state.clearRunsMessage || (state.historyLoading ? "Loading runs…" : state.runs.length ? "" : "No runs in this browser yet.");
        this.elements.more.hidden = !state.nextCursor; this.elements.more.disabled = state.historyLoading;
        this.elements["refresh-runs"].disabled = state.historyLoading;
        this.elements["clear-runs"].disabled = Boolean(state.historyLoading || (!state.nextCursor && !state.runs.some(job => !ACTIVE_JOB_STATES.has(job.status))));
    }

    /** Explain what would be discarded and focus the safe choice, even when opened from outside Data tools.
     * @param {{replacementTarget?:string,draft:Object|null}} state Proposed destination and retained inputs.
     * @return {void}
     */
    renderSetupDecision({replacementTarget, draft}) {
        const dialog = this.elements["replace-dialog"];
        if (!replacementTarget) {
            if (dialog.open) dialog.close();
            return;
        }
        const name = draft.label.trim() || draft.model.title;
        this.elements["replace-warning"].textContent =
            `Opening ${replacementTarget} will discard the inputs and run name for “${name}”.`;
        if (!dialog.open) {
            dialog.showModal();
            this.elements["keep-setup"].focus();
        }
    }

    /** Show the finished-run count and deletion choices above the hidden history panel.
     * Return focus to the available history control when the decision ends.
     * @param {{page:string,clearRunsConfirmation:import("./controller.js").FinishedRunDeletion|null}} state Current page and deletion request.
     * @return {void}
     */
    renderClearRunsDialog(state) {
        const dialog = this.elements["clear-dialog"], confirmation = state.clearRunsConfirmation;
        if (!confirmation || state.page !== "runs") {
            if (dialog.open) {
                dialog.close();
                if (state.page === "runs") {
                    const trigger = this.elements["clear-runs"];
                    (trigger.disabled ? this.elements.heading : trigger).focus();
                }
            }
            return;
        }
        const {remainingRunIds, total, deleting, error} = confirmation;
        const keep = this.elements["keep-runs"], confirm = this.elements["confirm-clear"];
        const progress = this.elements["clear-progress"], failure = this.elements["clear-error"];
        const count = total === 1 ? "1 finished run" : `${total} finished runs`;
        let message = "Checking finished runs…";
        if (remainingRunIds) message = deleting || error
            ? `Deleted ${total - remainingRunIds.size} of ${count}.` : `${count} will be deleted.`;
        if (progress.textContent !== message) progress.textContent = message;
        failure.hidden = !error || deleting;
        failure.textContent = failure.hidden ? "" : `Could not confirm every deletion. ${error} Retry to finish.`;
        keep.disabled = deleting;
        keep.textContent = remainingRunIds && remainingRunIds.size < total ? "Keep remaining runs" : "Keep runs";
        confirm.disabled = !remainingRunIds?.size || deleting;
        confirm.textContent = deleting ? "Deleting…" : error ? "Retry deletion" : "Delete runs and results";
        if (!dialog.open) { dialog.showModal(); keep.focus(); }
    }

    /** Release the page tab strip and detach the view’s persistent event listeners.
     * @return {void}
     */
    destroy() {
        clearInterval(this.waitTimer);
        if (this.elements["clear-dialog"].open) this.elements["clear-dialog"].close();
        if (this.elements["replace-dialog"].open) this.elements["replace-dialog"].close();
        for (const controls of Object.values(this.setup?.inputs ?? {})) controls.dispose?.();
        for (const [node, event, callback] of this.listeners) node.removeEventListener(event, callback);
    }
}

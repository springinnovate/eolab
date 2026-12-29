/** Render planning-tool authoring controls without reading map or transport state. */

import { ScenarioView } from "./scenario-view.js";

/** Author actions supplied by the Planning controller.
 * @typedef {Object} PlanningActions
 * @property {()=>void} onOpen Show the panel.
 * @property {()=>void} onClose Hide the panel.
 * @property {()=>void} onNew Start a new tool.
 * @property {()=>void} onLibrary Return to the saved-tool list.
 * @property {()=>Promise<void>} onRetryLibrary Retry loading saved planning tools.
 * @property {()=>void} onResume Return to the retained draft.
 * @property {(id:string)=>Promise<void>} onLoad Open a saved tool.
 * @property {()=>Promise<void>} onSave Persist the current draft.
 * @property {(title:string)=>void} onTitle Edit the title.
 * @property {(role:"aoi"|"parcels",key:string)=>void} onLayer Choose a live layer.
 * @property {(field:string)=>void} onIdField Choose the original ID field.
 * @property {()=>Promise<void>} onCheckIds Validate original IDs.
 * @property {(role:"aoi"|"parcels")=>void} onFilter Open the ordinary filter editor.
 * @property {()=>void} onAddIntervention Append an intervention.
 * @property {(id:string,label:string)=>void} onIntervention Rename an intervention.
 * @property {(id:string)=>void} onRemoveIntervention Remove an intervention.
 */

/** Present the saved-tool library and one retained configuration form. */
export class PlanningView {
    /** Build controls inside the existing Planning panel.
     * @param {Document} [documentContext=document] Owning browser document.
     * @param {Object} [options={}] Workspace presentation supplied by composition.
     * @param {SVGSVGElement} [options.diagram] Parcel illustration for the entry and library.
     * @param {()=>void} [options.onDataTools] Return to the tool directory.
     * @param {(context:{source:string,scope:string})=>void} [options.onContext] Describe the current work in Panels.
     */
    constructor(documentContext = document, {diagram, onDataTools, onContext} = {}) {
        this.onContext = onContext;
        this.document = documentContext; this.panel = documentContext.querySelector("#planning-panel");
        this.openButton = documentContext.querySelector("#open-planning"); this.callbacks = null;
        this.interventionRows = new Map();
        const header = this.element("header", "", "planning-header");
        this.heading = this.element("h2", "Planning");
        this.close = documentContext.querySelector("#close-planning");
        header.append(this.heading);
        this.error = this.element("p", "", "planning-error"); this.error.setAttribute("role", "alert");
        this.message = this.element("p", "", "planning-help"); this.message.setAttribute("role", "status");
        this.library = this.element("div", "", "planning-library");
        const libraryActions = this.element("div", "", "planning-actions");
        this.create = this.button("New planning tool", () => this.requestEditor(null));
        this.retryLibrary = this.button("Retry loading saved tools", () => this.callbacks.onRetryLibrary());
        this.resume = this.button("Resume editing", () => this.callbacks.onResume());
        libraryActions.append(this.create, this.retryLibrary, this.resume);
        this.tools = this.element("div", "", "planning-tool-list");
        if (diagram) {
            this.openButton.prepend(diagram.cloneNode(true));
            const figure = this.element("figure", "", "planning-illustration");
            const caption = this.element("figcaption");
            caption.append(this.element("span", "Parcels"), this.element("span", "One scenario"));
            figure.append(diagram, caption);
            this.library.append(figure);
        }
        this.create.classList.add("planning-primary");
        this.library.append(this.element("p", "Choose an area, its parcels and the actions people can assign to them. Each scenario keeps its own choices.", "planning-help"),
            libraryActions, this.element("h3", "Your planning tools"), this.tools);
        this.navigation = this.element("nav", "", "planning-path");
        this.navigation.setAttribute("aria-label", "Planning");
        if (onDataTools) {
            const directory = this.button("Data tools", onDataTools);
            directory.className = "task-back";
            this.navigation.append(directory);
        }
        this.form = this.element("form", "", "planning-form");
        this.back = this.button("Your planning tools", () => this.callbacks.onLibrary());
        this.title = this.element("input"); this.title.type = "text"; this.title.maxLength = 160; this.title.required = true;
        this.title.addEventListener("input", () => this.callbacks.onTitle(this.title.value));
        this.aoi = this.element("select"); this.aoi.required = true;
        this.parcels = this.element("select"); this.parcels.required = true;
        this.aoi.addEventListener("change", () => this.callbacks.onLayer("aoi", this.aoi.value));
        this.parcels.addEventListener("change", () => this.callbacks.onLayer("parcels", this.parcels.value));
        this.aoiFilter = this.button("Edit area filter", () => this.callbacks.onFilter("aoi"));
        this.parcelFilter = this.button("Edit parcel filter", () => this.callbacks.onFilter("parcels"));
        this.aoiSummary = this.element("p", "", "planning-help"); this.parcelSummary = this.element("p", "", "planning-help");
        const areaGroup = this.element("fieldset"); areaGroup.append(this.element("legend", "Area and parcels"),
            this.element("p", "Use a drawing or choose Duplicate layer on a polygon layer in Map layers. Changing its filter also changes the planning tool.", "planning-help"),
            this.field("planning-aoi", "Area of interest", this.aoi), this.aoiSummary, this.aoiFilter,
            this.field("planning-parcels", "Parcel layer", this.parcels), this.parcelSummary, this.parcelFilter);
        this.idField = this.element("select"); this.idField.required = true;
        this.idField.addEventListener("change", () => this.callbacks.onIdField(this.idField.value));
        this.checkIds = this.button("Check parcel IDs", () => this.callbacks.onCheckIds());
        this.idMessage = this.element("p", "", "planning-help"); this.idMessage.setAttribute("role", "status");
        this.idHelp = this.element("p", "", "planning-help");
        areaGroup.append(this.field("planning-parcel-id", "Unique parcel ID field", this.idField),
            this.idHelp, this.checkIds, this.idMessage);
        const interventions = this.element("fieldset");
        this.interventions = this.element("div", "", "planning-interventions");
        this.addIntervention = this.button("Add intervention", () => this.callbacks.onAddIntervention());
        interventions.append(this.element("legend", "Allowed interventions"),
            this.element("p", "Add up to 64 choices for each parcel.", "planning-help"), this.interventions, this.addIntervention);
        this.saveButton = this.element("button", "Save planning tool", "planning-action planning-primary"); this.saveButton.type = "submit";
        this.saveStatus = this.element("span", "", "planning-help");
        const saveActions = this.element("div", "", "planning-actions"); saveActions.append(this.saveButton, this.saveStatus);
        this.saveHelp = this.element("p", "", "planning-help");
        this.saveHelp.id = "planning-save-help";
        this.saveButton.setAttribute("aria-describedby", this.saveHelp.id);
        this.form.append(this.back, this.field("planning-title", "Planning tool name", this.title), areaGroup, interventions, this.saveHelp, saveActions);
        this.form.addEventListener("submit", event => { event.preventDefault(); this.callbacks.onSave(); });
        this.replacement = this.element("dialog", "", "planning-replacement");
        const question = this.element("h2", "Discard unsaved changes?");
        question.id = "planning-replace-question";
        this.replaceMessage = this.element("p");
        this.replaceMessage.id = "planning-replace-message";
        this.replacement.setAttribute("aria-labelledby", question.id);
        this.replacement.setAttribute("aria-describedby", this.replaceMessage.id);
        this.keepEditing = this.button("Keep editing", () => {
            this.replacement.close();
            this.callbacks.onResume();
            this.focusTitle();
        });
        this.discard = this.button("", () => {
            const tool = this.pendingTool;
            this.replacement.close();
            this.openEditor(tool);
        });
        const decisions = this.element("div", "", "planning-actions");
        decisions.append(this.keepEditing, this.discard);
        this.replacement.append(question, this.replaceMessage, decisions);
        this.replacement.addEventListener("cancel", event => {
            event.preventDefault();
            this.replacement.close();
            this.resume.focus();
        });
        this.panel.append(this.navigation, header, this.error, this.message, this.library, this.form);
        this.openListener = () => this.callbacks.onOpen();
    }

    /** Ask before replacing the retained draft from either library entry point.
     * @param {import("./api.js").PlanningSummary|null} tool Saved choice, or null for a new tool.
     * @return {void}
     */
    requestEditor(tool) {
        if (!this.unsavedTitle) {
            this.openEditor(tool);
            return;
        }
        this.pendingTool = tool;
        this.replaceMessage.textContent = `You’ll lose your edits to “${this.unsavedTitle}” if you ` +
            (tool ? `open “${tool.title}”.` : "start a new planning tool.");
        this.discard.textContent = tool ? "Discard and open" : "Discard and start new";
        // The inspector is hidden while a modal is open, so it cannot host the decision.
        this.document.body.append(this.replacement);
        this.replacement.showModal();
        this.keepEditing.focus();
    }

    /** Open the chosen editor once there are no edits left to protect.
     * @param {import("./api.js").PlanningSummary|null} tool Saved choice, or null for a new tool.
     * @return {void}
     */
    openEditor(tool) {
        if (tool) void this.callbacks.onLoad(tool.id);
        else this.callbacks.onNew();
    }

    /** Add participant controls to the existing Planning panel.
     * @param {()=>void} leave Return to the saved tool library.
     * @return {ScenarioView} The view for participant actions and state.
     */
    addScenarioView(leave) {
        this.participantView = new ScenarioView(this, leave);
        this.navigation.append(this.participantView.back);
        return this.participantView;
    }

    /** Connect author action callbacks after the view is constructed.
     * @param {PlanningActions} callbacks Planning-owned actions. @return {void}
     */
    bind(callbacks) {
        this.callbacks = callbacks;
        this.openButton.addEventListener("click", this.openListener);
        this.close.addEventListener("click", callbacks.onClose);
    }

    /** Create an owned text-only element.
     * @template {keyof HTMLElementTagNameMap} Tag
     * @param {Tag} tag HTML tag. @param {string} [text=""] Text content. @param {string} [className=""] CSS classes.
     * @return {HTMLElementTagNameMap[Tag]} Detached element of the requested kind.
     */
    element(tag, text = "", className = "") {
        const node = this.document.createElement(tag); node.textContent = text; if (className) node.setAttribute("class", className); return node;
    }

    /** Create an accessible ordinary action button.
     * @param {string} label Visible action. @param {()=>void} action Click handler. @return {HTMLButtonElement} Button.
     */
    button(label, action) { const button = this.element("button", label, "planning-action"); button.type = "button"; button.addEventListener("click", action); return button; }

    /** Associate a visible label with one form control.
     * @param {string} id Stable control ID. @param {string} text Visible label. @param {HTMLElement} control Form control.
     * @return {HTMLElement} Field containing the label and control.
     */
    field(id, text, control) {
        control.id = id; const wrapper = this.element("div", "", "planning-field"), label = this.element("label", text);
        label.setAttribute("for", id); wrapper.append(label, control); return wrapper;
    }

    /** Replace choices while preserving an unavailable selected value as an explicit option.
     * @param {HTMLSelectElement} control Existing select. @param {Array<{value:string,label:string}>} choices Eligible options.
     * @param {string} selected Selected value. @param {string} placeholder Empty-choice label. @return {void}
     */
    options(control, choices, selected, placeholder) {
        const values = [{value: "", label: placeholder}, ...choices];
        if (selected && !values.some(value => value.value === selected)) values.push({value: selected, label: "Selected layer or field unavailable"});
        control.replaceChildren(...values.map(value => { const option = this.element("option", value.label); option.value = value.value; return option; }));
        control.value = selected;
    }

    /** Show library feedback and explain what saving the selected layers will share.
     * Preserve the editor's text inputs and intervention identities across updates.
     * @param {import("./controller.js").PlanningState} state Planning-owned view state.
     * @param {Map<string,Object>} savedLayers Saved definitions retained for unavailable role labels.
     * @return {void}
     */
    render(state, savedLayers) {
        const busy = state.saving || state.loading, draft = state.draft;
        this.panel.setAttribute("aria-busy", String(busy));
        this.library.hidden = state.page !== "library"; this.form.hidden = state.page !== "editor" || !draft;
        if (this.participantView) {
            const participant = state.page === "participant";
            this.participantView.root.hidden = this.participantView.back.hidden = !participant;
            this.panel.classList.toggle("planning-participant", participant);
        }
        if (state.page === "participant") {
            this.error.hidden = this.message.hidden = true;
            return;
        }
        this.heading.textContent = state.page === "editor" ? "Edit planning tool" : "Planning";
        this.onContext?.({
            source: state.page === "editor" ? draft.title.trim() || "New planning tool" : "Your planning tools",
            scope: state.page === "editor" && state.dirty ? "Unsaved changes" : "",
        });
        const {libraryStatus} = state;
        const refreshingList = state.page === "library" && libraryStatus.phase === "loading";
        const libraryError = state.page === "library" && libraryStatus.phase === "error" ? libraryStatus.message : "";
        this.error.textContent = state.error || libraryError; this.error.hidden = !this.error.textContent;
        this.message.textContent = state.loading ? "Opening planning tool and its map layers…"
            : refreshingList ? "Loading saved planning tools…" : state.message;
        this.message.hidden = !this.message.textContent;
        this.unsavedTitle = state.dirty ? draft.title.trim() || "New planning tool" : null;
        this.create.disabled = busy;
        this.retryLibrary.hidden = !libraryError;
        this.retryLibrary.disabled = state.saving;
        this.resume.hidden = !draft; this.resume.disabled = busy;
        this.tools.setAttribute("aria-busy", String(libraryStatus.phase === "loading"));
        this.tools.replaceChildren(...state.library.map(tool => {
            const button = this.button(tool.title, () => this.requestEditor(tool)); button.disabled = busy;
            button.setAttribute("class", "planning-tool");
            if (!this.participantView) return button;
            const row = this.element("div", "", "planning-actions");
            const destination = state.dirty ? " in a new tab" : "";
            const link = this.element("a", "Open scenarios" + destination);
            link.href = `/?planningTool=${encodeURIComponent(tool.id)}`;
            link.setAttribute("aria-label", `Open scenarios for ${tool.title}${destination}`);
            if (state.dirty) {
                link.target = "_blank";
                link.rel = "noopener";
            }
            row.append(button, link);
            return row;
        }));
        if (libraryStatus.phase === "ready" && !state.library.length) {
            this.tools.append(this.element("p", "No planning tools saved yet.", "planning-help"));
        }
        if (!draft) return;
        if (this.title.value !== draft.title) this.title.value = draft.title;
        const choices = state.choices.map(choice => ({value: choice.key, label: choice.label}));
        this.options(this.aoi, choices, draft.aoiKey, "Choose an area layer…");
        this.options(this.parcels, choices, draft.parcelKey, "Choose a parcel layer…");
        const aoi = state.choices.find(choice => choice.key === draft.aoiKey), parcels = state.choices.find(choice => choice.key === draft.parcelKey);
        for (const [choice, key, summary, button] of [[aoi, draft.aoiKey, this.aoiSummary, this.aoiFilter], [parcels, draft.parcelKey, this.parcelSummary, this.parcelFilter]]) {
            const saved = key.startsWith("missing:") ? savedLayers.get(key.slice(8)) : null;
            summary.textContent = choice ? choice.filterSummary : saved ? `${saved.customName ?? saved.catalogItem?.id ?? "Drawn polygons"}: couldn’t restore this layer. Choose another layer.` : key ? "This layer is no longer in Map layers." : "";
            button.disabled = busy || !choice;
        }
        const automaticIds = !!parcels?.builtInId;
        this.saveHelp.textContent = (aoi?.builtInId || parcels?.builtInId
            ? "Saving links the drawings you selected. Anyone with the scenarios link can open the tool and see the " +
                "latest saved polygons, including those hidden by filters. Only the browser that created a drawing can edit it. "
            : "Anyone with the scenarios link can open the latest saved tool. ") +
            "Use this browser to edit the tool. Participants’ scenarios stay private.";
        this.options(this.idField, automaticIds ? [{value: parcels.builtInId, label: "Polygon ID (automatic)"}]
            : (parcels?.idFields ?? []).map(field => ({value: field.name, label: field.name})), draft.parcelIdField, "Choose a parcel ID field…");
        this.idHelp.textContent = automaticIds
            ? "Each polygon has a permanent ID. Names and notes can repeat."
            : "Choose an original text or integer field. Every parcel needs a unique ID, including filtered-out parcels.";
        this.idMessage.textContent = state.idCheck.message;
        this.idMessage.setAttribute("class", state.idCheck.phase === "error" ? "planning-error" : "planning-help");
        this.checkIds.disabled = busy || !parcels || !draft.parcelIdField || state.idCheck.phase === "checking";
        this.checkIds.hidden = automaticIds;
        this.idField.disabled = busy || !parcels || automaticIds;
        this.title.disabled = this.aoi.disabled = this.parcels.disabled = busy;
        this.addIntervention.disabled = busy || draft.interventions.length >= 64;
        this.back.disabled = state.saving; this.saveButton.disabled = busy;
        this.saveButton.textContent = state.saving ? "Saving…" : "Save planning tool";
        this.saveStatus.textContent = state.dirty && !state.saving ? "Unsaved changes" : "";
        const ids = new Set(draft.interventions.map(item => item.id));
        for (const [id, row] of this.interventionRows) { if (!ids.has(id)) { row.root.remove(); this.interventionRows.delete(id); } }
        for (const [index, intervention] of draft.interventions.entries()) {
            let row = this.interventionRows.get(intervention.id);
            if (!row) {
                const root = this.element("div", "", "planning-intervention-row"), input = this.element("input");
                input.type = "text"; input.maxLength = 160; input.required = true;
                input.addEventListener("input", () => this.callbacks.onIntervention(intervention.id, input.value));
                const remove = this.button("Remove", () => this.callbacks.onRemoveIntervention(intervention.id));
                root.append(input, remove); row = {root, input, remove}; this.interventionRows.set(intervention.id, row); this.interventions.append(root);
            }
            if (row.input.value !== intervention.label) row.input.value = intervention.label;
            row.input.setAttribute("aria-label", `Intervention ${index + 1} name`);
            row.remove.setAttribute("aria-label", `Remove intervention ${index + 1}`);
            row.input.disabled = row.remove.disabled = busy;
        }
    }

    /** Focus a new configuration's name. @return {void} */
    focusTitle() { this.title.focus(); }

    /** Focus the newly appended intervention's name. @return {void} */
    focusLastIntervention() { [...this.interventionRows.values()].at(-1)?.input.focus(); }

    /** Dismiss any unfinished choice and detach the Planning entry point and tab actions. @return {void} */
    destroy() {
        this.replacement.close();
        this.replacement.remove();
        this.openButton.removeEventListener("click", this.openListener);
        this.close.removeEventListener("click", this.callbacks.onClose);
    }
}

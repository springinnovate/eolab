/** DOM presentation and browser-link interaction for portable saved maps. */
import { suggestMapLinkName } from "./api-client.js";
import { reviewMapSharing, unlockSharedMap } from "./sharing-dialogs.js";
import { VISITOR_CONTROLS_VERSION, resolveVisitorControls, visitorInitialPanels } from "../visitor-controls.js";

/** @typedef {ReadonlyArray<{id:string,title:string}>} PublisherModels */

/**
 * Save each partial group as enabled so visitors can use its checked items.
 * @param {HTMLFieldSetElement} fields Visitor controls in one form.
 * @return {import("../visitor-controls.js").VisitorControls} Choices to send with the map document.
 */
function readVisitorControls(fields) {
    return {
        version: VISITOR_CONTROLS_VERSION,
        choices: Object.fromEntries([...fields.querySelectorAll("input[data-visitor-control]")]
            .map(input => [input.dataset.visitorControl, input.checked || input.indeterminate])),
        initialPanels: Object.fromEntries([...fields.querySelectorAll("input[data-visitor-panel-open]")]
            .map(input => [input.dataset.visitorPanelOpen, input.checked])),
        modelIds: [...fields.querySelectorAll("input[data-visitor-model-id]")]
            .filter(input => input.checked).map(input => input.dataset.visitorModelId),
    };
}

/**
 * Apply a publisher's checkbox change and show how many individual options are on in each group.
 * @param {HTMLFieldSetElement} fields Visitor controls in one form.
 * @param {HTMLInputElement} [changed] Checkbox the publisher toggled. Omit when loading choices.
 * @return {void}
 */
function updateVisitorChoiceInputs(fields, changed) {
    const runModels = fields.querySelector('[data-visitor-control="runModels"]');
    if (changed?.dataset.visitorGroup !== undefined) {
        for (const input of changed.closest("fieldset").querySelectorAll("input")) {
            if (!input.disabled) input.checked = changed.checked;
            if (input === runModels) fields.dataset.selectNewModels = String(changed.checked);
        }
    }
    for (const opening of fields.querySelectorAll("input[data-visitor-panel-open]")) {
        const panel = fields.querySelector(`[data-visitor-control="${opening.dataset.visitorPanelOpen}"]`);
        if (opening === changed && opening.checked) panel.checked = true;
        if (!panel.checked) opening.checked = false;
    }

    // Before discovery, the Data tools switch itself lets the publisher opt out.
    const hasModels = fields.querySelectorAll("input[data-visitor-model-id]").length > 0;
    for (const group of fields.querySelectorAll("input[data-visitor-group]")) {
        const items = [...group.closest("fieldset").querySelectorAll("input")].filter(input =>
            input.dataset.visitorGroup === undefined || (input === runModels && !hasModels && !input.disabled));
        const count = items.filter(input => input.checked).length;
        group.checked = count > 0 && count === items.length;
        group.indeterminate = count > 0 && !group.checked;
        group.nextElementSibling.textContent = count === 0 ? "Off" : group.checked ? "All on" : `${count} of ${items.length} on`;
        if (group.dataset.visitorGroup === "all") {
            const summary = fields.form.querySelector("[data-visitor-summary]");
            summary.textContent = `${count} of ${items.length}` + (fields.id === "publish-map-visitor-controls" ? " on" : " visitor options on.");
        }
    }
    runModels.setCustomValidity(runModels.checked ? fields.dataset.modelListRequirement ?? "" : "");
}

/**
 * List saved and installed tools, preserving checkbox edits made while the list loaded.
 * @param {HTMLFieldSetElement} fields Visitor controls in one form.
 * @param {import("../visitor-controls.js").VisitorControls|undefined} settings Saved visitor settings.
 * @param {PublisherModels|null|undefined} models Installed recipes, undefined while loading, or null on failure.
 * @return {void}
 */
function showModelChoices(fields, settings, models) {
    const titles = new Map((models ?? []).map(model => [model.id, model.title]));
    const runModels = fields.querySelector('[data-visitor-control="runModels"]');
    const checkedById = models === undefined
        ? new Map((settings?.modelIds ?? []).map(id => [id, runModels.checked]))
        : new Map([...fields.querySelectorAll("input[data-visitor-model-id]")]
            .map(input => [input.dataset.visitorModelId, input.checked]));
    const list = fields.querySelector("[data-visitor-model-list]");
    list.replaceChildren();
    for (const id of new Set([...titles.keys(), ...checkedById.keys()])) {
        const label = fields.ownerDocument.createElement("label");
        const input = fields.ownerDocument.createElement("input");
        input.type = "checkbox";
        input.dataset.visitorModelId = id;
        input.checked = checkedById.get(id) ?? (fields.dataset.selectNewModels === "true");
        label.append(input, titles.get(id) ?? id);
        if (models && !titles.has(id)) label.append(" (unavailable on this site)");
        list.append(label);
    }
    const status = fields.form.querySelector("[data-visitor-model-status]");
    let message = "";
    if (models === undefined) {
        message = "Loading data tools…";
    } else if (models === null) {
        message = settings === undefined
            ? "Couldn’t load the tool list. Turn off Data tools to publish without them."
            : "Couldn’t load the tool list. Showing saved choices.";
    } else if ([...checkedById.keys()].some(id => !titles.has(id))) {
        message = "Selected tools will become available to visitors when they return.";
    } else if (titles.size === 0) {
        message = "No data tools available.";
    }
    status.textContent = message;
    status.hidden = !message;
    runModels.disabled = models != null && titles.size === 0 && checkedById.size === 0;
    fields.dataset.modelListRequirement = models == null && settings === undefined ? message : "";
    updateVisitorChoiceInputs(fields);
}

/** Present shared-map actions without owning restoration or validation. */
export class SavedMapViewDomView {
    /** @type {Map<HTMLFieldSetElement, Promise<PublisherModels|null>>} Current discovery for each open form. */
    #modelRequests = new Map();

    /**
     * Bind the fixed saved-map controls and browser capabilities.
     *
     * @param {Document} documentContext Application document.
     * @param {Object} [browserContext] Injected browser interfaces.
     * @param {boolean} [browserContext.privateEditor=false] Offer deletion after a private edit link loads.
     * @param {(block:string)=>Promise<string|null>} browserContext.useAccessKey Register a Catalog key in this browser and return any confirmation warning.
     * @param {(doc:Document,legend:Object,opacity:number)=>Element|null} [browserContext.buildLegendSwatch]
     * Draw the same layer key used in Map layers for reset review.
     * @param {{href:string}} [browserContext.locationContext] Current location.
     * @param {{writeText:(value:string)=>Promise<void>}} [browserContext.clipboard]
     * Clipboard writer, when browser permissions permit it.
     */
    constructor(
        documentContext = globalThis.document,
        {
            privateEditor = false,
            useAccessKey,
            buildLegendSwatch,
            locationContext = globalThis.location,
            clipboard = globalThis.navigator?.clipboard,
        } = {}
    ) {
        this.document = documentContext;
        this.useAccessKey = useAccessKey;
        this.location = locationContext;
        this.clipboard = clipboard;
        this.openPublishButton = documentContext.querySelector("#open-publish-map");
        this.resetButton = documentContext.querySelector("#reset-map-view");
        this.resetTitle = this.resetButton.title;
        this.buildLegendSwatch = buildLegendSwatch;
        this.visitorNotice = documentContext.querySelector("#visitor-map-changes");
        this.addedCount = documentContext.querySelector("#visitor-added-count");
        this.restyledCount = documentContext.querySelector("#visitor-restyled-count");
        this.reviewReset = documentContext.querySelector("#review-visitor-reset");
        this.resetDialog = documentContext.querySelector("#visitor-reset-dialog");
        this.restoredNotice = documentContext.querySelector("#published-view-restored");
        /** @type {import("./controller.js").VisitorChanges} */
        this.visitorChanges = {added: [], restyled: []};
        this.resetDrawingNotice = documentContext.querySelector("#reset-drawing-notice");
        this.resetLabel = documentContext.querySelector("#reset-map-label");
        this.undoLabel = documentContext.querySelector("#undo-reset-label");
        this.unavailableButton = documentContext.querySelector("#show-unavailable-map-layers");
        this.unavailableLabel = documentContext.querySelector("#unavailable-map-layers-label");
        this.dialog = documentContext.querySelector("#saved-map-view-dialog");
        this.dialogTitle = documentContext.querySelector(
            "#saved-map-view-dialog-title"
        );
        this.dialogSummary = documentContext.querySelector(
            "#saved-map-view-dialog-summary"
        );
        this.dialogUrl = documentContext.querySelector(
            "#saved-map-view-dialog-url"
        );
        this.dialogDetails = documentContext.querySelector(
            "#saved-map-view-dialog-details"
        );
        this.cancelButton = documentContext.querySelector(
            "#cancel-open-map-view"
        );
        this.handlers = null;
        this.blockCancel = (event) => event.preventDefault();
        this.destinationDialog = documentContext.querySelector("#publish-destination-dialog");
        this.destinationForm = documentContext.querySelector("#publish-destination-form");
        this.destinationFields = documentContext.querySelector("#publish-destination-fields");
        this.newMap = documentContext.querySelector("#publish-destination-new");
        this.replaceMap = documentContext.querySelector("#publish-destination-replace");
        this.destinationLink = documentContext.querySelector("#publish-destination-link");
        this.destinationStatus = documentContext.querySelector("#publish-destination-status");
        this.destinationSubmit = documentContext.querySelector("#publish-destination-submit");
        this.destinationCancel = documentContext.querySelector("#publish-destination-cancel");
        this.publishDialog = documentContext.querySelector("#publish-map-dialog");
        this.publishForm = documentContext.querySelector("#publish-map-form");
        this.publishFields = documentContext.querySelector("#publish-map-fields");
        this.excludedDrawings = documentContext.querySelector("#publish-map-excluded-drawings");
        this.unavailableForPublication = documentContext.querySelector("#publish-map-unavailable");
        this.publishTitle = documentContext.querySelector("#publish-map-title");
        this.publishSubtitle = documentContext.querySelector("#publish-map-subtitle");
        this.publishSlug = documentContext.querySelector("#publish-map-slug");
        this.previewTitle = documentContext.querySelector("#publish-map-preview-title");
        this.previewSubtitle = documentContext.querySelector("#publish-map-preview-subtitle");
        this.previewUrl = documentContext.querySelector("#publish-map-preview");
        this.publishStatus = documentContext.querySelector("#publish-map-status");
        this.publishSubmit = documentContext.querySelector("#publish-map-submit");
        this.publishClose = documentContext.querySelector("#publish-map-close");
        this.publishResult = documentContext.querySelector("#publish-map-result");
        this.publishUrl = documentContext.querySelector("#publish-map-url");
        this.publishOpen = documentContext.querySelector("#publish-map-open");
        this.publishCopy = documentContext.querySelector("#publish-map-copy");
        this.publishEditLink = documentContext.querySelector("#publish-map-edit-link");
        this.publishOpenEditor = documentContext.querySelector("#publish-map-open-editor");
        this.publishCopyEditor = documentContext.querySelector("#publish-map-copy-editor");
        this.publishVisitorControls = documentContext.querySelector("#publish-map-visitor-controls");
        this.editVisitorControls = documentContext.querySelector("#published-map-visitor-controls");
        this.privateEditor = privateEditor;
        this.deleteButton = documentContext.querySelector("#published-map-delete");
        this.deleteDialog = documentContext.querySelector("#published-map-delete-dialog");
        const visitorFields = documentContext.querySelector("#visitor-control-options");
        this.publishVisitorControls.append(visitorFields.content.cloneNode(true));
        this.editVisitorControls.append(visitorFields.content.cloneNode(true));
        this.access = documentContext.querySelector("#publish-map-access");
        this.toolChoices = documentContext.createElement("details");
        const heading = documentContext.createElement("summary");
        heading.textContent = "Choose individual Data tools";
        const models = this.publishVisitorControls.querySelector("[data-visitor-model-list]");
        models.replaceWith(this.toolChoices);
        this.toolChoices.append(heading, models);
        this.publishModelControl = this.publishVisitorControls.querySelector('[data-visitor-control="runModels"]');
        this.slugEdited = false;
    }

    /**
     * Connect complete-view actions to controller-owned orchestration.
     *
     * @param {Object} handlers Saved-map action callbacks.
     * @param {()=>void} handlers.onOpenPublication Choose where to publish the current view.
     * @param {(link:string|null)=>Promise<void>} handlers.onChooseDestination Check the private link or start a new map.
     * @param {()=>void} handlers.onClosePublication Discard the snapshot and any private destination.
     * @param {()=>void} handlers.onResetOrUndo Reset the map or restore the last reset.
     * @param {(fields:Object)=>void} handlers.onPublish Save the captured map under the entered name.
     * @param {(fields:Object)=>void} [handlers.onSavePublishedMap] Save editor changes at the existing URL.
     * @param {()=>void} [handlers.onDeletePublishedMap] Delete the published map after confirmation.
     * @param {()=>void} handlers.onShowUnavailableLayers Review saved layers whose sources could not open.
     * @param {(index:number)=>void} handlers.onRemoveUnavailableLayer Discard one retained view's saved settings, without deleting its source.
     * @return {void}
     */
    bind({ onOpenPublication, onChooseDestination, onClosePublication, onResetOrUndo, onPublish,
        onSavePublishedMap, onDeletePublishedMap, onShowUnavailableLayers, onRemoveUnavailableLayer }) {
        this.unbind();
        this.handlers = {
            openPublication: onOpenPublication,
            destinationChanged: () => this.#updateDestination(),
            chooseDestination: event => {
                event.preventDefault();
                void onChooseDestination(this.replaceMap.checked ? this.destinationLink.value : null);
            },
            cancelDestination: () => this.destinationDialog.close(),
            clearDestination: () => { this.destinationLink.value = ""; },
            resetOrUndo: onResetOrUndo,
            reviewReset: () => {
                this.#renderResetReview();
                this.resetDialog.returnValue = "cancel";
                this.resetDialog.showModal();
            },
            confirmReset: () => {
                if (this.resetDialog.returnValue === "reset") onResetOrUndo();
            },
            showUnavailable: () => onShowUnavailableLayers(),
            removeUnavailable: index => onRemoveUnavailableLayer(index),
            askToDelete: () => {
                this.deleteDialog.returnValue = "cancel";
                this.deleteDialog.showModal();
            },
            confirmDelete: () => {
                if (this.deleteDialog.returnValue === "delete") onDeletePublishedMap();
            },
            savePublishedMap: event => {
                event.preventDefault();
                onSavePublishedMap({
                    ...this.#selectedLayers("#edit-map-pins"),
                    title: this.document.querySelector("#published-map-edit-title").value,
                    subtitle: this.document.querySelector("#published-map-edit-subtitle").value,
                    visitorControls: readVisitorControls(this.editVisitorControls),
                });
            },
            publish: event => {
                event.preventDefault();
                onPublish({ ...this.#selectedLayers("#publish-map-layers"), title: this.publishTitle.value, subtitle: this.publishSubtitle.value,
                    slug: this.publishSlug.value, visitorControls: readVisitorControls(this.publishVisitorControls) });
            },
            visitorChoice: event => updateVisitorChoiceInputs(event.currentTarget, event.target),
            revealModelError: () => { this.access.open = true; },
            title: () => {
                if (!this.slugEdited) this.publishSlug.value = suggestMapLinkName(this.publishTitle.value);
                this.updatePublicationPreview();
            },
            subtitle: () => this.updatePublicationPreview(),
            slug: () => { this.slugEdited = true; this.updatePublicationPreview(); },
            close: () => this.publishDialog.close(),
            clearPrivateLink: () => {
                this.publishEditLink.value = "";
                this.publishOpenEditor.removeAttribute("href");
                onClosePublication?.();
                this.openPublishButton.focus();
            },
            copyPublicationLink: async event => {
                const privateLink = event.currentTarget === this.publishCopyEditor;
                const input = privateLink ? this.publishEditLink : this.publishUrl;
                const result = await this.copyUrl(input.value);
                if (!result.copied) {
                    input.focus();
                    input.select();
                }
                const label = privateLink ? "Private edit link" : "Shared map link";
                this.publishStatus.textContent = result.copied ? `${label} copied.` : "Copy the selected link.";
            },
        };
        this.openPublishButton.addEventListener("click", this.handlers.openPublication);
        this.destinationForm.addEventListener("change", this.handlers.destinationChanged);
        this.destinationForm.addEventListener("submit", this.handlers.chooseDestination);
        this.destinationCancel.addEventListener("click", this.handlers.cancelDestination);
        this.destinationDialog.addEventListener("close", this.handlers.clearDestination);
        this.resetButton.addEventListener("click", this.handlers.resetOrUndo);
        this.reviewReset.addEventListener("click", this.handlers.reviewReset);
        this.resetDialog.addEventListener("close", this.handlers.confirmReset);
        this.unavailableButton.addEventListener("click", this.handlers.showUnavailable);
        this.publishForm.addEventListener("submit", this.handlers.publish);
        this.publishTitle.addEventListener("input", this.handlers.title);
        this.publishSubtitle.addEventListener("input", this.handlers.subtitle);
        this.publishSlug.addEventListener("input", this.handlers.slug);
        this.publishClose.addEventListener("click", this.handlers.close);
        this.publishDialog.addEventListener("close", this.handlers.clearPrivateLink);
        this.publishCopy.addEventListener("click", this.handlers.copyPublicationLink);
        this.publishCopyEditor.addEventListener("click", this.handlers.copyPublicationLink);
        this.publishVisitorControls.addEventListener("change", this.handlers.visitorChoice);
        this.publishModelControl.addEventListener("invalid", this.handlers.revealModelError);
        this.editVisitorControls.addEventListener("change", this.handlers.visitorChoice);
        this.document.querySelector("#published-map-editor")?.addEventListener("submit", this.handlers.savePublishedMap);
        if (this.privateEditor) {
            this.deleteButton.addEventListener("click", this.handlers.askToDelete);
            this.deleteDialog.addEventListener("close", this.handlers.confirmDelete);
        }
    }

    /**
     * Start new maps fully checked and keep the destination's visitor access when editing.
     * Ignore superseded tool lists without cancelling discovery in the other form.
     * @param {HTMLFieldSetElement} fields Visitor controls in the publish dialog or saved-map editor.
     * @param {import("../visitor-controls.js").VisitorControls|undefined} settings Saved visitor settings.
     * @param {Promise<PublisherModels|null>} modelRequest Setup recipes for this site, or null on failure.
     * @param {boolean} [newMap=false] Select all controls for an independent publication.
     * @return {Promise<void>} Completion after the model list settles.
     */
    async #showVisitorChoices(fields, settings, modelRequest, newMap = false) {
        this.#modelRequests.set(fields, modelRequest);
        const choices = resolveVisitorControls(settings);
        for (const input of fields.querySelectorAll("input[data-visitor-control]")) {
            input.checked = newMap || choices[input.dataset.visitorControl];
        }
        const initialPanels = visitorInitialPanels(settings);
        for (const input of fields.querySelectorAll("input[data-visitor-panel-open]")) {
            input.checked = newMap || initialPanels[input.dataset.visitorPanelOpen];
        }
        fields.dataset.selectNewModels = String(settings === undefined);
        showModelChoices(fields, settings, undefined);
        const models = await modelRequest;
        if (this.#modelRequests.get(fields) === modelRequest) showModelChoices(fields, settings, models);
    }

    /**
     * Display a map draft, including any notice about omitted layers.
     * @param {{slug:string,title:string,subtitle:string,view:{visitorControls?:import("../visitor-controls.js").VisitorControls}}}
     * saved Loaded map labels and choices for the editor.
     * @param {boolean} complete Whether every saved layer and style restored successfully.
     * @param {Promise<PublisherModels|null>} modelRequest Model discovery for the editor.
     * @return {Promise<void>} Completion after the model list settles.
     */
    showPublishedMapEditor(saved, complete, modelRequest) {
        this.document.querySelector("#published-map-editor").hidden = false;
        this.document.querySelector("#published-map-editor-heading").textContent = `Editing published map: ${saved.title}`;
        this.document.querySelector("#published-map-edit-title").value = saved.title;
        this.document.querySelector("#published-map-edit-subtitle").value = saved.subtitle;
        this.editVisitorControls.disabled = false;
        const link = this.document.querySelector("#published-map-edit-url");
        link.href = `/maps/${encodeURIComponent(saved.slug)}`;
        link.textContent = link.href;
        this.document.querySelector("#published-map-save").disabled = false;
        this.deleteButton.hidden = !this.privateEditor;
        this.document.querySelector("#published-map-delete-target").textContent = `“${saved.title}” at /maps/${saved.slug}`;
        this.showPublishedMapEditStatus(complete ? "" : "Some layers or settings didn’t load. Review the map before saving.");
        return this.#showVisitorChoices(this.editVisitorControls, saved.view.visitorControls, modelRequest);
    }

    /**
     * Prevent conflicting writes and reveal the focused result once Cancel
     * returns to the editor and its action buttons finish wrapping.
     * @param {boolean} busy Whether a write is in flight.
     * @return {void}
     */
    setPublishedMapBusy(busy) {
        for (const id of ["published-map-save", "published-map-edit-title", "published-map-edit-subtitle"]) {
            this.document.querySelector(`#${id}`).disabled = busy;
        }
        this.deleteButton.disabled = busy;
        this.editVisitorControls.disabled = busy;
        this.document.querySelector("#published-map-cancel").hidden = busy;
        this.document.querySelector("#published-map-editor").setAttribute("aria-busy", String(busy));
        const status = this.document.querySelector("#published-map-edit-status");
        if (!busy && this.document.activeElement === status) status.scrollIntoView({ block: "nearest" });
    }

    /**
     * Replace the editor with a focused deletion notice and a link back to EOLab.
     * @return {void}
     */
    showPublishedMapDeleted() {
        this.document.querySelector("#published-map-editor").hidden = true;
        const notice = this.document.querySelector("#published-map-deleted");
        notice.hidden = false;
        notice.focus();
    }

    /**
     * Show progress or a result without replacing the draft.
     * @param {string} message User-facing status.
     * @param {{focus?:boolean}} [options] Focus the outcome to bring it into view in the scrolling editor.
     * @return {void}
     */
    showPublishedMapEditStatus(message, { focus = false } = {}) {
        const status = this.document.querySelector("#published-map-edit-status");
        status.textContent = message;
        if (focus) status.focus({ preventScroll: true });
    }

    /** Offer an independent publication first. A replacement always needs a fresh private link.
     * @return {void}
     */
    showPublicationDestination() {
        this.newMap.checked = true;
        this.replaceMap.checked = false;
        this.#updateDestination();
        this.destinationDialog.showModal();
    }

    /** Keep the private link out of the form when creating an independent map.
     * @return {void}
     */
    #updateDestination() {
        const replacing = this.replaceMap.checked;
        this.destinationLink.disabled = !replacing;
        if (!replacing) this.destinationLink.value = "";
        this.destinationSubmit.textContent = replacing ? "Check link" : "Continue";
        this.destinationStatus.textContent = "";
    }

    /** Leave the chooser open for another private link or a new map.
     * @param {string} message Reason the destination or current view could not be prepared.
     * @return {void}
     */
    showDestinationError(message) {
        this.destinationStatus.textContent = message;
    }

    /**
     * Show a fresh publication form or the verified destination's editable settings.
     * @param {Promise<PublisherModels|null>} modelRequest Model discovery for the publication.
     * @param {import("./controller.js").PublicationLayer[]} [choices] Captured contents in map order.
     * @param {string[]} [excludedDrawings] Names of drawings that will stay on this device.
     * @param {import("./api-client.js").PublishedMapSettings|null} [target] Existing map with a fixed shared URL.
     * @param {string[]} [unavailableLayers] Layers that failed to open and will be omitted from this publication.
     * @return {Promise<void>} Completion after the model list settles.
     */
    showPublicationForm(modelRequest, choices = [], excludedDrawings = [], target = null, unavailableLayers = []) {
        this.destinationDialog.close();
        this.unavailableForPublication.hidden = !unavailableLayers.length;
        this.unavailableForPublication.textContent = unavailableLayers.length
            ? unavailableLayers.map(name => `“${name}”`).join(", ") +
              (unavailableLayers.length === 1 ? " is" : " are") +
              " unavailable and won’t be published. To include an unavailable layer, cancel and try opening it again."
            : "";
        this.excludedDrawings.hidden = !excludedDrawings.length;
        this.excludedDrawings.textContent = excludedDrawings.length
            ? excludedDrawings.map(name => `“${name}”`).join(", ") +
              (excludedDrawings.length === 1 ? " stays" : " stay") + " on this device and " +
              "won’t appear on the published map. To include a drawing, cancel and choose Share layer link in Map layers before publishing."
            : "";
        this.#showLayerChoices("#publish-map-layers", choices, [], excludedDrawings.length + unavailableLayers.length);
        this.access.open = false;
        this.toolChoices.open = false;
        this.document.querySelector("#publish-map-link-preview").open = false;
        this.document.querySelector("#publish-map-scroll").scrollTop = 0;
        this.document.querySelector("#publish-map-drawings").hidden = !choices.some(row => row.drawing);
        this.document.querySelector("#publish-map-personal").hidden = !choices.some(row => row.drawing === "personal");
        this.document.querySelector("#publish-map-collaborative").hidden = !choices.some(row => row.drawing === "collaborative");
        this.publishTitle.value = target?.title ?? "";
        this.publishSubtitle.value = target?.subtitle ?? "";
        this.publishSlug.value = target?.slug ?? "";
        this.publishSlug.readOnly = target !== null;
        this.slugEdited = target !== null;
        this.document.querySelector("#publish-map-heading").textContent = target ? `Replace “${target.title}”` : "Publish map";
        this.document.querySelector("#publish-map-target").textContent = target
            ? `This view will replace “${target.title}” at /maps/${target.slug} for everyone who opens the shared map link.`
            : "Updates to shared layers appear here automatically. You’ll get a private edit link.";
        this.publishSubmit.textContent = target ? "Save changes for everyone" : "Review and publish";
        this.publishStatus.textContent = "";
        this.publishFields.hidden = false;
        this.publishSubmit.hidden = false;
        this.publishResult.hidden = true;
        this.publishClose.textContent = "Cancel";
        this.updatePublicationPreview();
        this.publishDialog.showModal();
        this.publishTitle.focus();
        return this.#showVisitorChoices(this.publishVisitorControls, target?.visitorControls, modelRequest, target === null);
    }

    /** Update private pins available for the next revision without resetting any checks.
     * @param {Object[]} choices Private rasters, in map order.
     * @return {void}
     */
    showEditorPins(choices) {
        const selector = "#edit-map-pins";
        this.#showLayerChoices(selector, choices, this.#selectedLayers(selector).selectedLayers);
    }

    /** Read the explicitly checked layer identities.
     * @param {string} selector Section belonging to this form.
     * @return {{selectedLayers?:string[]}} Included rows when layer choices were offered.
     */
    #selectedLayers(selector) {
        const section = this.document.querySelector(selector);
        if (!section?.querySelectorAll || section.hidden) return {};
        return {selectedLayers: [...section.querySelectorAll("input:checked")].map(input => input.value)};
    }

    /** List the captured map contents and update inclusion counts as raster choices change.
     * @param {string} selector Layer list in the editor or publication form.
     * @param {import("./controller.js").PublicationLayer[]} choices Display rows in captured order.
     * @param {string[]} [selected] Previously checked pins in the edit form.
     * @param {number} [omitted] Unavailable and device-only layers named below the list.
     * @return {void}
     */
    #showLayerChoices(selector, choices, selected = [], omitted = 0) {
        const section = this.document.querySelector(selector);
        if (!section) return;
        const publishing = selector === "#publish-map-layers";
        section.hidden = !publishing && !choices.length;
        if (section.hidden) return;
        const heading = this.document.createElement("strong");
        heading.textContent = publishing ? "Layers to publish" : "Rasters to publish";
        const total = this.document.createElement("span");
        total.setAttribute("role", "status");
        if (publishing) heading.append(total);
        const list = this.document.createElement("div");
        const impact = this.document.createElement("p");
        impact.setAttribute("role", "status");
        const pins = [], rasters = [];
        const automatic = choices.filter(row => row.inclusion === "automatic");
        const describe = () => {
            if (publishing) {
                const included = automatic.length + rasters.filter(input => input.checked).length;
                const layerCount = choices.length + omitted;
                total.textContent = layerCount ? `${included} of ${layerCount} included` : "No layers on the map";
                this.document.querySelector("#publish-map-included").hidden = !included;
            }
            const count = pins.filter(input => input.checked).length;
            const remaining = pins.length - count;
            impact.textContent = [
                count ? `Publishing creates ${count} static ${count === 1 ? "copy" : "copies"} in shared storage.` : "",
                remaining ? `${remaining} ${remaining === 1 ? "layer stays" : "layers stay"} private.` : "",
            ].filter(Boolean).join(" ");
            impact.hidden = !pins.length;
        };
        for (const row of choices) {
            if (row.inclusion === "automatic" || row.inclusion === "excluded") {
                const line = this.document.createElement("div");
                line.className = "publication-fixed-layer";
                const type = this.document.createElement("span");
                type.textContent = row.detail;
                const content = this.document.createElement("span");
                content.textContent = row.name;
                const detail = this.document.createElement("small");
                detail.textContent = row.inclusion === "excluded" ? "Private result · Not published" :
                    row.hidden ? "Included automatically · Hidden" : "Included automatically";
                if (row.privateFile) {
                    const source = row.privateFile === "upload" ? "uploaded file" : "run result";
                    detail.textContent += ` · Visitors can see the layer name and style. The ${source} stays private to this browser.`;
                }
                content.append(detail);
                line.append(type, content);
                list.append(line);
                continue;
            }
            const label = this.document.createElement("label");
            const input = this.document.createElement("input");
            input.type = "checkbox";
            input.value = row.id;
            input.checked = !row.privatePin || selected.includes(row.id);
            rasters.push(input);
            if (row.privatePin) pins.push(input);
            input.addEventListener("change", describe);
            const preview = this.document.createElement("span");
            preview.className = "raster-thumbnail";
            if (row.thumbnail) {
                const image = this.document.createElement("img");
                image.alt = "";
                image.loading = "lazy";
                image.addEventListener("error", () => image.remove(), {once: true});
                image.src = row.thumbnail;
                preview.append(image);
            }
            const content = this.document.createElement("span");
            const name = this.document.createElement("strong");
            name.textContent = row.name;
            const detail = this.document.createElement("small");
            detail.textContent = (row.privatePin ? "Saved · Private · " : "") + row.detail;
            content.append(name, detail);
            label.append(input, preview, content);
            list.append(label);
            if (row.pin?.cutoffDetails) {
                const details = this.document.createElement("details");
                const summary = this.document.createElement("summary");
                summary.textContent = "All cutoffs";
                summary.setAttribute("aria-label", "All cutoffs for " + row.name);
                const rules = this.document.createElement("p");
                rules.textContent = row.pin.cutoffDetails;
                details.append(summary, rules);
                list.append(details);
            }
        }
        section.replaceChildren(heading, list, impact);
        describe();
    }

    /** Preview the shared map's heading and URL as the author types.
     * @return {void}
     */
    updatePublicationPreview() {
        this.previewTitle.textContent = this.publishTitle.value.trim();
        this.previewSubtitle.textContent = this.publishSubtitle.value.trim();
        this.previewUrl.textContent = `${new URL(this.location.href).origin}/maps/${this.publishSlug.value || "your-link-name"}`;
    }

    /**
     * Prevent duplicate submission and dismissal during review, creation or replacement.
     * @param {boolean} busy Whether publishing is in flight.
     * @return {void}
     */
    setPublicationBusy(busy) {
        this.publishFields.disabled = busy;
        this.publishSubmit.disabled = busy;
        this.publishClose.disabled = busy;
        this.publishForm.setAttribute("aria-busy", String(busy));
        this.publishDialog.removeEventListener("cancel", this.blockCancel);
        if (busy) {
            this.publishDialog.addEventListener("cancel", this.blockCancel);
            this.publishStatus.textContent = "Checking dataset permissions…";
        }
    }

    /**
     * Keep entered labels visible after a publication error.
     * @param {string} message Actionable API or validation error.
     * @return {void}
     */
    showPublicationError(message) { this.publishStatus.textContent = message; }

    /**
     * Review omitted layers and licenses, offer key entry for blocked layers and collect consent.
     * @param {import("./sharing-dialogs.js").PublicationReview} review Server's current license and operation disclosure.
     * @param {boolean} editing Whether the map already exists.
     * @param {boolean} passwordProtected Whether the saved revision requires a password.
     * @param {()=>Promise<import("./sharing-dialogs.js").PublicationReview>} reviewAgain Recheck the captured map.
     * @param {string[]} [omittedLayers] Published layers that failed to open and will leave the map on save.
     * @return {Promise<import("./sharing-dialogs.js").SharingDecision>} Access confirmation, public acceptance or cancellation.
     */
    reviewMapSharing(review, editing, passwordProtected, reviewAgain, omittedLayers = []) {
        return reviewMapSharing(this.document, review, editing, passwordProtected, this.useAccessKey, reviewAgain, omittedLayers);
    }

    /**
     * Prompt for the map password, allowing a retry on an incorrect entry.
     * @param {function(string):Promise<null>} submit Redeem the password for this map.
     * @return {Promise<boolean>} Whether the viewer unlocked the map.
     */
    unlockSharedMap(submit) { return unlockSharedMap(this.document, submit); }

    /**
     * Show the shared map link and private edit link, each with its own open and copy actions.
     * @param {string} slug Validated stored URL name.
     * @param {string} editToken Credential issued with the map or supplied by the publisher.
     * @param {boolean} [replaced=false] Whether the map kept its links.
     * @return {void}
     */
    showPublishedMap(slug, editToken, replaced = false) {
        const mapPath = `/maps/${encodeURIComponent(slug)}`;
        const mapUrl = new URL(mapPath, this.location.href).href;
        const editUrl = new URL(`${mapPath}/edit#${editToken}`, this.location.href).href;
        this.publishFields.hidden = true;
        this.publishSubmit.hidden = true;
        this.publishResult.hidden = false;
        this.publishUrl.value = mapUrl;
        this.publishOpen.href = mapUrl;
        this.publishEditLink.value = editUrl;
        this.publishOpenEditor.href = editUrl;
        this.publishClose.textContent = "Done";
        this.document.querySelector("#publish-map-heading").textContent = replaced ? "Map updated" : "Map published";
        this.publishStatus.textContent = replaced ? "Changes saved. Both links stay the same." : "Map published.";
        this.publishDialog.scrollTop = 0;
        this.document.querySelector("#publish-map-scroll").scrollTop = 0;
        this.publishUrl.focus();
        this.publishUrl.select();
    }

    /** Show the changes to this visitor's map and replace the immediate reset action with a review.
     * @param {import("./controller.js").VisitorChanges} changes Current additions and edited published styles.
     * @param {boolean} restored Whether a confirmed reset just succeeded without warnings.
     * @return {void}
     */
    showVisitorChanges(changes, restored) {
        this.visitorChanges = changes;
        const {added, restyled} = changes;
        const additions = added.length ? formatCount(added.length, "layer") + " added" : "";
        const styles = restyled.length ? formatCount(restyled.length, "style") + " changed" : "";
        if (additions !== this.addedCount.textContent) this.addedCount.textContent = additions;
        if (styles !== this.restyledCount.textContent) this.restyledCount.textContent = styles;
        const changed = added.length + restyled.length > 0;
        this.visitorNotice.hidden = !changed;
        this.resetButton.hidden = changed;
        if (this.resetDialog.open) {
            if (changed) this.#renderResetReview();
            else this.resetDialog.close("cancel");
        }
        if (restored || changed) {
            clearTimeout(this.restoredTimer);
            this.restoredNotice.hidePopover();
            if (restored && !changed) {
                this.restoredNotice.showPopover();
                this.restoredTimer = setTimeout(() => this.restoredNotice.hidePopover(), 3200);
            }
        }
    }

    /** List each affected row before reset, even if hidden or currently unavailable.
     * @return {void}
     */
    #renderResetReview() {
        const {added, restyled} = this.visitorChanges;
        const doc = this.document;
        doc.querySelector("#visitor-reset-title").textContent = doc.querySelector("#app-title").textContent;
        doc.querySelector("#visitor-removals").hidden = !added.length;
        doc.querySelector("#visitor-removals-heading").textContent = "Remove " + formatCount(added.length, "layer") + " from your map";
        doc.querySelector("#visitor-removal-list").replaceChildren(...added.map(row => this.#resetRow(row)));
        doc.querySelector("#visitor-restyles").hidden = !restyled.length;
        doc.querySelector("#visitor-restyles-heading").textContent = restyled.length === 1
            ? "Restore the published style" : "Restore the published styles";
        doc.querySelector("#visitor-restyle-list").replaceChildren(...restyled.map(row => this.#resetRow(row)));
        doc.querySelector("#visitor-reset-consequence").textContent = added.length
            ? "Your uploaded files won’t be deleted. You can’t undo this reset."
            : "No layers will be removed. You can’t undo this reset.";
    }

    /** Pair a layer name with its current swatch and, for a style reset, its published swatch.
     * @param {import("./controller.js").VisitorLayerChange} change One layer in the reset review.
     * @return {HTMLLIElement} A list entry using the full layer label.
     */
    #resetRow({label, current, published}) {
        const item = this.document.createElement("li");
        for (const sample of [current, published]) {
            if (!sample?.legend) continue;
            const graphic = this.buildLegendSwatch(this.document, sample.legend, sample.opacity);
            if (!graphic) continue;
            const key = this.document.createElement("span");
            key.className = "map-layer-color-key";
            key.setAttribute("aria-hidden", "true");
            key.append(graphic);
            if (item.children.length) item.append("→");
            item.append(key);
        }
        const name = this.document.createElement("span");
        name.textContent = label;
        item.append(name);
        return item;
    }

    /** Keep Publish map and Reset map beside workspace settings when the map has no panel footer.
     * @param {boolean} hasPanel Whether the visitor can open Add data or Map layers.
     * @returns {void}
     */
    setVisitorActionLocation(hasPanel) {
        const settings = this.document.querySelector("#workspace-choice");
        if (!hasPanel && this.resetButton.parentElement !== settings) settings.append(this.openPublishButton, this.resetButton);
        if (hasPanel && this.resetButton.parentElement === settings) this.resetDrawingNotice.after(this.openPublishButton, this.resetButton);
        this.openPublishButton.className = hasPanel ? "" : "secondary-button";
        this.resetButton.className = hasPanel ? "" : "secondary-button";
        this.resetButton.title = "Remove your added layers and reopen the published map. Uploaded files are kept.";
        this.resetButton.hidden = false;
    }

    /**
     * Switch the footer action and explain when personal drawings will be deleted.
     * @param {boolean} available Whether the previous map can still be restored.
     * @param {boolean} [hasDrawings=false] Whether Undo reset also restores personal drawings.
     * @return {void}
     */
    setResetUndoAvailable(available, hasDrawings = false) {
        this.resetDrawingNotice.hidden = !hasDrawings;
        this.resetLabel.setAttribute("aria-hidden", String(available));
        this.undoLabel.setAttribute("aria-hidden", String(!available));
        this.resetButton.title = available
            ? "Restore the previous map before adding a layer or reloading."
            : this.resetTitle;
    }

    /** Keep unavailable saved layers reachable after a restore warning is dismissed.
     * @param {number} count Number of retained unavailable views.
     * @return {void}
     */
    setUnavailableLayerCount(count) {
        this.unavailableButton.hidden = count === 0;
        this.unavailableLabel.textContent = `Unavailable layers (${count})`;
    }

    /** Show retained layer settings with an explicit action to discard each view.
     * @param {Array<{index:number,label:string,sourceSite:string|null,fields:string[]}>} layers Saved order, layer name, foreign source site and calculated field names.
     * @return {void}
     */
    showUnavailableLayers(layers) {
        this.#setCancelBlocked(false);
        this.#prepareDialog("Unavailable saved layers", layers.length
            ? "Settings for these layers are still saved. Removing a saved layer does not delete its source data."
            : "No unavailable saved layers remain.", []);
        this.dialogDetails.hidden = layers.length === 0;
        for (const layer of layers) {
            const item = this.document.createElement("li");
            const label = this.document.createElement("p");
            label.textContent = layer.label;
            item.append(label);
            if (layer.sourceSite) {
                const site = this.document.createElement("p");
                site.textContent = `Site: ${layer.sourceSite}`;
                item.append(site);
            }
            if (layer.fields.length) {
                const fields = this.document.createElement("p");
                fields.textContent = `Calculated fields: ${layer.fields.join(", ")}`;
                item.append(fields);
            }
            const remove = this.document.createElement("button");
            remove.type = "button";
            remove.className = "secondary-button";
            remove.textContent = "Remove saved layer";
            remove.setAttribute("aria-label", `Remove saved layer ${layer.label}`);
            remove.addEventListener("click", () => this.handlers?.removeUnavailable(layer.index));
            item.append(remove);
            this.dialogDetails.append(item);
        }
        this.cancelButton.textContent = "Close";
        this.cancelButton.value = "close";
        this.dialog.showModal();
        this.cancelButton.focus();
    }

    /** Copy the layer link and show a selectable URL with recipient access and expiry information.
     * @param {string} id Validated same-site layer link identifier.
     * @param {"collaborative"|"personal"|null} [drawing=null] Editing rights for a drawing link, or null for other layers.
     * @return {Promise<void>} Completion after showing the clipboard result.
     */
    async showLayerLink(id, drawing = null) {
        const url = new URL("/", this.location.href);
        url.searchParams.set("addLayer", id);
        const {copied} = await this.copyUrl(url.href);
        const rights = drawing ? " Anyone with the link can read all saved polygons, including hidden ones. " +
            (drawing === "collaborative" ? "They can join and edit their own polygons." : "Only the creating browser can edit this drawing.") :
            " Recipients need their own access to the dataset.";
        this.#showSelectableLink(url.href, "Layer link",
            (copied ? "Link copied." : "Copy this link to share the layer.") +
            " Opening it adds this layer to the recipient’s map." + rights +
            " As new links exceed this site’s limit, the oldest layer links expire.");
    }

    /**
     * Copy a complete link, returning it for a manual fallback when clipboard access fails.
     * @param {string} url Complete map URL.
     * @return {Promise<{copied:boolean,url:string}>} Clipboard outcome.
     */
    async copyUrl(url) {
        if (typeof this.clipboard?.writeText !== "function") {
            return { copied: false, url };
        }
        try {
            await this.clipboard.writeText(url);
            return { copied: true, url };
        } catch {
            return { copied: false, url };
        }
    }

    /** Present a share URL with a task-specific label and keyboard selection.
     * @param {string} url Absolute link on this site.
     * @param {string} title Dialog heading and accessible name for the link field.
     * @param {string} message Clipboard outcome or manual copying instructions.
     * @return {void}
     */
    #showSelectableLink(url, title, message) {
        this.#setCancelBlocked(false);
        this.#prepareDialog(title, message, []);
        this.dialogUrl.hidden = false;
        this.dialogUrl.setAttribute("aria-label", title);
        this.dialogUrl.value = url;
        this.cancelButton.textContent = "Close";
        this.cancelButton.value = "close";
        this.dialog.showModal();
        this.dialogUrl.focus();
        this.dialogUrl.select();
    }

    /**
     * Finish loading silently on success or show an actionable partial report.
     *
     * @param {{loaded:number,total:number,details:string[]}} report Outcome.
     * @return {void}
     */
    showResults(report) {
        this.#setCancelBlocked(false);
        if (report.loaded === report.total && report.details.length === 0) {
            this.dialogDetails.removeAttribute("aria-busy");
            if (this.dialog.open) this.dialog.close("loaded");
            return;
        }
        const completedWithWarnings = report.loaded === report.total;
        this.#prepareDialog(
            completedWithWarnings
                ? "Map opened with warnings"
                : "Some layers didn’t load",
            `Loaded ${report.loaded} of ` +
                `${formatCount(report.total, "item")}.`,
            report.details
        );
        this.cancelButton.textContent = "Close";
        this.cancelButton.value = "close";
        this.dialog.showModal();
    }

    /**
     * Open the progress dialog while the saved map's contents are still unknown.
     *
     * @return {void}
     */
    showLoading() {
        this.#prepareDialog("Opening map…", "", []);
        this.cancelButton.hidden = true;
        this.dialogDetails.setAttribute("aria-busy", "true");
        this.#setCancelBlocked(true);
        this.dialog.showModal();
    }

    /**
     * Show layers still being prepared and the number of finished attempts.
     * @param {number} completed Finished layers, including those with warnings.
     * @param {number} total Number of layers in the saved map.
     * @param {string[]} [names] Display names of layers currently being prepared.
     * @return {void}
     */
    showLayerProgress(completed, total, names = []) {
        this.dialogSummary.textContent = completed === total
            ? "Applying map settings…"
            : `Preparing layers… ${completed} of ${total} complete.`;
        this.#showDetails(names);
    }

    /**
     * Present a link creation or validation error without changing map state.
     *
     * @param {Error} error User-facing failure.
     * @param {"open"|"reset"|"undo"|"shareLayer"|"openLayer"} operation Failed operation.
     * @return {void}
     */
    showError(error, operation) {
        this.#setCancelBlocked(false);
        const titles = {
            shareLayer: "Layer link could not be created",
            openLayer: "Shared layer could not be added",
            open: "Shared map view could not be opened",
            reset: "Map view could not be reset",
            undo: "Reset could not be undone",
        };
        this.#prepareDialog(
            titles[operation] ?? "Map error",
            error.message,
            []
        );
        this.cancelButton.textContent = "Close";
        this.cancelButton.hidden = false;
        this.cancelButton.value = "close";
        this.dialog.showModal();
    }

    /**
     * Disable map actions while the current operation is in progress.
     *
     * @param {boolean} busy Whether the map is busy.
     * @param {boolean} [allowPublishing=true] Whether this workspace or loaded map offers publication.
     * @return {void}
     */
    setBusy(busy, allowPublishing = true) {
        this.openPublishButton.hidden = !allowPublishing;
        this.destinationFields.disabled = busy;
        this.destinationSubmit.disabled = busy;
        this.destinationCancel.disabled = busy;
        this.destinationDialog.removeEventListener("cancel", this.blockCancel);
        if (this.destinationDialog.open && busy) {
            this.destinationDialog.addEventListener("cancel", this.blockCancel);
            this.destinationSubmit.textContent = "Checking…";
        } else if (this.destinationDialog.open) {
            this.destinationSubmit.textContent = this.replaceMap.checked ? "Check link" : "Continue";
            if (this.replaceMap.checked) {
                this.destinationLink.focus();
                this.destinationLink.select();
            }
        }
        this.openPublishButton.disabled = busy;
        this.resetButton.disabled = busy;
        this.reviewReset.disabled = busy;
        this.unavailableButton.disabled = busy;
        this.openPublishButton.setAttribute("aria-busy", String(busy));
        this.resetButton.setAttribute("aria-busy", String(busy));
    }

    /**
     * Detach the saved-map controls and invalidate pending visitor choices.
     *
     * @return {void}
     */
    unbind() {
        this.#modelRequests.clear();
        clearTimeout(this.restoredTimer);
        this.#setCancelBlocked(false);
        if (this.handlers !== null) {
            this.openPublishButton.removeEventListener("click", this.handlers.openPublication);
            this.destinationForm.removeEventListener("change", this.handlers.destinationChanged);
            this.destinationForm.removeEventListener("submit", this.handlers.chooseDestination);
            this.destinationCancel.removeEventListener("click", this.handlers.cancelDestination);
            this.destinationDialog.removeEventListener("close", this.handlers.clearDestination);
            this.destinationDialog.removeEventListener("cancel", this.blockCancel);
            this.destinationLink.value = "";
            this.resetButton.removeEventListener("click", this.handlers.resetOrUndo);
            this.reviewReset.removeEventListener("click", this.handlers.reviewReset);
            this.resetDialog.removeEventListener("close", this.handlers.confirmReset);
            this.unavailableButton.removeEventListener("click", this.handlers.showUnavailable);
            this.publishForm.removeEventListener("submit", this.handlers.publish);
            this.publishTitle.removeEventListener("input", this.handlers.title);
            this.publishSubtitle.removeEventListener("input", this.handlers.subtitle);
            this.publishSlug.removeEventListener("input", this.handlers.slug);
            this.publishClose.removeEventListener("click", this.handlers.close);
            this.publishDialog.removeEventListener("close", this.handlers.clearPrivateLink);
            this.publishCopy.removeEventListener("click", this.handlers.copyPublicationLink);
            this.publishCopyEditor.removeEventListener("click", this.handlers.copyPublicationLink);
            this.publishVisitorControls.removeEventListener("change", this.handlers.visitorChoice);
            this.publishModelControl.removeEventListener("invalid", this.handlers.revealModelError);
            this.editVisitorControls.removeEventListener("change", this.handlers.visitorChoice);
            this.publishDialog.removeEventListener("cancel", this.blockCancel);
            this.document.querySelector("#published-map-editor")?.removeEventListener("submit", this.handlers.savePublishedMap);
            if (this.privateEditor) {
                this.deleteButton.removeEventListener("click", this.handlers.askToDelete);
                this.deleteDialog.removeEventListener("close", this.handlers.confirmDelete);
            }
            this.handlers = null;
        }
    }

    /**
     * Replace dialog content while safely closing a previous presentation.
     *
     * @param {string} title Dialog heading.
     * @param {string} summary Dialog summary.
     * @param {string[]} details Optional detail rows.
     * @return {void}
     */
    #prepareDialog(title, summary, details) {
        if (this.dialog.open) this.dialog.close("replaced");
        this.dialogTitle.textContent = title;
        this.dialogSummary.textContent = summary;
        this.dialogUrl.hidden = true;
        this.dialogUrl.value = "";
        this.dialogDetails.removeAttribute("aria-busy");
        this.cancelButton.hidden = false;
        this.#showDetails(details);
    }

    /** Replace the dialog list without changing focus or closing the dialog.
     * @param {string[]} details Layer names or messages to display as text.
     * @return {void}
     */
    #showDetails(details) {
        this.dialogDetails.replaceChildren();
        this.dialogDetails.hidden = details.length === 0;
        for (const detail of details) {
            const item = this.document.createElement("li");
            item.textContent = detail;
            this.dialogDetails.append(item);
        }
    }

    /**
     * Block or restore Escape cancellation during noninterruptible restoration.
     *
     * @param {boolean} blocked Whether the loading dialog must remain modal.
     * @return {void}
     */
    #setCancelBlocked(blocked) {
        this.dialog.removeEventListener("cancel", this.blockCancel);
        if (blocked) this.dialog.addEventListener("cancel", this.blockCancel);
    }
}

/**
 * Format a count with a singular or plural noun.
 *
 * @param {number} count Nonnegative item count.
 * @param {string} singular Singular noun phrase.
 * @return {string} Count and inflected noun.
 */
function formatCount(count, singular) {
    return `${count} ${singular}${count === 1 ? "" : "s"}`;
}

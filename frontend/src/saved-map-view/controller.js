/** Save, share and restore map layers, styles and viewport settings. */
import { viewFilter, waitingForPolygonLayer } from "../selected-area.js";
import { resolveVisitorControls } from "../visitor-controls.js";

import {
    createSavedMapView,
    isWorkspaceOnlyResult,
    parseSavedMapView,
    serializeSavedMapView,
    IncompatibleSavedMap,
} from "./model.js";

const RESTORE_CONCURRENCY = 4;
const REMEMBER_DEBOUNCE_MILLISECONDS = 350;

/**
 * Track which rows came from the publisher so only the visitor's own additions are saved.
 * @typedef {Object} VisitorWorkspace
 * @property {ReturnType<typeof resolveVisitorControls>} controls Current publisher choices.
 * @property {Map<string,PublishedStyle|null>} publishedStyles Publisher rows by runtime key. Styles are captured after the batch is attached.
 * @property {number} addedCount Number of private rows before the published rows during restore.
 * @property {string} lastLayers Last private layer list seen in this tab, excluding volatile timestamps.
 */

/**
 * @typedef {{opacity:number,legend?:Object}} LayerSwatch Colors and opacity used by Map layers.
 * @typedef {{index:number,label:string}} OmittedLayer Zero-based saved position and display name of a layer that failed to open.
 * @typedef {{index:number,publishedIndex?:number,layer:Object,origin:string,published?:boolean}} UnavailableLayer Layer kept for recovery with its draft and published positions.
 * @typedef {{keys:string[],positions:Map<UnavailableLayer,number>}} EditorOrder Loaded keys and insertion positions for unavailable layers, in draft order.
 * @typedef {{signature:string,swatch:LayerSwatch}} PublishedStyle Initial appearance of one restored row.
 * @typedef {{key:string|null,label:string,current?:LayerSwatch,published?:LayerSwatch}} VisitorLayerChange
 * One row affected by reset. Unavailable additions have a saved label but no runtime key or swatch.
 * @typedef {{added:VisitorLayerChange[],restyled:VisitorLayerChange[]}} VisitorChanges
 * Layers to remove and published styles to restore, in map order.
 */

/** Compare the active saved appearance independently of visibility, filters and editor history.
 * @param {Object} record Attached published layer with its source adapter.
 * @return {string} Stable representation of its style and layer opacity.
 */
function appearanceSignature(record) {
    const style = record.adapter.exportSavedState(record);
    const active = style.kind === "raster"
        ? (style.mode === "categorical" ? style.categorical : style.continuous.definition)
        : style;
    return layerSettingsJson([record.entry.opacity, active]);
}

/** Return the same saved label for an unavailable layer in review and reset.
 * @param {Object} layer Saved layer without an attached source.
 * @return {string} Custom name, source label or source kind.
 */
function unavailableLayerLabel(layer) {
    return layer.customName ?? layer.resultName ?? layer.catalogItem?.id ?? layer.temporalSource?.variable ??
        (layer.pinId ? "Saved raster" : layer.drawingLayerId ? "Saved drawing" : layer.sharedAnnotation ? "Shared drawing" :
            layer.uploadId ? "Private uploaded layer" : "Private run result");
}

/**
 * @typedef {Object} PublicationLayer One captured Map layers row in the publication dialog.
 * @property {string} name Display name of this copy.
 * @property {"automatic"|"optional"|"excluded"} inclusion How this row participates in the review.
 * @property {string} detail Type or description of the source.
 * @property {boolean} [hidden] Whether the layer initially opens hidden.
 * @property {"upload"|"result"} [privateFile] Source of a layer whose saved settings do not grant file access.
 * @property {"personal"|"collaborative"} [drawing] Editing rules for a linked drawing.
 * @property {string} [id] Selection value for an optional raster.
 * @property {number} [index] Raster position in the captured document.
 * @property {boolean} [privatePin] Whether inclusion requires a shared copy of this private raster.
 * @property {Object} [pin] Saved raster, including any heat map cutoffs.
 * @property {string|null} [thumbnail] Preview of the styled raster.
 */

/**
 * Check a private addition against the current map's available sources. View runs
 * is always available, independently of which tools can start a new run.
 * @param {Object} layer Portable layer from browser storage or a live source owner.
 * @param {VisitorWorkspace["controls"]} controls Effective choices from the publisher.
 * @return {boolean} Whether this kind of addition can be remembered or reopened.
 */
function allowsVisitorLayer(layer, controls) {
    if (layer.pinId) return controls.mapContents;
    if (layer.catalogItem || layer.temporalSource) return controls.catalog;
    if (layer.uploadId) return layer.style.kind === "raster" ? controls.rasterUploads : controls.polygonUploads;
    return Boolean(layer.runArtifact);
}

/**
 * Private drawing recovery for one reset. Restore the previous drawings while the
 * map still owns the request, or discard them when the user adds a new layer.
 * @typedef {{restore:(isCurrent:()=>boolean)=>Promise<void>, discard:()=>void}} DrawingReset
 */

/** Save map settings and restore portable layers through their source owners. */
export class SavedMapViewController {
    /**
     * Connect map save, share and restore controls to layer owners and browser services.
     *
     * @param {Object} configuration Map adapters, controls and browser services.
     * @param {Object} configuration.view Saved-map DOM adapter.
     * @param {Object} configuration.viewport Neutral viewport adapter.
     * @param {Object} configuration.mapLayers Neutral retained-layer owner.
     * @param {Object} configuration.catalogVisualization Format-neutral
     * preparation, publication, and clearing coordinator.
     * @param {Object} configuration.catalogItems Exact Catalog Item client.
     * @param {string} configuration.viewerVersion Running application version.
     * @param {string} configuration.viewerOrigin Running application origin.
     * @param {import("../workspace-memory.js").WorkspaceStore|null} [configuration.storage]
     * Consent-controlled store for the personal map.
     * @param {import("../workspace-memory.js").WorkspaceStore|null} [configuration.visitorStorage]
     * Consent-controlled store for this published link's private additions only.
     * @param {Object|null} [configuration.initialViewport] Configured canonical
     * viewport used by Reset map.
     * @param {boolean} [configuration.restoreSharedMap=false] Reset to the opening
     * named map and keep personal map storage private to the authoring viewer.
     * @param {(isCurrent:()=>boolean)=>void|Promise<void>} [configuration.beforeRestore] Composition-owned
     * readiness and cleanup before restoring layers. Private startup appearance
     * does not wait for this callback; explicit map actions commit appearance later.
     * Check isCurrent after awaiting readiness before changing retained layers.
     * @param {(record:Object)=>Object|null} [configuration.exportAnnotation] Export a live layer reference through composition.
     * @param {(layer:Object,isCurrent:()=>boolean)=>Promise<string|null>} [configuration.restoreAnnotation] Restore a live layer and return its map key.
     * @param {()=>string[]} [configuration.deviceDrawingNames] Names of on-map drawings excluded from publishing.
     * @param {(record:Object)=>Object|null} [configuration.exportDrawing] Export a linked drawing reference and view, or null for another layer kind.
     * @param {(isCurrent:()=>boolean)=>Promise<DrawingReset|null>} [configuration.resetPersonalDrawings] Set aside personal drawings while this tab still owns the reset.
     * @param {(layer:Object,isCurrent:()=>boolean,existingKey?:string|null)=>Promise<{key:string,record:Object,layer:Object}|{key:string,refresh:()=>void}|null>} [configuration.stageDrawing] Prepare a detached drawing or a source refresh for a retained view. Supersession returns null.
     * @param {(record:Object)=>Object|null} configuration.exportUpload Export an upload identifier and map appearance, or null for another layer kind.
     * @param {(record:Object)=>Object|undefined} [configuration.pinForRecord] Fixed raster metadata, when available.
     * @param {(layer:Object,isCurrent:()=>boolean,onName?:(name:string)=>void)=>Promise<Object|null>} [configuration.restorePin] Stage an authorized raster and report its name once available.
     * @param {(pinId:string)=>void} [configuration.removePin] Release a private copy when the user discards its saved view.
     * @param {(record:Object)=>string|null} [configuration.thumbnail] Capture a styled preview URL for a raster.
     * @param {(layer:Object,isCurrent:()=>boolean)=>Promise<string|null>} configuration.restoreUpload Open this browser's upload with its saved appearance and return its map key, or null after supersession.
     * @param {(record:Object)=>Object|null} [configuration.exportArtifact] Export a run file reference and the layer's saved appearance.
     * @param {(layer:Object,isCurrent:()=>boolean)=>Promise<string|null>} [configuration.restoreArtifact] Reauthorize and restore a private result through its run owner.
     * @param {(record:Object)=>Object|null} configuration.exportTemporal Export a temporal selection and raster appearance, or null for another layer kind.
     * @param {(layer:Object,isCurrent:()=>boolean)=>Promise<string|null>} configuration.restoreTemporal Retain an independent temporal row with saved appearance; return its key, including unavailable observations shown with a row error, or null after supersession.
     * @param {Object|null} [configuration.publicationApi] Same-site named-map API client.
     * @param {string|null} [configuration.namedMapSlug] Published map name for a viewer or editor URL.
     * @param {boolean} [configuration.editPublishedMap=false] Load an authenticated draft and save explicitly at its fixed URL.
     * @param {boolean} [configuration.allowPublishing=false] Offer publishing in the authoring app.
     * @param {()=>Promise<Array<{id:string,title:string}>>} [configuration.listPublisherModels]
     * Discover the recipes visitors can set up, for the publish and edit forms.
     * @param {(title:string,subtitle:string)=>void} [configuration.applyMapHeading] Display a loaded map's identity.
     * @param {(settings:import("../visitor-controls.js").VisitorControls|undefined)=>void}
     * [configuration.applyVisitorControls] Apply a validated public map's choices before restoring its layers.
     * @param {(changes:VisitorChanges,restored:boolean)=>void} [configuration.onVisitorChanges]
     * Present the visitor's changes and indicate a completed reset without warnings.
     * @param {{snapshot:(options?:{preferred?:boolean})=>string,restore:(id:string)=>Promise<string|null>}} [configuration.basemap]
     * Read the displayed background for publication or the preferred one for personal storage.
     * @param {{snapshot:()=>{visible:boolean,collapsed:boolean},restore:(state:Object)=>void}|null} [configuration.mapLegend] Map legend presentation preferences.
     * @param {()=>Date} [configuration.clock] Creation-time provider.
     * @param {(handler:()=>void,delay:number)=>unknown} [configuration.setTimer]
     * Debounce timer provider.
     * @param {(timer:unknown)=>void} [configuration.clearTimer] Timer clearer.
     */
    constructor({
        view,
        viewport,
        mapLayers,
        catalogVisualization,
        catalogItems,
        viewerVersion,
        viewerOrigin,
        storage = null,
        visitorStorage = null,
        initialViewport = null,
        restoreSharedMap = false,
        beforeRestore = () => {},
        exportAnnotation = () => null,
        restoreAnnotation = async () => { throw new Error("Shared layers are unavailable."); },
        exportDrawing = () => null,
        deviceDrawingNames = () => [],
        resetPersonalDrawings = async () => null,
        stageDrawing = async () => { throw new Error("Saved drawings are unavailable."); },
        exportUpload,
        restoreUpload,
        pinForRecord = () => undefined,
        restorePin,
        removePin = () => {},
        thumbnail = () => null,
        exportArtifact = () => null,
        restoreArtifact = async () => { throw new Error("Run-result layers are unavailable."); },
        exportTemporal,
        restoreTemporal,
        publicationApi = null,
        namedMapSlug = null,
        editPublishedMap = false,
        allowPublishing = false,
        listPublisherModels = async () => [],
        applyMapHeading = () => {},
        applyVisitorControls = () => {},
        onVisitorChanges,
        basemap = { snapshot: () => "detailed", restore: async () => null },
        mapLegend = null,
        clock = () => new Date(),
        setTimer = (handler, delay) => globalThis.setTimeout(handler, delay),
        clearTimer = (timer) => globalThis.clearTimeout(timer),
    }) {
        if (
            storage !== null &&
            (
                typeof storage.read !== "function" ||
                typeof storage.write !== "function" ||
                typeof storage.clear !== "function"
            )
        ) {
            throw new TypeError(
                "Saved-map storage must expose read, write, and clear operations"
            );
        }
        this.view = view;
        this.viewport = viewport;
        this.mapLayers = mapLayers;
        this.catalogVisualization = catalogVisualization;
        this.catalogItems = catalogItems;
        this.viewerVersion = viewerVersion;
        this.viewerOrigin = viewerOrigin;
        this.storage = restoreSharedMap || editPublishedMap ? null : storage;
        this.visitorStorage = restoreSharedMap && !editPublishedMap ? visitorStorage : null;
        /** @type {VisitorWorkspace|null} Active only after a successful named-map restore. */
        this.visitorWorkspace = null;
        this.restoreSharedMap = restoreSharedMap;
        this.beforeRestore = beforeRestore;
        this.exportAnnotation = exportAnnotation;
        this.restoreAnnotation = restoreAnnotation;
        this.exportDrawing = exportDrawing;
        this.deviceDrawingNames = deviceDrawingNames;
        this.resetPersonalDrawings = resetPersonalDrawings;
        this.stageDrawing = stageDrawing;
        this.exportUpload = exportUpload;
        this.restoreUpload = restoreUpload;
        this.pinForRecord = pinForRecord;
        this.restorePin = restorePin;
        this.removePin = removePin;
        this.thumbnail = thumbnail;
        this.exportArtifact = exportArtifact;
        this.restoreArtifact = restoreArtifact;
        /** @type {UnavailableLayer[]}
         * Unavailable layers kept for recovery. The draft insertion index can change while the published position stays fixed.
         */
        this.unavailableLayers = [];
        this.exportTemporal = exportTemporal;
        this.restoreTemporal = restoreTemporal;
        this.publicationApi = publicationApi;
        this.namedMapSlug = namedMapSlug;
        this.editPublishedMap = editPublishedMap;
        this.editRevision = null;
        this.editPasswordProtected = false;
        /** @type {OmittedLayer[]} Published layers that even a direct save cannot retain after opening. */
        this.editorOmissions = [];
        /** @type {string[]} Loaded keys at the last restore or save, used to recognize removals above missing layers. */
        this.editorLayerKeys = [];
        this.allowPublishing = allowPublishing;
        this.listPublisherModels = listPublisherModels;
        this.editorModelRequest = null;
        this.applyMapHeading = applyMapHeading;
        this.applyVisitorControls = applyVisitorControls;
        this.onVisitorChanges = onVisitorChanges;
        this.basemap = basemap;
        this.mapLegend = mapLegend;
        /** @type {{snapshot:Object,choices:Object[],target:import("./api-client.js").ReplacementTarget|null,omissions:OmittedLayer[]}|null}
         * The form owns its captured layers, omissions and verified destination until dismissal or success.
         */
        this.publication = null;
        this.clock = clock;
        this.setTimer = setTimer;
        this.clearTimer = clearTimer;
        this.busy = false;
        this.restoreGeneration = 0;
        this.rememberGeneration = 0;
        this.rememberTimer = null;
        this.rememberPending = false;
        this.keepUnsupportedMap = false;
        /** @type {{view:Object, retained:WeakSet<object>, drawings:DrawingReset|null, privatePins:Set<string>}|null} Previous map and recoverable private data. */
        this.resetUndo = null;
        this.destroyed = false;
        this.initialView = initialViewport === null
            ? null
            : createSavedMapView({
                viewer: {
                    version: this.viewerVersion,
                    origin: this.viewerOrigin,
                },
                createdAt: this.clock().toISOString(),
                viewport: initialViewport,
                layers: [],
            });
        this.view.bind({
            onOpenPublication: () => { if (this.allowPublishing) this.view.showPublicationDestination(); },
            onChooseDestination: link => this.openPublicationDialog(link),
            onClosePublication: () => { this.publication = null; },
            onPublish: fields => void this.publishMap(fields),
            onResetOrUndo: () => void (this.resetUndo === null ? this.resetView() : this.undoReset()),
            onSavePublishedMap: fields => void this.savePublishedMapChanges(fields),
            onDeletePublishedMap: () => void this.deletePublishedMap(),
            onShowUnavailableLayers: () => this.showUnavailableLayers(),
            onRemoveUnavailableLayer: index => this.removeUnavailableLayer(index),
        });
    }

    /**
     * Capture the current map and all layers omitted from publication, including those a direct edit would keep.
     * A private link supplies the destination, never the layers.
     * @param {string|null} [editLink=null] Pasted private edit link, or null to create a new map.
     * @return {Promise<void>} Completion after the form receives model choices or reports a failure.
     */
    async openPublicationDialog(editLink = null) {
        if (this.busy || this.destroyed) return;
        this.#setBusy(true);
        try {
            const target = editLink === null ? null : await this.publicationApi.openEditLink(editLink, this.viewerOrigin);
            if (this.destroyed) return;
            const contents = [];
            const snapshot = this.#snapshotCurrentView({publication: {contents, mode: "publish"}});
            const choices = contents.filter(row => row.inclusion === "optional");
            const retained = this.unavailableLayers.map(({index, publishedIndex, layer}) =>
                ({index: publishedIndex ?? index, label: unavailableLayerLabel(layer)}));
            const omissions = [...this.editorOmissions, ...retained].sort((left, right) => left.index - right.index);
            this.publication = {snapshot, choices, target, omissions};
            return this.view.showPublicationForm(
                this.#loadPublisherModels(), contents, this.deviceDrawingNames(), target?.settings,
                omissions.map(({label}) => label)
            );
        } catch (error) {
            this.publication = null;
            if (!this.destroyed) this.view.showDestinationError(asError(error).message);
        } finally {
            this.#setBusy(false);
        }
    }

    /**
     * Read recipe choices for an author form, allowing other settings to be
     * edited and existing selections to be retained when discovery fails.
     * @return {Promise<Array<{id:string,title:string}>|null>} Setup recipes or null on failure.
     */
    async #loadPublisherModels() {
        try { return await this.listPublisherModels(); }
        catch { return null; }
    }

    /**
     * Publish the captured view to the chosen destination. An error never switches
     * destinations or discards the form. Replacing the open map requires a final
     * review of every missing layer excluded from this publication.
     * @param {{title:string,subtitle:string,slug:string,selectedLayers?:string[],visitorControls:import("../visitor-controls.js").VisitorControls}} fields
     * Labels, visitor choices and checked raster IDs. Omitted choices exclude private pins.
     * @return {Promise<void>} Completion after success or an actionable form error.
     */
    async publishMap({ visitorControls, selectedLayers, ...fields }) {
        const publication = this.publication;
        if (this.busy || this.destroyed || !publication) return;
        const {snapshot, choices, target} = publication;
        this.#setBusy(true);
        this.view.setPublicationBusy(true);
        try {
            const view = this.#publicationView(snapshot, choices, selectedLayers, visitorControls);
            const replacingDraft = target && this.editPublishedMap && target.settings.slug === this.namedMapSlug;
            const sharing = await this.#reviewSharing(view, target !== null, target?.passwordProtected ?? false,
                replacingDraft ? publication.omissions : []);
            if (this.publication !== publication) return;
            if (sharing === null) {
                this.view.showPublicationError("");
                return;
            }
            const candidate = { ...fields, view, sharing };
            const saved = target ? await target.replace(candidate) : await this.publicationApi.create(candidate);
            if (this.publication !== publication) return;
            if (target && this.editPublishedMap && saved.slug === this.namedMapSlug) {
                // The new revision omitted these layers. A later direct save must not restore them.
                this.unavailableLayers = [];
                this.view.setUnavailableLayerCount(0);
                this.#applySavedRevision(saved, view, choices);
            }
            this.publication = null;
            this.view.showPublishedMap(saved.slug, saved.editToken, target !== null);
        } catch (error) {
            this.view.showPublicationError(target && error?.status === 409
                ? "The map or its sharing settings changed. Cancel and check the private edit link again."
                : asError(error).message);
        } finally {
            this.view.setPublicationBusy(false);
            this.#setBusy(false);
        }
    }

    /**
     * Read only additions permitted by the freshly opened map. The publisher owns
     * the viewport, controls and original layers, even if storage was modified.
     * @param {Object} publishedView Validated current map from the server.
     * @param {VisitorWorkspace} visitor Track the stored layer list before filtering by current access.
     * @return {Object[]} Authorized kinds of layers to reopen through their source owners.
     */
    #readVisitorLayers(publishedView, visitor) {
        const serialized = this.visitorStorage.read();
        if (serialized === null) return [];
        try {
            const saved = parseSavedMapView(serialized);
            if (saved.viewer.origin !== this.viewerOrigin) return [];
            visitor.lastLayers = JSON.stringify(saved.layers);
            const publishedIds = new Set(publishedView.layers.map(layer => layer.filterViewId));
            return saved.layers.filter(layer => allowsVisitorLayer(layer, visitor.controls) &&
                !(layer.filterViewId && publishedIds.has(layer.filterViewId)));
        } catch {
            this.visitorStorage.clear();
            return [];
        }
    }

    /**
     * Read the current named map before reopening any private additions above it.
     * A visitor reset releases private raster copies only after the new map opens.
     * Keep unavailable dataset references in a protected draft so an unrelated edit
     * cannot remove the password when a layer fails to load.
     * @param {Object} [options] Visitor startup or reset.
     * @param {boolean} [options.reset=false] Discard this link's additions after a successful reset.
     * @return {Promise<void>} Completion after restoring the map or reporting its failure.
     */
    async openNamedMap({reset = false} = {}) {
        if (this.busy || this.destroyed) return;
        this.editRevision = null;
        this.#cancelScheduledRemember();
        const generation = ++this.restoreGeneration;
        this.#setBusy(true);
        this.view.showLoading();
        try {
            const saved = this.editPublishedMap
                ? await this.publicationApi.getForEditing(this.namedMapSlug)
                : await this.#openSharedMap();
            if (this.destroyed || generation !== this.restoreGeneration) return;
            if (!this.editPublishedMap) this.applyVisitorControls(saved.view.visitorControls);
            this.applyMapHeading(saved.title, saved.subtitle);
            const visitor = this.restoreSharedMap && !this.editPublishedMap
                ? {controls: resolveVisitorControls(saved.view.visitorControls),
                    publishedStyles: new Map(), addedCount: 0, lastLayers: "[]"} : null;
            let openingView = saved.view;
            if (visitor && this.visitorStorage && !reset) {
                const additions = this.#readVisitorLayers(saved.view, visitor);
                visitor.addedCount = additions.length;
                openingView = {...saved.view, layers: [...additions, ...saved.view.layers]};
            }
            const discardedPins = reset ? this.#collectPrivatePinIds() : [];
            const total = openingView.layers.length;
            const report = await this.#restore(openingView, generation, {
                visitor,
                preserveProtectedSources: this.editPublishedMap && saved.passwordProtected,
                onProgress: (completed, names) => this.view.showLayerProgress(completed, total, names),
            });
            if (report === null || this.destroyed || generation !== this.restoreGeneration) return;
            this.visitorWorkspace = visitor;
            this.allowPublishing = true;
            if (reset) {
                this.visitorStorage?.clear();
                for (const id of discardedPins) this.removePin(id);
            }
            this.view.showResults(report);
            if (visitor && this.onVisitorChanges) {
                this.#reportVisitorChanges(this.mapLayers.snapshots(), reset && report.loaded === total && !report.details.length);
            }
            if (this.editPublishedMap) {
                const complete = report.loaded === report.total && report.details.length === 0;
                this.editorModelRequest = this.#loadPublisherModels();
                this.editRevision = saved.revision;
                this.editPasswordProtected = saved.passwordProtected;
                this.view.showPublishedMapEditor(saved, complete, this.editorModelRequest);
            }
        } catch (error) {
            this.view.showError(asError(error), "open");
            if (this.editPublishedMap) this.view.showPublishedMapEditStatus(asError(error).message);
        } finally {
            this.#setBusy(false);
        }
    }

    /**
     * Save changes at the existing map URL and show newly shared pins in the editor.
     * Confirm any password removal before saving. Cancellation or failure preserves
     * the draft and revision. Focus the outcome even after a save from the title
     * field at the top of the editor. This operation does not write shared polygons.
     * @param {{title:string,subtitle:string,selectedLayers?:string[],visitorControls:import("../visitor-controls.js").VisitorControls}} fields
     * Updated headings, visitor choices and any private pin IDs to publish.
     * @return {Promise<void>} Completion after saved confirmation or an actionable error.
     */
    async savePublishedMapChanges({ visitorControls, selectedLayers, ...fields }) {
        if (!this.editPublishedMap || this.editRevision === null || this.busy || this.destroyed) return;
        this.#setBusy(true);
        this.view.setPublishedMapBusy(true);
        this.view.showPublishedMapEditStatus("Saving changes for everyone…");
        try {
            const choices = [];
            const order = {keys: [], positions: new Map()};
            const snapshot = this.#snapshotCurrentView({publication: {contents: choices, mode: "edit", order}});
            const view = this.#publicationView(snapshot, choices.filter(row => row.privatePin), selectedLayers, visitorControls);
            const sharing = await this.#reviewSharing(view, true, this.editPasswordProtected, this.editorOmissions);
            if (sharing === null) {
                this.view.showPublishedMapEditStatus("");
                return;
            }
            const saved = await this.publicationApi.update(this.namedMapSlug, {
                ...fields, view, revision: this.editRevision, sharing,
            });
            this.#rememberEditorOrder(order, snapshot, view);
            this.#applySavedRevision(saved, view, choices);
        } catch (error) {
            this.view.showPublishedMapEditStatus(asError(error).message, { focus: true });
        } finally {
            this.view.setPublishedMapBusy(false);
            this.#setBusy(false);
        }
    }

    /**
     * Update recovery positions only after a successful direct save. The draft
     * includes unchecked private rasters, so its positions can differ from the
     * publication. Retained unavailable layers pass through selection unchanged.
     * @param {EditorOrder} order Positions captured with this draft.
     * @param {Object} snapshot Document before selecting private rasters.
     * @param {Object} view Submitted selection in published order.
     * @return {void}
     */
    #rememberEditorOrder(order, snapshot, view) {
        this.editorLayerKeys = order.keys;
        if (!order.positions.size) return;
        const published = new Map(view.layers.map((layer, index) => [layer, index]));
        for (const [entry, index] of order.positions) {
            entry.index = index;
            entry.publishedIndex = published.get(snapshot.layers[index]);
        }
    }

    /**
     * Keep the editor’s heading and raster references in sync with the new published revision.
     * @param {Object} saved Stored revision of the editor's map.
     * @param {Object} view Submitted layers before the service copied private rasters.
     * @param {Object[]} choices Raster choices available when this view was captured.
     * @return {void}
     */
    #applySavedRevision(saved, view, choices) {
        for (const choice of choices.filter(row => row.privatePin)) {
            const index = view.layers.findIndex(layer => layer.pinId === choice.id);
            if (index >= 0 && saved.view.layers[index]?.pinId) {
                choice.pin.pinId = saved.view.layers[index].pinId;
                choice.pin.shared = true;
                // The next edit reads visibility from the stack, including title-only saves.
                const retained = this.mapLayers.retainedRecords.find(record => this.pinForRecord(record) === choice.pin);
                if (retained) this.mapLayers.setVisible(retained.entry.key, saved.view.layers[index].visible);
            }
        }
        this.refreshEditorPins();
        this.editorOmissions = [];
        this.editRevision = saved.revision;
        this.editPasswordProtected = saved.passwordProtected;
        this.applyMapHeading(saved.title, saved.subtitle);
        this.view.showPublishedMapEditor(saved, true, this.editorModelRequest);
        this.view.showPublishedMapEditStatus("Saved. Visitors will see these changes when they open or reload the map.", { focus: true });
    }

    /**
     * Delete the confirmed map revision without saving any draft changes.
     * Keep the draft on failure and stop further writes after deletion.
     * @return {Promise<void>} Completion after showing the outcome in the editor.
     */
    async deletePublishedMap() {
        if (!this.editPublishedMap || this.editRevision === null || this.busy || this.destroyed) return;
        this.#setBusy(true);
        this.view.setPublishedMapBusy(true);
        this.view.showPublishedMapEditStatus("Deleting map…");
        try {
            await this.publicationApi.deletePublishedMap(this.namedMapSlug, this.editRevision);
            this.editRevision = null;
            this.allowPublishing = false;
            this.view.showPublishedMapDeleted();
        } catch (error) {
            this.view.showPublishedMapEditStatus(asError(error).message, { focus: true });
        } finally {
            this.view.setPublishedMapBusy(false);
            this.#setBusy(false);
        }
    }

    /**
     * Review the selected layers and any omissions or password removal, even
     * if no datasets remain. Key changes recheck the same captured selection.
     * @param {Object} view Captured map document.
     * @param {boolean} editing Whether the destination already exists.
     * @param {boolean} passwordProtected Whether the destination currently requires a password.
     * @param {OmittedLayer[]} omittedLayers Previously published layers that this save would drop after a load failure.
     * @return {Promise<import("./sharing-dialogs.js").SharingDecision>} Access confirmation, undefined for unchanged
     * public access, or null on cancel.
     * @throws {Error} If the server cannot review the datasets.
     */
    async #reviewSharing(view, editing, passwordProtected, omittedLayers) {
        const review = await this.publicationApi.review(view);
        if (!review.datasets.length && !passwordProtected && !omittedLayers.length) return undefined;
        return this.view.reviewMapSharing(review, editing, passwordProtected,
            () => this.publicationApi.review(view), omittedLayers.map(({index, label}) => `Layer ${index + 1} · ${label}`));
    }

    /**
     * Load the shared map, prompting for its password if required.
     * @return {Promise<Object>} Map available to this viewer.
     * @throws {Error} If the map cannot be loaded or unlocking is cancelled.
     */
    async #openSharedMap() {
        try {
            return await this.publicationApi.get(this.namedMapSlug);
        } catch (error) {
            if (error.status !== 401) throw error;
            const unlocked = await this.view.unlockSharedMap(password => this.publicationApi.unlock(this.namedMapSlug, password));
            if (!unlocked) throw new Error("Enter the map password to open this map.");
            return this.publicationApi.get(this.namedMapSlug);
        }
    }

    /**
     * Restore the published map named in the URL or the author's private remembered view.
     * A read-only visitor without a map name sees a missing-link error. Private
     * startup applies appearance before loading layers so later edits survive.
     *
     * @return {Promise<void>} Completion after named or private restoration.
     */
    async restoreStartupView() {
        if (this.namedMapSlug !== null) {
            await this.openNamedMap();
            return;
        }
        if (this.restoreSharedMap) {
            this.view.showError(new Error("This link has no map name. Ask the author for the published map link."), "open");
            return;
        }
        if (this.busy || this.destroyed || this.storage === null) return;
        const serialized = this.storage.read();
        if (serialized === null) return;
        let savedMapView;
        try {
            savedMapView = parseSavedMapView(serialized, {privateWorkspace: true});
        } catch (error) {
            if (error instanceof IncompatibleSavedMap) {
                this.#cancelScheduledRemember();
                this.keepUnsupportedMap = true;
                this.view.showError(new Error("This browser’s saved map has unsupported settings. Reset map replaces the saved copy."), "open");
                return;
            }
            this.storage.clear();
            return;
        }
        this.#cancelScheduledRemember();
        const restoreGeneration = this.restoreGeneration + 1;
        this.restoreGeneration = restoreGeneration;
        this.#setBusy(true);
        try {
            const report = await this.#restore(savedMapView, restoreGeneration, {
                privateStartup: true,
            });
            if (report !== null) {
                if (report.loaded !== report.total || report.details.length > 0) this.view.showResults(report);
                this.rememberPending = true;
            }
        } catch {
            this.storage.clear();
        } finally {
            this.#setBusy(false);
        }
    }

    /** Refresh the reset preview after a layer change, ignoring intermediate restoration frames.
     * @param {Object[]} layers Current presentation snapshots in map order.
     * @return {void}
     */
    updateVisitorChanges(layers) {
        if (this.busy || this.destroyed || !this.visitorWorkspace || !this.onVisitorChanges) return;
        this.#reportVisitorChanges(layers, false);
    }

    /** Capture published styles on first attachment and compare subsequent edits by row identity.
     * @param {Object[]} layers Current presentation snapshots in the same order as retained records.
     * @param {boolean} restored Whether a confirmed reset just finished without warnings.
     * @return {void}
     */
    #reportVisitorChanges(layers, restored) {
        const {publishedStyles} = this.visitorWorkspace;
        const records = this.mapLayers.retainedRecords;
        /** @type {VisitorChanges} */
        const changes = {added: [], restyled: []};
        for (const [index, {key, label, legend, opacity}] of layers.entries()) {
            const current = {legend, opacity};
            const published = publishedStyles.get(key);
            if (published === undefined) {
                changes.added.push({key, label, current});
                continue;
            }
            const signature = appearanceSignature(records[index]);
            if (published === null) {
                publishedStyles.set(key, {signature, swatch: structuredClone(current)});
            } else if (published.signature !== signature) {
                changes.restyled.push({key, label, current, published: published.swatch});
            }
        }
        for (const {layer, published, index} of this.unavailableLayers) {
            if (!published) changes.added.splice(index, 0, {key: null, label: unavailableLayerLabel(layer)});
        }
        this.onVisitorChanges(changes, restored);
    }

    /**
     * Remember map changes and retire reset undo when a new layer joins the map.
     *
     * A reset can leave local layers in place. Only a new retained layer ends undo,
     * so panning, browsing and failed additions leave the previous map recoverable.
     * Recheck after a restore finishes, before scheduling the next storage write.
     *
     * @return {void}
     */
    scheduleRemember() {
        if (this.destroyed) return;
        if (this.busy) {
            this.rememberPending = true;
            return;
        }
        const undo = this.resetUndo;
        if (undo && this.mapLayers.retainedRecords.some(record => !undo.retained.has(record))) {
            this.view.setResetUndoAvailable(false);
            this.#finishReset();
            undo.drawings?.discard();
        }
        this.#queueRemember();
    }

    /** Identify a private copy that this browser can discard even if its source no longer opens.
     * @param {{layer:Object,origin:string,published?:boolean}} entry Unavailable layer and its original site.
     * @return {string|undefined} Local private raster ID, excluding publisher and foreign layers.
     */
    #getUnavailablePrivatePinId({layer, origin, published}) {
        if (origin !== this.viewerOrigin) return;
        if (!this.namedMapSlug || (this.visitorWorkspace && !published)) return layer.pinId;
    }

    /** Collect the private raster copies that will leave this map on reset.
     * @return {Set<string>} One ID per copy, including unavailable layers saved by this browser.
     */
    #collectPrivatePinIds() {
        const ids = new Set();
        for (const record of this.mapLayers.retainedRecords) {
            const pin = this.pinForRecord(record);
            if (pin && !pin.shared) ids.add(pin.pinId);
        }
        for (const entry of this.unavailableLayers) {
            const id = this.#getUnavailablePrivatePinId(entry);
            if (id) ids.add(id);
        }
        return ids;
    }

    /** Release private raster copies only after the previous map can no longer be restored.
     * @return {void}
     */
    #finishReset() {
        const undo = this.resetUndo;
        if (!undo) return;
        this.resetUndo = null;
        for (const id of undo.privatePins) this.removePin(id);
    }

    /** Preserve a result view's calculated definitions before its source owner removes it.
     * The source remains inaccessible; only its identity, expressions and presentation are saved.
     * @param {string} key Retained view about to be removed because its source is unavailable.
     * @return {void}
     */
    retainUnavailableLayer(key) {
        const records = this.mapLayers.retainedRecords;
        const index = records.findIndex(record => record.entry.key === key);
        if (index < 0) return;
        const record = records[index];
        const layer = this.exportArtifact(record);
        if (!layer?.calculatedFields?.length) return;
        let savedIndex = index;
        for (const entry of this.unavailableLayers) if (entry.index <= savedIndex) savedIndex += 1;
        this.unavailableLayers.push({index: savedIndex, origin: this.viewerOrigin, published: this.visitorWorkspace?.publishedStyles.has(key),
            layer: {...structuredClone(layer),
            isCustom: record.entry.isCustom, ...(record.entry.legendIncluded === false ? {legendIncluded: false} : {})}});
        this.unavailableLayers.sort((left, right) => left.index - right.index);
        this.view.setUnavailableLayerCount(this.unavailableLayers.length);
        this.view.showResults({loaded: records.length - 1, total: records.length,
            details: [`${record.entry.label} is unavailable. Its calculated fields remain saved.`]});
        this.scheduleRemember();
    }

    /** Present saved unavailable layers without attempting to read their sources.
     * @return {void}
     */
    showUnavailableLayers() {
        if (this.busy || this.destroyed) return;
        this.view.showUnavailableLayers(this.unavailableLayers.map(({index, layer, origin}) => ({index,
            label: unavailableLayerLabel(layer),
            sourceSite: origin === this.viewerOrigin ? null : origin,
            fields: (layer.calculatedFields ?? []).map(field => field.name)})));
    }

    /** Discard an unavailable view and release any private copy on this site.
     * @param {number} index Saved drawing position supplied by the current unavailable-layer list.
     * @return {void}
     */
    removeUnavailableLayer(index) {
        if (this.busy || this.destroyed) return;
        const removed = this.unavailableLayers.find(entry => entry.index === index);
        if (!removed) return;
        this.unavailableLayers = this.unavailableLayers.filter(entry => entry.index !== index);
        const id = this.#getUnavailablePrivatePinId(removed);
        if (id && !this.unavailableLayers.some(entry => entry.layer.pinId === id)) this.removePin(id);
        for (const entry of this.unavailableLayers) if (entry.index > index) entry.index -= 1;
        this.view.setUnavailableLayerCount(this.unavailableLayers.length);
        this.showUnavailableLayers();
        if (this.visitorWorkspace && this.onVisitorChanges) this.updateVisitorChanges(this.mapLayers.snapshots());
        this.scheduleRemember();
    }

    /**
     * Restore the opening shared map, or reset the authoring map with one-step undo.
     * The previous view, private rasters and personal drawings stay recoverable in this tab
     * until a layer is added. Only the empty map goes into remembered map settings.
     *
     * @return {Promise<void>} Completion after the atomic restore transaction.
     */
    async resetView() {
        if (this.restoreSharedMap) {
            if (this.namedMapSlug === null) await this.restoreStartupView();
            else await this.openNamedMap({reset: true});
            return;
        }
        if (this.busy || this.destroyed || this.initialView === null || this.resetUndo) return;
        this.#cancelScheduledRemember();
        const restoreGeneration = this.restoreGeneration + 1;
        this.restoreGeneration = restoreGeneration;
        this.#setBusy(true);
        let drawings = null;
        try {
            const previousView = this.#snapshotCurrentView();
            const privatePins = this.#collectPrivatePinIds();
            const retained = new WeakSet(this.mapLayers.retainedRecords);
            const isCurrent = () => !this.destroyed && restoreGeneration === this.restoreGeneration;
            if (!this.editPublishedMap) drawings = await this.resetPersonalDrawings(isCurrent);
            if (!isCurrent()) return;
            const report = await this.#restore(
                this.initialView,
                restoreGeneration
            );
            if (report === null) return;
            this.resetUndo = {view: previousView, retained, drawings, privatePins};
            this.keepUnsupportedMap = false;
            this.view.setResetUndoAvailable(true, drawings !== null);
            if (drawings) this.viewport.restore(this.initialView.viewport);
            this.storage?.write(serializeSavedMapView(this.initialView));
            this.rememberPending = true;
        } catch (error) {
            if (drawings && !this.resetUndo) await drawings.restore(() => !this.destroyed);
            this.view.showError(asError(error), "reset");
        } finally {
            this.#setBusy(false);
        }
    }

    /**
     * Restore the previous map and its private drawings without reviving earlier Undo cards.
     * Report any layers that can no longer be opened, including deleted uploads.
     * Local persistence failures do not interrupt the restored map or its controls.
     *
     * @return {Promise<void>} Completion after the atomic restore transaction.
     */
    async undoReset() {
        if (this.busy || this.destroyed || this.resetUndo === null) return;
        this.#cancelScheduledRemember();
        const {view: savedMapView, drawings} = this.resetUndo;
        const restoreGeneration = this.restoreGeneration + 1;
        this.restoreGeneration = restoreGeneration;
        this.#setBusy(true);
        try {
            const report = await this.#restore(savedMapView, restoreGeneration);
            if (report === null) return;
            if (drawings) {
                const isCurrent = () => !this.destroyed && restoreGeneration === this.restoreGeneration;
                await drawings.restore(isCurrent);
                if (!isCurrent()) return;
            }
            this.resetUndo = null;
            this.view.setResetUndoAvailable(false);
            // The layer list and drawing warning both change the uncovered map area.
            // Center the saved location after the panel reaches its final height.
            if (drawings || report.loaded > 0) this.viewport.restore(savedMapView.viewport);
            try {
                this.storage?.write(serializeSavedMapView(this.#snapshotCurrentView()));
            } catch {
                // A live map can exceed the save limit and still be restored by undo.
            }
            if (report.loaded !== report.total || report.details.length > 0) this.view.showResults(report);
            this.rememberPending = true;
        } catch (error) {
            this.view.showError(asError(error), "undo");
        } finally {
            this.#setBusy(false);
        }
    }

    /**
     * End reset recovery and detach UI events owned by this coordinator.
     *
     * @return {void}
     */
    destroy() {
        if (this.destroyed) return;
        this.destroyed = true;
        this.#finishReset();
        this.restoreGeneration += 1;
        this.publication = null;
        this.#cancelScheduledRemember();
        this.view.unbind();
    }

    /** Export one retained layer that can be used outside the personal workspace.
     * Runtime map keys are omitted; independent callers retain their own bindings.
     * @param {string} key Retained map view key.
     * @return {Object} Detached source identity, filter, fields and appearance.
     * @throws {Error} If the view is missing or its source owner cannot export it.
     */
    exportLayer(key) {
        const record = this.mapLayers.retainedRecords.find(value => value.entry.key === key);
        const layer = record ? this.#exportRetainedLayer(record) : null;
        if (!layer || isWorkspaceOnlyResult(layer)) throw new Error("Choose an available layer to save.");
        return structuredClone(layer);
    }

    /** Create a link to this view after its drawing owner has saved any committed polygons.
     * @param {string} key Retained map row selected by the sender.
     * @param {()=>Promise<void>} prepareSource Save a device drawing if needed.
     * @return {Promise<void>} Completion after showing the link or the sharing error.
     */
    async shareLayerLink(key, prepareSource) {
        if (this.busy || this.destroyed) return;
        this.#setBusy(true);
        try {
            await prepareSource();
            const layer = this.exportLayer(key);
            delete layer.filterViewId;
            const id = await this.publicationApi.createLayerLink(layer);
            if (!this.destroyed) await this.view.showLayerLink(id, layer.sharedAnnotation ? "collaborative" : layer.drawingLayerId ? "personal" : null);
        } catch (error) {
            if (!this.destroyed) this.view.showError(asError(error), "shareLayer");
        } finally {
            this.#setBusy(false);
        }
    }

    /** Add one linked view to the restored personal map and remember the result immediately.
     * @param {string} id Opaque layer link from this site's personal workspace URL.
     * @return {Promise<{key:string,remembered:boolean}|null>} Row to reveal and whether
     * reload can use the remembered map, or null after an error or cancellation.
     */
    async openLayerLink(id) {
        if (this.destroyed || this.busy || this.namedMapSlug !== null || this.restoreSharedMap) return null;
        this.#setBusy(true);
        const generation = this.restoreGeneration;
        const isCurrent = () => !this.destroyed && generation === this.restoreGeneration;
        try {
            if (this.keepUnsupportedMap) throw new Error("Your remembered map could not be opened. Use Reset map before adding this shared layer.");
            const layer = await this.publicationApi.getLinkedLayer(id);
            if (!isCurrent()) return null;
            let key = this.#matchingLinkedLayer(layer);
            if (key === null) {
                const current = this.#snapshotCurrentView();
                if ((layer.drawingLayerId || layer.sharedAnnotation) && current.viewer.origin !== this.viewerOrigin) {
                    throw new Error("Remove the unavailable layers from the other EOLab site before adding this drawing.");
                }
                // A collaborative drawing has one row per invitation, even when two links use different styles.
                const otherLayers = layer.sharedAnnotation
                    ? current.layers.filter(saved => saved.sharedAnnotation?.id !== layer.sharedAnnotation.id)
                    : current.layers;
                serializeSavedMapView(createSavedMapView({...current, layers: [layer, ...otherLayers]}, {privateWorkspace: true}));
                if (layer.catalogItem || layer.drawingLayerId) {
                    const [result] = await this.restoreLayers([layer], isCurrent);
                    if (result.error) throw new Error(result.error);
                    key = result.key;
                } else {
                    const result = await this.#restoreLayer(layer, this.viewerOrigin, isCurrent);
                    if (result.detail) throw new Error(result.detail);
                    key = result.key;
                    if (key && isCurrent()) this.mapLayers.setLegendIncluded(key, layer.legendIncluded !== false);
                }
            }
            if (!key || !isCurrent()) return null;
            try {
                const remembered = this.storage?.write(serializeSavedMapView(this.#snapshotCurrentView())) === true;
                return {key, remembered};
            } catch {
                // The layer is already on the map. Keep its link when a concurrent edit prevents saving.
                return {key, remembered: false};
            }
        } catch (error) {
            if (isCurrent()) this.view.showError(asError(error), "openLayer");
            return null;
        } finally {
            this.#setBusy(false);
        }
    }

    /** Match the complete source and presentation, restricted to the stored view when a binding is supplied.
     * @param {Object} layer Validated settings from a link or stored view.
     * @return {string|null} Existing row key, or null to add an independent view.
     */
    #matchingLinkedLayer(layer) {
        const {filterViewId, workspaceBinding, ...settings} = layer;
        const signature = layerSettingsJson(settings);
        for (const record of this.mapLayers.retainedRecords) {
            if (workspaceBinding && record.workspaceBinding !== workspaceBinding) continue;
            const saved = this.#exportRetainedLayer(record);
            if (!saved) continue;
            delete saved.filterViewId;
            if (layerSettingsJson(saved) === signature) return record.entry.key;
        }
        return null;
    }

    /** Validate a list of layers independently of the current map's viewport and settings.
     * @param {Object[]} layers Source identities and presentation in drawing order.
     * @return {Readonly<Object>} Portable document with a neutral viewport for layer-only operations.
     * @throws {Error} If the layer list or settings are invalid.
     */
    #createLayerDocument(layers) {
        return createSavedMapView({viewer: {version: this.viewerVersion, origin: this.viewerOrigin},
            createdAt: this.clock().toISOString(), viewport: {center: {latitude: 0, longitude: 0}, zoom: 0}, layers});
    }

    /** Add portable Catalog and drawing views without replacing the map or changing its viewport.
     * Recheck sources before attachment. Reuse only unchanged bound copies.
     * Failure discards new views without disturbing pre-existing ones.
     * @param {Object[]} definitions Ordinary portable Catalog or drawing layer definitions.
     * @param {()=>boolean} isCurrent Whether the caller still wants this addition.
     * @param {string[]} [bindings] Private references, one per definition in input order.
     * @return {Promise<Array<{key:string|null,error:string|null}>>} Results in input order.
     * @throws {Error} If the portable document is invalid or contains another source kind.
     */
    async restoreLayers(definitions, isCurrent, bindings = []) {
        const document = this.#createLayerDocument(definitions);
        const layers = document.layers.map((layer, index) =>
            bindings[index] ? {...layer, workspaceBinding: bindings[index]} : layer);
        if (layers.some(layer => !layer.catalogItem && !layer.drawingLayerId)) {
            throw new Error("Only Catalog layers and saved drawings can be added here.");
        }
        const generation = this.restoreGeneration;
        /** @type {()=>boolean} Whether the caller and map still own this addition. */
        const stillCurrent = () => !this.destroyed && generation === this.restoreGeneration && isCurrent();
        const prepared = new Array(layers.length);
        const attached = new Set();
        try {
            // Prepare Catalog styles and fields before reading any drawing revisions.
            const entries = [...layers.entries()];
            const catalog = entries.filter(([, layer]) => layer.catalogItem);
            const drawings = entries.filter(([, layer]) => layer.drawingLayerId);
            for (const [index, layer] of [...catalog, ...drawings]) {
                if (!stillCurrent()) throw new Error("Layer restoration was cancelled.");
                const existingKey = layer.workspaceBinding ? this.#matchingLinkedLayer(layer) : null;
                const result = await this.#restoreLayer(layer, document.viewer.origin, stillCurrent, {strictStyle: true, existingKey});
                if (!result.staged && !result.key) throw new Error(result.detail ?? "Layer restoration was cancelled.");
                prepared[index] = result;
            }
            if (!stillCurrent()) throw new Error("Layer restoration was cancelled.");
            for (const [index, result] of prepared.entries()) {
                if (result.key && this.#matchingLinkedLayer(layers[index]) !== result.key) {
                    throw new Error("A layer changed while it was opening. Reopen the tool to try again.");
                }
            }
            for (const [index, result] of prepared.entries()) {
                if (result.key) {
                    result.refresh?.();
                    continue;
                }
                // Leave an existing copy's polygon references intact. The map assigns new views their own ID.
                const record = result.staged.record;
                if (record.workspaceBinding && record.filterViewId &&
                    this.mapLayers.retainedRecords.some(other => other.filterViewId === record.filterViewId)) {
                    delete record.filterViewId;
                }
                this.mapLayers.restoreStagedLayer(result.staged, index);
                attached.add(result.staged.key);
                this.mapLayers.setLegendIncluded(result.staged.key, layers[index].legendIncluded !== false);
            }
            return prepared.map(result => ({key: result.key ?? result.staged.key, error: null}));
        } catch (error) {
            for (const result of prepared) {
                if (!result?.staged) continue;
                const key = result.staged.key;
                if (attached.has(key)) this.mapLayers.removeKey(key);
                else { result.staged.record.adapter.discardStaged?.(result.staged.record); result.staged.layer?.remove?.(); }
            }
            return definitions.map(() => ({key: null, error: asError(error).message}));
        }
    }

    /** Export a retained record with its source reference and map-specific presentation.
     * @param {Object} record Neutral retained-layer record.
     * @return {Object|null} Saved view, or null for an unsaved local source.
     * @throws {Error} If the source owner's saved state cannot be exported.
     */
    #exportRetainedLayer(record) {
        const pin = this.pinForRecord(record);
        const layer = pin ? {pinId: pin.pinId, visible: record.entry.visible, opacity: record.entry.opacity,
            ...(record.entry.customName ? {customName: record.entry.customName} : {}),
            style: record.adapter.exportSavedState(record)} : this.exportTemporal(record) ?? (record.entry.item === null
            ? this.exportUpload(record) ?? this.exportArtifact(record) ?? this.exportDrawing(record) ?? this.exportAnnotation(record)
            : this.#exportCatalogLayer(record));
        if (layer === null) return null;
        const filter = record.requestedSpatialFilter ?? layer.filter;
        return {...layer, isCustom: record.entry.isCustom,
            ...(record.filterViewId ? {filterViewId: record.filterViewId} : {}),
            ...(record.fieldFormats && Object.keys(record.fieldFormats).length ? {fieldFormats: record.fieldFormats} : {}),
            ...(filter?.rules?.some(rule => rule.operator === "intersects") ? {filter: viewFilter(filter)} : {}),
            ...(record.entry.legendIncluded === false ? {legendIncluded: false} : {})};
    }

    /** Offer newly captured layers for explicit inclusion when editing an existing map.
     * @return {void}
     */
    refreshEditorPins() {
        if (!this.editPublishedMap) return;
        const choices = [];
        for (const record of this.mapLayers.retainedRecords) {
            const pin = this.pinForRecord(record);
            if (pin && !pin.shared) choices.push({inclusion: "optional", id: pin.pinId, pin, name: record.entry.customName ?? pin.metadata.name, privatePin: true,
                detail: pin.metadata.detail, thumbnail: this.thumbnail(record)});
        }
        this.view.showEditorPins?.(choices);
    }

    /** Select the exact layers reviewed and published, omitting workspace-only results.
     * @param {Object} snapshot Captured publication or editor document in map order.
     * @param {Object[]} choices Selectable rows indexed into the captured map.
     * @param {string[]|undefined} selected Checked identities, or defaults for a headless client.
     * @param {Object} visitorControls Visitor options submitted with this map.
     * @return {Object} Map document in its original drawing order.
     */
    #publicationView(snapshot, choices, selected, visitorControls) {
        const rows = new Map(choices.map(row => [row.index, row]));
        const layers = snapshot.layers.flatMap((layer, index) => {
            if (isWorkspaceOnlyResult(layer)) return [];
            const row = rows.get(index);
            if (!row) return [layer];
            if (!(selected?.includes(row.id) ?? !row.privatePin)) return [];
            return [row.privatePin ? {...layer, visible: true} : layer];
        });
        return {...snapshot, layers, visitorControls};
    }

    /**
     * Capture layer identifiers and map appearance in drawing order. Personal snapshots
     * retain an unavailable background preference. Publications use the displayed background.
     * Recovery and direct edits keep unavailable sources. Publishing the current map to
     * a new or existing link includes only layers that opened.
     * Every exported layer records whether its card is Catalog or Custom.
     * Upload references grant no access; GeoPackage contents and browser credentials are excluded.
     *
     * @param {Object} [options] Omit options for personal workspace storage or reset recovery.
     * @param {{contents:PublicationLayer[], mode:"publish"|"edit", order?:EditorOrder}} [options.publication] Collect map contents in display order.
     * Direct saves collect draft positions and keep unavailable layers. Publish map leaves them out.
     * @param {VisitorWorkspace|null} [options.visitor] Save only private additions to this shared map.
     * @return {Readonly<Object>} Validated portable map document.
     * @throws {Error} If a layer cannot be exported or the saved document is invalid.
     */
    #snapshotCurrentView({publication, visitor = null} = {}) {
        const contents = publication?.contents;
        const publishing = publication?.mode === "publish";
        const order = publication?.order;
        const records = this.mapLayers.retainedRecords;
        const retainedLayers = [];
        for (const record of records) {
            if (visitor?.publishedStyles.has(record.entry.key)) continue;
            const layer = this.#exportRetainedLayer(record);
            if (!layer || (visitor && !allowsVisitorLayer(layer, visitor.controls))) continue;
            if (!publication && !visitor && record.workspaceBinding) layer.workspaceBinding = record.workspaceBinding;
            const privateResult = contents && isWorkspaceOnlyResult(layer);
            if (contents && layer.style?.kind === "raster" && !privateResult) {
                const pin = this.pinForRecord(record);
                const privatePin = Boolean(pin && !pin.shared);
                const index = retainedLayers.length;
                contents.push({inclusion: "optional", id: pin?.pinId ?? "raster-" + index, index, privatePin, pin,
                    name: record.entry.customName ?? pin?.metadata.name ?? record.entry.label,
                    detail: layer.uploadId ? "Private raster mask. Visitors can see the layer name and style but can’t open the file."
                        : pin?.metadata.detail ?? (layer.temporalSource ? "Live timeline" : layer.visible ? "Raster" : "Raster · Hidden"),
                    thumbnail: this.thumbnail(record)});
            } else if (publishing) {
                const drawing = layer.drawingLayerId ? "personal" : layer.sharedAnnotation ? "collaborative" : undefined;
                const geometry = layer.style?.definition?.geometryKind;
                contents.push({
                    name: layer.customName ?? layer.resultName ?? record.entry.label,
                    inclusion: privateResult ? "excluded" : "automatic",
                    detail: drawing ? "Drawing" : layer.style.kind === "raster" ? "Raster" :
                        ({point: "Points", line: "Lines", polygon: "Polygons"}[geometry] ?? "Vector"),
                    hidden: !layer.visible, drawing,
                    privateFile: layer.uploadId ? "upload" : layer.runArtifact && !privateResult ? "result" : undefined,
                });
            }
            order?.keys.push(record.entry.key);
            retainedLayers.push(layer);
        }
        if (visitor) {
            for (const entry of this.unavailableLayers) {
                if (!entry.published) retainedLayers.splice(entry.index, 0, entry.layer);
            }
            return this.#createLayerDocument(retainedLayers);
        }
        const unavailable = publishing ? [] : this.unavailableLayers;
        const sourceOrigins = new Set(retainedLayers.some(layer => layer.pinId || layer.uploadId || layer.runArtifact || layer.sharedAnnotation || layer.drawingLayerId) ? [this.viewerOrigin] : []);
        for (const entry of unavailable) {
            if (entry.layer.pinId || entry.layer.uploadId || entry.layer.runArtifact || entry.layer.drawingLayerId) sourceOrigins.add(entry.origin);
        }
        if (sourceOrigins.size > 1) throw new Error("This map includes layers linked to different EOLab sites. Open Unavailable layers and remove those saved layers, or remove this site's linked layers before saving.");
        const removedBefore = [0];
        if (order && unavailable.length) {
            const present = new Set(order.keys);
            for (const key of this.editorLayerKeys) removedBefore.push(removedBefore.at(-1) + (present.has(key) ? 0 : 1));
        }
        for (const [i, entry] of unavailable.entries()) {
            // Earlier unavailable rows count toward the draft index but have no loaded key.
            const removed = order ? removedBefore[Math.min(entry.index - i, removedBefore.length - 1)] : 0;
            const index = Math.min(entry.index - removed, retainedLayers.length);
            order?.positions.set(entry, index);
            for (const row of contents ?? []) if (row.index >= index) row.index++;
            const layer = structuredClone(entry.layer);
            if (publication) delete layer.workspaceBinding;
            retainedLayers.splice(index, 0, layer);
        }
        return createSavedMapView({
            viewer: {
                version: this.viewerVersion,
                origin: sourceOrigins.values().next().value ?? this.viewerOrigin,
            },
            createdAt: this.clock().toISOString(),
            viewport: this.viewport.snapshot(),
            basemap: this.basemap.snapshot({preferred: !publication}),
            ...(this.mapLegend ? { mapLegend: this.mapLegend.snapshot() } : {}),
            layers: retainedLayers,
        }, {privateWorkspace: !publication});
    }

    /**
     * Export one layer through its feature-owned portable-style hook.
     *
     * @param {Object} record Neutral retained-layer record.
     * @return {Object} Portable identity and presentation.
     * @throws {Error} If the adapter cannot export the layer's saved state.
     */
    #exportCatalogLayer(record) {
        if (typeof record.adapter.exportSavedState !== "function") {
            throw new Error(
                `${record.entry.label} can’t be included in a saved map.`
            );
        }
        return {
            catalogItem: {
                collection: record.entry.item.collection,
                id: record.entry.item.id,
            },
            visible: record.entry.visible,
            opacity: record.entry.opacity,
            ...(record.entry.customName ? { customName: record.entry.customName } : {}),
            style: record.adapter.exportSavedState(record),
            ...(record.adapter.exportFilterState ? { filter: record.adapter.exportFilterState(record) } : {}),
            ...(record.adapter.exportCalculatedFields ? {calculatedFields: record.adapter.exportCalculatedFields(record)} : {}),
        };
    }

    /**
     * Restore saved layers through their owners and apply the saved drawing order.
     * Saved Custom presentation overrides the source owner's admission default.
     * Private uploads, saved drawings and shared layers must belong to this deployment; their
     * owners enforce browser access before returning a map key.
     * Keep published positions for review. In the editor draft, skip layers
     * that failed without recovery or were deliberately removed during loading.
     *
     * @param {Object} savedMapView Validated saved-map document.
     * @param {number} restoreGeneration Current restoration generation.
     * @param {Object} [options] Restoration timing and progress feedback.
     * @param {boolean} [options.privateStartup=false] Apply remembered appearance before preparing layers and retain unavailable Catalog views for the next startup.
     * @param {boolean} [options.preserveProtectedSources=false] Keep missing layers that can require a password until the editor removes them.
     * @param {VisitorWorkspace|null} [options.visitor] Record publisher keys separately from the visitor's top rows.
     * @param {(completed:number,names:string[])=>void} [options.onProgress] Report finished attempts and the names of layers being prepared.
     * @return {Promise<{loaded:number,total:number,details:string[]}|null>}
     * Per-layer restoration report, or null after supersession. A basemap-only warning
     * stays beside the selector instead of opening a layer report.
     */
    async #restore(savedMapView, restoreGeneration, { privateStartup = false, preserveProtectedSources = false, visitor, onProgress } = {}) {
        /** @type {()=>boolean} Whether this map still owns its restore and progress. */
        const isCurrent = () => !this.destroyed && restoreGeneration === this.restoreGeneration;
        const restoreReady = this.beforeRestore(isCurrent);
        this.catalogVisualization.clear();
        const initialAppearance = privateStartup
            ? this.#restoreViewportAndBasemap(savedMapView) : null;
        if (privateStartup) {
            this.mapLegend?.restore(savedMapView.mapLegend ?? { visible: true, collapsed: false });
        }
        const preparingLayers = Promise.resolve(restoreReady).then(() => {
            if (!isCurrent()) return null;
            const active = new Map();
            const total = savedMapView.layers.length;
            let completed = 0;
            /** Wait for a free slot to refill before showing the next set of names.
             * @return {void}
             */
            function reportProgress() {
                if (onProgress && isCurrent() && active.size === Math.min(RESTORE_CONCURRENCY, total - completed)) {
                    onProgress(completed, [...active.values()]);
                }
            }
            if (!total) reportProgress();
            return mapWithConcurrencyLimit(
                savedMapView.layers,
                RESTORE_CONCURRENCY,
                async (layer, index) => {
                    const origin = visitor && index < visitor.addedCount ? this.viewerOrigin : savedMapView.viewer.origin;
                    if (!onProgress) return this.#restoreLayer(layer, origin, isCurrent);
                    /** Replace the numbered fallback once the authorized source provides a title.
                     * @param {string} name Current display name.
                     * @return {void}
                     */
                    function showName(name) {
                        active.set(index, name);
                        reportProgress();
                    }
                    showName(layer.customName ?? layer.resultName ?? layer.temporalSource?.variable ?? `Layer ${index + 1}`);
                    const result = await this.#restoreLayer(layer, origin, isCurrent, {
                        onName: layer.customName ? undefined : showName,
                    });
                    active.delete(index);
                    completed += 1;
                    reportProgress();
                    return result;
                }
            );
        });
        const [preparations, initialBasemapWarning] = await Promise.all([
            preparingLayers, initialAppearance,
        ]);
        if (preparations === null) return null;
        const stagedLayers = preparations
            .filter(({ staged }) => staged !== null)
            .map(({ staged }) => staged);
        if (!isCurrent()) {
            this.#discardLayers(stagedLayers);
            return null;
        }
        const basemapWarning = privateStartup ? initialBasemapWarning
            : await this.#restoreViewportAndBasemap(savedMapView);
        if (!isCurrent()) {
            this.#discardLayers(stagedLayers);
            return null;
        }
        const remainingKeys = new Set(this.mapLayers.retainedRecords.map(record => record.entry.key));
        for (const [index, result] of preparations.entries()) {
            if (result.key && !remainingKeys.has(result.key)) {
                result.key = null;
                result.removed = true;
                result.detail = `${savedMapView.layers[index].customName ?? "A saved layer"} was removed from the map while it was opening.`;
            }
        }
        const options = {fitToBounds: false};
        if (preparations.some(result => result.key)) {
            const savedKeys = preparations.map(result => result.key ?? result.staged?.record.entry.key).filter(Boolean);
            for (const key of savedKeys) remainingKeys.delete(key);
            options.drawingOrder = [...savedKeys, ...remainingKeys];
        }
        try {
            this.mapLayers.commitStaged(stagedLayers, options);
        } catch (error) {
            this.#discardLayers(stagedLayers);
            throw error;
        }
        this.editorLayerKeys = [];
        for (const [index, result] of preparations.entries()) {
            const key = result.key ?? result.staged?.record.entry.key;
            if (key && this.editPublishedMap) this.editorLayerKeys.push(key);
            if (key && visitor && index >= visitor.addedCount) visitor.publishedStyles.set(key, null);
            if (key) this.mapLayers.setLegendIncluded(key, savedMapView.layers[index].legendIncluded !== false);
            if (result.key && Object.hasOwn(savedMapView.layers[index], "isCustom")) {
                this.mapLayers.setCustomLayer(result.key, savedMapView.layers[index].isCustom);
            }
        }
        if (!privateStartup) {
            this.mapLegend?.restore(savedMapView.mapLegend ?? { visible: true, collapsed: false });
        }
        this.editorOmissions = [];
        let skippedInDraft = 0;
        this.unavailableLayers = preparations.flatMap((result, index) => {
            if (result.removed) {
                if (this.editPublishedMap) skippedInDraft++;
                return [];
            }
            if (result.key || result.staged) return [];
            const layer = savedMapView.layers[index];
            const keepSource = (privateStartup && layer.pinId) ||
                (preserveProtectedSources && (layer.catalogItem || layer.temporalSource || layer.pinId));
            const added = visitor && index < visitor.addedCount;
            if (keepSource || (privateStartup && layer.catalogItem) || added || layer.calculatedFields?.length || layer.runArtifact || layer.drawingLayerId) {
                return [{index: index - skippedInDraft, publishedIndex: this.editPublishedMap ? index : undefined,
                    layer: structuredClone(layer), origin: added ? this.viewerOrigin : savedMapView.viewer.origin,
                    published: Boolean(visitor && !added)}];
            }
            if (this.editPublishedMap) {
                this.editorOmissions.push({index, label: unavailableLayerLabel(layer)});
                skippedInDraft++;
            }
            return [];
        });
        this.view.setUnavailableLayerCount(this.unavailableLayers.length);
        const details = [
            ...(this.unavailableLayers.length ? ["Missing layers are still saved. Review or remove them under Unavailable layers."] : []),
            ...preparations.map(({detail}) => detail).filter(detail => detail !== null),
        ];
        // A private startup can finish after the user chose a different background or retried successfully.
        if (details.length && basemapWarning && this.basemap.snapshot({preferred: true}) === savedMapView.basemap &&
            this.basemap.snapshot() !== savedMapView.basemap) {
            details.unshift(basemapWarning);
        }
        return {
            loaded: stagedLayers.length + preparations.filter(result => result.key).length,
            total: savedMapView.layers.length,
            details,
        };
    }

    /**
     * Apply the saved viewport and start loading its basemap through their owners.
     * @param {Object} savedMapView Validated saved-map document.
     * @return {Promise<string|null>} Warning if the saved basemap is unavailable.
     */
    async #restoreViewportAndBasemap(savedMapView) {
        this.viewport.restore(savedMapView.viewport);
        return savedMapView.basemap === undefined ? null : this.basemap.restore(savedMapView.basemap);
    }

    /** Release detached layers after cancellation or a failed synchronous batch commit.
     * @param {Array<{record:Object,layer:Object}>} stagedLayers Prepared layers that did not complete attachment.
     * @return {void}
     */
    #discardLayers(stagedLayers) {
        for (const staged of stagedLayers) {
            staged.record.adapter.discardStaged?.(staged.record);
            staged.layer?.remove?.();
        }
    }

    /** Restore one portable view through its source owner, staging Catalog and drawing views until commit.
     * Instance-local identifiers never reach a source owner on a different EOLab site.
     * @param {Object} savedLayer Validated portable layer definition.
     * @param {string} origin Original EOLab site for instance-local sources.
     * @param {()=>boolean} isCurrent Whether the restore still owns its result.
     * @param {{strictStyle?:boolean,onName?:(name:string)=>void,existingKey?:string|null}} [options] Recheck a retained view, require an exact style or report an authorized name.
     * @return {Promise<{key?:string|null,staged:Object|null,detail:string|null,refresh?:()=>void}>} Detached view, attached source-owned key or failure detail.
     */
    async #restoreLayer(savedLayer, origin, isCurrent, options = {}) {
        const spatial = savedLayer.filter?.rules?.some(rule => rule.operator === "intersects");
        const layer = spatial ? {...savedLayer, filter: waitingForPolygonLayer(savedLayer.filter)} : savedLayer;
        const result = await this.#openLayer(layer, origin, isCurrent, options);
        if (result.staged && savedLayer.workspaceBinding) result.staged.record.workspaceBinding = savedLayer.workspaceBinding;
        if (options.existingKey || (!savedLayer.filterViewId && !spatial && !savedLayer.fieldFormats)) return result;
        const record = result.staged?.record ?? (result.key ? this.mapLayers.getRecord(result.key) : null);
        if (record && savedLayer.filterViewId) record.filterViewId = savedLayer.filterViewId;
        if (record && spatial && savedLayer.filter.enabled) record.requestedSpatialFilter = savedLayer.filter;
        if (record && savedLayer.fieldFormats) record.fieldFormats = savedLayer.fieldFormats;
        return result;
    }

    /** Open one source's saved presentation through its ordinary catalog, upload or drawing owner.
     * @param {Object} layer Source and presentation ready to stage.
     * @param {string} origin Original EOLab site.
     * @param {()=>boolean} isCurrent Whether the caller still owns this restore.
     * @param {{strictStyle?:boolean,onName?:(name:string)=>void,existingKey?:string|null}} options Style requirements, optional name feedback and retained key.
     * @return {Promise<Object>} Staged or attached view, or the owner's error.
     */
    async #openLayer(layer, origin, isCurrent, options) {
        if (layer.catalogItem) return this.#prepareLayer(layer, options);
        let restore, label, sourceLabel;
        if (layer.drawingLayerId) {
            restore = this.stageDrawing;
            label = layer.customName ?? "Saved drawing";
            sourceLabel = "Saved drawings";
        } else if (layer.runArtifact) {
            restore = this.restoreArtifact;
            label = layer.customName ?? layer.resultName ?? "Private run result";
            sourceLabel = "Private run results";
        } else if (layer.pinId) {
            restore = this.restorePin;
            label = layer.customName ?? "Saved raster";
            sourceLabel = "Saved raster layers";
        } else if (layer.temporalSource) {
            restore = this.restoreTemporal;
            label = layer.customName ?? layer.temporalSource.variable;
        } else if (layer.uploadId) {
            restore = this.restoreUpload;
            label = layer.customName ?? "Private uploaded layer";
            sourceLabel = "Private uploaded layers";
        } else {
            restore = this.restoreAnnotation;
            label = `Shared layer ${layer.sharedAnnotation.id}`;
            sourceLabel = "Shared layers";
        }
        try {
            if (sourceLabel && origin !== this.viewerOrigin) {
                throw new Error(`${sourceLabel} can only be opened on their original EOLab site.`);
            }
            const restored = await restore(layer, isCurrent, layer.pinId ? options.onName : options.existingKey);
            if (restored?.refresh) return {key: restored.key, refresh: restored.refresh, staged: null, detail: null};
            return layer.drawingLayerId || layer.pinId
                ? {staged: restored, detail: null}
                : {key: restored, staged: null, detail: null};
        } catch (error) {
            return {staged: null, detail: `${label}: ${asError(error).message}`};
        }
    }

    /**
     * Resolve and style one detached Catalog source. Hidden published views can
     * wait for first display unless fields or predicates require validation.
     * Restore its exact appearance when the adapter distinguishes restoration from style paste.
     * Retain its explicit Catalog or Custom card presentation independently of its row key.
     *
     * @param {Object} layer Validated saved-layer document.
     * @param {{strictStyle?:boolean,onName?:(name:string)=>void,existingKey?:string|null}} [options] Report the title, require exact styling or verify continued access.
     * @return {Promise<{key?:string,staged:Object|null,detail:string|null}>} Retained key or detached layer and
     * ordered user-facing outcome, or a failure detail without a layer.
     */
    async #prepareLayer(layer, {strictStyle = false, onName, existingKey} = {}) {
        const identityLabel = layer.customName ?? `${layer.catalogItem.collection}/${layer.catalogItem.id}`;
        let staged = null;
        try {
            const catalogItem = await this.catalogItems.get(
                layer.catalogItem
            );
            if (catalogItem.properties?.title) onName?.(catalogItem.properties.title);
            const preparedItem = await this.catalogVisualization.prepare(
                catalogItem
            );
            if (existingKey) return {key: existingKey, staged: null, detail: null};
            const deferRendering = this.namedMapSlug !== null && !layer.visible &&
                !layer.calculatedFields?.length && !layer.filter?.rules?.length && !layer.filter?.featureIds;
            const restoreVisibleStyle = layer.visible && !layer.calculatedFields?.length && layer.style.kind === "vector";
            staged = await this.catalogVisualization.stage(
                preparedItem,
                { key: `local:view:${globalThis.crypto.randomUUID()}`, visible: layer.visible, opacity: layer.opacity,
                    ...(deferRendering ? {deferredStyle: layer.style} : {}),
                    ...(restoreVisibleStyle ? {savedStyle: layer.style} : {}),
                    isCustom: layer.isCustom ?? false,
                    ...(layer.customName ? { customName: layer.customName } : {}) }
            );
            const record = staged.record;
            if (typeof record.adapter.applySavedState !== "function") {
                throw new Error("Layer style restoration is unavailable.");
            }
            let styleWarning = null;
            if (layer.calculatedFields?.length) await record.adapter.restoreCalculatedFields(record, layer.calculatedFields);
            try {
                if (record.adapter.restoreSavedState) await record.adapter.restoreSavedState(record, layer.style);
                else await record.adapter.applySavedState(record, layer.style);
            } catch (error) {
                if (strictStyle || layer.calculatedFields?.length) throw error;
                styleWarning = asError(error).message;
            }
            // A failed filter must never restore an unexpectedly unfiltered layer.
            if (Object.hasOwn(layer, "filter")) {
                if (typeof record.adapter.applyFilterState !== "function") {
                    throw new Error("This layer does not support saved filters.");
                }
                await record.adapter.applyFilterState(record, layer.filter);
            }
            const detail = styleWarning === null
                ? null
                : `${record.entry.label}: saved style was not applied: ${styleWarning}.`;
            return { staged, detail };
        } catch (error) {
            if (staged) { staged.record.adapter.discardStaged?.(staged.record); staged.layer?.remove?.(); }
            return {
                staged: null,
                detail: `${identityLabel}: ${asError(error).message}`,
            };
        }
    }

    /**
     * Update controller and view busy state together.
     *
     * @param {boolean} busy Whether a bounded operation is active.
     * @return {void}
     */
    #setBusy(busy) {
        this.busy = busy;
        this.view.setBusy(busy, this.allowPublishing);
        if (!busy && this.rememberPending) {
            this.rememberPending = false;
            this.scheduleRemember();
        }
    }

    /**
     * Debounce one validated local snapshot.
     *
     * @return {void}
     */
    #queueRemember() {
        if ((!this.storage && !(this.visitorWorkspace && this.visitorStorage)) || this.destroyed || this.keepUnsupportedMap) return;
        this.rememberGeneration += 1;
        const generation = this.rememberGeneration;
        if (this.rememberTimer !== null) {
            this.clearTimer(this.rememberTimer);
        }
        this.rememberTimer = this.setTimer(() => {
            this.rememberTimer = null;
            this.#remember(generation);
        }, REMEMBER_DEBOUNCE_MILLISECONDS);
    }

    /** Save pending workspace changes before navigation and retire Undo when leaving.
     * @param {boolean} [leaving=false] True when the page will not be kept for back navigation.
     * @return {void}
     */
    flushWorkspace(leaving = false) {
        if (leaving) this.#finishReset();
        if (this.rememberTimer === null) return;
        this.clearTimer(this.rememberTimer);
        this.rememberTimer = null;
        this.#remember(this.rememberGeneration);
    }

    /**
     * Persist only a still-current validated view or the visitor's private additions.
     *
     * Storage failures are deliberately private and non-blocking.
     *
     * @param {number} generation Scheduled persistence generation.
     * @return {void}
     */
    #remember(generation) {
        try {
            const visitor = this.visitorWorkspace;
            const savedMapView = this.#snapshotCurrentView({visitor});
            if (
                this.destroyed ||
                this.busy ||
                generation !== this.rememberGeneration
            ) {
                return;
            }
            if (visitor) {
                // Opening, panning or styling a published row must not overwrite another tab's additions.
                const layers = JSON.stringify(savedMapView.layers);
                if (layers === visitor.lastLayers) return;
                if (savedMapView.layers.length) this.visitorStorage.write(serializeSavedMapView(savedMapView));
                else this.visitorStorage.clear();
                visitor.lastLayers = layers;
            } else {
                this.storage.write(serializeSavedMapView(savedMapView));
            }
        } catch {
            // Local persistence must never interrupt the active map.
        }
    }

    /** Invalidate scheduled or in-flight local snapshots. @return {void} */
    #cancelScheduledRemember() {
        this.rememberGeneration += 1;
        this.rememberPending = false;
        if (this.rememberTimer !== null) {
            this.clearTimer(this.rememberTimer);
            this.rememberTimer = null;
        }
    }
}

/** Compare portable settings independently of the database's JSON object key order.
 * @param {Object} layer One detached view with map-local identifiers removed.
 * @return {string} JSON with ordered object keys and the original array order.
 */
function layerSettingsJson(layer) {
    return JSON.stringify(layer, (_key, value) => {
        if (value === null || typeof value !== "object" || Array.isArray(value)) return value;
        return Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]));
    });
}

/**
 * Transform inputs concurrently while preserving order and limiting active promises.
 *
 * @template Input, Output
 * @param {Input[]} inputs Ordered input values.
 * @param {number} concurrency Positive maximum number of active workers.
 * @param {(input:Input,index:number)=>Promise<Output>} transform Async mapper.
 * @return {Promise<Output[]>} Results in the same order as inputs.
 * @throws {TypeError} If concurrency is not a positive integer.
 * @throws {Error} If any transformation fails.
 */
async function mapWithConcurrencyLimit(inputs, concurrency, transform) {
    if (!Number.isSafeInteger(concurrency) || concurrency < 1) {
        throw new TypeError("Restore concurrency must be a positive integer.");
    }
    const results = new Array(inputs.length);
    let nextIndex = 0;
    /** Transform the next unclaimed input until all inputs have been assigned.
     * @return {Promise<void>} Completion after this worker's transformations finish.
     * @throws {Error} If a transformation fails.
     */
    async function transformQueuedInputs() {
        while (nextIndex < inputs.length) {
            const index = nextIndex;
            nextIndex += 1;
            results[index] = await transform(inputs[index], index);
        }
    }
    const workerCount = Math.min(concurrency, inputs.length);
    await Promise.all(Array.from({ length: workerCount }, transformQueuedInputs));
    return results;
}

/**
 * Convert thrown values to ordinary Error instances for presentation.
 *
 * @param {unknown} candidate Thrown value.
 * @return {Error} Safe ordinary Error instance.
 */
function asError(candidate) {
    return candidate instanceof Error
        ? candidate
        : new Error("Saved map operation failed.");
}

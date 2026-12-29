/** Connect polygon drawing, editing and local storage to the map's layer list. */
import { ANNOTATION_FIELDS, annotationFilterRules, annotationSummaryTarget, describeDrawingVectorLayer } from "./summary-area.js";
import { exportAnnotationGeoJSON, parseAnnotationGeoJSON } from "./geojson.js";
import { AnnotationModel, MAX_ANNOTATION_NAME_LENGTH, matchingAnnotationPolygons, validateAnnotationStyle } from "./model.js";
import { AnnotationStorage } from "./storage.js";
import { AnnotationMapEditor } from "./map-editor.js";
import { AnnotationLayerControls, confirmDrawingRemoval } from "./layer-controls.js";
import { DrawingLibrary } from "./drawing-library.js";
import { createAnnotationLeafletLayer } from "./leaflet-layer.js";
import { PolygonLabelLayout } from "./polygon-label-layout.js";
import { createAnnotationDownloadFilename } from "./download-filename.js";
import { AnnotationDownloadDialog } from "./download-dialog.js";
import { exportDrawingCollection, serializeDrawingContent, readDrawingView } from "./source-document.js";

/**
 * Enclose all vertices of the supplied saved polygons for a map zoom.
 * @param {typeof import("leaflet")} leaflet Leaflet namespace.
 * @param {import("./model.js").AnnotationPolygon[]} polygons Committed polygons chosen by the caller.
 * @return {import("leaflet").LatLngBounds} Geographic bounds, empty when there are no polygons.
 */
function getSavedPolygonBounds(leaflet, polygons) {
    const bounds = leaflet.latLngBounds([]);
    for (const polygon of polygons) {
        for (const [longitude, latitude] of polygon.vertices) bounds.extend([latitude, longitude]);
    }
    return bounds;
}

/** Describe the layer label and the name that Map layers can restore.
 * @param {import("./model.js").AnnotationLayer} layer Personal drawing or retained view.
 * @return {{label:string,sourceName:string,customName:string|null}} Map layer names.
 */
function drawingLayerNames(layer) {
    const sourceName = layer.originalName ?? layer.drawingSource?.sourceName ?? layer.name;
    return {label: layer.name, sourceName, customName: layer.name === sourceName ? null : layer.name};
}

/** Own local and linked drawing views, isolated polygon drafts and serialized saves. */
export class AnnotationController {
    /**
     * Connect annotations to map presentation and explicit interaction-mode callbacks.
     * @param {Object} options Feature dependencies.
     * @param {Object} options.leaflet Leaflet namespace.
     * @param {Object} options.map Leaflet map.
     * @param {Object} options.mapLayers Neutral layer controller.
     * @param {import("./panel-view.js").AnnotationPanelView} options.panel Annotation editor presentation.
     * @param {(editing:boolean)=>void} options.onEditingChange Composition-owned mode change.
     * @param {()=>void} [options.onHoverInvalidated] Clear composed hover after polygon changes.
     * @param {(position:{lng:number,lat:number},hits:Array<{name:string,layerName:string,open:()=>void}>)=>void} [options.onInspectedPolygonsChange] Present current drawing hits and their existing details actions through composition.
     * @param {Document} [options.document=globalThis.document] Application document.
     * @param {AnnotationStorage} [options.storage] Device persistence provider.
     * @param {import("./source-api.js").DrawingSourceApi|null} [options.sourceApi=null] Optional reusable drawing-source persistence.
     * @param {(key:string)=>void} [options.onRevealLayer] Reveal a personal drawing in Map layers.
     * @param {(id:string)=>void} [options.onShare] Composition-owned sharing request.
     * @param {(id:string,color:string)=>void} [options.onColor] Save this contributor's shared polygon color through composition.
     * @param {(id:string)=>void} [options.onRenameContributor] Open contributor-name editing through composition.
     * @param {(id:string)=>void} [options.onRecover] Request a choice about resuming sharing after conflicting edits.
     * @param {(key:string)=>void} [options.onFilter] Open the composed field/condition editor.
     * @param {(id:string)=>boolean} [options.requestEditing] Permit editing or open the owning membership prompt.
     * @param {()=>void} [options.onCommittedChange] Notifies composition after successful device persistence.
     * @param {string|null} [options.mapSlug=null] Published-map URL name supplied by composition for download filenames.
     */
    constructor({ leaflet, map, mapLayers, panel, onEditingChange, onHoverInvalidated = () => {}, onInspectedPolygonsChange, document = globalThis.document, storage = new AnnotationStorage(), sourceApi = null, onRevealLayer = () => {}, onShare = () => {}, onColor = () => {}, onRenameContributor = () => {}, onRecover = () => {}, onCommittedChange = () => {}, onFilter = () => {}, requestEditing = () => true, mapSlug = null }) {
        this.leaflet = leaflet;
        this.map = map;
        this.mapLayers = mapLayers;
        this.document = document;
        this.storage = storage;
        this.sourceApi = sourceApi;
        this.savedDrawingContents = new Map();
        this.creatingDrawingSources = new Map();
        this.unavailableDrawingSources = new Set();
        /** @type {Map<string,string>} Save errors belonging to individual local drawing views. */
        this.drawingSaveErrors = new Map();
        /** @type {Error|null} Failed persistence of the shared device document. */
        this.deviceSaveError = null;
        this.onShare = onShare;
        this.onColor = onColor;
        this.onRenameContributor = onRenameContributor;
        this.onRecover = onRecover;
        this.onCommittedChange = onCommittedChange;
        this.onFilter = onFilter;
        this.requestEditing = requestEditing;
        this.mapSlug = mapSlug;
        this.downloadDialog = new AnnotationDownloadDialog(document);
        this.exportInProgress = false;
        this.onEditingChange = onEditingChange;
        this.model = new AnnotationModel();
        this.shared = new Map();
        this.controls = new Map();
        this.styleEditingEnabled = true;
        this.layers = new Map();
        this.inspectionPosition = null;
        this.inspectionMatches = [];
        this.inspectedPolygon = null;
        this.onHoverInvalidated = onHoverInvalidated;
        this.onInspectedPolygonsChange = onInspectedPolygonsChange;
        this.loaded = false;
        this.clearedFilterLayerIds = new Set();
        this.savedSharingLayers = [];
        /** @type {import("./model.js").AnnotationLayer[]} Personal drawings held outside the active library for Undo reset. */
        this.resetDrawings = [];
        this.restoringPersonalDrawings = false;
        this.orderRestored = false;
        this.dirty = false;
        this.saving = false;
        this.savePromise = null;
        this.restoredLayers = new WeakMap();
        this.pendingSave = false;
        this.panel = panel;
        this.status = document.querySelector("#annotation-save-status");
        this.storageStatus = document.querySelector("#annotation-storage-status");
        this.undoButton = document.querySelector("#undo-annotation-delete");
        this.retryButton = document.querySelector("#retry-annotation-save");
        this.drawButton = document.querySelector("#draw-private-polygon");
        this.fileStatus = document.querySelector("#annotation-file-status");
        this.sharedLayerIds = new Set();
        this.review = null;
        this.reviewChanged = false;
        this.redoPoints = [];
        /** @param {string} id Drawing to expose in Map layers. @return {void} */
        const reveal = id => onRevealLayer(`local:annotation:${id}`);
        /** @param {string} id Personal layer receiving new polygons. @return {void} */
        const draw = id => {
            reveal(id);
            this.beginPolygon(id);
        };
        this.library = new DrawingLibrary(document, {
            search: () => this.showDrawingLayers(),
            add: id => this.perform(() => this.addPersonalDrawing(this.model.layer(id))),
            reveal, draw,
            rename: (id, name) => this.perform(() => this.renameDrawing(id, name)),
            remove: id => this.mapLayers.removeWithUndo(`local:annotation:${id}`),
            download: id => void this.exportGeoJSONFile(id),
            delete: id => this.perform(() => this.requestDrawingDeletion(this.model.layer(id))),
        });
        this.drawButton.addEventListener("click", () => this.perform(() => {
            this.library.search.value = "";
            draw(this.createPrivateLayer().id);
        }));
        this.undoButton.addEventListener("click", () => this.perform(() => this.undoPolygonDeletion()));
        this.retryButton.addEventListener("click", () => this.retrySaving());
        this.beforeUnload = event => { if (this.hasUnsavedChanges()) { event.preventDefault(); event.returnValue = ""; } };
        globalThis.addEventListener?.("beforeunload", this.beforeUnload);
        this.labelLayout = new PolygonLabelLayout(map);
        this.editor = new AnnotationMapEditor({ leaflet, map, labelLayout: this.labelLayout,
            onAdd: point => this.perform(() => this.addDrawingPoint(point)),
            onRename: name => this.perform(() => this.renameDrawing((this.model.draft ?? this.review).layerId, name)),
            onHistory: redo => this.perform(() => this.changeLastPoint(redo)),
            onUndoClose: () => this.perform(() => this.undoClose()),
            onCommitText: () => this.perform(() => this.commitReviewText()),
            onInsert: (index, point) => this.perform(() => {
                this.redoPoints = [];
                this.model.addVertex(point, index);
                this.renderEditor();
                this.editor.vertexMarkers[index].getElement().focus({ preventScroll: true });
            }),
            onMove: (index, point) => this.perform(() => {
                this.redoPoints = [];
                this.model.draft.polygon.vertices[index] = point;
                this.renderEditor();
            }),
            onDelete: index => this.perform(() => {
                const draft = this.model.draft;
                this.redoPoints = [];
                draft.polygon.vertices.splice(index, 1);
                this.renderEditor();
            }),
            onSave: () => this.perform(() => this.finishPolygon()),
            onCancel: () => this.perform(() => {
                this.commitReviewText();
                this.review = null;
                this.model.cancelPolygon();
                this.updateEditor();
            }),
            onTextChange: (name, note) => this.perform(() => this.changePolygonText(name, note)),
        });
    }

    /**
     * Restore saved polygons without opening their editor or moving focus.
     * Load errors appear beside the disabled drawing controls and in the polygon editor.
     * Opening an unsupported document leaves its stored drawings intact.
     * Recovered filters are identified on their layers until the user applies a filter or reloads.
     * Drawing stays disabled until loading succeeds.
     * Linked sources refresh clean views; pending local edits retain their original revision.
     * @param {Object} [options] Startup presentation policy.
     * @param {boolean} [options.attachSavedLayers=true] Display private saved layers; false keeps them off the shared map.
     * @param {string[]} [options.sharedLayerIds=[]] Bookmarked shared layers whose inclusion comes from the remembered map, not polygon storage.
     * @return {Promise<void>} Completion with failed loads retained in the editor's status.
     */
    async load({ attachSavedLayers = true, sharedLayerIds = [] } = {}) {
        try {
            this.model.layers = await this.storage.load(id => this.clearedFilterLayerIds.add(id));
            if (this.sourceApi) await this.refreshDrawingSources();
            this.publishSavedDrawings(this.model);
            this.sharedLayerIds = new Set(sharedLayerIds);
            if (attachSavedLayers) for (const layer of [...this.model.layers].reverse()) {
                if (!layer.offMap && !this.sharedLayerIds.has(layer.id)) this.attachLayer(layer);
            }
            this.loaded = true;
            this.storageStatus.hidden = true;
            this.drawButton.disabled = false;
            this.dirty = this.model.layers.some(layer => layer.drawingSource?.pending);
            this.status.textContent = this.model.layers.map(layer => this.drawingSaveProblem(layer)).filter(Boolean).join(" ");
            this.retryButton.hidden = !this.status.textContent;
        } catch (error) {
            this.status.textContent = `Cannot open saved polygons: ${error.message}`;
            this.storageStatus.textContent = this.status.textContent;
            this.storageStatus.hidden = false;
        }
        this.showDrawingLayers();
    }

    /** Test whether removal should keep the drawing in the device library.
     * @param {import("./model.js").AnnotationLayer} layer Saved layer.
     * @return {boolean} False for a reusable source view or shared contribution.
     */
    isPersonalDrawing(layer) {
        return !layer.drawingSource && !this.sharedLayerIds.has(layer.id) && !this.shared.has(layer.id);
    }

    /** List drawings on this map that have no shareable source for publication.
     * @return {string[]} Names of device-only layers, including hidden ones.
     */
    deviceDrawingNames() {
        return this.model.layers
            .filter(layer => this.layers.has(layer.id) && this.isPersonalDrawing(layer))
            .map(layer => layer.name);
    }

    /** Refresh only the open device library. Visitor maps never offer this source. @return {void} */
    showDrawingLayers() {
        if (!this.library || this.library.list.closest("[hidden]")) return;
        const personal = this.model.layers.filter(layer => this.isPersonalDrawing(layer));
        this.library.render(personal, new Set(this.layers.keys()), this.loaded && !this.deviceSaveError ? "" :
            this.status.textContent || "Opening drawing layers…");
    }

    /** Reattach a retained drawing without duplicating its polygons or map row.
     * @param {import("./model.js").AnnotationLayer} layer Personal drawing.
     * @return {void}
     * @throws {Error} If the layer is no longer personal or its map view cannot be attached.
     */
    addPersonalDrawing(layer) {
        if (!this.isPersonalDrawing(layer)) throw new Error("Choose a drawing saved on this device.");
        if (this.layers.has(layer.id)) return;
        this.mapLayers.forgetUnavailableRemoval(snapshot => snapshot.local?.id === layer.id);
        this.attachLayer(layer);
        delete layer.offMap;
        void this.save();
    }

    /** Rename a personal drawing from the device list or map editor using the map’s name controls when attached.
     * @param {string} id Personal layer identifier.
     * @param {string} name Layer name from the limited text field.
     * @return {void}
     * @throws {Error} If the drawing no longer exists.
     */
    renameDrawing(id, name) {
        const layer = this.model.layer(id);
        const label = name.trim();
        if (!this.isPersonalDrawing(layer) || !label || layer.name === label) return;
        if (this.layers.has(id)) this.mapLayers.renameLayer(`local:annotation:${id}`, label === layer.originalName ? null : label);
        else this.applyDrawingName(layer, label);
    }

    /** Keep the saved label, polygon list and active drawing in sync with a rename or restore.
     * @param {import("./model.js").AnnotationLayer} layer Drawing on this device.
     * @param {string} label Display name from Map layers or the device list.
     * @return {void}
     */
    applyDrawingName(layer, label) {
        if (!layer.drawingSource) {
            layer.originalName ??= layer.name;
            if (label === layer.originalName) delete layer.originalName;
        }
        layer.name = label;
        if (this.layers.has(layer.id)) {
            this.panel.renameLayer(`local:annotation:${layer.id}`, label);
            this.controls.get(layer.id).refreshCommandLabels();
            if ((this.model.draft ?? this.review)?.layerId === layer.id) this.renderEditor();
            this.refreshInspection();
        }
        void this.save();
    }

    /** Confirm deleting a device drawing and discard any obsolete map undo card.
     * @param {import("./model.js").AnnotationLayer} layer Personal drawing.
     * @return {void}
     * @throws {Error} If an unfinished polygon must be addressed first.
     */
    requestDrawingDeletion(layer) {
        if (this.model.draft?.layerId === layer.id) throw new Error("Finish or cancel the polygon before deleting this layer.");
        if (!this.isPersonalDrawing(layer)) return;
        confirmDrawingRemoval(this.document, layer, () => void this.exportGeoJSONFile(layer.id), () => {
            if (!this.isPersonalDrawing(layer)) return;
            if (this.layers.has(layer.id)) this.mapLayers.removeKey(`local:annotation:${layer.id}`);
            this.mapLayers.forgetUnavailableRemoval(snapshot => snapshot.local?.id === layer.id);
            this.model.layers = this.model.layers.filter(candidate => candidate !== layer);
            void this.save();
            this.drawButton.focus();
        });
    }

    /**
     * Add a private layer and start its first polygon using the ordinary map editor.
     * Save the empty layer on this device and keep the unfinished polygon private
     * until the user closes it. Show errors in the existing editor.
     * @param {((key:string|null)=>void)|null} [onFinish=null] Receive the saved drawing key, or null on cancellation.
     * @return {void}
     */
    drawPrivatePolygon(onFinish = null) {
        let started = false;
        this.perform(() => {
            const layer = this.createPrivateLayer();
            this.panel.showLayer(`local:annotation:${layer.id}`);
            this.beginPolygon(layer.id);
            if (onFinish && this.model.draft?.layerId === layer.id) {
                this.filterDrawing = {id: layer.id, onFinish};
                started = true;
            }
        });
        if (onFinish && !started) onFinish(null);
    }

    /** Create and retain an empty device drawing layer. Tool-driven drawing may use the default name.
     * @return {import("./model.js").AnnotationLayer} Newly retained drawing layer.
     * @throws {Error} If drawings are loading, a polygon is being edited or the device limit is reached.
     */
    createPrivateLayer() {
        if (!this.loaded) throw new Error(this.status.textContent || "Wait for saved polygons to open before drawing.");
        if (this.model.draft) throw new Error("Finish or cancel the polygon before creating another layer.");
        const layer = this.model.createLayer();
        this.attachLayer(layer);
        void this.save();
        return layer;
    }

    /** Restore your server contribution as a local editable layer after joining.
     * Report a failed device-storage load before changing local polygons.
     * @param {string} name Shared layer name.
     * @param {Object} collection Server-validated GeoJSON belonging to this contributor.
     * @param {Object} [options] Existing contribution restoration options.
     * @param {string|null} [options.localId=null] Reuse this device layer when present.
     * @param {boolean} [options.replacePolygons=false] Replace a visitor's empty collection after authenticated joining.
     * @return {Promise<string>} Local layer ID after successful device persistence.
     * @throws {Error} If geometry, capacity or device persistence prevents restoration.
     */
    async restoreSharedContribution(name, collection, { localId = null, replacePolygons = false } = {}) {
        if (!this.loaded) throw new Error(this.status.textContent);
        const imported = parseAnnotationGeoJSON(JSON.stringify(collection));
        const existing = this.model.layers.find(layer => layer.id === localId);
        const layer = existing ?? this.model.importLayer({ ...imported, name });
        if (existing && replacePolygons) layer.polygons = imported.polygons;
        if (layer.originalName) layer.originalName = name;
        else layer.name = name;
        this.sharedLayerIds.add(layer.id);
        if (!this.layers.has(layer.id)) this.attachLayer(layer);
        else this.refreshLayer(layer.id);
        await this.save();
        if (this.deviceSaveError) throw this.deviceSaveError;
        return layer.id;
    }

    /** Save a personal copy and the reopened contribution in one device transaction.
     * Keep the attached layer's identity, style and filter. Only its own polygons
     * are editable, so the copy never includes the read-only display collections.
     * Queue ordinary saves until they can capture the committed drawings, or
     * the unchanged originals if the transaction fails.
     * @param {string} id Attached drawing to recover.
     * @param {Object} collection Latest authorized GeoJSON for this contributor.
     * @param {()=>boolean} isCurrent Whether the session and saved contribution still match.
     * @param {{id:string,matchesShared:boolean}} [recovery] Identity of this recovery and whether the saved polygons already match the shared version.
     * @return {Promise<void>} Completion after recovery, map refresh and any queued saves.
     * @throws {Error} If editing, a stale request, invalid polygons or storage prevents recovery.
     */
    async recoverSharedContribution(id, collection, isCurrent, recovery) {
        if (this.model.draft || this.review) throw new Error("Finish or cancel the current polygon before resuming sharing.");
        await this.saveForSharing();
        const layer = this.model.layer(id);
        /** @return {boolean} Whether the original contribution is still attached and safe to replace. */
        const current = () => isCurrent() && this.isLayerOnMap(id) && this.shared.get(id)?.canContribute &&
            !this.model.draft && !this.review && !this.pendingSave && this.model.layers.includes(layer);
        if (this.savePromise || !current()) throw new Error("The drawing changed. Check the layer and try again.");
        const imported = parseAnnotationGeoJSON(JSON.stringify(collection));
        const staged = new AnnotationModel(this.model.document().layers, this.model.newId);
        const shared = staged.layer(id);
        const hasCopy = recovery?.matchesShared && staged.layers.some(item =>
            item.recoveryId === recovery.id && this.isPersonalDrawing(item));
        const copy = hasCopy ? null : staged.createLayer();
        if (copy) {
            const names = new Set(this.model.layers.map(item => item.name));
            let number = 1;
            do {
                const prefix = number === 1 ? "Local edits" : `Local edits ${number}`;
                copy.name = `${prefix} — ${layer.name}`.slice(0, MAX_ANNOTATION_NAME_LENGTH).trimEnd();
                number++;
            } while (names.has(copy.name));
            Object.assign(copy, { offMap: true, recoveryId: recovery?.id, polygons: shared.polygons, filter: structuredClone(shared.filter),
                style: structuredClone(shared.style), opacity: shared.opacity });
            shared.polygons = imported.polygons.map(polygon => ({...polygon, id: this.model.newId()}));
        }
        const document = staged.document();
        const queuedSaves = Promise.withResolvers();
        this.savePromise = queuedSaves.promise;
        try {
            // Even an unchanged retry must not resume over a newer save in another tab.
            await this.storage.save(document, this.resetDrawings, current);
            this.publishSavedDrawings(document);
            if (!copy) return;
            this.model.layers.unshift(copy);
            layer.polygons = shared.polygons;
            if (this.model.deleted?.layerId === id) {
                this.model.deleted = null;
                this.undoButton.hidden = true;
            }
            if (this.layers.has(id)) this.refreshLayer(id);
            this.showDrawingLayers();
            this.onCommittedChange?.();
        } finally {
            // Only the recovery caller receives a transaction failure. Other callers
            // wait for their own changes to reach the ordinary device save loop.
            this.savePromise = null;
            queuedSaves.resolve(this.pendingSave ? this.save() : undefined);
            await queuedSaves.promise;
        }
    }

    /**
     * Finish device persistence before sharing or recovering a drawing.
     * Retry a failed device write. Pending linked uploads alone leave the
     * saved contribution unchanged and do not require another device save.
     * @return {Promise<void>} Completion once local layers are loaded and saved.
     * @throws {Error} If loading is incomplete or a local save fails.
     */
    async saveForSharing() {
        if (!this.loaded) throw new Error(this.status.textContent);
        this.commitReviewText();
        if (this.savePromise) await this.savePromise;
        else if (this.deviceSaveError) await this.save();
        if (this.deviceSaveError) throw this.deviceSaveError;
    }

    /** Apply a saved map's local appearance without changing polygons or shared colors.
     * @param {string} id Local annotation layer identifier.
     * @param {Object} savedLayer Validated portable visibility, opacity, appearance and optional polygon filter.
     * @return {string} Retained map-layer key.
     * @throws {TypeError} If the saved filter or appearance is invalid for this drawing.
     */
    restoreMapAppearance(id, savedLayer) {
        const layer = this.model.layers.find(layer => layer.id === id);
        if (savedLayer.filter) layer.filter = annotationFilterRules(savedLayer.filter);
        layer.style = validateAnnotationStyle({ ...layer.style, ...savedLayer.appearance });
        const key = `local:annotation:${id}`;
        this.mapLayers.setVisible(key, savedLayer.visible);
        this.mapLayers.setOpacity(key, savedLayer.opacity);
        this.refreshLayer(id);
        void this.save();
        return key;
    }

    /** Combine committed polygons and apply the shared colors without changing ownership.
     * @param {import("./model.js").AnnotationLayer} layer Local editable data.
     * @return {Object} Layer snapshot containing everyone's committed polygons.
     */
    displayLayer(layer) {
        const sharing = this.shared.get(layer.id);
        if (!sharing) return layer;
        const own = sharing.contributors.find(person => person.own);
        return { ...layer, polygons: [
            ...layer.polygons.map(polygon => ({ ...polygon, contributor: own?.name, contributorColor: own?.color ?? layer.style.color })),
            ...sharing.polygons.map(polygon => ({ ...polygon,
                contributorColor: sharing.contributors.find(person => person.id === polygon.contributorId)?.color ?? layer.style.color })),
        ] };
    }

    /** Refresh shared polygons and contributor details without replacing local edits.
     * @param {string} id Local editable layer identity.
     * @param {Object} data Session-owned contributor metadata, GeoJSON and save status.
     * @param {string} data.sessionId Public shared-layer UUID, independent of this browser's local layer ID.
     * @return {boolean} Whether the available summary geometry changed.
     * @throws {Error} If received polygon geometry is unsupported.
     */
    updateSharedLayer(id, data) {
        const layer = this.model.layers.find(candidate => candidate.id === id);
        if (!layer) return false;
        const previous = this.shared.get(id);
        const joining = !previous && !this.sharedLayerIds.has(id);
        const renamed = !!data.name && (data.name !== (layer.originalName ?? layer.name) || (joining && !!layer.originalName));
        if (renamed) {
            if (joining) delete layer.originalName;
            if (layer.originalName) layer.originalName = data.name;
            else layer.name = data.name;
        }
        const signature = JSON.stringify(data.collections);
        const changed = signature !== previous?.signature;
        const polygons = changed ? data.collections.flatMap(collection => {
            const imported = parseAnnotationGeoJSON(JSON.stringify(collection));
            return imported.polygons.map((polygon, index) => ({ ...polygon, id: collection.features[index].id,
                contributor: collection.features[index].properties.contributor,
                contributorId: collection.features[index].properties.contributorId }));
        }) : previous.polygons;
        this.shared.set(id, { ...data, signature, polygons });
        if (!previous) this.showDrawingLayers();
        if (this.review?.layerId === id) {
            this.sharedConfirmed = data.confirmed && !this.saving;
            this.updateReviewStatus();
        }
        const own = data.contributors.find(person => person.own);
        const previousOwn = previous?.contributors.find(person => person.own);
        const color = own?.color;
        if (color) layer.style.color = color;
        this.controls.get(id).setCollaboration(data, polygons);
        if (renamed) this.refreshLayer(id, false);
        const colorsChanged = JSON.stringify(data.contributors) !== JSON.stringify(previous?.contributors);
        if (changed || colorsChanged) { this.layers.get(id).refresh(); this.mapLayers.render(); }
        if ((own?.name !== previousOwn?.name || own?.color !== previousOwn?.color) && this.model.draft?.layerId === id) this.renderEditor();
        // Peer IDs currently describe positions within a contribution. A replacement
        // collection must not silently select the polygon that took a deleted one's place.
        if (changed && this.inspectedPolygon?.layerId === id
            && !layer.polygons.some(polygon => polygon.id === this.inspectedPolygon.polygonId)) this.clearInspection();
        if (changed || colorsChanged || renamed || data.canContribute !== previous?.canContribute) this.refreshInspection();
        return changed;
    }

    /**
     * Fit the map to one contributor's saved polygons in this shared layer.
     * Uses current local polygons for you and loaded shared polygons for others,
     * including polygons hidden by filters. Unfinished edits are excluded.
     * Missing contributors or empty/unavailable geometry leave the map unchanged.
     * @param {string} layerId Local shared-layer identifier.
     * @param {string} contributorId Contributor whose polygons should fit in view.
     * @return {void}
     */
    zoomToContributorPolygons(layerId, contributorId) {
        const layer = this.model.layers.find(candidate => candidate.id === layerId);
        const sharing = this.shared.get(layerId);
        const contributor = sharing?.contributors.find(person => person.id === contributorId);
        if (!layer || !contributor) return;
        const polygons = contributor.own ? layer.polygons
            : sharing.polygons.filter(polygon => polygon.contributorId === contributorId);
        const bounds = getSavedPolygonBounds(this.leaflet, polygons);
        if (bounds.isValid()) this.map.fitBounds(bounds, { padding: [40, 40], maxZoom: 12 });
    }

    /**
     * Offer a filename for a snapshot of committed polygons, then download on confirmation.
     * The default includes the published map (if any), layer identity and UTC time.
     * Cancelling leaves the layer and browser downloads unchanged.
     * @param {string} layerId Annotation layer to export, including filtered-out polygons.
     * @return {Promise<void>} Completes after cancellation, download, or a visible export error.
     */
    async exportGeoJSONFile(layerId) {
        if (this.exportInProgress) return;
        this.exportInProgress = true;
        let url;
        let link;
        this.fileStatus.classList.remove("is-error");
        try {
            const layer = this.model.layer(layerId);
            const collection = exportAnnotationGeoJSON(this.displayLayer(layer), true);
            const text = JSON.stringify(collection);
            const defaultFilename = createAnnotationDownloadFilename({ name: layer.name,
                layerId: this.shared.get(layerId)?.sessionId ?? layer.id, mapSlug: this.mapSlug });
            const filename = await this.downloadDialog.choose(defaultFilename, layer.name);
            if (filename === null) return;
            url = URL.createObjectURL(new Blob([text], { type: "application/geo+json" }));
            link = this.document.createElement("a");
            link.href = url;
            link.download = filename;
            this.document.body.append(link);
            link.click();
            this.fileStatus.textContent = `Downloading “${collection.name}”.`;
        } catch (error) {
            this.fileStatus.textContent = `Couldn’t download polygons as GeoJSON. ${error.message}`;
            this.fileStatus.classList.add("is-error");
            this.panel.show();
        } finally {
            this.exportInProgress = false;
            link?.remove();
            // Allow the browser to consume the download URL before releasing it.
            if (url) setTimeout(() => URL.revokeObjectURL(url), 1000);
        }
    }

    /**
     * Run an editing action, showing errors in the map editor or annotation panel without losing data.
     * @param {()=>void} action User-requested action.
     * @return {void}
     */
    perform(action) {
        try { action(); }
        catch (error) {
            if (this.model.draft || this.review) this.renderEditor(error.message);
            else {
                this.status.textContent = error.message;
                this.panel.show();
            }
        }
    }

    /**
     * Add a local or shared annotation layer and its retained controls to the map and editor.
     * @param {import("./model.js").AnnotationLayer} layer Validated annotation data.
     * @return {void}
     */
    attachLayer(layer) {
        const {source, adapter} = this.createLayerAttachment(layer);
        adapter.added();
        this.mapLayers.addLocal(source, adapter);
    }

    /** Construct detached annotation rendering and controls for immediate attachment or staged restoration.
     * @param {import("./model.js").AnnotationLayer} layer Validated annotation data.
     * @return {{source:Object,adapter:Object}} Local map source and adapter; added registers controls, discardStaged releases them.
     */
    createLayerAttachment(layer) {
        const key = `local:annotation:${layer.id}`;
        const controls = new AnnotationLayerControls(this.document, layer, {
            open: () => this.openControls(key, "info"),
            filter: () => this.onFilter(key),
            editGeometry: () => this.beginPolygon(layer.id),
            share: () => this.onShare(layer.id),
            color: color => this.onColor(layer.id, color),
            renameContributor: () => this.onRenameContributor(layer.id),
            recover: () => this.onRecover(layer.id),
            zoomToContributor: id => this.zoomToContributorPolygons(layer.id, id),
            exportGeoJSON: () => void this.exportGeoJSONFile(layer.id),
            edit: (id, field) => this.beginPolygon(layer.id, id, field),
            removePolygon: id => this.perform(() => this.deletePolygon(layer.id, id)),
            change: () => this.perform(() => {
                validateAnnotationStyle(layer.style);
                this.refreshLayer(layer.id);
                this.save();
            }),
            opacity: opacity => this.mapLayers.setOpacity(key, opacity),
        });
        controls.setStyleEditingEnabled(this.styleEditingEnabled);
        const displayLayer = Object.create(layer);
        Object.defineProperty(displayLayer, "polygons", { get: () => this.displayLayer(layer).polygons });
        const rendering = createAnnotationLeafletLayer(this.leaflet, this.map, displayLayer, this.labelLayout);
        const adapter = {
            added: () => {
                this.controls.set(layer.id, controls);
                this.layers.set(layer.id, rendering);
                this.panel.registerLayerControls(key, layer.name, controls.root);
            },
            discardStaged: () => {
                rendering.release();
                this.layers.delete(layer.id);
                this.controls.delete(layer.id);
                this.panel.removeLayer(key);
            },
            createState: () => layer,
            createLayer: () => rendering,
            snapshot: () => ({ datasetKind: "annotation", collaborativeDrawing: this.shared.has(layer.id),
                typeLabel: this.shared.has(layer.id) ? "Shared drawing" : "Drawing",
                canShowAsReference: true,
                legend: this.layerLegend(layer),
                requestRemoval: remove => this.isPersonalDrawing(layer) ? remove() : controls.requestRemoval(remove),
                canRemoveTogether: () => this.isPersonalDrawing(layer) || !controls.needsRemovalDecision(),
                canFilter: true, detailsControl: controls.viewPolygons, primaryControl: controls.cardActions,
                filterActive: layer.filter.enabled && !!layer.filter.rules.length,
                filterStatus: this.clearedFilterLayerIds.has(layer.id) ? "Saved filter cleared—all polygons included" : (layer.filter.enabled && layer.filter.rules.length)
                    ? `${matchingAnnotationPolygons(this.displayLayer(layer)).length} of ${this.displayLayer(layer).polygons.length} polygons match` : null }),
            zoom: () => {
                const bounds = rendering.getBounds();
                if (bounds.isValid()) this.map.fitBounds(bounds, { padding: [40, 40], maxZoom: 12 });
                else {
                    this.status.textContent = "Add a polygon, or clear the filter, before zooming to this layer.";
                    this.panel.show();
                }
            },
            info: () => this.openControls(key, "info"),
            /** Read the drawing's applied conditions for portable view settings. @return {Object} Current read-only filter. */
            exportFilterState: () => layer.filter,
            exportSavedState: () => ({ kind: "annotation", style: { ...layer.style } }),
            checkSavedStateCompatibility: (_record, saved) => {
                if (saved?.kind !== "annotation") return "Copy a polygon style first.";
                validateAnnotationStyle(saved.style);
                return null;
            },
            applySavedState: (_record, saved) => {
                if (saved?.kind !== "annotation") throw new Error("Copy a polygon style first.");
                const ownColor = layer.style.color;
                layer.style = validateAnnotationStyle(saved.style);
                if (this.shared.has(layer.id)) layer.style.color = ownColor;
                this.refreshLayer(layer.id);
                this.save();
            },
            nameChanged: (_record, label) => this.applyDrawingName(layer, label),
            visibilityChanged: (_record, visible) => {
                layer.visible = visible;
                this.refreshInspection();
                this.save();
            },
            opacityChanged: (_record, opacity) => { layer.opacity = opacity; controls.showOpacity(opacity); this.refreshInspection(); this.save(); },
            copyLayerForUndo: () => {
                if (this.model.draft?.layerId === layer.id) throw new Error("Finish or cancel the polygon before removing this layer.");
                const snapshot = structuredClone(layer);
                if (snapshot.drawingSource) snapshot.drawingSource.pending = this.drawingHasLocalChanges(layer);
                return snapshot;
            },
            removed: () => {
                this.clearInspection();
                if (this.model.draft?.layerId === layer.id) { this.model.cancelPolygon(); this.updateEditor(); }
                if (this.review?.layerId === layer.id) {
                    this.review = null;
                    this.reviewChanged = false;
                    this.updateEditor();
                }
                if (this.model.deleted?.layerId === layer.id) this.model.deleted = null;
                if (this.isPersonalDrawing(layer)) layer.offMap = true;
                else this.model.layers = this.model.layers.filter(candidate => candidate.id !== layer.id);
                rendering.release();
                this.layers.delete(layer.id);
                this.controls.delete(layer.id);
                this.savedDrawingContents.delete(layer.id);
                this.unavailableDrawingSources.delete(layer.id);
                this.drawingSaveErrors.delete(layer.id);
                this.panel.removeLayer(key);
                this.undoButton.hidden = !this.model.deleted;
                this.save();
            },
        };
        if (layer.drawingSource) controls.setDrawingSource(layer.drawingSource.canEdit);
        return {source: {key, ...drawingLayerNames(layer), workspaceBinding: layer.workspaceBinding,
            isCustom: true, visible: layer.visible, opacity: layer.opacity, legendIncluded: layer.legendIncluded}, adapter};
    }

    /** Describe the layer's polygon colors for the neutral Map layers legend.
     * @param {import("./model.js").AnnotationLayer} layer Local display settings.
     * @return {Object} Contributor entries for shared layers and imported color metadata, or one fixed local symbol.
     */
    layerLegend(layer) {
        const symbol = { shape: "polygon", fill: layer.style.color, fillOpacity: layer.style.fillOpacity,
            stroke: layer.style.outline, strokeOpacity: 1, strokeWidth: layer.style.weight };
        const sharing = this.shared.get(layer.id);
        if (sharing) return { kind: "categories", label: "Contributors", entries: sharing.contributors.map(person => ({
            label: `${person.name}${person.own ? " (you)" : ""}`, symbol: { ...symbol, fill: person.color ?? layer.style.color },
        })) };
        if (layer.polygons.some(polygon => polygon.contributorColor)) {
            const entries = new Map();
            for (const polygon of layer.polygons) {
                const label = polygon.contributor ?? "Imported polygons";
                const fill = polygon.contributorColor ?? layer.style.color;
                entries.set(JSON.stringify([label, fill]), { label, symbol: { ...symbol, fill } });
            }
            return { kind: "categories", label: "Contributors in file", entries: [...entries.values()] };
        }
        return { kind: "fixed", label: "Polygon", symbol };
    }

    /**
     * Restore a removed view and drawing position, refreshing clean linked sources first.
     * After a storage failure, retry saving the same restored object without overwriting edits or a separately re-added layer.
     * @param {import("../map-layers/controller.js").RemovedMapLayer} snapshot Neutral removal record containing committed annotation data.
     * @param {()=>boolean} isCurrent Whether the user still wants this Undo attempt.
     * @return {Promise<void>} Completion after all pending annotation writes settle.
     * @throws {Error} If Undo is obsolete, capacity/identity conflicts prevent restoration, or saving fails.
     */
    async restoreRemovedLayer(snapshot, isCurrent) {
        if (!isCurrent()) throw new Error("Layer restoration was superseded.");
        if (snapshot.local.drawingSource && this.savePromise) {
            await this.savePromise;
            if (!isCurrent()) throw new Error("Layer restoration was superseded.");
        }
        const existing = this.model.layers.find(layer => layer.id === snapshot.local.id);
        if (existing) {
            if (existing.offMap && this.isPersonalDrawing(existing)) {
                this.attachLayer(existing);
                delete existing.offMap;
                this.restoredLayers.set(snapshot, existing);
                this.mapLayers.reorder(snapshot.key, Math.min(snapshot.index, this.mapLayers.snapshots().length - 1));
            } else if (existing !== this.restoredLayers.get(snapshot)) throw new Error("This layer is already on the map.");
        } else {
            const contents = structuredClone(snapshot.local);
            let sourceRecord;
            if (contents.drawingSource && !contents.drawingSource.pending) {
                sourceRecord = await this.sourceApi.get(contents.drawingSource.id);
                if (!isCurrent()) throw new Error("Layer restoration was superseded.");
                const refreshed = readDrawingView(sourceRecord, contents.id);
                contents.polygons = refreshed.polygons;
                contents.drawingSource = refreshed.drawingSource;
                this.acceptDrawingSource(sourceRecord);
            }
            const layer = this.model.restoreRemovedLayer(contents);
            if (sourceRecord) this.savedDrawingContents.set(layer.id, serializeDrawingContent(sourceRecord.collection));
            try {
                this.attachLayer(layer);
            } catch (error) {
                this.model.layers = this.model.layers.filter(candidate => candidate !== layer);
                this.layers.get(layer.id)?.release();
                this.layers.delete(layer.id);
                this.controls.delete(layer.id);
                throw error;
            }
            this.restoredLayers.set(snapshot, layer);
            this.mapLayers.reorder(snapshot.key, Math.min(snapshot.index, this.mapLayers.snapshots().length - 1));
        }
        await this.save();
        this.requireSavedDrawing(this.model.layer(snapshot.local.id));
    }

    /**
     * Read committed polygons for raster summaries; unfinished editing drafts are excluded.
     * @return {Object[]} Layer identities, fields and polygon snapshots.
     */
    summaryTargets() {
        return this.model.layers.filter(layer => this.layers.has(layer.id)).map(layer => annotationSummaryTarget(
            `local:annotation:${layer.id}`, this.displayLayer(layer), this.shared.has(layer.id) ? null : layer.drawingSource));
    }

    /** Describe eligible map drawings and their filtered counts without copying coordinates.
     * @return {ReturnType<typeof describeDrawingVectorLayer>[]} Metadata for attached drawings, including hidden layers.
     */
    describeVectorLayers() {
        return this.model.layers.filter(layer => this.layers.has(layer.id)).map(layer => describeDrawingVectorLayer({
            key: `local:annotation:${layer.id}`, label: layer.name, filter: layer.filter, polygons: layer.polygons,
        }, this.shared.get(layer.id)?.polygons));
    }

    /** Export one attached drawing's committed features from every contributor.
     * @param {string} key Map-layer identity chosen for calculation.
     * @return {Object|null} Detached GeoJSON source, or null if the layer has been removed.
     */
    exportVectorLayer(key) {
        const layer = this.model.layers.find(value => `local:annotation:${value.id}` === key);
        return layer && this.layers.has(layer.id) ? exportAnnotationGeoJSON(this.displayLayer(layer)) : null;
    }

    /** Snapshot the selected features of an acknowledged drawing before saving a model retry.
     * @param {{drawingLayerId:string,revision:number,featureIds:string[]}} reference Applied spatial filter.
     * @return {Promise<{name:string,polygons:Object[]}>} Saved layer name and selected geometries in source order.
     * @throws {Error} If the source revision or selected features are unavailable.
     */
    async exportDrawingBoundary({drawingLayerId, revision, featureIds}) {
        const ids = new Set(featureIds);
        const layer = this.model.layers.find(({drawingSource}) => drawingSource?.id === drawingLayerId &&
            drawingSource.revision === revision && !drawingSource.pending);
        let name, features;
        if (layer) {
            name = layer.name;
            features = exportAnnotationGeoJSON({...layer, polygons: layer.polygons.filter(polygon => ids.has(polygon.id))}).features;
        } else {
            const record = await this.sourceApi.get(drawingLayerId);
            if (record.revision !== revision) throw new Error("The drawing changed. Reapply its filter before running the tool.");
            name = record.collection.name;
            features = record.collection.features.filter(feature => ids.has(feature.id));
        }
        if (features.length !== ids.size) throw new Error("Some selected polygons are unavailable. Reapply the drawing filter.");
        return {name, polygons: features.map(feature => feature.geometry)};
    }

    /** Describe the drawing's applied filter and the committed polygons it includes.
     * @param {string} key Map-layer identity.
     * @return {{key:string,label:string,fields:typeof ANNOTATION_FIELDS,filter:Object,status:string,
     * getFilteredExtent:()=>{matched:number,bbox:[number,number,number,number]|null},
     * apply:(candidate:Object)=>void,cancelPending:()=>void}|null} Filter controls and local extent lookup, or null for a different owner.
     */
    filterTarget(key) {
        const layer = this.model.layers.find(layer => `local:annotation:${layer.id}` === key);
        if (!layer) return null;
        const displayed = this.displayLayer(layer);
        const matches = matchingAnnotationPolygons(displayed);
        return { key, label: layer.name, fields: ANNOTATION_FIELDS, filter: annotationFilterRules(layer.filter),
            status: `${matches.length} of ${displayed.polygons.length} polygons match`,
            getFilteredExtent: () => {
                const bounds = getSavedPolygonBounds(this.leaflet, matches);
                return {matched: matches.length, bbox: bounds.isValid()
                    ? [bounds.getWest(), bounds.getSouth(), bounds.getEast(), bounds.getNorth()] : null};
            },
            apply: candidate => {
                layer.filter = annotationFilterRules(candidate);
                this.clearedFilterLayerIds.delete(layer.id);
                this.refreshLayer(layer.id);
                this.save();
            },
            cancelPending: () => {} };
    }

    /** Return the most recently saved contributions and the device revision they came from.
     * @return {{id:string,collection:Object,deviceRevision:number}[]} Saved GeoJSON snapshots with local synchronization metadata.
     */
    sharableLayers() {
        const linked = new Set(this.model.layers.filter(layer => layer.drawingSource).map(layer => layer.id));
        return this.savedSharingLayers.filter(layer => !linked.has(layer.id));
    }

    /** Check map inclusion independently of stored polygons or server membership.
     * @param {string} id Local annotation layer identifier.
     * @return {boolean} Whether the layer is currently attached, including hidden layers.
     */
    isLayerOnMap(id) { return this.layers.has(id); }

    /** Focus a local layer's drawing action in Map layers without entering editing mode.
     * Composition reveals Map layers before calling this method.
     * @param {string} id Local annotation layer identifier. @return {void}
     */
    revealDrawing(id) {
        this.controls.get(id)?.revealDrawing();
    }

    /**
     * Start a new outline or edit a saved polygon’s shape, name and notes together.
     * @param {string} layerId Annotation layer identifier.
     * @param {string|null} [polygonId=null] Existing polygon or new drawing.
     * @param {"name"|"note"|null} [field=null] Focus the requested text field; otherwise focus Name on entry.
     * @return {void}
     */
    beginPolygon(layerId, polygonId = null, field = null) {
        if (this.model.layer(layerId).drawingSource?.canEdit === false) {
            this.perform(() => { throw new Error("This drawing is read-only. Its owner can edit polygons."); });
            return;
        }
        if (this.requestEditing && !this.requestEditing(layerId)) return;
        this.perform(() => {
            if (polygonId && this.model.draft?.layerId === layerId && this.model.draft.polygon.id === polygonId) {
                this.editor.focusTextField(field ?? "name", false);
                return;
            }
            this.commitReviewText();
            this.model.beginPolygon(layerId, polygonId);
            this.review = null;
            this.redoPoints = [];
            this.mapLayers.setVisible(`local:annotation:${layerId}`, true);
            this.updateEditor();
            if (field) this.editor.focusTextField(field);
        });
    }

    /**
     * Delete one polygon, leave editing mode and show the panel with its single Undo action.
     * @param {string} layerId Owning layer.
     * @param {string} polygonId Polygon identifier.
     * @return {void}
     * @throws {Error} If the source is read-only or the polygon cannot be deleted.
     */
    deletePolygon(layerId, polygonId) {
        if (this.model.layer(layerId).drawingSource?.canEdit === false) throw new Error("This drawing is read-only. Its owner can edit polygons.");
        if (this.review?.layerId === layerId && this.review.polygon.id === polygonId) {
            this.review = null;
            this.reviewChanged = false;
        }
        this.model.deletePolygon(layerId, polygonId);
        this.updateEditor();
        this.panel.show();
        this.refreshLayer(layerId);
        this.save();
    }

    /** Restore the last deleted polygon only while this browser can edit its source.
     * @return {void}
     * @throws {Error} If the drawing is now read-only or an unfinished edit prevents Undo.
     */
    undoPolygonDeletion() {
        const layerId = this.model.deleted?.layerId;
        if (layerId && this.model.layer(layerId).drawingSource?.canEdit === false) throw new Error("This drawing is read-only. Its owner can edit polygons.");
        if (!this.model.undoDeletion()) return;
        this.refreshLayer(layerId);
        this.updateEditor();
        this.save();
    }

    /** Synchronize map editing presentation and notify composition of the mode. @return {void} */
    updateEditor() {
        if (this.filterDrawing && this.model.draft?.layerId !== this.filterDrawing.id) {
            const {onFinish} = this.filterDrawing;
            this.filterDrawing = null;
            onFinish(null);
        }
        this.clearInspection();
        this.onEditingChange(!!(this.model.draft || this.review));
        for (const [layerId, rendering] of this.layers) {
            rendering.setEditingPolygon(this.model.draft?.layerId === layerId ? this.model.draft.polygon.id : null);
        }
        this.renderEditor();
        this.undoButton.hidden = !this.model.deleted;
        this.undoButton.disabled = !!(this.model.draft || this.review);
    }

    /**
     * Show the draft with its contributor name, local label visibility and any validation message.
     * @param {string} [message=""] Error shown next to the editing controls.
     * @return {void}
     */
    renderEditor(message = "") {
        const draft = this.model.draft ?? this.review;
        const layer = draft ? this.model.layer(draft.layerId) : null;
        const sharing = this.shared.get(layer?.id);
        const contributor = sharing?.contributors?.find(person => person.own)?.name;
        const canPickPolygon = !!draft?.isNew && !draft.polygon.vertices.length && layer.visible && layer.opacity > 0
            && matchingAnnotationPolygons(layer).length > 0;
        this.editor.render(draft, message, layer?.style ?? null, layer?.name ?? "", contributor ?? null,
            {shared: !!sharing, linked: !!layer?.drawingSource, personal: !!layer && this.isPersonalDrawing(layer),
                canRedo: !!this.redoPoints.length, canPickPolygon});
    }

    /** Check permission again when the user commits or reopens a polygon.
     * @param {string} layerId Drawing receiving changes.
     * @return {void}
     * @throws {Error} If the user can no longer contribute.
     */
    requireDrawingAccess(layerId) {
        if (this.model.layer(layerId).drawingSource?.canEdit === false) throw new Error("This drawing is read-only. Your unfinished changes have not been saved.");
        if (this.shared.get(layerId)?.canContribute === false) throw new Error("Join this layer before saving your polygon.");
    }

    /** Save a valid outline once. Keep the map ready for another new polygon unless a tool requested only one.
     * @return {void}
     * @throws {Error} If the draft is invalid or the contributor can no longer edit it.
     */
    finishPolygon() {
        if (!this.model.draft) return;
        const {layerId, isNew} = this.model.draft;
        this.requireDrawingAccess(layerId);
        const polygon = this.model.savePolygon();
        const onFinish = this.filterDrawing?.id === layerId ? this.filterDrawing.onFinish : null;
        if (onFinish) this.filterDrawing = null;
        if (isNew && !onFinish) {
            this.review = {layerId, polygon: structuredClone(polygon), isNew: false, review: true};
            this.sharedConfirmed = false;
        }
        this.updateEditor();
        this.refreshLayer(layerId, true, isNew ? null : polygon.id);
        void this.save().then(() => onFinish?.(this.deviceSaveError ? null : `local:annotation:${layerId}`));
    }

    /** Pick a saved polygon when entering Edit geometry, or add a point to a new outline.
     * After closing a polygon the next click always starts another, including inside an existing polygon.
     * @param {number[]} point Longitude and latitude.
     * @return {void}
     * @throws {Error} If the layer is unavailable, read-only or at its limit.
     */
    addDrawingPoint(point) {
        if (this.review) {
            const {layerId} = this.review;
            this.requireDrawingAccess(layerId);
            this.commitReviewText();
            this.model.beginPolygon(layerId);
            this.review = null;
        } else if (this.model.draft?.isNew && !this.model.draft.polygon.vertices.length) {
            const {layerId} = this.model.draft;
            const layer = this.model.layer(layerId);
            if (layer.polygons.length) {
                this.requireDrawingAccess(layerId);
                const hits = this.layers.get(layerId).polygonsAt({lng: point[0], lat: point[1]});
                const saved = hits.find(hit => layer.polygons.some(polygon => polygon.id === hit.id));
                if (saved) {
                    this.model.cancelPolygon();
                    this.model.beginPolygon(layerId, saved.id);
                    this.redoPoints = [];
                    this.updateEditor();
                    return;
                }
            }
        }
        this.model.addVertex(point);
        this.redoPoints = [];
        this.renderEditor();
    }

    /** Undo or restore the last point placed on an open outline.
     * @param {boolean} redo Restore a point previously undone.
     * @return {void}
     */
    changeLastPoint(redo) {
        const draft = this.model.draft;
        if (!draft?.isNew) return;
        const points = draft.polygon.vertices;
        if (redo && this.redoPoints.length) points.push(this.redoPoints.pop());
        if (!redo && points.length) this.redoPoints.push(points.pop());
        this.renderEditor();
    }

    /** Keep typing local until a completed polygon's field loses focus or drawing resumes.
     * @param {string} name Polygon name.
     * @param {string} note Optional notes.
     * @return {void}
     * @throws {Error} If draft text exceeds its limit.
     */
    changePolygonText(name, note) {
        if (this.review) {
            Object.assign(this.review.polygon, {name, note});
            this.reviewChanged = true;
            this.editor.showSaveStatus("Editing…", "");
        } else {
            this.model.updateDraftText(name, note);
            this.editor.refreshDraftLabels();
        }
    }

    /** Commit pending name and note changes without changing the saved outline.
     * @return {void}
     * @throws {Error} If editing permission or the saved polygon was lost.
     */
    commitReviewText() {
        if (!this.reviewChanged || !this.review) return;
        this.requireDrawingAccess(this.review.layerId);
        const changed = this.model.saveReviewedText(this.review);
        this.reviewChanged = false;
        this.renderEditor();
        if (!changed) { this.updateReviewStatus(); return; }
        this.sharedConfirmed = false;
        this.refreshLayer(this.review.layerId);
        void this.save();
    }

    /** Withdraw the most recent close using the ordinary device and shared save paths.
     * @return {void}
     * @throws {Error} If the polygon is no longer editable.
     */
    undoClose() {
        if (!this.review) return;
        const {layerId} = this.review;
        this.requireDrawingAccess(layerId);
        this.model.reopenPolygon(this.review);
        this.review = null;
        this.reviewChanged = false;
        this.redoPoints = [];
        this.updateEditor();
        this.refreshLayer(layerId);
        void this.save();
    }

    /** Show a successful share only after the latest saved contribution was acknowledged.
     * @return {void}
     */
    updateReviewStatus() {
        const {layerId} = this.review;
        const sharing = this.shared.get(layerId);
        const problem = this.deviceSaveError?.message || this.drawingSaveProblem(this.model.layer(layerId));
        const status = problem ? "Not saved" : this.saving ? "Saving…" : !sharing ? "Saved" :
            sharing.error ? "On device only" : this.sharedConfirmed ? "Shared" : "Sharing…";
        this.editor.showSaveStatus(this.reviewChanged ? "Editing…" : status, problem || (sharing?.error ? sharing.status : ""));
    }

    /** Whether leaving would lose an unfinished polygon or failed/pending save. @return {boolean} */
    hasUnsavedChanges() {
        return !!(this.dirty || this.model.draft || this.reviewChanged);
    }

    /**
     * Refresh annotation shapes and controls; text edits keep existing stack rows in place.
     * @param {string} id Annotation layer identifier.
     * @param {boolean} [rebuild=true] Whether to rebuild name/note controls.
     * @param {string|null} [focusPolygon=null] Saved polygon to focus.
     * @return {void}
     */
    refreshLayer(id, rebuild = true, focusPolygon = null) {
        const layer = this.model.layer(id);
        const record = this.mapLayers.getRecord(`local:annotation:${id}`);
        const names = drawingLayerNames(layer);
        const labelChanged = record.entry.label !== names.label || record.entry.sourceName !== names.sourceName;
        if (labelChanged) {
            Object.assign(record.entry, names);
            this.controls.get(id).refreshCommandLabels();
        }
        this.panel.renameLayer(`local:annotation:${id}`, layer.name);
        this.layers.get(id).refresh();
        if (rebuild) this.controls.get(id).refresh(focusPolygon);
        // Polygon text changes do not alter stack controls unless a filter is active.
        if (rebuild || labelChanged || (layer.filter.enabled && layer.filter.rules.length)) this.mapLayers.render();
        this.refreshInspection();
    }

    /**
     * Find visible annotation polygons at a map location without intercepting map events.
     * @param {{lat:number,lng:number}} position Pointer location.
     * @return {{layerId:string,layerName:string,polygon:import("./model.js").AnnotationPolygon,canEdit:boolean}[]} Top-first hits with local edit permission.
     */
    polygonsAt(position) {
        if (this.model.draft || this.review) return [];
        return [...this.model.layers].sort((a, b) => a.position - b.position).flatMap(layer => {
            if (!layer.visible || layer.opacity === 0) return [];
            return (this.layers.get(layer.id)?.polygonsAt(position) ?? []).map(polygon => ({
                layerId: layer.id, layerName: layer.name, polygon,
                canEdit: layer.drawingSource?.canEdit !== false && this.shared.get(layer.id)?.canContribute !== false && layer.polygons.some(own => own.id === polygon.id),
            }));
        });
    }

    /**
     * Open annotation details for a map click; composition still handles raster and catalog-vector sampling.
     * @param {{lat:number,lng:number}} position Click location.
     * @param {{activate?:boolean}} [options] Whether to open and focus polygon controls for this pick.
     * @return {boolean} Whether a visible annotation polygon was selected.
     */
    inspectAt(position, {activate = true} = {}) {
        this.clearInspection();
        this.inspectionMatches = this.polygonsAt(position);
        if (!this.inspectionMatches.length) return false;
        this.inspectionPosition = {lng: position.lng, lat: position.lat};
        this.selectInspectionMatch(0, activate);
        this.publishInspectedPolygons();
        return true;
    }

    /**
     * Highlight an overlap choice and reveal its owner-supplied controls in the existing panel.
     * @param {number} index Index in the current click's polygon matches.
     * @param {boolean} [activate=true] Reveal the panel, or update only its retained result and map highlight.
     * @return {void}
     */
    selectInspectionMatch(index, activate = true) {
        const hit = this.inspectionMatches[index];
        if (!hit) return;
        for (const controls of this.controls.values()) controls.clearPolygonInspection();
        for (const [id, rendering] of this.layers) rendering.setInspectedPolygon(id === hit.layerId ? hit.polygon.id : null);
        this.inspectedPolygon = { layerId: hit.layerId, polygonId: hit.polygon.id };
        this.controls.get(hit.layerId).showPolygonInspection(hit, this.inspectionMatches, choice => this.selectInspectionMatch(choice), activate);
        if (!activate) return;
        this.panel.showLayer(`local:annotation:${hit.layerId}`);
        this.controls.get(hit.layerId).inspection.scrollIntoView({ block: "nearest" });
    }

    /** Offer the names of drawing hits and actions that reopen the same polygons while they remain available.
     * @return {void}
     */
    publishInspectedPolygons() {
        if (!this.inspectionPosition) return;
        this.onInspectedPolygonsChange?.(this.inspectionPosition, this.inspectionMatches.map(({layerId, layerName, polygon}) => ({
            name: polygon.name, layerName,
            open: () => {
                const index = this.inspectionMatches.findIndex(hit => hit.layerId === layerId && hit.polygon.id === polygon.id);
                if (index >= 0) this.selectInspectionMatch(index);
            },
        })));
    }

    /** Clear temporary hover, highlight and details without deleting any polygon. @return {void} */
    clearInspection() {
        this.onHoverInvalidated();
        for (const controls of this.controls.values()) controls.clearPolygonInspection();
        for (const rendering of this.layers.values()) rendering.setInspectedPolygon(null);
        this.inspectionMatches = [];
        this.inspectedPolygon = null;
        this.publishInspectedPolygons();
        this.inspectionPosition = null;
    }

    /**
     * Refresh clicked details after edits or collaboration updates; discard unavailable selections.
     * Never reopen the panel or move focus while background data changes.
     * @return {void}
     */
    refreshInspection() {
        this.onHoverInvalidated();
        if (!this.inspectedPolygon) return;
        this.inspectionMatches = this.inspectionMatches.flatMap(hit => {
            const layer = this.model.layers.find(item => item.id === hit.layerId);
            if (!layer?.visible || layer.opacity === 0 || !this.layers.has(layer.id)) return [];
            const polygon = matchingAnnotationPolygons(this.displayLayer(layer)).find(item => item.id === hit.polygon.id);
            return polygon ? [{ layerId: layer.id, layerName: layer.name, polygon,
                canEdit: layer.drawingSource?.canEdit !== false && this.shared.get(layer.id)?.canContribute !== false && layer.polygons.some(own => own.id === polygon.id) }] : [];
        });
        const hit = this.inspectionMatches.find(item => item.layerId === this.inspectedPolygon.layerId && item.polygon.id === this.inspectedPolygon.polygonId);
        if (!hit) { this.clearInspection(); return; }
        this.controls.get(hit.layerId).showPolygonInspection(hit, this.inspectionMatches, choice => this.selectInspectionMatch(choice));
        this.publishInspectedPolygons();
    }

    /**
     * Open an annotation's panel at its Filter or Info controls if it owns the key.
     * @param {string} key Retained map-layer key.
     * @param {"filter"|"info"} action Requested control.
     * @return {boolean} Whether annotations handled this intent.
     */
    openControls(key, action) {
        const record = this.mapLayers.getRecord(key);
        if (record?.entry.item !== null) return false;
        const controls = this.controls.get(record?.state?.id);
        if (!controls) return false;
        this.clearInspection();
        this.panel.showLayer(key);
        controls.open(action);
        return true;
    }

    /** Return the retained appearance form for a drawing, including its contributor permissions.
     * @param {string} key Retained map-layer identity.
     * @return {HTMLElement|null} Drawing-owned form, or null for other layer types.
     */
    appearanceFor(key) {
        return this.controls.get(this.mapLayers.getRecord(key)?.state?.id)?.appearance ?? null;
    }

    /** Apply the map's style choice to current and subsequently attached drawings.
     * @param {boolean} enabled Whether users may change drawing colors, outlines, labels and opacity.
     * @return {void}
     */
    setStyleEditingEnabled(enabled) {
        this.styleEditingEnabled = enabled;
        for (const controls of this.controls.values()) controls.setStyleEditingEnabled(enabled);
    }

    /**
     * Restore each annotation's saved position among all loaded layers without changing Catalog order.
     * Composition calls this after both independent startup loads settle. Missing Catalog layers
     * shorten the stack; annotation positions then stop at its end, retaining their relative order.
     * @param {Object} [options] Startup order policy.
     * @param {boolean} [options.useSavedPositions=true] Restore device positions; false retains the portable map's order.
     * @param {string[]} [options.mapOrderedLayerIds=[]] Layers already ordered by the saved map; only insert other private layers around them.
     * @return {void}
     */
    restoreLayerOrder({ useSavedPositions = true, mapOrderedLayerIds = [] } = {}) {
        if (!this.loaded || this.orderRestored) return;
        if (!useSavedPositions) {
            this.orderRestored = true;
            this.observeLayerOrder(this.mapLayers.snapshots());
            return;
        }
        const mapOrdered = new Set(mapOrderedLayerIds);
        const attached = this.model.layers.filter(layer => this.layers.has(layer.id) && !mapOrdered.has(layer.id));
        const annotationKeys = new Set(attached.map(layer => `local:annotation:${layer.id}`));
        const keys = this.mapLayers.snapshots().map(layer => layer.key).filter(key => !annotationKeys.has(key));
        let nextIndex = 0;
        for (const layer of [...attached].sort((a, b) => a.position - b.position)) {
            const index = Math.min(keys.length, Math.max(nextIndex, layer.position));
            keys.splice(index, 0, `local:annotation:${layer.id}`);
            nextIndex = index + 1;
        }
        this.mapLayers.restoreOrder(keys);
        this.orderRestored = true;
        this.observeLayerOrder(this.mapLayers.snapshots());
    }

    /**
     * Remember drawing positions in the full stack and legend choices for bound views.
     * Both come from map snapshots even when the workspace itself is not saved.
     * Ignore intermediate positions during Undo reset. At startup, only an explicit
     * reorder can replace the device's saved positions before all layers are loaded.
     * @param {Object[]} snapshots Complete top-first map-layer snapshots.
     * @param {boolean} [explicitReorder=false] Whether the user requested a reorder while loading.
     * @return {void}
     */
    observeLayerOrder(snapshots, explicitReorder = false) {
        if (!this.loaded || this.restoringPersonalDrawings || (!this.orderRestored && !explicitReorder)) return;
        const positions = new Map(snapshots.map((layer, index) => [layer.key, index]));
        const order = [...this.model.layers].sort((a, b) => (positions.get(`local:annotation:${a.id}`) ?? a.position) - (positions.get(`local:annotation:${b.id}`) ?? b.position));
        let changed = order.some((layer, index) => layer !== this.model.layers[index]);
        for (const layer of order) {
            const position = positions.get(`local:annotation:${layer.id}`);
            if (position === undefined) continue;
            if (position !== layer.position) { layer.position = position; changed = true; }
            if (layer.workspaceBinding && layer.legendIncluded !== snapshots[position].legendIncluded) {
                layer.legendIncluded = snapshots[position].legendIncluded;
                changed = true;
            }
        }
        if (changed) {
            this.model.layers = order;
            this.save();
        }
    }

    /** Describe attached local drawings without exposing drafts or shared contributions.
     * @return {Object[]} Reusable drawing identities, source references, counts and ordinary filters.
     */
    drawingLayers() {
        return this.model.layers.filter(layer => this.layers.has(layer.id) && !this.shared.has(layer.id)).map(layer => ({
            key: `local:annotation:${layer.id}`, localLayerId: layer.id, label: layer.name,
            drawingLayerId: layer.drawingSource?.id, polygonCount: layer.polygons.length,
            filter: annotationFilterRules(layer.filter),
        }));
    }

    /** Return page and location reads over the live, filtered polygons of one saved drawing.
     * @param {string} key Retained map layer identity.
     * @return {{version:string,read:(query:Object,signal:AbortSignal)=>Promise<Object>}|null} Page reader or null for other sources.
     */
    parcelSource(key) {
        const layer = this.model.layers.find(item => `local:annotation:${item.id}` === key);
        if (!layer?.drawingSource || !this.layers.has(layer.id)) return null;
        const version = JSON.stringify([layer.drawingSource.revision, layer.drawingSource.pending, layer.filter, layer.polygons.map(polygon => polygon.id)]);
        return {version, read: async ({offset = 0, limit = 25, locate}, signal) => {
            signal.throwIfAborted();
            const polygons = matchingAnnotationPolygons(this.displayLayer(layer));
            let matches;
            if (Array.isArray(locate)) {
                const hit = this.layers.get(layer.id).polygonsAt({lng: locate[0], lat: locate[1]})[0];
                matches = hit ? [hit] : [];
            } else if (locate) {
                matches = polygons.filter(polygon => polygon.id === locate.value && locate.type === "string");
            } else {
                matches = polygons.slice(offset, offset + limit);
            }
            const rows = matches.map(polygon => {
                const row = {id: {type: "string", value: polygon.id}, properties: {name: polygon.name}};
                if (locate) {
                    const bounds = this.leaflet.latLngBounds(polygon.vertices.map(([lng, lat]) => [lat, lng]));
                    row.focus = {position: Array.isArray(locate) ? locate : polygon.vertices[0],
                        bounds: [bounds.getWest(), bounds.getSouth(), bounds.getEast(), bounds.getNorth()]};
                }
                return row;
            });
            return {rows, offset: locate && matches.length ? polygons.findIndex(polygon => polygon.id === matches[0].id) : offset,
                nextOffset: !locate && offset + limit < polygons.length ? offset + limit : null};
        }};
    }

    /** Save the chosen drawing's committed polygons before another capability retains its source reference.
     * @param {string} key Attached local drawing key.
     * @return {Promise<string>} Reusable drawing-source UUID after pending changes are saved.
     * @throws {Error} If a draft, conflict, failed save or unavailable drawing prevents linking.
     */
    async ensureDrawingSource(key) {
        const layer = this.model.layers.find(candidate => `local:annotation:${candidate.id}` === key);
        if (!layer || !this.layers.has(layer.id) || this.shared.has(layer.id)) throw new Error("Choose an available local drawing.");
        if (!this.sourceApi) throw new Error("Saving reusable drawings is unavailable.");
        if (this.model.draft?.layerId === layer.id) throw new Error("Finish or cancel the polygon before using this drawing.");
        if (!layer.drawingSource) {
            let pending = this.creatingDrawingSources.get(layer.id);
            if (!pending) {
                pending = this.createDrawingSource(layer);
                this.creatingDrawingSources.set(layer.id, pending);
            }
            try { await pending; }
            finally { if (this.creatingDrawingSources.get(layer.id) === pending) this.creatingDrawingSources.delete(layer.id); }
        }
        await this.save();
        if (!this.model.layers.includes(layer) || !this.layers.has(layer.id)) throw new Error("This drawing was removed. Choose an available drawing before saving.");
        if (this.model.draft?.layerId === layer.id) throw new Error("Finish or cancel the polygon before using this drawing.");
        this.requireSavedDrawing(layer);
        return layer.drawingSource.id;
    }

    /** Create a durable source from a captured committed drawing while retaining later local edits.
     * @param {import("./model.js").AnnotationLayer} layer Original local drawing.
     * @return {Promise<void>} Completion after its reference is attached in memory.
     * @throws {Error} If creation or idempotent retry does not match the captured original contents.
     */
    async createDrawingSource(layer) {
        await this.saveForSharing();
        if (this.model.draft?.layerId === layer.id) throw new Error("Finish or cancel the polygon before using this drawing.");
        const collection = exportDrawingCollection(layer);
        const record = await this.sourceApi.create(layer.id, collection);
        const restored = readDrawingView(record, layer.id);
        if (serializeDrawingContent(record.collection) !== serializeDrawingContent(collection)) throw new Error("This drawing changed in another tab. Download your local polygons before removing this view and reopening the saved drawing.");
        layer.drawingSource = restored.drawingSource;
        this.savedDrawingContents.set(layer.id, serializeDrawingContent(record.collection));
        this.controls.get(layer.id)?.setDrawingSource(record.canEdit);
    }

    /** Export a linked drawing's current view settings without its polygon geometry.
     * @param {string} key Local drawing view key.
     * Unlinked device-only drawings stay outside portable map documents.
     * @return {Object|null} Portable source reference and appearance, or null for an unlinked or unrelated layer.
     */
    exportDrawingLayer(key) {
        const layer = this.model.layers.find(candidate => `local:annotation:${candidate.id}` === key);
        if (!layer?.drawingSource) return null;
        const record = this.mapLayers.getRecord(key);
        return {drawingLayerId: layer.drawingSource.id, isCustom: true, customName: layer.name,
            visible: layer.visible, opacity: layer.opacity, legendIncluded: record.entry.legendIncluded !== false,
            appearance: {...layer.style}, filter: annotationFilterRules(layer.filter)};
    }

    /**
     * Set aside the entire personal drawing library for one map reset. Only attached
     * views need a map position and presentation. Shared and linked drawings remain
     * with their source owners. The device keeps the originals until recovery ends.
     * @return {{restore:(isCurrent:()=>boolean)=>Promise<void>, discard:()=>void}|null}
     * Actions for Undo reset and the next layer addition, or null for an empty library.
     * @throws {Error} If pending polygon text cannot be committed or a view cannot be captured.
     */
    resetPersonalDrawings() {
        this.model.deleted = null;
        this.undoButton.hidden = true;
        const personal = this.model.layers.filter(layer => this.isPersonalDrawing(layer));
        if (!personal.length) return null;
        const ids = new Set(personal.map(layer => layer.id));
        const draft = ids.has(this.model.draft?.layerId) ? this.model.draft : null;
        if (draft || ids.has(this.review?.layerId)) {
            this.commitReviewText();
            this.review = null;
            this.model.cancelPolygon();
            this.redoPoints = [];
            this.updateEditor();
        }
        const views = personal.filter(layer => this.layers.has(layer.id))
            .map(layer => this.mapLayers.captureLayerSnapshot(`local:annotation:${layer.id}`))
            .sort((left, right) => left.index - right.index);
        this.resetDrawings = personal;
        this.model.layers = this.model.layers.filter(layer => !ids.has(layer.id));
        for (const view of views) this.mapLayers.removeKey(view.key, {focusNextLayer: false});
        this.showDrawingLayers();
        void this.save();
        return {
            /** Restore library membership first, then reopen only the views that were on the map.
             * @param {()=>boolean} isCurrent Whether the map still owns this restore.
             * @return {Promise<void>} Completion after drawing attachments and device saving.
             * @throws {Error} If the previous views cannot be attached or saved.
             */
            restore: async isCurrent => {
                this.resetDrawings = [];
                this.model.layers.push(...personal);
                this.restoringPersonalDrawings = true;
                try {
                    await Promise.all(views.map(view => this.mapLayers.restoreLayerSnapshot(view, isCurrent)));
                } finally {
                    this.restoringPersonalDrawings = false;
                }
                if (!isCurrent()) return;
                this.observeLayerOrder(this.mapLayers.snapshots());
                if (draft) {
                    this.model.draft = draft;
                    this.updateEditor();
                }
                await this.save();
            },
            /** Release only the old drawings, keeping any newly added layer. @return {void} */
            discard: () => {
                this.resetDrawings = [];
                void this.save();
            },
        };
    }

    /** Remove clean cached drawing views before a complete map restores its saved views.
     * Portable maps own linked view settings; device storage still protects pending edits and drafts.
     * Unlinked drawings and shared-session contributions keep their existing device lifecycle.
     * @param {()=>boolean} isCurrent Whether the requesting full-map restoration is still active.
     * @return {Promise<void>} Completion after obsolete clean views are removed from map and device storage.
     */
    async prepareDrawingMapRestore(isCurrent) {
        if (this.savePromise) await this.savePromise;
        if (!isCurrent()) return;
        const replaced = this.model.layers.filter(layer => layer.drawingSource && !this.drawingHasLocalChanges(layer));
        if (!replaced.length) return;
        for (const layer of replaced) {
            const key = `local:annotation:${layer.id}`;
            if (this.layers.has(layer.id)) this.mapLayers.removeKey(key);
            else {
                this.model.layers = this.model.layers.filter(candidate => candidate !== layer);
                this.savedDrawingContents.delete(layer.id);
                this.unavailableDrawingSources.delete(layer.id);
                this.drawingSaveErrors.delete(layer.id);
            }
        }
        await this.save();
    }

    /** Prepare a detached view of the latest linked drawing, preserving original polygon IDs.
     * @param {Object} definition Portable drawing reference and local appearance/filter.
     * @param {()=>boolean} isCurrent Whether the requesting workflow still wants this view.
     * @param {string|null} [existingKey] Existing matching view to refresh at commit without adding a copy.
     * @return {Promise<{key:string,record:Object,layer:Object}|{key:string,refresh:()=>void}|null>} Staged layer, retained view refresh or null after cancellation.
     * @throws {Error} If reading, validation or local edits prevent restoration; commit rechecks edits and revisions.
     */
    async stageDrawingLayer(definition, isCurrent, existingKey = null) {
        if (!this.loaded) throw new Error("Wait for your saved drawings to open.");
        if (this.savePromise) await this.savePromise;
        const peers = this.model.layers.filter(layer => layer.drawingSource?.id === definition.drawingLayerId);
        if (peers.some(layer => this.drawingHasLocalChanges(layer))) throw new Error("This drawing has local changes. Finish or cancel the polygon. If your changes conflict, download a copy before you remove and reopen the drawing.");
        const record = await this.sourceApi.get(definition.drawingLayerId);
        if (!isCurrent()) return null;
        if (this.model.layers.some(layer => layer.drawingSource?.id === record.id && this.drawingHasLocalChanges(layer))) throw new Error("This drawing has local changes. Finish or cancel the polygon. If your changes conflict, download a copy before you remove and reopen the drawing.");
        const layer = readDrawingView(record, this.model.newId(), {
            name: definition.customName, visible: definition.visible, opacity: definition.opacity, style: definition.appearance,
        });
        layer.filter = annotationFilterRules(definition.filter ?? layer.filter);
        if (definition.workspaceBinding) {
            layer.workspaceBinding = definition.workspaceBinding;
            layer.legendIncluded = definition.legendIncluded !== false;
        }
        /** Apply the authorized revision only after every view is ready. @return {void}
         * @throws {Error} If an edit, a newer revision or storage limits prevent the update.
         */
        const commitSource = () => {
            if (this.model.layers.some(peer => peer.drawingSource?.id === record.id && this.drawingHasLocalChanges(peer))) {
                throw new Error("This drawing has local changes. Finish or cancel the polygon before reopening this drawing.");
            }
            if (existingKey) this.model.checkDrawingStorage(layer, true, false);
            else this.model.checkLayerAddition(layer, true);
            this.acceptDrawingSource(record);
        };
        if (existingKey) {
            return {key: existingKey, refresh: () => { commitSource(); void this.save(); }};
        }
        this.model.checkLayerAddition(layer, true);
        const {source, adapter} = this.createLayerAttachment(layer);
        const register = adapter.added, discard = adapter.discardStaged;
        adapter.added = () => {
            commitSource();
            this.model.layers.unshift(layer);
            this.savedDrawingContents.set(layer.id, serializeDrawingContent(record.collection));
            register();
            void this.save();
        };
        adapter.discardStaged = () => {
            discard();
            if (this.model.layers.includes(layer)) {
                this.model.layers = this.model.layers.filter(candidate => candidate !== layer);
                this.savedDrawingContents.delete(layer.id);
                void this.save();
            }
        };
        return this.mapLayers.stageLocal(source, adapter);
    }

    /** Refresh clean cached views while preserving pending local edits and unfinished drafts.
     * @return {Promise<void>} Completion with unavailable sources retained as read-only cached views.
     */
    async refreshDrawingSources() {
        const sources = new Set(this.model.layers.flatMap(layer => layer.drawingSource ? [layer.drawingSource.id] : []));
        for (const id of sources) {
            try {
                const record = await this.sourceApi.get(id);
                this.acceptDrawingSource(record);
                for (const layer of this.model.layers.filter(candidate => candidate.drawingSource?.id === id)) {
                    layer.drawingSource.canEdit = record.canEdit;
                    this.unavailableDrawingSources.delete(layer.id);
                    this.controls.get(layer.id)?.setDrawingSource(record.canEdit);
                }
            } catch {
                for (const layer of this.model.layers.filter(candidate => candidate.drawingSource?.id === id)) {
                    layer.drawingSource.canEdit = false;
                    this.unavailableDrawingSources.add(layer.id);
                    this.controls.get(layer.id)?.setDrawingSource(false);
                }
            }
        }
    }

    /** Apply an acknowledged source to its clean views without replacing newer revisions or pending edits.
     * @param {Object} record Server-validated source response.
     * @param {string|null} [savedViewId=null] View whose submitted contents were just acknowledged.
     * @return {void}
     * @throws {Error} If a delayed response is older than an already acknowledged source revision.
     */
    acceptDrawingSource(record, savedViewId = null) {
        const peers = this.model.layers.filter(layer => layer.drawingSource?.id === record.id);
        if (peers.some(layer => layer.drawingSource.revision > record.revision)) {
            throw new Error("This drawing changed while it was opening. Reopen the map or tool, or retry saving, to read its latest polygons.");
        }
        const contents = serializeDrawingContent(record.collection);
        for (const layer of peers) {
            const saved = layer.id === savedViewId;
            if (!saved && this.drawingHasLocalChanges(layer)) continue;
            const restored = readDrawingView(record, layer.id);
            if (!saved) layer.polygons = restored.polygons;
            layer.drawingSource = restored.drawingSource;
            if (saved) layer.drawingSource.pending = serializeDrawingContent(exportDrawingCollection(layer)) !== contents;
            this.savedDrawingContents.set(layer.id, contents);
            this.unavailableDrawingSources.delete(layer.id);
            this.drawingSaveErrors.delete(layer.id);
            if (this.layers.has(layer.id)) this.refreshLayer(layer.id);
            this.controls.get(layer.id)?.setDrawingSource(record.canEdit);
        }
    }

    /** Check whether refreshing a linked view would discard committed edits or a draft.
     * @param {import("./model.js").AnnotationLayer} layer Linked local view.
     * @return {boolean} Whether local data differs from the last acknowledged source.
     */
    drawingHasLocalChanges(layer) {
        const acknowledged = this.savedDrawingContents.get(layer.id);
        return layer.drawingSource.pending || this.model.draft?.layerId === layer.id
            || (acknowledged !== undefined && serializeDrawingContent(exportDrawingCollection(layer)) !== acknowledged);
    }

    /** Retry source refresh failures and the existing serialized local/source save loop.
     * @return {Promise<void>} Completion with success or actionable retained error feedback.
     */
    async retrySaving() {
        if (this.sourceApi && this.unavailableDrawingSources.size) await this.refreshDrawingSources();
        await this.save();
    }

    /** Mark committed changes before persisting their local copy or sending them to the source.
     * @return {void}
     */
    markDrawingChangesPending() {
        for (const layer of this.model.layers) {
            if (layer.drawingSource?.canEdit) layer.drawingSource.pending = layer.drawingSource.pending
                || serializeDrawingContent(exportDrawingCollection(layer)) !== this.savedDrawingContents.get(layer.id);
        }
    }

    /** Describe a drawing's retained save or refresh problem without referring to other sources.
     * @param {import("./model.js").AnnotationLayer} layer Local drawing view.
     * @return {string} Named problem and next action, or an empty string when this view is saved and available.
     */
    drawingSaveProblem(layer) {
        const error = this.drawingSaveErrors.get(layer.id);
        if (error) return `“${layer.name}”: ${error}`;
        if (this.unavailableDrawingSources.has(layer.id)) return `“${layer.name}” could not be refreshed. Showing the last saved polygons. Reconnect to edit them.`;
        if (layer.drawingSource?.pending) return `“${layer.name}”: changes are saved only on this device. Retry saving, or download your local polygons to keep a separate copy.`;
        return "";
    }

    /** Require device persistence and saved, available views of this drawing's source.
     * Other sources' pending edits and refresh failures do not affect this drawing.
     * @param {import("./model.js").AnnotationLayer} layer Drawing being used or restored.
     * @return {void}
     * @throws {Error} If device persistence failed or a view of this same source has unsaved or unavailable content.
     */
    requireSavedDrawing(layer) {
        if (this.deviceSaveError) throw this.deviceSaveError;
        if (!layer.drawingSource) return;
        for (const peer of this.model.layers.filter(candidate => candidate.drawingSource?.id === layer.drawingSource.id)) {
            if (peer.drawingSource.pending || this.unavailableDrawingSources.has(peer.id)) throw new Error(this.drawingSaveProblem(peer));
        }
    }

    /**
     * Save the active drawing document and any private reset copy together on this device.
     * Coalesce changes into the latest committed document before updating linked sources.
     * Failed source saves retain local edits and named feedback without blocking unrelated sources.
     * @return {Promise<void>} Completion after pending writes settle.
     */
    async save() {
        if (!this.loaded) return;
        this.dirty = true;
        this.pendingSave = true;
        if (this.review) this.editor.showSaveStatus("Saving…", "");
        if (this.savePromise) return this.savePromise;
        this.savePromise = this.writePendingSaves();
        try { await this.savePromise; }
        finally { this.savePromise = null; }
    }

    /** Publish the saved polygons and their device revision together after each load or commit.
     * @param {{layers:import("./model.js").AnnotationLayer[]}} document Committed drawings without editing drafts.
     * @return {void}
     */
    publishSavedDrawings(document) {
        this.deviceSaveError = null;
        this.savedSharingLayers = document.layers.map(layer => ({
            id: layer.id, collection: exportAnnotationGeoJSON(layer), deviceRevision: this.storage.revision,
        }));
    }

    /**
     * Save locally before updating linked sources, continuing past individual source failures.
     * Failed sources are attempted once per drain; later edits still reach device storage.
     * Device-write failures stop remote writes and remain a shared persistence failure.
     * @return {Promise<void>} Completion after writes settle with retained feedback for any failures.
     */
    async writePendingSaves() {
        this.saving = true;
        const previousProblems = new Set(this.model.layers.map(layer => this.drawingSaveProblem(layer)).filter(Boolean));
        this.status.textContent = "Saving on this device…";
        this.retryButton.hidden = true;
        const failedSources = new Set();
        try {
            while (this.pendingSave) {
                this.pendingSave = false;
                if (this.sourceApi) this.markDrawingChangesPending();
                const document = this.model.document();
                await this.storage.save(document, this.resetDrawings);
                this.publishSavedDrawings(document);
                if (this.sourceApi) {
                    for (const layer of document.layers.filter(candidate => candidate.drawingSource?.pending && candidate.drawingSource.canEdit)) {
                        if (failedSources.has(layer.drawingSource.id) || !this.model.layers.some(candidate => candidate.id === layer.id)) continue;
                        const collection = exportDrawingCollection(layer);
                        try {
                            const record = await this.sourceApi.update(layer.drawingSource.id, layer.drawingSource.revision, collection);
                            this.acceptDrawingSource(record, layer.id);
                            this.pendingSave = true;
                        }
                        catch (error) {
                            failedSources.add(layer.drawingSource.id);
                            if (this.model.layers.some(candidate => candidate.id === layer.id)) this.drawingSaveErrors.set(layer.id, error.status === 409
                                ? "this drawing changed in another tab. Download your local polygons before removing this view and reopening the saved drawing."
                                : `Could not save changes to the saved drawing: ${error.message} Your polygons are on this device. Choose Retry saving.`);
                        }
                    }
                }
            }
            this.dirty = this.model.layers.some(layer => layer.drawingSource?.pending);
            const problems = this.model.layers.map(layer => this.drawingSaveProblem(layer)).filter(Boolean);
            this.status.textContent = problems.join(" ");
            this.retryButton.hidden = !this.status.textContent;
            if (problems.some(problem => !previousProblems.has(problem))) this.panel.show();
        } catch (error) {
            this.deviceSaveError = error;
            this.status.textContent = `Not saved: ${error.message} Keep this tab open.`;
            this.retryButton.hidden = false;
            this.panel.show();
        } finally { this.saving = false; }
        this.showDrawingLayers();
        if (this.review) this.updateReviewStatus();
        if (!this.deviceSaveError) this.onCommittedChange?.();
    }
}

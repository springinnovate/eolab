/** Manage map-layer creation, visibility, order, styles, removal and Undo. */

import { getCatalogItemKey } from "../catalog-item-identity.js";
import { LeafletLayerSet } from "./leaflet-layer-set.js";
import { MapLayerStack, getLayerNamesWithSuffix } from "./layer-stack.js";
import { MapLayerStackView } from "./layer-stack-view.js";

const REMOVAL_UNDO_MILLISECONDS = 4000;

/** @typedef {Object} LayerAddition Options that apply only when this request creates a new view.
 * @property {AbortSignal} signal Cancel before attaching a late publication.
 * @property {number} [opacity] Starting opacity in (0, 1] for an overlay.
 * @property {(entry:import("./layer-stack.js").MapLayerStackEntry)=>void} onAdded Identify the exact new view for Undo.
 */

/**
 * Trim a map-specific name, using null to restore its source name.
 * @param {unknown} value User-entered or saved display name; null resets it.
 * @return {string|null} Trimmed name, or null for the source name.
 * @throws {TypeError} If the name is blank, not text, or longer than 160 characters.
 */
function normalizeCustomLayerName(value) {
    if (value === null) return null;
    if (typeof value !== "string" || !value.trim() || [...value.trim()].length > 160) {
        throw new TypeError("Layer name must contain 1 to 160 characters.");
    }
    return value.trim();
}

/**
 * @typedef {Object} MapLayerAdapter
 * @property {(item:Object)=>string} label Return a readable layer label.
 * @property {(item:Object)=>Promise<Object>} publish Publish one Catalog Item.
 * The result may supply initialOpacity from zero to one for a new view only.
 * @property {(item:Object,appearance:Object)=>Promise<Object>} [publishForRestore] Prepare a visible layer whose saved appearance will be restored before attachment.
 * @property {(record:Object)=>Promise<Object>} [publishSaved] Publish a deferred view with its saved appearance.
 * @property {(item:Object,appearance:Object)=>boolean} [canDeferStyle] Whether the saved view supports deferred publication.
 * @property {(context:Object)=>Object} createState Create adapter-owned state.
 * @property {(record:Object,onTileError:()=>void)=>Object} createLayer Create a
 * Leaflet-compatible layer for one publication.
 * @property {(record:Object)=>Object} renderDescriptor Return an authorized
 * feature-owned composite-rendering descriptor.
 * @property {(record:Object)=>boolean} [renderingAvailable] Whether current source values have an authorized matching display; false suppresses stale tiles without changing visibility or analysis.
 * @property {(record:Object)=>Object} snapshot Return presentation-ready
 * datasetKind ("raster", "vector" or "annotation"), legend, optional role badge, and other
 * feature-owned snapshot fields.
 * @property {(record:Object)=>Object} [exportFilterState] Export portable filtering
 * independently of copyable appearance.
 * @property {(record:Object,state:Object)=>Promise<Object>} [applyFilterState]
 * Restore owner-validated filtering before a staged layer joins the map.
 * @property {(record:Object)=>Object} [exportSavedState] Return validated,
 * portable owner-specific style state.
 * @property {(record:Object,savedState:Object)=>Promise<void>|void}
 * [applySavedState] Validate and apply portable owner-specific style state.
 * @property {(record:Object,savedState:Object)=>string|null}
 * [checkSavedStateCompatibility] Return null when a copied portable style can
 * be applied to the record, otherwise a user-facing incompatibility reason.
 * @property {(record:Object)=>void} [prepare] Prepare an existing record before
 * activation.
 * @property {(record:Object,next:Object)=>void} [deactivate] Release this
 * adapter's active session before a different owner becomes active.
 * @property {(record:Object)=>void} [activate] Load adapter-owned active state.
 * @property {(record:Object,removal:Object)=>Object|undefined} [beforeRemove]
 * Prepare adapter state before removal and optionally disable fallback
 * activation.
 * @property {(record:Object,removal:Object)=>void} [removed] Observe completed
 * removal.
 * @property {(record:Object,boolean)=>void} [visibilityChanged] Observe
 * visibility after the neutral transition.
 * @property {(record:Object,number)=>void} [opacityChanged] Observe opacity.
 * @property {(record:Object,label:string)=>void} [nameChanged] Persist a renamed or restored layer label in its owner.
 * @property {(record:Object)=>void} [orderChanged] Observe completed stack
 * movement when feature-owned presentation depends on drawing order.
 * @property {(record:Object,context?:{fitToBounds:boolean})=>void} [added]
 * Observe successful layer creation. Batch callers may suppress automatic
 * viewport fitting while restoring an authoritative saved viewport.
 * @property {(record:Object)=>void} [tileError] Observe an owned tile failure.
 * @property {(record:Object,saved:Object)=>Promise<void>} [restoreSavedState] Restore same-source appearance without recalculating classification ranges; adapters without this hook use applySavedState.
 * @property {(record:Object)=>void} [discardStaged] Cancel work for a layer that was never attached.
 * @property {(record:Object)=>Object} [copyLayerForUndo] Copy owner data needed to undo a local removal; may reject an unfinished draft.
 * @property {(item:Object)=>import("../feature-field-formats.js").FeatureFieldFormats} [initialFieldFormats]
 * Return a detached snapshot of the inspector defaults for a newly added catalog layer.
 * @property {string} tileErrorMessage Browser-safe tile failure message.
 */

/**
 * Data retained for one layer-removal Undo; no DOM nodes, requests or renderers.
 * @typedef {Object} RemovedMapLayer
 * @property {string} key Stable layer identity.
 * @property {string} label Display name before removal.
 * @property {boolean} isCustom Whether the captured layer has Custom layer presentation.
 * @property {boolean} [isDuplicate] This view was created by duplicating another layer.
 * @property {string} [filterViewId] Identity used by spatial filters that reference this view.
 * @property {string} [workspaceBinding] Private reference for reopening this particular view.
 * @property {string|null} [customName] Map-specific layer name, or null for its source name.
 * @property {number} index Top-first insertion position among live layers, adjusted as other removal cards change.
 * @property {boolean} visible Previous visibility.
 * @property {number} opacity Previous overlay opacity.
 * @property {{collection:string,id:string}|null} item Catalog identity, or null for device-owned layers.
 * @property {Object} [style] Catalog owner's saved appearance.
 * @property {Object} [filter] Catalog owner's applied filter.
 * @property {import("../feature-field-formats.js").FeatureFieldFormats} [fieldFormats] Inspector display settings for this view.
 * @property {Object} [local] Local owner's committed layer contents.
 */

/**
 * Position in the drawing order including every pending copy, even when one card covers several.
 * @typedef {{snapshot:RemovedMapLayer,position:number}} RemovalSlot
 *
 * One command has a single deadline and a card anchored at the initiating copy.
 * @typedef {import("./layer-stack-view.js").LayerRemoval & {snapshot:RemovedMapLayer,
 *   slots:RemovalSlot[], expiresAt:number, timer:ReturnType<typeof setTimeout>}} LayerRemoval
 */

/** Maintain the map's layer list using each dataset type's rendering and style adapter. */
export class MapLayerController {
    /**
     * Connect layer-list actions to map layers and dataset-specific adapters.
     *
     * @param {Object} configuration Controller collaborators.
     * @param {Object} configuration.leafletMap Leaflet-compatible map.
     * @param {MapLayerStackView} [configuration.view] Layer-list DOM adapter.
     * @param {(layers:Object[],change?:{kind:"opacity",key:string}|null)=>void} [configuration.onLayersChange]
     * Presentation observer; an opacity hint lets composition skip consumers whose inputs did not change.
     * @param {(layers:Object[])=>void} [configuration.onOrderChange]
     * Observer for explicit reorders, excluding restoration and asynchronous layer additions.
     * @param {(item:Object)=>boolean} [configuration.onItemZoom] Fit an authoritative Catalog Item and report whether its bounds were available.
     * @param {(layer:import("./layer-stack-view.js").MapLayerStackSnapshot, focus:import("./layer-stack-view.js").LayerDetailsFocus)=>void}
     * [configuration.onLayerInfo] Show the exact retained copy and remember which control invoked it.
     * @param {(layer:import("./layer-stack-view.js").MapLayerStackSnapshot)=>void} [configuration.onShareLayer] Request a link to this view through composition.
     * @param {(key:string)=>string|null} [configuration.removalBlocker] Explain any open editor protecting this copy.
     * @param {(snapshot:RemovedMapLayer,isCurrent:()=>boolean)=>Promise<void>} [configuration.restoreRemovedLayer]
     * Composition callback that restores a snapshot through its owning component.
     * @param {(snapshot:RemovedMapLayer,pending:RemovedMapLayer[])=>void} [configuration.onRemovalFinalized]
     * Release removed data once Undo ends, accounting for other recoverable views.
     * @param {MapLayerStack} [configuration.stack] Pure retained-layer state.
     * @param {()=>boolean} [configuration.canEditStyle] Whether to offer layer style and clipboard actions.
     * @param {LeafletLayerSet} [configuration.leafletLayers] Keyed Leaflet set.
     */
    constructor({
        leafletMap,
        view = new MapLayerStackView(),
        canEditStyle = () => true,
        onLayersChange = () => {},
        onOrderChange = () => {},
        onItemZoom = () => false,
        onLayerInfo = () => {},
        onShareLayer,
        onRemovalFinalized = () => {},
        removalBlocker = () => null,
        restoreRemovedLayer = async () => { throw new Error("Layer restoration is unavailable."); },
        stack = new MapLayerStack(),
        leafletLayers = new LeafletLayerSet(leafletMap),
    }) {
        if (
            typeof onItemZoom !== "function" ||
            typeof onLayerInfo !== "function"
        ) {
            throw new TypeError(
                "Map-layer Item navigation callbacks must be callable"
            );
        }
        this.view = view;
        this.canEditStyle = canEditStyle;
        this.onLayersChange = onLayersChange;
        this.onOrderChange = onOrderChange;
        this.onItemZoom = onItemZoom;
        this.stack = stack;
        this.leafletLayers = leafletLayers;
        this.records = new Map();
        this.publicationGenerations = new Map();
        this.pendingPublications = new Map();
        this.pendingAdapters = new Map();
        this.restoreRemovedLayer = restoreRemovedLayer;
        this.onRemovalFinalized = onRemovalFinalized;
        this.removalBlocker = removalBlocker;
        /** @type {LayerRemoval[]} Outstanding Undo offers, oldest removal first. */
        this.removals = [];
        /** @type {LayerRemoval|null} Restoration currently using a source owner's attachment pipeline. */
        this.restoringLayer = null;
        this.removalGeneration = 0;
        this.styleClipboard = null;
        this.pendingStylePastes = new Set();
        this.pendingAdditionalViews = new Set();
        this.activationIntentSequence = 0;
        this.presentationActiveKey = null;
        this.destroyed = false;
        this.view.bind({
            onStyle: (key) => { if (this.canEditStyle()) this.onStyle?.(key); },
            onOpacity: (key, opacity) => {
                if (this.canEditStyle() && this.records.has(key)) this.setOpacity(key, opacity);
            },
            onEditFieldDisplay: key => { if (this.canEditStyle()) this.onEditFieldDisplay?.(key); },
            onFilter: (key) => this.onFilter?.(key),
            onZoomFiltered: (key, report) => this.onZoomFiltered?.(key, report),
            onCalculateFields: (key) => this.onCalculateFields?.(key),
            onEditGeometry: (key) => this.onEditGeometry?.(key),
            onDownload: (key) => this.onDownload?.(key),
            onCalculate: (key) => this.onCalculate?.(key),
            onZoom: key => this.zoomToLayer(key),
            onInfo: onLayerInfo,
            onShareLayer,
            onSourceInfo: key => {
                const record = this.#requireRecord(key);
                record.adapter.info?.(record);
            },
            onGroupAction: id => this.onGroupAction?.(id),
            onCopyStyle: key => this.copyStyle(key) ? this.snapshots() : null,
            onExitStyleBrush: () => {
                this.styleClipboard = null;
                return this.snapshots();
            },
            onPasteStyle: key => this.pasteStyle(key),
            onAddView: key => void this.addAnotherView(key),
            onLegendInclusion: (key, included) => this.setLegendIncluded(key, included),
            onVisibility: (key, visible) => this.setVisible(key, visible),
            onAllVisibility: (visible) => this.setAllVisible(visible),
            onReorder: (key, targetIndex) => this.reorder(key, targetIndex),
            onSort: (order) => this.sortLayers(order),
            onRename: (key, name) => this.renameLayer(key, name),
            onRemove: (key) => this.removeWithUndo(key),
            onRemoveLayers: (keys, focusKey) => this.removeLayersWithUndo(keys, focusKey),
            onUndoRemove: (removal, options) => void this.undoLayerRemoval(removal, options),
            onDismissRemoval: removal => this.dismissLayerRemoval(removal),
        });
        this.render();
    }

    /**
     * Attach a local layer using its owner's synchronous rendering adapter.
     * An existing publication may be supplied without a Catalog Item. Layers supply
     * createState, createLayer and snapshot, plus optional lifecycle callbacks.
     * Providing sourceName enables the standard name editor, preserving custom names
     * when the owner later updates its source name.
     * @param {{key:string,label:string,isCustom?:boolean,isDuplicate?:boolean,sourceName?:string,nameSuffix?:string,customName?:string|null,group?:Object,visible?:boolean,opacity?:number,publication?:Object,canAddView?:boolean,workspaceBinding?:string,legendIncluded?:boolean}} source Local presentation and optional publication. A nameSuffix keeps selection details visible after renaming. canAddView opts into independent restoration of the same source. isCustom defaults to true for owner-created layers. Temporal Catalog owners explicitly supply false.
     * @param {Object} adapter Owner's rendering and presentation methods.
     * @return {Object} Retained record.
     * @throws {Error} If the identity is duplicated or construction fails.
     */
    addLocal(source, adapter) {
        if (this.destroyed || this.records.has(source.key)) {
            throw new Error("Local layer cannot be added to this stack.");
        }
        const record = this.#createLocalRecord(source, adapter, this.stack, this.recordIntent());
        const { entry } = record;
        try {
            this.records.set(entry.key, record);
            this.leafletLayers.add(entry.key, this.#createLayer(record), entry);
            this.#applyLeafletOrder();
        } catch (error) {
            this.leafletLayers.remove(entry.key);
            this.records.delete(entry.key);
            this.stack.remove(entry.key);
            throw error;
        }
        this.render();
        return record;
    }

    /** Prepare a local layer for the ordinary staged commit without exposing its map card or controls.
     * @param {Parameters<MapLayerController["addLocal"]>[0]} source Owner's local identity and presentation.
     * @param {Object} adapter Owner's rendering and lifecycle methods; added runs only at commit.
     * @param {Object|null} [previous=null] Retained record whose source will be replaced, if any.
     * @return {{key:string,record:Object,layer:Object}} Detached view for commitStaged or restoreStagedLayer.
     * @throws {Error} If the identity is retained, the controller closed, or construction fails.
     */
    stageLocal(source, adapter, previous = null) {
        if (this.destroyed || (this.records.get(source.key) ?? null) !== previous ||
            (previous !== null && previous.adapter !== adapter)) {
            throw new Error("Local layer cannot be added to this stack.");
        }
        const record = this.#createLocalRecord(source, adapter, new MapLayerStack(), 1);
        try {
            return {key: record.entry.key, record, layer: this.#createLayer(record)};
        } catch (error) {
            adapter.discardStaged?.(record);
            throw error;
        }
    }

    /** Construct local presentation and owner state using the same rules for immediate and staged additions.
     * @param {Parameters<MapLayerController["addLocal"]>[0]} source Local identity and presentation.
     * @param {Object} adapter Owner's state constructor.
     * @param {MapLayerStack} stack Retained or detached stack that validates presentation.
     * @param {number} retentionOrder Add-intent order in that stack.
     * @return {Object} Record with validated presentation and owner state.
     * @throws {Error} If presentation or owner-state construction fails; removes the incomplete entry.
     */
    #createLocalRecord(source, adapter, stack, retentionOrder) {
        const {entry} = stack.addLocal(source.key, source.label, retentionOrder);
        const record = {entry, adapter, publication: source.publication ?? null, state: null, error: null,
            canAddView: source.canAddView === true, isDuplicate: source.isDuplicate === true};
        if (source.workspaceBinding) record.workspaceBinding = source.workspaceBinding;
        try {
            entry.isCustom = source.isCustom ?? true;
            if (source.sourceName !== undefined) {
                entry.sourceName = source.sourceName;
                entry.customName = normalizeCustomLayerName(source.customName ?? null);
                if (source.nameSuffix !== undefined) entry.nameSuffix = source.nameSuffix;
                entry.label = (entry.customName ?? entry.sourceName) + (entry.nameSuffix ?? "");
            }
            if (source.group) entry.group = source.group;
            entry.legendIncluded = source.legendIncluded !== false;
            stack.setVisible(entry.key, source.visible ?? true);
            stack.setOpacity(entry.key, source.opacity ?? 1);
            record.state = adapter.createState({entry, source, publication: record.publication});
            return record;
        } catch (error) {
            stack.remove(entry.key);
            throw error;
        }
    }

    /**
     * Activate the topmost view of a Catalog source, or publish and add its first view.
     *
     * @param {Object} item Supported Catalog Item.
     * @param {MapLayerAdapter} adapter Feature-owned map-layer adapter.
     * @param {LayerAddition} [addition] Presentation and ownership for a new view only.
     * @return {Promise<Object|null>} Publication or null after invalidation or cancellation.
     * @throws {Error} If publication or Leaflet construction fails.
     */
    async show(item, adapter, addition) {
        this.#requireAdapter(adapter);
        const key = getCatalogItemKey(item);
        const showRequestSequence = this.recordIntent();
        const retainedRecord = this.records.get(this.findLayerKey(item));
        if (retainedRecord !== undefined) {
            retainedRecord.adapter.prepare?.(retainedRecord);
            this.activate(retainedRecord.entry.key);
            return retainedRecord.publication;
        }
        const pendingPublication = this.pendingPublications.get(key);
        if (pendingPublication !== undefined) {
            const publication = await pendingPublication;
            if (
                publication !== null &&
                showRequestSequence === this.activationIntentSequence &&
                this.records.has(key)
            ) {
                this.activate(key);
            }
            return publication;
        }
        const generation = (this.publicationGenerations.get(key) ?? 0) + 1;
        this.publicationGenerations.set(key, generation);
        const publicationRequest = this.#publish(
            item,
            adapter,
            key,
            generation,
            showRequestSequence,
            addition
        );
        this.pendingPublications.set(key, publicationRequest);
        this.pendingAdapters.set(key, adapter);
        try {
            return await publicationRequest;
        } finally {
            if (this.pendingPublications.get(key) === publicationRequest) {
                this.pendingPublications.delete(key);
                this.pendingAdapters.delete(key);
            }
        }
    }

    /**
     * Prepare a detached layer. A hidden saved view can wait for its first display to publish.
     *
     * The returned record supports the existing adapter-owned saved-style
     * contract while its Leaflet layer remains detached. Callers may therefore
     * finish asynchronous style restoration without issuing disposable WMS
     * tile requests.
     *
     * @param {Object} item Supported Catalog Item.
     * @param {MapLayerAdapter} adapter Feature-owned map-layer adapter.
     * @param {Object} [presentation] Initial neutral presentation.
     * @param {boolean} [presentation.visible=true] Initial visibility.
     * @param {number} [presentation.opacity=1] Initial opacity in [0, 1].
     * @param {string|null} [presentation.customName=null] Optional map-specific display name.
     * @param {boolean} [presentation.isCustom=false] Explicit Catalog or Custom layer presentation.
     * @param {Object|null} [presentation.deferredStyle] Saved appearance for a hidden view that can wait for first display.
     * @param {Object|null} [presentation.savedStyle] Appearance the caller will restore before attaching a visible layer.
     * @param {string} [presentation.key=getCatalogItemKey(item)] View identity,
     * separate from its source when retaining multiple views of one Item.
     * @return {Promise<{key:string,record:Object,layer:Object}>} Detached
     * publication, owner state, and Leaflet layer.
     * @throws {Error} If publication or detached construction fails.
     */
    async stage(item, adapter, { visible = true, opacity = 1, customName = null, isCustom = false,
        key = getCatalogItemKey(item), deferredStyle = null, savedStyle = null } = {}) {
        this.#requireAdapter(adapter);
        customName = normalizeCustomLayerName(customName);
        if (this.destroyed) {
            throw new Error("Map-layer controller is destroyed.");
        }
        if (typeof visible !== "boolean") {
            throw new TypeError("Map layer visibility must be boolean.");
        }
        if (!Number.isFinite(opacity) || opacity < 0 || opacity > 1) {
            throw new RangeError(
                "Map layer opacity must be from zero through one."
            );
        }
        if (this.records.has(key) || this.pendingPublications.has(key)) {
            throw new Error(`Map layer is already retained or pending: ${key}`);
        }
        const deferPublication = !visible && deferredStyle && adapter.canDeferStyle?.(item, deferredStyle) !== false;
        let publication = null;
        if (!deferPublication) {
            publication = savedStyle && adapter.publishForRestore
                ? await adapter.publishForRestore(item, savedStyle)
                : await adapter.publish(item);
        }
        if (this.destroyed) {
            throw new Error("Map-layer controller is destroyed.");
        }
        return this.#createStaged(
            item,
            adapter,
            publication,
            { visible, opacity, customName, isCustom, key, deferredStyle }
        );
    }

    /**
     * Retain and attach a complete top-first set of detached layers at once.
     *
     * All stack records and Leaflet layers are installed while detached. Their
     * drawing order is applied before visible layers are attached synchronously,
     * and the public layer snapshot is rendered only after the batch completes.
     *
     * @param {Array<{key:string,record:Object,layer:Object}>} stagedLayers
     * Detached layers in final top-first drawing order.
     * @param {Object} [options] Batch lifecycle options.
     * @param {boolean} [options.fitToBounds=true] Whether adapter addition hooks
     * may fit the map to an added layer.
     * @param {string[]} [options.drawingOrder] Every staged and retained key in
     * final top-first order. Keep any active controls while publishing that order.
     * @return {Object[]} Committed retained records in top-first order.
     * @throws {Error} If Catalog layers remain or the batch is invalid; local layers are preserved.
     */
    commitStaged(stagedLayers, { fitToBounds = true, drawingOrder } = {}) {
        if (!Array.isArray(stagedLayers)) {
            throw new TypeError("Staged map layers must be an array.");
        }
        if (typeof fitToBounds !== "boolean") {
            throw new TypeError("fitToBounds must be boolean.");
        }
        if (
            this.stack.entries.some(entry => entry.item !== null) ||
            [...this.records.values()].some(record => record.entry.item !== null) ||
            this.pendingPublications.size !== 0
        ) {
            throw new Error("A staged layer batch requires an empty Catalog layer stack.");
        }
        const keys = new Set();
        for (const staged of stagedLayers) {
            const key = staged?.key;
            const record = staged?.record;
            if (
                typeof key !== "string" ||
                record?.entry?.key !== key ||
                record.adapter === undefined ||
                staged.layer === undefined
            ) {
                throw new TypeError("Staged map layer is invalid.");
            }
            if (keys.has(key) || this.records.has(key)) {
                throw new Error(`Staged map layer is duplicated: ${key}`);
            }
            keys.add(key);
        }

        const previousOrder = this.stack.entries.map(entry => entry.key);
        const previousSelection = this.stack.activeKey;
        const previousPresentation = this.presentationActiveKey;
        try {
            for (const staged of [...stagedLayers].reverse()) {
                const { record, layer, key } = staged;
                const presentation = record.entry;
                const retentionOrder = this.recordIntent();
                const { entry } = this.stack.add(
                    presentation.item,
                    presentation.label,
                    retentionOrder,
                    key
                );
                this.stack.setOpacity(key, presentation.opacity);
                this.stack.setVisible(key, presentation.visible);
                entry.customName = presentation.customName ?? null;
                entry.isCustom = presentation.isCustom;
                if (presentation.sourceName !== undefined) entry.sourceName = presentation.sourceName;
                if (presentation.nameSuffix !== undefined) entry.nameSuffix = presentation.nameSuffix;
                if (presentation.group) entry.group = presentation.group;
                record.entry = entry;
                this.records.set(key, record);
                this.leafletLayers.add(key, layer, {
                    visible: false,
                    opacity: entry.opacity,
                });
            }
            if (drawingOrder !== undefined) this.stack.restoreOrder(drawingOrder);
            this.#applyLeafletOrder();
            for (const { record } of stagedLayers) {
                record.adapter.added?.(record, { fitToBounds });
                record.adapter.opacityChanged?.(record, record.entry.opacity);
                if (!record.entry.visible) {
                    record.adapter.visibilityChanged?.(record, false);
                }
            }
            if (drawingOrder !== undefined && this.presentationActiveKey !== null) {
                this.stack.activate(this.presentationActiveKey);
            } else if (this.stack.activeKey !== null) {
                this.#activateRecord(drawingOrder?.[0] ?? this.stack.activeKey);
            }
            for (const entry of [...this.stack.entries].reverse()) {
                if (entry.visible) {
                    this.leafletLayers.setVisible(entry.key, true);
                }
            }
        } catch (error) {
            for (const { key } of stagedLayers) {
                this.leafletLayers.remove(key);
                if (this.stack.get(key)) this.stack.remove(key);
                this.records.delete(key);
            }
            this.stack.restoreOrder(previousOrder);
            this.#applyLeafletOrder();
            if (previousPresentation !== null && this.presentationActiveKey !== previousPresentation) {
                this.#activateRecord(previousPresentation);
            }
            this.presentationActiveKey = previousPresentation;
            this.stack.activeKey = previousSelection;
            this.render();
            throw error;
        }
        this.render();
        return this.retainedRecords;
    }

    /**
     * Record a user intent that outranks older asynchronous publications.
     *
     * @return {number} New monotonic activation-intent sequence.
     */
    recordIntent() {
        this.activationIntentSequence += 1;
        return this.activationIntentSequence;
    }

    /**
     * Activate one retained record and notify its owning adapter.
     *
     * @param {string} key Stable retained-layer key.
     * @param {{key:string,action:string}|null} [requestedFocus=null] Focus hint.
     * @return {Object} Activated record.
     */
    activate(key, requestedFocus = null) {
        this.recordIntent();
        return this.#activate(key, requestedFocus);
    }

    /**
     * Present no retained layer as active while preserving the stack.
     *
     * Feature-owned detached analysis may use this without transferring
     * retained lifecycle ownership back into a feature controller.
     *
     * @return {void}
     */
    deactivatePresentation() {
        this.presentationActiveKey = null;
        this.render();
    }

    /**
     * Return one retained feature record.
     *
     * @param {string} key Stable map-layer key.
     * @return {Object|null} Retained record or null.
     */
    getRecord(key) {
        return this.records.get(key) ?? null;
    }

    /** Fit the complete retained layer using its Catalog Item or its source owner's zoom action.
     * @param {string} key Retained view requested by the layer list or a map tool.
     * @return {boolean} Whether the Catalog accepted the zoom or the local layer handled it.
     */
    zoomToLayer(key) {
        const record = this.getRecord(key);
        if (!record) return false;
        if (record.entry.item !== null) return this.onItemZoom(record.entry.item);
        if (!record.adapter.zoom) return false;
        record.adapter.zoom(record);
        return true;
    }

    /**
     * Return one retained Leaflet layer.
     *
     * @param {string} key Stable map-layer key.
     * @return {Object|null} Retained layer or null.
     */
    getLeafletLayer(key) {
        return this.leafletLayers.get(key);
    }

    /**
     * Return whether one layer is attached to the map.
     *
     * @param {string} key Stable map-layer key.
     * @return {boolean} Whether the layer is visible on the map.
     */
    isAttached(key) {
        return this.leafletLayers.isAttached(key);
    }

    /** Restore a layer's Catalog or Custom presentation without changing its source or order.
     * @param {string} key Retained map-layer identity.
     * @param {boolean} isCustom Validated saved presentation or the source owner's admission choice.
     * @return {void}
     * @throws {RangeError} If the layer is no longer retained.
     */
    setCustomLayer(key, isCustom) {
        const record = this.#requireRecord(key);
        if (record.entry.isCustom === isCustom) return;
        record.entry.isCustom = isCustom;
        this.render();
    }

    /**
     * Return whether one Catalog Item is retained.
     *
     * @param {Object} item Catalog Item.
     * @return {boolean} Whether any view of the source is retained.
     */
    contains(item) {
        return this.stack.hasItem(item);
    }

    /**
     * Find the topmost retained view of a Catalog Item.
     * @param {Object} item Catalog source identity.
     * @return {string|null} View key, or null when the source is not on the map.
     */
    findLayerKey(item) {
        return this.stack.findLayerKey(item);
    }

    /**
     * Describe the topmost matching layer removed by a Catalog action.
     * @param {Object} item Catalog source identity.
     * @return {{key:string,label:string,count:number}|null} Target and matching view count, or null when absent.
     */
    removalTarget(item) {
        return this.stack.removalTarget(item);
    }

    /**
     * Set one retained layer's visibility.
     *
     * @param {string} key Stable map-layer key.
     * @param {boolean} visible Requested visibility.
     * @return {void}
     */
    setVisible(key, visible) {
        this.#applyVisibility(key, visible);
        this.view.setStatus("");
        this.render({ key, action: "visibility" });
    }

    /**
     * Include or omit a layer's legend without changing its map visibility or style.
     * @param {string} key Retained layer identity.
     * @param {boolean} included Whether its legend should appear on the map.
     * @return {void}
     * @throws {TypeError|RangeError} If the value is not boolean or the layer is absent.
     */
    setLegendIncluded(key, included) {
        if (typeof included !== "boolean") throw new TypeError("Legend inclusion must be boolean.");
        const entry = this.#requireRecord(key).entry;
        if (entry.legendIncluded === included) return;
        entry.legendIncluded = included;
        const layers = this.snapshots();
        this.view.render(layers, this.presentationActiveKey);
        this.onLayersChange(layers);
    }

    /**
     * Show or hide all currently retained layers, publishing the final state once.
     * Pending additions and the basemap are outside the retained stack.
     *
     * @param {boolean} visible Requested visibility for every retained layer.
     * @return {void}
     * @throws {TypeError} If visibility is not boolean.
     */
    setAllVisible(visible) {
        if (typeof visible !== "boolean") {
            throw new TypeError("Map layer visibility must be boolean.");
        }
        const changed = this.stack.entries.filter((entry) => entry.visible !== visible);
        if (changed.length === 0) return;
        for (const entry of changed) this.#applyVisibility(entry.key, visible);
        this.render();
        this.view.announceStatus(
            `${changed.length} map item${changed.length === 1 ? "" : "s"} ` +
            `${visible ? "shown" : "hidden"}.`
        );
    }

    /**
     * Apply the same state, map attachment and owner callback for either control.
     *
     * @param {string} key Retained layer key.
     * @param {boolean} visible Requested visibility.
     * @return {void}
     * @throws {Error} If the layer is not retained or visibility is invalid.
     */
    #applyVisibility(key, visible) {
        this.stack.setVisible(key, visible);
        const record = this.#requireRecord(key);
        if (record.ensurePublication) {
            if (visible) {
                // The row reports publication failures and allows another Show.
                record.ensurePublication().catch(() => {});
            } else {
                this.#invalidatePublication(key);
            }
        } else {
            this.leafletLayers.setVisible(key, visible);
        }
        record.adapter.visibilityChanged?.(record, visible);
    }

    /** Publish a retained hidden view once, preserving edits made before first display.
     * @param {Object} record Catalog layer awaiting its first display or rendering edit.
     * @return {Promise<Object|null>} Authorized publication, or null if hidden again, removed or replaced.
     * @throws {Error} If the current publication or layer construction fails. The row remains available to retry.
     */
    #publishRetained(record) {
        const {entry, adapter} = record;
        const {key} = entry;
        if (this.records.get(key) !== record) return Promise.resolve(null);
        const pending = this.pendingPublications.get(key);
        if (pending) return pending;
        record.error = null;
        const ensurePublication = record.ensurePublication;
        const publication = adapter.publishSaved ? adapter.publishSaved(record) : adapter.publish(entry.item);
        const request = publication.then(result => {
            if (this.pendingPublications.get(key) !== request) return null;
            record.publication = result;
            const layer = this.#createLayer(record);
            this.leafletLayers.replace(key, layer);
            this.leafletLayers.setVisible(key, entry.visible);
            delete record.ensurePublication;
            this.render();
            return result;
        }).catch(error => {
            if (this.pendingPublications.get(key) !== request) return null;
            record.ensurePublication = ensurePublication;
            record.publication = null;
            record.error = error.message;
            this.leafletLayers.setVisible(key, false);
            this.#applyVisibility(key, false);
            this.render();
            throw error;
        }).finally(() => {
            if (this.pendingPublications.get(key) === request) this.pendingPublications.delete(key);
        });
        this.pendingPublications.set(key, request);
        return request;
    }

    /**
     * Set one retained layer's opacity.
     *
     * @param {string} key Stable map-layer key.
     * @param {number} opacity Finite opacity from zero through one.
     * @return {void}
     */
    setOpacity(key, opacity) {
        this.stack.setOpacity(key, opacity);
        this.leafletLayers.setOpacity(key, opacity);
        const record = this.#requireRecord(key);
        record.adapter.opacityChanged?.(record, opacity);
        this.render(null, key);
    }

    /**
     * Copy one adapter-owned portable style and neutral layer opacity.
     *
     * The clipboard is intentionally local to this controller instance. It
     * preserves a detached style value after its source layer is removed and
     * does not include visibility, order, or feature-owned interaction state.
     *
     * @param {string} key Stable retained-layer key.
     * @return {boolean} Whether a style was copied.
     */
    copyStyle(key) {
        if (!this.canEditStyle()) return false;
        const record = this.#requireRecord(key);
        if (typeof record.adapter.exportSavedState !== "function") {
            this.view.setStatus(
                `${record.entry.label} does not support copying styles.`
            );
            return false;
        }
        try {
            const savedState = structuredClone(
                record.adapter.exportSavedState(record)
            );
            if (
                savedState === null || typeof savedState !== "object" ||
                typeof savedState.kind !== "string" ||
                savedState.kind.length === 0
            ) {
                throw new TypeError("The layer returned an invalid style.");
            }
            this.styleClipboard = Object.freeze({
                pasted: new WeakSet(),
                sourceLabel: record.entry.label,
                opacity: record.entry.opacity,
                savedState,
            });
            this.view.announceStatus("Style copied.");
            return true;
        } catch (error) {
            this.view.setStatus(
                `Could not copy the style from ${record.entry.label}: ` +
                `${asErrorMessage(error)}`
            );
            return false;
        }
    }

    /**
     * Apply the copied adapter-owned style and neutral opacity to one layer.
     *
     * Adapter validation occurs before neutral opacity changes, so rejected
     * portable styles leave the target opacity untouched. Rendering and
     * observer notification remain within the retained-layer lifecycle.
     * Completion preserves current focus so users can paste onto other layers meanwhile.
     *
     * @param {string} key Stable retained-layer key.
     * @return {Promise<boolean>} Whether the complete appearance was applied.
     */
    async pasteStyle(key) {
        if (!this.canEditStyle()) return false;
        const record = this.#requireRecord(key);
        const availability = this.#styleClipboardSnapshot(record);
        if (!availability.canPaste) {
            this.view.setStatus(availability.pasteReason);
            return false;
        }
        const clipboard = this.styleClipboard;
        this.pendingStylePastes.add(key);
        this.render();
        try {
            await record.adapter.applySavedState(
                record,
                structuredClone(clipboard.savedState)
            );
            if (this.records.get(key) !== record || !this.canEditStyle()) {
                return false;
            }
            this.setOpacity(key, clipboard.opacity);
            clipboard.pasted.add(record);
            this.view.announceStatus(`Style pasted to ${record.entry.label}.`);
            return true;
        } catch (error) {
            this.view.setStatus(
                `Could not paste the style from ${clipboard.sourceLabel} ` +
                `onto ${record.entry.label}: ${asErrorMessage(error)}`
            );
            return false;
        } finally {
            this.pendingStylePastes.delete(key);
            if (this.records.get(key) === record) {
                this.render();
            }
        }
    }

    /**
     * Move one retained layer atomically to a top-first drawing-order index.
     *
     * @param {string} key Stable retained-layer key.
     * @param {number} targetIndex Zero-based top-first destination.
     * @return {void}
     */
    reorder(key, targetIndex) {
        if (!this.stack.moveTo(key, targetIndex)) return;
        this.#applyLeafletOrder();
        const record = this.#requireRecord(key);
        record.adapter.orderChanged?.(record);
        this.view.announceStatus(`Position ${targetIndex + 1} of ${this.stack.entries.length}.`);
        this.render({ key, action: "reorder" });
        this.onOrderChange(this.snapshots());
    }

    /**
     * Sort the drawing stack once, preserving ties, layer contents and manual ordering afterward.
     * Names use English numeric, case-insensitive ordering. Type groups are annotations,
     * vectors, then rasters; visibility grouping puts visible layers first.
     * @param {"name-ascending"|"name-descending"|"visible-first"|"layer-type"} order Requested sort action.
     * @return {void}
     * @throws {TypeError} If the requested sort action is unsupported.
     */
    sortLayers(order) {
        const names = new Intl.Collator("en", { numeric: true, sensitivity: "base" });
        const types = { annotation: 0, vector: 1, raster: 2 };
        const actions = {
            "name-ascending": { compare: (a, b) => names.compare(a.label, b.label), label: "Name A–Z" },
            "name-descending": { compare: (a, b) => names.compare(b.label, a.label), label: "Name Z–A" },
            "visible-first": { compare: (a, b) => Number(b.visible) - Number(a.visible), label: "Visible first" },
            "layer-type": { compare: (a, b) => (types[a.datasetKind] ?? 3) - (types[b.datasetKind] ?? 3),
                label: "Drawings, vectors, then rasters" },
        };
        if (!Object.hasOwn(actions, order)) throw new TypeError("Unsupported map layer sort action.");
        const action = actions[order];
        const previous = this.snapshots();
        const sorted = [...previous].sort(action.compare);
        const changed = this.stack.restoreOrder(sorted.map(layer => layer.key));
        if (changed) {
            this.#applyLeafletOrder();
            for (const [index, layer] of sorted.entries()) {
                if (layer.key === previous[index].key) continue;
                const record = this.#requireRecord(layer.key);
                record.adapter.orderChanged?.(record);
            }
            this.render();
            this.onOrderChange(this.snapshots());
        }
        this.view.announceStatus(`${action.label}.`);
    }

    /**
     * Apply a complete saved drawing order without moving keyboard focus or announcing a user action.
     * @param {string[]} keys Every retained layer key, exactly once, from top to bottom.
     * @return {void}
     * @throws {TypeError} If the requested order does not match the retained layers.
     */
    restoreOrder(keys) {
        if (!this.stack.restoreOrder(keys)) return;
        this.#applyLeafletOrder();
        this.render();
    }

    /**
     * Cancel a pending Catalog addition and remove the source's topmost retained view.
     *
     * @param {Object} item Catalog Item.
     * @return {void}
     */
    remove(item) {
        this.recordIntent();
        this.#invalidatePublication(getCatalogItemKey(item));
        const key = this.findLayerKey(item);
        if (key !== null) {
            this.removeKey(key);
        }
    }

    /**
     * Remove every retained and pending layer owned by one adapter.
     *
     * @param {MapLayerAdapter} adapter Owning feature adapter.
     * @return {void}
     */
    removeOwned(adapter) {
        this.removalGeneration += 1;
        this.recordIntent();
        for (const [key, pendingAdapter] of this.pendingAdapters) {
            if (pendingAdapter === adapter) {
                this.#invalidatePublication(key);
            }
        }
        const ownedKeys = this.stack.entries
            .filter((entry) => this.#requireRecord(entry.key).adapter === adapter)
            .map((entry) => entry.key);
        for (const key of ownedKeys) {
            if (this.records.has(key)) {
                this.removeKey(key);
            }
        }
        if (this.stack.entries.length === 0) {
            this.view.setStatus("");
            this.render();
        }
    }

    /** Capture a layer's presentation and field display so its existing owner can restore the view.
     * @param {string} key Retained layer identity.
     * @return {RemovedMapLayer} Detached data including visibility, order, style and source identity.
     * @throws {Error} If the layer is missing or its owner rejects capture.
     */
    captureLayerSnapshot(key) {
        const record = this.#requireRecord(key);
        const {entry, adapter} = record;
        return {
            key, label: entry.label, customName: entry.customName ?? null, isCustom: entry.isCustom,
            ...(record.isDuplicate ? {isDuplicate: true} : {}),
            ...(record.filterViewId ? {filterViewId: record.filterViewId} : {}),
            ...(record.workspaceBinding ? {workspaceBinding: record.workspaceBinding} : {}),
            index: this.stack.entries.findIndex(candidate => candidate.key === key),
            visible: entry.visible, opacity: entry.opacity,
            ...(entry.legendIncluded === false ? {legendIncluded: false} : {}),
            item: entry.item === null ? null : {collection: entry.item.collection, id: entry.item.id},
            ...(adapter.exportCalculatedFields ? {calculatedFields: adapter.exportCalculatedFields(record)} : {}),
            ...(record.fieldFormats ? {fieldFormats: record.fieldFormats} : {}),
            ...(entry.item === null ? {local: adapter.copyLayerForUndo(record)}
                : {style: structuredClone(adapter.exportSavedState(record)),
                    ...(adapter.exportFilterState ? {filter: structuredClone(adapter.exportFilterState(record))} : {})}),
        };
    }

    /** Restore a captured layer and its duplicate status and presentation through its original owner.
     * @param {RemovedMapLayer} snapshot Captured presentation and source identity.
     * @param {()=>boolean} isCurrent Whether restoration still belongs to the current action.
     * @return {Promise<void>} Completion after owner restoration.
     * @throws {Error} If the source or layer can no longer be restored.
     */
    async restoreLayerSnapshot(snapshot, isCurrent) {
        await this.restoreRemovedLayer(snapshot, isCurrent);
        if (isCurrent()) {
            const record = this.#requireRecord(snapshot.key);
            record.entry.legendIncluded = snapshot.legendIncluded !== false;
            record.entry.isCustom = snapshot.isCustom;
            record.isDuplicate = snapshot.isDuplicate === true;
            if (snapshot.filterViewId) record.filterViewId = snapshot.filterViewId;
            if (snapshot.workspaceBinding) record.workspaceBinding = snapshot.workspaceBinding;
            if (snapshot.fieldFormats) record.fieldFormats = snapshot.fieldFormats;
            this.render();
        }
    }

    /** Create a custom layer through the source owner's existing restoration path.
     * Copy presentation without copying the underlying source. Removing the original
     * view or replacing the map cancels an unfinished addition.
     * @param {string} key Retained view whose source and appearance should be reused.
     * @return {Promise<string|null>} New view key, or null after cancellation or a reported failure.
     * @throws {RangeError} If the view is no longer retained.
     */
    async addAnotherView(key) {
        const record = this.#requireRecord(key);
        if ((record.entry.item === null && !record.canAddView) || this.pendingAdditionalViews.has(key)) return null;
        const isCurrent = () => !this.destroyed && this.records.get(key) === record;
        this.pendingAdditionalViews.add(key);
        this.render();
        try {
            const snapshot = this.captureLayerSnapshot(key);
            snapshot.key = `local:view:${globalThis.crypto.randomUUID()}`;
            snapshot.isCustom = true;
            snapshot.isDuplicate = true;
            delete snapshot.filterViewId;
            delete snapshot.workspaceBinding;
            await this.restoreLayerSnapshot(snapshot, isCurrent);
            if (!isCurrent()) return null;
            this.view.announceStatus?.(`Created a copy of ${snapshot.label}.`);
            return snapshot.key;
        } catch (error) {
            if (isCurrent()) this.view.setStatus(`Could not create a copy: ${error.message}`);
            return null;
        } finally {
            this.pendingAdditionalViews.delete(key);
            if (!this.destroyed) this.render();
        }
    }

    /**
     * Remove a layer and offer Undo at its list position for four seconds.
     * Owner capture can reject removal, for example when a polygon is being edited.
     * @param {string} key Retained layer identity.
     * @return {boolean} Whether removal succeeded; errors are shown in Map contents.
     */
    removeWithUndo(key) {
        return this.removeLayersWithUndo([key]);
    }

    /** Validate all exact copies before detaching them under one four-second Undo.
     * @param {string[]} keys Listed copy identities at invocation, in any order.
     * @param {string} [focusKey] Initiating row for the shared recovery card.
     * @return {boolean} Whether the command removed the selected copies.
     */
    removeLayersWithUndo(keys, focusKey = keys[0]) {
        const targets = new Set(keys);
        if (!targets.size || targets.size !== keys.length || !targets.has(focusKey)) return false;
        const pending = this.#pendingSlots();
        /** @type {RemovalSlot[]} Copies in drawing order, including their positions across earlier removals. */
        const slots = [];
        try {
            for (const entry of this.stack.entries) {
                if (!targets.has(entry.key)) continue;
                const blocker = this.removalBlocker(entry.key);
                if (blocker) throw new Error(`${entry.label} — ${blocker}`);
                const snapshot = this.captureLayerSnapshot(entry.key);
                let position = snapshot.index;
                for (const slot of pending) {
                    if (slot.position <= position) position++;
                }
                slots.push({snapshot, position});
            }
            if (slots.length !== targets.size) throw new Error("The layer list changed. Select the layers again.");
        } catch (error) {
            this.view.setStatus(error.message, {reveal: true});
            return false;
        }
        const {snapshot} = slots.find(slot => slot.snapshot.key === focusKey);
        const label = slots.length > 1 ? `${slots.length} layers` : snapshot.label;
        /** @type {LayerRemoval} */
        const removal = {
            snapshot, slots, label, batch: slots.length > 1, cardIndex: 0, error: null,
            expiresAt: Date.now() + REMOVAL_UNDO_MILLISECONDS,
            timer: setTimeout(() => {
                if (this.restoringLayer !== removal) this.dismissLayerRemoval(removal);
            }, REMOVAL_UNDO_MILLISECONDS),
        };
        this.removals.push(removal);
        // Capture focus and row height while the initiating controls still exist.
        this.#showRemovalCards();
        // Detach the active presentation last so no intermediate fallback is activated.
        const active = this.presentationActiveKey;
        for (const key of targets) {
            if (key !== active) this.#detachLayer(key);
        }
        const activateFallback = targets.has(active) && this.#detachLayer(active);
        if (this.stack.entries.length) this.#applyLeafletOrder();
        if (activateFallback && this.stack.activeKey !== null) this.#activateRecord(this.stack.activeKey);
        this.render();
        this.view.announceStatus?.(`${label} removed from the map. Undo within 4 seconds.`);
        return true;
    }

    /** Read all recoverable copies, including the ones sharing a card.
     * @return {RemovalSlot[]} Pending slots in drawing order.
     */
    #pendingSlots() {
        return this.removals.flatMap(removal => removal.slots).sort((a, b) => a.position - b.position);
    }

    /** Translate logical positions into live insertion points and one visible row per command.
     * @return {LayerRemoval[]} Pending cards in top-first display order.
     */
    #positionRemovalCards() {
        this.#pendingSlots().forEach((slot, index) => {
            slot.snapshot.index = Math.min(slot.position - index, this.stack.entries.length);
            slot.position = slot.snapshot.index + index;
        });
        const anchors = this.removals.map(card => ({
            card, slot: card.slots.find(slot => slot.snapshot === card.snapshot) ?? card.slots[0],
        })).sort((a, b) => a.slot.position - b.slot.position);
        return anchors.map(({card, slot}, index) => {
            card.cardIndex = slot.snapshot.index + index;
            return card;
        });
    }

    /** Display the ordered removal cards and identify the command currently being restored.
     * @return {void}
     */
    #showRemovalCards() {
        this.view.showRemovals?.(this.#positionRemovalCards(), this.restoringLayer, this.removals.at(-1));
    }

    /** Consume one recovery slot. Only an abandoned slot closes a gap in the drawing order.
     * @param {LayerRemoval} removal Owning command.
     * @param {RemovalSlot} slot Exact source and insertion position.
     * @param {boolean} restored Whether the live stack already replaced the slot.
     * @return {void}
     */
    #releaseSlot(removal, slot, restored) {
        removal.slots.splice(removal.slots.indexOf(slot), 1);
        if (!removal.slots.length) {
            clearTimeout(removal.timer);
            this.removals.splice(this.removals.indexOf(removal), 1);
        } else {
            if (removal.snapshot === slot.snapshot) removal.snapshot = removal.slots[0].snapshot;
            removal.label = removal.slots.length === 1 ? removal.snapshot.label : `${removal.slots.length} layers`;
        }
        if (restored) return;
        const pending = this.#pendingSlots();
        for (const other of pending) {
            if (other.position > slot.position) other.position--;
        }
        this.onRemovalFinalized(slot.snapshot, pending.map(other => other.snapshot));
    }

    /** Dismiss one command and release only its outstanding copies.
     * @param {LayerRemoval} [removal] Chosen card or latest offer.
     * @return {void}
     */
    dismissLayerRemoval(removal = this.removals.at(-1)) {
        if (!this.removals.includes(removal)) return;
        for (const slot of [...removal.slots]) this.#releaseSlot(removal, slot, false);
        this.#showRemovalCards();
        this.render();
        this.view.announceStatus?.(`Undo dismissed for ${removal.label}.`);
    }

    /** Cancel pending attachment and release all outstanding copies on workspace replacement.
     * @return {void}
     */
    finishLayerRemovals() {
        this.removalGeneration += 1;
        this.restoringLayer = null;
        this.view.clearLayerSelection?.();
        for (const removal of [...this.removals]) {
            for (const slot of [...removal.slots]) this.#releaseSlot(removal, slot, false);
        }
        this.#showRemovalCards();
    }

    /** Discard recoveries for a deleted source while preserving unrelated copies in the batch.
     * @param {(snapshot:RemovedMapLayer)=>boolean} matches Whether the source is no longer available.
     * @return {void}
     */
    forgetUnavailableRemoval(matches) {
        const lost = [];
        for (const removal of [...this.removals]) {
            for (const slot of [...removal.slots]) {
                if (!matches(slot.snapshot)) continue;
                lost.push(slot.snapshot.label);
                this.#releaseSlot(removal, slot, false);
            }
        }
        if (lost.length) {
            this.#showRemovalCards();
            this.render();
            this.view.setStatus(`Source unavailable. Cannot restore ${lost.join(", ")}.`);
        }
    }

    /** Reopen one exact copy through its outstanding Undo without restoring unrelated layers.
     * @param {string} key Original map copy key.
     * @return {Promise<boolean>} Whether this request restored a pending copy. False if no offer remains.
     * @throws {Error} If restoration failed or was superseded. Do not add a replacement on failure.
     */
    async restorePendingLayer(key) {
        const removal = this.removals.find(card => card.slots.some(slot => slot.snapshot.key === key));
        if (!removal || (this.restoringLayer !== removal && Date.now() >= removal.expiresAt)) return false;
        await this.undoLayerRemoval(removal, {focusRestoredLayer: false, onlyKey: key});
        if (!this.records.has(key) || removal.slots.some(slot => slot.snapshot.key === key)) {
            throw new Error(removal.error || "Could not restore the layer. Try adding it again.");
        }
        return true;
    }

    /** Restore the still-authorized members in drawing order, retaining failed copies for retry.
     * @param {LayerRemoval} [removal] Selected command or latest offer.
     * @param {{focusRestoredLayer?:boolean,onlyKey?:string}} [options] Keep focus in Add data or restore only its chosen copy.
     * @return {Promise<void>} Completion after restoration, cancellation or a reported error.
     */
    async undoLayerRemoval(removal = this.removals.at(-1), {focusRestoredLayer = true, onlyKey} = {}) {
        if (!this.removals.includes(removal) || this.restoringLayer || this.destroyed) return;
        if (Date.now() >= removal.expiresAt) {
            this.dismissLayerRemoval(removal);
            return;
        }
        const generation = this.removalGeneration;
        const anchor = removal.snapshot;
        this.restoringLayer = removal;
        removal.error = null;
        this.#showRemovalCards();
        /** @type {string[]} */
        const failures = [];
        /** @type {RemovedMapLayer[]} */
        const restored = [];
        try {
            for (const slot of [...removal.slots]) {
                if (onlyKey !== undefined && slot.snapshot.key !== onlyKey) continue;
                /** Check the exact source before and after each asynchronous owner call.
                 * @return {boolean} Whether this copy can still be attached.
                 */
                const isCurrent = () => !this.destroyed && removal.slots.includes(slot) &&
                    this.removalGeneration === generation;
                if (!isCurrent()) continue;
                try {
                    this.#positionRemovalCards();
                    await this.restoreLayerSnapshot(slot.snapshot, isCurrent);
                    if (!isCurrent()) continue;
                    restored.push(slot.snapshot);
                    this.#releaseSlot(removal, slot, true);
                } catch (error) {
                    if (isCurrent()) failures.push(`${slot.snapshot.label}: ${error.message}`);
                }
            }
            if (this.removalGeneration !== generation || this.destroyed) return;
            if (failures.length) removal.error = failures.join(" ");
            if (!restored.length) return;
            const target = restored.includes(anchor) ? anchor : restored[0];
            const focus = focusRestoredLayer && !removal.slots.length &&
                (this.view.hasRemovalFocus?.(removal) ?? true);
            this.#showRemovalCards();
            this.render(focus ? {key: target.key, action: "remove"} : null);
            this.view.announceStatus?.(`Restored ${restored.length === 1 ? target.label : restored.length + " layers"}.`);
        } finally {
            if (this.restoringLayer === removal) this.restoringLayer = null;
            if (this.removals.includes(removal) && Date.now() >= removal.expiresAt) {
                this.dismissLayerRemoval(removal);
                if (removal.error) this.view.setStatus(`Could not restore ${removal.error}`);
            } else if (!this.destroyed) this.#showRemovalCards();
        }
    }

    /**
     * Attach one fully prepared layer at its requested position, without opening an editor or moving the map.
     * @param {{key:string,record:Object,layer:Object}} staged Detached layer with its restored style and filter.
     * @param {number} index Previous top-first position; clamped to the current stack.
     * @return {void}
     * @throws {Error} If the layer was re-added, the controller closed, or attachment fails.
     */
    restoreStagedLayer({ key, record, layer }, index) {
        if (this.destroyed || this.records.has(key) || this.pendingPublications.has(key)) {
            throw new Error("This layer is already on the map, being added, or the map has closed.");
        }
        const previousActive = this.stack.activeKey;
        const presentation = record.entry;
        try {
            const { entry } = this.stack.add(presentation.item, presentation.label, this.recordIntent(), key);
            this.stack.setVisible(key, presentation.visible);
            this.stack.setOpacity(key, presentation.opacity);
            entry.customName = presentation.customName ?? null;
            entry.isCustom = presentation.isCustom;
            if (presentation.sourceName !== undefined) entry.sourceName = presentation.sourceName;
            if (presentation.group) entry.group = presentation.group;
            record.entry = entry;
            this.records.set(key, record);
            this.leafletLayers.add(key, layer, { visible: false, opacity: entry.opacity });
            this.stack.moveTo(key, Math.min(index, this.stack.entries.length - 1));
            this.stack.activeKey = previousActive;
            this.#applyLeafletOrder();
            record.adapter.added?.(record, { fitToBounds: false });
            record.adapter.opacityChanged?.(record, entry.opacity);
            if (!entry.visible) record.adapter.visibilityChanged?.(record, false);
            this.leafletLayers.setVisible(key, entry.visible);
            this.render();
            this.onOrderChange(this.snapshots());
        } catch (error) {
            this.leafletLayers.remove(key);
            if (this.stack.get(key)) this.stack.remove(key);
            this.records.delete(key);
            this.stack.activeKey = previousActive;
            this.#applyLeafletOrder();
            this.render();
            throw error;
        }
    }

    /** Swap in a prepared source while retaining the view's map position and field display.
     * @param {Object} previous Record still owned by the caller.
     * @param {ReturnType<MapLayerController["stageLocal"]>} staged Detached replacement from the same adapter.
     * @return {boolean} True when attached, false if the view was superseded.
     * @throws {Error} If the replacement does not belong to this adapter or cannot be displayed.
     */
    replaceStagedLayer(previous, {key, record, layer}) {
        if (this.destroyed || this.records.get(key) !== previous) return false;
        if (previous.adapter !== record.adapter) throw new Error("The layer source belongs to a different adapter.");
        const {entry} = previous;
        this.leafletLayers.replace(key, layer);
        entry.item = null;
        entry.sourceName = record.entry.sourceName;
        record.entry = entry;
        if (previous.fieldFormats) record.fieldFormats = previous.fieldFormats;
        if (previous.filterViewId) record.filterViewId = previous.filterViewId;
        if (previous.workspaceBinding) record.workspaceBinding = previous.workspaceBinding;
        this.records.set(key, record);
        previous.adapter.removed?.(previous);
        record.adapter.added?.(record, {fitToBounds: false});
        this.render();
        return true;
    }

    /**
     * Remove one retained layer by stable key.
     *
     * @param {string} key Stable map-layer key.
     * @param {Object} [options] Focus after removal.
     * @param {boolean} [options.focusNextLayer=true] Focus a neighboring layer when no Undo card holds the position.
     * @return {void}
     */
    removeKey(key, { focusNextLayer = true } = {}) {
        const removedIndex = this.stack.entries.findIndex(
            (candidate) => candidate.key === key
        );
        const activateFallback = this.#detachLayer(key);
        const { activeKey } = this.stack;
        if (this.stack.entries.length > 0) {
            this.#applyLeafletOrder();
        }
        const focusKey =
            this.stack.entries[removedIndex]?.key ??
            this.stack.entries[removedIndex - 1]?.key ??
            null;
        if (activateFallback && activeKey !== null) {
            this.#activate(activeKey, focusNextLayer ? { key: activeKey, action: "style" } : null);
        } else {
            this.render(
                !focusNextLayer || focusKey === null ? null : { key: focusKey, action: "style" }
            );
        }
    }

    /** Detach a retained copy through its adapter before publishing the resulting stack.
     * @param {string} key Exact copy already validated by the caller.
     * @return {boolean} Whether the owner requests activation of the surviving fallback.
     */
    #detachLayer(key) {
        this.recordIntent();
        this.#invalidatePublication(key);
        const record = this.#requireRecord(key);
        const wasActive = this.presentationActiveKey === key;
        const removal = record.adapter.beforeRemove?.(record, {wasActive}) ?? {};
        this.stack.remove(key);
        this.leafletLayers.remove(key);
        this.records.delete(key);
        record.adapter.removed?.(record, {wasActive});
        // Cleanup can establish a replacement presentation. Keep it intact.
        if (!wasActive || this.presentationActiveKey !== key) return false;
        this.presentationActiveKey = null;
        return removal.activateFallback !== false;
    }

    /**
     * Finish removals and clear the previous map's pending restores and Catalog publications.
     * @param {Object} [options] Clearing policy.
     * @param {boolean} [options.preserveLocal=false] Keep device-owned layers when restoring a Catalog view.
     * @return {void}
     */
    clear({ preserveLocal = false } = {}) {
        this.finishLayerRemovals();
        this.recordIntent();
        for (const key of this.pendingPublications.keys()) {
            this.#invalidatePublication(key);
        }
        if (preserveLocal) {
            for (const record of [...this.records.values()]) {
                if (record.entry.item !== null) this.removeKey(record.entry.key);
            }
            this.view.setStatus("");
            this.render();
            return;
        }
        this.leafletLayers.clear();
        this.stack.clear();
        this.records.clear();
        this.presentationActiveKey = null;
        this.view.setStatus("");
        this.render();
    }

    /**
     * Rename a map layer without changing its source or requesting new data.
     * Annotation names continue to belong to their existing annotation editor.
     * @param {string} key Retained layer identity.
     * @param {string|null} name Custom display name, or null to use the source name.
     * @return {void}
     * @throws {TypeError|RangeError} If the name is invalid or the layer does not support this editor.
     */
    renameLayer(key, name) {
        const record = this.#requireRecord(key);
        if (record.entry.item === null && record.entry.sourceName === undefined) throw new TypeError("Use the layer editor to rename this layer.");
        const customName = normalizeCustomLayerName(name);
        record.entry.customName = customName;
        record.entry.label = customName ?? record.entry.sourceName ?? record.adapter.label(record.entry.item);
        record.adapter.nameChanged?.(record, record.entry.label);
        this.render({ key, action: "rename" });
        this.view.announceStatus?.(`Layer renamed to ${record.entry.label}.`);
    }

    /** Update a local layer's source name and group without replacing a user's custom name.
     * Missing or removed layers are ignored so late owner updates cannot restore them.
     * @param {string} key Retained local layer identity.
     * @param {{sourceName:string,group:Object}} presentation Current source name and grouping.
     * @return {void}
     */
    updateLocalPresentation(key, {sourceName, group}) {
        const record = this.records.get(key);
        if (!record || record.entry.item !== null || record.entry.sourceName === undefined) return;
        record.entry.sourceName = sourceName;
        record.entry.label = record.entry.customName ?? sourceName;
        record.entry.group = group;
        this.render();
    }

    /**
     * Rebuild a retained layer after its owner changes the source or publication.
     * Keep its row, appearance, visibility and drawing position.
     * @param {string} key Retained map-layer key.
     * @param {{keepPreviousFrame?:boolean,nameParts?:{sourceName:string,nameSuffix:string}}} [options] Update the name together with the new source. Optionally keep the previous frame while the new one draws.
     * @return {void}
     */
    replaceLayer(key, {keepPreviousFrame = false, nameParts} = {}) {
        const record = this.#requireRecord(key);
        if (nameParts) Object.assign(record.entry, nameParts);
        const retainFrame = this.leafletLayers.replace(key, this.#createLayer(record), {
            keepPreviousFrame, awaitingPublication: record.publication === null,
        });
        this.render(null, null, retainFrame);
    }

    /**
     * Build presentation-ready snapshots for the layer-list view.
     *
     * @return {Object[]} Retained layers in top-first order.
     */
    snapshots() {
        return this.stack.entries.map((entry) => {
            const record = this.#requireRecord(entry.key);
            const presentation = record.adapter.snapshot(record);
            return {
                ...entry,
                ...presentation,
                isCustom: entry.isCustom,
                ...(entry.group ? {group: entry.group} : {}),
                sourceName: entry.item === null ? entry.sourceName ?? null : record.adapter.label(entry.item),
                styleEditingEnabled: this.canEditStyle(),
                styleClipboard: this.#styleClipboardSnapshot(record),
                canAddView: entry.item !== null || record.canAddView === true,
                addingView: this.pendingAdditionalViews.has(entry.key),
                error: presentation.error ?? record.error,
            };
        });
    }

    /**
     * Show or clear a layer's tile warning without restarting rendering.
     * A grid failure uses the adapter message because only per-image recovery
     * offers the map's Retry missing tiles action.
     * @param {string} key Retained map-layer key; obsolete keys are ignored.
     * @param {import('./tile-recovery.js').MapTileStatus} status Current visible tile counts.
     * @return {void}
     */
    updateTileStatus(key, status) {
        const record = this.records.get(key);
        if (!record || this.destroyed) return;
        let error = null;
        if (status.phase === "error") {
            error = record.adapter.tileErrorMessage;
        } else if (status.failed > 0) {
            error = `${status.failed} map tile${status.failed === 1 ? "" : "s"} could not be loaded. Use Retry missing tiles on the map.`;
        }
        if (record.error === error) return;
        record.error = error;
        this.view.render(this.snapshots(), this.presentationActiveKey);
    }

    /**
     * Render and publish current retained-layer state.
     *
     * @param {{key:string,action:string}|null} [requestedFocus=null] Focus hint.
     * @param {string|null} [opacityKey=null] Retained key when only its opacity changed;
     * preserves row controls while still updating the complete rendering plan.
     * @param {boolean} [keepPreviousFrame=false] Keep the displayed frame during a same-variable date change.
     * @return {void}
     */
    render(requestedFocus = null, opacityKey = null, keepPreviousFrame = false) {
        for (const [key, label] of getLayerNamesWithSuffix(this.stack.entries)) {
            this.records.get(key).entry.label = label;
        }
        const layers = this.snapshots();
        if (this.removals.length) this.#positionRemovalCards();
        this.leafletLayers.render(
            layers.map(entry => {
                const record = this.#requireRecord(entry.key);
                const available = !record.ensurePublication && record.adapter.renderingAvailable?.(record) !== false;
                return {
                    key: entry.key,
                    label: entry.label,
                    available,
                    visible: entry.visible && available,
                    opacity: entry.opacity,
                    descriptor: record.publication === null ? null : record.adapter.renderDescriptor(record),
                    observation: entry.timeline ? {variable: entry.timeline.variable, time: entry.timeline.time,
                        intervalStart: entry.timeline.intervalStart, ...(entry.timeline.range ? {range: entry.timeline.range} : {})} : null,
                };
            }), {keepPreviousFrame}
        );
        this.view.render(layers, this.presentationActiveKey, requestedFocus, opacityKey);
        this.onLayersChange(layers, opacityKey === null ? null : { kind: "opacity", key: opacityKey });
    }

    /**
     * Switch between ordinary composite rendering and independent source grids.
     *
     * The independent strategy exists only for presentation modes such as the
     * browser's additive bivariate blend that cannot be represented by the
     * ordinary GeoServer composite contract.
     *
     * @param {string[]|null} selectedKeys Retained keys requiring independent
     * rendering, or null to restore ordinary composite rendering.
     * @return {void}
     */
    setIndividualRendering(selectedKeys) {
        this.leafletLayers.setIndividualRendering(selectedKeys);
    }

    /**
     * Permanently detach the controller and remove every retained layer.
     *
     * @return {void}
     */
    destroy() {
        if (this.destroyed) {
            return;
        }
        this.destroyed = true;
        this.clear();
        this.styleClipboard = null;
        this.pendingStylePastes.clear();
        this.view.unbind();
    }

    /** @return {number} Number of map-attached retained layers. */
    get visibleCount() {
        return this.stack.visibleCount;
    }

    /**
     * Count visible retained layers owned by one adapter.
     *
     * @param {MapLayerAdapter} adapter Owning dataset adapter.
     * @return {number} Visible owned-layer count.
     */
    visibleCountFor(adapter) {
        return this.stack.entries.filter(
            (entry) =>
                entry.visible &&
                this.#requireRecord(entry.key).adapter === adapter
        ).length;
    }

    /** @return {string|null} Stack-selected retained-layer key. */
    get activeKey() {
        return this.stack.activeKey;
    }

    /** @return {Object[]} Retained records in top-first order. */
    get retainedRecords() {
        return this.stack.entries.map((entry) => this.#requireRecord(entry.key));
    }

    /**
     * Publish and create one new record under concurrency controls.
     *
     * @param {Object} item Catalog Item.
     * @param {MapLayerAdapter} adapter Owning dataset adapter.
     * @param {string} key Stable layer key.
     * @param {number} generation Publication generation.
     * @param {number} showRequestSequence Activation intent sequence.
     * @param {LayerAddition} [addition] Presentation and ownership of the new view.
     * @return {Promise<Object|null>} Publication or null after invalidation or cancellation.
     * @throws {Error} Publication or construction failed.
     */
    async #publish(item, adapter, key, generation, showRequestSequence, addition) {
        const publication = await adapter.publish(item);
        if (
            this.destroyed || addition?.signal.aborted ||
            this.publicationGenerations.get(key) !== generation
        ) {
            return null;
        }
        const opacity = addition?.opacity === undefined ? publication.initialOpacity ?? 1
            : Math.min(addition.opacity, publication.initialOpacity || 1);
        const staged = this.#createStaged(
            item,
            adapter,
            publication,
            { visible: true, opacity, key }
        );
        if (adapter.initialFieldFormats) staged.record.fieldFormats = adapter.initialFieldFormats(item);
        const label = staged.record.entry.label;
        const previousActiveKey = this.stack.activeKey;
        const { entry } = this.stack.add(item, label, showRequestSequence);
        const shouldActivate =
            showRequestSequence === this.activationIntentSequence;
        if (!shouldActivate && previousActiveKey !== null) {
            this.stack.activate(previousActiveKey);
        }
        const { record, layer } = staged;
        record.entry = entry;
        this.records.set(key, record);
        try {
            this.stack.setOpacity(key, opacity);
            this.leafletLayers.add(key, layer, entry);
            this.#applyLeafletOrder();
            adapter.added?.(record);
            if (shouldActivate) {
                this.#activate(key);
            } else {
                this.render();
            }
        } catch (error) {
            this.leafletLayers.remove(key);
            this.records.delete(key);
            this.stack.remove(key);
            if (
                previousActiveKey !== null &&
                this.stack.get(previousActiveKey) !== null
            ) {
                this.#activate(previousActiveKey);
            } else {
                this.render();
            }
            throw error;
        }
        this.view.announceStatus(`${label} was added and is visible.`);
        this.render();
        addition?.onAdded(entry);
        return publication;
    }

    /**
     * Construct one neutral record and detached Leaflet layer.
     *
     * @param {Object} item Supported Catalog Item.
     * @param {MapLayerAdapter} adapter Feature-owned adapter.
     * @param {Object|null} publication Owner response or null for a deferred display.
     * @param {{visible:boolean,opacity:number,customName?:string|null,isCustom?:boolean,key:string,deferredStyle?:Object|null}} presentation Initial state, saved style, optional display name, layer kind and view identity.
     * @return {{key:string,record:Object,layer:Object}} Detached layer.
     */
    #createStaged(item, adapter, publication, presentation) {
        const { key } = presentation;
        const entry = {
            key,
            item,
            label: presentation.customName ?? adapter.label(item),
            customName: presentation.customName ?? null,
            isCustom: presentation.isCustom ?? false,
            retentionOrder: 1,
            visible: presentation.visible,
            opacity: presentation.opacity,
        };
        const record = {
            entry,
            adapter,
            publication,
            state: null,
            error: null,
        };
        record.state = adapter.createState({ entry, publication, item, deferredStyle: presentation.deferredStyle });
        if (publication === null) {
            /** @return {Promise<Object|null>} Shared publication for the first display or rendering edit. */
            record.ensurePublication = () => this.#publishRetained(record);
            // The row retains opacity and order until the first Leaflet layer exists.
            const layer = {
                /** @param {number} _opacity No tiles to fade yet. @return {void} */
                setOpacity(_opacity) {},
                /** @param {number} _index No tiles to order yet. @return {void} */
                setZIndex(_index) {},
            };
            return {key, record, layer};
        }
        return { key, record, layer: this.#createLayer(record) };
    }

    /** Construct a layer with the same tile-failure handling for every source.
     * @param {Object} record Owner adapter, stack entry and completed publication.
     * @return {Object} Detached Leaflet layer.
     */
    #createLayer(record) {
        const {adapter, entry: {key}} = record;
        const layer = adapter.createLayer(record, () => {
            if (this.leafletLayers.get(key) !== layer) return;
            if (this.leafletLayers.hasTileRecovery(key)) return;
            record.error = adapter.tileErrorMessage;
            this.render();
            adapter.tileError?.(record);
        });
        return layer;
    }

    /**
     * Activate without creating a second user-intent sequence.
     *
     * @param {string} key Stable layer key.
     * @param {{key:string,action:string}|null} [requestedFocus=null] Focus hint.
     * @return {Object} Activated record.
     */
    #activate(key, requestedFocus = null) {
        const record = this.#activateRecord(key);
        this.render(requestedFocus);
        return record;
    }

    /**
     * Release the previous layer's controls and activate the next layer before rendering the stack.
     * @param {string} key Retained layer key.
     * @return {Object} Activated record.
     */
    #activateRecord(key) {
        const record = this.#requireRecord(key);
        const previousRecord = this.records.get(this.presentationActiveKey);
        if (previousRecord && previousRecord !== record) {
            previousRecord.adapter.deactivate?.(previousRecord, record);
        }
        this.stack.activate(key);
        this.presentationActiveKey = key;
        record.adapter.activate?.(record);
        return record;
    }

    /** Apply stack order to every retained Leaflet layer. */
    #applyLeafletOrder() {
        this.leafletLayers.setOrder(
            this.stack.entries.map((entry) => entry.key)
        );
    }

    /**
     * Invalidate pending publication work for one key.
     *
     * @param {string} key Stable layer key.
     */
    #invalidatePublication(key) {
        this.publicationGenerations.set(
            key,
            (this.publicationGenerations.get(key) ?? 0) + 1
        );
        this.pendingPublications.delete(key);
        this.pendingAdapters.delete(key);
    }

    /**
     * Require one retained record.
     *
     * @param {string} key Stable layer key.
     * @return {Object} Retained record.
     * @throws {RangeError} If the key is unknown.
     */
    #requireRecord(key) {
        const record = this.records.get(key);
        if (record === undefined) {
            throw new RangeError(`Unknown retained map layer: ${key}`);
        }
        return record;
    }

    /**
     * Build neutral copy/paste presentation state for one retained record.
     *
     * Dataset-specific compatibility remains delegated to the target adapter.
     * Track completed layers against the captured copy so a late response cannot
     * mark a target as painted with a newer style.
     *
     * @param {Object} record Retained map-layer record.
     * @return {{canCopy:boolean,canPaste:boolean,pasting:boolean,pasted?:boolean,
     * pasteReason:string|null}} Presentation-ready clipboard availability.
     */
    #styleClipboardSnapshot(record) {
        const canCopy = typeof record.adapter.exportSavedState === "function";
        if (this.styleClipboard === null) {
            return Object.freeze({
                canCopy,
                canPaste: false,
                pasting: false,
                pasteReason: "Copy a layer style before pasting.",
            });
        }
        if (this.pendingStylePastes.has(record.entry.key)) {
            return Object.freeze({
                canCopy,
                canPaste: false,
                pasting: true,
                pasteReason: `Pasting style onto ${record.entry.label}.`,
            });
        }
        if (
            typeof record.adapter.applySavedState !== "function" ||
            typeof record.adapter.checkSavedStateCompatibility !== "function"
        ) {
            return Object.freeze({
                canCopy,
                canPaste: false,
                pasting: false,
                pasteReason: "Pasting styles is unavailable for this layer.",
            });
        }
        try {
            const reason = record.adapter.checkSavedStateCompatibility(
                record,
                this.styleClipboard.savedState
            );
            if (reason !== null && typeof reason !== "string") {
                throw new TypeError(
                    "Style compatibility must be null or a reason."
                );
            }
            return Object.freeze({
                canCopy,
                canPaste: reason === null,
                pasting: false,
                pasted: this.styleClipboard.pasted.has(record),
                pasteReason: reason,
            });
        } catch (error) {
            return Object.freeze({
                canCopy,
                canPaste: false,
                pasting: false,
                pasteReason: `Copied style is invalid: ${asErrorMessage(error)}`,
            });
        }
    }

    /**
     * Require the complete adapter contract.
     *
     * @param {MapLayerAdapter} adapter Candidate adapter.
     * @return {void}
     * @throws {TypeError} If a required method or message is absent.
     */
    #requireAdapter(adapter) {
        for (const method of [
            "label",
            "publish",
            "createState",
            "createLayer",
            "renderDescriptor",
            "snapshot",
        ]) {
            if (typeof adapter?.[method] !== "function") {
                throw new TypeError(`Map-layer adapter requires ${method}().`);
            }
        }
        if (
            typeof adapter.tileErrorMessage !== "string" ||
            adapter.tileErrorMessage.length === 0
        ) {
            throw new TypeError(
                "Map-layer adapter requires a tile-error message."
            );
        }
    }
}

/**
 * Return a user-facing message for one thrown value.
 *
 * @param {unknown} candidate Thrown value.
 * @return {string} Ordinary error message or a safe fallback.
 */
function asErrorMessage(candidate) {
    return candidate instanceof Error && candidate.message.length > 0
        ? candidate.message
        : "Style operation failed.";
}

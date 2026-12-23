/**
 * Own Catalog Add/Remove, Style, Zoom, and their per-Item action state.
 *
 * Assessment and publication requests belong to a Catalog Item's composite
 * identity. Pending actions retain busy presentation across selection changes,
 * while completed assessment metadata bridges only an overlapping refresh.
 */

import { getCatalogItemKey } from "./catalog-item-identity.js";
import { formatCatalogVisualizationReason, getCatalogVisualization } from "./catalog.js";

/** Scanner-owned rendering metadata on a vector Item's properties. */
const VECTOR_RENDERING_METADATA_KEY = "eolab:vector_rendering";

/**
 * Return whether two STAC Items have the same composite identity.
 *
 * @param {Object|null} first First Item.
 * @param {Object|null} second Second Item.
 * @return {boolean} Whether collection and Item identifiers match.
 */
export function catalogItemsMatch(first, second) {
    return first !== null && second !== null &&
        first.collection === second.collection && first.id === second.id;
}

/** Retain vector assessments until a refreshed equivalent Item consumes one. */
export class CatalogVectorAssessmentCache {
    /** Create an empty completed-assessment cache. */
    constructor() {
        this.assessments = new Map();
    }

    /**
     * Record one completed assessment under its requested Item identity.
     *
     * The originally requested instance is updated immediately. The retained
     * response remains available if a Catalog refresh has already replaced it
     * with an equivalent Item instance.
     *
     * @param {Object} requestedItem Item instance sent for assessment.
     * @param {Object} assessedItem Assessment response returned by the backend.
     * @return {void}
     */
    record(requestedItem, assessedItem) {
        const key = getCatalogItemKey(requestedItem);
        const vectorMetadata =
            assessedItem.properties?.[VECTOR_RENDERING_METADATA_KEY];
        if (vectorMetadata === undefined) {
            throw new TypeError(
                "Completed vector assessments require rendering metadata."
            );
        }
        Object.assign(requestedItem, assessedItem);
        this.assessments.set(key, vectorMetadata);
    }

    /**
     * Hydrate missing rendering metadata for an Item with the same identity.
     *
     * An Item that already carries rendering metadata under the completed
     * assessment's policy is authoritative, so it consumes the cache unchanged.
     * Metadata under an obsolete policy is replaced by the current assessment.
     *
     * @param {Object} item Catalog Item to hydrate.
     * @return {boolean} Whether a completed assessment matched the Item.
     */
    apply(item) {
        const key = getCatalogItemKey(item);
        const assessment = this.assessments.get(key);
        if (assessment === undefined) {
            return false;
        }
        const currentMetadata = item.properties?.[VECTOR_RENDERING_METADATA_KEY];
        if (
            currentMetadata?.policy === assessment.policy
        ) {
            this.assessments.delete(key);
            return false;
        }
        item.properties[VECTOR_RENDERING_METADATA_KEY] = assessment;
        this.assessments.delete(key);
        return true;
    }

    /**
     * Discard results from assessments completed before a new Catalog request.
     *
     * @return {void}
     */
    clear() {
        this.assessments.clear();
    }
}

/** Own the currently running assessment or publication for each Catalog Item. */
export class CatalogMapActionRegistry {
    /** Create an empty pending-action registry. */
    constructor() {
        this.actions = new Map();
    }

    /**
     * Begin one action under the selected Item's composite identity.
     *
     * @param {Object} item Selected Catalog Item.
     * @param {string} buttonText In-progress action label.
     * @param {string} statusText In-progress status explanation.
     * @return {{item:Object,key:string,buttonText:string,statusText:string}}
     * Identity token required to finish this action.
     * @throws {Error} If the Item already owns an in-flight action.
     */
    begin(item, buttonText, statusText) {
        const key = getCatalogItemKey(item);
        if (this.actions.has(key)) {
            throw new Error(`Catalog map action is already pending: ${key}`);
        }
        const action = { item, key, buttonText, statusText };
        this.actions.set(key, action);
        return action;
    }

    /**
     * Return the action running for one Item.
     *
     * @param {Object} item Catalog Item to inspect.
     * @return {{item:Object,key:string,buttonText:string,statusText:string}|null}
     * Matching action, or null when the Item has no pending action.
     */
    get(item) {
        return this.actions.get(getCatalogItemKey(item)) ?? null;
    }

    /**
     * Finish the action only when its token still owns that Item identity.
     *
     * @param {{key:string}} action Token returned by begin.
     * @return {boolean} Whether this action was removed.
     */
    finish(action) {
        if (this.actions.get(action.key) !== action) {
            return false;
        }
        this.actions.delete(action.key);
        return true;
    }
}

/** @typedef {{key:string,label:string,visible:boolean,position:number}} CatalogCopy Retained copy in drawing order. */

/**
 * State consumed by Catalog result rows and the separate inspector view.
 * @typedef {Object} CatalogMapActionState
 * @property {{kind:"raster"|"vector",metadata:Object|undefined}|null} visualization Current rendering assessment.
 * @property {boolean} supported Whether the Item has a map visualization adapter.
 * @property {boolean} retained Whether the Item is in Map layers, even if hidden.
 * @property {CatalogCopy[]} copies Matching layers, including hidden copies.
 * @property {boolean} canRemove Whether the viewer can remove a copy.
 * @property {boolean} canZoom Whether the Item has usable map bounds.
 * @property {boolean} canStyle Whether the visitor can edit this retained Item's appearance.
 * @property {{item:Object,key:string,buttonText:string,statusText:string}|null} pendingAction In-flight action for this composite identity.
 * @property {{message:string,isError:boolean,retryMap:boolean,retained:boolean}|null} feedback Outcome matching current map membership.
 */

/** Manage Catalog map actions without owning selection, DOM, or map controllers. */
export class CatalogMapActions {
    #pending = new CatalogMapActionRegistry();
    #assessments = new CatalogVectorAssessmentCache();
    /** @type {Map<string, {message:string,isError:boolean,retryMap:boolean,retained:boolean}>} */
    #feedback = new Map();
    /** @type {Map<string, CatalogCopy[]>} Latest layer summaries supplied by composition. */
    #copies = new Map();

    /**
     * Connect existing publication and presentation commands through composition.
     *
     * Callbacks run synchronously in the documented order except prepare/show.
     * The owner never captures the selected Item; onPrepared/onRemoved must use
     * the current selection when coordinating inspector metadata and analysis.
     *
     * @param {Object} commands Narrow commands supplied by browser composition.
     * @param {boolean} commands.allowRemoval Whether this workspace permits removing layers.
     * @param {(item:Object)=>Promise<Object>} commands.prepare Assess a vector or pass through a raster.
     * @param {(item:Object,addition?:import("./map-layers/controller.js").LayerAddition)=>Promise<Object|null>} commands.show Publish a prepared Item or return null on cancellation.
     * @param {(key:string)=>boolean} commands.remove Remove this exact copy with Undo and report success.
     * @param {(item:Object|null)=>number[][]|null} commands.getBounds Read usable map corners.
     * @param {(key:string)=>void} commands.openStyle Open the editor for this copy.
     * @param {()=>boolean} [commands.canEditStyle] Whether the map permits user style changes.
     * @param {(bounds:number[][])=>void} commands.zoomToBounds Fit the viewport using existing map options.
     * @param {(item:Object,visualization:{kind:"raster"|"vector",metadata:Object|undefined}|null)=>void} commands.onPrepared Refresh matching selected details after assessment, before publication.
     * @param {(item:Object,kind:"raster"|"vector")=>void} commands.onRemoved Preserve selected analysis after removal, before feedback.
     * @param {()=>void} commands.onChange Refresh rows and inspector from their current Items.
     */
    constructor(commands) {
        this.commands = commands;
    }

    /**
     * Index the current top-first layer list once for all loaded results.
     * Temporal layers refer to the dataset through their information Item.
     * @param {Array<{item:?Object,informationItem?:Object,key:string,label:string,visible:boolean}>} layers Layer snapshots.
     * @return {void}
     */
    setLayers(layers) {
        this.#copies.clear();
        layers.forEach(({item, informationItem, key, label, visible}, index) => {
            const source = informationItem ?? item;
            if (!source) return;
            const identity = getCatalogItemKey(source);
            if (!this.#copies.has(identity)) this.#copies.set(identity, []);
            this.#copies.get(identity).push({key, label, visible, position: index + 1});
        });
    }

    /**
     * Describe one Item's action without selecting it or changing map membership.
     *
     * Feedback expires when external removal/restoration changes membership.
     * @param {Object|null} item Catalog Item or no inspector selection.
     * @return {CatalogMapActionState} Current state for row or inspector projection.
     */
    state(item) {
        const visualization = getCatalogVisualization(item);
        const key = item === null ? null : getCatalogItemKey(item);
        const copies = this.#copies.get(key) ?? [];
        const retained = copies.length > 0;
        let feedback = this.#feedback.get(key) ?? null;
        if (feedback !== null && feedback.retained !== retained) {
            this.#feedback.delete(key);
            feedback = null;
        }
        return {
            visualization, supported: visualization !== null, retained, copies,
            canRemove: retained && this.commands.allowRemoval,
            canZoom: this.commands.getBounds(item) !== null,
            canStyle: retained && (this.commands.canEditStyle?.() ?? true),
            pendingAction: item === null ? null : this.#pending.get(item),
            feedback,
        };
    }

    /**
     * Hydrate a refreshed or selected Item from an overlapping vector assessment.
     * @param {Object} item Current Catalog Item instance.
     * @return {boolean} Whether matching cached metadata was applied.
     */
    applyAssessment(item) {
        return this.#assessments.apply(item);
    }

    /**
     * Discard completed feedback and assessments when a Catalog search starts.
     *
     * Pending actions survive and can update replacement rows with the same
     * composite identity. Search owns replacing the views; this does not notify.
     * @return {void}
     */
    clearTransientState() {
        this.#assessments.clear();
        this.#feedback.clear();
    }

    /**
     * Remove the named copy, keeping the selected dataset available for analysis.
     * @param {Object} item Catalog source.
     * @param {string} key Captured layer key, independent of drawing order.
     * @return {void}
     */
    remove(item, key) {
        const {visualization, copies, canRemove, pendingAction} = this.state(item);
        if (!visualization || !canRemove || pendingAction) return;
        const copy = copies.find(layer => layer.key === key);
        if (!copy) return;
        if (!this.commands.remove(key)) {
            this.#setFeedback(item, `Couldn’t remove “${copy.label}”. Check Map layers.`, true);
            return;
        }
        this.commands.onRemoved(item, visualization.kind);
        this.#setFeedback(item, `“${copy.label}” was removed from the map.`);
    }

    /**
     * Add an available Item once. If another route adds it first, keep that copy.
     * Assessment updates matching details before publication. Failed requests
     * leave the action available for another attempt.
     * @param {Object|null} item Item requested by a row, inspector or source link.
     * @param {import("./map-layers/controller.js").LayerAddition} [addition] Track a new view and cancel stale preparation.
     * @return {Promise<void>} Completion after feedback and pending cleanup.
     */
    async add(item, addition) {
        const {visualization, retained, pendingAction: existingAction} = this.state(item);
        const access = item?.properties?.["eolab:license-access"];
        if (!visualization || retained || existingAction || (access && !access.allowed?.view)) return;

        this.#feedback.delete(getCatalogItemKey(item));
        const pendingAction = this.#pending.begin(
            item,
            "Adding…", "Adding layer…"
        );
        this.commands.onChange();
        try {
            const preparedItem = await this.commands.prepare(item);
            if (addition?.signal.aborted || this.#copies.has(pendingAction.key)) return;
            if (visualization.kind === "vector") {
                this.#assessments.record(item, preparedItem);
            }
            const currentVisualization = getCatalogVisualization(preparedItem);
            this.commands.onPrepared(item, currentVisualization);
            if (currentVisualization?.kind === "vector" &&
                currentVisualization.metadata?.eligible !== true) {
                this.#setFeedback(item, formatCatalogVisualizationReason(
                    item, currentVisualization.metadata?.reason
                ) || "Can’t display this layer.", true);
                return;
            }
            const publication = await this.commands.show(preparedItem, addition);
            if (publication === null) return;
            this.#setFeedback(item, `Added ${publication.entry?.label || item.properties?.title || item.id} to the map.`);
        } catch (error) {
            if (addition?.signal.aborted) return;
            this.#setFeedback(item, formatCatalogVisualizationReason(
                item, error.message
            ), true, true);
        } finally {
            if (this.#pending.finish(pendingAction)) this.commands.onChange();
        }
    }

    /**
     * Open style for the chosen copy while it still belongs to the source.
     * @param {Object|null} item Catalog source.
     * @param {string} key Chosen layer key.
     * @return {void}
     */
    style(item, key) {
        const {canStyle, pendingAction, copies} = this.state(item);
        if (canStyle && !pendingAction && copies.some(layer => layer.key === key)) {
            this.commands.openStyle(key);
        }
    }

    /**
     * Fit the source extent while the requested layer is still on the map.
     * @param {Object|null} item Catalog source.
     * @param {string} [key] Specific copy for a copy-scoped command.
     * @return {boolean} Whether usable retained Item bounds were fitted.
     */
    zoom(item, key) {
        const bounds = this.commands.getBounds(item);
        if (!bounds || !item || this.#pending.get(item)) return false;
        const copies = this.#copies.get(getCatalogItemKey(item));
        if (!copies?.some(copy => key === undefined || copy.key === key)) return false;
        this.commands.zoomToBounds(bounds);
        return true;
    }

    /**
     * Record an outcome tied to current membership and refresh its presentation.
     * @param {Object} item Item whose action completed.
     * @param {string} message Accessible result or error text.
     * @param {boolean} [isError=false] Whether to display failure feedback.
     * @param {boolean} [retryMap=false] The display request failed after a supported action.
     * @return {void}
     */
    #setFeedback(item, message, isError = false, retryMap = false) {
        this.#feedback.set(getCatalogItemKey(item), {
            message, isError, retryMap, retained: this.#copies.has(getCatalogItemKey(item)),
        });
        this.commands.onChange();
    }
}

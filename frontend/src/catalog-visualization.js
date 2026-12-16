/** Prepare catalog datasets and add or remove their raster and vector map layers. */

import { getCatalogVisualization } from "./catalog.js";
import { assessCatalogVector, getVectorFilterExtent } from "./vector/api.js";
import { needsSourceLayerForSelection, vectorSelectionsEqual } from "./selected-area.js";
import { EMPTY_VECTOR_FILTER, vectorFilterSummary } from "./vector/filter.js";

/** @type {string} Reader contract whose admitted vector assessments can be reused for publication. */
const VECTOR_READER_CONTRACT = "geoserver-3.0.1-geotools-35.1-vector-v1";

/** Select the raster or vector adapter used to prepare and display a catalog dataset. */
export class CatalogVisualizationCoordinator {
    /**
     * Connect catalog visualization to the raster viewer and vector layer adapter.
     *
     * @param {Object} rasterViewer Raster-owned map and analysis boundary.
     * @param {Object} mapLayerController Neutral retained-layer controller.
     * @param {Object} vectorMapLayerAdapter Focused vector map-layer adapter.
     * @param {(item:Object)=>Promise<Object>} [assessVector=assessCatalogVector]
     * Vector assessment boundary.
     */
    constructor(
        rasterViewer,
        mapLayerController,
        vectorMapLayerAdapter,
        assessVector = assessCatalogVector
    ) {
        this.rasterViewer = rasterViewer;
        this.mapLayerController = mapLayerController;
        this.vectorMapLayerAdapter = vectorMapLayerAdapter;
        this.assessVector = assessVector;
    }

    /**
     * Return the supported kind and current preparation metadata for one Item.
     *
     * @param {Object|null} item Selected STAC Item.
     * @return {{kind:"raster"|"vector",metadata:Object|undefined}|null}
     * Visualization descriptor or null when unsupported.
     */
    describe(item) {
        return getCatalogVisualization(item);
    }

    /**
     * Reuse admitted display support, assessing vectors that need a current decision.
     *
     * Current eligible vector assessments describe immutable admitted sources.
     * Missing, obsolete or ineligible assessments still use the server workflow.
     * Rasters pass through without a vector assessment request.
     *
     * @param {Object} item Selected supported STAC Item.
     * @return {Promise<Object>} Prepared Item with reusable or refreshed assessment.
     * @throws {TypeError} If the Item has no visualization adapter.
     */
    prepare(item) {
        const descriptor = this.#requireDescriptor(item);
        const assessment = descriptor.metadata;
        return descriptor.kind === "raster" || (
            assessment?.eligible === true &&
            assessment.reader_contract === VECTOR_READER_CONTRACT
        )
            ? Promise.resolve(item)
            : this.assessVector(item);
    }

    /**
     * Add a dataset to Map layers, opening its first view for a temporal raster.
     *
     * @param {Object} item Selected supported and prepared STAC Item.
     * @param {import("./map-layers/controller.js").LayerAddition} [addition] Options for a new view only.
     * @return {Promise<Object|null>} Publication, retained temporal record or null after cancellation.
     * @throws {TypeError} If the Item has no visualization adapter.
     * @throws {Error} Publication or layer construction failed.
     */
    show(item, addition) {
        const descriptor = this.#requireDescriptor(item);
        if (descriptor.metadata?.temporal) {
            if (!addition) return this.rasterViewer.showTemporal(item);
            return this.rasterViewer.showTemporal(item, null, {
                opacity: addition.opacity, isCurrent: () => !addition.signal.aborted,
            }).then(record => {
                if (record) addition.onAdded(record.entry);
                return record;
            });
        }
        return descriptor.kind === "raster"
            ? this.rasterViewer.show(item, addition)
            : this.mapLayerController.show(item, this.vectorMapLayerAdapter, addition);
    }

    /**
     * Show a Catalog area in Map layers and return the selected features’ WGS84 zoom bounds.
     * Field conditions stay on the view. A lasso, feature pick or map-specific intersection
     * zooms to its captured features while showing the full source layer.
     * Reuse a matching map view with its existing appearance. Prepare other selections off-map
     * so a canceled request or filter failure cannot leave an unfiltered layer behind.
     * @param {Object} item Current Catalog Item fetched for the selection.
     * @param {Object} selection Catalog collection, item, asset, native layer and captured feature filter.
     * @param {AbortSignal} signal Cancels a superseded addition before it changes the map.
     * @param {typeof getVectorFilterExtent} [getExtent] Find the bounds of the selected original features.
     * @return {Promise<number[]>} West, south, east and north of the selected polygons.
     * @throws {Error} If access, rendering, filter application or the extent lookup fails, or the request is canceled.
     */
    async showVectorSelection(item, selection, signal, getExtent = getVectorFilterExtent) {
        const binding = item.properties?.["eolab:vector_source"];
        if (item.collection !== selection.collectionId || item.id !== selection.itemId ||
            binding?.asset_key !== selection.assetKey || binding.layer_name !== selection.layerName) {
            throw new Error("The chosen area no longer matches its Catalog layer.");
        }
        const {filter} = selection;
        const useFullSourceLayer = needsSourceLayerForSelection(filter);
        const mapFilter = useFullSourceLayer || !filter.rules.length ? EMPTY_VECTOR_FILTER : filter;
        const mapSelection = {...selection, filter: mapFilter};
        const adapter = this.vectorMapLayerAdapter, layers = this.mapLayerController;
        const filtered = filter.enabled && filter.rules.length > 0;
        const extent = filtered || useFullSourceLayer ? await getExtent(selection, filter, signal) : null;
        signal.throwIfAborted();
        if (extent && !extent.bbox) throw new Error("No features match the chosen area.");
        /** Find the topmost map view of the same source, fields and predicate. @return {Object|undefined} Matching vector record. */
        const matchingView = () => layers.retainedRecords.find(record => {
            if (record.adapter !== adapter || record.entry.item?.id !== item.id || record.entry.item.collection !== item.collection ||
                (!record.ensurePublication && !adapter.renderingAvailable(record))) return false;
            const current = adapter.exportFilterState(record);
            if (current.rules.some(rule => rule.operator === "intersects" && !rule.source)) return false;
            return vectorSelectionsEqual({...adapter.describeSource(record).selection, filter: current.rules.length ? current : EMPTY_VECTOR_FILTER}, mapSelection);
        });
        let record = matchingView();
        if (!record) {
            const prepared = await this.prepare(item);
            signal.throwIfAborted();
            const assessment = this.describe(prepared)?.metadata;
            if (!assessment?.eligible) throw new Error(assessment?.reason || "This area is unavailable for map display.");
            const independentView = mapFilter.rules.length > 0 || layers.contains(item);
            const label = mapFilter.enabled && mapFilter.rules.length ? adapter.label(prepared) + " · " + vectorFilterSummary(mapFilter) : null;
            const staged = await this.stage(prepared, {visible: true, opacity: 1,
                ...(independentView ? {key: `local:view:${crypto.randomUUID()}`} : {}),
                customName: label && [...label].slice(0, 160).join("")});
            /** Stop an unfinished server filter for this detached layer. @return {void} */
            const cancelFilter = () => adapter.cancelPendingFilter(staged.record);
            signal.addEventListener("abort", cancelFilter, {once: true});
            try {
                signal.throwIfAborted();
                staged.record.fieldFormats = adapter.initialFieldFormats(prepared);
                if (selection.calculatedFields?.length) {
                    await adapter.restoreCalculatedFields(staged.record, selection.calculatedFields, signal);
                    if (!adapter.renderingAvailable(staged.record)) throw new Error("The layer’s calculated fields could not be displayed.");
                }
                if (mapFilter.rules.length) await adapter.applyFilterState(staged.record, mapFilter);
                signal.throwIfAborted();
                record = matchingView();
                if (!record) {
                    layers.restoreStagedLayer(staged, 0);
                    return extent?.bbox ?? staged.record.publication.bbox;
                }
            } finally {
                signal.removeEventListener("abort", cancelFilter);
                if (layers.getRecord(staged.key) !== staged.record) {
                    adapter.discardStaged(staged.record);
                    staged.layer.remove?.();
                }
            }
        }
        if (record.ensurePublication) {
            if (!await record.ensurePublication()) throw new DOMException("Cancelled", "AbortError");
            signal.throwIfAborted();
        }
        if (!record.entry.visible) layers.setVisible(record.entry.key, true);
        return extent?.bbox ?? record.publication.bbox;
    }

    /**
     * Prepare a detached Catalog layer, optionally deferring a hidden view's publication.
     *
     * @param {Object} item Supported and prepared Catalog Item.
     * @param {{visible:boolean,opacity:number,customName?:string|null,key?:string,isCustom?:boolean,deferredStyle?:Object,savedStyle?:Object}} presentation Initial neutral
     * visibility, opacity, optional map-specific name and independent view key.
     * savedStyle identifies the appearance about to be restored on a visible view.
     * isCustom marks a user-created Custom layer; omitted or false identifies an ordinary Catalog dataset.
     * @return {Promise<{key:string,record:Object,layer:Object}>} Detached layer
     * prepared by the owning raster or vector adapter.
     * @throws {TypeError} If the Item has no visualization adapter.
     */
    stage(item, presentation) {
        const descriptor = this.#requireDescriptor(item);
        return descriptor.kind === "raster"
            ? this.rasterViewer.stage(item, presentation)
            : this.mapLayerController.stage(
                item,
                this.vectorMapLayerAdapter,
                presentation
            );
    }

    /**
     * Restore a removed Catalog layer using a fresh Item and the existing publication, style and filter boundaries.
     * Nothing attaches until every saved setting has been applied successfully.
     * @param {import("./map-layers/controller.js").RemovedMapLayer} snapshot Removed layer data, including Catalog identity and presentation.
     * @param {(identity:{collection:string,id:string})=>Promise<Object>} getItem Exact Catalog lookup supplied by composition.
     * @param {()=>boolean} isCurrent Whether this Undo attempt still applies.
     * @return {Promise<void>} Completion after the layer is attached.
     * @throws {Error} If publication or settings fail, Undo was superseded, or the layer was re-added.
     */
    async restoreRemovedLayer(snapshot, getItem, isCurrent) {
        let staged = null;
        try {
            const item = await this.prepare(await getItem(snapshot.item));
            if (!isCurrent()) throw new Error("Layer restoration was superseded.");
            staged = await this.stage(item, snapshot);
            const { record } = staged;
            record.entry.label = snapshot.label;
            if (snapshot.calculatedFields?.length) await record.adapter.restoreCalculatedFields(record, snapshot.calculatedFields);
            if (record.adapter.restoreSavedState) await record.adapter.restoreSavedState(record, snapshot.style);
            else await record.adapter.applySavedState(record, snapshot.style);
            if (Object.hasOwn(snapshot, "filter")) await record.adapter.applyFilterState(record, snapshot.filter);
            if (!isCurrent()) throw new Error("Layer restoration was superseded.");
            this.mapLayerController.restoreStagedLayer(staged, snapshot.index);
        } catch (error) {
            if (staged) {
                staged.record.adapter.discardStaged?.(staged.record);
                staged.layer.remove?.();
            }
            throw error;
        }
    }

    /**
     * Return whether a Catalog layer or any view of a temporal dataset is retained.
     *
     * @param {Object} item Catalog STAC Item.
     * @return {boolean} Whether the Item is retained.
     */
    contains(item) {
        if (this.describe(item)?.metadata?.temporal) return this.rasterViewer.containsTemporal(item);
        return this.mapLayerController.contains(item);
    }

    /**
     * Describe the topmost matching Catalog layer or temporal view before removal.
     * @param {Object} item Catalog source identity.
     * @return {{key:string,label:string,count:number}|null} Target and matching view count, or null when absent.
     */
    removalTarget(item) {
        return this.describe(item)?.metadata?.temporal
            ? this.rasterViewer.temporalRemovalTarget(item)
            : this.mapLayerController.removalTarget(item);
    }

    /**
     * Remove the topmost retained view of a Catalog dataset.
     *
     * @param {Object} item Retained Catalog STAC Item.
     * @param {boolean} [allowUndo=false] Whether this is an explicit user removal.
     * @return {void}
     */
    remove(item, allowUndo = false) {
        if (this.describe(item)?.metadata?.temporal) {
            this.rasterViewer.removeTemporal(item, allowUndo);
            return;
        }
        if (allowUndo) {
            const key = this.mapLayerController.findLayerKey(item);
            if (key !== null) this.mapLayerController.removeWithUndo(key);
        } else this.mapLayerController.remove(item);
    }

    /**
     * Clear Catalog layers and raster interactions, preserving local layers.
     *
     * @return {void}
     */
    clear() {
        this.rasterViewer.clear();
        this.mapLayerController.clear({ preserveLocal: true });
    }

    /**
     * Return a user-facing dataset noun for one supported Item.
     *
     * @param {Object} item Supported Catalog STAC Item.
     * @return {"raster"|"vector layer"} Dataset noun.
     */
    noun(item) {
        return this.#requireDescriptor(item).kind === "raster"
            ? "raster"
            : "vector layer";
    }

    /**
     * Require one supported visualization descriptor.
     *
     * @param {Object} item Candidate Catalog STAC Item.
     * @return {{kind:"raster"|"vector",metadata:Object|undefined}}
     * Supported descriptor.
     * @throws {TypeError} If no owned visualization adapter exists.
     */
    #requireDescriptor(item) {
        const descriptor = this.describe(item);
        if (descriptor === null) {
            throw new TypeError("Catalog Item has no map visualization adapter.");
        }
        return descriptor;
    }
}

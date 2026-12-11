/** Bind spatial conditions to the selected map view and its currently applied filter. */
import { EMPTY_VECTOR_FILTER } from "./filter.js";
import { viewFilter, waitingForPolygonLayer } from "../selected-area.js";


/** Send an authorized original-source intersection request.
 * @param {"map"|"drawings"} operation Map filter or committed drawing membership.
 * @param {Object} body Captured path-free target and polygon source.
 * @param {AbortSignal} [signal] Aborts superseded map work.
 * @return {Promise<Object|number[]>} Map publication and counts, or matching drawing positions.
 * @throws {Error} When a source is unavailable or the comparison fails.
 */
export async function applySpatialFilter(operation, body, signal) {
    const response = await fetch(`/api/vector-filters/${operation}`, {method: "POST", credentials: "same-origin", cache: "no-store", signal,
        headers: {"Content-Type": "application/json", "X-EOLab-Processing": "1", "X-EOLab-Uploads": "1"}, body: JSON.stringify(body)});
    const result = await response.json();
    if (!response.ok) throw new Error(typeof result.detail === "string" ? result.detail : "Could not apply the polygon filter.");
    return result;
}

/** Identify selected features at the last saved revision of a linked drawing.
 * @param {{id:string,revision:number,pending:boolean}} source Linked editor revision.
 * @param {string[]} featureIds Selected polygon IDs in source order.
 * @return {Object} Private, revision-bound polygon selection.
 * @throws {Error} If the selected edits are still being saved.
 */
function savedDrawingSelection({id, revision, pending}, featureIds) {
    if (pending) throw new Error("Save the drawing changes before using this layer as a filter.");
    return {kind: "drawing", polygonArea: {drawingLayerId: id, revision, featureIds}};
}

/** Read the current source of a map condition, including hidden and duplicated polygon views. */
export class SpatialFilterViews {
    /** @param {Object} options Dependencies supplied by browser composition.
     * @param {()=>Object[]} options.layers Eligible polygon views with stable IDs.
     * @param {(polygons:Object[])=>Promise<Object>} options.upload Save an exact committed drawing as a private input.
     * @param {(polygons:Object[],filter:Object)=>Object[]} options.drawingGeometry Select committed drawing polygons in source order.
     * @param {(id:string)=>Promise<void>} options.discard Release an obsolete private drawing input.
     * @param {()=>void} options.refresh Reapply active filters when a device-only input needs renewal.
     */
    constructor({layers, upload, drawingGeometry, discard, refresh}) {
        Object.assign(this, {layers, upload, drawingGeometry, discard, refresh});
        this.drawings = new Map();
        this.stagedBoundaries = new Map();
        this.followed = new Map();
    }

    /** Reference selected polygons at their saved revision, or upload a device-only drawing.
     * @param {Object} layer A committed drawing view.
     * @param {Object} filter Current filter, or all polygons for a drawing target.
     * @return {Promise<Object>} Reference to the selected drawing features, including an empty view.
     * @throws {Error} If the device polygons could not be saved for the comparison.
     */
    async drawing(layer, filter) {
        if (layer.drawingSource) return savedDrawingSelection(layer.drawingSource, layer.selectedIds(filter));
        const polygons = this.drawingGeometry(layer.polygons, filter);
        if (!polygons.length) return {kind: "drawing", polygonArea: null};
        const key = JSON.stringify([layer.key, filter === EMPTY_VECTOR_FILTER]);
        const signature = JSON.stringify(polygons);
        let entry = this.drawings.get(key);
        if (entry?.signature !== signature || Date.now() >= entry.renewAt) {
            const previous = entry;
            entry = {signature, pending: this.upload(polygons), renewAt: Date.now() + 23 * 60 * 60 * 1000};
            this.drawings.set(key, entry);
            try {
                entry.reference = (await entry.pending).polygonArea;
                this.stagedBoundaries.set(entry.reference.id, {sha256: entry.reference.sha256, signature, name: layer.label});
            }
            catch (error) { if (this.drawings.get(key) === entry) this.drawings.delete(key); throw error; }
            if (this.drawings.get(key) === entry) {
                clearTimeout(previous?.timer);
                entry.timer = setTimeout(() => {
                    if (this.drawings.get(key) !== entry) return;
                    this.drawings.delete(key);
                    this.followed.clear();
                    this.refresh();
                }, Math.max(0, entry.renewAt - Date.now()));
            }
            if (previous) void previous.pending.then(area => this.discard(area.polygonArea.id)).catch(() => {});
        }
        return {kind: "drawing", polygonArea: (await entry.pending).polygonArea};
    }

    /** Copy the exact device polygons behind a map preview for a model submission.
     * @param {{id:string,sha256:string}} reference Opaque input from an applied spatial filter.
     * @return {{name:string,polygons:Object[]}|null} Detached layer name and boundaries, or null for a source outside map staging.
     */
    readStagedBoundary(reference) {
        const boundary = this.stagedBoundaries.get(reference.id);
        return boundary && boundary.sha256 === reference.sha256 ? {name: boundary.name, polygons: JSON.parse(boundary.signature)} : null;
    }

    /** Release device geometry when it has left both the preview cache and every applied filter.
     * @param {Object[]} targets Current map targets with their applied and requested filters.
     * @return {void}
     */
    releaseUnusedBoundaries(targets) {
        if (!this.stagedBoundaries.size) return;
        const used = new Set(Array.from(this.drawings.values(), entry => entry.reference?.id));
        const filters = targets.map(target => target.appliedFilter ?? target.filter);
        while (filters.length) {
            const filter = filters.pop();
            if (!filter?.enabled) continue;
            for (const {source} of filter.rules) {
                if (source?.polygonArea?.id) used.add(source.polygonArea.id);
                if (source?.filter) filters.push(source.filter);
            }
        }
        for (const id of this.stagedBoundaries.keys()) if (!used.has(id)) this.stagedBoundaries.delete(id);
    }

    /** Match committed features in source order, including other contributors in the same layer.
     * @param {Object} layer Detached drawing view being filtered.
     * @param {Object} filter Bound field and spatial conditions.
     * @param {()=>boolean} isCurrent Whether this edit still owns the result.
     * @param {AbortSignal} [signal] Cancel an interactive lasso request in flight.
     * @return {Promise<string[]>} IDs matched in the completed requests.
     * @throws {Error} If a comparison fails or a linked revision is unavailable.
     */
    async matchingDrawingIds(layer, filter, isCurrent, signal) {
        const matches = [];
        let start = 0;
        while (start < layer.polygons.length && isCurrent()) {
            let end = start, coordinates = 0;
            // Each request shares the polygon count and coordinate limits of PolygonSummaryInput.
            while (end < layer.polygons.length && end - start < 500) {
                const count = layer.polygons[end].vertices.length + 1;
                if (end > start && coordinates + count > 100000) break;
                coordinates += count;
                end++;
            }
            const polygons = layer.polygons.slice(start, end);
            const target = layer.drawingSource ? savedDrawingSelection(layer.drawingSource, polygons.map(polygon => polygon.id))
                : {polygons: this.drawingGeometry(polygons, EMPTY_VECTOR_FILTER)};
            const properties = polygons.map(({name, note}) => ({name, note}));
            const positions = await applySpatialFilter("drawings", {target, filter, properties}, signal);
            for (const index of positions) matches.push(polygons[index].id);
            start = end;
        }
        return matches;
    }

    /** Capture each chosen view's applied filter and reject references back to the target.
     * @param {string} key Target map-layer key.
     * @param {Object} filter Logical editor rules, including chosen polygon-view IDs.
     * @param {Object[]} [views] Polygon views captured for this edit.
     * @param {Set<string>} [ancestors] View keys on the current chain.
     * @return {Promise<Object>} Portable predicate with immutable original-source descriptors.
     * @throws {Error} If a chosen view disappeared or creates a circular filter.
     */
    async bind(key, filter, views = this.layers(), ancestors = new Set()) {
        if (!filter.enabled) return waitingForPolygonLayer(viewFilter(filter));
        if (ancestors.has(key)) throw new Error("Choose a polygon layer whose filter does not refer back to this layer.");
        const path = new Set(ancestors).add(key);
        const rules = [];
        for (const rule of filter.rules) {
            if (rule.operator !== "intersects") { rules.push(rule); continue; }
            const layer = views.find(view => view.id === rule.layerId);
            if (!layer) throw new Error("The polygon layer is unavailable. Choose another layer.");
            const current = await this.bind(layer.key, layer.filter, views, path);
            const source = layer.selection ? {...layer.selection, filter: current} : await this.drawing(layer, layer.filter);
            if (!layer.selection && current.enabled && current.rules.some(condition => condition.operator === "intersects")) source.filter = current;
            rules.push({operator: "intersects", layerId: layer.id, source});
        }
        return {enabled: filter.enabled, match: filter.match, rules};
    }

    /** Remember the inputs to a comparison so redraws only reapply it when a source changes.
     * @param {string} key Target map-layer key.
     * @param {Object} filter Applied or requested spatial conditions.
     * @param {Object[]} layers Polygon views captured for the comparison.
     * @return {(()=>boolean)|null} Test whether the new inputs are still current, or null for a repeat.
     */
    trackSources(key, filter, layers) {
        const inputs = (filter, path) => !filter.enabled ? [] : viewFilter(filter).rules.map(rule => {
            if (rule.operator !== "intersects") return rule;
            const layer = layers.find(view => view.id === rule.layerId);
            if (!layer || path.has(layer.key)) return [rule.layerId, null];
            const drawingMatches = layer.filter.matchingIds;
            return [rule.layerId, layer.selection, layer.drawingSource ?? layer.polygons, drawingMatches, layer.filter.enabled, layer.filter.match,
                inputs(layer.filter, new Set(path).add(layer.key))];
        });
        const target = layers.find(layer => layer.key === key);
        const signature = JSON.stringify([viewFilter(filter), inputs(filter, new Set([key])), target?.drawingSource ?? target?.polygons]);
        if (this.followed.get(key) === signature) return null;
        this.followed.set(key, signature);
        return () => this.followed.get(key) === signature;
    }

    /** Refresh consumers after a source filter or committed drawing changes.
     * @param {Object[]} targets Retained targets with key, requested filter and a composed update callback.
     * @return {void}
     */
    follow(targets) {
        this.releaseUnusedBoundaries(targets);
        const active = targets.filter(target => target.filter.enabled && target.filter.rules.some(rule => rule.operator === "intersects"));
        const keys = new Set(active.map(target => target.key));
        for (const key of this.followed.keys()) if (!keys.has(key)) this.followed.delete(key);
        if (!active.length) return;
        const layers = this.layers();
        for (const target of active) {
            const current = this.trackSources(target.key, target.filter, layers);
            if (current) void target.update(target.filter, current);
        }
    }
}

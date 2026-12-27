/** Select original vector features using an exact freehand intersection. */

/** A transport or temporary service failure that leaves the current Lasso selection valid. */
export class RetryableLassoError extends Error {}

/**
 * Read a transient selection without changing the target's applied filter.
 * @param {Object} selection Immutable Catalog, upload or result source and predicate.
 * @param {{type:"Polygon",coordinates:number[][][]}|null} polygon Closed WGS84 lasso, or null for every feature matching the filter.
 * @param {AbortSignal} signal Cancels superseded drawing or source work.
 * @param {typeof fetch} [fetchImplementation=globalThis.fetch] HTTP transport.
 * @return {Promise<{selection:Object,matched:number,fullyInside?:number,featureIds:string[],features:Array<{id:string,bbox?:number[],properties:Record<string,string|number|bigint|boolean|null>}>,geometry:Object|null}>}
 * Reusable vector selection, exact native IDs, ordered scalar rows with lossless integers, and optional GeoJSON highlights.
 * A collection with simplified=true shows reduced shapes or points for the same features.
 * @throws {RetryableLassoError} If a Lasso request loses its connection, times out or encounters a temporary service failure.
 * @throws {Error} If the source, polygon, ownership or bounded comparison is invalid.
 * @throws {DOMException} If the request is aborted.
 */
export async function readSelectedFeatures(selection, polygon, signal, fetchImplementation = globalThis.fetch) {
    const fromFilter = polygon === null;
    /** @type {RequestInit} */
    const request = {
        method: "POST", credentials: "same-origin", cache: "no-store", signal,
        headers: {"Content-Type": "application/json", "X-EOLab-Uploads": "1", "X-EOLab-Processing": "1"},
        body: JSON.stringify(fromFilter ? {selection, featureIds: "allMatching"} : {selection, polygon}),
    };
    const retryMessage = "Could not select these features. Draw the area again to retry.";
    let response;
    try {
        response = await fetchImplementation(fromFilter ? "/api/vector-sampling/features" : "/api/vector-sampling/lasso", request);
    } catch (error) {
        if (fromFilter || !(error instanceof TypeError)) throw error;
        throw new RetryableLassoError(retryMessage, {cause: error});
    }
    const filterError = "Couldn’t select matching features. Check the layer filter.";
    if (!response.ok) {
        const result = await response.json().catch(() => null);
        signal.throwIfAborted();
        const message = typeof result?.detail === "string" ? result.detail :
            fromFilter ? filterError : response.status === 422 ? "Draw a closed outline that does not cross itself." : retryMessage;
        if (!fromFilter && (response.status === 408 || response.status === 429 || response.status >= 500)) {
            throw new RetryableLassoError(message);
        }
        throw new Error(message);
    }
    const result = await response.json();
    if (fromFilter && Array.isArray(result.features)) {
        result.featureIds = result.features.map(row => row.id);
        result.matched = result.features.length;
        result.geometry = null;
    }
    if (!Array.isArray(result.featureIds) || result.matched !== result.featureIds.length ||
        result.featureIds.some(id => typeof id !== "string" || !/^(0|-?[1-9]\d*)$/.test(id)) ||
        new Set(result.featureIds).size !== result.matched ||
        !(result.geometry === null || typeof result.geometry === "object")) {
        throw new Error(fromFilter ? filterError : "Couldn’t select features. Draw the area again.");
    }
    const invalid = "The selected feature attributes were incomplete or invalid. Select the features again.";
    if (!Array.isArray(result.features) || result.features.length !== result.matched) throw new Error(invalid);
    for (const [index, row] of result.features.entries()) {
        if (row?.id !== result.featureIds[index] || row.properties === null ||
            typeof row.properties !== "object" || Array.isArray(row.properties)) throw new Error(invalid);
        if (row.bbox != null) {
            const bounds = row.bbox;
            if (!Array.isArray(bounds) || bounds.length !== 4 || !bounds.every(Number.isFinite) ||
                bounds[0] < -180 || bounds[2] > 180 || bounds[1] < -90 || bounds[3] > 90 ||
                bounds[0] > bounds[2] || bounds[1] > bounds[3]) throw new Error(invalid);
        }
        for (const [name, value] of Object.entries(row.properties)) {
            if (value === null || typeof value === "string" || typeof value === "boolean" || Number.isFinite(value)) continue;
            if (typeof value?.integer !== "string" || !/^(?:0|-?[1-9]\d*)$/.test(value.integer) ||
                Object.keys(value).length !== 1) throw new Error(invalid);
            row.properties[name] = BigInt(value.integer);
        }
    }
    const membership = fromFilter ? selection : {...selection, filter: {...selection.filter, lasso: polygon}};
    return {...result, selection: membership};
}

/** Restrict a vector input to picked features, resolving published map IDs to original records when needed.
 * @param {Object} selection Captured original source, layer and map filter.
 * @param {Array<string|number|null>} featureIds Original editor IDs or published feature names.
 * @param {AbortSignal} signal Cancels if the inspector changes layer or selection.
 * @return {Promise<Object>} Source descriptor restricted to the original picked features.
 * @throws {Error} When a picked record cannot be unambiguously identified in the original file.
 */
export async function readPickedSelection(selection, featureIds, signal) {
    if (selection.kind === "localVector") return {...selection, featureIds};
    const ids = featureIds.map(id => typeof id === "string" ? /(?:^|\.)(0|-?[1-9]\d*)$/.exec(id)?.[1] :
        Number.isSafeInteger(id) ? String(id) : undefined);
    if (ids.some(id => id === undefined)) throw new Error("This map feature has no original record ID. Use Lasso features to select it.");
    const response = await fetch("/api/vector-sampling/features", {
        method: "POST", credentials: "same-origin", cache: "no-store", signal,
        headers: {"Content-Type": "application/json", "X-EOLab-Uploads": "1", "X-EOLab-Processing": "1"},
        body: JSON.stringify({selection, featureIds: ids, idSource: "map"}),
    });
    const result = await response.json();
    if (!response.ok || !Array.isArray(result.features) || result.features.length !== ids.length) {
        throw new Error(typeof result.detail === "string" ? result.detail : "The picked features could not be identified. Use Lasso features to select them.");
    }
    return {...selection, filter: {...selection.filter, featureIds: result.features.map(row => row.id)}};
}

/**
 * Apply one completed gesture to the previous rows of the same filtered view.
 * Only original IDs define membership. Outlines are optional and never contribute IDs.
 * The inside count describes the stroke's matches, including those with unchanged membership.
 * @param {Object} source Original view descriptor without a previous lasso.
 * @param {{features:Object[],geometry:Object|null}} previous Rows and optional outlines from this view.
 * @param {{features:Object[],geometry:Object|null,selection:Object,matched:number,fullyInside?:number}} hits New intersection.
 * @param {"replace"|"add"|"remove"} operation User's editing choice.
 * @return {Object} Rows, exact analysis input, optional complete display and last gesture summary.
 */
export function applyLasso(source, previous, hits, operation) {
    const matched = hits.matched.toLocaleString();
    if (operation === "replace") {
        const report = !hits.matched || hits.fullyInside == null ? `${matched} matched` :
            hits.fullyInside === hits.matched ? `${matched} fully inside` :
            `${hits.fullyInside.toLocaleString()} fully inside · ${(hits.matched - hits.fullyInside).toLocaleString()} crossing`;
        return {...hits, report};
    }
    const adding = operation === "add";
    const rows = new Map(previous.features.map(row => [row.id, row]));
    for (const row of hits.features) {
        if (adding) rows.set(row.id, row);
        else rows.delete(row.id);
    }
    const changed = Math.abs(rows.size - previous.features.length);
    const inside = hits.matched && hits.fullyInside != null ? ` (${hits.fullyInside.toLocaleString()} fully inside)` : "";
    const report = `${matched} matched${inside} · ${changed.toLocaleString()} ${adding ? "added" : "removed"}` +
        (changed === hits.matched ? "" : ` · ${(hits.matched - changed).toLocaleString()} ${adding ? "already selected" : "outside selection"}`);
    const featureIds = [...rows.keys()];
    const selection = source.kind === "localVector" ? {...source, featureIds} :
        {...source, filter: {...source.filter, featureIds}};
    const shapes = new Map();
    let simplified = false;
    for (const collection of adding ? [previous.geometry, hits.geometry] : [previous.geometry]) {
        if (collection?.simplified) simplified = true;
        for (const shape of collection?.features ?? []) {
            if (typeof shape.id === "string" || Number.isSafeInteger(shape.id)) shapes.set(String(shape.id), shape);
        }
    }
    const geometry = rows.size && featureIds.every(id => shapes.has(id)) ?
        {type: "FeatureCollection", features: featureIds.map(id => shapes.get(id)), simplified} : null;
    return {selection, features: [...rows.values()], matched: rows.size, geometry, report};
}

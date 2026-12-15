/** Plan one read at a time using the same Catalog and raster clients as the map. */
import {
    buildCatalogSearchRequest, CatalogSearchClient, MOUNTED_GEOTIFF_COLLECTION_ID,
} from "../../frontend/src/catalog.js";
import {exploreMap, inspectPixel, layerSearchLimit} from "./explore.mjs";
import {loadSamplingBoxPreview} from "../../frontend/src/raster/analysis-api.js";

/** @typedef {{id:number, users:number, pace:number, query:string} & (
 * {behavior:"explore", rasterCount:number, vectorCount:number} |
 * {behavior:"search"|"pixel"|"box", rasterCount?:never, vectorCount?:never})} Group */
/** @typedef {{collection:string,id:string,bbox:number[]}} Raster */
/** @typedef {{ready:boolean, rasters:Raster[], index:number, exploration?:ReturnType<typeof exploreMap>}} VisitorState */

/**
 * Check the proposed user mix and per-search counts before changing any live sessions.
 * @param {Group[]} groups Editable rows from the local panel.
 * @returns {Group[]} Only the fields the scheduler needs.
 * @throws {Error} If any row, Catalog search or the combined load is invalid.
 */
export function checkGroups(groups) {
    if (!Array.isArray(groups) || !groups.length || groups.length > 80) {
        throw new Error("Set up between 1 and 80 groups.");
    }
    const ids = new Set();
    let total = 0;
    const checked = groups.map(({id, users, behavior, pace, query, rasterCount, vectorCount}) => {
        if (!Number.isSafeInteger(id) || id < 1 || ids.has(id)) throw new Error("Use distinct group numbers.");
        ids.add(id);
        if (!Number.isInteger(users) || users < 0 || !Number.isInteger(pace) || pace < 1 || pace > 60) {
            throw new Error("Use whole user counts and 1 to 60 requests per minute per user.");
        }
        if (!["search", "pixel", "box", "explore"].includes(behavior)) throw new Error("Choose a listed activity.");
        if (typeof query !== "string" || query.length > 160) throw new Error("Use up to 160 characters for a search.");
        buildCatalogSearchRequest(query);
        total += users;
        if (behavior === "explore") {
            if (![rasterCount, vectorCount].every(count => Number.isInteger(count) && count >= 0 && count <= layerSearchLimit)) {
                throw new Error("Use whole raster and vector counts from 0 to " + layerSearchLimit + ".");
            }
            if (!rasterCount && !vectorCount) throw new Error("Choose at least one raster or vector per search.");
            return {id, users, behavior, pace, query, rasterCount, vectorCount};
        }
        return {id, users, behavior, pace, query};
    });
    if (total > 80) throw new Error("Reduce the total to 80 users or fewer.");
    return checked;
}

/**
 * Select mounted rasters with non-wrapping WGS 84 bounds for random sampling.
 * @param {Raster} item Catalog match.
 * @returns {boolean} Whether this profile can sample the item's bounding box.
 */
function canSample(item) {
    if (item?.collection !== MOUNTED_GEOTIFF_COLLECTION_ID || typeof item.id !== "string" ||
        !Array.isArray(item.bbox) || item.bbox.length !== 4 || !item.bbox.every(Number.isFinite)) return false;
    const [west, south, east, north] = item.bbox;
    return -180 <= west && west < east && east <= 180 && -90 <= south && south < north && north <= 90;
}

/**
 * Take one paced step, starting with the ownership handshake. Raster users
 * revisit the first page after sampling each eligible match once.
 * @param {VisitorState} visitor This user's progress within the current activity.
 * @param {Group} group Active task and Catalog search.
 * @param {typeof fetch} send One-session transport bound to this read.
 * @param {AbortSignal} signal Visitor lifetime and request deadline.
 * @param {(action:string)=>void} describe Name this request for the session report.
 * @returns {Promise<string>} Brief result to display alongside the HTTP status.
 * @throws {Error} On rejected requests, unreadable results or no eligible rasters.
 */
export async function takeStep(visitor, group, send, signal, describe) {
    if (!visitor.ready) {
        const config = await (await send("/api/config")).json();
        if (!config.appVersion) throw new Error("EOLab startup settings are missing.");
        visitor.ready = true;
        return "Session started";
    }
    if (group.behavior === "explore") {
        visitor.exploration ??= exploreMap(group);
        const [action, request] = visitor.exploration.next().value;
        describe(action);
        return request(send, signal);
    }
    if (group.behavior === "search" || visitor.index >= visitor.rasters.length) {
        const catalog = new CatalogSearchClient("/stac", send);
        if (group.behavior === "search") {
            const page = await catalog.search(group.query);
            return (page.numberMatchedEstimated ? "About " : "") + page.numberMatched +
                (page.numberMatched === 1 ? " match" : " matches");
        }
        const body = buildCatalogSearchRequest(group.query, 20);
        body.collections = [MOUNTED_GEOTIFF_COLLECTION_ID];
        const page = await catalog.request({href: "/stac/search", method: "POST", body}, signal);
        visitor.rasters = page.features.filter(canSample).map(({collection, id, bbox}) => ({collection, id, bbox}));
        visitor.index = 0;
        if (!visitor.rasters.length) throw new Error("No suitable rasters. Change the Catalog search.");
        return visitor.rasters.length === 1 ? "1 raster" : visitor.rasters.length + " rasters";
    }
    const item = visitor.rasters[visitor.index++];
    const [west, south, east, north] = item.bbox;
    const center = {
        longitude: west + (east - west) * (0.1 + 0.8 * Math.random()),
        latitude: south + (north - south) * (0.1 + 0.8 * Math.random()),
    };
    if (group.behavior === "pixel") return inspectPixel(item, center, signal, send);
    const preview = await loadSamplingBoxPreview(item, {center, sideLengthKm: 10}, ["mean"], signal, send);
    return preview.method === "unavailable" ? "No valid values" : "Box mean (" + preview.method + ")";
}

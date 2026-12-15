/** Explore Catalog layers using one ordinary, measured browser request per scheduled step. */
import {
    buildCatalogSearchRequest, CatalogSearchClient, getVectorVisualization,
    MOUNTED_GEOTIFF_COLLECTION_ID, MOUNTED_VECTOR_COLLECTION_ID,
} from "../../frontend/src/catalog.js";
import {CompositeMapPlanClient} from "../../frontend/src/map-layers/composite-api.js";
import {publishRasterSource} from "../../frontend/src/raster/api.js";
import {loadRasterStatistics, sampleRasterPixel} from "../../frontend/src/raster/analysis-api.js";
import {DEFAULT_RASTER_STYLE} from "../../frontend/src/raster/style.js";
import {continuousRasterDescriptor} from "../../frontend/src/raster/wms.js";
import {assessCatalogVector, publishVector} from "../../frontend/src/vector/api.js";
import {fetchVectorFeatureInfo} from "../../frontend/src/vector/feature-info.js";
import {mapVisit, overlap, visibleExtent} from "./map-view.mjs";

/** @typedef {import("./map-view.mjs").Extent} Extent */
/** @typedef {{collection:string,id:string,bbox:Extent|null,assess:boolean}} Choice */
/** @typedef {[string,(send:typeof fetch,signal:AbortSignal)=>Promise<string>]} Step */
/** @typedef {import("../../frontend/src/vector/feature-info.js").VectorFeatureInfoRequest["publication"]
 * & {geometryKind:"point"|"line"|"polygon"}} Vector */

/** Each selection samples one bounded page of matching Catalog items. */
export const layerSearchLimit = 50;

/**
 * Search one mounted collection and draw distinct matches without replacement.
 * Retain only the Catalog identity, bounds and whether a vector needs assessment.
 * @param {string} query Group's Catalog search.
 * @param {string} collection Mounted raster or vector collection.
 * @param {number} count Requested number of layers for this visitor and collection.
 * @param {typeof fetch} send This visitor's transport.
 * @param {AbortSignal} signal Cancellation and deadline for this search.
 * @returns {Promise<Choice[]>} Random sample from the first 50 results.
 * @throws {Error} If the Catalog request fails or its response is invalid.
 */
async function chooseLayers(query, collection, count, send, signal) {
    const catalog = new CatalogSearchClient("/stac", send);
    const body = {...buildCatalogSearchRequest(query, layerSearchLimit), collections: [collection]};
    const page = await catalog.request({href: "/stac/search", method: "POST", body}, signal);
    const vector = collection === MOUNTED_VECTOR_COLLECTION_ID;
    /** @type {Map<string,Choice>} */
    const candidates = new Map();
    for (const item of page.features) {
        if (item?.collection !== collection || typeof item.id !== "string" || !item.id) continue;
        const bbox = visibleExtent(item.bbox);
        const metadata = getVectorVisualization(item);
        if (vector ? metadata?.eligible === false : !bbox) continue;
        candidates.set(item.id, {collection, id: item.id, bbox, assess: vector && !metadata});
    }
    const available = [...candidates.values()];
    const chosen = [];
    while (available.length && chosen.length < count) {
        chosen.push(...available.splice(Math.floor(Math.random() * available.length), 1));
    }
    return chosen;
}

/**
 * Inspect one original band-one pixel for either pixel-only or map exploration users.
 * @param {{collection:string,id:string}} item Mounted raster identity.
 * @param {{longitude:number,latitude:number}} position Click in geographic coordinates.
 * @param {AbortSignal} signal Cancellation and deadline for this read.
 * @param {typeof fetch} send This visitor's transport.
 * @returns {Promise<string>} Whether the click hit a value, NoData or the outside of the raster.
 * @throws {Error} If the request fails or the pixel response is incomplete.
 */
export async function inspectPixel(item, position, signal, send) {
    const pixel = await sampleRasterPixel(item, position, signal, send);
    if (typeof pixel?.inBounds !== "boolean" || !(pixel.value === null || Number.isFinite(pixel.value))) {
        throw new Error("The pixel response was incomplete.");
    }
    if (!pixel.inBounds) return "Outside raster";
    return pixel.value === null ? "NoData" : "Pixel sampled";
}

/**
 * Request one visible composite tile. A WMS exception can arrive with HTTP 200.
 * @param {string} url Plan-specific same-origin URL verified by the map client.
 * @param {number[]} bbox Projected bounds of one tile.
 * @param {typeof fetch} send This visitor's transport.
 * @param {AbortSignal} signal Cancellation and deadline for this tile.
 * @returns {Promise<string>} Short result for the panel.
 * @throws {Error} If delivery fails or the service returns a non-PNG response.
 */
async function loadTile(url, bbox, send, signal) {
    const query = new URLSearchParams({
        service: "WMS", request: "GetMap", version: "1.1.1", layers: "composite", styles: "",
        srs: "EPSG:3857", format: "image/png", transparent: "true", width: "256", height: "256",
        bbox: bbox.join(","),
    });
    const response = await send(url + "?" + query, {signal});
    const image = Buffer.from(await response.arrayBuffer());
    if (response.headers.get("content-type")?.split(";")[0] !== "image/png" ||
        !image.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"))) {
        throw new Error("The map server did not return a PNG tile.");
    }
    return "Map tile loaded";
}

/**
 * Add the chosen layers to one top-first map and visit a shared location when possible.
 * A failed publication or render plan does not prevent original-source raster analysis.
 * @param {Choice|undefined} raster Chosen mounted raster, if present.
 * @param {Choice|undefined} vector Chosen mounted vector, if present.
 * @returns {Generator<Step,void,void>} Individually paced publication, map and inspection requests.
 */
function* visitLayers(raster, vector) {
    /** @type {Array<{layerName:string,styleName:string,opacity:number,styleDefinition?:object,styleEnvironment?:string}>} */
    const layers = [];
    if (raster) {
        yield ["Add raster", async (send, signal) => {
            const published = await publishRasterSource(raster, send, signal);
            if (typeof published?.layerName !== "string" || !published.layerName) {
                throw new Error("The server did not return a raster layer.");
            }
            layers.push({layerName: published.layerName, styleName: "dynamic-raster",
                ...continuousRasterDescriptor(DEFAULT_RASTER_STYLE), opacity: 1});
            return "Raster added";
        }];
    }
    const rasterAdded = layers.length > 0;
    /** @type {Vector|undefined} */
    let publication;
    /** @type {Extent|null} */
    let vectorBounds = null;
    if (vector) {
        let ready = !vector.assess;
        if (!ready) {
            yield ["Check vector", async send => {
                const assessed = await assessCatalogVector(vector, send);
                ready = assessed?.collection === vector.collection && assessed.id === vector.id &&
                    getVectorVisualization(assessed)?.eligible === true;
                return ready ? "Vector ready" : "Vector unavailable for display";
            }];
        }
        if (ready) {
            yield ["Add vector", async send => {
                const published = await publishVector(vector, send);
                vectorBounds = visibleExtent(published.bbox);
                if (!vectorBounds) throw new Error("Vector bounds are outside the supported map area.");
                publication = published;
                layers.unshift({layerName: published.layerName, styleName: published.styleName,
                    styleDefinition: published.style, opacity: 1});
                return "Vector added";
            }];
        }
    }
    /** @type {string|undefined} */
    let tileUrl;
    if (layers.length) {
        yield ["Prepare map", async (send, signal) => {
            const plan = await new CompositeMapPlanClient().create(layers, signal, send);
            tileUrl = plan.wmsUrl;
            return "Map ready";
        }];
    }

    const shared = raster?.bbox && vectorBounds && overlap(raster.bbox, vectorBounds);
    const areas = shared ? [shared] : [raster?.bbox, vectorBounds];
    for (const area of areas) {
        if (!area) continue;
        const view = mapVisit(area);
        const inspectRaster = raster !== undefined && (Boolean(shared) || area === raster.bbox);
        const inspectVector = Boolean(shared) || area === vectorBounds;
        if (tileUrl && (inspectVector || rasterAdded)) {
            for (const tile of view.tiles) {
                yield [tile.action, (send, signal) => loadTile(tileUrl, tile.bbox, send, signal)];
            }
        }
        if (inspectRaster) {
            yield ["Inspect pixel", (send, signal) => inspectPixel(raster, view.position, signal, send)];
        }
        if (publication && inspectVector) {
            yield ["Inspect features", async (send, signal) => {
                // Lines use the ordinary wider tolerance in one request. A precise line
                // click with bounds could retry on a miss and exceed the configured pace.
                const features = await fetchVectorFeatureInfo({
                    wmsUrl: "/geoserver/eolab/wms", publication, propertyNames: [],
                    includeBounds: publication.geometryKind !== "line", viewport: view.viewport, signal,
                }, send);
                if (!features.length) return "No feature here";
                return features.length === 1 ? "1 feature found" : features.length + " features found";
            }];
        }
        if (inspectRaster) {
            yield ["Histogram", async (send, signal) => {
                const statistics = await loadRasterStatistics(raster,
                    {kind: "selectedArea", selectedBounds: view.selectedBounds}, signal, send);
                return "Histogram · " + statistics.validSampleCount + " valid samples";
            }];
        }
    }
}

/**
 * Repeat the group's search after each batch. Advancing this generator schedules
 * no I/O by itself. The existing user clock runs exactly one yielded request.
 * @param {{query:string,rasterCount:number,vectorCount:number}} group Search and per-user layer counts.
 * Zero skips a collection. At least one collection is enabled by group validation.
 * @returns {Generator<Step,never,void>} This user's independent sequence of actions.
 */
export function* exploreMap({query, rasterCount, vectorCount}) {
    while (true) {
        /** @type {Choice[]} */
        let rasters = [];
        /** @type {Choice[]} */
        let vectors = [];
        if (rasterCount) {
            yield ["Find rasters", async (send, signal) => {
                rasters = await chooseLayers(query, MOUNTED_GEOTIFF_COLLECTION_ID, rasterCount, send, signal);
                if (!rasters.length && !vectorCount) throw new Error("No usable rasters. Change the Catalog search.");
                return "Rasters chosen · " + rasters.length + " of " + rasterCount;
            }];
        }
        if (vectorCount) {
            yield ["Find vectors", async (send, signal) => {
                vectors = await chooseLayers(query, MOUNTED_VECTOR_COLLECTION_ID, vectorCount, send, signal);
                if (!rasters.length && !vectors.length) throw new Error("No usable map layers. Change the Catalog search.");
                return "Vectors chosen · " + vectors.length + " of " + vectorCount;
            }];
        }
        for (let i = 0; i < Math.max(rasters.length, vectors.length); i++) {
            yield* visitLayers(rasters[i], vectors[i]);
        }
    }
}

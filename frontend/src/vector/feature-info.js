/** Bounded WMS feature-information requests for published vector layers. */

/**
 * @typedef {Object} VectorFeatureInspectionTarget
 * @property {string} sourceId Opaque retained-source identity from composition.
 * @property {string} label User-facing retained-layer label.
 * @property {number} [opacity] Display opacity; hover skips fully transparent layers.
 * @property {number[]} bbox Authoritative Catalog Item west, south, east, north
 * bounds.
 * @property {string} [identity] Drawing revision used to invalidate stale point results.
 * @property {(position:{lng:number,lat:number})=>Object[]} [readPoint] Read geographic features under a point in a committed drawing.
 * @property {{layerName:string,styleName:string,style:{geometryKind:"point"|"line"|"polygon"},calculatedFields?:readonly Object[]}} [publication] Authorized
 * WMS identity and the complete appearance used by this map.
 * @property {"point"|"line"|"polygon"} geometryKind Geometry style family.
 * @property {string[]} propertyNames Catalog-declared non-geometry fields.
 * @property {string|null} primaryGeometry Catalog-declared geometry field.
 */


export const VECTOR_FEATURE_INFO_LIMIT = 5;
export const VECTOR_FEATURE_INFO_BUFFER_PIXELS = 8;
const MAX_WMS_VIEWPORT_EDGE = 2048;

/**
 * @typedef {Object} VectorFeatureInfoViewport
 * @property {string} crs WMS coordinate reference system used by the map.
 * @property {number[]} bbox Minimum x/y and maximum x/y in that CRS.
 * @property {number} width Browser viewport width in pixels.
 * @property {number} height Browser viewport height in pixels.
 * @property {number} x Horizontal click coordinate in viewport pixels.
 * @property {number} y Vertical click coordinate in viewport pixels.
 */

/** Browser-safe vector inspection failure. */
export class VectorFeatureInfoError extends Error {
    /** @param {string} message User-facing failure detail. */
    constructor(message) {
        super(message);
        this.name = "VectorFeatureInfoError";
    }
}

/**
 * Fit a line query inside the WMS limit without enlarging its one-pixel search.
 * Keep the click inside the original view, including along the screen edges.
 * @param {VectorFeatureInfoViewport} viewport Validated projected view and click.
 * @return {VectorFeatureInfoViewport} A window at the original screen resolution.
 */
function cropLineViewport(viewport) {
    const width = Math.min(viewport.width, MAX_WMS_VIEWPORT_EDGE);
    const height = Math.min(viewport.height, MAX_WMS_VIEWPORT_EDGE);
    const left = Math.max(0, Math.min(viewport.width - width, Math.round(viewport.x - width / 2)));
    const top = Math.max(0, Math.min(viewport.height - height, Math.round(viewport.y - height / 2)));
    const [west, south, east, north] = viewport.bbox;
    const dx = (east - west) / viewport.width;
    const dy = (north - south) / viewport.height;
    return {
        crs: viewport.crs, width, height, x: viewport.x - left, y: viewport.y - top,
        bbox: [west + left * dx, north - (top + height) * dy, west + (left + width) * dx, north - top * dy],
    };
}

/**
 * @typedef {Object} VectorFeatureInfoRequest
 * @property {string} wmsUrl Restricted browser WMS endpoint.
 * @property {NonNullable<VectorFeatureInspectionTarget["publication"]>} publication Layer identity and style.
 * @property {readonly string[]} propertyNames Catalog attributes to return.
 * @property {VectorFeatureInfoViewport} viewport Map view and pointer in the same projection.
 * @property {boolean} [includeBounds=false] Explicit clicks request WGS 84 feature bounds.
 * Hover requests attributes only.
 */

/**
 * Build a bounded GetFeatureInfo URL using this map's vector appearance.
 *
 * The bounds and click use the map's projection, reducing dimensions and
 * the click together for oversized views. Explicit line clicks crop instead
 * to preserve their screen tolerance. WMS 1.1.1 keeps x/y axis order.
 *
 * @param {VectorFeatureInfoRequest} configuration Published layer, attributes and map position.
 * @return {string} Relative or absolute bounded WMS URL.
 * @throws {VectorFeatureInfoError} If the viewport or attribute list is invalid.
 */
export function buildVectorFeatureInfoUrl({
    wmsUrl,
    publication,
    propertyNames,
    viewport,
    includeBounds = false,
}) {
    if (
        typeof viewport?.crs !== "string" || viewport.crs.length === 0 ||
        !Number.isFinite(viewport?.width) ||
        !Number.isFinite(viewport?.height) ||
        viewport.width <= 0 || viewport.height <= 0 ||
        !Number.isFinite(viewport?.x) ||
        !Number.isFinite(viewport?.y) ||
        !Array.isArray(viewport?.bbox) || viewport.bbox.length !== 4 ||
        !viewport.bbox.every(Number.isFinite)
    ) {
        throw new VectorFeatureInfoError(
            "Couldn’t inspect features because the visible map area is unavailable."
        );
    }
    if (
        !Array.isArray(propertyNames) ||
        !propertyNames.every((name) =>
            typeof name === "string" && name.length > 0
        )
    ) {
        throw new VectorFeatureInfoError(
            "The layer attributes are unavailable for feature inspection."
        );
    }
    const view = includeBounds && publication.style.geometryKind === "line" &&
        Math.max(viewport.width, viewport.height) > MAX_WMS_VIEWPORT_EDGE
        ? cropLineViewport(viewport) : viewport;
    const scale = Math.min(
        1,
        MAX_WMS_VIEWPORT_EDGE / view.width,
        MAX_WMS_VIEWPORT_EDGE / view.height
    );
    const width = Math.max(1, Math.round(view.width * scale));
    const height = Math.max(1, Math.round(view.height * scale));
    const i = Math.min(width - 1, Math.max(0, Math.round(view.x * scale)));
    const j = Math.min(height - 1, Math.max(0, Math.round(view.y * scale)));
    const parameters = new URLSearchParams({
        service: "WMS",
        version: "1.1.1",
        request: "GetFeatureInfo",
        layers: publication.layerName,
        query_layers: publication.layerName,
        styles: publication.styleName,
        vector_style: JSON.stringify(publication.style),
        srs: viewport.crs,
        bbox: view.bbox.join(","),
        width: String(width),
        height: String(height),
        format: "image/png",
        info_format: "application/json",
        x: String(i),
        y: String(j),
        feature_count: String(VECTOR_FEATURE_INFO_LIMIT),
        buffer: String(VECTOR_FEATURE_INFO_BUFFER_PIXELS),
    });
    if (includeBounds) parameters.set("vector_feature_bounds", "true");
    if (propertyNames.length > 0) {
        parameters.set("propertyName", propertyNames.join(","));
    }
    if (publication.calculatedFields?.length) parameters.set("vector_calculated_fields", JSON.stringify(publication.calculatedFields));
    return `${wmsUrl}${wmsUrl.includes("?") ? "&" : "?"}${parameters}`;
}

/**
 * Find matching features, trying a one-pixel line hit before the wider search on a miss.
 * Hover and other geometry families use a single ordinary query.
 * Private upload and run-result requests retain their session authorization.
 *
 * @param {VectorFeatureInfoRequest & {signal:AbortSignal}} configuration Request and cancellation signal for both attempts.
 * @param {typeof fetch} [fetchImplementation=globalThis.fetch] HTTP implementation.
 * @return {Promise<Object[]>} Valid GeoJSON Features with optional WGS 84 bbox,
 * capped by the request limit. Bounds remain geographic regardless of the map CRS.
 * @throws {VectorFeatureInfoError|DOMException} If the response is unavailable, invalid or cancelled.
 */
export async function fetchVectorFeatureInfo(
    configuration,
    fetchImplementation = globalThis.fetch
) {
    const url = buildVectorFeatureInfoUrl(configuration);
    const separator = url.indexOf("?");
    const endpoint = url.slice(0, separator);
    const body = new URLSearchParams(url.slice(separator + 1));
    const {signal} = configuration;
    if (configuration.includeBounds && configuration.publication.style.geometryKind === "line") {
        const direct = new URLSearchParams(body);
        direct.set("buffer", "1");
        const hits = await postFeatureInfo(endpoint, direct, signal, fetchImplementation);
        if (hits.length) return hits;
        signal.throwIfAborted();
    }
    return postFeatureInfo(endpoint, body, signal, fetchImplementation);
}

/**
 * Read one bounded WMS result, preserving service errors and request cancellation.
 * @param {string} endpoint Authorized map endpoint.
 * @param {URLSearchParams} body WMS parameters including the search radius.
 * @param {AbortSignal} signal Cancellation for the entire inspection.
 * @param {typeof fetch} fetchImplementation HTTP provider.
 * @return {Promise<Object[]>} Validated features in the order returned by GeoServer.
 * @throws {VectorFeatureInfoError|DOMException} On an unavailable or invalid response, or cancellation.
 */
async function postFeatureInfo(endpoint, body, signal, fetchImplementation) {
    let response;
    try {
        response = await fetchImplementation(endpoint, {
            method: "POST", body, signal,
            headers: { Accept: "application/json", "X-EOLab-Uploads": "1", "X-EOLab-Processing": "1" },
        });
    } catch (error) {
        if (error?.name === "AbortError") {
            throw error;
        }
        throw new VectorFeatureInfoError(
            "Feature inspection could not reach the application."
        );
    }
    if (!response.ok) {
        let detail = null;
        try {
            detail = (await response.json())?.detail ?? null;
        } catch {
            detail = null;
        }
        throw new VectorFeatureInfoError(
            typeof detail === "string" && detail.length > 0
                ? detail
                : `Feature inspection returned ${response.status}.`
        );
    }
    let document;
    try {
        document = await response.json();
    } catch {
        throw new VectorFeatureInfoError(
            "Feature inspection returned an invalid response."
        );
    }
    if (
        document?.type !== "FeatureCollection" ||
        !Array.isArray(document.features) ||
        document.features.length > VECTOR_FEATURE_INFO_LIMIT ||
        !document.features.every((feature) =>
            feature?.type === "Feature" &&
            (feature.bbox == null ||
                Array.isArray(feature.bbox) && feature.bbox.length === 4 &&
                feature.bbox.every(Number.isFinite) &&
                feature.bbox[0] >= -180 && feature.bbox[2] <= 180 &&
                feature.bbox[1] >= -90 && feature.bbox[3] <= 90 &&
                feature.bbox[0] <= feature.bbox[2] &&
                feature.bbox[1] <= feature.bbox[3]) &&
            (feature.geometry === null || typeof feature.geometry === "object") &&
            feature.properties !== null &&
            typeof feature.properties === "object" &&
            !Array.isArray(feature.properties)
        )
    ) {
        throw new VectorFeatureInfoError(
            "Feature inspection returned an invalid feature collection."
        );
    }
    return document.features;
}

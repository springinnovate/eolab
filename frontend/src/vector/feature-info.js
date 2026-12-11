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
 * @property {{layerName:string,styleName:string,style:Object}} [publication] Authorized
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
 * Build a bounded GetFeatureInfo URL using this map's vector appearance.
 *
 * The bounds and click use the map's projection, reducing dimensions and
 * the click coordinate together when a large display exceeds the public WMS
 * edge limit. WMS 1.1.1 keeps x/y axis order.
 *
 * @param {Object} configuration Request configuration.
 * @param {string} configuration.wmsUrl Restricted browser WMS endpoint.
 * @param {Object} configuration.publication Published vector identity.
 * @param {string[]} configuration.propertyNames Catalog-declared non-geometry
 * properties to return for the matching features.
 * @param {boolean} [configuration.includeBounds=false] Request compact WGS 84
 * feature bounds for explicit inspection; hover keeps its attribute-only request.
 * @param {VectorFeatureInfoViewport} configuration.viewport Neutral map view.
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
            "The map viewport is unavailable for feature inspection."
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
    const scale = Math.min(
        1,
        MAX_WMS_VIEWPORT_EDGE / viewport.width,
        MAX_WMS_VIEWPORT_EDGE / viewport.height
    );
    const width = Math.max(1, Math.round(viewport.width * scale));
    const height = Math.max(1, Math.round(viewport.height * scale));
    const i = Math.min(width - 1, Math.max(0, Math.round(viewport.x * scale)));
    const j = Math.min(height - 1, Math.max(0, Math.round(viewport.y * scale)));
    const parameters = new URLSearchParams({
        service: "WMS",
        version: "1.1.1",
        request: "GetFeatureInfo",
        layers: publication.layerName,
        query_layers: publication.layerName,
        styles: publication.styleName,
        vector_style: JSON.stringify(publication.style),
        srs: viewport.crs,
        bbox: viewport.bbox.join(","),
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
 * Post this map's appearance and retrieve one bounded GeoJSON FeatureCollection.
 * Private upload and run-result requests retain their session authorization.
 *
 * @param {Object} configuration Request configuration accepted by the URL builder.
 * @param {AbortSignal} configuration.signal Cancellation signal.
 * @param {typeof fetch} [fetchImplementation=globalThis.fetch] HTTP implementation.
 * @return {Promise<Object[]>} Valid GeoJSON Features with optional WGS 84 bbox,
 * capped by the request limit. Bounds remain geographic regardless of the map CRS.
 * @throws {VectorFeatureInfoError} If the public response is unavailable or invalid.
 */
export async function fetchVectorFeatureInfo(
    configuration,
    fetchImplementation = globalThis.fetch
) {
    let response;
    try {
        const url = buildVectorFeatureInfoUrl(configuration);
        const separator = url.indexOf("?");
        response = await fetchImplementation(
            url.slice(0, separator),
            {
                method: "POST",
                body: new URLSearchParams(url.slice(separator + 1)),
                headers: { Accept: "application/json", "X-EOLab-Uploads": "1", "X-EOLab-Processing": "1" },
                signal: configuration.signal,
            }
        );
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

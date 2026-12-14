/** Request vector metadata, publication, styles and filters using source identities. */

import {
    normalizeVectorCategorySummary,
    normalizeVectorNumericClassification,
} from "./style.js";
import { validateCalculatedFields } from "../calculated-fields.js";

/**
 * Path-free identity supplied by vector source selection.
 * @typedef {({collectionId:string,itemId:string}|{uploadId:string}|{kind:"runArtifact",jobId:string,artifactId:string}) & {calculatedFields?:ReadonlyArray<import("../calculated-fields.js").CalculatedField>}} VectorFieldValueSource
 */

/**
 * @typedef {({collectionId:string,itemId:string,assetKey:string}|{uploadId:string}|{kind:"runArtifact",jobId:string,artifactId:string}) & {layerName:string,calculatedFields?:ReadonlyArray<import("../calculated-fields.js").CalculatedField>}} VectorStatisticsSource
 * Original layer identity without a map filter.
 */
/**
 * Fetch all the original features in one layer, independent of its map view.
 * @param {VectorStatisticsSource} source Catalog layer, private upload or owned result.
 * @param {AbortSignal} signal Cancel the request when the layer is removed.
 * @param {typeof fetch} [fetchImplementation=globalThis.fetch] HTTP transport.
 * @return {Promise<Blob>} The complete single-layer GeoPackage.
 * @throws {Error} If access, file preparation or delivery fails.
 * @throws {DOMException} If the request is aborted.
 */
export async function downloadVectorLayer(source, signal, fetchImplementation = globalThis.fetch) {
    const mime = "application/geopackage+sqlite3";
    const {calculatedFields, ...identity} = source;
    const response = await fetchImplementation("/api/vector-sampling/download", {
        method: "POST", signal, credentials: "same-origin", cache: "no-store",
        headers: {
            Accept: mime,
            "Content-Type": "application/json",
            ...("uploadId" in source ? {"X-EOLab-Uploads": "1"} : {}),
            ...(source.kind === "runArtifact" ? {"X-EOLab-Processing": "1"} : {}),
        },
        body: JSON.stringify({...identity, filter: {}}),
    });
    if (!response.ok) throw await vectorRenderingError(response, "download");
    if (response.status !== 200 || response.headers.get("Content-Type")?.split(";")[0] !== mime) {
        throw new Error("Couldn’t download the GeoPackage.");
    }
    return response.blob();
}


/**
 * @typedef {Object} VectorFieldStatistics
 * @property {string} field Exact original or calculated field name.
 * @property {number} count Number of finite numeric values in the layer.
 * @property {number|null} mean Arithmetic mean, or null when the count is zero.
 * @property {number|null} minimum Smallest value, or null when the count is zero.
 * @property {number|null} maximum Largest value, or null when the count is zero.
 */

/**
 * Read whole-layer benchmarks for the given fields in their original order.
 * @param {VectorStatisticsSource} source Original catalog layer, upload or owned run result.
 * @param {string[]} fields Distinct numeric fields selected for the plot.
 * @param {AbortSignal} signal Cancel when the source or fields change.
 * @param {typeof fetch} [fetchImplementation=globalThis.fetch] HTTP transport.
 * @return {Promise<VectorFieldStatistics[]>} Complete summaries for the requested fields.
 * @throws {Error} If a layer read fails or returns an invalid response.
 * @throws {DOMException} If the request is aborted.
 */
export async function getVectorLayerStatistics(source, fields, signal, fetchImplementation = globalThis.fetch) {
    const summaries = [];
    const fieldsPerRequest = 32;
    for (let offset = 0; offset < fields.length; offset += fieldsPerRequest) {
        const batch = fields.slice(offset, offset + fieldsPerRequest);
        const response = await fetchImplementation("/api/vector-sampling/layer-statistics", {
            method: "POST", signal, credentials: "same-origin", cache: "no-store",
            headers: {
                Accept: "application/json",
                "Content-Type": "application/json",
                ...("uploadId" in source ? { "X-EOLab-Uploads": "1" } : {}),
                ...(source.kind === "runArtifact" ? { "X-EOLab-Processing": "1" } : {}),
            },
            body: JSON.stringify({ source: { ...source, filter: {} }, fields: batch }),
        });
        if (!response.ok) throw await vectorRenderingError(response, "layer statistics");
        const result = await response.json();
        if (!Array.isArray(result) || result.length !== batch.length ||
            result.some((summary, index) => !validFieldStatistics(summary, batch[index]))) {
            throw new Error("The layer statistics response was invalid.");
        }
        summaries.push(...result);
    }
    return summaries;
}

/**
 * Check a field summary crossing the HTTP boundary.
 * @param {unknown} summary Candidate response record.
 * @param {string} field Expected field at this position.
 * @return {boolean} Whether the response describes zero or more complete readings.
 */
function validFieldStatistics(summary, field) {
    if (summary?.field !== field || !Number.isSafeInteger(summary.count) || summary.count < 0) return false;
    const values = [summary.minimum, summary.mean, summary.maximum];
    if (summary.count === 0) return values.every(value => value === null);
    return values.every(Number.isFinite) && summary.minimum <= summary.mean && summary.mean <= summary.maximum;
}

/**
 * Read one page of prepared string values without opening the original source.
 * Private sources use the current browser's ownership cookie. Nulls are
 * excluded by the endpoint; empty strings and whitespace are preserved exactly.
 * @param {VectorFieldValueSource} source Catalog, upload or owned run-result identity.
 * @param {{field:string,search:string,offset:number}} query Field and matching page.
 * @param {AbortSignal} signal Cancellation when the editor or query changes.
 * @param {typeof fetch} [fetchImplementation=globalThis.fetch] HTTP transport.
 * @return {Promise<{field:string,values:string[],nextOffset:number|null,truncated:boolean}>} Up to 50 exact values and whether the field has values beyond the prepared choices.
 * @throws {Error} If the request fails, values are unavailable or the response is invalid.
 * @throws {DOMException} If the request is aborted.
 */
export async function getVectorFieldValues(source, query, signal, fetchImplementation = globalThis.fetch) {
    const page = { field: query.field, search: query.search, offset: query.offset, limit: 50 };
    const uploaded = "uploadId" in source;
    const artifact = source.kind === "runArtifact";
    const url = artifact ? `/api/vector-rendering/artifacts/${encodeURIComponent(source.jobId)}/${encodeURIComponent(source.artifactId)}/field-values?${new URLSearchParams(page)}` : uploaded
        ? `/api/vector-uploads/${encodeURIComponent(source.uploadId)}/field-values?${new URLSearchParams(page)}`
        : "/api/catalog/vector-field-values";
    let response;
    try {
        response = await fetchImplementation(url, {
            method: uploaded || artifact ? "GET" : "POST", signal, credentials: "same-origin", cache: "no-store",
            headers: { Accept: "application/json", ...(!uploaded && !artifact ? { "Content-Type": "application/json" } : {}) },
            ...(!uploaded && !artifact ? { body: JSON.stringify({ collectionId: source.collectionId, itemId: source.itemId, ...page }) } : {}),
        });
    } catch (error) {
        if (error.name === "AbortError") throw error;
        throw new Error("Could not load available values. Check your connection.");
    }
    if (!response.ok) {
        if (uploaded && response.status === 404) {
            throw new Error("This private upload is unavailable. Open it in the browser that uploaded it, or upload it again.");
        }
        throw await vectorRenderingError(response, "available values");
    }
    const result = await response.json().catch(() => null);
    if (result?.field !== query.field || !Array.isArray(result.values) || result.values.length > page.limit ||
        result.values.some(value => typeof value !== "string") || typeof result.truncated !== "boolean" ||
        !(result.nextOffset === null || (Number.isSafeInteger(result.nextOffset) && result.values.length > 0 &&
            result.nextOffset === query.offset + result.values.length))) {
        throw new Error("Available values returned an invalid response.");
    }
    return result;
}

/**
 * Read the complete accepted filter's original-source extent independently of rendering.
 * @param {VectorFieldValueSource & {layerName?:string}} source Path-free Catalog, upload or owned run-result identity. A selected run feature includes its native layer name.
 * @param {ReturnType<typeof import("./filter.js").normalizeVectorFilter> & {featureIds?:readonly string[],lasso?:Object}} filter Complete accepted predicate, including a captured lasso or native IDs when supplied.
 * @param {AbortSignal} signal Cancellation when the view, predicate or map changes.
 * @param {typeof fetch} [fetchImplementation=globalThis.fetch] HTTP transport.
 * @return {Promise<{matched:number,bbox:[number,number,number,number]|null}>} Combined WGS84 original-feature envelopes with densified native edges, including a valid point or empty result.
 * @throws {Error} If authorization, the bounded read or response validation fails.
 * @throws {DOMException} If the request is aborted.
 */
export async function getVectorFilterExtent(source, filter, signal, fetchImplementation = globalThis.fetch) {
    const uploaded = "uploadId" in source;
    const artifact = source.kind === "runArtifact";
    let response;
    try {
        const spatial = filter.rules?.some(rule => rule.operator === "intersects");
        const artifactEndpoint = artifact && !spatial && filter.featureIds == null && filter.lasso == null;
        response = await fetchImplementation(artifactEndpoint ? `/api/vector-rendering/artifacts/${encodeURIComponent(source.jobId)}/${encodeURIComponent(source.artifactId)}/extent` : "/api/vector-sampling/extent", {
            method: "POST", signal, credentials: "same-origin", cache: "no-store",
            headers: { Accept: "application/json", "Content-Type": "application/json",
                ...(uploaded || spatial ? {"X-EOLab-Uploads": "1"} : {}), ...(artifact || spatial ? {"X-EOLab-Processing": "1"} : {}) },
            body: JSON.stringify({ ...(artifactEndpoint ? {} : artifact ? {kind: source.kind, jobId: source.jobId, artifactId: source.artifactId, layerName: source.layerName} : uploaded ? {uploadId: source.uploadId}
                : {collectionId: source.collectionId, itemId: source.itemId}), filter,
                ...(source.calculatedFields?.length ? {calculatedFields: source.calculatedFields} : {}) }),
        });
    } catch (error) {
        if (error.name === "AbortError") throw error;
        throw new Error("Could not find filtered features. Check your connection.");
    }
    if (!response.ok) throw await vectorRenderingError(response, "zoom");
    const result = await response.json().catch(() => null);
    const bbox = result?.bbox;
    if (!Number.isSafeInteger(result?.matched) || result.matched < 0 ||
        !(bbox === null || (result.matched > 0 && Array.isArray(bbox) && bbox.length === 4 &&
            bbox.every(Number.isFinite) && bbox[0] >= -180 && bbox[2] <= 180 &&
            bbox[1] >= -90 && bbox[3] <= 90 && bbox[0] <= bbox[2] && bbox[1] <= bbox[3]))) {
        throw new Error("Filtered features returned invalid bounds.");
    }
    return result;
}

/**
 * Admitted upload metadata tagged for the ordinary vector rendering pipeline.
 * @typedef {Omit<import("../uploads/api.js").VectorUpload,"kind"> & {kind:"upload"}} UploadedVectorSource
 */

/**
 * Catalog identity or private source metadata used by vector rendering.
 * @typedef {({collection:string,id:string,properties?:Object}|UploadedVectorSource|RunArtifactVectorSource) & {calculatedFields?:ReadonlyArray<import("../calculated-fields.js").CalculatedField>}} VectorSource
 */

/** Metadata for a generated vector read through its run owner's access boundary.
 * @typedef {Object} RunArtifactVectorSource
 * @property {"runArtifact"} kind Source reference family.
 * @property {string} jobId Owning run identifier.
 * @property {string} artifactId Published file identifier.
 * @property {string} layerName Native vector layer name.
 * @property {Object<string,string>} fields Original attribute names and types.
 * @property {number} featureCount Number of output features.
 * @property {number[]|null} bbox WGS84 bounds, or null for an empty result.
 * @property {"point"|"line"|"polygon"} geometryKind Source geometry family.
 * @property {string} [name] Display name supplied by the owning run.
 * @property {string} [defaultNumericField] Numeric column preferred for initial coloring.
 */

/** Read an owned vector result's metadata for the ordinary vector layer pipeline.
 * @param {{jobId:string,artifactId:string}} source Opaque run and file identity.
 * @param {AbortSignal} [signal] Cancel an obsolete display request.
 * @param {typeof fetch} [fetchImplementation=globalThis.fetch] Same-origin transport.
 * @return {Promise<RunArtifactVectorSource>} Validated, path-free source metadata.
 * @throws {Error} If access fails or metadata is invalid.
 * @throws {DOMException} If the request is aborted.
 */
export async function describeVectorArtifact(source, signal, fetchImplementation = globalThis.fetch) {
    const response = await fetchImplementation(`/api/vector-rendering/artifacts/${encodeURIComponent(source.jobId)}/${encodeURIComponent(source.artifactId)}`,
        {signal, credentials: "same-origin", cache: "no-store", headers: {Accept: "application/json"}});
    if (!response.ok) throw await vectorRenderingError(response, "result metadata");
    const result = await response.json();
    if (result?.kind !== "runArtifact" || result.jobId !== source.jobId || result.artifactId !== source.artifactId ||
        typeof result.layerName !== "string" || !result.layerName || !["point", "line", "polygon"].includes(result.geometryKind) ||
        !Number.isSafeInteger(result.featureCount) || result.featureCount < 0 || !result.fields || typeof result.fields !== "object" ||
        Array.isArray(result.fields) || Object.entries(result.fields).some(([name, type]) => !name || typeof type !== "string") ||
        !(result.bbox === null || Array.isArray(result.bbox) && result.bbox.length === 4 && result.bbox.every(Number.isFinite))) {
        throw new Error("The server returned invalid vector result metadata.");
    }
    return result;
}

/** Accepted view definitions and the metadata needed to use their values.
 * @typedef {Object} FieldCalculationResult
 * @property {ReadonlyArray<import("../calculated-fields.js").CalculatedField>} calculatedFields Accepted definitions in evaluation order.
 * @property {Object<string,string>} fields Original and calculated attribute types.
 * @property {number} featureCount Number of original features evaluated.
 * @property {Object<string,number>} missingCounts Number of empty results for each calculated field.
 */

/** Calculate a complete ordered set of fields over an authorized original vector.
 * Aborting cancels server work; no field is installed by this request.
 * @param {VectorFieldValueSource} source Path-free original source identity.
 * @param {ReadonlyArray<import("../calculated-fields.js").CalculatedField>} calculatedFields Complete candidate definitions.
 * @param {AbortSignal} [signal] Cancellation of the calculation.
 * @param {typeof fetch} [fetchImplementation=globalThis.fetch] HTTP transport.
 * @return {Promise<FieldCalculationResult>} Accepted definitions, combined metadata and whole-source counts.
 * @throws {Error} If validation or calculation fails.
 * @throws {DOMException} If cancelled.
 */
export async function calculateVectorFields(source, calculatedFields, signal, fetchImplementation = globalThis.fetch) {
    const identity = source.kind === "runArtifact" ? {kind: source.kind, jobId: source.jobId, artifactId: source.artifactId}
        : source.uploadId ? {uploadId: source.uploadId} : {collectionId: source.collectionId, itemId: source.itemId};
    const response = await fetchImplementation("/api/vector-calculations", {
        method: "POST", credentials: "same-origin", cache: "no-store", signal,
        headers: {"Content-Type": "application/json", Accept: "application/json", "X-EOLab-Uploads": "1", "X-EOLab-Processing": "1"},
        body: JSON.stringify({source: identity, calculatedFields}),
    });
    if (!response.ok) throw await vectorRenderingError(response, "field calculation");
    const result = await response.json();
    if (typeof result.detail === "string") throw new Error(result.detail);
    const definitions = validateCalculatedFields(result.calculatedFields);
    if (!result.fields || typeof result.fields !== "object" || Array.isArray(result.fields) ||
        Object.values(result.fields).some(type => typeof type !== "string") ||
        !Number.isSafeInteger(result.featureCount) || result.featureCount < 0 ||
        !result.missingCounts || typeof result.missingCounts !== "object" ||
        definitions.length !== calculatedFields.length || definitions.some((field, index) =>
            Object.keys(field).some(key => field[key] !== calculatedFields[index][key]) ||
            typeof result.fields[field.name] !== "string" || !Number.isSafeInteger(result.missingCounts[field.name]) ||
            result.missingCounts[field.name] < 0 || result.missingCounts[field.name] > result.featureCount)) {
        throw new Error("The server returned an invalid field calculation.");
    }
    return {...result, calculatedFields: definitions};
}

/** Check candidate formulas against the original field metadata shown by the browser.
 * This advisory check does not read or authorize a source; calculation rechecks its actual schema.
 * @param {ReadonlyArray<{name:string,type:string}>} fields Original fields, excluding calculated fields.
 * @param {ReadonlyArray<import("../calculated-fields.js").CalculatedField>} calculatedFields Complete candidate definitions in evaluation order.
 * @param {AbortSignal} [signal] Cancellation when the draft changes.
 * @param {typeof fetch} [fetchImplementation=globalThis.fetch] HTTP transport.
 * @return {Promise<void>} Completion after the supplied formulas pass validation.
 * @throws {Error} If a formula is invalid or validation is unavailable.
 * @throws {DOMException} If cancelled.
 */
export async function validateVectorFieldCalculation(fields, calculatedFields, signal, fetchImplementation = globalThis.fetch) {
    let response;
    try {
        response = await fetchImplementation("/api/vector-calculations/validate", {
            method: "POST", credentials: "same-origin", cache: "no-store", signal,
            headers: {"Content-Type": "application/json", Accept: "application/json"},
            body: JSON.stringify({fields: Object.fromEntries(fields.map(({name, type}) => [name, type])), calculatedFields}),
        });
    } catch (error) {
        if (error.name === "AbortError") throw error;
        throw new Error("Could not check the expression. Check your connection, then choose Calculate to retry.");
    }
    if (!response.ok) throw await vectorRenderingError(response, "expression check");
    if (response.status !== 204) throw new Error("The server returned an invalid expression check.");
}

const VECTOR_FAILURE_CATEGORIES = new Set([
    "reader_rejection",
    "connectivity",
    "authentication",
    "timeout",
    "configuration",
    "upstream_failure",
    "filter_count_queue_full",
    "filter_count_queue_timeout",
]);

/** Error returned by a vector assessment or publication boundary. */
export class VectorRenderingRequestError extends Error {
    /**
     * Create a rendering request failure.
     *
     * @param {string} message Browser-safe actionable detail.
     * @param {string|null} category Stable vector request failure category.
     */
    constructor(message, category = null) {
        super(message);
        this.name = "VectorRenderingRequestError";
        this.category = category;
    }
}

/**
 * Decode one failed vector rendering response.
 *
 * @param {Response} response Failed fetch response.
 * @param {string} action User-facing action phrase.
 * @return {Promise<VectorRenderingRequestError>} Decoded safe failure.
 */
async function vectorRenderingError(response, action) {
    let detail = null;
    try {
        detail = (await response.json())?.detail ?? null;
    } catch {
        detail = null;
    }
    if (
        detail !== null &&
        typeof detail === "object" &&
        VECTOR_FAILURE_CATEGORIES.has(detail.category) &&
        typeof detail.message === "string"
    ) {
        return new VectorRenderingRequestError(
            detail.message,
            detail.category
        );
    }
    if (typeof detail === "string" && detail.length > 0) {
        return new VectorRenderingRequestError(detail);
    }
    if (Array.isArray(detail)) return new VectorRenderingRequestError(detail.map(error => error.msg).join("; "));
    return new VectorRenderingRequestError(
        `Vector ${action} returned ${response.status}.`
    );
}

/**
 * Submit a same-origin polygon edit request through the vector source boundary.
 * @param {"feature"|"save"} action Exact feature read or private snapshot save.
 * @param {Object} body Path-free source, click or draft edits.
 * @param {AbortSignal} signal Cancellation owned by this edit session.
 * @return {Promise<Object>} Successful read or private-upload metadata.
 * @throws {Error} If the source, native read, or save is unavailable.
 * @throws {DOMException} If the request is aborted.
 */
async function requestPolygonEdit(action, body, signal) {
    const response = await fetch(`/api/vector-edits/${action}`, {
        method: "POST", credentials: "same-origin", cache: "no-store", signal,
        headers: {
            Accept: "application/json", "Content-Type": "application/json",
            "X-EOLab-Uploads": "1", "X-EOLab-Processing": "1",
        },
        body: JSON.stringify(body),
    });
    if (!response.ok) throw await vectorRenderingError(response, action === "save" ? "save" : "feature read");
    return response.json();
}

/**
 * Find polygons at a click or read every original vertex of a chosen polygon.
 * @param {Object} source Original vector identity and applied filter.
 * @param {{point:[number,number]}|{featureId:string}} target Longitude and latitude or native ID.
 * @param {AbortSignal} signal Cancellation of an obsolete read.
 * @return {Promise<{featureIds:string[],feature:{featureId:string,parts:[number,number][][][]}|null}>}
 * Overlapping feature choices and, for a single match, editable open rings.
 * @throws {Error} If the API is unavailable or returns invalid geometry.
 * @throws {DOMException} If the request is cancelled.
 */
export async function readPolygonEdit(source, target, signal) {
    const result = await requestPolygonEdit("feature", {source, target}, signal);
    const validId = value => typeof value === "string" && /^-?(0|[1-9][0-9]{0,18})$/.test(value);
    const positions = result.feature?.parts;
    const position = point => Array.isArray(point) && point.length === 2 && point.every(Number.isFinite);
    if (!Array.isArray(result.featureIds) || !result.featureIds.every(validId) || !(
        result.feature === null || (validId(result.feature?.featureId) && Array.isArray(positions) &&
            positions.length && positions.every(part => Array.isArray(part) && part.length &&
                part.every(ring => Array.isArray(ring) && ring.length >= 3 && ring.every(position))))
    )) throw new Error("The server returned an invalid polygon. Choose it again.");
    return result;
}

/**
 * Commit one polygon draft as a new immutable private GeoPackage.
 * @param {{source:Object,featureId:string,saveId:string,name:string,parts:(number|[number,number])[][][]}} draft
 * Original feature, a retry ID, and its ordered retained or replaced vertices.
 * @param {AbortSignal} signal Cancellation of an obsolete save.
 * @return {Promise<import("../uploads/api.js").VectorUpload>} Published private source metadata.
 * @throws {Error} If the draft cannot be admitted or the response is invalid.
 * @throws {DOMException} If the request is cancelled.
 */
export async function savePolygonEdit(draft, signal) {
    const result = await requestPolygonEdit("save", draft, signal);
    if (result?.kind !== "vector" || typeof result.id !== "string" || typeof result.name !== "string" ||
        typeof result.layer_name !== "string" || !["Polygon", "MultiPolygon"].includes(result.geometry_type) ||
        !result.fields || Array.isArray(result.fields) || typeof result.fields !== "object") {
        throw new Error("The server returned an invalid saved layer. Try showing it from Your uploads.");
    }
    return result;
}

/**
 * Send an opaque source identity to its vector rendering endpoint.
 *
 * @param {VectorSource} source Catalog Item, admitted upload or owned run result.
 * @param {"assessments"|"layers"|"styles"|"category-summaries"|
 * "numeric-classifications"|"filters"|"filter-counts"} action
 * Rendering action path.
 * @param {string} actionLabel User-facing failure action.
 * @param {typeof fetch} fetchImplementation HTTP implementation.
 * @param {Object} [additionalBody={}] Additional action-owned request fields.
 * @param {AbortSignal} [signal] Optional HTTP cancellation signal.
 * @return {Promise<Object>} Parsed response document.
 * @throws {VectorRenderingRequestError} If HTTP or JSON contracts fail.
 */
async function postVectorAction(
    source,
    action,
    actionLabel,
    fetchImplementation,
    additionalBody = {},
    signal = undefined,
) {
    const uploaded = source.kind === "upload";
    const artifact = source.kind === "runArtifact";
    const endpoint = artifact ? `artifacts/${encodeURIComponent(source.jobId)}/${encodeURIComponent(source.artifactId)}/${action}` : uploaded ? `uploads/${source.id}/${action}` : action;
    let response;
    try {
        response = await fetchImplementation(`/api/vector-rendering/${endpoint}`, {
            method: "POST",
            ...(signal === undefined ? {} : { signal }),
            headers: {
                Accept: "application/json",
                "Content-Type": "application/json",
                ...(uploaded ? { "X-EOLab-Uploads": "1" } : {}),
                ...(artifact ? { "X-EOLab-Processing": "1" } : {}),
            },
            body: JSON.stringify({
                ...(uploaded || artifact ? {} : { collectionId: source.collection, itemId: source.id }),
                ...(source.calculatedFields?.length ? {calculatedFields: source.calculatedFields} : {}),
                ...additionalBody,
            }),
        });
    } catch (error) {
        if (error.name === "AbortError") throw error;
        throw new VectorRenderingRequestError(
            `Vector ${actionLabel} could not reach the application.`
        );
    }
    if (!response.ok) {
        throw await vectorRenderingError(response, actionLabel);
    }
    try {
        return await response.json();
    } catch (error) {
        throw new VectorRenderingRequestError(
            `Vector ${actionLabel} returned an invalid response.`
        );
    }
}

/**
 * Assess one exact catalog vector source layer.
 *
 * @param {Object} item Selected vector STAC Item.
 * @param {typeof fetch} [fetchImplementation=globalThis.fetch] HTTP
 * implementation.
 * @return {Promise<Object>} Updated authoritative assessed Item.
 * @throws {VectorRenderingRequestError} If assessment fails.
 */
export function assessCatalogVector(item, fetchImplementation = globalThis.fetch) {
    return postVectorAction(
        item,
        "assessments",
        "assessment",
        fetchImplementation
    );
}

/**
 * Publish a catalog vector or this browser's uploaded polygons as a WMS layer.
 *
 * @param {VectorSource} source Catalog Item or admitted upload.
 * @param {typeof fetch} [fetchImplementation=globalThis.fetch] HTTP
 * implementation.
 * @return {Promise<Object>} Published bounded-WMS layer contract.
 * @throws {VectorRenderingRequestError} If publication fails.
 */
export async function publishVector(
    source,
    fetchImplementation = globalThis.fetch
) {
    const publication = await postVectorAction(
        source,
        "layers",
        "publication",
        fetchImplementation
    );
    if (
        !Array.isArray(publication?.bbox) ||
        publication.bbox.length !== 4 ||
        !publication.bbox.every(Number.isFinite) ||
        typeof publication.layerName !== "string" ||
        !["point", "line", "polygon"].includes(publication.geometryKind) ||
        publication.styleName !== `vector-${publication.geometryKind}` ||
        publication.style?.geometryKind !== publication.geometryKind
    ) {
        throw new VectorRenderingRequestError(
            "Vector publication returned an invalid layer contract."
        );
    }
    return publication;
}

/**
 * Apply a complete style to a published catalog vector or uploaded polygon layer.
 *
 * @param {VectorSource} source Catalog Item or admitted upload.
 * @param {Object} style Validated geometry-specific browser style state.
 * @param {typeof fetch} [fetchImplementation=globalThis.fetch] HTTP
 * implementation.
 * @return {Promise<Object>} Validated appearance and its opaque rendering approval.
 * @throws {VectorRenderingRequestError} If style application fails.
 */
export async function styleVector(
    source,
    style,
    fetchImplementation = globalThis.fetch,
) {
    const result = await postVectorAction(
        source,
        "styles",
        "styling",
        fetchImplementation,
        { style },
    );
    if (
        typeof result?.styleName !== "string" ||
        result.style?.geometryKind !== style.geometryKind
    ) {
        throw new VectorRenderingRequestError(
            "Vector styling returned an invalid style contract."
        );
    }
    return result;
}

/**
 * Summarize one authoritative scalar field through a bounded source read.
 *
 * @param {VectorSource} source Catalog Item or admitted upload.
 * @param {string} field Exact source attribute field.
 * @param {typeof fetch} [fetchImplementation=globalThis.fetch] HTTP
 * implementation.
 * @return {Promise<Object>} Normalized typed category summary.
 * @throws {VectorRenderingRequestError} If summary or response validation fails.
 */
export async function summarizeVectorCategories(
    source,
    field,
    fetchImplementation = globalThis.fetch,
) {
    const result = await postVectorAction(
        source,
        "category-summaries",
        "category summary",
        fetchImplementation,
        { field },
    );
    try {
        const summary = normalizeVectorCategorySummary(result);
        if (summary.field !== field) {
            throw new TypeError("Category summary field does not match the request.");
        }
        return summary;
    } catch (error) {
        throw new VectorRenderingRequestError(
            "Vector category summary returned an invalid response."
        );
    }
}

/**
 * Classify one authoritative numeric field through a bounded source read.
 *
 * @param {VectorSource} source Catalog Item or admitted upload.
 * @param {string} field Exact numeric source attribute field.
 * @param {"equal-interval"|"quantile"|"percentile-interval"} method Classification method.
 * @param {number} classCount Requested class count.
 * @param {typeof fetch} [fetchImplementation=globalThis.fetch] HTTP
 * implementation.
 * @return {Promise<Object>} Normalized numeric classification summary.
 * @throws {VectorRenderingRequestError} If classification or validation fails.
 */
export async function classifyVectorNumbers(
    source,
    field,
    method,
    classCount,
    fetchImplementation = globalThis.fetch,
) {
    const result = await postVectorAction(
        source,
        "numeric-classifications",
        "numeric classification",
        fetchImplementation,
        { field, method, classCount },
    );
    try {
        const summary = normalizeVectorNumericClassification(result);
        if (
            summary.field !== field || summary.method !== method ||
            summary.requestedClassCount !== classCount
        ) {
            throw new TypeError(
                "Numeric classification does not match the request."
            );
        }
        return summary;
    } catch (error) {
        throw new VectorRenderingRequestError(
            "Vector numeric classification returned an invalid response."
        );
    }
}

/**
 * Authorize a vector filter without changing global layer configuration.
 * @param {VectorSource} source Catalog Item or admitted upload.
 * @param {Object} filter Validated rule builder state.
 * @param {AbortSignal} [signal] Request cancellation.
 * @param {typeof fetch} [fetchImplementation=globalThis.fetch] HTTP implementation.
 * @return {Promise<Object>} Applied rules and opaque rendering identity.
 * @throws {VectorRenderingRequestError} If filtering fails or its response is invalid.
 * @throws {DOMException} If the requesting layer cancels the operation.
 */
export async function filterVector(source, filter, signal, fetchImplementation = globalThis.fetch) {
    const result = await postVectorAction(source, "filters", "filtering", fetchImplementation, { filter }, signal);
    if (typeof result?.layerName !== "string" || !/^eolab:[a-zA-Z0-9_.:-]+$/.test(result.layerName) ||
        JSON.stringify(result.filter) !== JSON.stringify(filter)) {
        throw new VectorRenderingRequestError("Vector filtering returned an invalid response.");
    }
    return result;
}

/**
 * Request exact counts independently of rendering; never accept partial totals.
 * @param {VectorSource} source Catalog Item or admitted upload.
 * @param {Object} filter Applied rules.
 * @param {AbortSignal} [signal] Count cancellation.
 * @param {typeof fetch} [fetchImplementation=globalThis.fetch] HTTP implementation.
 * @return {Promise<Object>} Exact counts or explicit unavailable counts.
 * @throws {VectorRenderingRequestError} If the queue is full, waiting expires,
 * or the request/response is invalid. Queue errors include their category.
 * @throws {DOMException} If the requesting layer cancels the count.
 */
export async function countVectorFilter(source, filter, signal, fetchImplementation = globalThis.fetch) {
    const result = await postVectorAction(source, "filter-counts", "filter count", fetchImplementation, { filter }, signal);
    const valid = result?.complete === false ? result.matched === null && result.total === null :
        result?.complete === true && Number.isSafeInteger(result.matched) && Number.isSafeInteger(result.total) &&
        result.matched >= 0 && result.total >= result.matched;
    if (!valid) throw new VectorRenderingRequestError("Vector filter count returned an invalid response.");
    return result;
}


/** Read an exact filtered parcel page or locate one original parcel on the map.
 * @param {{collectionId:string,itemId:string,calculatedFields?:Object[]}} source Catalog source and view fields.
 * @param {Object} filter Live applied map-layer filter.
 * @param {string} idField Original unique parcel field.
 * @param {{offset?:number,limit?:number,locate?:{type:string,value:string}|number[]}} query Page or selected ID/click.
 * @param {AbortSignal} signal Cancellation when the source, selection or workspace changes.
 * @return {Promise<{rows:Object[],offset:number,nextOffset:number|null}>} Filtered original rows and optional map focus.
 * @throws {Error} If the authoritative parcel source cannot be read.
 */
export async function readCatalogParcels(source, filter, idField, query, signal) {
    const response = await fetch("/api/vector-sampling/parcels/rows", {
        method: "POST", credentials: "same-origin", cache: "no-store", signal,
        headers: {"Content-Type": "application/json", "X-EOLab-Uploads": "1", "X-EOLab-Processing": "1"},
        body: JSON.stringify({collectionId: source.collectionId, itemId: source.itemId,
            calculatedFields: source.calculatedFields ?? [], filter, idField, ...query}),
    });
    if (!response.ok) {
        const result = await response.json().catch(() => ({}));
        throw new Error(typeof result.detail === "string" ? result.detail : "Could not read parcels.");
    }
    return response.json();
}

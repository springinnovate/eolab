/** Geographic areas and vector selection descriptors shared by maps and analysis. */
import { normalizeSamplingBox, samplingBoxBounds } from "./sampling-box.js";
import { validateCalculatedFields } from "./calculated-fields.js";

/** Readable labels for attribute comparisons in vector selections. @type {Readonly<Record<string,string>>} */
export const VECTOR_FILTER_OPERATOR_LABELS = Object.freeze({
    eq: "equals", ne: "does not equal", gt: ">", ge: "≥", lt: "<", le: "≤",
    contains: "contains", missing: "is missing", present: "is not missing",
});

/** Describe attribute and intersection rules in the order used by a vector selection.
 * @param {Object} filter Validated vector predicate with all/any matching.
 * @param {(id:string,source?:Object)=>string|undefined} layerName Name of the selected view or saved source.
 * @return {string} Conditions joined by AND or OR.
 */
export function describeVectorFilterRules(filter, layerName) {
    const rules = filter.rules.map(rule => rule.operator === "intersects"
        ? `Intersects ${layerName(rule.layerId, rule.source) ?? "polygon layer"}`
        : `${rule.field} ${VECTOR_FILTER_OPERATOR_LABELS[rule.operator]}${rule.value == null ? "" : ` ${JSON.stringify(rule.value)}`}`);
    return rules.join(filter.match === "any" ? " OR " : " AND ");
}

/** Name the polygons a layer contributes to an analysis.
 * @param {{featureIds?:string[],lasso?:Object,enabled:boolean,rules:Object[]}} filter Captured map selection and layer filter.
 * @return {string} Area label with a count for an explicit list of picked polygons.
 */
export function describePolygonScope(filter) {
    if (filter.lasso) return "Selected polygons";
    if (filter.featureIds) return `Selected polygons (${filter.featureIds.length.toLocaleString()})`;
    return filter.enabled && filter.rules.length ? "Matching features" : "Whole layer";
}

/**
 * Build the stable validation error used for malformed selected bounds.
 *
 * @return {Error} User-safe selected-bounds contract error.
 */
function rasterSelectedBoundsContractError() {
    return new Error("Raster statistics returned invalid selected bounds.");
}

/**
 * Validate one server-compatible WGS 84 statistics rectangle.
 *
 * @param {RasterSelectedBounds} bounds Candidate coordinate rectangle.
 * @return {RasterSelectedBounds} The validated non-wrapping WGS 84 bounds.
 * @throws {Error} If fields, ranges, or coordinate ordering are invalid.
 */
export function validateRasterSelectedBounds(bounds) {
    if (bounds === null || typeof bounds !== "object") {
        throw rasterSelectedBoundsContractError();
    }
    const fieldNames = ["west", "south", "east", "north"];
    if (
        Object.keys(bounds).length !== fieldNames.length ||
        !fieldNames.every((fieldName) => Object.hasOwn(bounds, fieldName))
    ) {
        throw rasterSelectedBoundsContractError();
    }
    const { west, south, east, north } = bounds;
    if (
        ![west, south, east, north].every(Number.isFinite) ||
        west < -180 || east > 180 || south < -90 || north > 90 ||
        !(west < east && south < north)
    ) {
        throw rasterSelectedBoundsContractError();
    }
    return bounds;
}

/** Sampling selection that includes the entire raster. */
export const WHOLE_RASTER_SAMPLING_AREA = Object.freeze({
    kind: "wholeRaster"
});

/** Capture the visible rectangle within the single geographic map world.
 * @param {{west:number,south:number,east:number,north:number}|null} bounds Visible WGS 84 map bounds.
 * @return {{kind:"selectedArea",selectedBounds:RasterSelectedBounds}} Independent rectangle, excluding blank map margins.
 * @throws {Error} If the map has no visible geographic area.
 */
export function captureMapViewportArea(bounds) {
    if (!bounds || ![bounds.west, bounds.south, bounds.east, bounds.north].every(Number.isFinite)) {
        throw new Error("The visible map area is unavailable. Move the map or choose another area.");
    }
    if (bounds.west === bounds.east || bounds.south === bounds.north) {
        throw new Error("The map has no visible area. Make room for the map, or choose another area.");
    }
    const selectedBounds = {west: Math.max(-180, bounds.west), south: Math.max(-90, bounds.south),
        east: Math.min(180, bounds.east), north: Math.min(90, bounds.north)};
    if (selectedBounds.west >= selectedBounds.east || selectedBounds.south >= selectedBounds.north) {
        throw new Error("Move the map inside the world bounds, or choose another area.");
    }
    return {kind: "selectedArea", selectedBounds};
}

/**
 * Validate and freeze a whole-raster, rectangular, geodesic-box or polygon area.
 *
 * @param {Object} [samplingArea=WHOLE_RASTER_SAMPLING_AREA] Candidate whole,
 * selected bounds, center/size sampling box, catalog selection or private polygon reference.
 * @return {Readonly<Object>} Validated immutable sampling area.
 * @throws {TypeError|RangeError} If the shape is invalid or a sampling box
 * crosses its supported pole/date-line boundary.
 */
export function normalizeRasterSamplingArea(
    samplingArea = WHOLE_RASTER_SAMPLING_AREA
) {
    if (samplingArea === null || typeof samplingArea !== "object") {
        throw new TypeError("Raster statistics sampling area is invalid.");
    }
    const keys = Object.keys(samplingArea).sort();
    if (
        samplingArea.kind === "wholeRaster" &&
        keys.length === 1 && keys[0] === "kind"
    ) {
        return WHOLE_RASTER_SAMPLING_AREA;
    }
    if (
        samplingArea.kind === "selectedArea" &&
        keys.length === 2 &&
        keys[0] === "kind" &&
        keys[1] === "selectedBounds"
    ) {
        return Object.freeze({
            kind: "selectedArea",
            selectedBounds: Object.freeze({
                ...validateRasterSelectedBounds(samplingArea.selectedBounds)
            })
        });
    }
    if (samplingArea.kind === "samplingBox" && keys.join() === "kind,samplingBox") {
        return Object.freeze({
            kind: "samplingBox",
            samplingBox: normalizeSamplingBox(samplingArea.samplingBox)
        });
    }
    if (samplingArea.kind === "catalogSelection" && keys.length === 2 &&
        keys[0] === "catalogSelection" && keys[1] === "kind") {
        return Object.freeze({ kind: "catalogSelection", catalogSelection: validateVectorSelection(samplingArea.catalogSelection) });
    }
    if (samplingArea.kind === "polygonArea" && keys.join() === "kind,polygonArea") {
        return Object.freeze({ kind: "polygonArea", polygonArea: validatePolygonAreaReference(samplingArea.polygonArea) });
    }
    throw new TypeError("Raster statistics sampling area is invalid.");
}

/** Validate an area for submission or recovery after the model vector inputs have been bound.
 * @param {Object} area Rectangle, sampling box, whole raster or original vector selection.
 * @return {Readonly<Object>} Immutable area with only path-free source identifiers.
 * @throws {TypeError|RangeError} If the area is missing, malformed or unavailable to a clip.
 */
export function normalizeClipSubmissionArea(area) {
    if (!area || area.kind === "polygonArea") throw new TypeError("Choose a download area first.");
    if (area.kind !== "catalogSelection") return normalizeRasterSamplingArea(area);
    if (Object.keys(area).sort().join() !== "catalogSelection,kind") throw new TypeError("Invalid clip area.");
    return Object.freeze({kind: area.kind, catalogSelection: validateVectorSelection(area.catalogSelection, true)});
}

/** Return the exact raster footprint prepared by a polygon selection reader.
 * @param {{selection?:Object,polygonArea?:Object}} snapshot Original vector predicate or session-owned drawing reference.
 * @return {Readonly<Object>} Immutable sampling area for histograms and raster statistics.
 * @throws {TypeError} If the source identity or drawing reference is invalid.
 */
export function polygonSamplingArea(snapshot) {
    return normalizeRasterSamplingArea(snapshot.polygonArea
        ? {kind: "polygonArea", polygonArea: snapshot.polygonArea}
        : {kind: "catalogSelection", catalogSelection: snapshot.selection});
}

/** Validate the opaque ID and checksum of an uploaded polygon snapshot.
 * @param {Object} reference Candidate browser-owned polygon input.
 * @return {Readonly<{id:string,sha256:string}>} Independent immutable reference.
 * @throws {TypeError} If the reference has unexpected or malformed fields.
 */
export function validatePolygonAreaReference(reference) {
    if (!reference || Object.keys(reference).sort().join() !== "id,sha256" ||
        typeof reference.id !== "string" || !/^[a-f0-9]{32}$/.test(reference.id) ||
        typeof reference.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(reference.sha256)) {
        throw new TypeError("Invalid polygon calculation area.");
    }
    return Object.freeze({ id: reference.id, sha256: reference.sha256 });
}

/** Compare two validated references for an exact polygon snapshot.
 * @param {{id:string,sha256:string}|null|undefined} left First polygon reference.
 * @param {{id:string,sha256:string}|null|undefined} right Second polygon reference.
 * @return {boolean} Whether both identify the same upload and geometry.
 */
export function polygonAreaReferencesEqual(left, right) {
    return !!left && !!right && left.id === right.id && left.sha256 === right.sha256;
}

/** Copy the committed saved drawing selection or the browser's temporary polygon input.
 * @param {Object|null} reference Opaque source and revision or upload ID and checksum.
 * @return {Readonly<Object>|null} Reference to the exact selected polygons.
 * @throws {TypeError} If the drawing identity or selected IDs are invalid.
 */
function drawingReference(reference) {
    if (reference === null) return null;
    if (!Object.hasOwn(reference, "drawingLayerId")) return validatePolygonAreaReference(reference);
    const {drawingLayerId, revision, featureIds} = reference;
    if (Object.keys(reference).sort().join() !== "drawingLayerId,featureIds,revision" ||
        !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(drawingLayerId) ||
        !Number.isSafeInteger(revision) || revision < 1 || !Array.isArray(featureIds) || featureIds.length > 500 ||
        !featureIds.every(id => typeof id === "string" && /^[a-zA-Z0-9-]{1,100}$/.test(id))) {
        throw new TypeError("Invalid saved drawing selection.");
    }
    return Object.freeze({drawingLayerId, revision, featureIds: Object.freeze([...featureIds])});
}

/** Keep the user's choices when saving or comparing views without retaining private read references.
 * @param {Object} filter Accepted filter or editor draft.
 * @return {Object} Field conditions and stable polygon-view IDs.
 */
export function viewFilter(filter) {
    return {enabled: filter.enabled, match: filter.match, rules: filter.rules.map(rule => rule.operator === "intersects"
        ? {operator: "intersects", layerId: rule.layerId} : rule)};
}

/** Show an empty view until all its saved polygon sources can be read.
 * @param {Object} filter Saved filter containing at least one spatial clause.
 * @return {Object} An empty selection, or the unrestricted view when filtering is disabled.
 */
export function waitingForPolygonLayer(filter) {
    if (!filter.enabled) return {...filter, rules: filter.rules.map(rule => rule.operator === "intersects"
        ? {...rule, source: {kind: "drawing", polygonArea: null}} : rule)};
    const rule = filter.rules.find(condition => condition.operator === "intersects");
    return {enabled: filter.enabled, match: "all", rules: [{operator: "intersects", layerId: rule.layerId,
        source: {kind: "drawing", polygonArea: null}}]};
}

/** Validate and copy the source identity and filter for selected vector features.
 * @param {Object} value Original vector identity and typed predicate.
 * @param {boolean} [allowCaptured=false] Allow a private vector attachment at the Processing boundary.
 * @return {Readonly<Object>} Deeply immutable source identity, layer and filter.
 * @throws {TypeError} For paths, geometry, malformed identity or filter fields.
 */
export function validateVectorSelection(value, allowCaptured = false) {
    const captured = allowCaptured === true && value?.kind === "capturedVector";
    const uploaded = value?.uploadId !== undefined;
    const artifact = value?.kind === "runArtifact";
    const keys = captured ? ["filter", "kind", "layerName", "reference"] :
        artifact ? ["artifactId", "filter", "jobId", "kind", "layerName"] : uploaded ? ["filter", "layerName", "uploadId"] : ["assetKey", "collectionId", "filter", "itemId", "layerName"];
    if (value && Object.hasOwn(value, "calculatedFields")) keys.push("calculatedFields");
    if (!value || typeof value !== "object" || Object.keys(value).sort().join() !== keys.sort().join() ||
        typeof value.layerName !== "string" || !value.layerName) throw new TypeError("Invalid vector selection identity");
    if (captured ? value.layerName !== "features" :
        artifact ? typeof value.jobId !== "string" || !/^[0-9a-f]{32}$/.test(value.jobId) ||
        typeof value.artifactId !== "string" || !/^[0-9a-f]{32}$/.test(value.artifactId) || value.layerName.length > 256 :
        uploaded ? typeof value.uploadId !== "string" || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value.uploadId) :
        value.collectionId !== "eolab-mounted-vectors" ||
        typeof value.itemId !== "string" || value.itemId.length > 128 || !/^[A-Za-z0-9][A-Za-z0-9._~-]*$/.test(value.itemId) ||
        typeof value.assetKey !== "string" || !value.assetKey || value.assetKey.length > 256 || value.layerName.length > 256)
        throw new TypeError("Invalid vector selection identity");
    const filter = validateSelectionFilter(value.filter);
    const identity = captured ? {kind: "capturedVector", reference: validatePolygonAreaReference(value.reference), layerName: value.layerName}
        : artifact ? {kind: "runArtifact", jobId: value.jobId, artifactId: value.artifactId, layerName: value.layerName}
        : uploaded ? {uploadId: value.uploadId, layerName: value.layerName}
            : {collectionId: value.collectionId, itemId: value.itemId, assetKey: value.assetKey, layerName: value.layerName};
    return Object.freeze({...identity, filter,
        ...(Object.hasOwn(value, "calculatedFields") ? {calculatedFields: validateCalculatedFields(value.calculatedFields)} : {})});
}

/** Validate a captured filter, including the original layers used by a filtered drawing.
 * @param {Object} input Filter received with a selected vector or drawing.
 * @return {Readonly<Object>} Immutable field and spatial conditions.
 * @throws {TypeError} If a condition or referenced source is invalid.
 */
function validateSelectionFilter(input) {
    if (!input || !["enabled,match,rules", "enabled,lasso,match,rules", "enabled,featureIds,match,rules", "enabled,featureIds,lasso,match,rules"].includes(Object.keys(input).sort().join()) ||
        typeof input.enabled !== "boolean" || !["all", "any"].includes(input.match) ||
        !Array.isArray(input.rules) || input.rules.length > 12) throw new TypeError("Invalid vector selection filter");
    const rules = input.rules.map(rule => {
        if (rule?.operator === "intersects") {
            if (Object.keys(rule).sort().join() !== "layerId,operator,source" ||
                !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(rule.layerId)) throw new TypeError("Invalid polygon layer condition.");
            let source;
            if (rule.source?.kind === "drawing" && ["kind,polygonArea", "filter,kind,polygonArea"].includes(Object.keys(rule.source).sort().join())) {
                source = Object.freeze({kind: "drawing", polygonArea: drawingReference(rule.source.polygonArea),
                    ...(Object.hasOwn(rule.source, "filter") ? {filter: validateSelectionFilter(rule.source.filter)} : {})});
            } else source = validateVectorSelection(rule.source);
            return Object.freeze({operator: "intersects", layerId: rule.layerId, source});
        }
        if (!rule || Object.keys(rule).sort().join() !== "field,operator,value" ||
            typeof rule.field !== "string" || !rule.field || rule.field.length > 256 || /[\u0000-\u001f]/.test(rule.field) ||
            !["eq", "ne", "gt", "ge", "lt", "le", "contains", "missing", "present"].includes(rule.operator) ||
            !(rule.value === null || typeof rule.value === "boolean" ||
              typeof rule.value === "number" && Number.isFinite(rule.value) && Math.abs(rule.value) <= Number.MAX_SAFE_INTEGER ||
              typeof rule.value === "string" && rule.value.length <= 256 && !/[\u0000-\u001f]/.test(rule.value))) throw new TypeError("Invalid vector selection rule");
        return Object.freeze({ field: rule.field, operator: rule.operator, value: rule.value });
    });
    const filter = {enabled: input.enabled, match: input.match, rules: Object.freeze(rules)};
    if (Object.hasOwn(input, "featureIds")) {
        if (!Array.isArray(input.featureIds) || !input.featureIds.every(value => typeof value === "string" && /^(0|-?[1-9]\d{0,18})$/.test(value) &&
            BigInt(value) >= -(2n ** 63n) && BigInt(value) < 2n ** 63n)) throw new TypeError("Invalid selected feature IDs.");
        filter.featureIds = Object.freeze([...input.featureIds]);
    }
    if (Object.hasOwn(input, "lasso")) {
        const ring = input.lasso?.coordinates?.[0];
        if (input.lasso?.type !== "Polygon" || input.lasso.coordinates.length !== 1 ||
            !Array.isArray(ring) || ring.length < 4 || ring.length > 2001 ||
            !ring.every(point => Array.isArray(point) && point.length === 2 && point.every(Number.isFinite) &&
                Math.abs(point[0]) <= 180 && Math.abs(point[1]) <= 85.05112878) ||
            ring[0][0] !== ring.at(-1)[0] || ring[0][1] !== ring.at(-1)[1]) throw new TypeError("Invalid selection lasso.");
        filter.lasso = Object.freeze({type: "Polygon", coordinates: Object.freeze([Object.freeze(ring.map(point => Object.freeze([...point])))])});
    }
    return Object.freeze(filter);
}

/** Does this selection depend on a map gesture, picked features, or another map's polygon view?
 * Independent Catalog map layers can retain attribute rules. For a spatial selection the
 * source layer can be displayed while the captured geometry determines the zoom bounds.
 * @param {Object} filter Validated feature selection descriptor.
 * @return {boolean} Whether an independent display needs the source layer and a separate selection extent.
 */
export function needsSourceLayerForSelection(filter) {
    return filter.featureIds != null || filter.lasso != null ||
        (filter.enabled && filter.rules.some(rule => rule.operator === "intersects"));
}

/** Compare the source, layer, definitions and filter of original-source vector selections.
 * @param {Object|null|undefined} left First selection descriptor.
 * @param {Object|null|undefined} right Second selection descriptor.
 * @return {boolean} Whether both descriptors identify the same exact selection.
 * @throws {TypeError} When a present descriptor violates its public contract.
 */
export function vectorSelectionsEqual(left, right) {
    if (left == null || right == null) return false;
    return JSON.stringify(validateVectorSelection(left)) === JSON.stringify(validateVectorSelection(right));
}

/** Return the geographic envelope used only to screen raster source candidates.
 * @param {Object|null} area Validated rectangle, sampling box or another area kind.
 * @return {Object|null} Read-window envelope, or null for a nonrectangular source selection.
 */
export function rasterSamplingAreaBounds(area) {
    return area?.kind === "samplingBox" ? samplingBoxBounds(area.samplingBox)
        : area?.kind === "selectedArea" ? area.selectedBounds : null;
}

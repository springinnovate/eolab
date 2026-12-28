/** Versioned, portable saved-map document validation and construction. */
import { validateCalculatedFields } from "../calculated-fields.js";
import { validateFeatureFieldFormats } from "../feature-field-formats.js";
import { VISITOR_CONTROL_PARENTS, VISITOR_CONTROLS_VERSION } from "../visitor-controls.js";

export const SAVED_MAP_VIEW_FORMAT = "eolab-map-view";
export const SAVED_MAP_VIEW_SCHEMA_VERSION = 5;
export const MAX_SAVED_MAP_VIEW_BYTES = 512 * 1024;

const MAX_IDENTITY_LENGTH = 512;
const MAX_VERSION_LENGTH = 100;
const MAX_APPEARANCE_DEFINITION_BYTES = 65536;

/** Error raised when a saved-map document violates its contract. */
export class SavedMapViewValidationError extends Error {
    /**
     * Create a user-facing saved-map validation error.
     *
     * @param {string} message Specific contract failure.
     */
    constructor(message) {
        super(message);
        this.name = "SavedMapViewValidationError";
    }
}

/** A recognizable EOLab document whose saved settings this viewer cannot open. */
export class IncompatibleSavedMap extends SavedMapViewValidationError {}

/**
 * Build and validate one canonical portable map document.
 *
 * @param {Object} candidate Complete saved-map fields.
 * @param {{privateWorkspace?:boolean}} [options] Allow device-only bindings for the personal workspace.
 * @return {Readonly<Object>} Frozen canonical document.
 * @throws {SavedMapViewValidationError} If the document includes unsupported settings.
 */
export function createSavedMapView(candidate, options) {
    return validateSavedMapView({
        format: SAVED_MAP_VIEW_FORMAT,
        schemaVersion: SAVED_MAP_VIEW_SCHEMA_VERSION,
        basemap: "detailed",
        ...candidate,
    }, options);
}

/**
 * Parse one bounded JSON document from an untrusted transport.
 *
 * @param {string} serialized Candidate JSON text.
 * @param {{privateWorkspace?:boolean}} [options] Read device-only bindings only from personal storage.
 * @return {Readonly<Object>} Frozen canonical saved-map document.
 * @throws {SavedMapViewValidationError} If size, JSON, or fields are invalid.
 */
export function parseSavedMapView(serialized, options) {
    if (typeof serialized !== "string") {
        throw new SavedMapViewValidationError("Saved map content must be text.");
    }
    if (new TextEncoder().encode(serialized).byteLength > MAX_SAVED_MAP_VIEW_BYTES) {
        throw new SavedMapViewValidationError(
            "Saved map content must be 512 KiB or smaller."
        );
    }
    let candidate;
    try {
        candidate = JSON.parse(serialized);
    } catch {
        throw new SavedMapViewValidationError(
            "The saved map content is not valid JSON."
        );
    }
    try {
        return validateSavedMapView(candidate, options);
    } catch (error) {
        if (candidate?.format === SAVED_MAP_VIEW_FORMAT && error instanceof SavedMapViewValidationError) {
            throw new IncompatibleSavedMap(error.message);
        }
        throw error;
    }
}

/**
 * Serialize one already validated saved-map document.
 *
 * @param {Readonly<Object>} savedMapView Document returned by createSavedMapView or parseSavedMapView.
 * @return {string} Compact JSON text within the UTF-8 save limit.
 * @throws {SavedMapViewValidationError} If the serialized document exceeds the save limit.
 */
export function serializeSavedMapView(savedMapView) {
    const serialized = JSON.stringify(savedMapView);
    if (new TextEncoder().encode(serialized).byteLength > MAX_SAVED_MAP_VIEW_BYTES) {
        throw new SavedMapViewValidationError(
            "Map settings exceed the 512 KiB save limit. Remove some layers or simplify their styles."
        );
    }
    return serialized;
}

/**
 * Validate and normalize the complete saved-map contract.
 * Optional visitor choices keep their own version within saved-map version 5.
 *
 * @param {unknown} candidate Untrusted parsed value.
 * @param {{privateWorkspace?:boolean}} [options] Accept private references on stored Catalog layers and drawings.
 * @return {Readonly<Object>} Frozen canonical document.
 * @throws {SavedMapViewValidationError} If a required setting is missing or invalid.
 */
function validateSavedMapView(candidate, {privateWorkspace = false} = {}) {
    requirePlainObject(candidate, "Saved map");
    if (candidate.format !== SAVED_MAP_VIEW_FORMAT) {
        throw new SavedMapViewValidationError("This content is not an EOLab saved map.");
    }
    if (!Number.isInteger(candidate.schemaVersion)) {
        throw new SavedMapViewValidationError("The saved map is missing a valid document version.");
    }
    if (candidate.schemaVersion !== SAVED_MAP_VIEW_SCHEMA_VERSION) {
        throw new SavedMapViewValidationError(
            `This map uses an unsupported format. Open a map saved in version ${SAVED_MAP_VIEW_SCHEMA_VERSION}.`
        );
    }
    requireExactKeys(
        candidate,
        ["format", "schemaVersion", "viewer", "createdAt", "viewport", "layers", "basemap",
            ...(Object.hasOwn(candidate, "mapLegend") ? ["mapLegend"] : []),
            ...(Object.hasOwn(candidate, "visitorControls") ? ["visitorControls"] : [])],
        "Saved map"
    );
    requirePlainObject(candidate.viewer, "Viewer");
    requireExactKeys(candidate.viewer, ["version", "origin"], "Viewer");
    const version = requireBoundedString(
        candidate.viewer.version,
        MAX_VERSION_LENGTH,
        "Viewer version"
    );
    const origin = validateOrigin(candidate.viewer.origin);
    const createdAt = validateTimestamp(candidate.createdAt);
    const viewport = validateViewport(candidate.viewport);
    if (!["detailed", "carto", "maptiler", "maptiler-streets", "outlines", "none"].includes(candidate.basemap)) {
        throw new SavedMapViewValidationError("Saved basemap provider is invalid.");
    }
    if (!Array.isArray(candidate.layers)) {
        throw new SavedMapViewValidationError("Saved map layers must be a list.");
    }
    if (Object.hasOwn(candidate, "mapLegend")) {
        requirePlainObject(candidate.mapLegend, "Map legend");
        requireExactKeys(candidate.mapLegend, ["visible", "collapsed"], "Map legend");
        if (typeof candidate.mapLegend.visible !== "boolean" || typeof candidate.mapLegend.collapsed !== "boolean") {
            throw new SavedMapViewValidationError("Map legend visibility and collapse state must be boolean.");
        }
    }
    const visitorControls = Object.hasOwn(candidate, "visitorControls")
        ? validateVisitorControls(candidate.visitorControls) : undefined;
    const viewIds = new Set();
    const layers = candidate.layers.map(layer => {
        requirePlainObject(layer, "Saved layer");
        if (Object.hasOwn(layer, "filterViewId")) {
            if (typeof layer.filterViewId !== "string" || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(layer.filterViewId) || viewIds.has(layer.filterViewId)) {
                throw new SavedMapViewValidationError("Each polygon filter view needs a unique ID.");
            }
            viewIds.add(layer.filterViewId);
        }
        if (Object.hasOwn(layer, "legendIncluded") && typeof layer.legendIncluded !== "boolean") {
            throw new SavedMapViewValidationError("Layer legend inclusion must be boolean.");
        }
        if (Object.hasOwn(layer, "isCustom") && typeof layer.isCustom !== "boolean") {
            throw new SavedMapViewValidationError("Custom layer presentation must be boolean.");
        }
        if (layer.sharedAnnotation !== undefined) return validateAnnotationReference(layer);
        // Only the private workspace carries a binding. Keep it outside the portable layer contracts.
        const validate = Object.hasOwn(layer, "drawingLayerId") ? validateDrawingReference : validateLayer;
        if (!privateWorkspace || !Object.hasOwn(layer, "workspaceBinding") || !(layer.drawingLayerId || layer.catalogItem)) {
            return validate(layer);
        }
        const {workspaceBinding, ...definition} = layer;
        return Object.freeze({...validate(definition), workspaceBinding: requireBoundedString(workspaceBinding, 100, "Saved layer reference")});
    });
    const identities = new Set();
    for (const layer of layers) {
        if (!layer.sharedAnnotation) continue;
        const key = layer.sharedAnnotation.id;
        if (identities.has(key)) {
            throw new SavedMapViewValidationError(
                "Saved maps cannot repeat a shared polygon layer."
            );
        }
        identities.add(key);
    }
    return Object.freeze({
        format: SAVED_MAP_VIEW_FORMAT,
        schemaVersion: candidate.schemaVersion,
        viewer: Object.freeze({ version, origin }),
        createdAt,
        viewport,
        basemap: candidate.basemap,
        layers: Object.freeze(layers),
        ...(candidate.mapLegend ? { mapLegend: Object.freeze({ ...candidate.mapLegend }) } : {}),
        ...(visitorControls === undefined ? {} : { visitorControls }),
    });
}

/**
 * Validate explicitly stored visitor choices, including choices overridden by a parent.
 * @param {unknown} candidate Untrusted visitor settings from a saved map.
 * @return {Readonly<import("../visitor-controls.js").VisitorControls>} Frozen version and stored choices.
 * @throws {SavedMapViewValidationError} If the version, capabilities, or values are invalid.
 */
function validateVisitorControls(candidate) {
    requirePlainObject(candidate, "Visitor controls");
    requireExactKeys(candidate, ["version", "choices",
        ...["initialPanels", "modelIds"].filter(key => Object.hasOwn(candidate, key))], "Visitor controls");
    if (candidate.version !== VISITOR_CONTROLS_VERSION) {
        throw new SavedMapViewValidationError("This map uses a visitor controls version this viewer does not support.");
    }
    requirePlainObject(candidate.choices, "Visitor choices");
    for (const [id, enabled] of Object.entries(candidate.choices)) {
        if (!Object.hasOwn(VISITOR_CONTROL_PARENTS, id) || typeof enabled !== "boolean") {
            throw new SavedMapViewValidationError("Visitor choices must use supported controls and true or false values.");
        }
    }
    if (Object.hasOwn(candidate, "initialPanels")) {
        requirePlainObject(candidate.initialPanels, "Visitor initial panels");
        for (const [id, open] of Object.entries(candidate.initialPanels)) {
            if (!["catalog", "mapContents"].includes(id) || typeof open !== "boolean") {
                throw new SavedMapViewValidationError("Visitor initial panels must use Catalog or Map layers and true or false values.");
            }
        }
    }
    if (Object.hasOwn(candidate, "modelIds") && (!Array.isArray(candidate.modelIds) ||
        candidate.modelIds.some(id => typeof id !== "string" || !/^[a-z][a-z0-9_-]{0,63}$/.test(id)) ||
        new Set(candidate.modelIds).size !== candidate.modelIds.length)) {
        throw new SavedMapViewValidationError("Visitor model selections must use distinct recipe IDs.");
    }
    return Object.freeze({ version: VISITOR_CONTROLS_VERSION, choices: Object.freeze({ ...candidate.choices }),
        ...(candidate.modelIds === undefined ? {} : { modelIds: Object.freeze([...candidate.modelIds]) }),
        ...(candidate.initialPanels === undefined ? {} : { initialPanels: Object.freeze({ ...candidate.initialPanels }) }),
    });
}

/**
 * Validate a linked drawing's identity and local view without accepting its geometry or edit access.
 * Repeated references may have independent names, filters and appearances.
 * @param {Object} candidate Untrusted drawing layer entry.
 * @return {Readonly<Object>} Independent portable drawing view.
 * @throws {SavedMapViewValidationError} If identity or view fields are invalid.
 */
function validateDrawingReference(candidate) {
    requireExactKeys(candidate, ["drawingLayerId", "visible", "opacity", "appearance",
        ...["isCustom", "customName", "legendIncluded", "filter", "filterViewId"].filter(key => Object.hasOwn(candidate, key))], "Saved drawing");
    if (typeof candidate.drawingLayerId !== "string" ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(candidate.drawingLayerId)) {
        throw new SavedMapViewValidationError("Saved drawing identifier is invalid.");
    }
    if (Object.hasOwn(candidate, "isCustom") && candidate.isCustom !== true) {
        throw new SavedMapViewValidationError("Saved drawings must be Custom layers.");
    }
    const appearance = candidate.appearance;
    requirePlainObject(appearance, "Drawing appearance");
    requireExactKeys(appearance, ["color", "outline", "weight", "fillOpacity", "labels"], "Drawing appearance");
    if (typeof candidate.visible !== "boolean" || !Number.isFinite(candidate.opacity) || candidate.opacity < 0 || candidate.opacity > 1 ||
        typeof appearance.color !== "string" || !/^#[0-9a-f]{6}$/i.test(appearance.color) ||
        typeof appearance.outline !== "string" || !/^#[0-9a-f]{6}$/i.test(appearance.outline) ||
        !Number.isFinite(appearance.weight) || appearance.weight < 0 || appearance.weight > 10 ||
        !Number.isFinite(appearance.fillOpacity) || appearance.fillOpacity < 0 || appearance.fillOpacity > 1 ||
        typeof appearance.labels !== "boolean") {
        throw new SavedMapViewValidationError("Saved drawing appearance is invalid.");
    }
    if (Object.hasOwn(candidate, "filter")) validateSavedFilter(candidate.filter);
    return Object.freeze({...structuredClone(candidate),
        ...(Object.hasOwn(candidate, "customName") ? {customName: validateLayerName(candidate.customName)} : {})});
}

/**
 * Validate a same-site invitation and local appearance without accepting polygons or credentials.
 * @param {Object} candidate Untrusted annotation layer entry.
 * @return {Readonly<Object>} Independent portable layer reference.
 * @throws {SavedMapViewValidationError} If any field is unsupported or invalid.
 */
function validateAnnotationReference(candidate) {
    requirePlainObject(candidate, "Shared layer");
    requireExactKeys(candidate, ["sharedAnnotation", "visible", "opacity", "appearance",
        ...(Object.hasOwn(candidate, "legendIncluded") ? ["legendIncluded"] : []),
        ...(Object.hasOwn(candidate, "filter") ? ["filter"] : []),
        ...(Object.hasOwn(candidate, "filterViewId") ? ["filterViewId"] : []),
        ...(Object.hasOwn(candidate, "isCustom") ? ["isCustom"] : [])], "Shared layer");
    const reference = candidate.sharedAnnotation;
    requirePlainObject(reference, "Shared layer reference");
    requireExactKeys(reference, ["id", "joinCode"], "Shared layer reference");
    if (typeof reference.id !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(reference.id) ||
        typeof reference.joinCode !== "string" || !/^[A-Z2-9]{8}$/.test(reference.joinCode)) {
        throw new SavedMapViewValidationError("Shared layer invitation is invalid.");
    }
    const appearance = candidate.appearance;
    requirePlainObject(appearance, "Layer appearance");
    requireExactKeys(appearance, ["outline", "weight", "fillOpacity", "labels"], "Layer appearance");
    if (typeof candidate.visible !== "boolean" || !Number.isFinite(candidate.opacity) || candidate.opacity < 0 || candidate.opacity > 1 ||
        typeof appearance.outline !== "string" || !/^#[0-9a-f]{6}$/i.test(appearance.outline) ||
        !Number.isFinite(appearance.weight) || appearance.weight < 0 || appearance.weight > 10 ||
        !Number.isFinite(appearance.fillOpacity) || appearance.fillOpacity < 0 || appearance.fillOpacity > 1 ||
        typeof appearance.labels !== "boolean") {
        throw new SavedMapViewValidationError("Shared layer appearance is invalid.");
    }
    if (Object.hasOwn(candidate, "filter")) validateSavedFilter(candidate.filter);
    return Object.freeze(structuredClone(candidate));
}

/**
 * Validate the settings for one layer that can open in someone else's workspace.
 * @param {unknown} candidate Layer from a same-site link or a retained view.
 * @return {Readonly<Object>} Detached, validated layer with its ordinary source reference.
 * @throws {SavedMapViewValidationError} If it is private, relies on another view, or is malformed.
 */
export function validateLinkedLayer(candidate) {
    requirePlainObject(candidate, "Shared layer");
    if (Object.hasOwn(candidate, "filterViewId")) throw new SavedMapViewValidationError("A layer link cannot include a map-specific layer ID.");
    requireIndependentLayerFilter(candidate.filter);
    if (Object.hasOwn(candidate, "drawingLayerId")) return validateDrawingReference(candidate);
    if (Object.hasOwn(candidate, "sharedAnnotation")) return validateAnnotationReference(candidate);
    if (Object.hasOwn(candidate, "catalogItem") || Object.hasOwn(candidate, "temporalSource")) return validateLayer(candidate);
    throw new SavedMapViewValidationError("Choose a catalog layer or a drawing to share.");
}

/** Check that a filter can travel with one layer before saving or sharing its source.
 * @param {Object|undefined} filter Saved field conditions or a drawing's applied filter.
 * @return {void}
 * @throws {SavedMapViewValidationError} If a rule needs another polygon layer.
 */
export function requireIndependentLayerFilter(filter) {
    if (Array.isArray(filter?.rules) && filter.rules.some(rule => rule?.operator === "intersects")) {
        throw new SavedMapViewValidationError("This filter uses another polygon layer. Use Publish map to share both layers together.");
    }
}

/** Identify raster and GeoJSON results saved only in this browser's workspace.
 * Only GeoPackage results can carry named vector layers in published maps.
 * @param {Object} layer Saved layer candidate.
 * @return {boolean} Whether the reference identifies a whole run file.
 */
export function isWorkspaceOnlyResult(layer) {
    return Boolean(layer.runArtifact && !Object.hasOwn(layer.runArtifact, "layerName"));
}

/**
 * Validate a layer's source reference and saved appearance.
 * Run results identify a file, plus its layer name for GeoPackages only.
 * Upload identifiers locate data; they never grant another browser access.
 * isCustom preserves the card's presentation without changing its source identity.
 * When absent, restoration uses the source owner's ordinary presentation.
 * isDuplicate records a private vector copy that can open the geometry editor.
 * A temporal source saved before its first observation omits the time and reopens its variable's latest month.
 *
 * @param {unknown} candidate Untrusted layer value.
 * @return {Readonly<Object>} Frozen normalized layer entry.
 * @throws {SavedMapViewValidationError} If the identity or presentation is invalid.
 */
function validateLayer(candidate) {
    requirePlainObject(candidate, "Saved layer");
    const isUpload = Object.hasOwn(candidate, "uploadId");
    const isPin = Object.hasOwn(candidate, "pinId");
    const isTemporal = Object.hasOwn(candidate, "temporalSource");
    const isArtifact = Object.hasOwn(candidate, "runArtifact");
    const workspaceResult = isWorkspaceOnlyResult(candidate);
    const allowVectorFields = !isTemporal && !isPin && !workspaceResult;
    requireExactKeys(
        candidate,
        [isPin ? "pinId" : isTemporal ? "temporalSource" : isUpload ? "uploadId" : isArtifact ? "runArtifact" : "catalogItem", "visible", "opacity", "style",
            ...(Object.hasOwn(candidate, "legendIncluded") ? ["legendIncluded"] : []),
            ...(Object.hasOwn(candidate, "isCustom") ? ["isCustom"] : []),
            ...(isUpload && Object.hasOwn(candidate, "isDuplicate") ? ["isDuplicate"] : []),
            ...(workspaceResult && Object.hasOwn(candidate, "resultName") ? ["resultName"] : []),
            ...(Object.hasOwn(candidate, "customName") ? ["customName"] : []),
            ...(allowVectorFields && Object.hasOwn(candidate, "filter") ? ["filter"] : []),
            ...(allowVectorFields && Object.hasOwn(candidate, "filterViewId") ? ["filterViewId"] : []),
            ...(allowVectorFields && Object.hasOwn(candidate, "calculatedFields") ? ["calculatedFields"] : []),
            ...(allowVectorFields && Object.hasOwn(candidate, "fieldFormats") ? ["fieldFormats"] : [])],
        "Saved layer"
    );
    let customName;
    if (Object.hasOwn(candidate, "customName")) {
        customName = validateLayerName(candidate.customName);
    }
    let identity;
    if (isPin) {
        if (typeof candidate.pinId !== "string" || !/^[a-f0-9]{32}$/.test(candidate.pinId)) {
            throw new SavedMapViewValidationError("Pinned layer identifier is invalid.");
        }
        identity = {pinId: candidate.pinId};
    } else if (isTemporal) {
        const source = candidate.temporalSource;
        requirePlainObject(source, "Temporal source");
        const hasTime = Object.hasOwn(source, "time");
        requireExactKeys(source, ["collectionId", "itemId", "variable", ...(hasTime ? ["time"] : [])], "Temporal source");
        if (hasTime && (typeof source.time !== "string" || !/T.*(?:Z|[+-]\d{2}:\d{2})$/.test(source.time) ||
            !Number.isFinite(Date.parse(source.time)))) {
            throw new SavedMapViewValidationError("Observation time must be a valid timestamp with a timezone.");
        }
        identity = { temporalSource: Object.freeze({
            collectionId: requireBoundedString(source.collectionId, MAX_IDENTITY_LENGTH, "Catalog Collection id"),
            itemId: requireBoundedString(source.itemId, MAX_IDENTITY_LENGTH, "Catalog Item id"),
            variable: requireBoundedString(source.variable, MAX_IDENTITY_LENGTH, "Variable"),
            ...(hasTime ? {time: new Date(source.time).toISOString()} : {}),
        }) };
    } else if (isArtifact) {
        const source = candidate.runArtifact;
        requirePlainObject(source, "Run result");
        requireExactKeys(source, workspaceResult ? ["jobId", "artifactId"] : ["jobId", "artifactId", "layerName"], "Run result");
        if (typeof source.jobId !== "string" || !/^[0-9a-f]{32}$/.test(source.jobId) ||
            typeof source.artifactId !== "string" || !/^[0-9a-f]{32}$/.test(source.artifactId)) {
            throw new SavedMapViewValidationError("Run result identifiers are invalid.");
        }
        identity = {runArtifact: Object.freeze(workspaceResult ? {...source} :
            {...source, layerName: requireBoundedString(source.layerName, 256, "Vector layer name")})};
    } else if (isUpload) {
        if (typeof candidate.uploadId !== "string" ||
            !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(candidate.uploadId)) {
            throw new SavedMapViewValidationError("Uploaded layer identifier is invalid.");
        }
        identity = { uploadId: candidate.uploadId };
    } else {
        requirePlainObject(candidate.catalogItem, "Catalog Item identity");
        requireExactKeys(candidate.catalogItem, ["collection", "id"], "Catalog Item identity");
        identity = { catalogItem: Object.freeze({
            collection: requireBoundedString(candidate.catalogItem.collection, MAX_IDENTITY_LENGTH, "Catalog Collection id"),
            id: requireBoundedString(candidate.catalogItem.id, MAX_IDENTITY_LENGTH, "Catalog Item id"),
        }) };
    }
    if (typeof candidate.visible !== "boolean") {
        throw new SavedMapViewValidationError(
            "Saved layer visibility must be true or false."
        );
    }
    if (!Number.isFinite(candidate.opacity) ||
        candidate.opacity < 0 || candidate.opacity > 1) {
        throw new SavedMapViewValidationError(
            "Saved layer opacity must be from zero through one."
        );
    }
    requirePlainObject(candidate.style, "Saved layer style");
    if (!new Set(["raster", "vector"]).has(candidate.style.kind)) {
        throw new SavedMapViewValidationError(
            "Saved layer style kind must be raster or vector."
        );
    }
    if ((identity.runArtifact?.layerName || Object.hasOwn(candidate, "calculatedFields")) && candidate.style.kind !== "vector") {
        throw new SavedMapViewValidationError("Calculated fields and vector run results require a vector style.");
    }
    if (Object.hasOwn(candidate, "fieldFormats") && candidate.style.kind !== "vector") {
        throw new SavedMapViewValidationError("Field formats require a vector layer.");
    }
    if (isUpload && candidate.style.kind === "raster" && Object.hasOwn(candidate, "filter")) {
        throw new SavedMapViewValidationError("Uploaded raster layers cannot have polygon filters.");
    }
    if (Object.hasOwn(candidate, "isDuplicate") && (candidate.isDuplicate !== true || candidate.style.kind !== "vector")) {
        throw new SavedMapViewValidationError("Only a duplicated vector view can have the duplicate marker.");
    }
    if ((isPin || isTemporal) && candidate.style.kind !== "raster") {
        throw new SavedMapViewValidationError("Temporal and pinned layers require a raster style.");
    }
    validateSavedStyleStructure(candidate.style);
    if (Object.hasOwn(candidate, "filter")) {
        validateSavedFilter(candidate.filter);
    }
    return Object.freeze({
        ...identity,
        ...(candidate.filterViewId ? {filterViewId: candidate.filterViewId} : {}),
        ...(customName === undefined ? {} : { customName }),
        ...(Object.hasOwn(candidate, "resultName") ? {resultName: validateLayerName(candidate.resultName)} : {}),
        ...(Object.hasOwn(candidate, "legendIncluded") ? { legendIncluded: candidate.legendIncluded } : {}),
        ...(Object.hasOwn(candidate, "isCustom") ? { isCustom: candidate.isCustom } : {}),
        ...(candidate.isDuplicate ? {isDuplicate: true} : {}),
        visible: candidate.visible,
        opacity: candidate.opacity,
        style: structuredClone(candidate.style),
        ...(Object.hasOwn(candidate, "filter") ? { filter: structuredClone(candidate.filter) } : {}),
        ...(Object.hasOwn(candidate, "calculatedFields") ? {calculatedFields: validateCalculatedFields(candidate.calculatedFields)} : {}),
        ...(Object.hasOwn(candidate, "fieldFormats") ? {fieldFormats: validateFeatureFieldFormats(candidate.fieldFormats)} : {}),
    });
}

/**
 * Validate and trim an optional custom display name without changing source identity.
 * @param {unknown} candidate Display name, or null for the source's name.
 * @return {string|null} Trimmed name or null.
 * @throws {SavedMapViewValidationError} If the name is empty or too long.
 */
function validateLayerName(candidate) {
    if (candidate === null) return null;
    if (typeof candidate !== "string" || !candidate.trim() || [...candidate.trim()].length > 160) {
        throw new SavedMapViewValidationError("Layer name must contain 1 to 160 characters.");
    }
    return candidate.trim();
}

/**
 * Bound a saved predicate document before its source owner validates available fields and operators.
 * @param {unknown} candidate Untrusted saved filter.
 * @return {void}
 * @throws {SavedMapViewValidationError} If the filter is not an object or exceeds its limit.
 */
function validateSavedFilter(candidate) {
    requirePlainObject(candidate, "Saved filter");
    if (JSON.stringify(candidate).length > 8192) {
        throw new SavedMapViewValidationError("Saved filter exceeds its size limit.");
    }
}

/**
 * Check which style fields may be stored in a saved map.
 *
 * Version-one raster styles retain continuous and categorical settings.
 * This checks structure and size; each raster or vector adapter validates the
 * actual colors, ranges and category rules before applying them.
 *
 * @param {Object} style Untrusted raster or vector style record.
 * @return {void}
 * @throws {SavedMapViewValidationError} If required fields, versions or size limits are invalid.
 */
function validateSavedStyleStructure(style) {
    if (style.kind !== "raster") {
        requireExactKeys(style, ["kind", "definition"], "Saved layer style");
        requirePlainObject(style.definition, "Saved style definition");
        return;
    }
    requireExactKeys(style,
        ["kind", "appearanceVersion", "mode", "continuous", "categorical"],
        "Saved raster appearance");
    if (style.appearanceVersion !== 1) {
        throw new SavedMapViewValidationError("Raster appearance version is not supported.");
    }
    if (!["continuous", "categorical"].includes(style.mode)) {
        throw new SavedMapViewValidationError("Raster appearance mode is invalid.");
    }
    requirePlainObject(style.continuous, "Continuous appearance");
    requireExactKeys(style.continuous,
        ["definition", "paletteName", "styleWasEdited"], "Continuous appearance");
    requireBoundedString(style.continuous.paletteName, 100, "Raster palette name");
    if (typeof style.continuous.styleWasEdited !== "boolean") {
        throw new SavedMapViewValidationError("Continuous style edit state must be boolean.");
    }
    validateAppearanceDefinition(style.continuous.definition);
    if (style.categorical !== null) {
        validateAppearanceDefinition(style.categorical);
    } else if (style.mode === "categorical") {
        throw new SavedMapViewValidationError("Categorical mode requires a category table.");
    }
}

/**
 * Check that saved style settings are an object whose JSON fits within 64 KiB.
 *
 * @param {unknown} definition Raster or vector style settings.
 * @return {void}
 * @throws {SavedMapViewValidationError} If shape or serialized size is invalid.
 */
function validateAppearanceDefinition(definition) {
    requirePlainObject(definition, "Saved appearance definition");
    if (new TextEncoder().encode(JSON.stringify(definition)).byteLength >
        MAX_APPEARANCE_DEFINITION_BYTES) {
        throw new SavedMapViewValidationError(
            "Saved appearance definition exceeds 65536 UTF-8 bytes."
        );
    }
}

/**
 * Validate the canonical WGS 84 viewport.
 *
 * @param {unknown} candidate Untrusted viewport value.
 * @return {Readonly<Object>} Frozen canonical viewport.
 */
function validateViewport(candidate) {
    requirePlainObject(candidate, "Viewport");
    requireExactKeys(candidate, ["center", "zoom"], "Viewport");
    requirePlainObject(candidate.center, "Viewport center");
    requireExactKeys(
        candidate.center,
        ["latitude", "longitude"],
        "Viewport center"
    );
    const latitude = candidate.center.latitude;
    const longitude = candidate.center.longitude;
    const zoom = candidate.zoom;
    if (!Number.isFinite(latitude) || latitude < -90 || latitude > 90 ||
        !Number.isFinite(longitude) || longitude < -180 || longitude > 180) {
        throw new SavedMapViewValidationError(
            "Saved viewport center must be within the WGS 84 world."
        );
    }
    if (!Number.isFinite(zoom) || zoom < 0 || zoom > 22) {
        throw new SavedMapViewValidationError(
            "Saved viewport zoom must be from zero through 22."
        );
    }
    return Object.freeze({
        center: Object.freeze({ latitude, longitude }),
        zoom,
    });
}

/**
 * Require an ordinary JSON object.
 *
 * @param {unknown} candidate Untrusted candidate.
 * @param {string} label User-facing field label.
 * @return {void}
 */
function requirePlainObject(candidate, label) {
    if (candidate === null || typeof candidate !== "object" ||
        Array.isArray(candidate) || Object.getPrototypeOf(candidate) !== Object.prototype) {
        throw new SavedMapViewValidationError(`${label} must be an object.`);
    }
}

/**
 * Require exactly the named object fields without extension payloads.
 *
 * @param {Object} candidate Candidate object.
 * @param {string[]} expectedKeys Complete supported fields.
 * @param {string} label User-facing object label.
 * @return {void}
 */
function requireExactKeys(candidate, expectedKeys, label) {
    const actualKeys = Object.keys(candidate).sort();
    const requiredKeys = [...expectedKeys].sort();
    if (JSON.stringify(actualKeys) !== JSON.stringify(requiredKeys)) {
        throw new SavedMapViewValidationError(
            `${label} contains missing or unsupported fields.`
        );
    }
}

/**
 * Require a nonempty bounded string.
 *
 * @param {unknown} candidate Untrusted value.
 * @param {number} maximumLength Maximum accepted characters.
 * @param {string} label User-facing field label.
 * @return {string} Validated string.
 */
function requireBoundedString(candidate, maximumLength, label) {
    if (typeof candidate !== "string" || candidate.length === 0 ||
        candidate.length > maximumLength) {
        throw new SavedMapViewValidationError(
            `${label} must be a nonempty string no longer than ${maximumLength} characters.`
        );
    }
    return candidate;
}

/**
 * Validate one absolute HTTP(S) deployment origin.
 *
 * @param {unknown} candidate Untrusted origin value.
 * @return {string} Validated exact origin.
 */
function validateOrigin(candidate) {
    const value = requireBoundedString(candidate, 2048, "Viewer origin");
    let parsed;
    try {
        parsed = new URL(value);
    } catch {
        throw new SavedMapViewValidationError("Viewer origin must be an absolute URL.");
    }
    if (!new Set(["http:", "https:"]).has(parsed.protocol) ||
        parsed.origin !== value) {
        throw new SavedMapViewValidationError(
            "Viewer origin must contain only an HTTP or HTTPS origin."
        );
    }
    return value;
}

/**
 * Validate an ISO timestamp and return its canonical representation.
 *
 * @param {unknown} candidate Untrusted timestamp.
 * @return {string} Canonical ISO timestamp.
 */
function validateTimestamp(candidate) {
    if (typeof candidate !== "string" || !Number.isFinite(Date.parse(candidate))) {
        throw new SavedMapViewValidationError(
            "Saved map creation time must be a valid timestamp."
        );
    }
    return new Date(candidate).toISOString();
}

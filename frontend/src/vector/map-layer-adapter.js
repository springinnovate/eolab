/** Publish, style and filter vector datasets displayed in the map's layer list. */

import { validateFeatureFieldFormats } from "../feature-field-formats.js";
import {
    classifyVectorNumbers,
    filterVector,
    countVectorFilter,
    downloadVectorLayer,
    publishVector,
    styleVector,
    summarizeVectorCategories,
    calculateVectorFields,
} from "./api.js";
import { EMPTY_VECTOR_FILTER, normalizeVectorFilter, vectorFilterStatus } from "./filter.js";
import { applySpatialFilter } from "./spatial-filter.js";
import { createVectorWmsLayer, vectorMapBounds } from "./leaflet.js";
import {
    classifiedRangeRules,
    defaultVectorNumericField,
    deriveDefaultVectorStyle,
    VECTOR_NUMERIC_DEFAULTS,
} from "./defaults.js";
import { buildCatalogResultPresentation } from "../catalog-result-presentation.js";
import {
    normalizeVectorStyle,
    qualitativeCategoryColor,
    vectorCategoricalFieldKind,
    vectorCategoricalFields,
    vectorLabelFields,
    vectorNumericFields,
    vectorStyleLegend,
} from "./style.js";

/**
 * Source identity, attributes and geometry needed by vector consumers.
 * @typedef {Object} VectorSourceDescription
 * @property {import("./api.js").VectorFieldValueSource} source Original source identity.
 * @property {"upload"|"catalog"|"runArtifact"} origin Original file owner, independent of its customizable map view.
 * @property {Object|null} selection Source/layer identity for calculation inputs, excluding its predicate; null when unsupported.
 * @property {ReturnType<typeof vectorLabelFields>} fields Frozen non-geometry fields.
 * @property {ReturnType<typeof vectorCategoricalFields>} scalarFields Fields supporting scalar grouping.
 * @property {ReturnType<typeof vectorNumericFields>} numericFields Fields supporting numeric calculations.
 * @property {"point"|"line"|"polygon"} geometryKind Normalized geometry family.
 * @property {string|null} primaryGeometry Catalog geometry field, when declared.
 */

/**
 * Return the original attribute names and types used by vector style and filter controls.
 * @param {import("./api.js").VectorSource} source Catalog Item, admitted upload or owned run result.
 * @return {ReturnType<typeof vectorLabelFields>} Frozen non-geometry field options.
 */
function getVectorSourceFields(source) {
    const fields = source.kind === "upload" || source.kind === "runArtifact"
        ? Object.freeze(Object.entries(source.fields).map(([name, type]) => Object.freeze({ name, type })))
        : vectorLabelFields(source);
    return Object.freeze([...fields, ...(source.calculatedFields ?? []).map(({name}) => Object.freeze({name, type: "float64"}))]);
}

/**
 * Validate a saved or copied vector appearance against the complete exported style.
 *
 * @param {unknown} candidate Candidate saved style definition.
 * @return {Object} Canonical normalized vector style.
 * @throws {TypeError|RangeError} If saved data violates its owner contract.
 */
function normalizePortableVectorStyle(candidate) {
    const normalized = normalizeVectorStyle(candidate);
    if (canonicalJson(candidate) !== canonicalJson(normalized)) {
        throw new TypeError(
            "Saved vector style contains missing or unsupported fields."
        );
    }
    return normalized;
}

/**
 * Return deterministic JSON for a validated JSON-shaped value.
 *
 * @param {unknown} candidate JSON-shaped scalar, array, or object.
 * @return {string} Canonical text with object keys in lexical order.
 */
function canonicalJson(candidate) {
    if (Array.isArray(candidate)) {
        return `[${candidate.map(canonicalJson).join(",")}]`;
    }
    if (candidate !== null && typeof candidate === "object") {
        return `{${Object.keys(candidate).sort().map(
            (key) => `${JSON.stringify(key)}:${canonicalJson(candidate[key])}`
        ).join(",")}}`;
    }
    return JSON.stringify(candidate);
}

/**
 * Check a saved or copied vector style against the target geometry and fields.
 *
 * Geometry and Catalog field compatibility are feature-owned concerns. The
 * backend remains authoritative when the style is applied, but this bounded
 * check prevents known-incompatible paste actions from being offered.
 *
 * @param {string} targetGeometry Geometry kind from the Catalog assessment or the current layer.
 * @param {Array<{name:string,type:string}>} fields Fields available on the target.
 * @param {Object} savedState Candidate portable style envelope.
 * @return {string|null} Null when compatible or a user-facing reason.
 */
function checkPortableVectorStyleCompatibility(targetGeometry, fields, savedState) {
    if (savedState?.kind !== "vector") {
        return "Only copied vector styles can be pasted onto vector layers.";
    }
    let style;
    try {
        style = normalizePortableVectorStyle(savedState.definition);
    } catch (error) {
        return error instanceof Error
            ? `Copied vector style is invalid: ${error.message}`
            : "Copied vector style is invalid.";
    }
    if (style.geometryKind !== targetGeometry) {
        return `A ${style.geometryKind} style cannot be pasted onto a ` +
            `${targetGeometry} layer.`;
    }
    const fieldNames = new Set(fields.map(({ name }) => name));
    if (style.label !== null && !fieldNames.has(style.label.field)) {
        return `The target layer does not contain label field ` +
            `“${style.label.field}”.`;
    }
    if (
        style.categorical !== null
    ) {
        const targetField = vectorCategoricalFields(fields).find(
            ({ name }) => name === style.categorical.field
        );
        const targetKind = vectorCategoricalFieldKind(targetField?.type);
        const valuesAreCompatible = style.categorical.rules.every(
            ({ value }) => value.kind === targetKind
        );
        if (targetField === undefined || !valuesAreCompatible) {
            return `The target layer does not contain compatible category ` +
                `field “${style.categorical.field}”.`;
        }
    }
    if (
        style.graduated !== null &&
        !vectorNumericFields(fields).some(
            ({ name }) => name === style.graduated.field
        )
    ) {
        return `The target layer does not contain compatible numeric field ` +
            `“${style.graduated.field}”.`;
    }
    return null;
}

/**
 * Reclassify a copied graduated style against its target vector source.
 *
 * Numeric rule boundaries describe source data rather than portable visual
 * intent. Field, method, requested class count, palette, and symbol settings
 * transfer, while the classification API validates and supplies the target's
 * authoritative ranges.
 *
 * @param {Object} record Target retained vector record.
 * @param {Object} copiedStyle Validated copied vector style.
 * @param {(source:import("./api.js").VectorSource,field:string,method:string,classCount:number)=>Promise<Object>}
 * classify API adapter returning a validated classification matching the request.
 * @return {Promise<Object>} Validated style using target-specific ranges.
 * @throws {Error} If classification fails or the resulting style is invalid.
 */
async function adaptPortableVectorStyleToTarget(
    record,
    copiedStyle,
    classify
) {
    const graduated = copiedStyle.graduated;
    if (graduated === null) {
        return copiedStyle;
    }
    const summary = await classify(
        record.state.source,
        graduated.field,
        graduated.method,
        graduated.classCount
    );
    return normalizeVectorStyle({
        ...copiedStyle,
        graduated: {
            ...graduated,
            rules: classifiedRangeRules(summary, graduated.palette),
            missingColor: summary.nullCount > 0
                ? graduated.missingColor
                : null
        }
    });
}

/**
 * Create the adapter that publishes vector layers and manages their styles and filters.
 *
 * @param {Object} configuration Adapter configuration.
 * @param {Object} configuration.leaflet Leaflet namespace.
 * @param {Object} configuration.leafletMap Initialized Leaflet map.
 * @param {string} configuration.wmsUrl Restricted browser WMS URL.
 * @param {(message:string,item:Object)=>void} configuration.onTileError
 * Report a layer-specific tile error.
 * @param {boolean} [configuration.fitToBounds=true] Whether a newly added
 * layer should fit the map to its assessed extent.
 * @param {(source:import("./api.js").VectorSource)=>Promise<Object>} [configuration.publish=publishVector]
 * Vector publication API adapter.
 * @param {(source:import("./api.js").VectorSource,style:Object)=>Promise<Object>} [configuration.style=styleVector]
 * Vector style API adapter.
 * @param {(source:import("./api.js").VectorSource,field:string)=>Promise<Object>}
 * [configuration.summarize=summarizeVectorCategories] Bounded category
 * summary API adapter.
 * @param {(source:import("./api.js").VectorSource,field:string,method:string,classCount:number)=>Promise<Object>}
 * [configuration.classify=classifyVectorNumbers] Bounded numeric
 * classification API adapter.
 * @param {(source:import("./api.js").VectorSource,filter:Object,signal:AbortSignal)=>Promise<Object>}
 * [configuration.filter=filterVector] Cancellable filter registration.
 * @param {(source:import("./api.js").VectorSource,filter:Object,signal:AbortSignal)=>Promise<Object>}
 * [configuration.countFilter=countVectorFilter] Exact count boundary.
 * @param {(record:Object)=>void} [configuration.onFilterChange] Composition callback after applied-state changes.
 * @return {Object} Immutable adapter consumed by the shared layer lifecycle.
 */
export function createVectorMapLayerAdapter({
    leaflet,
    leafletMap,
    wmsUrl,
    onTileError,
    fitToBounds = true,
    publish = publishVector,
    style = styleVector,
    summarize = summarizeVectorCategories,
    classify = classifyVectorNumbers,
    filter = filterVector,
    countFilter = countVectorFilter,
    onFilterChange = () => {},
}) {
    if (typeof fitToBounds !== "boolean") {
        throw new TypeError("fitToBounds must be boolean.");
    }
    if (typeof onTileError !== "function") {
        throw new TypeError("onTileError must be a function.");
    }
    /**
     * Complete a Catalog symbol using the source only for omitted rules.
     *
     * @param {Object} item Catalog Item supplying the original attributes.
     * @param {Object} defaults Admitted appearance and optional layer opacity.
     * @return {Promise<ReturnType<typeof normalizeVectorStyle>>} Symbol to submit for styling.
     * @throws {Error} If the requested field cannot be read or the style is invalid.
     */
    async function catalogStyle(item, defaults) {
        let { categorical, graduated } = defaults;
        if (categorical && categorical.rules === undefined) {
            const summary = await summarize(item, categorical.field);
            const rules = summary.values.slice(0, categorical.limit).map(({ value }, index) => ({
                value, color: qualitativeCategoryColor(index),
            }));
            categorical = { ...categorical, rules };
        }
        if (graduated && graduated.rules === undefined) {
            const summary = await classify(
                item, graduated.field, graduated.method, graduated.classCount,
            );
            graduated = { ...graduated, rules: classifiedRangeRules(summary, graduated.palette) };
        }
        return normalizeVectorStyle({ ...defaults, categorical, graduated });
    }

    /**
     * Choose an initial numeric field when the source has no authored style.
     *
     * @param {import("./api.js").VectorSource} source Published vector source.
     * @param {Object} initial Geometry-specific symbol from publication.
     * @return {Promise<{candidate:Object,notice:string}>} Automatic color rules or a single symbol.
     * @throws {TypeError|RangeError} If the published symbol is invalid.
     */
    async function automaticStyle(source, initial) {
        const fields = getVectorSourceFields(source);
        const numericField = defaultVectorNumericField(source.defaultNumericField
            ? fields.filter(field => field.name === source.defaultNumericField) : fields);
        if (numericField !== null) {
            try {
                const summary = await classify(source, numericField,
                    VECTOR_NUMERIC_DEFAULTS.method, VECTOR_NUMERIC_DEFAULTS.classCount);
                return { candidate: deriveDefaultVectorStyle(initial, summary), notice: "" };
            } catch {
                return {
                    candidate: deriveDefaultVectorStyle(initial),
                    notice: "Automatic numeric coloring was unavailable. " +
                        "Open Style and choose a color field under Numeric ranges.",
                };
            }
        }
        return { candidate: deriveDefaultVectorStyle(initial), notice: "" };
    }

    /**
     * Accept checked rules, replacing the previous selection's rendering request and counts.
     * @param {Object} record Retained vector record.
     * @param {Object} candidate Filter already checked against the source fields.
     * @param {{matched:number,total:number,complete:true}|null} count Exact counts, or null to request them separately.
     * @return {Object} Detached accepted filter, also used to identify work for this selection.
     */
    function commitFilterState(record, candidate, count) {
        record.state.filterRenderAbort?.abort();
        record.state.filterRenderAbort = null;
        record.state.filterCountAbort?.abort();
        record.state.filterCountAbort = null;
        const accepted = structuredClone(candidate);
        record.state.filter = accepted;
        record.state.filterCount = structuredClone(count);
        record.state.filterCountError = null;
        record.state.filterCounting = count === null && candidate.enabled && candidate.rules.length > 0;
        onFilterChange(record);
        return accepted;
    }

    /** Refresh optional exact counts for the accepted source and filter.
     * Replaced or removed views discard replies; count failure never changes selection.
     * @param {Object} record Retained vector view with its accepted predicate.
     * @return {void}
     */
    function refreshFilterCount(record) {
        record.state.filterCountAbort?.abort();
        record.state.filterCount = null;
        record.state.filterCountError = null;
        record.state.filterCounting = record.state.filter.enabled && record.state.filter.rules.length > 0;
        if (!record.state.filterCounting) return;
        const counter = new AbortController();
        record.state.filterCountAbort = counter;
        void countFilter(record.state.source, record.state.filter, counter.signal).then(count => {
            if (!counter.signal.aborted && !record.state.disposed) record.state.filterCount = count;
        }).catch(error => {
            if (!counter.signal.aborted && !record.state.disposed) record.state.filterCountError = error.category ?? null;
        }).finally(() => {
            if (counter.signal.aborted || record.state.disposed) return;
            record.state.filterCounting = false;
            record.state.filterCountAbort = null;
            onFilterChange(record);
        });
    }

    /** Register the current target's field or spatial filter for map rendering.
     * @param {Object} record Retained or staged vector view.
     * @param {Object} candidate Validated rule builder state.
     * @param {AbortSignal} [signal] Cancellation of this publication.
     * @return {Promise<Object>} Filtered publication and available whole-layer counts.
     * @throws {Error} If the original layers cannot be authorized or read.
     */
    async function prepareMapFilter(record, candidate, signal) {
        if (record.ensurePublication && !await record.ensurePublication()) throw new DOMException("Cancelled", "AbortError");
        signal?.throwIfAborted();
        if (candidate.enabled && candidate.rules.some(rule => rule.operator === "intersects")) {
            const selection = record.adapter.describeSource(record).selection;
            return applySpatialFilter("map", {layerName: record.publication.layerName, selection: {...selection, filter: candidate}}, signal);
        }
        return filter(record.state.source, candidate, signal);
    }

    /** Explain why a vector retained the fixed symbol from its initial publication.
     * @param {import("./api.js").VectorSource} source Source whose default colors failed.
     * @return {string} Notice with the appropriate editing action.
     */
    function defaultStyleFailureNotice(source) {
        return source.properties?.["eolab:vector_style"]
            ? "The Catalog style could not be applied. This layer uses a single color. Choose Edit style to change it."
            : "Automatic coloring could not be applied. " +
                "The layer uses a single color. Open Style to change it.";
    }

    /** Select authored or automatic symbols for a new layer or a rejected saved style.
     * @param {import("./api.js").VectorSource} source Source with its original fields.
     * @param {Object} initial Geometry-specific symbol returned by the server.
     * @return {Promise<{candidate:Object,notice:string}>} Default appearance and any automatic-coloring notice.
     * @throws {Error} If the Catalog appearance cannot be prepared.
     */
    async function prepareDefaultAppearance(source, initial) {
        const defaults = source.properties?.["eolab:vector_style"];
        return defaults
            ? {candidate: await catalogStyle(source, defaults), notice: ""}
            : automaticStyle(source, initial);
    }

    return Object.freeze({
        /** Keep the ordinary default style fallback when geometry or source fields changed.
         * @param {Object} item Prepared Catalog vector.
         * @param {Object} appearance Saved portable style.
         * @return {boolean} Whether this view can restore the exact style without a default publication.
         */
        canDeferStyle(item, appearance) {
            const geometry = item.properties["eolab:vector_rendering"].geometry_kind;
            return !checkPortableVectorStyleCompatibility(geometry, getVectorSourceFields(item), appearance);
        },
        /** Publish a previously hidden vector using the saved symbols and class ranges.
         * @param {Object} record Retained view with a validated appearance.
         * @return {Promise<Object>} Authorized WMS source and its accepted style.
         * @throws {Error} If source or style publication fails.
         */
        async publishSaved(record) {
            const {source, style: appearance} = record.state;
            const publication = await publish(source);
            const result = await style(source, appearance);
            return {...publication, styleName: result.styleName, style: normalizeVectorStyle(result.style)};
        },
        /**
         * Copy admitted inspector defaults for a new catalog view.
         * @param {Object} item Admitted vector catalog Item.
         * @return {import("../feature-field-formats.js").FeatureFieldFormats} Independent settings for this view.
         * @throws {TypeError} If the catalog supplies invalid display settings.
         */
        initialFieldFormats(item) {
            return validateFeatureFieldFormats(item.properties?.["eolab:field_formats"] ?? {});
        },
        /** Prepare a visible vector before restoreSavedState applies its saved symbol.
         * @param {Object} item Prepared Catalog vector.
         * @param {Object} appearance Saved style including the original class ranges.
         * @return {Promise<Object>} Authorized layer with default styling deferred for compatible views.
         * @throws {Error} If the source cannot be published.
         */
        async publishForRestore(item, appearance) {
            if (!this.canDeferStyle(item, appearance)) return this.publish(item);
            return {...await publish(item), deferredDefault: true};
        },
        /**
         * Apply the Catalog style or automatic colors before attaching the first WMS layer.
         *
         * Existing retained records never call this initializer. Saved styles
         * are applied by the existing detached restoration lifecycle afterwards.
         * Without a Catalog style, defaultNumericField can select the numeric field.
         * Optional appearance failures retain the authorized fixed publication.
         *
         * @param {import("./api.js").VectorSource} source Catalog Item, admitted upload or owned run result.
         * @return {Promise<Object>} Publication with authorized style, initial layer opacity and any notice.
         * @throws {Error} If the underlying publication fails.
         */
        async publish(source) {
            const publication = await publish(source);
            const defaults = source.properties?.["eolab:vector_style"];
            try {
                const {candidate, notice} = await prepareDefaultAppearance(source, publication.style);
                // Content-address even a solid default so cached tiles from
                // an older fixed initializer style cannot retain old colors.
                const result = await style(source, candidate);
                return {
                    ...publication,
                    styleName: result.styleName,
                    style: normalizeVectorStyle(result.style),
                    initialOpacity: defaults?.opacity ?? 1,
                    defaultStyleNotice: notice,
                };
            } catch {
                return {...publication, defaultStyleNotice: defaultStyleFailureNotice(source)};
            }
        },
        /**
         * Build a stable user-facing label.
         *
         * @param {import("./api.js").VectorSource} source Catalog Item or private source with its composed display name.
         * @return {string} Private source name, catalog title or stable catalog identifier.
         */
        label(source) {
            if (source.kind === "upload" || source.kind === "runArtifact") return source.name;
            const { filename, context } = buildCatalogResultPresentation(source, "Vector");
            return context?.startsWith("Layer: ")
                ? `${filename} — ${context.slice(7)}` : filename;
        },
        /**
         * Create adapter-owned state for one retained vector layer.
         *
         * @param {Object} context Neutral retained-layer context.
         * @param {Object} [context.item] Catalog Item supplied by catalog addition.
         * @param {{upload?:import("./api.js").UploadedVectorSource,vector?:import("./api.js").RunArtifactVectorSource,restore?:Object,lifecycle?:Object}} [context.source]
         * Private source, restored filter/count and source-owner lifecycle callbacks.
         * @param {Object|null} context.publication Published layer and current appearance, if displayed.
         * @param {Object|null} [context.deferredStyle] Saved style of a hidden Catalog view.
         * @return {Object} Vector-owned source, filter, appearance and request state.
         */
        createState({ item, source, publication, deferredStyle }) {
            const vectorSource = item ?? source.vector ?? source.upload;
            return {
                source: vectorSource,
                lifecycle: source?.lifecycle ?? null,
                filter: structuredClone(source?.restore?.filter ?? EMPTY_VECTOR_FILTER),
                filterCount: structuredClone(source?.restore?.filterCount ?? null),
                filterCounting: false,
                filterCountError: null,
                filterGeneration: 0,
                filterApplyAbort: null,
                filterRenderAbort: null,
                filterCountAbort: null,
                downloadAbort: null,
                disposed: false,
                style: normalizeVectorStyle(publication?.style ?? deferredStyle.definition),
                labelFields: getVectorSourceFields(vectorSource),
                defaultStyleNotice: publication?.defaultStyleNotice ?? "",
                layer: null,
                fieldRenderingReady: true,
                fieldRenderingError: null,
                fieldRenderingGeneration: 0,
            };
        },
        /**
         * Read the source identity, fields and geometry used by vector controls.
         * Identity and fields are immutable; no publication or request is started.
         *
         * @param {Object} record Layer record owned by this adapter.
         * @return {VectorSourceDescription} Current source metadata.
         */
        describeSource(record) {
            const value = record.state.source;
            const originalIdentity = value.kind === "runArtifact" ? {kind: "runArtifact", jobId: value.jobId, artifactId: value.artifactId}
                : value.kind === "upload" ? {uploadId: value.id} : {collectionId: value.collection, itemId: value.id};
            const identity = {...originalIdentity, ...(value.calculatedFields?.length ? {calculatedFields: structuredClone(value.calculatedFields)} : {})};
            const binding = value.properties?.["eolab:vector_source"];
            return {
                source: Object.freeze(identity),
                origin: value.kind === "upload" || value.kind === "runArtifact" ? value.kind : "catalog",
                selection: value.kind === "runArtifact" ? {...identity, layerName: value.layerName} : value.kind === "upload" ? {...identity, layerName: value.layer_name}
                    : binding ? {...identity, assetKey: binding.asset_key, layerName: binding.layer_name} : null,
                fields: record.state.labelFields,
                scalarFields: vectorCategoricalFields(record.state.labelFields),
                numericFields: vectorNumericFields(record.state.labelFields),
                geometryKind: record.state.style.geometryKind,
                primaryGeometry: record.state.source.kind === "upload" || record.state.source.kind === "runArtifact" ? null
                    : record.state.source.properties?.["table:primary_geometry"] ?? null,
            };
        },
        /**
         * Request one complete GeoPackage and cancel it when this view is removed.
         * @param {Object} record Retained vector layer.
         * @return {Promise<Blob|null>} Ready file, or null for a duplicate or canceled request.
         * @throws {Error} If the original source is unavailable or delivery fails.
         */
        async download(record) {
            if (record.state.downloadAbort) return null;
            const {selection} = this.describeSource(record);
            if (!selection) throw new Error("This vector layer is unavailable for download.");
            const controller = new AbortController();
            record.state.downloadAbort = controller;
            try {
                const file = await downloadVectorLayer(selection, controller.signal);
                return controller.signal.aborted ? null : file;
            } catch (error) {
                if (controller.signal.aborted) return null;
                throw error;
            } finally {
                record.state.downloadAbort = null;
            }
        },
        /**
         * Offer vertex editing for duplicated polygon views with a native GeoPackage source.
         * @param {Object} record Retained vector view.
         * @return {boolean} Whether to offer the editor. The API checks actual source geometry and access.
         */
        canEditGeometry(record) {
            if (!record.entry.isCustom || record.state.style.geometryKind !== "polygon") return false;
            const source = record.state.source;
            if (source.kind === "upload") return record.isDuplicate === true;
            const binding = source.properties?.["eolab:vector_source"];
            return binding?.kind === "mounted" && binding.format === "geopackage" && Boolean(binding.layer_name);
        },
        /**
         * Apply the retained view's field definitions, appearance and filter to a detached copy.
         * @param {Object} record Detached private vector awaiting installation.
         * @param {Object} previous Retained vector whose settings to carry forward.
         * @param {AbortSignal} signal Cancellation when the editor closes.
         * @return {Promise<void>} Completion after ordinary vector preparation.
         * @throws {Error} If the settings changed during preparation or cannot be restored.
         * @throws {DOMException} If the current edit is cancelled.
         */
        async prepareGeometryReplacement(record, previous, signal) {
            const capture = () => ({
                fields: this.exportCalculatedFields(previous),
                appearance: this.exportSavedState(previous),
                filter: this.exportFilterState(previous),
            });
            const saved = capture();
            await this.restoreCalculatedFields(record, saved.fields, signal);
            signal.throwIfAborted();
            await this.restoreSavedState(record, saved.appearance);
            signal.throwIfAborted();
            await this.applyFilterState(record, saved.filter);
            signal.throwIfAborted();
            if (JSON.stringify(saved) !== JSON.stringify(capture())) {
                throw new Error("The layer settings changed. Retry showing the saved layer.");
            }
        },
        /** Export this view's accepted field definitions independently of its appearance.
         * @param {Object} record Retained vector view.
         * @return {Array<import("../calculated-fields.js").CalculatedField>} Detached ordered definitions.
         */
        exportCalculatedFields(record) { return structuredClone(record.state.source.calculatedFields ?? []); },
        /** Explain which layer setting must change before deleting a calculated field.
         * @param {Object} record Retained vector view with accepted filter and style state.
         * @param {string} name Installed calculated field name.
         * @return {string|null} Actionable deletion error, or null when no layer setting uses the field.
         */
        getCalculatedFieldRemovalError(record, name) {
            if (record.state.filter.rules.some(rule => rule.field === name)) {
                return `Remove “${name}” from this layer's filter rules before deleting it.`;
            }
            const {label, categorical, graduated} = record.state.style;
            if (label?.field === name) return `Choose another label field in Style before deleting “${name}”.`;
            if (categorical?.field === name) return `Choose another category field in Style before deleting “${name}”.`;
            if (graduated?.field === name) return `Choose another numeric field in Style before deleting “${name}”.`;
            return null;
        },
        /** Install accepted fields synchronously, then refresh their independent map display.
         * @param {Object} record Retained vector view.
         * @param {import("./api.js").FieldCalculationResult} result Accepted calculation result.
         * @param {AbortSignal} [signal] Cancel an obsolete installation.
         * @return {Promise<string|null>} Display warning, or null after a successful refresh.
         * @throws {Error} If the view is removed or a deleted field is still used by its filter or style.
         * @throws {DOMException} If cancelled.
         */
        installCalculatedFields(record, result, signal) {
            signal?.throwIfAborted();
            if (record.state.disposed) throw new Error("This layer was removed while its fields were being calculated.");
            const retainedNames = new Set(result.calculatedFields.map(field => field.name));
            for (const {name} of record.state.source.calculatedFields ?? []) {
                if (retainedNames.has(name)) continue;
                const removalError = this.getCalculatedFieldRemovalError(record, name);
                if (removalError) throw new Error(removalError);
            }
            const source = {...record.state.source, calculatedFields: structuredClone(result.calculatedFields)};
            this.cancelPendingFilter(record);
            record.state.filterCountAbort?.abort();
            record.state.filterRenderAbort?.abort();
            record.state.source = source;
            record.state.labelFields = Object.freeze(Object.entries(result.fields).map(([name, type]) => Object.freeze({name, type})));
            record.state.filterCount = null;
            record.state.fieldRenderingReady = false;
            record.state.fieldRenderingError = null;
            if (!record.state.filter.enabled || !record.state.filter.rules.some(rule => rule.operator === "intersects")) refreshFilterCount(record);
            onFilterChange(record);
            return this.refreshCalculatedFieldRendering(record, source, signal);
        },
        /** Refresh this view's map after its calculated fields have been committed.
         * @param {Object} record Retained vector view.
         * @param {Object} source Source descriptor installed by this calculation.
         * @param {AbortSignal} [signal] Cancellation during map refresh.
         * @return {Promise<string|null>} Display warning, or null after successful refresh.
         */
        async refreshCalculatedFieldRendering(record, source, signal) {
            const generation = ++record.state.fieldRenderingGeneration;
            try {
                const filtered = await prepareMapFilter(record, record.state.filter, signal);
                signal?.throwIfAborted();
                if (record.state.disposed || record.state.source !== source || record.state.fieldRenderingGeneration !== generation) return null;
                const styled = await style(source, record.state.style);
                signal?.throwIfAborted();
                if (record.state.disposed || record.state.source !== source || record.state.fieldRenderingGeneration !== generation) return null;
                record.publication = {...record.publication, layerName: filtered.layerName, styleName: styled.styleName,
                    style: styled.style, calculatedFields: source.calculatedFields};
                record.state.style = normalizeVectorStyle(styled.style);
                record.state.layer?.setParams({layers: filtered.layerName, styles: styled.styleName,
                    vector_style: JSON.stringify(styled.style), vector_calculated_fields: JSON.stringify(source.calculatedFields)});
                record.state.fieldRenderingReady = true;
                if (filtered.count) {
                    record.state.filterCount = filtered.count;
                    record.state.filterCounting = false;
                }
                record.state.fieldRenderingError = null;
                return null;
            } catch {
                const warning = "Fields saved. The map could not refresh. Use Retry map refresh.";
                if (!record.state.disposed && record.state.source === source && record.state.fieldRenderingGeneration === generation) record.state.fieldRenderingError = warning;
                return warning;
            } finally {
                if (!record.state.disposed && record.state.source === source && record.state.fieldRenderingGeneration === generation) onFilterChange(record);
            }
        },
        /** Read the last map-refresh failure independently of accepted field values.
         * @param {Object} record Retained vector view.
         * @return {string|null} Actionable warning, or null while pending or successfully displayed.
         */
        getCalculatedFieldDisplayWarning(record) { return record.state.fieldRenderingError; },
        /** Retry displaying accepted fields without recalculating their source values.
         * @param {Object} record Retained vector view, including a view with no calculated fields.
         * @param {AbortSignal} [signal] Cancellation during the display retry.
         * @return {Promise<string|null>} Display warning, or null after successful refresh.
         * @throws {Error} If the layer was removed before the retry.
         * @throws {DOMException} If cancelled before the retry.
         */
        retryCalculatedFieldRendering(record, signal) {
            signal?.throwIfAborted();
            if (record.state.disposed) throw new Error("This layer was removed. Add it again before retrying the map refresh.");
            record.state.fieldRenderingReady = false;
            record.state.fieldRenderingError = null;
            onFilterChange(record);
            return this.refreshCalculatedFieldRendering(record, record.state.source, signal);
        },
        /** Whether this view's map display matches its accepted calculated fields.
         * @param {Object} record Retained vector view.
         * @return {boolean} False while display authorization is pending or failed.
         */
        renderingAvailable(record) {
            return !record.ensurePublication && record.state.fieldRenderingReady && !record.state.spatialFilterUnavailable;
        },
        /** Reconstruct saved fields before restoring any dependent style or filter.
         * @param {Object} record Staged or retained vector view.
         * @param {ReadonlyArray<import("../calculated-fields.js").CalculatedField>} definitions Saved ordered field definitions.
         * @param {AbortSignal} [signal] Cancellation during restoration.
         * @return {Promise<void>} Completion after validated fields are installed.
         * @throws {Error} If source access or calculation fails; display failures remain on the layer.
         */
        async restoreCalculatedFields(record, definitions, signal) {
            if (!definitions?.length) return;
            const result = await calculateVectorFields(this.describeSource(record).source, definitions, signal);
            await this.installCalculatedFields(record, result, signal);
        },
        /** Return exact counts for the applied predicate without starting another read.
         * @param {Object} record Retained vector view.
         * @return {{matched:number,total:number}|null} Known membership counts, or null while unavailable.
         */
        describeFeatureCounts(record) {
            const {source, filter, filterCount} = record.state;
            if (filter.enabled && filter.rules.length) {
                return filterCount?.complete ? {matched: filterCount.matched, total: filterCount.total} : null;
            }
            const total = source.kind === "runArtifact" ? source.featureCount : source.properties?.["table:row_count"];
            return total == null ? null : {matched: total, total};
        },
        /**
         * Read the applied filter and its current whole-layer count feedback.
         * Rules are detached from adapter state. Read again after filter/count
         * notifications to obtain updated feedback; this method starts no work.
         *
         * @param {Object} record Layer record owned by this adapter.
         * @return {{filter:ReturnType<typeof normalizeVectorFilter>,status:string}}
         * Validated filter values and readable current status, without request state.
         */
        describeFilter(record) {
            return {
                filter: structuredClone(record.state.filter),
                status: record.spatialFilterError ?? vectorFilterStatus(record.state),
            };
        },
        /**
         * Read the applied appearance and its default-style explanation.
         * The style is detached so an editor cannot mutate the applied appearance.
         * Reading does not classify fields, apply styles or contact the server.
         *
         * @param {Object} record Layer record owned by this adapter.
         * @return {{style:ReturnType<typeof normalizeVectorStyle>,notice:string,explicitRules?:boolean}}
         * Applied values, any notice, and whether the Catalog specifies the rules
         * for this color field so the editor can retain them during symbol edits.
         */
        describeStyle(record) {
            const { source, style } = record.state;
            const defaults = source.properties?.["eolab:vector_style"];
            const authored = style.categorical ? defaults?.categorical : defaults?.graduated;
            const colors = style.categorical ?? style.graduated;
            return {
                style: structuredClone(style),
                ...(authored?.rules && authored.field === colors?.field ? { explicitRules: true } : {}),
                notice: record.state.defaultStyleNotice,
            };
        },
        /**
         * Create one bounded WMS layer using the authorized initial appearance.
         *
         * @param {Object} record Neutral retained-layer record.
         * @param {() => void} reportTileError One-shot tile failure callback.
         * @return {Object} Leaflet-compatible WMS layer.
         */
        createLayer(record, reportTileError) {
            const layer = createVectorWmsLayer(
                leaflet,
                wmsUrl,
                record.publication,
                reportTileError
            );
            record.state.layer = layer;
            return layer;
        },
        /**
         * Describe the current authorized vector appearance for composition.
         *
         * @param {Object} record Retained vector publication and style state.
         * @return {{layerName:string,styleName:string,styleDefinition:Object}}
         * Complete feature-owned composite descriptor.
         */
        renderDescriptor(record) {
            return {
                layerName: record.publication.layerName,
                styleName: record.publication.styleName,
                styleDefinition: structuredClone(record.state.style),
                ...(record.state.source.calculatedFields?.length ? {calculatedFields: this.exportCalculatedFields(record)} : {}),
            };
        },
        /**
         * Update the retained vector appearance and send it with subsequent WMS requests.
         *
         * @param {Object} record Neutral retained-layer record.
         * @param {Object} candidate Complete geometry-specific style state.
         * @return {Promise<Object>} Normalized applied style state.
         * @throws {Error} If the style cannot be applied or the layer's fields change before it is accepted.
         */
        async applyStyle(record, candidate) {
            const normalized = normalizeVectorStyle(candidate);
            if (record.ensurePublication && !await record.ensurePublication()) throw new DOMException("Cancelled", "AbortError");
            const source = record.state.source;
            const result = await style(source, normalized);
            if (record.state.disposed || record.state.source !== source) {
                throw new Error("This layer changed while its style was updating. Reopen Style.");
            }
            const applied = normalizeVectorStyle(result.style);
            record.publication = {
                ...record.publication,
                styleName: result.styleName,
                style: applied,
            };
            record.state.style = applied;
            record.state.defaultStyleNotice = "";
            record.state.layer.setParams({
                styles: result.styleName,
                vector_style: JSON.stringify(applied),
                ...(record.state.source.calculatedFields?.length ? {vector_calculated_fields: JSON.stringify(record.state.source.calculatedFields)} : {}),
            });
            return applied;
        },
        /**
         * Cancel an unaccepted map edit while allowing the accepted filter to finish rendering.
         * @param {Object} record Retained vector record.
         * @return {void}
         */
        cancelPendingFilter(record) {
            record.state.filterGeneration++;
            record.state.filterApplyAbort?.abort();
            record.state.filterApplyAbort = null;
        },
        /** Withhold a map layer whose required polygon condition cannot be applied.
         * @param {Object} record Target with an unavailable polygon source.
         * @param {Object} empty Effective empty filter while the chosen polygon layer is unavailable.
         * @return {void}
         */
        hideUnavailableFilter(record, empty) {
            this.cancelPendingFilter(record);
            record.state.spatialFilterUnavailable = true;
            commitFilterState(record, empty, null);
        },
        /**
         * Validate and apply map-filter edits, then request their feature counts.
         * @param {Object} record Retained vector record.
         * @param {Object} candidate Complete portable filter state.
         * @return {Promise<Object|null>} Applied state, or null for stale replies.
         * @throws {Error} If candidate validation or current rendering preparation fails; the accepted filter stays unchanged.
         */
        async applyFilterState(record, candidate) {
            const normalized = normalizeVectorFilter(candidate, record.state.labelFields);
            this.cancelPendingFilter(record);
            if (record.ensurePublication && !normalized.rules.length && !normalized.featureIds) {
                return commitFilterState(record, normalized, null);
            }
            const generation = record.state.filterGeneration;
            const controller = new AbortController();
            record.state.filterApplyAbort = controller;
            let result;
            try {
                result = await prepareMapFilter(record, normalized, controller.signal);
            } catch (error) {
                if (record.state.disposed || generation !== record.state.filterGeneration) return null;
                throw error;
            } finally {
                if (record.state.filterApplyAbort === controller) record.state.filterApplyAbort = null;
            }
            if (record.state.disposed || generation !== record.state.filterGeneration) return null;
            record.state.spatialFilterUnavailable = false;
            record.publication = { ...record.publication, layerName: result.layerName };
            record.state.layer?.setParams({ layers: result.layerName });
            const accepted = commitFilterState(record, normalized, result.count ?? null);
            if (record.state.disposed || record.state.filter !== accepted) return null;
            if (record.state.filterCounting) refreshFilterCount(record);
            return accepted;
        },
        /**
         * Accept independently checked rules and counts before updating their map rendering.
         * Rendering failure leaves the accepted selection and counts intact.
         * @param {Object} record Retained vector record.
         * @param {Object} candidate Filter checked by the original-source selection boundary.
         * @param {{matched:number,total:number,complete:true}} count Exact feature counts for these rules.
         * @return {Promise<Object|null>} Accepted rules after rendering preparation, or null when superseded.
         * @throws {Error} If current rendering preparation fails after the selection is accepted.
         */
        async applyCheckedFilter(record, candidate, count) {
            this.cancelPendingFilter(record);
            const accepted = commitFilterState(record, candidate, count);
            if (record.state.disposed || record.state.filter !== accepted) return null;
            const controller = new AbortController();
            record.state.filterRenderAbort = controller;
            let result;
            try {
                result = await prepareMapFilter(record, accepted, controller.signal);
            } catch (error) {
                if (record.state.disposed || record.state.filter !== accepted) return null;
                throw error;
            } finally {
                if (record.state.filterRenderAbort === controller) record.state.filterRenderAbort = null;
            }
            if (record.state.disposed || record.state.filter !== accepted) return null;
            record.publication = { ...record.publication, layerName: result.layerName };
            record.state.spatialFilterUnavailable = false;
            record.state.layer?.setParams({ layers: result.layerName });
            onFilterChange(record);
            return record.state.disposed || record.state.filter !== accepted ? null : accepted;
        },
        /**
         * Export filter state separately from copyable visual appearance.
         * @param {Object} record Retained vector record.
         * @return {Object} Validated portable filter rules.
         */
        exportFilterState(record) {
            return normalizeVectorFilter(record.state.filter, record.state.labelFields);
        },
        /**
         * Cancel removed-layer work so late responses cannot revive its state.
         * Notify the source owner that its display has been removed.
         * @param {Object} record Removed vector record.
         * @return {void}
         */
        removed(record) {
            this.discardStaged(record);
            record.state.lifecycle?.removed?.();
        },
        /**
         * Cancel requests for a detached vector layer, including any pending download.
         * @param {Object} record Vector layer being discarded.
         * @return {void}
         */
        discardStaged(record) {
            record.state.disposed = true;
            this.cancelPendingFilter(record);
            record.state.filterRenderAbort?.abort();
            record.state.filterCountAbort?.abort();
            record.state.downloadAbort?.abort();
        },
        /**
         * Capture a private vector's display for removal Undo or another independent view.
         * Generated results delegate source restoration to their lifecycle owner.
         * @param {Object} record Browser-owned upload or generated vector layer.
         * @return {Object} Source-owner restoration data, or detached upload metadata, publication, filter and count.
         */
        copyLayerForUndo(record) {
            if (record.state.lifecycle?.copy) return record.state.lifecycle.copy(this.exportSavedState(record), this.exportFilterState(record), this.exportCalculatedFields(record));
            return structuredClone({
                kind: "uploaded-vector",
                upload: record.state.source,
                publication: record.publication,
                filter: record.state.filter,
                filterCount: record.state.filterCount,
                calculatedFields: this.exportCalculatedFields(record),
            });
        },
        /**
         * Export only the validated vector appearance owned by this adapter.
         *
         * @param {Object} record Neutral retained-layer record.
         * @return {{kind:string,definition:Object}} Portable vector style.
         */
        exportSavedState(record) {
            return {
                kind: "vector",
                definition: structuredClone(
                    normalizeVectorStyle(record.state.style)
                ),
            };
        },
        /**
         * Check geometry and Catalog fields before offering a paste action.
         *
         * @param {Object} record Target retained vector record.
         * @param {Object} savedState Candidate portable style envelope.
         * @return {string|null} Null when compatible or a user-facing reason.
         */
        checkSavedStateCompatibility(record, savedState) {
            return checkPortableVectorStyleCompatibility(record.state.style.geometryKind, record.state.labelFields, savedState);
        },
        /**
         * Paste a portable vector appearance, recalculating numeric ranges for the target source.
         *
         * @param {Object} record Neutral retained-layer record.
         * @param {Object} savedState Candidate saved style envelope.
         * @return {Promise<void>} Completion after the current style is applied.
         * @throws {Error} If the saved style is invalid, classification fails, or styling fails.
         */
        async applySavedState(record, savedState) {
            if (savedState?.kind !== "vector") {
                throw new TypeError("Saved style does not belong to a vector.");
            }
            const copiedStyle = normalizePortableVectorStyle(
                savedState.definition
            );
            await this.applyStyle(
                record,
                await adaptPortableVectorStyleToTarget(
                    record,
                    copiedStyle,
                    classify
                )
            );
        },
        /**
         * Restore the exact appearance of the same vector source, including chosen class ranges.
         * If a saved style fails during initial display, prepare the skipped default
         * before reporting the error to the caller. Undo and copies retain their own fallback.
         * @param {Object} record Newly staged vector layer.
         * @param {Object} savedState Previously exported appearance.
         * @return {Promise<void>} Completion after validation. A hidden view publishes the style at first display.
         * @throws {Error} If the current source no longer supports the saved appearance or styling fails.
         */
        async restoreSavedState(record, savedState) {
            if (record.ensurePublication) return;
            const problem = checkPortableVectorStyleCompatibility(record.state.style.geometryKind, record.state.labelFields, savedState);
            const deferredDefault = record.publication.deferredDefault;
            if (deferredDefault) delete record.publication.deferredDefault;
            try {
                if (problem) throw new Error(problem);
                await this.applyStyle(record, savedState.definition);
            } catch (error) {
                if (deferredDefault && !record.state.disposed) {
                    const {source, style} = record.state;
                    try {
                        const {candidate, notice} = await prepareDefaultAppearance(source, style);
                        await this.applyStyle(record, candidate);
                        record.state.defaultStyleNotice = notice;
                    } catch {
                        record.state.defaultStyleNotice = defaultStyleFailureNotice(source);
                    }
                }
                throw error;
            }
        },
        /**
         * Read category values and their counts for a source attribute.
         *
         * @param {Object} record Neutral retained-layer record.
         * @param {string} field Original source attribute field.
         * @return {Promise<Object>} Normalized category summary.
         * @throws {Error} If the category request fails.
         */
        summarizeCategories(record, field) {
            return summarize(record.state.source, field);
        },
        /**
         * Divide a numeric source attribute into classes for graduated styling.
         *
         * @param {Object} record Neutral retained-layer record.
         * @param {string} field Original numeric source attribute field.
         * @param {string} method Equal-interval, quantile, or percentile-interval classification.
         * @param {number} classCount Requested bounded class count.
         * @return {Promise<Object>} Normalized numeric classification.
         * @throws {Error} If classification fails.
         */
        classifyNumbers(record, field, method, classCount) {
            return classify(record.state.source, field, method, classCount);
        },
        /**
         * Return fixed presentation metadata for the shared layer view.
         *
         * @param {Object} record Neutral retained-layer record.
         * @return {{datasetKind:"vector",sourceOrigin:"upload"|"catalog"|"runArtifact",canShowAsReference:true,
         * canInfo:boolean,canFilter:boolean,canEditFieldDisplay:boolean,canEditGeometry?:boolean,
         * downloading?:boolean,filterActive:boolean,filterStatus:string,legend:Object}} Layer actions,
         * filter status and fixed, categorical or graduated legend.
         */
        snapshot(record) {
            return {
                datasetKind: "vector",
                sourceOrigin: record.state.source.kind === "upload" || record.state.source.kind === "runArtifact" ? record.state.source.kind : "catalog",
                canShowAsReference: true,
                canInfo: Boolean(record.state.lifecycle?.info) || !["upload", "runArtifact"].includes(record.state.source.kind),
                canFilter: true,
                ...(record.state.downloadAbort ? {downloading: true} : {}),
                canEditFieldDisplay: record.state.labelFields.length > 0,
                canCalculateFields: true,
                ...(this.canEditGeometry(record) ? {canEditGeometry: true} : {}),
                error: record.state.fieldRenderingError,
                filterActive: record.state.filter?.enabled === true && record.state.filter.rules.length > 0,
                filterStatus: record.spatialFilterError ?? vectorFilterStatus(record.state),
                legend: vectorStyleLegend(record.state.style),
            };
        },
        /**
         * Fit a publication extent, showing both edges for a date-line crossing.
         *
         * @param {Object} record Neutral retained-layer record.
         * @param {Object} [context] Neutral addition context.
         * @param {boolean} [context.fitToBounds=true] Whether this addition may
         * move the viewport.
         * @return {void}
         */
        added(record, { fitToBounds: mayFitToBounds = true } = {}) {
            if (!fitToBounds || !mayFitToBounds) {
                return;
            }
            leafletMap.fitBounds(
                vectorMapBounds(record.publication.bbox),
                { maxZoom: 14, padding: [24, 24] }
            );
        },
        /**
         * Fit an uploaded layer's published extent using the ordinary vector map bounds.
         * @param {Object} record Uploaded vector layer retained by the map.
         * @return {void}
         */
        zoom(record) {
            leafletMap.fitBounds(vectorMapBounds(record.publication?.bbox ?? record.entry.item.bbox),
                { maxZoom: 14, padding: [24, 24] });
        },
        /** Open the private source owner's details through its composed callback.
         * @param {Object} record Retained vector with optional source lifecycle.
         * @return {void}
         */
        info(record) { record.state.lifecycle?.info?.(); },
        /**
         * Report a tile failure through application composition.
         *
         * @param {Object} record Neutral retained-layer record.
         * @return {void}
         */
        tileError(record) {
            onTileError(record.error, record.entry.item);
        },
        tileErrorMessage: "Vector map tiles could not be rendered.",
    });
}

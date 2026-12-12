/** Own selected vector attributes and history acquired by map clicks or Lasso. */

import { getFeatureInfoViewport } from "./feature-info-viewport.js";
import { getVectorFilterExtent } from "./api.js";
import { isNumericFeatureValue } from "./inspection-observation.js";
import { readSelectedFeatures } from "./lasso.js";
import { DEFAULT_FIELD_FORMATS } from "../feature-field-formats.js";
import { setMapOverlayVisible, SINGLE_WORLD_BOUNDS } from "../map.js";
import { VectorFeatureFieldDisplay } from "./feature-field-display.js";

import {
    fetchVectorFeatureInfo,
    VectorFeatureInfoError,
} from "./feature-info.js";

const HIGHLIGHT_STYLE = Object.freeze({
    color: "#111827",
    weight: 3,
    opacity: 1,
    fillColor: "#facc15",
    fillOpacity: 0.35,
});
const LASSO_FOCUS_STYLE = Object.freeze({
    color: "#ffda35", weight: 5.4, opacity: 1, fillOpacity: 0.14,
    className: "inspected-lasso-feature", interactive: false,
});
const TIME_SERIES_AVAILABLE_HELP =
    "Compare numeric fields across the selected features.";
const TIME_SERIES_UNAVAILABLE_HELP =
    "Select at least two features to compare their fields.";
const MAX_ATTRIBUTE_VALUE_CHARACTERS = 1000;
const WMS_GEOMETRY_FIELDS = new Set(["geometry", "the_geom", "boundedBy", "bbox"]);
const MAX_SELECTION_HISTORY_ENTRIES = 20;

/**
 * @typedef {Readonly<{lng:number,lat:number}>} InspectionPosition The sampled map point.
 */

/**
 * @typedef {{key:string,label:string,visible:boolean,selection:Object,geometryKind?:"point"|"line"|"polygon",publication?:{layerName:string}|null,identity?:string,readFeatures?:(polygon:Object|null,signal:AbortSignal)=>Promise<Object>}} VectorSelectionTarget
 * Retained view identity, map visibility and path-free original source with its applied predicate.
 * @typedef {{key:string,polygon:Object,geometry:Object|null,count:number,label:string}} FeatureSelectionDisplay
 * Optional Lasso outlines for one retained view, independent of attributes and plotting eligibility.
 * @typedef {{kind:"click",signature:string,key?:string,label?:string}|{kind:"lasso"|"filter",key:string,label:string,signature:string,selection:Object}} FeatureSelectionContext
 * Source context used to reject stale reads and history after a source or predicate changes.
 * @typedef {{feature:Object,target:{sourceId:string,label:string,primaryGeometry?:string|null,
 * publication?:Object,geometryKind?:"point"|"line"|"polygon"},inspectionPosition:InspectionPosition|null}} InspectedVectorFeature
 * Selected attributes with optional published display metadata and click context.
 */

/**
 * @typedef {{id:number,clickIdentity:string|null,results:InspectedVectorFeature[],position:InspectionPosition|null,
 * context:FeatureSelectionContext,display:FeatureSelectionDisplay|null,
 * resultIndex:number,state:"ready"|"empty",message:string,failedLayers:number}} FeatureSelection
 * A completed inspection with its last highlighted feature.
 * @typedef {{canPrevious:boolean,canNext:boolean,entries:ReadonlyArray<{id:number,label:string}>,currentId:number|null}} FeatureSelectionNavigation
 * Newest-first choices for the history menu. An unfinished or invalidated selection has no current saved ID.
 */

/**
 * Decide whether the latest inspection can replace the current history entry.
 * Lasso returns native IDs in numeric order within one retained view and predicate.
 * @param {FeatureSelection|undefined} previous Currently displayed history entry, if any.
 * @param {Omit<FeatureSelection,"id">} next Newly completed inspection.
 * @return {boolean} Whether both represent the same selected features.
 */
function sameFeatureSelection(previous, next) {
    if (next.context.kind === "click") return next.clickIdentity !== null && next.clickIdentity === previous?.clickIdentity &&
        next.context.key === previous.context.key;
    return previous?.context.kind === next.context.kind && previous.context.key === next.context.key &&
        previous.context.signature === next.context.signature && previous.results.length === next.results.length &&
        next.results.every(({feature}, index) => feature.id === previous.results[index].feature.id);
}

/**
 * Describe completed Lasso results using the layer's current display name.
 * @param {FeatureSelectionDisplay} display Selected count, layer name and optional highlight geometry.
 * @return {string} Selection status for Features and retained history.
 */
function formatLassoSelectionStatus({count, label, geometry}) {
    return `${count} feature${count === 1 ? "" : "s"} selected in ${label}.` +
        (count && geometry === null ? " Map highlights are unavailable; attributes and plots are ready." : "") +
        (geometry?.simplified ? " Map highlights show simplified shapes or points." : "");
}

/**
 * Format elapsed inspection time without implying unavailable precision.
 *
 * @param {number} elapsedMilliseconds Monotonic elapsed milliseconds.
 * @return {string} Concise duration for progressive and final status text.
 */
function formatInspectionDuration(elapsedMilliseconds) {
    const boundedMilliseconds = Math.max(0, elapsedMilliseconds);
    if (boundedMilliseconds < 100) return "under 0.1 s";
    return `${(boundedMilliseconds / 1000).toFixed(1)} s`;
}

/**
 * Build an immutable geometry-neutral map target for one inspected feature.
 *
 * @param {Object} configuration Focus inputs.
 * @param {Object} configuration.feature Bounded GeoJSON feature result with
 * geographic bounds validated at the response boundary.
 * @param {{lng:number,lat:number}|null} configuration.inspectionPosition Accepted
 * WGS 84 map-click position, or null for attributes acquired without a point.
 * @return {import("./inspection-observation.js").VectorInspectionObservation["focus"]} Feature center and optional geographic bounds,
 * or null when the read supplies neither bounds nor a click.
 * Without bounds the click is retained only as context, never a zoom destination.
 * @throws {TypeError} If the inspection position is outside WGS 84.
 */
function vectorFeatureFocus({ feature, inspectionPosition }) {
    if (inspectionPosition === null) return feature.bbox ? focusForFeatureBounds(feature.bbox) : null;
    const longitude = inspectionPosition?.lng;
    const latitude = inspectionPosition?.lat;
    if (
        !Number.isFinite(longitude) || longitude < -180 || longitude > 180 ||
        !Number.isFinite(latitude) || latitude < -90 || latitude > 90
    ) {
        throw new TypeError("Invalid vector feature inspection position.");
    }
    if (feature.bbox != null) return focusForFeatureBounds(feature.bbox);
    return Object.freeze({center: Object.freeze([longitude, latitude]), bounds: null});
}

/** Return a map target centered on the feature's full geographic envelope.
 * @param {readonly number[]} bounds Validated west, south, east and north coordinates.
 * @return {NonNullable<import("./inspection-observation.js").VectorInspectionObservation["focus"]>} Detached, immutable map target.
 */
function focusForFeatureBounds(bounds) {
    const [west, south, east, north] = bounds;
    return Object.freeze({
        center: Object.freeze([(west + east) / 2, (south + north) / 2]),
        bounds: Object.freeze([...bounds]),
    });
}


/**
 * Return one immutable observation for point inspection and analysis.
 *
 * A shape family lets the point page offer line choices. Full geometry and
 * nested attributes stay in the inspector.
 *
 * @param {InspectedVectorFeature} result Selected feature and optional click context.
 * @return {Readonly<import("./inspection-observation.js").VectorInspectionObservation>} Scalar fields, identity and map focus.
 * @throws {TypeError} If the inspection position is outside WGS 84.
 */
export function vectorInspectionObservation({ feature, target, inspectionPosition }) {
    const properties = {};
    for (const [name, value] of Object.entries(feature.properties)) {
        if (
            value === null ||
            typeof value === "string" ||
            typeof value === "boolean" ||
            typeof value === "number" || typeof value === "bigint"
        ) {
            properties[name] = value;
        }
    }
    return Object.freeze({
        sourceId: target.sourceId,
        layerLabel: target.label,
        ...(target.geometryKind && {geometryKind: target.geometryKind}),
        featureId: typeof feature.id === "string" || typeof feature.id === "number"
            ? feature.id
            : null,
        focus: vectorFeatureFocus({ feature, inspectionPosition }),
        properties: Object.freeze(properties),
    });
}

/**
 * Return whether one WGS 84 position is inside an authoritative Item extent.
 *
 * Inclusive edges preserve inspection of features whose coordinates coincide
 * with a Catalog bounding-box boundary. Crossing extents contain either
 * longitude interval adjacent to the date line.
 *
 * @param {number[]} bbox West, south, east, north Catalog Item bounds.
 * @param {{lng:number,lat:number}} position Leaflet WGS 84 click position.
 * @return {boolean} Whether the target can contain the clicked feature.
 */
function vectorBoundsContainPosition(bbox, position) {
    const [west, south, east, north] = bbox;
    const longitudeInside = west <= east
        ? position.lng >= west && position.lng <= east
        : position.lng >= west || position.lng <= east;
    return longitudeInside && position.lat >= south && position.lat <= north;
}

/**
 * Format an arbitrary property for the inspector, using the layer's optional numeric display.
 *
 * @param {*} value GeoJSON property value.
 * @param {import("../feature-field-formats.js").FeatureFieldFormat} [format] Inspector settings; a label alone preserves default display.
 * @return {string} Safe text capped at the presentation limit.
 */
export function formatVectorFeatureAttribute(value, format) {
    let text;
    if (value === null || value === undefined) {
        return "No value";
    }
    if (typeof value === "boolean") {
        return value ? "True" : "False";
    }
    if (format?.format && isNumericFeatureValue(value)) {
        /** @type {Intl.NumberFormatOptions} */
        const options = {};
        if (format.format === "currency") {
            options.style = "currency";
            options.currency = format.currency;
        }
        if (format.decimals !== undefined) {
            options.minimumFractionDigits = format.decimals;
            options.maximumFractionDigits = format.decimals;
        } else if (format.format === "number") {
            options.maximumSignificantDigits = 21;
        }
        text = new Intl.NumberFormat(undefined, options).format(value);
        if (format.unit) text += ` ${format.unit}`;
    } else if (typeof value === "object") {
        try {
            text = JSON.stringify(value);
        } catch {
            text = String(value);
        }
    } else {
        text = String(value);
    }
    return text.length <= MAX_ATTRIBUTE_VALUE_CHARACTERS
        ? text
        : `${text.slice(0, MAX_ATTRIBUTE_VALUE_CHARACTERS - 1)}…`;
}

/**
 * Format the fields shown in Features. Lasso supplies original scalar attributes.
 * Map clicks can also supply WMS geometry fields, which are omitted from the list.
 *
 * @param {{id?:string|number|null,properties:Record<string,unknown>}} feature Original or WMS feature properties and ID.
 * @param {string|null} [primaryGeometry=null] Catalog-declared WMS geometry field.
 * @param {import("../feature-field-formats.js").FeatureFieldFormats} [formats] Labels and numeric display settings for this view.
 * @param {FeatureSelectionContext["kind"]} [selectionKind="click"] How the inspector acquired these properties.
 * @return {{name:string,value:string}[]} Bounded display attributes.
 */
export function vectorFeatureAttributes(
    feature, primaryGeometry = null, formats = DEFAULT_FIELD_FORMATS, selectionKind = "click"
) {
    const attributes = Object.entries(feature.properties)
        .filter(([name]) => selectionKind === "lasso" || (name !== primaryGeometry && !WMS_GEOMETRY_FIELDS.has(name)))
        .map(([name, value]) => {
            const format = Object.hasOwn(formats, name) ? formats[name] : undefined;
            return {name: format?.displayName ?? name, value: formatVectorFeatureAttribute(value, format)};
        });
    if (typeof feature.id === "string" || typeof feature.id === "number") {
        attributes.unshift({
            name: "Feature ID",
            value: formatVectorFeatureAttribute(feature.id),
        });
    }
    return attributes;
}

/** The point page follows its WMS sources until the map changes or a newer point replaces it.
 * @typedef {Object} MapPointInspection
 * @property {string} signature Visible source and map filter identities at the click.
 * @property {InspectionPosition} position Coordinates of this click.
 * @property {InspectedVectorFeature[]} results Hits available for field previews while other layers load.
 * @property {AbortController|null} controller Active read, or null after completion.
 * @property {(state:import("./inspection-observation.js").VectorInspectionSample["state"],results:InspectedVectorFeature[],message:string,failedLayers?:number)=>void} publish Display this point's latest outcome.
 */

/** Own vector-inspection requests, results, and map highlight. */
export class VectorFeatureInspectorController {
    /** @type {Map<number,NonNullable<import("./inspection-observation.js").VectorInspectionObservation["focus"]>>} Bounds read for this selection generation. */
    #featureBounds = new Map();
    /** @type {AbortController|null} Pending original bounds for a zoom requested in the details page. */
    #zoomRequest = null;
    /** @type {boolean} Whether the details page can request missing bounds. */
    #detailsActive = false;
    /** @type {{name:string,layer:import("leaflet").TileLayer.WMS,state:"loading"|"ready"|"failed"}|null} */
    #focusTiles = null;
    /** @type {import("leaflet").Tooltip|null} */
    #mapLabel = null;
    /** @type {"point"|"line"|"polygon"} Shape actually supplied for the local highlight. */
    #markerKind = "line";
    /** @type {FeatureSelection[]} */
    #selectionHistory = [];
    /** @type {number} Next history ID. Removed entries are never reused by a later selection. */
    #nextSelectionId = 1;
    /** @type {Pick<FeatureSelection,"results"|"context"|"position">|null} All returned layers at the last completed map point. */
    #completedPoint = null;
    /** @type {MapPointInspection|null} The latest point page result stays tied to its source layers after reading finishes. */
    #mapPoint = null;
    /** @type {boolean} The map is previewing a point hit independently of the selected features. */
    #showingPointPreview = false;
    /** @type {number} Saved selection index, or the entry before an unfinished or invalidated view. */
    #selectionHistoryIndex = -1;
    /** @type {InspectionPosition|null} */
    #inspectionPosition = null;
    /** @type {FeatureSelectionContext|null} Context of the active read or displayed selection. */
    #selectionContext = null;
    /** @type {FeatureSelectionDisplay|null} Optional display retained with the active selection. */
    #selectionDisplay = null;

    /**
     * Connect click and Lasso acquisition to one feature selection and its history.
     *
     * @param {Object} configuration Collaborators.
     * @param {Object} configuration.leaflet Leaflet namespace.
     * @param {Object} configuration.leafletMap Initialized Leaflet map.
     * @param {() => import("./feature-info.js").VectorFeatureInspectionTarget[]}
     * configuration.getVisibleTargets Current visible vectors from composition.
     * @param {()=>VectorSelectionTarget[]} [configuration.getSelectionTargets] Retained original sources, including hidden views.
     * @param {(display:FeatureSelectionDisplay|null,options?:{cancelGesture:boolean})=>void} [configuration.onSelectionDisplayChange]
     * Publishes the current Lasso outline and optional highlights through composition.
     * @param {string} configuration.wmsUrl Restricted browser WMS URL.
     * @param {(visible:boolean) => void} configuration.onInspectionChange
     * Requests presentation changes without knowing the presentation owner.
     * @param {(sample:Readonly<import("./inspection-observation.js").VectorInspectionSample>,
     * update?:import("./inspection-observation.js").VectorInspectionUpdate)=>void} configuration.onSampleChange
     * Publishes observations and identifies layer renames and history restores for the plots.
     * @param {(navigation:Readonly<FeatureSelectionNavigation>)=>void}
     * configuration.onSelectionNavigationChange Publishes labeled history choices, the current saved ID and adjacent navigation.
     * @param {(observation:Readonly<import("./inspection-observation.js").VectorInspectionObservation>|null,navigation:Readonly<Object>|null,change:import("./inspection-observation.js").VectorInspectionChange)=>void}
     * configuration.onCurrentObservationChange Publishes the current paged
     * result and its immutable position within the inspector-owned result set.
     * @param {()=>void} configuration.onFeatureProfileRequested Publishes
     * single-feature plotting intent without knowing its implementation.
     * @param {()=>void} configuration.onTimeSeriesRequested Publishes analysis
     * intent for all selected features without knowing its implementation.
     * @param {(sourceId:string)=>void} configuration.onStyleRequested Publishes
     * styling intent with the selected feature's opaque source identity.
     * @param {(sourceId:string)=>void} [configuration.onFilterRequested] Publishes
     * filtering intent with the selected feature's opaque source identity.
     * @param {(focus:Readonly<Object>|null)=>boolean}
     * configuration.onFeatureZoomRequested Publishes current-feature map
     * navigation intent without owning viewport movement.
     * @param {(sourceId:string)=>boolean} configuration.onLayerZoomRequested Fit the retained layer and report whether the action was available.
     * @param {(sourceId:string)=>import("./feature-field-display.js").FeatureFieldDisplay|null}
     * configuration.getFieldDisplay Reads and updates the inspected view's attribute formats.
     * @param {Document} [configuration.documentContext=document] DOM owner.
     * @param {typeof fetch} [configuration.fetchImplementation=globalThis.fetch]
     * HTTP implementation.
     * @param {()=>number} [configuration.now] Monotonic clock used only for
     * user-facing request progress.
     * @throws {TypeError} If a required collaborator is not a function.
     */
    constructor({
        leaflet,
        leafletMap,
        getVisibleTargets,
        getSelectionTargets = () => [],
        onSelectionDisplayChange = () => {},
        wmsUrl,
        onInspectionChange,
        onSampleChange,
        onSelectionNavigationChange,
        onCurrentObservationChange,
        onFeatureProfileRequested,
        onTimeSeriesRequested,
        onStyleRequested,
        onFilterRequested = () => {},
        onFeatureZoomRequested,
        onLayerZoomRequested,
        getFieldDisplay,
        documentContext = document,
        fetchImplementation = globalThis.fetch,
        now = () => globalThis.performance.now(),
    }) {
        if (typeof getVisibleTargets !== "function") {
            throw new TypeError("getVisibleTargets must be a function.");
        }
        if (typeof getFieldDisplay !== "function") {
            throw new TypeError("getFieldDisplay must be a function.");
        }
        if (typeof onInspectionChange !== "function") {
            throw new TypeError("onInspectionChange must be a function.");
        }
        if (typeof onSampleChange !== "function") {
            throw new TypeError("onSampleChange must be a function.");
        }
        if (typeof onSelectionNavigationChange !== "function") {
            throw new TypeError("onSelectionNavigationChange must be a function.");
        }
        if (typeof onCurrentObservationChange !== "function") {
            throw new TypeError("onCurrentObservationChange must be a function.");
        }
        if (typeof onFeatureProfileRequested !== "function") {
            throw new TypeError("onFeatureProfileRequested must be a function.");
        }
        if (typeof onTimeSeriesRequested !== "function") {
            throw new TypeError("onTimeSeriesRequested must be a function.");
        }
        if (typeof onStyleRequested !== "function") {
            throw new TypeError("onStyleRequested must be a function.");
        }
        if (typeof onFeatureZoomRequested !== "function") {
            throw new TypeError("onFeatureZoomRequested must be a function.");
        }
        if (typeof onLayerZoomRequested !== "function") {
            throw new TypeError("onLayerZoomRequested must be a function.");
        }
        if (typeof now !== "function") {
            throw new TypeError("now must be a function.");
        }
        this.leaflet = leaflet;
        this.map = leafletMap;
        this.getVisibleTargets = getVisibleTargets;
        this.getSelectionTargets = getSelectionTargets;
        this.onSelectionDisplayChange = onSelectionDisplayChange;
        this.getFieldDisplay = getFieldDisplay;
        this.wmsUrl = wmsUrl;
        this.onInspectionChange = onInspectionChange;
        this.onSampleChange = onSampleChange;
        this.onSelectionNavigationChange = onSelectionNavigationChange;
        this.onCurrentObservationChange = onCurrentObservationChange;
        this.onFeatureProfileRequested = onFeatureProfileRequested;
        this.onTimeSeriesRequested = onTimeSeriesRequested;
        this.onStyleRequested = onStyleRequested;
        this.styleEditingEnabled = true;
        this.onFilterRequested = onFilterRequested;
        this.filterButton = documentContext.querySelector("#filter-inspected-vector-layer");
        this.onFeatureZoomRequested = onFeatureZoomRequested;
        this.document = documentContext;
        this.fetchImplementation = fetchImplementation;
        this.now = now;
        this.panel = documentContext.querySelector("#vector-feature-inspector");
        this.heading = documentContext.querySelector("#vector-feature-inspector-heading");
        this.closeButton = documentContext.querySelector("#close-vector-inspector");
        this.clearButton = documentContext.querySelector("#clear-vector-selection");
        this.timeSeriesButton = documentContext.querySelector(
            "#open-vector-time-series"
        );
        this.timeSeriesHelp = documentContext.querySelector(
            "#vector-time-series-action-help"
        );
        this.featureProfileButton = documentContext.querySelector(
            "#open-vector-feature-profile"
        );
        this.styleButton = documentContext.querySelector(
            "#style-inspected-vector-layer"
        );
        this.zoomFeatureButton = documentContext.querySelector(
            "#zoom-inspected-vector-feature"
        );
        this.zoomLayerButton = documentContext.querySelector("#zoom-inspected-vector-layer");
        this.highlightStatus = documentContext.querySelector("#vector-feature-highlight");
        this.details = documentContext.querySelector("#vector-feature-details-page");
        this.mapControls = documentContext.querySelector("#inspection-map-controls");
        this.zoomSelectionButton = documentContext.querySelector("#zoom-inspected-selection");
        this.zoomInButton = documentContext.querySelector("#inspection-zoom-in");
        this.zoomOutButton = documentContext.querySelector("#inspection-zoom-out");
        this.status = documentContext.querySelector("#vector-feature-status");
        this.result = documentContext.querySelector("#vector-feature-result");
        this.layerName = documentContext.querySelector("#vector-feature-layer");
        this.position = documentContext.querySelector("#vector-feature-position");
        this.attributes = documentContext.querySelector("#vector-feature-attributes");
        this.editFields = documentContext.querySelector("#vector-feature-field-display");
        this.fieldDisplay = new VectorFeatureFieldDisplay(documentContext, formatVectorFeatureAttribute, () => {
            const selected = this.results[this.resultIndex];
            if (selected) this.#showAttributes(selected);
        });
        /** Open the editor for the inspected view and preview its feature values. @return {void} */
        this.onEditFields = () => {
            const selected = this.results[this.resultIndex];
            if (selected) this.openFieldEditor(selected.target.sourceId, selected.feature.properties);
        };
        this.editFields.addEventListener("click", this.onEditFields);
        this.previous = documentContext.querySelector("#previous-vector-feature");
        this.next = documentContext.querySelector("#next-vector-feature");
        this.previousSelection = documentContext.querySelector("#previous-vector-selection");
        this.nextSelection = documentContext.querySelector("#next-vector-selection");
        this.results = [];
        this.resultIndex = 0;
        this.highlightLayer = null;
        this.abortController = null;
        this.requestGeneration = 0;
        this.mapContainer = this.map.getContainer();
        this.onClose = () => {
            this.close();
            this.mapContainer.focus();
        };
        /** Clear the selected attributes and all derived presentation. @return {void} */
        this.onClear = () => this.clearSelection();
        this.onOpenFeatureProfile = () => {
            if (!this.featureProfileButton.disabled) {
                this.onFeatureProfileRequested();
            }
        };
        this.onOpenTimeSeries = () => {
            if (!this.timeSeriesButton.disabled) this.onTimeSeriesRequested();
        };
        this.onOpenFilter = () => {
            const selected = this.results[this.resultIndex];
            if (selected !== undefined) this.onFilterRequested(selected.target.sourceId);
        };
        this.filterButton?.addEventListener("click", this.onOpenFilter);
        this.onOpenStyle = () => {
            const selected = this.results[this.resultIndex];
            if (selected !== undefined && !this.styleButton.disabled) {
                this.onStyleRequested(selected.target.sourceId);
            }
        };
        /** Fit just the inspected feature, requesting its original bounds if necessary. @return {void} */
        this.onZoomFeature = () => { void this.#zoomToFeature(); };
        /** Fit every selected feature. @return {void} */
        this.onZoomSelection = () => { void this.#zoomToSelection(); };
        /** Increase map detail by one level. @return {void} */
        this.onZoomIn = () => { this.map.zoomIn(); };
        /** Reduce map detail by one level. @return {void} */
        this.onZoomOut = () => { this.map.zoomOut(); };
        /** Cancel any outstanding feature zoom before fitting the entire retained layer. @return {void} */
        this.onZoomLayer = () => {
            const selected = this.results[this.resultIndex];
            if (!selected) return;
            this.#cancelFeatureZoom();
            this.#showZoomStatus(onLayerZoomRequested(selected.target.sourceId)
                ? null : "Layer bounds are unavailable. The map has not moved.");
        };
        /** Leave the map where the user moved it during a bounds lookup. @return {void} */
        this.onMapMove = () => this.#cancelFeatureZoom();
        this.onPrevious = () => this.navigateResult("previous");
        this.onNext = () => this.navigateResult("next");
        this.onPreviousSelection = () => this.navigateSelection("previous");
        this.onNextSelection = () => this.navigateSelection("next");
        /** Navigate within Details or dismiss Features, keeping keyboard panning on the map.
         * @param {KeyboardEvent} event Original key event, including its originating control.
         * @return {void}
         */
        this.onKeydown = (event) => {
            if (event.defaultPrevented) return;
            if (this.#detailsActive && ["ArrowLeft", "ArrowRight"].includes(event.key) &&
                !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey &&
                this.details.contains(event.target) && !event.target.closest("input, select, textarea, [contenteditable]")) {
                event.preventDefault();
                this.navigateResult(event.key === "ArrowLeft" ? "previous" : "next");
                return;
            }
            if (event.key !== "Escape" || this.panel.hidden) return;
            const fromMap = event.target === this.mapContainer;
            if (fromMap && this.panel.getAttribute("aria-hidden") === "true") return;
            if (!fromMap && event.target !== this.closeButton && !this.panel.contains(event.target)) return;
            event.preventDefault();
            event.stopPropagation();
            if (fromMap) this.onClose();
            else this.closeButton.click();
        };
        this.closeButton.addEventListener("click", this.onClose);
        this.clearButton.addEventListener("click", this.onClear);
        this.featureProfileButton.addEventListener(
            "click",
            this.onOpenFeatureProfile
        );
        this.timeSeriesButton.addEventListener("click", this.onOpenTimeSeries);
        this.styleButton.addEventListener("click", this.onOpenStyle);
        this.zoomFeatureButton.addEventListener("click", this.onZoomFeature);
        this.zoomSelectionButton.addEventListener("click", this.onZoomSelection);
        this.zoomInButton.addEventListener("click", this.onZoomIn);
        this.zoomOutButton.addEventListener("click", this.onZoomOut);
        this.zoomLayerButton.addEventListener("click", this.onZoomLayer);
        this.previous.addEventListener("click", this.onPrevious);
        this.next.addEventListener("click", this.onNext);
        this.previousSelection.addEventListener("click", this.onPreviousSelection);
        this.nextSelection.addEventListener("click", this.onNextSelection);
        this.document.addEventListener("keydown", this.onKeydown);
        if (this.filterButton) this.filterButton.hidden = true;
        this.styleButton.hidden = true;
        this.styleButton.disabled = true;
        this.zoomFeatureButton.disabled = true;
        this.clearButton.disabled = true;
        this.status.textContent = "Select a feature to see its attributes or plot its numeric fields.";
        this.#updateTimeSeriesAction(0);
        this.syncVisibleLayers();
    }

    /**
     * Return validated visible vector targets in top-first map order.
     *
     * @return {import("./feature-info.js").VectorFeatureInspectionTarget[]} Current inspection targets.
     * @throws {TypeError} If composition violates the target contract.
     */
    visibleTargets() {
        const targets = this.getVisibleTargets();
        if (!Array.isArray(targets)) {
            throw new TypeError("getVisibleTargets must return an array.");
        }
        for (const target of targets) {
            if (
                typeof target?.sourceId !== "string" ||
                target.sourceId.length === 0 ||
                typeof target?.label !== "string" ||
                target.label.length === 0 ||
                !Array.isArray(target?.bbox) ||
                target.bbox.length !== 4 ||
                !target.bbox.every(Number.isFinite) ||
                Math.abs(target.bbox[0]) > 180 ||
                Math.abs(target.bbox[2]) > 180 ||
                target.bbox[1] < -90 ||
                target.bbox[3] > 90 ||
                target.bbox[1] > target.bbox[3] ||
                (typeof target.readPoint !== "function" && (typeof target?.publication?.layerName !== "string" ||
                    typeof target?.publication?.styleName !== "string")) ||
                !["point", "line", "polygon"].includes(target?.geometryKind) ||
                !Array.isArray(target?.propertyNames) ||
                !target.propertyNames.every((name) =>
                    typeof name === "string" && name.length > 0
                ) ||
                !(
                    target?.primaryGeometry === null ||
                    typeof target?.primaryGeometry === "string"
                )
            ) {
                throw new TypeError("Invalid vector feature inspection target.");
            }
        }
        return targets;
    }

    /**
     * Refresh Lasso highlights when visibility changes and invalidate selections whose source or filter changed.
     * Click history retains its published-view context; Lasso retains its original
     * source and predicate. Valid history remains available after an invalidation.
     * Refresh display names without repeating feature queries or discarding results.
     *
     * @return {void}
     */
    syncVisibleLayers() {
        this.fieldDisplay.refreshLayer(this.getFieldDisplay);
        const retainedTargets = this.getSelectionTargets();
        const visibleTargets = this.visibleTargets();
        const targets = [...retainedTargets.map(target => ({sourceId: target.key, label: target.label})), ...visibleTargets];
        if (this.#refreshResultNames(targets)) {
            if (this.results.length) this.showResult(this.resultIndex, "labels");
            if (this.lastSample) {
                let message = this.lastSample.message;
                if (this.#selectionDisplay !== null) {
                    this.onSelectionDisplayChange(this.#selectionDisplay);
                    message = formatLassoSelectionStatus(this.#selectionDisplay);
                    this.status.textContent = message;
                }
                this.#publishSample(this.lastSample.state, this.results, message, this.lastSample.failedLayers, "labels");
            }
        }
        const visibleSignature = this.#targetSignature(visibleTargets);
        if (this.#mapPoint && this.#mapPoint.signature !== visibleSignature) {
            this.#invalidateMapPoint("The visible layers or filters changed. Click the map to inspect again.");
        }
        const retainedSignatures = new Map(retainedTargets.map(target => [target.key, target.identity ?? JSON.stringify(target.selection)]));
        /** Check saved acquisition context against the sources from this layer refresh.
         * @param {FeatureSelectionContext} context Saved selection context. @return {boolean} Whether its sources still match.
         */
        const isCurrent = context => context.signature === (context.kind === "click"
            ? visibleSignature : retainedSignatures.get(context.key));
        if (this.#completedPoint && !isCurrent(this.#completedPoint.context)) this.#completedPoint = null;
        let retainedIndex = -1;
        this.#selectionHistory = this.#selectionHistory.filter((selection, index) => {
            const retained = isCurrent(selection.context);
            if (retained && index <= this.#selectionHistoryIndex) retainedIndex++;
            return retained;
        });
        this.#selectionHistoryIndex = retainedIndex;
        if (this.#selectionContext !== null && !isCurrent(this.#selectionContext)) {
            this.#cancelInspection();
            this.clearResults();
            this.#selectionContext = null;
            this.#inspectionPosition = null;
            this.#selectionDisplay = null;
            this.onSelectionDisplayChange(null);
            this.status.textContent = "The selected layer or filter changed. Select the features again.";
            this.#publishSample("invalidated", [], this.status.textContent);
        }
        this.#syncLassoHighlight(retainedTargets);
        this.#publishSelectionNavigation();
    }

    /**
     * Convert optional WMS result geometry from the map CRS to longitude/latitude.
     *
     * Attribute-only requests normally return null geometry. Layers without
     * attributes can return geometry in the requested CRS; focus and GeoJSON
     * highlighting still need geographic coordinates. Preserve nesting and altitude.
     *
     * @param {Object} feature Feature returned by GetFeatureInfo in the map CRS.
     * @return {Object} Feature with geographic geometry, or the unchanged
     * attribute-only feature.
     */
    featureWithGeographicGeometry(feature) {
        if (!feature.geometry) return feature;
        const geometry = structuredClone(feature.geometry);
        const geometries = [geometry];
        const coordinates = [];
        while (geometries.length > 0) {
            const current = geometries.pop();
            if (Array.isArray(current?.geometries)) {
                for (const child of current.geometries) geometries.push(child);
            } else if (Array.isArray(current?.coordinates)) {
                coordinates.push(current.coordinates);
            }
        }
        while (coordinates.length > 0) {
            const current = coordinates.pop();
            if (Number.isFinite(current[0]) && Number.isFinite(current[1])) {
                const geographic = this.map.options.crs.unproject({ x: current[0], y: current[1] });
                current[0] = geographic.lng;
                current[1] = geographic.lat;
            } else {
                for (const child of current) {
                    if (Array.isArray(child)) coordinates.push(child);
                }
            }
        }
        return { ...feature, geometry };
    }

    /**
     * Dismiss Features and its click highlight while retaining selection history and plot values.
     * Keep partial map-click results. Restore the last completed selection if a Lasso is interrupted.
     *
     * @return {void}
     */
    close() {
        this.#cancelFeatureZoom();
        if (this.abortController !== null) {
            this.#cancelInspection();
            if (this.#selectionContext.kind === "click" && (this.results.length || this.#selectionHistoryIndex < 0)) {
                const message = "Inspection stopped before all layers were inspected. Click the map to try again.";
                this.status.textContent = message;
                this.#publishSample("interrupted", this.results, message, this.lastSample.failedLayers);
            } else {
                this.#restoreCompletedSelection();
            }
        }
        this.clearHighlight();
        this.onInspectionChange(false);
    }

    /** Clear selected features, plots and history, and cancel any unfinished replacement.
     * @return {void}
     */
    clearSelection() {
        this.#invalidateMapPoint("Selection cleared. Click the map to inspect again.");
        this.#cancelInspection();
        this.#clearSelectionHistory();
        this.clearResults();
        this.#selectionContext = null;
        this.#selectionDisplay = null;
        this.onSelectionDisplayChange(null, {cancelGesture:true});
        this.status.textContent = "Selection cleared.";
        this.#publishSample("empty", [], this.status.textContent);
    }

    /** Whether the map may start another feature inspection. */
    #pickingEnabled = true;

    /**
     * Enable map-click acquisition or cancel an unfinished click and restore completed selection.
     * Lasso acquisition has its own cancellation signal and is unaffected.
     * Existing results remain available to the inspector and its plots.
     * @param {boolean} enabled Whether map clicks may acquire features.
     * @return {void}
     */
    setPickingEnabled(enabled) {
        this.#pickingEnabled = enabled;
        if (!enabled) this.#mapPoint?.controller?.abort();
        if (enabled || this.abortController === null || this.#selectionContext?.kind !== "click") return;
        this.#cancelInspection();
        this.#restoreCompletedSelection();
        if (this.#selectionHistoryIndex < 0) this.onInspectionChange(false);
    }

    /** Restore the preceding completed selection after cancelling a replacement.
     * Keep forward history available when no earlier completed selection remains.
     * @return {void}
     */
    #restoreCompletedSelection() {
        if (this.#selectionHistoryIndex >= 0) {
            this.#restoreSelection(this.#selectionHistoryIndex);
            return;
        }
        this.#selectionContext = null;
        this.#inspectionPosition = null;
        this.#selectionDisplay = null;
        this.onSelectionDisplayChange(null);
        this.clearResults();
        const message = "Feature inspection cancelled.";
        this.status.textContent = message;
        this.#publishSample("empty", [], message);
    }

    /**
     * Replace selected features with exact Lasso membership and original scalar attributes.
     * This acquisition is independent of map-click picking and WMS publication.
     * Cancelling restores the previous completed selection; a failed read publishes
     * an error with no partial attributes and leaves completed history available.
     * @param {VectorSelectionTarget} target Captured retained source and predicate.
     * @param {Object|null} polygon Closed WGS84 lasso, or null to select everything matching this layer filter.
     * @param {AbortSignal} signal Gesture owner's cancellation signal.
     * @return {Promise<void>} Completes after attributes and display are published.
     * @throws {Error} If selection or attribute reading fails.
     * @throws {DOMException} If cancelled, cleared or superseded.
     */
    async inspectSelection(target, polygon, signal) {
        signal.throwIfAborted();
        const generation = this.#cancelInspection();
        const abort = new AbortController();
        this.abortController = abort;
        this.#selectionContext = {kind: polygon ? "lasso" : "filter", key: target.key, label: target.label,
            signature: target.identity ?? JSON.stringify(target.selection), selection: structuredClone(target.selection)};
        this.#inspectionPosition = null;
        this.#selectionDisplay = null;
        this.clearResults();
        this.status.textContent = `Selecting features in ${target.label}…`;
        this.onInspectionChange(true);
        this.#publishSample("loading", [], this.status.textContent);
        /** Restore completed selection when the gesture owner cancels this acquisition. @return {void} */
        const cancel = () => {
            if (generation !== this.requestGeneration) return;
            this.#cancelInspection();
            this.#restoreCompletedSelection();
        };
        signal.addEventListener("abort", cancel, {once: true});
        let selected, currentTarget;
        try {
            selected = target.readFeatures ? await target.readFeatures(polygon, abort.signal) :
                await readSelectedFeatures(target.selection, polygon, abort.signal, this.fetchImplementation);
            abort.signal.throwIfAborted();
            this.#selectionContext.selection = selected.selection;
            currentTarget = this.getSelectionTargets().find(value => value.key === target.key);
            if (!currentTarget || (currentTarget.identity ?? JSON.stringify(currentTarget.selection)) !== this.#selectionContext.signature) {
                this.syncVisibleLayers();
                throw new DOMException("The selected source changed.", "AbortError");
            }
        } catch (error) {
            if (generation === this.requestGeneration && error.name !== "AbortError") {
                this.clearResults();
                this.#selectionDisplay = null;
                this.onSelectionDisplayChange(null);
                this.status.textContent = error.message;
                this.#finishSelection("empty", error.message, 1);
            }
            throw error;
        } finally {
            signal.removeEventListener("abort", cancel);
            if (generation === this.requestGeneration) this.abortController = null;
        }
        const rows = selected.features;
        this.#selectionContext.label = currentTarget.label;
        this.results = rows.map(row => ({
            feature: {...row, geometry: null},
            target: {sourceId: target.key, label: currentTarget.label},
            inspectionPosition: null,
        }));
        this.#selectionDisplay = polygon ? {key: target.key, polygon, geometry: selected.geometry, count: selected.matched, label: currentTarget.label} : null;
        this.#updateTimeSeriesAction(rows.length);
        this.status.textContent = polygon ? formatLassoSelectionStatus(this.#selectionDisplay) :
            currentTarget.label + " \u00b7 Layer filter \u00b7 " + rows.length.toLocaleString() + " matching features.";
        try {
            this.#finishSelection(rows.length ? "ready" : "empty", this.status.textContent);
        } finally {
            // Present the feature even if the comparison plot cannot draw the completed sample.
            if (rows.length) this.showResult(0);
        }
    }

    /** Update the selected feature's Style shortcut while keeping its values and plots accessible.
     * @param {boolean} enabled Whether visitors may edit appearance in this map.
     * @return {void}
     */
    setStyleEditingEnabled(enabled) {
        this.styleEditingEnabled = enabled;
        const available = enabled && !this.result.hidden;
        this.styleButton.hidden = !available;
        this.styleButton.disabled = !available;
        const selected = this.results[this.resultIndex];
        this.editFields.hidden = !available || !selected || !this.getFieldDisplay(selected.target.sourceId)?.fields.length;
        if (!enabled && this.fieldDisplay.selection) this.fieldDisplay.close();
    }

    /**
     * Inspect every currently visible vector target at one map click when picking is active.
     *
     * A foreground point can replace the highlight while a deliberate selection keeps its rows.
     * @param {Object} event Leaflet map-click event.
     * @param {Object} [options] Presentation of this point while another selection or task is in use.
     * @param {boolean} [options.keepSelection=false] Preserve selected rows on a foreground task.
     * @param {(sample:import("./inspection-observation.js").VectorInspectionSample)=>void} [options.onPointSample]
     * Receive progress and results for this point, including cancellation and subsequent source changes.
     * @return {Promise<boolean>} Whether visible vector targets were inspected.
     */
    async inspect(event, {keepSelection = false, onPointSample} = {}) {
        if (!this.#pickingEnabled) return false;
        this.#mapPoint?.controller?.abort();
        this.#mapPoint = null;
        this.#completedPoint = null;
        const visibleTargets = this.visibleTargets();
        if (visibleTargets.length === 0) {
            return false;
        }
        const position = Object.freeze({ lng: event.latlng.lng, lat: event.latlng.lat });
        const context = {kind: "click", signature: this.#targetSignature(visibleTargets)};
        const pointOnly = Boolean(onPointSample && (keepSelection || this.#selectionContext?.key));
        const selectionGeneration = this.requestGeneration;
        const point = onPointSample ? {signature: context.signature, position, results: [], controller: null, publish: (state, results, message, failedLayers = 0) => {
            point.results = results;
            if (pointOnly && state === "ready") {
                this.#completedPoint = {context, position, results};
                if (!keepSelection && selectionGeneration === this.requestGeneration && !this.highlightLayer) {
                    this.#drawFeatureHighlight(results[0].target, results[0].feature, true);
                }
            }
            onPointSample(Object.freeze({method: "click", sourceId: null, selection: null, position, state, message, failedLayers,
                observations: Object.freeze(results.map(vectorInspectionObservation))}));
        }} : null;
        this.#mapPoint = point;
        if (!pointOnly) {
            this.#cancelInspection();
            this.#inspectionPosition = position;
            this.#selectionContext = context;
            this.#selectionDisplay = null;
            this.onSelectionDisplayChange(null);
            this.clearResults();
        } else if (this.abortController && this.#selectionContext?.kind === "click") {
            this.#cancelInspection();
            this.#restoreCompletedSelection();
        }
        if (pointOnly && !keepSelection) this.clearHighlight();
        const targets = visibleTargets.filter((target) =>
            vectorBoundsContainPosition(target.bbox, position)
        );
        if (targets.length === 0) {
            const message = "No vector feature was found at that location.";
            point?.publish("empty", [], message);
            if (pointOnly) return true;
            this.status.textContent =
                "Click the map to inspect visible vector features.";
            if (!this.panel.hidden) this.onInspectionChange(false);
            this.#finishSelection("empty", message);
            return true;
        }
        const abortController = new AbortController();
        if (point) {
            point.controller = abortController;
            abortController.signal.addEventListener("abort", () => {
                if (this.#mapPoint !== point) return;
                this.#mapPoint = null;
                point.publish("interrupted", [], "Feature inspection stopped. Click the map to inspect again.");
            }, {once: true});
        }
        if (!pointOnly) this.abortController = abortController;
        const startedAt = this.now();
        const targetResults = targets.map(() => ({
            complete: false,
            results: [],
            failure: null,
        }));
        const initialMessage = `Inspecting ${targets.length} visible vector ` +
            `layer${targets.length === 1 ? "" : "s"}…`;
        point?.publish("loading", [], initialMessage);
        if (!pointOnly) {
            this.status.textContent = initialMessage;
            this.onInspectionChange(true);
            this.#publishSample("loading", [], initialMessage);
        }
        const containerPoint = event.containerPoint ??
            this.map.latLngToContainerPoint(event.latlng);
        const viewport = getFeatureInfoViewport(this.map, containerPoint);
        await Promise.all(targets.map(async (target, targetIndex) => {
            let results = [];
            let failure = null;
            try {
                const features = target.readPoint ? target.readPoint(position) : await fetchVectorFeatureInfo({
                    wmsUrl: this.wmsUrl,
                    publication: target.publication,
                    propertyNames: target.propertyNames,
                    includeBounds: true,
                    viewport,
                    signal: abortController.signal,
                }, this.fetchImplementation);
                results = features.map((feature) => ({
                    feature: target.readPoint ? feature : this.featureWithGeographicGeometry(feature),
                    target,
                    inspectionPosition: position,
                }));
            } catch (error) {
                failure = error;
            }
            if (abortController.signal.aborted) return;
            targetResults[targetIndex] = {
                complete: true,
                results,
                failure,
            };
            this.#presentProgress({targetResults, startedAt, point, pointOnly});
        }));
        if (abortController.signal.aborted) return false;
        if (point) point.controller = null;
        if (!pointOnly) this.abortController = null;
        return true;
    }

    /** Show the first hit in map order for Inspect point and preserve the viewed feature in the full inspector.
     * @param {Object} progress Current inspection progress.
     * @param {Object[]} progress.targetResults Ordered per-target result slots.
     * @param {number} progress.startedAt Monotonic inspection start time.
     * @param {MapPointInspection|null} progress.point Report the clicked point independently of the feature selection.
     * @param {boolean} progress.pointOnly Preserve the selected features in the foreground task.
     * @return {void}
     */
    #presentProgress({targetResults, startedAt, point, pointOnly}) {
        const results = targetResults.flatMap(target => target.results);
        const completed = targetResults.filter(target => target.complete).length;
        const pending = targetResults.length - completed;
        const failures = targetResults.filter(target => target.failure && target.failure.name !== "AbortError");
        const duration = formatInspectionDuration(this.now() - startedAt);
        const count = results.length;
        const features = `${count} feature${count === 1 ? "" : "s"}`;
        let state, message;
        if (pending) {
            state = "loading";
            message = (count ? features + " found; " : "") +
                `${completed} of ${targetResults.length} vector layers inspected in ${duration}; waiting for ${pending} more…`;
        } else if (count) {
            state = "ready";
            const failuresText = failures.length ? `; ${failures.length} of ${targetResults.length} vector layers could not be inspected` : "";
            message = `${features} found in ${duration}${failuresText}.`;
        } else {
            state = "empty";
            const failure = failures[0]?.failure;
            message = failure instanceof VectorFeatureInfoError ? failure.message :
                failure ? "Vector inspection failed. Click the map to retry." : "No vector feature was found at that location.";
        }
        point?.publish(state, results, message, failures.length);
        if (pointOnly) return;
        const previouslySelected = this.results[this.resultIndex];
        this.results = results;
        this.#refreshResultNames(this.visibleTargets());
        if (count) this.showResult(point ? 0 : Math.max(0, results.indexOf(previouslySelected)));
        this.#updateTimeSeriesAction(count);
        this.status.textContent = message;
        if (pending) {
            this.#publishSample(state, results, message, failures.length);
            return;
        }
        if (!count) {
            this.status.textContent = failures.length ? `${message} Inspection finished in ${duration}.` : "Click the map to inspect visible vector features.";
            if (!failures.length && !this.panel.hidden) this.onInspectionChange(false);
        }
        this.#finishSelection(state, message, failures.length);
    }

    /** Retire the last point's rows even if its reader already completed or another task owns the selected features.
     * @param {string} message Why the user should inspect the point again.
     * @return {void}
     */
    #invalidateMapPoint(message) {
        if (this.#showingPointPreview) this.clearHighlight();
        const point = this.#mapPoint;
        if (!point) return;
        this.#mapPoint = null;
        point.controller?.abort();
        point.publish("invalidated", [], message);
    }

    /**
     * Cancel the active feature request and supersede any responses still in flight.
     * @return {number} Generation used to accept results from the next inspection.
     */
    #cancelInspection() {
        this.#featureBounds.clear();
        this.requestGeneration += 1;
        this.abortController?.abort();
        this.abortController = null;
        return this.requestGeneration;
    }

    /**
     * Release saved selections when their inspection context ends.
     * @return {void}
     */
    #clearSelectionHistory() {
        this.#completedPoint = null;
        this.#selectionHistory = [];
        this.#selectionHistoryIndex = -1;
        this.#inspectionPosition = null;
    }

    /**
     * Identify features returned by a map click independent of WMS response order.
     * @param {InspectedVectorFeature[]} results Features from one completed map click.
     * @return {string|null} Source, publication and feature IDs, or null if a feature has no ID.
     */
    #identifyClickFeatures(results) {
        const ids = [];
        for (const { feature, target } of results) {
            const id = feature.id;
            if (typeof id !== "number" && !(typeof id === "string" && id.length)) return null;
            ids.push(JSON.stringify([target.sourceId, target.publication?.layerName ?? null, String(id)]));
        }
        return JSON.stringify(ids.sort());
    }

    /**
     * Save a completed result and publish it to the current plots and inspector.
     * A different selection drops forward entries. An unsuccessful read with no
     * features leaves the prior selections available.
     *
     * @param {"ready"|"empty"} state Completed result state.
     * @param {string} message Status for the completed inspection.
     * @param {number} [failedLayers=0] Layers whose reads failed.
     * @return {void}
     */
    #finishSelection(state, message, failedLayers = 0) {
        if (state === "ready" || failedLayers === 0) {
            const completed = {
                clickIdentity: this.#selectionContext.kind === "click" ? this.#identifyClickFeatures(this.results) : null,
                results: this.results, resultIndex: this.resultIndex,
                position: this.#inspectionPosition, state, message, failedLayers,
                context: this.#selectionContext, display: this.#selectionDisplay,
            };
            const previous = this.#selectionHistory[this.#selectionHistoryIndex];
            const replace = sameFeatureSelection(previous, completed);
            const selection = {...completed, id: replace ? previous.id : this.#nextSelectionId++};
            if (selection.context.kind === "click" && !selection.context.key) this.#completedPoint = selection;
            if (replace) {
                this.#selectionHistory[this.#selectionHistoryIndex] = selection;
            } else {
                this.#selectionHistory.splice(this.#selectionHistoryIndex + 1, this.#selectionHistory.length, selection);
                if (this.#selectionHistory.length > MAX_SELECTION_HISTORY_ENTRIES) this.#selectionHistory.shift();
                this.#selectionHistoryIndex = this.#selectionHistory.length - 1;
            }
        }
        this.onSelectionDisplayChange(this.#selectionDisplay);
        this.#publishSample(state, this.results, message, failedLayers);
    }

    /**
     * Return one layer's ordered hits only while they belong to the displayed point.
     * @param {string} sourceId Map layer chosen on the point page.
     * @param {InspectionPosition} position Coordinates shown with the choices.
     * @param {{position:InspectionPosition,results:InspectedVectorFeature[]}|null} [point] Pass the in-progress point only to preview fields.
     * @return {InspectedVectorFeature[]} Current matches, or none after a change.
     */
    #pointLayerResults(sourceId, position, point = this.#completedPoint) {
        if (!point || point.position.lng !== position.lng || point.position.lat !== position.lat) return [];
        return point.results.filter(row => row.target.sourceId === sourceId);
    }

    /**
     * Return formatted fields as soon as a point hit arrives, before analysis is available.
     * @param {string} sourceId Layer containing the feature.
     * @param {InspectionPosition} position Click displayed in the point panel.
     * @param {number} index Zero-based match within that layer.
     * @return {{name:string,value:string}[]} Source fields followed by the full feature ID, or no fields for an expired hit.
     */
    pointAttributes(sourceId, position, index) {
        const result = this.#pointLayerResults(sourceId, position, this.#mapPoint)[index];
        if (!result) return [];
        const fields = vectorFeatureAttributes(result.feature, result.target.primaryGeometry, this.getFieldDisplay(sourceId)?.formats);
        if (result.feature.id != null) fields.push(fields.shift());
        return fields;
    }

    /**
     * Highlight a feature from the last click without changing selected rows or plots.
     * @param {string} sourceId Layer containing the feature.
     * @param {InspectionPosition} position Coordinates displayed on the point page.
     * @param {number} index Zero-based feature within this layer's ordered matches.
     * @return {boolean} Whether the choice still belongs to the displayed point.
     */
    previewPointFeature(sourceId, position, index) {
        const result = this.#pointLayerResults(sourceId, position)[index];
        if (!result) return false;
        this.#drawFeatureHighlight(result.target, result.feature, true);
        return true;
    }

    /** Inspect one layer from the last completed point, starting with the chosen feature when provided.
     * @param {string} sourceId Retained map layer chosen from the point results.
     * @param {InspectionPosition} position Coordinates displayed on the point page.
     * @param {number} [index=0] Zero-based match to highlight within the layer's results.
     * @return {boolean} Whether this layer still has that result at the point.
     */
    selectPointLayer(sourceId, position, index = 0) {
        const results = this.#pointLayerResults(sourceId, position);
        if (!results[index]) return false;
        const point = this.#completedPoint;
        this.#cancelInspection();
        const label = results[0].target.label;
        this.#selectionContext = {...point.context, key: sourceId, label};
        this.#inspectionPosition = point.position;
        this.#selectionDisplay = null;
        this.results = results;
        this.resultIndex = index;
        const message = `${results.length} ${results.length === 1 ? "feature" : "features"} selected in ${label}.`;
        this.#updateTimeSeriesAction(results.length);
        this.#finishSelection("ready", message);
        this.showResult(index);
        return true;
    }

    /**
     * Locate a saved selection before or after the current history position.
     * An unfinished, failed or invalidated view lies after its preceding retained
     * entry, so Previous restores that entry and Next preserves forward navigation.
     *
     * @param {"previous"|"next"} direction History direction.
     * @return {number} Index of the destination, or -1 if unavailable.
     */
    #adjacentSelectionIndex(direction) {
        const index = this.#selectionHistoryIndex;
        const displayingSavedSelection = this.#selectionHistory[index]?.results === this.results;
        if (direction === "previous") return displayingSavedSelection ? index - 1 : index;
        return index + 1 < this.#selectionHistory.length ? index + 1 : -1;
    }

    /**
     * Publish the current and saved selections, including readable labels and available directions.
     * @return {void}
     */
    #publishSelectionNavigation() {
        const entries = this.#selectionHistory.map(({id, context, position, results}) => {
            const count = results.length.toLocaleString() + (results.length === 1 ? " feature" : " features");
            const method = {click: "Map click", lasso: "Lasso", filter: "Layer filter"}[context.kind];
            const place = context.kind === "click" && !context.key
                ? `${position.lat.toFixed(3)}°, ${position.lng.toFixed(3)}°` : context.label;
            return Object.freeze({id, label: [`Selection ${id}`, method, place, count].filter(Boolean).join(" · ")});
        }).reverse();
        const current = this.#selectionHistory[this.#selectionHistoryIndex];
        const navigation = Object.freeze({
            canPrevious: this.#adjacentSelectionIndex("previous") >= 0,
            canNext: this.#adjacentSelectionIndex("next") >= 0,
            entries: Object.freeze(entries),
            currentId: current?.results === this.results ? current.id : null,
        });
        this.previousSelection.hidden = this.previousSelection.disabled = !navigation.canPrevious;
        this.nextSelection.hidden = this.nextSelection.disabled = !navigation.canNext;
        this.onSelectionNavigationChange(navigation);
    }

    /**
     * Restore a named or adjacent selection with its original features and active highlight.
     * A choice discarded after a filter change or history replacement has no effect.
     *
     * @param {"previous"|"next"|number} destination History direction or a published saved ID.
     * @return {void}
     * @throws {TypeError} If the destination is neither a direction nor a numeric ID.
     */
    navigateSelection(destination) {
        if (typeof destination === "number") {
            const index = this.#selectionHistory.findIndex(selection => selection.id === destination);
            if (index < 0 || this.#selectionHistory[index].results === this.results) return;
            this.#cancelInspection();
            this.#restoreSelection(index, {cancelGesture:true});
            return;
        }
        const direction = destination;
        if (direction !== "previous" && direction !== "next") {
            throw new TypeError("Choose a saved selection ID, previous or next.");
        }
        const index = this.#adjacentSelectionIndex(direction);
        if (index < 0) return;

        const button = direction === "previous" ? this.previousSelection : this.nextSelection;
        const opposite = direction === "previous" ? this.nextSelection : this.previousSelection;
        const wasFocused = this.document.activeElement === button;
        this.#cancelInspection();
        this.#restoreSelection(index, {cancelGesture:true});
        if (wasFocused && button.disabled && !opposite.disabled) opposite.focus();
    }

    /** Present a completed selection and keep the history controls available across empty results.
     * @param {number} index Position of the completed selection in history.
     * @param {{cancelGesture:boolean}} [options] Cancel the map gesture when the user navigates history.
     * @return {void}
     */
    #restoreSelection(index, options) {
        const selection = this.#selectionHistory[index];
        this.#selectionHistoryIndex = index;
        this.#inspectionPosition = selection.position;
        this.#selectionContext = selection.context;
        this.#selectionDisplay = selection.display;
        this.results = selection.results;
        this.#refreshResultNames([...this.getSelectionTargets().map(target => ({sourceId: target.key, label: target.label})), ...this.visibleTargets()]);
        this.onSelectionDisplayChange(this.#selectionDisplay, options);
        if (selection.state === "ready") {
            this.showResult(selection.resultIndex);
            this.#updateTimeSeriesAction(this.results.length);
            this.onInspectionChange(true);
        } else {
            this.clearResults();
            this.results = selection.results;
        }
        const message = selection.display === null ? selection.message : formatLassoSelectionStatus(selection.display);
        this.status.textContent = message;
        this.#publishSample(selection.state, selection.results, message, selection.failedLayers,
            selection.state === "ready" ? {kind:"restore", featureIndex:selection.resultIndex} : undefined);
    }

    /**
     * Update saved source labels, selected attributes and optional lasso display labels after a layer rename.
     * @param {Array<{sourceId:string,label:string}>} targets Current source display names.
     * @return {boolean} Whether any result name changed.
     */
    #refreshResultNames(targets) {
        const names = new Map(targets.map(target => [target.sourceId, target.label]));
        for (const {context} of this.#selectionHistory) {
            if (names.has(context.key)) context.label = names.get(context.key);
        }
        let changed = false;
        for (const result of this.results) {
            const label = names.get(result.target.sourceId);
            if (label !== undefined && label !== result.target.label) {
                result.target = { ...result.target, label };
                changed = true;
            }
        }
        if (this.#selectionDisplay !== null && this.#selectionContext?.kind === "lasso") {
            const label = names.get(this.#selectionContext.key);
            if (label !== undefined && this.#selectionDisplay.label !== label) {
                this.#selectionDisplay.label = label;
                changed = true;
            }
        }
        return changed;
    }

    /**
     * Return a stable source and publication identity independent of drawing order and styling.
     *
     * @param {import("./feature-info.js").VectorFeatureInspectionTarget[]} targets Visible vector targets.
     * @return {string} Stable visible-publication signature.
     */
    #targetSignature(targets) {
        return JSON.stringify(targets.map(({ sourceId, publication, identity }) =>
            JSON.stringify([sourceId, identity ?? publication.layerName])
        ).sort());
    }

    /**
     * Publish the frozen inspection sample and available history directions through composition.
     *
     * @param {import("./inspection-observation.js").VectorInspectionSample["state"]} state Sample state.
     * @param {InspectedVectorFeature[]} results Inspector-owned feature results.
     * @param {string} message Browser-safe sample status.
     * @param {number} [failedLayers=0] Completed layers whose inspection failed.
     * @param {import("./inspection-observation.js").VectorInspectionUpdate} [update="inspection"] How the existing selection changed.
     * @return {void}
     */
    #publishSample(state, results, message, failedLayers = 0, update = "inspection") {
        this.clearButton.hidden = this.clearButton.disabled = state !== "loading" && results.length === 0 && this.#selectionHistory.length === 0;
        const observations = Object.freeze(
            results.map(vectorInspectionObservation)
        );
        this.lastSample = Object.freeze({ state, observations, message, failedLayers, position: this.#inspectionPosition,
            method: this.#selectionContext?.kind ?? null, sourceId: this.#selectionContext?.key ?? null,
            selection: this.#selectionContext?.selection ?? null });
        this.#publishSelectionNavigation();
        this.onSampleChange(this.lastSample, update);
    }

    /**
     * Keep selected-feature action eligibility and its explanation together.
     *
     * @param {number} featureCount Number of results at the inspected location.
     * @return {void}
     */
    #updateTimeSeriesAction(featureCount) {
        const available = featureCount >= 2;
        this.timeSeriesButton.disabled = !available;
        this.timeSeriesHelp.textContent = available
            ? TIME_SERIES_AVAILABLE_HELP
            : TIME_SERIES_UNAVAILABLE_HELP;
    }

    /**
     * Inspect an adjacent feature without moving the map. Keep keyboard focus on an available direction.
     *
     * @param {"previous"|"next"} direction Adjacent result to select.
     * @return {void}
     * @throws {TypeError} If the direction is neither previous nor next.
     */
    navigateResult(direction) {
        if (direction !== "previous" && direction !== "next") {
            throw new TypeError("Feature navigation direction must be previous or next.");
        }
        if (this.results.length === 0) return;
        const offset = direction === "previous" ? -1 : 1;
        const nextIndex = this.resultIndex + offset;
        if (nextIndex < 0 || nextIndex >= this.results.length) return;
        const button = direction === "previous" ? this.previous : this.next;
        const wasFocused = this.document.activeElement === button;
        this.showResult(nextIndex);
        if (wasFocused && button.disabled) (direction === "previous" ? this.next : this.previous).focus();
    }

    /** Inspect a selected map shape by native ID without moving the map or changing the selection.
     * @param {string} id Exact identifier of the clicked shape.
     * @return {void}
     */
    inspectLassoFeature(id) {
        if (!this.#detailsActive || !this.#selectionDisplay) return;
        const index = this.results.findIndex(result => result.feature.id === id);
        if (index >= 0 && index !== this.resultIndex) this.showResult(index);
    }

    /** Restore the inspected row after a point preview or dismissal and stop pending zooms on exit.
     * @param {boolean} active Whether Inspect one feature is the visible task.
     * @return {void}
     */
    setDetailsActive(active) {
        this.#detailsActive = active;
        if (!active) {
            this.#cancelFeatureZoom();
            this.#syncLassoHighlight(this.getSelectionTargets());
            return;
        }
        const selected = this.results[this.resultIndex];
        if (!selected) return;
        if (this.#showingPointPreview || !this.highlightLayer) this.#highlightCurrentFeature();
        else this.#syncLassoHighlight(this.getSelectionTargets());
        if (selected.inspectionPosition === null) this.zoomFeatureButton.disabled = false;
    }

    /** Report a zoom outcome or restore the selection message. Lasso has its own map indicator.
     * @param {string|null} message Progress or failure, or null to clear it.
     * @return {void}
     */
    #showZoomStatus(message) {
        this.status.textContent = message ?? this.lastSample.message;
        this.status.hidden = message === null && this.#selectionDisplay !== null;
    }

    /** Stop a pending bounds read when navigation supersedes the requested feature.
     * @return {void}
     */
    #cancelFeatureZoom() {
        if (!this.#zoomRequest) return;
        this.#zoomRequest.abort();
        this.#zoomRequest = null;
        this.map.off("movestart", this.onMapMove);
        this.zoomSelectionButton.disabled = false;
        this.zoomFeatureButton.disabled = false;
        this.#showZoomStatus(null);
    }

    /** Fit all the lasso matches using their captured predicate, independent of display simplification.
     * @return {Promise<void>} Completes after the fit, cancellation or an explanation of missing bounds.
     */
    async #zoomToSelection() {
        if (!this.#selectionDisplay || !this.results.length) return;
        this.#cancelFeatureZoom();
        const selection = this.#selectionContext.selection;
        const request = new AbortController();
        this.#zoomRequest = request;
        this.map.on("movestart", this.onMapMove);
        this.zoomSelectionButton.disabled = true;
        this.#showZoomStatus("Locating selected features…");
        try {
            let bounds;
            if (selection.kind === "localVector") {
                const boxes = this.results.map(result => result.feature.bbox);
                bounds = boxes.reduce(([w, s, e, n], [west, south, east, north]) =>
                    [Math.min(w, west), Math.min(s, south), Math.max(e, east), Math.max(n, north)]);
            } else {
                const extent = await getVectorFilterExtent(selection, selection.filter, request.signal, this.fetchImplementation);
                bounds = extent.bbox;
            }
            if (request.signal.aborted) return;
            this.#cancelFeatureZoom();
            if (!bounds || !this.onFeatureZoomRequested(focusForFeatureBounds(bounds))) {
                this.#showZoomStatus("Selection bounds are unavailable. The map has not moved.");
            }
        } catch {
            if (request.signal.aborted) return;
            this.#cancelFeatureZoom();
            this.#showZoomStatus("Could not locate the selected features. Try zooming again.");
        }
    }

    /** Fit the inspected feature's original bounds, never a simplified lasso marker or a click location.
     * @return {Promise<void>} Completes after zoom, cancellation or feedback about an unavailable location.
     */
    async #zoomToFeature() {
        const selected = this.results[this.resultIndex];
        if (!selected || this.zoomFeatureButton.disabled) return;
        this.#cancelFeatureZoom();
        let focus = vectorFeatureFocus(selected);
        if (focus === null) {
            const request = new AbortController();
            this.#zoomRequest = request;
            this.map.on("movestart", this.onMapMove);
            this.zoomFeatureButton.disabled = true;
            this.#showZoomStatus("Locating feature…");
            try {
                focus = await this.readSelectedFeatureFocus(this.resultIndex, request.signal);
            } catch {
                if (request.signal.aborted) return;
                this.#cancelFeatureZoom();
                this.#showZoomStatus("Could not locate this feature. Try zooming again.");
                return;
            }
            if (request.signal.aborted) return;
            this.#cancelFeatureZoom();
        }
        if (!focus || !this.onFeatureZoomRequested(focus)) {
            this.zoomFeatureButton.disabled = true;
            this.#showZoomStatus("Feature location is unavailable. The map has not moved.");
        }
    }

    /** Read the original bounds of one feature selected by lasso or layer filter, when requested for zoom.
     * The retained native ID narrows the exact captured predicate. A layer change,
     * history restore or cancelled comparison makes the completed bounds obsolete.
     * @param {number} index Original inspection row in the current selection.
     * @param {AbortSignal} signal Cancellation when the requested feature or view changes.
     * @return {Promise<import("./inspection-observation.js").VectorInspectionObservation["focus"]>} Map target, or null for an obsolete request or feature without bounds.
     * @throws {Error} If the authorized original-source read fails.
     * @throws {DOMException} If the in-flight request is aborted.
     */
    async readSelectedFeatureFocus(index, signal) {
        const context = this.#selectionContext;
        const result = this.results[index];
        if (!result || !context || context.kind === "click" || signal.aborted) return null;
        if (context.selection.kind === "localVector" && result.feature.bbox) return focusForFeatureBounds(result.feature.bbox);
        if (this.#featureBounds.has(index)) return this.#featureBounds.get(index);
        const generation = this.requestGeneration;
        const selection = context.selection;
        const {bbox} = await getVectorFilterExtent(selection, {...selection.filter, featureIds: [result.feature.id]},
            signal, this.fetchImplementation);
        if (signal.aborted || generation !== this.requestGeneration || result !== this.results[index] || bbox === null) return null;
        const focus = focusForFeatureBounds(bbox);
        this.#featureBounds.set(index, focus);
        return focus;
    }

    /**
     * Show the original row in the inspector and plots, and highlight it without moving the map.
     * @param {number} index Zero-based row in the current selection.
     * @param {import("./inspection-observation.js").VectorInspectionChange} [change="inspection"]
     * A layer rename updates the displayed name and preserves the map highlight and plot selection.
     * @return {void}
     */
    showResult(index, change = "inspection") {
        if (!this.results[index]) return;
        this.resultIndex = index;
        const selection = this.#selectionHistory[this.#selectionHistoryIndex];
        if (selection?.results === this.results) selection.resultIndex = this.resultIndex;
        const {target} = this.results[index];
        const observation = vectorInspectionObservation(this.results[index]);
        const navigation = Object.freeze({
            position: this.resultIndex + 1,
            total: this.results.length,
            canPrevious: this.resultIndex > 0,
            canNext: this.resultIndex < this.results.length - 1,
        });
        this.layerName.textContent = target.label;
        this.result.setAttribute("data-geometry", target.geometryKind ?? "");
        this.styleButton.setAttribute("aria-label", `Style ${target.label}`);
        if (change === "labels") {
            this.onCurrentObservationChange(observation, navigation, change);
            return;
        }
        this.result.hidden = false;
        const fields = observation.properties;
        const title = fields.name ?? fields.NAME ?? fields.Name;
        if (typeof title === "string" && title.trim()) this.heading.textContent = title.trim();
        else if (observation.featureId === null) this.heading.textContent = "Feature inspector";
        else this.heading.textContent = this.#selectionDisplay
            ? `Feature ${observation.featureId}` : `Feature inspector (FID ${observation.featureId})`;
        this.heading.title = this.heading.textContent;
        if (this.filterButton) this.filterButton.hidden = false;
        this.setStyleEditingEnabled(this.styleEditingEnabled);
        this.#cancelFeatureZoom();
        this.zoomFeatureButton.disabled = observation.focus === null && !this.#detailsActive;
        if (this.lastSample) this.#showZoomStatus(null);
        this.position.textContent = `${navigation.position} of ${navigation.total}`;
        this.previous.disabled = !navigation.canPrevious;
        this.next.disabled = !navigation.canNext;
        this.featureProfileButton.disabled = !Object.values(observation.properties).some(isNumericFeatureValue);
        this.#showAttributes(this.results[this.resultIndex]);
        this.#highlightCurrentFeature();
        this.onCurrentObservationChange(observation, navigation, change);
    }

    /** Match the inspected row to its authorized lasso shape, independently of display order.
     * An unsafe numeric ID cannot distinguish adjacent 64-bit records.
     * @return {void}
     */
    #highlightCurrentFeature() {
        const {target, feature} = this.results[this.resultIndex];
        const shape = this.#selectionDisplay?.geometry?.features?.find(candidate =>
            (typeof candidate.id === "string" || Number.isSafeInteger(candidate.id)) &&
            String(candidate.id) === feature.id);
        this.#drawFeatureHighlight(target, shape ?? feature);
    }

    /** Show the current point or focused selection using the existing feature overlay.
     * @param {InspectedVectorFeature["target"]} target Source and optional WMS publication.
     * @param {InspectedVectorFeature["feature"]} feature Identified result or lasso display geometry.
     * @param {boolean} [preview=false] Keep a point preview independent of any retained Lasso.
     * @return {void}
     */
    #drawFeatureHighlight(target, feature, preview = false) {
        this.clearHighlight();
        this.#showingPointPreview = preview;
        if (target.publication && typeof feature.id === "string" && feature.id.length > 0) {
            const highlightLayer = this.leaflet.tileLayer.wms(this.wmsUrl, {
                layers: target.publication.layerName,
                styles: `vector-highlight-${target.geometryKind}`,
                format: "image/png",
                transparent: true,
                version: "1.1.1",
                featureid: feature.id,
                maxZoom: 22,
            });
            this.highlightLayer = highlightLayer.addTo(this.map);
            return;
        }
        const lasso = this.#selectionDisplay !== null && !preview;
        if (feature.geometry !== null) {
            const style = lasso ? LASSO_FOCUS_STYLE : HIGHLIGHT_STYLE;
            const type = feature.geometry.type;
            this.#markerKind = type.endsWith("Point") ? "point" : type.endsWith("Polygon") ? "polygon" : "line";
            this.highlightLayer = this.leaflet.geoJSON(feature, {
                ...style,
                pointToLayer: (_point, position) => {
                    if (!lasso) return this.leaflet.circleMarker(position, style);
                    const marker = {interactive: false, className: "inspected-lasso-point", fillOpacity: 1, color: "#172434"};
                    return this.leaflet.featureGroup([
                        this.leaflet.circleMarker(position, {...marker, color: "#fff", radius: 11, weight: 3}),
                        this.leaflet.circleMarker(position, {...marker, radius: 10, weight: 2, fillColor: style.color}),
                        this.leaflet.circleMarker(position, {...marker, radius: 3, stroke: false}),
                    ]);
                },
            });
        }
        if (lasso) this.#syncLassoHighlight(this.getSelectionTargets());
        else this.highlightLayer?.addTo(this.map);
    }

    /** Keep the selected shape visible while the published map renders, or if that request fails.
     * @param {VectorSelectionTarget[]} targets Current selectable views, including hidden ones.
     * @return {void}
     */
    #syncLassoHighlight(targets) {
        const display = this.#selectionDisplay;
        if (this.#showingPointPreview || !display || !this.results.length) return;
        this.mapControls.hidden = !this.#detailsActive;
        const view = targets.find(target => target.key === display.key);
        const visible = !!view?.visible;
        const publication = visible && this.#detailsActive ? view.publication : null;
        if (this.#focusTiles?.name !== publication?.layerName) {
            this.#clearFocusTiles();
            if (publication) this.#requestFocusTiles(publication.layerName, view.geometryKind);
        }
        const rendered = this.#focusTiles?.state === "ready";
        if (this.highlightLayer) {
            setMapOverlayVisible(this.map, this.highlightLayer, visible && !rendered);
            if (visible && !rendered) this.highlightLayer.bringToFront();
        }
        const highlighted = visible && (rendered || !!this.highlightLayer);
        this.#showMapLabel(highlighted && this.#detailsActive);
        this.highlightStatus.hidden = false;
        this.highlightStatus.setAttribute("data-highlighted", String(highlighted));
        this.highlightStatus.setAttribute("data-marker", rendered ? view.geometryKind : this.#markerKind);
        this.result.setAttribute("data-geometry", view?.geometryKind ?? this.#markerKind);
        if (!visible) this.highlightStatus.textContent = "Show this layer in Map layers to see the highlight.";
        else if (!highlighted) this.highlightStatus.textContent = this.#focusTiles?.state === "loading"
            ? "Locating feature…" : "No map highlight is available for this feature.";
        else this.highlightStatus.textContent = !rendered && display.geometry?.simplified
            ? "Highlighted with a simplified shape or point" : "Highlighted on map";
    }

    /** Draw the native feature ID through the current publication and ignore superseded tile events.
     * @param {string} name Published WMS layer, including the retained view's filter.
     * @param {"point"|"line"|"polygon"} kind Original type, even if the selection displayed a marker.
     * @return {void}
     */
    #requestFocusTiles(name, kind) {
        const layer = this.leaflet.tileLayer.wms(this.wmsUrl, {
            layers: name, styles: `vector-focus-${kind}`, featureid: this.results[this.resultIndex].feature.id,
            format: "image/png", transparent: true, version: "1.1.1", maxZoom: 22, noWrap: true,
            bounds: SINGLE_WORLD_BOUNDS, pane: "inspection", opacity: 0,
        });
        this.#focusTiles = {name, layer, state: "loading"};
        /** Keep a shape at the new scale while Leaflet replaces tiles after a pan or zoom. @return {void} */
        const showLocalShape = () => {
            if (this.#focusTiles?.layer !== layer || this.#focusTiles.state !== "ready" || !this.highlightLayer) return;
            this.#focusTiles.state = "loading";
            layer.setOpacity(0);
            this.#syncLassoHighlight(this.getSelectionTargets());
        };
        /** Only replace the local shape after a complete set of tiles loaded successfully. @return {void} */
        const showTiles = () => {
            if (this.#focusTiles?.layer !== layer || this.#focusTiles.state !== "loading") return;
            this.#focusTiles.state = "ready";
            layer.setOpacity(1);
            this.#syncLassoHighlight(this.getSelectionTargets());
        };
        /** Retain the local highlight for this feature if any map tile fails. @return {void} */
        const restoreShape = () => {
            if (this.#focusTiles?.layer !== layer || this.#focusTiles.state === "failed") return;
            this.#focusTiles.state = "failed";
            layer.setOpacity(0);
            this.#syncLassoHighlight(this.getSelectionTargets());
            queueMicrotask(() => setMapOverlayVisible(this.map, layer, false));
        };
        layer.on("loading", showLocalShape).on("tileerror", restoreShape).on("load", showTiles).addTo(this.map);
    }

    /** Detach the previous publication before navigating, hiding the layer or leaving details. @return {void} */
    #clearFocusTiles() {
        const previous = this.#focusTiles;
        this.#focusTiles = null;
        if (previous) setMapOverlayVisible(this.map, previous.layer, false);
    }

    /** Label the inspected shape at its permitted display position using plain text.
     * @param {boolean} visible Whether the active details page has a visible highlight.
     * @return {void}
     */
    #showMapLabel(visible) {
        if (!visible) {
            this.#mapLabel?.remove();
            this.#mapLabel = null;
            return;
        }
        if (this.#mapLabel || !this.highlightLayer) return;
        const bounds = this.highlightLayer.getBounds();
        if (!bounds.isValid()) return;
        // The center of the top edge can be far from a winding road or multipart shoreline.
        const anchor = this.#markerKind === "point" ? bounds.getCenter()
            : this.highlightLayer.getLayers()[0].getLatLngs().flat(2).find(vertex => vertex.lat === bounds.getNorth());
        const text = this.document.createElement("span");
        text.textContent = this.heading.textContent;
        this.#mapLabel = this.leaflet.tooltip({
            permanent: true, direction: "top", offset: [0, this.#markerKind === "point" ? -16 : -10],
            className: "inspected-map-label", opacity: 1,
        }).setLatLng(anchor).setContent(text).addTo(this.map);
    }

    /**
     * Open the units and names editor for a retained vector view, including hidden layers.
     * @param {string} key Map layer view whose field settings will be edited.
     * @param {Object<string,unknown>|null} [properties=null] Selected feature attributes for a value preview.
     * @return {void}
     */
    openFieldEditor(key, properties = null) {
        if (!this.styleEditingEnabled) return;
        const display = this.getFieldDisplay(key);
        if (display?.fields.length) this.fieldDisplay.open({...display, sourceId: key, properties});
    }

    /**
     * Present the selected feature's attributes using the current view's display settings.
     * @param {InspectedVectorFeature} selected Inspected feature and its original source or published layer.
     * @return {void}
     */
    #showAttributes({feature, target}) {
        const display = this.getFieldDisplay(target.sourceId);
        const editing = this.fieldDisplay.selection;
        if (editing?.properties && (editing.sourceId !== target.sourceId || editing.properties !== feature.properties)) {
            this.fieldDisplay.close();
        }
        this.editFields.hidden = !this.styleEditingEnabled || !display?.fields.length;
        this.attributes.replaceChildren();
        this.attributes.setAttribute("data-has-id", String(feature.id != null));
        const entries = vectorFeatureAttributes(
            feature, target.primaryGeometry, display?.formats, this.#selectionContext.kind
        );
        if (entries.length === 0) {
            const term = this.document.createElement("dt");
            term.textContent = "Attributes";
            const description = this.document.createElement("dd");
            description.textContent = "No user-facing attributes were returned.";
            this.attributes.append(term, description);
        } else {
            for (const entry of entries) {
                const term = this.document.createElement("dt");
                term.textContent = entry.name;
                const description = this.document.createElement("dd");
                description.textContent = entry.value;
                if (this.#selectionDisplay && /^name$/i.test(entry.name) && entry.value === this.heading.textContent) {
                    term.hidden = description.hidden = true;
                }
                this.attributes.append(term, description);
            }
        }
    }

    /**
     * Clear selected results and their map highlight, restoring the plain heading.
     *
     * @return {void}
     */
    clearResults() {
        this.#cancelFeatureZoom();
        this.results = [];
        this.resultIndex = 0;
        this.result.hidden = true;
        this.layerName.textContent = "";
        this.status.hidden = false;
        this.heading.textContent = "Feature inspector";
        this.heading.title = this.heading.textContent;
        this.#updateTimeSeriesAction(0);
        this.featureProfileButton.disabled = true;
        if (this.filterButton) this.filterButton.hidden = true;
        this.styleButton.hidden = true;
        this.styleButton.disabled = true;
        this.zoomFeatureButton.disabled = true;
        this.styleButton.setAttribute(
            "aria-label", "Style selected vector layer"
        );
        this.onCurrentObservationChange(null, null, "inspection");
        this.editFields.hidden = true;
        if (this.fieldDisplay.selection?.properties) this.fieldDisplay.close();
        this.attributes.replaceChildren();
        this.clearHighlight();
    }

    /**
     * Remove the selected feature overlay if one exists.
     *
     * @return {void}
     */
    clearHighlight() {
        this.highlightStatus.hidden = true;
        this.mapControls.hidden = true;
        this.#showMapLabel(false);
        this.#clearFocusTiles();
        this.#showingPointPreview = false;
        if (this.highlightLayer !== null) {
            this.map.removeLayer(this.highlightLayer);
            this.highlightLayer = null;
        }
    }

    /**
     * Permanently release listeners and transient state.
     *
     * @return {void}
     */
    destroy() {
        this.clearSelection();
        this.close();
        this.editFields.removeEventListener("click", this.onEditFields);
        this.fieldDisplay.destroy();
        this.closeButton.removeEventListener("click", this.onClose);
        this.clearButton.removeEventListener("click", this.onClear);
        this.featureProfileButton.removeEventListener(
            "click",
            this.onOpenFeatureProfile
        );
        this.timeSeriesButton.removeEventListener("click", this.onOpenTimeSeries);
        this.styleButton.removeEventListener("click", this.onOpenStyle);
        this.filterButton?.removeEventListener("click", this.onOpenFilter);
        this.zoomFeatureButton.removeEventListener("click", this.onZoomFeature);
        this.zoomSelectionButton.removeEventListener("click", this.onZoomSelection);
        this.zoomInButton.removeEventListener("click", this.onZoomIn);
        this.zoomOutButton.removeEventListener("click", this.onZoomOut);
        this.zoomLayerButton.removeEventListener("click", this.onZoomLayer);
        this.previous.removeEventListener("click", this.onPrevious);
        this.next.removeEventListener("click", this.onNext);
        this.previousSelection.removeEventListener("click", this.onPreviousSelection);
        this.nextSelection.removeEventListener("click", this.onNextSelection);
        this.document.removeEventListener("keydown", this.onKeydown);
    }
}

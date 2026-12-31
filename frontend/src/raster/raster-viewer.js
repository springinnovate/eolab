/**
 * Coordinate ordinary raster styling, analysis presentation and map interactions.
 *
 * This module connects publication, Leaflet layers, raster controls,
 * statistics, selected-area sampling, styling, and exact point values. It owns
 * their shared lifecycle and stale-work rules while delegating domain logic,
 * HTTP access, DOM presentation, and Leaflet construction to focused modules.
 */
import { samplingBoxBounds } from "../sampling-box.js";
import { rasterSourceKey, rasterSourceReference } from "../raster-source.js";
import { publishRasterSource } from "./api.js";
import { ObservationAxis } from "./observation-axis.js";
import { loadTemporalTimes } from "./temporal-api.js";
import { observationDate, observationDisplayPeriod, observationPeriod, observationVariableLabel } from "../observation-period.js";
import { getTemporalNameParts } from "./temporal-layer-name.js";
import { TemporalControlsView } from "./temporal-controls-view.js";
import {
    loadRasterStatistics,
    loadRasterPairedStatistics,
    RasterAnalysisRequestError,
    isRasterStatisticsCapacityError,
    sampleRasterPixel,
} from "./analysis-api.js";
import {
    BivariateRasterMode,
    getBivariateAxisStyles,
} from "./bivariate.js";
import {
    DEFAULT_RASTER_SAMPLE_WINDOW_SIZE_KM,
    MAXIMUM_RASTER_SAMPLE_WINDOW_SIZE_KM,
    isCanonicalWgs84Position,
} from "./geometry.js";
import {
    createRasterSampleWindowLayer,
    createRasterWmsLayer,
    ensureRasterSampleWindowPane,
    setRasterLayerAdditiveBlend,
    setRasterWmsStyle,
} from "./leaflet.js";
import { MapLayerController } from "../map-layers/controller.js";
import { MapLayerStackView } from "../map-layers/layer-stack-view.js";
import { RasterCursorSamplesController } from "./cursor-samples.js";
import { MAXIMUM_POINT_SAMPLE_PARTICIPANTS, RasterPointSamplesController } from "./point-samples.js";
import {
    getRasterBandDisplayUnit,
    getRasterDisplayName,
    getRasterDisplayStem,
} from "./value-format.js";
import { polygonSamplingArea } from "../selected-area.js";
import { RasterSampleWindowController } from "./sample-window-controller.js";
import {
    DEFAULT_RASTER_PERCENTILES,
    normalizeRasterSamplingArea,
    rasterStatisticsMatchesSelection,
    WHOLE_RASTER_SAMPLING_AREA,
} from "./statistics.js";
import { rasterStatisticsMatchCategories } from "./categorical-statistics.js";
import { RasterStatisticsController } from "./statistics-controller.js";
import { requestRasterStatistics } from "./statistics-request.js";
import { formatHistogramMagnitude } from "./histogram-axes.js";
import { histogramValueRange } from "./histogram-bins.js";
import {
    estimateRasterPairedHistogramPercentile,
    normalizeRasterPairedSamplingArea,
    WHOLE_RASTER_OVERLAP_SAMPLING_AREA,
} from "./paired-statistics.js";
import { initialRasterColors } from "./initial-palette.js";
import {
    applyRasterColorPalette,
    DEFAULT_RASTER_PALETTE_NAME,
    DEFAULT_RASTER_STYLE,
    deriveInitialRasterStyleFromStatistics,
    deriveRasterStyleFromStatistics,
    RASTER_COLOR_PALETTES,
    buildRasterLegend,
} from "./style.js";
import {
    buildRasterStyleEnvironment,
    buildCategoricalRasterStyleParameter,
    continuousRasterDescriptor,
    rasterWmsParameters,
} from "./wms.js";
import { normalizeRasterAppearanceState } from "./appearance-state.js";
import {
    buildCategoricalRasterLegend,
    rasterFillLegendSymbol,
    presentRasterPixelSnapshot,
    presentCategoricalRasterDistribution,
} from "./categorical-presentation.js";
import { RasterControlsView } from "./controls-view.js";

/**
 * Statistics and sampling state owned by a single raster, with or without WMS.
 *
 * @typedef {Object} RasterAnalysisState
 * @property {Object|null} rasterStatistics Last presented statistics, possibly stale.
 * @property {string|null} rasterStatisticsLayerLabel Polygon layer and filter scope of that result, retained while a replacement loads.
 * @property {boolean} rasterStatisticsIsApplicable Whether percentiles may be applied.
 * @property {Object|null} wholeRasterStatistics Last successful whole-raster result.
 * @property {"idle"|"loading"|"ready"|"error"} wholeRasterStatisticsState Request status.
 * @property {Error|null} wholeRasterStatisticsError Current whole-raster failure.
 * @property {Readonly<Object>|null} selectedRasterBounds Read-window envelope; a box retains its separate center and size.
 * @property {Readonly<Object>|null} selectedPolygonSampling Polygon area reference and display label.
 * @property {Readonly<{longitude:number,latitude:number}>|null} selectedRasterCenter Original click.
 * @property {number|null} selectedRasterWindowSizeKm Selected map-window side length.
 * @property {Object|null} selectedRasterStatistics Last successful selected-area result.
 * @property {"idle"|"loading"|"ready"|"error"} selectedRasterStatisticsState Request status.
 * @property {Error|null} selectedRasterStatisticsError Current selected-area failure.
 * @property {string|null} statisticsCategoryIdentity Category codes used by the latest request.
 * @property {HistogramFilterState|null} histogramFilter Filtered presentation, kept separate from the original sample.
 */

/**
 * @typedef {Object} HistogramFilterState
 * @property {import("./percentile-controls-view.js").HistogramFilterChoice} choice View-local controls.
 * @property {Object} sample Original valid sample for this distribution.
 * @property {Object|null} statistics Filtered statistics once available.
 * @property {number|null} included Matching count, or null until known.
 * @property {string} message Explanation of pending, empty or unavailable results.
 * @property {AbortController} request Cancels both the delay and the statistics request.
 */

const RASTER_STYLE_DEBOUNCE_MILLISECONDS = 200;
const MAXIMUM_VISIBLE_RASTER_HISTOGRAMS = 16;
const CATEGORICAL_HISTOGRAM_MESSAGE = "Categorical areas need a matching native raster sample.";
export const RASTER_SAMPLE_WINDOW_RESIZE_DEBOUNCE_MILLISECONDS = 350;
/**
 * Check one copied style against the portable raster appearance contract.
 *
 * @param {Object} savedState Candidate portable style envelope.
 * @return {string|null} Null when compatible or a user-facing reason.
 */
function checkPortableRasterStyleCompatibility(savedState) {
    if (savedState?.kind !== "raster") {
        return "Only copied raster styles can be pasted onto raster layers.";
    }
    try {
        normalizeRasterAppearanceState(savedState);
        return null;
    } catch (error) {
        return error instanceof Error
            ? `Copied raster style is invalid: ${error.message}`
            : "Copied raster style is invalid.";
    }
}

/**
 * Return whether repeating a failed statistics request may change its result.
 *
 * Unclassified client/conflict responses describe invalid or unsupported
 * intent. Classified capacity conflicts may recover after waiting. Unknown
 * transport failures, timeouts, rate limits, and server failures remain
 * retryable without coupling the viewer to backend error-message text.
 *
 * @param {Error} error Statistics request failure.
 * @return {boolean} Whether the controls should offer the Retry action.
 */
function canRetryRasterStatistics(error) {
    if (!(error instanceof RasterAnalysisRequestError)) {
        return true;
    }
    return (
        isRasterStatisticsCapacityError(error) || error.status === 408 ||
        error.status === 429 ||
        error.status >= 500
    );
}

/**
 * @typedef {Object} TemporalMapTimeline
 * @property {string} collectionId Catalog identity of the cube collection.
 * @property {string} itemId Catalog identity of the whole temporal dataset.
 * @property {ObservationAxis|null} axis Admitted whole-variable timeline, cleared during refresh.
 * @property {number} navigationRevision Changes on a manual row selection or availability reload.
 * @property {string} name Dataset title or custom layer name.
 * @property {string} variableLabel Human-readable name of the selected variable.
 * @property {string} variable Catalog variable identifier.
 * @property {string} [period] Observation label convention, including interval ends without a declared precision.
 * @property {string} [intervalStart] Inclusive start of the selected raster, retained while browsing another month.
 * @property {Object<string,string>} [intervalStarts] Inclusive starts of explicit ranges by selection key.
 * @property {string} time Selected UTC observation, including an unavailable saved selection.
 * @property {{id:string,label:string}|null} range Range statistic selected for display in this cube row.
 * @property {string} month Requested or selected UTC month, or an empty string while looking up the oldest available month.
 * @property {string[]} months Ordered populated months from the Catalog.
 * @property {string[]} times Actual UTC observations in the browsed month.
 * @property {boolean} loading Whether the date list or publication is pending.
 * @property {string|null} error Selection or publication failure.
 * @property {string|null} layerName Authorized publication for the selected time, once available.
 */

/**
 * @typedef {Object} RasterViewer
 * @property {(enabled:boolean)=>void} setStyleEditingEnabled Set whether style actions may change the map or its charts.
 * @property {(enabled:boolean)=>void} setPixelPickingEnabled Enable or hide transient pixel values.
 * @property {(choices:{rasterValues:boolean,histogramBox:boolean})=>void} setMapInspectionAvailability
 * Apply this viewer's permission to pick values or create and resize map boxes.
 * @property {(enabled:boolean,options?:{explicit?:boolean})=>void} setSamplingBoxPointerEnabled Enable or clear box previews and first-sample guidance.
 * @property {(visible:boolean)=>void} setSamplingBoxVisible Show the sampling overlay only while the foreground task uses it.
 * @property {()=>boolean} useHistogramBox Restore the box sampled before selected polygons, or prepare to place the first box.
 * @property {() => void} clear Remove all retained raster interactions.
 * @property {() => void} reset Clear the raster and restore default styling.
 * @property {(item: Object) => Promise<Object|null>} show Publish and retain
 * one selected raster Item.
 * @property {(raster:import('../raster-source.js').RasterDescriptor,lifecycle:Object,presentation?:Object)=>Promise<Object|null>}
 * showSource Retain an authorized original raster through the same controls.
 * @property {() => void} syncVisibleLayers Opt into histogram selection from
 * the top visible rasters and synchronize analysis without choosing a style target.
 * @property {(position:{lng:number,lat:number}, options?:{onSelected?:(area:Object|null)=>void,histogram?:boolean,inspectPoint?:boolean}) => boolean} exploreAt Select
 * one validated, in-bounds map window and request its histogram when analysis
 * is active.
 * @property {(enabled:boolean) => void} setFirstSampleHintEnabled Allow the first-sample hint and preview while browsing the map.
 * @property {(key:string) => boolean} openStyle Select a retained raster for
 * editing; return false when the key has no raster session.
 * @property {() => void} closeStyle Flush a pending edit and release its target.
 * @property {() => void} refreshStyle Refresh the editing target's availability
 * and percentile controls, discarding pending work if the target disappeared.
 * @property {(item:Object) => void} activateAnalysis Start independent raster
 * analysis controls without requiring a renderer.
 * @property {(item:Object|null) => void} deactivateAnalysis Remove a matching
 * analysis-only session and restore retained map-layer controls.
 * @property {(item: Object) => boolean} contains Return whether an Item is
 * retained in the layer stack.
 * @property {(item: Object) => void} remove Remove one Item from the stack.
 * @property {(key?:string|null,mode?:string)=>Readonly<Object>|null} getSelectedArea
 * Read an immutable explicit selection, independently of statistics readiness.
 * @property {(position?:{lng:number,lat:number},sideLengthKm?:number)=>Readonly<Object>|null} selectSamplingBox Capture a geodesic box at the supplied position or map center,
 * returning null when its pole/date-line boundary is unsupported.
 * @property {(area:Object|null)=>void} setSamplingActivity Mark the matching committed box or rectangle
 * while a calculation uses it, without changing the selected geometry.
 * @property {(item:Object,selection?:{variable:string,time?:string}|null,presentation?:Object)=>Promise<Object|null>} showTemporal Open a temporal variable or exact observation in an independent layer.
 * @property {(key:string,time:string)=>Promise<void>} selectTemporalTime Show an admitted observation in the named view.
 * @property {(key:string,raster:Object,label:string,signal:AbortSignal)=>void} showTemporalRange Select an authorized statistic in its cube layer and start publishing it.
 * @property {(key:string)=>void} restoreTemporalObservation Release the range display and restore the cube's selected observation.
 * @property {(key:string,month:string,edge:"first"|"last"|"firstOfLastDay")=>Promise<void>} selectTemporalMonth Browse to an observation at either end of a populated month.
 * @property {(key:string,time:string,signal:AbortSignal)=>Promise<{descriptor:Object,show:()=>void}|null>} prepareTemporalFrame Prepare an admitted timestamp anywhere in the series without changing the selected source.
 * @property {()=>Promise<void>} refreshTemporalLayers Reload retained temporal availability after server refresh.
 * @property {(item:Object)=>string|null} temporalLayerKey Topmost retained view of this Catalog dataset.
 * @property {(item:Object)=>{key:string,label:string,count:number}|null} temporalRemovalTarget Topmost matching temporal view and matching count.
 * @property {(item:Object)=>boolean} containsTemporal Whether a temporal view is retained.
 * @property {(item:Object,allowUndo?:boolean)=>void} removeTemporal Remove the topmost view of a dataset.
 * @property {(record:Object)=>Object|null} exportTemporal Copy one temporal selection and appearance for a saved map.
 * @property {(layer:Object,item:Object,isCurrent:()=>boolean)=>Promise<string|null>} restoreTemporal Reopen a saved temporal variable or exact observation.
 * @property {() => void} destroy Permanently detach viewer listeners; the
 * viewer must not be reused afterward.
 * @property {boolean} isDisplayed Whether any raster layer is visible.
 */

/**
 * @typedef {Object} RasterViewerConfiguration
 * @property {string} wmsUrl Browser-facing GeoServer WMS endpoint.
 * @property {Object} leafletMap Initialized Leaflet-compatible map.
 * @property {() => {lat:number,lng:number}} [getMapCenter] Map focus for center-based sampling.
 * @property {Object} leaflet Leaflet namespace with WMS and polygon factories.
 * @property {boolean} [inspectionInitiallyEnabled=true] Whether map inspection can run before composition resolves the active tools.
 * @property {boolean} [styleEditingEnabled=true] Whether user actions may change appearance when the viewer opens.
 * @property {(message: string, item: Object) => void} onTileError Reports a
 * layer-specific tile error.
 * @property {(layers: Object[]) => void} [onLayersChange] Receives retained
 * layer snapshots after state changes.
 * @property {() => void} [onHistogramRequested] Notifies the composition root
 * that an explicit analysis action should reveal its presentation workspace.
 * @property {(snapshot:{state:"loading"|"error"|"ready",source:string,scope:string}|null)=>void} [onHistogramChange]
 * Receives the histogram activity, participating rasters and sampling area for dock navigation.
 * @property {(snapshot:Readonly<import("./categorical-presentation.js").RasterPixelPresentationSnapshot>|null)=>void} [onPointInspection]
 * Receive the original numbers and their prepared readouts for an explicitly inspected point.
 * @property {(method:"box"|"whole"|"selectedFeatures")=>void} [onSamplingMethodChange]
 * Notify composition when the user chooses an area method, so obsolete vector reads can be cancelled.
 * @property {(area:Readonly<Object>|null,change:{waitingForPolygons:boolean,invalidatedArea:Readonly<Object>|null})=>void} [onSamplingAreaChange]
 * Report the presented area and an in-flight polygon choice or removed area to composition.
 * @property {(selectedKeys:string[]|null)=>void}
 * [onBivariateRenderingChange] Requests isolated source rendering for selected
 * catalog keys, or ordinary composite rendering for null.
 */

/**
 * @typedef {Object} RasterViewerDependencies
 * @property {RasterControlsView|null} [controlsView=null] Raster-control DOM
 * adapter; null constructs the application view.
 * @property {MapLayerStackView|null} [layerStackView=null] Layer-list DOM
 * adapter created only when the viewer owns its neutral controller.
 * @property {MapLayerController|null} [mapLayerController=null] Neutral shared
 * retained-layer controller supplied by application composition.
 * @property {(item:Object,variable:string,month?:string,signal?:AbortSignal,includeTimeline?:boolean)=>Promise<Object>}
 * [loadTimes=loadTemporalTimes] Fetch admitted months and actual observation times.
 * @property {(callbacks:Object)=>TemporalControlsView} [temporalControlsFactory] Create retained variable and time controls.
 * @property {(identity:{collection:string,id:string})=>Promise<Object>} [getTemporalItem] Read refreshed Catalog metadata.
 * @property {(item:Object,fetcher?:Function,signal?:AbortSignal)=>Promise<Object>}
 * [publishRaster=publishRasterSource] Publishes one original raster.
 * @property {typeof loadRasterStatistics} [loadStatistics=loadRasterStatistics] Loads full statistics and requested value windows for the same source and area.
 * @property {(item: Object, point: Object, signal: AbortSignal)
 * => Promise<Object>} [samplePixel=sampleRasterPixel] Samples one raster
 * pixel.
 * @property {(item: Object, point: Object, signal: AbortSignal)
 * => Promise<Object>} [sampleCursorPixel=samplePixel] Samples one transient
 * cursor participant independently from retained click analysis.
 * @property {{render:(snapshot:Object)=>void,clear:()=>void,move?:Function,
 * setEnabled?:Function,bind?:Function,unbind?:Function,
 * refreshPresentation?:(projectSnapshot:(snapshot:Object)=>Object)=>void}|null}
 * [cursorValuesView=null] Transient pixel-picker presentation adapter.
 * @property {(xItem:Object,yItem:Object,area:Object,signal:AbortSignal,fetchImplementation?:typeof fetch,limits?:import("./paired-statistics.js").PairedHistogramWindow)
 * =>Promise<Object>} [loadPairedStatistics=loadRasterPairedStatistics]
 * Loads paired X-reference statistics.
 * @property {{setTimeout: (callback: () => void, delay: number) => *,
 * clearTimeout: (identifier: *) => void}} [clock=globalThis] Timer
 * implementation.
 */

/**
 * Connect raster appearance, statistics, sampling, and Leaflet interactions.
 *
 * The returned feature boundary owns isolated raster state and controls while
 * consuming the neutral retained map-layer controller.
 *
 * @param {RasterViewerConfiguration} configuration Viewer configuration.
 * @param {RasterViewerDependencies} [dependencies={}] Injectable
 * collaborators.
 * @return {RasterViewer} Raster visualization boundary used by the Catalog.
 * @throws {Error} If the DOM, Leaflet, or injected collaborator contracts are
 * incomplete.
 */
export function initializeRasterViewer(
    {
        wmsUrl,
        leafletMap,
        getMapCenter = () => leafletMap.getCenter(),
        leaflet,
        onTileError,
        inspectionInitiallyEnabled = true,
        styleEditingEnabled = true,
        onHistogramChange = () => {},
        onPointInspection = () => {},
        onSamplingAreaChange = () => {},
        onSamplingMethodChange = () => {},
        onLayersChange = /**
         * Ignore layer snapshots when no application observer is supplied.
         * Accepts no parameters; callback arguments are intentionally unused.
         *
         * @return {void}
         */ () => {},
        onHistogramRequested = /**
         * Leave workspace visibility unchanged without a presentation callback.
         *
         * @return {void}
         */ () => {},
        onBivariateRenderingChange = /**
         * Keep ordinary composite rendering without a composition callback.
         *
         * @return {void}
         */ () => {},
    },
    {
        controlsView = null,
        layerStackView = null,
        mapLayerController = null,
        publishRaster = publishRasterSource,
        loadTimes = loadTemporalTimes,
        temporalControlsFactory = callbacks => new TemporalControlsView(callbacks),
        getTemporalItem,
        loadStatistics = loadRasterStatistics,
        samplePixel = sampleRasterPixel,
        sampleCursorPixel = samplePixel,
        loadPairedStatistics = loadRasterPairedStatistics,
        cursorValuesView = null,
        clock = globalThis,
    } = {}
) {
    if (typeof onHistogramRequested !== "function") {
        throw new TypeError("Histogram presentation callback must be callable");
    }
    if (typeof onBivariateRenderingChange !== "function") {
        throw new TypeError("Bivariate rendering callback must be callable");
    }
    controlsView ??= new RasterControlsView();
    cursorValuesView ??= { render() {}, clear() {} };
    if (
        typeof cursorValuesView.render !== "function" ||
        typeof cursorValuesView.clear !== "function"
    ) {
        throw new TypeError("Raster cursor-value view is incomplete");
    }
    // Retain the exact source and area used by each live chart, including detached rasters.
    const histogramSampleRequests = new WeakMap();
    /**
     * Load the requested histogram and share its first whole-raster read with the layer's colors.
     * A box or polygon replaces the displayed histogram without canceling the color estimate.
     * @param {Object} item Catalog raster to analyze.
     * @param {Object} area Normalized whole, bounds, or polygon selection sampling area.
     * @param {AbortSignal} signal Controller-owned cancellation signal.
     * @param {Object|null} [session] Owning view, or the active renderer-independent analysis session.
     * @return {Promise<Object>} Statistics or the final read/abort failure.
     */
    function loadStatisticsWithRetry(item, area, signal, session = mapLayers.getRecord(activeLayerKey)?.state ?? analysisRasterSession) {
        const codes = sessionCategoryValues(session);
        if (session) session.analysis.statisticsCategoryIdentity = JSON.stringify(codes === null ? null : [...codes].sort((a, b) => a - b));
        const initialStatistics = session && requestInitialRasterRange(session);
        if (initialStatistics && area.kind === "wholeRaster") return initialStatistics;
        return requestRasterStatistics(() => loadStatistics(item, area, signal, undefined, codes), signal, clock);
    }

    /**
     * Read a visible layer's initial color distribution once, independently of the selected area.
     * The ordinary histogram controller presents whole-raster results when that scope is active.
     * With a selected area, only the cached whole distribution and the layer's colors change.
     * Failed estimates wait for a whole-raster retry instead of retrying on every box change.
     * @param {Object} session Raster layer whose histogram is being requested or restored.
     * @return {Promise<Object>|null} Whole-raster statistics or null if no estimate is needed.
     * The promise rejects on read failure or cancellation.
     */
    function requestInitialRasterRange(session) {
        const {item, analysis} = session;
        if (!mapLayers.getRecord(session.key)?.entry.visible || session.rasterStyleWasEdited || !usesWholeRasterRange(session) ||
            analysis.wholeRasterStatistics !== null || analysis.wholeRasterStatisticsState === "error") {
            if (session.initialRangeRequest) cancelInitialRasterRange(session);
            return null;
        }
        if (session.initialRangeRequest) return session.initialRangeRequest.result;
        const controller = new AbortController();
        const {signal} = controller;
        const result = requestRasterStatistics(
            () => loadStatistics(item, WHOLE_RASTER_SAMPLING_AREA, signal, undefined, null), signal, clock);
        session.initialRangeRequest = {controller, result};
        result.then(statistics => {
            if (signal.aborted) return;
            session.initialRangeRequest = null;
            if (!hasSelectedRasterSamplingArea(analysis)) return;
            histogramSampleRequests.set(statistics, {item, area: WHOLE_RASTER_SAMPLING_AREA});
            storeRasterStatisticsResult(analysis, statistics, "wholeRaster");
            if (!initializeRasterRange(session, statistics)) return;
            if (editingLayerKey === session.key || (editingLayerKey === null && activeLayerKey === session.key)) {
                controlsView.setStyle(session.rasterStyle, session.paletteName, session.stylePercentiles);
            }
            renderLayerStack();
        }, error => {
            if (signal.aborted) return;
            session.initialRangeRequest = null;
            if (hasSelectedRasterSamplingArea(analysis)) {
                storeRasterStatisticsError(analysis, error, "wholeRaster");
            }
        });
        return result;
    }

    /**
     * Release an unfinished estimate when its layer or source leaves the active set.
     * @param {Object} session Retained raster layer.
     * @return {void}
     */
    function cancelInitialRasterRange(session) {
        session.initialRangeRequest?.controller.abort();
        session.initialRangeRequest = null;
    }

    const sampleWindowPane = ensureRasterSampleWindowPane(leafletMap);
    const ownsMapLayerController = mapLayerController === null;
    const mapLayers = mapLayerController ?? new MapLayerController({
        leafletMap,
        view: layerStackView ?? new MapLayerStackView(),
        onLayersChange,
    });
    let analysisRasterSession = null;
    let activeLayerKey = null;
    let rasterStyle = { ...DEFAULT_RASTER_STYLE };
    let activePaletteName = DEFAULT_RASTER_PALETTE_NAME;
    let editingLayerKey = null;
    let editingAppearanceMode = "continuous";
    let followsVisibleLayers = false;
    let visibleHistogramSignature = null;
    let clearing = false;
    let mapDragging = false;
    let rasterValuePickingAvailable = inspectionInitiallyEnabled;
    let histogramBoxAvailable = inspectionInitiallyEnabled;
    let pixelPickingActive = inspectionInitiallyEnabled;
    let pixelPickerEnabled = inspectionInitiallyEnabled;
    let pointerInspectionEnabled = inspectionInitiallyEnabled;
    let samplingBoxPointerEnabled = inspectionInitiallyEnabled;
    let explicitBoxPlacement = false;
    let firstSampleHintEnabled = true;
    let hasPlacedSamplingBox = false;
    let rasterCursorPosition = null;
    let rasterStyleCommitTimeout = null;
    const histogramStyleTimers = new Map();
    let bivariateStyleTimeout = null;
    /** @type {Map<string, import("./percentile-controls-view.js").HistogramPercentileSettings>} Pair-local settings by retained view identity. */
    const bivariatePercentiles = new Map();
    let rasterSampleWindowResizeTimeout = null;
    let boxWheelRemainder = 0;
    let rasterStyleWasEdited = false;
    let activeRasterItem = null;
    let rasterAnalysis = createRasterAnalysisState();
    const bivariateMode = new BivariateRasterMode();
    let bivariateCandidates = [];
    /** @type {string[]|null} Explicit selection while placing the first box or returning from 1D. */
    let preferredAxisKeys = null;
    let bivariateStatistics = null;
    let pairedHistogramState = "idle";
    let bivariateSelectedBounds = null;
    let bivariatePolygonSampling = null;
    let vectorSelection = null;
    /** @type {import("../sampling-box.js").SamplingBox|null} Last committed box replaced by a selected-feature histogram. */
    let boxBeforeSelectedPolygons = null;
    // An explicit polygon choice can precede the first visible or catalog-opened raster.
    let polygonForNextRaster = null;
    let invalidVectorSamplingId = null;
    let pendingVectorSelection = false;
    let bivariateSelectedCenter = null;
    let bivariateSelectedWindowSizeKm = null;

    /**
     * Create the authoritative statistics and sampling state for one raster.
     *
     * Whole-raster and selected-area results are separate caches. The presented
     * result may remain visible as a reference while a replacement is pending.
     *
     * @param {Readonly<Object>|null} [selection=null] Initial polygon area and display label.
     * @return {RasterAnalysisState} Mutable state owned by one raster session.
     */
    function createRasterAnalysisState(selection = null) {
        return {
            rasterStatistics: null,
            rasterStatisticsLayerLabel: null,
            histogramFilter: null,
            rasterStatisticsIsApplicable: false,
            wholeRasterStatistics: null,
            wholeRasterStatisticsState: "idle",
            wholeRasterStatisticsError: null,
            // Bounds only screen/read candidate sources; box membership uses its
            // captured center and size, independently of the display outline.
            selectedRasterBounds: null,
            selectedPolygonSampling: selection,
            selectedRasterCenter: null,
            selectedRasterWindowSizeKm: null,
            selectedRasterStatistics: null,
            selectedRasterStatisticsState: "idle",
            selectedRasterStatisticsError: null,
            statisticsCategoryIdentity: null,
        };
    }

    /**
     * Return whether shared controls own a renderer-independent session.
     *
     * @return {boolean} Whether analysis-only controls are active.
     */
    function isActiveAnalysisRaster() {
        return analysisRasterSession !== null &&
            activeLayerKey === analysisRasterSession.key;
    }

    /**
     * Return the active non-WMS session, if one owns the shared controls.
     *
     * @return {Object|null} Analysis-only session.
     */
    function activeDetachedRasterSession() {
        return isActiveAnalysisRaster() ? analysisRasterSession : null;
    }

    /**
     * Create interaction state shared by catalog and private raster layers.
     *
     * @param {Object} entry Pure stack entry.
     * @param {Object} item Original catalog item or local raster descriptor.
     * @param {Object} publishedRaster Display metadata, including original geographic bounds.
     * @return {Object} Per-layer state restored on activation.
     */
    function createLayerSession(entry, item, publishedRaster) {
        return {
            key: entry.key,
            item,
            label: entry.label,
            publishedRaster,
            appearanceMode: "continuous",
            categoricalStyle: null,
            hasSavedAppearance: false,
            ...initialRasterColors(item),
            rasterStyleWasEdited: false,
            histogramPercentiles: { ...DEFAULT_RASTER_PERCENTILES, rescale: false },
            stylePercentiles: null,
            histogramPercentileError: "",
            analysis: createRasterAnalysisState(initialPolygonSamplingArea()),
            layerHistogramController: null,
            /** @type {{controller:AbortController, result:Promise<Object>}|null} Pending whole-raster sample shared by colors and the histogram. */
            initialRangeRequest: null,
            layer: null,
            error: null,
        };
    }

    /**
     * Create renderer-independent interaction state for one Catalog raster.
     *
     * The session is deliberately not inserted into the map-layer stack. It
     * gives point-value and statistics analysis an owner while the selected raster
     * has no WMS presentation.
     *
     * @param {Object} item Selected Catalog raster Item.
     * @return {Object} Analysis-only interaction state.
     */
    function createAnalysisSession(item) {
        return {
            key: `analysis:${rasterSourceKey(item)}`,
            item,
            label: getRasterDisplayName(item),
            hasSavedAppearance: false,
            ...initialRasterColors(item),
            rasterStyleWasEdited: false,
            histogramPercentiles: { ...DEFAULT_RASTER_PERCENTILES, rescale: false },
            stylePercentiles: null,
            histogramPercentileError: "",
            analysis: createRasterAnalysisState(initialPolygonSamplingArea()),
        };
    }

    /**
     * Hand the same raster's sampling state and results to another owner.
     *
     * The analysis object follows the active owner; controllers and Leaflet
     * resources stay with their existing session. A restored target keeps its saved appearance.
     *
     * @param {Object} target New renderer or detached raster session.
     * @param {Object} source Existing session for the same raster.
     * @return {void}
     */
    function adoptRasterInteractionState(target, source) {
        target.analysis = source.analysis;
        target.histogramPercentiles = { ...source.histogramPercentiles, rescale: false };
        if (target.hasSavedAppearance) return;
        target.rasterStyle = { ...source.rasterStyle };
        target.stylePercentiles = source.stylePercentiles;
        target.paletteName = source.paletteName;
        target.rasterStyleWasEdited = source.rasterStyleWasEdited;
        target.hasSavedAppearance = source.hasSavedAppearance;
    }

    /**
     * Detach renderer-neutral state from a renderer session.
     *
     * @param {Object} source Active WMS session.
     * @return {Object} Analysis-only session with the same area and controls.
     */
    function detachAnalysisSession(source) {
        const session = createAnalysisSession(source.item);
        adoptRasterInteractionState(session, source);
        return session;
    }

    /**
     * Return analysis-only state when it belongs to one Catalog raster.
     *
     * @param {Object} item Candidate Catalog raster Item.
     * @return {Object|null} Matching analysis session or null.
     */
    function matchingAnalysisSession(item) {
        const expectedKey = `analysis:${rasterSourceKey(item)}`;
        return analysisRasterSession?.key === expectedKey
            ? analysisRasterSession
            : null;
    }

    /**
     * Return the renderer or detached session for one catalog candidate.
     *
     * Rendering state is consulted only for the candidate's current style; it
     * never determines whether paired analysis is available.
     *
     * @param {string} key Catalog source identity or retained view key.
     * @return {Object|null} Current raster session or null.
     */
    function getBivariateCandidateSession(key) {
        const retainedSession = mapLayers.getRecord(key)?.state ?? mapLayers.retainedRecords.find(record =>
            record.adapter === rasterMapLayerAdapter && rasterSourceKey(record.state.item) === key)?.state ?? null;
        if (retainedSession !== null) {
            return retainedSession;
        }
        const session = analysisRasterSession;
        if (
            session !== null &&
            (rasterSourceKey(session.item) === key || session.key === key)
        ) {
            return session;
        }
        return null;
    }

    /**
     * Return whether one unedited candidate still has placeholder thresholds.
     *
     * @param {Object} style Candidate ordinary raster style.
     * @param {boolean} wasEdited Whether the user changed its appearance.
     * @return {boolean} Whether paired ranges may replace the placeholder.
     */
    function hasDefaultRasterRange(style, wasEdited) {
        return !wasEdited &&
            style.minimum === DEFAULT_RASTER_STYLE.minimum &&
            style.midpoint === DEFAULT_RASTER_STYLE.midpoint &&
            style.maximum === DEFAULT_RASTER_STYLE.maximum;
    }

    /**
     * Update a detached Catalog candidate with the layer's current identity and style.
     *
     * @param {Object} session Raster interaction session to snapshot.
     * @return {void}
     */
    function syncBivariateCandidate(session) {
        if (followsVisibleLayers) return;
        const key = rasterSourceKey(session.item);
        const candidate = bivariateCandidates.find(current => current.key === session.key) ?? bivariateCandidates.find(
            /**
             * Match a Catalog-selected candidate by source identity.
             * @param {Object} current Candidate with a stable key.
             * @return {boolean} Whether it belongs to the session being saved.
             */
            (current) => current.key === key
        );
        if (candidate === undefined) {
            return;
        }
        candidate.item = session.item;
        candidate.label = session.label;
        candidate.appearanceMode = session.appearanceMode ?? "continuous";
        const sessionRangeResolved = !hasDefaultRasterRange(
            session.rasterStyle,
            session.rasterStyleWasEdited
        );
        if (
            sessionRangeResolved ||
            candidate.rasterRangeResolved !== true
        ) {
            candidate.rasterStyle = { ...session.rasterStyle };
            candidate.rasterRangeResolved = sessionRangeResolved;
        }
    }

    /**
     * Add one catalog-selected raster to the ordered analysis pair.
     *
     * The two most recently selected distinct catalog rasters are retained in
     * top-first X/Y order. WMS publication, map visibility, and renderer type
     * are deliberately absent from this contract. Once syncVisibleLayers opts
     * into visible-layer analysis, this function does nothing; stack order and
     * visibility determine the candidates instead.
     *
     * @param {Object} item Selected Catalog raster Item.
     * @return {void}
     */
    function rememberBivariateCandidate(item) {
        if (followsVisibleLayers) return;
        const key = rasterSourceKey(item);
        const existing = bivariateCandidates.find(
            /**
             * Locate prior paired-analysis state for this catalog selection.
             * @param {Object} candidate Previously remembered candidate.
             * @return {boolean} Whether its key matches the selected Item.
             */
            (candidate) => candidate.key === key
        );
        const liveSession = getBivariateCandidateSession(key);
        const liveSessionRangeResolved = liveSession !== null &&
            !hasDefaultRasterRange(
                liveSession.rasterStyle,
                liveSession.rasterStyleWasEdited
            );
        const preserveExistingRange =
            existing?.rasterRangeResolved === true &&
            !liveSessionRangeResolved;
        const styleSource = preserveExistingRange
            ? existing
            : liveSession ?? existing;
        const candidate = {
            key,
            item,
            label: liveSession?.label ?? getRasterDisplayName(item),
            appearanceMode: liveSession?.appearanceMode ?? "continuous",
            rasterStyle: {
                ...(styleSource?.rasterStyle ?? initialRasterColors(item).rasterStyle),
            },
            rasterRangeResolved:
                preserveExistingRange || liveSessionRangeResolved,
        };
        bivariateCandidates = [
            candidate,
            ...bivariateCandidates.filter(
                /**
                 * Keep other candidates after moving this Item to the front.
                 * @param {Object} current Previously remembered candidate.
                 * @return {boolean} Whether its key differs from this Item.
                 */
                (current) => current.key !== key
            ),
        ].slice(0, 2);
        renderBivariateAvailability();
    }

    /**
     * Require the retained session paired with one stack entry.
     *
     * @param {string} key Stable retained layer key.
     * @return {Object} Matching per-layer interaction state.
     * @throws {Error} If stack and session state have diverged.
     */
    function requireLayerSession(key) {
        const session = mapLayers.getRecord(key)?.state ?? null;
        if (session === null) {
            throw new Error(`Raster layer session is missing: ${key}`);
        }
        return session;
    }

    /**
     * Retain active appearance edits and refresh the session's presentations.
     *
     * Analysis changes already belong to the session and need no synchronization.
     *
     * @return {void}
     */
    function refreshActiveSessionPresentation() {
        if (activeLayerKey === null) {
            return;
        }
        const session = activeDetachedRasterSession() ??
            requireLayerSession(activeLayerKey);
        session.rasterStyle = { ...rasterStyle };
        session.paletteName = activePaletteName;
        session.rasterStyleWasEdited = rasterStyleWasEdited;
        syncBivariateCandidate(session);
        refreshStyle();
        if (session.analysis.rasterStatistics && session.appearanceMode !== "categorical") {
            const context = getHistogramPercentileContext(session);
            controlsView.renderHistogram(context.filter ? context.statistics : session.analysis.rasterStatistics,
                session.rasterStyle, getRasterBandDisplayUnit(session.item), context);
        }
        publishHistogramPresentation();
    }

    /**
     * Select a session's authoritative analysis state and its appearance controls.
     *
     * @param {Object} session Renderer or detached raster session.
     * @return {void}
     */
    function selectActiveRasterSession(session) {
        if (polygonForNextRaster) {
            replaceSessionPolygonSampling(session, polygonForNextRaster);
            polygonForNextRaster = null;
        }
        activeLayerKey = session.key;
        activeRasterItem = session.item;
        rasterAnalysis = session.analysis;
        rasterStyle = { ...session.rasterStyle };
        activePaletteName = session.paletteName;
        rasterStyleWasEdited = session.rasterStyleWasEdited;
    }

    /**
     * Create one passive preview or committed sampling outline.
     *
     * @param {Array} bounds Leaflet rectangle bounds.
     * @param {"preview"|"selection"} layerKind Layer purpose.
     * @param {import("../sampling-box.js").SamplingBox|null} samplingBox Captured geodesic geometry.
     * @return {Object} Leaflet polygon with display-only geometry updates.
     */
    function createSampleWindowLayer(bounds, layerKind, samplingBox) {
        return createRasterSampleWindowLayer(leaflet, bounds, layerKind, samplingBox, leafletMap);
    }

    const pointSamplesController = new RasterPointSamplesController(
        samplePixel,
        highlightPairedHistogramPoint
    );
    let highlightInspectionPoint = false;
    let omittedPointRasters = 0;
    const inspectedPointSamples = new RasterPointSamplesController(samplePixel, snapshot => {
        if (highlightInspectionPoint) highlightPairedHistogramPoint(snapshot);
        onPointInspection(snapshot ? Object.freeze({...presentPixelReadouts(snapshot), omittedCount: omittedPointRasters}) : null);
    });
    const cursorSamplesController = new RasterCursorSamplesController(
        sampleCursorPixel,
        renderRasterCursorSamples,
        clock
    );
    const rasterSampleWindowController = new RasterSampleWindowController(
        leafletMap,
        createSampleWindowLayer,
        selectRasterSampleWindow,
        renderRasterSampleWindowGuidance
    );
    const rasterStatisticsController = new RasterStatisticsController(
        loadStatisticsWithRetry,
        /**
         * Present the start of the active raster's request in its correct scope.
         *
         * @param {Object} _ Requested Catalog Item; active state owns its identity.
         * @param {Object} samplingArea Normalized whole-raster, bounds, or polygon selection area.
         * @return {void}
         */
        (_, samplingArea) => {
            resetPendingRasterStatisticsState();
            if (samplingArea.kind === "wholeRaster") {
                renderWholeRasterStatisticsLoading();
            } else {
                renderSelectedRasterStatisticsLoading();
            }
            renderLayerHistogramSummaries();
        },
        /**
         * Route current active-raster statistics to the whole or selected view.
         *
         * @param {Object} statistics Validated statistics response.
         * @param {Object} item Original source retained for subsequent histogram windows.
         * @param {Object} samplingArea Normalized area used for this response.
         * @return {void}
         */
        (statistics, item, samplingArea) => {
            histogramSampleRequests.set(statistics, {item, area: samplingArea});
            if (samplingArea.kind === "wholeRaster") {
                renderWholeRasterStatistics(statistics);
            } else {
                renderSelectedRasterStatistics(statistics);
            }
            renderLayerHistogramSummaries();
        },
        /**
         * Present an active-raster failure in the matching histogram scope.
         *
         * @param {Error} error Current non-abort statistics failure.
         * @param {Object} _ Requested Catalog Item; active state owns its identity.
         * @param {Object} samplingArea Normalized area of the failed request.
         * @return {void}
         */
        (error, _, samplingArea) => {
            if (samplingArea.kind === "wholeRaster") {
                renderWholeRasterStatisticsError(error);
            } else {
                renderSelectedRasterStatisticsError(error);
            }
            renderLayerHistogramSummaries();
        }
    );
    const pairedStatisticsController = new RasterStatisticsController(
        /**
         * Adapt the controller's ordered pair to the paired-statistics API.
         *
         * @param {{xItem:Object,yItem:Object}} pair Catalog Items in X/Y order.
         * @param {Object} samplingArea Normalized whole-overlap or bounds area.
         * @param {AbortSignal} signal Cancellation signal for superseded work.
         * @return {Promise<Object>} Validated paired statistics; rejects on failure.
         */
        (pair, samplingArea, signal) => requestRasterStatistics(() => loadPairedStatistics(
            pair.xItem,
            pair.yItem,
            samplingArea,
            signal
        ), signal, clock),
        /**
         * Announce a new paired request; target, area, and context are unused.
         *
         * @return {void}
         */
        () => {
            cancelBivariateStyleUpdate();
            bivariateStatistics = null;
            pairedHistogramState = "loading";
            publishHistogramPresentation();
            updateBivariatePercentileValues();
            controlsView.setPairedStatisticsLoading?.(
                "Calculating the 2D histogram..."
            );
        },
        /**
         * Retain paired statistics and initialize or match pair-local percentile ranges.
         * Ignores the response if 2D mode or its pair is no longer available.
         *
         * @param {Object} statistics Validated paired histogram and its marginal distributions.
         * @param {{xItem:Object,yItem:Object}} pair Ordered sources used by this result.
         * @param {Object} area Normalized sampling area used for the pair.
         * @return {void}
         */
        (statistics, pair, area) => {
            if (!bivariateMode.active) return;
            histogramSampleRequests.set(statistics, {pair, area});
            bivariateStatistics = statistics;
            pairedHistogramState = "ready";
            if (getBivariatePairCandidates() === null) return;
            if (applyBivariatePercentileRanges(true)) {
                applyBivariatePresentation();
            } else {
                controlsView.renderPairedStatistics?.(
                    statistics,
                    getBivariatePresentation()
                );
            }
            updateBivariatePercentileValues();
            renderLayerStack();
        },
        /**
         * Show a current paired request failure and its retry availability.
         *
         * @param {Error} error Non-abort paired-statistics failure.
         * @return {void}
         */
        (error) => {
            if (!bivariateMode.active) return;
            bivariateStatistics = null;
            pairedHistogramState = "error";
            publishHistogramPresentation();
            updateBivariatePercentileValues();
            controlsView.renderPairedStatisticsError?.(
                error,
                canRetryRasterStatistics(error)
            );
        },
        normalizeRasterPairedSamplingArea
    );

    /**
     * Return the statistics state associated with a retained session's current
     * sampling area.
     *
     * @param {Object} session Raster-owned retained interaction state.
     * @return {{state:string,statistics:Object|null,scope:string,error:Error|null}}
     * One sampling scope's result, lifecycle and failure for analysis/style presentation.
     */
    function getLayerHistogramPresentation(session) {
        if (session.analysis.selectedPolygonSampling !== null) {
            return {
                state: session.analysis.selectedRasterStatisticsState,
                statistics: session.analysis.selectedRasterStatistics,
                scope: session.analysis.selectedPolygonSampling.scopeLabel,
                error: session.analysis.selectedRasterStatisticsError,
            };
        }
        if (session.analysis.selectedRasterBounds !== null) {
            return {
                state: session.analysis.selectedRasterStatisticsState,
                statistics: session.analysis.selectedRasterStatistics,
                scope: session.analysis.selectedRasterWindowSizeKm === null
                    ? "Sampling box"
                    : `Sampling box · ${session.analysis.selectedRasterWindowSizeKm} × ${session.analysis.selectedRasterWindowSizeKm} km`,
                error: session.analysis.selectedRasterStatisticsError,
            };
        }
        return {
            state: session.analysis.wholeRasterStatisticsState,
            statistics: session.analysis.wholeRasterStatistics,
            scope: "Entire raster",
            error: session.analysis.wholeRasterStatisticsError,
        };
    }

    /**
     * Apply a layer's filter to its current authorized sample. Only the unfiltered
     * result is used for initial colors and restoring the original distribution.
     * @param {Object} session Raster session owning these controls.
     * @param {Object} sample Unfiltered statistics for the displayed area.
     * @param {import("./percentile-controls-view.js").HistogramFilterChoice} choice Values to exclude.
     * @return {void}
     */
    function filterHistogram(session, sample, choice) {
        const {analysis} = session;
        analysis.histogramFilter?.request.abort();
        analysis.histogramFilter = null;
        cancelHistogramStyleUpdate(session.key);
        if (choice.mode === "all") return;

        const request = new AbortController();
        const state = {choice, sample, request, statistics: null, included: null, message: "Updating histogram…"};
        analysis.histogramFilter = state;
        const value = Number(choice.cutoff);
        if (choice.mode !== "nonzero" && (!choice.cutoff.trim() || !Number.isFinite(value))) {
            state.message = "Enter a number for the cutoff or choose All.";
            return;
        }
        const empty = choice.mode === "nonzero" ? sample.sampleMinimum === 0 && sample.sampleMaximum === 0
            : choice.mode === "below" ? value > sample.sampleMaximum : value < sample.sampleMinimum;
        if (empty) {
            state.included = 0;
            state.message = "No sampled pixels match. Try another cutoff or choose All.";
            return;
        }
        const filter = choice.mode === "nonzero" ? "nonzero" : {direction: choice.mode, value};
        const {item, area} = histogramSampleRequests.get(sample);
        const {signal} = request;
        const timer = clock.setTimeout(async () => {
            try {
                const statistics = await requestRasterStatistics(
                    () => loadStatistics(item, area, signal, undefined, null, null, filter), signal, clock);
                if (signal.aborted) return;
                histogramSampleRequests.set(statistics, {item, area, filter});
                state.statistics = statistics;
                state.included = statistics.validSampleCount;
                state.message = "";
            } catch (error) {
                if (signal.aborted) return;
                state.message = `Could not filter this histogram. ${error.message}`;
            }
            if (session.analysis !== analysis || getLayerHistogramPresentation(session).statistics !== sample) return;
            refreshFilteredHistogram(session);
        }, choice.mode === "nonzero" ? 0 : RASTER_STYLE_DEBOUNCE_MILLISECONDS);
        signal.addEventListener("abort", () => clock.clearTimeout(timer), {once: true});
    }

    /**
     * Reapply an existing filter when the layer starts displaying a different area.
     * @param {Object} session Raster session that received statistics.
     * @param {Object} sample New unfiltered distribution.
     * @return {void}
     */
    function restoreHistogramFilter(session, sample) {
        const state = session.analysis.histogramFilter;
        if (state && session.appearanceMode !== "categorical" &&
            (state.sample !== sample || state.request.signal.aborted)) {
            filterHistogram(session, sample, state.choice);
        }
    }

    /**
     * Refresh both histogram presentations and any opted-in color matching.
     * @param {Object} session Layer whose filter or result changed.
     * @return {void}
     */
    function refreshFilteredHistogram(session) {
        session.histogramPercentileError = "";
        scheduleHistogramStyleUpdate(session);
        if (session.key === activeLayerKey) refreshActiveSessionPresentation();
        renderLayerHistogramSummaries();
    }

    /**
     * Change which sampled values one layer uses for its chart and percentile estimates.
     * @param {string} key Map layer or detached raster identifier.
     * @param {import("./percentile-controls-view.js").HistogramFilterChoice} choice Current filter controls.
     * @return {void}
     */
    function handleHistogramFilter(key, choice) {
        const session = key === analysisRasterSession?.key ? analysisRasterSession : mapLayers.getRecord(key)?.state;
        if (!session) return;
        const {state, statistics} = getLayerHistogramPresentation(session);
        if (state !== "ready") return;
        filterHistogram(session, statistics, choice);
        refreshFilteredHistogram(session);
    }

    /**
     * Describe percentile inspection and whether this view can rescale now.
     * Pending samples retain their style but cannot recolor from older results.
     * @param {Object} session Raster session owning the sample and style.
     * @return {{key:string,settings:import("./percentile-controls-view.js").HistogramPercentileSettings,filter:import("./percentile-controls-view.js").HistogramFilterPresentation|null,statistics:Object|null,canRescale:boolean,message:string}} Histogram controls context.
     */
    function getHistogramPercentileContext(session) {
        const presentation = getLayerHistogramPresentation(session);
        const filtered = session.analysis.histogramFilter;
        const current = filtered && filtered.sample === presentation.statistics ? filtered : null;
        const statistics = current ? current.statistics : presentation.statistics;
        const filter = current ? {...current.choice, total: current.sample.validSampleCount, included: current.included} : null;
        let message = "";
        if (session.appearanceMode === "categorical" || bivariateMode.contains(session.key)) {
            message = "Color rescaling is available for continuous raster colors.";
        } else if (rasterSampleWindowResizeTimeout !== null || pendingVectorSelection ||
            presentation.state !== "ready" || !session.analysis.rasterStatisticsIsApplicable) {
            message = "Waiting for a usable histogram for this area. Current colors are unchanged.";
        } else if (current?.message) {
            message = current.message;
        } else {
            try {
                deriveRasterStyleFromStatistics(session.rasterStyle, statistics, session.histogramPercentiles);
            } catch (error) {
                message = error.message;
            }
        }
        if (!message && !session.layer) message = "Add this raster to the map to rescale its colors.";
        if (!message) message = session.histogramPercentileError;
        return { key: session.key, settings: session.histogramPercentiles, filter, statistics,
            canRescale: styleEditingEnabled && !message, message };
    }

    /**
     * Cancel a queued color update for one view without changing its last style.
     * @param {string} key View identity.
     * @return {void}
     */
    function cancelHistogramStyleUpdate(key) {
        const pending = histogramStyleTimers.get(key);
        if (!pending) return;
        clock.clearTimeout(pending.timer);
        histogramStyleTimers.delete(key);
    }

    /**
     * Coalesce one view's percentile edits while continuing to update during dragging.
     * The timer keeps its original deadline and reads the latest settings and colors.
     * Replacement samples and removed views cannot receive an older queued update.
     * @param {Object} session Raster view owning the accepted histogram.
     * @return {void}
     */
    function scheduleHistogramStyleUpdate(session) {
        const context = session.histogramPercentiles.rescale ? getHistogramPercentileContext(session) : null;
        if (!context?.canRescale) {
            cancelHistogramStyleUpdate(session.key);
            return;
        }
        const {statistics} = context;
        const pending = histogramStyleTimers.get(session.key);
        if (pending) {
            pending.statistics = statistics;
            return;
        }
        const update = { statistics, timer: null };
        update.timer = clock.setTimeout(() => {
            histogramStyleTimers.delete(session.key);
            const current = getHistogramPercentileContext(session);
            if (mapLayers.getRecord(session.key)?.state !== session ||
                !session.histogramPercentiles.rescale || !current.canRescale ||
                current.statistics !== update.statistics) return;
            const style = deriveRasterStyleFromStatistics(
                session.rasterStyle, update.statistics, session.histogramPercentiles
            );
            try {
                applySessionStyle(session, style, session.paletteName, true, session.histogramPercentiles);
                if (editingLayerKey === session.key) controlsView.setStyle(style, session.paletteName, session.stylePercentiles);
            } catch (error) {
                session.histogramPercentileError = `Could not rescale this raster: ${error.message}`;
            }
            renderLayerStack();
        }, RASTER_STYLE_DEBOUNCE_MILLISECONDS);
        histogramStyleTimers.set(session.key, update);
    }

    /**
     * Keep one histogram's percentile choices and optionally update its map colors.
     * Inspection never selects the global style editor or starts a statistics read.
     * @param {string} key Retained or detached histogram identity.
     * @param {{lower:number,middle:number,upper:number,rescale:boolean}} settings User choices.
     * @return {void}
     */
    function handleHistogramPercentiles(key, settings) {
        const session = key === analysisRasterSession?.key
            ? analysisRasterSession : mapLayers.getRecord(key)?.state;
        if (!session) return;
        session.histogramPercentileError = "";
        session.histogramPercentiles = { ...settings, rescale: styleEditingEnabled && settings.rescale };
        scheduleHistogramStyleUpdate(session);
        if (session.key === activeLayerKey && session.analysis.rasterStatistics) {
            refreshActiveSessionPresentation();
        }
        renderLayerHistogramSummaries();
    }

    /**
     * Uncheck percentile matching for a raster whose appearance the user is changing.
     * The histogram's own settings handler cancels any queued recolor and keeps
     * the percentile sliders and current sample available for inspection.
     * @param {{key:string,histogramPercentiles:import("./percentile-controls-view.js").HistogramPercentileSettings}} session
     * Raster session receiving the new appearance.
     * @return {void}
     */
    function stopHistogramColorMatching(session) {
        if (session.histogramPercentiles.rescale) {
            handleHistogramPercentiles(session.key, {...session.histogramPercentiles, rescale: false});
        }
    }

    /**
     * Build one presentation-ready histogram summary for a retained raster.
     *
     * @param {Object} session Raster-owned retained interaction state.
     * @return {{key:string,sourceKey:string,label:string,state:string,
     * counts:number[]|null,automatic:boolean,valueUnit:string,
     * statistics:Object|null,style:Object,
     * canRetry:boolean,errorMessage:string}} Histogram view model with cached
     * counts, ready-only statistics, coloring and retry state.
     */
    function buildLayerHistogramSummary(session) {
        const presentation = getLayerHistogramPresentation(session);
        const percentiles = getHistogramPercentileContext(session);
        const categorical = session.appearanceMode === "categorical";
        const counts = percentiles.statistics?.histogram?.counts;
        const error = session.analysis.selectedPolygonSampling !== null || session.analysis.selectedRasterBounds !== null
            ? session.analysis.selectedRasterStatisticsError : session.analysis.wholeRasterStatisticsError;
        return {
            key: session.key,
            sourceKey: rasterSourceKey(session.item),
            label: session.label,
            state: presentation.state,
            counts: !categorical && Array.isArray(counts) && (!followsVisibleLayers || presentation.state === "ready")
                ? [...counts] : null,
            automatic: followsVisibleLayers,
            valueUnit: getRasterBandDisplayUnit(session.item),
            statistics: !categorical && presentation.state === "ready" ? percentiles.statistics : null,
            filter: percentiles.filter,
            categorical: categorical && presentation.state === "ready" &&
                rasterStatisticsMatchCategories(presentation.statistics, sessionCategoryValues(session))
                ? presentCategoricalRasterDistribution(presentation.statistics, session.categoricalStyle) : null,
            ...(categorical && presentation.state === "ready" &&
                !rasterStatisticsMatchCategories(presentation.statistics, sessionCategoryValues(session))
                ? { unavailableMessage: CATEGORICAL_HISTOGRAM_MESSAGE } : {}),
            style: session.rasterStyle,
            ...(!categorical ? { percentileSettings: percentiles.settings } : {}),
            canRescale: percentiles.canRescale,
            percentileMessage: percentiles.message,
            errorMessage: presentation.state === "error" ? error?.message ?? "" : "",
            canRetry: presentation.state === "error" && canRetryRasterStatistics(error),
        };
    }

    /**
     * Return all visible raster records in top-first map order.
     *
     * Hidden layers and non-raster adapters are excluded.
     *
     * @return {Object[]} Retained records with entry, state, and adapter
     * fields; empty when no raster is visible.
     */
    function allVisibleRasterRecords() {
        const records = mapLayers.retainedRecords.filter(
            /**
             * Select visible layers owned by the ordinary raster controls.
             * @param {{adapter:Object,entry:Object}} record Retained layer record.
             * @return {boolean} Whether this is a visible raster layer.
             */
            ({ adapter, entry }) => adapter === rasterMapLayerAdapter && entry.visible
        );
        return records;
    }

    /**
     * Return whether authoritative published bounds contain one map position.
     *
     * @param {number[]} bbox Published WGS 84 west/south/east/north bounds.
     * @param {{longitude:number,latitude:number}} position Canonical point.
     * @return {boolean} Whether the point lies inside or on the bounds.
     */
    function publishedBoundsContainPosition(bbox, position) {
        if (
            !Array.isArray(bbox) ||
            bbox.length !== 4 ||
            !bbox.every(Number.isFinite)
        ) {
            return false;
        }
        const [west, south, east, north] = bbox;
        return west <= position.longitude && position.longitude <= east &&
            south <= position.latitude && position.latitude <= north;
    }

    /**
     * Build visible cursor participants in top-first map order.
     * The pixel API determines coverage from the actual raster grid.
     * @return {Object[]} Catalog identities and custom names, falling back to filename stems.
     */
    function rasterCursorSampleParticipants() {
        return allVisibleRasterRecords().filter(({state}) => state.item.capabilities?.pixels !== false)
            .map(({ entry, state }) => ({
                key: entry.key,
                label: entry.item === null ? entry.label : entry.customName ?? getRasterDisplayStem(state.item),
                item: state.item,
            }));
    }

    /** Return all visible rasters that support statistics, in map order.
     * @return {Object[]} Eligible layers before limiting automatic 1D work or choosing a pair.
     */
    function visibleStatisticsRecords() {
        return allVisibleRasterRecords().filter(({state}) => state.item.capabilities?.statistics !== false);
    }

    /** Return the selected pair in map order or the first 16 automatic histograms.
     * @return {Object[]} Records participating in the current mode.
     */
    function visibleRasterRecords() {
        const records = visibleStatisticsRecords();
        return bivariateMode.active
            ? records.filter(({entry}) => bivariateMode.contains(entry.key))
            : records.slice(0, MAXIMUM_VISIBLE_RASTER_HISTOGRAMS);
    }

    /**
     * Return raster participants for click coverage and paired-cell highlighting.
     *
     * Ordinary visible-layer mode uses the top two rasters in map order. Detached Catalog
     * analysis uses its active raster without consulting rendering state. In
     * 2D mode the current axis assignment, including a swap, defines order and
     * badges without changing the Catalog identities passed to analysis. Ordinary
     * mode uses these identities only to decide whether to open a histogram.
     *
     * @return {import("./point-samples.js").RasterPointSampleParticipant[]} Zero, one, or two raster participants.
     */
    function rasterPointSampleParticipants() {
        if (bivariateMode.active) {
            const candidates = getBivariatePairCandidates();
            if (candidates === null) {
                return [];
            }
            return [
                { ...candidates.xCandidate, axis: "X" },
                { ...candidates.yCandidate, axis: "Y" },
            ];
        }
        if (followsVisibleLayers) {
            return allVisibleRasterRecords().filter(({state}) => state.item.capabilities?.pixels !== false).slice(0, 2).map(({ entry, state }) => ({
                key: entry.key,
                label: entry.label,
                item: state.item,
                axis: null,
            }));
        }
        if (activeRasterItem === null || activeLayerKey === null) {
            return [];
        }
        return [{
            key: activeLayerKey,
            label: mapLayers.getRecord(activeLayerKey)?.entry.label ?? getRasterDisplayName(activeRasterItem),
            item: activeRasterItem,
            axis: null,
        }];
    }

    /**
     * Decide whether to offer a histogram at a map position for preview or placement.
     * Ordinary visible-layer mode considers every visible raster extent; 2D
     * mode and detached Catalog analysis retain their click participants.
     * This presentation decision does not restrict backend pixel requests.
     *
     * @param {{longitude:number,latitude:number}} position Canonical point.
     * @return {boolean} Whether any published extent covers the point, or a
     * participant has no retained renderer.
     */
    function shouldOpenRasterHistogram(position) {
        if (followsVisibleLayers && !bivariateMode.active) {
            return allVisibleRasterRecords().some(({state}) => state.item.capabilities?.statistics !== false &&
                publishedBoundsContainPosition(state.publishedRaster.bbox, position));
        }
        return rasterPointSampleParticipants().some(({ key }) => {
            const record = mapLayers.getRecord(key);
            return record === null || publishedBoundsContainPosition(
                record.state.publishedRaster.bbox,
                position
            );
        });
    }

    /** Return retained axis copies missing from the visible statistics candidates.
     * A hidden copy keeps its role. Removing it or changing it to categories
     * still makes that axis available for another continuous raster.
     * @return {ReturnType<typeof createLayerSession>[]} Hidden raster sessions in X/Y order.
     */
    function hiddenComparisonLayers() {
        if (!followsVisibleLayers || !bivariateMode.active) return [];
        return [bivariateMode.xKey, bivariateMode.yKey]
            .map(key => mapLayers.getRecord(key))
            .filter(record => record && !record.entry.visible && record.adapter === rasterMapLayerAdapter &&
                record.state.item.capabilities?.statistics !== false && record.state.appearanceMode !== "categorical" &&
                !bivariateCandidates.includes(record.state))
            .map(record => record.state);
    }

    /** Keep selected axes, including hidden copies, and fill missing positions in map order.
     * @return {string[]} Distinct continuous layer keys in X/Y order, or an empty list without a pair.
     */
    function comparisonAxisKeys() {
        const eligible = [...bivariateCandidates, ...hiddenComparisonLayers()]
            .filter(layer => layer.appearanceMode !== "categorical").map(layer => layer.key);
        if (eligible.length < 2) return [];
        const [x, y] = bivariateMode.active ? [bivariateMode.xKey, bivariateMode.yKey] : preferredAxisKeys ?? [];
        const horizontal = eligible.includes(x) ? x : eligible.find(key => key !== y);
        const vertical = eligible.includes(y) ? y : eligible.find(key => key !== horizontal);
        return [horizontal, vertical];
    }

    /** Replace the active pair for the same sample area and discard work for its previous rasters.
     * @param {string[]} keys New continuous layer keys in X/Y order.
     * @return {void}
     */
    function changeBivariatePair(keys) {
        cancelBivariateStyleUpdate();
        pairedStatisticsController.clear();
        bivariateStatistics = null;
        if (styleEditingEnabled) restoreOrdinaryRasterPresentation([bivariateMode.xKey, bivariateMode.yKey]);
        bivariatePercentiles.clear();
        bivariateMode.enter(keys);
        if (styleEditingEnabled) onBivariateRenderingChange(getBivariatePairCandidates() ? keys : null);
        applyBivariatePresentation();
        pointSamplesController.synchronize(rasterPointSampleParticipants());
        void requestBivariateStatistics();
    }

    /** Keep the chosen comparison through visibility, name and order changes.
     * Pause on a hidden axis, retaining the last completed sample and zoom.
     * Resume an interrupted request only when both copies are visible again.
     * @return {void}
     */
    function syncVisibleLayers() {
        if (clearing) return;
        let pairLabelsChanged = false;
        for (const {entry, state, adapter} of mapLayers.retainedRecords) {
            if (adapter !== rasterMapLayerAdapter) continue;
            if (bivariateMode.contains(entry.key) && state.label !== entry.label) pairLabelsChanged = true;
            state.label = entry.label;
        }
        const wasPaused = bivariateMode.active && getBivariatePairCandidates() === null;
        followsVisibleLayers = true;
        bivariateCandidates = visibleStatisticsRecords().map(record => record.state);
        let pairChanged = false;
        if (bivariateMode.active) {
            const keys = comparisonAxisKeys();
            if (!keys.length) {
                leaveBivariateMode(null, false);
            } else if (keys[0] !== bivariateMode.xKey || keys[1] !== bivariateMode.yKey) {
                changeBivariatePair(keys);
                pairChanged = true;
            } else if (getBivariatePairCandidates() === null) {
                if (!wasPaused) {
                    cancelBivariateStyleUpdate();
                    pairedStatisticsController.clear();
                    if (styleEditingEnabled) {
                        restoreOrdinaryRasterPresentation(keys);
                        onBivariateRenderingChange(null);
                    }
                    pairChanged = true;
                }
            } else if (wasPaused) {
                if (styleEditingEnabled) onBivariateRenderingChange(keys);
                applyBivariatePresentation();
                if (!bivariateStatistics) void requestBivariateStatistics();
                renderRasterSamplingAreaControls();
                pairChanged = true;
            } else if (pairLabelsChanged) {
                const presentation = getBivariatePresentation();
                controlsView.renderBivariateMode?.({active: true, ...presentation});
                if (bivariateStatistics) controlsView.renderPairedStatistics?.(bivariateStatistics, presentation);
            }
        }
        const records = visibleRasterRecords();
        if (rasterCursorPosition !== null) {
            cursorSamplesController.synchronize(
                rasterCursorSampleParticipants()
            );
        }
        const analyzedKeys = new Set(records.map(({ entry }) => entry.key));
        for (const record of mapLayers.retainedRecords) {
            if (
                record.adapter === rasterMapLayerAdapter &&
                !analyzedKeys.has(record.entry.key)
            ) cancelLayerHistogramRequest(record.state);
        }
        const signature = JSON.stringify(records.map(
            /**
             * Extract identity while preserving top-first histogram order.
             * @param {{entry:Object}} record Visible raster record.
             * @return {string} Stable retained raster key.
             */
            ({ entry }) => entry.key
        ));
        // Keep the ordinary analysis session on the first layer even when neither axis uses it.
        const primaryKey = bivariateCandidates[0]?.key ?? null;
        const primaryIsRetained = mapLayers.getRecord(primaryKey) !== null;
        if (!pairChanged && signature === visibleHistogramSignature && activeLayerKey === primaryKey &&
            (!primaryIsRetained || mapLayers.activeKey === primaryKey)) {
            renderLayerHistogramSummaries();
            pointSamplesController.synchronize(rasterPointSampleParticipants());
            if (primaryKey !== null) controlsView.setActiveLayer(bivariateCandidates[0].label);
            renderBivariateAvailability();
            refreshStyle();
            return;
        }
        visibleHistogramSignature = signature;
        rasterSampleWindowController.clearPreview();
        if (primaryKey !== activeLayerKey ||
            (primaryIsRetained && mapLayers.activeKey !== primaryKey)) {
            deactivateActiveLayer();
            analysisRasterSession = null;
            if (primaryIsRetained) mapLayers.activate(primaryKey);
            else {
                controlsView.setControlsVisible(false);
                controlsView.clearStatistics();
            }
        }
        if (!bivariateMode.active && !pendingVectorSelection) {
            for (const { entry, state } of records) {
                // A restored box or polygon can already have a histogram when its initial estimate was canceled.
                if (hasSelectedRasterSamplingArea(state.analysis)) requestInitialRasterRange(state);
                if (entry.key !== activeLayerKey && getLayerHistogramPresentation(state).state === "idle") {
                    const area = currentRasterSamplingArea();
                    setHistogramSamplingArea(state.analysis, area);
                    void requireLayerHistogramController(state).activate(state.item, area);
                }
            }
        }
        renderLayerHistogramSummaries();
        pointSamplesController.synchronize(rasterPointSampleParticipants());
        renderBivariateAvailability();
        refreshStyle();
        if (pairChanged) renderLayerStack();
    }

    /**
     * Check whether the source reader excluded this layer from the sampling box.
     * @param {Object} session Retained raster with its current sampling result.
     * @return {boolean} Whether to omit its automatic histogram card.
     */
    function isOutsideHistogramBox(session) {
        const error = session.analysis.selectedRasterStatisticsError;
        return followsVisibleLayers && session.analysis.selectedRasterBounds !== null &&
            error instanceof RasterAnalysisRequestError &&
            error.code === "sampling_box_outside_raster";
    }

    /** Return the retained rasters participating in the histogram, in map order.
     * @return {Object[]} Visible participants when following the map, otherwise all retained rasters.
     */
    function retainedHistogramRecords() {
        return followsVisibleLayers ? visibleRasterRecords()
            : mapLayers.retainedRecords.filter(({ adapter }) => adapter === rasterMapLayerAdapter);
    }

    /**
     * Render applicable histogram cards in layer order and identify a box
     * that missed every participating raster.
     *
     * @return {void}
     */
    function renderLayerHistogramSummaries() {
        if (pendingVectorSelection) {
            controlsView.renderLayerHistograms([], null);
            onHistogramChange(null);
            return;
        }
        const records = retainedHistogramRecords();
        const summaries = records.filter(({ state }) => !isOutsideHistogramBox(state))
            .map(({ state }) => buildLayerHistogramSummary(state));
        const activeRetainedKey = summaries.some(
            /**
             * Check whether active analysis appears among the displayed summaries.
             * @param {{key:string}} summary Histogram view model.
             * @return {boolean} Whether this summary owns active analysis.
             */
            ({ key }) => key === activeLayerKey
        )
            ? activeLayerKey
            : null;
        const allOutsideBox = records.length > 0 && summaries.length === 0;
        const omitted = followsVisibleLayers && !bivariateMode.active ?
            Math.max(0, visibleStatisticsRecords().length - MAXIMUM_VISIBLE_RASTER_HISTOGRAMS) : 0;
        controlsView.renderLayerHistograms(summaries, activeRetainedKey, allOutsideBox, omitted);
        publishHistogramPresentation();
    }

    /** Report activity for the Histograms button and the source and area for its dock context.
     * @return {void}
     */
    function publishHistogramPresentation() {
        if (pendingVectorSelection || (bivariateMode.active && getBivariatePairCandidates() === null)) {
            onHistogramChange(null);
            return;
        }
        const detached = activeDetachedRasterSession();
        const sessions = detached ? [detached] : followsVisibleLayers
            ? visibleRasterRecords().map(record => record.state)
            : activeLayerKey === null ? [] : [mapLayers.getRecord(activeLayerKey)?.state].filter(Boolean);
        if (sessions.length === 0) { onHistogramChange(null); return; }
        const states = bivariateMode.active ? [pairedHistogramState] : sessions
            .filter(session => !isOutsideHistogramBox(session))
            .map(session => getLayerHistogramPresentation(session).state);
        const loading = rasterSampleWindowResizeTimeout !== null ||
            states.some(state => state === "loading" || state === "idle");
        const state = loading ? "loading" : states.includes("error") ? "error" : "ready";
        const selection = bivariateMode.active ? bivariatePolygonSampling : rasterAnalysis.selectedPolygonSampling;
        const scope = bivariateMode.active
            ? selection ? selection.scopeLabel : bivariateSelectedBounds ? "Sampling box · 2D comparison" : "Whole overlap · 2D comparison"
            : getLayerHistogramPresentation(sessions[0]).scope;
        const visibleCount = followsVisibleLayers ? allVisibleRasterRecords().length : sessions.length;
        const topPair = !bivariateMode.active || bivariateCandidates.slice(0, 2).every(layer => bivariateMode.contains(layer.key));
        const participation = visibleCount > sessions.length
            ? `${topPair ? "Top " : ""}${sessions.length} of ${visibleCount} visible rasters`
            : sessions.length === 1 ? sessions[0].label : `${sessions.length} raster layers`;
        onHistogramChange(Object.freeze({state, source: participation, scope}));
    }

    /**
     * Select a raster histogram's area and discard the previous area's result.
     * The individual histogram can then be requested immediately or after leaving 2D.
     *
     * @param {RasterAnalysisState} analysis Raster session whose individual histogram will use the area.
     * @param {Readonly<Object>} samplingArea Validated sampling-area union.
     * @return {void}
     */
    function setHistogramSamplingArea(analysis, samplingArea) {
        if (samplingArea.kind === "wholeRaster") {
            analysis.selectedRasterBounds = null;
            analysis.selectedPolygonSampling = null;
            analysis.selectedRasterCenter = null;
            analysis.selectedRasterWindowSizeKm = null;
            analysis.selectedRasterStatistics = null;
            analysis.selectedRasterStatisticsState = "idle";
            analysis.selectedRasterStatisticsError = null;
            return;
        }
        analysis.selectedRasterBounds = samplingArea.kind === "samplingBox"
            ? samplingBoxBounds(samplingArea.samplingBox)
            : samplingArea.kind === "selectedArea" ? samplingArea.selectedBounds : null;
        analysis.selectedPolygonSampling = ["catalogSelection", "polygonArea"].includes(samplingArea.kind)
            ? rasterAnalysis.selectedPolygonSampling
            : null;
        analysis.selectedRasterCenter = samplingArea.kind === "samplingBox"
            ? samplingArea.samplingBox.center
            : null;
        analysis.selectedRasterWindowSizeKm = samplingArea.kind === "samplingBox"
            ? samplingArea.samplingBox.sideLengthKm
            : null;
        analysis.selectedRasterStatistics = null;
        analysis.selectedRasterStatisticsState = "idle";
        analysis.selectedRasterStatisticsError = null;
        analysis.rasterStatisticsIsApplicable = false;
    }

    /**
     * Mark one raster's requested scope as loading without discarding prior data.
     *
     * @param {RasterAnalysisState} analysis Authoritative per-raster state.
     * @param {"wholeRaster"|"selectedArea"|"samplingBox"|"catalogSelection"|"polygonArea"} scope Requested scope.
     * @return {void}
     */
    function markRasterStatisticsLoading(analysis, scope) {
        analysis.histogramFilter?.request.abort();
        if (scope === "wholeRaster") {
            analysis.wholeRasterStatisticsState = "loading";
            analysis.wholeRasterStatisticsError = null;
        } else {
            analysis.selectedRasterStatisticsState = "loading";
            analysis.selectedRasterStatisticsError = null;
        }
    }

    /**
     * Cache a successful result in its whole-raster or selected-area scope.
     *
     * @param {RasterAnalysisState} analysis Authoritative per-raster state.
     * @param {Object} statistics Validated current response.
     * @param {"wholeRaster"|"selectedArea"|"samplingBox"|"catalogSelection"|"polygonArea"} scope Response scope.
     * @return {void}
     */
    function storeRasterStatisticsResult(analysis, statistics, scope) {
        if (scope === "wholeRaster") {
            analysis.wholeRasterStatistics = statistics;
            analysis.wholeRasterStatisticsState = "ready";
            analysis.wholeRasterStatisticsError = null;
        } else {
            analysis.selectedRasterStatistics = statistics;
            analysis.selectedRasterStatisticsState = "ready";
            analysis.selectedRasterStatisticsError = null;
        }
    }

    /**
     * Retain a scope's request failure without erasing its previous result.
     *
     * @param {RasterAnalysisState} analysis Authoritative per-raster state.
     * @param {Error} error Current non-abort request failure.
     * @param {"wholeRaster"|"selectedArea"|"samplingBox"|"catalogSelection"|"polygonArea"} scope Failed scope.
     * @return {void}
     */
    function storeRasterStatisticsError(analysis, error, scope) {
        if (scope === "wholeRaster") {
            analysis.wholeRasterStatisticsState = "error";
            analysis.wholeRasterStatisticsError = error;
        } else {
            analysis.selectedRasterStatisticsState = "error";
            analysis.selectedRasterStatisticsError = error;
        }
    }

    /**
     * Store an inactive retained session's successful statistics response.
     *
     * @param {Object} session Retained raster session.
     * @param {Object} statistics Validated statistics response.
     * @param {Readonly<Object>} samplingArea Request sampling area.
     * @return {void}
     */
    function storeLayerHistogramResult(session, statistics, samplingArea) {
        storeRasterStatisticsResult(session.analysis, statistics, samplingArea.kind);
        session.analysis.rasterStatistics = statistics;
        session.analysis.rasterStatisticsLayerLabel = session.analysis.selectedPolygonSampling?.layerLabel ?? null;
        session.analysis.rasterStatisticsIsApplicable = true;
        restoreHistogramFilter(session, statistics);
        session.histogramPercentileError = "";
        if (samplingArea.kind === "wholeRaster") {
            const rangeChanged = initializeRasterRange(session, statistics);
            if (rangeChanged && editingLayerKey === session.key) {
                controlsView.setStyle(session.rasterStyle, session.paletteName, session.stylePercentiles);
            }
        }
        scheduleHistogramStyleUpdate(session);
        renderLayerStack();
        if (editingLayerKey === session.key) refreshStyle();
    }

    /**
     * Store an inactive retained session's independent statistics failure.
     *
     * @param {Object} session Retained raster session.
     * @param {Error} error Current non-abort request failure.
     * @param {Readonly<Object>} samplingArea Request sampling area.
     * @return {void}
     */
    function storeLayerHistogramError(session, error, samplingArea) {
        storeRasterStatisticsError(session.analysis, error, samplingArea.kind);
        session.analysis.rasterStatisticsIsApplicable = false;
        renderLayerStack();
        if (editingLayerKey === session.key) refreshStyle();
    }

    /**
     * Return a request controller dedicated to one inactive layer summary.
     *
     * @param {Object} session Retained raster session.
     * @return {RasterStatisticsController} Independent stale-safe controller.
     */
    function requireLayerHistogramController(session) {
        session.layerHistogramController ??= new RasterStatisticsController(
            /** Load this view's numeric categories even when another view shares its source.
             * @param {Object} item Original raster source.
             * @param {Object} area Requested sampling area.
             * @param {AbortSignal} signal Cancellation for this view's request.
             * @return {Promise<Object>} Statistics for this view's classification.
             */
            (item, area, signal) => loadStatisticsWithRetry(item, area, signal, session),
            /**
             * Mark this inactive session's requested scope busy and inapplicable.
             *
             * @param {Object} _ Requested Item; the captured session owns identity.
             * @param {Object} samplingArea Normalized whole-raster, bounds, or polygon selection area.
             * @return {void}
             */
            (_, samplingArea) => {
                markRasterStatisticsLoading(session.analysis, samplingArea.kind);
                session.analysis.rasterStatisticsIsApplicable = false;
                renderLayerStack();
                if (editingLayerKey === session.key) refreshStyle();
            },
            /**
             * Store a current response in the captured inactive raster session.
             *
             * @param {Object} statistics Validated statistics response.
             * @param {Object} item Original source retained for subsequent histogram windows.
             * @param {Object} samplingArea Normalized area used for this response.
             * @return {void}
             */
            (statistics, item, samplingArea) => {
                histogramSampleRequests.set(statistics, {item, area: samplingArea});
                storeLayerHistogramResult(session, statistics, samplingArea);
            },
            /**
             * Store a current failure in the captured inactive raster session.
             *
             * @param {Error} error Non-abort statistics request failure.
             * @param {Object} _ Requested Item; the captured session owns identity.
             * @param {Object} samplingArea Normalized area of the failed request.
             * @return {void}
             */
            (error, _, samplingArea) => {
                storeLayerHistogramError(session, error, samplingArea);
            }
        );
        return session.layerHistogramController;
    }

    /**
     * Stop a background histogram, retaining the color estimate when the layer becomes active.
     * @param {Object} session Retained raster interaction state.
     * @param {boolean} [activating=false] Whether the active controller is taking over the same layer.
     * @return {void}
     */
    function cancelLayerHistogramRequest(session, activating = false) {
        session.layerHistogramController?.clear();
        if (!activating) cancelInitialRasterRange(session);
        resetPendingRasterStatisticsState(session.analysis);
    }

    /**
     * Refresh inactive retained rasters for one explicit histogram area.
     *
     * The active raster continues through the existing shared controller so
     * detailed status, retries, and percentile applicability remain unchanged.
     * Hidden records are skipped when following visible-layer analysis.
     *
     * @param {Readonly<Object>} samplingArea Validated sampling-area union.
     * @param {boolean} [onlyMissing=false] Resume canceled work without replacing ready results.
     * @return {void}
     */
    function refreshRetainedLayerHistograms(samplingArea, onlyMissing = false) {
        if (pendingVectorSelection) return;
        refreshActiveSessionPresentation();
        for (const record of retainedHistogramRecords()) {
            if (record.entry.key === activeLayerKey) continue;
            const session = record.state;
            if (onlyMissing && getLayerHistogramPresentation(session).state !== "idle") continue;
            setHistogramSamplingArea(session.analysis, samplingArea);
            void requireLayerHistogramController(session).activate(
                session.item,
                samplingArea
            );
        }
    }

    /** Build a captured box or retain an explicit rectangle's existing meaning.
     * @param {Object|null} bounds Geographic read-window envelope.
     * @param {Readonly<{longitude:number,latitude:number}>|null} center Original box center, absent for a rectangle.
     * @param {number|null} size Captured box side length, absent for a rectangle.
     * @return {Readonly<Object>|null} Normalized descriptor, or null without a selection.
     */
    function samplingAreaForWindow(bounds, center, size) {
        if (bounds === null) return null;
        return normalizeRasterSamplingArea(center !== null && size !== null
            ? {kind: "samplingBox", samplingBox: {center, sideLengthKm: size}}
            : {kind: "selectedArea", selectedBounds: bounds});
    }

    /** Restore the presented descriptor without replacing a box by its envelope.
     * @param {Object} bounds Geographic read-window envelope to display.
     * @return {void}
     */
    function restoreRasterSampleWindow(bounds) {
        const [, size, center] = getPresentedSampleWindow();
        rasterSampleWindowController.restoreSelection(bounds,
            center !== null && size !== null ? {center, sideLengthKm: size} : null);
    }

    /**
     * Return the normalized area selected by the parent viewer.
     *
     * @return {Readonly<Object>} Strict whole-raster, rectangle, geodesic box or polygon area.
     */
    function currentRasterSamplingArea() {
        if (rasterAnalysis.selectedPolygonSampling !== null) {
            return rasterAnalysis.selectedPolygonSampling.area;
        }
        if (rasterAnalysis.selectedRasterBounds !== null) {
            return samplingAreaForWindow(rasterAnalysis.selectedRasterBounds,
                rasterAnalysis.selectedRasterCenter,rasterAnalysis.selectedRasterWindowSizeKm);
        }
        return WHOLE_RASTER_SAMPLING_AREA;
    }

    /**
     * Snapshot the presented area or a named 1D raster's area without reading results.
     * Whole-raster/overlap sampling deliberately has no clip selection.
     * @param {string|null} [key=null] Optional 1D session key.
     * @param {"presented"|"1d"|"2d"} [mode="presented"] Selection owner.
     * @return {Readonly<Object>|null} Frozen rectangle, geodesic box or polygon area, or no explicit area.
     */
    function getSelectedArea(key = null, mode = "presented") {
        if (pendingVectorSelection) return null;
        if (invalidVectorSamplingId && (bivariateMode.active ? bivariatePolygonSampling : rasterAnalysis.selectedPolygonSampling)?.id === invalidVectorSamplingId) return null;
        if (mode === "2d" || (mode === "presented" && bivariateMode.active)) {
            if (bivariatePolygonSampling) return bivariatePolygonSampling.area;
            return samplingAreaForWindow(bivariateSelectedBounds,bivariateSelectedCenter,bivariateSelectedWindowSizeKm);
        }
        const analysis = key === null || key === activeLayerKey
            ? rasterAnalysis : getBivariateCandidateSession(key)?.analysis;
        if (!analysis) return null;
        if (analysis.selectedPolygonSampling) return analysis.selectedPolygonSampling.area;
        return samplingAreaForWindow(analysis.selectedRasterBounds,analysis.selectedRasterCenter,analysis.selectedRasterWindowSizeKm);
    }

    /**
     * Release cancelled loading markers while preserving completed results.
     *
     * @param {RasterAnalysisState} [analysis=rasterAnalysis] Cancelled raster state.
     * @return {void}
     */
    function resetPendingRasterStatisticsState(analysis = rasterAnalysis) {
        if (analysis.wholeRasterStatisticsState === "loading") {
            analysis.wholeRasterStatisticsState = "idle";
        }
        if (analysis.selectedRasterStatisticsState === "loading") {
            analysis.selectedRasterStatisticsState = "idle";
        }
    }

    /**
     * Return whether bounds or polygons own the displayed histogram.
     * @param {RasterAnalysisState} [analysis=rasterAnalysis] Layer to check, defaulting to the active raster.
     * @return {boolean} Whether the histogram covers a selected area.
     */
    function hasSelectedRasterSamplingArea(analysis = rasterAnalysis) {
        return analysis.selectedRasterBounds !== null || analysis.selectedPolygonSampling !== null;
    }

    /**
     * Return the active sampling-area discriminator for control presentation.
     *
     * @return {"wholeRaster"|"selectedArea"|"catalogSelection"|"polygonArea"} Active
     * mode.
     */
    function getRasterSamplingAreaMode() {
        if (rasterAnalysis.selectedPolygonSampling !== null) {
            return rasterAnalysis.selectedPolygonSampling.area.kind;
        }
        return rasterAnalysis.selectedRasterBounds === null ? "wholeRaster" : "selectedArea";
    }

    /**
     * Return the sampling window presented by the current histogram mode.
     *
     * @return {[Object|null,number|null,Object|null]} Bounds, committed side length,
     * and original WGS 84 click coordinates.
     */
    function getPresentedSampleWindow() {
        if (pendingVectorSelection) return [null, null, null];
        return bivariateMode.active
            ? [bivariateSelectedBounds, bivariateSelectedWindowSizeKm, bivariateSelectedCenter]
            : [rasterAnalysis.selectedRasterBounds, rasterAnalysis.selectedRasterWindowSizeKm, rasterAnalysis.selectedRasterCenter];
    }

    /** Preserve an active vector area when adding a raster. @return {Object|null} Initial area. */
    function initialPolygonSamplingArea() {
        const area = bivariateMode.active ? bivariatePolygonSampling : rasterAnalysis.selectedPolygonSampling;
        return area;
    }

    /** Return whether box sampling can offer a first sample from a visible raster.
     * @return {boolean} True until a box is placed, except while drawing or using another sample area or tool.
     */
    function canOfferFirstSample() {
        return histogramBoxAvailable && !hasPlacedSamplingBox && firstSampleHintEnabled && pointerInspectionEnabled && samplingBoxPointerEnabled && !pendingVectorSelection &&
            initialPolygonSamplingArea() === null && activeRasterItem?.capabilities?.statistics !== false &&
            mapLayers.getRecord(activeLayerKey)?.entry.visible === true;
    }

    /** Synchronize the on-map invitation and remove an idle preview that no longer applies.
     * @return {void}
     */
    function updateFirstSampleHint() {
        const offer = canOfferFirstSample();
        controlsView.setFirstSampleHintVisible(offer);
        if (!offer && !explicitBoxPlacement && !controlsView.isSamplingBoxSelected()) rasterSampleWindowController.clearPreview();
    }

    /** Synchronize histogram-area choices with lifecycle state.
     * @param {Readonly<Object>|null} [invalidatedArea=null] Area whose removal prompted this update.
     * @return {void}
     */
    function renderRasterSamplingAreaControls(invalidatedArea = null) {
        onSamplingAreaChange(getSelectedArea(), {waitingForPolygons: pendingVectorSelection, invalidatedArea});
        updateFirstSampleHint();
        if (pendingVectorSelection) {
            controlsView.setSamplingAreaMode("vector", "Polygon layer");
            renderRasterSampleWindowGuidance("");
            return;
        }
        const samplingMode = getRasterSamplingAreaMode();
        const [presentedBounds, presentedWindowSizeKm] = getPresentedSampleWindow();
        const presentedMode = !canUseRasterMapInteractions()
            ? "none"
            : bivariateMode.active
                ? (bivariatePolygonSampling?.area.kind ?? (presentedBounds === null ? "wholeRaster" : "selectedArea"))
                : samplingMode;
        const presentedSelection = bivariateMode.active ? bivariatePolygonSampling : rasterAnalysis.selectedPolygonSampling;
        const samplingLabel = presentedSelection?.id === invalidVectorSamplingId ? "Polygon selection changed · choose a sample area" : presentedMode === "selectedArea"
            ? presentedWindowSizeKm === null
                ? "Sampling box"
                : `Sampling box · ${presentedWindowSizeKm} × ${presentedWindowSizeKm} km`
            : ["catalogSelection", "polygonArea"].includes(presentedMode)
                ? presentedSelection.scopeLabel
                : presentedMode === "none"
                    ? "No raster selected"
                : bivariateMode.active
                    ? "Whole overlap"
                    : "Entire raster";
        const vectorSelected = presentedSelection && (presentedSelection.id === vectorSelection?.id || presentedSelection.id === invalidVectorSamplingId);
        controlsView.setSamplingAreaMode(vectorSelected ? "vector" : presentedMode, samplingLabel);
    }

    /**
     * Return whether the current analysis target can receive map inputs.
     *
     * Renderer visibility is presentation-only. The basemap remains available
     * for bounds selection and pixel positions with WMS, adaptive detail, or
     * no renderer.
     *
     * @return {boolean} Whether an ordered pair or one raster owns map input.
     */
    function canUseRasterMapInteractions() {
        return bivariateMode.active
            ? getBivariatePairCandidates() !== null
            : activeRasterItem !== null;
    }

    /**
     * Return the two available analysis sources currently assigned to X and Y.
     *
     * @return {{xCandidate:Object,yCandidate:Object}|null} Current pair or
     * null when the comparison is inactive, paused or missing either source.
     */
    function getBivariatePairCandidates() {
        if (!bivariateMode.active) return null;
        const xCandidate = bivariateCandidates.find(
            /**
             * Locate the current X-axis candidate by stable identity.
             * @param {Object} candidate Remembered paired-analysis candidate.
             * @return {boolean} Whether its key owns the X axis.
             */
            (candidate) => candidate.key === bivariateMode.xKey
        );
        const yCandidate = bivariateCandidates.find(
            /**
             * Locate the current Y-axis candidate by stable identity.
             * @param {Object} candidate Remembered paired-analysis candidate.
             * @return {boolean} Whether its key owns the Y axis.
             */
            (candidate) => candidate.key === bivariateMode.yKey
        );
        return xCandidate === undefined || yCandidate === undefined
            ? null
            : { xCandidate, yCandidate };
    }

    /**
     * Build the single presentation contract shared by map, legend, histogram,
     * and exact click values.
     *
     * @return {{paletteName:string,xLabel:string,yLabel:string,xUnit:string,yUnit:string,
     * xStyle:import("./style.js").RasterStyle,yStyle:import("./style.js").RasterStyle,xItem:Object,yItem:Object}}
     * Source items, labels, display units and coordinated styles in the current X/Y order.
     * @throws {Error} If either paired candidate is no longer available.
     */
    function getBivariatePresentation() {
        const candidates = getBivariatePairCandidates();
        if (candidates === null) {
            throw new Error("Bivariate raster pair is no longer available.");
        }
        const axisStyles = getBivariateAxisStyles(
            bivariateMode.paletteName,
            { ...candidates.xCandidate.rasterStyle, ...bivariateMode.getRange(bivariateMode.xKey) },
            { ...candidates.yCandidate.rasterStyle, ...bivariateMode.getRange(bivariateMode.yKey) }
        );
        return {
            paletteName: bivariateMode.paletteName,
            xLabel: mapLayers.getRecord(candidates.xCandidate.key)?.entry.label ?? candidates.xCandidate.label,
            yLabel: mapLayers.getRecord(candidates.yCandidate.key)?.entry.label ?? candidates.yCandidate.label,
            xUnit: getRasterBandDisplayUnit(candidates.xCandidate.item),
            yUnit: getRasterBandDisplayUnit(candidates.yCandidate.item),
            xStyle: axisStyles.xStyle,
            yStyle: axisStyles.yStyle,
            xItem: candidates.xCandidate.item,
            yItem: candidates.yCandidate.item,
        };
    }

    /**
     * Return the paired request area from the current polygon or window selection.
     *
     * @return {Object} Whole overlap, selected bounds, geodesic box or polygon area.
     */
    function currentBivariateSamplingArea() {
        if (bivariatePolygonSampling) return bivariatePolygonSampling.area;
        return samplingAreaForWindow(bivariateSelectedBounds,bivariateSelectedCenter,bivariateSelectedWindowSizeKm)
            ?? WHOLE_RASTER_OVERLAP_SAMPLING_AREA;
    }

    /**
     * Present current bivariate eligibility or a transition-specific message.
     *
     * @param {string|null} [message=null] Optional transition guidance.
     * @return {void}
     */
    function renderBivariateAvailability(message = null) {
        const keys = comparisonAxisKeys();
        const hidden = hiddenComparisonLayers();
        const choices = [...bivariateCandidates, ...hidden].map(layer => ({
            key: layer.key, label: layer.label, unit: getRasterBandDisplayUnit(layer.item),
            categorical: layer.appearanceMode === "categorical",
            hidden: hidden.includes(layer),
        }));
        let guidance = message ?? (!keys.length
            ? "Show two continuous rasters in Map layers to compare them in 2D."
            : !styleEditingEnabled
                ? "Choose a raster for each axis. The map keeps its published colors."
                : "Choose a raster for each axis. The map combines their colors at full opacity and temporarily hides other layers.");
        if (hidden.length === 2) {
            guidance = "Both axis layers are hidden. Show them to resume the comparison.";
        } else if (hidden.length) {
            const axis = hidden[0].key === bivariateMode.xKey ? "X" : "Y";
            const action = choices.some(layer => !layer.categorical && !keys.includes(layer.key))
                ? "Show it or choose another raster" : "Show it";
            guidance = `${axis} axis layer “${hidden[0].label}” is hidden. ${action} to resume the comparison.`;
        }
        controlsView.setBivariateAvailability?.(choices, keys, guidance);
    }

    /**
     * Present the paired histogram and apply coordinated colors to the map when styling is enabled.
     *
     * @return {void}
     */
    function applyBivariatePresentation() {
        const candidates = getBivariatePairCandidates();
        if (candidates === null) return;
        const presentation = getBivariatePresentation();
        if (styleEditingEnabled) renderBivariateMapColors(candidates, presentation);
        controlsView.renderBivariateMode?.({ active: true, ...presentation });
        updateBivariatePercentileValues();
        if (bivariateStatistics !== null) controlsView.renderPairedStatistics?.(bivariateStatistics, presentation);
    }

    /**
     * Apply coordinated ramps, full opacity and additive blending to the two rendered rasters.
     * @param {{xCandidate:Object,yCandidate:Object}} candidates Current ordered analysis sources.
     * @param {{xStyle:Object,yStyle:Object}} presentation Coordinated styles for the two axes.
     * @return {void}
     */
    function renderBivariateMapColors(candidates, presentation) {
        // Drawing order includes a retained raster while its next date is being published.
        const grids = mapLayers.retainedRecords
            .filter(({entry}) => bivariateMode.contains(entry.key) && mapLayers.isAttached(entry.key))
            .map(record => ({record, layer: mapLayers.getLeafletLayer(record.entry.key)}))
            .filter(({layer}) => layer?.getContainer?.());
        for (const [index, {record, layer}] of grids.entries()) {
            if (record.publication !== null) {
                const style = record.entry.key === candidates.xCandidate.key ? presentation.xStyle : presentation.yStyle;
                const environment = buildRasterStyleEnvironment(style);
                if (layer.wmsParams.env !== environment) setRasterWmsStyle(layer, {env: environment});
            }
            layer.setOpacity(1);
            setRasterLayerAdditiveBlend(layer, grids.length === 2 && index === 0);
        }
    }

    /**
     * Restore ordinary style, opacity and blending even for temporarily detached grids.
     *
     * @param {string[]} keys Retained raster keys to restore when available.
     * @return {void}
     */
    function restoreOrdinaryRasterPresentation(keys) {
        for (const key of keys) {
            const record = mapLayers.getRecord(key);
            const layer = mapLayers.getLeafletLayer(key);
            if (record === null || record.publication === null || layer === null) continue;
            setRasterWmsStyle(layer, rasterWmsParameters(sessionStyleDescriptor(record.state)));
            layer.setOpacity(record.entry.opacity);
            setRasterLayerAdditiveBlend(layer, false);
        }
    }

    /**
     * Request paired statistics for the current ordered roles and area.
     *
     * @return {Promise<Object|null>} Current result or null if unavailable or superseded.
     */
    async function requestBivariateStatistics() {
        if (!bivariateMode.active || pendingVectorSelection) return null;
        bivariateStatistics = null;
        controlsView.clearPairedStatistics?.();
        if (getBivariatePairCandidates() === null) return null;
        const presentation = getBivariatePresentation();
        return pairedStatisticsController.activate(
            {
                xItem: presentation.xItem,
                yItem: presentation.yItem,
            },
            currentBivariateSamplingArea()
        );
    }

    /**
     * Compare the selected axes over the current sampling area.
     *
     * @return {void}
     */
    function enterBivariateMode() {
        const keys = comparisonAxisKeys();
        if (!keys.length) {
            renderBivariateAvailability();
            controlsView.renderBivariateMode?.({ active: false });
            return;
        }
        if (rasterStyleCommitTimeout !== null) {
            commitRasterStyle();
        }
        cancelSampleWindowResize();
        refreshActiveSessionPresentation();
        bivariatePolygonSampling = rasterAnalysis.selectedPolygonSampling;
        bivariateSelectedBounds = rasterAnalysis.selectedRasterBounds === null
            ? null
            : { ...rasterAnalysis.selectedRasterBounds };
        bivariateSelectedCenter = rasterAnalysis.selectedRasterCenter;
        bivariateSelectedWindowSizeKm = rasterAnalysis.selectedRasterWindowSizeKm;
        rasterStatisticsController.clear();
        resetPendingRasterStatisticsState();
        refreshActiveSessionPresentation();
        for (const record of mapLayers.retainedRecords) {
            if (record.adapter === rasterMapLayerAdapter) cancelLayerHistogramRequest(record.state);
        }
        bivariatePercentiles.clear();
        bivariateMode.enter(keys);
        if (styleEditingEnabled) onBivariateRenderingChange(keys);
        controlsView.setAppearanceEnabled?.(false);
        controlsView.setUnivariateHistogramVisible?.(false);
        renderRasterSamplingAreaControls();
        showHistogramWorkspace();
        requestBivariateStatistics();
        applyBivariatePresentation();
        pointSamplesController.synchronize(rasterPointSampleParticipants());
        renderLayerStack();
        renderBivariateAvailability();
    }

    /**
     * Leave bivariate mode, restoring both retained ordinary presentations.
     *
     * @param {string|null} [message=null] Transition-specific guidance.
     * @param {boolean} [restoreAnalysis=true] Whether to resume single analysis.
     * @return {void}
     */
    function leaveBivariateMode(message = null, restoreAnalysis = true) {
        if (!bivariateMode.active) {
            renderBivariateAvailability(message);
            return;
        }
        cancelSampleWindowResize();
        const keys = [bivariateMode.xKey, bivariateMode.yKey];
        cancelBivariateStyleUpdate();
        bivariatePercentiles.clear();
        pairedStatisticsController.clear();
        pointSamplesController.synchronize([]);
        bivariateStatistics = null;
        if (styleEditingEnabled) restoreOrdinaryRasterPresentation(keys);
        preferredAxisKeys = followsVisibleLayers && comparisonAxisKeys().length ? keys : null;
        bivariateMode.leave();
        if (styleEditingEnabled) onBivariateRenderingChange(null);
        bivariateSelectedBounds = null;
        bivariateSelectedCenter = null;
        bivariateSelectedWindowSizeKm = null;
        controlsView.renderBivariateMode?.({ active: false });
        controlsView.clearPairedStatistics?.();
        controlsView.setAppearanceEnabled?.(styleEditingEnabled);
        controlsView.setUnivariateHistogramVisible?.(true);
        renderRasterSamplingAreaControls();
        renderRasterSampleWindowGuidance("");
        rasterSampleWindowController.clearSelection();
        if (!pendingVectorSelection && rasterAnalysis.selectedRasterBounds !== null) {
            restoreRasterSampleWindow(
                rasterAnalysis.selectedRasterBounds
            );
        }
        if (restoreAnalysis && activeRasterItem !== null) {
            restoreActiveLayerStatistics();
            refreshRetainedLayerHistograms(currentRasterSamplingArea(), true);
        } else if (restoreAnalysis) {
            rasterSampleWindowController.clear();
            controlsView.setControlsVisible(false);
        }
        renderLayerStack();
        renderBivariateAvailability(message);
    }

    /** Feature-owned adapter consumed by the neutral map-layer controller. */
    const rasterMapLayerAdapter = {
        /** Fit a non-catalog raster to its source extent. @param {Object} record Raster record. @return {void} */
        zoom(record) {
            const [west, south, east, north] = record.state.item.bbox;
            leafletMap.fitBounds([[south, west], [north, east]], {maxZoom: 15});
        },
        /** Open source details through composition. @param {Object} record Raster record. @return {void} */
        info: record => record.state.lifecycle?.info(),
        /** Copy source lifetime identity and shared appearance for authorized Undo.
         * @param {Object} record Raster record. @return {Object} Source owner's restoration descriptor.
         */
        copyLayerForUndo: record => record.state.temporal ? {kind: "temporal", layer: exportTemporal(record)} :
            record.state.lifecycle.copy(rasterMapLayerAdapter.exportSavedState(record)),
        tileErrorMessage: "Map tiles could not be rendered.",
        label: getRasterDisplayName,
        publish: publishRaster,
        /**
         * Create raster control state, preserving matching original-source analysis.
         *
         * @param {Object} context Neutral controller's publication context.
         * @param {Object} context.entry Stable stack entry and display label.
         * @param {Object} [context.publication] Catalog GeoServer publication response.
         * @param {Object} [context.item] Catalog raster Item being retained.
         * @param {Object} [context.source] Non-catalog raster descriptor, lifecycle callbacks and optional appearance.
         * @return {Object} New raster session with any prior interaction state.
         */
        createState({ entry, publication, item, source }) {
            item ??= source.raster;
            const analysisSession = matchingAnalysisSession(item);
            if (analysisSession !== null) {
                refreshActiveSessionPresentation();
            }
            const session = createLayerSession(entry, item, publication ?? {bbox: item.bbox});
            session.lifecycle = source?.lifecycle ?? null;
            session.temporal = source?.temporal ?? null;
            if (source?.appearance) {
                const appearance = normalizeRasterAppearanceState(source.appearance);
                session.appearanceMode = appearance.mode; session.categoricalStyle = appearance.categorical;
                session.rasterStyle = appearance.continuous.definition; session.paletteName = appearance.continuous.paletteName;
                session.rasterStyleWasEdited = appearance.continuous.styleWasEdited;
                session.hasSavedAppearance = true;
            }
            if (analysisSession !== null) {
                adoptRasterInteractionState(session, analysisSession);
                session.analysis = { ...session.analysis };
            }
            return session;
        },
        /**
         * Construct the raster through the ordinary GeoServer WMS tile adapter.
         *
         * @param {Object} record Record containing publication and raster state.
         * @param {() => void} reportTileError Controller-owned failure callback.
         * @return {Object} Leaflet-compatible raster layer, not yet attached.
         * @throws {Error} If the raster appearance cannot be rendered.
         */
        createLayer(record, reportTileError) {
            if (record.publication === null) {
                record.state.layer = null;
                const empty = leaflet.layerGroup();
                /** Empty retained rows have no imagery to fade. @param {number} _opacity Stack opacity. @return {void} */
                empty.setOpacity = (_opacity) => {};
                /** Empty retained rows have no imagery to order. @param {number} _index Stack position. @return {void} */
                empty.setZIndex = (_index) => {};
                return empty;
            }
            record.state.publishedRaster = record.publication;
            record.state.layer = createRasterWmsLayer(
                leaflet, wmsUrl, record.publication,
                rasterWmsParameters(sessionStyleDescriptor(record.state)), reportTileError
            );
            return record.state.layer;
        },
        /**
         * Describe the current authorized raster appearance for composition.
         *
         * @param {Object} record Retained raster publication and style state.
         * @return {{layerName:string,styleName:string,styleEnvironment?:string,styleDefinition?:Object}}
         * Complete feature-owned composite descriptor.
         * @throws {Error} If the continuous raster style is invalid.
         */
        renderDescriptor(record) {
            return {
                layerName: record.publication.layerName,
                styleName: "dynamic-raster",
                ...sessionStyleDescriptor(record.state),
            };
        },
        /**
         * Describe the raster for Map layers, including its temporal label, opacity and legend.
         * Saves shared analysis state first when this record is active.
         *
         * @param {Object} record Retained raster entry and interaction state.
         * @return {{datasetKind:"raster",typeLabel?:"Temporal raster"|"Raster"|"Saved · Private",
         * sourceOrigin:"upload"|"runArtifact"|"catalog"|"sharedPin"|"privatePin",canInfo:boolean,informationItem?:Object,timeline?:TemporalMapTimeline|null,opacityLocked:boolean,effectiveOpacity:number,
         * analysisItems?:{collection:string,id:string}[],valueUnit:string,roleBadge:({label:"X"|"Y",description:string}|null),
         * legend:import("../map-layers/layer-stack-view.js").LayerLegend}}
         * Opacity in [0, 1], an optional paired-axis badge, and either a
         * discrete categorical legend or a continuous gradient legend.
         */
        snapshot(record) {
            if (activeLayerKey === record.entry.key) {
                refreshActiveSessionPresentation();
            }
            const source = rasterSourceReference(record.state.item);
            const selection = record.state.temporal?.selection;
            const variable = record.state.temporal?.item.properties["cube:variables"][selection.variable];
            const metadata = {source, bounds: record.state.item.bbox,
                analysisItems: record.state.item.analysisItems,
                valueUnit: getRasterBandDisplayUnit(record.state.item),
                sourceOrigin: selection ? "catalog" : record.state.item.sourceOrigin ?? "catalog",
                ...(record.state.item.typeLabel && {typeLabel: record.state.item.typeLabel}),
                canInfo: record.entry.item !== null || Boolean(record.state.lifecycle?.info),
                ...(record.state.temporal ? {typeLabel: "Temporal raster", informationItem: record.state.temporal.item,
                    controls: record.state.temporal.controls.element,
                    observationPeriod: record.state.item.observationPeriod,
                    timeline: selection.time && (!styleEditingEnabled || !bivariateMode.active || bivariateMode.contains(record.entry.key)) ? {
                        name: record.entry.customName ?? record.entry.sourceName,
                        collectionId: record.state.temporal.item.collection, itemId: record.state.temporal.item.id,
                        variableLabel: observationVariableLabel(variable, selection.variable),
                        period: observationDisplayPeriod(record.state.temporal.item.properties["eolab:time_labels"], variable),
                        intervalStart: record.state.item.intervalStart,
                        intervalStarts: record.state.temporal.intervalStarts,
                        axis: record.state.temporal.axis, navigationRevision: record.state.temporal.navigationRevision,
                        range: record.state.temporal.range ?? null,
                        variable: selection.variable, time: selection.time, months: record.state.temporal.months,
                        month: record.state.temporal.month, times: record.state.temporal.times,
                        loading: record.state.temporal.loading, error: record.state.temporal.error,
                        layerName: record.publication?.layerName ?? null,
                    } : null} : {}),
                group: record.state.item.group,
                capabilities: record.state.item.capabilities ?? {pixels: true, statistics: true, calculations: true, modelInput: true}};
            let presentationStyle = record.state.rasterStyle;
            if (record.state.appearanceMode === "categorical") {
                return {
                    ...metadata, datasetKind: "raster", opacityLocked: false,
                    effectiveOpacity: record.entry.opacity,
                    roleBadge: null,
                    legend: buildCategoricalRasterLegend(record.state.categoricalStyle),
                };
            }
            const paired = bivariateMode.contains(record.entry.key);
            const opacityLocked = styleEditingEnabled && paired && getBivariatePairCandidates() !== null;
            if (opacityLocked) {
                const presentation = getBivariatePresentation();
                presentationStyle = record.entry.key === bivariateMode.xKey
                    ? presentation.xStyle
                    : presentation.yStyle;
            }
            const definition = buildRasterLegend(presentationStyle, opacityLocked ? null : record.state.stylePercentiles);
            return {
                ...metadata, datasetKind: "raster",
                opacityLocked,
                effectiveOpacity: opacityLocked ? 1 : record.entry.opacity,
                roleBadge: paired ? {
                    label: record.entry.key === bivariateMode.xKey ? "X" : "Y",
                    description: record.entry.key === bivariateMode.xKey
                        ? "X axis raster"
                        : "Y axis raster",
                } : null,
                legend: {
                    kind: "gradient",
                    gradient: definition.gradient,
                    description: definition.description,
                    ...(definition.overrides ? { entries: definition.overrides.map(entry => ({
                        label: entry.label, symbol: rasterFillLegendSymbol(entry),
                    })) } : {}),
                    label: opacityLocked
                        ? `${record.entry.key === bivariateMode.xKey ? "X" : "Y"} color contribution; combines with the other raster on the map.`
                        : "Raster values",
                    labels: definition.valueLabels?.filter(label => label !== null) ?? [
                        presentationStyle.minimum,
                        presentationStyle.midpoint,
                        presentationStyle.maximum,
                    ],
                },
            };
        },
        /**
         * Export the selected mode and both validated appearance configurations.
         *
         * @param {Object} record Neutral retained-layer record.
         * @return {import("./appearance-state.js").RasterAppearanceState}
         * Portable raster style state.
         */
        exportSavedState(record) {
            if (activeLayerKey === record.entry.key) {
                refreshActiveSessionPresentation();
            }
            return normalizeRasterAppearanceState({
                kind: "raster",
                appearanceVersion: 1,
                mode: record.state.appearanceMode ?? "continuous",
                continuous: {
                    definition: record.state.rasterStyle,
                    paletteName: record.state.paletteName,
                    styleWasEdited: record.state.rasterStyleWasEdited || record.state.temporal?.preserveRange === true,
                },
                categorical: record.state.categoricalStyle ?? null,
            });
        },
        /**
         * Check one copied appearance before offering a raster paste action.
         *
         * @param {Object} record Target retained raster record.
         * @param {Object} savedState Candidate portable style envelope.
         * @return {string|null} Null when compatible or a user-facing reason.
         */
        checkSavedStateCompatibility(record, savedState) {
            return checkPortableRasterStyleCompatibility(savedState);
        },
        /**
         * Validate and apply a portable raster appearance, turning off percentile matching on the target.
         *
         * @param {Object} record Neutral retained-layer record.
         * @param {unknown} savedState Candidate portable raster appearance.
         * @return {void}
         * @throws {Error} If the appearance is invalid or its renderer update fails.
         */
        applySavedState(record, savedState) {
            const appearance = normalizeRasterAppearanceState(savedState);
            const session = record.state;
            stopHistogramColorMatching(session);
            session.appearanceMode = appearance.mode;
            session.categoricalStyle = appearance.categorical;
            applySessionStyle(session, appearance.continuous.definition,
                appearance.continuous.paletteName, appearance.continuous.styleWasEdited);
            session.hasSavedAppearance = true;
            if (bivariateMode.contains(session.key) && appearance.mode === "categorical") {
                if (followsVisibleLayers) syncVisibleLayers();
                else leaveBivariateMode();
            }
            if (editingLayerKey === session.key) presentSessionAppearance(session);
            refreshSessionStatisticsForAppearance(session);
            renderBivariateAvailability();
        },
        /**
         * Adopt matching detached analysis state before activating a renderer.
         *
         * @param {Object} record Retained raster record to prepare in place.
         * @return {void}
         */
        prepare(record) {
            const analysisSession = matchingAnalysisSession(record.state.item);
            if (analysisSession !== null) {
                refreshActiveSessionPresentation();
                adoptRasterInteractionState(record.state, analysisSession);
            }
        },
        /**
         * Release shared controls only if this record owns active analysis.
         *
         * @param {Object} record Retained raster being deactivated.
         * @return {void}
         */
        deactivate(record) {
            if (activeLayerKey === record.entry.key) {
                deactivateActiveLayer();
                analysisRasterSession = null;
            }
        },
        /**
         * Transfer a retained raster from background to shared analysis.
         * In automatic mode, only the top visible raster may take ownership.
         *
         * @param {Object} record Retained raster entry and interaction state.
         * @return {void}
         */
        activate(record) {
            if (followsVisibleLayers && visibleStatisticsRecords()[0]?.entry.key !== record.entry.key) return;
            cancelLayerHistogramRequest(record.state, true);
            activateRasterSession(record.entry, record.state);
            renderBivariateAvailability();
        },
        /**
         * Release this style target and preserve active analysis before removal.
         *
         * @param {Object} record Raster record about to leave the stack.
         * @param {Object} context Neutral controller's removal context.
         * @param {boolean} context.wasActive Whether the record owned analysis.
         * @return {{activateFallback:boolean}|undefined} A false fallback flag
         * preserves detached analysis; undefined keeps normal inactive removal.
         */
        beforeRemove(record, { wasActive }) {
            record.state.analysis?.histogramFilter?.request.abort();
            cancelHistogramStyleUpdate(record.entry.key);
            if (editingLayerKey === record.entry.key) closeStyle();
            if (record.state.temporal) {
                record.state.temporal.request?.abort();
                record.state.temporal.controls.destroy();
                if (wasActive) deactivateActiveLayer();
                return undefined;
            }
            if (!wasActive) {
                return undefined;
            }
            deactivateActiveLayer();
            analysisRasterSession = detachAnalysisSession(record.state);
            return { activateFallback: false };
        },
        /**
         * Cancel removed-layer requests and restore detached or paired analysis.
         *
         * @param {Object} record Removed raster record and retained state.
         * @param {Object} context Neutral controller's removal context.
         * @param {boolean} context.wasActive Whether the removed record was active.
         * @return {void}
         */
        removed(record, { wasActive }) {
            cancelLayerHistogramRequest(record.state);
            record.state.layer?.release?.();
            record.state.lifecycle?.removed();
            if (wasActive && analysisRasterSession !== null) {
                activateDetachedSession(analysisRasterSession);
            } else if (bivariateMode.active) {
                applyBivariatePresentation();
            }
            renderBivariateAvailability();
        },
        /**
         * Refresh paired rendering and active-raster guidance after a toggle.
         * Analysis ownership is synchronized separately by syncVisibleLayers.
         *
         * @param {Object} record Raster record whose visibility changed.
         * @param {boolean} visible Whether the map layer is now visible.
         * @return {void}
         */
        visibilityChanged(record, visible) {
            if (!visible && followsVisibleLayers) cancelLayerHistogramRequest(record.state);
            if (bivariateMode.contains(record.entry.key) && !followsVisibleLayers) {
                applyBivariatePresentation();
            }
            if (activeLayerKey !== record.entry.key) {
                renderBivariateAvailability();
                return;
            }
            refreshActiveSessionPresentation();
            controlsView.setActiveLayer(record.entry.label);
            renderRasterSampleWindowGuidance("");
            refreshActiveSessionPresentation();
            renderBivariateAvailability();
        },
        /**
         * Report one raster's tile failure through the application callback.
         *
         * @param {Object} record Failed record containing error text and its Item.
         * @return {void}
         */
        tileError(record) {
            if (record.state.temporal) {
                record.state.temporal.error = "This observation's map tiles are unavailable. Retry to load them again.";
                renderTemporalControls(record);
                return;
            }
            onTileError(record.error, record.entry.item);
        },
        /** Release a detached renderer and undo registration if a batch failed during attachment.
         * @param {Object} record Uncommitted raster record.
         * @return {void}
         */
        discardStaged(record) {
            record.state.layer?.release?.();
            record.state.lifecycle?.removed?.();
        },
        /**
         * Register a newly attached source and synchronize its 2D presentation.
         *
         * @param {Object} record Newly retained raster layer record.
         * @return {void}
         */
        added(record) {
            record.state.lifecycle?.added?.();
            if (bivariateMode.contains(record.entry.key)) {
                syncBivariateCandidate(record.state);
                applyBivariatePresentation();
            }
            renderBivariateAvailability();
        },
        /**
         * Restore coordinated opacity after a retained opacity change.
         *
         * @param {Object} record Updated raster layer record.
         * @return {void}
         */
        opacityChanged(record) {
            if (bivariateMode.contains(record.entry.key)) {
                applyBivariatePresentation();
            }
        },
        /**
         * Reapply coordinated blending after stack reordering in 2D mode.
         *
         * @return {void}
         */
        orderChanged() {
            if (bivariateMode.active) {
                applyBivariatePresentation();
            }
        },
    };

    /**
     * Render and publish the current retained-layer state.
     *
     * @param {{key:string,action:string}|null} [requestedFocus=null] Optional
     * focus target after a destructive or ordering transition.
     * @return {void}
     */
    function renderLayerStack(requestedFocus = null) {
        refreshStyle();
        renderLayerHistogramSummaries();
        if (activeDetachedRasterSession() !== null) {
            mapLayers.deactivatePresentation();
            renderBivariateAvailability();
            return;
        }
        mapLayers.render(requestedFocus);
        renderBivariateAvailability();
    }

    /**
     * Reveal the detailed histogram in the map-side panel without changing
     * sidebar allocation or sampling state.
     *
     * @return {void}
     */
    function showHistogramWorkspace() {
        onHistogramRequested();
        controlsView.showHistogramWidget();
    }

    /**
     * Activate the retained raster selected from an analysis summary.
     *
     * @param {string} key Opaque retained-layer identity.
     * @return {void}
     */
    function handleSelectLayerHistogram(key) {
        mapLayers.activate(key, {
            key,
            action: "analysis-histogram",
        });
        renderLayerHistogramSummaries();
        showHistogramWorkspace();
    }

    /**
     * Stop shared active interactions while preserving completed layer state.
     *
     * @return {void}
     */
    function deactivateActiveLayer() {
        if (activeLayerKey === null) {
            return;
        }
        cancelRasterSampleWindowResize();
        rasterStatisticsController.clear();
        const session = mapLayers.getRecord(activeLayerKey)?.state;
        if (session && !hasSelectedRasterSamplingArea()) cancelInitialRasterRange(session);
        rasterSampleWindowController.clear();
        pointSamplesController.clear();
        resetPendingRasterStatisticsState();
        refreshActiveSessionPresentation();
        activeLayerKey = null;
        activeRasterItem = null;
        updateFirstSampleHint();
    }

    /**
     * Present cached active statistics or start missing Catalog analysis.
     *
     * Renderer type and visibility never participate in this decision.
     *
     * @return {void}
     */
    function restoreActiveLayerStatistics() {
        if (pendingVectorSelection) { clearRasterStatisticsPresentation(); return; }
        const codes = sessionCategoryValues(mapLayers.getRecord(activeLayerKey)?.state);
        if (hasSelectedRasterSamplingArea()) {
            if (rasterAnalysis.selectedRasterStatisticsState === "ready" && !rasterStatisticsMatchCategories(rasterAnalysis.selectedRasterStatistics, codes)) {
                rasterAnalysis.selectedRasterStatisticsState = "idle";
            }
            if (rasterAnalysis.selectedRasterStatisticsState === "ready") {
                renderRasterStatistics(rasterAnalysis.selectedRasterStatistics);
            } else if (rasterAnalysis.selectedRasterStatisticsState === "error") {
                renderSelectedRasterStatisticsError(
                    rasterAnalysis.selectedRasterStatisticsError
                );
            } else {
                rasterAnalysis.selectedRasterStatisticsState = "idle";
                void rasterStatisticsController.activate(
                    activeRasterItem,
                    currentRasterSamplingArea()
                );
            }
        } else if (rasterAnalysis.wholeRasterStatisticsState === "ready" && !rasterStatisticsMatchCategories(rasterAnalysis.wholeRasterStatistics, codes)) {
            void rasterStatisticsController.activate(activeRasterItem, WHOLE_RASTER_SAMPLING_AREA);
        } else if (rasterAnalysis.wholeRasterStatisticsState === "ready") {
            renderRasterStatistics(rasterAnalysis.wholeRasterStatistics);
        } else if (rasterAnalysis.wholeRasterStatisticsState === "error") {
            renderRasterStatisticsError(
                rasterAnalysis.wholeRasterStatisticsError,
                "wholeRaster"
            );
        } else {
            rasterAnalysis.wholeRasterStatisticsState = "idle";
            void rasterStatisticsController.activate(
                activeRasterItem,
                WHOLE_RASTER_SAMPLING_AREA
            );
        }
    }

    /**
     * Restore one retained raster session after neutral activation.
     *
     * @param {Object} entry Neutral retained-layer entry.
     * @param {Object} session Raster-owned interaction session.
     * @return {void}
     */
    function activateRasterSession(entry, session) {
        if (activeLayerKey === entry.key) {
            return;
        }
        selectActiveRasterSession(session);
        if (matchingAnalysisSession(session.item) !== null) {
            analysisRasterSession = null;
        }
        controlsView.setControlsVisible(true);
        presentActiveRenderingAvailability(true);
        controlsView.setActiveLayer(entry.label);
        presentActiveStyle(rasterStyle, session.paletteName, session.stylePercentiles);

        if (!bivariateMode.active) {
            rasterSampleWindowController.setWindowSize(
                rasterAnalysis.selectedRasterWindowSizeKm ??
                    DEFAULT_RASTER_SAMPLE_WINDOW_SIZE_KM
            );
        }
        controlsView.setSampleWindowSize(
            rasterSampleWindowController.windowSizeKm,
            MAXIMUM_RASTER_SAMPLE_WINDOW_SIZE_KM
        );
        controlsView.setSampleWindowInvalid(false);
        renderRasterSamplingAreaControls();
        const [presentedBounds] = getPresentedSampleWindow();
        if (presentedBounds === null) {
            rasterSampleWindowController.clearSelection();
        } else {
            restoreRasterSampleWindow(
                presentedBounds
            );
        }
        if (bivariateMode.active) {
            controlsView.setAppearanceEnabled?.(false);
            controlsView.setUnivariateHistogramVisible?.(false);
            refreshActiveSessionPresentation();
            applyBivariatePresentation();
            renderRasterSampleWindowGuidance("");
            return;
        }
        renderRasterSampleWindowGuidance("");

        restoreActiveLayerStatistics();
        refreshActiveSessionPresentation();
    }

    /**
     * Ask the neutral controller to activate one retained raster.
     *
     * @param {string} key Stable retained-layer key.
     * @param {{key:string,action:string}|null} [requestedFocus=null] Focus hint.
     * @return {void}
     */
    function activateLayer(key, requestedFocus = null) {
        mapLayers.activate(key, requestedFocus);
        renderLayerHistogramSummaries();
    }

    /**
     * Restore one renderer-detached session into shared viewer controls.
     *
     * @param {Object} session Analysis-only interaction state.
     * @return {void}
     */
    function activateDetachedSession(session) {
        selectActiveRasterSession(session);
        controlsView.setControlsVisible(true);
        presentActiveRenderingAvailability(false);
        controlsView.setActiveLayer(session.label);
        presentActiveStyle(rasterStyle, session.paletteName, session.stylePercentiles);
        if (!bivariateMode.active) {
            rasterSampleWindowController.setWindowSize(
                rasterAnalysis.selectedRasterWindowSizeKm ??
                    DEFAULT_RASTER_SAMPLE_WINDOW_SIZE_KM
            );
        }
        controlsView.setSampleWindowSize(
            rasterSampleWindowController.windowSizeKm,
            MAXIMUM_RASTER_SAMPLE_WINDOW_SIZE_KM
        );
        controlsView.setSampleWindowInvalid(false);
        const [presentedBounds] = getPresentedSampleWindow();
        if (presentedBounds === null) {
            rasterSampleWindowController.clearSelection();
        } else {
            restoreRasterSampleWindow(
                presentedBounds
            );
        }
        renderRasterSamplingAreaControls();
        if (bivariateMode.active) {
            controlsView.setAppearanceEnabled?.(false);
            controlsView.setUnivariateHistogramVisible?.(false);
            refreshActiveSessionPresentation();
            applyBivariatePresentation();
            renderRasterSampleWindowGuidance("");
            renderLayerStack();
            return;
        }
        renderRasterSampleWindowGuidance("");
        restoreActiveLayerStatistics();
        refreshActiveSessionPresentation();
        renderLayerStack();
    }

    /**
     * Activate renderer-independent analysis for one selected Catalog raster.
     *
     * A retained WMS layer remains the parent session when one exists.
     * Otherwise this method presents the same click-value, area-selection,
     * histogram, percentile, and color controls without
     * publishing or constructing a map raster layer.
     * In visible-layer mode, ignores the catalog selection and synchronizes
     * analysis from the map stack instead.
     *
     * @param {Object} item Selected Catalog raster Item.
     * @return {void}
     */
    function activateAnalysis(item) {
        if (followsVisibleLayers) {
            syncVisibleLayers();
            return;
        }
        const catalogKey = rasterSourceKey(item);
        if (bivariateMode.active && !bivariateMode.contains(catalogKey)) {
            leaveBivariateMode(
                "A different raster analysis was selected; bivariate mode ended."
            );
        }
        rememberBivariateCandidate(item);
        mapLayers.recordIntent();
        const retainedKey = mapLayers.findLayerKey(item);
        const existingSession = matchingAnalysisSession(item);
        if (existingSession !== null && isActiveAnalysisRaster()) {
            return;
        }
        const retainedSession = mapLayers.getRecord(retainedKey)?.state;
        if (retainedSession !== undefined) {
            const analysisSession = matchingAnalysisSession(item);
            if (analysisSession !== null) {
                refreshActiveSessionPresentation();
                adoptRasterInteractionState(retainedSession, analysisSession);
            }
            activateLayer(retainedKey);
            return;
        }
        deactivateActiveLayer();
        analysisRasterSession = existingSession ?? createAnalysisSession(item);
        activateDetachedSession(analysisRasterSession);
    }

    /**
     * Remove a matching renderer-independent analysis session.
     *
     * @param {Object|null} item Catalog raster to match, or null to remove any
     * analysis-only selection.
     * @return {void}
     */
    function deactivateAnalysis(item) {
        if (analysisRasterSession === null) {
            return;
        }
        if (item !== null && matchingAnalysisSession(item) === null) {
            return;
        }
        analysisRasterSession.analysis.histogramFilter?.request.abort();
        mapLayers.recordIntent();
        const wasActive = isActiveAnalysisRaster();
        if (wasActive) {
            deactivateActiveLayer();
        }
        analysisRasterSession = null;
        if (!wasActive) {
            return;
        }
        if (mapLayers.activeKey !== null) {
            activateLayer(mapLayers.activeKey);
        } else if (bivariateMode.active) {
            controlsView.setControlsVisible(true);
            const [presentedBounds] = getPresentedSampleWindow();
            if (presentedBounds !== null) {
                restoreRasterSampleWindow(presentedBounds);
            }
            renderRasterSamplingAreaControls();
            renderRasterSampleWindowGuidance("");
            applyBivariatePresentation();
            renderLayerStack();
        } else {
            controlsView.setControlsVisible(false);
            renderLayerStack();
        }
    }

    /**
     * Find the session that owns style edits, independently of analysis.
     *
     * Disabled editing has no user style target. An explicit editing key takes precedence. Without one, legacy callers
     * use the active detached or retained analysis session.
     *
     * @return {Object|null} Mutable raster session, or null when the target
     * is absent; does not fall back from a missing explicit editing key.
     */
    function editingSession() {
        if (!styleEditingEnabled) return null;
        return editingLayerKey === null
            ? activeDetachedRasterSession() ??
                mapLayers.getRecord(activeLayerKey)?.state ?? null
            : mapLayers.getRecord(editingLayerKey)?.state ?? null;
    }

    /**
     * Create a Style control handler that stops percentile matching before validating or debouncing the edit.
     * @template {unknown[]} Args
     * @param {(...args: Args) => void} edit Handler for an individual raster's appearance control.
     * @return {(...args: Args) => void} Handler for the user's edit of the current style target.
     */
    function createManualStyleHandler(edit) {
        return (...args) => {
            const session = editingSession();
            if (session && !bivariateMode.contains(session.key)) {
                stopHistogramColorMatching(session);
            }
            edit(...args);
        };
    }

    /**
     * Label the displayed result independently of a newer sampling request.
     *
     * @param {Object} statistics Actual distribution being displayed.
     * @param {{state:string,statistics:Object|null,scope:string,error:Error|null}}
     * presentation Current requested scope and its lifecycle.
     * @param {string|null} layerLabel Polygon layer used by the last displayed distribution, if any.
     * @return {string} Current scope or explicitly previous result scope.
     */
    function styleHistogramScopeLabel(statistics, presentation, layerLabel) {
        if (presentation.state === "ready" && statistics === presentation.statistics) return presentation.scope;
        if (layerLabel) return `Previous histogram · ${layerLabel}`;
        const scope = statistics.scope === "catalogSelection"
            ? `Selected polygons · ${statistics.catalogSelection.layerName}`
            : statistics.scope === "polygonArea" ? "Selected polygons"
                : ["selectedArea", "samplingBox"].includes(statistics.scope) ? "Sampling box" : "Entire raster";
        return `Previous histogram · ${scope}`;
    }

    /**
     * Render the categorical style target's sample with scope-specific lifecycle feedback.
     * Current ready distributions take precedence. Compatible previous distributions
     * remain available for reference, labeled separately from the current request.
     *
     * @return {void}
     */
    function renderEditingStyleHistogram() {
        const session = editingSession();
        if (editingLayerKey === null || session === null ||
            bivariateMode.contains(session.key) || editingAppearanceMode !== "categorical") {
            controlsView.clearStyleHistogram?.();
            return;
        }
        const presentation = getLayerHistogramPresentation(session);
        const candidate = presentation.state === "ready" ? presentation.statistics : session.analysis.rasterStatistics;
        const statistics = (session.appearanceMode !== "categorical" ||
            !rasterStatisticsMatchCategories(candidate, sessionCategoryValues(session))) ? null : candidate;
        let message = "";
        if (presentation.state === "loading") {
            message = "Calculating categorical ground areas…";
        } else if (presentation.state === "error") {
            message = `Histogram unavailable: ${presentation.error?.message ?? "Unknown error"}`;
        } else if (presentation.state !== "ready" || statistics === null) {
            message = CATEGORICAL_HISTOGRAM_MESSAGE;
        }
        const feedback = { message: message ? `${presentation.scope}: ${message}` : "", isBusy: presentation.state === "loading" };
        if (statistics === null) {
            controlsView.renderStyleHistogramState?.(presentation.scope, feedback.message, feedback.isBusy);
        } else {
            controlsView.renderCategoricalStyleHistogram?.(
                presentCategoricalRasterDistribution(statistics, session.categoricalStyle),
                styleHistogramScopeLabel(statistics, presentation, session.analysis.rasterStatisticsLayerLabel), feedback);
        }
    }

    /**
     * Update rendering availability without overwriting another style target.
     *
     * @param {boolean} available Whether the active analysis raster has a renderer.
     * @return {void}
     */
    function presentActiveRenderingAvailability(available) {
        if (editingLayerKey === null || editingLayerKey === activeLayerKey) {
            controlsView.setRenderingControlsAvailable(available);
        }
    }

    /**
     * Show the active analysis style only when another raster is not being edited.
     *
     * @param {Object} style Active raster's numeric range and color stops.
     * @param {string} paletteName Registered palette identity or "custom".
     * @param {import("./style.js").RasterPercentileRanks|null} [ranks=null] Applied ranks for the legend.
     * @return {void}
     */
    function presentActiveStyle(style, paletteName, ranks = null) {
        if (editingLayerKey === null || editingLayerKey === activeLayerKey) {
            controlsView.setStyle(style, paletteName, ranks);
        }
    }

    /**
     * Hydrate an editor and clear stale action feedback when its target or saved state changes.
     * @param {Object} session Retained layer and both committed configurations.
     * @return {void}
     */
    function presentSessionAppearance(session) {
        editingAppearanceMode = session.appearanceMode ?? "continuous";
        controlsView.setStyle(session.rasterStyle, session.paletteName, session.stylePercentiles,
            getRasterBandDisplayUnit(session.item));
        controlsView.setCategoricalStyle?.(session.categoricalStyle ?? null);
        controlsView.setAppearanceMode?.(editingAppearanceMode);
        controlsView.setAppearanceStatus("");
    }

    /**
     * Choose the active appearance for both composite and independent raster rendering.
     * @param {Object} session Layer-owned style state.
     * @return {{styleEnvironment:string}|{styleDefinition:Object}} Active raster style.
     * @throws {Error} If the continuous style is invalid.
     */
    function sessionStyleDescriptor(session) {
        return session.appearanceMode === "categorical"
            ? {styleDefinition: session.categoricalStyle}
            : continuousRasterDescriptor(session.rasterStyle);
    }

    /**
     * Identify categorical presentation for the active map-layer analysis context.
     * Detached catalog analysis keeps its independent numeric presentation.
     * @return {boolean} Whether the active retained layer is categorical.
     */
    function activeAppearanceIsCategorical() {
        return mapLayers.getRecord(activeLayerKey)?.state.appearanceMode === "categorical";
    }

    /**
     * Present category areas using the current layer appearance and matching result.
     * @return {void}
     */
    function presentCategoricalHistogram() {
        controlsView.clearHistogram();
        controlsView.setStatisticsBusy(false);
        const session = mapLayers.getRecord(activeLayerKey)?.state;
        if (rasterAnalysis.rasterStatisticsIsApplicable &&
            rasterStatisticsMatchCategories(rasterAnalysis.rasterStatistics, sessionCategoryValues(session))) {
            controlsView.renderCategoricalHistogram?.(
                presentCategoricalRasterDistribution(rasterAnalysis.rasterStatistics, session.categoricalStyle));
            controlsView.setStatisticsStatus("Estimated categorical ground area; percentages include Unmapped and exclude NoData.");
        } else {
            controlsView.setStatisticsStatus(CATEGORICAL_HISTOGRAM_MESSAGE);
        }
    }

    /**
     * Read committed numeric classification without exposing appearance to analysis.
     * @param {Object|undefined} session Retained layer session, or detached analysis.
     * @return {number[]|null} Category codes, or continuous analysis.
     */
    function sessionCategoryValues(session) {
        return session?.appearanceMode === "categorical"
            ? session.categoricalStyle.categories.map((row) => row.value) : null;
    }

    /**
     * Refresh only numeric classification changes, canceling stale controller work.
     * Label, color, opacity and table ordering changes reuse matching results or
     * the matching pending request. Scope changes remain owned by area controls.
     * @param {Object} session Retained style target.
     * @return {void}
     */
    function refreshSessionStatisticsForAppearance(session) {
        if (pendingVectorSelection || !mapLayers.getRecord(session.key)) return;
        if (session.key === activeLayerKey) refreshActiveSessionPresentation();
        const codes = sessionCategoryValues(session);
        const presentation = getLayerHistogramPresentation(session);
        const identity = JSON.stringify(codes === null ? null : [...codes].sort((a, b) => a - b));
        if (["loading", "error"].includes(presentation.state) && session.analysis.statisticsCategoryIdentity === identity) return;
        if (presentation.state === "ready" && rasterStatisticsMatchCategories(presentation.statistics, codes)) {
            if (session.key === activeLayerKey) renderRasterStatistics(presentation.statistics);
            return;
        }
        if (session.key === activeLayerKey) {
            void rasterStatisticsController.activate(activeRasterItem, currentRasterSamplingArea());
        } else {
            void requireLayerHistogramController(session).activate(session.item,
                getSelectedArea(session.key, "1d") ?? WHOLE_RASTER_SAMPLING_AREA);
        }
    }

    /**
     * Select a style target without transferring histogram or click ownership.
     * Flushes any pending edit on the previous target before looking up the key.
     *
     * @param {string} key Retained raster key.
     * @return {boolean} True after initializing the target's style controls;
     * false for missing or non-raster targets, leaving no explicit style target.
     */
    function openStyle(key) {
        if (!styleEditingEnabled) return false;
        closeStyle();
        const record = mapLayers.getRecord(key);
        const session = record?.adapter === rasterMapLayerAdapter
            ? record.state : null;
        if (session === null) return false;
        refreshActiveSessionPresentation();
        editingLayerKey = key;
        presentSessionAppearance(session);
        refreshStyle();
        return true;
    }

    /**
     * Flush any pending valid edit, cancel an uncommitted category import, and
     * release the explicit editing target.
     * The floating editor's DOM lifecycle is owned by MapLayerStyleEditor.
     *
     * @return {void}
     */
    function closeStyle() {
        if (rasterStyleCommitTimeout !== null) commitRasterStyle();
        controlsView.cancelCategoricalImport?.();
        editingLayerKey = null;
        editingAppearanceMode = "continuous";
        controlsView.clearStyleHistogram?.();
    }

    /**
     * Close disabled raster style actions and keep existing histogram results available.
     * An active pair keeps its analysis and resumes ordinary layer rendering when editing ends.
     * @param {boolean} enabled Whether the visitor may change raster appearance.
     * @return {void}
     */
    function setStyleEditingEnabled(enabled) {
        if (styleEditingEnabled === enabled) return;
        styleEditingEnabled = enabled;
        controlsView.setStyleEditingEnabled?.(enabled);
        controlsView.setAppearanceEnabled?.(enabled && !bivariateMode.active);
        if (!enabled) {
            closeStyle();
            cancelBivariateStyleUpdate();
            for (const key of histogramStyleTimers.keys()) cancelHistogramStyleUpdate(key);
        }
        if (bivariateMode.active) {
            const keys = [bivariateMode.xKey, bivariateMode.yKey];
            if (!enabled) restoreOrdinaryRasterPresentation(keys);
            onBivariateRenderingChange(enabled && getBivariatePairCandidates() ? keys : null);
            applyBivariatePresentation();
        }
        renderBivariateAvailability();
        renderLayerHistogramSummaries();
    }

    /**
     * Refresh style availability and categorical feedback for the editing target.
     * Cancels pending edits/imports and clears the target if its session was removed;
     * otherwise preserves input values while applying current 2D restrictions.
     *
     * @return {void}
     */
    function refreshStyle() {
        if (editingLayerKey === null) return;
        const session = editingSession();
        if (session === null) {
            if (rasterStyleCommitTimeout !== null) {
                clock.clearTimeout(rasterStyleCommitTimeout);
                rasterStyleCommitTimeout = null;
            }
            controlsView.cancelCategoricalImport?.();
            editingLayerKey = null;
            return;
        }
        controlsView.setRenderingControlsAvailable(true);
        controlsView.setAppearanceEnabled(!bivariateMode.contains(editingLayerKey));
        renderEditingStyleHistogram();
    }

    /**
     * Apply a style to the target's renderer and session, not its list position.
     * Synchronize owned analysis controls and re-present retained pixel values
     * using the committed appearance without requesting new samples.
     *
     * @param {Object} session Retained WMS raster session.
     * @param {Object} style Numeric range and color stops to validate and apply.
     * @param {string} paletteName Registered palette identity or "custom".
     * @param {boolean} wasEdited Whether a user edit should block automatic ranges.
     * @param {import("./style.js").RasterPercentileRanks|null} [ranks=null] Histogram ranks that produced these numeric values.
     * @return {void}
     * @throws {Error} If style validation or the renderer update fails.
     */
    function applySessionStyle(session, style, paletteName, wasEdited, ranks = null) {
        const parameters = rasterWmsParameters(continuousRasterDescriptor(style));
        if (session.layer) setRasterWmsStyle(session.layer,
            session.appearanceMode === "categorical"
                ? rasterWmsParameters(sessionStyleDescriptor(session)) : parameters);
        session.rasterStyle = { ...style };
        session.stylePercentiles = ranks;
        session.paletteName = paletteName;
        session.rasterStyleWasEdited = wasEdited;
        if (session.key === activeLayerKey) {
            rasterStyle = { ...style };
            activePaletteName = paletteName;
            rasterStyleWasEdited = wasEdited;
            if (session.appearanceMode === "categorical") {
                presentCategoricalHistogram();
            } else if (rasterAnalysis.rasterStatistics === null && !hasSelectedRasterSamplingArea()) {
                controlsView.setStatisticsStatus("");
            }
            refreshActiveSessionPresentation();
        }
        syncBivariateCandidate(session);
        refreshRasterPixelPresentation();
    }

    /**
     * Read the current style only if WMS can accept all of its stops and rules.
     *
     * @return {import("./style.js").RasterStyle|null} Candidate, or null after showing the error.
     */
    function validateRasterStyleControls() {
        try {
            const candidateStyle = controlsView.readStyle();
            rasterWmsParameters(continuousRasterDescriptor(candidateStyle));
            controlsView.renderStyleError();
            return candidateStyle;
        } catch (styleError) {
            controlsView.renderStyleError(styleError);
            return null;
        }
    }

    /**
     * Commit valid inputs to the editing session's WMS renderer.
     * Cancels the debounce timer; missing targets, paired-mode targets, and
     * invalid input produce no style update. Failures are shown in the controls.
     *
     * @return {void}
     */
    function commitRasterStyle() {
        if (rasterStyleCommitTimeout !== null) {
            clock.clearTimeout(rasterStyleCommitTimeout);
            rasterStyleCommitTimeout = null;
        }
        const session = editingSession();
        if (session === null || bivariateMode.contains(session.key)) return;
        if (editingAppearanceMode === "categorical") {
            commitCategoricalStyle();
            return;
        }
        const candidate = validateRasterStyleControls();
        if (candidate === null) return;
        try {
            applySessionStyle(
                session, candidate, controlsView.getPaletteName(),
                session.rasterStyleWasEdited
            );
        } catch (error) {
            controlsView.renderStyleError(error);
            return;
        }
        controlsView.renderLegend(candidate);
        renderEditingStyleHistogram();
        renderLayerStack();
    }

    /**
     * Commit the latest valid style after rapid edits settle.
     *
     * @return {void}
     */
    function scheduleRasterStyleCommit() {
        if (!styleEditingEnabled) return;
        const candidate = editingAppearanceMode === "categorical"
            ? null : validateRasterStyleControls();
        if (candidate !== null) {
            renderEditingStyleHistogram();
        }
        if (rasterStyleCommitTimeout !== null) {
            clock.clearTimeout(rasterStyleCommitTimeout);
        }
        rasterStyleCommitTimeout = clock.setTimeout(
            commitScheduledRasterStyle,
            RASTER_STYLE_DEBOUNCE_MILLISECONDS
        );
    }

    /**
     * Clear the pending identifier and commit its retained style candidate.
     *
     * @return {void}
     */
    function commitScheduledRasterStyle() {
        rasterStyleCommitTimeout = null;
        commitRasterStyle();
    }

    /**
     * Restore the source's recommended palette and whole-raster range in the editor.
     * The caller commits changes to the map.
     *
     * @return {void}
     */
    function resetRasterStyle() {
        const session = editingSession();
        if (!session) {
            controlsView.setStyle({...DEFAULT_RASTER_STYLE}, DEFAULT_RASTER_PALETTE_NAME);
            return;
        }
        const {rasterStyle, paletteName} = initialRasterColors(session.item);
        const statistics = session.analysis.wholeRasterStatistics;
        controlsView.setStyle(statistics == null ? rasterStyle :
            deriveRasterStyleFromStatistics(rasterStyle, statistics), paletteName);
    }

    /**
     * Remove histogram data and controls belonging to a previous layer.
     *
     * @return {void}
     */
    function clearRasterStatisticsPresentation() {
        rasterAnalysis.rasterStatistics = null;
        rasterAnalysis.rasterStatisticsIsApplicable = false;
        controlsView.clearStatistics();
        refreshActiveSessionPresentation();
    }

    /**
     * Present one bounded statistics request without blocking manual styling.
     *
     * @param {"wholeRaster"|"selectedArea"|"samplingBox"} scope Statistics request scope.
     * @return {void}
     */
    function renderRasterStatisticsLoading(scope) {
        clearRasterStatisticsPresentation();
        controlsView.setStatisticsBusy(true);
        controlsView.setStatisticsStatus(
            activeAppearanceIsCategorical() ? "Calculating categorical ground areas…" :
            "Calculating histogram…"
        );
        refreshActiveSessionPresentation();
    }

    /**
     * Check whether the initial range comes from this raster's own distribution.
     * @param {Object} session Active, background or detached raster session.
     * @return {boolean} False for saved, categorical or shared temporal appearances.
     */
    function usesWholeRasterRange(session) {
        return !session.hasSavedAppearance && session.appearanceMode !== "categorical" && !session.temporal?.preserveRange;
    }

    /**
     * Set a continuous raster's initial color thresholds from its whole-raster statistics.
     * Retain saved appearances, manual edits and ranges shared across dates.
     * @param {Object} session Active, background or detached raster session.
     * @param {Object} statistics Validated whole-raster distribution.
     * @return {boolean} Whether new thresholds were applied.
     */
    function initializeRasterRange(session, statistics) {
        if (!usesWholeRasterRange(session)) return false;
        const style = deriveInitialRasterStyleFromStatistics(session.rasterStyle, statistics, session.rasterStyleWasEdited);
        if (style === null) return false;
        applySessionStyle(session, style, session.paletteName, false, DEFAULT_RASTER_PERCENTILES);
        return true;
    }

    /**
     * Present one current whole-raster, map-window, or polygon selection histogram.
     *
     * @param {Object} statistics Validated raster statistics.
     * @param {boolean} [initialRangeApplied=false] Whether its range was
     * applied.
     * @return {void}
     */
    function renderRasterStatistics(statistics, initialRangeApplied = false) {
        rasterAnalysis.rasterStatistics = statistics;
        rasterAnalysis.rasterStatisticsLayerLabel = rasterAnalysis.selectedPolygonSampling?.layerLabel ?? null;
        rasterAnalysis.rasterStatisticsIsApplicable = rasterStatisticsMatchesSelection(
            statistics, currentRasterSamplingArea()
        );
        controlsView.setStatisticsBusy(false);
        controlsView.setStatisticsRetryVisible(false);
        if (activeAppearanceIsCategorical()) {
            presentCategoricalHistogram();
            refreshActiveSessionPresentation();
            return;
        }
        const session = activeDetachedRasterSession() ?? mapLayers.getRecord(activeLayerKey)?.state;
        if (session) session.histogramPercentileError = "";
        if (session && rasterAnalysis.rasterStatisticsIsApplicable) restoreHistogramFilter(session, statistics);
        if (session) scheduleHistogramStyleUpdate(session);

        const excludedCount =
            statistics.sampledPixelCount - statistics.validSampleCount;
        const method = statistics.estimated ? "Estimated" : "Exact";
        const scope = rasterAnalysis.selectedPolygonSampling?.filename ??
            (statistics.scope === "wholeRaster" ? "Entire raster" : "Sampling box");
        const grid = statistics.samplingMethod === "sampleGrid"
            ? ` · ${statistics.sampleWidth} × ${statistics.sampleHeight} sample of ${statistics.sourceWidth} × ${statistics.sourceHeight} pixels` : "";
        const excluded = excludedCount ? ` · ${excludedCount.toLocaleString()} excluded` : "";
        const colors = initialRangeApplied ? " · Colors set to the 5th, 50th and 95th percentiles" : "";
        controlsView.setStatisticsStatus(
            `${scope} · ${method} · ${statistics.validSampleCount.toLocaleString()} valid pixels${grid}${excluded}${colors}`
        );
        refreshActiveSessionPresentation();
    }

    /**
     * Keep manual rendering usable after one statistics failure.
     *
     * @param {Error} error Statistics request failure.
     * @param {"wholeRaster"|"selectedArea"|"samplingBox"} scope Failed request scope.
     * @return {void}
     */
    function renderRasterStatisticsError(error, scope) {
        rasterAnalysis.rasterStatistics = null;
        rasterAnalysis.rasterStatisticsIsApplicable = false;
        controlsView.setStatisticsBusy(false);
        controlsView.clearHistogram();
        controlsView.setStatisticsRetryVisible(
            canRetryRasterStatistics(error)
        );
        controlsView.setStatisticsStatus(
            `${["selectedArea", "samplingBox"].includes(scope) ? "Selected-area" : "Whole-raster"} ` +
            `histogram unavailable: ${error.message} ` +
            "Manual appearance controls remain available."
        );
        refreshActiveSessionPresentation();
    }

    /**
     * Record and present the start of a whole-raster statistics request.
     *
     * @return {void}
     */
    function renderWholeRasterStatisticsLoading() {
        markRasterStatisticsLoading(rasterAnalysis, "wholeRaster");
        if (!hasSelectedRasterSamplingArea()) {
            renderRasterStatisticsLoading("wholeRaster");
        }
        refreshActiveSessionPresentation();
    }

    /**
     * Retain a successful whole-raster distribution and initialize its style.
     *
     * @param {Object} statistics Validated whole-raster statistics.
     * @return {void}
     */
    function renderWholeRasterStatistics(statistics) {
        storeRasterStatisticsResult(rasterAnalysis, statistics, "wholeRaster");
        if (!hasSelectedRasterSamplingArea()) {
            const session = activeDetachedRasterSession() ?? requireLayerSession(activeLayerKey);
            const initialRangeApplied = initializeRasterRange(session, statistics);
            if (initialRangeApplied) {
                if (!isActiveAnalysisRaster()) renderLayerStack();
                presentActiveStyle(rasterStyle, activePaletteName, session.stylePercentiles);
            }
            renderRasterStatistics(statistics, initialRangeApplied);
        }
        refreshActiveSessionPresentation();
    }

    /**
     * Retain and present a recoverable whole-raster statistics failure.
     *
     * @param {Error} error Statistics request failure.
     * @return {void}
     */
    function renderWholeRasterStatisticsError(error) {
        storeRasterStatisticsError(rasterAnalysis, error, "wholeRaster");
        if (!hasSelectedRasterSamplingArea()) {
            renderRasterStatisticsError(error, "wholeRaster");
        }
        refreshActiveSessionPresentation();
    }

    /**
     * Present the start of a bounded map-window or polygon selection statistics request.
     *
     * @return {void}
     */
    function renderSelectedRasterStatisticsLoading() {
        markRasterStatisticsLoading(rasterAnalysis, "selectedArea");
        rasterAnalysis.rasterStatisticsIsApplicable = false;
        controlsView.setStatisticsBusy(true);
        if (activeAppearanceIsCategorical()) controlsView.clearHistogram();
        controlsView.setStatisticsRetryVisible(false);
        controlsView.setStatisticsStatus(
            activeAppearanceIsCategorical()
                ? "Calculating category areas…"
                : "Calculating histogram…"
        );
        refreshActiveSessionPresentation();
    }

    /**
     * Present one successful bounded map-window or polygon selection response.
     *
     * @param {Object} statistics Validated map-window or polygon selection statistics.
     * @return {void}
     */
    function renderSelectedRasterStatistics(statistics) {
        storeRasterStatisticsResult(rasterAnalysis, statistics, "selectedArea");
        renderRasterStatistics(statistics);
    }

    /**
     * Present a map-window or polygon selection failure while retaining prior context.
     *
     * @param {Error} error Statistics request failure.
     * @return {void}
     */
    function renderSelectedRasterStatisticsError(error) {
        storeRasterStatisticsError(rasterAnalysis, error, "selectedArea");
        rasterAnalysis.rasterStatisticsIsApplicable = false;
        // Only a previously displayed histogram can stay visible. The color estimate may never have been shown.
        controlsView.setStatisticsBusy(false);
        controlsView.setStatisticsRetryVisible(
            canRetryRasterStatistics(error)
        );
        if (activeAppearanceIsCategorical()) controlsView.clearHistogram();
        const areaName = rasterAnalysis.selectedPolygonSampling === null
            ? "Selected-area"
            : rasterAnalysis.selectedPolygonSampling.area.kind === "polygonArea"
                ? rasterAnalysis.selectedPolygonSampling.filename
                : `Vector selection ${rasterAnalysis.selectedPolygonSampling.filename}, layer ` +
                    rasterAnalysis.selectedPolygonSampling.selectedDataset;
        controlsView.setStatisticsStatus(
            activeAppearanceIsCategorical()
                ? `Categorical ground areas unavailable: ${error.message}`
            : rasterAnalysis.rasterStatistics === null
                ? `${areaName} histogram unavailable: ${error.message}`
                : `${areaName} histogram unavailable: ${error.message} Previous area shown.`
        );
        refreshActiveSessionPresentation();
    }

    /**
     * Restore whole-raster statistics after clearing a map window or polygon selection.
     *
     * @return {void}
     */
    function restoreWholeRasterStatistics() {
        rasterSampleWindowController.clearPreview();
        if (bivariateMode.active) {
            bivariatePolygonSampling = null;
            bivariateSelectedBounds = null;
            bivariateSelectedCenter = null;
            bivariateSelectedWindowSizeKm = null;
            rasterSampleWindowController.clearSelection();
            renderRasterSamplingAreaControls();
            renderRasterSampleWindowGuidance("");
            requestBivariateStatistics();
            return;
        }
        rasterStatisticsController.clear();
        resetPendingRasterStatisticsState();
        rasterAnalysis.selectedRasterBounds = null;
        rasterAnalysis.selectedPolygonSampling = null;
        rasterAnalysis.selectedRasterCenter = null;
        rasterAnalysis.selectedRasterWindowSizeKm = null;
        rasterAnalysis.selectedRasterStatistics = null;
        rasterAnalysis.selectedRasterStatisticsState = "idle";
        rasterAnalysis.selectedRasterStatisticsError = null;
        rasterSampleWindowController.clearSelection();
        renderRasterSamplingAreaControls();
        renderRasterSampleWindowGuidance("");
        if (rasterAnalysis.wholeRasterStatisticsState === "ready" &&
            !rasterStatisticsMatchCategories(rasterAnalysis.wholeRasterStatistics, sessionCategoryValues(mapLayers.getRecord(activeLayerKey)?.state))) {
            void rasterStatisticsController.activate(activeRasterItem, WHOLE_RASTER_SAMPLING_AREA);
        } else if (rasterAnalysis.wholeRasterStatisticsState === "ready") {
            renderRasterStatistics(rasterAnalysis.wholeRasterStatistics);
        } else if (rasterAnalysis.wholeRasterStatisticsState === "error") {
            renderRasterStatisticsError(
                rasterAnalysis.wholeRasterStatisticsError,
                "wholeRaster"
            );
        } else {
            clearRasterStatisticsPresentation();
            if (canUseRasterMapInteractions()) {
                void rasterStatisticsController.activate(
                    activeRasterItem,
                    WHOLE_RASTER_SAMPLING_AREA
                );
            }
        }
        refreshActiveSessionPresentation();
    }

    /**
     * Describe a persistent sample selection or transient edge guidance.
     *
     * @param {string} guidance Transient controller guidance, if any.
     * @return {void}
     */
    function renderRasterSampleWindowGuidance(guidance) {
        const [presentedBounds] = getPresentedSampleWindow();
        let nextStatus;
        if (pendingVectorSelection) {
            nextStatus = "";
        } else if (guidance) {
            nextStatus = guidance;
        } else if (presentedBounds !== null) {
            const { west, south, east, north } = presentedBounds;
            nextStatus = `Sampling box · W ${west.toFixed(3)}, S ${south.toFixed(3)}, ` +
                `E ${east.toFixed(3)}, N ${north.toFixed(3)}`;
        } else if ((bivariateMode.active ? bivariatePolygonSampling : rasterAnalysis.selectedPolygonSampling) !== null) {
            const area = bivariateMode.active ? bivariatePolygonSampling : rasterAnalysis.selectedPolygonSampling;
            nextStatus = area.scopeLabel;
        } else if (bivariateMode.active) {
            nextStatus = "Entire overlap";
        } else {
            nextStatus = "Entire raster";
        }
        controlsView.setSampleWindowStatus(
            nextStatus, Boolean(guidance) && !pendingVectorSelection
        );
    }

    /**
     * Commit one map rectangle for area consumers, then refresh an active histogram.
     * Geometry selection does not require a raster; histogram reads still do.
     *
     * @param {Object} bounds Canonical selected WGS 84 bounds.
     * @param {Readonly<{longitude:number,latitude:number}>} center Original click.
     * @param {boolean} [openHistogram=true] Whether to reveal the histogram
     * workflow; delayed size edits preserve the user's active workflow.
     * @return {void}
     */
    function selectRasterSampleWindow(bounds, center, openHistogram = true) {
        boxBeforeSelectedPolygons = null;
        if (canUseRasterMapInteractions()) hasPlacedSamplingBox = true;
        if (openHistogram) onSamplingMethodChange("box");
        polygonForNextRaster = null;
        pendingVectorSelection = false;
        cancelRasterSampleWindowResize();
        const size = rasterSampleWindowController.windowSizeKm;
        const area = samplingAreaForWindow(bounds, center, size);
        const enteringComparison = !bivariateMode.active && openHistogram &&
            canUseRasterMapInteractions() && controlsView.compareNextBox;
        setHistogramSamplingArea(rasterAnalysis, area);
        if (bivariateMode.active || enteringComparison) {
            // Track the latest box for 1D restoration without sampling unselected rasters in 2D.
            const records = followsVisibleLayers ? visibleStatisticsRecords() : retainedHistogramRecords();
            for (const {entry, state} of records) {
                if (entry.key !== activeLayerKey) setHistogramSamplingArea(state.analysis, area);
            }
        }
        if (bivariateMode.active) {
            bivariatePolygonSampling = null;
            bivariateSelectedCenter = center;
            bivariateSelectedBounds = bounds;
            bivariateSelectedWindowSizeKm = size;
        }
        renderRasterSamplingAreaControls();
        renderRasterSampleWindowGuidance("");
        if (bivariateMode.active) {
            // A changed box invalidates the cached sample even while an axis is hidden.
            if (openHistogram && canUseRasterMapInteractions()) showHistogramWorkspace();
            requestBivariateStatistics();
            return;
        }
        if (!canUseRasterMapInteractions()) return;
        if (enteringComparison) {
            enterBivariateMode();
            return;
        }
        if (openHistogram) showHistogramWorkspace();
        refreshRetainedLayerHistograms(currentRasterSamplingArea());
        void rasterStatisticsController.activate(
            activeRasterItem,
            currentRasterSamplingArea()
        );
        refreshActiveSessionPresentation();
    }

    /** Sample visible original rasters for the point page, or the raster opened directly from Catalog.
     * @param {{longitude:number,latitude:number}} point Geographic coordinates reported by the map.
     * @return {void}
     */
    function inspectRasterPoint(point) {
        pointSamplesController.clear();
        if (!isCanonicalWgs84Position(point)) {
            inspectedPointSamples.clear();
            return;
        }
        const candidates = followsVisibleLayers ? rasterCursorSampleParticipants() : rasterPointSampleParticipants();
        const rasters = candidates.filter(({item}) => item.capabilities?.pixels !== false);
        omittedPointRasters = Math.max(0, rasters.length - MAXIMUM_POINT_SAMPLE_PARTICIPANTS);
        inspectedPointSamples.sample(rasters.slice(0, MAXIMUM_POINT_SAMPLE_PARTICIPANTS).map(layer => ({
            ...layer, axis: layer.axis ?? null,
        })), point);
    }

    /**
     * Explore one composition-owned map position with the current window size.
     *
     * Ordinary mode checks visible extents before selecting a histogram area.
     * When value picking is available, 2D mode also reads both pixel values to
     * highlight their paired histogram cell. The pixel API determines coverage.
     * Catalog-vector analysis returns to ordinary raster scope before selecting
     * a box. Reject noncanonical coordinates before requesting either analysis.
     *
     * @param {{lng:number,lat:number}} position Leaflet map position.
     * @param {Object} [options] Composition-owned selection notification.
     * @param {function(Object|null):void} [options.onSelected] Called synchronously
     * with the committed sampling area only when the box is accepted.
     * @param {boolean} [options.histogram] Explicitly request or suppress box placement;
     * omitted callers retain the existing automatic histogram behavior.
     * @param {boolean} [options.inspectPoint] Request durable pixel values at this click.
     * @return {boolean} Whether raster coverage makes the histogram workspace
     * relevant, including guidance when the requested box cannot be selected.
     */
    function exploreAt(position, { onSelected = () => {}, histogram, inspectPoint = false } = {}) {
        const point = {longitude: position.lng, latitude: position.lat};
        highlightInspectionPoint = inspectPoint;
        if (inspectPoint && rasterValuePickingAvailable) inspectRasterPoint(point);
        if (!canUseRasterMapInteractions() && rasterPointSampleParticipants().length === 0) {
            return false;
        }
        if (histogram === undefined && vectorSelection && (bivariateMode.active ? bivariatePolygonSampling : rasterAnalysis.selectedPolygonSampling)?.id === vectorSelection.id) {
            onSelected(getSelectedArea());
            return true;
        }
        if (!isCanonicalWgs84Position(point)) {
            pointSamplesController.clear();
            return false;
        }
        const openHistogram = histogramBoxAvailable && (histogram ?? shouldOpenRasterHistogram(point));
        if (openHistogram) {
            if (rasterAnalysis.selectedPolygonSampling !== null) {
                restoreWholeRasterStatistics();
            }
            if (rasterSampleWindowController.selectAt(position) === null) {
                // Keep controls available when the requested box is rejected.
                showHistogramWorkspace();
                return true;
            }
        }
        if (!inspectPoint && bivariateMode.active && rasterValuePickingAvailable) {
            pointSamplesController.sample(rasterPointSampleParticipants(), point);
        }
        if (openHistogram) {
            onSelected(getSelectedArea());
        }
        return openHistogram;
    }

    /** Cancel a pending box-size refresh without changing its current area. @return {void} */
    function cancelRasterSampleWindowResize() {
        if (rasterSampleWindowResizeTimeout === null) {
            return;
        }
        clock.clearTimeout(rasterSampleWindowResizeTimeout);
        rasterSampleWindowResizeTimeout = null;
    }

    /**
     * Commit the displayed box after size input settles, then request results.
     *
     * The mode and bounds identity guard prevents delayed work from replacing a
     * newer map click, polygon selection, active raster, or comparison mode.
     *
     * @param {Object} bounds Current canonical WGS 84 selected bounds.
     * @param {Object} resizedBounds Displayed bounds to commit after the delay.
     * @param {Readonly<{longitude:number,latitude:number}>} center Retained center.
     * @return {void}
     */
    function scheduleRasterSampleWindowResize(bounds, resizedBounds, center) {
        cancelRasterSampleWindowResize();
        const scheduledBivariateMode = bivariateMode.active;
        rasterSampleWindowResizeTimeout = clock.setTimeout(() => {
            rasterSampleWindowResizeTimeout = null;
            const [currentBounds] = getPresentedSampleWindow();
            if (
                bivariateMode.active !== scheduledBivariateMode ||
                currentBounds !== bounds
            ) {
                return;
            }
            selectRasterSampleWindow(resizedBounds, center, false);
        }, RASTER_SAMPLE_WINDOW_RESIZE_DEBOUNCE_MILLISECONDS);
    }

    /**
     * Discard an unfinished resize after changing box mode or entering an invalid size.
     * Restore the committed box and its controls without requesting results.
     * @return {void}
     */
    function cancelSampleWindowResize() {
        if (rasterSampleWindowResizeTimeout === null) return;
        cancelRasterSampleWindowResize();
        const [bounds, size] = getPresentedSampleWindow();
        restoreRasterSampleWindow(bounds);
        rasterSampleWindowController.setWindowSize(size);
        controlsView.setSampleWindowSize(size, MAXIMUM_RASTER_SAMPLE_WINDOW_SIZE_KM);
        renderRasterSampleWindowGuidance("");
        if (bivariateMode.active) updateBivariatePercentileValues();
        refreshActiveSessionPresentation();
        renderLayerHistogramSummaries();
        for (const record of mapLayers.retainedRecords) {
            if (record.adapter === rasterMapLayerAdapter) scheduleHistogramStyleUpdate(record.state);
        }
    }

    /**
     * Apply a side length from the slider, numeric field or map wheel shortcut.
     *
     * @param {string|number} value Candidate side length in kilometers.
     * @return {boolean} Whether box editing is available and the size was accepted.
     */
    function setRasterSampleWindowSize(value) {
        if (!histogramBoxAvailable) return false;
        const wasResizing = rasterSampleWindowResizeTimeout !== null;
        const sideLengthKm = Number(value);
        renderRasterSampleWindowGuidance("");
        try {
            rasterSampleWindowController.setWindowSize(sideLengthKm);
        } catch {
            cancelSampleWindowResize();
            controlsView.setSampleWindowInvalid(true);
            controlsView.setSampleWindowStatus(
                `Enter a whole-number box width from 1 to ` +
                `${MAXIMUM_RASTER_SAMPLE_WINDOW_SIZE_KM} km.`
            );
            return false;
        }
        controlsView.setSampleWindowInvalid(false);
        controlsView.setSampleWindowSize(sideLengthKm, MAXIMUM_RASTER_SAMPLE_WINDOW_SIZE_KM);
        const [presentedBounds, presentedWindowSizeKm, center] =
            getPresentedSampleWindow();
        if (
            presentedBounds !== null &&
            presentedWindowSizeKm !== sideLengthKm
        ) {
            const resizedBounds = rasterSampleWindowController.resizeSelectionAt({lng: center.longitude, lat: center.latitude});
            if (resizedBounds === null) {
                cancelRasterSampleWindowResize();
                restoreRasterSampleWindow(presentedBounds);
            } else {
                controlsView.setSampleWindowStatus(
                    `Updating the selected map box to ${sideLengthKm} km × ` +
                    `${sideLengthKm} km. Histograms still show the previous area.`, true
                );
                scheduleRasterSampleWindowResize(presentedBounds, resizedBounds, center);
            }
        } else {
            cancelRasterSampleWindowResize();
            if (presentedBounds !== null) restoreRasterSampleWindow(presentedBounds);
        }
        if (bivariateMode.active) updateBivariatePercentileValues();
        refreshActiveSessionPresentation();
        renderLayerHistogramSummaries();
        if (wasResizing && rasterSampleWindowResizeTimeout === null) {
            for (const record of mapLayers.retainedRecords) {
                if (record.adapter === rasterMapLayerAdapter) scheduleHistogramStyleUpdate(record.state);
            }
        }
        return true;
    }

    /**
     * Resize the pointer preview or committed box on Alt + vertical scroll before Leaflet handles zoom.
     * Accumulate small trackpad movements. One wheel step changes the side length
     * by about ten percent and always moves at least one kilometer within the limits.
     * @param {WheelEvent} event Wheel input over the map viewport.
     * @return {void}
     */
    function handleSampleBoxWheel(event) {
        const placingBox = explicitBoxPlacement && canUseRasterMapInteractions() && !pendingVectorSelection;
        if (sampleWindowPane.hidden || !histogramBoxAvailable || !pointerInspectionEnabled ||
            !event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || !event.deltaY ||
            !(placingBox || controlsView.isSamplingBoxSelected()) ||
            event.target.closest(".leaflet-control, .leaflet-popup")) {
            boxWheelRemainder = 0;
            return;
        }
        event.preventDefault();
        event.stopImmediatePropagation();
        // A wheel notch is commonly reported as 100 pixels, three lines or one page.
        const unitsPerStep = event.deltaMode === 1 ? 3 : event.deltaMode === 2 ? 1 : 100;
        const movement = -event.deltaY / unitsPerStep;
        if (boxWheelRemainder * movement < 0) boxWheelRemainder = 0;
        boxWheelRemainder += movement;
        const steps = Math.trunc(boxWheelRemainder);
        if (!steps) return;
        boxWheelRemainder -= steps;
        const current = rasterSampleWindowController.windowSizeKm;
        const scaled = Math.round(current * 1.1 ** steps);
        const next = steps > 0 ? Math.max(current + steps, scaled) : Math.min(current + steps, scaled);
        const size = Math.max(1, Math.min(MAXIMUM_RASTER_SAMPLE_WINDOW_SIZE_KM, next));
        if (size !== current) setRasterSampleWindowSize(size);
    }

    /**
     * Restore sample controls and map interaction for a changed Item.
     *
     * @return {void}
     */
    function resetRasterSampleWindow() {
        cancelRasterSampleWindowResize();
        rasterSampleWindowController.clear();
        rasterStatisticsController.clear();
        resetPendingRasterStatisticsState();
        rasterAnalysis.selectedRasterBounds = null;
        rasterAnalysis.selectedPolygonSampling = null;
        rasterAnalysis.selectedRasterCenter = null;
        rasterAnalysis.selectedRasterWindowSizeKm = null;
        rasterAnalysis.selectedRasterStatistics = null;
        rasterAnalysis.selectedRasterStatisticsState = "idle";
        rasterAnalysis.selectedRasterStatisticsError = null;
        setRasterSampleWindowSize(DEFAULT_RASTER_SAMPLE_WINDOW_SIZE_KM);
        renderRasterSamplingAreaControls();
        renderRasterSampleWindowGuidance("");
    }

    /**
     * Select explicit polygons and disable pointer-window previews.
     *
     * @param {Readonly<Object>} selection Polygon area snapshot and display label.
     *
     * @return {void}
     */
    function usePolygonSamplingForRasterStatistics(selection) {
        invalidVectorSamplingId = null;
        cancelRasterSampleWindowResize();
        if (bivariateMode.active) {
            if (!selection) return;
            rasterAnalysis.selectedPolygonSampling = selection;
            rasterAnalysis.selectedRasterBounds = null;
            for (const record of mapLayers.retainedRecords) {
                if (record.adapter === rasterMapLayerAdapter) replaceSessionPolygonSampling(record.state, selection);
            }
            refreshActiveSessionPresentation();
            bivariatePolygonSampling = selection;
            bivariateSelectedBounds = null;
            rasterSampleWindowController.clear();
            renderRasterSamplingAreaControls();
            showHistogramWorkspace();
            requestBivariateStatistics();
            return;
        }
        if (
            selection === null ||
            activeRasterItem === null
        ) {
            renderRasterSamplingAreaControls();
            return;
        }
        rasterStatisticsController.clear();
        resetPendingRasterStatisticsState();
        rasterAnalysis.selectedRasterBounds = null;
        rasterAnalysis.selectedPolygonSampling = selection;
        rasterAnalysis.selectedRasterCenter = null;
        rasterAnalysis.selectedRasterWindowSizeKm = null;
        rasterAnalysis.selectedRasterStatistics = null;
        rasterAnalysis.selectedRasterStatisticsState = "idle";
        rasterAnalysis.selectedRasterStatisticsError = null;
        rasterSampleWindowController.clear();
        renderRasterSamplingAreaControls();
        renderRasterSampleWindowGuidance("");
        showHistogramWorkspace();
        refreshRetainedLayerHistograms(currentRasterSamplingArea());
        if (canUseRasterMapInteractions()) {
            void rasterStatisticsController.activate(
                activeRasterItem,
                currentRasterSamplingArea()
            );
        }
        refreshActiveSessionPresentation();
    }

    /**
     * Highlight the paired histogram cell when both clicked values are available.
     *
     * @param {{position:Readonly<Object>,samples:ReadonlyArray<Object>}|null}
     * snapshot Current point values or null after lifecycle clearing.
     * @return {void}
     */
    function highlightPairedHistogramPoint(snapshot) {
        const axes = getBivariatePairCandidates();
        if (snapshot === null || axes === null) return;
        const x = snapshot.samples.find(sample => sample.key === axes.xCandidate.key);
        const y = snapshot.samples.find(sample => sample.key === axes.yCandidate.key);
        if (x?.state === "value" && y?.state === "value") {
            controlsView.highlightPairedStatistics?.(x.value, y.value);
        }
    }

    /**
     * Present or clear one transient cursor-stack snapshot on the map.
     *
     * @param {{samples:ReadonlyArray<Object>,omittedCount:number}|null}
     * snapshot Current progressive cursor values or null after clearing.
     * @return {void}
     */
    function renderRasterCursorSamples(snapshot) {
        if (snapshot === null) {
            cursorValuesView.clear();
            return;
        }
        if (!pixelPickerEnabled || !pointerInspectionEnabled) return;
        cursorValuesView.render(presentPixelReadouts(snapshot));
    }

    /**
     * Resolve only the committed map-specific categorical presentation for a key.
     * Detached analysis and continuous layers retain ordinary numeric display.
     * This lookup never controls sampling membership, authorization, or requests.
     *
     * @param {string} key Catalog participant's retained map-layer key.
     * @return {Readonly<import("./categorical-style.js").CategoricalRasterStyle>|null}
     * Normalized immutable category table, or no categorical presentation.
     */
    function categoricalStyleForPixelPresentation(key) {
        const record = mapLayers.getRecord(key);
        return record?.adapter === rasterMapLayerAdapter &&
            record.state.appearanceMode === "categorical"
            ? record.state.categoricalStyle : null;
    }

    /**
     * Prepare pixel values and units for the map's hover and point inspection views.
     *
     * @param {Readonly<import("./categorical-presentation.js").RasterPixelPresentationSnapshot>|null} snapshot Point or cursor results.
     * @return {Readonly<import("./categorical-presentation.js").RasterPixelPresentationSnapshot>|null} Readouts alongside the original numbers.
     */
    function presentPixelReadouts(snapshot) {
        return presentRasterPixelSnapshot(snapshot, categoricalStyleForPixelPresentation);
    }

    /**
     * Re-present cursor values after a committed style change.
     * The cursor view owns the displayed location while another read is pending;
     * its refresh port preserves that location and never invokes a sample request.
     *
     * @return {void}
     */
    function refreshRasterPixelPresentation() {
        cursorValuesView.refreshPresentation?.(presentPixelReadouts);
    }

    /**
     * Enable pointer inspection when composition returns to map exploration.
     * Disabling cancels transient reads without changing the user's picker preference.
     * @param {boolean} enabled Whether pointer movement may request raster values.
     * @return {void}
     */
    function setPointerInspectionEnabled(enabled) {
        pointerInspectionEnabled = enabled;
        if (!enabled) handleMapMouseLeave();
        updateFirstSampleHint();
    }

    /**
     * Apply visitor choices to raster inputs and cancel newly unavailable transient work.
     * Completed sampling areas remain available to their consumers.
     * @param {{rasterValues:boolean,histogramBox:boolean}} choices Effective choices from composition.
     * @return {void}
     */
    function setMapInspectionAvailability({ rasterValues, histogramBox }) {
        if (rasterValuePickingAvailable !== rasterValues) {
            rasterValuePickingAvailable = rasterValues;
            if (!rasterValues) {
                hidePixelPicker();
                pointSamplesController.clear();
                inspectedPointSamples.clear();
            }
        }
        if (histogramBoxAvailable === histogramBox) return;
        histogramBoxAvailable = histogramBox;
        controlsView.setSamplingBoxAvailable?.(histogramBox);
        if (!histogramBox) {
            boxWheelRemainder = 0;
            cancelSampleWindowResize();
            rasterSampleWindowController.clearPreview();
        }
        renderRasterSampleWindowGuidance("");
        updateFirstSampleHint();
    }

    /** Enable or hide raster pixel sampling for the selected pointer action.
     * @param {boolean} enabled Whether pointer movement should pick raster values.
     * @return {void}
     */
    function setPixelPickingEnabled(enabled) {
        pixelPickingActive = enabled;
        if (enabled) showPixelPicker();
        else hidePixelPicker();
    }

    /** Hide or restore the map outline without changing the sampled area or requesting new statistics.
     * @param {boolean} visible Whether the foreground task uses the sampling box.
     * @return {void}
     */
    function setSamplingBoxVisible(visible) {
        sampleWindowPane.hidden = !visible;
        if (!visible) {
            boxWheelRemainder = 0;
            rasterSampleWindowController.clearPreview();
        }
    }

    /** Enable box previews and first-sample guidance independently of pixel picking.
     * @param {boolean} enabled Whether pointer movement should preview a sampling box.
     * @param {{explicit?:boolean}} [options] Whether the user chose to place a new box.
     * @return {void}
     */
    function setSamplingBoxPointerEnabled(enabled, {explicit = false} = {}) {
        explicitBoxPlacement = enabled && explicit;
        samplingBoxPointerEnabled = enabled;
        if (!enabled) rasterSampleWindowController.clearPreview();
        updateFirstSampleHint();
    }

    /** Offer the first sample when the map returns from a foreground tool to ordinary browsing.
     * @param {boolean} enabled Whether the map has no expanded foreground tool.
     * @return {void}
     */
    function setFirstSampleHintEnabled(enabled) {
        firstSampleHintEnabled = enabled;
        updateFirstSampleHint();
    }

    /** Hide the pixel picker and cancel its transient sampling operation. */
    function hidePixelPicker() {
        pixelPickerEnabled = false;
        rasterCursorPosition = null;
        cursorSamplesController.clear();
        cursorValuesView.setEnabled?.(false, pixelPickingActive && rasterValuePickingAvailable);
    }

    /** Restore pixel sampling for the next settled map-pointer position. */
    function showPixelPicker() {
        if (!pixelPickingActive || !rasterValuePickingAvailable) return;
        pixelPickerEnabled = true;
        cursorValuesView.setEnabled?.(true);
    }

    /**
     * Mark the editing session's manual change and schedule its renderer update.
     * Missing sessions and paired-mode targets are ignored.
     *
     * @param {boolean} isColor Whether a color input changed.
     * @return {void}
     */
    function handleStyleInput(isColor) {
        const session = editingSession();
        if (session === null || editingAppearanceMode === "categorical" || bivariateMode.contains(session.key)) return;
        session.rasterStyleWasEdited = true;
        if (session.key === activeLayerKey) rasterStyleWasEdited = true;
        if (isColor) {
            controlsView.setPaletteName("custom");
        }
        scheduleRasterStyleCommit();
    }

    /**
     * Select the editor mode, applying only a complete valid configuration.
     * An empty or invalid category draft leaves the last rendered mode intact.
     * @param {"continuous"|"categorical"} mode Requested appearance editor.
     * @return {void}
     * @throws {TypeError} If the control supplies an unsupported mode.
     */
    function handleAppearanceModeChange(mode) {
        if (mode !== "continuous" && mode !== "categorical") {
            throw new TypeError("Unsupported raster appearance mode.");
        }
        const session = editingSession();
        if (session === null || bivariateMode.contains(session.key)) return;
        if (rasterStyleCommitTimeout !== null) commitRasterStyle();
        editingAppearanceMode = mode;
        controlsView.setAppearanceMode?.(mode);
        if (mode === "categorical") {
            commitCategoricalStyle();
        } else {
            session.appearanceMode = "continuous";
            applySessionStyle(session, session.rasterStyle, session.paletteName,
                session.rasterStyleWasEdited, session.stylePercentiles);
            controlsView.setStyle(session.rasterStyle, session.paletteName, session.stylePercentiles);
            refreshSessionStatisticsForAppearance(session);
            renderBivariateAvailability();
            renderLayerStack();
            controlsView.setAppearanceStatus("");
        }
        refreshStyle();
    }

    /**
     * Validate and apply the editing layer's complete category table atomically.
     * Invalid drafts remain in the editor and never enter rendering or persistence.
     * @return {void}
     */
    function commitCategoricalStyle() {
        const session = editingSession();
        if (session === null || editingAppearanceMode !== "categorical" ||
            bivariateMode.contains(session.key)) return;
        try {
            const style = controlsView.readCategoricalStyle();
            const parameters = { raster_style: buildCategoricalRasterStyleParameter(style) };
            if (session.layer) setRasterWmsStyle(session.layer, parameters);
            session.categoricalStyle = style;
            session.appearanceMode = "categorical";
            controlsView.renderCategoricalError?.();
        } catch (error) {
            controlsView.renderCategoricalError?.(error);
            controlsView.setAppearanceStatus("The map keeps its last valid appearance until every category is valid.");
            return;
        }
        refreshSessionStatisticsForAppearance(session);
        if (session.key === activeLayerKey && rasterAnalysis.rasterStatisticsIsApplicable) presentCategoricalHistogram();
        syncBivariateCandidate(session);
        refreshRasterPixelPresentation();
        renderBivariateAvailability();
        refreshStyle();
        renderLayerStack();
        controlsView.setAppearanceStatus("");
    }

    /**
     * Validate category edits immediately and debounce valid map updates.
     * @return {void}
     */
    function handleCategoricalStyleInput() {
        const session = editingSession();
        if (session === null || editingAppearanceMode !== "categorical" ||
            bivariateMode.contains(session.key)) return;
        try {
            controlsView.readCategoricalStyle();
            controlsView.renderCategoricalError?.();
        } catch (error) {
            controlsView.renderCategoricalError?.(error);
        }
        scheduleRasterStyleCommit();
    }

    /**
     * Apply the palette selected in the controls to the editing session's style.
     *
     * @return {void}
     */
    function handlePaletteChange() {
        if (editingAppearanceMode === "categorical") return;
        const paletteName = controlsView.getPaletteName();
        if (paletteName === "custom") {
            return;
        }
        const session = editingSession();
        if (session === null || bivariateMode.contains(session.key)) return;
        session.rasterStyleWasEdited = true;
        if (session.key === activeLayerKey) rasterStyleWasEdited = true;
        const candidate = validateRasterStyleControls();
        if (candidate === null) {
            controlsView.setPaletteName("custom");
            return;
        }
        controlsView.setStyle(
            applyRasterColorPalette(candidate, paletteName),
            paletteName
        );
        commitRasterStyle();
    }

    /**
     * Reset and commit the editing session's initial colors and reference range.
     * Missing sessions and paired-mode targets are ignored.
     *
     * @return {void}
     */
    function handleResetStyle() {
        const session = editingSession();
        if (session === null || editingAppearanceMode === "categorical" || bivariateMode.contains(session.key)) return;
        session.rasterStyleWasEdited = true;
        if (session.key === activeLayerKey) rasterStyleWasEdited = true;
        resetRasterStyle();
        commitRasterStyle();
    }

    /**
     * Switch explicitly between one- and two-dimensional histogram modes.
     *
     * @param {string} mode Explicit mode identity.
     * @return {void}
     * @throws {Error} If the control supplies an unknown mode.
     */
    function handleBivariateModeChange(mode) {
        if (mode === "bivariate") {
            enterBivariateMode();
            return;
        }
        if (mode === "overlay") {
            leaveBivariateMode();
            return;
        }
        throw new Error(`Unknown raster histogram mode: ${mode}`);
    }

    /** Select one continuous layer without changing the other axis or the map order.
     * @param {"x"|"y"} axis Menu the user changed.
     * @param {string} key Selected layer identity.
     * @return {void}
     */
    function handleBivariateAxisChange(axis, key) {
        if (!bivariateMode.active && !controlsView.compareNextBox) return;
        const keys = comparisonAxisKeys();
        if (!keys.length || keys.includes(key) ||
            !bivariateCandidates.some(layer => layer.key === key && layer.appearanceMode !== "categorical")) return;
        keys[axis === "x" ? 0 : 1] = key;
        if (bivariateMode.active) {
            if (rasterStyleCommitTimeout !== null) commitRasterStyle();
            changeBivariatePair(keys);
            renderLayerStack();
        } else {
            preferredAxisKeys = keys;
            renderBivariateAvailability();
        }
    }

    /** Show only the hidden copies still assigned to the comparison.
     * @return {void}
     */
    function showBivariateLayers() {
        for (const layer of hiddenComparisonLayers()) mapLayers.setVisible(layer.key, true);
    }

    /**
     * Apply one of the eight shared ESOS-C coordinated palettes.
     *
     * @param {string} paletteName Registered bivariate palette identity.
     * @return {void}
     */
    function handleBivariatePaletteChange(paletteName) {
        if (!styleEditingEnabled || !bivariateMode.active) return;
        bivariateMode.setPalette(paletteName);
        applyBivariatePresentation();
        renderLayerStack();
    }

    /**
     * Swap staged axes or recalculate the comparison on the new X raster's grid.
     *
     * @return {Promise<Object|null>} New full sample for restoring the swapped display limits.
     */
    async function handleBivariateSwapAxes() {
        if (!bivariateMode.active) {
            if (controlsView.compareNextBox) {
                preferredAxisKeys = comparisonAxisKeys().reverse();
                renderBivariateAvailability();
            }
            return null;
        }
        bivariateStatistics = null;
        bivariateMode.swap();
        applyBivariatePresentation();
        pointSamplesController.synchronize(rasterPointSampleParticipants());
        renderLayerStack();
        return requestBivariateStatistics();
    }

    /**
     * Retry the current ordered pair and bounded area while 2D mode is active.
     *
     * @return {void}
     */
    function handleRetryPairedStatistics() {
        if (!bivariateMode.active) return;
        void pairedStatisticsController.retry();
    }

    /**
     * Preview both axes from the current paired marginals. Missing statistics,
     * invalid percentile ordering, and constant/collapsed ranges cannot apply.
     *
     * @return {Partial<Record<"x"|"y", {minimum:number,midpoint:number,maximum:number}>>} Applicable numeric ranges indexed by axis.
     */
    function updateBivariatePercentileValues() {
        const ranges = {};
        const candidates = getBivariatePairCandidates();
        const available = candidates !== null && bivariateStatistics !== null && rasterSampleWindowResizeTimeout === null;
        for (const axis of ["x", "y"]) {
            const percentiles = getBivariatePercentiles(axis);
            const { lower, middle, upper } = percentiles;
            let message = "Updating histogram…";
            let values = null;
            let invalid = false;
            if (![lower, middle, upper].every(Number.isFinite) ||
                !(0 <= lower && lower < middle && middle < upper && upper <= 100)) {
                message = "Choose increasing percentiles between 0 and 100.";
                invalid = true;
            } else if (available) {
                const estimates = [lower, middle, upper].map((percentile) =>
                    estimateRasterPairedHistogramPercentile(bivariateStatistics, axis, percentile));
                const [minimum, midpoint, maximum] = estimates;
                const valueUnit = getRasterBandDisplayUnit(candidates[`${axis}Candidate`].item);
                values = Object.fromEntries(["lower", "middle", "upper"].map((name, index) =>
                    [name, formatHistogramMagnitude(estimates[index], 4, valueUnit)]));
                if (minimum < midpoint && midpoint < maximum) {
                    ranges[axis] = { minimum, midpoint, maximum };
                    message = axis === "x" ? "Estimates use pixels with data in both rasters." : "";
                } else {
                    message = "At least two percentiles have the same value in this sample.";
                }
            }
            controlsView.renderBivariatePercentiles(axis, {
                values, range: ranges[axis] ?? null, message, invalid, available,
                settings: percentiles, applicable: ranges[axis] !== undefined,
            });
        }
        return ranges;
    }

    /**
     * Return this paired view's retained percentile choices, following axis swaps.
     * New pairs start at 5/50/95 with ongoing map rescaling turned off.
     * Inactive axes return defaults without retaining a view entry.
     * @param {"x"|"y"} axis Current paired axis.
     * @return {import("./percentile-controls-view.js").HistogramPercentileSettings} Pair-local choices.
     */
    function getBivariatePercentiles(axis) {
        const key = bivariateMode[`${axis}Key`];
        const defaults = { ...DEFAULT_RASTER_PERCENTILES, rescale: false };
        if (key === null) return defaults;
        if (!bivariatePercentiles.has(key)) bivariatePercentiles.set(key, defaults);
        return bivariatePercentiles.get(key);
    }

    /**
     * Set usable paired percentile ranges without changing ordinary raster styles.
     * Initial results fill only missing overrides; matching opts an axis into later updates.
     * @param {boolean} initialize Whether missing ranges should receive their first sample.
     * @return {boolean} Whether any committed paired range changed.
     */
    function applyBivariatePercentileRanges(initialize) {
        const ranges = updateBivariatePercentileValues();
        let changed = false;
        for (const axis of ["x", "y"]) {
            const key = bivariateMode[`${axis}Key`];
            const previous = bivariateMode.getRange(key);
            const range = ranges[axis];
            if (!range || !(getBivariatePercentiles(axis).rescale || initialize && previous === null)) continue;
            if (previous && ["minimum", "midpoint", "maximum"].every(name => previous[name] === range[name])) continue;
            bivariateMode.setRange(key, range);
            changed = true;
        }
        return changed;
    }

    /** Cancel an uncommitted paired color update without changing its last range. @return {void} */
    function cancelBivariateStyleUpdate() {
        if (bivariateStyleTimeout === null) return;
        clock.clearTimeout(bivariateStyleTimeout);
        bivariateStyleTimeout = null;
    }

    /**
     * Retain one axis's draft and coalesce opted-in color updates using the current sample.
     * Waiting or replaced samples cannot apply an older range; slider edits never resample.
     * @param {"x"|"y"} axis Axis whose sliders or matching checkbox changed.
     * @return {void}
     */
    function handleBivariatePercentileInput(axis) {
        if (!bivariateMode.active) return;
        const settings = controlsView.readBivariatePercentiles(axis);
        bivariatePercentiles.set(bivariateMode[`${axis}Key`], {...settings, rescale: styleEditingEnabled && settings.rescale});
        const ranges = updateBivariatePercentileValues();
        if (!styleEditingEnabled || !["x", "y"].some(name => getBivariatePercentiles(name).rescale && ranges[name])) {
            cancelBivariateStyleUpdate();
            return;
        }
        if (bivariateStyleTimeout !== null) return;
        const statistics = bivariateStatistics;
        bivariateStyleTimeout = clock.setTimeout(() => {
            bivariateStyleTimeout = null;
            if (!bivariateMode.active || statistics !== bivariateStatistics || rasterSampleWindowResizeTimeout !== null) return;
            if (!applyBivariatePercentileRanges(false)) return;
            applyBivariatePresentation();
            renderLayerStack();
        }, RASTER_STYLE_DEBOUNCE_MILLISECONDS);
    }

    /**
     * Retry statistics for the current selected or whole-raster scope.
     *
     * @return {void}
     */
    function handleRetryStatistics() {
        showHistogramWorkspace();
        refreshRetainedLayerHistograms(currentRasterSamplingArea());
        if (hasSelectedRasterSamplingArea()) {
            rasterAnalysis.selectedRasterStatisticsState = "idle";
            void rasterStatisticsController.activate(
                activeRasterItem,
                currentRasterSamplingArea()
            );
        } else {
            rasterAnalysis.wholeRasterStatisticsState = "idle";
            void rasterStatisticsController.activate(
                activeRasterItem,
                WHOLE_RASTER_SAMPLING_AREA
            );
        }
    }

    /**
     * Restore the last valid sample-window size after a completed invalid edit.
     *
     * @param {string} value Candidate numeric side length.
     * @return {void}
     */
    function handleSampleWindowNumberChange(value) {
        if (!setRasterSampleWindowSize(value)) {
            setRasterSampleWindowSize(rasterSampleWindowController.windowSizeKm);
        }
    }

    /**
     * Restore whole-raster statistics from an explicit control action and
     * optionally reveal the contextual histogram that receives the restored result.
     *
     * @param {boolean} [showResults=true] Open results unless the user is about to place a box.
     * @return {void}
     */
    function handleClearSampleWindow(showResults = true) {
        boxBeforeSelectedPolygons = null;
        onSamplingMethodChange(showResults ? "whole" : "box");
        polygonForNextRaster = null;
        pendingVectorSelection = false;
        cancelRasterSampleWindowResize();
        restoreWholeRasterStatistics();
        if (!bivariateMode.active) {
            refreshRetainedLayerHistograms(WHOLE_RASTER_SAMPLING_AREA);
        }
        renderLayerHistogramSummaries();
        if (showResults) showHistogramWorkspace();
    }

    /** Restore the sampled square when switching back from polygons, or wait for a map click.
     * @return {boolean} Whether a committed geodesic box is ready to show in the histogram.
     */
    function useHistogramBox() {
        if (!histogramBoxAvailable) return false;
        if (getSelectedArea()?.kind === "samplingBox") return true;
        if (boxBeforeSelectedPolygons) {
            const {center, sideLengthKm} = boxBeforeSelectedPolygons;
            setRasterSampleWindowSize(sideLengthKm);
            return rasterSampleWindowController.selectAt({lng: center.longitude, lat: center.latitude}) !== null;
        }
        if (pendingVectorSelection || polygonForNextRaster || initialPolygonSamplingArea()) handleClearSampleWindow(false);
        return false;
    }

    /**
     * Preview the first eligible or currently selected box and update the independent pixel picker.
     *
     * @param {Object} mapEvent Leaflet mousemove event in the single map world.
     * @return {void}
     */
    function handleMapMouseMove(mapEvent) {
        if (!pointerInspectionEnabled || mapDragging) return;
        const point = {
            longitude: mapEvent.latlng.lng,
            latitude: mapEvent.latlng.lat,
        };
        if (!isCanonicalWgs84Position(point)) {
            rasterSampleWindowController.clearPreview();
            rasterCursorPosition = null;
            cursorSamplesController.clear();
            return;
        }
        const overMapControl = mapEvent.originalEvent?.target?.closest?.(".leaflet-control");
        if (!sampleWindowPane.hidden && histogramBoxAvailable && samplingBoxPointerEnabled && !overMapControl &&
            canUseRasterMapInteractions() && (explicitBoxPlacement || controlsView.isSamplingBoxSelected() ||
            (canOfferFirstSample() && shouldOpenRasterHistogram(point)))) {
            rasterSampleWindowController.previewAt(mapEvent.latlng);
        } else {
            rasterSampleWindowController.clearPreview();
        }
        if (!pixelPickerEnabled) {
            return;
        }
        cursorValuesView.move?.({
            clientX: mapEvent.originalEvent?.clientX,
            clientY: mapEvent.originalEvent?.clientY,
        });
        rasterCursorPosition = Object.freeze(point);
        cursorSamplesController.move(
            rasterCursorSampleParticipants(),
            point
        );
    }

    /**
     * Remove the sample-window preview after the pointer leaves the map.
     *
     * @return {void}
     */
    function handleMapMouseLeave() {
        boxWheelRemainder = 0;
        rasterSampleWindowController.clearPreview();
        rasterCursorPosition = null;
        cursorSamplesController.clear();
    }

    /** Remove the hover box and suspend cursor reads while the map moves. @return {void} */
    function handleMapDragStart() {
        mapDragging = true;
        rasterSampleWindowController.clearPreview();
        rasterCursorPosition = null;
        cursorSamplesController.clear();
    }

    /** Refine display-only geodesic segments for the map's new pixel scale.
     * @return {void}
     */
    function handleMapZoomEnd() { rasterSampleWindowController.refreshGeometry(); }

    /** Resume dwell-based sampling after map movement completes. @return {void} */
    function handleMapDragEnd() {
        mapDragging = false;
    }

    /**
     * Remove one Catalog Item from the retained layer stack.
     *
     * @param {Object} item Catalog STAC Item.
     * @return {void}
     */
    function remove(item) {
        mapLayers.remove(item);
        renderLayerHistogramSummaries();
    }

    /**
     * Remove every retained raster and interaction, including pending category
     * imports that must not outlive their editing target.
     *
     * @return {void}
     */
    function clear() {
        polygonForNextRaster = null;
        clearing = true;
        rasterAnalysis.histogramFilter?.request.abort();
        for (const key of histogramStyleTimers.keys()) cancelHistogramStyleUpdate(key);
        pendingVectorSelection = false;
        controlsView.cancelCategoricalImport?.();
        editingLayerKey = null;
        cancelRasterSampleWindowResize();
        if (rasterStyleCommitTimeout !== null) {
            clock.clearTimeout(rasterStyleCommitTimeout);
            rasterStyleCommitTimeout = null;
        }
        leaveBivariateMode(null, false);
        deactivateActiveLayer();
        mapLayers.deactivatePresentation();
        analysisRasterSession = null;
        mapLayers.removeOwned(rasterMapLayerAdapter);
        pointSamplesController.clear();
        inspectedPointSamples.clear();
        cursorSamplesController.clear();
        rasterStatisticsController.clear();
        pairedStatisticsController.clear();
        rasterSampleWindowController.clear();
        activeRasterItem = null;
        activeLayerKey = null;
        rasterStyle = { ...DEFAULT_RASTER_STYLE };
        rasterStyleWasEdited = false;
        rasterAnalysis = createRasterAnalysisState();
        bivariateStatistics = null;
        bivariateCandidates = [];
        preferredAxisKeys = null;
        bivariateSelectedBounds = null;
        bivariateSelectedCenter = null;
        bivariateSelectedWindowSizeKm = null;
        controlsView.setControlsVisible(false);
        controlsView.renderLayerHistograms([], null);
        cursorValuesView.clear();
        controlsView.renderBivariateMode?.({ active: false });
        controlsView.setAppearanceEnabled?.(styleEditingEnabled);
        controlsView.setUnivariateHistogramVisible?.(true);
        controlsView.setSamplingAreaMode("none", "No raster selected");
        renderBivariateAvailability();
        visibleHistogramSignature = null;
        rasterCursorPosition = null;
        mapDragging = false;
        clearing = false;
        onHistogramChange(null);
    }

    /**
     * Clear all retained raster interactions and restore default style inputs.
     *
     * @return {void}
     */
    function reset() {
        clear();
        resetRasterStyle();
    }

    /**
     * Publish and retain one selected Catalog raster.
     *
     * @param {Object} item Selected mounted GeoTIFF STAC Item.
     * @param {import("../map-layers/controller.js").LayerAddition} [addition] Options for a new view only.
     * @return {Promise<Object|null>} Published raster or null after invalidation or cancellation.
     * @throws {Error} If publication or Leaflet layer construction fails.
     */
    async function show(item, addition) {
        const publication = await mapLayers.show(item, rasterMapLayerAdapter, addition);
        renderLayerHistogramSummaries();
        return publication;
    }

    /** Publish a source for immediate attachment or the saved map's ordered batch.
     * @param {Object} raster Original source, metadata, label, group and capabilities.
     * @param {Object} lifecycle Composition-supplied info, Undo and removal callbacks.
     * @param {Object} [presentation={}] Initial names, group, visibility, opacity, appearance, isCustom flag, signal, isCurrent and stage flag.
     * @return {Promise<Object|null>} Retained record, detached layer if stage is true, or null after cancellation.
     * @throws {Error} If identity, appearance or layer construction fails.
     */
    async function showSource(raster, lifecycle, presentation = {}) {
        const publication = await publishRaster(raster, undefined, presentation.signal);
        if (presentation.signal?.aborted || presentation.isCurrent?.() === false) return null;
        const key = rasterSourceKey(raster);
        const source = {key, label: raster.label, isCustom: true, raster, lifecycle, ...presentation, publication};
        if (presentation.stage) return mapLayers.stageLocal(source, rasterMapLayerAdapter);
        const record = mapLayers.addLocal(source, rasterMapLayerAdapter);
        renderLayerHistogramSummaries();
        return record;
    }

    /** Describe a temporal layer with its variable's measurement and units, even before selecting a date.
     * @param {Object} item Catalog temporal Item.
     * @param {{variable:string,time?:string}} selection Variable and optional exact observation time.
     * @param {boolean} available Whether this observation remains admitted.
     * @param {Object<string,string>} [starts] Inclusive starts for explicit ranges.
     * @param {string} [range] Statistic and covered dates when a calculated range replaces this observation.
     * @return {Object} Numerical source and presentation metadata, including the editable name and selection details.
     */
    function temporalRaster(item, selection, available, starts, range) {
        const variable = item.properties["cube:variables"][selection.variable];
        const period = item.properties["eolab:time_labels"];
        const {measurement, ...nameParts} = getTemporalNameParts(item, selection, starts?.[selection.time], range);
        return {
            source: {collectionId: item.collection, itemId: item.id, ...(selection.time ? selection : {})},
            intervalStart: starts?.[selection.time],
            observationPeriod: available ? observationPeriod(selection.time, selection.time, period, starts) : null,
            nameParts, measurement,
            label: nameParts.sourceName + nameParts.nameSuffix,
            bbox: item.bbox,
            assets: {data: {"raster:bands": [{
                unit: variable?.unit, description: variable?.description ?? selection.variable,
            }]}},
            capabilities: {pixels: available, statistics: available, calculations: available, modelInput: false},
        };
    }

    /** Show the requested variable and month while their observation time is being looked up.
     * Once selected, show the exact observation and its publication status.
     * @param {Object} record Temporal raster record.
     * @return {void}
     */
    function renderTemporalControls(record) {
        const temporal = record.state.temporal;
        const pending = temporal.pendingMonthChoice;
        const variables = temporal.item.properties["cube:variables"];
        const variable = pending?.variable ?? temporal.selection.variable;
        temporal.controls.render({
            variables: Object.entries(variables).map(([id, value]) => ({id, label: observationVariableLabel(value, id), units: value.unit})),
            variable,
            month: temporal.month,
            time: pending ? null : temporal.selection.time,
            months: temporal.months,
            period: observationDisplayPeriod(temporal.item.properties["eolab:time_labels"], variables[variable]),
            intervalStarts: temporal.intervalStarts,
            times: temporal.times, loading: temporal.loading, error: temporal.error,
        });
    }

    /** Set the cube row's source and discard analysis from the previous raster.
     * An admitted observation becomes the exact target for subsequent retries.
     * A change of units ends the pair and resets its appearance. With compatible
     * units, only unedited colors follow a new variable. Dates keep their colors.
     * @param {Object} record Retained temporal raster.
     * @param {{variable:string,time?:string}} selection Variable alone before the first date is known, otherwise an exact observation.
     * @param {boolean} available Whether numerical readers may use the selection.
     * @param {Object|null} [publication] Already authorized publication for this exact observation.
     * @param {boolean} [keepPreviousFrame] Keep the drawn date visible while replacing it in the same variable.
     * @param {{raster:Object,label:string}|null} [range] Display the statistic in this row while retaining its selected observation.
     * @return {void}
     */
    function selectTemporalObservation(record, selection, available, publication = null, keepPreviousFrame = false, range = null) {
        const session = record.state, temporal = session.temporal;
        session.analysis.histogramFilter?.request.abort();
        cancelHistogramStyleUpdate(session.key);
        if (rasterStyleCommitTimeout !== null) commitRasterStyle();
        const unit = temporal.item.properties["cube:variables"][selection.variable]?.unit;
        const unitsChanged = unit !== temporal.unit;
        if (unitsChanged && bivariateMode.contains(session.key)) {
            leaveBivariateMode("The variable's units changed. Choose the two rasters again for a 2D comparison.", false);
        }
        if (activeLayerKey === session.key) deactivateActiveLayer();
        cancelLayerHistogramRequest(session);
        pointSamplesController.clear();
        inspectedPointSamples.clear();
        cursorSamplesController.clear();
        const oldAnalysis = session.analysis;
        const observation = temporalRaster(temporal.item, selection, available, temporal.intervalStarts, range?.label);
        if (unitsChanged) {
            session.appearanceMode = "continuous";
            session.categoricalStyle = null;
            Object.assign(session, initialRasterColors(observation));
            session.stylePercentiles = null;
            session.rasterStyleWasEdited = false;
            session.hasSavedAppearance = false;
            temporal.preserveRange = false;
        } else {
            if (selection.variable !== temporal.selection.variable && !session.rasterStyleWasEdited &&
                !session.hasSavedAppearance && session.appearanceMode === "continuous") {
                Object.assign(session, initialRasterColors(observation, session.rasterStyle));
            }
            if (oldAnalysis.wholeRasterStatisticsState === "ready") temporal.preserveRange = true;
        }
        temporal.unit = unit;
        temporal.selection = {...selection};
        if (available) temporal.pendingMonthChoice = undefined;
        const leavingRange = temporal.range && !range;
        if (range && !temporal.range) temporal.observationPublication = record.publication;
        temporal.range = range ? {id: range.raster.source.jobId, label: range.label} : null;
        if (!range) {
            temporal.rangeSignal = null;
            temporal.observationPublication = null;
        }
        session.item = range ? {...range.raster, assets: observation.assets, label: observation.label} : observation;
        session.analysis = {...createRasterAnalysisState(oldAnalysis.selectedPolygonSampling),
            selectedRasterBounds: oldAnalysis.selectedRasterBounds,
            selectedRasterCenter: oldAnalysis.selectedRasterCenter,
            selectedRasterWindowSizeKm: oldAnalysis.selectedRasterWindowSizeKm};
        session.publishedRaster = publication ?? {bbox: session.item.bbox};
        record.publication = publication;
        record.error = null;
        mapLayers.replaceLayer(record.entry.key, {keepPreviousFrame: keepPreviousFrame && !leavingRange, nameParts: observation.nameParts});
        visibleHistogramSignature = null;
        if (bivariateMode.contains(session.key)) {
            pairedStatisticsController.clear();
            bivariateStatistics = null;
            controlsView.clearPairedStatistics?.();
            syncBivariateCandidate(session);
            requestBivariateStatistics();
        }
        if (editingLayerKey === session.key) presentSessionAppearance(session);
        renderTemporalControls(record);
        mapLayers.render();
    }

    /** Publish the selected cube raster while analysis reads its original source.
     * The caller owns cancellation and the final row update for the whole request.
     * @param {Object} record Retained temporal view.
     * @param {AbortController} request Current view request.
     * @return {Promise<void>} Completion with the publication or its retryable error recorded on the layer.
     */
    async function publishTemporalObservation(record, request) {
        const temporal = record.state.temporal;
        try {
            const publication = await publishRaster(record.state.item, undefined, request.signal);
            if (request.signal.aborted || mapLayers.getRecord(record.entry.key) !== record) return;
            record.publication = publication;
            record.state.publishedRaster = publication;
            record.error = null;
            temporal.error = null;
            mapLayers.replaceLayer(record.entry.key, {keepPreviousFrame: true});
            if (bivariateMode.contains(record.entry.key)) applyBivariatePresentation();
        } catch (error) {
            if (request.signal.aborted) return;
            temporal.error = `Could not display this ${temporal.range ? "range" : "observation"}: ${error.message}`;
        }
    }

    /** End the loading state and show the result if this request still owns the layer.
     * @param {Object} record Retained temporal raster.
     * @param {AbortController} request Date lookup or direct observation selection that just finished.
     * @return {void}
     */
    function finishTemporalRequest(record, request) {
        if (request.signal.aborted || mapLayers.getRecord(record.entry.key) !== record) return;
        record.state.temporal.loading = false;
        renderTemporalControls(record);
        mapLayers.render();
    }

    /** Load dates for a new or pending month choice, or recheck the retained observation.
     * @param {Object} record Retained temporal raster.
     * @param {{variable:string,month?:string,edge:"first"|"last"|"firstOfLastDay"}} [monthChoice] Variable and month edge to use.
     *     Omitting the month selects that variable's oldest populated month. Omitting the choice retries the pending
     *     lookup or rechecks the retained variable and exact time.
     * @return {Promise<void>} Completion after date lookup and any publication, with failure shown on the row.
     */
    async function loadTemporalChoices(record, monthChoice = record.state.temporal.pendingMonthChoice) {
        const temporal = record.state.temporal;
        const selection = temporal.selection;
        const variable = monthChoice?.variable ?? selection.variable;
        const month = monthChoice ? monthChoice.month : observationDate(selection.time, temporal.item.properties["eolab:time_labels"]).slice(0, 7);
        const edge = monthChoice?.edge;
        temporal.pendingMonthChoice = monthChoice;
        temporal.request?.abort();
        const request = temporal.request = new AbortController();
        temporal.loading = true;
        temporal.error = null;
        temporal.times = [];
        temporal.intervalStarts = undefined;
        const sameVariable = variable === selection.variable;
        temporal.navigationRevision++;
        if (!sameVariable) temporal.axis = null;
        if (temporal.range) selectTemporalObservation(record, selection, true, temporal.observationPublication);
        if (monthChoice && month === undefined) temporal.months = [];
        temporal.month = month ?? "";
        if (selection.time) {
            renderTemporalControls(record);
            mapLayers.render();
        } else {
            selectTemporalObservation(record, {variable}, false);
        }
        try {
            const choices = await loadTimes(temporal.item, variable, month, request.signal, !temporal.axis);
            if (request.signal.aborted || mapLayers.getRecord(record.entry.key) !== record) return;
            if (choices.timeline) temporal.axis = new ObservationAxis(choices.timeline, temporal.item.properties["eolab:time_labels"]);
            temporal.months = choices.months;
            temporal.month = month ?? choices.months[0];
            const {times, interval_starts: intervalStarts} = temporal.month === choices.month
                ? choices : temporal.axis.monthChoices(temporal.month);
            temporal.times = times;
            temporal.intervalStarts = intervalStarts;
            let time = selection.time;
            if (edge === "first") time = times[0];
            if (edge === "last") time = times.at(-1);
            if (edge === "firstOfLastDay" && times.length) {
                const period = temporal.item.properties["eolab:time_labels"];
                const day = observationDate(times.at(-1), period);
                time = times.find(label => observationDate(label, period) === day);
            }
            if (time && times.includes(time)) {
                selectTemporalObservation(record, {variable, time}, true, null, sameVariable);
                await publishTemporalObservation(record, request);
                finishTemporalRequest(record, request);
                return;
            }
            temporal.error = "Observation unavailable. Choose another time or retry loading the layer.";
        } catch (error) {
            if (request.signal.aborted || mapLayers.getRecord(record.entry.key) !== record) return;
            temporal.error = `${error.message || "Couldn’t load dates."}`;
        }
        temporal.loading = false;
        selectTemporalObservation(record, temporal.selection, false, null, sameVariable);
    }

    /** Select an actual timestamp from the row without reloading its month.
     * @param {Object} record Retained temporal view.
     * @param {string} time Timestamp supplied by its admitted-time control.
     * @param {Object|null} [publication] Ready publication of the same time, when prepared for playback.
     * @return {Promise<void>} Completion after publication or a row-level failure.
     */
    async function changeTemporalTime(record, time, publication = null) {
        const temporal = record.state.temporal;
        temporal.request?.abort();
        const request = temporal.request = new AbortController();
        temporal.loading = publication === null;
        temporal.error = null;
        selectTemporalObservation(record, {...temporal.selection, time}, true, publication, true);
        if (publication === null) {
            await publishTemporalObservation(record, request);
            finishTemporalRequest(record, request);
        } else if (bivariateMode.contains(record.entry.key)) applyBivariatePresentation();
    }

    /** Show an available UTC timestamp through the same selection path as Map contents.
     * @param {string} key Retained temporal view key.
     * @param {string} time Timestamp in the admitted variable.
     * @return {Promise<void>} Completion after publication or cancellation.
     */
    async function selectTemporalTime(key, time) {
        const record = mapLayers.getRecord(key);
        const temporal = record?.state.temporal;
        if (temporal && useObservationMonth(temporal, time)) {
            temporal.navigationRevision++;
            await changeTemporalTime(record, time);
        }
    }

    /** Select a range's original data for analysis and publish it in the existing cube row.
     * @param {string} key Existing cube view.
     * @param {Object} raster Original range source, bounds and analysis capabilities.
     * @param {string} label Statistic and inclusive dates.
     * @param {AbortSignal} signal Lifetime of this view's result.
     * @return {void} Publication progress and failures are reported in the row.
     */
    function showTemporalRange(key, raster, label, signal) {
        const record = mapLayers.getRecord(key), temporal = record?.state.temporal;
        if (!temporal || signal.aborted) return;
        temporal.request?.abort();
        const request = temporal.request = new AbortController();
        temporal.loading = true;
        temporal.error = null;
        temporal.rangeSignal = signal;
        if (temporal.range?.id !== raster.source.jobId) {
            selectTemporalObservation(record, temporal.selection, true, null, true, {raster, label});
        } else {
            renderTemporalControls(record);
            mapLayers.render();
        }
        const cancel = () => request.abort();
        signal.addEventListener("abort", cancel, {once: true});
        void publishTemporalObservation(record, request).finally(() => {
            signal.removeEventListener("abort", cancel);
            finishTemporalRequest(record, request);
        });
    }

    /** Return a displayed range to its selected observation, preserving this row and its appearance.
     * @param {string} key Existing cube view.
     * @return {void}
     */
    function restoreTemporalObservation(key) {
        const record = mapLayers.getRecord(key), temporal = record?.state.temporal;
        if (temporal?.range) void changeTemporalTime(record, temporal.selection.time, temporal.observationPublication);
    }

    /** Jump to a populated month, choosing its first or last observation for continued playback.
     * @param {string} key Retained temporal view key.
     * @param {string} month Available UTC calendar month.
     * @param {"first"|"last"|"firstOfLastDay"} edge Observation to choose.
     * @return {Promise<void>} Completion after month lookup and display publication.
     */
    async function selectTemporalMonth(key, month, edge) {
        const record = mapLayers.getRecord(key);
        const temporal = record?.state.temporal;
        if (temporal?.months.includes(month)) {
            const variable = temporal.pendingMonthChoice?.variable ?? temporal.selection.variable;
            await loadTemporalChoices(record, {variable, month, edge});
        }
    }

    /** Admit an exact selection from the whole series and supply its month to Map contents.
     * @param {Object} temporal Retained temporal view.
     * @param {string} time Actual UTC timestamp from the timeline.
     * @return {boolean} Whether the index contains the requested time.
     */
    function useObservationMonth(temporal, time) {
        if (temporal.times.includes(time)) return true;
        const axis = temporal.axis;
        if (!axis) return false;
        const index = axis.lower(Date.parse(time));
        if (index === axis.count || axis.time(index) !== time) return false;
        const month = observationDate(time, axis.period).slice(0, 7);
        const choices = axis.monthChoices(month);
        temporal.month = month;
        temporal.times = choices.times;
        temporal.intervalStarts = choices.interval_starts;
        return true;
    }

    /** Prepare the exact future selection without changing the current month or source.
     * @param {string} key Retained temporal view key.
     * @param {string} time Exact Catalog observation anywhere on the axis.
     * @param {AbortSignal} signal Lifetime of this buffered frame.
     * @return {Promise<{descriptor:Object,show:()=>void}|null>} Prepared frame or null after cancellation or manual navigation.
     * @throws {Error} If publication fails.
     */
    async function prepareTemporalFrame(key, time, signal) {
        const record = mapLayers.getRecord(key), temporal = record?.state.temporal;
        const axis = temporal?.axis;
        if (!axis || signal.aborted) return null;
        const index = axis.lower(Date.parse(time));
        if (index === axis.count || axis.time(index) !== time) return null;
        const revision = temporal.navigationRevision, variable = temporal.selection.variable;
        /** @return {boolean} Whether this view, selection intent and source still own the frame. */
        const current = () => !signal.aborted && mapLayers.getRecord(key) === record &&
            temporal.axis === axis && temporal.navigationRevision === revision;
        const starts = axis.starts ? {[time]: axis.start(index)} : undefined;
        const raster = temporalRaster(temporal.item, {variable, time}, true, starts);
        const publication = await publishRaster(raster, undefined, signal);
        if (!current()) return null;
        return {
            descriptor: rasterMapLayerAdapter.renderDescriptor({...record, publication}),
            /** Apply the ready publication through ordinary source selection. @return {void} */
            show() {
                if (!current()) return;
                useObservationMonth(temporal, time);
                void changeTemporalTime(record, time, publication);
            },
        };
    }

    /** Retain one independently styled view of a temporal Catalog dataset.
     * A variable without a saved time opens at its oldest available observation.
     * An exact saved time remains selected even when it is unavailable.
     * @param {Object} item Admitted Catalog temporal Item.
     * @param {{variable:string,time?:string}|null} [selection=null] Saved variable and optional exact time. A new layer starts with the first variable.
     * @param {Object} [presentation={}] Key for Undo, names, visibility, opacity, appearance, isCustom flag (false for the ordinary Catalog layer) and isCurrent callback.
     * @return {Promise<Object|null>} Retained record, including unavailable rows, or null after cancellation.
     */
    async function showTemporal(item, selection = null, presentation = {}) {
        if (presentation.isCurrent?.() === false) return null;
        const variable = selection?.variable ?? Object.keys(item.properties["cube:variables"])[0];
        const initial = selection?.time ? {variable, time: selection.time} : {variable};
        const temporal = {item, selection: initial, axis: null, navigationRevision: 0, unit: item.properties["cube:variables"][variable]?.unit,
            pendingMonthChoice: initial.time ? undefined : {variable, edge: "first"},
            months: [], month: initial.time ? observationDate(initial.time, item.properties["eolab:time_labels"]).slice(0, 7) : "", times: [], request: null, loading: true, error: null,
            preserveRange: Boolean(presentation.appearance)};
        let record;
        temporal.controls = temporalControlsFactory({
            onVariableChange: variable => loadTemporalChoices(record, {variable, edge: "first"}),
            onMonthChange: month => selectTemporalMonth(record.entry.key, month, "first"),
            onTimeChange: time => selectTemporalTime(record.entry.key, time),
            onRetry: () => temporal.range
                ? showTemporalRange(record.entry.key, record.state.item, temporal.range.label, temporal.rangeSignal)
                : refreshTemporalLayer(record),
        });
        const raster = temporalRaster(item, initial, false);
        record = mapLayers.addLocal({key: presentation.key ?? `local:temporal:${globalThis.crypto.randomUUID()}`, canAddView: true,
            label: raster.label, ...raster.nameParts, isCustom: false, raster, temporal, ...presentation}, rasterMapLayerAdapter);
        await loadTemporalChoices(record);
        if (presentation.isCurrent?.() === false) {
            if (mapLayers.getRecord(record.entry.key) === record) mapLayers.removeKey(record.entry.key);
            return null;
        }
        return mapLayers.getRecord(record.entry.key);
    }

    /** Reload one dataset and its timeline after a scan or a failed layer request.
     * Retry the pending month or keep the exact selected observation, even when unavailable.
     * @param {Object} record Retained temporal layer.
     * @return {Promise<void>} Completion after publication, cancellation or a visible error.
     */
    async function refreshTemporalLayer(record) {
        const temporal = record.state.temporal;
        temporal.request?.abort();
        const request = temporal.request = new AbortController();
        temporal.loading = true;
        temporal.error = null;
        temporal.axis = null;
        temporal.navigationRevision++;
        selectTemporalObservation(record, temporal.selection, false);
        try {
            const item = await getTemporalItem({collection: temporal.item.collection, id: temporal.item.id});
            if (request.signal.aborted || mapLayers.getRecord(record.entry.key) !== record) return;
            temporal.item = item;
            await loadTemporalChoices(record);
        } catch (error) {
            if (request.signal.aborted || mapLayers.getRecord(record.entry.key) !== record) return;
            temporal.loading = false;
            temporal.error = `Could not refresh this dataset: ${error.message}`;
            selectTemporalObservation(record, temporal.selection, false);
        }
    }

    /** Reload retained temporal layers after a Catalog scan.
     * @return {Promise<void>} Completion after every retained view has refreshed.
     */
    async function refreshTemporalLayers() {
        await Promise.all(mapLayers.retainedRecords.filter(record => record.state.temporal).map(refreshTemporalLayer));
    }

    /** Describe the topmost matching temporal view removed by a Catalog action.
     * @param {Object} item Catalog dataset identity.
     * @return {{key:string,label:string,count:number}|null} Target and matching view count, or null when absent.
     */
    function temporalRemovalTarget(item) {
        const matches = mapLayers.retainedRecords.filter(record => record.state.temporal?.item.collection === item.collection &&
            record.state.temporal.item.id === item.id);
        return matches.length === 0 ? null : {
            key: matches[0].entry.key, label: matches[0].entry.label, count: matches.length,
        };
    }

    /** Return the topmost retained view of a Catalog temporal dataset.
     * @param {Object} item Catalog dataset identity.
     * @return {string|null} Retained key, or null when absent.
     */
    function temporalLayerKey(item) {
        return temporalRemovalTarget(item)?.key ?? null;
    }

    /** Remove one dataset view through the ordinary row-removal lifecycle.
     * @param {Object} item Catalog dataset identity.
     * @param {boolean} [allowUndo=false] Offer the existing Undo action.
     * @return {void}
     */
    function removeTemporal(item, allowUndo = false) {
        const key = temporalLayerKey(item);
        if (key !== null) {
            if (allowUndo) mapLayers.removeWithUndo(key);
            else mapLayers.removeKey(key);
        }
    }

    /** Save the retained observation and its appearance, or just the variable and appearance until its first date is known.
     * @param {Object} record Retained layer from the neutral stack.
     * @return {Object|null} Saved temporal layer, or null for another source owner.
     */
    function exportTemporal(record) {
        const temporal = record.state.temporal;
        if (!temporal) return null;
        return {temporalSource: {collectionId: temporal.item.collection, itemId: temporal.item.id, ...temporal.selection}, visible: record.entry.visible,
            opacity: record.entry.opacity, ...(record.entry.customName ? {customName: record.entry.customName} : {}),
            style: rasterMapLayerAdapter.exportSavedState(record)};
    }

    /** Reopen a saved variable at its recorded time, or at its oldest observation if no time was saved.
     * @param {Object} layer Validated temporal saved-layer document.
     * @param {Object} item Current Catalog Item resolved by composition.
     * @param {()=>boolean} isCurrent Whether restoration is still requested.
     * @return {Promise<string|null>} Retained key, or null after supersession.
     */
    async function restoreTemporal(layer, item, isCurrent) {
        const {variable, time} = layer.temporalSource;
        const record = await showTemporal(item, {variable, time}, {visible: layer.visible,
            opacity: layer.opacity, customName: layer.customName, isCustom: layer.isCustom ?? false, appearance: layer.style, isCurrent});
        return record?.entry.key ?? null;
    }

    /**
     * Prepare a detached raster, optionally waiting for first display to publish it.
     *
     * @param {Object} item Selected mounted GeoTIFF STAC Item.
     * @param {{visible:boolean,opacity:number,customName?:string|null,isCustom?:boolean,key?:string,deferredStyle?:Object}} presentation Initial neutral
     * layer visibility, opacity, optional name, layer kind and independent view key.
     * @return {Promise<{key:string,record:Object,layer:Object}>} Detached raster
     * layer prepared by the neutral retained-layer owner.
     */
    function stage(item, presentation) {
        return mapLayers.stage(item, rasterMapLayerAdapter, presentation);
    }

    /**
     * Validate a polygon area and label received from browser composition.
     *
     * @param {Readonly<Object>|null} value Candidate descriptor and display label.
     * @param {"Selected polygons"|"Polygon layer"} scope Name of the sample area shown in the picker.
     * @return {Readonly<Object>|null} Validated immutable snapshot or null.
     * @throws {TypeError} If identity or predicate fields are invalid.
     */
    function validatePolygonSamplingSnapshot(value, scope) {
        if (value === null) return null;
        const area = polygonSamplingArea(value);
        const scopeLabel = `${scope} · ${value.label}`;
        return Object.freeze({ area, id: JSON.stringify(area), scopeLabel, layerLabel: scope === "Polygon layer" ? scopeLabel : null,
            filename: value.label, selectedDataset: area.catalogSelection?.layerName });
    }

    /**
     * Invalidate a session's result when its polygon selection changes.
     *
     * @param {Object} session Retained raster-layer interaction session.
     * @param {Readonly<Object>|null} nextPolygonSampling Replacement descriptor and label, or null for whole-raster sampling.
     * @return {void}
     */
    function replaceSessionPolygonSampling(session, nextPolygonSampling) {
        session.analysis.selectedRasterBounds = null;
        session.analysis.selectedPolygonSampling = nextPolygonSampling;
        session.analysis.selectedRasterCenter = null;
        session.analysis.selectedRasterWindowSizeKm = null;
        session.analysis.selectedRasterStatistics = null;
        session.analysis.selectedRasterStatisticsState = "idle";
        session.analysis.selectedRasterStatisticsError = null;
        session.analysis.rasterStatisticsIsApplicable = false;
    }

    /**
     * Adopt or invalidate a composition-supplied polygon selection.
     *
     * @param {Object|null} selection Catalog descriptor or private polygon reference with a label, or null to invalidate.
     * @param {{fromSelectedFeatures?:boolean,scope?:"Selected polygons"|"Polygon layer"}} [options] Preserve the previous box and the name of the chosen polygon scope.
     * @return {void}
     */
    function setVectorSelection(selection, {fromSelectedFeatures = false, scope = "Selected polygons"} = {}) {
        if (fromSelectedFeatures) {
            const area = getSelectedArea();
            if (area?.kind === "samplingBox") boxBeforeSelectedPolygons = area.samplingBox;
            onSamplingMethodChange("selectedFeatures");
        } else if (selection) boxBeforeSelectedPolygons = null;
        const previous = vectorSelection;
        vectorSelection = validatePolygonSamplingSnapshot(selection, scope);
        polygonForNextRaster = activeRasterItem === null ? vectorSelection : null;
        if (selection) {
            pendingVectorSelection = false;
            usePolygonSamplingForRasterStatistics(vectorSelection);
            return;
        }
        if (!previous) return;
        pendingVectorSelection = true;
        invalidVectorSamplingId = previous.id;
        const message = "Polygon selection changed. Waiting for the updated features.";
        for (const record of mapLayers.retainedRecords) {
            if (record.state.analysis?.selectedPolygonSampling?.id === previous.id) {
                cancelLayerHistogramRequest(record.state);
                replaceSessionPolygonSampling(record.state, previous);
                record.state.analysis.selectedRasterStatisticsState = "error";
                record.state.analysis.selectedRasterStatisticsError = new Error(message);
            }
        }
        if (rasterAnalysis.selectedPolygonSampling?.id === previous.id) {
            rasterStatisticsController.clear();
            rasterAnalysis.selectedRasterStatistics = null;
            rasterAnalysis.selectedRasterStatisticsState = "error";
            rasterAnalysis.selectedRasterStatisticsError = new Error(message);
            resetPendingRasterStatisticsState();
            controlsView.clearStatistics();
        }
        if (bivariatePolygonSampling?.id === previous.id) {
            pairedStatisticsController.clear();
            bivariateStatistics = null;
            controlsView.clearPairedStatistics?.();
            controlsView.setSampleWindowStatus(message);
        }
        renderLayerHistogramSummaries();
        renderRasterSamplingAreaControls(previous.area);
    }

    /** @param {Object} item Catalog Item. @return {boolean} Whether it is retained. */
    function contains(item) {
        return mapLayers.contains(item);
    }

    /**
     * Permanently detach the viewer from DOM and Leaflet event sources.
     * The viewer must not be reused after this call.
     *
     * @return {void}
     */
    function destroy() {
        clear();
        controlsView.unbind();
        if (ownsMapLayerController) {
            mapLayers.destroy();
        }
        cursorValuesView.unbind?.();
        mapContainer.removeEventListener("mouseleave", handleMapMouseLeave);
        mapContainer.removeEventListener("wheel", handleSampleBoxWheel, true);
        leafletMap.off("mousemove", handleMapMouseMove);
        leafletMap.off("dragstart", handleMapDragStart);
        leafletMap.off("dragend", handleMapDragEnd);
        leafletMap.off("movestart", handleMapDragStart);
        leafletMap.off("moveend", handleMapDragEnd);
        leafletMap.off("zoomend", handleMapZoomEnd);
        leafletMap.off("resize", handleMapMouseLeave);
    }

    controlsView.populatePalettes(RASTER_COLOR_PALETTES);
    controlsView.bind({
        onStyleInput: createManualStyleHandler(handleStyleInput),
        onValueOverrideInput: createManualStyleHandler(scheduleRasterStyleCommit),
        onStyleChange: createManualStyleHandler(commitRasterStyle),
        onAppearanceModeChange: createManualStyleHandler(handleAppearanceModeChange),
        onCategoricalStyleInput: createManualStyleHandler(handleCategoricalStyleInput),
        onCategoricalStyleChange: createManualStyleHandler(commitRasterStyle),
        onPaletteChange: handlePaletteChange,
        onResetStyle: createManualStyleHandler(handleResetStyle),
        onHistogramPercentiles: handleHistogramPercentiles,
        onHistogramFilter: handleHistogramFilter,
        /** Recount the displayed sample while preserving its source and area.
         * @param {Object} statistics Full continuous result shown by the chart.
         * @param {[number,number]} range Inclusive value limits.
         * @param {AbortSignal} signal Cancelled when the chart or range changes.
         * @return {Promise<{edges:number[],counts:number[]}>} Newly counted window.
         */
        async onLoadHistogramRange(statistics, range, signal) {
            const {item, area, filter} = histogramSampleRequests.get(statistics);
            const result = await requestRasterStatistics(
                () => loadStatistics(item, area, signal, undefined, null, range, filter), signal, clock);
            return result.windowHistogram;
        },
        /** Read the positions of the same authorized sample, filter and visible bins.
         * @param {Object} statistics Active single-raster result.
         * @param {import("./histogram-bins.js").HistogramBins} bins Full or zoomed distribution.
         * @param {AbortSignal} signal Cancel when the chart, bins or option change.
         * @return {Promise<Uint8Array>} One bin number per cell, including excluded cells.
         * @throws {Error} When the read fails or no longer describes the displayed result.
         */
        async onLoadHistogramPattern(statistics, bins, signal) {
            const {item, area, filter} = histogramSampleRequests.get(statistics);
            const range = bins === statistics.histogram ? null : histogramValueRange(bins);
            const result = await requestRasterStatistics(
                () => loadStatistics(item, area, signal, undefined, null, range, filter, true), signal, clock);
            const returned = range ? result.windowHistogram : result.histogram;
            if (result.sampleWidth !== statistics.sampleWidth || result.sampleHeight !== statistics.sampleHeight ||
                result.validSampleCount !== statistics.validSampleCount || returned.counts.length !== bins.counts.length ||
                returned.edges.some((edge, index) => edge !== bins.edges[index]) ||
                returned.counts.some((count, index) => count !== bins.counts[index])) {
                throw new Error("The sample changed. Choose the area again.");
            }
            return result.spatialPattern;
        },
        /** Count a display window on the original ordered pair without replacing its color statistics.
         * @param {Object} statistics Full paired distribution retained by the plot.
         * @param {import("./paired-statistics.js").PairedHistogramWindow} limits Inclusive X and Y limits.
         * @param {AbortSignal} signal Cancelled by a new zoom, sample or pair.
         * @return {Promise<Object>} Paired grid and marginals for the requested window.
         */
        async onLoadPairedHistogramWindow(statistics, limits, signal) {
            const {pair, area} = histogramSampleRequests.get(statistics);
            const result = await requestRasterStatistics(
                () => loadPairedStatistics(pair.xItem, pair.yItem, area, signal, undefined, limits), signal, clock);
            return result.windowHistogram;
        },
        onRetryStatistics: handleRetryStatistics,
        /**
         * Retry the active histogram or a visible secondary raster's request.
         * Missing or hidden secondary targets are ignored.
         *
         * @param {string} key Stable raster key supplied by the histogram view.
         * @return {void}
         */
        onRetryHistogram: (key) => {
            if (key === activeLayerKey) handleRetryStatistics();
            else {
                const record = visibleRasterRecords().find(
                    /**
                     * Match the requested histogram to a visible raster.
                     * @param {{entry:Object}} record Visible raster record.
                     * @return {boolean} Whether this record owns the retry action.
                     */
                    ({ entry }) => entry.key === key
                );
                if (record) void requireLayerHistogramController(record.state).retry();
            }
        },
        onSelectHistogram: handleSelectLayerHistogram,
        onSampleWindowRangeInput: setRasterSampleWindowSize,
        onSampleWindowNumberInput: setRasterSampleWindowSize,
        onSampleWindowNumberChange: handleSampleWindowNumberChange,
        onBivariateModeChange: handleBivariateModeChange,
        onBivariateAxisChange: handleBivariateAxisChange,
        onShowBivariateLayers: showBivariateLayers,
        onBivariatePaletteChange: handleBivariatePaletteChange,
        onBivariateSwapAxes: handleBivariateSwapAxes,
        onBivariatePercentileInput: handleBivariatePercentileInput,
        onRetryPairedStatistics: handleRetryPairedStatistics,
    });
    const mapContainer = leafletMap.getContainer();
    cursorValuesView.bind?.({
        onHide: hidePixelPicker,
        onShow: showPixelPicker,
    });
    cursorValuesView.setEnabled?.(pixelPickerEnabled, pixelPickingActive);
    controlsView.setSamplingBoxAvailable?.(histogramBoxAvailable);
    controlsView.setStyleEditingEnabled?.(styleEditingEnabled);
    if (!styleEditingEnabled) controlsView.setAppearanceEnabled?.(false);
    leafletMap.on("mousemove", handleMapMouseMove);
    leafletMap.on("dragstart", handleMapDragStart);
    leafletMap.on("dragend", handleMapDragEnd);
    leafletMap.on("movestart", handleMapDragStart);
    leafletMap.on("moveend", handleMapDragEnd);
    leafletMap.on("zoomend", handleMapZoomEnd);
    leafletMap.on("resize", handleMapMouseLeave);
    mapContainer.addEventListener("mouseleave", handleMapMouseLeave);
    mapContainer.addEventListener("wheel", handleSampleBoxWheel, {capture: true, passive: false});

    resetRasterSampleWindow();
    resetRasterStyle();
    controlsView.renderBivariateMode?.({ active: false });
    renderBivariateAvailability();
    return {
        clear,
        reset,
        show,
        showSource,
        showTemporal,
        selectTemporalTime,
        showTemporalRange,
        restoreTemporalObservation,
        selectTemporalMonth,
        prepareTemporalFrame,
        refreshTemporalLayers,
        temporalLayerKey,
        temporalRemovalTarget,
        containsTemporal: item => temporalLayerKey(item) !== null,
        removeTemporal,
        exportTemporal,
        restoreTemporal,
        stage,
        syncVisibleLayers,
        setPointerInspectionEnabled,
        setMapInspectionAvailability,
        setPixelPickingEnabled,
        setSamplingBoxVisible,
        setSamplingBoxPointerEnabled,
        useHistogramBox,
        setFirstSampleHintEnabled,
        exploreAt,
        openStyle,
        setStyleEditingEnabled,
        closeStyle,
        refreshStyle,
        activateAnalysis,
        deactivateAnalysis,
        contains,
        remove,
        setVectorSelection,
        getSelectedArea,
        /** Select a permitted geodesic box for area consumers independently of histogram coverage.
         * @param {{lng:number,lat:number}} [position] Clicked position, defaulting to the map center.
         * @param {number} [sideLengthKm] Optional box width to adopt if placement succeeds.
         * @throws {RangeError} If the supplied width or position is invalid.
         * @return {Object|null} Captured samplingBox descriptor, or null if disabled or outside its geographic limits.
         */
        selectSamplingBox: (position = getMapCenter(), sideLengthKm) => {
            if (!histogramBoxAvailable) return null;
            const previous = rasterSampleWindowController.windowSizeKm;
            if (sideLengthKm !== undefined) rasterSampleWindowController.setWindowSize(sideLengthKm);
            if (rasterSampleWindowController.selectAt(position) === null) {
                if (sideLengthKm !== undefined) rasterSampleWindowController.setWindowSize(previous);
                return null;
            }
            if (sideLengthKm !== undefined) controlsView.setSampleWindowSize(sideLengthKm, MAXIMUM_RASTER_SAMPLE_WINDOW_SIZE_KM);
            return rasterSampleWindowController.selectedArea;
        },
        selectWholeRaster: handleClearSampleWindow,
        setSamplingActivity: area => rasterSampleWindowController.setActivityArea(area),
        destroy,
        /**
         * Return whether at least one raster layer is currently displayed.
         *
         * @return {boolean} Whether any raster layer is displayed.
         */
        get isDisplayed() {
            return mapLayers.visibleCountFor(rasterMapLayerAdapter) > 0;
        },
    };
}

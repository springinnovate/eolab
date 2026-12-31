import { createLayerActionIcon } from "./map-layers/action-icon.js";
import { numericInspectorFields } from "./feature-field-formats.js";
import {
    createCatalogMetadataList, createDatasetDetails, updateDatasetDetails, createLayerOverview, createUploadDetails,
} from "./catalog-inspector-view.js";
import { captureMapViewportArea, polygonSamplingArea, viewFilter, waitingForPolygonLayer } from "./selected-area.js";
import { MapFeatureHover } from "./map-feature-hover.js";
import { findVectorLayerAtPointer } from "./vector/feature-hover.js";
import { getFeatureInfoViewport } from "./vector/feature-info-viewport.js";
import { drawingSelectionTarget } from "./annotations/selection.js";
import { annotationSummaryPolygons, filterAnnotationPolygons } from "./annotations/summary-area.js";
import { SpatialFilterViews } from "./vector/spatial-filter.js";
import { VectorSelectionOverlay } from "./vector/selection-overlay.js";
import { MapInteractionTools } from "./map-interaction-tools.js";
import { PointInspectionView } from "./point-inspection-view.js";
import { comparisonLabels } from "./comparison-labels.js";
import { resolveVisitorControls, visitorInitialPanels, VISITOR_CONTROLS_VERSION } from "./visitor-controls.js";
/**
 * Browser entry point and application composition root for EOLab.
 *
 * This module initializes the map, Catalog explorer, scanner controls, and
 * rendering diagnostics, then connects those features to the page. Raster
 * domain rules and raster-viewer behavior live under `raster/`; this file only
 * coordinates them with the rest of the application.
 */
import L from "leaflet";
import "leaflet/dist/leaflet.css";
import { watchApplicationVersion } from "./application-version.js";
import {
    CatalogResultStream,
    CatalogSearchClient,
    CatalogSearchSyntaxError,
    createDebouncedAction,
    formatCatalogItemCount,
    formatScanReconciliation,
    formatScanProgressCounts,
    formatScanTiming,
    formatScanStatusSummary,
    getCatalogVisualization,
    MOUNTED_DATASET_TYPES,
    TEMPORAL_COLLECTION_ID,
} from "./catalog.js";
import { CatalogSearchSuggestions } from "./catalog-search-suggestions.js";
import { AnnotationPanelView } from "./annotations/panel-view.js";
import { AnnotationController } from "./annotations/controller.js";
import { DrawingSourceApi } from "./annotations/source-api.js";
import "./annotations/style.css";
import { AnnotationSessionsController } from "./annotation-sessions/controller.js";
import "./annotation-sessions/style.css";
import { CatalogVisualizationCoordinator } from "./catalog-visualization.js";
import { initializeCatalogKeyForm } from "./catalog-key-form.js";
import { initializeBrowserKeySettings } from "./browser-key-settings.js";
import { initializeAskPanel } from "./ask-panel.js";
import { initializeAskWindow } from "./ask-window.js";
import "./ask-panel.css";
import "./ask-markdown.css";
import { CatalogAnalysisAccess, redeemCatalogKey, rememberCatalogAccess } from "./catalog-access-client.js";
import {catalogKeyOutcome} from "./catalog-permissions.js";
import {createAnalysisAccessControls} from "./catalog-result-key.js";
import { CatalogScanControls } from "./catalog-scan-controls.js";
import { getCatalogItemKey } from "./catalog-item-identity.js";
import {
    buildCatalogResultPresentation,
    formatCatalogResultCount,
} from "./catalog-result-presentation.js";
import { initializeCatalogPaneControls, initializeDataSources } from "./catalog-pane-controller.js";
import { createCatalogResultView } from "./catalog-result-view.js";
import { EomapLayoutController } from "./eomap-layout-controller.js";
import { bindPanelFadeSettings } from "./panel-fade-settings.js";
import { bindWorkspaceMemory } from "./workspace-memory.js";
import { MapInspectionController } from "./map-inspection-controller.js";
import {
    applyCatalogSystemState,
    renderScanLocations,
    synchronizeScanDisclosureState,
} from "./catalog-system-state.js";
import {
    createSingleWorldMap,
    addBottomLeftMapButton,
    getCatalogItemMapBounds,
    getSingleWorldMapBounds,
    formatSingleWorldPosition
} from "./map.js";
import { addMapPlaceSearch } from "./map-place-search.js";
import { addMapCoordinateGuide } from "./map-coordinate-guide.js";
import { MapLayerStyleEditor } from "./map-layers/style-editor.js";
import { MapLayerController } from "./map-layers/controller.js";
import { MapLayerStackView, describeLayerSource } from "./map-layers/layer-stack-view.js";
import { OnMapLegend } from "./map-layers/on-map-legend.js";
import { buildLegendSwatch } from "./map-layers/legend-view.js";
import { LeafletLayerSet } from "./map-layers/leaflet-layer-set.js";
import { CompositeMapPlanClient } from "./map-layers/composite-api.js";
import {
    CompositeLeafletRenderer,
} from "./map-layers/composite-leaflet-renderer.js";
import { addMapRenderStatus } from "./map-layers/map-render-status.js";
import {
    catalogItemsMatch,
    CatalogMapActions,
} from "./catalog-map-actions.js";
import { renderCatalogMapAction } from "./catalog-map-action-view.js";
import { initializeRasterViewer } from "./raster/raster-viewer.js";
import { TemporalScrubber } from "./raster/temporal-scrubber.js";
import { calculateTimelineRange } from "./processing/timeline-range.js";
import { RasterControlsView } from "./raster/controls-view.js";
import { HistogramAreaPicker } from "./histogram-area-picker.js";
import { showHistogramLayerLinks } from "./histogram-layer-links.js";
import { loadTemporalTimes } from "./raster/temporal-api.js";
import { loadRasterStatistics, loadSamplingBoxPreview } from "./raster/analysis-api.js";
import { requestRasterStatistics } from "./raster/statistics-request.js";
import { publishRasterSource } from "./raster/api.js";
import { RasterPins, describePinnedSettings } from "./raster/pins.js";
import { rasterThumbnailUrl } from "./raster/thumbnail.js";
import { HeatMapController } from "./heat-map/heat-map-controller.js";
import { HeatMapView, observeHeatMapViewport } from "./heat-map/heat-map-view.js";
import { HeatMapReferences } from "./heat-map/reference-layers.js";
import "./heat-map/heat-map.css";
import { RasterSeriesCalculations } from "./processing/raster-series-calculations.js";
import { RasterSeriesController } from "./raster/series.js";
import { RasterSeriesView } from "./raster/series-view.js";
import { RasterResultLocator } from "./raster/series-locator.js";
import { isCanonicalWgs84Position } from "./raster/geometry.js";
import "./raster/series.css";
import { RasterCursorValuesView } from "./raster/cursor-values-view.js";
import { SavedMapViewCatalogClient } from "./saved-map-view/catalog-client.js";
import { SavedMapViewController } from "./saved-map-view/controller.js";
import { SavedMapApiClient, namedMapSlugFromPath, editableMapSlugFromPath, privateMapEditFromLocation, MAP_LINK_NAME_PATTERN } from "./saved-map-view/api-client.js";
import { SavedMapViewDomView } from "./saved-map-view/dom-view.js";
import { createSavedMapLeafletViewport } from "./saved-map-view/leaflet-viewport.js";
import { SavedMapViewLocalStorage } from "./saved-map-view/local-storage.js";
import { requireIndependentLayerFilter } from "./saved-map-view/model.js";
import { PlanningController } from "./planning/controller.js";
import { PlanningView } from "./planning/view.js";
import { showFeatureLocation, vectorMapBounds } from "./vector/leaflet.js";
import { readCatalogParcels } from "./vector/api.js";
import { PlanningApiClient } from "./planning/api.js";
import "./planning/style.css";
import { FeatureSelectionAnalysis } from "./vector/selection-analysis.js";
import { VectorFeatureInspectorController } from "./vector/feature-inspector.js";
import { VectorFeatureProfileController } from "./vector/feature-profile.js";
import {
    validateVectorFeatureFocus,
} from "./vector/inspection-observation.js";
import { VectorFilterControls } from "./vector/filter-controls.js";
import { VectorFieldCalculator } from "./vector/field-calculator.js";
import { EMPTY_VECTOR_FILTER, vectorFilterSummary } from "./vector/filter.js";
import { createVectorMapLayerAdapter } from "./vector/map-layer-adapter.js";
import { PolygonGeometryEditor } from "./vector/geometry-editor.js";
import "./vector/geometry-editor.css";
import { UploadsDialog } from "./uploads/dialog.js";
import { getUpload, getRasterUpload, getUploadStorageSummary } from "./uploads/api.js";
import { VectorStyleControls } from "./vector/style-controls.js";
import { describeVectorLabels } from "./vector/style.js";
import { VectorTimeSeriesController } from "./vector/time-series.js";
import { VectorSamplingController, createVectorSamplingArea } from "./vector/sampling.js";
import { VectorSamplingView } from "./vector/sampling-view.js";
import { modelVectorSources, bindModelVectorInputs, readLocalVectorInput } from "./model-vector-sources.js";
import { ModelsController } from "./models/controller.js";
import { describeRasterSource, outputRasterSource } from "./raster-source-api.js";
import { ModelOutputLayers } from "./model-output-preview/controller.js";
import { createArtifactPreviewLayer } from "./model-output-preview/leaflet.js";
import { labeledRasterSource } from "./raster-source.js";
import { ModelsView, calculationSourceRoles } from "./models/view.js";
import { createSourceDatasets, datasetViewRestriction, loadSourceDatasets } from "./provenance.js";
import { toolDiagram } from "./models/tool-library.js";
import "./models/style.css";
import { showQueueActivity } from "./processing/queue-activity.js";
import { ProcessingApiClient } from "./processing/api.js";
import { CalculationRequests } from "./processing/calculation-requests.js";
import { CalculationSessionStorage } from "./processing/calculation-session.js";
import { ProcessingJobs } from "./processing/jobs.js";
import { RasterClipsController } from "./processing/raster-clips-controller.js";
import { RasterClipsView } from "./processing/raster-clips-view.js";
import { RasterDownloadSheet } from "./processing/raster-download-sheet.js";
import { PendingSubmissionStorage } from "./processing/pending-submission.js";

/** Describe a calculation input using its original source identity and map label.
 * @param {Object} item Catalog Item or original-source descriptor.
 * @param {string} [label] Map-specific display name; defaults to the catalog title.
 * @return {Object} Source identity and presentation label.
 * @throws {TypeError} If the source identity or label is invalid.
 */
function describeCalculationSource(item, label = item.label ?? item.properties?.title ?? item.id) {
    return labeledRasterSource(item, label);
}

/** Access session storage without making restricted browsers lose the map. @return {Storage|null} Storage or unavailable. */
function browserSessionStorage() {
    try { return globalThis.sessionStorage; } catch { return null; }
}
import {
    applyRenderingDiagnosticsViewModel,
    buildRenderingDiagnosticsViewModel,
    buildUnavailableRenderingDiagnosticsViewModel,
    loadRenderingDiagnostics,
    RenderingDiagnosticsPoller,
} from "./rendering-diagnostics.js";
import "./style.css";
import "./vector/comparison.css";
import "./vector/basin-measurements.css";

const CATALOG_SEARCH_DEBOUNCE_MILLISECONDS = 300;
const CATALOG_LOAD_ROOT_MARGIN = "300px 0px";

const privateMapEdit = privateMapEditFromLocation(globalThis.location);
/** Presentation mode. The server authorizes editing separately.
 * Read the named-map URL before choosing authoring or recipient controls.
 * @type {string|null}
 */
const editableMapSlug = privateMapEdit?.slug ?? editableMapSlugFromPath(globalThis.location.pathname);
const namedMapSlug = editableMapSlug ?? namedMapSlugFromPath(globalThis.location.pathname);
/** @type {boolean} Named maps and older shared links use recipient controls. */
const isSharedViewer = editableMapSlug === null && (namedMapSlug !== null || new URL(globalThis.location.href).searchParams.get("viewer") === "shared");
/** @type {Object|null} Public basemap selection interface supplied by the map owner. */
let basemapControl = null;

/**
 * Browser-safe application settings loaded from the backend.
 *
 * @typedef {Object} AppGlobalConfiguration
 * @property {string} appTitle Application title.
 * @property {string} appSubtitle Application subtitle.
 * @property {string} appVersion Deployed application version.
 * @property {string} catalogUrl Browser-facing STAC catalog URL.
 * @property {string} wmsUrl Browser-facing WMS endpoint.
 * @property {string} scanDisplayPathPrefix User-facing root for mounted files.
 * @property {string[]} scanDisplayPaths User-facing directories scanned recursively.
 * @property {import("./basemap-control.js").BasemapConfiguration} basemap Background tile settings.
 * @property {{apiKey:string}} [placeSearch] Browser-visible MapTiler credentials for submitted place searches.
 * @property {{latitude: number, longitude: number, zoom: number}} initialView Initial map view.
 */

/**
 * Load application settings and establish the browser's private ownership cookies.
 * Browsers with Web Locks serialize this request across tabs until the cookie
 * headers arrive. Each tab can then load history and use features independently.
 * One 15-second deadline covers the lock wait, response headers and settings body.
 *
 * @return {Promise<AppGlobalConfiguration>} The application settings.
 * @throws {Error} If startup times out, the request fails or the JSON is unreadable.
 */
async function loadAppGlobalConfiguration() {
    const signal = AbortSignal.timeout(15000);
    /** Fetch the settings and let the browser apply the server's cookie headers.
     * @return {Promise<Response>} Same-origin configuration response.
     * @throws {Error} If the request fails or the startup deadline expires.
     */
    const requestConfiguration = () => fetch("/api/config", {
        headers: { Accept: "application/json" },
        credentials: "same-origin",
        cache: "no-store",
        signal,
    });
    const locks = window.navigator.locks;
    const configurationResponse = await (locks
        ? locks.request("eolab-browser-startup", {signal}, requestConfiguration)
        : requestConfiguration());

    if (!configurationResponse.ok) {
        throw new Error(
            `Runtime configuration returned ${configurationResponse.status}`
        );
    }

    const configuration = await configurationResponse.json();
    signal.throwIfAborted();
    return configuration;
}

/**
 * Create the map, register the panels over its canvas and mount the map buttons.
 *
 * @param {AppGlobalConfiguration} appGlobalConfiguration Application settings.
 * @return {ReturnType<typeof createSingleWorldMap>} The initialized application map.
 */
function initializeMap(appGlobalConfiguration) {
    const panels = [document.getElementById("control-panel"), document.getElementById("map-inspection")];
    const leafletMap = createSingleWorldMap(L, appGlobalConfiguration, control => { basemapControl = control; }, panels);
    addBottomLeftMapButton(L, leafletMap, document.querySelector("#show-unavailable-map-layers"));
    // Leaflet prepends bottom controls. Mount in reverse order so Legend leads the row.
    addBottomLeftMapButton(L, leafletMap, document.querySelector("#ask-restore"));
    addBottomLeftMapButton(L, leafletMap, document.querySelector("#open-map-timeline"));
    if (appGlobalConfiguration.placeSearch) {
        addBottomLeftMapButton(L, leafletMap, document.querySelector("#map-find-place"));
    }
    addMapCoordinateGuide(L, leafletMap);
    addBottomLeftMapButton(L, leafletMap, document.querySelector(".workbench-legend"));

    const mapPositionElement = document.querySelector("#map-position");

    /**
     * Displays a geographic position reported by Leaflet.
     *
     * @param {{latlng: L.LatLng}} mapPositionEvent Leaflet position event.
     * @return {void}
     */
    function updateMapPosition(mapPositionEvent) {
        mapPositionElement.textContent = formatSingleWorldPosition(
            mapPositionEvent.latlng
        );
    }

    updateMapPosition({ latlng: leafletMap.visibleView.getCenter() });
    leafletMap.on("mousemove", updateMapPosition);

    return leafletMap;
}

/**
 * Set the site heading, application version and initial catalog state.
 *
 * @param {AppGlobalConfiguration} appGlobalConfiguration Application settings.
 * @return {void}
 */
function applyAppGlobalConfiguration(appGlobalConfiguration) {
    applyMapHeading(appGlobalConfiguration.appTitle, appGlobalConfiguration.appSubtitle);
    document.querySelector("#app-version").textContent = appGlobalConfiguration.appVersion;
    applyCatalogSystemState(
        {
            disclosure: document.querySelector("#system-state"),
            stateText: document.querySelector("#system-state-text"),
            datasetCount: document.querySelector("#catalog-dataset-count"),
            stateAnnouncement: document.querySelector("#catalog-state-announcement")
        },
        "Catalog: connecting"
    );
    renderScanLocations(document.querySelector("#scan-locations"), appGlobalConfiguration.scanDisplayPaths);
}

/**
 * Set map titles and accessible names, hiding an omitted optional subtitle.
 * @param {string} title Site title or published map title.
 * @param {string} subtitle Site subtitle or the creator's optional subtitle.
 * @return {void}
 */
function applyMapHeading(title, subtitle) {
    document.title = title;
    document.querySelector("#app-title").textContent =
        title;
    document.querySelector("#app-title").title =
        title;
    document.querySelector("#app-subtitle").textContent =
        subtitle;
    document.querySelector("#app-subtitle").title =
        subtitle;
    document.querySelector("#app-subtitle").hidden = !subtitle;
    document
        .querySelector("#map")
        .setAttribute(
            "aria-label",
            `${title} interactive map`
        );
    document
        .querySelector("#control-panel")
        .setAttribute(
            "aria-label",
            `${title} controls`
        );
}

/**
 * Share the diagnostics panel's existing queue samples with the map.
 *
 * @param {(queue:import("./map-layers/map-render-status.js").RenderQueue|null)=>void} onQueue Current counts or no reading.
 * @return {(loading:boolean)=>void} Update polling when map loading changes.
 */
function initializeRenderingDiagnostics(onQueue) {
    const panel = document.querySelector("#eomap-operational-status-body");
    const disclosure = document.querySelector("#rendering-diagnostics");
    const stateTextElement = document.querySelector("#rendering-state-text");
    const stateAnnouncementElement = document.querySelector(
        "#rendering-state-announcement"
    );
    const observedElement = document.querySelector("#rendering-observed");
    const observedVerbElement = document.querySelector(
        "#rendering-observed-verb"
    );
    const observedAtElement = document.querySelector(
        "#rendering-observed-at"
    );
    const diagnosticsElements = {
        region: document.querySelector("#eomap-operational-status-region"),
        notice: document.querySelector("#rendering-notice"),
        numbers: disclosure.querySelector(".rendering-numbers"),
        grid: disclosure.querySelector(".rendering-diagnostics-grid"),
        resources: disclosure.querySelector(".rendering-resources"),
        noReading: disclosure.querySelector("#rendering-no-reading"),
        ready: disclosure.querySelector("#rendering-ready"),
        slots: disclosure.querySelector("#rendering-slots"),
        running: disclosure.querySelector("#running-count"),
        waiting: disclosure.querySelector("#waiting-count"),
        heapPercent: disclosure.querySelector("#heap-percent"),
        heapFill: disclosure.querySelector(".heap-fill"),
        stateText: stateTextElement,
        stateAnnouncement: stateAnnouncementElement,
        observed: observedElement,
        observedVerb: observedVerbElement,
        observedAt: observedAtElement,
        values: {
            heap: document.querySelector("#rendering-heap"),
            cpu: document.querySelector("#rendering-cpu"),
            requests: document.querySelector("#rendering-requests"),
            latestGetMap: document.querySelector(
                "#rendering-latest-get-map"
            ),
            failures: document.querySelector("#rendering-failures"),
            queue: disclosure.querySelector("#queue-detail"),
            latest: disclosure.querySelector("#latest-render"),
            dropped: disclosure.querySelector("#dropped-count"),
            garbageCollection: document.querySelector(
                "#rendering-garbage-collection"
            ),
            threads: document.querySelector("#rendering-threads"),
            uptime: document.querySelector("#rendering-uptime")
        }
    };

    const poller = new RenderingDiagnosticsPoller(
        loadRenderingDiagnostics,
        (diagnostics, dropped) => {
            onQueue(diagnostics.metrics?.queue ?? null);
            applyRenderingDiagnosticsViewModel(
                diagnosticsElements,
                buildRenderingDiagnosticsViewModel(diagnostics, dropped)
            );
        },
        () => {
            onQueue(null);
            applyRenderingDiagnosticsViewModel(
                diagnosticsElements,
                buildUnavailableRenderingDiagnosticsViewModel()
            );
        }
    );

    let loading = false;
    /**
     * Match polling frequency to page visibility, map activity and panel state.
     *
     * @return {void}
     */
    function synchronizePollingMode() {
        if (document.visibilityState !== "visible") onQueue(null);
        poller.setMode({
            pageVisible: document.visibilityState === "visible",
            expanded: !panel.hidden,
            loading
        });
    }

    new MutationObserver(synchronizePollingMode).observe(panel, { attributeFilter: ["hidden"] });
    document.addEventListener("visibilitychange", synchronizePollingMode);
    synchronizePollingMode();
    return active => {
        if (loading === active) return;
        loading = active;
        synchronizePollingMode();
    };
}

/**
 * Loads and validates the catalog's STAC Collections document.
 *
 * @param {string} catalogUrl Browser-facing STAC root URL.
 * @return {Promise<Object>} Validated Collections response.
 */
async function loadCatalogCollections(catalogUrl) {
    const collectionsResponse = await fetch(`${catalogUrl}/collections`, {
        headers: { Accept: "application/json" }
    });
    if (!collectionsResponse.ok) {
        throw new Error(
            `STAC Collections returned ${collectionsResponse.status}`
        );
    }
    const collectionsDocument = await collectionsResponse.json();
    if (!Array.isArray(collectionsDocument.collections)) {
        throw new Error("STAC Collections response has no collections array");
    }
    return collectionsDocument;
}

/**
 * Connects Catalog search, progressive loading, selection, and updates after a scan.
 *
 * @param {AppGlobalConfiguration} appGlobalConfiguration Application settings.
 * @param {L.Map} leafletMap The initialized Leaflet map.
 * @param {import("./workspace-memory.js").WorkspaceStore|null} mapStorage Optional personal map or current shared link's additions.
 * @param {(viewer: import("./raster/raster-viewer.js").RasterViewer) => void}
 * [onRasterViewerReady=() => {}] Receives the raster public boundary before
 * asynchronous catalog loading begins.
 * @param {ReturnType<typeof initializeCatalogPaneControls>} catalogPaneControls Named dataset and layer visits.
 * @param {MapInspectionController} mapInspection Shared map-side tools.
 * @param {() => void} [onRenderingWorkspaceRequested=() => {}] Reveals Map
 * layers for an explicit layer action.
 * @param {() => void} [onCatalogWorkspaceRequested=() => {}] Opens Add data for an explicit source choice.
 * @param {() => void} [onLayoutChange=() => {}] Updates map size after editing-mode layout changes.
 * @param {(options:import("./eomap-layout-controller.js").WorkspacePanelOptions)=>void}
 * [onWorkspaceOptionsChange=() => {}] Applies visitor panel choices before restoring sources.
 * @param {(locked:boolean)=>void} [onDataPanelLockChange=() => {}] Suspends or restores editing in the data workspace.
 * @param {(visible:boolean)=>void} [onLayerInspectionChange] Keep the layer list beside the inspected copy.
 * @return {Promise<() => Promise<void>>} Reload the search, layer access and available dates after a scan.
 * @throws {TypeError} If the rendering-workspace callback is not callable.
 */
async function initializeCatalog(
    appGlobalConfiguration,
    leafletMap,
    mapStorage,
    onRasterViewerReady = () => {},
    catalogPaneControls,
    mapInspection,
    onRenderingWorkspaceRequested = () => {},
    onCatalogWorkspaceRequested = () => {},
    onLayoutChange = () => {},
    onWorkspaceOptionsChange = () => {},
    onDataPanelLockChange = () => {},
    onLayerInspectionChange = () => {}
) {
    if (
        typeof onRenderingWorkspaceRequested !== "function" ||
        typeof onCatalogWorkspaceRequested !== "function" ||
        typeof onLayoutChange !== "function"
    ) {
        throw new TypeError(
            "Workspace presentation callbacks must be callable"
        );
    }
    const catalogSystemStateElements = {
        disclosure: document.querySelector("#system-state"),
        stateText: document.querySelector("#system-state-text"),
        datasetCount: document.querySelector("#catalog-dataset-count"),
        stateAnnouncement: document.querySelector(
            "#catalog-state-announcement"
        )
    };
    const catalogMessageElement = document.querySelector("#catalog-message");
    const catalogSummaryElement = document.querySelector("#catalog-summary");
    const catalogResultsElement = document.querySelector("#catalog-results");
    const catalogResultsScrollElement = document.querySelector(
        "#catalog-results-scroll"
    );
    const catalogSearchInput = document.querySelector("#catalog-search");
    new CatalogSearchSuggestions(document);
    const catalogSearchError = document.querySelector("#catalog-search-error");
    const streamStatusElement = document.querySelector(
        "#catalog-stream-status"
    );
    const retryPageButton = document.querySelector("#retry-catalog-page");
    const retrySearchButton = document.querySelector("#retry-catalog-search");
    const loadPageButton = document.querySelector("#load-catalog-page");
    const catalogLoaded = document.querySelector("#catalog-loaded");
    const catalogCopy = document.querySelector("#catalog-layer-copy");
    const loadSentinelElement = document.querySelector(
        "#catalog-load-sentinel"
    );
    const catalogMapActionsElement = document.querySelector(
        "#catalog-map-actions"
    );
    const catalogLayerToggle = document.querySelector(
        "#toggle-catalog-layer"
    );
    const catalogLayerStyle = document.querySelector("#style-catalog-layer");
    const catalogLayerZoom = document.querySelector("#zoom-catalog-layer");
    const catalogOnMap = document.querySelector("#catalog-on-map");
    const catalogMapActionStatus = document.querySelector(
        "#catalog-map-action-status"
    );
    const catalogLayerStatus = document.querySelector(
        "#catalog-layer-status"
    );
    const mapLayerRenderingAnnouncement = document.querySelector(
        "#map-layer-rendering-announcement"
    );
    const catalogUrl = appGlobalConfiguration.catalogUrl.replace(/\/$/, "");
    const resultStream = new CatalogResultStream(
        new CatalogSearchClient(catalogUrl)
    );
    const catalogState = {
        collectionsDocument: null,
        resultViews: new Map(),
        focusResults: false,
        searchSequence: 0,
        searchText: "",
        selectedButton: null,
        selectedItem: null,
        selectedAccessUnconfirmed: false,
        selectedFromResult: false,
    };

    let visitorAvailability = resolveVisitorControls(isSharedViewer
        ? { version: VISITOR_CONTROLS_VERSION, choices: {} } : undefined);
    /** Whether user actions may edit layer or chart appearance in the current map. @return {boolean} */
    const canEditStyle = () => visitorAvailability.styleEditing;
    /** @type {ReturnType<typeof initializeAskPanel>|null} The conversation is bound after map startup. */
    let askPanel = null;
    /** @type {ReturnType<typeof createSourceDatasets>|null} Active layer details, independent of the selected Catalog result. */
    let layerSources = null;
    /** @type {ReturnType<typeof initializeAskWindow>|null} Floating conversation controls after map startup. */
    let askWindow = null;
    const catalogMapActions = new CatalogMapActions({
        canEditStyle,
        allowRemoval: !isSharedViewer,
        prepare: item => catalogVisualization.prepare(item),
        show: async (item, addition) => {
            const publication = await catalogVisualization.show(item, addition);
            if (publication && visitorAvailability.mapContents) {
                const added = catalogVisualization.removalTarget(item);
                if (added) mapLayerStackView.markAdded(added.key);
            }
            return publication;
        },
        remove: key => mapLayerController.removeWithUndo(key),
        getBounds: getCatalogItemMapBounds,
        openStyle: key => layerStyleEditor.open(key),
        zoomToBounds: bounds => leafletMap.fitBounds(bounds, { padding: [24, 24], maxZoom: 9 }),
        onPrepared: (item, visualization) => {
            if (!catalogItemsMatch(catalogState.selectedItem, item)) return;
            catalogMapActions.applyAssessment(catalogState.selectedItem);
            if (visualization?.kind === "raster" && !visualization.metadata.temporal) {
                rasterVisualization.activateAnalysis(catalogState.selectedItem);
            }
        },
        onRemoved: (item, kind) => {
            if (kind === "raster" && !getCatalogVisualization(item).metadata.temporal && catalogItemsMatch(catalogState.selectedItem, item)) {
                rasterVisualization.activateAnalysis(item);
            }
        },
        onChange: () => { refreshCatalogMapAction(); models?.render(); },
    });
    const catalogMapActionElements = {
        container: catalogMapActionsElement,
        toggle: catalogLayerToggle,
        copy: catalogCopy,
        style: catalogLayerStyle,
        zoom: catalogLayerZoom,
        onMap: catalogOnMap,
        actionStatus: catalogMapActionStatus,
        layerStatus: catalogLayerStatus,
    };

    /**
     * Report one layer-specific tile failure in Map contents.
     *
     * @param {string} message User-facing raster tile failure.
     * @param {Object} item Affected Catalog Item.
     * @return {void}
     */
    function reportMapTileError(message, item) {
        if (catalogItemsMatch(catalogState.selectedItem, item)) {
            catalogLayerStatus.textContent = message;
            mapLayerRenderingAnnouncement.textContent = message;
        }
    }

    /**
     * Refresh Catalog rows, the inspector and Ask recommendations from current map membership.
     * @param {import("./map-layers/layer-stack-view.js").MapLayerStackSnapshot[]} [layers] New drawing order and visibility, when changed.
     * @return {void}
     */
    function refreshCatalogMapAction(layers) {
        if (layers) catalogMapActions.setLayers(layers);
        for (const view of catalogState.resultViews.values()) {
            view.update(catalogMapActions.state(view.item), visitorAvailability.mapContents);
        }
        updateCatalogMapAction(catalogState.selectedItem);
        askPanel?.refreshDatasets();
        layerSources?.refresh();
    }

    let uploadsDialog = null;
    /** @type {Set<string>} Private additions reported by the published map owner for this visitor. */
    let visitorAdditionKeys = new Set();
    let annotations = null;
    let annotationSessions = null;
    /** @type {Promise<void>} Device polygons ready before saved layers are restored. */
    let annotationsReady;
    /** @type {Readonly<import("./map-interaction-tools.js").MapPointerActions>} */
    let mapPointerActions = { rasterValues: false, featurePicking: false, histogramBox: false };
    let mapLayerEditing = false;
    let rasterVisualization = null;
    let rasterSeries = null;
    const analysisAccess = new CatalogAnalysisAccess();
    /** Describe a map input's current analysis restrictions, including inherited ones.
     * @param {Object} layer Retained map layer snapshot.
     * @return {{available?:false,analysisRestriction?:string}} Restrictions to show with the input.
     */
    const analysisChoice = layer => analysisAccess.choice(layer.informationItem ?? layer.item, layer.analysisItems);
    /** Supply current Catalog permissions to every raster calculation control.
     * @param {Object[]} layers Retained map views, including hidden layers.
     * @return {Object[]} Snapshots with restricted analysis choices marked unavailable.
     */
    const analysisLayers = layers => layers.map(layer => {
        const choice = analysisChoice(layer);
        return choice.analysisRestriction ? {...layer, ...choice} : layer;
    });
    /** List each retained time series with its full title and editable names, without observation dates or variables.
     * @param {Object[]} layers Map layer snapshots.
     * @return {Object[]} Path-free dataset choices for analysis controls.
     */
    const temporalDatasets = layers => {
        const datasets = new Map();
        for (const {source, customName, sourceName, label, informationItem, item} of layers) {
            if (source?.collectionId !== TEMPORAL_COLLECTION_ID) continue;
            const {collectionId, itemId} = source;
            if (!datasets.has(itemId)) {
                datasets.set(itemId, {key: getCatalogItemKey({collection: collectionId, id: itemId}),
                    ...analysisAccess.choice(informationItem ?? item), collectionId, itemId,
                    label: informationItem?.properties.title ?? sourceName ?? label, mapNames: []});
            }
            if (customName) datasets.get(itemId).mapNames.push(customName);
        }
        return [...datasets.values()];
    };
    let models = null;
    let modelArea = null;
    let modelAreaDescription = "";
    let rasterSeriesArea = null;
    let rasterSeriesAreaLabel = "";
    /** Send selected map areas to raster-stack plotting and map-linked model setup.
     * @param {Object|null} area Path-free Processing area.
     * @param {string} label Selection description. @return {void}
     */
    const updateRasterSeriesArea = (area, label) => {
        modelArea = area ? structuredClone(area) : null; modelAreaDescription = label;
        models?.refreshMapArea();
        rasterSeriesArea = area; rasterSeriesAreaLabel = label;
        rasterSeries?.setArea(area, label);
    };
    let layerStyleEditor = null;
    let outputLayers = null;
    let savedMapViewController = null;
    let planning = null;
    let askSelectionLabel = null;
    let vectorFeatureInspector = null;
    let featureAnalysis = null;
    let vectorTargets = new Map();
    const pin = document.querySelector("#point-pin");
    const pointIcon = L.divIcon({className: "point-map-marker", html: pin, iconSize: [16, 16]});
    let pointMarker = null;
    /** Keep the readout toward the uncovered map center while the marker stays at the click.
     * @return {void}
     */
    function positionPointReadout() {
        if (!pointMarker) return;
        const point = leafletMap.latLngToContainerPoint(pointMarker.getLatLng());
        const center = leafletMap.latLngToContainerPoint(leafletMap.visibleView.getCenter());
        pin.style.setProperty("--point-offset", (point.x - center.x) + "px");
        // Leave room for the readout and the row of map controls along the top.
        pin.classList.toggle("point-pin-below", point.y < 112);
    }
    leafletMap.on("moveend resize", positionPointReadout);
    const pointInspection = new PointInspectionView(document, {
        openFeatures: (sourceId, position, index) => {
            if (!visitorAvailability.featurePicking || !vectorFeatureInspector.selectPointLayer(sourceId, position, index)) return false;
            mapInspection.showFeatureInspector();
            return true;
        },
        previewFeature: (sourceId, position, index) => visitorAvailability.featurePicking &&
            vectorFeatureInspector.previewPointFeature(sourceId, position, index),
        getAttributes: (sourceId, position, index) => vectorFeatureInspector.pointAttributes(sourceId, position, index),
        zoomFeature: zoomInspectedVectorFeature,
        setPin: position => {
            if (!position) {
                pointMarker?.remove();
                pointMarker = null;
            } else if (pointMarker) pointMarker.setLatLng(position);
            else {
                pin.hidden = false;
                pointMarker = L.marker(position, {icon: pointIcon, interactive: false, keyboard: false}).addTo(leafletMap);
            }
            positionPointReadout();
        },
    });
    mapInspection.subscribeActiveTool(tool => pointInspection.setActive(tool === "point"));
    pointInspection.setAvailability(visitorAvailability);
    let mapFeatureHover = null;
    let mapInteractionTools = null;
    let vectorFilterControls = null;
    let modelFilterControls = null;
    let refreshSpatialFilters = null;
    let polygonGeometryEditor = null;
    let drawingEditing = false;
    let vectorFieldCalculator = null;
    let latestClipBox = null;
    let summarySampling = null;
    let selectingMapClick = false;
    let rasterClickSelected = false;
    let latestHistogramPresentation = null;
    /** @type {{key:string,label:string,hidden:boolean}|null} Named 1D subject and whether showing it can restore its histogram. */
    let inspectedRaster = null;
    const mapLayerStackView = new MapLayerStackView(document, {
        formatNames: comparisonLabels,
        onCloseLayerDetails: () => catalogPaneControls.close(),
        onCurrentLayerChange: layer => {
            mapInteractionTools?.followCurrentLayer(layer.key);
            if (heatMap?.active || layer.datasetKind !== "raster" || !visitorAvailability.histogramBox) return;
            if (histogramHeaders.has(activeSamplingTool) && !dimensions.checked) inspectRaster(layer);
        },
        allowRemoval: !isSharedViewer,
    });
    let rasterClips = null;
    let heatMap = null;
    const mapLegend = new OnMapLegend(L, leafletMap, {
        dock: document.querySelector("#layer-legend-dock"),
        toggleButton: document.querySelector("#toggle-map-legend"),
        onRestoreRequested: () => {
            const layers = document.querySelector("#choose-legend-layers");
            (layers.getClientRects().length ? layers : document.querySelector(".workbench-legend")).focus();
        },
        onInclusion: (key, included) => mapLayerController.setLegendIncluded(key, included),
        onChange: () => savedMapViewController?.scheduleRemember(),
    });
    mapLegend.restore({visible: false, collapsed: false});
    const mapRenderStatus = addMapRenderStatus(
        L, leafletMap, () => {
            compositeLeafletRenderer.retryFailedTiles();
            leafletLayers.retryFailedTiles();
        },
    );
    const onMapLoadingChange = isSharedViewer ? null : initializeRenderingDiagnostics(mapRenderStatus.setQueue);
    /** Capture the clipped geographic viewport and current Web Mercator resolution.
     * @return {import("./map-tiles.js").MapViewport|null} Map extent or null outside the world.
     */
    function calculationViewport() {
        const b = leafletMap.getBounds(), crs = leafletMap.options.crs;
        try {
            const area = captureMapViewportArea({west:b.getWest(), east:b.getEast(), south:b.getSouth(), north:b.getNorth()});
            return {bounds:area.selectedBounds, pixelSize:2 * Math.PI * crs.projection.R / crs.scale(leafletMap.getZoom())};
        } catch { return null; }
    }
    const pins = new RasterPins({
        doc: document, canSave: () => visitorAvailability.mapContents,
        record: key => mapLayerController.getRecord(key),
        display: (source, lifecycle, presentation) => rasterVisualization.showSource(source, lifecycle, presentation),
        reveal: key => { onRenderingWorkspaceRequested(); mapLayerStackView.revealLayer(key); },
        notify: (message, failed) => failed ? mapLayerStackView.setStatus(message) : mapLayerStackView.announceStatus(message),
        changed: () => savedMapViewController?.refreshEditorPins(),
    });
    const showPin = pins.offer.bind(pins);
    const timeline = new TemporalScrubber(document.querySelector("#temporal-scrubber"), {
        viewport: calculationViewport,
        showPin,
        canCalculateRange: () => visitorAvailability.allowedModelIds === null || visitorAvailability.allowedModelIds.includes("temporal-period-map"),
        calculateRange: (request, report, signal) => calculateTimelineRange(processingApi, processingJobs, request, report, signal),
        showRange: async (key, {job, file}, label, signal) => {
            const source = {kind: "runArtifact", jobId: job.jobId, artifactId: file.artifactId};
            const metadata = await describeRasterSource(source, signal);
            if (signal.aborted) return;
            const raster = outputRasterSource(source, file, metadata);
            rasterVisualization.showTemporalRange(key, raster, label, signal);
        },
        restoreObservation: key => rasterVisualization.restoreTemporalObservation(key),
        selectTime: (key, time) => rasterVisualization.selectTemporalTime(key, time),
        openButton: document.querySelector("#open-map-timeline"),
        prepare: async (key, destination, signal) => {
            const frame = await rasterVisualization.prepareTemporalFrame(key, destination, signal);
            if (!frame) return null;
            await leafletLayers.prepareLayer(key, frame.descriptor, signal);
            return frame.show;
        },
    });
    leafletMap.once("unload", () => timeline.destroy());
    /** Present tile progress and tell the timeline which publication has drawn for each view.
     * @param {import("./map-layers/tile-recovery.js").MapTileStatus} status Current viewport progress.
     * @param {Map<string,import("./map-layers/raster-frame.js").ViewportFrame>} displayed Frames drawn or outside the viewport, by view key.
     * @return {void}
     */
    function presentMapStatus(status, displayed) {
        mapRenderStatus.update(status);
        onMapLoadingChange?.(["preparing", "loading", "retrying"].includes(status.phase));
        const observations = new Map();
        for (const [key, frame] of displayed) {
            if (frame.observation) observations.set(key, frame.outsideViewport
                ? {...frame.observation, outsideViewport: true} : frame.observation);
        }
        timeline.setMapStatus(status, observations);
    }
    const compositeLeafletRenderer = new CompositeLeafletRenderer({
        leaflet: L,
        leafletMap,
        client: new CompositeMapPlanClient(),
        onStatus: presentMapStatus,
    });
    const leafletLayers = new LeafletLayerSet(leafletMap, compositeLeafletRenderer, {
        onStatus: presentMapStatus,
        onSelection: mapRenderStatus.selectLayers,
        onOverlayFailures: mapRenderStatus.updateOverlayFailures,
        onLayerStatus: (key, status) => {
            mapRenderStatus.updateLayer(key, status);
            mapLayerController.updateTileStatus(key, status);
        },
    });
    const heatReferences = new HeatMapReferences(document, buildLegendSwatch, keys => leafletLayers.setDisplayOverlays(keys));
    const mapLayerController = new MapLayerController({
        canEditStyle,
        removalBlocker: key => polygonGeometryEditor?.key === key
            ? "Save or cancel the geometry edit before removing this layer." : null,
        leafletMap,
        view: mapLayerStackView,
        leafletLayers,
        onLayersChange: (layers, change) => {
            catalogPaneControls.refreshLayer(layers);
            mapLegend.update(layers);
            if (inspectedRaster) {
                const retained = layers.find(layer => layer.key === inspectedRaster.key);
                showInspectionKey(retained ?? layers.find(layer =>
                    layer.key === mapLayerStackView.currentLayerKey && layer.datasetKind === "raster"));
            }
            savedMapViewController?.updateVisitorChanges(layers);
            if (heatMap?.active) heatReferences.setLayers(layers);
            const inputs = analysisLayers(layers);
            timeline.setLayers(inputs);
            planning?.refreshMapLayers();
            if (change?.kind === "opacity") {
                layerStyleEditor?.refresh();
                mapFeatureHover?.hide();
                savedMapViewController?.scheduleRemember();
                return;
            }
            const checking = analysisAccess.checkNewItems(layers.flatMap(layer => layer.analysisItems ?? []),
                (item, signal) => catalogItemClient.get(item, signal));
            if (checking) void checking.then(updateRasterChoices);
            const calculationLayers = inputs.filter(layer => layer.capabilities?.calculations);
            heatMap?.setLayers(calculationLayers.filter(layer => layer.source), pins.savingHeatMapKey);
            rasterClips?.syncLayerDownloads(calculationLayers);
            refreshCatalogMapAction(layers);
            uploadsDialog?.syncMapActions();
            annotationSessions?.syncLibrary();
            if (featureAnalysis) refreshSelectionSources();
            mapInteractionTools?.refresh();
            if (polygonGeometryEditor?.key && !layers.some(layer => layer.key === polygonGeometryEditor.key)) {
                polygonGeometryEditor.close();
            }
            annotations?.observeLayerOrder(layers);
            refreshSpatialFilters?.();
            if (mapInspection.activeTool === "raster-series") mapInspection.syncVisibility();
            rasterSeries?.updateAvailableRasters(calculationLayers, temporalDatasets(inputs.filter(layer => layer.visible)));
            rasterVisualization?.syncVisibleLayers();
            layerStyleEditor?.refresh();
            vectorFeatureInspector?.syncVisibleLayers();
            mapFeatureHover?.hide();
            vectorFilterControls?.refresh();
            vectorFieldCalculator?.refresh();
            summarySampling?.refresh();
            models?.refreshMapLayers();
            modelFilterControls?.refresh();
            if (!layers.some((layer) =>
                layer.capabilities?.statistics && layer.visible
            )) {
                rasterClickSelected = false;
                mapInspection.setClickResult("histogram", null);
                if (!inspectedRaster?.hidden) mapInspection.closeHistogram(false);
            }
            savedMapViewController?.scheduleRemember();
        },
        onOrderChange: layers => { annotations?.observeLayerOrder(layers, true); mapFeatureHover?.hide(); },
        onRemovalFinalized: (snapshot, pending) => {
            if (snapshot.local?.kind !== "pinned-raster") return;
            const {pinId, shared} = snapshot.local.pin;
            if (!shared && !pending.some(other => other.local?.pin?.pinId === pinId)) {
                void pins.removePrivateCopy(pinId);
            }
        },
        onItemZoom: zoomRetainedMapLayer,
        onLayerInfo: inspectRetainedMapLayer,
        onShareLayer: layer => void savedMapViewController.shareLayerLink(layer.key, async () => {
            const drawing = layer.datasetKind === "annotation" && annotations.drawingLayers().find(view => view.key === layer.key);
            if (drawing) {
                requireIndependentLayerFilter(drawing.filter);
                await annotations.ensureDrawingSource(layer.key);
            }
        }),
        restoreRemovedLayer: async (snapshot, isCurrent) => snapshot.local?.kind === "model-output-preview"
            ? outputLayers.restore(snapshot, isCurrent).then(() => {
                if (isCurrent()) {
                    mapLayerController.reorder(snapshot.key, Math.min(snapshot.index, mapLayerController.snapshots().length - 1));
                }
            }) : snapshot.local?.kind === "temporal" ? restoreRemovedTemporal(snapshot, isCurrent)
            : snapshot.local?.kind === "uploaded-vector" ? restoreUploadedVector(snapshot, isCurrent)
            : snapshot.local?.kind === "pinned-raster" ? pins.add(snapshot.local.pin, {
                key: snapshot.key, customName: snapshot.customName, visible: snapshot.visible, opacity: snapshot.opacity,
                appearance: snapshot.local.appearance, isCurrent, isCustom: snapshot.isCustom,
            }).then(key => {
                if (key) mapLayerController.reorder(key, Math.min(snapshot.index, mapLayerController.snapshots().length - 1));
            })
            : snapshot.local?.kind === "uploaded-raster" ? restoreUploadedRaster(snapshot, isCurrent)
            : snapshot.item === null ? annotations.restoreRemovedLayer(snapshot, isCurrent)
            : catalogVisualization.restoreRemovedLayer(snapshot, identity => catalogItemClient.get(identity), isCurrent),
    });
    const processingApi = new ProcessingApiClient();
    showQueueActivity(document, processingApi);
    const processingJobs = new ProcessingJobs(processingApi);
    /** Read the same whole-layer sample for cutoffs, histogram bars, and a zoomed histogram window.
     * @param {Object} source Original raster identity. @param {AbortSignal} signal Reader cancellation.
     * @param {number[]|null} [range] Optional inclusive display range. @return {Promise<Object>} Raster statistics.
     */
    const heatStatistics = (source, signal, range = null) => requestRasterStatistics(
        () => loadRasterStatistics(source, {kind: "wholeRaster"}, signal, globalThis.fetch, null, range), signal);
    const heatView = new HeatMapView({doc: document,
        edit: (action, value, key) => heatMap.edit(action, value, key),
        leave: () => heatMap.exit(),
        open: () => { document.querySelector("#open-heat-map").click(); document.querySelector("#heat-overall").focus(); },
        loadWindow: async (source, range, signal) => (await heatStatistics(source, signal, range)).windowHistogram,
    });
    heatMap = new HeatMapController({api: processingApi, view: heatView, showPin, loadStatistics: heatStatistics,
        onModeChange: active => {
            if (active) {
                layerStyleEditor?.close({focusOpener:false});
                askWindow?.close();
            }
            mapInteractionTools?.setPanOnly(active);
            vectorFeatureInspector?.setHighlightVisible(!active);
            timeline.setSuspended(active);
            heatReferences.setLayers(active ? mapLayerController.snapshots() : []);
            onDataPanelLockChange(active);
            if (!active) mapInspection.closeHeatMapPage();
        },
        viewport: calculationViewport,
        publish: (source, signal) => publishRasterSource(source, globalThis.fetch, signal),
        prepare: async (layers, signal) => {
            if (!await compositeLeafletRenderer.prepare(layers, signal, {revealOnFirstTile: true})) {
                throw new Error("Heat map tiles could not be drawn. Retry the heat map.");
            }
        },
        display: (layers, legend) => {
            leafletLayers.setDisplayOverride(layers);
            mapLegend.setDisplayLegend(layers !== null, legend);
        },
    });
    /** Apply the Heat map choice and name the available ways to add rasters. @return {void} */
    const updateHeatAvailability = () => {
        heatView.setRasterSources(visitorAvailability);
        heatMap.setAvailable(visitorAvailability.heatMap);
    };
    updateHeatAvailability();
    heatMap.setLayers(analysisLayers(mapLayerController.snapshots()).filter(layer => layer.capabilities?.calculations && layer.source));
    mapInspection.subscribeActiveTool(tool => heatMap.setPanel(tool === "heat-map"));
    leafletMap.on("moveend", () => {
        timeline.viewportChanged();
        heatMap.schedule();
    });
    const heatMapResize = observeHeatMapViewport(leafletMap.getContainer(), () => leafletMap.invalidateSize({animate:false}));
    leafletMap.once("unload", () => { heatMapResize.disconnect(); heatMap.exit(); });
    document.querySelector("#toggle-map-inspection-dock").addEventListener("click", () => {
        if (heatMap.active) document.querySelector("#heat-mode-bar .heat-mode-edit").focus({preventScroll:true});
    });
    /** Open the submitted run from a result, keeping unfinished setup available in Open views.
     * @param {string} id Producing run ID.
     * @return {void}
     */
    function openProducingRun(id) {
        void models.showRun(id);
        void models.open();
    }

    outputLayers = new ModelOutputLayers({
        api: processingApi,
        onRunObserved: job => processingJobs.accept(job),
        onUnavailable: key => savedMapViewController?.retainUnavailableLayer(key),
        addRaster: (source, lifecycle, presentation) => rasterVisualization.showSource(source, lifecycle, presentation),
        addVector: (source, lifecycle, presentation) => addGeneratedVector(source, lifecycle, presentation),
        addLayer: (source, adapter) => mapLayerController.addLocal(source, adapter),
        updateLayer: (key, presentation) => mapLayerController.updateLocalPresentation(key, presentation),
        removeLayer: key => mapLayerController.removeKey(key),
        refreshLayers: () => mapLayerController.render(),
        createLayer: (key, data, appearance) => createArtifactPreviewLayer(L, leafletMap, key, data, appearance, document),
        openRun: openProducingRun,
        onChange: () => {
            models?.render();
            for (const notice of document.querySelectorAll("[data-private-result-notice]")) notice.hidden = !outputLayers?.layers.size;
        },
    });
    const rasterControls = new RasterControlsView(document);
    let activeSamplingTool = null;
    let statisticsSamplingContext = null;
    const samplingEditor = document.querySelector("#raster-sampling-editor");
    const samplingSlots = new Map([
        ["histogram-placement", document.querySelector("#histogram-placement-controls")],
        ["histogram", document.querySelector("#histogram-result-controls")],
        ["raster-series", document.querySelector("#raster-series-box-controls")],
    ]);
    const histogramMode = document.querySelector("#raster-bivariate-controls");
    const histogramAxes = document.querySelector("#raster-bivariate-axes");
    const histogramHeaders = new Map([
        ["histogram-placement", document.querySelector("#histogram-placement-header")],
        ["histogram", document.querySelector("#histogram-result-header")],
    ]);
    const histogramAreaPicker = new HistogramAreaPicker(document, {
        chooseArea: area => {
            if (!visitorAvailability.histogramBox) return;
            const box = area === "box";
            const hasSampledSquare = box && rasterVisualization.useHistogramBox() &&
                (latestHistogramPresentation !== null || inspectedRaster?.hidden === true);
            mapInspection.inspectAreaHistogram(hasSampledSquare);
            mapInteractionTools.restoreMode(box ? "box" : "pan");
            updateSamplingControls();
        },
        clearPolygons: () => rasterVisualization.setVectorSelection(null),
        readLayer: (selection, signal) => createVectorSamplingArea(selection, selection.filter, signal),
        prepareArea: async selection => {
            const local = readLocalVectorInput(selection, key => annotations.exportVectorLayer(key));
            return local ? processingApi.uploadPolygonArea(local.features.map(feature => feature.geometry)) : {selection};
        },
        releaseArea: area => releasePolygonSamplingArea(area),
        samplePolygons: (area, label, scope) => {
            rasterVisualization.setVectorSelection({...area, label}, {fromSelectedFeatures: true, scope});
            mapInspection.showHistogram();
        },
    });
    leafletMap.on("unload", () => histogramAreaPicker.destroy());
    document.querySelector("#expand-nearby-bins").addEventListener("click", () => {
        mapInspection.setDetail(true);
        const nearby = document.querySelector("#paired-neighbors-tab");
        nearby.click();
        nearby.focus();
    });
    // The active comparison owns expansion until the user returns to its histogram.
    for (const id of ["compare-histograms", "compare-paired"]) {
        const compare = document.querySelector("#" + id);
        compare.addEventListener("click", () => mapInspection.setDetail(compare.dataset.comparing === "true"));
    }
    document.querySelector("#expand-inspection").addEventListener("click", event => {
        if (mapInspection.activeTool === "histogram" && event.currentTarget.getAttribute("aria-pressed") === "false") {
            document.querySelector('#map-histogram-panel :is(#compare-paired,#compare-histograms)[data-comparing="true"]')?.click();
        }
    });
    const widthButton = document.querySelector("#edit-sampling-width");
    widthButton.addEventListener("click", () => {
        const field = document.querySelector("#raster-sample-window-number");
        field.focus();
        field.select();
    });
    const updateSamplingControls = () => {
        const slot = samplingSlots.get(activeSamplingTool);
        if (slot && samplingEditor.parentElement !== slot) slot.append(samplingEditor);
        const header = histogramHeaders.get(activeSamplingTool);
        if (header && histogramMode.parentElement !== header) header.append(histogramMode);
        if (header && samplingEditor.nextElementSibling !== histogramAxes) slot.append(histogramAxes);
        if (header && histogramAreaPicker.element.parentElement !== slot) slot.prepend(histogramAreaPicker.element);
        const samplingPolygons = Boolean(header && histogramAreaPicker.usesPolygons);
        histogramAreaPicker.element.hidden = !visitorAvailability.histogramBox;
        samplingEditor.hidden = samplingPolygons;
        document.querySelector("#histogram-placement-hint").hidden = samplingPolygons;
        const statistics = activeSamplingTool === "raster-series";
        const placingBox = activeSamplingTool === "histogram-placement";
        rasterControls.setSamplingAreaContext(statistics ? statisticsSamplingContext : null, placingBox);
        const usesBox = header ? !samplingPolygons : statistics && statisticsSamplingContext?.usesSamplingBox;
        widthButton.hidden = !visitorAvailability.histogramBox || !usesBox;
        rasterVisualization?.setSamplingBoxVisible(!widthButton.hidden);
    };
    /** Reflect tool-owned scope in the shared controls without changing calculation inputs.
     * @param {string} tool Sampling workflow name.
     * @param {{source:string,scope:string,usesSamplingBox:boolean}} context Display context from its view.
     * @return {void}
     */
    const presentSamplingContext = (tool, context) => {
        mapInspection.setToolContext(tool, context);
        if (tool === "raster-series") statisticsSamplingContext = context;
        if (activeSamplingTool === tool) updateSamplingControls();
    };
    mapInspection.subscribeActiveTool(tool => {
        activeSamplingTool = tool;
        rasterControls.setHistogramActive(tool === "histogram");
        histogramAreaPicker.setActive(histogramHeaders.has(tool) && visitorAvailability.histogramBox);
        updateSamplingControls();
    });
    const calculationRequests = new CalculationRequests({
        api: processingApi, jobs: processingJobs, storage: new CalculationSessionStorage(browserSessionStorage()),
        onActivity: area => rasterVisualization?.setSamplingActivity(area),
    });
    const rasterAreaSeries = new RasterSeriesCalculations({ requests: calculationRequests, api: processingApi, readBoxPreview: loadSamplingBoxPreview });
    const resultLocator = new RasterResultLocator(document, L, appGlobalConfiguration.basemap);
    rasterSeries = new RasterSeriesController({
        canEditStyle,
        areaStatistics: rasterAreaSeries,
        placeSamplingBox: ({longitude, latitude}, widthKm) =>
            rasterVisualization.selectSamplingBox({lng: longitude, lat: latitude}, widthKm),
        getTemporalItem: source => catalogItemClient.get({collection: source.collectionId, id: source.itemId}),
        onAreaChoice: (choice, explicit) => {
            mapInteractionTools?.restoreMode({point: "pixel", selection: "box", vector: "pan"}[choice]);
            if (!explicit) return;
            if (choice === "vector") void summarySampling.use();
            else summarySampling.invalidate("");
        },
        view: new RasterSeriesView(document, {
            locator: resultLocator,
            onContextChange: context => presentSamplingContext("raster-series", context),
        }),
        onClose: () => { mapInspection.hideRasterSeries(); leafletMap.getContainer().focus(); },
    });
    rasterSeries.setSamplingAvailability(visitorAvailability);
    rasterClips = new RasterClipsController({
        api: processingApi, jobs: processingJobs, view: new RasterClipsView(document),
        layerView: new RasterDownloadSheet({
            document, map: leafletMap.getContainer(), list: mapLayerStackView.list, scrollContainer: mapLayerStackView.scrollContainer,
            getControls: key => mapLayerStackView.getDownloadControls(key),
        }),
        storage: new PendingSubmissionStorage(browserSessionStorage()), bindVectorInputs,
    });
    mapLayerController.onDownload = (key) => {
        const record = mapLayerController.getRecord(key);
        if (record?.adapter === vectorMapLayerAdapter) {
            void saveVectorLayer(record);
            return;
        }
        const layer = mapLayerController.snapshots().find(item => item.key === key);
        if (!layer?.capabilities?.calculations) return;
        const bounds = leafletMap.getBounds();
        let viewport = null, viewportError = "";
        try {
            viewport = captureMapViewportArea({west:bounds.getWest(), east:bounds.getEast(), south:bounds.getSouth(), north:bounds.getNorth()});
        } catch (error) { viewportError = error.message; }
        rasterClips.toggleLayer(key, describeCalculationSource(layer.source, layer.label),
            {viewport, viewportError, selection: latestClipBox});
    };
    mapLayerController.onCalculate = () => mapInspection.showRasterSeries();
    void rasterClips.start();

    rasterVisualization = initializeRasterViewer({
        wmsUrl: appGlobalConfiguration.wmsUrl,
        leafletMap,
        getMapCenter: leafletMap.visibleView.getCenter,
        leaflet: L,
        onTileError: reportMapTileError,
        inspectionInitiallyEnabled: !isSharedViewer,
        styleEditingEnabled: canEditStyle(),
        onSamplingAreaChange: (area, {waitingForPolygons, invalidatedArea}) => {
            if (["selectedArea", "samplingBox"].includes(area?.kind)) {
                latestClipBox = area;
                rasterClips.setSamplingBox(area);
            }
            if (area?.kind === "polygonArea" || invalidatedArea?.kind === "polygonArea" || waitingForPolygons) return;
            updateRasterSeriesArea(area, area?.kind === "catalogSelection" ? "Selected polygons" : ["selectedArea", "samplingBox"].includes(area?.kind) ? "Sampling box" : "Sample area");
        },
        onSamplingMethodChange: method => {
            histogramAreaPicker.reflectSamplingMethod(method);
            updateSamplingControls();
        },
        onHistogramRequested: () => mapInspection.showHistogram(null, {
            activate: !selectingMapClick && !["raster-series", "models"].includes(mapInspection.activeTool),
        }),
        onPointInspection: snapshot => pointInspection.setRasterSample(snapshot),
        onHistogramChange: snapshot => {
            latestHistogramPresentation = snapshot;
            document.querySelector("#histogram-placement-hint").textContent = snapshot
                ? "Click the map to center the sampling box."
                : "Add a raster layer, then click the map to sample it.";
            mapInspection.setToolContext("histogram", snapshot === null ? null : { source: snapshot.source, scope: snapshot.scope });
            if (rasterClickSelected) mapInspection.setClickResult("histogram", snapshot);
        },
        onBivariateRenderingChange: (selectedKeys) =>
            mapLayerController.setIndividualRendering(selectedKeys),
    }, {
        controlsView: rasterControls,
        mapLayerController,
        cursorValuesView: new RasterCursorValuesView(),
        getTemporalItem: identity => catalogItemClient.get(identity),
    });
    updateSamplingControls();
    mapInspection.subscribeActiveTool(tool => rasterVisualization.setFirstSampleHintEnabled(tool === null));
    const vectorMapLayerAdapter = createVectorMapLayerAdapter({
        onFilterChange: record => {
            if (mapLayerController.getRecord(record.entry.key) === record) mapLayerController.render();
        },
        leaflet: L,
        leafletMap,
        wmsUrl: appGlobalConfiguration.wmsUrl,
        onTileError: reportMapTileError,
    });

    /**
     * Save the complete original layer under its map name and show errors in Map layers.
     * @param {Object} record Retained vector layer chosen in More actions.
     * @return {Promise<void>} Resolves after file delivery starts, cancellation or failure.
     */
    async function saveVectorLayer(record) {
        const {key, label} = record.entry;
        mapLayerStackView.setStatus("");
        try {
            const download = vectorMapLayerAdapter.download(record);
            mapLayerController.render();
            const file = await download;
            if (!file) return;
            const url = URL.createObjectURL(file);
            const link = document.createElement("a");
            link.href = url;
            link.download = label.replace(/\.(gpkg|shp)$/i, "") + ".gpkg";
            setTimeout(() => URL.revokeObjectURL(url), 1000);
            link.click();
        } catch (error) {
            mapLayerStackView.setStatus(error.message, {reveal: true});
        } finally {
            if (mapLayerController.getRecord(key) === record) mapLayerController.render();
        }
    }

    /**
     * Give edit gestures to the current layer editor and restore the chosen tool on exit.
     * @param {boolean} editing Whether a drawing or a vector draft has the map.
     * @return {void}
     */
    function setLayerEditingMode(editing) {
        mapLayerEditing = editing;
        document.querySelector("main").classList.toggle("is-editing-map-layer", editing);
        mapInteractionTools?.setEditing(editing);
        askPanel?.refreshSharing();
        onLayoutChange();
    }
    polygonGeometryEditor = new PolygonGeometryEditor({leaflet: L, map: leafletMap,
        onEditingChange: (editing, key) => {
            document.querySelector("main").classList.toggle("is-editing-vector-geometry", editing);
            setLayerEditingMode(editing);
            if (!editing && mapLayerController.getRecord(key)) mapLayerController.render({key, action: "edit-geometry"});
        },
    });
    /**
     * Prepare and install the admitted copy at the original view key.
     * @param {Object} previous Retained vector that started the edit.
     * @param {import("./uploads/api.js").VectorUpload} upload Newly admitted private source.
     * @param {AbortSignal} signal Cancellation when the editor or retained view closes.
     * @return {Promise<void>} Completion when the existing row shows the saved copy.
     * @throws {Error} If the source cannot be shown or the retained view has changed.
     * @throws {DOMException} If the editor closes before attachment.
     */
    async function showEditedVector(previous, upload, signal) {
        const key = previous.entry.key;
        const source = {...upload, kind: "upload"};
        const publication = await vectorMapLayerAdapter.publish(source);
        signal.throwIfAborted();
        if (mapLayerController.getRecord(key) !== previous) throw new Error("The saved file is in Your uploads.");
        const {label, visible, opacity, customName} = previous.entry;
        const staged = mapLayerController.stageLocal({
            key, label, visible, opacity, customName, sourceName: upload.name, upload: source,
            publication, isCustom: true, isDuplicate: true, canAddView: true,
        }, vectorMapLayerAdapter, previous);
        try {
            await vectorMapLayerAdapter.prepareGeometryReplacement(staged.record, previous, signal);
            if (!mapLayerController.replaceStagedLayer(previous, staged)) throw new Error("The saved file is in Your uploads.");
        } finally {
            if (mapLayerController.getRecord(key) !== staged.record) vectorMapLayerAdapter.discardStaged(staged.record);
        }
        mapLayerStackView.announceStatus(`Saved changes to ${label}.`);
    }
    mapLayerController.onEditGeometry = key => {
        const record = mapLayerController.getRecord(key);
        if (record?.adapter !== vectorMapLayerAdapter || !vectorMapLayerAdapter.canEditGeometry(record)) return;
        if (drawingEditing || polygonGeometryEditor.key) {
            mapLayerStackView.setStatus("Finish or cancel the current polygon edit first.");
            return;
        }
        if (!record.entry.visible) {
            mapLayerStackView.setStatus("Show the layer on the map before editing its geometry.");
            return;
        }
        const {selection} = vectorMapLayerAdapter.describeSource(record);
        const filter = vectorMapLayerAdapter.exportFilterState(record);
        polygonGeometryEditor.open({
            key, label: record.entry.label, source: {...selection, filter},
            isCurrent: () => mapLayerController.getRecord(key) === record &&
                JSON.stringify(vectorMapLayerAdapter.exportFilterState(record)) === JSON.stringify(filter),
            showSavedCopy: (upload, signal) => showEditedVector(record, upload, signal),
        });
    };
    vectorFieldCalculator = new VectorFieldCalculator({document, getTarget: key => {
        const record = mapLayerController.getRecord(key);
        if (!record || record.adapter !== vectorMapLayerAdapter || !record.entry.isCustom) return null;
        const source = record.adapter.describeSource(record);
        return {identity: record, label: record.entry.label, source: source.source, fields: source.fields,
            calculatedFields: record.adapter.exportCalculatedFields(record),
            removalError: name => record.adapter.getCalculatedFieldRemovalError(record, name),
            displayWarning: record.adapter.getCalculatedFieldDisplayWarning(record),
            retryDisplay: signal => record.adapter.retryCalculatedFieldRendering(record, signal),
            apply: (result, signal) => record.adapter.installCalculatedFields(record, result, signal)};
    }});
    mapLayerController.onCalculateFields = key => vectorFieldCalculator.open(key);
    /** Find every retained vector or raster view of this browser's uploaded file.
     * @param {string} uploadId Stored upload identity.
     * @return {string[]} View keys in map drawing order.
     */
    function getUploadedLayerKeys(uploadId) {
        return (getUploadedMapCopies().get(uploadId) ?? []).map(copy => copy.key);
    }
    /** Group current map copies by private file, including renamed and hidden layers in drawing order.
     * @param {(key:string)=>boolean} [canRemove] Whether the browser may detach this copy from Your uploads.
     * @return {Map<string, import("./uploads/file-row.js").UploadMapCopy[]>} Names and exact command targets for Your uploads.
     */
    function getUploadedMapCopies(canRemove = () => true) {
        const copies = new Map();
        for (const record of mapLayerController.retainedRecords) {
            const {entry, adapter} = record;
            if (entry.item !== null) continue;
            const vector = adapter === vectorMapLayerAdapter;
            const source = vector ? adapter.describeSource(record).source : adapter.snapshot(record).source;
            if (vector ? !source.uploadId : source?.kind !== "uploadedRaster") continue;
            if (!copies.has(source.uploadId)) copies.set(source.uploadId, []);
            copies.get(source.uploadId).push({key: entry.key, label: entry.label, visible: entry.visible, canRemove: canRemove(entry.key)});
        }
        return copies;
    }
    /** Publish an admitted upload and add it with the ordinary vector controls.
     * An upload already on the map keeps its current appearance.
     * @param {import("./uploads/api.js").VectorUpload} upload This browser's stored polygon layer.
     * @return {Promise<void>} Completion after the layer joins the map.
     * @throws {Error} If publication or map construction fails.
     */
    async function addUploadedVector(upload) {
        if (getUploadedLayerKeys(upload.id).length) return;
        const source = { ...upload, kind: "upload" };
        const publication = await vectorMapLayerAdapter.publish(source);
        const record = mapLayerController.addLocal({
            key: `local:upload:${upload.id}`, label: upload.name, sourceName: upload.name,
            upload: source, publication, canAddView: true, isCustom: true,
        }, vectorMapLayerAdapter);
        vectorMapLayerAdapter.added(record);
        mapLayerStackView.announceStatus(`${upload.name} added to map.`);
    }
    /** Describe and display an owned raster through ordinary tiles, style and analysis.
     * Reopening, Undo and additional views recheck ownership and availability.
     * Callers reveal Map contents for explicit user actions; restoration leaves disclosure alone.
     * @param {import("./uploads/api.js").UploadSummary} upload Available raster file.
     * @param {Object} [presentation={}] Restored key, appearance, visibility and current-request callback.
     * @return {Promise<Object|null>} Retained raster record, or null after supersession.
     * @throws {Error} If metadata, publication or display fails.
     */
    async function addUploadedRaster(upload, presentation = {}) {
        const source = {kind: "uploadedRaster", uploadId: upload.id};
        const metadata = await describeRasterSource(source);
        if (presentation.isCurrent?.() === false) return null;
        if (!metadata.bounds) throw new Error("This raster cannot be placed on the map. Choose a GeoTIFF with a valid geographic extent.");
        const raster = {source, sourceOrigin: "upload", version: metadata.version, label: upload.name, bbox: metadata.bounds,
            capabilities: {pixels: metadata.capabilities.pixels.supported, statistics: metadata.capabilities.statistics.supported,
                calculations: true, modelInput: true}};
        const record = await rasterVisualization.showSource(raster, {
            /** Open the file manager for this private source. @return {void} */
            info: visitorAvailability.rasterUploads ? () => dataSources.open("uploads") : undefined,
            /** Capture the original upload identity and ordinary raster style for Undo.
             * @param {Object} appearance Current raster style.
             * @return {Object} Private restoration descriptor without bytes or credentials.
             */
            copy: appearance => ({kind: "uploaded-raster", uploadId: upload.id, appearance}),
            /** Removing a map view keeps its uploaded file. @return {void} */
            removed: () => {},
        }, {sourceName: upload.name, canAddView: true, ...presentation});
        if (record) {
            mapLayerStackView.announceStatus(`${upload.name} added to map.`);
        }
        return record;
    }
    /** Restore a removed raster upload or create an additional view with its appearance.
     * @param {import("./map-layers/controller.js").RemovedMapLayer} snapshot Removed private view.
     * @param {()=>boolean} isCurrent Whether the map action still wants this view.
     * @return {Promise<void>} Completion after ownership is checked and the view is restored.
     * @throws {Error} If the upload is unavailable or restoration fails.
     */
    async function restoreUploadedRaster(snapshot, isCurrent) {
        const upload = await getRasterUpload(snapshot.local.uploadId);
        const record = await addUploadedRaster(upload, {key: snapshot.key, label: snapshot.label,
            customName: snapshot.customName, visible: snapshot.visible, opacity: snapshot.opacity,
            isCustom: snapshot.isCustom, appearance: snapshot.local.appearance, isCurrent});
        if (record) {
            mapLayerController.reorder(snapshot.key, Math.min(snapshot.index, mapLayerController.snapshots().length - 1));
        }
    }
    /** Display a generated vector through the same adapter as catalog layers and uploads.
     * The run owner supplies lifecycle actions; this composition function connects them.
     * The originating user action owns revealing Map contents, independently of attachment.
     * @param {import("./vector/api.js").RunArtifactVectorSource} source Authorized original file metadata.
     * @param {Object} lifecycle Run detail, removal and restoration callbacks.
     * @param {Object} presentation Layer identity, appearance, filter and current-request check.
     * @return {Promise<Object|null>} Retained vector record, or null after cancellation.
     * @throws {Error} If publication, restoration or map construction fails.
     */
    async function addGeneratedVector(source, lifecycle, presentation) {
        const publication = await vectorMapLayerAdapter.publish(source);
        if (!presentation.isCurrent()) return null;
        const record = mapLayerController.addLocal({isCustom: true, ...presentation, vector: source, publication, lifecycle,
            visible: false, canAddView: true}, vectorMapLayerAdapter);
        const isCurrent = () => presentation.isCurrent() && mapLayerController.getRecord(presentation.key) === record;
        try {
            if (presentation.calculatedFields?.length) await vectorMapLayerAdapter.restoreCalculatedFields(record, presentation.calculatedFields, presentation.signal);
            if (!isCurrent()) return null;
            if (presentation.appearance) await vectorMapLayerAdapter.restoreSavedState(record, presentation.appearance);
            if (!isCurrent()) return null;
            if (presentation.filter) await vectorMapLayerAdapter.applyFilterState(record, presentation.filter);
            if (!isCurrent()) return null;
            mapLayerController.setVisible(presentation.key, presentation.visible);
            vectorMapLayerAdapter.added(record);
            return record;
        } catch (error) {
            if (!isCurrent()) return null;
            if (mapLayerController.getRecord(presentation.key) === record) mapLayerController.removeKey(presentation.key);
            throw error;
        } finally {
            if (!presentation.isCurrent() && mapLayerController.getRecord(presentation.key) === record) mapLayerController.removeKey(presentation.key);
        }
    }
    /** Restore an upload view using its captured appearance and immutable source.
     * The WMS endpoint authorizes each request for the restored layer.
     * @param {import("./map-layers/controller.js").RemovedMapLayer} snapshot Removed upload and presentation.
     * @param {()=>boolean} isCurrent Whether restoration still belongs to the current action.
     * @return {void}
     * @throws {Error} If the layer can no longer be added to this map.
     */
    function restoreUploadedVector(snapshot, isCurrent) {
        if (!isCurrent()) return;
        const { upload, publication } = snapshot.local;
        mapLayerController.addLocal({
            key: snapshot.key, label: snapshot.label, sourceName: upload.name,
            customName: snapshot.customName, visible: snapshot.visible, opacity: snapshot.opacity,
            upload, publication, restore: snapshot.local, canAddView: true, isCustom: snapshot.isCustom,
        }, vectorMapLayerAdapter);
        mapLayerController.reorder(snapshot.key, Math.min(snapshot.index, mapLayerController.snapshots().length - 1));
    }
    /** Restore a saved upload's appearance without showing an unfiltered layer.
     * Metadata is fetched with this browser's cookie; the saved ID grants no access.
     * @param {Object} layer Saved upload identity and presentation.
     * @param {()=>boolean} isCurrent Whether this map restoration is still active.
     * @return {Promise<string|null>} Restored map key, or null after supersession.
     * @throws {Error} If the upload is unavailable or its saved appearance cannot be applied.
     */
    async function restoreSavedUpload(layer, isCurrent) {
        if (layer.style.kind === "raster") {
            const upload = await getRasterUpload(layer.uploadId);
            const record = await addUploadedRaster(upload, {key: `local:view:${globalThis.crypto.randomUUID()}`,
                customName: layer.customName, visible: layer.visible, opacity: layer.opacity,
                isCustom: layer.isCustom ?? true, appearance: layer.style, isCurrent});
            return record?.entry.key ?? null;
        }
        const upload = { ...await getUpload(layer.uploadId), kind: "upload" };
        const publication = await vectorMapLayerAdapter.publish(upload);
        if (!isCurrent()) return null;
        const key = `local:view:${globalThis.crypto.randomUUID()}`;
        const record = mapLayerController.addLocal({
            key, label: upload.name, sourceName: upload.name, customName: layer.customName,
            upload, publication, visible: false, opacity: layer.opacity, canAddView: true, isCustom: layer.isCustom ?? true,
            isDuplicate: layer.isDuplicate,
        }, vectorMapLayerAdapter);
        /** Check that asynchronous restoration still owns this map layer. @return {boolean} */
        const stillRetained = () => isCurrent() && mapLayerController.getRecord(key) === record;
        try {
            await vectorMapLayerAdapter.restoreCalculatedFields(record, layer.calculatedFields);
            if (!stillRetained()) return null;
            await vectorMapLayerAdapter.applyStyle(record, layer.style.definition);
            if (!stillRetained()) return null;
            if (layer.filter) await vectorMapLayerAdapter.applyFilterState(record, layer.filter);
            if (!stillRetained()) return null;
            mapLayerController.setVisible(key, layer.visible);
            return key;
        } catch (error) {
            if (!stillRetained()) return null;
            if (mapLayerController.getRecord(key) === record) mapLayerController.removeKey(key);
            throw error;
        } finally {
            if (!isCurrent() && mapLayerController.getRecord(key) === record) mapLayerController.removeKey(key);
        }
    }
    /** Remove every view of a deleted upload and forget its map-removal Undo.
     * Accepted Processing jobs keep their server-owned source until they finish.
     * @param {string} uploadId Upload successfully deleted by the server.
     * @return {void}
     */
    function removeDeletedUpload(uploadId) {
        mapLayerController.forgetUnavailableRemoval(snapshot => snapshot.local?.kind === "uploaded-vector" && snapshot.local.upload.id === uploadId ||
            snapshot.local?.kind === "uploaded-raster" && snapshot.local.uploadId === uploadId);
        for (const key of getUploadedLayerKeys(uploadId)) mapLayerController.removeKey(key);
    }
    const dataSources = initializeDataSources(document, (name, uploadId) => {
        catalogPaneControls.suspend();
        onCatalogWorkspaceRequested();
        if (name === "uploads") void uploadsDialog.loadUploads(uploadId);
        if (name === "drawings") annotations.showDrawingLayers();
        if (name === "shared") void annotationSessions.showYourLayers();
    });
    /** Check the visitor's own additions separately from any published copy of the same file.
     * @param {string} key Exact map layer identity.
     * @return {boolean} Whether Your uploads may remove this copy from the map.
     */
    function canRemoveUploadedCopy(key) {
        return !isSharedViewer || visitorAdditionKeys.has(key);
    }
    uploadsDialog = new UploadsDialog({
        document, appTitle: appGlobalConfiguration.appTitle, availability: visitorAvailability,
        /** Display a browser-owned file through its ordinary raster or vector layer loader.
         * @param {import("./uploads/api.js").UploadSummary} upload Selected private file.
         * @return {Promise<void>} Completion after the file is attached to the visitor's map.
         * @throws {Error} If metadata, publication or display fails.
         */
        addToMap: async upload => {
            if (getUploadedLayerKeys(upload.id).length) return;
            if (upload.kind === "raster") {
                await addUploadedRaster(await getRasterUpload(upload.id));
            } else await addUploadedVector(await getUpload(upload.id));
        },
        mapCopies: () => getUploadedMapCopies(canRemoveUploadedCopy),
        revealOnMap: key => { onRenderingWorkspaceRequested(); mapLayerStackView.revealLayer(key); },
        removeFromMap: key => canRemoveUploadedCopy(key) && mapLayerController.removeWithUndo(key),
        onDeleted: removeDeletedUpload,
    });
    dataSources.setAvailableSources({catalog: !isSharedViewer, uploads: !isSharedViewer, drawings: !isSharedViewer, shared: !isSharedViewer});
    if (!isSharedViewer) void uploadsDialog.refreshUsage();
    /** List polygon views by stable ID and distinguish namesakes in the Intersects layer picker.
     * @param {boolean} [forPicker=false] Include feature counts and prefix repeated names with their Map layers positions.
     * @return {Object[]} Retained polygons with their current source, filter and view ID, including hidden layers.
     */
    function spatialPolygonLayers(forPicker = false) {
        const polygons = getSamplingPolygonTargets();
        const layers = forPicker ? distinguishVectorCopies(polygons) : polygons;
        return layers.map(layer => {
            const record = mapLayerController.getRecord(layer.key);
            const id = record.filterViewId ??= (layer.key.startsWith("local:annotation:")
                ? layer.key.slice("local:annotation:".length) : crypto.randomUUID());
            if (!forPicker) return {...layer, id};
            const status = record.adapter.describeFilter?.(record).status;
            const total = layer.polygons?.length;
            const description = status || (total === undefined ? "" : `${filterAnnotationPolygons(layer.polygons, layer.filter).length} of ${total} polygons`);
            return {...layer, id, count: description};
        });
    }
    const spatialViews = new SpatialFilterViews({layers: spatialPolygonLayers, drawingGeometry: annotationSummaryPolygons,
        refresh: () => refreshSpatialFilters(), upload: polygons => processingApi.uploadPolygonArea(polygons), discard: id => processingApi.discardPolygonArea(id)});
    const drawingFilterAttempts = new Map();
    /** Apply field and spatial conditions to committed drawings without disturbing the editing draft.
     * @param {string} key Drawing view to filter.
     * @param {Object} candidate Rule builder state.
     * @param {Object} [options] Source tracking and edit lifetime.
     * @param {()=>boolean} [options.current] Whether the requested edit or source refresh is still active.
     * @param {boolean} [options.sourcesTracked] Whether a passive refresh already recorded its source signature.
     * @return {Promise<Object|null>} Applied rules, or null after replacement or removal.
     * @throws {Error} If the polygon source cannot be read.
     */
    async function applyDrawingFilter(key, candidate, {current, sourcesTracked = false} = {}) {
        const attempt = Symbol();
        drawingFilterAttempts.set(key, attempt);
        const layers = spatialPolygonLayers();
        const target = layers.find(view => view.key === key);
        if (!target) return null;
        const captured = await spatialViews.bind(key, candidate, layers);
        const spatial = captured.enabled && captured.rules.some(rule => rule.operator === "intersects");
        if (spatial) {
            captured.matchingIds = await spatialViews.matchingDrawingIds(target, captured,
                () => drawingFilterAttempts.get(key) === attempt && (!current || current()));
        }
        const editor = annotations.filterTarget(key);
        if (!editor || drawingFilterAttempts.get(key) !== attempt || (current && !current())) return null;
        if (spatial && !sourcesTracked) spatialViews.trackSources(key, captured, layers);
        editor.apply(captured);
        return captured;
    }
    /** Whether Catalog commands are available on this map. @return {boolean} */
    const catalogAvailable = () => !isSharedViewer || visitorAvailability.catalog;
    /** Add a freshly fetched source while preserving every retained view.
     * @param {Object} item Catalog item with the current visitor's permissions.
     * @param {import("./map-layers/controller.js").LayerAddition} [addition] Initial appearance, cancellation and ownership of a new view.
     * @returns {Promise<void>} Completion after the map action or a concurrent addition.
     * @throws {Error} The Catalog, source or layer is unavailable.
     */
    async function addSourceDataset(item, addition) {
        if (!catalogAvailable()) throw new Error("Catalog is unavailable on this map.");
        const restriction = datasetViewRestriction(item);
        if (restriction) throw new Error(restriction);
        await catalogMapActions.add(item, addition);
        const {feedback} = catalogMapActions.state(item);
        if (feedback?.isError) throw new Error(feedback.message);
    }
    /** @type {import("./provenance.js").SourceDatasetActions} */
    const sourceActions = {
        available: catalogAvailable,
        describe: item => buildCatalogResultPresentation(item, MOUNTED_DATASET_TYPES.get(item.collection)),
        action: item => {
            if (!catalogAvailable()) return null;
            const {supported, retained, pendingAction} = catalogMapActions.state(item);
            if (!supported) return null;
            if (pendingAction) return "adding";
            if (!retained) return "add";
            return visitorAvailability.mapContents ? "reveal" : "on-map";
        },
        reveal: item => {
            const [target] = catalogMapActions.state(item).copies;
            if (!target || !visitorAvailability.mapContents) return;
            revealCatalogLayer(target.key);
        },
        open: (item, button) => {
            if (catalogAvailable()) selectCatalogItem(item, null, mapInspection.capturePageOpener("models", button), "run details");
        },
        add: addSourceDataset,
    };
    /** Resolve an input by its saved Catalog identifiers.
     * @param {{collectionId:string,itemId:string}} source Recorded identity.
     * @param {AbortSignal} [signal] Cancellation for a superseded request.
     * @return {Promise<Object>} Exact Catalog Item.
     * @throws {Error} If the dataset is no longer available.
     */
    const getCatalogItem = (source, signal) => catalogItemClient.get({collection: source.collectionId, id: source.itemId}, signal);
    const modelsView = new ModelsView(document, {
        sourceActions,
        analysisControls: isSharedViewer ? undefined : id =>
            createAnalysisAccessControls(document, id, block => unlockCatalogAccess(block), refreshRasterAccess),
        libraryEntry: isSharedViewer ? null : {
            section: document.querySelector("#planning-tools"),
            name: document.querySelector("#open-planning strong").textContent,
            keywords: "planning land use land-use scenarios parcels interventions restoration assigning actions",
        },
    });
    /** Expose the drawing owner's filter action to both Map contents and model setup.
     * @param {string} key Map layer being edited.
     * @return {Object|null} The current drawing filter and its apply/cancel actions.
     */
    function drawingFilterTarget(key) {
        const annotation = annotations?.filterTarget(key);
        if (!annotation) return null;
        const record = mapLayerController.getRecord(key);
        return {...annotation, visible: record?.entry.visible, appliedFilter: annotation.filter,
            filter: record?.requestedSpatialFilter ?? annotation.filter,
            status: record?.spatialFilterError ?? annotation.status,
            cancelPending: () => drawingFilterAttempts.delete(key),
            apply: (candidate, context) => {
                if (record) {
                    delete record.requestedSpatialFilter;
                    delete record.spatialFilterError;
                }
                return applyDrawingFilter(key, candidate, {current: context?.isCurrent});
            },
        };
    }
    /** @type {symbol} Distinguish explicit statistics-area edits from passive map-filter updates. */
    vectorFilterControls = new VectorFilterControls({
        inspection: mapInspection,
        getPolygonLayers: key => spatialPolygonLayers(true).filter(layer => layer.key !== key)
            .map(({id, label, count}) => ({id, label, count})),
        drawPolygon: () => new Promise(resolve => annotations.drawPrivatePolygon(key =>
            resolve(key ? spatialPolygonLayers().find(layer => layer.key === key)?.id ?? null : null))),
        onZoom: ([west, south, east, north]) => leafletMap.fitBounds(
            L.latLngBounds([[south, west], [north, east]]).pad(0.15), {padding: [24, 24], maxZoom: 14}),
        getTarget: (key) => {
            const drawing = drawingFilterTarget(key);
            if (drawing) return drawing;
            const record = mapLayerController.getRecord(key);
            if (record === null || record.adapter !== vectorMapLayerAdapter) return null;
            const source = record.adapter.describeSource(record);
            const applied = record.adapter.describeFilter(record);
            return {
                key, label: record.entry.label, visible: record.entry.visible,
                fields: source.fields, source: source.selection ?? source.source,
                appliedFilter: applied.filter, filter: record.requestedSpatialFilter ?? applied.filter, status: applied.status,
                /** Commit this map layer's filter and discard superseded edits.
                 * @param {Object} candidate Complete field conditions.
                 * @return {Promise<Object|null>} Accepted rules, or null when superseded.
                 * @throws {Error} If the vector owner cannot apply these conditions.
                 */
                apply: async candidate => {
                    const attempt = Symbol();
                    record.filterEdit = attempt;
                    const filter = candidate.rules.some(rule => rule.operator === "intersects") ? await spatialViews.bind(key, candidate) : candidate;
                    if (record.filterEdit !== attempt || mapLayerController.getRecord(key) !== record) return null;
                    delete record.requestedSpatialFilter;
                    delete record.spatialFilterError;
                    return record.adapter.applyFilterState(record, filter);
                },
                cancelPending: () => {
                    delete record.filterEdit;
                    record.adapter.cancelPendingFilter(record);
                },
            };
        },
    });
    leafletMap.on("movestart", () => vectorFilterControls.cancelZoom("Map moved. Zoom again to find filtered features."));
    mapLayerController.onEditFieldDisplay = key => vectorFeatureInspector.openFieldEditor(key);
    /** Reveal the map filter for the requested copy, keeping the invoking control for Esc.
     * @param {string} key Retained vector or drawing layer key.
     * @return {void}
     */
    function openLayerFilter(key) {
        layerStyleEditor.dismissPopover();
        vectorFilterControls.open(key);
    }
    mapLayerController.onFilter = openLayerFilter;
    mapLayerController.onZoomFiltered = (key, report) => vectorFilterControls.zoomToFilteredFeatures(key, report);
    const vectorSamplingOverlay = new VectorSelectionOverlay(leafletMap, L);
    /** Share the active polygon's display outline with the single-raster thumbnail.
     * @param {Object} area Prepared selection with optional geographic bounds.
     * @return {Promise<void>} The available display geometry has been delivered.
     */
    const showSamplingOutline = async area => {
        resultLocator.setPolygon(area);
        const geometry = await vectorSamplingOverlay.load(area);
        if (geometry) resultLocator.setPolygon(area, geometry);
    };
    /** Read original vector choices for model setup and polygon analysis.
     * Visibility and WMS publication do not determine numerical selection.
     * @return {Array<{key:string,label:string,sourceOrigin:"catalog"|"upload"|"runArtifact",item:import("./vector/sampling.js").VectorSamplingSource,
     * fields:import("./vector/map-layer-adapter.js").VectorSourceDescription["fields"],
     * filter:ReturnType<typeof import("./vector/filter.js").normalizeVectorFilter>}>}
     * Retained source identities, immutable fields and applied filter snapshots.
     */
    const getVectorTargets = () => mapLayerController.retainedRecords
        .filter(record => record.adapter === vectorMapLayerAdapter)
        .map(record => {
            const source = record.adapter.describeSource(record);
            return {geometryKind: source.geometryKind,
                key: record.entry.key, label: record.entry.label, sourceOrigin: source.origin,
                item: source.source.kind === "runArtifact" ? source.selection : source.source,
                fields: source.fields, scalarFields: source.scalarFields, numericFields: source.numericFields,
                selection: source.selection, filter: record.adapter.exportFilterState(record),
            };
        });
    /** Return only polygons for area-based map analysis. @return {Object[]} Compatible map sources. */
    const getPolygonTargets = () => getVectorTargets().filter(source => source.geometryKind === "polygon");
    /** Prefix repeated vector names with their positions in Map layers, including hidden rows.
     * @template {{key:string,label:string}} T
     * @param {T[]} layers Choices offered together in one picker.
     * @return {T[]} Display choices with unchanged view keys and selections.
     */
    function distinguishVectorCopies(layers) {
        const nameCounts = new Map();
        for (const {label} of layers) nameCounts.set(label, (nameCounts.get(label) ?? 0) + 1);
        if (nameCounts.size === layers.length) return layers;
        const positions = new Map(mapLayerController.retainedRecords.map(({entry}, index) => [entry.key, index + 1]));
        return layers.map(layer => nameCounts.get(layer.label) > 1
            ? {...layer, label: `Layer ${positions.get(layer.key)} · ${layer.label}`} : layer);
    }
    /** List distinct vector choices for feature analysis and Data tools with their fields, filters and counts.
     * @return {import("./models/vector-input.js").VectorInputSource[]} Available model choices.
     */
    const getModelVectorSources = () => distinguishVectorCopies(
        modelVectorSources(getVectorTargets(), annotations?.describeVectorLayers() ?? []));
    /** Capture the same private vector sources for a download or a model submission.
     * @param {Object} inputs Detached input choices to bind before saving a retry.
     * @param {(id:string)=>void} acquired Record each local document for cleanup.
     * @param {()=>boolean} isCurrent Whether this submission is still active.
     * @return {Promise<void>|undefined} Pending captures or undefined for existing references.
     * @throws {Error} If the selected source has changed or cannot be retained.
     */
    function bindVectorInputs(inputs, acquired, isCurrent) {
        return bindModelVectorInputs(inputs,
            {readLayer: key => annotations.exportVectorLayer(key), readBoundary: ref => annotations.exportDrawingBoundary(ref),
                readStagedBoundary: ref => spatialViews.readStagedBoundary(ref)},
            collection => processingApi.captureVectorInput(collection), acquired, isCurrent);
    }
    /** Read the vector input's current membership and counts without requiring a display layer.
     * @param {import("./models/vector-input.js").VectorInputSource} source Original vector and applied predicate.
     * @param {AbortSignal} signal Cancels an obsolete source read.
     * @return {Promise<Object>} Selection descriptor and matching and total counts.
     * @throws {Error} If the layer is unavailable or no polygons match.
     */
    async function prepareVector(source, signal) {
        if (!source.featureCounts) return createVectorSamplingArea(source, source.filter ?? EMPTY_VECTOR_FILTER, signal);
        if (!source.featureCounts.matched) throw new Error("No polygons match this filter. Add a polygon or change the conditions.");
        return {selection: source.selection, ...source.featureCounts};
    }
    /** List retained source layers and committed drawings for the polygon pickers.
     * @return {Object[]} Independent vector descriptors and drawing snapshots.
     */
    const getSamplingPolygonTargets = () => [...getPolygonTargets(), ...(annotations?.summaryTargets() ?? [])];
    /** Prepare an original vector selection or upload the matching saved drawing geometry.
     * @param {import("./vector/sampling.js").VectorSamplingSource|null} item Original vector identity, or null for a drawing.
     * @param {Object} filter Applied field conditions.
     * @param {AbortSignal} signal Cancellation of a superseded vector read.
     * @param {Object} target Committed layer snapshot.
     * @return {Promise<Object>} Area descriptor or private reference and feature counts.
     * @throws {Error} If preparation fails or no drawing polygons match the filter.
     */
    const createPolygonSamplingArea = async (item, filter, signal, target) => {
        if (item) return createVectorSamplingArea(item, filter, signal);
        const polygons = annotationSummaryPolygons(target.polygons, filter);
        if (!polygons.length) throw new Error("No polygons match this filter. Add a polygon or change the conditions.");
        // Let the upload reply settle so the owner can release a superseded reference.
        const area = await processingApi.uploadPolygonArea(polygons);
        if (!signal.aborted) resultLocator.setPolygon(area, {type: "GeometryCollection", geometries: polygons});
        return { ...area, label: target.label, total: target.polygons.length, filter };
    };
    /** Release the private reference owned by a superseded picker selection.
     * @param {Object} area Prepared polygon area.
     * @return {void}
     */
    const releasePolygonSamplingArea = area => {
        if (area.polygonArea) void processingApi.discardPolygonArea(area.polygonArea.id).catch(() => {});
    };
    models = new ModelsController({
        listUploads: signal => getUploadStorageSummary(undefined, signal),
        api: processingApi, jobs: processingJobs, storage: browserSessionStorage(),
        view: modelsView,
        allowedModelIds: visitorAvailability.allowedModelIds, recoveryScope: namedMapSlug ?? "",
        getCatalogItem,
        /** Show the chosen Catalog polygons in Map layers and zoom to their bounds.
         * @param {Object} selection Exact Catalog asset, layer and feature filter.
         * @param {AbortSignal} signal Cancel a pending addition or zoom after the choice changes.
         * @return {Promise<void>} Completion after the map shows the selected area.
         * @throws {Error} If the area cannot be retrieved or displayed.
         */
        addAreaToMap: async (selection, signal) => {
            const item = await catalogItemClient.get({collection: selection.collectionId, id: selection.itemId}, signal);
            const bbox = await catalogVisualization.showVectorSelection(item, selection, signal);
            if (!signal.aborted) leafletMap.fitBounds(vectorMapBounds(bbox), {padding: [24, 24], maxZoom: 14});
        },
        loadTemporalTimes,
        /** Show a requested result and reveal controls when a new generated vector attaches.
         * @param {Object} job Authorized run snapshot.
         * @param {Object} file Selected manifest entry.
         * @return {Promise<void>} Completion after attachment or the output owner's failure feedback.
         */
        showOutput: async (job, file) => {
            const alreadyOnMap = outputLayers.state(job.jobId, file.artifactId, file).onMap;
            await outputLayers.show(job, file);
            if (!alreadyOnMap && file.mediaType === "application/geopackage+sqlite3" &&
                outputLayers.state(job.jobId, file.artifactId, file).onMap) onRenderingWorkspaceRequested();
        },
        outputState: (jobId, artifactId, file) => outputLayers.state(jobId, artifactId, file),
        /** Capture run displays before their source access is revoked.
         * @param {string} id Model run identity.
         * @return {Object[]} Existing map-layer restoration snapshots in display order.
         * @throws {Error} If an owner cannot capture its layer for restoration.
         */
        captureRunLayers: id => mapLayerController.snapshots().filter(layer => layer.group?.id === id)
            .map(layer => mapLayerController.captureLayerSnapshot(layer.key)),
        /** Restore deleted-run displays with the ordinary layer restoration path.
         * @param {Object[]} snapshots Presentations captured before run deletion.
         * @param {()=>boolean} isCurrent Whether the restored run remains available.
         * @return {Promise<void>} Completion after attempting every captured layer.
         * @throws {Error} If any layer cannot be restored; successful restores remain visible.
         */
        restoreRunLayers: async (snapshots, isCurrent) => {
            const errors = [];
            for (const snapshot of snapshots) {
                if (!isCurrent()) break;
                try { await mapLayerController.restoreLayerSnapshot(snapshot, isCurrent); }
                catch (error) { errors.push(error.message); }
            }
            if (errors.length) throw new Error(errors.join(" "));
        },
        onRunChange: job => {
            outputLayers.updateRun(job);
            if (job.status === "deleted") mapLayerController.forgetUnavailableRemoval(snapshot => snapshot.local?.jobId === job.jobId);
        },
        /** Supply original-source choices and current map areas independently of rendering.
         * @return {Object} Original raster and vector choices, drawings, area and map bounds.
         */
        getContext: () => {
            const viewport = leafletMap.getBounds();
            const layers = mapLayerController.snapshots();
            return {
                rasters: layers.filter(layer => layer.capabilities?.modelInput)
                    .map(layer => ({...describeCalculationSource(layer.source, layer.label), visible: layer.visible,
                        sourceName: layer.sourceName && layer.sourceName + (layer.nameSuffix ?? ""),
                        ...analysisChoice(layer)})),
                temporalDatasets: temporalDatasets(layers),
                vectors: getModelVectorSources(),
                area: modelArea, areaDescription: modelAreaDescription,
                viewportBounds: {west: viewport.getWest(), south: viewport.getSouth(), east: viewport.getEast(), north: viewport.getNorth()},
            };
        },
        bindVectorInputs, prepareVector,
        /** Open the existing rule editor inside setup using the chosen map layer's fields.
         * @param {Object} request Inline host, source, predicate and model-owned callbacks.
         * @return {void}
         */
        editVectorFilter: request => {
            modelFilterControls?.destroy();
            const layerKey = request.source.key;
            const drawing = drawingFilterTarget(layerKey);
            const target = drawing ?? {key: layerKey, label: request.source.label, source: request.source,
                fields: request.source.fields ?? [], filter: request.filter};
            modelFilterControls = new VectorFilterControls({host: request.host, inspection: mapInspection,
                getPolygonLayers: key => spatialPolygonLayers(true).filter(layer => layer.key !== key)
                    .map(({id, label, count}) => ({id, label, count})),
                getTarget: key => key === layerKey && request.isCurrent() ? target : null});
            modelFilterControls.open(layerKey, {filter: request.filter,
                apply: async (candidate, isCurrent) => {
                    const current = () => isCurrent() && request.isCurrent();
                    if (drawing) return drawing.apply(candidate, {isCurrent: current});
                    const filter = await spatialViews.bind(layerKey, candidate);
                    return current() ? request.apply(filter) : null;
                },
                complete: request.complete, cancel: request.cancel,
                applyLabel: "Apply filter", filterLabel: "Selected features", onClose: request.close,
                help: "Change the filter for this layer and every tool input using it. Duplicate the layer to use a different filter.",
            });
        },
        closeVectorFilter: () => modelFilterControls?.close(),
        /** Store a checked selection's filter on its map view, then update rendering.
         * Models receives the shared filter immediately and reports display failures separately.
         * @param {Object} source Vector choice with its Map contents key.
         * @param {Object} area Checked source/predicate and matched/total feature counts.
         * @return {Promise<Object|null>} Applied filter, or null when superseded.
         * @throws {Error} If the layer was removed or its map filter cannot be applied.
         */
        applyMapFilter: (source, area) => {
            const record = mapLayerController.getRecord(source.key);
            if (!record || record.adapter !== vectorMapLayerAdapter) throw new Error("The vector dataset is no longer in Map layers.");
            return record.adapter.applyCheckedFilter(record, area.selection.filter,
                {matched: area.matched, total: area.total, complete: true});
        },
        onOpen: () => mapInspection.showModels(),
        onPageLocation: (page, setup) => mapInspection.setToolPage("models", page, setup),
        onClose: () => { mapInspection.hideModels(); leafletMap.getContainer().focus(); },
    });
    mapInspection.subscribeActiveTool(tool => models.setActive(tool === "models"));
    models.start();
    mapInspection.setDataToolSearch(query => models.findToolNames(query), query => modelsView.openLibrarySearch(query));
    mapLayerController.onGroupAction = async id => {
        models.open();
        await models.showRun(id);
        if (models.state.selectedRun === id) models.requestRunDeletion();
    };
    leafletMap.on("moveend resize", () => models.refreshMapArea());
    refreshSpatialFilters = () => {
        const targets = mapLayerController.retainedRecords.flatMap(record => {
            const key = record.entry.key;
            const drawing = annotations?.filterTarget(key);
            if (!drawing && record.adapter !== vectorMapLayerAdapter) return [];
            const appliedFilter = drawing?.filter ?? record.adapter.exportFilterState(record);
            return [{key, appliedFilter, filter: record.requestedSpatialFilter ?? appliedFilter, update: async (requested, current) => {
                try {
                    if (drawing) {
                        delete record.spatialFilterError;
                        await applyDrawingFilter(key, requested, {current, sourcesTracked: true});
                    } else {
                        const captured = await spatialViews.bind(key, requested);
                        if (!current() || !mapLayerController.getRecord(key)) return;
                        if (!record.spatialFilterError && JSON.stringify(record.adapter.exportFilterState(record)) === JSON.stringify(captured)) return;
                        delete record.spatialFilterError;
                        await record.adapter.applyFilterState(record, captured);
                    }
                    if (current()) delete record.requestedSpatialFilter;
                } catch (error) {
                    if (!current() || !mapLayerController.getRecord(key)) return;
                    record.requestedSpatialFilter = viewFilter(requested);
                    record.spatialFilterError = error.message;
                    const empty = waitingForPolygonLayer(requested);
                    if (drawing) drawing.apply(empty);
                    else await record.adapter.applyFilterState(record, empty).catch(() => {
                        if (current()) record.adapter.hideUnavailableFilter(record, empty);
                    });
                }
            }}];
        });
        spatialViews.follow(targets);
    };
    summarySampling = new VectorSamplingController({
        view: new VectorSamplingView(document, { root: "#raster-series-vector-area" }),
        selectFirstTarget: false,
        getTargets: getSamplingPolygonTargets,
        createArea: createPolygonSamplingArea,
        releaseArea: releasePolygonSamplingArea,
        onActivate: area => {
            const label = `${area.label} · ${area.matched} of ${area.total} features`;
            if (area.selection) void showSamplingOutline(area);
            else vectorSamplingOverlay.clear();
            updateRasterSeriesArea(polygonSamplingArea(area), label);
            rasterSeries.setVectorSamplingArea({ selection: area.selection, polygonArea: area.polygonArea, label });
        },
        onInvalidate: () => rasterSeries.clearVectorSamplingArea(),
    });
    const vectorStyleControls = new VectorStyleControls();
    layerStyleEditor = new MapLayerStyleEditor({
        canEditStyle,
        mapLayers: mapLayerController, rasterViewer: rasterVisualization,
        onTargetChange: key => mapLayerStackView.setStyleTarget(key),
        getDrawingAppearance: key => annotations?.appearanceFor(key) ?? null,
        describeVectorLabels,
        vectorStyleControls,
        onFilterRequested: openLayerFilter,
        getVectorStyleTarget: (key) => {
            const preview = outputLayers.layers.get(key);
            if (preview?.kind === "vector" && !preview.ordinary) return {key, style: preview.appearance, fields: [], canFilter: false,
                notice: "Style this result preview. The downloaded file stays unchanged.",
                apply: async style => outputLayers.applyAppearance(key, style)};
            const record = mapLayerController.getRecord(key);
            if (record === null || record.adapter !== vectorMapLayerAdapter) {
                return null;
            }
            return {
                key,
                ...record.adapter.describeStyle(record),
                fields: record.adapter.describeSource(record).fields,
                summarize: (field) =>
                    record.adapter.summarizeCategories(record, field),
                classify: (field, method, classCount) =>
                    record.adapter.classifyNumbers(record, field, method, classCount),
                apply: async (style) => {
                    const applied = await record.adapter.applyStyle(record, style);
                    mapLayerController.render();
                    return applied;
                },
            };
        },
    });
    mapLayerController.onStyle = key => {
        const visibleTool = mapInspection.syncVisibility();
        const layer = mapLayerController.snapshots().find(item => item.key === key);
        if (!histogramHeaders.has(visibleTool) || layer?.datasetKind !== "raster") {
            layerStyleEditor.toggle(key);
            return;
        }
        const slot = visibleTool === "histogram-placement" ? "#placement-style" : "#inspected-style";
        layerStyleEditor.open(key, {host: document.querySelector(slot), focus: true});
    };

    /** Keep the histogram and header on the same retained copy through visibility changes and renames.
     * @param {import("./map-layers/layer-stack-view.js").MapLayerStackSnapshot} [layer] Inspected copy, if still retained.
     * @return {void}
     */
    function showInspectionKey(layer) {
        inspectedRaster = layer ? {
            key: layer.key, label: layer.label,
            hidden: layer.visible === false && layer.capabilities?.statistics === true,
        } : null;
        rasterControls.inspectHistogram(inspectedRaster);
        const target = document.querySelector("#inspected-layer-key");
        target.replaceChildren();
        if (!layer) {
            delete target.dataset.layerKey;
            return;
        }
        if (target.dataset.layerKey !== layer.key) target.dataset.layerKey = layer.key;
        const swatch = mapLayerStackView.buildLegendKey(layer.legend, layer.effectiveOpacity ?? layer.opacity);
        const name = document.createElement("span");
        name.textContent = name.title = layer.label;
        if (swatch) target.append(swatch);
        target.append(name);
    }

    /** Update an open histogram for one raster copy without changing the sample or opening a tool.
     * @param {import("./map-layers/layer-stack-view.js").MapLayerStackSnapshot} layer Inspected raster.
     * @param {Object} [options] Presentation on entry to the histogram.
     * @param {boolean} [options.openStyle=false] Show the style controls when opening the histogram.
     * @return {void}
     */
    function inspectRaster(layer, {openStyle = false} = {}) {
        showInspectionKey(layer);
        const slot = activeSamplingTool === "histogram-placement" ? "#placement-style" : "#inspected-style";
        layerStyleEditor.inspect(layer.styleEditingEnabled !== false && canEditStyle() ? layer.key : null,
            document.querySelector(slot), {openIfClosed: openStyle});
    }
    const hiddenHistogramLayer = document.querySelector("#histogram-hidden-layer");
    document.querySelector("#show-histogram-layer").addEventListener("click", () => {
        if (!visitorAvailability.histogramBox || !histogramHeaders.has(activeSamplingTool) || !inspectedRaster?.hidden) return;
        mapLayerController.setVisible(inspectedRaster.key, true);
        histogramHeaders.get(activeSamplingTool)?.querySelector("h2").focus({preventScroll: true});
    });
    /** @type {(() => void)|null} Removes links when the histogram leaves the foreground. */
    let clearHistogramLinks = null;
    const unsubscribeInspection = mapInspection.subscribeActiveTool(tool => {
        clearHistogramLinks?.();
        clearHistogramLinks = null;
        if (!histogramHeaders.has(tool)) return;
        const placing = tool === "histogram-placement";
        document.querySelector(placing ? "#placement-style" : "#map-histogram-overview").before(hiddenHistogramLayer);
        const rasters = mapLayerController.snapshots().filter(layer => layer.datasetKind === "raster");
        const current = rasters.find(layer => layer.key === mapLayerStackView.currentLayerKey)
            ?? rasters.find(layer => layer.visible) ?? rasters[0];
        if (current) inspectRaster(current, {openStyle: true});
        clearHistogramLinks = showHistogramLayerLinks(document, placing, () => mapInspection.revealSelectedTool());
    }, {includeHidden: true});
    leafletMap.once("unload", () => { unsubscribeInspection(); clearHistogramLinks?.(); });
    const dimensions = document.querySelector("#raster-comparison-mode");
    dimensions.addEventListener("change", () => {
        // Reveal the new axes or filters when switching tabs from a scrolled chart.
        if (activeSamplingTool === "histogram") document.querySelector("#map-histogram-panel").scrollTop = 0;
        if (dimensions.checked || !histogramHeaders.has(activeSamplingTool)) return;
        const current = mapLayerController.snapshots().find(layer => layer.key === mapLayerStackView.currentLayerKey);
        if (current?.datasetKind === "raster") inspectRaster(current);
    });
    rasterVisualization.syncVisibleLayers();
    const catalogVisualization = new CatalogVisualizationCoordinator(
        rasterVisualization,
        mapLayerController,
        vectorMapLayerAdapter
    );
    const catalogItemClient = new SavedMapViewCatalogClient(catalogUrl);
    const savedMapView = new SavedMapViewDomView(document, {
        privateEditor: privateMapEdit !== null, buildLegendSwatch,
        useAccessKey: async block => {
            const {warning} = await redeemCatalogKey(block);
            void refreshCatalogAccess();
            void askPanel.refreshAccess();
            return warning;
        },
    });
    /** Restore a temporal view with its requested key, position and style.
     * @param {Object} snapshot Removed map-layer snapshot.
     * @param {()=>boolean} isCurrent Whether restoration still belongs to the current action.
     * @return {Promise<void>} Completion after the view is retained.
     * @throws {Error} If its Catalog dataset cannot be retrieved.
     */
    async function restoreRemovedTemporal(snapshot, isCurrent) {
        const layer = snapshot.local.layer;
        const {collectionId, itemId, variable, time} = layer.temporalSource;
        const item = await catalogItemClient.get({collection: collectionId, id: itemId});
        const record = await rasterVisualization.showTemporal(item, {variable, time}, {
            key: snapshot.key, appearance: layer.style, visible: layer.visible,
            opacity: layer.opacity, customName: layer.customName, isCustom: snapshot.isCustom, isCurrent,
        });
        if (record && isCurrent()) mapLayerController.reorder(snapshot.key, Math.min(snapshot.index, mapLayerController.snapshots().length - 1));
    }
    savedMapViewController = new SavedMapViewController({
        view: savedMapView,
        viewport: createSavedMapLeafletViewport(leafletMap.visibleView),
        mapLayers: mapLayerController,
        catalogVisualization,
        catalogItems: catalogItemClient,
        viewerVersion: appGlobalConfiguration.appVersion,
        viewerOrigin: globalThis.location.origin,
        storage: isSharedViewer ? null : mapStorage,
        visitorStorage: isSharedViewer ? mapStorage : null,
        restoreSharedMap: isSharedViewer,
        publicationApi: new SavedMapApiClient(undefined, privateMapEdit?.token),
        namedMapSlug,
        editPublishedMap: editableMapSlug !== null,
        allowPublishing: !isSharedViewer && editableMapSlug === null,
        listPublisherModels: () => models.listSetupModels(),
        applyMapHeading,
        onVisitorChanges: (changes, restored) => {
            savedMapView.showVisitorChanges(changes, restored);
            const additions = changes.added.map(row => row.key);
            mapLayerStackView.setVisitorChanges(additions, changes.restyled.map(row => row.key));
            const available = additions.filter(key => key !== null);
            if (available.length !== visitorAdditionKeys.size || available.some(key => !visitorAdditionKeys.has(key))) {
                visitorAdditionKeys = new Set(available);
                uploadsDialog.syncMapActions();
            }
        },
        applyVisitorControls: settings => {
            catalogPaneControls.close();
            visitorAvailability = resolveVisitorControls(settings);
            document.querySelector("#open-ask-eolab").hidden = !visitorAvailability.workspacePanels;
            if (!visitorAvailability.workspacePanels) askWindow?.close();
            updateHeatAvailability();
            pointInspection.setAvailability(visitorAvailability);
            const { styleEditing } = visitorAvailability;
            rasterVisualization.setStyleEditingEnabled(styleEditing);
            vectorFeatureInspector.setStyleEditingEnabled(styleEditing);
            annotations.setStyleEditingEnabled(styleEditing);
            models.setAllowedModelIds(visitorAvailability.allowedModelIds);
            timeline.setLayers(analysisLayers(mapLayerController.snapshots()));
            const {catalog, polygonUploads, rasterUploads} = visitorAvailability;
            const uploads = polygonUploads || rasterUploads;
            savedMapView.setVisitorActionLocation(catalog || uploads || visitorAvailability.mapContents);
            dataSources.setAvailableSources({catalog, uploads, drawings: false, shared: false});
            uploadsDialog.setAvailability(visitorAvailability);
            if (uploads) void uploadsDialog.refreshUsage();
            const initialPanels = visitorInitialPanels(settings);
            onWorkspaceOptionsChange({
                allowAddData: catalog || uploads,
                allowMapContents: visitorAvailability.mapContents,
                initialState: {...initialPanels, catalog: catalog && initialPanels.catalog},
            });
            const { rasterValues, histogramBox } = visitorAvailability;
            rasterVisualization.setMapInspectionAvailability({ rasterValues, histogramBox });
            mapInteractionTools?.setAvailability(visitorAvailability);
            askPanel?.refreshDatasets();
            rasterSeries.setSamplingAvailability(visitorAvailability);
            histogramAreaPicker.setActive(histogramHeaders.has(activeSamplingTool) && histogramBox);
            updateSamplingControls();
            featureAnalysis?.refresh();
            mapInspection.filterCommands();
        },
        basemap: basemapControl,
        mapLegend,
        initialViewport: {
            center: {
                latitude: appGlobalConfiguration.initialView.latitude,
                longitude: appGlobalConfiguration.initialView.longitude,
            },
            zoom: appGlobalConfiguration.initialView.zoom,
        },
        /** Clear previous views, including run results, before restoring the saved map in order.
         * @param {()=>boolean} isCurrent Whether this map restoration is still active.
         * @return {Promise<void>} Completion after current-view cleanup, or supersession.
         */
        beforeRestore: async isCurrent => {
            pins.discardPendingSaves();
            askPanel?.resetContext();
            pointInspection.clear();
            await annotationsReady;
            await annotations.prepareDrawingMapRestore(isCurrent);
            if (!isCurrent()) return;
            clearCatalogSelection();
            for (const layer of mapLayerController.snapshots()) {
                if (outputLayers.ownsLayer(layer.key) || ["uploadedRaster", "pinnedRaster"].includes(layer.source?.kind)) {
                    mapLayerController.removeKey(layer.key);
                }
            }
            for (const record of mapLayerController.retainedRecords) {
                if (record.adapter === vectorMapLayerAdapter && record.entry.item === null) {
                    mapLayerController.removeKey(record.entry.key);
                }
            }
        },
        exportUpload: record => {
            const raster = mapLayerController.snapshots().find(layer => layer.key === record.entry.key)?.source;
            if (raster?.kind === "uploadedRaster") return {
                uploadId: raster.uploadId, visible: record.entry.visible, opacity: record.entry.opacity,
                ...(record.entry.customName ? {customName: record.entry.customName} : {}),
                style: record.adapter.exportSavedState(record),
            };
            if (record.adapter !== vectorMapLayerAdapter || record.entry.item !== null) return null;
            if (!record.adapter.describeSource(record).source.uploadId) return null;
            return {
                uploadId: record.adapter.describeSource(record).source.uploadId,
                ...(record.isDuplicate ? {isDuplicate: true} : {}),
                visible: record.entry.visible, opacity: record.entry.opacity,
                customName: record.entry.customName ?? [...record.entry.label].slice(0, 160).join(""),
                style: record.adapter.exportSavedState(record),
                filter: record.adapter.exportFilterState(record),
                calculatedFields: record.adapter.exportCalculatedFields(record),
            };
        },
        restoreUpload: restoreSavedUpload,
        pinForRecord: record => pins.layers.get(record.entry.key),
        restorePin: (layer, isCurrent, onName) => pins.restore(layer, isCurrent, onName),
        removePin: id => void pins.removePrivateCopy(id),
        thumbnail: record => record.publication?.layerName
            ? rasterThumbnailUrl(appGlobalConfiguration.wmsUrl, record.adapter.renderDescriptor(record),
                leafletMap.getBounds(), leafletMap.options.crs, record.publication.bbox) : null,
        /** Save a run reference and appearance, plus a fallback name for unavailable private results.
         * @param {Object} record Retained map layer.
         * @return {Object|null} Result settings without file contents, or null for other sources.
         * @throws {Error} If the layer adapter cannot capture its appearance.
         */
        exportArtifact: record => {
            const {entry, adapter} = record;
            if (!outputLayers.ownsLayer(entry.key)) return null;
            const {jobId, artifactId, layerName, appearance, filter, calculatedFields} = adapter.copyLayerForUndo(record);
            // Published GeoPackages need a stable name. Private defaults should still follow run renames.
            const label = entry.customName ?? [...entry.label].slice(0, 160).join("");
            return {
                runArtifact: {jobId, artifactId, ...(layerName ? {layerName} : {})},
                visible: entry.visible, opacity: entry.opacity, style: appearance,
                ...(entry.customName || layerName ? {customName: label} : {resultName: label}),
                ...(layerName ? {filter, calculatedFields: calculatedFields ?? []} : {}),
            };
        },
        restoreArtifact: async (layer, isCurrent) => {
            const key = `local:view:${globalThis.crypto.randomUUID()}`;
            await outputLayers.restore({...layer, key, local: {kind: "model-output-preview", ...layer.runArtifact,
                appearance: layer.style, filter: layer.filter, calculatedFields: layer.calculatedFields}}, isCurrent);
            return isCurrent() && mapLayerController.getRecord(key) ? key : null;
        },
        exportTemporal: record => rasterVisualization.exportTemporal(record),
        restoreTemporal: async (layer, isCurrent) => {
            const {collectionId, itemId} = layer.temporalSource;
            const item = await catalogItemClient.get({collection: collectionId, id: itemId});
            return rasterVisualization.restoreTemporal(layer, item, isCurrent);
        },
        exportAnnotation: record => {
            if (record.adapter === vectorMapLayerAdapter) return null;
            if (outputLayers.ownsLayer(record.entry.key)) return null;
            const sharedAnnotation = annotationSessions?.getMapReference(record.state.id);
            if (!sharedAnnotation) return null;
            const { outline, weight, fillOpacity, labels } = record.adapter.exportSavedState(record).style;
            const filter = record.adapter.exportFilterState(record);
            return { sharedAnnotation, visible: record.entry.visible, opacity: record.entry.opacity,
                filter: viewFilter(filter),
                appearance: { outline, weight, fillOpacity, labels } };
        },
        restoreAnnotation: async (layer, isCurrent) => {
            const id = await annotationSessions.openMapReference(layer.sharedAnnotation, isCurrent);
            return id && isCurrent() ? annotations.restoreMapAppearance(id, layer) : null;
        },
        exportDrawing: record => annotations?.exportDrawingLayer(record.entry.key) ?? null,
        deviceDrawingNames: () => annotations.deviceDrawingNames(),
        /** Wait for the device library so reset includes drawings already off the map.
         * @param {()=>boolean} isCurrent Whether this map still owns the reset.
         * @return {Promise<import("./saved-map-view/controller.js").DrawingReset|null>} Private Undo actions, if needed.
         * @throws {Error} If a drawing cannot be captured.
         */
        resetPersonalDrawings: async isCurrent => {
            await annotationsReady;
            return isCurrent() ? annotations.resetPersonalDrawings() : null;
        },
        stageDrawing: (layer, isCurrent, existingKey) => annotations.stageDrawingLayer(layer, isCurrent, existingKey),
    });
    if (!isSharedViewer) {
        planning = new PlanningController({
            api: new PlanningApiClient(), view: new PlanningView(document, {
                diagram: toolDiagram(document, {id: "land-planning"}),
                onDataTools: () => document.querySelector("#open-models").click(),
                onContext: context => mapInspection.setToolContext("planning", context),
            }),
            /** List custom Catalog polygons and local drawings through their source owners.
             * @return {Object[]} Detached choices from the current ordinary map views.
             */
            getLayerChoices: () => [...mapLayerController.retainedRecords.flatMap(record => {
                if (!record.entry.isCustom || record.adapter !== vectorMapLayerAdapter) return [];
                const source = record.adapter.describeSource(record);
                if (source.origin !== "catalog" || source.geometryKind !== "polygon") return [];
                const calculated = new Set(record.adapter.exportCalculatedFields(record).map(field => field.name));
                const filter = record.adapter.exportFilterState(record);
                return [{
                    key: record.entry.key, label: record.entry.label,
                    source: {collectionId: source.source.collectionId, itemId: source.source.itemId},
                    idFields: source.fields.filter(field => !calculated.has(field.name)
                        && ["str", "string", "int", "int16", "int32", "int64"].includes(field.type.toLowerCase().split(":")[0])),
                    filterSummary: vectorFilterSummary(filter ?? EMPTY_VECTOR_FILTER),
                }];
            }), ...(annotations?.drawingLayers() ?? []).map(layer => ({
                key: layer.key, label: layer.label,
                source: {localLayerId: layer.localLayerId, ...(layer.drawingLayerId ? {drawingLayerId: layer.drawingLayerId} : {})},
                builtInId: "id", idFields: [{name: "id", type: "str"}], featureCount: layer.polygonCount,
                filterSummary: vectorFilterSummary(layer.filter),
            }))],
            /** Persist drawings before a tool retains their reusable source references.
             * @param {string[]} keys Selected live map layers.
             * @return {Promise<void>} Completion after every selected drawing's committed edits are saved.
             */
            prepareLayers: async keys => {
                const drawings = new Set((annotations?.drawingLayers() ?? []).map(layer => layer.key));
                for (const key of keys) if (drawings.has(key)) await annotations.ensureDrawingSource(key);
            },
            exportLayer: key => savedMapViewController.exportLayer(key),
            /** Bind each view to its own map copy, even when two definitions have identical settings.
             * @param {Object[]} layers Saved view IDs and ordinary layer definitions.
             * @param {()=>boolean} isCurrent Whether this tool is still being opened.
             * @param {string} toolId Scope the stored layer IDs to this planning tool.
             * @return {Promise<Object[]>} View IDs paired with restored keys or failures.
             */
            restoreLayers: async (layers, isCurrent, toolId) => {
                await annotationsReady;
                const restored = await savedMapViewController.restoreLayers(layers.map(layer => layer.definition), isCurrent,
                    layers.map(layer => toolId + ":" + layer.id));
                return restored.map((result, index) => ({id: layers[index].id, ...result}));
            },
            editLayerFilter: openLayerFilter,
            onOpen: () => mapInspection.showPlanning(),
            onClose: () => { mapInspection.hidePlanning(); leafletMap.getContainer().focus(); },
            /** Read original rows and map locations using the live retained view's filter.
             * @param {string} key Parcel view identity. @param {string} idField Tool's original ID field.
             * @return {{version:string,read:Function}|null} Applied source or null when the layer is unavailable.
             */
            getParcelSource: (key, idField) => {
                const drawing = annotations?.parcelSource(key);
                if (drawing) return drawing;
                const record = mapLayerController.getRecord(key);
                if (record?.adapter !== vectorMapLayerAdapter) return null;
                const source = record.adapter.describeSource(record).source;
                const filter = record.adapter.exportFilterState(record) ?? EMPTY_VECTOR_FILTER;
                return {version: JSON.stringify([key, source, filter]),
                    read: (query, signal) => readCatalogParcels(source, filter, idField, query, signal)};
            },
            showLocation: (focus, label, zoom) => showFeatureLocation(L, leafletMap, focus, label, zoom),
            requestParcelPick: (name, finish) => mapInteractionTools.requestParcelPick(name, finish),
        });
        mapInspection.subscribeActiveTool(tool => planning.setActive(tool === "planning"));
        document.querySelector("#data-tools-description").hidden = false;
        document.querySelector("#models-query").placeholder = "Search tools, e.g. parcels";
    }
    window.addEventListener("pagehide", event => {
        if (!event.persisted) mapLayerController.finishLayerRemovals();
        savedMapViewController.flushWorkspace(!event.persisted);
    });
    // Opening the inspector resizes the map. Leaflet emits moveend alone for that layout change.
    leafletMap.on("movestart", () => {
        leafletMap.once("moveend", () => savedMapViewController?.scheduleRemember());
    });
    leafletMap.on("basemapchange", () => savedMapViewController?.scheduleRemember());
    rasterSeries.setArea(rasterSeriesArea, rasterSeriesAreaLabel);
    void rasterSeries.start();
    const initialLayers = analysisLayers(mapLayerController.snapshots());
    rasterSeries.updateAvailableRasters(initialLayers.filter(layer => layer.capabilities?.calculations),
        temporalDatasets(initialLayers.filter(layer => layer.visible)));
    /** Run interactive box statistics while their tool and browser tab are visible.
     * @param {string|null} [tool=activeSamplingTool] Foreground map tool, or null when the dock is hidden.
     * @return {void}
     */
    const updateRasterStatisticsVisibility = (tool = activeSamplingTool) =>
        rasterSeries.updateSamplingForPanelVisibility(tool === "raster-series" && !document.hidden);
    mapInspection.subscribeActiveTool(updateRasterStatisticsVisibility);
    document.addEventListener("visibilitychange", () => updateRasterStatisticsVisibility());
    window.addEventListener("pagehide", () => rasterSeries.updateSamplingForPanelVisibility(false));
    window.addEventListener("pageshow", event => {
        if (event.persisted) updateRasterStatisticsVisibility();
    });
    for (const id of ["open-raster-series", "open-raster-series-dock"]) {
        document.querySelector(`#${id}`).addEventListener("click",
            /** Reopen the combined raster summary with its retained inputs and results.
             * @return {void}
             */
            () => {
                mapInspection.showRasterSeries();
            });
    }
    const vectorTimeSeries = new VectorTimeSeriesController({
        describeStatisticsSource: describeVectorStatisticsSource,
        getFieldDisplay: describeFeatureFieldDisplay,
        onOpenFeature: index => {
            if (index !== null) vectorFeatureInspector.showResult(index);
            openFeaturePlot();
        },
        onVisibilityChange: (visible, moveFocus) => {
            if (visible) mapInspection.showVectorTimeSeries();
            else mapInspection.hideVectorTimeSeries(moveFocus);
        },
        onPresentationChange: (identity) =>
            mapInspection.setVectorTimeSeriesIdentity(identity),
        /**
         * Fit the selected feature using its returned envelope or an on-demand original-source extent.
         * @param {import("./vector/inspection-observation.js").VectorInspectionObservation["focus"]} focus
         * Map focus from the inspected feature.
         * @param {number} index Position in the inspector sample used by the plot.
         * @param {AbortSignal} signal Cancellation when the comparison or selected feature changes.
         * @return {boolean|Promise<boolean>} Whether the map fitted the current feature.
         * @throws {Error} If an original-source extent cannot be read.
         */
        onFeatureZoom: (focus, index, signal) => {
            if (signal.aborted) return false;
            if (focus !== null) return zoomInspectedVectorFeature(focus);
            return vectorFeatureInspector.readSelectedFeatureFocus(index, signal).then(target =>
                target !== null && !signal.aborted && zoomInspectedVectorFeature(target));
        },
        /** Highlight the original feature without moving the map or changing tools.
         * @param {number} index Position in the current inspector sample.
         * @return {void}
         */
        onFeatureSelect: index => vectorFeatureInspector.showResult(index),
        prepareFeatureFocus: (index, signal) => vectorFeatureInspector.readSelectedFeatureFocus(index, signal),
        /** Restore the completed inspection chosen in Selection history.
         * @param {number} id Stable ID supplied by the inspector.
         * @return {void}
         */
        onNavigateSelection: id => vectorFeatureInspector.navigateSelection(id),
    });
    const vectorFeatureProfile = new VectorFeatureProfileController({
        getFieldDisplay: describeFeatureFieldDisplay,
        describeStatisticsSource: describeVectorStatisticsSource,
        onCompareFeatures: openFeatureComparison,
        onSelectFeature: index => vectorFeatureInspector.showResult(index),
        onVisibilityChange: (visible, moveFocus) => {
            if (visible) mapInspection.showVectorFeatureProfile();
            else mapInspection.hideVectorFeatureProfile(moveFocus);
        },
        onPresentationChange: (identity) =>
            mapInspection.setVectorFeatureProfileIdentity(identity),
        onNavigateFeature: (direction) =>
            vectorFeatureInspector?.navigateResult(direction),
        onFeatureZoom: zoomInspectedVectorFeature,
    });
    mapInspection.subscribeActiveTool(tool => {
        vectorTimeSeries.setActive(tool === "time-series");
        vectorFeatureProfile.setActive(tool === "feature-profile");
    });
    /** Show the inspector's current feature and keep following its navigation. @return {void} */
    function openFeaturePlot() {
        vectorTimeSeries.close();
        vectorFeatureProfile.open();
    }
    /** Show the returned features together using the current comparison choices. @return {void} */
    function openFeatureComparison() {
        vectorFeatureProfile.close();
        vectorTimeSeries.open();
    }
    /**
     * Find the original layer and numeric fields behind an inspected vector view.
     * @param {string} sourceId Retained vector view identity from an observation.
     * @return {ReturnType<import("./vector/plot-statistics.js").DescribeStatisticsSource>} Path-free source and fields, or null.
     */
    function describeVectorStatisticsSource(sourceId) {
        const record = mapLayerController.getRecord(sourceId);
        if (record?.adapter !== vectorMapLayerAdapter) return null;
        const { selection, numericFields } = record.adapter.describeSource(record);
        return selection ? { selection, fields: numericFields } : null;
    }
    /**
     * Supply the same top-first published vector targets to click and hover queries.
     * @return {import("./vector/feature-info.js").VectorFeatureInspectionTarget[]} Visible targets.
     */
    function visibleVectorInspectionTargets() {
        const drawings = [...vectorTargets.values()].flatMap(target => {
            if (!target.features) return [];
            const entry = mapLayerController.getRecord(target.key)?.entry;
            if (!entry?.visible || !entry.opacity || !target.selection.featureIds.length) return [];
            return [{sourceId: target.key, label: target.label, opacity: entry.opacity, bbox: [-180, -90, 180, 90],
                identity: target.identity, geometryKind: "polygon", propertyNames: ["name", "note"], primaryGeometry: null,
                readPoint: position => target.features(annotations.polygonsAt(position)
                    .filter(hit => "local:annotation:" + hit.layerId === target.key).map(hit => hit.polygon.id))}];
        });
        return mapLayerController.retainedRecords
            .filter((record) =>
                record.entry.visible && record.adapter === vectorMapLayerAdapter && record.adapter.renderingAvailable(record)
            )
            .map((record) => {
                const source = record.adapter.describeSource(record);
                return {
                    sourceId: record.entry.key,
                    label: record.entry.label,
                    opacity: record.entry.opacity,
                    bbox: [...record.publication.bbox],
                    publication: {
                        layerName: record.publication.layerName,
                        styleName: record.publication.styleName,
                        style: record.publication.style,
                        calculatedFields: record.adapter.exportCalculatedFields(record),
                    },
                    geometryKind: source.geometryKind,
                    propertyNames: source.fields.map(({ name }) => name),
                    primaryGeometry: source.primaryGeometry,
                };
            }).concat(drawings);
    }
    /** Return each selectable vector view with its eye-toggle state for displaying outlines.
     * @return {(import("./vector/feature-inspector.js").VectorSelectionTarget & {filterSummary:string})[]} Retained views, including hidden ones, with their applied predicates.
     */
    function retainedVectorInspectionTargets() {
        return mapLayerController.retainedRecords.flatMap(record => {
            const target = vectorTargets.get(record.entry.key);
            return target ? [{...target, label: record.entry.label, visible: record.entry.visible,
                filterSummary: vectorFilterSummary(target.filter)}] : [];
        });
    }
    /**
     * Provide a retained vector view's fields and remember inspector formats, including for hidden views.
     * @param {string} key Opaque identity of the inspected map layer view.
     * @return {import("./vector/feature-field-display.js").FeatureFieldDisplay|null} Settings for a current vector view.
     */
    function describeFeatureFieldDisplay(key) {
        const record = mapLayerController.getRecord(key);
        if (record?.adapter !== vectorMapLayerAdapter) return null;
        const source = record.adapter.describeSource(record);
        const fields = source.fields.map(({name}) => name);
        const numericFields = numericInspectorFields(source);
        const fieldNames = new Set(fields);
        const formats = Object.fromEntries(Object.entries(record.fieldFormats ?? {})
            .filter(([field]) => fieldNames.has(field)));
        return {label: record.entry.label, fields, numericFields, formats, apply: fieldFormats => {
            if (mapLayerController.getRecord(key) !== record) return false;
            const currentFields = new Set(record.adapter.describeSource(record).fields.map(({name}) => name));
            if (Object.keys(fieldFormats).some(field => !currentFields.has(field))) return false;
            record.fieldFormats = fieldFormats;
            pointInspection.refreshFieldDisplay(key);
            savedMapViewController.scheduleRemember();
            return true;
        }};
    }
    /** Publish the same committed vector views to lasso, feature analysis and area pickers.
     * @return {void}
     */
    function refreshSelectionSources() {
        const layers = new Map((annotations?.summaryTargets() ?? []).map(layer => [layer.key, layer]));
        vectorTargets = new Map();
        featureAnalysis.setTargets(getModelVectorSources().map(source => {
            const {key, label, filter, selection} = source;
            const layer = layers.get(key);
            const target = layer ? drawingSelectionTarget(layer, source.allSelection, (view, predicate, signal) =>
                spatialViews.matchingDrawingIds(view, predicate, () => !signal.aborted, signal)) : {key, label, selection};
            vectorTargets.set(key, {...target, filter, geometryKind: source.geometryKind,
                filtered: filter.enabled && filter.rules.length > 0});
            const layerCounts = !layer && source.geometryKind === "polygon"
                ? vectorMapLayerAdapter.describeFeatureCounts(mapLayerController.getRecord(key)) : null;
            return {...source, identity: target.identity, selection: target.selection, layerCounts};
        }));
    }
    vectorFeatureInspector = new VectorFeatureInspectorController({
        leaflet: L,
        leafletMap,
        getVisibleTargets: () => visibleVectorInspectionTargets(),
        getSelectionTargets: retainedVectorInspectionTargets,
        onSelectionDisplayChange: (display, options) => mapInteractionTools?.setSelectionDisplay(display, options),
        getFieldDisplay: describeFeatureFieldDisplay,
        wmsUrl: appGlobalConfiguration.wmsUrl,
        onInspectionChange: (visible) => {
            if (visible) mapInspection.showFeatureInspector({ activate: false });
            else {
                mapInspection.hideFeatureInspector();
            }
        },
        onSampleChange: (sample, update) => {
            const labels = [...new Set(sample.observations.map(row => row.layerLabel))];
            askSelectionLabel = sample.state === "ready" && labels.length
                ? `Selected features (${sample.observations.length}) in ${labels.join(", ")}`.slice(0, 500) : null;
            askPanel?.refreshSharing();
            featureAnalysis?.setSample(sample);
            if (update !== "labels") {
                const returned = sample.observations.length;
                let message = sample.message;
                if (sample.state === "ready") {
                    const layerCount = new Set(sample.observations.map(observation => observation.sourceId)).size;
                    message = `${returned} feature${returned === 1 ? "" : "s"} in ${layerCount} layer${layerCount === 1 ? "" : "s"}` +
                        (sample.failedLayers ? ` · ${sample.failedLayers} layer${sample.failedLayers === 1 ? "" : "s"} unavailable` : "");
                }
                mapInspection.setClickResult("feature", sample.state === "interrupted" ? null : {
                    state: sample.failedLayers && sample.state !== "loading" ? "error" : sample.state,
                    message,
                    position: sample.position ?? null,
                });
                mapInspection.setFeatureResultCount(returned, {loading: sample.state === "loading"});
            }
            vectorTimeSeries.setSample(sample, update);
            vectorFeatureProfile.setFeatureChoices(sample.observations);
        },
        onSelectionNavigationChange: navigation => {
            vectorTimeSeries.setSelectionNavigation(navigation);
            mapInteractionTools?.setLassoNavigation(navigation);
        },
        onCurrentObservationChange: (observation, navigation, change) =>
            vectorFeatureProfile.setCurrentObservation(observation, navigation, change),
        onFeatureProfileRequested: openFeaturePlot,
        onTimeSeriesRequested: openFeatureComparison,
        onStyleRequested: (sourceId) => layerStyleEditor.open(sourceId),
        onFilterRequested: openLayerFilter,
        onFeatureZoomRequested: zoomInspectedVectorFeature,
        onLayerZoomRequested: key => mapLayerController.zoomToLayer(key),
    });
    featureAnalysis = new FeatureSelectionAnalysis({
        documentContext: document, getAvailability: () => visitorAvailability,
        selectPointLayer: (key, position) => vectorFeatureInspector.selectPointLayer(key, position),
        selectFiltered: async (source, signal) => {
            await vectorFeatureInspector.inspectSelection(retainedVectorInspectionTargets().find(target => target.key === source.key), null, signal);
            if (mapInspection.activeTool === "vector-statistics" && !mapInspection.minimized) mapInspection.showFeatureInspector();
        },
        onPolygonChoices: (choices, layers) => {
            histogramAreaPicker.setChoices(choices, layers);
            rasterClips.setPolygonChoices(choices);
        },
        openPolygonHistogram: key => histogramAreaPicker.openPolygons(key),
        openAnalysis: (source, action) => models.openForSelection(source, action === "means" ? "polygon-raster-statistics" : null),
    });
    refreshSelectionSources();
    mapInspection.subscribeActiveTool(page => {
        if ((page === "feature-details" || page === "feature") && mapInteractionTools?.mode === "lasso") {
            mapInteractionTools.restoreMode("pan");
        }
        featureAnalysis.setActivePage(page);
        vectorFeatureInspector.setDetailsActive(page === "feature-details");
    });
    document.querySelector("#show-lasso-selection").addEventListener("click", () => mapInspection.showFeatureInspector());
    leafletMap.on("unload", () => featureAnalysis.destroy());
    /**
     * Dispatch a map click and show the histogram as soon as the viewer accepts a box.
     * Keep Raster statistics visible when placing its box because leaving cancels the calculation.
     *
     * @param {{latlng:{lng:number,lat:number},containerPoint?:{x:number,y:number}}}
     * event Leaflet map-click shape.
     * @return {void}
     */
    function exploreMap(event) {
        const { rasterValues, featurePicking, histogramBox, pickParcel } = mapPointerActions;
        if (pickParcel) {
            pickParcel([event.latlng.lng, event.latlng.lat]);
            return;
        }
        if (!rasterValues && !featurePicking && !histogramBox) return;
        const point = {longitude: event.latlng.lng, latitude: event.latlng.lat};
        const validPosition = isCanonicalWgs84Position(point);
        if ((rasterValues || featurePicking) && validPosition) {
            pointInspection.begin(event.latlng, featurePicking && visibleVectorInspectionTargets().length > 0);
            if (["home", "point"].includes(mapInspection.activeTool)) mapInspection.showPointInspection();
        }
        mapInspection.beginMapClick(event.latlng);
        rasterClickSelected = false;
        selectingMapClick = true;
        try {
            if (rasterValues || histogramBox) {
                if (visitorAvailability.rasterValues) {
                    rasterSeries.setPosition(validPosition ? Object.freeze(point) : null);
                }
                rasterClickSelected = rasterVisualization.exploreAt(event.latlng, {
                    histogram: histogramBox,
                    inspectPoint: rasterValues,
                    onSelected: area => {
                        if (area?.kind === "polygonArea") return;
                        updateRasterSeriesArea(area, area?.kind === "catalogSelection" ? "Selected polygons" : ["selectedArea", "samplingBox"].includes(area?.kind) ? "Sampling box" : "Sample area");
                    },
                });
                if (rasterClickSelected && histogramBox) {
                    const placingStatisticsBox = !mapInspection.minimized &&
                        mapInspection.activeTool === "raster-series" && rasterSeries.usesMapSamplingBox;
                    if (!placingStatisticsBox) mapInspection.showHistogram();
                }
                if (!rasterClickSelected) {
                    if (histogramBox && !inspectedRaster?.hidden) mapInspection.closeHistogram(false);
                    if (histogramBox) {
                        const box = validPosition && mapInspection.activeTool === "raster-series" && rasterSeries.usesMapSamplingBox
                            ? rasterVisualization.selectSamplingBox(event.latlng) : null;
                        updateRasterSeriesArea(box, box ? "Sampling box" : "");
                    }
                }
                mapInspection.setClickResult("histogram", rasterClickSelected ? latestHistogramPresentation : null);
            }
            if (featurePicking) {
                void vectorFeatureInspector.inspect(event, {
                    keepSelection: mapInspection.minimized || mapInspection.activeTool !== "point",
                    onPointSample: (sample, options) => pointInspection.setFeatureSample(sample, options),
                });
                annotations?.inspectAt(event.latlng, {activate: mapInspection.activeTool === "annotations"});
            }
            mapInspection.keepVisibleClickResultReadable();
        } finally {
            selectingMapClick = false;
        }
    }
    {
        const annotationPanel = new AnnotationPanelView({ document,
            onOpen: layerRequested => {
                if (layerRequested) layerStyleEditor.dismissPopover();
                mapInspection.showAnnotations();
            },
            onClose: () => { annotations.clearInspection(); mapInspection.hideAnnotations(); } });
        annotations = new AnnotationController({
            sourceApi: new DrawingSourceApi(),
            panel: annotationPanel,
            mapSlug: namedMapSlug?.length <= 80 && MAP_LINK_NAME_PATTERN.test(namedMapSlug) ? namedMapSlug : null,
            leaflet: L,
            map: leafletMap,
            mapLayers: mapLayerController,
            onRevealLayer: key => { onRenderingWorkspaceRequested(); mapLayerStackView.revealLayer(key); },
            onShare: id => annotationSessions.shareLayer(id),
            onColor: (id, color) => annotationSessions.setContributorColor(id, color),
            onRenameContributor: id => annotationSessions.editContributorName(id),
            onRecover: id => annotationSessions.requestRecovery(id),
            requestEditing: id => {
                if (polygonGeometryEditor.key) {
                    mapLayerStackView.setStatus("Finish or cancel the current polygon edit first.");
                    return false;
                }
                return annotationSessions.requestDrawing(id);
            },
            onCommittedChange: () => { refreshSelectionSources(); vectorFeatureInspector.syncVisibleLayers(); mapInteractionTools?.refresh(); planning?.refreshMapLayers(); annotationSessions?.committedLayersChanged(); refreshSpatialFilters?.(); summarySampling.refresh(); vectorFilterControls.refresh(); savedMapViewController?.scheduleRemember(); },
            onFilter: openLayerFilter,
            onHoverInvalidated: () => mapFeatureHover?.hide(),
            onInspectedPolygonsChange: (position, hits) => pointInspection.setDrawingHits(position, hits),
            onEditingChange: editing => {
                drawingEditing = editing;
                setLayerEditingMode(editing);
            },
        });
        annotationSessions = new AnnotationSessionsController({
            document,
            saveLocalLayers: () => annotations.saveForSharing(),
            createLayer: (name, collection, options) => annotations.restoreSharedContribution(name, collection, options),
            recoverLayer: (id, collection, isCurrent, recovery) => annotations.recoverSharedContribution(id, collection, isCurrent, recovery),
            revealLayer: id => { onRenderingWorkspaceRequested(); mapLayerStackView.revealLayer(`local:annotation:${id}`, true); annotations.revealDrawing(id); },
            removeLayer: id => mapLayerController.removeWithUndo(`local:annotation:${id}`),
            restoreLayer: id => mapLayerController.restorePendingLayer(`local:annotation:${id}`),
            drawAfterJoining: id => annotations.beginPolygon(id),
            getLayers: () => annotations.sharableLayers(),
            isLayerOnMap: id => annotations.isLayerOnMap(id),
            present: (id, data) => {
                if (annotations.updateSharedLayer(id, data)) { summarySampling.refresh(); vectorFilterControls.refresh(); }
            },
        });
        annotations.setStyleEditingEnabled(canEditStyle());
        vectorFeatureInspector.setStyleEditingEnabled(canEditStyle());
        annotationsReady = annotationSessions.start({ restoreBindings: false, refreshImmediately: false }).then(async () => {
            await annotations.load({ attachSavedLayers: !isSharedViewer && editableMapSlug === null,
                sharedLayerIds: annotationSessions.bookmarkedLayerIds() });
            summarySampling.refresh();
        });
        const restoringMap = savedMapViewController.restoreStartupView();
        void Promise.all([annotationsReady, restoringMap]).then(async () => {
            annotations.restoreLayerOrder({ useSavedPositions: !isSharedViewer && editableMapSlug === null,
                mapOrderedLayerIds: [...annotationSessions.bookmarkedLayerIds(),
                    ...annotations.drawingLayers().filter(layer => layer.drawingLayerId).map(layer => layer.localLayerId)] });
            void annotationSessions.refresh();
            const url = new URL(globalThis.location.href);
            if (!isSharedViewer && namedMapSlug === null && url.pathname === "/" && url.searchParams.has("addLayer")) {
                const added = await savedMapViewController.openLayerLink(url.searchParams.get("addLayer"));
                if (added) {
                    onRenderingWorkspaceRequested();
                    mapLayerStackView.revealLayer(added.key);
                    if (added.remembered) {
                        url.searchParams.delete("addLayer");
                        globalThis.history.replaceState(globalThis.history.state, "", url);
                    } else {
                        mapLayerStackView.setStatus("The layer is open. Keep the link to reopen it if your workspace isn’t saved.");
                    }
                }
            }
            const toolId = url.searchParams.get("planningTool");
            if (toolId && planning) void planning.openParticipant(toolId);
        });
        if (isSharedViewer) await restoringMap;
    }
    mapFeatureHover = new MapFeatureHover(leafletMap, {
        enabled: false,
        findLocalText: event => {
            const hit = annotations.polygonsAt(event.latlng)[0];
            return hit ? `${hit.layerName}\n${hit.polygon.name}${hit.polygon.contributor ? ` — ${hit.polygon.contributor}` : ""}` : null;
        },
        findRemoteText: (event, signal) => findVectorLayerAtPointer({
            targets: visibleVectorInspectionTargets().filter(target => target.publication && target.opacity > 0),
            viewport: getFeatureInfoViewport(leafletMap, event.containerPoint),
            wmsUrl: appGlobalConfiguration.wmsUrl,
            signal,
        }),
    });
    mapInteractionTools = new MapInteractionTools({
        documentContext: document, map: leafletMap, leaflet: L,
        availability: visitorAvailability,
        editing: mapLayerEditing,
        getTargets: retainedVectorInspectionTargets,
        onModeRequested: (mode, fromShortcut) => {
            if (fromShortcut && mode === "pixel" && mapInspection.activeTool === "raster-series" && visitorAvailability.rasterValues) {
                rasterSeries.chooseArea("point");
                return;
            }
            if (fromShortcut && !["home", "pan", "point", "histogram", "histogram-placement", "lasso"].includes(mapInspection.activeTool)) {
                if (mapInteractionTools.mode !== mode) mapInspection.rememberPointerChange();
                return;
            }
            if (mode === "pan") {
                if (!mapInspection.minimized && !histogramHeaders.has(mapInspection.activeTool)) mapInspection.showPanMap();
            }
            else if (mode === "box") {
                histogramAreaPicker.open();
                return false;
            } else if (mode === "pixel") mapInspection.showPointInspection();
            else mapInspection.showLasso();
        },
        selectFeatures: (target, polygon, signal, operation) =>
            vectorFeatureInspector.inspectSelection(target, polygon, signal, operation),
        onClearSelection: target => vectorFeatureInspector.resetLasso(target),
        getCurrentLayerKey: () => mapLayerStackView.currentLayerKey,
        getSelectedLassoKey: () => vectorFeatureInspector.selectedLassoKey,
        onActivateLasso: target => vectorFeatureInspector.activateLasso(target),
        onLassoTarget: (key, counts) => mapLayerStackView.setLassoTarget(key, counts),
        layerKey: key => mapLayerStackView.layerPalette(key),
        showLayer: key => mapLayerController.setVisible(key, true),
        navigateSelection: direction => vectorFeatureInspector.navigateLasso(direction),
        inspectFeature: id => vectorFeatureInspector.inspectLassoFeature(id),
        onActionsChange: actions => {
            mapPointerActions = actions;
            mapInspection.refreshBackButton();
            mapFeatureHover.setEnabled(actions.featurePicking);
            vectorFeatureInspector.setPickingEnabled(actions.featurePicking);
            rasterVisualization.setPixelPickingEnabled(actions.rasterValues);
            rasterVisualization.setSamplingBoxPointerEnabled(actions.histogramBox, {explicit: actions.histogramBox});
            rasterVisualization.setPointerInspectionEnabled(actions.rasterValues || actions.histogramBox);
        },
    });
    // A visitor can enter Heat map while a shared map is still restoring its layers.
    if (heatMap.active) mapInteractionTools.setPanOnly(true);
    mapInspection.bindMapModeHistory({
        current: () => mapInteractionTools.mode,
        available: mode => mapInteractionTools.isModeAvailable(mode),
        restore: mode => mapInteractionTools.restoreMode(mode),
    });
    leafletMap.on("unload", () => mapInteractionTools.dispose());
    leafletMap.on("click", exploreMap);
    onRasterViewerReady(rasterVisualization);
    /**
     * Render the selected Item's current map-action state in the inspector.
     *
     * @param {Object|null} item Selected Catalog Item.
     * @return {void}
     */
    function updateCatalogMapAction(item) {
        renderCatalogMapAction(catalogMapActionElements, item, catalogMapActions.state(item));
        if (catalogState.selectedAccessUnconfirmed && catalogLayerToggle.dataset.action === "add") {
            catalogLayerToggle.disabled = true;
        }
    }

    /**
     * Clear the selected Catalog result, its analysis session and its details.
     *
     * @return {void}
     */
    function clearCatalogSelection() {
        if (catalogState.selectedItem !== null) {
            rasterVisualization.deactivateAnalysis(
                catalogState.selectedItem
            );
        }
        catalogState.selectedButton?.classList.remove("is-selected");
        catalogState.selectedButton?.setAttribute("aria-pressed", "false");
        catalogState.selectedButton = null;
        catalogState.selectedItem = null;
        catalogState.selectedAccessUnconfirmed = false;
        catalogState.selectedFromResult = false;
        catalogMapActionStatus.textContent = "";
        updateCatalogMapAction(null);
        catalogPaneControls.close();
    }

    /** Show the named Item in place without promoting a map copy to a Catalog selection.
     * @param {Object} item Item selected in Catalog or supplied by its layer.
     * @param {()=>HTMLElement|null} opener Resolve the originating control after a refresh.
     * @param {string} destination Name of the return surface.
     * @param {boolean} related Keep the original layer details behind the source.
     * @param {boolean} catalogActions Offer the selected Item's authorized map actions.
     * @param {(visible:boolean)=>void} [onVisibility] Coordinate space with the originating window while reading.
     * @returns {void}
     */
    function inspectDataset(item, opener, destination, related, catalogActions, onVisibility) {
        const presentation = sourceActions.describe(item);
        let current = item;
        let revision = 0;
        /** Build this visit using the most recently confirmed source.
         * @param {Object} [status] Permission check or key outcome to display.
         * @return {HTMLElement} Dataset and controls.
         */
        const details = (status = {}) => createDatasetDetails(document, current,
            catalogState.collectionsDocument?.collections ?? [], appGlobalConfiguration.scanDisplayPathPrefix, {
                unlock: isSharedViewer ? undefined : block => unlockCatalogAccess(block, current),
                retry: () => refreshAccess(null), ...status,
            });
        const content = details();
        const signal = catalogPaneControls.showInspector({
            title: presentation.filename,
            context: ["Dataset details", presentation.datasetType, presentation.context].filter(Boolean).join(" · "),
            content, destination, opener, catalogActions, refreshAccess, onVisibility,
            fromCatalog: catalogActions && catalogState.selectedFromResult,
        }, related);
        // A retained map copy can predate the last change to this browser's keys.
        if (!catalogActions && item.properties?.["eolab:license-access"]) void refreshAccess(null);

        /** Recheck the exact inspected Item even when it is outside the current search.
         * @param {Object|null} previous Item where the key was entered.
         * @returns {Promise<void>} Completion after a current response or recoverable failure.
         */
        async function refreshAccess(previous) {
            const request = ++revision;
            updateDatasetDetails(content, details({check: "pending"}));
            if (catalogActions) {
                // Do not leave the previous session's Add action enabled during a check or an outage.
                catalogState.selectedAccessUnconfirmed = true;
                updateCatalogMapAction(catalogState.selectedItem);
            }
            let fresh;
            try { fresh = await catalogItemClient.get(item, signal); }
            catch {
                if (!signal.aborted && request === revision && content.isConnected) {
                    updateDatasetDetails(content, details({check: "failed"}));
                }
                return;
            }
            if (signal.aborted || request !== revision || !content.isConnected) return;
            current = fresh;
            if (catalogActions) {
                catalogMapActions.applyAssessment(current);
                catalogState.selectedAccessUnconfirmed = false;
                catalogState.selectedItem = current;
                updateCatalogMapAction(current);
            }
            const outcome = catalogItemsMatch(previous, current) ? catalogKeyOutcome(previous, current) : "";
            updateDatasetDetails(content, details({outcome}));
        }
    }

    /**
     * Show Catalog details without moving the map. Activate analysis for non-temporal rasters.
     *
     * @param {Object} item Catalog Item selected from results or discovery.
     * @param {HTMLElement|null} [requestedButton=null] Optional matching result
     * button when the Item is already present in the current page.
     * @param {()=>HTMLElement|null} [opener] Restore the source page and locate the control to focus.
     * Defaults to the matching Catalog result after any search refresh.
     * @param {string} [destination] Name the surface that will regain focus on Back.
     * @param {boolean} [related=false] Keep the parent layer while following a provenance link.
     * @param {(visible:boolean)=>void} [onVisibility] Notify the originating window when this visit appears or hides.
     * @return {void}
     */
    function selectCatalogItem(item, requestedButton = null, opener = () => catalogState.selectedButton, destination = "Catalog", related = false, onVisibility) {
        catalogMapActions.applyAssessment(item);
        const itemButton = requestedButton ??
            catalogState.resultViews.get(getCatalogItemKey(item))?.detailsButton ?? null;
        if (catalogState.selectedButton !== null) {
            catalogState.selectedButton.classList.remove("is-selected");
            catalogState.selectedButton.setAttribute("aria-pressed", "false");
        }
        catalogState.selectedButton = itemButton;
        catalogState.selectedItem = item;
        catalogState.selectedAccessUnconfirmed = false;
        // A matching row can also exist when a run, AskEO or a layer opened this item.
        catalogState.selectedFromResult = requestedButton !== null;
        catalogMapActionStatus.textContent = "";
        itemButton?.classList.add("is-selected");
        itemButton?.setAttribute("aria-pressed", "true");
        const visualization = getCatalogVisualization(item);
        if (visualization?.kind !== "raster" || visualization.metadata.temporal) {
            rasterVisualization.deactivateAnalysis(null);
        } else {
            rasterVisualization.activateAnalysis(item);
        }
        updateCatalogMapAction(item);
        inspectDataset(item, opener, destination, related, true, onVisibility);
    }

    /** Open Map layers at a retained Catalog view without changing its visibility.
     * @param {string} key Current map layer key.
     * @returns {void}
     */
    function revealCatalogLayer(key) {
        onRenderingWorkspaceRequested();
        mapLayerStackView.revealLayer(key);
    }

    /**
     * Append one Item Search page with the current map actions for its new rows.
     *
     * @param {Object} itemCollection STAC ItemCollection response.
     * @param {boolean} isInitialPage Whether this starts a new result stream.
     * @return {void}
     */
    function appendCatalogPage(itemCollection, isInitialPage) {
        if (isInitialPage) {
            const isFiltered = catalogState.searchText.trim() !== "";
            const itemCountLabel = formatCatalogItemCount(
                itemCollection,
                isFiltered
            );
            const resultCountLabel = formatCatalogResultCount(itemCollection);
            applyCatalogSystemState(
                catalogSystemStateElements,
                "Catalog connected",
                "is-connected",
                itemCountLabel
            );
            catalogMessageElement.textContent = `${resultCountLabel} available.`;
            catalogSummaryElement.textContent = resultCountLabel;
        }

        for (const item of itemCollection.features) {
            catalogMapActions.applyAssessment(item);
            const presentation = buildCatalogResultPresentation(
                item,
                MOUNTED_DATASET_TYPES.get(item.collection)
            );
            const view = createCatalogResultView({
                item, presentation,
                id: `catalog-result-${catalogState.searchSequence}-${catalogState.resultViews.size}`,
                onDetails: selectCatalogItem,
                onAdd: item => catalogMapActions.add(item),
                onRemove: (item, key) => catalogMapActions.remove(item, key),
                onUnlock: (block, requestedItem) => unlockCatalogAccess(block, requestedItem, true),
                onStyle: (item, key) => catalogMapActions.style(item, key),
                onZoom: (item, key) => catalogMapActions.zoom(item, key),
                onReveal: revealCatalogLayer,
            });
            const itemButton = view.detailsButton;
            catalogState.resultViews.set(getCatalogItemKey(item), view);
            if (
                catalogState.selectedItem !== null &&
                getCatalogItemKey(catalogState.selectedItem) ===
                    getCatalogItemKey(item)
            ) {
                catalogState.selectedButton = itemButton;
                itemButton.classList.add("is-selected");
                itemButton.setAttribute("aria-pressed", "true");
            }
            view.update(catalogMapActions.state(item), visitorAvailability.mapContents);
            catalogResultsElement.append(view.element);
        }
        updateCatalogMapAction(catalogState.selectedItem);

        const loaded = catalogState.resultViews.size;
        catalogLoaded.textContent = resultStream.hasNextPage ? `${loaded.toLocaleString()} loaded` : "";
        if (catalogResultsElement.childElementCount === 0) {
            const emptyCatalogMessage = document.createElement("p");
            emptyCatalogMessage.className = "catalog-empty";
            emptyCatalogMessage.textContent = catalogState.searchText.trim()
                ? `No results for “${catalogState.searchText.trim()}”.`
                : "The Catalog is empty.";
            catalogMessageElement.textContent = "";
            catalogResultsElement.append(emptyCatalogMessage);
        }
    }

    /** Prefetch one provider page. Keep manual paging available for keyboard navigation.
     * @return {Promise<void>} Completion after buffering a page or showing retry.
     */
    async function prefetchNextCatalogPage() {
        const searchSequence = catalogState.searchSequence;
        try {
            const bufferedPage = await resultStream.prefetchNextPage();
            if (searchSequence === catalogState.searchSequence && bufferedPage && !resultStream.isLoading) {
                pageObserver.observe(loadSentinelElement);
            }
        } catch {
            if (searchSequence !== catalogState.searchSequence || resultStream.isLoading) return;
            loadPageButton.hidden = true;
            streamStatusElement.textContent = "Couldn’t load more results.";
            retryPageButton.hidden = false;
        }
    }

    /** Offer the next page only while the provider supplies a next link. @return {void} */
    function observeNextCatalogPage() {
        pageObserver.unobserve(loadSentinelElement);
        retryPageButton.hidden = true;
        loadPageButton.hidden = !resultStream.hasNextPage;
        streamStatusElement.textContent = "";
        if (resultStream.hasNextPage) void prefetchNextCatalogPage();
    }

    /** Mark the Catalog as updating and stop accepting old search and page replies.
     * Keep displayed rows until the replacement request starts.
     * @return {number} Search revision allowed to update the displayed results.
     */
    function beginCatalogSearch() {
        catalogSearchInput.removeAttribute("aria-invalid");
        catalogSearchError.textContent = "";
        pageObserver.unobserve(loadSentinelElement);
        pageObserver.takeRecords();
        catalogState.focusResults = false;
        retryPageButton.hidden = retrySearchButton.hidden = loadPageButton.hidden = true;
        catalogLoaded.textContent = "";
        catalogSummaryElement.textContent = catalogState.resultViews.size
            ? "Updating previous results…" : "Loading results…";
        streamStatusElement.textContent = "";
        catalogResultsElement.setAttribute("aria-busy", "true");
        return ++catalogState.searchSequence;
    }

    /** Request the current Catalog results and replace the previously displayed rows.
     * @param {boolean} [reloadCollections=false] Also refresh the available collections.
     * @param {number} [searchSequence] Revision captured when the search began. Omit to start a new search.
     * @param {number} [restoreResultCount=0] Number of previously visible results to restore after an access change.
     * @return {Promise<void>} Completion after current results or a search error are shown, or the search is superseded.
     */
    async function loadCatalog(reloadCollections = false, searchSequence = beginCatalogSearch(), restoreResultCount = 0) {
        if (searchSequence !== catalogState.searchSequence) return;
        if (!restoreResultCount) catalogMapActions.clearTransientState();
        catalogState.searchText = catalogSearchInput.value;
        // A new query replaces rows, while the inspected record remains bound to its Item.
        catalogState.selectedButton = null;
        catalogState.resultViews.clear();
        catalogResultsElement.replaceChildren();
        applyCatalogSystemState(
            catalogSystemStateElements,
            "Catalog: searching"
        );
        catalogMessageElement.textContent = "";
        catalogSummaryElement.textContent = "Loading results…";
        streamStatusElement.textContent = "";

        try {
            const collectionsRequest =
                reloadCollections || catalogState.collectionsDocument === null
                    ? loadCatalogCollections(catalogUrl)
                    : Promise.resolve(catalogState.collectionsDocument);
            const [collectionsDocument, itemCollection] = await Promise.all([
                collectionsRequest,
                resultStream.restart(catalogState.searchText)
            ]);
            if (
                searchSequence !== catalogState.searchSequence ||
                itemCollection === null
            ) {
                return;
            }
            catalogState.collectionsDocument = collectionsDocument;
            appendCatalogPage(itemCollection, true);
            while (catalogState.resultViews.size < restoreResultCount && resultStream.hasNextPage) {
                const page = await resultStream.loadNextPage();
                if (searchSequence !== catalogState.searchSequence) return;
                if (!page?.features.length) break;
                appendCatalogPage(page, false);
            }
            observeNextCatalogPage();
            if (catalogState.focusResults && document.activeElement === catalogSearchInput) {
                catalogResultsElement.querySelector(".catalog-result-details")?.focus();
            }
        } catch (catalogError) {
            if (searchSequence !== catalogState.searchSequence) {
                return;
            }
            if (catalogError instanceof CatalogSearchSyntaxError) {
                catalogSearchInput.setAttribute("aria-invalid", "true");
                catalogSearchError.textContent = catalogError.message;
                applyCatalogSystemState(
                    catalogSystemStateElements,
                    "Catalog: search needs correction"
                );
                catalogMessageElement.textContent = "";
                catalogSummaryElement.textContent = "";
                streamStatusElement.textContent = "";
                return;
            }
            applyCatalogSystemState(
                catalogSystemStateElements,
                "Catalog: unavailable",
                "is-warning"
            );
            catalogMessageElement.textContent = "";
            catalogSummaryElement.textContent = "";
            streamStatusElement.textContent = "Couldn’t search the Catalog.";
            retrySearchButton.hidden = false;
        } finally {
            if (searchSequence === catalogState.searchSequence) {
                catalogResultsElement.setAttribute("aria-busy", "false");
            }
        }
    }

    /** Append the provider's next page while retaining existing results.
     * @param {HTMLButtonElement|null} [trigger=null] Explicit page request, or automatic scrolling.
     * @return {Promise<void>} Completion after appending results or showing a retry.
     */
    async function loadNextCatalogPage(trigger = null) {
        if (resultStream.isLoading || !resultStream.hasNextPage) {
            return;
        }

        const searchSequence = catalogState.searchSequence;
        const previousEnd = catalogResultsElement.lastElementChild;
        pageObserver.unobserve(loadSentinelElement);
        streamStatusElement.textContent = "Loading more results…";
        catalogResultsElement.setAttribute("aria-busy", "true");
        try {
            const itemCollection = await resultStream.loadNextPage();
            if (
                searchSequence !== catalogState.searchSequence ||
                itemCollection === null
            ) {
                return;
            }
            appendCatalogPage(itemCollection, false);
            if (trigger && document.activeElement === trigger) {
                previousEnd?.nextElementSibling?.querySelector(".catalog-result-details")?.focus();
            }
            observeNextCatalogPage();
        } catch {
            if (searchSequence !== catalogState.searchSequence) {
                return;
            }
            streamStatusElement.textContent = "Couldn’t load more results.";
            retryPageButton.hidden = false;
            if (document.activeElement === loadPageButton) retryPageButton.focus();
            loadPageButton.hidden = true;
        } finally {
            if (searchSequence === catalogState.searchSequence) {
                catalogResultsElement.setAttribute("aria-busy", "false");
            }
        }
    }

    const pageObserver = new IntersectionObserver(
        (entries) => {
            if (entries.some((entry) => entry.isIntersecting)) {
                void loadNextCatalogPage(document.activeElement === loadPageButton ? loadPageButton : null);
            }
        },
        {
            root: catalogResultsScrollElement,
            rootMargin: CATALOG_LOAD_ROOT_MARGIN,
        }
    );

    /** Synchronize raster inputs with the latest permissions without changing map visibility.
     * @return {void}
     */
    function updateRasterChoices() {
        const layers = analysisLayers(mapLayerController.snapshots());
        const calculations = layers.filter(layer => layer.capabilities?.calculations);
        heatMap.setLayers(calculations.filter(layer => layer.source));
        timeline.setLayers(layers);
        if (mapInspection.activeTool === "raster-series") mapInspection.syncVisibility();
        rasterSeries.updateAvailableRasters(calculations, temporalDatasets(layers.filter(layer => layer.visible)));
        models.refreshMapLayers();
    }

    /** Update retained raster choices immediately and again after the Catalog replies.
     * @return {Promise<void>} Completion after the current session's permissions are reflected.
     */
    async function refreshRasterAccess() {
        const items = mapLayerController.snapshots().flatMap(layer =>
            layer.analysisItems ?? (layer.source?.collectionId ? [layer.informationItem ?? layer.item] : []));
        const refresh = analysisAccess.refresh(items, (item, signal) => catalogItemClient.get(item, signal));
        updateRasterChoices();
        await refresh;
        updateRasterChoices();
    }

    /** Use the existing browser key exchange from results, details and Data tools.
     * @param {string} block Complete access key.
     * @param {Object|null} [item] Item for dataset-specific feedback.
     * @param {boolean} [fromRow] Restore focus and feedback to the refreshed result.
     * @returns {Promise<string|null>} Guidance when browser access could not be confirmed.
     * @throws {Error} If the key exchange fails.
     */
    async function unlockCatalogAccess(block, item = null, fromRow = false) {
        const {access, warning} = await redeemCatalogKey(block);
        void keySettings.refresh();
        void askPanel.refreshAccess();
        if (!access && fromRow) return warning + " Search for this dataset again to check access.";
        if (!warning) await refreshCatalogAccess(item, fromRow);
        return warning;
    }

    /** Refresh permissions without leaving the active visit or replacing any retained layers.
     * @param {Object|null} [item] Dataset that initiated the change.
     * @param {boolean} [fromRow] Show the outcome in Catalog results.
     * @returns {Promise<void>} Completion of independent checks.
     */
    async function refreshCatalogAccess(item = null, fromRow = false) {
        await Promise.all([refreshRasterAccess(), catalogPaneControls.refreshAccess(item),
            refreshCatalogResults(fromRow ? item : null)]);
    }

    /** Refresh visible search pages using the server's updated permissions.
     * @param {Object|null} item Result where the visitor entered a key, for feedback and focus.
     * @returns {Promise<void>} Completion after the current search reflects the access change.
     */
    async function refreshCatalogResults(item) {
        if (!catalogAvailable()) return;
        const key = item && getCatalogItemKey(item);
        const scrollTop = catalogResultsScrollElement.scrollTop;
        const focused = document.activeElement;
        const activeRow = [...catalogState.resultViews.values()].find(view => view.element.contains(focused));
        const activeKey = activeRow && getCatalogItemKey(activeRow.item);
        const editing = activeRow && activeKey !== key && focused.matches(".catalog-key-panel textarea") && !focused.readOnly;
        const count = catalogState.resultViews.size;
        const sequence = beginCatalogSearch();
        await loadCatalog(false, sequence, count);
        if (sequence !== catalogState.searchSequence) return;
        catalogResultsScrollElement.scrollTop = scrollTop;
        const restoreFocus = document.activeElement === document.body;
        if (key) catalogState.resultViews.get(key)?.showKeyResult(activeKey === key && restoreFocus, item);
        if (editing) catalogState.resultViews.get(activeKey)?.resumeKeyEntry(focused, restoreFocus);
        else if (restoreFocus && activeRow && activeKey !== key) {
            catalogState.resultViews.get(activeKey)?.detailsButton.focus({preventScroll: true});
        }
    }

    /** Update Catalog results, retained analysis choices and AskEO after a browser key change.
     * @param {boolean} clearConversation Whether the visitor removed the last AskEO key or forgot all keys.
     * @returns {ReturnType<typeof askPanel.refreshAccess>} Latest access check for the AskEO dialog.
     */
    function refreshAfterKeyChange(clearConversation) {
        if (clearConversation) askPanel.clearConversation();
        void refreshCatalogAccess();
        return askPanel.refreshAccess();
    }
    const keySettings = initializeBrowserKeySettings(document, ({lostAsk}) => {
        void refreshAfterKeyChange(lostAsk);
    }, refreshRasterAccess);
    mapInspection.subscribeActiveTool(tool => keySettings.setActive(tool === "settings"));
    const openKeyDialog = initializeCatalogKeyForm(document, ({forgotten}) => {
        void keySettings.refresh();
        return refreshAfterKeyChange(forgotten);
    });
    // The directory owns these commands' enabled and hidden states. Search only filters the view.
    const askToolCommands = new Map([
        ["heat-map", "#open-heat-map"],
        ["lasso", "#task-lasso-features"],
        ["raster-statistics", "#open-raster-series"],
        ["vector-statistics", "#open-vector-statistics"],
    ]);
    /** Check the live directory command independently of filtering the Tools list.
     * @param {string} id Verified browser tool identifier.
     * @returns {boolean} Whether the command is available to this visitor now.
     */
    function canChooseMapTool(id) {
        const command = document.querySelector(askToolCommands.get(id));
        return visitorAvailability.workspacePanels && !heatMap.active && !mapLayerEditing
            && !command.hidden && !command.disabled;
    }
    askPanel = initializeAskPanel(document, {
        unlock: openKeyDialog,
        workspace: () => {
            const bounds = leafletMap.getBounds();
            const extent = [bounds.getWest(), bounds.getSouth(), bounds.getEast(), bounds.getNorth()].map(value => value.toFixed(2));
            return {
                layers: mapLayerController.snapshots().filter(layer => layer.visible).slice(0, 30).map(layer => layer.label.slice(0, 200)),
                area: askSelectionLabel ?? "Visible map area (west, south, east, north) " + extent.join(", "),
                catalog: catalogAvailable(), histogram: visitorAvailability.histogramBox,
                inspect_point: visitorAvailability.rasterValues || visitorAvailability.featurePicking,
                heat_map: canChooseMapTool("heat-map"), lasso: canChooseMapTool("lasso"),
                raster_statistics: canChooseMapTool("raster-statistics"),
                vector_statistics: canChooseMapTool("vector-statistics"),
                run_models: visitorAvailability.runModels, model_ids: visitorAvailability.allowedModelIds,
            };
        },
        datasetAction: sourceActions.action,
        layerKind: ref => getCatalogVisualization(ref)?.kind,
        addLayer: async (ref, opacity, signal) => {
            const item = await catalogItemClient.get({collection: ref.collection, id: ref.id}, signal);
            signal.throwIfAborted();
            let undo = null;
            await addSourceDataset(item, {
                signal, opacity: canEditStyle() ? opacity : undefined,
                onAdded: entry => {
                    undo = () => {
                        if (mapLayerController.getRecord(entry.key)?.entry !== entry) return false;
                        mapLayerController.removeKey(entry.key, {focusNextLayer:false});
                        return true;
                    };
                },
            });
            return undo;
        },
        openReference: async (ref, button, action, context) => {
            if (ref.kind === "dataset" && catalogAvailable()) {
                if (action === "reveal") return sourceActions.reveal(ref);
                const restoreReading = askPanel.captureReference(button);
                const identity = {collection: ref.collection, id: ref.id};
                return catalogPaneControls.openAfterLookup(context, signal => catalogItemClient.get(identity, signal), item => {
                    if (!catalogAvailable()) throw new Error("Catalog is unavailable on this map.");
                    selectCatalogItem(item, null,
                        () => button.isConnected && askWindow.restore() ? restoreReading() : null, "AskEO", false,
                        visible => visible ? button.setAttribute("aria-current", "true") : button.removeAttribute("aria-current"));
                });
            }
            if (ref.kind === "model" && visitorAvailability.runModels) {
                await models.openRecipeVersion(ref.id, ref.version);
                return;
            }
            if (ref.kind === "browser" && mapLayerEditing) {
                const editingTarget = drawingEditing ? "the drawing" : "the layer";
                throw new Error(`Finish editing ${editingTarget} before opening ${ref.title}.`);
            }
            if (ref.kind === "browser" && askToolCommands.has(ref.id)) {
                if (!canChooseMapTool(ref.id)) throw new Error(`${ref.title} is unavailable on this map.`);
                if (ref.id === "lasso") {
                    if (!retainedVectorInspectionTargets().length) throw new Error("Add a vector layer or drawing to use Lasso features.");
                    if (!mapInteractionTools.requestMode("lasso")) throw new Error("Lasso features is unavailable on this map.");
                    askWindow.minimizeForMap(button);
                    document.querySelector("#lasso-layer").focus();
                    return;
                }
                if (ref.id === "vector-statistics") {
                    if (!getModelVectorSources().some(source => source.numericFields.length)) {
                        throw new Error("Add a vector layer with a numeric field to use Vector layer statistics.");
                    }
                } else {
                    const layers = analysisLayers(mapLayerController.snapshots()).filter(layer => layer.visible);
                    const raster = layers.some(layer => layer.capabilities?.calculations && layer.source && !layer.analysisRestriction);
                    const temporal = ref.id === "raster-statistics" && temporalDatasets(layers).some(item => !item.analysisRestriction);
                    if (!raster && !temporal) throw new Error(`Show a raster you can analyze to use ${ref.title}.`);
                }
                // Opening these panels can start a calculation. Focus the real command without activating it.
                mapInspection.showToolActions(askToolCommands.get(ref.id));
                askWindow.minimizeForMap(button);
                return;
            }
            const mode = ref.kind === "browser" && {point:"pixel","histogram-placement":"box"}[ref.id];
            if (mode && mapInteractionTools.requestMode(mode)) {
                const active = mapInspection.activeTool;
                if (mode === "pixel" ? active === "point" : histogramHeaders.has(active)) {
                    askWindow.minimizeForMap(button);
                    mapInteractionTools.focusInspection(mode, active === "histogram" && !histogramAreaPicker.usesPolygons);
                    return;
                }
            }
            throw new Error("This recommendation is unavailable on this map.");
        },
    });
    document.querySelector("#open-ask-eolab").hidden = !visitorAvailability.workspacePanels;
    askWindow = initializeAskWindow(document, {
        onLaunch: () => mapInspection.hidePanel(),
        onBack: () => mapInspection.showToolActions("#open-ask-eolab"),
        onActiveChange: askPanel.setActive,
        returnFocus: () => {
            const launchers = ["#open-ask-eolab", "#map-tool-chooser", "#open-map-tools"];
            launchers.map(selector => document.querySelector(selector)).find(button => button.getClientRects().length)?.focus();
        },
    });
    const stopWatchingTools = mapInspection.subscribeActiveTool(tool => {
        if (tool) askWindow.minimize();
    }, {includeHidden:true});
    leafletMap.on("moveend resize", askPanel.refreshSharing);
    leafletMap.once("unload", () => {
        stopWatchingTools();
        leafletMap.off("moveend resize", askPanel.refreshSharing);
        askWindow.destroy();
        askPanel.destroy();
    });

    /** Reload results, layer access and available dates after a Catalog scan.
     * @return {Promise<void>} Completion after results and retained views refresh.
     */
    async function refreshCatalogDatasets() {
        clearCatalogSelection();
        await Promise.all([loadCatalog(true), refreshRasterAccess()]);
        await Promise.all([rasterVisualization.refreshTemporalLayers(), models.loadTemporalDates(undefined, true),
            rasterSeries.loadTemporalItem()]);
    }
    const scheduleCatalogSearch = createDebouncedAction(
        loadCatalog.bind(null, false),
        CATALOG_SEARCH_DEBOUNCE_MILLISECONDS,
        window
    );
    catalogSearchInput.addEventListener("input", () => {
        scheduleCatalogSearch(beginCatalogSearch());
    });
    retryPageButton.addEventListener("click", () => loadNextCatalogPage(retryPageButton));
    loadPageButton.addEventListener("click", () => loadNextCatalogPage(loadPageButton));
    retrySearchButton.addEventListener("click", () => {
        catalogSearchInput.focus({preventScroll: true});
        void loadCatalog();
    });
    catalogSearchInput.addEventListener("keydown", event => {
        if (event.defaultPrevented || event.isComposing || event.repeat || event.key !== "Enter" ||
            event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
        event.preventDefault();
        if (catalogResultsElement.getAttribute("aria-busy") === "true") catalogState.focusResults = true;
        else catalogResultsElement.querySelector(".catalog-result-details")?.focus();
    });
    catalogResultsElement.addEventListener("keydown", event => {
        if (event.defaultPrevented || event.isComposing || event.altKey || event.ctrlKey || event.metaKey ||
            event.shiftKey || !event.target.matches(".catalog-result-details")) return;
        const row = event.target.closest(".catalog-result");
        const next = {ArrowUp: row.previousElementSibling, ArrowDown: row.nextElementSibling,
            Home: catalogResultsElement.firstElementChild, End: catalogResultsElement.lastElementChild}[event.key];
        if (next === undefined) return;
        event.preventDefault();
        event.stopPropagation();
        if (next) next.querySelector(".catalog-result-details").focus();
        else if (event.key === "ArrowUp") catalogSearchInput.focus();
        else if (!retryPageButton.hidden) retryPageButton.focus();
        else if (!loadPageButton.hidden) loadPageButton.focus();
    });
    /**
     * Fit the map to one retained layer through its authoritative Catalog Item.
     *
     * @param {Object|null} item Authoritative retained Catalog Item.
     * @return {boolean} Whether the retained Item could be fitted.
     */
    function zoomRetainedMapLayer(item) {
        return catalogMapActions.zoom(item);
    }

    /**
     * Focus the map on a geometry-neutral selected-feature target.
     *
     * Fit the returned geographic feature bounds with proportional and pixel
     * padding, limiting close zoom for points and tiny features. Missing bounds
     * leave the map unchanged; the inspection click is not the feature location.
     *
     * @param {Object} focus Validated center and optional WGS 84 bounds.
     * @return {boolean} Whether the map accepted the focus target.
     */
    function zoomInspectedVectorFeature(focus) {
        try {
            validateVectorFeatureFocus(focus);
        } catch {
            return false;
        }
        const bounds = focus.bounds;
        if (bounds === null) return false;
        const [west, south, east, north] = bounds;
        leafletMap.fitBounds(
            L.latLngBounds([[south, west], [north, east]]).pad(0.15),
            { padding: [24, 24], maxZoom: 14 }
        );
        return true;
    }

    /** Show the original run or saved raster's settings and the datasets authorized for it.
     * @param {HTMLElement} section This inspector's provenance section.
     * @param {string|undefined} jobId Producing run identity for a live result.
     * @param {Object|null} metadata Saved copy's self-contained record, if any.
     * @param {AbortSignal} signal Stop updating when these details close.
     * @return {Promise<void>} Completion after the settings or an access error is displayed.
     */
    async function showLayerProvenance(section, jobId, metadata, signal) {
        section.className = "provenance";
        const heading = document.createElement("h3");
        heading.textContent = "Provenance";
        const status = document.createElement("p");
        status.setAttribute("role", "status");
        status.textContent = "Loading source datasets…";
        section.append(heading, status);
        try {
            const record = metadata ?? await processingApi.readModelInvocation(jobId, signal);
            if (signal.aborted) return;
            const [datasets, maskNames] = await Promise.all([
                loadSourceDatasets(record.datasets, getCatalogItem, signal),
                metadata ? undefined : models.loadMaskNames(record.inputs, signal),
            ]);
            if (signal.aborted) return;
            const title = document.createElement("h4");
            title.textContent = metadata ? "Calculation settings · Saved" : "Calculation settings · Submitted";
            const settings = metadata ? createCatalogMetadataList(document, describePinnedSettings(metadata))
                : modelsView.createCalculationSettings(record, {sourceDatasets: datasets, runs: processingJobs.jobs, multiline: true,
                    rasterNames: models.mapRasterNames(), maskNames});
            if (!metadata) {
                const tool = document.createElement("dt");
                tool.textContent = "Tool";
                const name = document.createElement("dd");
                name.textContent = [record.model.definition.title, record.model.version].filter(Boolean).join(" · ");
                settings.prepend(tool, name);
            }
            settings.className = "provenance-settings";
            layerSources = createSourceDatasets(document, datasets, {
                ...sourceActions,
                open: (item, button) => {
                    if (!signal.aborted && catalogAvailable()) selectCatalogItem(item, null, () => button, "Layer details", true);
                },
            }, metadata ? undefined : calculationSourceRoles(record));
            signal.addEventListener("abort", () => { layerSources = null; }, {once: true});
            section.replaceChildren(heading, title, settings, layerSources.element);
        } catch (error) {
            if (!signal.aborted) status.textContent = `Could not load provenance. ${error.message}`;
        }
    }

    /** Load the original file through its owner, cancel retired reads and discard late responses.
     * @param {HTMLElement} section Private file details for this copy.
     * @param {string} uploadId Opaque upload identity.
     * @param {boolean} raster Request the raster summary instead of a vector schema.
     * @param {AbortSignal} signal Aborted when the inspector or its layer is retired.
     * @return {Promise<void>} Completion after file details or an availability notice.
     */
    async function showUploadDetails(section, uploadId, raster, signal) {
        const message = document.createElement("p");
        message.setAttribute("role", "status");
        message.textContent = "Loading file details…";
        section.append(message);
        try {
            const readUpload = raster ? getRasterUpload : getUpload;
            const upload = await readUpload(uploadId, undefined, signal);
            if (!signal.aborted) section.replaceChildren(createUploadDetails(document, upload));
        } catch (error) {
            if (!signal.aborted) message.textContent = `File details unavailable. ${error.message}`;
        }
    }

    /** Show a retained map copy, replacing any prior source visit when navigating layer names.
     * @param {import("./map-layers/layer-stack-view.js").MapLayerStackSnapshot} layer Invoking row.
     * @param {import("./map-layers/layer-stack-view.js").LayerDetailsFocus} focus Return target and keyboard navigation behavior.
     * @return {void}
     */
    function inspectRetainedMapLayer(layer, focus) {
        const {key} = layer;
        const record = mapLayerController.getRecord(key);
        if (!record) return;
        const item = layer.item ?? layer.informationItem;
        const raster = layer.datasetKind === "raster";
        const upload = layer.sourceOrigin === "upload" && (raster ? visitorAvailability.rasterUploads : visitorAvailability.polygonUploads)
            ? (raster ? layer.source : record.adapter.describeSource(record).source).uploadId : null;
        const metadata = layer.source?.kind === "pinnedRaster" ? pins.layers.get(key)?.metadata : null;
        // Timeline previews have a job for provenance, but only results in run history have a run group.
        const historyRunId = layer.group?.id;
        const provenanceJobId = layer.source?.kind === "runArtifact" ? layer.source.jobId : historyRunId;
        const extra = metadata || provenanceJobId || upload ? document.createElement("section") : null;
        const actions = [];
        /** Bind commands to the retained record, even when another copy becomes current.
         * @param {string} label Command label.
         * @param {()=>void} run Existing operation for this copy.
         * @param {string} [icon] Layer action glyph.
         * @param {boolean} [sourceAction=false] Put the command beside its source.
         * @return {void}
         */
        function addAction(label, run, icon, sourceAction = false) {
            actions.push({label, icon: icon && createLayerActionIcon(document, icon), source: sourceAction,
                remove: icon === "menu-remove", run: () => {
                    if (mapLayerController.getRecord(key) === record) run();
                }});
        }
        addAction("Zoom to layer", () => mapLayerController.zoomToLayer(key), "zoom");
        if (layer.styleEditingEnabled) addAction("Edit style", () => layerStyleEditor.open(key), "style");
        if (layer.canFilter) addAction("Filter features", () => openLayerFilter(key), "filter");
        if (layer.isCustom && layer.canCalculateFields && !isSharedViewer) {
            addAction("Field calculator", () => vectorFieldCalculator.open(key), "field-calculator");
        }
        if (layer.styleEditingEnabled && layer.canEditFieldDisplay) {
            addAction("Edit units and field names", () => vectorFeatureInspector.openFieldEditor(key), "edit-field-display");
        }
        if (!isSharedViewer) addAction("Remove from map", () => {
            const remove = () => mapLayerController.removeWithUndo(key);
            if (layer.requestRemoval) layer.requestRemoval(remove);
            else remove();
        }, "menu-remove");
        if (item) addAction("Dataset details", () => {
            const button = document.activeElement;
            inspectDataset(item, () => button, layer.label, true, false);
        }, "catalog", true);
        if (upload) addAction("Manage upload", () => dataSources.open("uploads", upload), "file", true);
        if (historyRunId) addAction("View run", () => openProducingRun(historyRunId), "calculate", true);
        const overview = createLayerOverview(document, layer, actions,
            item ? sourceActions.describe(item).filename : null,
            item?.properties["eolab:metadata"]?.description ?? item?.properties.description, extra);
        /** Describe the current copy because publication can change its origin without renaming it.
         * @param {import("./map-layers/layer-stack-view.js").MapLayerStackSnapshot} current Latest layer snapshot.
         * @return {string} Layer type and source for the inspector heading.
         */
        function layerDetailsContext(current) {
            const type = current.typeLabel ?? (current.datasetKind === "raster" ? "Raster"
                : current.datasetKind === "vector" ? "Vector" : null);
            return ["Layer details", type, describeLayerSource(current)?.label].filter(Boolean).join(" · ");
        }
        const signal = catalogPaneControls.showInspector({
            layerKey: key, title: layer.label, content: overview.element, context: layerDetailsContext(layer),
            update: (current, position) => {
                overview.update(current, position);
                return layerDetailsContext(current);
            },
            onVisibility: visible => {
                mapLayerStackView.setInspectedLayer(visible ? key : null);
                onLayerInspectionChange(visible);
            },
            matches: current => mapLayerController.getRecord(key) === record && current.source?.jobId === layer.source?.jobId,
            destination: "Map layers",
            opener: focus.opener,
            keepFocus: focus.keepFocus,
        });
        catalogPaneControls.refreshLayer(mapLayerController.snapshots());
        if (upload) void showUploadDetails(extra, upload, raster, signal);
        if (metadata || provenanceJobId) void showLayerProvenance(extra, provenanceJobId, metadata, signal);
    }

    catalogCopy.addEventListener("change", () => updateCatalogMapAction(catalogState.selectedItem));
    catalogLayerZoom.addEventListener("click", () => {
        catalogMapActions.zoom(catalogState.selectedItem, catalogCopy.dataset.layerKey);
    });
    catalogLayerStyle.addEventListener("click", () => {
        catalogMapActions.style(catalogState.selectedItem, catalogCopy.dataset.layerKey);
    });
    catalogLayerToggle.addEventListener("click", () => {
        if (catalogLayerToggle.dataset.action === "remove") {
            catalogMapActions.remove(catalogState.selectedItem, catalogCopy.dataset.layerKey);
        } else void catalogMapActions.add(catalogState.selectedItem);
    });
    if (!isSharedViewer || visitorAvailability.catalog) await loadCatalog(true);
    return refreshCatalogDatasets;
}

/**
 * Displays the current mounted-directory scan state.
 *
 * @param {Object} scanStatus Scan progress returned by the backend.
 * @return {void}
 */
function renderScanStatus(scanStatus) {
    const startScanButton = document.querySelector("#start-scan");
    const catalogStateDisclosureElement = document.querySelector(
        "#system-state"
    );
    const scanStatusDisclosureElement = document.querySelector(
        "#scan-status-disclosure"
    );
    const scanStatusSummaryElement = document.querySelector(
        "#scan-status-summary"
    );
    const scanStatusElement = document.querySelector("#scan-status");
    const scanProgressElement = document.querySelector("#scan-progress");
    const scanCountsElement = document.querySelector("#scan-counts");
    const scanReconciliationElement = document.querySelector(
        "#scan-reconciliation"
    );
    const scanTimingElement = document.querySelector("#scan-timing");
    const scanTimingValuesElement = document.querySelector(
        "#scan-timing-values"
    );
    const scanErrorsDisclosureElement = document.querySelector(
        "#scan-errors-disclosure"
    );
    const scanErrorsSummaryElement = document.querySelector(
        "#scan-errors-summary"
    );
    const scanErrorsElement = document.querySelector("#scan-errors");
    const isRunning = ["discovering", "scanning"].includes(scanStatus.state);
    const wasRunning = scanStatusDisclosureElement.dataset.running === "true";

    startScanButton.disabled = isRunning;
    startScanButton.textContent = isRunning ? "Scanning…" : "Scan folders";
    scanStatusSummaryElement.textContent = formatScanStatusSummary(scanStatus);
    // Set defaults only when a scan starts or stops so polling does not
    // override a user's disclosure choices during the same run.
    synchronizeScanDisclosureState(
        {
            catalogState: catalogStateDisclosureElement,
            scanStatus: scanStatusDisclosureElement
        },
        isRunning,
        wasRunning
    );
    scanStatusDisclosureElement.dataset.running = String(isRunning);
    scanProgressElement.hidden = scanStatus.state === "not_started";
    scanProgressElement.max = Math.max(
        scanStatus.sourceDatasetsDiscovered,
        1
    );
    scanProgressElement.value = scanStatus.sourceDatasetsProcessed;
    scanCountsElement.textContent =
        scanStatus.state === "not_started"
            ? ""
            : formatScanProgressCounts(scanStatus);
    scanReconciliationElement.hidden = scanStatus.state === "not_started";
    scanReconciliationElement.textContent = formatScanReconciliation(
        scanStatus.reconciliation
    );
    scanReconciliationElement.classList.toggle(
        "is-error",
        scanStatus.reconciliation.state === "failed"
    );

    scanTimingElement.hidden = scanStatus.state === "not_started";
    scanTimingValuesElement.replaceChildren();
    for (const timingRow of formatScanTiming(
        scanStatus.timing,
        scanStatus.workerCount,
        scanStatus.writerCount,
        scanStatus.batchSize
    )) {
        const timingLabel = document.createElement("dt");
        timingLabel.textContent = timingRow.label;
        const timingValue = document.createElement("dd");
        timingValue.textContent = timingRow.value;
        scanTimingValuesElement.append(timingLabel, timingValue);
    }

    const statusMessages = {
        not_started: "",
        discovering:
            "Finding datasets…",
        scanning: scanStatus.currentFile
            ? `Latest file: ${scanStatus.currentFile}`
            : "Scanning datasets…",
        completed: "Scan completed.",
        failed: "The scan stopped before it could complete."
    };
    scanStatusElement.textContent =
        statusMessages[scanStatus.state] ??
        `Scan status unavailable`;

    scanErrorsDisclosureElement.hidden =
        scanStatus.state === "not_started" || scanStatus.errors.length === 0;
    scanErrorsSummaryElement.textContent = scanStatus.errorsTruncated
        ? `Error details (${scanStatus.errors.length.toLocaleString()} shown)`
        : `Error details (${scanStatus.errors.length.toLocaleString()})`;
    scanErrorsElement.replaceChildren();
    for (const scanError of scanStatus.errors) {
        const errorItem = document.createElement("li");
        errorItem.textContent = scanError.path
            ? `${scanError.path}: ${scanError.error}`
            : scanError.error;
        scanErrorsElement.append(errorItem);
    }
    if (scanStatus.errorsTruncated) {
        const truncatedErrorsMessage = document.createElement("li");
        truncatedErrorsMessage.textContent =
            "Additional file failures are not shown.";
        scanErrorsElement.append(truncatedErrorsMessage);
    }
}

/**
 * Connects the mounted-directory scanner controls.
 *
 * @param {() => Promise<void>} refreshCatalog Reloads the active Catalog search.
 * @return {Promise<void>} Resolves after a snapshot or recoverable status error.
 */
async function initializeScanner(refreshCatalog) {
    const controls = new CatalogScanControls({
        documentContext: document, windowContext: window,
        renderStatus: renderScanStatus, refreshCatalog,
    });
    await controls.observe();
}

/**
 * Open the map and watch for server updates after loading its settings.
 * Offer a page reload if the settings request fails.
 * Following another private edit link reloads its credentials and saved draft
 * together, discarding unsaved changes as ordinary page navigation does.
 *
 * @return {Promise<void>} Resolves after initialization or after showing a settings error.
 */
async function startApplication() {
    if (isSharedViewer || editableMapSlug !== null) {
        document.querySelector("#reset-map-view").hidden = true;
        document.querySelector("#open-publish-map").hidden = true;
        if (isSharedViewer) document.querySelector(".map-layers-empty-state").textContent = "No layers to show.";
        if (editableMapSlug !== null) {
            document.querySelector("#published-map-editor").hidden = false;
            if (privateMapEdit !== null) {
                document.querySelector("#published-map-cancel").href = `/maps/${encodeURIComponent(editableMapSlug)}`;
                window.addEventListener("hashchange", () => window.location.reload());
            }
        }
    }
    /** @type {AppGlobalConfiguration} */
    let appGlobalConfiguration;
    try {
        appGlobalConfiguration = await loadAppGlobalConfiguration();
    } catch {
        document.querySelector("#map-startup-message").textContent =
            "Couldn’t load the map settings. Reload the map to try again.";
        const retry = document.querySelector("#retry-map-startup");
        retry.hidden = false;
        retry.addEventListener("click", () => window.location.reload(), {once: true});
        return;
    }
    applyAppGlobalConfiguration(appGlobalConfiguration);
    document.querySelector("#map-startup").hidden = true;
    document.querySelector("#app").hidden = false;
    const workspace = bindWorkspaceMemory(document, editableMapSlug !== null || (isSharedViewer && !namedMapSlug) ? null : {
        decision: new SavedMapViewLocalStorage(undefined, "eolab.remember-workspace.v1"),
        visitorMap: isSharedViewer ? SavedMapViewLocalStorage.visitorLayers(namedMapSlug) : null,
        clearVisitorMaps: SavedMapViewLocalStorage.clearVisitorLayers,
        map: new SavedMapViewLocalStorage(),
        panels: new SavedMapViewLocalStorage(undefined, "eolab.workspace-panels.v1"),
        fading: new SavedMapViewLocalStorage(undefined, "eolab.panel-fading.v1"),
        placeSearch: new SavedMapViewLocalStorage(undefined, "eolab.place-search-visibility.v1"),
    }, () => mapInspection.showSettings());
    bindPanelFadeSettings(document.querySelector("#app"), workspace?.fading ?? new SavedMapViewLocalStorage(null));
    const leafletMap = initializeMap(appGlobalConfiguration);
    const catalogPaneControls = initializeCatalogPaneControls(document,
        title => mapInspection.setDetailsTitle(title),
        () => layoutController.setControlPanelCollapsed(false));
    const layoutController = new EomapLayoutController({
        documentContext: document,
        schedule: window.setTimeout.bind(window),
        invalidateMapSize: () => leafletMap.invalidateSize(),
        onCatalogChange: open => {
            if (open) catalogPaneControls.suspend();
            else catalogPaneControls.closeCatalogResult();
        },
        onPanelVisibility: visible => {
            if (!visible) catalogPaneControls.suspend();
            const notice = document.querySelector("#visitor-map-changes");
            const parent = document.querySelector(visible ? ".panel-heading" : "#app");
            if (notice.parentElement !== parent) parent.append(notice);
        },
        allowAddData: !isSharedViewer,
        allowMapContents: !isSharedViewer,
        allowOperationalStatus: !isSharedViewer,
        workspaceStorage: workspace?.panels ?? null,
    });
    const mapInspection = new MapInspectionController({
        startCollapsed: true,
        onToolRequest: name => {
            catalogPaneControls.suspend();
            layoutController.showTools(name);
        },
        onLayoutChange: layout => layoutController.setInspectionLayout(layout),
    });
    // The directory commands remain authoritative for availability on shared maps.
    for (const shortcut of document.querySelectorAll("[data-command]")) {
        const command = document.getElementById(shortcut.dataset.command);
        const sync = () => {
            shortcut.hidden = command.hidden || mapInspection.activeTool === "heat-map";
            shortcut.disabled = command.disabled;
            if (command.hasAttribute("aria-pressed")) shortcut.setAttribute("aria-pressed", command.getAttribute("aria-pressed"));
        };
        shortcut.addEventListener("click", () => command.click());
        const observer = new MutationObserver(sync);
        observer.observe(command, {attributeFilter: ["disabled", "hidden", "aria-pressed"]});
        const unsubscribe = mapInspection.subscribeActiveTool(sync);
        leafletMap.on("unload", () => { unsubscribe(); observer.disconnect(); });
    }
    if (appGlobalConfiguration.placeSearch) {
        addMapPlaceSearch(L, leafletMap, {
            panel: document.querySelector("#map-place-search"),
            toggleButton: document.querySelector("#map-find-place"),
            directoryButton: document.querySelector("#toggle-place-search"),
            apiKey: appGlobalConfiguration.placeSearch.apiKey,
            storage: workspace?.placeSearch ?? new SavedMapViewLocalStorage(null),
            toMapBounds: getSingleWorldMapBounds,
            onDirectorySelection: () => mapInspection.hidePanel(),
        });
    }
    layoutController.registerPanelActivitySource(document.querySelector("#map-inspection"),
        listener => mapInspection.subscribeClickResultActivity(listener));
    // Show any reload confirmation above the map panels already in the browser's top layer.
    watchApplicationVersion(appGlobalConfiguration.appVersion, browserSessionStorage());
    const refreshCatalog = await initializeCatalog(
        appGlobalConfiguration,
        leafletMap,
        workspace?.map ?? null,
        () => {},
        catalogPaneControls,
        mapInspection,
        () => {
            catalogPaneControls.suspend();
            layoutController.showWorkspace("map-layers");
        },
        () => layoutController.showWorkspace("catalog"),
        () => layoutController.notifyLayoutChange(),
        options => layoutController.setWorkspaceOptions(options),
        locked => layoutController.setDataPanelLocked(locked),
        visible => layoutController.setLayerInspection(visible)
    );
    if (!isSharedViewer) await initializeScanner(refreshCatalog);
}

startApplication();
// A failed renewal leaves existing grants usable until their recorded expiry.
void rememberCatalogAccess().catch(() => {});

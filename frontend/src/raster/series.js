/** Plot Processing formulas across original raster sources. */
import { rasterSourceReference, rasterSourceKey } from "../raster-source.js";
import { samplingBoxFormula } from "../sampling-box-statistics.js";
import { getRasterBandDisplayUnit } from "./value-format.js";
import { isCanonicalWgs84Position } from "./geometry.js";
import { getTemporalMonthBoundaries, temporalPeriodError } from "../temporal-period.js";
import { observationLabel } from "../observation-period.js";
import { csvParse, csvFormat } from "d3";

/** Formula definitions used by both the compact picker and the full formula editor. */
const SERIES_STATISTICS = Object.freeze({
    pixel: { label: "Pixel value", expression: "pixelValue(a)" },
    mean: samplingBoxFormula("mean"),
    stdev: samplingBoxFormula("stdev"),
    min: { label: "Minimum", expression: "min(a)" },
    max: { label: "Maximum", expression: "max(a)" },
    sum: { label: "Sum", expression: "sum(a)" },
    area: { label: "Area above zero", expression: "areaha(a > 0)" },
    count: { label: "Count above 10", expression: "count(a > 10)" },
    "area-threshold": { label: "Area above 10", expression: "areaha(a > 10)" },
    "area-class": { label: "Area in class 4", expression: "areaha(a == 4)" },
    percent: samplingBoxFormula({percentAbove: 10}),
    range: { label: "Range", expression: "max(a) - min(a)" },
    custom: { label: "", expression: "" },
});

/** Name a preset from the current expression. Other formulas display the expression itself.
 * @param {string} expression Formula being edited.
 * @return {string} Suggested editable name, or an empty string to show the expression.
 */
function defaultStatisticName(expression) {
    const text = expression.trim();
    const preset = Object.values(SERIES_STATISTICS).find(item => item.expression === text);
    if (preset) return preset.label;
    const match = /^(areaha|count)\(\s*a\s*(>|==)\s*(-?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)\s*\)$/i.exec(text);
    if (!match) return "";
    const [, operation, comparison, value] = match;
    const name = operation.toLowerCase() === "count" ? "Count" : "Area";
    return name + (comparison === ">" ? " above " : " in class ") + value;
}

/**
 * Encode one CSV field, keeping user-supplied text from becoming a spreadsheet formula.
 * @param {string|number|null} value Text, a measured number, or a missing value.
 * @return {string} Quoted CSV field.
 */
function csvField(value) {
    let text = value == null ? "" : String(value);
    if (typeof value === "string") text = spreadsheetText(text);
    return '"' + text.replaceAll('"', '""') + '"';
}

/** Keep a user-entered CSV label from executing as a spreadsheet formula.
 * @param {string} text User label. @return {string} Literal spreadsheet text.
 */
function spreadsheetText(text) { return /^(?:\s*[=+@-]|[\t\r\n])/.test(text) ? "'" + text : text; }

/** @typedef {{label:string, expression:string}} CapturedStatistic */
/** @typedef {{job?:{result?:{calculations?:CapturedStatistic[]}}, calculationInputs:{calculations:CapturedStatistic[]}}} StatisticResult */

/** Return the labels used by the saved time series or by an ordinary raster calculation.
 * @param {StatisticResult} result Captured inputs and the corresponding result.
 * @return {CapturedStatistic[]} Calculations in the order used for each observation.
 */
function capturedStatistics(result) {
    return result.job?.result?.calculations ?? result.calculationInputs.calculations;
}

/** Find the captured formula supplying a statistic's exact expression.
 * Display identities can differ when another statistic reuses a completed result.
 * The captured job remains unchanged and retains its original formula labels.
 * @param {StatisticResult|null|undefined} result Captured result, or none while waiting.
 * @param {{expression:string}} formula Current statistic to display or export.
 * @return {string|undefined} Original formula label, or undefined when not calculated.
 */
function getCapturedStatisticLabel(result, formula) {
    return result ? capturedStatistics(result).find(calculation => calculation.expression === formula.expression.trim())?.label : undefined;
}

/** Include the precision and statistic name even when a user gives the row a custom name.
 * @param {string} label User's display name.
 * @param {string} statistic Default name including any threshold.
 * @param {string} method Sampling method for this value.
 * @return {string} Label shared by the chart, table and download.
 */
function boxStatisticLabel(label, statistic, method) {
    const description = method + " " + statistic.toLowerCase();
    return label === statistic ? description[0].toUpperCase() + description.slice(1) : `${label} (${description})`;
}

/** Restore known preset units when Processing returns a scalar without a unit.
 * Keep percentages independent of the band and leave custom expressions unlabelled.
 * @param {{expression:string,preview?:string|Object}} formula Selected statistic and optional built-in preset.
 * @param {string|null|undefined} rowUnit Unit returned by Processing.
 * @param {string|null|undefined} sourceUnit Native raster band or temporal variable unit.
 * @return {string} Measurement unit, or an empty string when unspecified.
 */
function statisticUnit(formula, rowUnit, sourceUnit) {
    if (rowUnit) return rowUnit;
    const preset = samplingBoxFormula(formula.preview);
    if (preset) return preset.unit ?? sourceUnit ?? "";
    const expression = formula.expression.trim();
    const native = [SERIES_STATISTICS.pixel, SERIES_STATISTICS.min, SERIES_STATISTICS.max];
    return native.some(item => item.expression === expression) ? sourceUnit ?? "" : "";
}

/** Resolve the displayed scalar, its calculation method, and its owning job.
 * Exact box presets use the preset's percentage unit or the source band's stored unit.
 * Custom formulas keep the unit assigned by Processing to their result row.
 * @param {Object|undefined} result Captured measurements for one original source.
 * @param {Object} formula Current named statistic, including its preset identity.
 * @param {{valueUnit?:string,item?:Object|null}} source Map layer with a display unit or Catalog band metadata.
 * @return {{row:Object|undefined,label:string,method:string|null,error:string,job:Object|null}} Value for both the plot and export.
 */
function seriesValue(result, formula, source) {
    const label = formula.label || formula.expression || "Custom statistic";
    const capturedLabel = getCapturedStatisticLabel(result, formula);
    const row = result?.job?.result?.rows.find(candidate => candidate.label === capturedLabel);
    const definition = formula.preview && result?.calculationInputs.area?.kind === "samplingBox"
        ? samplingBoxFormula(formula.preview) : null;
    const sourceUnit = result?.job?.grid?.storedUnit ?? source.valueUnit ?? getRasterBandDisplayUnit(source.item);
    if (!definition) {
        const unit = row && statisticUnit(formula, row.unit, sourceUnit);
        return {row: row && {...row, unit}, label, method: null, job: result?.job ?? null, error: result?.error || result?.boxPreview?.error || ""};
    }
    const preview = result.boxPreview;
    const sample = preview?.rows.get(formula.expression);
    if (sample && (preview.method === "exact" || (preview.method === "estimated" && !row))) {
        const {method} = preview;
        return {label: boxStatisticLabel(label, definition.label, method), method, job: null,
            error: method === "estimated" ? result.error || "" : "",
            row: {value: sample.value == null ? null : String(sample.value), unit: sample.unit ?? definition.unit ?? sourceUnit,
                state: sample.value == null ? "no_valid_data" : "ok"}};
    }
    if (row) {
        const unit = definition.unit ?? sourceUnit;
        return {label: boxStatisticLabel(label, definition.label, "exact"), method: "exact",
            row: {...row, unit}, job: result.job, error: ""};
    }
    return {label, method: preview?.error ? "unavailable" : null, row: undefined, job: null, error: result.error || preview?.error || ""};
}

/** Point mode always reads one native pixel, including across temporal observations. */
const POINT_STATISTIC = Object.freeze([{id: 1, ...SERIES_STATISTICS.pixel}]);

/** Sample the visible raster stack at a point, in a box or over filtered polygons. */
export class RasterSeriesController {
    #mapSamplingBoxAvailable = true;
    #pointAvailable = true;

    /**
     * Connect the plot to Processing calculations and its own view.
     * @param {Object} options Collaborators.
     * @param {()=>boolean} [options.canEditStyle] Whether chart colors and symbol or axis appearance are editable.
     * @param {import("./series-view.js").RasterSeriesView} options.view Plot controls.
     * @param {import("../processing/raster-series-calculations.js").RasterSeriesCalculations} options.areaStatistics Area formulas and Processing client.
     * @param {()=>void} options.onClose Request that composition close this tool.
     * @param {(choice:"point"|"selection"|"vector",explicit:boolean)=>void} [options.onAreaChoice] Activate the matching map interaction while keeping the panel open.
     * @param {(point:{longitude:number,latitude:number},widthKm:number)=>Object|null} [options.placeSamplingBox] Commit a box at the last click, or return null outside supported bounds.
     * @param {(source:Object)=>Promise<Object>} options.getTemporalItem Read Catalog metadata for a selected dataset.
     */
    constructor({ view, onClose, areaStatistics, onAreaChoice = () => {}, placeSamplingBox, getTemporalItem, canEditStyle = () => true }) {
        this.view = view;
        this.canEditStyle = canEditStyle;
        this.getTemporalItem = getTemporalItem;
        this.areaStatistics = areaStatistics;
        this.onAreaChoice = onAreaChoice;
        this.placeSamplingBox = placeSamplingBox;
        this.areaStatistics.setProgressListener(() => this.render());
        this.areaFormulas = [{ id: 1, ...SERIES_STATISTICS.mean }];
        this.formulaSerial = 1;
        this.includeRangePixel = false;
        this.rangePixel = null;
        this.areaChoice = "point";
        /** @type {import("./series-view.js").SeriesPlot[]} Plots in creation order. */
        this.plots = [{ id: 1, displayNumber: 1, scale: "linear", bounds: null, xBounds: null }];
        this.plotSerial = 1;
        this.statisticDisplay = new Map([[1, { plotId: 1, visible: true, styleIndex: 0 }]]);
        this.selectedArea = null;
        this.selectedAreaLabel = "";
        this.vectorArea = null;
        this.vectorAreaLabel = "";
        this.sources = [];
        this.position = null;
        this.active = false;
        this.order = "map";
        this.direction = "forward";
        this.chartType = "bar";
        this.sourceMode = "layers";
        this.temporal = {datasets: [], datasetKey: "", item: null, variable: "", periodMode: "month",
            startTime: "", endTime: "", loading: false, error: ""};
        view.bind({
            onClose,
            onArea: choice => this.selectSampleArea(choice),
            onChooseStatistics: choices => this.chooseStatistics(choices),
            onAddFormula: preset => this.addFormula(preset),
            onEditFormula: (id, change) => this.editFormula(id, change),
            onRemoveFormula: id => this.removeFormula(id),
            onStatisticDisplay: (id, change) => this.changeStatisticDisplay(id, change),
            onAddPlot: () => this.addPlot(),
            onRemovePlot: id => this.removePlot(id),
            onPlotOptions: (id, change) => this.setPlotOptions(id, change),
            onRetry: () => this.retryFailedCalculations(),
            onCancel: () => this.areaStatistics.cancelRemainingRasters(true),
            onRecover: () => void this.areaStatistics.retryInterruptedCalculations(),
            onTimeRange: key => void this.chooseTimeRange(key),
            onTemporalVariable: variable => {
                this.temporal.variable = variable; this.updateAreaInputs();
            },
            onTemporalEdit: change => { Object.assign(this.temporal, change); this.updateAreaInputs(); },
            onOrder: (order, direction) => {
                this.order = order; this.direction = direction; this.render();
            },
            onChartType: type => {
                if (!this.canEditStyle()) return;
                this.chartType = type;
                this.render();
            },
            onDownload: () => view.downloadCsv(this.exportCsv()),
        });
        this.render();
    }

    /** Statistics for the current mode. Area edits survive a visit to Point.
     * @return {Object[]} Calculations to display and submit.
     */
    get formulas() {
        return this.areaChoice === "point" ? POINT_STATISTIC : this.areaFormulas;
    }

    /** Restore submitted work. On opening, reconcile it with the visible layers.
     * @return {Promise<void>} Saved jobs and their results have been retrieved.
     */
    async start() {
        const area = this.areaStatistics;
        const started = area.start();
        if (area.hasCapturedInputs) {
            const kind = area.area.kind;
            this.areaChoice = ["catalogSelection", "polygonArea"].includes(kind) ? "vector"
                : ["samplingBox", "selectedArea"].includes(kind) ? "selection" : "point";
            if (this.areaChoice !== "point") {
                this.areaFormulas = area.formulas.map(formula => ({...formula}));
                this.formulaSerial = Math.max(...this.formulas.map(formula => formula.id));
                this.statisticDisplay = new Map(this.formulas.map((formula, index) =>
                    [formula.id, {plotId: 1, visible: true, styleIndex: index}]));
                if (this.areaChoice === "vector") {
                    this.vectorArea = area.area; this.vectorAreaLabel = area.areaLabel;
                } else {
                    this.selectedArea = area.area; this.selectedAreaLabel = area.areaLabel;
                }
            }
            this.position = area.pixelPoint;
            if (area.temporalMode) {
                const source = area.temporalSource;
                this.sourceMode = "temporal";
                Object.assign(this.temporal, {datasetKey: rasterSourceKey({collectionId: source.collectionId, itemId: source.itemId}),
                    variable: source.variable, periodMode: "times", startTime: source.startTime.replace(/Z$/, ""),
                    endTime: source.endTime.replace(/Z$/, "")});
                const key = this.temporal.datasetKey;
                try {
                    const item = await this.getTemporalItem(source);
                    if (this.temporal.datasetKey === key) this.temporal.item = item;
                } catch (error) {
                    if (this.temporal.datasetKey === key) this.temporal.error = `Dataset could not be loaded: ${error.message}`;
                }
            }
        }
        await started;
        this.render();
    }

    /** Retry failed rows using the existing captured inputs and request lifecycle.
     * @return {void} Results arrive through the existing progress listener.
     */
    retryFailedCalculations() {
        this.updateAreaInputs();
        this.areaStatistics.calculateRemainingRasters();
    }

    /** Adopt the selected vector layer's current filter, including changes made in Map layers.
     * @param {{selection?:Object,polygonArea?:Object,label:string}} info Prepared polygon reference and display name.
     * @return {void}
     */
    setVectorSamplingArea(info) {
        if (this.areaChoice !== "vector") return;
        this.vectorArea = info.polygonArea ? {kind: "polygonArea", polygonArea: info.polygonArea}
            : {kind: "catalogSelection", catalogSelection: info.selection};
        this.vectorAreaLabel = info.label;
        if (this.active || !this.areaStatistics.hasCapturedInputs) this.updateAreaInputs();
    }

    /** Clear the previous filter while the vector owner prepares its replacement or removes the layer.
     * @return {void}
     */
    clearVectorSamplingArea() {
        this.vectorArea = null;
        this.vectorAreaLabel = "";
        if (this.active && this.areaChoice === "vector") this.updateAreaInputs();
    }

    /** Follow map order and visibility. Submitted background work is reconciled on return.
     * @param {Object[]} sources Ordered retained raster views with calculation capability and visibility.
     * @param {Object[]} [datasets=[]] Visible temporal datasets, including those awaiting an observation.
     * @return {void}
     */
    updateAvailableRasters(sources, datasets = []) {
        this.sources = sources.filter(source => source.visible);
        this.temporal.datasets = datasets;
        const temporal = this.temporal;
        if (temporal.datasetKey && (!datasets.some(dataset => dataset.key === temporal.datasetKey) ||
            (temporal.viewKey && temporal.viewKey !== temporal.datasetKey && !this.sources.some(source => source.key === temporal.viewKey)))) {
            this.temporalAbort?.abort();
            Object.assign(temporal, {datasetKey: "", viewKey: "", item: null, variable: "", loading: false, error: ""});
            this.sourceMode = "layers";
        }
        const view = this.sourceMode === "temporal" && this.sources.find(source => source.key === temporal.viewKey);
        if (view) temporal.variable = rasterSourceReference(view).variable;
        if (this.areaStatistics.hasCapturedInputs && !this.active) this.render();
        else this.updateAreaInputs();
    }

    /** Select a named source's time range, initially using its displayed variable.
     * Named views supply their variable; choosing another view preserves the
     * requested period. A dataset without a snapshot keeps its own variable choice.
     * Turning the range off shows the currently visible raster stack.
     * @param {string|null} key Visible raster view or temporal dataset key. Null returns to the map stack.
     * @return {Promise<void>} Selected variable metadata has finished loading.
     */
    async chooseTimeRange(key) {
        if (key === null) { this.sourceMode = "layers"; this.updateAreaInputs(); return; }
        const snapshot = this.sources.find(source => source.key === key);
        const reference = snapshot ? rasterSourceReference(snapshot) : null;
        const dataset = reference ? this.temporal.datasets.find(source =>
            source.collectionId === reference.collectionId && source.itemId === reference.itemId) :
            this.temporal.datasets.find(source => source.key === key);
        if (!dataset || dataset.analysisRestriction) return;
        const sameDataset = this.temporal.datasetKey === dataset.key;
        const sameView = this.temporal.viewKey === key;
        this.sourceMode = "temporal";
        this.temporal.viewKey = key;
        if (sameDataset && sameView) { this.updateAreaInputs(); return; }
        this.temporalAbort?.abort();
        Object.assign(this.temporal, {datasetKey: dataset.key, item: sameDataset ? this.temporal.item : null,
            variable: reference?.variable ?? (sameDataset ? this.temporal.variable : ""),
            loading: false, error: ""});
        this.updateAreaInputs();
        if (!this.temporal.startTime && reference?.time) Object.assign(this.temporal,
            snapshot.observationPeriod ?? getTemporalMonthBoundaries(reference.time.slice(0, 7)));
        if (!sameDataset || !this.temporal.item) await this.loadTemporalItem();
        else this.updateAreaInputs();
    }

    /** Describe named snapshot and time-range choices without changing their selections.
     * Visible datasets remain usable even when no displayed observation is available.
     * A recovered range
     * marks the first matching view when the job has no map-view identity.
     * @return {import("./series-view.js").SeriesPresentation["sources"]} Named snapshot and dataset rows with their active intent.
     */
    sourceChoices() {
        const represented = new Set();
        const choices = this.sources.map(source => {
            const reference = rasterSourceReference(source);
            const dataset = this.temporal.datasets.find(item => item.collectionId === reference.collectionId && item.itemId === reference.itemId);
            if (dataset) represented.add(dataset.key);
            return {...source, selected: true,
                temporalDatasetKey: dataset?.key, rangeSelected: false};
        });
        choices.push(...this.temporal.datasets.filter(dataset => !represented.has(dataset.key)).map(dataset =>
            ({...dataset, hasSnapshot: false, selected: false, temporalDatasetKey: dataset.key,
                rangeSelected: false})));
        if (this.sourceMode === "temporal") {
            const selected = choices.find(source => source.key === this.temporal.viewKey) ??
                choices.find(source => source.temporalDatasetKey === this.temporal.datasetKey);
            if (selected) selected.rangeSelected = true;
        }
        return choices;
    }

    /** Read variable metadata when the dataset changes or a Catalog scan finishes.
     * Superseded selections ignore late replies. Availability listings are not
     * needed to choose a year, month, day range or exact UTC interval.
     * @return {Promise<void>} Metadata loaded or an actual Catalog error displayed.
     */
    async loadTemporalItem() {
        const temporal = this.temporal;
        const source = temporal.datasets.find(dataset => dataset.key === temporal.datasetKey);
        if (!source || source.analysisRestriction) return;
        this.areaStatistics.discardTemporalResults();
        this.temporalAbort?.abort();
        const abort = this.temporalAbort = new AbortController();
        Object.assign(temporal, {loading: true, error: ""}); this.render();
        try {
            const item = await this.getTemporalItem(source);
            if (abort.signal.aborted) return;
            temporal.item = item;
            const variables = Object.keys(item.properties["cube:variables"]);
            if (!temporal.variable && variables.length === 1) temporal.variable = variables[0];
        } catch (error) {
            if (!abort.signal.aborted) temporal.error = `Couldn’t load this dataset. ${error.message}`;
        } finally {
            if (!abort.signal.aborted) { temporal.loading = false; this.updateAreaInputs(); }
        }
    }

    /** Explain incomplete temporal input before an automatic calculation.
     * @return {string} User-facing guidance, or an empty string for a complete selection.
     */
    temporalSelectionError() {
        const temporal = this.temporal;
        if (!temporal.datasetKey) return temporal.datasets.length ? "Choose a raster time series." : "Add a raster time series from Catalog.";
        const dataset = temporal.datasets.find(item => item.key === temporal.datasetKey);
        if (dataset?.analysisRestriction) return dataset.analysisRestriction;
        if (temporal.loading) return "Loading dataset variables…";
        if (temporal.error) return temporal.error;
        if (!temporal.item?.properties["cube:variables"][temporal.variable]) return "Choose a variable.";
        return temporalPeriodError(temporal);
    }

    /**
     * Remember a completed map click and refresh only while this tool is active.
     * Clicks outside the canonical map world clear the point instead of sending an invalid request.
     * @param {{longitude:number,latitude:number}|null} position Map click in WGS 84 degrees, or a cleared click.
     * @return {void}
     */
    setPosition(position) {
        if (!this.active && this.areaStatistics.hasCapturedInputs) return;
        if (this.position?.longitude === position?.longitude && this.position?.latitude === position?.latitude) return;
        this.position = isCanonicalWgs84Position(position) ? Object.freeze({ ...position }) : null;
        this.updateAreaInputs();
    }

    /** Activate the selected pointer and calculate using the current map layers. Closing lets submitted work finish.
     * @param {boolean} panelVisible Whether Raster statistics is the active task.
     * @return {void}
     */
    updateSamplingForPanelVisibility(panelVisible) {
        if (this.active === panelVisible) return;
        this.active = panelVisible;
        if (panelVisible) {
            this.onAreaChoice(this.areaChoice, false);
            this.updateAreaInputs();
        }
        this.areaStatistics.updateCalculationForPanelVisibility(panelVisible);
        this.render();
    }

    /**
     * Read selected sources in plot order without changing sampling or source identity.
     * @return {{key:string,label:string,item:Object,visible:boolean}[]} Plot sources.
     */
    orderedSources() {
        const sources = [...this.sources];
        if (this.order === "name") sources.sort((a, b) => a.label.localeCompare(b.label, undefined, { numeric: true }));
        if (this.direction === "reverse") sources.reverse();
        return sources;
    }

    /** Keep submitted observations attached to their values while live views change.
     * @return {Object[]} Result sources in the selected display order.
     */
    orderedResultSources() {
        return this.orderedSources().map(source => {
            const captured = this.areaStatistics.hasCapturedInputs && this.areaStatistics.sources.find(item => item.key === source.key);
            return captured && rasterSourceKey(captured) !== rasterSourceKey(source) ? captured : source;
        });
    }

    /** Remember a committed map box. A histogram's polygon or full extent cannot supply a statistics box.
     * @param {Object|null} area Latest map area.
     * @param {string} [label="Sampling box"] Display name for the box.
     * @return {void}
     */
    setArea(area, label = "Sampling box") {
        if (!["selectedArea", "samplingBox"].includes(area?.kind)) return;
        this.selectedArea = area;
        this.selectedAreaLabel = label;
        if (this.areaChoice === "selection" && (this.active || !this.areaStatistics.hasCapturedInputs)) this.updateAreaInputs();
    }

    /** @return {boolean} Whether a map click should place the statistics box. */
    get usesMapSamplingBox() { return this.areaChoice === "selection"; }

    /** Return the Processing area for this mode. Point uses the source grid only to locate its single native pixel.
     * @return {Object|null} Area descriptor, or null until the spatial input is available.
     */
    getSelectedArea() {
        if (this.areaChoice === "point") return this.position ? {kind: "wholeRaster"} : null;
        return this.areaChoice === "vector" ? this.vectorArea : this.selectedArea;
    }

    /** @return {string} Display name for the selected location or area. */
    get areaLabel() {
        if (this.areaChoice === "point") return "Point";
        return this.areaChoice === "vector" ? this.vectorAreaLabel : this.selectedAreaLabel;
    }

    /** Supply the area calculator with chosen original sources, independent of chart order. @return {void} */
    updateAreaInputs() {
        if (this.areaChoice !== "point" && this.includeRangePixel) this.syncRangePixel();
        const area = this.getSelectedArea();
        const label = this.areaLabel;
        if (this.sourceMode === "temporal") {
            const temporal = this.temporal;
            const source = this.temporalSelectionError() ? null : {collectionId: temporal.item.collection, itemId: temporal.item.id,
                variable: temporal.variable, startTime: new Date(`${temporal.startTime}Z`).toISOString(), endTime: new Date(`${temporal.endTime}Z`).toISOString()};
            this.areaStatistics.updateTemporalInputs(source, area, label, this.formulas, this.position);
            return;
        }
        this.areaStatistics.updateCalculationInputs(this.sources,
            area, label, this.formulas, this.position);
    }

    /** Reflect the viewer's allowed map interactions, clearing an unavailable pointer choice.
     * @param {{rasterValues:boolean,histogramBox:boolean}} access Effective visitor choices.
     * @return {void}
     */
    setSamplingAvailability({rasterValues, histogramBox}) {
        this.#pointAvailable = rasterValues;
        this.#mapSamplingBoxAvailable = histogramBox;
        this.view.setSamplingAvailability({rasterValues, histogramBox});
        if (!rasterValues) this.position = null;
        if ((this.areaChoice === "point" && !rasterValues) || (this.areaChoice === "selection" && !histogramBox)) {
            this.areaChoice = rasterValues ? "point" : histogramBox ? "selection" : "vector";
            if (this.active) this.onAreaChoice(this.areaChoice, false);
        }
        if (this.active) this.updateAreaInputs();
    }

    /** Select the sampling mode and activate its map interaction without changing task.
     * @param {"point"|"selection"|"vector"} choice Point, sampling box or vector layer.
     * @return {void}
     */
    chooseArea(choice) {
        if ((choice === "point" && !this.#pointAvailable) || (choice === "selection" && !this.#mapSamplingBoxAvailable)) return;
        this.areaChoice = choice;
        if (choice === "vector") this.vectorArea = null;
        this.render();
        this.onAreaChoice(choice, true);
        this.updateAreaInputs();
    }

    /** @return {number} Last committed width in km, or the first local sample size. */
    get boxWidthKm() { return this.selectedArea?.samplingBox?.sideLengthKm ?? 10; }

    /** Start the comparison chosen in the panel. Both box buttons center it on the last point.
     * Retain existing formulas and styles when adding the three range measurements.
     * @param {"point"|"selection"|"vector"} choice Requested map action.
     * @return {"boundary"|"limit"|undefined} A failed placement or a full formula list, if applicable.
     */
    selectSampleArea(choice) {
        if (choice === "point" || this.sourceMode === "temporal") {
            this.chooseArea(choice);
            return;
        }
        if (choice === "selection") {
            if (!this.#mapSamplingBoxAvailable) return;
            if (this.areaChoice === "point" && this.position) {
                const box = this.placeSamplingBox(this.position, this.boxWidthKm);
                if (!box) return "boundary";
                this.setArea(box);
            }
        }
        const range = ["min", "mean", "max"].map(key => this.areaFormulas.find(
            formula => formula.expression.trim() === SERIES_STATISTICS[key].expression) ?? key);
        const others = this.areaFormulas.filter(formula => !range.includes(formula));
        if (range.length + others.length > 5) {
            this.chooseArea(choice);
            return "limit";
        }
        this.areaFormulas = [
            ...range.map(item => typeof item === "string" ? this.createFormula(item) : item), ...others,
        ];
        this.includeRangePixel = true;
        this.chooseArea(choice);
    }

    /** Keep a clicked pixel in the range table only while its point is available.
     * A manually chosen pixel formula retains its normal requirement for a map click.
     * @return {void}
     */
    syncRangePixel() {
        if (this.rangePixel && (!this.position || this.sourceMode === "temporal")) {
            this.areaFormulas = this.areaFormulas.filter(formula => formula !== this.rangePixel);
            this.statisticDisplay.delete(this.rangePixel.id);
            this.rangePixel = null;
        }
        if (this.position && this.sourceMode === "layers" && this.areaFormulas.length < 5 &&
            !this.areaFormulas.some(f => f.expression.trim() === SERIES_STATISTICS.pixel.expression)) {
            this.rangePixel = this.createFormula("pixel");
            this.areaFormulas.push(this.rangePixel);
        }
    }

    /** Apply a single selection from the editor while keeping retained IDs, names and plot styles.
     * @param {(number|string)[]} choices Existing formula IDs and new preset names, in display order.
     * @return {void}
     */
    chooseStatistics(choices) {
        if (this.areaChoice === "point" || !choices.length || choices.length > 5) return;
        if (!this.rangePixel || !choices.includes(this.rangePixel.id) || choices.length === 1) {
            this.rangePixel = null;
            this.includeRangePixel = false;
        }
        for (const formula of this.areaFormulas) {
            if (!choices.includes(formula.id)) this.statisticDisplay.delete(formula.id);
        }
        const existing = new Map(this.areaFormulas.map(f => [f.id, f]));
        this.areaFormulas = choices.map(choice => typeof choice === "number" ? existing.get(choice) : this.createFormula(choice));
        this.updateAreaInputs();
    }

    /** Assign a stable identity and the first free plot style to a new formula.
     * @param {string} preset Key in SERIES_STATISTICS.
     * @return {{id:number,label:string,expression:string,preview?:string|{percentAbove:number}}} Editable calculation.
     */
    createFormula(preset) {
        const id = ++this.formulaSerial;
        const usedStyles = new Set([...this.statisticDisplay.values()].map(display => display.styleIndex));
        this.statisticDisplay.set(id, {
            plotId: 1, visible: true, styleIndex: [0, 1, 2, 3, 4].find(index => !usedStyles.has(index)),
        });
        return {id, ...SERIES_STATISTICS[preset]};
    }

    /** Add one editable formula, up to the backend's five-calculation limit.
     * @param {string} preset Key in SERIES_STATISTICS. @return {void}
     */
    addFormula(preset) {
        if (this.areaChoice === "point" || !SERIES_STATISTICS[preset] || this.formulas.length === 5) return;
        this.formulas.push(this.createFormula(preset));
        this.updateAreaInputs();
    }

    /** Edit a formula or its display name; names never change calculation identity.
     * @param {number} id Formula identity.
     * @param {{label?:string,expression?:string,threshold?:number}} change Editor values. A finite threshold keeps the percentage preview eligible.
     * @return {void}
     */
    editFormula(id, change) {
        const formula = this.areaChoice !== "point" && this.formulas.find(item => item.id === id);
        if (!formula) return;
        if (formula === this.rangePixel && change.expression !== undefined && change.expression !== formula.expression) {
            this.includeRangePixel = false;
            this.rangePixel = null;
        }
        if (change.threshold !== undefined) {
            const previous = samplingBoxFormula(formula.preview);
            const updated = samplingBoxFormula({percentAbove: change.threshold});
            if (!updated || !previous || typeof formula.preview !== "object") return;
            if (formula.label !== previous.label) updated.label = formula.label;
            Object.assign(formula, updated);
            this.updateAreaInputs();
        } else if (change.expression !== undefined && change.expression !== formula.expression) {
            const suggested = samplingBoxFormula(formula.preview)?.label ?? defaultStatisticName(formula.expression);
            if (change.label === undefined && (!formula.label || formula.label === suggested)) {
                formula.label = defaultStatisticName(change.expression);
            }
            Object.assign(formula, change);
            delete formula.preview;
            delete formula.unit;
            this.updateAreaInputs();
        } else {
            Object.assign(formula, change);
            this.render();
        }
    }

    /** Remove a formula while keeping at least one statistic.
     * @param {number} id Formula identity. @return {void}
     */
    removeFormula(id) {
        if (this.formulas.length === 1) return;
        this.chooseStatistics(this.areaFormulas.filter(formula => formula.id !== id).map(formula => formula.id));
    }

    /** Change only where a statistic is displayed, without requesting calculations.
     * @param {number} id Statistic identity.
     * @param {{visible?:boolean,plotId?:number,color?:string}} change Visibility, destination plot or user-selected color.
     * @return {void}
     */
    changeStatisticDisplay(id, change) {
        if (change.color !== undefined && !this.canEditStyle()) return;
        const display = this.statisticDisplay.get(id);
        if (!display || (change.plotId !== undefined && !this.plots.some(plot => plot.id === change.plotId))) return;
        Object.assign(display, change);
        this.render();
    }

    /** Look up a statistic's plot settings, including the fixed pixel readout.
     * @param {number} id Statistic identity. @return {Object} Plot assignment and style.
     */
    displayFor(id) {
        return this.areaChoice === "point" ? {plotId: 1, visible: true, styleIndex: 0} : this.statisticDisplay.get(id);
    }

    /** Add an empty plot numbered after the last remaining plot.
     * A fresh identity keeps its assignment and axis controls separate from removed plots.
     * @return {void}
     */
    addPlot() {
        const displayNumber = this.plots.at(-1).displayNumber + 1;
        this.plots.push({ id: ++this.plotSerial, displayNumber, scale: "linear", bounds: null, xBounds: null });
        this.render();
    }

    /** Remove a secondary plot and move its statistics to Plot 1.
     * @param {number} id Plot identity; Plot 1 cannot be removed. @return {void}
     */
    removePlot(id) {
        if (id === 1) return;
        this.plots = this.plots.filter(plot => plot.id !== id);
        for (const display of this.statisticDisplay.values()) if (display.plotId === id) display.plotId = 1;
        this.render();
    }

    /** Change validated plot appearance without changing calculation inputs or values.
     * @param {number} id Plot identity.
     * @param {{scale:"linear"|"log",bounds:[number,number]|null,xBounds:[number,number]|null,pointSize?:number,xTickCount?:number,yTickCount?:number,axisFontSize?:number}} change Display-only settings validated by the axis editor.
     * @return {void}
     */
    setPlotOptions(id, change) {
        const plot = this.plots.find(item => item.id === id);
        if (this.canEditStyle()) Object.assign(plot, change);
        else {
            for (const option of ["scale", "bounds", "xBounds"]) {
                if (Object.hasOwn(change, option)) plot[option] = change[option];
            }
        }
        this.render();
    }

    /** Present every statistic, keeping previous-area plots separate from current results. @return {void} */
    render() {
        const area = this.areaStatistics;
        if (this.sourceMode === "temporal") { this.renderTemporalResults(); return; }
        const sources = this.orderedResultSources();
        /** Join one result set to plot order without mixing current and previous areas.
         * @param {Map<string,Object>} results Per-source calculation outcomes.
         * @param {{id:number,label:string,expression:string}} formula Statistic to match.
         * @return {Object[]} Ordered chart/table rows.
         */
        const rowsFor = (results, formula) => sources.map(source => {
            const result = results.get(source.key);
            const value = seriesValue(result, formula, source);
            const row = value.row;
            return {key: source.key, label: source.label, statisticId: formula.id, statisticLabel: value.label,
                method: value.method, state: row?.state === "ok" ? "value" : value.error ? "error" : row?.state ?? "waiting",
                value: row?.value == null ? null : Number(row.value), rawValue: row?.value ?? null, valueType: row?.valueType, unit: row?.unit ?? "",
                errorMessage: area.commonError && !row ? "Not calculated." : value.error ||
                    (!row ? area.progress.get(source.key)?.message || "Waiting" : ""),
                cached: !!value.job?.result?.cacheHit};
        });
        const statistics = this.formulas.map(formula => ({
            ...formula, ...this.displayFor(formula.id), rows: rowsFor(area.results, formula),
            preset: Object.keys(SERIES_STATISTICS).find(key => SERIES_STATISTICS[key].expression === formula.expression.trim()),
        }));
        const rows = sources.flatMap((source, index) => statistics.map(statistic => statistic.rows[index]));
        const completedRasters = sources.filter((_, index) => statistics.every(({rows}) =>
            rows[index].state !== "waiting" && (rows[index].method !== "estimated" || rows[index].errorMessage))).length;
        const completedSuccessfully = area.complete && !area.hasErrors && !area.commonError && !area.needsRecovery;
        const showProgress = !completedSuccessfully && sources.length > 1 && (area.busy || area.results.size > 0);
        const showingPrevious = !!(area.busy && !rows.some(row => row.state === "value") && area.previousResults);
        for (const statistic of statistics) statistic.previousRows = showingPrevious ? rowsFor(area.previousResults, statistic) : null;
        const work = area.isInteractiveBox && sources.length === 1 ? area.progress.get(sources[0].key)?.work : null;
        this.view.render({
            active: this.active, styleEditingEnabled: this.canEditStyle(),
            area: { formulas: this.formulas, sources: area.sources, areaChoice: this.areaChoice,
                area: this.getSelectedArea(), areaLabel: this.areaLabel,
                results: area.results,
                recoverable: area.needsRecovery, hasErrors: area.hasErrors }, statistics, plots: this.plots,
            sources: this.sourceChoices(),
            rows, previousRows: showingPrevious ? statistics.flatMap(statistic => statistic.previousRows) : null,
            showingPrevious, busy: area.busy, workProgress: work?.phase === "calculating" ? {completed: work.completedBlocks, total: work.totalBlocks} : null,
            chartType: this.chartType, direction: this.direction,
            pixelPoint: area.pixelPoint, lastClick: this.position, boxWidthKm: this.boxWidthKm,
            resultBounds: sources.length === 1 ? sources[0].bounds : null,
            message: !sources.length ? "No visible rasters." : !this.getSelectedArea() ? "" : [showProgress ? completedRasters + " of " + sources.length + " rasters complete." : "",
                completedSuccessfully ? "" : area.message].filter(Boolean).join(" "),
            canDownload: sources.length > 0 && area.results.size > 0 && !area.busy,
        });
    }

    /** Read the catalog unit for the variable used by the captured temporal calculation.
     * @param {Object|null} result Completed or previous temporal measurements.
     * @return {string} Variable unit, or an empty string while its catalog item is unavailable.
     */
    temporalResultSourceUnit(result) {
        const source = result?.calculationInputs.source, item = this.temporal.item;
        if (!source || !item || item.collection !== source.collectionId || item.id !== source.itemId) return "";
        return item.properties["cube:variables"][source.variable]?.unit ?? "";
    }

    /** Present saved temporal values through the same statistic, chart and table contract.
     * Plot-only edits never resubmit a calculation or reread its source rasters.
     * @return {void}
     */
    renderTemporalResults() {
        const area = this.areaStatistics, showingPrevious = !!(area.busy && !area.temporalResult && area.previousTemporalResult);
        const result = area.temporalResult ?? (showingPrevious ? area.previousTemporalResult : null);
        const sourceUnit = this.temporalResultSourceUnit(result);
        const observations = (result?.observations ?? []).map(({time, start, period, rows}) => {
            const end = new Date(time), position = start ? new Date(start) : end;
            const utc = end.toISOString();
            const label = observationLabel(utc, period, period === "explicit" && start ? position.toISOString() : undefined) ??
                utc.replace("T", " ").replace(/(\.000)?Z$/, " UTC");
            return {key: time, xValue: position.getTime(), label, rows};
        });
        const statistics = this.formulas.map(formula => {
            const capturedLabel = getCapturedStatisticLabel(result, formula);
            const matches = capturedLabel !== undefined;
            const seriesRows = observations.map(({key, xValue, label, rows}) => {
                const row = rows.find(value => value.label === capturedLabel);
                return {key, xValue, label,
                    statisticId: formula.id, statisticLabel: formula.label || formula.expression, state: !matches ? "waiting" : row?.state === "ok" ? "value" : row?.state ?? "waiting",
                    value: !matches || row?.value == null ? null : Number(row.value), rawValue: matches ? row?.value : null, valueType: row?.valueType,
                    unit: statisticUnit(formula, row?.unit, sourceUnit)};
            });
            return {...formula, ...this.displayFor(formula.id), previousRows: null, rows: seriesRows};
        });
        if (showingPrevious) for (const statistic of statistics) {statistic.previousRows = statistic.rows; statistic.rows = [];}
        this.view.render({active: this.active, styleEditingEnabled: this.canEditStyle(), temporal: {...this.temporal,
            variableBound: this.sources.some(source => source.key === this.temporal.viewKey), selectionError: this.temporalSelectionError()},
            area: {formulas: this.formulas, sources: [], areaChoice: this.areaChoice, area: this.getSelectedArea(),
                areaLabel: this.areaLabel,
                results: area.results, recoverable: area.needsRecovery, hasErrors: area.hasErrors},
            statistics, plots: this.plots, sources: this.sourceChoices(), rows: showingPrevious ? [] : observations.flatMap((_, index) => statistics.map(statistic => statistic.rows[index])),
            previousRows: showingPrevious ? statistics.flatMap(statistic => statistic.previousRows) : null,
            showingPrevious, busy: area.busy, workProgress: area.temporalWork, chartType: this.chartType, direction: this.direction,
            pixelPoint: area.pixelPoint, resultBounds: this.temporal.item?.bbox,
            message: this.temporalSelectionError() || (!this.getSelectedArea() || area.complete ? "" : area.message),
            canDownload: !!result && !area.busy});
    }

    /** Export every current statistic with exact values and its captured source/area metadata.
     * Repeated expressions receive separate rows with their current names, in statistic order;
     * the original completed jobs and temporal CSV remain unchanged.
     * @return {string} CSV document, or an empty string before results are available.
     */
    exportCsv() {
        const area = this.areaStatistics;
        if (this.sourceMode === "temporal") {
            if (area.busy || !area.temporalResult) return "";
            const rows = csvParse(area.temporalResult.csv);
            const captured = capturedStatistics(area.temporalResult);
            /** Native JavaScript lookups keyed by UTC time, then captured calculation label.
             * @type {Map<string, Map<string, Record<string, string>>>}
             */
            const rowsByTime = new Map();
            for (const row of rows) {
                if (!rowsByTime.has(row.time_utc)) rowsByTime.set(row.time_utc, new Map());
                const readings = rowsByTime.get(row.time_utc);
                // Match the original order even when spreadsheet escaping changes the CSV text.
                readings.set(captured[readings.size].label, row);
            }
            const statistics = this.formulas.map(formula => ({formula, label: getCapturedStatisticLabel(area.temporalResult, formula),
                name: spreadsheetText(formula.label || formula.expression)}));
            const sourceUnit = spreadsheetText(this.temporalResultSourceUnit(area.temporalResult));
            const exported = [...rowsByTime.values()].flatMap(rowsByCalculationLabel => statistics.map(({formula, label, name}) => {
                const row = rowsByCalculationLabel.get(label);
                return {...row, calculation: name, unit: row && statisticUnit(formula, row.unit, sourceUnit)};
            }));
            return csvFormat(exported, rows.columns) + "\r\n";
        }
        if (area.busy || !area.results.size) return "";
        const lines = [["raster", "collection_id", "item_id", "statistic", "formula", "value", "unit", "status", "error", "area", "job_id", "cached", "pixel_point", "source", "method"]];
        for (const source of this.orderedResultSources()) {
            const result = area.results.get(source.key);
            const reference = rasterSourceReference(source);
            for (const formula of this.formulas) {
                const measurement = seriesValue(result, formula, source);
                const {row, job} = measurement;
                // Values are validated decimal strings from Processing, not user text.
                const scalar = row?.value == null ? "" : { scalar: row.value };
                lines.push([source.label, reference.collectionId ?? "", reference.itemId ?? "", measurement.label, formula.expression,
                    scalar, row?.unit ?? "", row?.state ?? (measurement.error ? "error" : "waiting"), measurement.error,
                    JSON.stringify(this.areaChoice === "point" ? {kind: "point"} : result?.calculationInputs.area ?? area.area),
                    job?.jobId ?? "", job?.result?.cacheHit ? "true" : "false",
                    result?.calculationInputs.pixelPoint ? JSON.stringify(result.calculationInputs.pixelPoint) : "", JSON.stringify(reference), measurement.method ?? ""]);
            }
        }
        return lines.map(line => line.map(value => typeof value === "object" && value !== null ? '"' + value.scalar + '"' : csvField(value)).join(",")).join("\r\n") + "\r\n";
    }

}

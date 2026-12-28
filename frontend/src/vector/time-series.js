/** Ordered numeric analysis for bounded vector feature-inspection results. */

import { FEATURES_PER_PAGE, fillFeatureRanges, VectorPlotFields, VectorPlotPanel } from "./plot-panel.js";
import { isNumericFeatureValue } from "./inspection-observation.js";
import { comparisonFeatureLabels, comparisonFieldDisplay, comparisonValue } from "./comparison-labels.js";
import { ComparisonFieldPicker } from "./comparison-picker.js";
import { ComparisonValues } from "./comparison-values.js";
import { ComparisonPlotsView } from "./comparison-plot.js";

/** @typedef {import("./inspection-observation.js").VectorInspectionObservation} VectorInspectionObservation */

const NATURAL_TEXT = new Intl.Collator("en", {
    numeric: true,
    sensitivity: "base",
});

/**
 * @typedef {Object} VectorTimeSeriesSettings
 * @property {string|null} xField Inspected attribute name, or null for original feature order.
 * @property {string[]} yFields Numeric fields in display order.
 * @property {"ascending"|"descending"} direction Sort direction.
 */

/**
 * Return whether an attribute can label and order a chart observation.
 *
 * @param {unknown} value Candidate inspected attribute.
 * @return {boolean} Whether the value is a supported scalar X value.
 */
function isOrderableValue(value) {
    return (
        typeof value === "string" ||
        typeof value === "boolean" ||
        isNumericFeatureValue(value)
    );
}

/**
 * Summarize usable X and numeric Y fields without requiring a common schema.
 *
 * @param {ReadonlyArray<VectorInspectionObservation>} observations Immutable inspector records.
 * @return {{xFields:{name:string,count:number,total:number}[],
 * numericFields:{name:string,count:number,total:number}[]}} Field names and coverage.
 */
export function summarizeVectorTimeSeriesFields(observations) {
    const xCoverage = new Map();
    const numericCoverage = new Map();
    for (const observation of observations) {
        for (const [name, value] of Object.entries(observation.properties)) {
            if (isOrderableValue(value)) {
                xCoverage.set(name, (xCoverage.get(name) ?? 0) + 1);
            }
            if (isNumericFeatureValue(value)) {
                numericCoverage.set(name, (numericCoverage.get(name) ?? 0) + 1);
            }
        }
    }
    const summarize = (coverage) => [...coverage]
        .sort(([left], [right]) => NATURAL_TEXT.compare(left, right))
        .map(([name, count]) => ({ name, count, total: observations.length }));
    return {
        xFields: summarize(xCoverage),
        numericFields: summarize(numericCoverage),
    };
}

/**
 * Select continuous spacing only when every plotted X value is finite numeric data.
 *
 * Mixed and textual values retain ordinal spacing so each inspected observation
 * remains visible without coercing feature attributes.
 *
 * @param {{xValue:unknown}[]} points Feature rows with an available X value.
 * @return {"ordinal"|"numeric"} Shared chart X-scale mode.
 */
function vectorTimeSeriesXScale(points) {
    return points.length && points.every(point => isNumericFeatureValue(point.xValue)) ? "numeric" : "ordinal";
}


/**
 * @typedef {Object} ComparisonRow
 * @property {number} sourceIndex Position in this inspection, independent of feature IDs.
 * @property {VectorInspectionObservation} observation Original feature and zoom target.
 * @property {string|number|bigint|boolean|null} xValue Raw X coordinate, or null when unavailable.
 * @property {string} xLabel Exact display value of the X coordinate.
 */

/** @typedef {{field:string,points:(ComparisonRow & {yValue:number|bigint|null})[],finiteCount:number}} ComparisonPlot */
/** @typedef {{orderedRows:ComparisonRow[],xScale:"numeric"|"ordinal",xField:string|null,direction:"ascending"|"descending"}} OrderedComparison */
/** @typedef {{rows:ComparisonRow[],start:number|null,xScale:"numeric"|"ordinal",plots:ComparisonPlot[]}} ComparisonPage */

/**
 * Sort the entire selection by its X field and determine the shared chart scale.
 * Missing X values sort last and equal X values retain the inspection order.
 * @param {ReadonlyArray<VectorInspectionObservation>} observations Inspected features in their original selection order.
 * @param {Pick<VectorTimeSeriesSettings,"xField"|"direction">} order Field and direction that determine row order.
 * @param {string[]} [featureLabels] Display IDs for the feature-order ticks, in original order.
 * @return {OrderedComparison} Sorted feature rows, scale, and the settings used to order them.
 */
function orderComparisonRows(observations, {xField, direction}, featureLabels = comparisonFeatureLabels(observations, null)) {
    const orderedRows = observations.map((observation, sourceIndex) => {
        if (xField === null) return {observation, sourceIndex, xValue: sourceIndex + 1, xLabel: featureLabels[sourceIndex]};
        const raw = observation.properties[xField];
        const xValue = isOrderableValue(raw) ? raw : null;
        return {observation, sourceIndex, xValue, xLabel: comparisonValue(xValue)};
    });
    if (xField === null) return {orderedRows, xScale: "ordinal", xField, direction};
    const xScale = vectorTimeSeriesXScale(orderedRows.filter(row => row.xValue !== null));
    orderedRows.sort((left, right) => {
        if (left.xValue === null || right.xValue === null) return Number(left.xValue === null) - Number(right.xValue === null);
        const order = xScale === "numeric"
            ? Number(left.xValue > right.xValue) - Number(left.xValue < right.xValue)
            : NATURAL_TEXT.compare(left.xLabel, right.xLabel);
        return (direction === "ascending" ? order : -order) || left.sourceIndex - right.sourceIndex;
    });
    return {orderedRows,xScale,xField,direction};
}

/**
 * Build the displayed rows and marks from an already sorted feature selection.
 * Missing X values stay in the table. Missing Y values keep their slots.
 * @param {OrderedComparison} comparison Globally sorted feature rows and shared chart scale.
 * @param {Pick<VectorTimeSeriesSettings,"yFields">} settings Measurements to show.
 * @param {number|null} firstRow First displayed row, or null for every feature.
 * @param {number|null} selectedIndex Original feature index that should stay visible, if any.
 * @return {ComparisonPage} Displayed page, chart scale, and marks for its measurements.
 */
function buildComparisonPage({orderedRows,xScale}, settings, firstRow, selectedIndex) {
    let start = firstRow;
    if (firstRow !== null && selectedIndex !== null && orderedRows.length > FEATURES_PER_PAGE) {
        const position = orderedRows.findIndex(row => row.sourceIndex === selectedIndex);
        if (position >= 0) start = Math.floor(position / FEATURES_PER_PAGE) * FEATURES_PER_PAGE;
    }
    const rows = start === null ? orderedRows : orderedRows.slice(start, start + FEATURES_PER_PAGE);
    const positions = rows.filter(row => row.xValue !== null);
    const plots = settings.yFields.map(field => {
        const points = positions.map(row => {
            const value = row.observation.properties[field];
            return {...row, yValue: isNumericFeatureValue(value) ? value : null};
        });
        return {field, points, finiteCount: points.filter(point => point.yValue !== null).length};
    });
    return {rows, start, plots, xScale};
}

/**
 * Build a comparison for a feature selection whose row order has not been prepared.
 * @param {ReadonlyArray<VectorInspectionObservation>} observations Inspected features in their original selection order.
 * @param {VectorTimeSeriesSettings} settings Selected axes and sort direction.
 * @param {number|null} [firstRow=null] First displayed row, or null for every feature.
 * @param {number|null} [selectedIndex=null] Original feature index that should stay visible, if any.
 * @return {ComparisonPage} Displayed page, chart scale, and marks for its measurements.
 */
export function buildVectorFeatureComparison(observations, settings, firstRow = null, selectedIndex = null) {
    return buildComparisonPage(orderComparisonRows(observations, settings), settings, firstRow, selectedIndex);
}

/**
 * Describe the sources behind the comparison and identify its dock tab.
 * @param {ReadonlyArray<VectorInspectionObservation>} observations Features at this map click.
 * @param {string[]} fields Selected comparison measurements.
 * @return {{heading:string, context:string, label:string, title:string}|null} Plot identity, or null before inspection.
 */
export function vectorTimeSeriesPresentation(observations, fields) {
    if (!observations.length) return null;
    const sources = new Map(observations.map(item => [item.sourceId, item.layerLabel]));
    const names = [...sources.values()];
    const measure = fields.length === 1 ? fields[0] : "Compare features";
    const count = observations.length + (observations.length === 1 ? " feature" : " features");
    return {
        heading: names.length === 1 ? names[0] : "Features at map click",
        context: names.join(", "),
        label: measure + " · " + count,
        title: measure + " · " + count + " · " + names.join(", "),
    };
}

/** Compare attributes across a map selection without changing its active map view. */
export class VectorTimeSeriesController {
    /**
     * @param {Object} configuration Callbacks from browser composition.
     * @param {(visible:boolean,moveFocus:boolean)=>void} configuration.onVisibilityChange Show or close the dock view.
     * @param {(identity:{label:string,title:string}|null)=>void} configuration.onPresentationChange Update the dock tab.
     * @param {(focus:VectorInspectionObservation["focus"],index:number,signal:AbortSignal)=>boolean|Promise<boolean>} configuration.onFeatureZoom Fit the main map to this observation.
     * @param {(index:number)=>void} [configuration.onFeatureSelect] Highlight this observation without moving the camera.
     * @param {(index:number,signal:AbortSignal)=>Promise<VectorInspectionObservation["focus"]>} [configuration.prepareFeatureFocus] Look up missing bounds while a point is being inspected.
     * @param {(index:number)=>void} [configuration.onOpenFeature] Open the selected observation in One feature.
     * @param {(id:number)=>void} configuration.onNavigateSelection Restore a history entry by its inspector-owned ID.
     * @param {import("./plot-statistics.js").DescribeStatisticsSource} [configuration.describeStatisticsSource] Describe a whole-layer benchmark.
     * @param {(sourceId:string)=>{formats:import("../feature-field-formats.js").FeatureFieldFormats}|null} [configuration.getFieldDisplay] Current names and units for a source.
     * @param {Document} [configuration.documentContext=document] Owning application document.
     * @throws {TypeError} If required dock, zoom or history callbacks are absent.
     */
    constructor({onVisibilityChange, onPresentationChange, onFeatureZoom, onFeatureSelect = () => {}, prepareFeatureFocus,
        onOpenFeature = () => {}, onNavigateSelection, describeStatisticsSource = () => null,
        getFieldDisplay = () => null, documentContext = document}) {
        for (const [name, callback] of Object.entries({onVisibilityChange, onPresentationChange, onFeatureZoom, onNavigateSelection})) {
            if (typeof callback !== "function") throw new TypeError(name + " must be a function.");
        }
        this.doc = documentContext;
        this.onVisibilityChange = onVisibilityChange;
        this.onPresentationChange = onPresentationChange;
        this.onFeatureZoom = onFeatureZoom;
        this.onFeatureSelect = onFeatureSelect;
        this.prepareFeatureFocus = prepareFeatureFocus;
        this.preparation = null;
        this.getFieldDisplay = getFieldDisplay;
        this.abort = new AbortController();
        const {signal} = this.abort;
        const element = suffix => documentContext.querySelector("#vector-time-series-" + suffix);
        this.panel = documentContext.querySelector("#vector-time-series");
        // In the narrower comparison dock, the source and axis labels use an extra row each.
        this.shortWindow = documentContext.defaultView?.matchMedia?.(
            "(height < 720px), (width < 1280px) and (height < 768px)");
        this.heading = element("heading");
        this.context = element("context");
        this.source = element("source");
        this.count = element("count");
        this.status = element("status");
        this.styleRow = element("style");
        this.points = element("points");
        this.connected = element("connected");
        this.fieldButton = element("fields-button");
        this.historyButton = element("history");
        this.historyPicker = element("history-picker");
        this.historyList = element("history-list");
        this.rangeLabel = element("row-range-label");
        this.range = element("row-range");
        this.find = element("find");
        this.found = element("found");
        this.selection = element("selection");
        this.readings = element("reading-fields");
        this.locationMessage = element("selection-text");
        this.zoomButton = documentContext.querySelector("#zoom-vector-time-series-feature");
        this.selectionHint = element("selection-hint");
        this.selectedFeatureHeading = element("feature");
        this.jumpButton = element("jump-view");

        this.observations = [];
        this.sampleState = "empty";
        this.sampleMessage = "Select features to compare their fields.";
        this.failedLayers = 0;
        this.active = false;
        this.initialFields = false;
        this.settings = {xField:null, yFields:[], direction:"ascending"};
        this.labelField = null;
        this.labels = [];
        this.wantConnected = false;
        this.firstRow = 0;
        this.plotAllFeatures = false;
        this.selected = null;
        this.zoomRequest = null;
        this.zoomMessage = "";
        this.fieldSummary = null;
        this.ordered = null;
        this.display = null;

        this.plotPanel = new VectorPlotPanel(documentContext, "vector-time-series", () => this.render());
        this.shortWindow?.addEventListener("change", () => {
            if (this.plotPanel.values.hidden) this.render();
        }, {signal});
        this.plots = new ComparisonPlotsView({documentContext, host:this.plotPanel.plot, describeStatisticsSource,
            onSelect:(index, field) => this.#select(index, field), onZoom:() => this.#zoom()});
        this.values = new ComparisonValues(documentContext, (index, field) => this.#select(index, field), () => {
            this.settings.direction = this.settings.direction === "ascending" ? "descending" : "ascending";
            this.ordered = null;
            this.render(true);
        });
        this.xPicker = new ComparisonFieldPicker(documentContext, "x", "Feature order", field => {
            this.settings.xField = field;
            this.settings.direction = "ascending";
            this.ordered = null;
            this.firstRow = 0;
            this.render(true);
        }, signal);
        this.labelPicker = new ComparisonFieldPicker(documentContext, "label", "Feature ID", field => {
            this.labelField = field;
            this.labels = comparisonFeatureLabels(this.observations, field);
            this.ordered = null;
            this.render(true);
        }, signal);
        this.fields = new VectorPlotFields(documentContext, "vector-time-series", names => {
            this.settings.yFields = names;
            this.render();
        }, true);

        const yPicker = element("fields-picker");
        yPicker.addEventListener("beforetoggle", event => {
            if (event.newState === "open") {
                this.fields.search.value = "";
                this.fields.filter();
            }
        }, {signal});
        yPicker.addEventListener("toggle", event => {
            if (event.newState === "open") this.fields.search.focus({preventScroll:true});
        }, {signal});
        this.popovers = [[this.xPicker.panel, this.xPicker.trigger], [yPicker, this.fieldButton],
            [this.historyPicker, this.historyButton], [this.labelPicker.panel, this.labelPicker.trigger]];
        for (const [popover, trigger] of this.popovers) {
            trigger.setAttribute("aria-haspopup", "dialog");
            const dismiss = event => {
                if (event.key !== "Escape" || !popover.matches(":popover-open")) return;
                event.preventDefault();
                event.stopPropagation();
                popover.hidePopover();
                trigger.focus({preventScroll:true});
            };
            popover.addEventListener("keydown", dismiss, {signal});
            trigger.addEventListener("keydown", dismiss, {signal});
        }
        this.restoreHistory = id => {
            this.historyPicker.hidePopover();
            onNavigateSelection(id);
            this.historyButton.focus({preventScroll:true});
        };
        this.setSelectionNavigation({entries:[], currentId:null});
        element("one").addEventListener("click", () => {
            this.labelPicker.panel.hidePopover();
            if (this.selected) onOpenFeature(this.selected.index);
        }, {signal});
        this.find.addEventListener("input", () => { this.firstRow = 0; this.render(); }, {signal});
        this.range.addEventListener("change", () => {
            if (this.plotPanel.values.hidden) this.plotAllFeatures = this.range.value === "all";
            this.firstRow = this.range.value === "all" ? 0 : Number(this.range.value);
            this.render();
        }, {signal});
        for (const [control, connected] of [[this.points,false], [this.connected,true]]) {
            control.addEventListener("click", () => { this.wantConnected = connected; this.render(); }, {signal});
        }
        this.zoomButton.addEventListener("click", () => this.#zoom(), {signal});
        this.jumpButton.addEventListener("click", () => this.#jumpView(), {signal});
        documentContext.querySelector("#close-vector-time-series").addEventListener("click", () => this.close({moveFocus:true}), {signal});
        documentContext.addEventListener("keydown", event => {
            if (event.key !== "Escape" || !this.active || !this.panel.contains(documentContext.activeElement)) return;
            event.preventDefault();
            event.stopPropagation();
            this.close({moveFocus:true});
        }, {signal});
        this.render();
    }

    /** Open the comparison and move keyboard focus to its title. @return {void} */
    open() {
        this.onVisibilityChange(true, false);
        this.setActive(true);
        this.heading.focus({preventScroll:true});
    }

    /** Close the comparison, retaining its choices for reopening.
     * @param {{moveFocus?:boolean}} [options] Whether to move focus back to the map. @return {void}
     */
    close({moveFocus = false} = {}) {
        this.setActive(false);
        this.onVisibilityChange(false, moveFocus);
    }

    /** Draw the foreground comparison or release its hidden charts and pending navigation.
     * @param {boolean} active Whether Compare features is visible. @return {void}
     */
    setActive(active) {
        if (this.active === active) return;
        this.active = active;
        if (active) this.display = null;
        else {
            this.#cancelZoom();
            for (const [popover] of this.popovers) {
                if (popover.matches(":popover-open")) popover.hidePopover();
            }
        }
        this.render();
    }

    /** Show the map selections the inspector can restore.
     * @param {{entries:readonly {id:number,label:string}[],currentId:number|null}} navigation Inspector-owned history, newest first.
     * @return {void}
     */
    setSelectionNavigation({entries, currentId}) {
        this.historyButton.disabled = entries.length < 2;
        this.historyList.replaceChildren();
        for (const entry of entries) {
            const button = this.doc.createElement("button");
            button.type = "button";
            button.textContent = entry.label;
            button.setAttribute("aria-current", String(entry.id === currentId));
            button.addEventListener("click", () => this.restoreHistory(entry.id));
            this.historyList.append(button);
        }
    }

    /** Retain the original observations and invalidate only data derived from that selection.
     * @param {import("./inspection-observation.js").VectorInspectionSample} sample Inspector snapshot.
     * @param {import("./inspection-observation.js").VectorInspectionUpdate} [update="inspection"] Rename or history restoration hint.
     * @return {void}
     * @throws {TypeError} If the inspection state or message is invalid.
     */
    setSample(sample, update = "inspection") {
        if (!["loading","ready","empty","invalidated","interrupted"].includes(sample?.state) || typeof sample.message !== "string") {
            throw new TypeError("Invalid vector inspection sample.");
        }
        this.#cancelZoom();
        this.observations = sample.observations;
        this.sampleState = sample.state;
        this.sampleMessage = sample.message;
        this.failedLayers = sample.failedLayers ?? 0;
        if (update !== "labels") {
            this.selected = update === "inspection" ? null : {index:update.featureIndex, field:null};
            this.find.value = "";
            this.fields.search.value = "";
            this.firstRow = 0;
            this.plotAllFeatures = false;
        }
        this.fieldSummary = null;
        this.ordered = null;
        this.display = null;
        this.labels = null;
        this.render(update !== "inspection");
    }

    /**
     * Draw only the active result view. Orders and source display metadata are reused across pages.
     * Numeric table searches match published row numbers without searching the WMS layer prefix.
     * @param {boolean} [followSelected=false] Show the page containing the current observation after an explicit jump or sort.
     * @return {void}
     */
    render(followSelected = false) {
        const count = this.observations.length;
        const ready = this.sampleState === "ready" || this.sampleState === "interrupted";
        const identity = vectorTimeSeriesPresentation(this.observations, this.settings.yFields);
        const total = count.toLocaleString() + (count === 1 ? " selected feature" : " selected features");
        this.source.textContent = identity?.context ?? "";
        this.count.textContent = identity ? total : "";
        this.context.title = identity ? identity.context + " · " + total : "";
        this.onPresentationChange(identity ? {label:identity.label, title:identity.title} : null);
        this.status.textContent = ready ? "" : this.sampleMessage;
        if (!this.active || !ready) {
            this.plots.clear(this.active && this.sampleState === "loading");
            this.values.clear();
            this.selection.hidden = true;
            this.xPicker.trigger.disabled = this.fieldButton.disabled = true;
            this.rangeLabel.hidden = true;
            return;
        }
        this.fieldSummary ??= summarizeVectorTimeSeriesFields(this.observations);
        const {xFields, numericFields} = this.fieldSummary;
        if (!this.initialFields && numericFields.length) {
            const date = xFields.find(f => f.count === count && /^(year|survey_year|date|survey_date)$/i.test(f.name));
            this.settings.xField = date?.name ?? null;
            const measure = numericFields.find(f => f.name !== date?.name && !/^(id|fid|objectid)$/i.test(f.name));
            this.settings.yFields = [(measure ?? numericFields[0]).name];
            this.initialFields = true;
        }
        this.labels ??= comparisonFeatureLabels(this.observations, this.labelField);
        this.display ??= comparisonFieldDisplay(this.observations, this.getFieldDisplay);
        const {xField, yFields, direction} = this.settings;
        this.ordered ??= orderComparisonRows(this.observations, this.settings, this.labels);
        this.xPicker.update(xFields, xField);
        this.labelPicker.update(xFields, this.labelField);
        this.fields.update(new Map(numericFields.map(({name, count, total}) =>
            [name, count === total ? "" : count + " of " + total])), yFields);
        this.xPicker.trigger.disabled = !count;
        this.fieldButton.disabled = !numericFields.length && !yFields.length;
        this.xPicker.trigger.textContent = xField ? this.display.fieldLabel(xField) : "Feature order";
        this.fieldButton.textContent = yFields.length ? this.display.fieldLabel(yFields[0]) + (yFields.length > 1 ? " +" + (yFields.length - 1) : "") : "Choose fields";
        this.fieldButton.title = yFields.map(field => this.display.fieldLabel(field)).join(", ");
        const showPlot = this.plotPanel.values.hidden;
        const compactPlot = showPlot && this.shortWindow?.matches;
        this.panel.classList.toggle("compact-comparison", Boolean(compactPlot));
        this.styleRow.hidden = !showPlot;
        const canConnect = xField !== null && this.ordered.xScale === "numeric";
        if (!canConnect) this.wantConnected = false;
        this.connected.disabled = !canConnect;
        this.connected.title = canConnect ? "" : "Choose a numeric X axis to connect points.";
        this.points.setAttribute("aria-pressed", String(!this.wantConnected));
        this.connected.setAttribute("aria-pressed", String(this.wantConnected));

        let ordered = this.ordered;
        const query = this.find.value.trim().toLocaleLowerCase();
        if (!showPlot && query) {
            const numericQuery = /^-?\d+$/.test(query);
            ordered = {...ordered, orderedRows:ordered.orderedRows.filter(({observation, sourceIndex}) => {
                const id = numericQuery ? observation.publishedRowNumber ?? observation.featureId : observation.featureId;
                return [this.labels[sourceIndex], String(id ?? ""), observation.layerLabel]
                    .some(value => value.toLocaleLowerCase().includes(query));
            })};
        }
        const visibleCount = ordered.orderedRows.length;
        const first = this.firstRow < visibleCount ? this.firstRow : 0;
        const page = buildComparisonPage(ordered, {yFields:showPlot ? yFields : []},
            showPlot && this.plotAllFeatures ? null : first, followSelected ? this.selected?.index ?? null : null);
        if (page.start !== null) this.firstRow = page.start;
        this.rangeLabel.hidden = visibleCount <= FEATURES_PER_PAGE;
        fillFeatureRanges(this.range, visibleCount, page.start, showPlot);

        if (showPlot) {
            this.values.clear();
            this.plots.render({plots:page.plots, observations:this.observations, xScale:page.xScale,
                rangeCount:page.rows.length, compactPlot,
                xLabel:xField === null ? "Feature order" : this.display.fieldLabel(xField),
                connected:this.wantConnected, descending:direction === "descending", width:this.plotPanel.width || undefined,
                labelFeature:(_observation, index) => this.labels[index], ...this.display});
            if (!yFields.length) this.status.textContent = numericFields.length ? "Choose a Y axis field to plot." : "These features have no numeric fields.";
        } else {
            this.plots.clear();
            this.values.render(page.rows, this.labels, this.labelField, this.settings, this.display);
            this.found.textContent = visibleCount.toLocaleString() + (visibleCount === 1 ? " feature" : " features");
            if (query && !visibleCount) this.status.textContent = "No matching features.";
        }
        if (this.sampleState === "interrupted") this.status.textContent = [this.sampleMessage, this.status.textContent].filter(Boolean).join(" ");
        if (this.failedLayers) this.status.textContent = [this.status.textContent,
            this.failedLayers + (this.failedLayers === 1 ? " layer could not be inspected." : " layers could not be inspected.")].filter(Boolean).join(" ");
        this.#showReading();
    }

    /** Set the inspected observation without requesting a camera movement or changing the comparison view.
     * @param {number} index Original observation position. @param {string|null} field Inspected Y measurement.
     * @return {void}
     */
    #select(index, field) {
        if (this.selected?.index !== index) {
            this.#cancelZoom();
            if (this.observations[index].focus === null && this.prepareFeatureFocus) {
                const request = new AbortController();
                const target = this.prepareFeatureFocus(index, request.signal).catch(() => null);
                this.preparation = {request, target};
            }
        }
        this.selected = {index, field};
        this.onFeatureSelect(index);
        this.#showReading();
    }

    /** Keep zoom visible and explain how to pick a feature, or display its identity and exact readings. @return {void} */
    #showReading() {
        if (this.plotPanel.values.hidden) {
            this.plots.showFeatureReading(this.selection, this.selected?.field ?? null,
                this.selected?.index ?? null, this.zoomRequest !== null);
        } else if (this.selection.parentElement !== this.plotPanel.values) {
            this.plotPanel.values.append(this.selection);
        }
        this.selection.hidden = !this.observations.length;
        this.selectionHint.hidden = Boolean(this.selected);
        this.selectedFeatureHeading.hidden = this.readings.hidden = this.jumpButton.hidden = !this.selected;
        this.zoomButton.disabled = !this.selected || this.zoomRequest !== null;
        this.locationMessage.textContent = this.zoomMessage;
        if (!this.selected) {
            this.selectionHint.textContent = this.plotPanel.values.hidden
                ? "Select a point to inspect a feature." : "Select a row to inspect a feature.";
            this.plots.select(null);
            return;
        }
        const {index, field} = this.selected;
        const observation = this.observations[index];
        const {xField, yFields} = this.settings;
        const measure = yFields.includes(field) ? field : yFields[0];
        this.labelPicker.trigger.textContent = this.labels[index];
        this.labelPicker.trigger.setAttribute("aria-label", this.labels[index] + " · Label features by");
        this.readings.replaceChildren();
        const readings = [];
        if (xField === null) readings.push(["Feature order", String(index + 1)]);
        else readings.push([this.display.fieldName(observation, xField), this.display.formatValue(observation, xField, observation.properties[xField])]);
        if (measure !== undefined && measure !== xField) {
            const value = observation.properties[measure];
            readings.push([this.display.fieldName(observation, measure), this.display.formatValue(observation, measure,
                isNumericFeatureValue(value) ? value : null)]);
        }
        for (const [name, value] of readings) {
            const pair = this.doc.createElement("div");
            const term = this.doc.createElement("dt"), reading = this.doc.createElement("dd");
            term.textContent = name;
            reading.textContent = value;
            pair.append(term, reading);
            this.readings.append(pair);
        }
        this.jumpButton.textContent = this.plotPanel.values.hidden ? "Show in table" : "Show on plot";
        const canPlot = (xField === null || isOrderableValue(observation.properties[xField])) &&
            yFields.some(name => isNumericFeatureValue(observation.properties[name]));
        this.jumpButton.disabled = !this.plotPanel.values.hidden && !canPlot;
        this.jumpButton.title = this.jumpButton.disabled ? "This feature has no point for the chosen axes." : "";
        this.plots.select(index);
        this.values.highlight(index, measure);
    }

    /** Reveal the same original observation in the other view, including across search results and pages. @return {void} */
    #jumpView() {
        if (!this.selected) return;
        const {index, field} = this.selected;
        const values = this.plotPanel.values.hidden;
        if (values) this.find.value = "";
        this.plotPanel.showValues(values);
        this.render(true);
        if (values) this.values.focus(index);
        else this.plots.focusSelected(index, field);
    }

    /** Cancel a pending feature bounds lookup when its result can no longer be used. @return {void} */
    #cancelZoom() {
        this.preparation?.request.abort();
        this.preparation = null;
        this.zoomRequest?.abort();
        this.zoomRequest = null;
        this.zoomMessage = "";
    }

    /** Fit the selected feature on the main map while keeping the dock, point and scroll position.
     * @return {Promise<void>} Resolves after presenting the outcome for the still-selected feature.
     */
    async #zoom() {
        if (!this.selected || this.zoomRequest) return;
        const {index} = this.selected;
        const request = new AbortController();
        this.zoomRequest = request;
        const waiting = setTimeout(() => {
            if (request.signal.aborted) return;
            this.zoomMessage = "Locating feature…";
            this.#showReading();
        }, 220);
        let moved = false;
        try {
            const focus = this.preparation ? await this.preparation.target : this.observations[index].focus;
            if (!request.signal.aborted) moved = await this.onFeatureZoom(focus, index, request.signal);
        } catch {
            // A failed extent read is local to this feature. The user can retry it.
        }
        clearTimeout(waiting);
        if (request.signal.aborted) return;
        this.zoomRequest = null;
        this.zoomMessage = moved ? "" : "Feature location is unavailable.";
        this.#showReading();
    }

    /** Release the comparison's active view, event listeners and pending bounds and layer reads. @return {void} */
    destroy() {
        this.#cancelZoom();
        this.abort.abort();
        this.plotPanel.destroy();
        this.fields.destroy();
        this.plots.destroy();
        this.onPresentationChange(null);
        this.onVisibilityChange(false, false);
    }
}

/** Controls and chart presentation for raster formula series. */
import { formatSeriesNumber } from "../charts/series-chart.js";
import { formatRasterLabelWithUnit, formatRasterUnit, formatRasterValue } from "./value-format.js";
import { createStatisticSwatch, RasterSeriesPlotsView, STATISTIC_STYLES } from "./series-plots-view.js";
import { RasterComparisonView, RESULT_STATES as STATES } from "./series-comparison.js";
import { observationVariableLabel } from "../observation-period.js";
import { TemporalPeriodView } from "../temporal-period-view.js";
import { describeTemporalPeriod } from "../temporal-period.js";

const INTERVAL = ["min", "mean", "max"];
const PICKER = {pixel: "Pixel value", min: "Minimum", mean: "Mean", max: "Maximum",
    stdev: "Standard deviation", range: "Range", percent: "Percent above 10"};

/** Preserve focus and avoid rewriting unchanged panel visibility on progress updates.
 * @param {HTMLElement} element Panel or control.
 * @param {boolean} visible Whether to display it.
 * @return {void}
 */
function show(element, visible) {
    if (element.hidden !== !visible) element.hidden = !visible;
}

/** Reflect the current choice on a toggle button without repeating announcements.
 * @param {HTMLButtonElement} button View or statistic option.
 * @param {boolean} selected Whether the choice is active.
 * @return {void}
 */
function press(button, selected) {
    if (button.getAttribute("aria-pressed") !== String(selected)) button.setAttribute("aria-pressed", String(selected));
}

/** Update a result caption only when its displayed text changes.
 * @param {HTMLElement} element Caption or control. @param {string} text Display text. @return {void}
 */
function setCaption(element, text) {
    if (element.textContent !== text) element.textContent = text;
}

/**
 * @typedef {Object} SeriesValueRow
 * @property {string} key Retained map layer or observation identity.
 * @property {string} label Full raster name.
 * @property {number} [xValue] UTC timestamp in milliseconds for a temporal observation.
 * @property {string|null} [method] Precision of a sampling-box mean.
 * @property {string} statisticLabel Statistic name for the values table.
 * @property {string} state Value, pending or failure state from the owner.
 * @property {number|null} value Numeric approximation used for ordinary axes.
 * @property {string|null} [valueType] Scalar type supplied with the exact result.
 * @property {string|null} rawValue Exact scalar representation.
 * @property {string} [unit] Returned unit.
 * @property {string} [errorMessage] Per-raster status or error explanation.
 * @property {boolean} [cached] Whether the value came from a completed cached calculation.
 */

/**
 * @typedef {Object} SeriesStatistic
 * @property {string} [preset] Built-in statistic matching the expression in stack mode.
 * @property {number} id Stable formula identity.
 * @property {string} label Editable statistic name.
 * @property {string} expression Formula over the current raster.
 * @property {import("../sampling-box-statistics.js").BoxStatistic} [preview] Built-in statistic eligible for a box preview.
 * @property {boolean} visible Whether to plot the statistic.
 * @property {number} plotId Assigned plot identity.
 * @property {number} styleIndex Stable line/marker identity.
 * @property {string} [color] User-selected CSS hex color; absent uses its default statistic style.
 * @property {SeriesValueRow[]} rows One row per requested raster or returned temporal observation, including unavailable values.
 * @property {SeriesValueRow[]|null} previousRows Retained values for replacement calculations.
 */

/**
 * @typedef {Object} SeriesPlot
 * @property {number} id Stable identity for assignments, settings and retained controls.
 * @property {number} displayNumber Plot number shown in the UI.
 * @property {"linear"|"log"} scale Y-axis scale.
 * @property {[number,number]|null} bounds Custom Y bounds, or null for automatic bounds.
 * @property {[number,number]|null} xBounds Custom UTC bounds, or null for automatic bounds.
 * @property {number} [pointSize] Point size in pixels.
 * @property {number} [xTickCount] Requested X-axis tick count.
 * @property {number} [yTickCount] Requested Y-axis tick count.
 * @property {number} [axisFontSize] Axis font size in pixels.
 */

/**
 * @typedef {Object} SeriesPresentation
 * @property {boolean} styleEditingEnabled Whether chart geometry, colors, sizes and tick counts may be edited.
 * @property {boolean} active Whether the panel is open.
 * @property {{key:string,label:string,selected:boolean,hasSnapshot?:boolean,temporalDatasetKey?:string,rangeSelected?:boolean,analysisRestriction?:string}[]} sources Named snapshot choices and temporal-range actions.
 * @property {SeriesValueRow[]} rows Current ordered values for the table.
 * @property {SeriesValueRow[]|null} previousRows Retained values for pending replacements.
 * @property {string} message Progress, guidance or result summary.
 * @property {boolean} busy Whether calculations are running.
 * @property {{completed?:number|null,total?:number|null,unit?:string|null}|null} [workProgress] Measured work for a single raster or temporal calculation.
 * @property {"line"|"scatter"|"bar"} chartType Plot geometry.
 * @property {boolean} canDownload Whether current values can be exported.
 * @property {{formulas:SeriesStatistic[],sources:object[],areaChoice:string,area:object|null,areaLabel:string,hasErrors:boolean,recoverable:boolean}} area Selected scope and retry/recovery availability.
 * @property {SeriesStatistic[]} statistics Statistic presentation.
 * @property {SeriesPlot[]} plots Display numbers and settings in plot order.
 * @property {"forward"|"reverse"} direction Display direction; temporal data and CSV retain observation order.
 * @property {boolean} showingPrevious Whether plots use retained results.
 * @property {{longitude:number,latitude:number}|null} [pixelPoint] Captured point for pixel statistics.
 * @property {{longitude:number,latitude:number}|null} [lastClick] Most recent valid point for the box shortcut.
 * @property {number} [boxWidthKm] Width of the box to center on the last click.
 * @property {number[]|null} [resultBounds] Geographic extent of the result source when supplied.
 * @property {Object|null} [temporal] Dataset, variable and period controls; absent for ordinary raster layers.
 */

/** Display Raster series without accessing map, renderer or request state. */
export class RasterSeriesView {
    /**
     * Find the plot's existing markup.
     * @param {Document} [documentContext=document] Owning browser document.
     * @param {Object} [options] Presentation callbacks.
     * @param {(context:{source:string,scope:string,usesSamplingBox:boolean})=>void} [options.onContextChange] Display-only source, area and box-control context.
     * @param {import("./series-locator.js").RasterResultLocator} [options.locator] Optional geographic thumbnail for a single result.
     */
    constructor(documentContext = document, { onContextChange = () => {}, locator } = {}) {
        this.document = documentContext;
        this.onContextChange = onContextChange;
        this.locator = locator;
        this.root = documentContext.querySelector("#raster-series");
        this.status = documentContext.querySelector("#raster-series-status");
        this.ranges = documentContext.querySelector("#raster-series-ranges");
        this.results = documentContext.querySelector("#raster-series-results");
        this.plots = documentContext.querySelector("#raster-series-plots");
        this.plotArea = documentContext.querySelector("#raster-series-plot-area");
        this.plotHeading = documentContext.querySelector("#raster-series-plot-heading");
        this.plotTitle = documentContext.querySelector("#raster-series-plot-title");
        this.plotContext = documentContext.querySelector("#raster-series-plot-context");
        this.plotProgress = documentContext.querySelector("#raster-series-plot-progress");
        this.plotProgressDetail = documentContext.querySelector("#raster-series-plot-progress-detail");
        this.plotProgressBar = documentContext.querySelector("#raster-series-plot-progress-bar");
        this.addPlot = documentContext.querySelector("#raster-series-add-plot");
        this.chartToolbar = documentContext.querySelector("#raster-series-chart-toolbar");
        this.chartStyle = documentContext.querySelector("#raster-series-chart-style");
        this.chartSettings = documentContext.querySelector("#raster-series-data-settings");
        this.chartNote = documentContext.querySelector("#raster-series-chart-note");
        this.table = documentContext.querySelector("#raster-series-table-body");
        this.values = documentContext.querySelector("#raster-series-values");
        this.valueCaption = documentContext.querySelector("#raster-series-value-caption");
        this.download = documentContext.querySelector("#raster-series-download");
        this.sourceSignature = null;
        this.areaChoices = ["point", "selection", "vector"].map(choice => [choice, documentContext.querySelector("#raster-series-pick-" + choice)]);
        this.formulaRows = documentContext.querySelector("#raster-series-formulas");
        /** @type {Map<number, HTMLDivElement>} Retained editor nodes owned by this view. */
        this.formulaNodes = new Map();
        this.frame = null;
        this.pendingState = null;
        this.valuesSelected = false;
        this.fullPrecision = false;
        this.plotSelected = false;
        this.markers = INTERVAL.map(key => documentContext.querySelector("#series-show-" + key));
        this.highest = false;
        this.comparison = new RasterComparisonView(documentContext);
        this.summaryButton = documentContext.querySelector("#raster-series-summary-button");
        this.resultButton = documentContext.querySelector("#raster-series-result-button");
        this.valuesButton = documentContext.querySelector("#raster-series-values-button");
        this.reading = documentContext.querySelector("#raster-series-reading");
        this.measureChoice = documentContext.querySelector("#raster-series-selected-statistic");
        for (const button of [this.resultButton, this.valuesButton, this.summaryButton]) {
            button.addEventListener("click", () => {
                this.valuesSelected = button === this.valuesButton;
                this.plotSelected = button === this.resultButton && !this.summaryButton.hidden;
                if (this.snapshot?.active) this.draw(this.snapshot);
            });
        }
        this.measureChoice.addEventListener("change", () => {
            this.selectedStatisticId = Number(this.measureChoice.value);
            if (this.snapshot?.active) this.draw(this.snapshot);
        });
        this.resizeObserver = new this.document.defaultView.ResizeObserver(entries => {
            const width = entries[0].contentRect.width;
            if (width === this.width) return;
            this.width = width;
            if (this.snapshot) this.render(this.snapshot);
        });
        this.resizeObserver.observe(this.root);
    }

    /** Find a control belonging to this statistics panel.
     * @param {string} name Panel ID suffix.
     * @return {HTMLElement} Existing control.
     */
    control(name) { return this.document.querySelector("#raster-series-" + name); }

    /** Explain why the requested comparison cannot start.
     * @param {string} text Recovery instruction, or empty to clear it.
     * @return {void}
     */
    choiceError(text) {
        setCaption(this.control("choice-error"), text);
        show(this.control("choice-error"), !!text);
    }

    /** Place Statistics beside the map unless the user chose the wider bottom dock.
     * @param {boolean} below Use the space below the map on desktop.
     * @return {void}
     */
    setDockBelow(below) {
        this.root.classList.toggle("series-below", below);
        this.control("dock-side").textContent = below ? "Dock right" : "Dock below map";
    }

    /** Bind dock placement, comparisons, range markers and editing pages without changing the sample.
     * @return {void}
     */
    bindComparison() {
        const preference = "eolab.statistics.dock";
        let storage;
        try {
            storage = this.document.defaultView.localStorage;
            this.setDockBelow(storage?.getItem(preference) === "below");
        } catch {
            this.setDockBelow(false);
        }
        this.control("dock-side").addEventListener("click", () => {
            const below = !this.root.classList.contains("series-below");
            this.setDockBelow(below);
            try {
                storage?.setItem(preference, below ? "below" : "right");
            } catch { /* Keep the chosen placement for this visit when storage is blocked. */ }
        });
        this.control("precision").addEventListener("click", () => {
            this.fullPrecision = !this.fullPrecision;
            this.draw(this.snapshot);
        });
        this.control("sort").addEventListener("click", () => {
            this.highest = !this.highest;
            this.draw(this.snapshot);
        });
        this.control("range-box").addEventListener("click", () => {
            this.selectArea("selection");
            if (this.snapshot.area.areaChoice === "selection") this.control("pick-selection").focus();
        });
        for (const marker of this.markers) marker.addEventListener("change", () => this.draw(this.snapshot));
        this.document.querySelector("#series-show-range").addEventListener("change", event => {
            const ids = this.snapshot.statistics.filter(s => s.preset !== "range").map(s => s.id);
            this.actions.onChooseStatistics(event.target.checked ? [...ids, "range"] : ids);
        });
        this.control("edit").addEventListener("click", () => {
            this.choiceError("");
            if (this.snapshot.area.areaChoice !== "point") {
                this.editStatistics();
                return;
            }
            this.editingPlot = false;
            show(this.control("summary-page"), false);
            show(this.control("area-page"), true);
            const box = this.control("edit-selection");
            (box.disabled ? this.control("edit-vector") : box).focus();
        });
        for (const choice of ["selection", "vector"]) {
            this.control("edit-" + choice).addEventListener("click", () => {
                this.selectArea(choice);
                if (this.snapshot.area.areaChoice !== choice) {
                    this.closeEditor();
                    return;
                }
                show(this.control("area-page"), false);
                this.editStatistics();
            });
        }
        this.control("cancel-area").addEventListener("click", () => this.closeEditor());
        this.control("options").addEventListener("click", () => this.openEditor(true));
        this.document.querySelector("#series-editor-done").addEventListener("click", () => this.closeEditor());
        this.root.addEventListener("keydown", event => {
            if (event.key === "Escape" && this.control("summary-page").hidden) {
                event.preventDefault();
                event.stopPropagation();
                this.closeEditor();
            }
        });
    }

    /** Open a sampling box as a table and reset range markers only on an explicit area choice.
     * @param {"point"|"selection"|"vector"} choice Selected sample area.
     * @return {void}
     */
    selectArea(choice) {
        const error = this.actions.onArea(choice);
        if (error === "boundary") {
            this.choiceError("The box reaches a pole or crosses the date line. Click farther from the boundary.");
            return;
        }
        this.choiceError(error === "limit"
            ? "A range needs Minimum, Mean and Maximum. Use Edit statistics to make room for them." : "");
        if (!this.snapshot.temporal) {
            this.valuesSelected = choice === "selection";
            this.plotSelected = false;
            this.fullPrecision = false;
            for (const marker of this.markers) marker.checked = true;
        }
    }

    /** Replace the result with either the plot controls or the live formula editor.
     * @param {boolean} plot True for plot options, false for editable calculations.
     * @return {void}
     */
    openEditor(plot) {
        this.editingPlot = plot;
        show(this.control("summary-page"), false);
        show(this.control("picker-page"), false);
        show(this.control("editor-page"), true);
        show(this.control("statistics"), !plot);
        show(this.chartSettings, plot);
        setCaption(this.document.querySelector("#series-editor-title"), plot ? "Plot options" : "Edit formulas");
        this.document.querySelector("#series-editor-done").focus();
    }

    /** Return to the original comparison with focus on the action that opened the page.
     * @return {void}
     */
    closeEditor() {
        show(this.control("area-page"), false);
        show(this.control("picker-page"), false);
        show(this.control("editor-page"), false);
        show(this.control("summary-page"), true);
        this.control(this.editingPlot ? "options" : "edit").focus();
    }

    /** Stage area statistics until Apply or Edit formulas. Temporal series edit formulas directly.
     * Cancel keeps the current result and requests intact.
     * @return {void}
     */
    editStatistics() {
        if (this.snapshot.temporal) {
            this.openEditor(false);
            return;
        }
        this.editingPlot = false;
        const list = this.document.querySelector("#series-choices");
        const apply = this.document.querySelector("#series-apply-choice");
        const formulas = this.document.querySelector("#series-formula-page");
        const stats = this.snapshot.statistics;
        const choices = new Map();
        for (const [key, caption] of Object.entries(PICKER)) {
            const selected = stats.find(s => s.preset === key);
            choices.set(selected?.id ?? key, selected?.label || caption);
        }
        for (const stat of stats) if (!choices.has(stat.id)) choices.set(stat.id, stat.label || stat.expression || "Custom statistic");
        const inputs = new Map();
        /** Enable both actions for one to five statistics and prevent a sixth choice.
         * @return {void}
         */
        const update = () => {
            const count = [...inputs.values()].filter(input => input.checked).length;
            setCaption(this.document.querySelector("#series-choice-count"), count + " of 5 selected");
            apply.disabled = !count;
            formulas.disabled = !count;
            for (const input of inputs.values()) input.disabled = !input.checked && count >= 5;
        };
        list.replaceChildren();
        for (const [key, caption] of choices) {
            const label = this.document.createElement("label");
            const input = this.document.createElement("input");
            input.type = "checkbox";
            input.checked = typeof key === "number";
            input.addEventListener("change", update);
            inputs.set(key, input);
            const text = this.document.createElement("span");
            text.textContent = caption;
            label.append(input, text);
            if (key === "pixel" || stats.find(stat => stat.id === key)?.preset === "pixel") {
                const detail = this.document.createElement("small");
                detail.textContent = "At the last click";
                label.append(detail);
            }
            list.append(label);
        }
        update();
        /** Apply the checked formula IDs and new presets together and show all range markers.
         * @return {void}
         */
        const applyChoices = () => {
            const chosen = [...inputs].filter(([, input]) => input.checked).map(([key]) => key);
            this.actions.onChooseStatistics(chosen);
            for (const marker of this.markers) marker.checked = true;
        };
        formulas.onclick = () => {
            const changed = [...inputs].some(([key, input]) => input.checked !== (typeof key === "number"));
            if (changed) applyChoices();
            this.openEditor(false);
        };
        this.document.querySelector("#series-cancel-choice").onclick = () => this.closeEditor();
        apply.onclick = () => {
            applyChoices();
            this.closeEditor();
        };
        show(this.control("summary-page"), false);
        show(this.control("picker-page"), true);
        [...inputs.values()].find(input => !input.disabled).focus();
    }

    /** Show the current area, available shortcuts and comparison using the same rows as CSV and plots.
     * @param {SeriesPresentation} state Current results and area.
     * @param {boolean} summary Show the compact visual comparison.
     * @param {boolean} matrix Show the compact statistics table.
     * @param {SeriesStatistic[]} range Minimum, mean and maximum in that order, or an empty list.
     * @return {void}
     */
    renderComparison(state, summary, matrix, range) {
        const point = state.area.areaChoice === "point";
        const areaBox = state.area.area?.samplingBox;
        const position = point ? state.lastClick : areaBox?.center;
        setCaption(this.control("location"), position ?
            Math.abs(position.latitude).toFixed(4) + "° " + (position.latitude < 0 ? "S" : "N") + ", " +
            Math.abs(position.longitude).toFixed(4) + "° " + (position.longitude < 0 ? "W" : "E") : "");
        const total = state.statistics[0].rows.length;
        const stack = !state.temporal && total > 1;
        const shortcut = point && !!state.lastClick && total > 0 && !this.control("pick-selection").disabled &&
            !this.valuesSelected && !this.plotSelected;
        const stat = state.statistics.find(s => s.id === this.selectedStatisticId) ?? state.statistics[0];
        const intervals = summary && range.length > 0;
        const markers = this.markers.map(marker => marker.checked);
        if (intervals) {
            const onlyOne = markers.filter(Boolean).length === 1;
            for (const marker of this.markers) {
                const disabled = onlyOne && marker.checked;
                if (marker.disabled !== disabled) marker.disabled = disabled;
            }
        }
        show(this.control("measures"), shortcut || intervals || (summary && state.statistics.length === 1));
        show(this.control("range-box"), shortcut);
        if (shortcut) setCaption(this.control("range-label"), "Range in " + state.boxWidthKm + " km box");
        show(this.control("markers"), intervals);
        setCaption(this.control("current"), intervals ? "Show" : point && state.lastClick ? "Pixel at last click" : stat.label || stat.expression);
        const count = total + (total === 1 ? " visible raster" : " visible rasters");
        setCaption(this.control("count"), stack || intervals ? count + (summary && point ? " · 1 pixel each" : "") : "");
        const values = summary && state.showingPrevious ? stat.previousRows : stat.rows;
        const units = new Set(values.filter(row => row.state === "value").map(row => formatRasterUnit(row.unit, "dimensionless")));
        show(this.control("sort"), summary && !intervals && units.size === 1);
        setCaption(this.control("order-label"), this.highest ? "Layer order" : "Highest first");
        const difference = state.statistics.filter(s => s.preset === "range");
        const differenceInput = this.document.querySelector("#series-show-range");
        show(this.control("range-difference"), this.valuesSelected && range.length > 0 && difference.length <= 1 &&
            (difference.length === 1 || state.statistics.length < 5));
        if (differenceInput.checked !== !!difference.length) differenceInput.checked = !!difference.length;
        const ready = (state.area.area && state.busy) || state.showingPrevious || state.rows.some(row => row.state !== "waiting");
        const scope = areaBox ? "Sampling box · " + areaBox.sideLengthKm + " km wide" : state.area.areaLabel;
        const selection = intervals ? range : [stat];
        const unit = this.comparison.render(!ready ? [] : matrix ? state.statistics : summary ? selection : [], {
            table: matrix, previous: summary && state.showingPrevious, highest: !intervals && this.highest,
            scope, markers: intervals ? markers : null,
        });
        const key = intervals && unit ? "Values in " + unit : matrix ? state.statistics.length + (state.statistics.length === 1 ? " statistic" : " statistics") : "";
        show(this.control("key"), !!key);
        setCaption(this.control("key"), key);
    }

    /** Enable the sampling modes available in this viewer.
     * @param {{rasterValues:boolean,histogramBox:boolean}} access Permitted map actions.
     * @return {void}
     */
    setSamplingAvailability({rasterValues, histogramBox}) {
        this.document.querySelector("#raster-series-pick-point").disabled = !rasterValues;
        this.document.querySelector("#raster-series-pick-selection").disabled = !histogramBox;
        this.control("edit-selection").disabled = !histogramBox;
    }

    /**
     * Connect controls to the series owner.
     * @param {Object} actions User actions.
     * @param {()=>void} actions.onClose Close the plot.
     * @param {(order:string,direction:string)=>void} actions.onOrder Change plot order.
     * @param {(type:string)=>void} actions.onChartType Change line/scatter presentation.
     * @param {()=>void} actions.onDownload Download the current values.
     * @param {(choice:"point"|"selection"|"vector")=>"boundary"|"limit"|undefined} actions.onArea Select the area and report a placement or formula limit.
     * @param {(choices:(number|string)[])=>void} actions.onChooseStatistics Apply retained formula IDs and added presets together.
     * @param {(preset:string)=>void} actions.onAddFormula Add statistic.
     * @param {(id:number,change:{label?:string,expression?:string,threshold?:number})=>void} actions.onEditFormula Update formula, threshold or display name.
     * @param {(id:number)=>void} actions.onRemoveFormula Remove statistic.
     * @param {(id:number,change:{visible?:boolean,plotId?:number,color?:string})=>void} actions.onStatisticDisplay Change visibility or plot assignment.
     * @param {()=>void} actions.onAddPlot Add a linear plot.
     * @param {(id:number)=>void} actions.onRemovePlot Remove a secondary plot.
     * @param {(id:number,change:Object)=>void} actions.onPlotOptions Change one plot's validated axes, point size and font settings.
     * @param {()=>void} actions.onRetry Retry failed sources.
     * @param {()=>void} actions.onCancel Cancel remaining work.
     * @param {()=>void} actions.onRecover Recover uncertain submission.
     * @param {(key:string|null)=>void} actions.onTimeRange Choose a named view or dataset's time range; null restores individual raster choices.
     * @param {(variable:string)=>void} actions.onTemporalVariable Choose its variable.
     * @param {(change:Object)=>void} actions.onTemporalEdit Edit UTC period boundaries.
     * @return {void}
     */
    bind(actions) {
        this.actions = actions;
        this.plotsView = new RasterSeriesPlotsView(this.document, actions);
        this.bindComparison();
        for (const [choice, button] of this.areaChoices) {
            button.addEventListener("click", () => {
                if (!button.disabled) this.selectArea(choice);
            });
        }
        this.document.querySelector("#raster-series-temporal-variable").addEventListener("change", event => actions.onTemporalVariable(event.target.value));
        /** Create a text-only period control element.
         * @param {string} tag HTML tag. @param {string} [text=""] Caption.
         * @param {string} [className=""] CSS class. @return {HTMLElement}
         */
        const element = (tag, text = "", className = "") => {
            const node = this.document.createElement(tag); node.textContent = text; node.className = className; return node;
        };
        /** Associate a caption with one native period field.
         * @param {string} id Unique field ID. @param {string} caption Readable label.
         * @param {HTMLElement} input Native control. @return {HTMLLabelElement}
         */
        const field = (id, caption, input) => {
            input.id = id; const label = element("label", caption); label.htmlFor = id; label.append(input); return label;
        };
        this.period = new TemporalPeriodView({element, field,
            options: (select, choices, value) => this.setOptions(select, choices, value)},
        {onEdit: actions.onTemporalEdit, idPrefix: "raster-series-period", describedBy: "raster-series-status"});
        this.document.querySelector("#raster-series-period").append(this.period.root);
        this.document.querySelector("#close-raster-series").addEventListener("click", actions.onClose);
        const order = this.document.querySelector("#raster-series-order");
        const direction = this.document.querySelector("#raster-series-direction");
        for (const input of [order, direction]) input.addEventListener("change", () => actions.onOrder(order.value, direction.value));
        this.document.querySelector("#raster-series-chart-type").addEventListener("change", event => actions.onChartType(event.target.value));
        this.download.addEventListener("click", actions.onDownload);
        this.document.querySelector("#raster-series-add-formula").addEventListener("change", event => {
            actions.onAddFormula(event.target.value); event.target.value = "";
        });
        this.document.querySelector("#raster-series-write-formula").addEventListener("click", () => {
            this.focusNewFormula = true;
            actions.onAddFormula("custom");
        });
        this.document.querySelector("#raster-series-add-plot").addEventListener("click", actions.onAddPlot);
        for (const [id, action] of [["retry", actions.onRetry],
            ["cancel", actions.onCancel], ["recover", actions.onRecover]]) {
            this.document.querySelector("#raster-series-" + id).addEventListener("click", action);
        }
    }

    /**
     * Schedule the latest presentation for a browser frame, without drawing in a result callback.
     * Multiple updates before that frame replace its pending snapshot. Results
     * remain in the controller; intermediate drawings may be skipped. Closing
     * the panel cancels pending drawing, and reopening supplies current state.
     * @param {SeriesPresentation} state Plot presentation.
     * @return {void}
     */
    render(state) {
        this.snapshot = state;
        const sources = state.sources.filter(source => source.selected);
        this.onContextChange({ source: state.temporal ? state.temporal.item?.properties.title || "Temporal dataset" : sources.length === 1 ? sources[0].label : `${sources.length} selected rasters`,
            scope: state.area.areaLabel || "No sample area selected",
            usesSamplingBox: state.area.areaChoice === "selection" });
        this.pendingState = state;
        if (!state.active) {
            this.locator?.render(null, "");
            if (this.frame !== null) this.document.defaultView.cancelAnimationFrame(this.frame);
            this.frame = null;
            this.pendingState = null;
            return;
        }
        if (this.frame !== null) return;
        this.frame = this.document.defaultView.requestAnimationFrame(() => {
            this.frame = null;
            const latest = this.pendingState;
            this.pendingState = null;
            this.draw(latest);
        });
    }

    /** Update changed controls and figures from one coalesced snapshot.
     * Unchanged presentation leaves existing DOM nodes and attributes intact.
     * One result position shows a scalar and its geographic context. Pending
     * temporal calculations open the plot area with measured progress; completed failures
     * and NoData remain available in the values table without an empty chart.
     * Pending raster comparisons can set up plots before numeric values arrive.
     * Previous-area values remain plotted while replacements are calculated.
     * Time ranges are available for visible temporal layers.
     * @param {SeriesPresentation} state Latest presentation supplied to render().
     * @return {void}
     */
    draw(state) {
        const resultPositions = state.statistics[0].rows.length;
        const singleResult = resultPositions === 1;
        if (this.singleResult !== singleResult) {
            this.singleResult = singleResult;
            this.root.classList.toggle("raster-series-single-result", singleResult);
        }
        const valueCaption = singleResult ? state.statistics[0].rows[0].label : "";
        if (this.valueCaption.textContent !== valueCaption) this.valueCaption.textContent = valueCaption;
        this.renderAreaControls(state);
        this.renderTemporalControls(state.temporal);
        const direction = this.document.querySelector("#raster-series-direction");
        const alphabetical = this.document.querySelector("#raster-series-order").value === "name";
        const labels = state.temporal ? ["Oldest first", "Newest first"] :
            alphabetical ? ["A–Z", "Z–A"] : ["Top first", "Bottom first"];
        for (const [index, option] of Array.from(direction.options ?? []).entries()) {
            if (option.textContent !== labels[index]) option.textContent = labels[index];
        }
        if (this.status.textContent !== state.message) this.status.textContent = state.message;
        const busy = String(state.busy);
        if (this.root.getAttribute("aria-busy") !== busy) this.root.setAttribute("aria-busy", busy);
        const timeRange = Boolean(state.temporal);
        const ranges = state.sources.filter(source => source.temporalDatasetKey);
        const signature = JSON.stringify(ranges.map(({key, label, rangeSelected, analysisRestriction}) =>
            [key, label, rangeSelected, analysisRestriction]));
        if (signature !== this.sourceSignature) {
            this.sourceSignature = signature;
            const focus = this.document.activeElement?.dataset?.rasterKey;
            this.ranges.hidden = !ranges.length;
            this.ranges.replaceChildren(...ranges.map(source => {
                const label = this.document.createElement("label");
                const input = this.document.createElement("input");
                input.type = "checkbox"; input.checked = source.rangeSelected;
                input.disabled = Boolean(source.analysisRestriction);
                input.dataset.rasterKey = source.key;
                input.addEventListener("change", () => this.actions.onTimeRange(input.checked ? source.key : null));
                const caption = this.document.createElement("span");
                caption.textContent = ["Time range", source.label, source.analysisRestriction].filter(Boolean).join(" · ");
                label.append(input, caption);
                return label;
            }));
            if (focus) [...this.ranges.querySelectorAll("input")].find(input => input.dataset.rasterKey === focus)?.focus({preventScroll: true});
        }
        const showingPrevious = state.showingPrevious && !singleResult;
        const hasPlotValues = state.statistics.some(statistic =>
            (showingPrevious ? statistic.previousRows : statistic.rows).some(row => row.state === "value"));
        const hasResultRows = state.rows.some(row => row.state !== "waiting");
        const calculating = this.renderCalculationProgress(state);
        const compact = !timeRange && resultPositions > 1;
        const range = INTERVAL.map(key => state.statistics.find(s => s.preset === key));
        const hasRange = !timeRange && resultPositions > 0 && range.every(Boolean);
        const summary = (compact || hasRange) && !this.valuesSelected && !(compact && this.plotSelected);
        const comparisonTable = (compact || hasRange) && this.valuesSelected &&
            (state.statistics.length > 1 || state.area.areaChoice === "point");
        const matrix = comparisonTable && !this.fullPrecision;
        show(this.control("precision"), comparisonTable && (resultPositions > 3 || this.fullPrecision ||
            state.rows.some(row => row.rawValue?.length > 9)));
        setCaption(this.control("precision"), this.fullPrecision ? "Compact table" : "Full precision");
        const hidePlots = summary || this.valuesSelected || singleResult || !hasPlotValues;
        const preparingComparison = !hasPlotValues && !timeRange && state.busy &&
            Boolean(state.area.area) && resultPositions > 1;
        const noObservations = timeRange && !state.busy && state.canDownload && !resultPositions;
        const hideResults = matrix || summary || (!hasPlotValues && !hasResultRows && !calculating && !preparingComparison && !noObservations);
        if (this.results.hidden !== hideResults) this.results.hidden = hideResults;
        if (this.plots.hidden !== hidePlots) this.plots.hidden = hidePlots;
        const hideAddPlot = singleResult || (!hasPlotValues && !preparingComparison);
        if (this.addPlot.hidden !== hideAddPlot) this.addPlot.hidden = hideAddPlot;
        const hideToolbar = hideAddPlot && !(timeRange && calculating);
        if (this.chartToolbar.hidden !== hideToolbar) this.chartToolbar.hidden = hideToolbar;
        const hideChartStyle = state.styleEditingEnabled === false;
        if (this.chartStyle.hidden !== hideChartStyle) this.chartStyle.hidden = hideChartStyle;
        const hideHeading = this.valuesSelected || (hidePlots && !calculating);
        if (this.plotHeading.hidden !== hideHeading) this.plotHeading.hidden = hideHeading;
        const contextualHeading = Boolean(state.temporal || showingPrevious);
        if (this.plotHeading.classList.contains("visually-hidden") === contextualHeading) {
            this.plotHeading.classList.toggle("visually-hidden", !contextualHeading);
        }
        this.renderPlotHeading(state);
        const hideValues = matrix || !this.valuesSelected || !state.rows.length;
        if (this.values.hidden !== hideValues) this.values.hidden = hideValues;
        const hideSettings = singleResult || (!hasPlotValues && !preparingComparison);
        show(this.control("options"), !hideSettings && !summary && !this.valuesSelected);
        show(this.summaryButton, compact);
        press(this.summaryButton, summary);
        show(this.resultButton, !summary || !compact);
        show(this.control("export"), !summary);
        this.renderComparison(state, summary, matrix, hasRange ? range : []);
        const retainedPlot = showingPrevious && !this.valuesSelected;
        if (this.chartNote.hidden !== !retainedPlot) this.chartNote.hidden = !retainedPlot;
        const chartNote = retainedPlot ? "Previous results · Updating…" : "";
        if (this.chartNote.textContent !== chartNote) this.chartNote.textContent = chartNote;
        const pendingPlot = !hidePlots && this.plotsView.renderPlots(state);
        if (this.plotProgress.classList.contains("is-summary") !== Boolean(pendingPlot)) {
            this.plotProgress.classList.toggle("is-summary", Boolean(pendingPlot));
        }
        this.renderResult(state, singleResult, hasPlotValues, noObservations, summary && hasRange);
        if (!matrix) this.renderValuesTable(state.rows);
        if (this.download.disabled !== !state.canDownload) this.download.disabled = !state.canDownload;
    }

    /** Show the statistic, source, precision and optional location for the selected result.
     * Geometry and result-view choices never submit a calculation.
     * @param {SeriesPresentation} state Current presentation.
     * @param {boolean} single One requested raster or returned observation.
     * @param {boolean} hasPlotValues At least one numerical value is available.
     * @param {boolean} noObservations A completed temporal period returned no rows.
     * @param {boolean} showingRange Whether the summary already shows all three measurements.
     * @return {void}
     */
    renderResult(state, single, hasPlotValues, noObservations, showingRange) {
        /** @param {string} id Result element's ID suffix. @return {HTMLElement} Mounted result element. */
        const find = id => this.document.querySelector("#raster-series-" + id);
        const statistic = state.statistics.find(item => item.id === this.selectedStatisticId) ?? state.statistics[0];
        const name = statistic.label || statistic.expression || "Custom statistic";
        const variable = state.temporal?.item?.properties["cube:variables"]?.[state.temporal.variable];
        const measure = single || state.statistics.length === 1 ? name : "Selected statistics";
        setCaption(find("measure"), single && variable ? measure + " · " + observationVariableLabel(variable, state.temporal.variable) : measure);
        const chooseMeasure = !showingRange && !this.valuesSelected && state.statistics.length > 1 &&
            (single || (!state.temporal && !this.plotSelected));
        const choice = find("measure-choice");
        if (choice.hidden === chooseMeasure) choice.hidden = !chooseMeasure;
        if (chooseMeasure) this.setOptions(this.measureChoice, state.statistics.map(item => ({
            value: String(item.id), label: item.label || item.expression || "Custom statistic"
        })), String(statistic.id));
        const row = single && statistic.rows[0];
        const showReading = Boolean(row && !showingRange && !this.valuesSelected && row.state !== "waiting");
        if (this.reading.hidden === showReading) this.reading.hidden = !showReading;
        if (showReading) {
            const exact = state.area.areaChoice === "point" || row.method === "exact";
            const number = row.state !== "value" ? row.errorMessage || STATES[row.state]
                : exact ? row.rawValue ?? String(row.value) : formatSeriesNumber(row.value);
            setCaption(find("number"), number);
            setCaption(find("unit"), row.state === "value" ? formatRasterUnit(row.unit) : "");
            setCaption(find("method"), exact && row.state === "value" ? "Exact" : row.method === "estimated" ? "Estimated" : "");
            setCaption(find("observation"), row.label);
            if (this.reading.classList.contains("is-message") !== (row.state !== "value")) {
                this.reading.classList.toggle("is-message", row.state !== "value");
            }
        }
        this.locator?.render(showReading ? state : null, statistic.expression);
        setCaption(this.resultButton, state.statistics[0].rows.length > 1 ? "Plot" : "Summary");
        press(this.resultButton, !this.valuesSelected && (this.summaryButton.hidden || this.plotSelected));
        press(this.valuesButton, this.valuesSelected);
        const empty = noObservations ? "No observations in this period."
            : !single && !hasPlotValues && !state.busy && state.rows.length && !this.valuesSelected
                ? "No values to plot. See Table for details." : "";
        setCaption(find("empty"), empty);
        if (find("empty").hidden !== !empty) find("empty").hidden = !empty;
    }

    /** Populate Values on demand, including every row received since it was last displayed.
     * @param {SeriesValueRow[]} rows Latest ordered result values.
     * @return {void}
     */
    renderValuesTable(rows) {
        if (!this.valuesSelected) return;
        const showStatus = rows.some(row => row.state !== "value" || row.errorMessage);
        if (this.values.classList.contains("has-status") !== showStatus) this.values.classList.toggle("has-status", showStatus);
        const tableValues = rows.map(row => [row.label, row.statisticLabel,
            row.state === "value" ? formatRasterValue(row.rawValue ?? formatSeriesNumber(row.value), row.unit) : "-",
            row.errorMessage || (row.state === "value" ? "" : STATES[row.state])]);
        const tableSignature = JSON.stringify(tableValues);
        if (this.tableSignature !== tableSignature) {
            this.tableSignature = tableSignature;
            this.table.replaceChildren();
            for (const values of tableValues) {
                const tr = this.document.createElement("tr");
                for (const value of values) {
                    const cell = this.document.createElement("td"); cell.textContent = value; tr.append(cell);
                }
                this.table.append(tr);
            }
        }
    }

    /** Identify the plotted source, sample area and period beside its legend.
     * Retained previous results keep their last heading while replacements run.
     * Inputs disclosure state never changes this context or starts a calculation.
     * @param {SeriesPresentation} state Current source choices and result ownership.
     * @return {void}
     */
    renderPlotHeading(state) {
        if (state.showingPrevious) {
            if (!this.plotTitle.textContent) this.plotTitle.textContent = "Previous results";
            return;
        }
        const selected = state.sources.filter(source => source.selected);
        const variable = state.temporal?.item?.properties["cube:variables"][state.temporal.variable];
        const title = state.temporal ? observationVariableLabel(variable, state.temporal.variable || "Temporal dataset")
            : selected.length === 1 ? selected[0].label : "Raster comparison";
        const scope = state.area.areaLabel || "No sample area selected";
        const context = state.temporal ? [state.temporal.item?.properties.title, scope, describeTemporalPeriod(state.temporal)].filter(Boolean).join(" · ") : scope;
        if (this.plotTitle.textContent !== title) this.plotTitle.textContent = title;
        if (this.plotContext.textContent !== context) this.plotContext.textContent = context;
    }

    /** Show progress while a temporal calculation runs or a single sampling box awaits its first result.
     * Preparation remains indeterminate until the server supplies measured work.
     * Counts retain the server's unit; block counts are not relabelled as points or used to guess an ETA.
     * @param {SeriesPresentation} state Current calculation and measured progress.
     * @return {boolean} Whether the plot area is displaying calculation progress.
     */
    renderCalculationProgress(state) {
        const waitingForBox = !state.temporal && state.area.area?.kind === "samplingBox" && state.statistics[0].rows.length === 1 &&
            state.rows.every(row => row.state === "waiting");
        const calculating = Boolean(state.busy && (waitingForBox || (state.temporal && state.area.area && !state.temporal.selectionError)));
        if (this.plotProgress.hidden !== !calculating) this.plotProgress.hidden = !calculating;
        const hideStatus = !state.message || (calculating && !this.valuesSelected);
        if (this.status.hidden !== hideStatus) this.status.hidden = hideStatus;
        if (this.plotArea.hidden !== this.valuesSelected) this.plotArea.hidden = this.valuesSelected;
        if (this.plotArea.classList.contains("is-calculating") !== calculating) this.plotArea.classList.toggle("is-calculating", calculating);
        if (!calculating) return false;
        const total = state.workProgress?.total;
        const completed = state.workProgress?.completed ?? 0;
        const detail = state.message;
        if (this.plotProgressDetail.textContent !== detail) this.plotProgressDetail.textContent = detail;
        if (total > 0) {
            for (const [name, value] of [["max", total], ["value", completed]]) {
                if (this.plotProgressBar.getAttribute(name) !== String(value)) this.plotProgressBar.setAttribute(name, String(value));
            }
        } else if (this.plotProgressBar.getAttribute("value") !== null) this.plotProgressBar.removeAttribute("value");
        return true;
    }

    /** Update select choices only when their contents change, preserving focused controls.
     * @param {HTMLSelectElement} select Native choice control.
     * @param {{value:string,label:string}[]} choices Available values and labels.
     * @param {string} value Selected value.
     * @return {void}
     */
    setOptions(select, choices, value) {
        const signature = JSON.stringify(choices);
        if (select.dataset.options !== signature) {
            select.dataset.options = signature;
            select.replaceChildren(...choices.map(choice => {
                const option = this.document.createElement("option"); option.value = choice.value; option.textContent = choice.label; return option;
            }));
        }
        if (select.value !== value) select.value = value;
    }

    /** Show the chosen dataset's variable and period below its direct source action.
     * @param {Object|null|undefined} temporal Current temporal draft, or ordinary-layer mode.
     * @return {void}
     */
    renderTemporalControls(temporal) {
        const controls = this.document.querySelector("#raster-series-temporal");
        if (controls.hidden !== !temporal) controls.hidden = !temporal;
        for (const id of ["order"]) {
            const label = this.document.querySelector("#raster-series-" + id).parentElement;
            if (label.hidden !== !!temporal) label.hidden = !!temporal;
        }
        const heading = this.document.querySelector("#raster-series-value-source"), caption = temporal ? "Time (UTC)" : "Raster";
        if (heading.textContent !== caption) heading.textContent = caption;
        if (!temporal) return;
        this.document.querySelector("#raster-series-temporal-title").textContent = observationVariableLabel(
            temporal.item?.properties["cube:variables"][temporal.variable], temporal.variable || "");
        const variable = this.document.querySelector("#raster-series-temporal-variable");
        variable.parentElement.hidden = !!temporal.variableBound;
        this.setOptions(variable, [{value: "", label: "Choose a variable…"}, ...Object.entries(temporal.item?.properties["cube:variables"] ?? {})
            .map(([value, metadata]) => ({value, label: formatRasterLabelWithUnit(observationVariableLabel(metadata, value), metadata.unit)}))], temporal.variable);
        variable.disabled = !temporal.item;
        this.period.render(temporal, {roundToHour: false});
    }


    /** Update scope, execution actions and compact statistics without losing editor state.
     * @param {SeriesPresentation} state Area-series presentation.
     * @return {void}
     */
    renderAreaControls(state) {
        const area = state.area;
        const signature = area.formulas.map(formula => formula.id).join(",");
        if (this.formulaSignature !== signature) {
            this.formulaSignature = signature;
            const focused = this.document.activeElement;
            const ownedFocus = this.formulaRows.contains(focused);
            const ids = new Set(area.formulas.map(formula => formula.id));
            for (const id of this.formulaNodes.keys()) if (!ids.has(id)) this.formulaNodes.delete(id);
            this.formulaRows.replaceChildren(...state.statistics.map(formula => {
                if (!this.formulaNodes.has(formula.id)) this.formulaNodes.set(formula.id, this.createFormulaRow(formula));
                return this.formulaNodes.get(formula.id);
            }));
            if (this.formulaRows.contains(focused)) focused.focus({ preventScroll: true });
            else if (ownedFocus) this.document.querySelector("#raster-series-add-formula").focus();
            if (this.focusNewFormula) {
                this.focusNewFormula = false;
                this.formulaNodes.get(area.formulas.at(-1).id).querySelector('input[data-field="expression"]').focus();
            }
        }
        for (const row of this.formulaRows.children) {
            const formula = state.statistics.find(item => item.id === Number(row.dataset.formulaId));
            const name = formula.label || formula.expression || "Custom statistic";
            const caption = row.querySelector("span");
            const previousName = caption.textContent;
            if (previousName !== name) caption.textContent = name;
            const swatch = row.querySelector("svg");
            const color = formula.color ?? STATISTIC_STYLES[formula.styleIndex].color;
            if (swatch.dataset.color !== color) {
                swatch.querySelector("line").setAttribute("stroke", color);
                swatch.querySelector("text").setAttribute("fill", color);
                swatch.dataset.color = color;
            }
            const editor = row.querySelector("summary");
            const editLabel = `Edit ${name}`;
            if (editor.getAttribute("aria-label") !== editLabel) editor.setAttribute("aria-label", editLabel);
            const remove = row.querySelector("button");
            if (remove.disabled !== (area.formulas.length === 1)) remove.disabled = area.formulas.length === 1;
            const removeLabel = `Remove ${name}`;
            if (remove.getAttribute("aria-label") !== removeLabel) remove.setAttribute("aria-label", removeLabel);
            for (const input of row.querySelectorAll("input")) {
                if (input.dataset.field === "color") {
                    const locked = state.styleEditingEnabled === false;
                    if (input.disabled !== locked) input.disabled = locked;
                    if (input.parentElement.hidden !== locked) input.parentElement.hidden = locked;
                }
                if (input.dataset.field === "visible") {
                    if (input.checked !== formula.visible) input.checked = formula.visible;
                    const label = `Show ${name} on plot`;
                    if (input.getAttribute("aria-label") !== label) input.setAttribute("aria-label", label);
                } else if (input.dataset.field === "threshold") {
                    const threshold = formula.preview?.percentAbove;
                    input.parentElement.hidden = threshold === undefined;
                    if (input !== this.document.activeElement && threshold !== undefined) input.value = String(threshold);
                } else {
                    const value = input.dataset.field === "color" ? color : formula[input.dataset.field];
                    // Tab can focus the name before the threshold change reaches this frame.
                    const unchangedName = input.dataset.field === "label" && input.value === previousName;
                    if ((input !== this.document.activeElement || unchangedName) && input.value !== value) input.value = value;
                }
            }
            const plot = row.querySelector("select");
            const hideAssignment = state.plots.length === 1;
            if (plot.hidden !== hideAssignment) plot.hidden = hideAssignment;
            const plotsKey = state.plots.map(item => item.id).join(",");
            if (plot.dataset.optionsKey !== plotsKey) {
                plot.dataset.optionsKey = plotsKey;
                plot.replaceChildren(...state.plots.map(item => {
                    const option = this.document.createElement("option"); option.value = String(item.id);
                    option.textContent = `Plot ${item.displayNumber}`; return option;
                }));
            }
            const label = `Plot for ${name}`;
            if (plot.getAttribute("aria-label") !== label) plot.setAttribute("aria-label", label);
            if (plot.value !== String(formula.plotId)) plot.value = String(formula.plotId);
        }
        const vector = this.document.querySelector("#raster-series-vector-area");
        if (vector.hidden !== (area.areaChoice !== "vector")) vector.hidden = area.areaChoice !== "vector";
        const addFormula = this.document.querySelector("#raster-series-add-formula");
        if (addFormula.disabled !== (area.formulas.length >= 5)) addFormula.disabled = area.formulas.length >= 5;
        const writeFormula = this.document.querySelector("#raster-series-write-formula");
        if (writeFormula.disabled !== addFormula.disabled) writeFormula.disabled = addFormula.disabled;
        for (const [choice, button] of this.areaChoices) {
            const pressed = String(choice === area.areaChoice);
            if (button.getAttribute("aria-pressed") !== pressed) button.setAttribute("aria-pressed", pressed);
        }
        const retry = this.document.querySelector("#raster-series-retry");
        const hideRetry = state.busy || !area.hasErrors || area.recoverable;
        if (retry.hidden !== hideRetry) retry.hidden = hideRetry;
        const cancel = this.document.querySelector("#raster-series-cancel");
        const hideCancel = !state.busy && !area.recoverable;
        if (cancel.hidden !== hideCancel) cancel.hidden = hideCancel;
        const recover = this.document.querySelector("#raster-series-recover");
        if (recover.hidden !== !area.recoverable) recover.hidden = !area.recoverable;
    }

    /** Create a retained statistic row with visibility, assignment and a native editor disclosure.
     * Blank custom expressions start expanded; subsequent snapshots leave disclosure state alone.
     * @param {SeriesStatistic} formula Statistic identity and presentation.
     * @return {HTMLDivElement} Row whose input events use the existing owner callbacks.
     */
    createFormulaRow(formula) {
        const row = this.document.createElement("div"); row.className = "raster-series-formula";
        row.dataset.formulaId = String(formula.id);
        const legend = this.document.createElement("label"); legend.className = "raster-series-formula-legend";
        const visible = this.document.createElement("input"); visible.type = "checkbox"; visible.dataset.field = "visible";
        visible.addEventListener("change", () => this.actions.onStatisticDisplay(formula.id, { visible: visible.checked }));
        const name = this.document.createElement("span");
        legend.append(visible, createStatisticSwatch(this.document, formula.styleIndex, formula.color), name);
        for (const event of ["pointerenter", "focusin"]) legend.addEventListener(event, () => this.plotsView.highlightStatistic(formula.id));
        for (const event of ["pointerleave", "focusout"]) legend.addEventListener(event, () => this.plotsView.highlightStatistic(null));
        const plot = this.document.createElement("select"); plot.dataset.field = "plotId";
        plot.addEventListener("change", () => this.actions.onStatisticDisplay(formula.id, { plotId: Number(plot.value) }));
        const editor = this.document.createElement("details"); editor.className = "raster-series-formula-editor";
        editor.open = !formula.expression;
        const summary = this.document.createElement("summary"); summary.textContent = "Edit"; editor.append(summary);
        if (typeof formula.preview === "object") {
            const label = this.document.createElement("label"); label.textContent = "Threshold";
            const input = this.document.createElement("input");
            input.type = "number"; input.step = "any"; input.required = true; input.dataset.field = "threshold";
            input.setAttribute("aria-label", "Threshold");
            input.addEventListener("change", () => {
                if (input.reportValidity()) this.actions.onEditFormula(formula.id, {threshold: input.valueAsNumber});
            });
            label.append(input); editor.append(label);
        }
        for (const [field, label, limit] of [["label", "Statistic name", 80], ["expression", "Formula", 4096]]) {
            const fieldLabel = this.document.createElement("label"); fieldLabel.textContent = label;
            const input = this.document.createElement("input");
            input.dataset.field = field; input.setAttribute("aria-label", label); input.maxLength = limit;
            input.addEventListener("input", () => this.actions.onEditFormula(formula.id, { [field]: input.value }));
            fieldLabel.append(input); editor.append(fieldLabel);
        }
        const colorLabel = this.document.createElement("label"); colorLabel.textContent = "Color";
        const color = this.document.createElement("input"); color.type = "color"; color.dataset.field = "color";
        color.setAttribute("aria-label", "Statistic color");
        color.addEventListener("input", () => this.actions.onStatisticDisplay(formula.id, {color: color.value}));
        colorLabel.append(color); editor.append(colorLabel);
        editor.append(this.document.querySelector("#raster-series-formula-help").content.cloneNode(true));
        const remove = this.document.createElement("button"); remove.type = "button"; remove.textContent = "×";
        remove.className = "summary-text-button";
        remove.addEventListener("click", () => this.actions.onRemoveFormula(formula.id));
        row.append(legend, plot, editor, remove);
        return row;
    }

    /**
     * Download the completed table as a UTF-8 CSV file.
     * @param {string} csv CSV content supplied by the series owner.
     * @return {void}
     */
    downloadCsv(csv) {
        if (!csv) return;
        const url = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8" }));
        const link = this.document.createElement("a");
        link.href = url; link.download = "raster-series.csv";
        link.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
    }
}

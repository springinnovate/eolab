/** Present temporal period and statistic choices inside the existing Models form. */
import { rasterChoiceLabel } from "./raster-input.js";
import { getTemporalStatistics, temporalDatasetKey, temporalSelectionError, captureTemporalReduction, hasWholeHourBoundaries } from "./temporal-inputs.js";
import { TemporalPeriodView } from "../temporal-period-view.js";
import { observationDisplayPeriod, observationLabel, observationMonthLabel, observationVariableLabel } from "../observation-period.js";

/** Format an available observation label without using the browser's timezone.
 * @param {string} time Catalog timestamp.
 * @return {string} Human-readable date and time including UTC.
 */
function formatUtcTime(time) {
    return new Date(time).toLocaleString(undefined, {timeZone: "UTC", dateStyle: "medium", timeStyle: "long"});
}

/** Keep temporal setup fields stable while their availability guidance changes. */
export class TemporalModelInputsView {
    /** Build source and statistic groups for the owning Models form.
     * @param {Object} helpers Existing Models presentation helpers.
     * @param {(tag:string,text?:string,className?:string)=>HTMLElement} helpers.element Create a text-only element.
     * @param {(id:string,caption:string,input:HTMLElement)=>HTMLLabelElement} helpers.field Create a labelled field.
     * @param {(label:string,action:()=>void,className?:string)=>HTMLButtonElement} helpers.button Create a button.
     * @param {(select:HTMLSelectElement,choices:Object[],selected:string)=>void} helpers.options Update select choices.
     * @param {Document} helpers.document Owning document, used to preserve focused edits.
     * @param {Object} handlers Controller-owned user actions.
     * @param {(key:string)=>void} handlers.onTemporalDataset Choose a retained Catalog dataset.
     * @param {(variable:string)=>void} handlers.onTemporalVariable Choose its variable.
     * @param {(month?:string)=>void} handlers.onTemporalMonth Browse a month or the latest observations without changing the analysis period.
     * @param {()=>void} handlers.onUseTemporalMonth Apply the period covered by the displayed group.
     * @param {()=>void} handlers.onRetryTemporalDataset Retry a failed dataset lookup without changing the analysis period.
     * @param {(change:Object)=>void} handlers.onTemporalEdit Edit entry mode and UTC period boundaries.
     * @param {(change:Object)=>void} handlers.onEdit Edit the statistic choice.
     * @param {string} statisticLabel Label declared by the recipe's statistic input.
     */
    constructor({element, field, button, options, document}, handlers, statisticLabel) {
        this.document = document; this.options = options;
        this.sourceRoot = element("div", "", "models-vector");
        this.dataset = element("select"); this.dataset.required = true;
        this.dataset.addEventListener("change", () => handlers.onTemporalDataset(this.dataset.value));
        this.variable = element("select"); this.variable.required = true;
        this.variable.addEventListener("change", () => handlers.onTemporalVariable(this.variable.value));
        this.sourceRoot.append(field("models-temporal-dataset", "Dataset", this.dataset),
            field("models-temporal-variable", "Variable", this.variable));
        this.period = new TemporalPeriodView({element, field, options}, {onEdit: handlers.onTemporalEdit,
            idPrefix: "models-temporal", describedBy: "models-temporal-period-help models-temporal-status"});
        this.sourceRoot.append(this.period.root);
        this.periodHelp = element("p", "", "models-help");
        this.periodHelp.id = "models-temporal-period-help";
        this.status = element("p", "", "models-help"); this.status.id = "models-temporal-status";
        this.status.setAttribute("role", "status");
        this.availability = element("details", "", "models-details");
        this.availability.append(element("summary", "Available observations"));
        this.month = element("select");
        this.month.addEventListener("change", () => handlers.onTemporalMonth(this.month.value));
        this.coverage = element("p", "", "models-help"); this.coverage.setAttribute("role", "status");
        this.useMonth = button("Use this month", handlers.onUseTemporalMonth, "models-action");
        this.retryDataset = button("Retry loading dataset", handlers.onRetryTemporalDataset, "models-action");
        this.retryDates = button("Retry loading dates", () => handlers.onTemporalMonth(this.temporal.requestedMonth), "models-action");
        const actions = element("div", "", "models-actions"); actions.append(this.useMonth, this.retryDates);
        this.availabilityHelp = element("p", "", "models-help");
        this.availability.append(field("models-temporal-month", "Browse observations", this.month), this.coverage, actions, this.availabilityHelp);
        this.sourceRoot.append(this.periodHelp, this.status, this.retryDataset, this.availability);
        this.reductionRoot = element("div", "", "models-vector");
        this.statistic = element("select");
        this.statistic.addEventListener("change", () => handlers.onEdit({reduction: {...this.reduction, reducer: this.statistic.value}}));
        this.percentile = element("input"); this.percentile.type = "number"; this.percentile.min = "0";
        this.percentile.max = "100"; this.percentile.step = "any"; this.percentile.required = true;
        this.percentile.setAttribute("aria-describedby", "models-temporal-reduction-status");
        this.percentile.addEventListener("input", () => handlers.onEdit({reduction: {...this.reduction,
            percentile: this.percentile.value === "" ? null : Number(this.percentile.value)}}));
        this.percentileField = field("models-temporal-percentile", "Percentile (0–100)", this.percentile);
        this.reductionHelp = element("p", "", "models-help");
        this.reductionStatus = element("p", "", "models-error"); this.reductionStatus.id = "models-temporal-reduction-status";
        this.reductionStatus.setAttribute("role", "status");
        this.reductionRoot.append(field("models-temporal-statistic", statisticLabel, this.statistic),
            this.percentileField, this.reductionHelp, this.reductionStatus);
    }

    /** Refresh guidance and values without replacing controls or focused edits.
     * @param {ReturnType<typeof import("./temporal-inputs.js").createTemporalDraft>} temporal Editable source and period.
     * @param {{reducer:string,percentile:number|null}} reduction Editable statistic choice.
     * @return {string} Local source, period or statistic problem; empty when complete.
     */
    render(temporal, reduction) {
        this.temporal = temporal;
        this.reduction = reduction;
        this.options(this.dataset, [{value: "", label: "Choose a temporal dataset…"}, ...temporal.datasets.map(dataset =>
            ({value: temporalDatasetKey(dataset), disabled: dataset.available === false,
                label: rasterChoiceLabel(dataset, temporalDatasetKey(dataset) === temporal.datasetKey && temporal.item ?
                    temporal.item.properties.title : dataset.label)}))], temporal.datasetKey);
        const variables = Object.entries(temporal.item?.properties["cube:variables"] ?? {});
        this.options(this.variable, [{value: "", label: "Choose a variable…"}, ...variables.map(([id, value]) => ({value: id,
            label: `${observationVariableLabel(value, id)} (${value.unit})`}))], temporal.variable);
        this.variable.disabled = !temporal.item;
        const variable = temporal.item?.properties["cube:variables"][temporal.variable];
        const precipitation = reduction.reducer === "precipitation_total";
        const areaSeries = temporal.statisticType === "area_statistic";
        const intervalObservations = variable && variable["eolab:time_support"] !== "instantaneous";
        this.period.render(temporal, {roundToHour: precipitation});
        this.periodHelp.textContent = precipitation ?
            "Dates round to the nearest UTC hour, with 30 minutes rounded up. The total uses the dates shown." :
            (intervalObservations ? "Includes each overlapping observation in full. Dates stay exact. Values are neither prorated nor multiplied by elapsed time." :
                temporal.periodMode === "times" ? "Includes the start and excludes the end." : "Includes whole UTC days.") +
            " Changing the map date won’t change this period.";
        const period = temporal.item?.properties["eolab:time_labels"];
        this.useMonth.textContent = period ? "Use this period" : "Use this month";
        this.availabilityHelp.textContent = period ? "Covers the observations listed here." :
            "Use this month selects the full calendar month in UTC. Browsing leaves your dates unchanged. " +
            (precipitation ? "These are observation labels, not the boundaries of the intervals they represent. Missing intervals are omitted from the total." : "Missing observations are omitted from the calculation.");
        const selectionError = temporalSelectionError(temporal, reduction.reducer);
        this.status.textContent = selectionError; this.status.hidden = !selectionError;
        this.sourceRoot.setAttribute("aria-busy", String(temporal.loading));
        const choices = temporal.choices;
        this.options(this.month, (choices?.months ?? []).map(value => ({value, label: observationMonthLabel(value, period)})), choices?.month ?? "");
        this.month.disabled = temporal.loading || !choices?.months.length;
        this.useMonth.disabled = temporal.loading || !choices?.times.length;
        if (precipitation && !this.useMonth.disabled && choices.interval_starts &&
            !hasWholeHourBoundaries(choices.interval_starts[choices.times[0]], choices.times.at(-1))) {
            this.useMonth.disabled = true;
            this.availabilityHelp.textContent = "These observations start or end between whole UTC hours. Choose whole-hour analysis dates for Total precipitation.";
        }
        const canRetry = !temporal.loading && temporal.datasets.some(dataset =>
            temporalDatasetKey(dataset) === temporal.datasetKey && dataset.available !== false);
        this.retryDataset.hidden = !canRetry || !temporal.error;
        this.retryDates.hidden = !canRetry || !temporal.datesError;
        this.availability.hidden = !temporal.datasetKey;
        const displayPeriod = observationDisplayPeriod(period, variable);
        const label = time => observationLabel(time, displayPeriod, choices.interval_starts?.[time]) ?? formatUtcTime(time);
        this.coverage.textContent = temporal.loading ? "Loading observations…" : temporal.datesError ? temporal.datesError : !choices ? "Choose a variable to see available observations." :
            choices.times.length === 1 ? `1 observation · ${label(choices.times[0])}` :
            choices.times.length ? `${choices.times.length.toLocaleString()} observations in ${observationMonthLabel(choices.month, period)}. First: ${label(choices.times[0])}. Last: ${label(choices.times.at(-1))}.` :
                "No observations this month. Choose another month or change the dates.";
        this.options(this.statistic, getTemporalStatistics(variable, temporal), reduction.reducer);
        this.percentileField.hidden = reduction.reducer !== "percentile";
        this.percentile.disabled = reduction.reducer !== "percentile";
        if (this.document.activeElement !== this.percentile) this.percentile.value = reduction.percentile ?? "";
        let reductionError = "";
        try { captureTemporalReduction(reduction); } catch (error) { reductionError = error.message; }
        this.reductionStatus.textContent = reductionError; this.reductionStatus.hidden = !reductionError;
        const convention = reduction.reducer === "stdev" ? " Standard deviation uses the population formula." :
            reduction.reducer === "percentile" || reduction.reducer === "median" ? " Percentiles use linear interpolation between ordered values." :
                reduction.reducer === "sum" ? " The sum adds observations without multiplying by elapsed time." : "";
        const unit = variable?.unit;
        this.reductionHelp.textContent = areaSeries ?
            `Each CSV row covers one observation. Valid pixels have equal weight. Rows with no valid pixels are flagged and left blank.${reduction.reducer === "count" ? " Result units: cells." : unit ? ` Result units: ${unit}.` : ""}${reduction.reducer === "stdev" ? " Standard deviation uses the population formula." : ""}` : precipitation ?
            `Each mean rate in ${temporal.precipitation.inputUnit} is multiplied by the seconds it covers within your dates and converted to ${temporal.precipitation.outputUnit}. For a partial interval, this estimates precipitation assuming the rate stayed constant. Missing intervals and missing pixel values are omitted, not filled with zero. A second map counts valid available observations at each pixel.` :
            `Valid observations have equal weight. Missing values are omitted.${unit ? ` Result units: ${unit}.` : ""}${convention} A second map counts valid observations at each pixel.`;
        return selectionError || reductionError;
    }
}

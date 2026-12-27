/** Show optional whole-layer benchmarks beside the selected feature values. */

import { getVectorLayerStatistics } from "./api.js";

/** @typedef {import("./inspection-observation.js").VectorInspectionObservation} VectorInspectionObservation */
/** @typedef {import("./api.js").VectorStatisticsSource} VectorStatisticsSource */
/** @typedef {import("./api.js").VectorFieldStatistics} VectorFieldStatistics */
/** @typedef {"mean"|"minimum"|"maximum"} Statistic */
/** @typedef {(id:string) => {selection:VectorStatisticsSource, fields:ReadonlyArray<{name:string}>}|null} DescribeStatisticsSource */
/** @typedef {{summaries:VectorFieldStatistics[]}|{message:string}} LayerStatistics */
/** @typedef {{id:string,label:string,key:string}|{id:string,label:string,message:string}} PlotLayer */
/** @typedef {{id:string,label:string} & ({summaries:VectorFieldStatistics[]}|{message:string}|{pending:true})} PlotLayerResult */

// All displayed layers remain available. Keep only recent successful reads from other clicks.
const MAX_INACTIVE_LAYER_RESULTS = 32;

/** @type {Readonly<Record<Statistic,string>>} */
const STATISTICS_LABELS = Object.freeze({ mean: "Mean", minimum: "Minimum", maximum: "Maximum" });

/** Reuse or cancel whole-layer statistic reads by original source and the requested fields. */
export class VectorLayerBenchmarks {
    /** Connect original vector sources to the plot that displays their statistics.
     * @param {DescribeStatisticsSource} describeSource Resolve a retained layer to its original source and numeric schema.
     * @param {()=>void} onChange Refresh the displayed statistics when a request settles.
     */
    constructor(describeSource, onChange) {
        this.describeSource = describeSource;
        this.onChange = onChange;
        /** @type {PlotLayer[]} Headings and request keys in the current map click's order. */
        this.layers = [];
        /** @type {Map<string,AbortController>} One active whole-layer read per request. */
        this.pending = new Map();
        /** @type {Map<string,LayerStatistics>} Finished reads ordered by most recent use. */
        this.completed = new Map();
        /** @type {Set<string>} Reads with a currently visible consumer for errors. */
        this.requested = new Set();
    }

    /** Get the latest result, pending state or error for each requested source.
     * @return {PlotLayerResult[]} Current layers in selection order.
     */
    get results() {
        return this.layers.map(layer => ({
            id: layer.id, label: layer.label,
            ...("key" in layer ? this.completed.get(layer.key) ?? {pending:true} : {message:layer.message}),
        }));
    }

    /** Match requests to the selected original layers and fields.
     * @param {ReadonlyArray<VectorInspectionObservation>} observations Retained features identifying the current sources.
     * @param {string[]} fields Fields whose benchmarks are visible or requested.
     * @param {boolean} [awaitingLayers=false] Keep pending work until a new inspection identifies its sources.
     * @return {void}
     */
    update(observations, fields, awaitingLayers = false) {
        const labels = new Map();
        if (fields.length) for (const {sourceId, layerLabel} of observations) labels.set(sourceId, layerLabel);
        const requested = this.requested;
        requested.clear();
        this.layers = Array.from(labels, ([id, label]) => this.#prepareLayerStatistics(id, label, fields, requested));
        if (!awaitingLayers) {
            for (const [key, controller] of this.pending) {
                if (!requested.has(key)) {
                    controller.abort();
                    this.pending.delete(key);
                }
            }
        }
        const inactive = [];
        for (const [key, result] of this.completed) {
            if (requested.has(key)) continue;
            if ("message" in result) this.completed.delete(key);
            else if (!awaitingLayers) inactive.push(key);
        }
        const excess = inactive.length - MAX_INACTIVE_LAYER_RESULTS;
        for (let index = 0; index < excess; index++) this.completed.delete(inactive[index]);
    }

    /**
     * Resolve a visible layer's benchmark request and reuse its pending or completed read.
     * @param {string} id Retained vector view identity.
     * @param {string} label Current heading for this view.
     * @param {string[]} chosenFields Requested chart fields.
     * @param {Set<string>} requested Request keys needed by the current plot.
     * @return {PlotLayer} Heading and result key, or a message when this layer cannot be read.
     */
    #prepareLayerStatistics(id, label, chosenFields, requested) {
        const description = this.describeSource(id);
        if (!description) return { id, label, message: "The original layer is unavailable." };
        const available = new Set(description.fields.map(({ name }) => name));
        const fields = chosenFields.filter(field => available.has(field));
        if (!fields.length) return { id, label, message: "This layer has none of the plotted numeric fields." };
        const key = JSON.stringify([description.selection, fields]);
        requested.add(key);
        const result = this.completed.get(key);
        if (result) {
            this.completed.delete(key);
            this.completed.set(key, result);
        } else if (!this.pending.has(key)) {
            void this.#readLayer(key, description.selection, fields);
        }
        return { id, label, key };
    }

    /**
     * Read one original layer and notify its plot of the current result.
     * @param {string} key Identity of the source and ordered fields.
     * @param {VectorStatisticsSource} source Original catalog layer, upload or run result.
     * @param {string[]} fields Numeric fields in display order.
     * @return {Promise<void>} Settles after completion, failure or cancellation.
     */
    async #readLayer(key, source, fields) {
        const controller = new AbortController();
        this.pending.set(key, controller);
        /** @type {LayerStatistics} */
        let result;
        try {
            result = { summaries: await getVectorLayerStatistics(source, fields, controller.signal) };
        } catch {
            result = { message: "Could not read whole-layer statistics." };
        }
        if (controller.signal.aborted) return;
        this.pending.delete(key);
        if (this.requested.has(key) || "summaries" in result) this.completed.set(key, result);
        this.onChange();
    }

    /** Release outstanding reads and cached results when the plot closes. @return {void} */
    destroy() {
        for (const controller of this.pending.values()) controller.abort();
        this.pending.clear();
        this.completed.clear();
        this.requested.clear();
        this.layers = [];
    }
}

/** Own the statistic choices and source reads for one feature plot panel. */
export class VectorPlotStatistics {
    /**
     * Bind whole-layer statistics to the current feature's measurement labels and units.
     * @param {Document} documentContext Document containing the plot.
     * @param {string} prefix Owning plot ID.
     * @param {DescribeStatisticsSource} describeSource Resolve a retained view's original layer and numeric fields.
     * @param {(field:string)=>string} labelField Identify a measurement by its display and source names.
     * @param {(field:string, value:number)=>string} formatReading Show the exact statistic with its configured unit.
     */
    constructor(documentContext, prefix, describeSource, labelField, formatReading) {
        this.document = documentContext;
        this.labelField = labelField;
        this.formatReading = formatReading;
        const element = suffix => documentContext.querySelector("#" + prefix + "-statistics" + suffix);
        this.button = element("-button");
        this.panel = element("");
        this.status = element("-status");
        this.results = element("-results");
        /** @type {[Statistic,HTMLInputElement][]} */
        this.choices = Object.keys(STATISTICS_LABELS).map(statistic => [statistic, element("-" + statistic)]);
        this.observations = [];
        this.fields = [];
        this.waitingForFeatures = false;
        this.benchmarks = new VectorLayerBenchmarks(describeSource, () => this.#showResults());
        this.controls = new AbortController();
        for (const [, checkbox] of this.choices) {
            checkbox.addEventListener("change", () => this.#refresh(), { signal: this.controls.signal });
        }
        this.#refresh();
    }

    /**
     * Match the readout to an open plot's retained layers and chosen fields.
     * @param {ReadonlyArray<VectorInspectionObservation>} observations Observations in the open plot, or empty while closed or loading.
     * @param {string[]} fields Numeric fields chosen for the plot.
     * @param {boolean} [waitingForFeatures=false] Keep existing reads until the next map click identifies its layers.
     * @return {void}
     */
    update(observations, fields, waitingForFeatures = false) {
        this.observations = observations;
        this.fields = fields;
        this.waitingForFeatures = waitingForFeatures;
        this.#refresh();
    }

    /**
     * Read the benchmark columns that are currently enabled.
     * @return {Statistic[]} Enabled statistics in display order.
     */
    #selectedStatistics() {
        return this.choices.filter(([, checkbox]) => checkbox.checked).map(([statistic]) => statistic);
    }

    /** Match displayed benchmarks and outstanding reads to the layers in the current click. @return {void} */
    #refresh() {
        const statistics = this.#selectedStatistics();
        this.button.disabled = this.observations.length === 0 || this.fields.length === 0;
        this.panel.hidden = this.button.disabled || statistics.length === 0;
        this.benchmarks.update(this.panel.hidden ? [] : this.observations, this.fields,
            this.waitingForFeatures && this.fields.length > 0 && statistics.length > 0);
        this.#showResults();
    }

    /** Show results or pending feedback for the current indicator choices. @return {void} */
    #showResults() {
        if (this.panel.hidden) return;
        if (this.benchmarks.pending.size) {
            this.status.textContent = "Reading whole-layer statistics…";
            this.results.replaceChildren();
        } else {
            this.#render(this.#selectedStatistics());
        }
    }

    /**
     * Display completed benchmarks with the plot's current names and units, or explain missing results.
     * @param {Statistic[]} statistics Enabled benchmark values.
     * @return {void}
     */
    #render(statistics) {
        const documentContext = this.document;
        const groups = this.benchmarks.results.map(result => {
            const group = documentContext.createElement("div");
            const heading = documentContext.createElement("h4");
            heading.textContent = result.label;
            group.append(heading);
            if ("message" in result) {
                const note = documentContext.createElement("p");
                note.textContent = result.message;
                group.append(note);
                return group;
            }
            for (const summary of result.summaries) {
                const field = documentContext.createElement("h5");
                field.textContent = this.labelField(summary.field);
                group.append(field);
                if (summary.count === 0) {
                    const note = documentContext.createElement("p");
                    note.textContent = "No numeric values.";
                    group.append(note);
                    continue;
                }
                const values = documentContext.createElement("dl");
                for (const statistic of statistics) {
                    const row = documentContext.createElement("div");
                    const term = documentContext.createElement("dt");
                    const value = documentContext.createElement("dd");
                    term.textContent = STATISTICS_LABELS[statistic];
                    value.textContent = this.formatReading(summary.field, summary[statistic]);
                    row.append(term, value);
                    values.append(row);
                }
                group.append(values);
            }
            return group;
        });
        this.status.textContent = "";
        this.results.replaceChildren(...groups);
    }

    /** Release the picker listeners, cached results and outstanding layer reads. @return {void} */
    destroy() {
        this.controls.abort();
        this.benchmarks.destroy();
    }
}

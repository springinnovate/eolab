/** Show unlike HydroBASINS measurements in their own units and compare each with an explicit reference. */
import { comparisonValue } from "./comparison-labels.js";
import { summarizeSelectedField } from "./field-statistics.js";
import { VectorLayerBenchmarks } from "./plot-statistics.js";

/** @typedef {import("./inspection-observation.js").VectorInspectionObservation} Observation */
/** @typedef {import("./plot-statistics.js").DescribeStatisticsSource} DescribeSource */
/** @typedef {import("../feature-field-formats.js").FeatureFieldFormats} FieldFormats */
/** @typedef {{fields:Set<string>,reference:"selection"|"layer",identity:string,field:string,values:boolean}} BasinChoices */
/** @typedef {{position:number,total:number,canPrevious:boolean,canNext:boolean}} Navigation */

const MEASUREMENTS = new Map([
    ["SUB_AREA", ["Sub-basin area", "km²"]], ["UP_AREA", ["Upstream area", "km²"]],
    ["DIST_MAIN", ["Distance to basin outlet", "km"]], ["DIST_SINK", ["Distance to downstream sink", "km"]],
]);
const ATTRIBUTE_NAMES = new Map([
    ["HYBAS_ID", "HydroBASINS ID"], ["PFAF_ID", "Pfafstetter code"], ["NEXT_DOWN", "Next downstream basin ID"],
    ["NEXT_SINK", "Next downstream sink ID"], ["MAIN_BAS", "Main basin ID"], ["ENDO", "Endorheic basin code"],
    ["COAST", "Coastal basin flag"], ["SORT", "Sort order"],
]);
const MEASUREMENT_FORMAT = new Intl.NumberFormat("en", {maximumFractionDigits: 1});

/** Identify the HydroBASINS schema independently of a file name, display name or a particular value.
 * @param {Observation|null} observation Inspected source record.
 * @return {boolean} Whether the four measured fields and both basin identifiers are present.
 */
export function isBasinObservation(observation) {
    return Boolean(observation && ["HYBAS_ID", "PFAF_ID", ...MEASUREMENTS.keys()].every(field =>
        Object.hasOwn(observation.properties, field)));
}

/** Position a finite measurement or mean on its own range, centering a constant field.
 * @param {number|string|bigint} value Measurement or exact integer/fraction mean.
 * @param {number|bigint} min Minimum reference reading.
 * @param {number|bigint} max Maximum reference reading.
 * @return {string} CSS percentage within the track.
 */
function rangePosition(value, min, max) {
    if (min === max) return "50%";
    const [numerator, denominator = "1"] = String(value).split("/");
    const integerRange = (typeof min === "bigint" || typeof max === "bigint") &&
        (typeof min === "bigint" || Number.isInteger(min)) && (typeof max === "bigint" || Number.isInteger(max)) &&
        /^-?\d+$/.test(numerator);
    const ratio = integerRange
        ? Number(BigInt(numerator) - BigInt(min) * BigInt(denominator)) / Number((BigInt(max) - BigInt(min)) * BigInt(denominator))
        : (Number(numerator) / Number(denominator) - Number(min)) / (Number(max) - Number(min));
    return Math.max(0, Math.min(100, ratio * 100)) + "%";
}

/** Present one basin and the statistics of the selected source or its whole original layer. */
export class BasinMeasurements {
    /** Connect the reviewed basin profile to the existing inspection navigation and layer statistics.
     * @param {Document} doc Inspection dock.
     * @param {DescribeSource} describeSource Resolve the original layer and numeric schema.
     * @param {(id:string)=>{formats:FieldFormats}|null} getFormats Read optional layer display overrides.
     * @param {(direction:"previous"|"next")=>void} navigate Change the inspected record.
     * @param {()=>void} compare Open Compare features with this selection.
     * @param {AbortSignal} signal Lifetime of the One feature controller.
     */
    constructor(doc, describeSource, getFormats, navigate, compare, signal) {
        this.doc = doc;
        this.getFormats = getFormats;
        this.benchmarks = new VectorLayerBenchmarks(describeSource, () => this.#renderReference());
        /** @type {Map<string, HTMLTableCellElement>} Visible mean cells by original measurement field. */
        this.meanCells = new Map();
        /** @type {Map<string,BasinChoices>} Profile settings by original inspection source. */
        this.bySource = new Map();
        this.rows = [];
        this.summaries = new Map();
        const listen = {signal};
        const click = (id, callback) => this.element(id).addEventListener("click", callback, listen);
        click("previous", () => navigate("previous"));
        click("next", () => navigate("next"));
        click("compare", () => compare());
        click("show-profile", () => this.#changeView(false));
        click("show-values", () => this.#changeView(true));
        click("view-field", () => {
            this.element("values-search").value = "";
            this.#changeView(true, true);
        });
        click("show-field", () => {
            this.choices.fields.add(this.choices.field);
            this.#changeView(false, true);
        });
        for (const reference of ["selection", "layer"]) click(reference + "-reference", () => {
            this.choices.reference = reference;
            this.closePicker("reference-picker", "reference");
            this.render();
        });
        click("fields-done", () => this.closePicker("measure-picker", "fields"));
        for (const [field, label] of [["", "Feature ID"], ["HYBAS_ID", "HydroBASINS ID"], ["PFAF_ID", "Pfafstetter code"]]) {
            const button = doc.createElement("button");
            button.type = "button";
            button.value = field;
            button.textContent = label;
            button.addEventListener("click", () => {
                this.choices.identity = field;
                this.closePicker("identifiers", "id");
                this.render();
            }, listen);
            this.element("id-options").append(button);
        }
        for (const field of MEASUREMENTS.keys()) {
            const label = doc.createElement("label"), box = doc.createElement("input");
            box.type = "checkbox";
            box.value = field;
            box.addEventListener("change", () => {
                if (box.checked) this.choices.fields.add(field);
                else this.choices.fields.delete(field);
                this.render();
            }, listen);
            label.append(box, doc.createElement("span"));
            this.element("field-options").append(label);
        }
        this.element("values-search").addEventListener("input", () => this.#renderValues(), listen);
        this.element("field-search").addEventListener("input", () => this.#filterChoices(), listen);
        this.element("measure-picker").addEventListener("toggle", event => {
            if (event.newState === "open") {
                this.element("field-search").value = "";
                this.#filterChoices();
                this.element("field-search").focus({preventScroll:true});
            }
        }, listen);
    }

    /** Find a bound control in the basin profile.
     * @param {string} id Local control name.
     * @return {HTMLElement} Named inspection control.
     */
    element(id) { return this.doc.querySelector("#basin-" + id); }

    /** Dismiss a native popover and retain keyboard focus on its invoking button.
     * @param {string} panel Dialog name.
     * @param {string} trigger Invoking button name.
     * @return {void}
     */
    closePicker(panel, trigger) {
        this.element(panel).hidePopover();
        this.element(trigger).focus({preventScroll:true});
    }

    /** Close the open basin picker before Escape closes One feature.
     * @return {boolean} Whether a picker handled Escape.
     */
    dismissPicker() {
        for (const [panel, trigger] of [["identifiers","id"], ["measure-picker","fields"], ["reference-picker","reference"]]) {
            if (this.element(panel).matches(":popover-open")) {
                this.closePicker(panel, trigger);
                return true;
            }
        }
        return false;
    }

    /** Follow the current feature and use only rows of the same source for the selection reference.
     * @param {Observation|null} observation Visible basin, or null when this profile is inactive.
     * @param {readonly Observation[]} rows Complete inspector sample in source order.
     * @param {Navigation|null} navigation Inspector-owned position in the full selection.
     * @return {void}
     */
    update(observation, rows, navigation) {
        this.element("profile").hidden = !observation;
        if (!observation) {
            this.observation = null;
            this.benchmarks.update([], []);
            return;
        }
        if (rows !== this.lastRows || this.observation?.sourceId !== observation.sourceId) {
            this.lastRows = rows;
            this.rows = (rows ?? []).filter(row => row.sourceId === observation.sourceId);
            if (!this.rows.length) this.rows = [observation];
            this.summaries = new Map([...MEASUREMENTS.keys()].map(field => [field, summarizeSelectedField(this.rows, field)]));
        }
        if (!this.bySource.has(observation.sourceId)) this.bySource.set(observation.sourceId, {
            fields: new Set(MEASUREMENTS.keys()), reference:"selection", identity:"", field:"SUB_AREA", values:false,
        });
        this.choices = this.bySource.get(observation.sourceId);
        this.observation = observation;
        this.formats = this.getFormats(observation.sourceId)?.formats ?? {};
        this.navigation = navigation;
        this.render();
    }

    /** Return the layer's configured display name, then the HydroBASINS data dictionary.
     * @param {string} field Original attribute.
     * @return {string} Visible field label.
     */
    name(field) { return this.formats[field]?.displayName ?? MEASUREMENTS.get(field)?.[0] ?? ATTRIBUTE_NAMES.get(field) ?? field; }

    /** Format a physical measurement for the profile, retaining its exact value in Values and cell titles.
     * @param {string} field Original field.
     * @param {number|string|bigint|null|undefined} value Measured value or arithmetic mean.
     * @return {string} Compact measurement with units, or missing-value text.
     */
    reading(field, value) {
        if (value == null) return "No value";
        const unit = this.formats[field]?.unit ?? MEASUREMENTS.get(field)?.[1];
        const numeric = typeof value === "number" || typeof value === "bigint";
        return (numeric ? MEASUREMENT_FORMAT.format(value) : String(value)) + (unit ? " " + unit : "");
    }

    /** Show Profile or Values for the same feature, optionally focusing the linked field.
     * @param {boolean} values Whether to show exact attributes.
     * @param {boolean} [focus=false] Focus and reveal the field after an explicit jump.
     * @return {void}
     */
    #changeView(values, focus = false) {
        this.choices.values = values;
        this.render();
        if (focus) this.fieldButtons.get(this.choices.field)?.focus();
    }

    /** Filter measurement choices by their source or display name.
     * @return {void}
     */
    #filterChoices() {
        const query = this.element("field-search").value.trim().toLowerCase();
        for (const label of this.element("field-options").children) {
            const field = label.firstElementChild.value;
            label.hidden = !(field + " " + this.name(field)).toLowerCase().includes(query);
        }
    }

    /** Update identity, measurement controls and the visible reference or values table.
     * @return {void}
     */
    render() {
        if (!this.observation) return;
        const {properties, featureId, layerLabel} = this.observation;
        const {fields, identity, reference, values} = this.choices;
        const {position, total, canPrevious, canNext} = this.navigation;
        const el = id => this.element(id);
        const selection = this.rows.length.toLocaleString() + (this.rows.length === 1 ? " selected basin" : " selected basins");
        this.benchmarks.update(reference === "layer" && !values ? [this.observation] : [], [...MEASUREMENTS.keys()].filter(f => fields.has(f)));
        el("source").textContent = layerLabel;
        el("compare").hidden = total < 2;
        el("id").textContent = comparisonValue(properties[identity] ?? featureId);
        el("id").setAttribute("aria-label", "Change feature label, currently " + el("id").textContent);
        for (const button of el("id-options").children) button.setAttribute("aria-current", String(button.value === identity));
        el("position").textContent = position + " of " + total;
        el("previous").disabled = !canPrevious;
        el("next").disabled = !canNext;
        el("show-profile").setAttribute("aria-pressed", String(!values));
        el("show-values").setAttribute("aria-pressed", String(values));
        el("measurements").hidden = values;
        el("values").hidden = !values;
        if (values) { this.#renderValues(); return; }

        el("fields").textContent = fields.size + (fields.size === 1 ? " measurement" : " measurements");
        for (const label of el("field-options").children) {
            const box = label.firstElementChild;
            box.checked = fields.has(box.value);
            label.children[1].textContent = this.name(box.value) + " · " + box.value;
        }
        el("reference").textContent = reference === "selection" ? selection : "Whole layer";
        el("selection-reference").textContent = selection;
        for (const name of ["selection","layer"]) el(name + "-reference").setAttribute("aria-current", String(name === reference));
        if (!fields.has(this.choices.field)) this.choices.field = [...MEASUREMENTS.keys()].find(f => fields.has(f));
        el("table").hidden = !fields.size;
        this.fieldButtons = new Map();
        this.meanCells.clear();
        const body = el("rows");
        body.replaceChildren();
        for (const field of MEASUREMENTS.keys()) {
            if (!fields.has(field)) continue;
            const row = this.#fieldRow(field, this.name(field), true);
            const current = this.doc.createElement("td"), mean = this.doc.createElement("td");
            current.textContent = this.reading(field, properties[field]);
            current.title = comparisonValue(properties[field]);
            this.meanCells.set(field, mean);
            row.append(current, mean);
            body.append(row);
        }
        this.#renderReference();
    }

    /** Update the reference in place so a late whole-layer result preserves keyboard focus on any measurement.
     * @return {void}
     */
    #renderReference() {
        const {fields, reference} = this.choices;
        const meanLabel = reference === "selection" ? "Selection mean" : "Layer mean";
        this.element("mean-heading").textContent = meanLabel;
        const layer = this.benchmarks.results[0];
        const summaries = reference === "selection" ? this.summaries : new Map(layer?.summaries?.map(s => [s.field,s]));
        this.element("status").textContent = !fields.size ? "No measurements selected." :
            reference === "layer" ? layer?.message ?? (layer?.pending ? "Reading whole-layer statistics…" : "") : "";
        for (const [field, cell] of this.meanCells) {
            const summary = summaries.get(field);
            cell.textContent = summary ? this.reading(field, summary.mean) : "—";
            cell.title = comparisonValue(summary?.mean);
        }
        this.#range(summaries.get(this.choices.field), meanLabel);
    }

    /** Build a keyboard-selectable field row while keeping the visible and source names distinct.
     * @param {string} field Original attribute.
     * @param {string} label Primary field name.
     * @param {boolean} showKey Whether to show the source key below its display name.
     * @return {HTMLTableRowElement} Row with its field heading; the caller adds data cells.
     */
    #fieldRow(field, label, showKey) {
        const row = this.doc.createElement("tr"), cell = this.doc.createElement("td");
        const button = this.doc.createElement("button");
        row.setAttribute("data-field", field);
        row.setAttribute("aria-current", String(field === this.choices.field));
        button.type = "button";
        button.textContent = label;
        if (showKey) button.setAttribute("aria-label", "Inspect " + label);
        const select = () => {
            this.choices.field = field;
            this.render();
            this.fieldButtons.get(field)?.focus({preventScroll:true});
        };
        button.addEventListener("click", select);
        row.addEventListener("click", event => { if (!button.contains(event.target)) select(); });
        cell.append(button);
        this.fieldButtons.set(field, button);
        if (showKey) {
            const key = this.doc.createElement("span");
            key.className = "basin-key";
            key.textContent = field;
            cell.append(key);
        }
        row.append(cell);
        return row;
    }

    /** Display the current field's range and contributing count using the chosen reference only.
     * @param {ReturnType<typeof summarizeSelectedField>|undefined} summary Contributing numeric readings.
     * @param {string} meanLabel Selected comparison scope.
     * @return {void}
     */
    #range(summary, meanLabel) {
        const el = id => this.element(id);
        const field = this.choices.field, value = this.observation.properties[field];
        el("range").hidden = !field;
        if (!field) return;
        el("active-name").textContent = this.name(field);
        const count = summary?.count ?? 0;
        const scope = this.choices.reference === "selection" ? " selected" : "";
        el("range-caption").textContent = summary ? "Range across " + (scope ? "" : "all ") + count.toLocaleString() + scope +
            (count === 1 ? " basin" : " basins") : "";
        el("rail").hidden = !count;
        el("min").textContent = count ? "Min " + this.reading(field, summary.minimum) : "";
        el("max").textContent = count ? "Max " + this.reading(field, summary.maximum) : "";
        el("current-key").textContent = "This basin " + this.reading(field, value);
        el("mean-key").textContent = count ? meanLabel + " " + this.reading(field, summary.mean) : "";
        el("mean-key").hidden = !count;
        const numeric = typeof value === "number" || typeof value === "bigint";
        el("dot").hidden = !numeric;
        if (count) {
            el("mean-mark").style.left = rangePosition(summary.mean, summary.minimum, summary.maximum);
            if (numeric) el("dot").style.left = rangePosition(value, summary.minimum, summary.maximum);
        }
    }

    /** Show exact source values matching the search and offer details only for a visible active field.
     * Filtering leaves the chosen field intact so clearing the search restores its details.
     * @return {void}
     */
    #renderValues() {
        const el = id => this.element(id);
        const query = el("values-search").value.trim().toLowerCase();
        const body = el("values-rows"), properties = this.observation.properties;
        body.replaceChildren();
        this.fieldButtons = new Map();
        for (const [field,value] of Object.entries(properties)) {
            if (!(field + " " + this.name(field)).toLowerCase().includes(query)) continue;
            const row = this.#fieldRow(field, field, false), cell = this.doc.createElement("td");
            const unit = this.formats[field]?.unit ?? MEASUREMENTS.get(field)?.[1];
            cell.textContent = comparisonValue(value) + (value != null && unit ? " " + unit : "");
            row.append(cell);
            body.append(row);
        }
        const field = this.choices.field;
        const activeFieldVisible = this.fieldButtons.has(field);
        el("value-detail").textContent = !body.children.length ? "No matching fields." :
            activeFieldVisible ? [...new Set([this.name(field), field])].join(" · ") + " · " + comparisonValue(properties[field]) : "";
        el("show-field").hidden = !activeFieldVisible || !MEASUREMENTS.has(field);
        el("show-field").textContent = this.choices.fields.has(field) ? "Show in profile" : "Add to profile";
    }

    /** Release pending whole-layer reads and cached statistics. @return {void} */
    destroy() { this.benchmarks.destroy(); }
}

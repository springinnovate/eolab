/** Present raster values and browsable vector features for one map click. */
import { comparisonLabels } from "./comparison-labels.js";

/** @typedef {Readonly<import("./raster/categorical-presentation.js").RasterPixelPresentationSample>} Reading */
/** @typedef {import("./comparison-labels.js").ComparisonLabel} Caption */

/** @typedef {import("./vector/inspection-observation.js").VectorInspectionObservation} Observation */
/** @typedef {Readonly<{lng:number,lat:number}>} Position */
/** @typedef {{observation:Observation,index:number,count:number,title:string}} PointMatch A hit and its position within its own layer. */

const PREVIEW_FIELDS = 4;

/**
 * Shorten long decimal readings without rounding small values to zero,
 * converting integer text or abbreviating a category.
 * @param {Reading} sample One original point result.
 * @return {string} Display digits for a continuous value.
 */
function compactNumber(sample) {
    if (Number.isInteger(sample.value) || sample.numberText.length <= 10) return sample.numberText;
    return Math.abs(sample.value) < 0.01 ? String(Number(sample.value.toPrecision(4))) :
        String(Number(sample.value.toFixed(3)));
}

/**
 * Give each match a stable layer-relative index for preview and analysis.
 * @param {ReadonlyArray<Observation>} observations Topmost layers first, with lines in distance order.
 * @return {PointMatch[]} Matches in the original order, including unnamed features.
 */
function pointMatches(observations) {
    const layers = new Map();
    for (const {sourceId} of observations) layers.set(sourceId, (layers.get(sourceId) ?? 0) + 1);
    const positions = new Map();
    const titles = new Map();
    const matches = observations.map(observation => {
        const {sourceId, properties, geometryKind, featureId} = observation;
        const index = positions.get(sourceId) ?? 0;
        positions.set(sourceId, index + 1);
        const name = properties.name ?? properties.NAME ?? properties.Name;
        const kind = {line: "Line", polygon: "Polygon", point: "Point"}[geometryKind] ?? "Feature";
        // WMS qualifies row numbers with the publication name. Keep the full ID in the attributes.
        const id = typeof featureId === "string" ? featureId.match(/\.(-?\d+)$/)?.[1] ?? featureId : featureId;
        const title = typeof name === "string" && name.trim() ? name.trim() : kind + " " + (id ?? index + 1);
        titles.set(title, (titles.get(title) ?? 0) + 1);
        return {observation, index, count: layers.get(sourceId), title};
    });
    matches.forEach((hit, i) => {
        if (titles.get(hit.title) > 1) hit.title += " · " + (i + 1);
    });
    return matches;
}

/** Display one captured point while raster and feature results arrive independently. */
export class PointInspectionView {
    /**
     * @param {Document} documentContext Document containing the Inspect point page.
     * @param {Object} actions Map and feature operations supplied by browser composition.
     * @param {(sourceId:string,position:Position,index:number)=>boolean} actions.openFeatures Open the hit's layer for analysis.
     * @param {(sourceId:string,position:Position,index:number)=>boolean} actions.previewFeature Highlight a match without changing selected rows.
     * @param {(sourceId:string,position:Position,index:number)=>{name:string,value:string}[]} actions.getAttributes Formatted feature fields.
     * @param {(focus:NonNullable<Observation["focus"]>)=>boolean} actions.zoomFeature Fit the map to the feature's bounds.
     * @param {(position:Position|null)=>void} actions.setPin Position the map readout or remove it.
     */
    constructor(documentContext, actions) {
        this.document = documentContext;
        this.actions = actions;
        this.active = false;
        const get = id => documentContext.querySelector("#" + id);
        this.page = get("point-inspection-page");
        this.description = get("point-tool-description");
        this.cell = get("point-pin-cell");
        this.shapes = get("point-pin-shapes");
        this.pinRaster = get("point-pin-raster");
        this.pinFeatures = get("point-pin-features");
        this.rasterCount = get("point-raster-count");
        this.featureCount = get("point-feature-count");
        this.breakdown = get("point-feature-breakdown");
        this.details = get("point-feature-details");
        this.name = get("point-feature-name");
        this.layer = get("point-feature-layer");
        this.zoom = get("point-feature-zoom");
        this.navigation = get("point-feature-navigation");
        this.previous = get("point-feature-previous");
        this.next = get("point-feature-next");
        this.counter = get("point-feature-position");
        this.attributes = get("point-feature-attributes");
        this.more = get("point-more-attributes");
        this.choices = get("point-feature-choices");
        this.analyze = get("point-analyze-layer");
        this.previous.addEventListener("click", () => this.#choose(this.current - 1));
        this.next.addEventListener("click", () => this.#choose(this.current + 1));
        this.more.addEventListener("click", () => this.#showFields(this.more.getAttribute("aria-expanded") !== "true"));
        this.zoom.addEventListener("click", () => {
            const focus = this.matches[this.current].observation.focus;
            if (focus?.bounds && !this.actions.zoomFeature(focus)) this.featureStatus.textContent = "Unable to zoom to this feature.";
        });
        this.analyze.addEventListener("click", () => {
            const {observation, index} = this.matches[this.current];
            if (!this.actions.openFeatures(observation.sourceId, this.position, index)) {
                this.featureStatus.textContent = "Click this point again to open its features.";
            }
        });
        this.instructions = get("point-inspection-instructions");
        this.coordinate = get("point-inspection-position");
        this.rasterGroup = get("point-raster-group");
        this.rasterStatus = get("point-raster-status");
        this.rasters = get("point-raster-results");
        this.precision = get("point-full-values");
        this.fullValues = false;
        this.precision.addEventListener("click", () => {
            if (!this.sample) return;
            this.fullValues = !this.fullValues;
            this.setRasterSample(this.sample);
        });
        this.featureGroup = get("point-feature-group");
        this.featureStatus = get("point-feature-status");
        this.features = get("point-feature-results");
        this.drawings = get("point-drawing-results");
        this.emptyVectorResult = false;
        this.position = null;
        this.rasterEnabled = false;
        this.featuresEnabled = false;
        this.#resetFeatures();
    }

    /** Limit the pin to the foreground point page, including when returning from analysis.
     * @param {boolean} active Whether the point panel is visible.
     * @return {void}
     */
    setActive(active) {
        this.active = active;
        this.actions.setPin(active ? this.position : null);
        if (active && this.ready) {
            const {observation, index} = this.matches[this.current];
            this.actions.previewFeature(observation.sourceId, this.position, index);
        }
    }

    /** Show only the inspections enabled for this map.
     * @param {{rasterValues:boolean,featurePicking:boolean}} access Current visitor choices.
     * @return {void}
     */
    setAvailability({rasterValues, featurePicking}) {
        if ((this.rasterEnabled && !rasterValues) || (this.featuresEnabled && !featurePicking)) this.clear();
        this.rasterEnabled = rasterValues;
        this.featuresEnabled = featurePicking;
        this.cell.hidden = !rasterValues;
        this.shapes.hidden = !featurePicking;
        this.instructions.textContent = rasterValues && featurePicking ? "Click to read pixel values and find features at that location." :
            rasterValues ? "Click a location on the map to read raster values." :
            featurePicking ? "Click a location on the map to find features." : "Point inspection is unavailable on this map.";
        this.description.textContent = this.instructions.textContent;
        this.rasterGroup.hidden = !this.position || !rasterValues;
        this.featureGroup.hidden = !this.position || !featurePicking;
    }

    /** Release every result from the previous map or inspection permission. @return {void} */
    clear() {
        this.sample = null;
        this.precision.hidden = true;
        this.position = null;
        if (this.active) this.actions.setPin(null);
        this.instructions.hidden = false;
        this.coordinate.textContent = "";
        this.coordinate.hidden = true;
        this.rasterGroup.hidden = true;
        this.featureGroup.hidden = true;
        this.rasters.replaceChildren();
        this.rasters.classList.remove("point-single-raster");
        this.rasterCount.textContent = "Raster values";
        this.pinRaster.textContent = this.pinFeatures.textContent = "";
        this.#resetFeatures();
        this.drawings.replaceChildren();
        this.drawings.hidden = true;
        this.featureStatus.hidden = false;
        this.rasterStatus.textContent = "";
        this.featureStatus.textContent = "";
    }

    /** Replace both results before either reader can respond synchronously.
     * @param {{lng:number,lat:number}} position Canonical map click.
     * @param {boolean} hasFeatureLayers Whether any visible layer can be inspected for feature hits.
     * @return {void}
     */
    begin(position, hasFeatureLayers) {
        this.sample = null;
        this.precision.hidden = true;
        this.position = Object.freeze({lng: position.lng, lat: position.lat});
        this.page.scrollTop = 0;
        this.instructions.hidden = true;
        this.coordinate.hidden = false;
        this.coordinate.textContent = "Latitude " + position.lat.toFixed(5) + "° · Longitude " + position.lng.toFixed(5) + "°";
        this.rasterGroup.hidden = !this.rasterEnabled;
        this.featureGroup.hidden = !this.featuresEnabled;
        this.rasters.replaceChildren();
        this.rasters.classList.remove("point-single-raster");
        this.#resetFeatures();
        this.drawings.replaceChildren();
        this.drawings.hidden = true;
        this.featureStatus.hidden = false;
        this.rasterStatus.textContent = "Reading raster values…";
        this.rasterCount.textContent = "Raster values";
        this.pinRaster.textContent = "Reading…";
        this.pinFeatures.textContent = hasFeatureLayers ? "Looking…" : "No layers";
        if (this.active) this.actions.setPin(this.position);
        this.emptyVectorResult = !hasFeatureLayers;
        this.featureStatus.textContent = hasFeatureLayers ? "Looking for features…" : "No visible feature layers.";
    }

    /** Display readings at their clicked point, retaining shared projection details above compact measurements.
     * @param {Readonly<import("./raster/categorical-presentation.js").RasterPixelPresentationSnapshot>|null} snapshot Prepared raster readouts and individual outcomes.
     * @return {void}
     */
    setRasterSample(snapshot) {
        if (!this.rasterEnabled || !this.position) return;
        if (snapshot && (snapshot.position.longitude !== this.position.lng || snapshot.position.latitude !== this.position.lat)) return;
        this.sample = snapshot;
        const samples = snapshot?.samples ?? [];
        const values = samples.filter(sample => sample.state === "value");
        const pending = samples.some(sample => sample.state === "loading");
        this.rasterCount.textContent = pending || !values.length ? "Raster values" : values.length + (values.length === 1 ? " raster value" : " raster values");
        const missing = samples.some(sample => sample.state === "error") ? "Read failed" :
            samples.length && samples.every(sample => sample.state === "outside") ? "Outside raster" : "No data";
        this.pinRaster.textContent = pending ? "Reading…" : values.length === 1 ? values[0].displayValue :
            values.length ? values.length + " values" : missing;
        this.rasters.classList.toggle("point-single-raster", samples.length === 1);
        this.rasterStatus.textContent = !samples.length ? "No raster values available at this point." :
            snapshot.omittedCount ? "Showing " + samples.length + " of " + (samples.length + snapshot.omittedCount) + " rasters." : "";
        const captions = comparisonLabels(samples.map(sample => sample.label));
        this.precision.hidden = samples.length < 2 || !samples.some((sample, index) =>
            captions[index].text !== sample.label || sample.numberText && compactNumber(sample) !== sample.numberText);
        this.precision.textContent = this.fullValues ? "Compact values" : "Full values";
        const compact = !this.fullValues && samples.length > 1;
        const rows = [];
        for (let i = 0; i < samples.length; i++) {
            const sample = samples[i], caption = captions[i];
            if (compact && caption.context && caption.context !== captions[i - 1]?.context) {
                let end = i + 1;
                while (captions[end]?.context === caption.context) end++;
                const grid = this.#comparison(samples.slice(i, end), captions.slice(i, end));
                if (grid) {
                    rows.push(grid);
                    i = end - 1;
                    continue;
                }
                if (!caption.parts.length) {
                    const heading = this.document.createElement("li");
                    heading.className = "point-reading-context";
                    heading.textContent = caption.context;
                    rows.push(heading);
                }
            }
            const row = this.document.createElement("li"), label = this.document.createElement("span"), value = this.document.createElement("strong");
            label.className = "point-source-label";
            value.className = "point-result-value";
            label.textContent = compact && !caption.parts.length ? caption.text : sample.label;
            if (label.textContent !== sample.label) label.title = sample.label;
            if (samples.length === 1 && sample.numberText !== undefined) {
                const number = this.document.createElement("span");
                number.className = "point-reading-number";
                number.textContent = sample.numberText;
                value.append(number);
                if (sample.unit) {
                    const unit = this.document.createElement("span");
                    unit.className = "point-reading-unit";
                    unit.textContent = sample.unit;
                    value.append(" ", unit);
                }
            } else if (compact && sample.numberText !== undefined) {
                value.textContent = [compactNumber(sample), sample.unit].filter(Boolean).join(" ");
                value.title = sample.displayValue;
            } else if (sample.state === "value") {
                value.textContent = sample.displayValue;
            } else {
                value.textContent = ({loading: "Reading…", nodata: "No data", outside: "Outside raster", error: sample.errorMessage || "Read failed"})[sample.state];
            }
            if (samples.length === 1 && sample.state === "value" && sample.measurement) {
                const variable = this.document.createElement("strong"), period = this.document.createElement("span");
                variable.className = "point-reading-variable";
                variable.textContent = sample.measurement.variable;
                period.textContent = sample.measurement.period;
                const source = this.document.createElement("details"), summary = this.document.createElement("summary");
                summary.textContent = "Source and variable";
                source.append(summary, label);
                row.append(variable, period, value, source);
            } else {
                row.append(label, value);
            }
            rows.push(row);
        }
        this.rasters.replaceChildren(...rows);
    }

    /**
     * Compare a complete set of like-unit readings by two literal differences
     * in their names. Sparse, mixed or repeated cells keep their individual rows.
     * @param {readonly Reading[]} samples Adjacent readings with the same shared text.
     * @param {Caption[]} captions Display parts in the same order as the readings.
     * @return {HTMLLIElement|null} Labelled comparison or null for the regular list.
     */
    #comparison(samples, captions) {
        if (captions[0].parts.length !== 2 || samples.some(sample =>
            sample.numberText === undefined || sample.unit !== samples[0].unit || sample.measurement)) return null;
        const columns = new Set(), rows = new Map();
        for (const [index, {parts: [label, column]}] of captions.entries()) {
            columns.add(column);
            if (!rows.has(label)) rows.set(label, new Map());
            rows.get(label).set(column, samples[index]);
        }
        if (columns.size < 2 || columns.size > 3 || rows.size < 2 ||
            [...rows.values()].some(row => row.size !== columns.size)) return null;
        const item = this.document.createElement("li"), table = this.document.createElement("table");
        const caption = this.document.createElement("caption");
        caption.textContent = captions[0].context;
        table.append(caption);
        const header = this.document.createElement("tr");
        for (const text of [samples[0].unit, ...columns]) {
            const th = this.document.createElement("th");
            th.scope = "col";
            th.textContent = text;
            header.append(th);
        }
        table.append(header);
        for (const [label, readings] of rows) {
            const row = this.document.createElement("tr"), th = this.document.createElement("th");
            th.scope = "row";
            th.textContent = label;
            row.append(th);
            for (const column of columns) {
                const reading = readings.get(column);
                const cell = this.document.createElement("td");
                cell.textContent = compactNumber(reading);
                cell.title = reading.label + " · " + reading.displayValue;
                row.append(cell);
            }
            table.append(row);
        }
        item.append(table);
        return item;
    }

    /** Display drawing hits independently of slower catalog feature reads at the same point.
     * @param {{lng:number,lat:number}} position Map click owning the returned drawings.
     * @param {Array<{name:string,layerName:string,open:()=>void}>} hits Current polygon names and links to their details.
     * @return {void}
     */
    setDrawingHits(position, hits) {
        if (!this.featuresEnabled || !this.position || position.lng !== this.position.lng || position.lat !== this.position.lat) return;
        this.drawings.replaceChildren(...hits.map(({name, layerName, open}) => {
            const row = this.document.createElement("li");
            const label = this.document.createElement("span");
            const action = this.document.createElement("button");
            label.textContent = name + " · " + layerName;
            action.type = "button";
            action.textContent = "View polygon";
            action.setAttribute("aria-label", "View " + name + " in " + layerName);
            action.addEventListener("click", open);
            row.append(label, action);
            return row;
        }));
        this.drawings.hidden = !hits.length;
        this.featureStatus.hidden = this.emptyVectorResult && hits.length > 0;
    }

    /** Discard the previous point's navigation and attributes before a new result can arrive.
     * @return {void}
     */
    #resetFeatures() {
        this.matches = [];
        this.ready = false;
        this.current = 0;
        this.analyze.textContent = "";
        this.analyze.removeAttribute("aria-label");
        this.details.hidden = this.choices.hidden = this.analyze.hidden = true;
        this.featureCount.textContent = "Vector features";
        this.breakdown.textContent = this.name.textContent = this.layer.textContent = this.counter.textContent = "";
        this.features.replaceChildren();
        this.attributes.replaceChildren();
    }

    /** Show matches across all layers in the order returned by the inspector.
     * @param {import("./vector/inspection-observation.js").VectorInspectionSample} sample Original point results.
     * @param {{rename?:boolean}} [options] Preserve the highlighted row and expanded attributes during a rename.
     * @return {void}
     */
    setFeatureSample(sample, {rename = false} = {}) {
        if (!this.featuresEnabled || !this.position || sample.sourceId || sample.method !== "click" ||
            sample.position?.lng !== this.position.lng || sample.position?.lat !== this.position.lat) return;
        const position = this.position;
        const active = rename ? this.current : 0;
        const expanded = rename && this.more.getAttribute("aria-expanded") === "true";
        this.#resetFeatures();
        const {observations, state, failedLayers} = sample;
        const count = observations.length;
        const ready = state === "ready";
        const messages = [];
        if (state === "loading") messages.push(count ? "Looking for more features…" : "Looking for features…");
        else if (state === "interrupted" || state === "invalidated") messages.push(sample.message);
        else if (!count && !failedLayers) messages.push("No features found at this point.");
        if (failedLayers) messages.push(failedLayers + (failedLayers === 1 ? " layer could" : " layers could") + " not be inspected.");
        this.emptyVectorResult = state === "empty" && !count && !failedLayers;
        this.featureStatus.hidden = this.emptyVectorResult && !this.drawings.hidden;
        this.featureStatus.textContent = messages.join(" ");
        this.pinFeatures.textContent = state === "loading" && !count ? "Looking…" : count ? count + (count === 1 ? " feature" : " features") :
            this.emptyVectorResult ? "No features" : "Unavailable";
        if (!ready && !this.emptyVectorResult && !(state === "loading" && count)) return;
        this.featureCount.textContent = count + (count === 1 ? " vector feature" : " vector features");
        if (!count) return;
        const kinds = new Map();
        for (const {geometryKind} of observations) {
            if (geometryKind) kinds.set(geometryKind, (kinds.get(geometryKind) ?? 0) + 1);
        }
        const layers = new Set(observations.map(row => row.sourceId)).size;
        this.breakdown.textContent = kinds.size === 1 && layers > 1 ? layers + " layers" :
            Array.from(kinds, ([kind, n]) => n + " " + kind + (n === 1 ? "" : "s")).join(" · ");
        this.matches = pointMatches(observations);
        this.ready = ready;
        this.details.hidden = false;
        this.analyze.hidden = !ready;
        this.choices.hidden = this.navigation.hidden = !ready || count === 1;
        this.features.replaceChildren(...this.matches.map(({observation, index, count, title}, i) => {
            const item = this.document.createElement("li"), button = this.document.createElement("button");
            const name = this.document.createElement("strong"), layer = this.document.createElement("span");
            button.type = "button";
            button.dataset.kind = observation.geometryKind;
            name.textContent = title;
            const nearest = observation.geometryKind === "line" && count > 1 && !index;
            layer.textContent = (nearest ? "Closest · " : "") + observation.layerLabel;
            layer.title = observation.layerLabel;
            button.disabled = !ready;
            button.setAttribute("aria-label", (i + 1) + " of " + this.matches.length + ", " + title + ", " + layer.textContent);
            button.addEventListener("click", () => {
                if (this.position === position) this.#choose(i);
            });
            button.append(name, layer);
            item.append(button);
            return item;
        }));
        this.#display(active, expanded);
    }

    /** Preview another match without altering the point, its raster values or a saved selection.
     * @param {number} index Index in the full list across layers.
     * @return {void}
     */
    #choose(index) {
        const match = this.matches[index];
        if (!match) return;
        if (!this.actions.previewFeature(match.observation.sourceId, this.position, match.index)) {
            this.featureStatus.textContent = "Click this point again to see its features.";
            return;
        }
        const focused = this.document.activeElement;
        this.#display(index);
        if (focused === this.next && this.next.disabled) this.previous.focus();
        if (focused === this.previous && this.previous.disabled) this.next.focus();
    }

    /** Show the selected feature and keep its layer-relative analysis action in sync.
     * @param {number} index Index in the current point's ordered matches.
     * @param {boolean} [expanded=false] Keep the full attribute list open on a label-only refresh.
     * @return {void}
     */
    #display(index, expanded = false) {
        this.current = index;
        const hit = this.matches[index];
        const {layerLabel, focus} = hit.observation;
        this.name.textContent = hit.title;
        this.layer.textContent = layerLabel;
        this.zoom.hidden = !this.ready || !focus?.bounds;
        this.previous.disabled = index === 0;
        this.next.disabled = index === this.matches.length - 1;
        this.counter.textContent = (index + 1) + " of " + this.matches.length;
        this.matches.forEach((_, i) => this.features.children[i].children[0].setAttribute("aria-pressed", String(i === index)));
        this.analyze.textContent = "Analyze " + hit.count + (hit.count === 1 ? " feature" : " features") + " in this layer";
        this.analyze.setAttribute("aria-label", this.analyze.textContent + " · " + layerLabel);
        this.#showFields(expanded);
    }

    /** Refresh the current hit after its layer's field settings change, even while viewing its details.
     * @param {string} sourceId Map copy whose settings were applied.
     * @return {void}
     */
    refreshFieldDisplay(sourceId) {
        if (this.matches[this.current]?.observation.sourceId === sourceId) {
            this.#showFields(this.more.getAttribute("aria-expanded") === "true");
        }
    }

    /** Format the retained hit with the layer's current field names and units.
     * @param {boolean} expanded Whether to show every field.
     * @return {void}
     */
    #showFields(expanded) {
        const {observation, index} = this.matches[this.current];
        const attributes = this.actions.getAttributes(observation.sourceId, this.position, index);
        this.more.hidden = attributes.length <= PREVIEW_FIELDS;
        this.more.setAttribute("aria-expanded", String(expanded));
        this.more.textContent = expanded ? "Show fewer attributes" : "Show all " + attributes.length + " attributes";
        const fields = attributes.length ? attributes : [{name: "Attributes", value: "No attributes to show."}];
        this.attributes.replaceChildren();
        for (const field of expanded ? fields : fields.slice(0, PREVIEW_FIELDS)) {
            const term = this.document.createElement("dt"), value = this.document.createElement("dd");
            term.textContent = field.name;
            value.textContent = field.value;
            this.attributes.append(term, value);
        }
    }
}

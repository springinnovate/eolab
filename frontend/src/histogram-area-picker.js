/** Present the raster histogram's choice of a sampling box or selected polygons. */
/** @typedef {import("./vector/selection-analysis.js").SelectedPolygonLayer} SelectedPolygonLayer */

/** Keep histogram area controls and the requested polygon membership together across placement and results. */
export class HistogramAreaPicker {
    /** Bind the two sample areas to the map's existing histogram workflow.
     * @param {Document} document Document containing the histogram controls.
     * @param {Object} actions Handlers supplied by browser composition.
     * @param {(area:"box"|"polygons")=>void} actions.chooseArea Open the task with its matching map pointer.
     * @param {(selection:Object,label:string)=>void} actions.samplePolygons Show raster results for the captured original polygons.
     * @param {(selection:Object)=>Promise<Object>} [actions.prepareArea] Prepare a vector input for the interactive raster reader.
     * @param {(area:Object)=>void} [actions.releaseArea] Release a prepared session-owned drawing.
     * @param {()=>void} [actions.clearPolygons] Invalidate results when their selected membership changes.
     */
    constructor(document, {chooseArea, samplePolygons, prepareArea = async selection => selection, releaseArea = () => {}, clearPolygons = () => {}}) {
        this.document = document;
        this.chooseArea = chooseArea;
        this.prepareArea = prepareArea;
        this.releaseArea = releaseArea;
        this.clearPolygons = clearPolygons;
        this.prepared = null;
        this.samplePolygons = samplePolygons;
        this.element = document.querySelector("#histogram-area-picker");
        this.box = document.querySelector("#histogram-area-box");
        this.polygons = document.querySelector("#histogram-area-polygons");
        this.layerChoice = document.querySelector("#histogram-polygon-layer-choice");
        this.layer = document.querySelector("#histogram-polygon-layer");
        this.scope = document.querySelector("#histogram-area-scope");
        /** @type {SelectedPolygonLayer[]} */
        this.choices = [];
        /** @type {"box"|"polygons"|null} Area being inspected, or null for a histogram opened from a different scope. */
        this.area = null;
        this.active = false;
        this.requestedKey = "";
        this.refreshOnReturn = false;
        /** @type {AbortController|null} */
        this.read = null;
        this.listeners = new AbortController();
        const options = {signal: this.listeners.signal};
        this.box.addEventListener("click", () => this.openBox(), options);
        this.polygons.addEventListener("click", () => this.openPolygons(this.layer.value), options);
        this.layer.addEventListener("change", () => this.openPolygons(this.layer.value), options);
        this.renderChoices();
    }

    /** Whether the task is inspecting selected polygons, including while resolving point picks. @return {boolean} */
    get usesPolygons() { return this.area === "polygons"; }

    /** Reflect a sample supplied by another map action without opening the histogram.
     * @param {"box"|"whole"|"vector"|"selectedFeatures"} method The sampling method chosen by the raster workflow.
     * @return {void}
     */
    reflectSamplingMethod(method) {
        if (method === "selectedFeatures") return;
        this.read?.abort();
        if (this.prepared) this.releaseArea(this.prepared);
        this.prepared = null;
        this.read = null;
        this.refreshOnReturn = false;
        this.area = method === "box" ? "box" : null;
        this.scope.textContent = "";
        this.renderChoices();
    }

    /** Update available original polygons, cancelling work for the previous membership.
     * @param {SelectedPolygonLayer[]} choices One entry per selected polygon layer.
     * @return {void}
     */
    setChoices(choices) {
        this.choices = choices;
        this.read?.abort();
        const layerOptions = [{key: "", label: "Choose a polygon layer"}, ...choices];
        this.layer.replaceChildren(...layerOptions.map(({key, label}) => {
            const option = this.document.createElement("option");
            option.value = key;
            option.textContent = label;
            return option;
        }));
        this.layer.value = choices.length === 1 ? choices[0].key : "";
        this.renderChoices();
        if (this.usesPolygons) {
            this.refreshOnReturn = true;
            if (this.active) this.open();
        }
    }

    /** Pause a pending point-pick lookup when the user leaves the histogram.
     * @param {boolean} active Whether the histogram placement or result page is visible.
     * @return {void}
     */
    setActive(active) {
        if (this.active === active) return;
        this.active = active;
        if (!active && this.read) {
            this.read.abort();
            this.refreshOnReturn = true;
        }
        if (active && this.refreshOnReturn) queueMicrotask(() => {
            if (this.active && this.refreshOnReturn) this.open();
        });
    }

    /** Open the histogram on the current selection, or on the box when the selection has no polygons. @return {void} */
    open() {
        const retained = this.usesPolygons && this.choices.some(choice => choice.key === this.requestedKey);
        if (retained) void this.openPolygons(this.requestedKey);
        else if (this.choices.some(choice => choice.scope !== "layer")) void this.openPolygons(this.layer.value);
        else this.openBox();
    }

    /** Return the pointer and histogram to the sampling box. @return {void} */
    openBox() {
        this.reflectSamplingMethod("box");
        this.chooseArea("box");
    }

    /** Sample the selected original features from one polygon layer, or ask which layer to use.
     * @param {string} key Selected layer key, or an empty string for a mixed point pick.
     * @return {Promise<void>} Completes after the result opens, is superseded or displays an error.
     */
    async openPolygons(key) {
        if (!this.choices.length) return;
        this.read?.abort();
        if (this.prepared) { this.clearPolygons(); this.releaseArea(this.prepared); }
        this.prepared = null;
        this.area = "polygons";
        this.refreshOnReturn = false;
        this.layer.value = key;
        this.renderChoices();
        const layer = this.choices.find(choice => choice.key === key);
        this.requestedKey = key;
        const read = this.read = layer ? new AbortController() : null;
        this.scope.textContent = !layer ? "Choose one layer to sample." :
            layer.scope === "layer" ? "Reading matching polygons…" : "Reading selected polygons…";
        this.chooseArea("polygons");
        if (!read || read.signal.aborted) return;
        try {
            const selection = await layer.read(read.signal);
            if (read.signal.aborted) return;
            const area = await this.prepareArea(selection);
            if (read.signal.aborted) { this.releaseArea(area); return; }
            this.prepared = area;
            const label = layer.label + " · " + layer.count.toLocaleString() +
                (layer.scope === "layer" ? " matching" : "") + (layer.count === 1 ? " polygon" : " polygons combined");
            this.scope.textContent = label;
            this.samplePolygons(area, label);
        } catch (error) {
            if (!read.signal.aborted) this.scope.textContent = error.message;
        } finally {
            if (this.read === read) this.read = null;
        }
    }

    /** Show the count and layer choice for the polygon area alongside the box option. @return {void} */
    renderChoices() {
        const layer = this.choices.find(choice => choice.key === this.layer.value);
        const count = layer?.count ?? this.choices.reduce((total, choice) => total + choice.count, 0);
        const label = (layer ?? this.choices[0])?.scope === "layer" ? "Matching polygons" : "Selected polygons";
        const across = !layer && this.choices.length > 1 ? ` across ${this.choices.length} layers` : "";
        this.polygons.textContent = count ? `${label} (${count.toLocaleString()}${across})` : label;
        this.polygons.disabled = !count;
        this.polygons.setAttribute("aria-pressed", String(this.usesPolygons));
        this.box.setAttribute("aria-pressed", String(this.area === "box"));
        this.layerChoice.hidden = !this.usesPolygons || this.choices.length < 2;
    }

    /** Detach controls and cancel any original-feature lookup. @return {void} */
    destroy() {
        this.active = false;
        this.listeners.abort();
        this.read?.abort();
        if (this.prepared) this.releaseArea(this.prepared);
    }
}

/** Choose a sampling box, selected features or the applied polygons of one map layer. */
/** @typedef {import("./vector/selection-analysis.js").SelectedPolygonLayer} SelectedPolygonLayer */
/** @typedef {import("./vector/selection-analysis.js").PolygonLayerChoice} PolygonLayerChoice */

/** Describe a layer's applied filter and polygon membership without editing either.
 * @param {PolygonLayerChoice} layer Polygon source offered for sampling.
 * @return {string} Scope shown beside the chosen source and in the list of alternatives.
 */
function describePolygonLayer({counts, filterSummary}) {
    if (filterSummary) {
        const matches = counts ? `${counts.matched.toLocaleString()} of ${counts.total.toLocaleString()} polygons match` : "Count unavailable";
        return `Filtered · ${matches} · ${filterSummary}`;
    }
    if (!counts) return "Whole layer";
    return `Whole layer · ${counts.total.toLocaleString()} ${counts.total === 1 ? "polygon" : "polygons"}`;
}

/** Keep histogram area controls and the requested polygon membership together across placement and results. */
export class HistogramAreaPicker {
    /** Bind the sample area controls to the map's existing histogram workflow.
     * @param {Document} document Document containing the histogram controls.
     * @param {Object} actions Handlers supplied by browser composition.
     * @param {(area:"box"|"polygons")=>void} actions.chooseArea Open the task with its matching map pointer.
     * @param {(selection:Object,label:string,scope:"Selected polygons"|"Polygon layer")=>void} actions.samplePolygons Show the named polygon scope with its raster results.
     * @param {(selection:Object,signal:AbortSignal)=>Promise<{selection:Object,matched:number,total:number}>} actions.readLayer Resolve a layer without known counts after the user chooses it.
     * @param {(selection:Object)=>Promise<Object>} [actions.prepareArea] Prepare a vector input for the interactive raster reader.
     * @param {(area:Object)=>void} [actions.releaseArea] Release a prepared session-owned drawing.
     * @param {()=>void} [actions.clearPolygons] Invalidate results when their selected membership changes.
     */
    constructor(document, {chooseArea, samplePolygons, readLayer, prepareArea = async selection => selection, releaseArea = () => {}, clearPolygons = () => {}}) {
        this.document = document;
        this.chooseArea = chooseArea;
        this.prepareArea = prepareArea;
        this.releaseArea = releaseArea;
        this.clearPolygons = clearPolygons;
        this.prepared = null;
        this.samplePolygons = samplePolygons;
        this.readLayer = readLayer;
        this.element = document.querySelector("#histogram-area-picker");
        this.areaInputs = {
            box: document.querySelector("#histogram-area-box"),
            polygons: document.querySelector("#histogram-area-polygons"),
            layer: document.querySelector("#histogram-area-layer"),
        };
        this.layerChoice = document.querySelector("#histogram-polygon-layer-choice");
        this.layer = document.querySelector("#histogram-polygon-layer");
        this.scope = document.querySelector("#histogram-area-scope");
        this.summary = document.querySelector("#histogram-layer-summary");
        this.current = document.querySelector("#histogram-current-sample");
        this.retry = document.querySelector("#histogram-area-retry");
        /** @type {"layer"|"polygons"|null} Choice awaiting a source. The displayed sample still belongs to this.area. */
        this.pendingArea = null;
        /** @type {PolygonLayerChoice[]} */
        this.layers = [];
        /** @type {SelectedPolygonLayer[]} */
        this.choices = [];
        /** @type {"box"|"polygons"|"layer"|null} Area being inspected, or null for an external scope. */
        this.area = null;
        this.active = false;
        this.requestedKey = "";
        /** @type {"changedLayer"|"polygons"|null} Reason to restore the sample when the histogram next opens. */
        this.pendingRefresh = null;
        /** @type {AbortController|null} */
        this.read = null;
        this.listeners = new AbortController();
        const options = {signal: this.listeners.signal};
        for (const [area, radio] of Object.entries(this.areaInputs)) {
            radio.addEventListener("change", () => {
                if (area === this.area) {
                    this.pendingArea = null;
                    this.renderChoices();
                } else if (area === "box") this.openBox();
                else if (area === "polygons" && this.choices.length === 1) {
                    void this.openPolygons(this.choices[0].key);
                } else {
                    this.pendingArea = area;
                    this.renderChoices();
                }
            }, options);
        }
        this.layer.addEventListener("change", () => {
            void this.openPolygons(this.layer.value, this.pendingArea ?? this.area);
        }, options);
        this.retry.addEventListener("click", () => this.open(), options);
        this.element.addEventListener("keydown", event => {
            if (event.key !== "Escape" || !this.pendingArea) return;
            event.preventDefault();
            event.stopPropagation();
            this.pendingArea = null;
            this.renderChoices();
            this.areaInputs[this.area ?? "box"].focus();
        }, options);
        this.renderChoices();
    }

    /** Whether the current sample uses polygons instead of a sampling box. @return {boolean} */
    get usesPolygons() { return this.area === "polygons" || this.area === "layer"; }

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
        this.pendingRefresh = null;
        this.area = method === "box" ? "box" : null;
        this.pendingArea = null;
        this.retry.hidden = true;
        this.scope.textContent = "";
        this.scope.classList.remove("visually-hidden");
        this.renderChoices();
    }

    /** Keep layer membership independent of changes to the point pick or lasso.
     * @param {SelectedPolygonLayer[]} choices Feature choices also used for downloads.
     * @param {PolygonLayerChoice[]} [layers] Independently selectable map views.
     * @return {void}
     */
    setChoices(choices, layers = []) {
        const previous = this.layers.find(layer => layer.key === this.requestedKey);
        this.layers = layers.map(layer => ({...layer}));
        this.choices = choices.filter(choice => choice.scope !== "layer");
        if ((this.pendingArea === "layer" && !layers.length) ||
            (this.pendingArea === "polygons" && !this.choices.length)) this.pendingArea = null;
        if (this.area === "layer") {
            const current = this.layers.find(layer => layer.key === this.requestedKey);
            if (current && current.identity === previous.identity && current.counts?.matched !== 0) {
                current.counts ??= previous.counts;
                this.renderChoices();
                return;
            }
            this.clearPolygons();
            this.reflectSamplingMethod("box");
            this.pendingRefresh = "changedLayer";
            if (this.active) this.open();
            return;
        }
        this.renderChoices();
        if (this.usesPolygons) {
            this.read?.abort();
            this.pendingRefresh = "polygons";
            if (this.active) this.open();
        }
    }

    /** Pause a polygon lookup on exit and restore the correct sample after a filter edit or interrupted read.
     * @param {boolean} active Whether the histogram placement or result page is visible.
     * @return {void}
     */
    setActive(active) {
        if (this.active === active) return;
        this.active = active;
        if (!active && this.pendingArea) {
            this.pendingArea = null;
            this.renderChoices();
        }
        if (!active && this.read) {
            this.read.abort();
            this.pendingRefresh = "polygons";
        }
        if (active && this.pendingRefresh) queueMicrotask(() => {
            if (this.active && this.pendingRefresh) this.open();
        });
    }

    /** Restore the box after a layer change, otherwise reopen the current layer, selection or box. @return {void} */
    open() {
        if (this.pendingRefresh === "changedLayer") {
            this.openBox();
            this.scope.textContent = "The polygon layer changed. Choose a layer to sample again.";
            return;
        }
        if (this.area === "layer") void this.openPolygons(this.requestedKey, "layer");
        else if (this.area === "polygons" && this.choices.some(choice => choice.key === this.requestedKey)) void this.openPolygons(this.requestedKey);
        else if (this.choices.length) void this.openPolygons(this.choices.length === 1 ? this.choices[0].key : "");
        else this.openBox();
    }

    /** Return the pointer and histogram to the sampling box. @return {void} */
    openBox() {
        this.reflectSamplingMethod("box");
        this.chooseArea("box");
    }

    /** Sample one explicit layer or selected original features through the same raster workflow.
     * @param {string} key Map layer key, or an empty string for a mixed point pick.
     * @param {"polygons"|"layer"} [scope] Selected features or the layer's applied predicate.
     * @return {Promise<void>} Completes after the result opens, is superseded or displays an error.
     */
    async openPolygons(key, scope = "polygons") {
        const layer = scope === "layer" ? this.layers.find(choice => choice.key === key) : null;
        const selected = this.choices.find(choice => choice.key === key);
        if (scope === "layer" ? !layer || layer.counts?.matched === 0 : !this.choices.length) return;
        this.read?.abort();
        if (this.prepared) { this.clearPolygons(); this.releaseArea(this.prepared); }
        this.prepared = null;
        this.area = scope;
        this.pendingArea = null;
        this.retry.hidden = true;
        this.pendingRefresh = null;
        this.requestedKey = key;
        const read = this.read = layer || selected ? new AbortController() : null;
        this.scope.classList.remove("visually-hidden");
        this.scope.textContent = !read ? "Choose one layer to sample." :
            layer ? "Reading polygon layer…" : "Reading selected polygons…";
        this.renderChoices();
        this.chooseArea("polygons");
        if (!read || read.signal.aborted) return;
        try {
            let selection;
            if (layer && !layer.counts) {
                const result = await this.readLayer(layer.selection, read.signal);
                if (read.signal.aborted) return;
                const current = this.layers.find(item => item.key === key);
                current.counts = {matched: result.matched, total: result.total};
                selection = result.selection;
            } else selection = layer ? layer.selection : await selected.read(read.signal);
            if (read.signal.aborted) return;
            const area = await this.prepareArea(selection);
            if (read.signal.aborted) { this.releaseArea(area); return; }
            this.prepared = area;
            const current = layer ? this.layers.find(item => item.key === key) : selected;
            const count = layer ? current.counts.matched : selected.count;
            const label = current.label + (layer && !layer.filterSummary ? " · Whole layer" : "") +
                " · " + count.toLocaleString() + (layer?.filterSummary ? " matching" : "") +
                (count === 1 ? " polygon" : " polygons combined");
            this.scope.textContent = label;
            this.scope.classList.add("visually-hidden");
            this.renderChoices();
            this.samplePolygons(area, label, layer ? "Polygon layer" : "Selected polygons");
        } catch (error) {
            if (!read.signal.aborted) {
                this.scope.classList.remove("visually-hidden");
                this.scope.textContent = error.message;
                this.retry.hidden = false;
            }
        } finally {
            if (this.read === read) this.read = null;
        }
    }

    /** Show the requested area and explain which polygons or box still supply the displayed results.
     * @return {void}
     */
    renderChoices() {
        const mode = this.pendingArea ?? this.area;
        const selected = this.area === "polygons" && this.choices.find(choice => choice.key === this.requestedKey);
        const count = selected ? selected.count : this.choices.reduce((total, choice) => total + choice.count, 0);
        const across = !selected && this.choices.length > 1 ? ` across ${this.choices.length} layers` : "";
        const {polygons, layer} = this.areaInputs;
        polygons.setAttribute("aria-label", count ? `Selected polygons (${count.toLocaleString()}${across})` : "Selected polygons");
        polygons.disabled = !count;
        layer.disabled = !this.layers.length;
        for (const [radio, help] of [[polygons, "histogram-selection-help"], [layer, "histogram-layer-help"]]) {
            if (radio.disabled) radio.setAttribute("aria-describedby", help);
            else radio.removeAttribute("aria-describedby");
            radio.title = radio.disabled ? this.document.querySelector("#" + help).textContent : radio.getAttribute("aria-label") ?? "";
        }
        for (const [area, radio] of Object.entries(this.areaInputs)) radio.checked = area === (mode ?? "box");
        this.element.classList.toggle("is-choosing-layer", !!this.pendingArea);
        this.current.hidden = !this.pendingArea || !this.area;
        if (!this.current.hidden) {
            const km = this.document.querySelector("#raster-sample-window-number").value;
            this.current.textContent = this.area === "box" ? `Using the ${km} km sampling box` : "Current sample · " + this.scope.textContent;
        }
        this.layerChoice.hidden = mode !== "polygons" && mode !== "layer";
        this.summary.hidden = true;
        this.summary.textContent = "";
        if (this.layerChoice.hidden) return;
        const key = this.pendingArea ? "" : this.requestedKey;
        const placeholder = this.document.createElement("option");
        placeholder.textContent = "Choose polygon layer";
        placeholder.value = "";
        placeholder.disabled = true;
        const choices = mode === "layer" ? this.layers : this.choices;
        this.layer.replaceChildren(placeholder, ...choices.map(choice => {
            const option = this.document.createElement("option");
            option.value = choice.key;
            option.textContent = choice.label;
            if ("counts" in choice) {
                option.disabled = choice.counts?.matched === 0;
                if (choice.key !== key) option.textContent += " · " + describePolygonLayer(choice);
            }
            return option;
        }));
        this.layer.value = key;
        const source = this.layers.find(choice => choice.key === key);
        this.layer.title = (mode === "layer" ? source : selected)?.label ?? "";
        if (mode === "layer" && source) this.summary.textContent = describePolygonLayer(source);
        if (mode === "polygons" && selected && key) {
            const available = source?.counts?.matched;
            const total = available == null ? "" : " of " + available.toLocaleString() + (source.filterSummary ? " matching" : "");
            this.summary.textContent = count.toLocaleString() + total +
                ((available ?? count) === 1 ? " polygon selected" : " polygons selected");
        }
        this.summary.hidden = !this.summary.textContent;
    }

    /** Detach controls and cancel any original-feature lookup. @return {void} */
    destroy() {
        this.active = false;
        this.listeners.abort();
        this.read?.abort();
        if (this.prepared) this.releaseArea(this.prepared);
    }
}

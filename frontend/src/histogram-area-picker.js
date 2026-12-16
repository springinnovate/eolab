/** Choose a sampling box, selected features or the applied polygons of one map layer. */
/** @typedef {import("./vector/selection-analysis.js").SelectedPolygonLayer} SelectedPolygonLayer */
/** @typedef {import("./vector/selection-analysis.js").PolygonLayerChoice} PolygonLayerChoice */

/** Create a decorative symbol for a polygon layer, its filter or the active choice.
 * @param {Document} document Histogram document.
 * @param {string} path SVG path data.
 * @param {number} size Width and height of the square coordinate system.
 * @return {SVGSVGElement} Non-interactive icon.
 */
function layerIcon(document, path, size) {
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("viewBox", `0 0 ${size} ${size}`);
    svg.setAttribute("aria-hidden", "true");
    const shape = document.createElementNS(svg.namespaceURI, "path");
    shape.setAttribute("d", path);
    svg.append(shape);
    return svg;
}

/** Show the same name, filter and coverage in the list and in its collapsed button.
 * @param {HTMLButtonElement} button Layer choice or summary.
 * @param {PolygonLayerChoice} layer Original map layer and applied filter.
 * @param {number} index Position in the map layer list, used for the swatch.
 * @param {boolean} summary Whether this row reopens the list.
 * @return {void}
 */
function renderLayerRow(button, layer, index, summary) {
    const document = button.ownerDocument;
    const details = document.createElement("span");
    const name = document.createElement("strong");
    name.textContent = layer.label;
    const coverage = document.createElement("span");
    const count = document.createElement("span");
    count.setAttribute("class", "histogram-layer-count");
    details.append(name, coverage);
    const {counts, filterSummary} = layer;
    if (filterSummary) {
        const badge = document.createElement("span");
        badge.className = "histogram-filter-flag";
        badge.append(layerIcon(document, "M2 3h16l-6.4 7.6V16l-3.2 1v-6.4Z", 20), "Filtered");
        coverage.append(badge);
        count.textContent = counts ? `${counts.matched.toLocaleString()} of ${counts.total.toLocaleString()} polygons match` : "Count unavailable";
        const rule = document.createElement("small");
        rule.textContent = filterSummary;
        details.append(rule);
    } else {
        count.textContent = "Whole layer" + (counts ? ` · ${counts.total.toLocaleString()} ${counts.total === 1 ? "polygon" : "polygons"}` : "");
    }
    coverage.append(count);
    const icon = layerIcon(document, "m3 8 9-5 9 4-2 11-11 3-5-6Z", 24);
    button.dataset.swatch = String(index % 3);
    button.replaceChildren(icon, details);
    if (summary) {
        const change = document.createElement("span");
        change.textContent = "Change";
        button.append(change);
        button.setAttribute("aria-label", `Change polygon layer. ${layer.label} · ${count.textContent}` +
            (filterSummary ? " · " + filterSummary : ""));
    } else {
        button.append(layerIcon(document, "m3 10 4.5 4.5L17 5", 20));
    }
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
        this.box = document.querySelector("#histogram-area-box");
        this.polygons = document.querySelector("#histogram-area-polygons");
        this.layerChoice = document.querySelector("#histogram-polygon-layer-choice");
        this.layer = document.querySelector("#histogram-polygon-layer");
        this.scope = document.querySelector("#histogram-area-scope");
        this.controls = document.querySelector("#histogram-area-controls");
        this.trigger = document.querySelector("#histogram-area-layer");
        this.list = document.querySelector("#histogram-layer-options");
        this.summary = document.querySelector("#histogram-layer-summary");
        this.current = document.querySelector("#histogram-current-sample");
        this.help = document.querySelector("#histogram-selection-help");
        this.selectedSummary = document.querySelector("#histogram-selected-summary");
        this.expanded = false;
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
        this.box.addEventListener("click", () => this.openBox(), options);
        this.polygons.addEventListener("click", () => this.openPolygons(this.layer.value), options);
        this.layer.addEventListener("change", () => this.openPolygons(this.layer.value), options);
        this.trigger.addEventListener("click", () => this.toggleList(!this.expanded), options);
        this.summary.addEventListener("click", () => this.toggleList(true, true), options);
        this.controls.addEventListener("keydown", event => this.navigateList(event), options);
        document.addEventListener("click", event => {
            if (this.expanded && !this.controls.contains(event.target)) this.toggleList(false);
        }, options);
        this.renderChoices();
    }

    /** Whether the current sample uses polygons instead of a sampling box. @return {boolean} */
    get usesPolygons() { return this.area === "polygons" || this.area === "layer"; }

    /** Browse layer choices without starting a read or changing the current sample.
     * @param {boolean} open Whether to expand the list.
     * @param {boolean} [focus] Focus the current layer or the first enabled choice.
     * @return {void}
     */
    toggleList(open, focus = false) {
        this.expanded = open;
        this.renderChoices();
        if (focus) {
            const rows = [...this.list.children];
            (rows.find(row => row.getAttribute("aria-current") === "true") ??
                rows.find(row => !row.disabled) ?? this.trigger).focus();
        }
    }

    /** Move within the attached list or return to its button without leaving the histogram.
     * @param {KeyboardEvent} event Key pressed in the sample area controls.
     * @return {void}
     */
    navigateList(event) {
        const {key, target} = event;
        if (key === "Escape" && this.expanded) {
            this.toggleList(false);
            this.trigger.focus();
        } else if (target === this.trigger && ["ArrowDown", "ArrowUp"].includes(key)) {
            this.toggleList(true, true);
        } else if (this.list.contains(target) && ["ArrowDown", "ArrowUp", "Home", "End"].includes(key)) {
            const rows = [...this.list.children].filter(row => !row.disabled);
            const next = key === "Home" ? 0 : key === "End" ? rows.length - 1 :
                (rows.indexOf(target) + (key === "ArrowDown" ? 1 : -1) + rows.length) % rows.length;
            rows[next].focus();
        } else return;
        event.preventDefault();
        event.stopPropagation();
    }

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
        this.expanded = false;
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
        const layerOptions = [{key: "", label: "Choose a polygon layer"}, ...this.choices];
        this.layer.replaceChildren(...layerOptions.map(({key, label}) => {
            const option = this.document.createElement("option");
            option.value = key;
            option.textContent = label;
            return option;
        }));
        this.layer.value = this.choices.length === 1 ? this.choices[0].key : "";
        if (!layers.length) this.expanded = false;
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
        if (!active && this.expanded) this.toggleList(false);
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
        else if (this.choices.length) void this.openPolygons(this.layer.value);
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
        this.expanded = false;
        this.pendingRefresh = null;
        if (!layer) this.layer.value = key;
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
            }
        } finally {
            if (this.read === read) this.read = null;
        }
    }

    /** Present the current sample and independently expandable layer list. @return {void} */
    renderChoices() {
        const layer = this.choices.find(choice => choice.key === this.layer.value);
        const count = layer?.count ?? this.choices.reduce((total, choice) => total + choice.count, 0);
        const label = "Selected polygons";
        const across = !layer && this.choices.length > 1 ? ` across ${this.choices.length} layers` : "";
        this.polygons.textContent = count ? `${label} (${count.toLocaleString()}${across})` : label;
        this.polygons.disabled = !count;
        this.polygons.setAttribute("aria-pressed", String(this.area === "polygons"));
        this.box.setAttribute("aria-pressed", String(this.area === "box"));
        this.layerChoice.hidden = this.expanded || this.area !== "polygons" || this.choices.length < 2;
        this.help.hidden = this.expanded || !!count || this.area !== "box";
        if (this.help.hidden) this.polygons.removeAttribute("aria-describedby");
        else this.polygons.setAttribute("aria-describedby", "histogram-selection-help");
        this.selectedSummary.hidden = this.expanded || this.area !== "polygons" || !layer;
        if (!this.selectedSummary.hidden) {
            const view = this.layers.find(choice => choice.key === layer.key);
            const available = view?.counts?.matched;
            const total = available == null ? "" : " of " + available.toLocaleString() + (view.filterSummary ? " matching" : "");
            this.document.querySelector("#histogram-selected-name").textContent = layer.label;
            this.document.querySelector("#histogram-selected-count").textContent =
                count.toLocaleString() + total + ((available ?? count) === 1 ? " polygon selected" : " polygons selected");
        }
        this.trigger.disabled = !this.layers.length;
        this.trigger.setAttribute("aria-pressed", String(this.area === "layer"));
        this.trigger.setAttribute("aria-expanded", String(this.expanded));
        this.list.hidden = !this.expanded;
        this.summary.hidden = this.expanded || this.area !== "layer";
        if (this.expanded) {
            const focused = [...this.list.children].find(row => row === this.document.activeElement)?.value;
            this.list.replaceChildren(...this.layers.map((choice, index) => {
                const button = this.document.createElement("button");
                button.type = "button";
                button.value = choice.key;
                button.disabled = choice.counts?.matched === 0;
                button.setAttribute("aria-current", String(this.area === "layer" && this.requestedKey === choice.key));
                renderLayerRow(button, choice, index, false);
                button.addEventListener("click", () => {
                    this.trigger.focus();
                    void this.openPolygons(choice.key, "layer");
                });
                return button;
            }));
            if (focused) [...this.list.children].find(row => row.value === focused && !row.disabled)?.focus();
        } else if (!this.summary.hidden) {
            const index = this.layers.findIndex(choice => choice.key === this.requestedKey);
            renderLayerRow(this.summary, this.layers[index], index, true);
        }
        this.current.hidden = !this.expanded || !this.area;
        if (!this.current.hidden) {
            const km = this.document.querySelector("#raster-sample-window-number").value;
            const sample = this.area === "box" ? "Sampling box" + (km ? " · " + km + " km wide" : "") : this.scope.textContent;
            this.current.textContent = "Current sample · " + sample;
        }
    }

    /** Detach controls and cancel any original-feature lookup. @return {void} */
    destroy() {
        this.active = false;
        this.listeners.abort();
        this.read?.abort();
        if (this.prepared) this.releaseArea(this.prepared);
    }
}

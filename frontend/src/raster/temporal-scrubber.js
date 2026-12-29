/** Browse and play the actual observations of one visible temporal map layer. */
import {dateParts, drawTimeTicks, setOptions, setTimelineDateText, TimelineDatePicker} from "./timeline-date-picker.js";
import {TimelineRange} from "./timeline-range.js";

/** @typedef {{key:string,label:string,visible:boolean,opacity:number,timeline?:import("./raster-viewer.js").TemporalMapTimeline|null}} TimelineLayer */
const PLAYBACK_LOOKAHEAD = 5;

/** Lead with the mapped quantity and retain the map name, date and any copy number.
 * @param {TimelineLayer} layer Visible temporal layer in the selector.
 * @return {string} Variable-first label with the original selection details.
 */
function timelineChoiceLabel(layer) {
    const {name, variableLabel} = layer.timeline;
    if (layer.label === variableLabel || layer.label.startsWith(variableLabel + " (")) return layer.label;
    const prefix = name + " · " + variableLabel;
    const source = layer.label.startsWith(prefix) ? name + layer.label.slice(prefix.length) : layer.label;
    return variableLabel + " · " + source;
}

/** Own the map timeline, including the user's preview and the lifetime of buffered frames. */
export class TemporalScrubber {
    /** @type {boolean} Hide both timeline controls while another display owns the map. */
    #suspended = false;

    /** Connect the floating playback control to Catalog-backed raster selections.
     * @param {HTMLElement} root Timeline panel positioned over the map.
     * @param {Object} actions Browser composition callbacks.
     * @param {(key:string,time:string)=>Promise<void>} actions.selectTime Show an admitted observation.
     * @param {(key:string,time:string,signal:AbortSignal)=>Promise<(()=>void)|null>} actions.prepare Prepare a publication and its viewport tiles.
     * @param {HTMLButtonElement} actions.openButton Map-corner button that reopens a collapsed timeline.
     * @param {()=>boolean} [actions.canCalculateRange] Whether this map offers the period-map tool.
     * @param {()=>import("../map-tiles.js").MapViewport|null} [actions.viewport] Visible area for timeline calculations.
     * @param {(kind:string,selection:Object|null)=>void} [actions.showPin] Offer a drawn date or the requested range as a pin.
     * @param {(request:Object,report:Function,signal:AbortSignal)=>Promise<Object>} [actions.calculateRange] Run a cached range and report progress.
     * @param {(key:string,result:Object,label:string,signal:AbortSignal)=>Promise<void>} [actions.showRange] Display the result in the chosen cube row.
     * @param {(key:string)=>void} [actions.restoreObservation] Restore the observation in that cube row.
     */
    constructor(root, actions) {
        this.root = root;
        this.actions = actions;
        this.controls = Object.fromEntries([...root.querySelectorAll("[data-timeline]")].map(n => [n.dataset.timeline, n]));
        const c = this.controls;
        this.layers = [];
        this.layer = null;
        this.preferredLayerKey = null;
        this.displayed = new Map();
        this.phase = "idle";
        this.frames = new Map();
        this.playing = false;
        this.replay = false;
        this.error = "";
        this.clock = null;
        this.action = null;
        this.preview = null;
        this.expanded = true;
        this.events = new AbortController();
        const options = {signal: this.events.signal};
        this.picker = new TimelineDatePicker(c, time => this.#select(time), options.signal);
        this.range = new TimelineRange(root, c, actions, options.signal, () => {
            this.pause();
            this.picker.close();
            this.#render();
        });
        c.layer.addEventListener("change", () => {
            this.preferredLayerKey = c.layer.value;
            this.#chooseLayer();
        }, options);
        c.stride.addEventListener("change", () => { this.pause(); this.#render(); }, options);
        c.speed.addEventListener("change", () => { clearTimeout(this.clock); this.clock = null; this.#render(); }, options);
        c.back.addEventListener("click", () => this.#select(this.#neighbor(-1)), options);
        c.forward.addEventListener("click", () => this.#select(this.#neighbor(1)), options);
        c.play.addEventListener("click", () => {
            if (this.playing) this.pause();
            else {
                this.picker.close();
                this.error = "";
                this.playing = true;
                this.replay = !this.#neighbor(1);
            }
            this.#render();
        }, options);
        c.options.addEventListener("click", () => {
            this.picker.close();
            this.#showOptions(c.settings.hidden);
        }, options);
        c.jump.addEventListener("click", () => {
            if (!c.picker.hidden) { this.picker.close(true); return; }
            this.#showOptions(false);
            this.pause();
            this.#render();
            const drawn = this.#drawn();
            this.picker.open(this.layer.timeline, drawn?.time ?? this.layer.timeline.time, Boolean(drawn));
        }, options);
        c.time.addEventListener("input", () => {
            const axis = this.layer?.timeline.axis;
            if (!axis) return;
            if (this.preview === null) { this.pause(); this.picker.close(); }
            this.preview = axis.nearest(c.time.valueAsNumber);
            this.#render();
        }, options);
        c.time.addEventListener("change", () => {
            const axis = this.layer?.timeline.axis;
            if (axis) this.#select(axis.time(this.preview ?? axis.nearest(c.time.valueAsNumber)));
        }, options);
        c.time.addEventListener("pointercancel", () => { this.preview = null; this.#render(); }, options);
        c.time.addEventListener("pointermove", event => {
            if (this.preview !== null || this.playing || !c.picker.hidden || event.pointerType !== "mouse") return;
            const axis = this.layer?.timeline.axis;
            if (!axis) return;
            const box = c.time.getBoundingClientRect(), half = 8;
            const ratio = (event.clientX - box.left - half) / Math.max(1, box.width - 2 * half);
            this.#bubble(axis.nearest(axis.keys.at(0) + ratio * (axis.keys.at(axis.count - 1) - axis.keys.at(0))));
        }, options);
        c.time.addEventListener("pointerleave", () => { if (this.preview === null) c.bubble.hidden = true; }, options);
        c.time.addEventListener("keydown", event => {
            const axis = this.layer?.timeline.axis;
            if (!axis) return;
            const direction = {ArrowLeft: -1, ArrowDown: -1, ArrowRight: 1, ArrowUp: 1}[event.key];
            if (direction || event.key === "Home" || event.key === "End") {
                event.preventDefault();
                this.#select(direction ? this.#neighbor(direction) : axis.time(event.key === "Home" ? 0 : axis.count - 1));
            }
        }, options);
        root.addEventListener("keydown", event => {
            event.stopPropagation();
            if (event.key !== "Escape") return;
            if (!c.picker.hidden) this.picker.close(true);
            else if (!c.settings.hidden) {
                this.#showOptions(false);
                c.options.focus();
            }
        }, options);
        root.ownerDocument.addEventListener("pointerdown", event => {
            // Keep the header and date controls under the pointer until their own click fires.
            if (!c.picker.hidden && !c.picker.contains(event.target) && !c.jump.contains(event.target) &&
                !c.layer.contains(event.target) && !c.close.contains(event.target) && !c.options.contains(event.target)) this.picker.close();
        }, options);
        root.ownerDocument.addEventListener("visibilitychange", () => {
            if (root.ownerDocument.hidden) { this.pause(); this.#render(); }
        }, options);
        c.close.addEventListener("click", () => this.#setExpanded(false), options);
        actions.openButton.addEventListener("click", () => this.#setExpanded(true), options);
        actions.openButton.addEventListener("keydown", event => event.stopPropagation(), options);
        this.resize = new root.ownerDocument.defaultView.ResizeObserver(() => {
            root.parentElement.style.setProperty("--timeline-height", root.offsetHeight + "px");
            if (this.layer?.timeline.axis && !root.hidden && this.tickWidth !== c.rail.clientWidth) this.#ticks();
        });
        this.resize.observe(root);
    }

    /** Keep the preferred cube across visibility changes and reopen for newly visible cubes without moving focus.
     * @param {TimelineLayer[]} layers Current Map contents snapshots in drawing order.
     * @return {void}
     */
    setLayers(layers) {
        const cubes = layers.filter(layer => layer.timeline && layer.opacity > 0);
        const visible = cubes.filter(layer => layer.visible);
        if (!this.expanded) {
            const previousKeys = new Set(this.layers.map(layer => layer.key));
            this.expanded = visible.some(layer => !previousKeys.has(layer.key));
        }
        this.layers = visible;
        this.range.setLayers(cubes);
        if (!cubes.some(layer => layer.key === this.preferredLayerKey)) this.preferredLayerKey = null;
        this.#chooseLayer();
    }

    /** Update visible ranges for the new area even when the timeline is collapsed.
     * @return {void}
     */
    viewportChanged() { this.range.viewportChanged(); }

    /** Report what has actually drawn in the viewport, independently of publication.
     * @param {{phase:string}} status Current drawing status.
     * @param {Map<string,{time:string,variable:string,intervalStart?:string,outsideViewport?:boolean}>} displayed Drawn or out-of-viewport frames.
     * @return {void}
     */
    setMapStatus(status, displayed) {
        this.phase = status.phase;
        this.displayed = displayed;
        this.range.setFrames(displayed);
        this.#render();
    }

    /** Pause playback and hide the timeline, or restore its previous expanded or collapsed state.
     * @param {boolean} suspended Whether to hide the player and its reopen button.
     * @return {void}
     */
    setSuspended(suspended) {
        this.#suspended = suspended;
        if (suspended) {
            this.pause();
            this.picker.close();
        }
        this.#chooseLayer();
    }

    /** Cancel the timer and every speculative frame, retaining the selected observation.
     * @return {void}
     */
    pause() {
        this.playing = false;
        this.replay = false;
        this.error = "";
        this.action = null;
        this.preview = null;
        clearTimeout(this.clock);
        this.clock = null;
        this.controls.bubble.hidden = true;
        for (const frame of this.frames.values()) frame.controller.abort();
        this.frames.clear();
    }

    /** Hide both timeline controls, detach listeners and release buffered publications and tiles. @return {void} */
    destroy() {
        this.pause();
        this.events.abort();
        this.resize.disconnect();
        this.root.hidden = true;
        this.actions.openButton.hidden = true;
    }

    /** Toggle the secondary controls without interrupting a playing observation.
     * @param {boolean} visible Whether to show source details, map view, timing and saving.
     * @return {void}
     */
    #showOptions(visible) {
        this.controls.settings.hidden = !visible;
        this.controls.options.setAttribute("aria-expanded", String(visible));
    }

    /** Toggle the timeline on request and move focus to the newly visible button.
     * @param {boolean} expanded Whether to show the player or its map-corner button.
     * @return {void}
     */
    #setExpanded(expanded) {
        this.expanded = expanded;
        if (!expanded) {
            this.pause();
            this.picker.close();
        }
        this.#chooseLayer();
        (expanded ? this.controls.close : this.actions.openButton).focus({preventScroll: true});
    }

    /** Show a visible fallback while the preferred cube is hidden, without changing the user's choice.
     * @return {void}
     */
    #chooseLayer() {
        const old = this.layer, before = old?.timeline;
        this.layer = this.layers.find(layer => layer.key === this.preferredLayerKey) ??
            this.layers.find(layer => layer.key === old?.key) ?? this.layers[0];
        this.preferredLayerKey ??= this.layer?.key;
        const next = this.layer?.timeline;
        const changedAxis = next?.axis !== before?.axis || this.layer?.key !== old?.key;
        if (changedAxis) this.tickWidth = undefined;
        if (!next || changedAxis || next.navigationRevision !== before?.navigationRevision ||
            (next.time !== before?.time && this.action?.time !== next.time)) {
            this.pause(); this.picker.close();
        }
        this.root.hidden = this.#suspended || !next || !this.expanded;
        this.actions.openButton.hidden = this.#suspended || !next || this.expanded;
        this.actions.openButton.setAttribute("aria-expanded", String(!this.root.hidden));
        if (!next) {
            this.range.render(null, "");
            return;
        }
        if (!this.expanded) { this.#render(); return; }
        const c = this.controls;
        setOptions(c.layer, this.layers.map(layer => [layer.key, timelineChoiceLabel(layer)]));
        c.layer.value = this.layer.key;
        c.layer.title = this.layer.label;
        c.source.textContent = this.layer.label;
        if (next.axis && (changedAxis || this.tickWidth !== c.rail.clientWidth)) this.#ticks();
        this.#render();
    }

    /** Set elapsed-time bounds and draw the marks that fit the track. @return {void} */
    #ticks() {
        const c = this.controls, axis = this.layer.timeline.axis;
        this.tickWidth = c.rail.clientWidth;
        c.time.min = axis.keys.at(0);
        c.time.max = axis.keys.at(axis.count - 1);
        drawTimeTicks(c, axis, this.tickWidth, time => this.#select(time));
    }

    /** @return {Object|null} Frame actually visible for the selected variable. */
    #drawn() {
        const frame = this.displayed.get(this.layer.key);
        return frame?.variable === this.layer.timeline.variable && !frame.outsideViewport && !frame.range ? frame : null;
    }

    /** @param {number} direction Positive for forward, negative for backward.
     * @param {string} [from] UTC key to step from.
     * @return {string|null} Adjacent actual time at the selected step.
     */
    #neighbor(direction, from = this.layer.timeline.time) {
        return this.layer.timeline.axis?.neighbor(from, this.controls.stride.value, direction) ?? null;
    }

    /** Select a real time and supersede every pending playback or drag request.
     * @param {string|null} time Chosen UTC key or null at a range edge.
     * @return {void}
     */
    #select(time) {
        this.pause(); this.picker.close();
        if (time && time !== this.layer.timeline.time) void this.actions.selectTime(this.layer.key, time);
        this.#render();
    }

    /** Place a preview inside the track while pointing at its exact observation.
     * @param {number} index Zero-based observation.
     * @return {void}
     */
    #bubble(index) {
        const c = this.controls, {axis, period} = this.layer.timeline;
        const fraction = (axis.keys.at(index) - axis.keys.at(0)) / (axis.keys.at(axis.count - 1) - axis.keys.at(0) || 1);
        c.bubbleDate.textContent = dateParts(axis.time(index), period, axis.start(index)).filter(Boolean).join(" · ");
        c.bubble.hidden = false;
        const half = c.rail.ownerDocument.defaultView.matchMedia?.("(pointer: coarse)").matches ? 9 : 8;
        const pin = half + fraction * (c.rail.clientWidth - half * 2), width = c.bubble.offsetWidth;
        const left = Math.max(0, Math.min(pin - width / 2, c.rail.clientWidth - width));
        c.bubble.style.left = left + "px";
        c.bubble.style.setProperty("--timeline-tip-x", Math.max(5, Math.min(pin - left, width - 5)) + "px");
    }

    /** @return {boolean} Whether the chosen raster has drawn or lies outside this viewport. */
    #selectionReady() {
        const t = this.layer.timeline, frame = this.displayed.get(this.layer.key);
        return !t.loading && t.layerName != null && frame?.variable === t.variable && !frame.range && frame.time === t.time;
    }

    /** Update playback, track and on-map caption from selection and tile readiness. @return {void} */
    #render() {
        if (!this.layer) return;
        const c = this.controls, t = this.layer.timeline, axis = t.axis;
        const frame = this.displayed.get(this.layer.key), drawn = this.#drawn();
        const ready = this.#selectionReady();
        const failed = t.error || (!ready && !t.loading && t.layerName && ["incomplete", "error"].includes(this.phase));
        if (failed && this.playing) this.pause();
        const next = this.#neighbor(1);
        if (this.playing && !next && !this.replay && !this.action && ready) this.pause();
        const [date, clock] = drawn ? dateParts(drawn.time, t.period, drawn.intervalStart) :
            [frame?.outsideViewport && ready ? "Outside visible map area" : failed ? "Unavailable" : "Loading…", ""];
        setTimelineDateText(c.onDate, date);
        c.onHour.textContent = clock; c.onHour.hidden = !clock;
        this.range.render(this.layer, drawn ? [date,clock].filter(Boolean).join(" ") : "",
            frame?.variable === t.variable ? frame.range : null,
            frame?.outsideViewport ? "outside" : this.phase);
        if (this.root.hidden) return;
        const jumpLabel = drawn ? "Jump to date. On map, " : "Jump to date. ";
        c.jump.setAttribute("aria-label", jumpLabel + [date, clock].filter(Boolean).join(" "));
        c.jump.disabled = !axis;
        c.back.disabled = !this.#neighbor(-1); c.forward.disabled = !next;
        c.time.disabled = !axis || (axis.count < 2 && t.time === axis.time(0));
        if (!this.range.active) {
            const hint = this.playing ? "Pause to save the date shown on the map." :
                this.preview !== null ? "Release to show this date on the map." :
                "Starts hidden. With Remember your workspace on, the copy reopens for up to a year.";
            if (c.saveHint.textContent !== hint) c.saveHint.textContent = hint;
        }
        const detail = this.range.active ? "The copy keeps this time range." :
            `The copy stays at ${[date, clock].filter(Boolean).join(" ")}.`;
        if (c.savedDetail.textContent !== detail) c.savedDetail.textContent = detail;
        this.actions.showPin?.("observation", !this.range.active && ready && drawn && !failed && !this.playing && this.preview === null ? {
            key: this.layer.key, name: t.name, detail: [[date, clock].filter(Boolean).join(" "), t.variableLabel].join(" · "),
            source: {collectionId: t.collectionId, itemId: t.itemId, variable: t.variable, time: t.time},
        } : null);
        c.play.disabled = !this.playing && (!axis || !ready || Boolean(failed) || (!next && axis.time(0) === t.time));
        const action = this.playing ? "Pause" : next ? "Play" : "Replay";
        c.play.setAttribute("aria-label", action); c.play.title = action;
        c.playGlyph.textContent = this.playing ? "⏸︎" : "▶︎";
        c.status.textContent = t.error || this.error || (failed ? "Couldn’t display this observation. Choose another date or reload the missing tiles." : "");
        if (axis) {
            const time = this.preview === null ? t.time : axis.time(this.preview);
            c.time.value = Date.parse(time);
            c.time.setAttribute("aria-valuetext", dateParts(time, t.period, this.preview === null ?
                t.intervalStart : axis.start(this.preview)).filter(Boolean).join(" · "));
            const fraction = (Date.parse(time) - axis.keys.at(0)) / (axis.keys.at(axis.count - 1) - axis.keys.at(0) || 1);
            c.rail.style.setProperty("--timeline-progress", Math.min(1, Math.max(0, fraction)) * 100 + "%");
            if (this.preview !== null) this.#bubble(this.preview);
            for (const label of c.ticks.children) {
                if (label.value) label.setAttribute("aria-pressed", String(label.value === drawn?.time));
            }
        }
        if (!this.playing || this.action || !ready) return;
        const target = this.replay ? axis.time(0) : next;
        for (let time = target; time && this.frames.size < PLAYBACK_LOOKAHEAD; time = this.#neighbor(1, time)) {
            if (!this.frames.has(time)) {
                const controller = new AbortController();
                const ready = this.actions.prepare(this.layer.key, time, controller.signal).catch(() => null);
                this.frames.set(time, {controller, ready});
            }
        }
        this.clock ??= setTimeout(() => { this.clock = null; void this.#advance(target); }, 1000 / Number(c.speed.value));
    }

    /** Display the next frame only after its own timer, publication and tiles are ready.
     * @param {string} time Next chronological UTC key.
     * @return {Promise<void>} Completion after adoption, cancellation or a retryable error.
     */
    async #advance(time) {
        const frame = this.frames.get(time);
        if (!frame || !this.playing || !this.#selectionReady()) return;
        const action = this.action = {time};
        const show = await frame.ready;
        if (this.action !== action) return;
        if (!this.#selectionReady()) { this.action = null; return; }
        this.frames.delete(time);
        this.replay = false;
        if (show) show();
        else {
            this.pause();
            this.error = "Could not load the next observation. Press Play to retry or choose another date.";
        }
        frame.controller.abort();
        if (this.action === action) this.action = null;
        this.#render();
    }
}

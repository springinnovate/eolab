/** Edit a range of real cube observations without changing the displayed raster until calculation finishes. */
import {observationDate} from "../observation-period.js";
import {mapTileGrid, mapTileSelection, planMapTiles} from "../map-tiles.js";
import {dateParts} from "./timeline-date-picker.js";
import {formatRangeDescription} from "./temporal-layer-name.js";

/** @typedef {{signature:string,source:Object,metric:string,label:string,runLabel:string}} RangeChoice
 * Immutable dates and statistic submitted with Calculate for map. */

const names = {sum: "Sum", mean: "Mean", min: "Minimum", max: "Maximum"};

/** Format an observation for a native UTC field using its covered year, month, day or exact timestamp.
 * @param {Object} axis Admitted observation axis.
 * @param {number} index Observation ordinal.
 * @return {string} Sortable value matching the field's precision.
 */
function fieldValue(axis, index) {
    const time = axis.time(index), day = observationDate(time, axis.period);
    if (["year", "calendar_year"].includes(axis.period)) return day.slice(0, 4);
    if (["month", "calendar_month"].includes(axis.period)) return day.slice(0, 7);
    if (["day", "calendar_day"].includes(axis.period)) return day;
    return time.slice(0, 19).replace(/:00$/, "");
}

/** Locate the first observation at or after a field value, or strictly after its inclusive end.
 * @param {Object} axis Admitted axis with chronologically ordered labels.
 * @param {string} value Native UTC field value.
 * @param {boolean} after Whether to skip observations equal to the field.
 * @return {number} Ordinal, including the position just after the final observation.
 */
function boundary(axis, value, after) {
    let lo = 0, hi = axis.count;
    while (lo < hi) {
        const mid = Math.floor((lo + hi) / 2), candidate = fieldValue(axis, mid);
        if (candidate < value || (after && candidate === value)) lo = mid + 1;
        else hi = mid;
    }
    return lo;
}

/** Own the two endpoints, draft statistic and submitted result for each map-layer variable. */
export class TimelineRange {
    /** Connect range controls to explicit Processing and map callbacks supplied by composition.
     * @param {HTMLElement} root Timeline panel.
     * @param {Object} controls Timeline controls by data-timeline name.
     * @param {Object} actions Calculation, progress, display and permission callbacks.
     * @param {AbortSignal} signal Timeline lifetime.
     * @param {()=>void} onModeChange Stop playback and close the single-observation picker.
     */
    constructor(root, controls, actions, signal, onModeChange) {
        this.root = root;
        this.c = controls;
        this.actions = actions;
        this.notice = actions.notice;
        this.drafts = new Map();
        this.active = false;
        this.draft = null;
        const listen = (node, event, fn) => node.addEventListener(event, fn, {signal});
        listen(controls.view, "change", () => {
            if (!this.draft) return;
            this.draft.active = controls.view.value === "range" && Boolean(this.axis?.rangeCache);
            onModeChange();
            if (!this.draft.active) this.release(this.draft);
            this.render(this.layer, this.onMap, this.drawnRange, this.mapPhase);
        });
        for (const [side, grip] of [["start", controls.firstGrip], ["end", controls.lastGrip]]) {
            listen(controls[side], "input", () => { this.draft[side] = controls[side].value; this.update(); });
            listen(grip, "input", () => this.move(side, this.axis.nearest(Number(grip.value))));
            listen(grip, "keydown", event => {
                const {first, last} = this.selection();
                const pos = side === "start" ? first : last;
                const destination = {ArrowLeft: pos-1, ArrowDown: pos-1, ArrowRight: pos+1, ArrowUp: pos+1, Home: 0, End: this.axis.count-1}[event.key];
                if (destination !== undefined) { event.preventDefault(); this.move(side, destination); }
            });
        }
        const pointerIndex = event => {
            const rect = controls.rangeRail.getBoundingClientRect();
            const half = parseFloat(getComputedStyle(root).getPropertyValue("--timeline-thumb")) / 2;
            const fraction = Math.max(0, Math.min(1, (event.clientX-rect.left-half) / Math.max(1,rect.width-2*half)));
            const first = this.axis.keys.at(0);
            return this.axis.nearest(first + fraction*(this.axis.keys.at(this.axis.count-1)-first));
        };
        listen(controls.rangeRail,"pointerdown", event => {
            if (event.button || this.drag || !this.active) return;
            event.preventDefault();
            const pos = pointerIndex(event), {first,last} = this.selection();
            const side = pos <= (first+last)/2 ? "start" : "end";
            this.drag = {id:event.pointerId, side, original:this.draft[side]};
            (side === "start" ? controls.firstGrip : controls.lastGrip).focus();
            controls.rangeRail.setPointerCapture(event.pointerId); this.move(side,pos);
        });
        listen(controls.rangeRail,"pointermove", event => {
            if (this.drag?.id === event.pointerId) this.move(this.drag.side,pointerIndex(event));
        });
        listen(controls.rangeRail,"pointerup", event => {
            if (this.drag?.id === event.pointerId) { this.move(this.drag.side,pointerIndex(event)); this.drag = null; }
        });
        listen(controls.rangeRail,"pointercancel", event => {
            if (this.drag?.id === event.pointerId) { this.draft[this.drag.side] = this.drag.original; this.drag = null; this.update(); }
        });
        listen(controls.metric,"change", () => { this.draft.metric = controls.metric.value; this.update(); });
        listen(controls.calculate,"click", () => { void this.calculate(); });
        listen(controls.stopRun,"click", () => {
            this.#cancelCalculation(this.draft);
            this.update();
        });
        root.ownerDocument.defaultView.addEventListener?.("pagehide", () => {
            for (const draft of this.drafts.values()) this.release(draft);
        }, {signal});
        signal.addEventListener("abort", () => {
            for (const draft of this.drafts.values()) this.release(draft, false);
            this.drafts.clear();
            if (this.notice) this.notice.hidden = true;
        }, {once: true});
    }

    /** Keep hidden layers' selections and completed results, cancelling any unfinished calculations.
     * @param {{key:string,visible:boolean,timeline:{axis:Object|null,navigationRevision:number}}[]} layers
     *     Temporal rows with positive opacity, including unchecked rows.
     * @return {void}
     */
    setLayers(layers) {
        for (const [key, draft] of this.drafts) {
            const layer = layers.find(item => item.key === draft.sourceKey);
            const current = layer?.timeline;
            const navigated = current && current.navigationRevision !== draft.revision;
            if (current?.axis?.rangeCache && current.axis === draft.axis && !navigated && this.actions.canCalculateRange?.()) {
                const wasHidden = draft.hidden;
                draft.hidden = !layer.visible;
                if (draft.hidden) this.#cancelCalculation(draft);
                else if (wasHidden && draft.applied) this.loadArea(draft, draft.applied, true);
                continue;
            }
            this.drafts.delete(key);
            this.release(draft, !navigated);
        }
    }

    /** Release pending and displayed files after their cube view leaves range mode.
     * @param {Object} draft Range state owned by one cube view.
     * @param {boolean} [restore=true] Restore its observation if navigation is not already replacing it.
     * @return {void}
     */
    release(draft, restore = true) {
        const {result} = draft;
        this.#cancelCalculation(draft);
        Object.assign(draft, {active: false, result: null, applied: null, missingArea: false, message: ""});
        if (restore && result) this.actions.restoreObservation(draft.sourceKey);
        result?.lifetime.abort();
        for (const lifetime of draft.retired.values()) lifetime.abort();
        draft.retired.clear();
    }

    /** Release replaced files once the replacement frame actually reaches the map.
     * @param {Map<string,Object>} frames Drawn or outside-viewport frames by view key.
     * @return {void}
     */
    setFrames(frames) {
        this.frames = frames;
        for (const draft of this.drafts.values()) {
            const drawn = frames.get(draft.sourceKey)?.range?.id;
            for (const [id, lifetime] of draft.retired) {
                if (id !== drawn) { draft.retired.delete(id); lifetime.abort(); }
            }
        }
    }

    /** Update range availability and restore the draft for the selected catalog variable.
     * @param {Object|null} layer Selected temporal view.
     * @param {string} onMap Label of the observation actually drawn.
     * @param {{id:string,label:string}|null} [drawnRange=null] Range frame actually drawn for this view.
     * @param {string} [mapPhase=""] Tile loading state, including a frame outside the map area.
     * @return {void}
     */
    render(layer, onMap, drawnRange = null, mapPhase = "") {
        const t = layer?.timeline, axis = t?.axis;
        const key = t ? JSON.stringify([layer.key,t.variable]) : null;
        if (this.key !== key) this.drag = null;
        this.layer = layer; this.key = key; this.onMap = onMap; this.axis = axis; this.drawnRange = drawnRange;
        this.mapPhase = mapPhase;
        const allowed = Boolean(this.actions.canCalculateRange?.());
        this.c.viewField.hidden = !allowed;
        this.c.rangeOption.disabled = !axis?.rangeCache;
        this.draft = this.drafts.get(key);
        if (axis?.rangeCache && allowed && !this.draft) {
            this.draft = {sourceKey: layer.key, axis, revision: t.navigationRevision, retired: new Map(),
                start: fieldValue(axis, 0), end: fieldValue(axis, axis.count - 1), metric: "sum"};
            this.drafts.set(key, this.draft);
        }
        this.active = Boolean(allowed && axis?.rangeCache && this.draft?.active);
        this.root.dataset.range = String(this.active);
        this.c.view.value = this.active ? "range" : "single";
        this.c.feedback.hidden = !allowed || (!this.active && (!axis || Boolean(axis.rangeCache)));
        if (!this.active) {
            if (this.notice) this.notice.hidden = true;
            this.c.calculate.hidden = this.c.stopRun.hidden = this.c.progress.hidden = true;
            this.c.rangeState.textContent = ""; this.c.rangePlan.textContent = "";
            this.c.rangeDetail.textContent = "Range summaries are unavailable. Ask an administrator to build the cache for this variable.";
        } else this.update();
    }

    /** Resolve native field values to the included observations, preserving gaps.
     * @return {{first:number,last:number,count:number,error:string}} Inclusive ordinal range and any input error.
     */
    selection() {
        const {axis, draft} = this;
        const first = boundary(axis, draft.start, false);
        const last = boundary(axis, draft.end, true) - 1;
        const count = Math.max(0, last - first + 1);
        const error = !draft.start || !draft.end ? "Enter both ends of the range." :
            draft.start > draft.end ? "End must be on or after start." :
            draft.start < fieldValue(axis, 0) || draft.end > fieldValue(axis, axis.count - 1) ? "Choose dates within this cube’s coverage." :
            !count ? "No observations in this range." : "";
        return {first, last, count, error};
    }

    /** Snap a handle to an actual observation and keep it on its side of the other handle.
     * @param {"start"|"end"} side Moving endpoint.
     * @param {number} ordinal Destination observation.
     * @return {void}
     */
    move(side, ordinal) {
        const {first, last} = this.selection(), max = this.axis.count - 1;
        const at = side === "start" ? Math.min(ordinal, Math.max(0, last)) : Math.max(ordinal, Math.min(max, first));
        this.draft[side] = fieldValue(this.axis, Math.min(max, Math.max(0, at)));
        this.update();
    }

    /** Present the draft, estimated cost and the current run without changing any map layer. @return {void} */
    update() {
        if (!this.active) return;
        const {axis, draft, c} = this;
        const {first, last, count, error} = this.selection(), final = axis.count - 1;
        const low = Math.min(final, Math.max(0, first)), high = Math.min(final, Math.max(low, last));
        const min = axis.keys.at(0), max = axis.keys.at(final);
        const period = axis.period;
        const type = ["year", "calendar_year"].includes(period) ? "number" : ["month", "calendar_month"].includes(period) ? "month" :
            ["day", "calendar_day"].includes(period) ? "date" : "datetime-local";
        for (const [side, grip, index] of [["start", c.firstGrip, low], ["end", c.lastGrip, high]]) {
            const input = c[side];
            if (input.type !== type) input.type = type;
            input.step = "1";
            input.min = fieldValue(axis, 0);
            input.max = fieldValue(axis, final);
            if (input.value !== draft[side]) input.value = draft[side];
            grip.min = min; grip.max = max; grip.value = axis.keys.at(index);
            grip.setAttribute("aria-valuetext", dateParts(axis.time(index), period, axis.start(index)).filter(Boolean).join(" "));
        }
        c.startCaption.textContent = period === "explicit" ? "First period end (UTC)" : "Start (UTC)";
        c.endCaption.textContent = period === "explicit" ? "Last period end (UTC)" : "End (UTC)";
        c.rangeRail.style.setProperty("--range-first", (axis.keys.at(low) - min) / (max - min || 1) * 100 + "%");
        c.rangeRail.style.setProperty("--range-last", (axis.keys.at(high) - min) / (max - min || 1) * 100 + "%");
        c.firstLimit.textContent = fieldValue(axis, 0).replace("T", " ");
        c.lastLimit.textContent = fieldValue(axis, final).replace("T", " ");
        c.metric.value = draft.metric;
        const signature = JSON.stringify([draft.start, draft.end, draft.metric]);
        if (draft.pending && draft.pending !== draft.applied && draft.pending.signature !== signature) {
            this.#cancelCalculation(draft);
        }
        const running = Boolean(draft.run);
        const loadingArea = running && draft.pending === draft.applied;
        const sameRange = draft.result?.choice.signature === signature && this.drawnRange?.id === draft.result.id;
        const ready = !draft.missingArea && draft.result?.choice.signature === signature;
        const shown = ready && sameRange;
        const megapixels = axis.rangeCache.width * axis.rangeCache.height * this.visibleFraction() / 1e6;
        const seconds = Math.ceil(2 + megapixels * (draft.metric === "min" || draft.metric === "max" ? 2 : 1));
        const estimate = seconds < 45 ? `roughly ${seconds}–${seconds * 3} seconds` :
            `roughly ${Math.ceil(seconds / 60)}–${Math.ceil(seconds * 3 / 60)} minutes`;
        draft.estimate = {lowerSeconds: seconds, upperSeconds: seconds * 3};
        c.feedback.dataset.ready = String(Boolean(shown));
        const publicationFailed = ready && Boolean(this.layer.timeline.error);
        const drawFailed = ready && !shown && (publicationFailed || ["incomplete", "error"].includes(this.mapPhase));
        c.rangeState.textContent = error || (shown ? this.mapPhase === "outside" ? "Outside map area" : "On map" :
            loadingArea ? "Loading new areas…" : running ? "Calculating" : drawFailed ? "Could not draw range" : ready ? "Drawing range…" : "Draft selection");
        c.rangePlan.textContent = error ? "" : `${count} ${count === 1 ? "observation" : "observations"} included` +
            (!running && !ready ? ` · ${estimate}` : "");
        c.calculate.hidden = Boolean((ready && !publicationFailed) || running); c.calculate.disabled = Boolean(error);
        c.calculate.textContent = publicationFailed ? "Retry map display" : "Calculate for map";
        c.stopRun.hidden = !running; c.progress.hidden = !running;
        if (running && draft.progress?.total) { c.progress.max = draft.progress.total; c.progress.value = draft.progress.done; }
        else c.progress.removeAttribute("value");
        const displayed = this.mapPhase === "outside" ? "" : this.drawnRange?.label || this.onMap;
        c.rangeDetail.textContent = [running ? [draft.pending.runLabel, draft.progress?.message || "Submitting…"].join(" · ") : draft.message,
            !shown && !sameRange && displayed ? "Map still shows "+displayed+"." : ""].filter(Boolean).join(" ");
        if (this.notice) {
            this.notice.hidden = Boolean(shown || (loadingArea && sameRange));
            if (!this.notice.hidden) {
                const detail = [this.layer.timeline.name, displayed ? "On map · "+displayed : "No cube data drawn here",
                    error || "Selected · "+names[draft.metric]+" · "+draft.start.replace("T"," ")+" – "+draft.end.replace("T"," ")];
                const text = detail.join("\n");
                const caption = this.notice.querySelector("[data-range-caption]");
                if (caption.textContent !== text) caption.textContent = text;
                const heading = this.notice.querySelector("strong");
                const message = loadingArea ? "Loading new areas" : running ? "Calculating selected range" : drawFailed ? "Could not draw the range. Retry the map." :
                    ready ? "Drawing selected range" : "Selected range is not on the map";
                if (heading.textContent !== message) heading.textContent = message;
            }
        }
    }

    /** Estimate the share of the original cube covered by the requested map blocks.
     * @return {number} Fraction of its geographic envelope, for the rough pre-run estimate.
     */
    visibleFraction() {
        const extent = this.layer.informationItem?.bbox;
        const viewport = this.actions.viewport();
        if (!extent || !viewport) return 1;
        const [west, south, east, north] = extent;
        const {bounds} = mapTileSelection(mapTileGrid(viewport));
        const width = Math.max(0, Math.min(east, bounds.east) - Math.max(west, bounds.west));
        const height = Math.max(0, Math.min(north, bounds.north) - Math.max(south, bounds.south));
        return width * height / ((east - west) * (north - south));
    }

    /** Stop uncommitted work while keeping the last displayed file and its lease.
     * @param {Object} draft Cube view whose requested area or dates changed.
     * @return {void}
     */
    #cancelCalculation(draft) {
        clearTimeout(draft.timer);
        draft.run?.abort();
        draft.run = null;
        draft.pending = null;
        draft.request = null;
    }

    /** Follow map navigation for every submitted range, including inactive timeline rows.
     * @return {void}
     */
    viewportChanged() {
        for (const draft of this.drafts.values()) {
            const choice = draft.pending ?? draft.applied;
            if (draft.active && !draft.hidden && choice && this.actions.canCalculateRange()) this.loadArea(draft, choice, true);
        }
        this.update();
    }

    /** Capture the selected observation labels and statistic only on explicit submission.
     * @return {Promise<void>} Completion of a publication retry or scheduling the new calculation.
     */
    async calculate() {
        if (!this.active || !this.actions.canCalculateRange() || !this.axis?.rangeCache) return;
        const {first, last, error} = this.selection();
        if (error) return;
        const {draft, axis} = this, t = this.layer.timeline;
        const signature = JSON.stringify([draft.start, draft.end, draft.metric]);
        if (draft.run) return;
        if (!draft.missingArea && draft.result?.choice.signature === signature) {
            if (t.error) {
                try { await this.actions.showRange(draft.sourceKey, draft.result.output, draft.result.choice.runLabel, draft.result.lifetime.signal); }
                catch (failure) { draft.message = failure.message; this.update(); }
            }
            return;
        }
        const runLabel = formatRangeDescription(draft, axis, first, last);
        const source = {
            collectionId: t.collectionId, itemId: t.itemId, variable: t.variable,
            startTime: axis.time(first), endTime: new Date(axis.keys.at(last) + 1000).toISOString(),
        };
        const transferFocus = this.root.ownerDocument.activeElement === this.c.calculate;
        this.loadArea(draft, {signature, source, metric: draft.metric, runLabel,
            label: (runLabel + " · " + t.variableLabel).slice(0, 80)}, false);
        this.update();
        if (transferFocus && draft.run) this.c.stopRun.focus();
    }

    /** Reuse the current rectangle or request a single source assembled from native tiles.
     * @param {Object} draft Retained cube row.
     * @param {RangeChoice} choice Submitted observation range, independent of unsent edits.
     * @param {boolean} navigating Debounce viewport movement, never the Calculate button.
     * @return {void}
     */
    loadArea(draft, choice, navigating) {
        const viewport = this.actions.viewport();
        if (!viewport) {
            this.#cancelCalculation(draft);
            draft.message = "Move the map to a geographic area.";
            return;
        }
        const grid = mapTileGrid(viewport);
        const key = JSON.stringify([choice.signature, grid]);
        if (draft.run && draft.request.key === key) return;
        const current = draft.result;
        // Range pixels stay at native resolution. Test the new viewport against
        // the displayed file's blocks even if the map zoom has changed.
        const covered = current && !planMapTiles(
            mapTileGrid({bounds: viewport.bounds, pixelSize: current.grid.pixelSize}), [current],
        ).missing.length;
        if (covered && current.choice.signature === choice.signature) {
            this.#cancelCalculation(draft);
            draft.missingArea = false;
            draft.message = "";
            return;
        }
        // One cube row has one analysis source. Processing reuses native tiles
        // across overlapping rectangles and zooms when building its replacement.
        const request = draft.request?.key === key ? draft.request :
            {key, id: crypto.randomUUID(), offset: -new Date().getTimezoneOffset()};
        this.#cancelCalculation(draft);
        const run = new AbortController();
        Object.assign(draft, {run, pending: choice, request, progress: null, message: "", missingArea: !covered});
        if (navigating) draft.timer = setTimeout(() => void this.calculateArea(draft, grid, choice, run), 200);
        else void this.calculateArea(draft, grid, choice, run);
    }

    /** Replace a cube row only if its selection and viewport are still current.
     * @param {Object} draft Retained cube row.
     * @param {import("../map-tiles.js").MapTileGrid} grid Complete requested rectangle.
     * @param {RangeChoice} choice Submitted labels and statistic.
     * @param {AbortController} run Job and output lifetime.
     * @return {Promise<void>} Completion, cancellation or a retryable failure shown on the timeline.
     */
    async calculateArea(draft, grid, choice, run) {
        let accepted = false;
        try {
            const {bounds} = mapTileSelection(grid);
            const output = await this.actions.calculateRange({
                ...draft.request, ...choice, bounds, estimate: draft.estimate,
            }, progress => {
                if (progress.unavailable && draft.result?.lifetime === run) {
                    draft.result = null;
                    draft.applied = null;
                    this.actions.restoreObservation(draft.sourceKey);
                    draft.message = progress.message;
                    if (this.draft === draft) this.update();
                    return;
                }
                if (draft.run !== run) return;
                draft.progress = progress;
                if (this.draft === draft) this.update();
            }, run.signal);
            accepted = true;
            if (run.signal.aborted) return;
            await this.actions.showRange(draft.sourceKey, output, choice.runLabel, run.signal);
            if (run.signal.aborted) return;
            if (draft.result) draft.retired.set(draft.result.id, draft.result.lifetime);
            draft.result = {id: output.job.jobId, output, grid, choice, lifetime: run};
            draft.applied = choice;
            draft.missingArea = false;
            if (this.frames) this.setFrames(this.frames);
            draft.request = null;
        } catch (failure) {
            if (draft.run === run) {
                draft.message = failure.message;
                if (failure.code === "no_overlap") {
                    draft.applied = choice;
                    draft.message = "Outside this cube’s coverage. Pan to see the range.";
                }
                if (accepted || run.signal.aborted || failure.jobId) draft.request = null;
            }
        } finally {
            if (draft.run === run) {
                draft.run = null;
                draft.pending = null;
                if (this.draft === draft) {
                    const focused = this.root.ownerDocument.activeElement === this.c.stopRun;
                    this.update();
                    if (focused) (this.c.calculate.hidden ? this.c.view : this.c.calculate).focus();
                }
            }
            if (draft.result?.lifetime !== run) run.abort();
        }
    }
}

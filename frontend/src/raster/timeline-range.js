/** Update the visible time range as the user changes the dates, statistic or map area. */
import {observationDate} from "../observation-period.js";
import {mapTileGrid, mapTileSelection, planMapTiles} from "../map-tiles.js";
import {dateParts} from "./timeline-date-picker.js";
import {formatRangeDescription} from "./temporal-layer-name.js";

/** @typedef {{signature:string,source:{collectionId:string,itemId:string,variable:string,startTime:string,endTime:string},
 * metric:"sum"|"mean"|"min"|"max",label:string,runLabel:string}} RangeChoice
 * Snapshot of the selected observations and statistic for one or more map areas. */

/** @typedef {{job:Object,file:Object}} RangeOutput Completed Processing run and its numeric statistic file. */
/** @typedef {{id:string,output:RangeOutput,grid:import("../map-tiles.js").MapTileGrid,
 * choice:RangeChoice,lifetime:RangeCalculation}} RangeResult Published calculation retained for analysis and display. */

/** @typedef {{sourceKey:string,axis:import("./observation-axis.js").ObservationAxis,extent?:number[],revision:number,
 * start:string,end:string,metric:RangeChoice["metric"],active?:boolean,hidden?:boolean,choice?:RangeChoice|null,
 * result?:RangeResult|null,retired:Map<string,RangeCalculation>,timer?:number,run?:RangeCalculation|null,
 * request?:{key:string,id?:string,offset?:number}|null,progress?:{message:string,done?:number,total?:number}|null,
 * message?:string,retryable?:boolean,displayRetry?:AbortController|null,displayError?:string}} RangeRow
 * Editable fields, latest valid choice and independent result lifetime for one cube variable. */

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

/** Return the share of the cube covered by the requested blocks for the initial runtime estimate.
 * @param {number[]|undefined} extent Geographic extent of the selected cube.
 * @param {import("../map-tiles.js").Bounds} bounds Geographic bounds of the requested blocks.
 * @return {number} Fraction of the cube envelope, or one when its extent is unknown.
 */
function visibleFraction(extent, bounds) {
    if (!extent) return 1;
    const [west, south, east, north] = extent;
    const width = Math.max(0, Math.min(east, bounds.east) - Math.max(west, bounds.west));
    const height = Math.max(0, Math.min(north, bounds.north) - Math.max(south, bounds.south));
    return width * height / ((east - west) * (north - south));
}

/** Share one calculation between the live preview and an explicitly requested pin. */
class RangeCalculation {
    /** Keep the display lifetime separate from the numeric file needed by a pin.
     * @param {string} requestId Stable Processing request for this choice and grid.
     * @param {AbortSignal} session End of the page or timeline lifetime.
     * @param {(signal:AbortSignal)=>Promise<RangeOutput>} calculate Start the captured request.
     */
    constructor(requestId, session, calculate) {
        this.requestId = requestId;
        this.preview = new AbortController();
        this.job = new AbortController();
        this.signal = this.preview.signal;
        this.jobSignal = AbortSignal.any([this.job.signal, session]);
        this.calculate = calculate;
        this.copying = false;
    }

    /** Start once, either at the pin click or when the preview debounce ends.
     * @return {Promise<RangeOutput>} The same numeric output for both consumers.
     * @throws {Error} If Processing fails or the request is cancelled.
     */
    output() {
        return this.result ??= this.calculate(this.jobSignal);
    }

    /** Keep the requested file available until the server finishes copying it.
     * @param {(source:{kind:"runArtifact",jobId:string,artifactId:string})=>Promise<Object>} copy Create a private pin.
     * @return {Promise<Object>} Private pin metadata for this exact result.
     * @throws {Error} If the calculation or copy fails or the page closes.
     */
    async withSource(copy) {
        this.copying = true;
        try {
            const {job, file} = await this.output();
            this.jobSignal.throwIfAborted();
            return await copy({kind: "runArtifact", jobId: job.jobId, artifactId: file.artifactId});
        } finally {
            this.copying = false;
            if (this.signal.aborted) this.job.abort();
        }
    }

    /** Stop drawing this result and release its job unless a pin still needs it.
     * @return {void}
     */
    abort() {
        this.preview.abort();
        if (!this.copying) this.job.abort();
    }
}

/** Track each cube row’s selection, in-flight calculation and displayed range. */
export class TimelineRange {
    /** Connect range edits to the Processing and map callbacks supplied by composition.
     * @param {HTMLElement} root Timeline panel.
     * @param {Object} controls Timeline controls by data-timeline name.
     * @param {Object} actions Calculation, progress, display and permission callbacks.
     * @param {AbortSignal} signal Timeline lifetime.
     * @param {()=>void} onModeChange Stop playback, close the picker and refresh the whole timeline for the new view.
     */
    constructor(root, controls, actions, signal, onModeChange) {
        this.root = root;
        this.c = controls;
        this.actions = actions;
        this.session = new AbortController();
        /** @type {Map<string,RangeRow>} Selections retained independently by cube row and variable. */
        this.drafts = new Map();
        this.active = false;
        this.draft = null;
        const listen = (node, event, fn) => node.addEventListener(event, fn, {signal});
        listen(controls.view, "change", () => {
            if (!this.draft) return;
            this.draft.active = controls.view.value === "range" && Boolean(this.axis?.rangeCache);
            if (this.draft.active) this.#selectRange();
            else this.release(this.draft);
            onModeChange();
        });
        for (const [side, grip] of [["start", controls.firstGrip], ["end", controls.lastGrip]]) {
            listen(controls[side], "input", () => { this.draft[side] = controls[side].value; this.#selectRange(); });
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
            if (this.drag?.id === event.pointerId) { this.draft[this.drag.side] = this.drag.original; this.drag = null; this.#selectRange(); }
        });
        listen(controls.metric,"change", () => { this.draft.metric = controls.metric.value; this.#selectRange(); });
        listen(controls.retryRange, "click", () => { void this.#retryRange(); });
        root.ownerDocument.defaultView.addEventListener?.("pagehide", () => {
            this.session.abort();
            this.session = new AbortController();
            for (const draft of this.drafts.values()) this.release(draft);
        }, {signal});
        signal.addEventListener("abort", () => {
            this.session.abort();
            for (const draft of this.drafts.values()) this.release(draft, false);
            this.drafts.clear();
        }, {once: true});
    }

    /** Cancel work on hidden rows and resume their latest valid selection when shown.
     * @param {{key:string,visible:boolean,analysisRestriction?:string,timeline:{axis:Object|null,navigationRevision:number}}[]} layers
     *     Temporal rows with positive opacity, including unchecked rows.
     * @return {void}
     */
    setLayers(layers) {
        for (const [key, draft] of this.drafts) {
            const layer = layers.find(item => item.key === draft.sourceKey);
            const current = layer?.timeline;
            const navigated = current && current.navigationRevision !== draft.revision;
            if (current?.axis?.rangeCache && !layer.analysisRestriction && current.axis === draft.axis && !navigated && this.actions.canCalculateRange?.()) {
                const wasHidden = draft.hidden;
                draft.hidden = !layer.visible;
                if (draft.hidden) this.#cancelCalculation(draft);
                else if (wasHidden && draft.choice) this.loadArea(draft);
                continue;
            }
            this.drafts.delete(key);
            this.release(draft, !navigated);
        }
    }

    /** Release pending and displayed files after their cube view leaves range mode.
     * @param {RangeRow} draft Range state owned by one cube view.
     * @param {boolean} [restore=true] Restore its observation if navigation is not already replacing it.
     * @return {void}
     */
    release(draft, restore = true) {
        const {result} = draft;
        this.#cancelCalculation(draft);
        Object.assign(draft, {active: false, result: null, choice: null});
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
        const restriction = layer?.analysisRestriction;
        this.c.rangeOption.disabled = !axis?.rangeCache || Boolean(restriction);
        this.draft = this.drafts.get(key);
        if (axis?.rangeCache && allowed && !restriction && !this.draft) {
            this.draft = {sourceKey: layer.key, axis, extent: layer.informationItem?.bbox, revision: t.navigationRevision, retired: new Map(),
                start: fieldValue(axis, 0), end: fieldValue(axis, axis.count - 1), metric: "sum"};
            this.drafts.set(key, this.draft);
        }
        this.active = Boolean(allowed && axis?.rangeCache && this.draft?.active);
        this.root.dataset.range = String(this.active);
        this.c.view.value = this.active ? "range" : "single";
        this.c.feedback.hidden = !allowed || (!restriction && !this.active && (!axis || Boolean(axis.rangeCache)));
        if (!this.active) {
            this.actions.showPin?.("summary", null);
            this.c.retryRange.hidden = this.c.progress.hidden = true;
            this.c.rangeState.textContent = ""; this.c.rangePlan.textContent = "";
            this.c.rangeDetail.textContent = restriction || "Time-range summaries are unavailable for this variable.";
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
            draft.start < fieldValue(axis, 0) || draft.end > fieldValue(axis, axis.count - 1) ? `Choose dates between ${fieldValue(axis, 0)} and ${fieldValue(axis, axis.count - 1)}.` :
            !count ? "No observations in this range." : "";
        return {first, last, count, error};
    }

    /** Snap a handle to an observation without crossing the other handle, then update the range.
     * @param {"start"|"end"} side Moving endpoint.
     * @param {number} ordinal Destination observation.
     * @return {void}
     */
    move(side, ordinal) {
        const {first, last} = this.selection(), max = this.axis.count - 1;
        const at = side === "start" ? Math.min(ordinal, Math.max(0, last)) : Math.max(ordinal, Math.min(max, first));
        this.draft[side] = fieldValue(this.axis, Math.min(max, Math.max(0, at)));
        this.#selectRange();
    }

    /** Present the current controls, calculation progress and the range actually drawn. @return {void} */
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
        const running = Boolean(draft.run);
        const matching = Boolean(draft.choice && draft.result?.choice.signature === draft.choice.signature);
        const drawn = matching && this.drawnRange?.id === draft.result.id;
        const ready = matching && !running && !draft.message && !draft.displayRetry;
        const publicationError = ready && (draft.displayError || this.layer.timeline.error);
        const drawFailed = ready && ["incomplete", "error"].includes(this.mapPhase);
        const shown = ready && drawn && !publicationError && ["complete", "outside"].includes(this.mapPhase);
        c.feedback.dataset.ready = String(shown);
        const calculation = draft.run ?? (ready ? draft.result.lifetime : null);
        const title = draft.choice?.runLabel.replace(/^./, letter => letter.toUpperCase()) ?? "Time range";
        if (c.summaryTitle.textContent !== title) c.summaryTitle.textContent = title;
        const hint = running ? "You can save this time range while it calculates." :
            "Starts hidden. With Remember your workspace on, the copy reopens for up to a year.";
        if (c.saveHint.textContent !== hint) c.saveHint.textContent = hint;
        this.actions.showPin?.("summary", calculation ? {
            key: this.layer.key, name: [this.layer.timeline.variableLabel, this.layer.timeline.name].join(" · "), detail: title,
            requestId: calculation.requestId, withSource: copy => calculation.withSource(copy),
        } : null);
        if (error) c.rangeState.textContent = error;
        else if (running) c.rangeState.textContent = matching ? "Loading new areas…" : "Calculating…";
        else if (draft.message) c.rangeState.textContent = "Range not updated";
        else if (publicationError || drawFailed) c.rangeState.textContent = "Could not draw range";
        else if (shown) c.rangeState.textContent = this.mapPhase === "outside" ? "Outside visible map area" : "On map";
        else c.rangeState.textContent = "Drawing range…";
        c.rangePlan.textContent = error ? "" : `${count} ${count === 1 ? "observation" : "observations"} included`;
        c.retryRange.hidden = !(publicationError || draft.retryable);
        c.retryRange.textContent = publicationError ? "Retry map display" : "Retry range";
        c.progress.hidden = !running;
        if (running && draft.progress?.total) { c.progress.max = draft.progress.total; c.progress.value = draft.progress.done; }
        else c.progress.removeAttribute("value");
        const displayed = this.mapPhase === "outside" ? "" : this.drawnRange?.label || this.onMap;
        const recovery = this.mapPhase === "error" ? "Choose Retry loading layers." : "Choose Retry missing tiles.";
        const message = draft.message || publicationError || (drawFailed ? recovery : draft.progress?.message);
        c.rangeDetail.textContent = [message, !drawn && displayed ? "Map still shows "+displayed+"." : ""].filter(Boolean).join(" ");
    }

    /** Stop uncommitted work while keeping the last displayed file and its lease.
     * @param {RangeRow} draft Cube view whose requested area or dates changed.
     * @return {void}
     */
    #cancelCalculation(draft) {
        clearTimeout(draft.timer);
        draft.run?.abort();
        draft.displayRetry?.abort();
        draft.displayRetry = null;
        draft.displayError = "";
        Object.assign(draft, {run: null, request: null, progress: null, message: "", retryable: false});
    }

    /** Follow map navigation for every visible range, even when the timeline is collapsed.
     * @return {void}
     */
    viewportChanged() {
        for (const draft of this.drafts.values()) {
            if (draft.choice && !draft.hidden && this.actions.canCalculateRange()) this.loadArea(draft);
        }
        this.update();
    }

    /** Replace a row's requested range on user input. Status updates only redraw the controls.
     * @return {void}
     */
    #selectRange() {
        const {draft, axis} = this, t = this.layer.timeline;
        if (!draft.active || !this.actions.canCalculateRange()) return;
        const {first, last, error} = this.selection();
        if (error) {
            this.#cancelCalculation(draft);
            draft.choice = null;
        } else {
            const runLabel = formatRangeDescription(draft, axis, first, last);
            const source = {
                collectionId: t.collectionId, itemId: t.itemId, variable: t.variable,
                startTime: axis.time(first), endTime: new Date(axis.keys.at(last) + 1000).toISOString(),
            };
            draft.choice = {signature: JSON.stringify([draft.start, draft.end, draft.metric]), source,
                metric: draft.metric, runLabel, label: (runLabel + " · " + t.variableLabel).slice(0, 80)};
            this.loadArea(draft);
        }
        this.update();
    }

    /** Retry failed work, reusing a completed raster when only its map publication failed.
     * @return {Promise<void>} Completion after rescheduling or handing the result back to the map.
     */
    async #retryRange() {
        const {draft, c} = this;
        if (!draft?.choice || draft.run || draft.displayRetry || !this.actions.canCalculateRange()) return;
        if (this.root.ownerDocument.activeElement === c.retryRange) c.metric.focus();
        if (draft.retryable) {
            this.loadArea(draft, true);
            this.update();
        } else if (draft.result) {
            const {result} = draft;
            const retry = draft.displayRetry = new AbortController();
            const signal = AbortSignal.any([retry.signal, result.lifetime.signal]);
            draft.displayError = "";
            this.update();
            try {
                await this.actions.showRange(draft.sourceKey, result.output, result.choice.runLabel, signal);
            } catch (failure) {
                if (!signal.aborted) draft.displayError = failure.message;
            } finally {
                if (draft.displayRetry === retry) {
                    draft.displayRetry = null;
                    if (this.draft === draft) this.update();
                }
            }
        }
    }

    /** Reuse covered native pixels or debounce one request for the latest selection and viewport.
     * @param {RangeRow} draft Retained cube row with a valid range.
     * @param {boolean} [retry] Retry a failed request even if its blocks have not changed.
     * @return {void}
     */
    loadArea(draft, retry = false) {
        const {choice} = draft;
        const viewport = this.actions.viewport();
        if (!viewport) {
            this.#cancelCalculation(draft);
            draft.message = "Pan back within the map bounds.";
            return;
        }
        const grid = mapTileGrid(viewport);
        const key = JSON.stringify([choice.signature, grid]);
        if (!retry && draft.request?.key === key) return;
        const current = draft.result;
        // A zoom inside the previous native-resolution file needs no new run.
        if (current?.choice.signature === choice.signature && !planMapTiles(
            mapTileGrid({bounds: viewport.bounds, pixelSize: current.grid.pixelSize}), [current],
        ).missing.length) {
            this.#cancelCalculation(draft);
            return;
        }
        // Only an uncertain submission can reuse the previous request ID.
        const request = draft.request?.key === key && draft.request.id ? draft.request :
            {key, id: crypto.randomUUID(), offset: -new Date().getTimezoneOffset()};
        this.#cancelCalculation(draft);
        const run = new RangeCalculation(request.id, this.session.signal, signal => {
            const {bounds} = mapTileSelection(grid);
            const {width, height} = draft.axis.rangeCache;
            const megapixels = width * height * visibleFraction(draft.extent, bounds) / 1e6;
            const seconds = Math.ceil(2 + megapixels * (choice.metric === "min" || choice.metric === "max" ? 2 : 1));
            return this.actions.calculateRange({
                ...request, ...choice, bounds, estimate: {lowerSeconds: seconds, upperSeconds: seconds * 3},
            }, progress => {
                if (progress.unavailable && draft.result?.lifetime === run) {
                    draft.result = null;
                    this.actions.restoreObservation(draft.sourceKey);
                    if (!draft.run && draft.choice) {
                        draft.message = progress.message;
                        draft.retryable = true;
                    }
                    if (this.draft === draft) this.update();
                    return;
                }
                if (draft.run !== run) return;
                draft.progress = progress;
                if (this.draft === draft) this.update();
            }, signal);
        });
        Object.assign(draft, {run, request});
        draft.timer = setTimeout(() => void this.calculateArea(draft, grid, choice, run), 200);
    }

    /** Replace a cube row only if its selection and viewport are still current.
     * @param {RangeRow} draft Retained cube row.
     * @param {import("../map-tiles.js").MapTileGrid} grid Complete requested rectangle.
     * @param {RangeChoice} choice Selected observations, labels and statistic.
     * @param {RangeCalculation} run Calculation shared with any pin of this selection.
     * @return {Promise<void>} Completion, cancellation or a retryable failure shown on the timeline.
     */
    async calculateArea(draft, grid, choice, run) {
        let accepted = false;
        try {
            const output = await run.output();
            accepted = true;
            if (run.signal.aborted) return;
            await this.actions.showRange(draft.sourceKey, output, choice.runLabel, run.signal);
            if (run.signal.aborted) return;
            if (draft.result) draft.retired.set(draft.result.id, draft.result.lifetime);
            draft.result = {id: output.job.jobId, output, grid, choice, lifetime: run};
            if (this.frames) this.setFrames(this.frames);
            draft.request = null;
        } catch (failure) {
            if (draft.run === run) {
                draft.retryable = failure.code !== "no_overlap";
                draft.message = draft.retryable ? failure.message : "This layer has no data here. Pan to an area it covers.";
                if (accepted || failure.jobId) draft.request = {key: draft.request.key};
            }
        } finally {
            if (draft.run === run) {
                draft.run = null;
                draft.progress = null;
                if (this.draft === draft) this.update();
            }
            if (draft.result?.lifetime !== run) run.abort();
        }
    }
}

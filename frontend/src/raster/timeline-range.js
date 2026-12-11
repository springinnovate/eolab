/** Edit a range of real cube observations without changing the displayed raster until calculation finishes. */
import {observationDate} from "../observation-period.js";
import {dateParts} from "./timeline-date-picker.js";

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
        this.drafts = new Map();
        this.active = false;
        this.draft = null;
        const listen = (node, event, fn) => node.addEventListener(event, fn, {signal});
        listen(controls.view, "change", () => {
            this.active = controls.view.value === "range" && Boolean(this.axis?.rangeCache);
            onModeChange();
            if (!this.active) this.hideResult();
            this.render(this.layer, this.onMap);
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
        listen(controls.stopRun,"click", () => this.draft.run?.abort());
        signal.addEventListener("abort", () => {
            this.disposed = true;
            for (const draft of this.drafts.values()) draft.run?.abort();
        }, {once: true});
    }

    /** Keep a cube selectable while its result represents the temporarily hidden observation.
     * @param {Object} layer Map layer snapshot.
     * @return {boolean} Whether the timeline is displaying a summary in this observation's place.
     */
    represents(layer) {
        return Boolean(this.draft?.sourceHidden && this.draft.sourceKey === layer.key &&
            this.layer?.timeline.variable === layer.timeline.variable);
    }

    /** Restore the single observation and hide its previous range result. @return {void} */
    hideResult() {
        const draft = this.draft;
        if (!draft?.shownKey) return;
        const result = draft.shownKey;
        const restore = draft.sourceHidden;
        draft.shownKey = null;
        draft.sourceHidden = false;
        if (restore) this.actions.setRangeVisibility(draft.sourceKey, true);
        this.actions.setRangeVisibility(result, false);
    }

    /** Update range availability and restore the draft for the selected catalog variable.
     * @param {Object|null} layer Selected temporal view.
     * @param {string} onMap Label of the observation actually drawn.
     * @return {void}
     */
    render(layer, onMap) {
        const t = layer?.timeline, axis = t?.axis;
        const key = t ? JSON.stringify([layer.key,t.variable]) : null;
        if (this.key !== key) { this.hideResult(); this.drag = null; }
        this.layer = layer; this.key = key; this.onMap = onMap; this.axis = axis;
        const allowed = Boolean(this.actions.canCalculateRange?.());
        this.c.viewField.hidden = !allowed;
        this.c.rangeOption.disabled = !axis?.rangeCache;
        if (!allowed || !axis?.rangeCache) {
            this.active = false;
            this.hideResult();
        }
        this.root.dataset.range = String(this.active);
        this.c.view.value = this.active ? "range" : "single";
        this.draft = this.drafts.get(key);
        if (axis && !this.draft) {
            this.draft = {sourceKey: layer.key, start: fieldValue(axis, 0), end: fieldValue(axis, axis.count - 1), metric: "sum"};
            this.drafts.set(key, this.draft);
        }
        if (axis && this.draft.axis !== axis) {
            this.draft.run?.abort();
            this.draft.axis = axis;
            this.draft.result = null;
            this.draft.request = null;
        }
        this.c.feedback.hidden = !allowed || (!this.active && (!axis || Boolean(axis.rangeCache)));
        if (!this.active) {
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
        const running = Boolean(draft.run), submitted = running && draft.signature === signature;
        const ready = draft.result?.signature === signature, shown = ready && draft.shownKey && this.actions.rangeVisible?.(draft.shownKey);
        const megapixels = axis.rangeCache.width * axis.rangeCache.height / 1e6;
        const seconds = Math.ceil(2 + megapixels * (draft.metric === "min" || draft.metric === "max" ? 2 : 1));
        const estimate = seconds < 45 ? `roughly ${seconds}–${seconds * 3} seconds` :
            `roughly ${Math.ceil(seconds / 60)}–${Math.ceil(seconds * 3 / 60)} minutes`;
        this.estimate = {lowerSeconds: seconds, upperSeconds: seconds * 3};
        c.feedback.dataset.ready = String(Boolean(shown));
        c.rangeState.textContent = error || (submitted ? "Calculating" : shown ? "On map" : ready ? "Result ready" : "Draft selection");
        c.rangePlan.textContent = error ? "" : `${count} ${count === 1 ? "layer" : "layers"} included` +
            (!running && !ready ? ` · ${estimate}` : "");
        c.calculate.hidden = Boolean(shown || submitted); c.calculate.disabled = Boolean(error);
        c.calculate.textContent = ready ? "Show on map" : running ? "Calculate instead" : "Calculate for map";
        c.stopRun.hidden = !running; c.progress.hidden = !running;
        if (running && draft.progress?.total) { c.progress.max = draft.progress.total; c.progress.value = draft.progress.done; }
        else c.progress.removeAttribute("value");
        const displayed = draft.shownKey && this.actions.rangeVisible?.(draft.shownKey) ? draft.shownLabel :
            draft.sourceHidden ? "" : this.onMap;
        c.rangeDetail.textContent = [running ? [draft.runLabel, draft.progress?.message || "Submitting…"].join(" · ") : draft.message,
            !shown && displayed ? "Map still shows "+displayed+"." : ""].filter(Boolean).join(" ");
    }

    /** Submit a snapshot of the draft, or show its already-published result. @return {Promise<void>} */
    async calculate() {
        if (!this.active || !this.actions.canCalculateRange() || !this.axis?.rangeCache) return;
        const {first, last, error} = this.selection();
        if (error) return;
        const {draft, axis} = this, t = this.layer.timeline;
        const signature = JSON.stringify([draft.start, draft.end, draft.metric]);
        if (draft.run && draft.signature === signature) return;
        if (Date.parse(draft.result?.job?.expiresAt) <= Date.now()) {
            draft.result = null;
            draft.request = null;
        }
        draft.run?.abort();
        const run = new AbortController();
        draft.run = run; draft.signature = signature; draft.message = ""; draft.progress = null;
        draft.runLabel = `${names[draft.metric]} · ${draft.start.replace("T"," ")} – ${draft.end.replace("T"," ")}`;
        const current = () => !this.disposed && this.active && this.draft === draft && this.axis === axis && draft.run === run && !run.signal.aborted;
        const transferFocus = this.root.ownerDocument.activeElement === this.c.calculate;
        this.update();
        if (transferFocus) this.c.stopRun.focus();
        try {
            if (draft.result?.signature !== signature) {
                if (draft.request?.signature !== signature) {
                    draft.request = {signature, id: crypto.randomUUID(), offset: -new Date().getTimezoneOffset()};
                }
                const source = {
                    collectionId: t.collectionId, itemId: t.itemId, variable: t.variable,
                    startTime: axis.time(first), endTime: new Date(axis.keys.at(last) + 1000).toISOString(),
                };
                const output = await this.actions.calculateRange({
                    ...draft.request, source, metric: draft.metric, estimate: this.estimate,
                    label: (draft.runLabel + " · " + t.variableLabel).slice(0, 80),
                }, progress => {
                    if (draft.run !== run) return;
                    draft.progress = progress;
                    if (this.draft === draft) this.update();
                }, run.signal);
                if (draft.run !== run || run.signal.aborted) return;
                draft.result = {...output, signature};
            }
            if (current()) {
                const next = await this.actions.showRange(draft.result,current);
                if (current() && next) {
                    const previous = draft.shownKey;
                    draft.shownKey = next;
                    draft.shownLabel = draft.runLabel;
                    draft.sourceHidden = true;
                    this.actions.setRangeVisibility(draft.sourceKey, false);
                    if (previous && previous !== next) this.actions.setRangeVisibility(previous, false);
                }
            }
        } catch (failure) {
            if (draft.run === run) { draft.message = failure.message; if (run.signal.aborted || failure.jobId) draft.request = null; }
        } finally {
            if (draft.run === run) {
                draft.run = null;
                if (this.draft === draft && !this.disposed) {
                    const focused = this.root.ownerDocument.activeElement === this.c.stopRun;
                    this.update();
                    if (focused) (this.c.calculate.hidden ? this.c.view : this.c.calculate).focus();
                }
            }
        }
    }
}

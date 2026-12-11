/** Own heat-map edits and the lifecycle of their temporary calculator results. */
import {rasterSourceKey} from "../raster-source.js";
import {calculateHeatCounts, classifyHeatCounts, heatCutoff, heatMapStyle, releaseHeatRun} from "./heat-map-calculation.js";

/** Coordinate the heat-map form with injected source statistics, calculator and map presentation. */
export class HeatMapController {
    /** @param {{api:import("../processing/api.js").ProcessingApiClient,view:{render:(state:HeatMapController)=>void},
     * viewport:()=>({bounds:Object,pixelSize:number}|null),loadStatistics:(source:Object,signal:AbortSignal)=>Promise<Object>,
     * publish:(request:{source:Object},signal:AbortSignal)=>Promise<{layerName:string}>,
     * prepare:(layers:Object[],signal:AbortSignal)=>Promise<void>,
     * display:(layers:Object[]|null,legend?:import("../map-layers/layer-stack-view.js").LayerLegend)=>void,
     * onModeChange?:(active:boolean)=>void}} options
     * Calculator, source statistics, and map presentation supplied by browser composition.
     * Display receives the scale for the tiles being revealed, an empty layer list while no result is drawn,
     * or null to restore the ordinary map. The mode callback reports entry and exit even when the cutoff panel is hidden. */
    constructor({api, view, viewport, loadStatistics, publish, prepare, display, onModeChange = () => {}}) {
        Object.assign(this, {api, view, viewport, loadStatistics, publish, prepare, display, onModeChange});
        this.rows = []; this.overall = 90; this.minimum = "1"; this.active = false; this.page = 0;
        this.openKey = null; this.panel = false; this.message = ""; this.error = false;
        this.statsRequests = new Map(); this.activeReadCount = 0; this.calculation = null; this.paint = null;
        this.result = null; this.shown = null; this.shadingJob = null; this.expiryTimer = null;
        this.recipe = null; this.timer = null; this.signature = null;
        this.updateStartedAt = null; this.lastUpdateMs = null;
        this.available = false;
    }

    /** Apply map-author permissions to the chooser and leave the mode if permission is withdrawn.
     * @param {boolean} allowed Whether statistics and the raster calculator are available. @return {void} */
    setAvailable(allowed) { this.available = allowed; if (!allowed && this.active) this.exit(); this.render(); }

    /** Update all retained numeric inputs, including hidden layers. Preserve settings across ordinary stack updates.
     * @param {Object[]} layers Stable view keys, source identities, labels and units. @return {void} */
    setLayers(layers) {
        const old = new Map(this.rows.map(row => [row.key, row]));
        this.rows = layers.map(layer => {
            const identity = rasterSourceKey(layer.source);
            const row = old.get(layer.key);
            if (row?.identity === identity) { Object.assign(row, layer); return row; }
            return {...layer, identity, included: true, custom: false, hasCustomCutoff: false, unit: "percentile", percentile: this.overall,
                value: null, atMost: false, stats: null, failure: null};
        });
        for (const [row, request] of this.statsRequests) if (!this.rows.includes(row)) request.abort();
        this.page = Math.min(this.page, Math.max(0, Math.ceil(this.rows.length / 6) - 1));
        if (this.active) { this.loadMissing(); this.schedule(); }
    }

    /** Enter the map-wide display independently of its tool panel. @return {void} */
    enter() {
        if (!this.available || this.active) return;
        this.active = true; this.onModeChange(true); this.display([]); this.loadMissing(); this.schedule();
    }

    /** Stop heat work, restore the retained map, and keep the user's cutoff choices. @return {void} */
    exit() {
        if (this.active) { this.active = false; this.onModeChange(false); }
        this.updateStartedAt = null; this.lastUpdateMs = null;
        clearTimeout(this.timer); this.calculation?.abort(); this.paint?.abort();
        for (const request of this.statsRequests.values()) request.abort();
        this.signature = null; this.message = ""; this.error = false;
        this.display(null); this.dropResults(); this.render();
    }

    /** Release completed jobs after their map tiles have been detached. @return {void} */
    dropResults() {
        clearTimeout(this.expiryTimer);
        this.release(this.shadingJob); this.shadingJob = null;
        for (const output of new Set([this.result, this.shown])) this.release(output?.job);
        this.result = null; this.shown = null;
    }

    /** Retire an owned run independently of the next edit. Processing expiry also covers closed browsers.
     * @param {Object|undefined} job Owned run to release. @return {void} */
    release(job) { if (job) void releaseHeatRun(this.api, job).catch(error => console.warn("Could not retire heat map run.", error)); }

    /** Inform the view when the chooser, a different tool, or a hidden panel takes focus.
     * @param {boolean} visible Whether the heat-map form is visible. @return {void} */
    setPanel(visible) { this.panel = visible; if (visible) this.enter(); this.render(); }

    /** Apply one control edit without disturbing unrelated histograms or raster choices.
     * @param {string} action Control name. @param {number|string|boolean} value New setting.
     * @param {string|null} [key] Retained map view key. @return {void} */
    edit(action, value, key = null) {
        const row = this.rows.find(item => item.key === key);
        if (action === "page") this.page += Number(value);
        else if (action === "open") this.openKey = this.openKey === key ? null : key;
        else if (action === "retry") {
            for (const item of this.rows) item.failure = null;
            if (this.result !== this.shown) this.release(this.result?.job);
            this.result = null;
            this.signature = null;
        } else if (action === "overall") this.overall = Number(value);
        else if (action === "minimum") {
            this.minimum = String(value);
            if (this.result?.signature === this.signature) void this.draw(this.result);
            this.render(); return;
        } else if (action === "marker" && row) {
            row.custom = true; row.hasCustomCutoff = true; row.unit = "value"; row.value = Number(value);
        } else if (row) {
            if (action === "custom" && value && !row.hasCustomCutoff) {
                row.percentile = this.overall; row.value = heatCutoff(row, this.overall); row.hasCustomCutoff = true;
            }
            if (action === "unit" && value === "value" && row.unit === "percentile") row.value = heatCutoff(row, this.overall);
            row[action] = value;
        }
        this.loadMissing(); this.schedule();
    }

    /** Fetch missing whole-layer histograms once per retained source view, with bounded concurrency.
     * @return {void} */
    loadMissing() {
        if (!this.active) return;
        for (const row of this.rows) {
            if (this.activeReadCount >= 3) break;
            if ((!row.included && this.openKey !== row.key) || row.stats || row.failure || this.statsRequests.has(row)) continue;
            const request = new AbortController();
            this.statsRequests.set(row, request); this.activeReadCount++;
            void this.loadStatistics(row.source, request.signal).then(stats => {
                if (request.signal.aborted) return;
                row.stats = stats;
                if (row.value === null && stats.validSampleCount) row.value = heatCutoff({...row, custom:false}, this.overall);
            }).catch(error => { if (!request.signal.aborted) row.failure = error.message; }).finally(() => {
                this.statsRequests.delete(row); this.activeReadCount--;
                if (this.active) { this.loadMissing(); this.schedule(); }
            });
        }
    }

    /** Debounce changed source thresholds or viewport, ignoring ordinary layer presentation changes.
     * @return {void} */
    schedule() {
        if (!this.active) return;
        const included = this.rows.filter(row => row.included);
        const rules = included.map(row => ({source: row.source, cutoff: heatCutoff(row, this.overall), atMost: row.custom && row.atMost}));
        const viewport = this.viewport();
        const waiting = rules.findIndex(rule => rule.cutoff === null);
        if (!included.length || !viewport || waiting >= 0) {
            clearTimeout(this.timer); this.calculation?.abort(); this.paint?.abort(); this.signature = null;
            if (!included.length || !viewport) { this.display([]); this.dropResults(); }
            const row = included[waiting];
            if (viewport && row && !row.failure && !row.stats) {
                this.#showUpdateStage("Reading layer histograms…");
                return;
            }
            this.updateStartedAt = null;
            this.error = Boolean(row?.failure);
            this.message = !included.length ? "Include a raster to see matching areas." : !viewport ? "Move the map to a geographic area."
                : row.failure ? row.label + " · " + row.failure : "No valid values in " + row.label + ".";
            if (this.shown) this.message += " · Showing the previous result";
            this.render(); return;
        }
        const signature = JSON.stringify([rules, viewport]);
        if (this.signature === signature) { this.render(); return; }
        if (this.signature !== null) this.updateStartedAt = null;
        this.signature = signature; clearTimeout(this.timer); this.calculation?.abort(); this.paint?.abort();
        if (this.result?.signature === signature) { void this.draw(this.result); return; }
        const request = new AbortController(); this.calculation = request;
        this.timer = setTimeout(() => void this.calculate(rules, viewport, signature, request.signal), 200);
        this.#showUpdateStage("Calculating the heat map…");
    }

    /** Show the current operation and keep its elapsed clock running until the viewport is ready.
     * @param {string} message User-facing description of the operation in progress.
     * @return {void}
     */
    #showUpdateStage(message) {
        this.updateStartedAt ??= performance.now();
        this.message = message;
        this.error = false;
        this.render();
    }

    /** Run one edit through Processing, publish its raster, and discard any superseded submission.
     * @param {Object[]} rules Numeric comparisons. @param {Object} viewport Captured extent and grid.
     * @param {string} signature Calculation identity. @param {AbortSignal} signal Lifetime of the edit. @return {Promise<void>} */
    async calculate(rules, viewport, signature, signal) {
        let counts;
        try {
            if (!this.recipe) {
                const recipes = await this.api.discoverModels();
                this.recipe = recipes.find(r => r.id === "raster-calculator");
                if (!this.recipe) throw new Error("Raster calculator is unavailable on this map.");
            }
            signal.throwIfAborted();
            counts = await calculateHeatCounts(this.api, this.recipe, rules, viewport, this.result, signal, job => this.release(job));
            signal.throwIfAborted();
            let publication;
            if (rules.length < 256) {
                this.#showUpdateStage("Preparing the map layer…");
                publication = await this.publish({source: counts.source}, signal);
                signal.throwIfAborted();
            }
            if (this.result !== this.shown) this.release(this.result?.job);
            this.result = {...counts, signature, rules, viewport, total: rules.length, layerName: publication?.layerName};
            counts = null;
            await this.draw(this.result);
        } catch (error) {
            if (!signal.aborted) this.showFailure(error);
        } finally { this.release(counts?.job); }
    }

    /** Stage categorical tiles and atomically reveal the latest result after the viewport is ready.
     * @param {Object} output Published count raster and number of included sources. @return {Promise<void>} */
    async draw(output) {
        this.paint?.abort();
        const request = new AbortController(); this.paint = request;
        const min = this.minimum === "all" ? output.total : Math.min(output.total, Number(this.minimum));
        const {style, legend, thresholds} = heatMapStyle(output.total, min);
        let shaded;
        try {
            let layerName = output.layerName;
            if (thresholds) {
                this.#showUpdateStage("Calculating color ranges…");
                shaded = await classifyHeatCounts(this.api, this.recipe, output, thresholds, request.signal, job => this.release(job));
                request.signal.throwIfAborted();
                this.#showUpdateStage("Preparing the map layer…");
                layerName = (await this.publish({source: shaded.source}, request.signal)).layerName;
                request.signal.throwIfAborted();
            }
            const layers = [{layerName, styleName: "dynamic-raster", styleDefinition: style, opacity: 1}];
            this.#showUpdateStage("Drawing the heat map…");
            await this.prepare(layers, request.signal);
            request.signal.throwIfAborted();
            this.display(layers, legend);
            const old = this.shown; this.shown = output;
            if (old !== output) this.release(old?.job);
            this.release(this.shadingJob); this.shadingJob = shaded?.job ?? null; shaded = null;
            this.watchExpiry(output.job);
            if (old !== output) this.lastUpdateMs = performance.now() - this.updateStartedAt;
            this.updateStartedAt = null;
            this.message = "Heat map up to date"; this.render();
        } catch (error) {
            if (!request.signal.aborted) this.showFailure(error);
        } finally { this.release(shaded?.job); }
    }

    /** Mark an unsuccessful edit and identify any earlier map that is still on screen.
     * @param {Error} error Calculation, publication, or tile-loading error. @return {void} */
    showFailure(error) {
        this.updateStartedAt = null;
        this.message = error.message + (this.shown ? " · Showing the previous result" : "");
        this.error = true; this.render();
    }

    /** Withdraw a temporary output when its advertised lifetime ends. Retry builds a fresh result.
     * @param {Object} job Owned count raster. @return {void} */
    watchExpiry(job) {
        clearTimeout(this.expiryTimer);
        const expiry = Date.parse(job.expiresAt);
        if (!Number.isFinite(expiry)) return;
        this.expiryTimer = setTimeout(() => {
            if (this.shown?.job !== job) return;
            if (Date.now() < expiry) { this.watchExpiry(job); return; }
            this.display([]); this.release(this.shadingJob); this.shadingJob = null;
            const expired = this.shown; this.shown = null;
            if (this.result === expired) this.result = null;
            if (this.signature === expired.signature) {
                this.paint?.abort(); this.signature = null;
                this.showFailure(new Error("The heat map expired. Retry to update it."));
            } else this.render();
        }, Math.max(0, Math.min(2_147_483_647, expiry - Date.now())));
    }

    /** Present the latest update status and histogram rules. @return {void} */
    render() { this.view.render(this); }
}

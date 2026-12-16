/** Own heat-map edits and the lifecycle of their temporary calculator results. */
import {formatRasterLabelWithUnit, formatRasterValue} from "../raster/value-format.js";
import {getNumberedRasterLabels} from "../raster-choice-labels.js";
import {rasterSourceKey} from "../raster-source.js";
import {calculateHeatCounts, changedCutoff, classifyHeatCounts, heatCutoff, heatMapStyle, heatPercentileLabel, releaseHeatRun} from "./heat-map-calculation.js";
import {mapTileGrid, mapTileSelection, MAX_TILE_BATCHES, planMapTiles} from "../map-tiles.js";

/** @typedef {import("../map-tiles.js").MapTileGrid} MapTileGrid */
/** @typedef {{job:Object,layerName:string,minimum:number}} Shading */
/** @typedef {{grid:MapTileGrid,viewport:import("../map-tiles.js").MapViewport,rules:Object[],
 * job?:Object,source?:Object,layerName?:string,shading?:Shading}} CountBatch */
/** @typedef {{signature:string,ruleKey:string,batches:CountBatch[],total:number,minimum?:string,replaceCache:boolean}} HeatFrame */

/** Return the first expiry of the exact and display rasters for one rectangle.
 * @param {CountBatch} batch Session-owned results. @return {number} Milliseconds since epoch, or infinity for no expiry. */
function batchExpiry(batch) {
    return Math.min(batch.job?.expiresAt ? Date.parse(batch.job.expiresAt) : Infinity,
        batch.shading?.job.expiresAt ? Date.parse(batch.shading.job.expiresAt) : Infinity);
}

/** Coordinate the heat-map form with injected source statistics, calculator and map presentation. */
export class HeatMapController {
    /** @param {{api:import("../processing/api.js").ProcessingApiClient,view:{render:(state:HeatMapController)=>void},
     * viewport:()=>({bounds:Object,pixelSize:number}|null),loadStatistics:(source:Object,signal:AbortSignal)=>Promise<Object>,
     * publish:(request:{source:Object},signal:AbortSignal)=>Promise<{layerName:string}>,
     * prepare:(layers:Object[],signal:AbortSignal)=>Promise<void>,
     * display:(layers:Object[]|null,legend?:import("../map-layers/layer-stack-view.js").LayerLegend)=>void,
     * showPin?:(kind:string,selection:Object|null)=>void,onModeChange?:(active:boolean)=>void}} options
     * Calculator, source statistics, and map presentation supplied by browser composition.
     * Display receives the scale for the tiles being revealed, an empty layer list while no result is drawn,
     * or null to restore the ordinary map. The mode callback reports entry and exit even when the cutoff panel is hidden. */
    constructor({api, view, showPin, viewport, loadStatistics, publish, prepare, display, onModeChange = () => {}}) {
        Object.assign(this, {api, view, showPin, viewport, loadStatistics, publish, prepare, display, onModeChange});
        this.rows = []; this.overall = 90; this.minimum = "1"; this.active = false;
        this.openKey = null; this.panel = false; this.message = ""; this.error = false;
        this.statsRequests = new Map(); this.activeReadCount = 0; this.paint = null;
        /** @type {{request:AbortController,reuse:CountBatch[]}|null} Pending work and any earlier results it needs. */
        this.calculation = null;
        /** @type {HeatFrame|null} Counts being prepared or already displayed. */
        this.result = null;
        /** @type {HeatFrame|null} The last successfully displayed counts. */
        this.shown = null;
        this.expiryTimer = null;
        /** @type {CountBatch[]} Published together or retained for a return visit, most recent last. */
        this.cache = [];
        this.cacheKey = null;
        this.navigating = false;
        this.recipe = null; this.timer = null; this.signature = null;
        this.updateStartedAt = null; this.lastUpdateMs = null;
        this.available = false;
    }

    /** Apply map-author permissions to the chooser and leave the mode if permission is withdrawn.
     * @param {boolean} allowed Whether statistics and the raster calculator are available. @return {void} */
    setAvailable(allowed) { this.available = allowed; if (!allowed && this.active) this.exit(); this.render(); }

    /** Update all retained numeric inputs, including hidden layers. Preserve settings across ordinary stack updates.
     * @param {Object[]} layers Map views with keys, visibility, source identities, labels, units and any analysis restriction.
     * @param {string|null} [newResultKey] Leave the result being saved out of its own calculation on insertion.
     * @return {void}
     * @throws {TypeError} If a layer has an invalid raster identity.
     */
    setLayers(layers, newResultKey = null) {
        const old = new Map(this.rows.map(row => [row.key, row]));
        this.rows = layers.map(layer => {
            const identity = rasterSourceKey(layer.source);
            const row = old.get(layer.key);
            const current = row?.identity === identity ? row : {identity, included: !this.active || layer.key !== newResultKey, custom: false,
                hasCustomCutoff: false, unit: "percentile", percentile: this.overall,
                value: null, atMost: false, stats: null, failure: null};
            if (layer.analysisRestriction && !current.analysisRestriction) {
                if (this.openKey === layer.key) this.openKey = null;
                this.statsRequests.get(current)?.abort();
                Object.assign(current, {includeWhenAllowed: current.included, included: false, stats: null, failure: null});
            } else if (!layer.analysisRestriction && current.analysisRestriction) {
                current.included = current.includeWhenAllowed;
            }
            return Object.assign(current, layer, {analysisRestriction: layer.analysisRestriction});
        });
        const views = new Map(this.rows.map(row => [row.key, row]));
        for (const [key, label] of getNumberedRasterLabels(views)) views.get(key).label = label;
        for (const [row, request] of this.statsRequests) if (!this.rows.includes(row)) request.abort();
        if (this.active) { this.loadMissing(); this.schedule(); }
    }

    /** Start each visit with the rasters visible in Map layers. Reopening the editor keeps local choices.
     * @return {void}
     */
    enter() {
        if (!this.available || this.active) return;
        for (const row of this.rows) {
            if (row.analysisRestriction) row.includeWhenAllowed = row.visible;
            else row.included = row.visible;
        }
        this.active = true; this.onModeChange(true); this.display([]); this.loadMissing(); this.schedule();
    }

    /** Stop heat work, restore the retained map, and keep the user's cutoff choices. @return {void} */
    exit() {
        if (this.active) { this.active = false; this.onModeChange(false); }
        this.#cancelPending();
        this.lastUpdateMs = null;
        for (const request of this.statsRequests.values()) request.abort();
        this.message = ""; this.error = false;
        this.display(null); this.dropResults(); this.render();
    }

    /** Release completed jobs after their map tiles have been detached. @return {void} */
    dropResults() {
        clearTimeout(this.expiryTimer);
        for (const batch of this.cache) this.#releaseBatch(batch);
        this.cache = [];
        this.cacheKey = null;
        this.result = null; this.shown = null;
    }

    /** Retire a rectangle's exact counts and optional large-stack display raster.
     * @param {CountBatch} batch Detached batch. @return {void} */
    #releaseBatch(batch) {
        this.release(batch.shading?.job);
        this.release(batch.job);
    }

    /** Retire an owned run independently of the next edit. Processing expiry also covers closed browsers.
     * @param {Object|undefined} job Owned run to release. @return {void} */
    release(job) { if (job) void releaseHeatRun(this.api, job).catch(error => console.warn("Could not retire heat map run.", error)); }

    /** Open or hide the cutoff editor. Hiding the panel keeps Heat map mode active.
     * @param {boolean} visible Whether the heat-map form is visible. @return {void} */
    setPanel(visible) { this.panel = visible; if (visible) this.enter(); this.render(); }

    /** Apply a cutoff or inclusion edit and update the heat map once for the whole selection.
     * @param {string} action Control name. Use "includeAll" to change all available rasters.
     * @param {number|string|boolean} value New setting, or whether to include the rasters.
     * @param {string|null} [key] Retained map view key for an individual edit.
     * @return {void}
     */
    edit(action, value, key = null) {
        const row = this.rows.find(item => item.key === key);
        if (row?.analysisRestriction) return;
        if (action === "open") this.openKey = this.openKey === key ? null : key;
        else if (action === "includeAll") {
            for (const item of this.rows) if (!item.analysisRestriction) item.included = value;
        } else if (action === "retry") {
            for (const item of this.rows) item.failure = null;
        } else if (action === "overall") this.overall = Number(value);
        else if (action === "minimum") {
            if (this.minimum === String(value)) return;
            this.minimum = String(value);
            if (this.result?.signature === this.signature) {
                void this.draw(this.result);
                return;
            }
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
        this.loadMissing(); this.schedule(action === "retry");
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

    /** Cancel uncommitted work without releasing any count raster still in use.
     * @return {void} */
    #cancelPending() {
        clearTimeout(this.timer);
        this.calculation?.request.abort();
        this.calculation = null;
        this.paint?.abort();
        for (const batch of this.result?.batches ?? []) {
            if (!this.cache.includes(batch)) this.#releaseBatch(batch);
        }
        this.result = null;
        this.signature = null;
        this.navigating = false;
        this.updateStartedAt = null;
    }

    /** Reuse matching count blocks and debounce only work that needs the calculator.
     * @param {boolean} [retry] Request fresh blocks after a failed calculation or publication.
     * @return {void} */
    schedule(retry = false) {
        if (!this.active) return;
        const included = this.rows.filter(row => row.included);
        const rules = included.map(row => ({source: row.source, cutoff: heatCutoff(row, this.overall), atMost: row.custom && row.atMost}));
        const viewport = this.viewport();
        const waiting = rules.findIndex(rule => rule.cutoff === null);
        if (!included.length || !viewport || waiting >= 0) {
            const started = this.updateStartedAt;
            this.#cancelPending();
            if (!included.length || !viewport) { this.display([]); this.dropResults(); }
            const row = included[waiting];
            if (viewport && row && !row.failure && !row.stats) {
                this.updateStartedAt = started;
                this.#showUpdateStage("Reading layer histograms…");
                return;
            }
            this.error = Boolean(row?.failure);
            this.message = !included.length ? "Include a raster to see matching areas." : !viewport ? "Pan back within the map bounds."
                : row.failure ? row.label + " · " + row.failure : "No valid values in " + row.label + ".";
            if (this.shown) this.message += " · Showing the previous result";
            this.render(); return;
        }
        const grid = mapTileGrid(viewport);
        const ruleKey = JSON.stringify(rules.map(({source, cutoff, atMost}) => [rasterSourceKey(source), cutoff, atMost]));
        const signature = JSON.stringify([ruleKey, grid]);
        if (!retry && this.signature === signature) { this.render(); return; }
        const started = this.signature === null ? this.updateStartedAt : null;
        this.#cancelPending();
        this.updateStartedAt = started;
        this.signature = signature;
        const sameRules = !retry && this.cacheKey === ruleKey;
        this.navigating = sameRules && this.shown !== null;

        // A single cutoff edit can still subtract and replace that source's vote in each aligned batch.
        const singleEdit = !sameRules && !retry && this.cache.length > 0 && changedCutoff(rules, this.cache[0].rules) !== -1;
        const candidates = this.cache.filter(batch => batchExpiry(batch) > Date.now() &&
            (sameRules || (singleEdit && batch.source)));
        const {reuse, missing, compact} = planMapTiles(grid, candidates);
        const frame = {signature, ruleKey, replaceCache: !sameRules || compact, total: rules.length, batches: sameRules ? reuse : []};
        const jobs = missing.map(area => ({grid: area, previous: null}));
        if (!sameRules) {
            for (const previous of reuse) jobs.push({grid: previous.grid, previous});
        }
        if (!jobs.length) {
            // Leaflet already owns the right WMS grid. Let it fetch any newly exposed display tiles.
            if (this.shown?.minimum === this.minimum && reuse.every(batch => this.shown.batches.includes(batch))) {
                this.shown.signature = signature;
                this.result = this.shown;
                this.#finishUpdate();
                return;
            }
            this.result = frame;
            void this.draw(frame);
            return;
        }
        const request = new AbortController();
        this.calculation = {request, reuse};
        this.timer = setTimeout(() => void this.calculate(rules, jobs, frame, request.signal), 200);
        this.#showUpdateStage(this.navigating ? "Loading new areas…" : "Calculating the heat map…");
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

    /** Calculate only the requested rectangles and hand their ownership to the next frame together.
     * @param {Object[]} rules Numeric comparisons.
     * @param {{grid:MapTileGrid,previous:CountBatch|null}[]} jobs Missing blocks or aligned cutoff updates.
     * @param {HeatFrame} frame Cached neighbors to keep alongside the new counts.
     * @param {AbortSignal} signal Lifetime of this selection. @return {Promise<void>} */
    async calculate(rules, jobs, frame, signal) {
        const fresh = [];
        try {
            if (!this.recipe) {
                const recipes = await this.api.discoverModels();
                this.recipe = recipes.find(r => r.id === "raster-calculator");
                if (!this.recipe) throw new Error("Heat map is unavailable.");
            }
            for (const [index, {grid, previous}] of jobs.entries()) {
                signal.throwIfAborted();
                if (jobs.length > 1) this.#showUpdateStage(`Calculating area ${index + 1} of ${jobs.length}…`);
                const viewport = mapTileSelection(grid);
                let counts;
                try {
                    counts = await calculateHeatCounts(this.api, this.recipe, rules, viewport, previous, signal, job => this.release(job));
                } catch (error) {
                    // A strip with no samples stays transparent even if its neighbors have data.
                    if (error.cause?.code !== "no_shared_raster_coverage") throw error;
                }
                const batch = {grid, viewport, rules, ...counts};
                fresh.push(batch);
                signal.throwIfAborted();
                if (counts && rules.length < 256) {
                    this.#showUpdateStage("Updating heat map…");
                    batch.layerName = (await this.publish({source: counts.source}, signal)).layerName;
                    signal.throwIfAborted();
                }
            }
            this.calculation = null;
            frame.batches.push(...fresh);
            this.result = frame;
        } catch (error) {
            for (const batch of fresh) this.#releaseBatch(batch);
            if (!signal.aborted) this.showFailure(error);
            return;
        }
        await this.draw(frame);
    }

    /** Prepare a single composite of all visible rectangles before switching the tiles and scale.
     * @param {HeatFrame} frame New or reused counts for this viewport. @return {Promise<void>} */
    async draw(frame) {
        this.paint?.abort();
        const request = new AbortController();
        this.paint = request;
        const {signal} = request;
        const minimum = this.minimum;
        const min = minimum === "all" ? frame.total : Math.min(frame.total, Number(minimum));
        const {style, legend, thresholds} = heatMapStyle(frame.total, min);
        const replacements = new Map();
        try {
            const layers = [];
            for (const batch of frame.batches) {
                if (!batch.source) continue;
                let layerName = batch.layerName;
                if (thresholds) {
                    if (batch.shading?.minimum === min) {
                        layerName = batch.shading.layerName;
                    } else {
                        this.#showUpdateStage("Updating heat map…");
                        const shaded = await classifyHeatCounts(this.api, this.recipe, batch, thresholds, signal, job => this.release(job));
                        replacements.set(batch, shaded);
                        signal.throwIfAborted();
                        this.#showUpdateStage("Updating heat map…");
                        layerName = (await this.publish({source: shaded.source}, signal)).layerName;
                        signal.throwIfAborted();
                        Object.assign(shaded, {layerName, minimum: min});
                    }
                }
                layers.push({layerName, styleName: "dynamic-raster", styleDefinition: style, opacity: 1});
            }
            if (layers.length) {
                this.#showUpdateStage("Updating heat map…");
                await this.prepare(layers, signal);
                signal.throwIfAborted();
            }
            if (frame.batches.some(batch => batchExpiry(batch) <= Date.now())) {
                throw new Error("The heat map expired. Retry to update it.");
            }
            this.display(layers, legend);
            for (const [batch, shaded] of replacements) {
                this.release(batch.shading?.job);
                batch.shading = shaded;
            }
            replacements.clear();
            if (this.shown !== frame && this.updateStartedAt !== null) this.lastUpdateMs = performance.now() - this.updateStartedAt;
            frame.minimum = minimum;
            this.#retainFrame(frame);
            this.#finishUpdate();
        } catch (error) {
            if (!signal.aborted) this.showFailure(error);
        } finally {
            for (const shaded of replacements.values()) this.release(shaded.job);
        }
    }

    /** Retain recent rectangles for this rule set and retire older jobs only after display switches.
     * @param {HeatFrame} frame Newly displayed batch selection. @return {void} */
    #retainFrame(frame) {
        const previous = this.cache;
        const older = frame.replaceCache ? [] : previous.filter(batch => !frame.batches.includes(batch));
        this.cache = [...older, ...frame.batches].slice(-MAX_TILE_BATCHES);
        this.cacheKey = frame.ruleKey;
        frame.replaceCache = false;
        this.shown = frame;
        for (const batch of previous) if (!this.cache.includes(batch)) this.#releaseBatch(batch);
        this.watchExpiry();
    }

    /** Restore the normal map and report empty coverage separately from a failed calculation.
     * @return {void} */
    #finishUpdate() {
        this.navigating = false;
        this.updateStartedAt = null;
        this.error = false;
        this.message = this.shown.batches.some(batch => batch.source) ? "" : "No data from the included rasters here. Pan to another area.";
        this.render();
    }

    /** Report an error and discard only the unpublished part of the requested frame.
     * @param {Error} error Calculation, publication, or tile-loading error. @return {void} */
    showFailure(error) {
        this.#cancelPending();
        this.error = true;
        this.message = error.message + (this.shown ? " · Showing the previous result" : "");
        this.render();
    }

    /** Evict expired offscreen runs quietly and withdraw any displayed plan that depends on one.
     * @return {void} */
    watchExpiry() {
        clearTimeout(this.expiryTimer);
        const earliest = Math.min(...this.cache.map(batchExpiry));
        if (!Number.isFinite(earliest)) return;
        this.expiryTimer = setTimeout(() => {
            const expired = this.cache.filter(batch => batchExpiry(batch) <= Date.now());
            const visible = this.shown?.batches.some(batch => expired.includes(batch));
            const pending = this.result?.batches.some(batch => expired.includes(batch)) ||
                this.calculation?.reuse.some(batch => expired.includes(batch));
            if (visible) {
                this.display([]);
                this.shown = null;
            }
            if (pending || (visible && this.updateStartedAt === null)) {
                this.showFailure(new Error("The heat map expired. Retry to update it."));
            }
            this.cache = this.cache.filter(batch => !expired.includes(batch));
            for (const batch of expired) this.#releaseBatch(batch);
            this.watchExpiry();
        }, Math.max(0, Math.min(2_147_483_647, earliest - Date.now())));
    }

    /** Present the latest update status and histogram rules. @return {void} */
    render() {
        this.view.render(this);
        if (this.showPin) this.showPin("heat", this.pinSelection());
    }

    /** Capture the raw count files and cutoffs only for a fully displayed heat map.
     * @return {Object|null} Current numeric results and matching appearance, or null during a change.
     */
    pinSelection() {
        const frame = this.shown;
        if (!this.active || this.error || !frame || this.result !== frame || this.updateStartedAt !== null ||
            frame.signature !== this.signature || frame.minimum !== this.minimum) return null;
        const sources = frame.batches.flatMap(batch => batch.source ? [batch.source] : []);
        if (!sources.length) return null;
        const included = this.rows.filter(row => row.included);
        const rules = frame.batches[0].rules.map(({cutoff, atMost}, i) => {
            const name = formatRasterLabelWithUnit(included[i].label, included[i].valueUnit);
            // Keep the distinguishing number and unit within the saved rule's 512-character limit.
            const characters = Array.from(name);
            const label = characters.length <= 512 ? name :
                characters.slice(0, 255).join("") + "…" + characters.slice(-256).join("");
            return {label, cutoff, atMost};
        });
        const minimum = this.minimum === "all" ? frame.total : Math.min(frame.total, Number(this.minimum));
        const descriptions = [];
        if (included.some(row => !row.custom)) descriptions.push(heatPercentileLabel(this.overall));
        for (const [index, row] of included.entries()) {
            if (!row.custom && included.length > 1) continue;
            const {cutoff, atMost} = rules[index];
            const threshold = row.valueUnit === "%" ? cutoff + "%" : formatRasterValue(cutoff, row.valueUnit);
            descriptions.push(`${row.label} ${atMost ? "≤" : "≥"} ${threshold}`);
        }
        const remaining = descriptions.length - 2;
        const summary = descriptions.slice(0, 2).join(" · ") +
            (remaining > 0 ? ` · ${remaining} more ${remaining === 1 ? "cutoff" : "cutoffs"}` : "");
        return {name: "Heat map · " + summary,
            detail: `At least ${minimum} of ${frame.total} matching ${frame.total === 1 ? "raster" : "rasters"}`,
            sources, rules, minimum, ...heatMapStyle(frame.total, minimum)};
    }
}

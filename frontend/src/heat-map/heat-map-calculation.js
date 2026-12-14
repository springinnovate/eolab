/** Translate retained raster choices into a raster calculator run and an exact-value GeoServer style. */
import {rasterSourceKey, rasterSourceReference} from "../raster-source.js";
import {estimateRasterHistogramPercentile} from "../raster/statistics.js";
import {ACTIVE_JOB_STATES} from "../processing/jobs.js";

const ordinal = new Intl.PluralRules("en", {type: "ordinal"});
const suffix = {one: "st", two: "nd", few: "rd", other: "th"};

/** Name the same cutoff in the heat map controls and the captured layer.
 * @param {number} percentile Selected percentile between 0 and 100.
 * @return {string} English ordinal label, such as "91st percentile".
 */
export function heatPercentileLabel(percentile) {
    return percentile + suffix[ordinal.select(percentile)] + " percentile";
}

/** Return a layer's effective cutoff in its stored units, or null while its percentile is unavailable.
 * @param {Object} row Layer with an optional custom cutoff and whole-raster statistics.
 * @param {number} overall Shared percentile. @return {number|null} Threshold for the numeric comparison.
 */
export function heatCutoff(row, overall) {
    if (row.custom && row.unit === "value") return row.value;
    if (!row.stats?.validSampleCount) return null;
    return estimateRasterHistogramPercentile(row.stats, row.custom ? row.percentile : overall);
}

/** Count available samples and leave cells with no samples unshaded.
 * @param {string[]} terms One or more independent comparisons or aligned counts.
 * @return {string} Calculator formula that skips missing terms and preserves valid zeros.
 */
function sumAvailable(terms) {
    return terms.length === 1 ? terms[0] : "sum_available(" + terms.join(",") + ")";
}

/** Compare each included raster at the map's resolution with its whole-layer or custom cutoff.
 * @param {Object} model Discovered calculator recipe with its immutable definition digest.
 * @param {Array<{source:Object,cutoff:number,atMost:boolean}>} rules Included comparisons in display order.
 * @param {{bounds:Object,pixelSize:number}} viewport Visible WGS84 extent and Web Mercator map pixel size in meters.
 * @param {string} requestId Stable idempotency key for this edit.
 * @return {Object} Processing model submission.
 * @throws {TypeError} If an included raster has no valid source identity.
 */
export function heatMapSubmission(model, rules, viewport, requestId) {
    const terms = rules.map((rule, index) => comparison("r" + index, rule));
    return calculatorRequest(model, {rasters: rules.map(rule => rule.source)}, sumAvailable(terms), viewport, requestId);
}

/** Make an inclusive numeric comparison in the calculator's expression language.
 * @param {string} alias Raster variable. @param {{atMost:boolean,cutoff:number}} rule Numeric threshold.
 * @return {string} Expression yielding one, zero, or missing data. */
function comparison(alias, rule) {
    return "(" + alias + (rule.atMost ? "<=" : ">=") + rule.cutoff + ")";
}

/** Sample the input rasters from their pyramids and reuse completed counts exactly on the same grid.
 * @param {Object} model Discovered model.
 * @param {{counts?:Object[],rasters?:Object[]}} inputs Aligned count rasters followed by sources to compare.
 * @param {string} expression Numeric formula using r0, r1, etc.
 * @param {import("../map-tiles.js").MapViewport} viewport Captured extent and resolution.
 * @param {string} requestId Idempotency key.
 * @return {Object} Ordinary Processing submission.
 * @throws {TypeError} If a count or input raster has no valid source identity.
 */
function calculatorRequest(model, {counts = [], rasters = []}, expression, viewport, requestId) {
    const layers = [...counts, ...rasters].map((source, index) => ({
        alias: "r" + index, source: rasterSourceReference(source),
        resampling: index < counts.length ? "nearest" : "overview",
    }));
    return {model: {id: model.id, version: model.version, definitionSha256: model.definitionSha256},
        requestId, label: "Heat map", parameters: {}, utcOffsetMinutes: 0, inputs: {
            calculation: {layers, expression, grid: {kind: "custom", crs: "EPSG:3857",
                pixelSize: [viewport.pixelSize, viewport.pixelSize]}},
            area: {kind: "selectedArea", selectedBounds: viewport.bounds},
        }};
}

/** Run a heat-map formula and return the owned GeoTIFF, cleaning up failed and superseded runs.
 * @param {Object} api Processing client. @param {Object} submission Calculator request.
 * @param {AbortSignal} signal Edit lifetime. @param {(job:Object)=>void} release Retire a run this edit owns.
 * @return {Promise<{job:Object,source:Object}>} Ready job and its result identity.
 * @throws {Error} If the run fails or the edit is superseded. */
async function runFormula(api, submission, signal, release) {
    signal.throwIfAborted();
    let job = await api.submitModelRun(submission);
    try {
        job = await waitForHeatRun(api, job, signal);
        const file = job.artifacts?.files.find(file => file.role === "result" && file.mediaType === "image/tiff");
        if (job.status !== "ready" || !file) {
            throw new Error(job.error?.detail ?? job.error?.message ?? "Raster calculator could not produce a heat map.",
                {cause: job.error});
        }
        return {job, source: {kind: "runArtifact", jobId: job.jobId, artifactId: file.artifactId}};
    } catch (error) { release(job); throw error; }
}

/** Find a single changed vote that can be replaced in each aligned count raster.
 * @param {Object[]} rules Requested comparisons.
 * @param {Object[]} previousRules Comparisons used for the cached count rasters.
 * @return {number} Changed row index or -1 when the counts must be rebuilt. */
export function changedCutoff(rules, previousRules) {
    if (rules.length < 3 || previousRules.length !== rules.length) return -1;
    let changed = -1;
    for (const [index, rule] of rules.entries()) {
        const old = previousRules[index];
        if (rasterSourceKey(rule.source) !== rasterSourceKey(old.source)) return -1;
        if (old.atMost === rule.atMost && old.cutoff === rule.cutoff) continue;
        if (changed !== -1) return -1;
        changed = index;
    }
    return changed;
}

/** Count matching rasters with data on the captured grid. A cutoff edit changes only the edited raster's valid cells.
 * Larger stacks combine partial counts, skipping groups wholly outside the selected area.
 * @param {Object} api Processing client. @param {Object} model Discovered calculator. @param {Object[]} rules Included comparisons.
 * @param {Object} viewport Captured grid. @param {Object|null} previous Previously prepared count raster.
 * @param {AbortSignal} signal Edit lifetime. @param {(job:Object)=>void} release Retire a run this edit owns.
 * @return {Promise<{job:Object,source:Object}>} Final owned count raster. @throws {Error} If calculation fails or is superseded. */
export async function calculateHeatCounts(api, model, rules, viewport, previous, signal, release) {
    const run = submission => runFormula(api, submission, signal, release);
    const reusable = previous && JSON.stringify(viewport) === JSON.stringify(previous.viewport) &&
        (!previous.job.expiresAt || Date.parse(previous.job.expiresAt) > Date.now());
    const index = reusable ? changedCutoff(rules, previous.rules) : -1;
    if (index !== -1) {
        const change = comparison("r1", rules[index]) + "-" + comparison("r1", previous.rules[index]);
        const expression = sumAvailable(["r0", change]);
        const inputs = {counts: [previous.source], rasters: [rules[index].source]};
        return run(calculatorRequest(model, inputs, expression, viewport, crypto.randomUUID()));
    }
    // Forty-eight comparisons, including negative literals, fit the calculator's 256-node expression limit.
    const batchSize = 48;
    if (rules.length <= batchSize) return run(heatMapSubmission(model, rules, viewport, crypto.randomUUID()));
    const partials = [];
    try {
        let sources = [];
        for (let first = 0; first < rules.length; first += batchSize) {
            const group = rules.slice(first, first + batchSize);
            try {
                const part = await run(heatMapSubmission(model, group, viewport, crypto.randomUUID()));
                partials.push(part.job); sources.push(part.source);
            } catch (error) {
                if (error.cause?.code !== "no_shared_raster_coverage") throw error;
                if (!sources.length && first + batchSize >= rules.length) throw error;
            }
        }
        // Transfer the only covered group's run to the map instead of deleting it with the intermediates.
        if (sources.length === 1) return {job: partials.pop(), source: sources[0]};
        while (sources.length > batchSize) {
            const next = [];
            for (let first = 0; first < sources.length; first += batchSize) {
                const group = sources.slice(first, first + batchSize);
                const formula = sumAvailable(group.map((_, i) => "r" + i));
                const result = await run(calculatorRequest(model, {counts: group}, formula, viewport, crypto.randomUUID()));
                partials.push(result.job); next.push(result.source);
            }
            sources = next;
        }
        return await run(calculatorRequest(model, {counts: sources}, sumAvailable(sources.map((_, i) => "r" + i)), viewport, crypto.randomUUID()));
    } finally { partials.forEach(release); }
}

/** Encode the handful of visible legend ranges when exact counts exceed GeoServer's 256-category contract.
 * @param {Object} api Processing client. @param {Object} model Calculator definition. @param {Object} output Owned count raster and grid.
 * @param {number[]} thresholds Inclusive lower bounds of the visible ranges. @param {AbortSignal} signal Display lifetime.
 * @param {(job:Object)=>void} release Retire an owned shading run. @return {Promise<{job:Object,source:Object}>} Ordinal category raster. */
export function classifyHeatCounts(api, model, output, thresholds, signal, release) {
    const expression = thresholds.map(cutoff => comparison("r0", {cutoff, atMost: false})).join("+");
    return runFormula(api, calculatorRequest(model, {counts: [output.source]}, expression, output.viewport, crypto.randomUUID()), signal, release);
}

/** Style integer match counts and label their colors on one numeric scale.
 * @param {number} total Included raster count. @param {number} minimum Fewest matches to show.
 * @return {{style:Object,legend:import("../map-layers/layer-stack-view.js").LayerLegend,thresholds:number[]|null}}
 * Exact-value map style, scale in actual matching layers, and any boundaries needed to encode large counts.
 */
export function heatMapStyle(total, minimum) {
    const width = Math.max(1, Math.ceil((total - 1) / 4));
    const palette = total <= 3 ? ["#f1cf71", "#e68d40"] : ["#f1cf71", "#eea451", "#dc7642", "#c44c40"];
    const ranges = [];
    if (minimum === 0) ranges.push([0, 0, "#cbdad2"]);
    for (let first = 1; first < total; first += width) {
        const low = Math.max(first, minimum), high = Math.min(first + width - 1, total - 1);
        if (low <= high) ranges.push([low, high, palette[Math.floor((first - 1) / width)]]);
    }
    ranges.push([total, total, "#aa2d3b"]);
    const thresholds = total >= 256 ? ranges.map(range => range[0]) : null;
    const categories = thresholds ? ranges.map(([, , color], i) => ({value: i + 1, label: String(i + 1), color, opacity: 1})) :
        ranges.flatMap(([low, high, color]) => Array.from({length: high - low + 1},
        (_, i) => ({value: low + i, label: String(low + i), color, opacity: 1})));
    const span = total - minimum;
    /** @param {number} count Visible match count. @return {string} CSS position on the nonconstant count scale. */
    const scalePosition = count => (count - minimum) / span * 100 + "%";
    const stops = span === 0 ? [ranges[0][2], ranges[0][2]] : ranges.map(([low, high, color]) =>
        low === high ? color + " " + scalePosition(low) : color + " " + scalePosition(low) + " " + scalePosition(high));
    const labels = span <= 3 ? Array.from({length: span + 1}, (_, index) => String(minimum + index))
        : [String(minimum), String(total)];
    const legend = {kind: "gradient", label: "Matching rasters", gradient: "linear-gradient(90deg, " + stops.join(", ") + ")",
        labels, description: labels.length === 1 ? total + (total === 1 ? " matching raster" : " matching rasters")
            : minimum + "–" + total + " matching rasters"};
    return {style: {mode: "categorical", categories, unmapped: {color: "#000000", opacity: 0}}, legend, thresholds};
}

/** Wait for an admitted run using its authoritative Processing status and the caller's cancellation signal.
 * @param {Object} api Processing client. @param {Object} job Latest owned job snapshot.
 * @param {AbortSignal} signal Lifetime of this edit. @return {Promise<Object>} Terminal job.
 * @throws {Error} If cancelled or the status endpoint fails.
 */
export async function waitForHeatRun(api, job, signal) {
    while (ACTIVE_JOB_STATES.has(job.status)) {
        signal.throwIfAborted();
        await new Promise((resolve, reject) => {
            const stop = () => { clearTimeout(timer); reject(signal.reason); };
            const timer = setTimeout(() => { signal.removeEventListener("abort", stop); resolve(); }, 300);
            signal.addEventListener("abort", stop, {once: true});
        });
        job = await api.getJob(job.jobId);
    }
    signal.throwIfAborted();
    return job;
}

/** Cancel superseded work and release only the temporary run created for this heat map.
 * @param {Object} api Processing client. @param {Object} job Last known owned job. @return {Promise<void>}
 */
export async function releaseHeatRun(api, job) {
    if (!job) return;
    if (ACTIVE_JOB_STATES.has(job.status)) {
        job = await api.getJob(job.jobId);
        if (ACTIVE_JOB_STATES.has(job.status)) {
            if (job.status !== "cancelling") await api.cancelJob(job.jobId);
            job = await waitForHeatRun(api, job, AbortSignal.timeout(120000));
        }
    }
    if (!["deleted", "expired"].includes(job.status)) await api.deleteModelRun(job.jobId, {offerUndo: false});
}

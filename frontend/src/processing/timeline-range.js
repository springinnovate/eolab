/** Run a cache-only temporal period map using the ordinary Processing job observer. */
import {ACTIVE_JOB_STATES} from "./jobs.js";
import {describeCompletionEstimate, describeModelProgress} from "./presentation.js";

/** Describe the published ETA or use elapsed time, completed work and the draft's rough range.
 * @param {Object} job Current Processing snapshot.
 * @param {{lowerSeconds:number,upperSeconds:number}} estimate Rough whole-run estimate before submission.
 * @param {number} now Browser time in milliseconds.
 * @return {string} Queue, remaining time or measured stage estimate.
 */
function rangeEstimate(job, estimate, now) {
    const forecast = describeCompletionEstimate(job, now);
    if (forecast || job.status === "cancelling") return forecast;
    const stages = job.progress?.stages ?? [];
    const stage = stages.at(-1);
    if (stage?.completed > 0 && stage.total > stage.completed) {
        const elapsed = (now - Date.parse(stage.startedAt)) / 1000;
        const left = Math.ceil(elapsed * (stage.total - stage.completed) / stage.completed);
        if (left > 0) return left < 60 ? `About ${left} seconds left in this stage` :
            `About ${Math.ceil(left / 60)} minutes left in this stage`;
    }
    const start = Date.parse(stages[0]?.startedAt);
    const elapsed = job.status === "running" && Number.isFinite(start) ? Math.max(0, (now - start) / 1000) : 0;
    if (elapsed >= estimate.upperSeconds) return "Taking longer than the initial estimate.";
    return describeCompletionEstimate({...job, completionEstimate: {
        lowerSeconds: Math.max(0, Math.ceil(estimate.lowerSeconds - elapsed)),
        upperSeconds: Math.ceil(estimate.upperSeconds - elapsed),
    }}, now);
}

/**
 * Submit inclusive observation labels, report authoritative progress and return the statistic file.
 * @param {Object} api Processing client.
 * @param {Object} jobs Shared session job observer.
 * @param {Object} request Stable request ID, cube selection, statistic, display label and local UTC offset.
 * @param {(status:{message:string,done:number,total:number})=>void} report Present status for this submission.
 * @param {AbortSignal} signal Cancel this request, including an acceptance that arrives after cancellation.
 * @return {Promise<{job:Object,file:Object}>} Completed run and its published statistic file.
 * @throws {Error} Submission, cancellation, job or artifact availability error.
 */
export async function calculateTimelineRange(api, jobs, request, report, signal) {
    const model = (await api.discoverModels()).find(entry => entry.id === "temporal-period-map");
    if (!model) throw new Error("The time-period map tool is unavailable.");
    signal.throwIfAborted();
    const job = await api.submitModelRun({
        requestId: request.id, utcOffsetMinutes: request.offset, label: request.label,
        model: {id: model.id, version: model.version, definitionSha256: model.definitionSha256},
        inputs: {source: request.source, area: {kind: "wholeRaster"}, reduction: {reducer: request.metric, cacheOnly: true}},
        parameters: {},
    });
    jobs.accept(job);
    return new Promise((resolve, reject) => {
        const finish = () => { unsubscribe(); signal.removeEventListener("abort", cancel); };
        const cancel = () => {
            finish();
            jobs.action(job.jobId, "cancel").then(() => reject(new Error("Calculation cancelled.")), reject);
        };
        const observe = () => {
            const current = jobs.jobs.find(entry => entry.jobId === job.jobId);
            if (!current) { finish(); reject(new Error("This calculation is no longer available.")); return; }
            if (ACTIVE_JOB_STATES.has(current.status)) {
                const estimate = rangeEstimate(current, request.estimate, Date.now());
                report({
                    message: [describeModelProgress(current), estimate, jobs.error].filter(Boolean).join(" · "),
                    done: current.progress?.completed ?? 0, total: current.progress?.total ?? 0,
                });
                return;
            }
            finish();
            const file = current.artifacts?.files?.find(entry => entry.name === "raster");
            if (current.status === "ready" && current.artifacts?.availability === "available" && file) resolve({job: current, file});
            else reject(Object.assign(new Error(current.error?.detail ?? current.error?.message ?? describeModelProgress(current)), {jobId:current.jobId}));
        };
        const unsubscribe = jobs.subscribe(observe);
        if (signal.aborted) cancel();
        else { signal.addEventListener("abort", cancel, {once: true}); observe(); }
    });
}

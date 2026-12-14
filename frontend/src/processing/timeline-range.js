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
        if (left > 0) return left < 60 ? `About ${left} ${left === 1 ? "second" : "seconds"} left in this stage` :
            `About ${Math.ceil(left / 60)} ${Math.ceil(left / 60) === 1 ? "minute" : "minutes"} left in this stage`;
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
 * @param {Object} request Stable request ID, cube selection, tile bounds, statistic, display label and local UTC offset.
 * @param {(status:{message:string,done?:number,total?:number,unavailable?:boolean})=>void} report Present progress or loss of the displayed file.
 * @param {AbortSignal} signal Release this view's calculation and result, including an acceptance arriving after departure.
 * @return {Promise<{job:Object,file:Object}>} Completed run and its published statistic file.
 * @throws {Error} Submission, cancellation, job or artifact availability error.
 */
export async function calculateTimelineRange(api, jobs, request, report, signal) {
    const model = (await api.discoverModels()).find(entry => entry.id === "temporal-period-map");
    if (!model) throw new Error("The time-period map tool is unavailable.");
    signal.throwIfAborted();
    const job = await api.submitModelRun({
        requestId: request.id, utcOffsetMinutes: request.offset, label: request.label, viewOnly: true,
        model: {id: model.id, version: model.version, definitionSha256: model.definitionSha256},
        inputs: {source: request.source, area: {kind: "selectedArea", selectedBounds: request.bounds},
            reduction: {reducer: request.metric, cacheOnly: true}},
        parameters: {},
    });
    return new Promise((resolve, reject) => {
        let published = false;
        const release = () => {
            unsubscribe();
            // An interrupted release is recovered by the server's view lease.
            void api.deleteJob(job.jobId).catch(() => {});
        };
        const cancel = () => { release(); reject(new Error("Calculation cancelled.")); };
        const observe = current => {
            if (current && ACTIVE_JOB_STATES.has(current.status)) {
                const estimate = rangeEstimate(current, request.estimate, Date.now());
                report({
                    message: [describeModelProgress(current), estimate, jobs.error].filter(Boolean).join(" · "),
                    done: current.progress?.completed ?? 0, total: current.progress?.total ?? 0,
                });
                return;
            }
            const file = current?.artifacts?.files?.find(entry => entry.name === "raster");
            if (current?.status === "ready" && current.artifacts?.availability === "available" && file) {
                published = true;
                resolve({job: current, file});
                return;
            }
            const message = current?.error?.detail ?? current?.error?.message ?? "This range is no longer available. Calculate it again.";
            signal.removeEventListener("abort", cancel);
            release();
            if (published) report({message, unavailable: true});
            else reject(Object.assign(new Error(message), {jobId: job.jobId, code: current?.error?.code}));
        };
        const unsubscribe = jobs.observeView(job, observe);
        if (signal.aborted) cancel();
        else { signal.addEventListener("abort", cancel, {once: true}); observe(job); }
    });
}

import assert from "node:assert/strict";
import test from "node:test";
import {ProcessingJobs} from "../../src/processing/jobs.js";
import {calculateTimelineRange} from "../../src/processing/timeline-range.js";

test("the timeline follows the same Processing job through queue, measured progress and raster publication", async t => {
    const model = {id: "temporal-period-map", version: "1", definitionSha256: "abc"};
    const request = {id: "same-on-retry", label: "Maximum", offset: 0, source: {variable: "fire"}, metric: "max",
        bounds: {west: -5, south: 0, east: 5, north: 10},
        estimate: {lowerSeconds: 4, upperSeconds: 12}};
    const reports = [], submissions = [];
    const api = {discoverModels: async () => [model], submitModelRun: async body => {
        submissions.push(body);
        return {jobId: "j", status: "queued", createdAt: new Date().toISOString()};
    }};
    const jobs = new ProcessingJobs(api);
    t.after(() => jobs.destroy());
    const result = calculateTimelineRange(api, jobs, request, progress => reports.push(progress), new AbortController().signal);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(submissions[0], {requestId: request.id, label: request.label, utcOffsetMinutes: 0, viewOnly: true, model, parameters: {},
        inputs: {source: request.source, area: {kind: "selectedArea", selectedBounds: request.bounds},
            reduction: {reducer: "max", cacheOnly: true}}});
    assert.deepEqual(jobs.jobs, [], "A timeline preview must stay out of the public run feed");
    assert.match(reports.at(-1).message, /Queued.*4–12 seconds/);
    const stage = {completed: 2, total: 5, startedAt: new Date(Date.now() - 2000).toISOString()};
    jobs.accept({jobId: "j", status: "running", progress: {...stage, unit: "map tiles", description: "Calculating", stages: [stage]}});
    assert.match(reports.at(-1).message, /2 of 5 map tiles.*seconds left in this stage/);
    assert.equal(reports.at(-1).done, 2);
    jobs.accept({jobId: "j", status: "ready", artifacts: {availability: "available", files: [{name: "count"}, {name: "raster"}]}});
    assert.deepEqual((await result).file, {name: "raster"});
});

test("cancelling while submission is in flight cancels the accepted run", async t => {
    let accept;
    const cancelled = [];
    const api = {discoverModels: async () => [{id: "temporal-period-map"}],
        submitModelRun: () => new Promise(resolve => { accept = resolve; }),
        deleteJob: async id => { cancelled.push(id); return {jobId: id, status: "deleted"}; },
        listJobs: async () => []};
    const jobs = new ProcessingJobs(api), controller = new AbortController();
    t.after(() => jobs.destroy());
    const result = calculateTimelineRange(api, jobs, {}, () => {}, controller.signal);
    await new Promise(resolve => setImmediate(resolve));
    controller.abort();
    accept({jobId: "late", status: "queued"});
    await assert.rejects(result, /cancelled/);
    assert.deepEqual(cancelled, ["late"]);
});

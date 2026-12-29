import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import test from "node:test";
import {FakeRasterControlDocument} from "../../test-support/raster/fake-controls-document.js";
import {ObservationAxis} from "../../src/raster/observation-axis.js";
import {RasterPins} from "../../src/raster/pins.js";
import {TemporalScrubber} from "../../src/raster/temporal-scrubber.js";

const jan = ["2000-01-02T01:00:00.000Z", "2000-01-02T02:00:00.000Z", "2000-01-05T01:00:00.000Z"];
const may = ["2000-05-03T06:00:00.000Z", "2000-05-03T12:00:00.000Z", "2000-05-14T08:00:00.000Z"];

/** Mount the real controls with available Catalog timestamps and observable map callbacks.
 * @param {Object} [actions] Injected publication, selection and range callbacks.
 * @param {string[]} [times] Ordered observations across all months.
 * @param {string} [period] Covered-time convention for the fixture.
 * @return {Object} Widget, controls, layer, calls and a tile-completion reporter.
 */
function fixture(actions = {}, times = [...jan, ...may], period) {
    const doc = new FakeRasterControlDocument();
    doc.defaultView.ResizeObserver = class { observe() {} disconnect() {} };
    const root = doc.createElement("section"), controls = {};
    const markup = readFileSync(new URL("../../index.html", import.meta.url), "utf8").split('id="temporal-scrubber"')[1].split("</section>")[0];
    for (const [element, tag, name] of markup.matchAll(/<(\w+)\b[^>]*data-timeline="([^"]+)"[^>]*>/g)) {
        const node = doc.createElement(tag);
        node.dataset.timeline = name;
        node.hidden = /\shidden\b/.test(element);
        if (tag === "select") Object.defineProperty(node, "options", {get: () => node.children});
        root.append(node);
        controls[name] = node;
    }
    controls.rail.clientWidth = 370;
    controls.speed.value = "1"; controls.stride.value = "all"; controls.picker.hidden = true;
    root.querySelectorAll = () => Object.values(controls);
    const calls = [], openButton = doc.createElement("button");
    const widget = new TemporalScrubber(root, {
        viewport: () => ({bounds: {west: -20, south: -10, east: 20, north: 10}, pixelSize: 1000}),
        selectTime: async (...args) => { calls.push(args); },
        openButton, prepare: async () => null, ...actions,
    });
    const axis = new ObservationAxis({times: times.map(time => [Date.parse(time) / 1000, 0, 1])}, period);
    const months = [...new Set(times.map(time => time.slice(0, 7)))];
    const layer = {key: "rain", label: "Rain (total, 2020)", visible: true, opacity: 1, timeline: {
        axis, period, name: "Weather", variable: "rain", variableLabel: "Rain", month: months[0], months,
        times: axis.monthChoices(months[0]).times, time: times[0], loading: false, error: null, layerName: "first",
    }};
    widget.setLayers([layer]);
    const drawn = (time, extra = {}) => widget.setMapStatus({phase: "complete"}, new Map([["rain", {variable: "rain", time, ...extra}]]));
    return {root, controls, widget, layer, calls, drawn, openButton};
}

test("daily playback groups midnight ends by the covered day", t => {
    const times = ["2024-02-29T23:59:59.000Z", "2024-03-01T00:00:00.000Z", "2024-03-01T00:00:01.000Z"];
    const {controls, widget, calls} = fixture({}, times, "explicit");
    t.after(() => widget.destroy());
    controls.stride.value = "day"; controls.stride.dispatchEvent(new Event("change"));
    controls.forward.dispatchEvent(new Event("click"));
    assert.deepEqual(calls.at(-1), ["rain", times[2]]);
});

test("range edits count available observations and automatically display the latest selection through gaps", async t => {
    t.mock.timers.enable({apis: ["setTimeout"]});
    const times = ["2021-01-01T00:00:00.000Z", "2023-01-01T00:00:00.000Z", "2024-01-01T00:00:00.000Z"];
    const requests = [], swaps = [];
    let complete, lifetime;
    const pinViews = {};
    const {controls, widget, layer, calls, drawn, openButton} = fixture({
        showPin: (kind, selection) => { pinViews[kind] = selection; },
        canCalculateRange: () => true,
        calculateRange: (request, report, signal) => {
            lifetime = signal;
            requests.push(request);
            report({message: "Reading cached tiles · About 2 seconds left", done: 1, total: 3});
            return new Promise(resolve => { complete = resolve; });
        },
        showRange: async (key, result, label) => { swaps.push([key, result.job.jobId, label]); },
        restoreObservation: key => swaps.push([key, "observation"]),
    }, times, "calendar_year");
    t.after(() => widget.destroy());
    drawn(times[0]);
    assert.equal(pinViews.observation.detail, "2020 · Rain");
    assert.equal(controls.rangeOption.disabled, true);
    assert.match(controls.rangeDetail.textContent, /Time-range summaries are unavailable/);
    layer.timeline.axis.rangeCache = {width: 1440, height: 720};
    Object.assign(layer.timeline, {collectionId: "cubes", itemId: "fire"});
    widget.setLayers([{...layer, analysisRestriction: "Analysis disabled"}]);
    assert.equal(controls.rangeOption.disabled, true);
    assert.match(controls.rangeDetail.textContent, /Analysis disabled/);
    widget.setLayers([layer]);
    controls.view.value = "range"; controls.view.dispatchEvent(new Event("change"));
    assert.match(controls.rangePlan.textContent, /3 observations included/);
    assert.equal(controls.layer.options[0].textContent, layer.label);
    controls.start.value = "2021"; controls.start.dispatchEvent(new Event("input"));
    controls.metric.value = "mean"; controls.metric.dispatchEvent(new Event("change"));
    assert.equal(controls.rangeState.textContent, "Calculating…");
    assert.equal(pinViews.summary?.detail, "Mean value, 2021–2023", "Pin the requested range during the debounce");
    assert.match(controls.rangeDetail.textContent, /Map still shows 2020/);
    assert.equal(controls.calculate, undefined);
    assert.equal(controls.retryRange.hidden, true);
    assert.match(controls.rangePlan.textContent, /2 observations included/);
    assert.deepEqual([requests, calls, swaps], [[], [], []]);
    t.mock.timers.tick(210);
    assert.equal(requests.length, 1, "Rapid date and statistic edits share one calculation");
    assert.deepEqual(requests[0].source, {collectionId: "cubes", itemId: "fire", variable: "rain", startTime: times[1], endTime: "2024-01-01T00:00:01.000Z"});
    assert.equal(requests[0].metric, "mean");
    assert.equal(controls.progress.value, 1);
    assert.match(controls.rangeDetail.textContent, /2 seconds left/);
    complete({job: {jobId: "1"}, file: {name: "raster"}});
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(swaps, [["rain", "1", "mean value, 2021–2023"]], "Keep the submitted window even when its first year has no data");
    assert.equal(controls.rangeState.textContent, "Drawing range…");
    assert.equal(pinViews.summary?.detail, "Mean value, 2021–2023", "A summary can be pinned before tiles arrive");
    assert.match(controls.rangeDetail.textContent, /Map still shows 2020/, "Publication is not a displayed frame");
    widget.setMapStatus({phase: "loading"}, new Map([["rain", {variable: "rain", range: {id: "1", label: "Mean"}}]]));
    assert.equal(controls.rangeState.textContent, "Drawing range…");
    assert.doesNotMatch(controls.rangeDetail.textContent, /still shows/);
    drawn(times[0], {range: {id: "1", label: "mean value, 2021–2023"}, outsideViewport: true});
    assert.equal(controls.rangeState.textContent, "Outside visible map area");
    drawn(times[0], {range: {id: "1", label: "mean value, 2021–2023"}});
    assert.equal(controls.rangeState.textContent, "On map");
    assert.equal(pinViews.summary.detail, "Mean value, 2021–2023");
    assert.equal(pinViews.summary.name, "Rain · Weather");
    assert.equal(pinViews.observation, null);
    controls.close.click();
    assert.equal(lifetime.aborted, false, "Collapsing the timeline keeps a visible range");
    openButton.click();
    controls.metric.value = "max"; controls.metric.dispatchEvent(new Event("change"));
    assert.equal(controls.rangeState.textContent, "Calculating…");
    assert.match(controls.rangeDetail.textContent, /Map still shows mean value, 2021–2023/);
    controls.metric.value = "mean"; controls.metric.dispatchEvent(new Event("change"));
    t.mock.timers.tick(210);
    assert.equal(requests.length, 1, "Returning to the displayed selection reuses its result");
    assert.equal(controls.rangeState.textContent, "On map");
    controls.view.value = "single"; controls.view.dispatchEvent(new Event("change"));
    assert.deepEqual(swaps.slice(1), [["rain", "observation"]]);
    assert.equal(lifetime.aborted, true, "Leaving range mode releases its calculation");
    controls.view.value = "range"; controls.view.dispatchEvent(new Event("change"));
    t.mock.timers.tick(210);
    assert.equal(lifetime.aborted, false);
    controls.metric.value = "max"; controls.metric.dispatchEvent(new Event("change"));
    assert.equal(lifetime.aborted, true, "Editing a submitted selection cancels obsolete work");
    complete({job: {jobId: "obsolete"}, file: {name: "raster"}});
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(swaps.length, 2, "A late completion cannot replace the observation");
    t.mock.timers.tick(210);
    widget.setLayers([{...layer, visible: false}]);
    assert.equal(lifetime.aborted, true);
    t.mock.timers.tick(210);
    assert.equal(requests.length, 3);
    complete({job: {jobId: "hidden"}, file: {name: "raster"}});
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(swaps.length, 2);
    widget.setLayers([layer]);
    assert.equal(controls.view.value, "range");
    assert.deepEqual([controls.start.value, controls.end.value, controls.metric.value], ["2021", "2023", "max"]);
    assert.equal(controls.rangeState.textContent, "Calculating…");
    t.mock.timers.tick(210);
    assert.equal(requests.length, 4, "Showing the layer resumes the latest valid selection");
    assert.equal(requests.at(-1).metric, "max");
});

/** Record the hidden layers, messages and reveal requests made by the timeline's save controls.
 * @return {Object} Connected raster controls and the effects of each save.
 */
function timelineSaveControls() {
    const doc = new FakeRasterControlDocument(), added = [], notices = [], revealed = [];
    for (const kind of ["observation", "summary", "heat"]) {
        const label = doc.createElement("span");
        label.textContent = "Save to Map layers";
        doc.querySelector("#pin-" + kind).append(label);
        doc.querySelector("#pin-" + kind).hidden = true;
    }
    const pins = new RasterPins({doc, canSave: () => true, changed() {}, reveal: key => revealed.push(key),
        notify: (message, error) => notices.push({message, error}),
        record: () => ({entry: {opacity: 0.55}, adapter: {exportSavedState: () => ({palette: "blue"})}}),
        display: async (raster, lifecycle, presentation) => {
            added.push({raster, presentation, lifecycle});
            return {entry: {key: presentation.key}};
        }});
    return {doc, pins, added, notices, revealed};
}

test("saving a paused observation keeps its date and reveals only the matching hidden layer", async t => {
    const {doc, pins, added, revealed} = timelineSaveControls();
    const button = doc.querySelector("#pin-observation"), label = button.querySelector("span");
    const stored = Promise.withResolvers(), writes = [];
    t.mock.method(globalThis, "fetch", async (url, options) => {
        writes.push(JSON.parse(options.body));
        return stored.promise;
    });
    const {widget, controls, layer, drawn} = fixture({showPin: pins.offer.bind(pins)});
    t.after(() => widget.destroy());
    assert.equal(button.disabled, true);
    drawn(jan[0]);
    assert.equal(button.hidden, false, "Map layers is available for the displayed observation");
    controls.play.click();
    assert.equal(button.disabled, true);
    assert.match(controls.saveHint.textContent, /Pause to save/);
    controls.play.click();
    assert.equal(button.disabled, false);
    button.click();
    button.click();
    assert.equal(label.textContent, "Saving…");
    assert.equal(writes.length, 1);
    assert.equal(writes[0].source.time, jan[0]);
    const next = {...layer, timeline: {...layer.timeline, time: jan[1]}};
    widget.setLayers([next]);
    assert.equal(button.disabled, true);
    drawn(jan[1]);
    assert.equal(button.disabled, false);
    stored.resolve(Response.json({pinId: "b".repeat(32), metadata: {...writes[0], grid: {}}}));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(label.textContent, "Save to Map layers");
    assert.equal(added[0].raster.label, "2 Jan 2000 01:00 UTC · Rain · Weather");
    assert.equal(added[0].presentation.visible, false);
    widget.setLayers([layer]);
    drawn(jan[0]);
    assert.equal(label.textContent, "Saved");
    assert.equal(button.disabled, true);
    assert.match(controls.savedDetail.textContent, /2 Jan 2000 01:00 UTC/);
    doc.querySelector("#reveal-timeline-layer").click();
    assert.deepEqual(revealed, [added[0].presentation.key]);
    added[0].lifecycle.removed();
    assert.equal(button.disabled, false);
    assert.equal(label.textContent, "Save to Map layers");
});

test("an early save finishes its own summary once, even when the next statistic draws first", async t => {
    t.mock.timers.enable({apis: ["setTimeout"]});
    const requests = [], shown = [], writes = [];
    const stored = Promise.withResolvers();
    t.mock.method(globalThis, "fetch", async (url, options) => {
        const body = JSON.parse(options.body);
        writes.push([url, body]);
        if (writes.length === 2) return Response.json({detail: "Try again."}, {status: 503});
        await stored.promise;
        return Response.json({pinId: String(writes.length).repeat(32), shared: false, metadata: {...body, grid: {}}});
    });
    const {doc, pins, added, notices, revealed} = timelineSaveControls();
    const button = doc.querySelector("#pin-summary"), label = button.querySelector("span");
    const preparing = doc.querySelector("#preparing-pins");
    const {widget, controls, layer} = fixture({
        showPin: pins.offer.bind(pins), canCalculateRange: () => true,
        calculateRange: (request, report, signal) => new Promise((resolve, reject) => {
            requests.push({request, signal, resolve, reject});
        }),
        showRange: async (key, output) => { shown.push(output.job.jobId); },
        restoreObservation() {},
    }, ["2021-01-01T00:00:00.000Z", "2023-01-01T00:00:00.000Z"], "calendar_year");
    t.after(() => widget.destroy());
    layer.timeline.axis.rangeCache = {width: 10, height: 10};
    widget.setLayers([layer]);
    controls.view.value = "range"; controls.view.dispatchEvent(new Event("change"));
    assert.ok(!button.hidden && !button.disabled, "Saving is available as soon as the range is valid");
    button.click();
    assert.equal(label.textContent, "Saving…");
    assert.equal(controls.summaryTitle.textContent, "Sum, 2020–2022");
    assert.match(controls.saveHint.textContent, /while it calculates/);
    assert.equal(button.disabled, true);
    assert.match(preparing.children[0].textContent, /Sum, 2020–2022/);
    button.click();
    t.mock.timers.tick(210);
    assert.equal(requests.length, 1);
    assert.deepEqual([writes, added], [[], []]);
    controls.metric.value = "mean"; controls.metric.dispatchEvent(new Event("change"));
    assert.equal(button.disabled, false);
    assert.equal(label.textContent, "Save to Map layers");
    assert.equal(controls.summaryTitle.textContent, "Mean value, 2020–2022");
    assert.equal(requests[0].signal.aborted, false);
    t.mock.timers.tick(210);
    requests[1].resolve({job: {jobId: "later"}, file: {artifactId: "mean"}});
    requests[0].resolve({job: {jobId: "first"}, file: {artifactId: "sum"}});
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(shown, ["later"]);
    assert.deepEqual(writes, [["/api/raster-pins", {kind: "summary", name: "Rain · Weather", detail: "Sum, 2020–2022",
        source: {kind: "runArtifact", jobId: "first", artifactId: "sum"}}]]);
    assert.equal(requests[0].signal.aborted, false, "Keep the file until the copy completes");
    stored.resolve();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(requests[0].signal.aborted, true);
    assert.equal(preparing.children.length, 0);
    assert.equal(added.length, 1);
    assert.equal(added[0].presentation.visible, false);
    assert.equal(added[0].presentation.opacity, 0.55);
    assert.equal(added[0].presentation.appearance.palette, "blue");
    assert.equal(label.textContent, "Save to Map layers");
    button.click();
    await new Promise(resolve => setImmediate(resolve));
    assert.match(notices.at(-1).message, /Could not save Mean value, 2020–2022.*Try again/);
    assert.equal(notices.at(-1).error, true);
    assert.equal(preparing.children.length, 0);
    assert.equal(button.disabled, false);
    button.click();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(requests.length, 2, "Saving a calculated summary reuses its file");
    assert.equal(writes[1][1].source.artifactId, "mean");
    assert.deepEqual(writes[2], writes[1]);
    assert.equal(added[1].raster.label, "Mean value, 2020–2022 · Rain · Weather");
    assert.equal(label.textContent, "Saved");
    assert.equal(button.disabled, true);
    doc.querySelector("#reveal-timeline-layer").click();
    assert.deepEqual(revealed, [added[1].presentation.key]);
    added[1].lifecycle.removed();
    assert.equal(label.textContent, "Save to Map layers");
    assert.equal(button.disabled, false);
});

test("a time range saved before reset cannot reappear on the new map", async t => {
    const {doc, pins, added, notices} = timelineSaveControls();
    const preparing = doc.querySelector("#preparing-pins");
    const oldCopy = Promise.withResolvers(), removed = [];
    const pinId = "a".repeat(32);
    t.mock.method(globalThis, "fetch", async (url, {method}) => {
        if (method === "POST") return oldCopy.promise;
        removed.push([method, url]);
        return new Response(null, {status: 204});
    });
    pins.offer("summary", {key: "rain", name: "Rain", detail: "Sum, 2020–2022", requestId: "first",
        withSource: copy => copy({kind: "runArtifact", jobId: "job", artifactId: "sum"})});
    const saving = pins.capture("summary");
    assert.equal(preparing.children.length, 1);
    pins.discardPendingSaves();
    assert.equal(preparing.children.length, 0);
    oldCopy.resolve(Response.json({pinId, shared: false, metadata: {kind: "summary", name: "Rain", grid: {}}}));
    await saving;
    assert.deepEqual(added, []);
    assert.deepEqual(notices, []);
    assert.deepEqual(removed, [["DELETE", "/api/raster-pins/" + pinId]]);
});

test("range navigation follows the latest edits, stops stale areas and keeps one live raster", async t => {
    t.mock.timers.enable({apis: ["setTimeout"]});
    const requests = [], shown = [];
    const pixelSize = 2 * Math.PI * 6378137 / 65536;
    let west = 0.1, size = pixelSize;
    const {widget, controls, layer, drawn} = fixture({
        viewport: () => ({bounds: {west, east: west + 2, south: 0.1, north: 2}, pixelSize: size}),
        canCalculateRange: () => true,
        calculateRange: (request, report, signal) => new Promise(resolve => {
            requests.push({...request, signal, resolve});
        }),
        showRange: async (key, result, label) => { shown.push([key, result.job.jobId, label]); },
        restoreObservation: () => {},
    });
    t.after(() => widget.destroy());
    layer.timeline.axis.rangeCache = {width: 1440, height: 720};
    widget.setLayers([layer]);
    controls.view.value = "range"; controls.view.dispatchEvent(new Event("change"));
    const move = longitude => {
        west = longitude;
        widget.viewportChanged();
        t.mock.timers.tick(210);
    };
    const finish = async index => {
        requests[index].resolve({job: {jobId: String(index)}, file: {name: "raster"}});
        await new Promise(resolve => setImmediate(resolve));
    };
    move(0.2);
    assert.equal(requests.length, 1, "Entering range mode automatically loads the visible blocks");
    assert.equal(requests[0].bounds.west, 0);
    assert.ok(Math.abs(requests[0].bounds.east - 360 * 512 / 65536) < 1e-12);
    assert.ok(requests[0].estimate.upperSeconds > 0);
    await finish(0);
    drawn(jan[0], {range: {id: "0", label: "Sum"}});
    move(0.5);
    assert.equal(requests.length, 1, "same blocks");
    size /= 2;
    move(0.5);
    assert.equal(requests.length, 1, "zooming inside a native result needs no new job");
    size = pixelSize;
    west = 4;
    widget.viewportChanged();
    move(0.2);
    assert.equal(requests.length, 1, "returning before the debounce cancels the new area");
    controls.metric.value = "max"; controls.metric.dispatchEvent(new Event("change"));
    controls.close.click();
    move(2);
    assert.equal(requests[1].metric, "max");
    assert.equal(requests[1].bounds.east, requests[0].bounds.east * 2);
    assert.equal(requests[0].signal.aborted, false);
    size *= 2;
    move(6);
    assert.equal(requests[1].signal.aborted, true);
    assert.notEqual(requests[2].id, requests[1].id);
    await finish(1);
    assert.equal(shown.length, 1, "late area cannot take over");
    await finish(2);
    assert.match(shown[1][2], /^maximum value,/);
    assert.equal(requests[0].signal.aborted, false, "keep the actual displayed file until handoff");
    drawn(jan[0], {range: {id: "2", label: "Maximum"}});
    assert.equal(requests[0].signal.aborted, true);
    assert.equal(controls.rangeState.textContent, "On map");
    widget.setLayers([{...layer, visible: false}]);
    move(12);
    assert.equal(requests.length, 3, "an unchecked layer does no work");
    widget.setLayers([layer]);
    t.mock.timers.tick(210);
    assert.equal(requests.length, 4, "newly visible area loads after showing the layer");
    assert.equal(requests[3].metric, "max");
    widget.setLayers([]);
    assert.equal(requests.at(-1).signal.aborted, true);
    assert.equal(requests[2].signal.aborted, true);
});

test("invalid dates cancel work and failures wait for an edit or a deliberate retry", async t => {
    t.mock.timers.enable({apis: ["setTimeout"]});
    const requests = [], shown = [];
    const delayedDisplay = Promise.withResolvers();
    const pinViews = {};
    const {widget, controls, layer, drawn} = fixture({
        showPin: (kind, selection) => { pinViews[kind] = selection; },
        canCalculateRange: () => true,
        calculateRange: (request, report, signal) => new Promise((resolve, reject) => {
            requests.push({...request, signal, report, resolve, reject});
        }),
        showRange: async (key, output, label, signal) => {
            if (shown.length === 2) await delayedDisplay.promise;
            if (!signal.aborted) shown.push(output.job.jobId);
        },
        restoreObservation: () => {},
    });
    t.after(() => widget.destroy());
    layer.timeline.axis.rangeCache = {width: 100, height: 100};
    widget.setLayers([layer]);
    controls.view.value = "range"; controls.view.dispatchEvent(new Event("change"));
    t.mock.timers.tick(210);
    const end = controls.end.value;
    controls.end.value = ""; controls.end.dispatchEvent(new Event("input"));
    assert.equal(requests[0].signal.aborted, true);
    widget.viewportChanged();
    drawn(jan[0]);
    t.mock.timers.tick(210);
    assert.match(controls.rangeState.textContent, /Enter both ends/);
    assert.equal(pinViews.summary, null);
    assert.equal(requests.length, 1, "Viewport updates cannot restart an invalid selection");
    controls.end.value = end; controls.end.dispatchEvent(new Event("input"));
    const pinFailure = assert.rejects(pinViews.summary.withSource(() => assert.fail("No file to copy")), /Connection lost/);
    t.mock.timers.tick(210);
    requests[1].reject(new Error("Connection lost"));
    await pinFailure;
    await new Promise(resolve => setImmediate(resolve));
    widget.setLayers([layer]);
    drawn(jan[0]);
    widget.viewportChanged();
    t.mock.timers.tick(210);
    assert.equal(requests.length, 2, "Status and same-area updates must not trigger a retry loop");
    assert.match(controls.rangeDetail.textContent, /Connection lost/);
    assert.equal(pinViews.summary, null, "A failed range cannot pin the previous result");
    assert.equal(controls.retryRange.hidden, false);
    controls.retryRange.click();
    assert.ok(pinViews.summary, "Retry immediately offers the requested summary again");
    t.mock.timers.tick(210);
    assert.equal(requests[2].id, requests[1].id, "An ambiguous submission keeps its idempotency key");
    requests[2].resolve({job: {jobId: "current"}});
    await new Promise(resolve => setImmediate(resolve));
    requests[0].report({message: "Stale progress"});
    requests[0].resolve({job: {jobId: "old"}});
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(shown, ["current"]);
    assert.doesNotMatch(controls.rangeDetail.textContent, /Stale|Connection lost/);
    layer.timeline.error = "Could not publish";
    widget.setLayers([layer]);
    assert.equal(controls.retryRange.hidden, false);
    controls.retryRange.click();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(shown, ["current", "current"], "Retry publication without another calculation");
    assert.equal(requests.length, 3);
    controls.retryRange.click();
    controls.metric.value = "min"; controls.metric.dispatchEvent(new Event("change"));
    delayedDisplay.resolve();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(shown.length, 2, "A late publication retry must respect the new selection");
    assert.equal(requests[2].signal.aborted, false, "Keep the selected file until the next result takes over");
});

test("two cube rows keep independent range previews across visibility toggles and release obsolete files", async t => {
    t.mock.timers.enable({apis: ["setTimeout"]});
    const lifetimes = [], restored = [];
    const {widget, controls, layer, drawn} = fixture({
        canCalculateRange: () => true,
        calculateRange: async (_request, _report, signal) => {
            lifetimes.push(signal);
            return {job: {jobId: String(lifetimes.length)}, file: {name: "raster"}};
        },
        showRange: async () => {},
        restoreObservation: key => restored.push(key),
    });
    t.after(() => widget.destroy());
    layer.timeline.axis.rangeCache = {width: 10, height: 10};
    const other = {...layer, key: "second", timeline: {...layer.timeline, variable: "wind"}};
    widget.setLayers([layer, other]);
    const choose = (control, value) => { control.value = value; control.dispatchEvent(new Event("change")); };
    const calculate = async () => { t.mock.timers.tick(210); await new Promise(resolve => setImmediate(resolve)); };
    choose(controls.view, "range");
    await calculate();
    drawn(jan[0], {range: {id: "1", label: "Sum"}});
    choose(controls.layer, "second");
    choose(controls.view, "range");
    await calculate();
    choose(controls.layer, "rain");
    choose(controls.metric, "mean");
    await calculate();
    assert.deepEqual(lifetimes.map(signal => signal.aborted), [false, false, false]);
    drawn(jan[0], {range: {id: "3", label: "Mean"}});
    assert.deepEqual(lifetimes.map(signal => signal.aborted), [true, false, false]);
    widget.setLayers([{...layer, visible: false}, other]);
    assert.equal(controls.layer.value, "second");
    assert.equal(controls.metric.value, "sum");
    assert.deepEqual(restored, [], "Hiding a layer keeps its calculated range");
    widget.setMapStatus({phase: "complete"}, new Map());
    widget.setLayers([layer, other]);
    assert.equal(controls.layer.value, "rain");
    assert.equal(controls.view.value, "range");
    assert.equal(controls.metric.value, "mean");
    assert.equal(controls.rangeState.textContent, "Drawing range…");
    drawn(jan[0], {range: {id: "3", label: "Mean"}});
    assert.equal(controls.rangeState.textContent, "On map");
    widget.setLayers([layer, {...other, visible: false}]);
    assert.deepEqual(lifetimes.map(signal => signal.aborted), [true, false, false]);
    widget.setLayers([layer]);
    assert.deepEqual(restored, ["second"]);
    assert.deepEqual(lifetimes.map(signal => signal.aborted), [true, true, false]);
    widget.setLayers([{...layer, opacity: 0}]);
    assert.deepEqual(restored, ["second", "rain"]);
    assert.equal(lifetimes[2].aborted, true);
});

test("annual totals show their covered years and navigate using exact interval-end keys", t => {
    const times = ["2025-01-01T00:00:00.000Z", "2027-01-01T00:00:00.000Z"];
    const {controls, widget, layer, calls, drawn} = fixture({}, times, "calendar_year");
    t.after(() => widget.destroy());
    const label = "Annual weather · Rain (total, 2024)";
    widget.setLayers([{...layer, label, timeline: {...layer.timeline, name: "Annual weather", months: ["2024-12", "2026-12"]}}]);
    drawn(times[0]);
    assert.equal(controls.layer.options[0].textContent, "Rain · Annual weather (total, 2024)");
    assert.equal(controls.layer.title, label);
    assert.equal(controls.settings.hidden, true);
    controls.options.click();
    assert.equal(controls.settings.hidden, false);
    assert.equal(controls.options.getAttribute("aria-expanded"), "true");
    assert.equal(controls.source.textContent, label);
    assert.equal(controls.onDate.textContent, "2024");
    assert.equal(controls.time.getAttribute("aria-valuetext"), "2024");
    assert.deepEqual(controls.ticks.children.map(node => node.textContent), ["2024", "2026"]);
    controls.jump.dispatchEvent(new Event("click"));
    assert.equal(controls.settings.hidden, true);
    assert.equal(controls.options.getAttribute("aria-expanded"), "false");
    assert.deepEqual(controls.year.children.map(node => node.value), ["2024", "2026"]);
    controls.year.value = "2026"; controls.year.dispatchEvent(new Event("change"));
    controls.apply.dispatchEvent(new Event("click"));
    assert.deepEqual(calls.at(-1), ["rain", times[1]]);
});

test("the drawn interval keeps its inclusive start while the next month loads", t => {
    const time = "2020-02-01T00:00:00.000Z", intervalStart = "2020-01-02T12:00:00.000Z";
    const {controls, widget, layer, drawn} = fixture({}, [time], "explicit");
    t.after(() => widget.destroy());
    drawn(time, {intervalStart});
    widget.setLayers([{...layer, timeline: {...layer.timeline, month: "2020-05", times: [], loading: true}}]);
    assert.equal(controls.onDate.childNodes.map(node => node.textContent).join(""),
        "2020-01-02 12:00:00 to 2020-02-01 00:00:00 UTC (end excluded)");
    assert.deepEqual(controls.onDate.children.filter(node => node.nodeName === "SPAN").map(node => node.textContent),
        ["2020-01-02 12:00:00", "2020-02-01 00:00:00 UTC"], "Each timestamp should wrap as a unit");
});

test("a held drag previews the nearest actual time across months and commits only on release", t => {
    t.mock.timers.enable({apis: ["setTimeout"]});
    let offered;
    const {controls, widget, layer, calls, drawn, root} = fixture({
        showPin: (kind, selection) => { if (kind === "observation") offered = selection; },
    });
    t.after(() => widget.destroy()); drawn(jan[0]);
    assert.equal(offered.source.time, jan[0]);
    assert.equal(controls.time.min, Date.parse(jan[0]));
    assert.equal(controls.time.max, Date.parse(may.at(-1)));
    for (const time of [jan[1], jan[0], "2000-05-03T11:55:00Z"]) {
        controls.time.valueAsNumber = Date.parse(time); controls.time.dispatchEvent(new Event("input"));
        t.mock.timers.tick(500);
        assert.equal(offered, null, "Saving is unavailable during a preview, including at the first observation");
    }
    assert.equal(controls.bubbleDate.textContent, "3 May 2000 · 12:00 UTC");
    assert.equal(controls.time.getAttribute("aria-valuetext"), controls.bubbleDate.textContent);
    assert.equal(controls.onDate.textContent, "2 Jan 2000");
    assert.deepEqual(calls, []);
    controls.time.dispatchEvent(new Event("change"));
    assert.deepEqual(calls, [["rain", may[1]]]);
    const changed = {...layer, timeline: {...layer.timeline, time: may[1], month: "2000-05", times: may}};
    widget.setLayers([changed]);
    assert.equal(controls.onDate.textContent, "2 Jan 2000");
    widget.setLayers([changed, {...layer, key: "reference"}]);
    for (const key of ["reference", "rain"]) {
        controls.layer.value = key; controls.layer.dispatchEvent(new Event("change"));
    }
    assert.equal(controls.onDate.textContent, "2 Jan 2000");
    widget.setMapStatus({phase: "loading"}, new Map());
    assert.equal(controls.onDate.textContent, "Loading…");
    drawn(may[1]); assert.equal(controls.onDate.textContent, "3 May 2000");
    assert.equal(offered.source.time, may[1]);
    widget.setLayers([{...changed, visible: false}]); assert.equal(root.hidden, true);
    const reference = {...layer, key: "reference"};
    widget.setLayers([reference, {...changed, visible: false}]);
    assert.equal(controls.layer.value, "reference");
    controls.close.click();
    widget.setLayers([reference, changed]);
    assert.equal(root.hidden, false, "Showing the preferred cube reopens its timeline");
    assert.equal(controls.layer.value, "rain");
    assert.equal(controls.time.getAttribute("aria-valuetext"), "3 May 2000 · 12:00 UTC");
    assert.deepEqual(calls, [["rain", may[1]]]);
});

test("arrows and Home/End recover an unavailable saved date using actual populated periods", t => {
    const {controls, widget, layer, calls} = fixture();
    t.after(() => widget.destroy());
    widget.setLayers([{...layer, timeline: {...layer.timeline, time: "2000-02-29T12:00:00.000Z",
        month: "2000-02", times: [], layerName: null, error: "Unavailable"}}]);
    assert.equal(controls.back.disabled, false); assert.equal(controls.forward.disabled, false);
    controls.back.dispatchEvent(new Event("click")); controls.forward.dispatchEvent(new Event("click"));
    controls.stride.value = "day"; controls.stride.dispatchEvent(new Event("change"));
    for (const key of ["ArrowLeft", "Home", "End"]) controls.time.dispatchEvent(Object.assign(new Event("keydown"), {key}));
    assert.deepEqual(calls.map(([, time]) => time), [jan[2], may[0], jan[2], jan[0], may[2]]);
});

for (const [step, dates] of [
    ["all", [...jan, ...may]], ["day", [jan[0], jan[2], may[0], may[2]]],
    ["month", [jan[0], may[0], "2001-02-10T00:00:00.000Z", "2002-03-04T01:00:00.000Z"]],
    ["year", [jan[0], "2001-02-10T00:00:00.000Z", "2002-03-04T01:00:00.000Z"]],
]) {
    test(step + " playback buffers upcoming real steps across boundaries before the first tick", async t => {
        t.mock.timers.enable({apis: ["setTimeout"]});
        const prepared = [], shown = [];
        const times = [...jan, ...may, "2001-02-10T00:00:00.000Z", "2002-03-04T01:00:00.000Z"];
        const {widget, controls, layer, drawn} = fixture({prepare: async (_key, time, signal) => {
            prepared.push({time, signal});
            return () => {
                shown.push(time);
                widget.setLayers([{...layer, timeline: {...layer.timeline, time, month: time.slice(0, 7)}}]);
                drawn(time);
            };
        }}, times);
        t.after(() => widget.destroy()); drawn(jan[0]);
        controls.stride.value = step; controls.stride.dispatchEvent(new Event("change"));
        controls.speed.value = "4"; controls.play.dispatchEvent(new Event("click"));
        const expected = ["all", "day"].includes(step) ? [...dates, ...times.slice(-2)] : dates;
        assert.deepEqual(prepared.map(frame => frame.time), expected.slice(1, 6));
        for (const time of expected.slice(1)) {
            t.mock.timers.tick(250); await new Promise(resolve => setImmediate(resolve));
            assert.equal(shown.at(-1), time);
        }
        assert.deepEqual(shown, expected.slice(1));
        assert.deepEqual(prepared.map(frame => frame.time), expected.slice(1));
        assert.equal(controls.play.getAttribute("aria-label"), "Replay");
        controls.play.dispatchEvent(new Event("click"));
        t.mock.timers.tick(250); await new Promise(resolve => setImmediate(resolve));
        assert.equal(shown.at(-1), jan[0]);
    });
}

test("five prepared frames play in order and closing the timeline cancels the queue until reopened", async t => {
    t.mock.timers.enable({apis: ["setTimeout"]});
    const prepared = [], shown = [];
    const times = [...jan, ...may, "2001-01-01T00:00:00.000Z"];
    const {widget, controls, layer, root, drawn, openButton} = fixture({
        prepare: async (_key, time, signal) => {
            await new Promise(finish => prepared.push({time, signal, finish}));
            return () => { shown.push(time); widget.setLayers([{...layer, timeline: {...layer.timeline, time}}]); };
        }}, times);
    t.after(() => widget.destroy());
    drawn(jan[0], {outsideViewport: true});
    assert.equal(controls.onDate.textContent, "Outside visible map area");
    assert.equal(controls.jump.getAttribute("aria-label"), "Jump to date. Outside visible map area");
    assert.equal(controls.play.disabled, false); assert.deepEqual(prepared, []);
    controls.play.dispatchEvent(new Event("click"));
    controls.options.click();
    controls.options.click();
    assert.equal(controls.play.getAttribute("aria-label"), "Pause");
    assert.deepEqual(prepared.map(frame => frame.time), times.slice(1, 6));
    prepared[1].finish(); t.mock.timers.tick(1000); await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(shown, []);
    prepared[0].finish(); await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(shown, [jan[1]]); t.mock.timers.tick(5000);
    assert.equal(prepared.length, 5);
    drawn(jan[1]); assert.equal(prepared.length, 6);
    assert.equal(openButton.hidden, true, "the reopen button is hidden while the timeline is open");
    controls.close.click(); assert.equal(root.hidden, true);
    assert.ok(prepared.every(frame => frame.signal.aborted));
    assert.equal(openButton.hidden, false);
    assert.equal(root.ownerDocument.activeElement, openButton);
    widget.setSuspended(true);
    assert.equal(openButton.hidden, true);
    widget.setSuspended(false);
    assert.equal(openButton.hidden, false, "A collapsed timeline stays collapsed on return");
    widget.setLayers([{key: "ordinary", visible: true, opacity: 1}, {...layer, visible: false}]);
    assert.equal(openButton.hidden, true); assert.equal(root.hidden, true);
    widget.setLayers([{...layer, opacity: 0}]); assert.equal(openButton.hidden, true);
    widget.setLayers([layer]); assert.equal(root.hidden, false);
    assert.equal(openButton.hidden, true);
    controls.close.click();
    openButton.click(); assert.equal(root.hidden, false); assert.equal(openButton.hidden, true);
    assert.equal(root.ownerDocument.activeElement, controls.close);
    assert.equal(controls.play.getAttribute("aria-label"), "Play");
    controls.play.click();
    widget.setSuspended(true);
    widget.setLayers([layer]);
    assert.equal(root.hidden, true);
    assert.equal(openButton.hidden, true);
    widget.setSuspended(false);
    assert.equal(root.hidden, false);
    assert.equal(controls.play.getAttribute("aria-label"), "Play", "Returning leaves playback paused");
});

test("only newly visible time cubes reopen a hidden timeline while other cubes stay visible", t => {
    const {widget, controls, layer, root, drawn, openButton} = fixture();
    t.after(() => widget.destroy());
    const wind = {...layer, key: "wind", timeline: {...layer.timeline, variable: "wind", variableLabel: "Wind"}};
    const addCube = root.ownerDocument.createElement("button");
    controls.close.click();
    drawn(jan[0]);
    widget.setLayers([{key: "ordinary", visible: true, opacity: 1}, {...layer, opacity: 0.5}]);
    assert.equal(root.hidden, true);
    addCube.focus();
    widget.setLayers([wind, layer]);
    assert.equal(root.hidden, false, "Adding a second cube reopens the timeline");
    assert.equal(root.ownerDocument.activeElement, addCube, "Opening automatically keeps focus on the user's action");
    assert.equal(controls.layer.value, layer.key);
    assert.equal(openButton.hidden, true);
    controls.close.click();
    widget.setLayers([layer, wind]);
    assert.equal(root.hidden, true, "Reordering cubes leaves the timeline hidden");
    widget.setLayers([layer, {...wind, visible: false}]);
    assert.equal(root.hidden, true);
    widget.setLayers([layer, wind]);
    assert.equal(root.hidden, false, "Showing a hidden cube reopens the timeline");
    assert.equal(openButton.getAttribute("aria-expanded"), "true");
});

test("Pause and row changes cancel pending frames, and failed preparation can be retried", async t => {
    t.mock.timers.enable({apis: ["setTimeout"]});
    const requests = [], shown = [];
    const {widget, controls, layer, drawn} = fixture({prepare: (_key, time, signal) =>
        new Promise((resolve, reject) => requests.push({time, signal, resolve, reject}))}, [jan[2], may[0]]);
    t.after(() => widget.destroy()); drawn(jan[2]);
    controls.play.dispatchEvent(new Event("click")); t.mock.timers.tick(1000);
    controls.play.dispatchEvent(new Event("click")); assert.ok(requests[0].signal.aborted);
    requests[0].resolve(() => shown.push("obsolete")); await new Promise(resolve => setImmediate(resolve));
    controls.play.dispatchEvent(new Event("click")); t.mock.timers.tick(1000);
    requests[1].reject(new Error("unavailable")); await new Promise(resolve => setImmediate(resolve));
    assert.match(controls.status.textContent, /retry/i); assert.equal(controls.play.disabled, false);
    controls.play.dispatchEvent(new Event("click")); t.mock.timers.tick(1000);
    requests[2].resolve(() => shown.push("May")); await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(shown, ["May"]);
    widget.setLayers([{...layer, timeline: {...layer.timeline, navigationRevision: 2, month: "2000-05", times: [], loading: true}}]);
    assert.ok(requests[3].signal.aborted);
});

test("the picker limits hourly choices to one day, reports gaps and returns focus", t => {
    const {widget, controls, calls, drawn} = fixture();
    t.after(() => widget.destroy()); drawn(jan[0]); controls.jump.dispatchEvent(new Event("click"));
    assert.equal(controls.counter.textContent, "On map · observation 1 of 6");
    controls.day.value = "2000-02-20"; controls.day.dispatchEvent(new Event("change"));
    assert.equal(controls.apply.disabled, true);
    controls.day.value = "2000-05-03"; controls.day.dispatchEvent(new Event("change"));
    assert.deepEqual(controls.hour.children.map(option => option.textContent), ["06:00", "12:00"]);
    controls.hour.value = may[1]; controls.hour.dispatchEvent(new Event("change")); controls.apply.dispatchEvent(new Event("click"));
    assert.deepEqual(calls, [["rain", may[1]]]); assert.equal(controls.picker.hidden, true);
    assert.equal(controls.jump.ownerDocument.activeElement, controls.jump);
});

test("a dense hourly axis skips a missing midnight and shows only that day's actual times", t => {
    const dec = Date.parse("2023-12-31T23:00Z") / 1000, jan = Date.parse("2024-01-01T02:00Z") / 1000;
    const axis = new ObservationAxis({times: [[dec - 19999 * 3600, 3600, 20000], [jan, 3600, 20000]]});
    const time = axis.time(19999), {widget, layer, controls, drawn, calls} = fixture();
    t.after(() => widget.destroy());
    widget.setLayers([{...layer, timeline: {...layer.timeline, axis, time, month: "2023-12", months: ["2023-12", "2024-01"]}}]);
    drawn(time);
    controls.jump.dispatchEvent(new Event("click"));
    controls.day.value = "2024-01-01"; controls.day.dispatchEvent(new Event("change"));
    assert.equal(controls.hour.children.length, 22);
    assert.equal(controls.hour.children[0].textContent, "02:00");
    assert.equal(controls.counter.textContent, "On map · observation 20,000 of 40,000");
    assert.ok(controls.ticks.children.length <= 6);
    controls.cancel.dispatchEvent(new Event("click"));
    controls.stride.value = "year"; controls.stride.dispatchEvent(new Event("change"));
    controls.forward.dispatchEvent(new Event("click"));
    assert.deepEqual(calls, [["rain", axis.time(20000)]]);
});

test("the monthly picker offers only populated months of the chosen year", t => {
    const times = ["2023-12-01", "2024-01-01", "2024-04-01"].map(day => day + "T00:00:00.000Z");
    const {widget, controls, drawn, calls} = fixture({}, times, "month");
    t.after(() => widget.destroy()); drawn(times[0]);
    controls.jump.dispatchEvent(new Event("click")); controls.year.value = "2024";
    controls.year.dispatchEvent(new Event("change"));
    assert.deepEqual(controls.month.children.map(node => node.textContent), ["January", "April"]);
    controls.month.value = "2024-04"; controls.month.dispatchEvent(new Event("change")); controls.apply.dispatchEvent(new Event("click"));
    assert.deepEqual(calls, [["rain", times[2]]]);
});

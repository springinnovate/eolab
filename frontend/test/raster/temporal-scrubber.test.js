import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import test from "node:test";
import {FakeRasterControlDocument} from "../../test-support/raster/fake-controls-document.js";
import {ObservationAxis} from "../../src/raster/observation-axis.js";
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
    for (const [, tag, name] of markup.matchAll(/<(\w+)\b[^>]*data-timeline="([^"]+)"/g)) {
        const node = doc.createElement(tag);
        node.dataset.timeline = name;
        if (tag === "select") Object.defineProperty(node, "options", {get: () => node.children});
        root.append(node);
        controls[name] = node;
    }
    controls.rail.clientWidth = 370;
    controls.speed.value = "1"; controls.stride.value = "all"; controls.picker.hidden = true;
    root.querySelectorAll = () => Object.values(controls);
    const calls = [], openButton = doc.createElement("button");
    const heading = doc.createElement("strong"), caption = doc.createElement("span");
    const notice = {hidden: true, querySelector: selector => selector === "strong" ? heading : caption};
    const widget = new TemporalScrubber(root, {
        viewport: () => ({bounds: {west: -20, south: -10, east: 20, north: 10}, pixelSize: 1000}),
        selectTime: async (...args) => { calls.push(args); },
        openButton, notice, prepare: async () => null, ...actions,
    });
    const axis = new ObservationAxis({times: times.map(time => [Date.parse(time) / 1000, 0, 1])}, period);
    const months = [...new Set(times.map(time => time.slice(0, 7)))];
    const layer = {key: "rain", label: "Rain (total, 2020)", visible: true, opacity: 1, timeline: {
        axis, period, name: "Weather", variable: "rain", variableLabel: "Rain", month: months[0], months,
        times: axis.monthChoices(months[0]).times, time: times[0], loading: false, error: null, layerName: "first",
    }};
    widget.setLayers([layer]);
    const drawn = (time, extra = {}) => widget.setMapStatus({phase: "complete"}, new Map([["rain", {variable: "rain", time, ...extra}]]));
    return {root, controls, widget, layer, calls, drawn, openButton, notice, caption};
}

test("daily playback groups midnight ends by the covered day", t => {
    const times = ["2024-02-29T23:59:59.000Z", "2024-03-01T00:00:00.000Z", "2024-03-01T00:00:01.000Z"];
    const {controls, widget, calls} = fixture({}, times, "explicit");
    t.after(() => widget.destroy());
    controls.stride.value = "day"; controls.stride.dispatchEvent(new Event("change"));
    controls.forward.dispatchEvent(new Event("click"));
    assert.deepEqual(calls.at(-1), ["rain", times[2]]);
});

test("range edits count available observations, keep the map, and display the submitted result through gaps", async t => {
    const times = ["2021-01-01T00:00:00.000Z", "2023-01-01T00:00:00.000Z", "2024-01-01T00:00:00.000Z"];
    const requests = [], swaps = [];
    let complete, lifetime;
    const {controls, widget, layer, calls, drawn, notice, caption, openButton} = fixture({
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
    assert.equal(controls.rangeOption.disabled, true);
    assert.match(controls.rangeDetail.textContent, /administrator to build the cache/);
    layer.timeline.axis.rangeCache = {width: 1440, height: 720};
    Object.assign(layer.timeline, {collectionId: "cubes", itemId: "fire"});
    widget.setLayers([layer]);
    controls.view.value = "range"; controls.view.dispatchEvent(new Event("change"));
    assert.match(controls.rangePlan.textContent, /3 observations included.*seconds/);
    assert.equal(controls.layer.options[0].textContent, layer.label);
    controls.start.value = "2021"; controls.start.dispatchEvent(new Event("input"));
    controls.metric.value = "mean"; controls.metric.dispatchEvent(new Event("change"));
    assert.equal(controls.rangeState.textContent, "Draft selection");
    assert.match(controls.rangeDetail.textContent, /Map still shows 2020/);
    assert.equal(notice.hidden, false);
    assert.match(caption.textContent, /On map · 2020[\s\S]*Selected · Mean · 2021 – 2023/);
    assert.match(controls.rangePlan.textContent, /2 observations included/);
    assert.deepEqual([requests, calls, swaps], [[], [], []]);
    controls.calculate.click();
    assert.deepEqual(requests[0].source, {collectionId: "cubes", itemId: "fire", variable: "rain", startTime: times[1], endTime: "2024-01-01T00:00:01.000Z"});
    assert.equal(requests[0].metric, "mean");
    assert.equal(controls.progress.value, 1);
    assert.match(controls.rangeDetail.textContent, /2 seconds left/);
    complete({job: {jobId: "1"}, file: {name: "raster"}});
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(swaps, [["rain", "1", "mean value, 2021–2023"]], "Keep the submitted window even when its first year has no data");
    assert.equal(controls.rangeState.textContent, "Drawing range…");
    assert.equal(notice.hidden, false, "Publication is not a displayed frame");
    drawn(times[0], {range: {id: "1", label: "mean value, 2021–2023"}});
    assert.equal(notice.hidden, true);
    controls.close.click();
    assert.equal(lifetime.aborted, false, "Collapsing the timeline keeps a visible range");
    openButton.click();
    controls.metric.value = "max"; controls.metric.dispatchEvent(new Event("change"));
    assert.equal(controls.rangeState.textContent, "Draft selection");
    assert.match(controls.rangeDetail.textContent, /Map still shows mean value, 2021–2023/);
    controls.metric.value = "mean"; controls.metric.dispatchEvent(new Event("change"));
    assert.equal(controls.rangeState.textContent, "On map");
    controls.view.value = "single"; controls.view.dispatchEvent(new Event("change"));
    assert.deepEqual(swaps.slice(1), [["rain", "observation"]]);
    assert.equal(lifetime.aborted, true, "Leaving range mode releases its calculation");
    controls.view.value = "range"; controls.view.dispatchEvent(new Event("change"));
    controls.calculate.click();
    controls.metric.value = "max"; controls.metric.dispatchEvent(new Event("change"));
    assert.equal(lifetime.aborted, true, "Editing a submitted selection cancels obsolete work");
    complete({job: {jobId: "obsolete"}, file: {name: "raster"}});
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(swaps.length, 2, "A late completion cannot replace the observation");
    controls.calculate.click();
    widget.setLayers([{...layer, visible: false}]);
    assert.equal(lifetime.aborted, true);
    assert.equal(notice.hidden, true);
    complete({job: {jobId: "hidden"}, file: {name: "raster"}});
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(swaps.length, 2);
    widget.setLayers([layer]);
    assert.equal(controls.view.value, "range");
    assert.deepEqual([controls.start.value, controls.end.value, controls.metric.value], ["2021", "2023", "max"]);
    assert.equal(controls.rangeState.textContent, "Draft selection");
    assert.equal(requests.length, 3, "Showing the layer does not resubmit a cancelled calculation");
});

test("range navigation follows the applied dates, stops stale areas and keeps one live raster", async t => {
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
    assert.equal(requests.length, 0, "editing never submits a draft");
    controls.calculate.click();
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
    assert.equal(requests[1].metric, "sum");
    assert.equal(requests[1].bounds.east, requests[0].bounds.east * 2);
    assert.equal(requests[0].signal.aborted, false);
    size *= 2;
    move(6);
    assert.equal(requests[1].signal.aborted, true);
    assert.notEqual(requests[2].id, requests[1].id);
    await finish(1);
    assert.equal(shown.length, 1, "late area cannot take over");
    await finish(2);
    assert.equal(shown[1][2], shown[0][2]);
    assert.equal(requests[0].signal.aborted, false, "keep the actual displayed file until handoff");
    drawn(jan[0], {range: {id: "2", label: "Sum"}});
    assert.equal(requests[0].signal.aborted, true);
    assert.equal(controls.rangeState.textContent, "Draft selection");
    widget.setLayers([{...layer, visible: false}]);
    move(12);
    assert.equal(requests.length, 3, "an unchecked layer does no work");
    widget.setLayers([layer]);
    t.mock.timers.tick(210);
    assert.equal(requests.length, 4, "newly visible area loads after showing the layer");
    assert.equal(requests[3].metric, "sum");
    widget.setLayers([]);
    assert.equal(requests.at(-1).signal.aborted, true);
    assert.equal(requests[2].signal.aborted, true);
});

test("two cube rows keep independent range previews across visibility toggles and release obsolete files", async t => {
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
    const calculate = async () => { controls.calculate.click(); await new Promise(resolve => setImmediate(resolve)); };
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
    widget.setLayers([{...layer, timeline: {...layer.timeline, months: ["2024-12", "2026-12"]}}]);
    drawn(times[0]);
    assert.equal(controls.onDate.textContent, "2024");
    assert.equal(controls.time.getAttribute("aria-valuetext"), "2024");
    assert.deepEqual(controls.ticks.children.map(node => node.textContent), ["2024", "2026"]);
    controls.jump.dispatchEvent(new Event("click"));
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
    assert.equal(controls.onDate.textContent, "2020-01-02 12:00:00 to 2020-02-01 00:00:00 UTC (end excluded)");
});

test("a held drag previews the nearest actual time across months and commits only on release", t => {
    t.mock.timers.enable({apis: ["setTimeout"]});
    const {controls, widget, layer, calls, drawn, root} = fixture();
    t.after(() => widget.destroy()); drawn(jan[0]);
    assert.equal(controls.time.min, Date.parse(jan[0]));
    assert.equal(controls.time.max, Date.parse(may.at(-1)));
    for (const time of [jan[1], "2000-05-03T11:55:00Z"]) {
        controls.time.valueAsNumber = Date.parse(time); controls.time.dispatchEvent(new Event("input"));
        t.mock.timers.tick(500);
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
    assert.equal(controls.onDate.textContent, "Outside map area");
    assert.equal(controls.play.disabled, false); assert.deepEqual(prepared, []);
    controls.play.dispatchEvent(new Event("click"));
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
    widget.setLayers([{key: "ordinary", visible: true, opacity: 1}, {...layer, visible: false}]);
    assert.equal(openButton.hidden, true); assert.equal(root.hidden, true);
    widget.setLayers([{...layer, opacity: 0}]); assert.equal(openButton.hidden, true);
    widget.setLayers([layer]); assert.equal(root.hidden, false);
    assert.equal(openButton.hidden, true);
    controls.close.click();
    openButton.click(); assert.equal(root.hidden, false); assert.equal(openButton.hidden, true);
    assert.equal(root.ownerDocument.activeElement, controls.close);
    assert.equal(controls.play.getAttribute("aria-label"), "Play");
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

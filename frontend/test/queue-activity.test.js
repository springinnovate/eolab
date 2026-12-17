import assert from "node:assert/strict";
import {setImmediate} from "node:timers/promises";
import test from "node:test";
import {ProcessingApiClient} from "../src/processing/api.js";
import {showQueueActivity} from "../src/processing/queue-activity.js";

test("the map and Data tools show the same current counts without opening Runs", async t => {
    t.mock.timers.enable({apis: ["setTimeout"]});
    const page = new EventTarget();
    const labels = [{}, {}];
    const cells = Array.from({length: 6}, () => ({}));
    const fields = new Map();
    page.getElementById = id => {
        if (!fields.has(id)) fields.set(id, {classList: {toggle: t.mock.fn()}});
        return fields.get(id);
    };
    const slots = page.getElementById("processing-slots");
    slots.replaceChildren = (...children) => { slots.children = children; };
    page.createElement = () => ({});
    page.querySelectorAll = selector => selector === "[data-queue-activity]" ? labels : cells;
    const idle = {
        running: 0, cancelling: 0, queued: 0, capacity: 3, interactiveOnly: false,
        oldestQueuedSeconds: null, observedAt: "2026-12-16T14:36:10Z",
        processing: {running: 0, cancelling: 0, queued: 0},
        workers: {ageSeconds: 2, reporting: 3, cpuCores: 1.25, memoryBytes: 3221225472},
    };
    const busy = {
        ...idle, running: 2, queued: 5, interactiveOnly: true, oldestQueuedSeconds: 134.5,
        processing: {running: 1, cancelling: 0, queued: 3},
    };
    const replies = [busy, idle, {...idle, running: -1}];
    const calls = [];
    const api = new ProcessingApiClient(async (url, options) => {
        calls.push(url);
        assert.equal(options.cache, "no-store");
        return Response.json(replies.shift());
    });
    showQueueActivity(page, api);
    await setImmediate();
    assert.deepEqual(labels.map(label => label.textContent), ["2 running · 5 queued", "2 running · 5 queued"]);
    assert.equal(fields.get("processing-headline").textContent, "2 of 3 slots in use · 5 queued");
    assert.equal(fields.get("processing-wait").textContent, "2 min 14 s");
    assert.deepEqual(cells.map(cell => cell.textContent), ["1", "0", "3", "1", "0", "2"]);
    assert.deepEqual(slots.children.map(slot => slot.className), ["running", "running", "reserved"]);
    assert.match(fields.get("processing-slot-detail").textContent, /reserved for interactive/);
    assert.equal(fields.get("processing-notice").hidden, true);
    assert.equal(fields.get("processing-reporting").textContent, "3 of 3");
    assert.equal(fields.get("processing-memory").textContent, "3.0 GiB");
    assert.equal(fields.get("processing-cpu").textContent, "1.25 cores");
    assert.equal(fields.get("processing-checked").textContent, "14:36:10 UTC");
    t.mock.timers.tick(1999);
    assert.equal(calls.length, 1);
    t.mock.timers.tick(1);
    await setImmediate();
    assert.equal(labels[0].textContent, "Idle");
    assert.equal(fields.get("processing-headline").textContent, "Idle");
    assert.equal(fields.get("processing-wait").textContent, "None");
    page.hidden = true;
    page.dispatchEvent(new Event("visibilitychange"));
    t.mock.timers.tick(30000);
    assert.equal(calls.length, 2);
    page.hidden = false;
    page.dispatchEvent(new Event("visibilitychange"));
    await setImmediate();
    assert.equal(labels[0].textContent, "Queue unavailable");
    assert.equal(fields.get("processing-snapshot").hidden, true);
    assert.equal(fields.get("processing-notice").hidden, false);
    replies.push({...idle, running: 1, queued: 0});
    t.mock.timers.tick(2000);
    await setImmediate();
    assert.equal(labels[0].textContent, "1 running · 0 queued");
    assert.deepEqual(calls, Array(4).fill("/api/processing/queue-activity"));
    replies.push({
        ...busy, cancelling: 1, processing: {...busy.processing, cancelling: 1},
        workers: {...idle.workers, reporting: 2, memoryBytes: null, cpuCores: 0},
    });
    t.mock.timers.tick(2000);
    await setImmediate();
    assert.equal(labels[0].textContent, "1 running · 1 cancelling · 5 queued");
    assert.deepEqual(cells.map(cell => cell.textContent), ["0", "1", "3", "1", "0", "2"]);
    assert.match(fields.get("processing-slot-detail").textContent, /keep their slots/);
    assert.match(fields.get("processing-notice").textContent, /1 worker hasn’t reported/);
    assert.equal(fields.get("processing-memory").textContent, "Unavailable");
    assert.equal(fields.get("processing-cpu").textContent, "0 cores");
    replies.push({...busy, workers: {ageSeconds: 46, reporting: null, memoryBytes: null, cpuCores: null}});
    t.mock.timers.tick(2000);
    await setImmediate();
    assert.equal(fields.get("processing-usage").hidden, true);
    assert.equal(fields.get("processing-snapshot").hidden, false);
    assert.match(fields.get("processing-state-announcement").textContent, /Worker report overdue/);
    assert.equal(fields.get("processing-wait").textContent, "2 min 14 s");
    replies.push({...idle, workers: null}, idle);
    t.mock.timers.tick(2000);
    await setImmediate();
    assert.match(fields.get("processing-notice").textContent, /No worker report/);
    t.mock.timers.tick(2000);
    await setImmediate();
    assert.equal(fields.get("processing-usage").hidden, false);
    assert.equal(fields.get("processing-notice").hidden, true);
});

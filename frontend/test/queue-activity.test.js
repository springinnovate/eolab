import assert from "node:assert/strict";
import {setImmediate} from "node:timers/promises";
import test from "node:test";
import {ProcessingApiClient} from "../src/processing/api.js";
import {showQueueActivity} from "../src/processing/queue-activity.js";

test("the map and Data tools show the same current counts without opening Runs", async t => {
    t.mock.timers.enable({apis: ["setTimeout"]});
    const page = new EventTarget();
    const labels = [{}, {}];
    page.querySelectorAll = () => labels;
    const replies = [{running: 2, queued: 5}, {running: 0, queued: 0}, {running: -1, queued: 0}];
    const calls = [];
    const api = new ProcessingApiClient(async (url, options) => {
        calls.push(url);
        assert.equal(options.cache, "no-store");
        return Response.json(replies.shift());
    });
    showQueueActivity(page, api);
    await setImmediate();
    assert.deepEqual(labels.map(label => label.textContent), ["2 running · 5 queued", "2 running · 5 queued"]);
    t.mock.timers.tick(10000);
    await setImmediate();
    assert.equal(labels[0].textContent, "Idle");
    page.hidden = true;
    page.dispatchEvent(new Event("visibilitychange"));
    t.mock.timers.tick(30000);
    assert.equal(calls.length, 2);
    page.hidden = false;
    page.dispatchEvent(new Event("visibilitychange"));
    await setImmediate();
    assert.equal(labels[0].textContent, "Queue unavailable");
    replies.push({running: 1, queued: 0});
    t.mock.timers.tick(10000);
    await setImmediate();
    assert.equal(labels[0].textContent, "1 running · 0 queued");
    assert.deepEqual(calls, Array(4).fill("/api/processing/queue-activity"));
});

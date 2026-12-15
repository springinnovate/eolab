/** Exercise the standalone testbench against an in-process, loopback-only EOLab fixture. */
import assert from "node:assert/strict";
import {once} from "node:events";
import {mkdtempDisposableSync, readFileSync, readdirSync, writeFileSync} from "node:fs";
import http from "node:http";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {test} from "node:test";
import {setImmediate as nextTick} from "node:timers/promises";
import {SELECTED_RASTER_STATISTICS} from "../../frontend/test-support/raster/fixtures.js";
import {mapVisit} from "./map-view.mjs";
import {checkGroups} from "./activities.mjs";
import {Bench} from "./bench.mjs";
import {summarize} from "./report.mjs";
import {createPanel} from "./server.mjs";
import {privateTarget, resolveTarget} from "./session.mjs";
import {Traffic} from "./traffic.mjs";

const group = {id: 1, behavior: "search", query: "water", pace: 12, users: 1};
const health = {service: "eolab", status: "ok", version: "test"};
const raster = {collection: "eolab-mounted-geotiffs", id: "geotiff-0123456789abcdef01234567", bbox: [10, 20, 15, 25]};

/**
 * Listen only for this test and close even abandoned keep-alive connections.
 * @param {import("node:test").TestContext} t Test lifetime.
 * @param {http.Server} server Local fixture or panel.
 * @returns {Promise<number>} Ephemeral TCP port.
 */
async function listen(t, server) {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => {
        server.close();
        server.closeAllConnections();
    });
    return server.address().port;
}

/**
 * Record the actual HTTP stream and issue a distinct cookie for each visitor.
 * @param {import("node:test").TestContext} t Test lifetime.
 * @param {(request:http.IncomingMessage,response:http.ServerResponse,body:object|null)=>boolean} [override] Intercept selected reads.
 * @returns {Promise<{bench:Bench, requests:object[], sockets:Set<import("node:net").Socket>}>} Isolated run and observations.
 */
async function fixture(t, override = () => false) {
    const sockets = new Set();
    const requests = [];
    const server = http.createServer(async (request, response) => {
        sockets.add(request.socket);
        let body = "";
        for await (const chunk of request) body += chunk;
        const path = request.url;
        const form = request.headers["content-type"]?.startsWith("application/x-www-form-urlencoded");
        const payload = form ? Object.fromEntries(new URLSearchParams(body)) : body ? JSON.parse(body) : null;
        requests.push({path, cookie: request.headers.cookie, method: request.method, body: payload});
        response.setHeader("Content-Type", "application/json");
        if (override(request, response, payload)) return;
        if (path === "/healthz") return response.end(JSON.stringify(health));
        if (path === "/api/config") {
            response.setHeader("Set-Cookie", "__Host-eolab-annotations=id" + requests.length + "; Path=/; Secure; HttpOnly");
            return response.end(JSON.stringify({appVersion: "test"}));
        }
        if (path === "/stac/search") {
            response.setHeader("X-EOLab-Number-Matched-Estimated", "false");
            return response.end(JSON.stringify({features: [raster], numberMatched: 1}));
        }
        if (path === "/api/raster-analysis/pixels") return response.end('{"inBounds":true,"value":0}');
        if (path === "/api/raster-analysis/statistics") {
            return response.end('{"method":"exact","values":[{"unit":null,"value":3.2}]}');
        }
        response.writeHead(404).end();
    });
    const port = await listen(t, server);
    const folder = mkdtempDisposableSync(join(tmpdir(), "eolab-testbench-"));
    const bench = new Bench({address: "127.0.0.1", site: "127.0.0.1:" + port, port, secure: false}, folder.path);
    t.after(async () => {
        bench.stop();
        await bench.recording?.closed;
        folder.remove();
    });
    return {bench, requests, sockets};
}

/** Read a completed local file, independent of the panel's rolling windows.
 * @param {Bench} bench Isolated test controller.
 * @param {import("./recording.mjs").Recording} [recording] Specific run when another has started.
 * @returns {Promise<object[]>} Parsed events in recorded order.
 * @throws {Error} If publication or decoding failed. */
async function savedEvents(bench, recording = bench.recording) {
    await recording.closed;
    assert.equal(recording.state, "Saved");
    return readFileSync(join(bench.directory, recording.name), "utf8").trimEnd().split("\n").map(line => JSON.parse(line));
}

test("only loopback or private IPv4 destinations with a separate TLS hostname are accepted", async () => {
    assert.equal((await resolveTarget({})).address, "127.0.0.1");
    assert.deepEqual(await resolveTarget({site: "maps.example", "connect-to": "192.168.4.8"}),
        {site: "maps.example", address: "192.168.4.8", port: 443, secure: true});
    for (const address of ["203.0.113.22", "172.32.0.1", "169.254.1.1", "10.0.0.500", "0.0.0.0"]) {
        assert.throws(() => privateTarget("maps.example", address));
    }
    assert.throws(() => privateTarget("elsewhere.test/evil", "10.2.3.4"));
    await assert.rejects(resolveTarget({site: "maps.example"}));
});

test("counts HTTP bytes on reused connections, including headers and JSON bodies", async t => {
    const {bench, requests, sockets} = await fixture(t);
    bench.configure([group]);
    await bench.start();
    const [visitor] = bench.visitors.values();
    for (let i = 0; i < 3; i++) await bench.step(visitor);
    const {traffic} = bench.report();
    assert.deepEqual(requests.map(item => item.path), ["/healthz", "/api/config", "/stac/search", "/stac/search"]);
    assert.equal(requests[2].cookie, "__Host-eolab-annotations=id2");
    assert.ok(JSON.stringify(requests[2].body.filter).includes("water"));
    assert.equal(sockets.size, 2);
    assert.equal(traffic.sent, [...sockets].reduce((sum, socket) => sum + socket.bytesRead, 0));
    assert.equal(traffic.received, [...sockets].reduce((sum, socket) => sum + socket.bytesWritten, 0));
    assert.equal(traffic.failed, 0);
    assert.equal(traffic.finished, 4);
    assert.deepEqual(traffic.routes.map(row => [row.path, row.finished, row.failed]),
        [["/healthz", 1, 0], ["/api/config", 1, 0], ["/stac/search", 2, 0]]);
    assert.equal(traffic.active, 0);
    assert.equal(traffic.recent[0].sent, traffic.recent[1].sent);
    assert.ok(traffic.recent[0].sent > JSON.stringify(requests[2].body).length);
});

test("forty independent users can change pace and activity then shrink without losing other sessions", async t => {
    const {bench, requests} = await fixture(t);
    bench.configure([{...group, users: 40}]);
    await bench.start();
    const users = [...bench.visitors.values()];
    assert.equal(users.length, 40);
    await Promise.all(users.map(user => bench.step(user)));
    await Promise.all(users.map(user => bench.step(user)));
    const cookies = new Set(requests.slice(41).map(item => item.cookie));
    assert.equal(cookies.size, 40);
    assert.ok(!cookies.has(undefined));
    const next = {...group, behavior: "pixel", users: 2, pace: 30};
    bench.control({action: "apply", revision: bench.revision, groups: [next]});
    assert.equal(bench.visitors.size, 2);
    assert.ok(users[2].lifetime.signal.aborted);
    assert.equal(bench.visitors.get("1.1"), users[0]);
    assert.equal(users[0].group.pace, 30);
    await bench.step(users[0]);
    await bench.step(users[0]);
    assert.deepEqual(requests.at(-2).body.collections, [raster.collection]);
    const pixel = requests.at(-1);
    assert.equal(pixel.path, "/api/raster-analysis/pixels");
    assert.ok(cookies.has(pixel.cookie));
    assert.equal(pixel.body.itemId, raster.id);
    assert.ok(pixel.body.longitude >= 10 && pixel.body.longitude <= 15);
    assert.ok(pixel.body.latitude >= 20 && pixel.body.latitude <= 25);
    assert.equal(bench.report().traffic.recent[0].detail, "Pixel sampled");
    bench.configure([next, {...group, id: 2, behavior: "box"}]);
    const boxUser = bench.visitors.get("2.1");
    for (let i = 0; i < 3; i++) await bench.step(boxUser);
    assert.equal(requests.at(-1).path, "/api/raster-analysis/statistics");
    assert.equal(requests.at(-1).body.samplingBox.sideLengthKm, 10);
    assert.deepEqual(requests.at(-1).body.previewStatistics, ["mean"]);
    assert.equal(bench.report().traffic.failed, 0);
    assert.equal(JSON.stringify(bench.report()).includes("__Host-"), false);
});

test("validate the entire mix and reject stale edits before disturbing users", async t => {
    const {bench} = await fixture(t);
    await bench.start();
    for (const invalid of [{behavior: "write"}, {pace: 0}, {users: 1.5}, {users: -1}, {pace: 61},
        {query: "date:bogus"}, {id: 1}, {users: 80}]) {
        assert.throws(() => checkGroups([group, {...group, id: 2, ...invalid}]));
    }
    for (const counts of [{rasterCount: 0, vectorCount: 0}, {rasterCount: -1}, {vectorCount: 1.5},
        {rasterCount: 51}, {vectorCount: "2"}, {rasterCount: null}, {vectorCount: undefined}]) {
        assert.throws(() => bench.control({action: "apply", revision: 0,
            groups: [group, {...explore, id: 2, ...counts}]}), /raster|vector/i);
    }
    assert.equal(bench.revision, 0);
    assert.throws(() => bench.control({action: "apply", revision: -1, groups: [group]}));
    assert.equal(bench.visitors.size, 1);
});

test("no redirect or invalid health result can start an EOLab run", async t => {
    for (const status of [200, 302]) {
        const {bench, requests} = await fixture(t, (request, response) => {
            response.writeHead(status, {Location: "/other"}).end('{"status":"ok"}');
            return true;
        });
        await bench.start();
        assert.equal(requests.length, 1);
        assert.equal(bench.phase, "Stopped");
        assert.equal(bench.report().traffic.failed, 1);
        assert.equal(bench.visitors.size, 0);
        const events = await savedEvents(bench);
        assert.equal(events.at(-2).reason, "check_failed");
        assert.equal(events.at(-1).failed, 1);
    }
});

test("pause on a rate limit and stay paused until resumed", async t => {
    const {bench} = await fixture(t, (request, response) => {
        if (request.url !== "/api/config") return false;
        response.writeHead(429).end();
        return true;
    });
    await bench.start();
    const [visitor] = bench.visitors.values();
    await bench.step(visitor);
    assert.equal(bench.phase, "Paused");
    assert.equal(bench.report().traffic.failed, 1);
    visitor.due = 0;
    bench.tick();
    assert.equal(bench.report().traffic.started, 2);
    bench.control({action: "resume"});
    assert.equal(bench.phase, "Running");
    bench.lastContact -= 91000;
    bench.tick();
    assert.equal(bench.phase, "Stopped");
    assert.equal(bench.visitors.size, 0);
    const events = await savedEvents(bench);
    assert.deepEqual(events.filter(row => row.type === "phase").map(row => row.reason),
        [undefined, "rate_limit", "resume"]);
    assert.equal(events.find(row => row.status === 429).failure, "http");
    assert.equal(events.at(-2).reason, "disconnected");
});

test("a slow response cannot overlap a user's next request or survive Stop", async t => {
    const {bench} = await fixture(t, (request, response) => {
        if (request.url !== "/api/config") return false;
        response.write('{"appVersion":');
        return true;
    });
    await bench.start();
    const [visitor] = bench.visitors.values();
    visitor.due = 0;
    bench.tick();
    visitor.due = 0;
    bench.tick();
    assert.equal(bench.report().traffic.active, 1);
    assert.equal(bench.report().traffic.started, 2);
    bench.control({action: "stop"});
    await nextTick();
    assert.equal(bench.report().traffic.cancelled, 1);
    assert.equal(bench.report().traffic.failed, 0);
    assert.equal(bench.report().traffic.active, 0);
    const previous = bench.recording;
    await bench.start();
    assert.equal(bench.report().traffic.started, 1);
    bench.stop();
    const before = await savedEvents(bench, previous);
    const after = await savedEvents(bench);
    assert.equal(before.at(-2).outcome, "cancelled");
    assert.equal(before.at(-1).cancelled, 1);
    assert.equal(after.at(-1).started, 1);
    assert.equal(readdirSync(bench.directory).length, 2);
});

test("rates include partial transfers once and percentiles exclude cancellations", () => {
    const traffic = new Traffic(0);
    const slow = traffic.begin("1.1", 0);
    slow.sent = 80;
    slow.received = 1000;
    traffic.sample(2000);
    slow.received += 300;
    traffic.finish(slow, 2500, "cancelled", "Removed");
    for (let i = 1; i <= 20; i++) {
        traffic.finish(traffic.begin("2.1", 2700), 2700 + i, i === 1 ? "failed" : "ok", "Search");
    }
    traffic.sample(3000);
    const report = traffic.report();
    assert.deepEqual(report.history, [
        {started: .5, finished: 0, sent: 40, received: 500},
        {started: 20, finished: 20, sent: 0, received: 300},
    ]);
    assert.equal(report.median, 10);
    assert.equal(report.p95, 19);
    assert.equal(report.cancelled, 1);
    assert.equal(report.failed, 1);
});

test("the panel stays idle and refuses cross-origin commands, arbitrary files and bad settings", async t => {
    const {bench, requests} = await fixture(t);
    const port = await listen(t, createPanel(bench));
    const origin = "http://127.0.0.1:" + port;
    const post = {method: "POST", headers: {"Content-Type": "application/json", Origin: origin},
        body: JSON.stringify({action: "start", groups: [group], revision: 0})};
    assert.match(await (await fetch(origin)).text(), /EOLab testbench/);
    assert.equal((await fetch(origin + "/server.mjs")).status, 404);
    assert.equal((await fetch(origin + "/control", {...post, headers: {...post.headers, Origin: "https://other.example"}})).status, 403);
    assert.equal((await fetch(origin + "/control", {...post, body: "{}"})).status, 400);
    assert.equal(requests.length, 0);
    const response = await fetch(origin + "/control", post);
    assert.equal((await response.json()).phase, "Checking");
    const stop = await fetch(origin + "/control", {...post, body: '{"action":"stop"}'});
    assert.equal((await stop.json()).phase, "Stopped");
});

test("reject an empty start without committing a draft or changing the revision", async t => {
    const {bench, requests} = await fixture(t);
    assert.throws(() => bench.control({action: "start", revision: 0, groups: [{...group, users: 0}]}));
    assert.equal(bench.revision, 0);
    assert.equal(bench.groups[0].users, 1);
    assert.equal(requests.length, 0);
});

test("changing pace preserves the spread of users already waiting", async t => {
    const {bench, requests} = await fixture(t);
    bench.configure([{...group, users: 2}]);
    await bench.start();
    const [first, second] = bench.visitors.values();
    const now = performance.now();
    first.due = now + 1000;
    second.due = now + 3000;
    bench.configure([{...group, users: 2, pace: 24}]);
    assert.equal(Math.round(second.due - first.due), 1000);
    bench.tick();
    assert.equal(requests.length, 1);
});

test("a successful search with no rasters gives an actionable failure and no pixel calls", async t => {
    const {bench, requests} = await fixture(t, (request, response) => {
        if (request.url !== "/stac/search") return false;
        response.setHeader("X-EOLab-Number-Matched-Estimated", "false");
        response.end('{"features":[],"numberMatched":0}');
        return true;
    });
    bench.configure([{...group, behavior: "pixel"}]);
    await bench.start();
    const [visitor] = bench.visitors.values();
    for (let i = 0; i < 6; i++) await bench.step(visitor);
    const {phase, traffic} = bench.report();
    assert.equal(phase, "Paused");
    assert.equal(traffic.failed, 5);
    assert.equal(traffic.routes.find(row => row.path === "/stac/search").failed, 5);
    assert.equal(traffic.recent[0].status, 200);
    assert.match(traffic.recent[0].detail, /Change the Catalog search/);
    assert.ok(requests.slice(2).every(item => item.path === "/stac/search"));
});

test("the file retains all reads, load changes and rates beyond the live windows", async t => {
    const {bench} = await fixture(t);
    assert.deepEqual(readdirSync(bench.directory), []);
    bench.configure([group]);
    await bench.start();
    const [user] = bench.visitors.values();
    for (let i = 0; i < 225; i++) await bench.step(user);
    bench.control({action: "pause"});
    bench.configure([{...group, users: 10, pace: 30}]);
    bench.traffic.previous.now -= 1000;
    bench.tick();
    bench.control({action: "resume"});
    bench.configure([{...group, users: 5, query: "rainfall"}]);
    await bench.step(user);
    const {traffic, recording} = bench.report();
    assert.equal(traffic.recent.length, 50);
    assert.equal(recording.state, "Recording");
    assert.match(recording.file, /^artifacts\/testbench\/[^/]+\.jsonl\.partial$/);
    bench.stop();
    const events = await savedEvents(bench);
    assert.equal(events[0].type, "start");
    assert.ok(events.every(row => Number.isFinite(Date.parse(row.time)) && row.elapsedMs >= 0));
    assert.equal(events.find(row => row.phase === "Running").version, "test");
    assert.deepEqual(events.filter(row => row.type === "phase").map(row => row.phase), ["Running", "Paused", "Running"]);
    const mixes = events.filter(row => row.type === "configuration");
    assert.deepEqual(mixes.map(row => row.users), [1, 10, 5]);
    assert.equal(mixes[1].groups[0].pace, 30);
    assert.equal(mixes[0].groups[0].search, mixes[1].groups[0].search);
    assert.notEqual(mixes[0].groups[0].search, mixes[2].groups[0].search);
    assert.doesNotMatch(JSON.stringify(events), /water|rainfall|__Host-|127\.0\.0\.1/);
    const sample = events.find(row => row.type === "sample");
    assert.equal(sample.users, 10);
    assert.equal(sample.phase, "Paused");
    assert.deepEqual(sample.rates, traffic.history[0]);
    const reads = events.filter(row => row.type === "request");
    assert.equal(reads.length, 227);
    assert.equal(reads[0].path, "/healthz");
    assert.equal(reads.at(-1).revision, mixes.at(-1).revision);
    assert.equal(events.at(-1).type, "end");
    for (const field of ["started", "finished", "failed", "cancelled", "sent", "received"]) {
        assert.equal(events.at(-1)[field], traffic[field]);
    }
    const summary = await summarize(join(bench.directory, bench.recording.name));
    assert.deepEqual(summary.loads.map(load => [load.users, load.requestsPerUserPerMinute]),
        [[1, 12], [10, 30], [5, 12]]);
    assert.equal(summary.rows.find(row => row.path === "/healthz").users, 0);
    assert.equal(summary.rows.find(row => row.path === "/stac/search" && row.users === 1).finished, 224);
    assert.equal(summary.rows.find(row => row.users === 5).finished, 1);
});

test("finish an old request under its original mix and keep payloads and exception text private", async t => {
    const pending = Promise.withResolvers();
    const {bench} = await fixture(t, (request, response) => {
        if (request.url !== "/api/config") return false;
        pending.resolve(response);
        return true;
    });
    bench.configure([group]);
    await bench.start();
    const first = bench.revision;
    const reading = bench.step(bench.visitors.get("1.1"));
    const response = await pending.promise;
    bench.configure([{...group, users: 40, behavior: "box"}]);
    response.end("private-server-data");
    await reading;
    bench.stop();
    const events = await savedEvents(bench);
    const read = events.find(row => row.path === "/api/config");
    assert.equal(read.revision, first);
    assert.equal(read.outcome, "failed");
    assert.equal(read.failure, "response");
    assert.doesNotMatch(JSON.stringify(events), /private-server-data|SyntaxError/);
    const summary = await summarize(join(bench.directory, bench.recording.name));
    assert.equal(summary.rows.find(row => row.path === "/api/config").users, 1);
});

test("a restart while checking keeps the cancelled probe in its own file", async t => {
    const {bench} = await fixture(t);
    const checking = bench.start();
    const first = bench.recording;
    bench.stop();
    await Promise.all([checking, bench.start()]);
    assert.equal(bench.phase, "Running");
    const cancelled = await savedEvents(bench, first);
    assert.equal(cancelled.at(-1).cancelled, 1);
    assert.equal(cancelled.at(-1).finished, 0);
    bench.stop();
    const saved = await savedEvents(bench);
    assert.equal(saved.at(-1).cancelled, 0);
    assert.equal(saved.at(-1).finished, 1);
});

test("server shutdown drains cancelled reads and records their partial transfers", async t => {
    const pending = Promise.withResolvers();
    const {bench} = await fixture(t, (request, response) => {
        if (request.url !== "/api/config") return false;
        response.write('{"appVersion":');
        pending.resolve();
        return true;
    });
    const panel = createPanel(bench);
    await listen(t, panel);
    await bench.start();
    const reading = bench.step(bench.visitors.get("1.1"));
    await pending.promise;
    panel.close();
    await reading;
    const events = await savedEvents(bench);
    assert.equal(events.find(row => row.type === "stop").reason, "shutdown");
    const cancelled = events.find(row => row.outcome === "cancelled");
    assert.ok(cancelled.sent > 0);
    assert.equal(events.at(-1).received, bench.report().traffic.received);
    assert.equal(events.at(-1).cancelled, 1);
});

test("file errors prevent unrecorded traffic and never mark a partial file as saved", async t => {
    const {bench, requests} = await fixture(t);
    const blocked = join(bench.directory, "not-a-folder");
    writeFileSync(blocked, "");
    const invalid = new Bench(bench.target, blocked);
    await invalid.start();
    assert.equal(requests.length, 0);
    assert.equal(invalid.phase, "Stopped");
    assert.match(invalid.message, /write access/);
    await bench.start();
    bench.recording.stream.destroy(new Error("simulated disk error"));
    await bench.recording.closed;
    bench.tick();
    assert.equal(bench.phase, "Stopped");
    assert.equal(bench.report().recording.state, "Failed");
    assert.ok(!readdirSync(bench.directory).some(name => name.endsWith(".jsonl")));
    await assert.rejects(summarize(bench.report().recording.file), /not finished/);
});

test("stop before a stalled disk can accumulate an entire session in memory", async t => {
    const {bench} = await fixture(t);
    await bench.start();
    // Hold writes in the stream's queue while the operator repeatedly changes groups.
    bench.control({action: "pause"});
    bench.recording.stream.cork();
    const groups = Array.from({length: 80}, (_, i) => ({...group, id: i + 1, query: ""}));
    for (let i = 0; i < 250 && bench.phase === "Paused"; i++) {
        bench.configure(groups);
        bench.tick();
    }
    assert.equal(bench.phase, "Stopped");
    await bench.recording.closed;
    assert.equal(bench.report().recording.state, "Failed");
    assert.ok(readdirSync(bench.directory).every(name => name.endsWith(".partial")));
    assert.equal(bench.report().traffic.active, 0);
});

test("the offline report keeps early slow reads and excludes cancellations from percentiles", async t => {
    const {bench} = await fixture(t);
    const file = join(bench.directory, "timings.jsonl");
    const events = [{type: "start"}, {type: "configuration", revision: 1, users: 10, elapsedMs: 0,
        groups: [{id: 1, behavior: "search", pace: 12, users: 10, search: null}]}];
    const search = {type: "request", revision: 1, path: "/stac/search", sent: 15, received: 120};
    for (let i = 0; i < 220; i++) events.push({...search, outcome: "ok", ms: i < 20 ? 800 : 0});
    events.push({...search, outcome: "failed", ms: 950}, {...search, outcome: "cancelled", ms: 4000});
    events.push({type: "stop", reason: "operator"});
    events.push({type: "end", elapsedMs: 60000, started: 222, finished: 221, failed: 1, cancelled: 1,
        sent: 222 * 15, received: 222 * 120});
    writeFileSync(file, events.map(row => JSON.stringify(row)).join("\n"));
    const {rows} = await summarize(file);
    assert.deepEqual(rows, [{revision: 1, users: 10, path: "/stac/search", finished: 221, failed: 1, cancelled: 1,
        medianMs: 0, p95Ms: 800, maxMs: 950}]);
    events.splice(2, 1);
    writeFileSync(file, events.map(row => JSON.stringify(row)).join("\n"));
    await assert.rejects(summarize(file), /incomplete/);
});

const explore = {...group, behavior: "explore", pace: 30, rasterCount: 2, vectorCount: 2};
const vector = {collection: "eolab-mounted-vectors", id: "vector-sample", bbox: [9, 19, 16, 26],
    properties: {"eolab:vector_rendering": {policy: "vector-v1", eligible: true}}};
const planId = "b".repeat(64);
const tilePath = "/api/map-rendering/plans/" + planId + "/wms";
const featurePath = "/geoserver/eolab/wms";

/**
 * Supply Catalog, publication, composite tile, feature and histogram responses for a visit.
 * @param {object[]} items Available Catalog matches.
 * @param {string} [geometry] Vector publication family.
 * @returns {(request:http.IncomingMessage,response:http.ServerResponse,body:object|null)=>boolean}
 * Fixture handler with ordinary startup and pixel reads delegated to the shared fixture.
 */
function serveMap(items, geometry = "polygon") {
    return (request, response, body) => {
        const path = request.url;
        const item = items.find(candidate => candidate.id === body?.itemId);
        if (path === "/stac/search") {
            const features = items.filter(candidate => !body.collections || body.collections.includes(candidate.collection));
            response.setHeader("X-EOLab-Number-Matched-Estimated", "false");
            response.end(JSON.stringify({features, numberMatched: features.length}));
        } else if (path === "/api/rendering/layers") {
            response.end(JSON.stringify({layerName: "eolab:" + item.id, bbox: item.bbox}));
        } else if (path === "/api/vector-rendering/assessments") {
            response.end(JSON.stringify({...item, properties: vector.properties}));
        } else if (path === "/api/vector-rendering/layers") {
            response.end(JSON.stringify({layerName: "eolab:" + item.id, bbox: item.bbox, geometryKind: geometry,
                styleName: "vector-" + geometry, style: {geometryKind: geometry}}));
        } else if (path === "/api/map-rendering/plans") {
            response.end(JSON.stringify({planId, wmsUrl: tilePath}));
        } else if (path.startsWith(tilePath + "?")) {
            response.setHeader("Content-Type", "image/png");
            response.end(Buffer.from("89504e470d0a1a0a", "hex"));
        } else if (path === featurePath) {
            response.end(JSON.stringify({type: "FeatureCollection", features: geometry === "line" ? [] :
                [{type: "Feature", geometry: null, properties: {name: "private attribute"}}]}));
        } else if (path === "/api/raster-analysis/statistics") {
            response.end(JSON.stringify({...SELECTED_RASTER_STATISTICS, selectedBounds: body.selectedBounds}));
        } else return false;
        return true;
    };
}

test("explore two random pairs, pan and zoom, then click both layers and open a visible histogram", async t => {
    t.mock.method(Math, "random", () => .99);
    const items = [raster, {...raster, id: "raster-2"}, {...raster, id: "raster-3"},
        vector, {...vector, id: "vector-2"}, {...vector, id: "vector-3"}];
    const {bench, requests, sockets} = await fixture(t, serveMap(items));
    bench.configure([explore]);
    await bench.start();
    const user = bench.visitors.get("1.1");
    // Config, two searches, two complete visits, then a fresh search.
    for (let i = 0; i < 36; i++) {
        const before = requests.length;
        await bench.step(user);
        assert.equal(requests.length, before + 1);
        assert.equal(bench.traffic.all.failed, 0, bench.traffic.recent[0].detail);
    }
    /** Read one route's submitted documents in order.
     * @param {string} path HTTP request path.
     * @returns {object[]} Request bodies for this route. */
    const matching = path => requests.filter(request => request.path === path).map(request => request.body);
    const searches = matching("/stac/search");
    assert.deepEqual(searches.map(body => body.collections), [[raster.collection], [vector.collection], [raster.collection]]);
    assert.ok(searches.every(body => body.limit === 50 && JSON.stringify(body.filter).includes("water")));
    assert.ok(requests.slice(2).every(request => request.cookie === "__Host-eolab-annotations=id2"));
    const plans = matching("/api/map-rendering/plans");
    assert.deepEqual(plans.map(plan => plan.layers.map(layer => layer.layerName)),
        [["eolab:vector-3", "eolab:raster-3"], ["eolab:vector-2", "eolab:raster-2"]]);
    assert.equal(plans[0].layers[0].styleDefinition.geometryKind, "polygon");
    assert.match(plans[0].layers[1].styleEnvironment, /cmin:/);
    const tiles = requests.filter(request => request.path.startsWith(tilePath + "?"));
    assert.equal(tiles.length, 20);
    const boxes = tiles.map(request => {
        const params = new URL(request.path, "http://127.0.0.1").searchParams;
        assert.equal(request.method, "GET");
        assert.deepEqual(["request", "version", "layers", "srs", "width", "height", "format"].map(key => params.get(key)),
            ["GetMap", "1.1.1", "composite", "EPSG:3857", "256", "256", "image/png"]);
        return params.get("bbox").split(",").map(Number);
    });
    assert.equal(new Set(boxes.slice(0, 6).map(box => box.join(","))).size, 6);
    const openingWidth = boxes[0][2] - boxes[0][0];
    const zoomedWidth = boxes[6][2] - boxes[6][0];
    assert.ok(Math.abs(zoomedWidth * 2 - openingWidth) < 1e-6);
    const [pixel] = matching("/api/raster-analysis/pixels");
    assert.equal(pixel.itemId, "raster-3");
    const [feature] = matching(featurePath);
    assert.equal(requests.find(request => request.path === featurePath).method, "POST");
    assert.equal(feature.request, "GetFeatureInfo");
    assert.equal(feature.query_layers, "eolab:vector-3");
    assert.equal(feature.vector_feature_bounds, "true");
    const [left, bottom, right, top] = feature.bbox.split(",").map(Number);
    assert.deepEqual([left, bottom, right, top], [boxes[6][0], boxes[9][1], boxes[9][2], boxes[6][3]]);
    const projectedX = 6378137 * pixel.longitude * Math.PI / 180;
    const projectedY = 6378137 * Math.log(Math.tan(Math.PI / 4 + pixel.latitude * Math.PI / 360));
    assert.ok(Math.abs((projectedX - left) / (right - left) * 512 - Number(feature.x)) <= .5);
    assert.ok(Math.abs((top - projectedY) / (top - bottom) * 512 - Number(feature.y)) <= .5);
    const [histogram] = matching("/api/raster-analysis/statistics");
    assert.equal(histogram.itemId, pixel.itemId);
    assert.equal(histogram.measure, undefined);
    const area = histogram.selectedBounds;
    assert.ok(Math.abs(area.west - left / 6378137 * 180 / Math.PI) < 1e-8);
    assert.ok(Math.abs(area.north - Math.atan(Math.sinh(top / 6378137)) * 180 / Math.PI) < 1e-8);
    assert.ok(area.south < pixel.latitude && area.east > pixel.longitude);
    assert.equal(bench.traffic.sent, [...sockets].reduce((sum, socket) => sum + socket.bytesRead, 0));
    assert.equal(bench.traffic.received, [...sockets].reduce((sum, socket) => sum + socket.bytesWritten, 0));
    bench.stop();
    const events = await savedEvents(bench);
    assert.doesNotMatch(JSON.stringify(events), /raster-3|vector-3|private attribute|water|__Host-|bbbbbbbb|bbox=/);
    const {rows} = await summarize(join(bench.directory, bench.recording.name));
    assert.equal(rows.find(row => row.action === "Pan").path, "/api/map-rendering/plans/{plan}/wms");
    assert.equal(rows.find(row => row.action === "Pan").finished, 4);
    assert.equal(rows.find(row => row.action === "Zoom").finished, 8);
    assert.equal(rows.find(row => row.action === "Histogram").finished, 2);
});

test("a vector-only visit checks an unknown layer, ignores excluded layers and counts a line miss once", async t => {
    const items = [{...vector, properties: {}}, {...vector, id: "excluded",
        properties: {"eolab:vector_rendering": {policy: "vector-v1", eligible: false}}}];
    const {bench, requests} = await fixture(t, serveMap(items, "line"));
    bench.configure([explore]);
    await bench.start();
    const user = bench.visitors.get("1.1");
    for (let i = 0; i < 17; i++) await bench.step(user);
    assert.equal(bench.traffic.all.failed, 0);
    assert.equal(bench.traffic.recent[0].detail, "No feature here");
    assert.equal(requests.filter(row => row.path === featurePath).length, 1);
    assert.equal(requests.at(-1).body.buffer, "8");
    assert.equal(requests.at(-1).body.query_layers, "eolab:vector-sample");
    assert.equal(requests.filter(row => row.path === "/api/vector-rendering/assessments").length, 1);
    assert.ok(!requests.some(row => row.body?.itemId === "excluded"));
    await bench.step(user);
    assert.deepEqual(requests.at(-1).body.collections, [raster.collection]);
});

test("non-overlapping layers get separate views and keep all tiles inside one world", async t => {
    const {bench, requests} = await fixture(t, serveMap([raster, {...vector, bbox: [-179, -45, -178, -44]}]));
    bench.configure([explore]);
    await bench.start();
    for (let i = 0; i < 29; i++) await bench.step(bench.visitors.get("1.1"));
    assert.equal(bench.traffic.all.failed, 0);
    assert.equal(requests.filter(row => row.path.startsWith(tilePath + "?")).length, 20);
    assert.equal(requests.at(-1).path, featurePath);
    assert.ok(Number(requests.at(-1).body.bbox.split(",")[2]) < 0);
    assert.ok(requests.find(row => row.path === "/api/raster-analysis/pixels").body.longitude > 0);
    const edge = Math.PI * 6378137;
    for (const extent of [[-180, -85, -179.99, -84.99], [179.99, 84.99, 180, 85], [0, 0, 0, 0]]) {
        const {tiles} = mapVisit(extent);
        assert.ok(tiles.every(tile => tile.bbox.every(value => Math.abs(value) <= edge)));
        assert.equal(new Set(tiles.map(tile => tile.bbox.join(","))).size, 10);
    }
});

test("a failed plan cannot redirect tiles or gate the original pixel and histogram", async t => {
    const serve = serveMap([raster]);
    const {bench, requests} = await fixture(t, (request, response, body) => {
        if (request.url !== "/api/map-rendering/plans") return serve(request, response, body);
        response.end(JSON.stringify({planId, wmsUrl: "/other?leak=yes"}));
        return true;
    });
    bench.configure([explore]);
    await bench.start();
    for (let i = 0; i < 7; i++) await bench.step(bench.visitors.get("1.1"));
    assert.equal(bench.traffic.all.failed, 1);
    assert.equal(bench.traffic.recent[2].action, "Prepare map");
    assert.deepEqual(requests.slice(-2).map(r => r.path),
        ["/api/raster-analysis/pixels", "/api/raster-analysis/statistics"]);
    assert.equal(requests.length, 8);
});

test("pause on tile limits, report XML exceptions and discard old views when the group changes", async t => {
    let tiles = 0;
    const serve = serveMap([raster]);
    const {bench, requests} = await fixture(t, (request, response, body) => {
        if (!request.url.startsWith(tilePath + "?")) return serve(request, response, body);
        if (++tiles === 1) response.writeHead(429).end();
        else response.writeHead(200, {"Content-Type": "text/xml"}).end("<ServiceException/>");
        return true;
    });
    bench.configure([explore]);
    await bench.start();
    const user = bench.visitors.get("1.1");
    for (let i = 0; i < 6; i++) await bench.step(user);
    assert.equal(bench.phase, "Paused");
    assert.equal(tiles, 1);
    bench.control({action: "resume"});
    await bench.step(user);
    assert.equal(bench.traffic.all.failed, 2);
    assert.match(bench.traffic.recent[0].detail, /PNG tile/);
    bench.configure([{...explore, query: "new map"}]);
    await bench.step(user);
    const filter = JSON.stringify(requests.at(-1).body.filter);
    assert.ok(filter.includes("%new%") && filter.includes("%map%") && !filter.includes("water"));
    bench.configure([group]);
    await bench.step(user);
    assert.equal(requests.at(-1).path, "/stac/search");
    assert.equal(requests.at(-1).body.collections, undefined);
    assert.equal(tiles, 2);
});

test("removing an explorer cancels an unfinished tile and leaves no orphan map requests", async t => {
    const pending = Promise.withResolvers();
    const serve = serveMap([raster]);
    const {bench, requests} = await fixture(t, (request, response, body) => {
        if (!request.url.startsWith(tilePath + "?")) return serve(request, response, body);
        response.writeHead(200, {"Content-Type": "image/png"}).write("partial");
        pending.resolve();
        return true;
    });
    bench.configure([explore]);
    await bench.start();
    const user = bench.visitors.get("1.1");
    for (let i = 0; i < 5; i++) await bench.step(user);
    const tile = bench.step(user);
    await pending.promise;
    user.due = 0;
    bench.tick();
    assert.equal(bench.traffic.active.size, 1);
    bench.configure([{...explore, users: 0}]);
    await tile;
    bench.tick();
    bench.stop();
    const events = await savedEvents(bench);
    assert.equal(events.find(row => row.action === "Open").outcome, "cancelled");
    assert.equal(requests.length, 7);
    assert.equal(events.at(-1).cancelled, 1);
    assert.equal(events.at(-1).failed, 0);
});

test("empty searches start no map work and a failed raster display still allows original-source reads", async t => {
    const items = [];
    const serve = serveMap(items);
    const {bench, requests} = await fixture(t, (request, response, body) => {
        if (request.url === "/api/rendering/layers") {
            response.writeHead(503).end();
            return true;
        }
        if (request.url === "/api/raster-analysis/statistics") {
            response.end(JSON.stringify({...SELECTED_RASTER_STATISTICS,
                selectedBounds: body.selectedBounds, histogram: null}));
            return true;
        }
        return serve(request, response, body);
    });
    bench.configure([explore]);
    await bench.start();
    const user = bench.visitors.get("1.1");
    for (let i = 0; i < 3; i++) await bench.step(user);
    assert.match(bench.traffic.recent[0].detail, /Change the Catalog search/);
    assert.deepEqual(requests.map(read => read.path), ["/healthz", "/api/config", "/stac/search", "/stac/search"]);
    items.push(raster);
    for (let i = 0; i < 5; i++) await bench.step(user);
    assert.deepEqual(bench.traffic.recent.slice(0, 3).map(read => [read.action, read.outcome]),
        [["Histogram", "failed"], ["Inspect pixel", "ok"], ["Add raster", "failed"]]);
    assert.equal(bench.traffic.recent[0].status, 200);
    assert.ok(!requests.some(read => read.path.startsWith("/api/map-rendering/plans")));
});

test("each explorer visits the requested number of different layers before searching again", async t => {
    const items = [raster, {...raster, id: "second"}, {...raster, id: "third"}, raster,
        vector, {...vector, id: "second-vector"}];
    const {bench, requests} = await fixture(t, serveMap(items));
    bench.configure([{...explore, rasterCount: 3, vectorCount: 1}]);
    await bench.start();
    const user = bench.visitors.get("1.1");
    // One paired view followed by the two remaining raster visits.
    for (let i = 0; i < 48; i++) await bench.step(user);
    const rasters = requests.filter(read => read.path === "/api/rendering/layers");
    const vectors = requests.filter(read => read.path === "/api/vector-rendering/layers");
    assert.equal(rasters.length, 3);
    assert.equal(new Set(rasters.map(read => read.body.itemId)).size, 3);
    assert.equal(vectors.length, 1);
    assert.deepEqual(requests.filter(read => read.path === "/api/map-rendering/plans")
        .map(read => read.body.layers.length), [2, 1, 1]);
    assert.equal(bench.traffic.all.failed, 0);
    assert.deepEqual(requests.at(-1).body.collections, [raster.collection]);
});

test("live count changes restart only the edited group and skip disabled collections", async t => {
    const {bench, requests} = await fixture(t, serveMap([raster, vector]));
    const vectorOnly = {...explore, rasterCount: 0, vectorCount: 50};
    const other = {...explore, id: 2};
    bench.configure([vectorOnly, other]);
    await bench.start();
    const [first, second] = bench.visitors.values();
    for (const user of [first, second]) await bench.step(user);
    await bench.step(first);
    assert.deepEqual(requests.at(-1).body.collections, [vector.collection]);
    assert.match(bench.traffic.recent[0].detail, /1 of 50/);
    await bench.step(first);
    assert.equal(requests.at(-1).path, "/api/vector-rendering/layers");
    await bench.step(second);
    bench.control({action: "apply", revision: bench.revision, groups: [
        {...explore, rasterCount: 4, vectorCount: 0}, {...other, pace: 10}]});
    assert.equal(bench.visitors.get("1.1"), first);
    await bench.step(second);
    assert.deepEqual(requests.at(-1).body.collections, [vector.collection]);
    await bench.step(first);
    assert.deepEqual(requests.at(-1).body.collections, [raster.collection]);
    assert.equal(requests.at(-1).cookie, "__Host-eolab-annotations=id2");
    assert.match(bench.traffic.recent[0].detail, /1 of 4/);
    await bench.step(first);
    assert.equal(requests.at(-1).path, "/api/rendering/layers");
    bench.stop();
    const events = await savedEvents(bench);
    const mixes = events.filter(event => event.type === "configuration");
    assert.deepEqual(mixes.map(mix => [mix.groups[0].rasterCount, mix.groups[0].vectorCount]), [[0, 50], [4, 0]]);
    const {loads} = await summarize(join(bench.directory, bench.recording.name));
    assert.deepEqual(loads.map(load => [load.rasterCount, load.vectorCount]), [[0, 50], [2, 2], [4, 0], [2, 2]]);
});

test("editing layer counts during startup keeps the handshake and uses the new first search", async t => {
    const handshake = Promise.withResolvers();
    const serve = serveMap([raster, vector]);
    const {bench, requests} = await fixture(t, (request, response, body) => {
        if (request.url !== "/api/config" || requests.length > 2) return serve(request, response, body);
        handshake.resolve(response);
        return true;
    });
    bench.configure([explore]);
    await bench.start();
    const user = bench.visitors.get("1.1");
    const startup = bench.step(user);
    const response = await handshake.promise;
    bench.configure([{...explore, rasterCount: 0}]);
    response.end('{"appVersion":"test"}');
    await startup;
    await bench.step(user);
    assert.deepEqual(requests.map(read => read.path), ["/healthz", "/api/config", "/stac/search"]);
    assert.deepEqual(requests.at(-1).body.collections, [vector.collection]);
    assert.equal(bench.traffic.recent[0].revision, 2);
    assert.equal(bench.traffic.recent[1].revision, 1);
});

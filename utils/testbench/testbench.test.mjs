/** Exercise the standalone testbench against an in-process, loopback-only EOLab fixture. */
import assert from "node:assert/strict";
import {once} from "node:events";
import http from "node:http";
import {test} from "node:test";
import {setImmediate as nextTick} from "node:timers/promises";
import {checkGroups} from "./activities.mjs";
import {Bench} from "./bench.mjs";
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
 * @param {(request:http.IncomingMessage,response:http.ServerResponse)=>boolean} [override] Intercept selected reads.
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
        requests.push({path, cookie: request.headers.cookie, body: body ? JSON.parse(body) : null});
        response.setHeader("Content-Type", "application/json");
        if (override(request, response)) return;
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
    const bench = new Bench({address: "127.0.0.1", site: "127.0.0.1:" + port, port, secure: false});
    t.after(() => bench.stop());
    return {bench, requests, sockets};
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
    await bench.start();
    assert.equal(bench.report().traffic.started, 1);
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

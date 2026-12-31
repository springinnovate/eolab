import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import test from "node:test";
import {setImmediate} from "node:timers/promises";
import {runInNewContext} from "node:vm";
import {SummaryControlDocument} from "../test-support/processing/summary-document.js";

const assets = new URL("../../src/eolab_app/annotation_sessions/", import.meta.url);
const script = readFileSync(new URL("admin.js", assets), "utf8");
const maps = "/api/admin/saved-maps";
const keys = "/api/admin/catalog-keys";
const layers = "/api/admin/shared-layers";
const storage = "/api/admin/local-data";
const date = "2026-01-02T00:00:00Z";
const empty = {last_healthy_scan: null, resync_requested: false, disk_bytes: null, transfers: {}, failures: []};

/** Run the protected page entry against its markup and site-local API responses.
 * @param {string} path Initial administration URL including the selected section.
 * @param {(path:string, options:RequestInit)=>Response|Promise<Response>} respond Simulated server.
 * @returns {Promise<{document: SummaryControlDocument, navigate: (hash:string)=>void,
 *   get: (id:string)=>import("../test-support/raster/fake-controls-document.js").FakeRasterControlElement,
 *   timers: Map<number, {callback:()=>Promise<void>, delay:number}>,
 *   calls: Array<RequestInit & {url:string}>}>} Visible controls, navigation, scheduled refreshes and requests.
 */
async function page(path, respond) {
    const location = new URL(path, "https://example.test");
    const habitat = location.pathname.endsWith("/habitat");
    const markup = readFileSync(new URL(habitat ? "admin.habitat.html" : "admin.html", assets), "utf8");
    const document = new SummaryControlDocument(markup);
    const window = document.defaultView;
    /** Look up an existing control in the actual administration markup.
     * @param {string} id Control ID.
     * @returns {import("../test-support/raster/fake-controls-document.js").FakeRasterControlElement} Test control.
     */
    const get = id => document.querySelector("#" + id);
    const calls = [];
    for (const id of habitat ? ["sections"] : ["sections", "overview-panel"]) {
        const html = markup.split('id="' + id + '"')[1].split(id === "sections" ? "</div>" : "</section>")[0];
        for (const [, href, label] of html.matchAll(/<a href="([^"]+)">(?:<span>)?([^<]+)/g)) {
            const link = document.createElement("a");
            const url = new URL(href, location);
            Object.assign(link, {href: url.href, hash: url.hash, textContent: label});
            get(id).append(link);
        }
    }
    if (!habitat) {
        for (const id of ["storage-data", "failure-row", "toggle-failures"]) get(id).hidden = true;
        document.getElementById = id => get("rows").querySelectorAll("button").find(button => button.id === id);
        for (const form of ["catalog-key-issue", "map-password"]) get(form).reset = () => {};
        Object.defineProperty(get("key-group"), "firstElementChild", {get: () => get("key-group").children[0]});
    }
    /** Change the selected section as a browser following a fragment link would.
     * @param {string} hash Section fragment.
     * @returns {void}
     */
    const navigate = hash => {
        location.hash = hash;
        window.dispatchEvent(new Event("hashchange"));
    };
    /** Record the actual request and respond at the HTTP boundary.
     * @param {string} url API path.
     * @param {RequestInit} options Request method, headers and body.
     * @returns {Response|Promise<Response>} Fixture response.
     */
    const fetch = (url, options) => {
        calls.push({url, ...options});
        return respond(url, options);
    };
    const timers = new Map();
    let timer = 0;
    /** Capture a scheduled status read so a test can run it without a real delay.
     * @param {()=>Promise<void>} callback Scheduled read.
     * @param {number} delay Milliseconds until the next read.
     * @returns {number} Timer identifier.
     */
    const schedule = (callback, delay) => {
        timers.set(++timer, {callback, delay});
        return timer;
    };
    runInNewContext(script, {window, document, location, fetch, URL, AbortController, AbortSignal,
        setTimeout: schedule, clearTimeout: id => timers.delete(id)});
    await setImmediate();
    return {get, document, navigate, calls, timers};
}

test("overview distinguishes unavailable, empty, deleted and active records and preserves a stale list", async () => {
    let unavailable = true;
    const h = await page("/admin-eolab", url => {
        if (url === storage) return Response.json(empty);
        if (url === maps) return unavailable ? Response.json({detail: "Maps offline"}, {status: 503}) : Response.json([
            {slug: "first", title: "Water", passwordProtected: true},
            {slug: "second", title: "Water", passwordProtected: true, deletedAt: date},
        ]);
        if (url === layers) return Response.json([
            {id: "a", name: "One", polygonCount: 4, contributorCount: 1},
            {id: "b", name: "Two", polygonCount: 2, contributorCount: 3, deletedAt: date},
        ]);
        return Response.json([]);
    });
    const {get, navigate, calls} = h;
    assert.deepEqual(calls.map(c => c.url).sort(), [keys, storage, maps, layers]);
    assert.equal(get("keys-count").textContent, "0 active");
    assert.equal(get("maps-count").textContent, "Unavailable");
    assert.equal(get("layers-count").textContent, "1 active");
    assert.equal(get("layers-detail").textContent, "4 polygons on active layers · 1 deleted layer");
    navigate("#keys");
    assert.equal(get("list-status").textContent, "No keys issued.");
    navigate(get("sections").querySelectorAll("a").find(link => link.textContent === "Published maps").hash);
    assert.match(get("list-status").textContent, /Maps offline/);
    unavailable = false;
    get("refresh").click();
    await setImmediate();
    assert.equal(calls.length, 5);
    assert.equal(calls.at(-1).url, maps);
    const rows = get("rows").children;
    assert.deepEqual(rows.map(row => row.querySelector("small").textContent), ["/maps/first", "/maps/second"]);
    rows[1].querySelector("button").click();
    assert.deepEqual(get("record-actions").children.map(b => b.textContent), ["Restore map"]);
    get("dismiss").click();
    navigate("#overview");
    assert.equal(get("maps-detail").textContent, "1 password-protected · 1 deleted map");
    unavailable = true;
    get("refresh").focus();
    get("refresh").click();
    // Browsers drop focus when the active button becomes disabled.
    if (get("refresh").disabled) h.document.activeElement = h.document.body;
    await setImmediate();
    assert.ok(h.document.activeElement === get("refresh"), "Keep keyboard retry available after a failed read");
    assert.match(get("maps-detail").textContent, /out of date/);
    navigate("#maps");
    assert.equal(get("rows").children.length, 2);
    assert.equal(get("rows").querySelector("button").disabled, true);
    unavailable = false;
    get("refresh").focus();
    get("refresh").click();
    if (get("refresh").disabled) h.document.activeElement = h.document.body;
    await setImmediate();
    assert.ok(h.document.activeElement === get("refresh"), "Return to the initiating control after retry");
    get("refresh").click();
    navigate("#layers");
    await setImmediate();
    assert.ok(h.document.activeElement === get("page-title"), "Keep focus on the new heading after navigation");
});

test("one-time edit links stay in the dialog and closing returns focus to the same refreshed record", async () => {
    const {get, calls, document} = await page("/admin-eolab#maps", (url, options) => {
        if (options.method === "POST") return Response.json({editToken: "sample-token"});
        return Response.json(url === maps ? [{slug: "north", title: "Flood exposure", revision: 7, editLinkRevision: 4}] : []);
    });
    get("rows").querySelector("button").click();
    const actions = get("record-actions");
    assert.deepEqual(actions.querySelectorAll("a").map(link => link.href), ["/maps/north", "/admin-eolab/maps/north/edit"]);
    actions.querySelector("button").click();
    await setImmediate();
    const write = calls.find(c => c.method === "POST");
    assert.equal(write.url, maps + "/north/edit-link?revision=7&editLinkRevision=4");
    assert.equal(write.headers["X-EOLab-Admin"], "1");
    assert.equal(write.credentials, "same-origin");
    assert.equal(write.cache, "no-store");
    assert.equal(get("credential-value").value, "https://example.test/maps/north/edit#sample-token");
    get("dismiss").click();
    assert.equal(get("credential-value").value, "");
    assert.equal(document.activeElement, get("rows").querySelector("button"));
});

test("AskEO-only issuance needs no folder and a rejected refresh cannot hide the issued key", async () => {
    let issued = false;
    const key = {id: "497e5bc2-28da-4414-afed-8a07b4508c16", recipient: "Team", group_name: null,
        ask_enabled: true, issued_at: date, expires_at: null, revoked_at: null, active: true};
    const {get, calls} = await page("/admin-eolab#keys", (url, options) => {
        if (options.method === "POST") {
            issued = true;
            return Response.json({key, block: "sample-key"});
        }
        return url === keys && issued ? Response.json({}, {status: 503}) : Response.json([]);
    });
    get("issue-key").click();
    await setImmediate();
    get("key-recipient").value = "Team";
    get("key-ask").checked = true;
    get("catalog-key-issue").dispatchEvent(new Event("submit"));
    await setImmediate();
    assert.deepEqual(JSON.parse(calls.find(c => c.method === "POST").body), {
        recipient: "Team", group_name: null, ask_enabled: true, expires_at: null,
    });
    assert.equal(get("credential-value").value, "sample-key");
    const delivery = get("dialog-description").textContent;
    assert.ok(delivery.toLowerCase().includes(key.id.slice(0, 8)));
    assert.match(delivery, /Team/);
    assert.match(delivery, /AskEO/);
    assert.match(delivery, /No expiration/);
    get("dismiss").click();
    assert.equal(get("credential-value").value, "");
    assert.match(get("list-status").textContent, /Issued a key for Team/);
    assert.match(get("list-status").textContent, /Refresh/);
});

test("key expiry rejects a skipped hour and identifies the chosen occurrence of a repeated hour", async t => {
    const previousZone = process.env.TZ;
    process.env.TZ = "America/Los_Angeles";
    t.after(() => {
        if (previousZone === undefined) delete process.env.TZ;
        else process.env.TZ = previousZone;
    });
    const grants = [];
    const {get, calls, document} = await page("/admin-eolab#keys", (url, options) => {
        if (options.method === "POST") {
            const key = {...JSON.parse(options.body), id: "e513d827", issued_at: date, active: true};
            grants.push(key, {...key, id: "becf2091", expires_at: "2031-11-02T09:30:00Z"});
            return Response.json({key, block: "sample-key"});
        }
        return Response.json(url === keys ? grants : []);
    });
    get("issue-key").click();
    await setImmediate();
    get("key-recipient").value = "Survey team";
    get("key-ask").checked = true;
    const expiry = get("key-expiry");
    // A datetime-local control counts the entered wall-clock minutes without a time-zone offset.
    Object.defineProperty(expiry, "valueAsNumber", {get: () => Date.parse(expiry.value + "Z")});
    expiry.value = "2031-03-09T02:30";
    expiry.dispatchEvent(new Event("input"));
    get("catalog-key-issue").dispatchEvent(new Event("submit"));
    await setImmediate();
    assert.equal(calls.some(call => call.method === "POST"), false, "do not issue a key with a different deadline");
    assert.equal(document.activeElement, expiry);
    assert.match(get("key-expiry-preview").textContent, /different|another/i);

    expiry.value = "2031-11-02T01:30";
    expiry.dispatchEvent(new Event("input"));
    const preview = get("key-expiry-preview").textContent;
    const zone = new Intl.DateTimeFormat(undefined, {timeZoneName: "shortOffset"});
    const [firstOffset, secondOffset] = ["2031-11-02T08:30Z", "2031-11-02T09:30Z"].map(time =>
        zone.formatToParts(new Date(time)).find(part => part.type === "timeZoneName").value);
    assert.notEqual(firstOffset, secondOffset);
    assert.ok(preview.includes(firstOffset));
    get("catalog-key-issue").dispatchEvent(new Event("submit"));
    await setImmediate();
    assert.equal(grants[0].expires_at, "2031-11-02T08:30:00.000Z");
    get("dismiss").click();
    const [early, late] = get("rows").children;
    assert.ok(early.querySelector("small").textContent.includes(preview));
    assert.ok(late.querySelector("small").textContent.includes(secondOffset));
    late.querySelector("button").click();
    assert.ok(get("dialog-description").textContent.includes(secondOffset));
});

test("matching recipients and grant times stay distinct through key replacement and revocation", async () => {
    const expires = "2031-09-01T00:00:00Z";
    const grants = ["c", "d"].map(suffix => ({
        id: "70d8bbbf-fca5-4efd-8d3f-35343770cd7" + suffix, recipient: "Team", group_name: "grove",
        ask_enabled: true, issued_at: date, expires_at: expires, revoked_at: null, active: true,
    }));
    const replacement = {...grants[0], id: "cb856b8b-e6b8-4e50-9913-12824e17fd11"};
    const {get, calls} = await page("/admin-eolab#keys", (url, options) => {
        if (options.method === "POST") return Response.json({key: replacement, block: "one-time-value"});
        return Response.json(url === keys ? grants : []);
    });
    const buttons = get("rows").querySelectorAll("button");
    assert.notEqual(buttons[0].getAttribute("aria-label"), buttons[1].getAttribute("aria-label"));
    for (const [index, action] of ["Revoke key", "Replace key"].entries()) {
        const id = grants[index].id;
        assert.ok(buttons[index].getAttribute("aria-label").toLowerCase().includes(id));
        buttons[index].click();
        assert.ok(get("dialog-description").textContent.toLowerCase().includes(id));
        get("record-actions").querySelectorAll("button").find(b => b.textContent === action).click();
        const warning = get("dialog-description").textContent;
        assert.ok(warning.toLowerCase().includes(id));
        assert.match(warning, /Team/);
        assert.match(warning, /grove/);
        assert.match(warning, /AskEO/);
        assert.match(warning, /Expires/);
        assert.match(warning, /every browser|all browsers/);
        if (index === 0) get("dismiss").click();
        else get("confirm").onclick();
    }
    await setImmediate();
    assert.deepEqual(calls.filter(c => c.method !== "GET").map(c => c.url), [keys + "/" + grants[1].id + "/replace"]);
    const delivery = get("dialog-description").textContent;
    assert.ok(delivery.toLowerCase().includes(replacement.id.slice(0, 8)));
    assert.match(delivery, /Team/);
    assert.match(delivery, /grove/);
    assert.match(delivery, /AskEO/);
    assert.match(delivery, /Expires/);
    assert.equal(get("credential-value").value, "one-time-value");
    assert.ok(get("rows").querySelectorAll("button").every(button => !button.getAttribute("aria-label").includes("one-time-value")));
});

test("a late folder lookup cannot replace the options in a reopened issue form", async () => {
    const first = Promise.withResolvers();
    let reads = 0;
    const {get} = await page("/admin-eolab#keys", url => {
        if (url !== keys + "/groups") return Response.json([]);
        return ++reads === 1 ? first.promise : Response.json(["Current"]);
    });
    get("issue-key").click();
    get("dismiss").click();
    get("issue-key").click();
    await setImmediate();
    first.resolve(Response.json(["Old"]));
    await setImmediate();
    assert.deepEqual(get("key-group").children.map(option => option.textContent), ["No folders", "Current"]);
});

test("the direct Habitat entry offers the same navigation without requesting unrelated admin data", async () => {
    const {get, calls} = await page("/admin-eolab/habitat", () => Response.json([]));
    assert.deepEqual(calls, []);
    const links = get("sections").querySelectorAll("a");
    assert.deepEqual(links.map(link => link.hash), ["#overview", "#storage", "#keys", "", "#maps", "#layers"]);
    assert.equal(links.find(link => link.getAttribute("aria-current") === "page").textContent, "Habitat inputs");
});

test("leaving a layer confirmation retires its action and focuses the requested section", async () => {
    const {get, calls, document, navigate} = await page("/admin-eolab#layers", url => Response.json(url === layers
        ? [{id: "a", name: "Delta", polygonCount: 3, contributorCount: 2}] : []));
    get("rows").querySelector("button").click();
    get("record-actions").children.find(button => button.textContent === "Delete layer").click();
    assert.equal(get("confirm").hidden, false);
    navigate("#maps");
    assert.equal(get("management").open, false);
    assert.equal(get("confirm").onclick, null);
    assert.equal(get("page-title").textContent, "Published maps");
    assert.ok(document.activeElement === get("page-title"));
    navigate("#layers");
    assert.equal(get("management").open, false);
    assert.ok(calls.every(call => call.method === "GET"));
});

test("a section change waits for a pending write and its one-time credential", async () => {
    const write = Promise.withResolvers();
    const {get, calls, document, navigate} = await page("/admin-eolab#maps", (url, options) => {
        if (options.method === "POST") return write.promise;
        return Response.json(url === maps
            ? [{slug: "north", title: "North", revision: 4, editLinkRevision: 1}] : []);
    });
    get("rows").querySelector("button").click();
    get("record-actions").querySelector("button").click();
    navigate("#layers");
    assert.equal(get("page-title").textContent, "Published maps");
    write.resolve(Response.json({editToken: "sample-token"}));
    await setImmediate();
    navigate("#keys");
    assert.equal(get("page-title").textContent, "Published maps");
    assert.equal(get("credential-value").value, "https://example.test/maps/north/edit#sample-token");
    get("dismiss").click();
    assert.equal(get("credential-value").value, "");
    assert.equal(get("page-title").textContent, "Catalog access keys");
    assert.ok(document.activeElement === get("page-title"));
    assert.equal(calls.filter(call => call.method === "POST").length, 1);
});

test("a completed scan can still have whole files copying, waiting, failed or skipped", async () => {
    const item = "geotiff-0123456789abcdef01234567";
    const gb = 1e9;
    const status = {
        last_healthy_scan: date, resync_requested: true,
        disk_bytes: {total: 1000 * gb, used: 612 * gb, free: 388 * gb, reserve: 50 * gb},
        transfers: {
            ready: {files: 12, bytes: 340 * gb}, copying: {files: 1, bytes: 120 * gb},
            pending: {files: 3, bytes: 34 * gb}, failed: {files: 1, bytes: 6 * gb},
            skipped: {files: 8, bytes: 4 * gb},
        },
        failures: [{item_id: item, reason: "Scan source unavailable"}],
    };
    const {get, navigate, calls} = await page("/admin-eolab", url => Response.json(url === storage ? status : []));
    assert.equal(get("sync-state").textContent, "Copying");
    assert.equal(get("sync-percent").textContent, "68%");
    assert.equal(get("sync-bytes").textContent, "340 GB of 500 GB ready");
    assert.equal(get("sync-files").textContent, "12 of 17 files ready");
    assert.equal(get("sync-remaining").textContent, "160 GB remaining");
    assert.equal(get("sync-progress").value, 340 * gb);
    assert.equal(get("sync-progress").max, 500 * gb);
    assert.equal(get("disk-free").textContent, "388 GB");
    assert.equal(get("disk-used").textContent, "612 GB of 1 TB used");
    assert.equal(get("disk-reserve").textContent, "EOLab aims to keep 50 GB (5%) free.");
    assert.match(get("storage-warning").textContent, /Check the NAS mount and scan check file/);
    assert.equal(get("transfers").hidden, true);
    get("review-failures").click();
    navigate("#storage");
    assert.equal(get("page-title").textContent, "Local storage");
    assert.equal(get("transfers").hidden, false);
    assert.equal(get("last-scan").textContent, "2026-01-02 00:00 UTC");
    assert.equal(get("resync").textContent, "Resync queued");
    for (const [state, {files, bytes}] of Object.entries(status.transfers)) {
        assert.equal(get(state + "-files").textContent, String(files));
        assert.equal(get(state + "-bytes").textContent, bytes / gb + " GB");
    }
    assert.equal(get("failure-row").hidden, false);
    assert.equal(get("toggle-failures").getAttribute("aria-expanded"), "true");
    assert.deepEqual(get("failures").children[0].children.map(node => node.textContent), [item, "Scan source unavailable"]);
    assert.equal(calls.filter(c => c.url === storage).length, 1);

    status.transfers = {ready: {files: 17, bytes: 500 * gb}};
    status.resync_requested = false;
    status.failures = [];
    get("refresh").click();
    await setImmediate();
    assert.equal(get("sync-state").textContent, "Complete");
    assert.equal(get("sync-percent").textContent, "100%");
    assert.equal(get("resync").textContent, "No resync queued");
    assert.equal(get("storage-alert").hidden, true);
    assert.equal(get("failure-row").hidden, true);
    assert.equal(get("failures").children.length, 0);
    assert.equal(calls.length, 5);
    assert.equal(calls.at(-1).url, storage);
    assert.equal(calls.at(-1).method, "GET");
    assert.equal(calls.at(-1).cache, "no-store");
    assert.equal(calls.at(-1).credentials, "same-origin");
});

test("empty, skipped-only and nearly complete queues distinguish a missing reading from a full disk", async () => {
    let status = empty;
    const {get} = await page("/admin-eolab#storage", url => Response.json(url === storage ? status : []));
    assert.equal(get("sync-state").hidden, true);
    assert.equal(get("sync-totals").hidden, true);
    assert.match(get("sync-empty").textContent, /Waiting for a successful Catalog scan/);
    assert.equal(get("last-scan").textContent, "None recorded");
    assert.equal(get("disk-unavailable").hidden, false);
    assert.equal(get("storage-alert").hidden, true);

    status = {...empty, last_healthy_scan: date, transfers: {skipped: {files: 1, bytes: 20}}};
    get("refresh").click();
    await setImmediate();
    assert.equal(get("sync-state").hidden, true);
    assert.equal(get("sync-totals").hidden, true);
    assert.match(get("sync-empty").textContent, /No eligible files/);
    assert.equal(get("skipped-bytes").textContent, "20 B");

    status = {...empty, last_healthy_scan: date, transfers: {on_demand: {files: 31, bytes: 900}}};
    get("refresh").click();
    await setImmediate();
    assert.equal(get("on_demand-files").textContent, "31");
    assert.match(get("sync-empty").textContent, /when you use/);
    assert.equal(get("sync-totals").hidden, true);

    status = {...empty, disk_bytes: {total: 6000, used: 6000, free: 0, reserve: 300},
        transfers: {ready: {files: 2, bytes: 999}, pending: {files: 1, bytes: 1}}};
    get("refresh").click();
    await setImmediate();
    assert.equal(get("sync-state").textContent, "Waiting");
    assert.equal(get("sync-percent").textContent, "99%");
    assert.equal(get("sync-remaining").textContent, "1 B remaining");
    assert.equal(get("disk-free").textContent, "0 B");
    assert.match(get("storage-warning").textContent, /disk is full/);

    status = {...empty, disk_bytes: {total: 1000, used: 950, free: 50, reserve: 50},
        transfers: {ready: {files: 1, bytes: 100}, pending: {files: 1, bytes: 100}}};
    get("refresh").click();
    await setImmediate();
    assert.equal(get("storage-alert").hidden, false);
    assert.match(get("storage-warning").textContent, /5%/);

    status.disk_bytes = {total: 1000, used: 880, free: 120, reserve: 50};
    status.transfers = {ready: {files: 1, bytes: 100}, waiting_for_space: {files: 1, bytes: 100}};
    get("refresh").click();
    await setImmediate();
    assert.equal(get("sync-state").textContent, "Waiting for disk space");
    assert.equal(get("sync-percent").textContent, "50%");
    assert.equal(get("sync-remaining").textContent, "100 B remaining");
    assert.equal(get("waiting_for_space-files").textContent, "1");
    assert.equal(get("waiting_for_space-bytes").textContent, "100 B");
    assert.equal(get("toggle-failures").hidden, true);
    assert.match(get("storage-warning").textContent, /Free up space/);
    assert.match(get("storage-warning").textContent, /five minutes/);

    status.disk_bytes = {total: 1000, used: 850, free: 150, reserve: 50};
    status.transfers = {ready: {files: 2, bytes: 200}, on_demand: {files: 31, bytes: 900}};
    get("refresh").click();
    await setImmediate();
    assert.equal(get("sync-percent").textContent, "100%");
    assert.equal(get("storage-alert").hidden, true);
    assert.equal(get("waiting_for_space-files").textContent, "0");
});

test("storage errors hide success, label retained figures, and keep private HTTP errors out of the page", async () => {
    let code = 503;
    const {get, timers} = await page("/admin-eolab#storage", url => {
        if (url !== storage) return Response.json([]);
        return code === 200 ? Response.json({...empty, transfers: {ready: {files: 1, bytes: 100}}})
            : Response.json({detail: "private failure details"}, {status: code});
    });
    assert.equal(get("storage-data").hidden, true);
    assert.match(get("storage-status").textContent, /Choose Refresh/);
    for (const status of [200, 503, 401, 404]) {
        code = status;
        get("refresh").click();
        await setImmediate();
        assert.doesNotMatch(get("storage-status").textContent, /private/);
        if (code === 200) {
            assert.equal(get("sync-state").hidden, false);
            assert.equal(get("storage-status").textContent, "");
        } else if (code === 503) {
            assert.equal(get("sync-state").hidden, true);
            assert.equal(get("transfers").hidden, false);
            assert.equal(get("ready-bytes").textContent, "100 B");
            assert.match(get("storage-status").textContent, /out of date/);
            assert.equal(timers.size, 1);
        } else {
            assert.equal(get("storage-data").hidden, true);
            assert.equal(get("transfers").hidden, true);
            assert.match(get("storage-status").textContent, code === 401 ? /administrator/ : /storage is off/);
            assert.equal(timers.size, 0);
        }
    }
});

test("only visible storage views poll, without overlapping manual reads or rendering late results", async () => {
    const slow = Promise.withResolvers();
    let reads = 0;
    const {get, document, navigate, calls, timers} = await page("/admin-eolab#layers", url => {
        if (url !== storage) return Response.json([]);
        return ++reads === 2 ? slow.promise : Response.json(empty);
    });
    assert.equal(reads, 0);
    navigate("#overview");
    await setImmediate();
    assert.equal(timers.size, 1);
    const [timer] = timers.values();
    assert.equal(timer.delay, 30000);
    const pending = timer.callback();
    get("refresh").click();
    navigate("#storage");
    assert.equal(get("refresh").disabled, true);
    assert.equal(reads, 2);
    assert.equal(timers.size, 0);
    const request = calls.filter(c => c.url === storage).at(-1);
    document.hidden = true;
    document.dispatchEvent(new Event("visibilitychange"));
    assert.equal(request.signal.aborted, true);
    navigate("#overview");
    assert.equal(reads, 2);
    document.hidden = false;
    document.dispatchEvent(new Event("visibilitychange"));
    await setImmediate();
    assert.equal(reads, 3);
    slow.resolve(Response.json({...empty, resync_requested: true}));
    await pending;
    assert.equal(get("resync").textContent, "No resync queued");
    assert.equal(timers.size, 1);
    navigate("#maps");
    assert.equal(timers.size, 0);
    navigate("#storage");
    await setImmediate();
    assert.equal(reads, 4);
    document.defaultView.dispatchEvent(new Event("pagehide"));
    assert.equal(timers.size, 0);
});


test("cleanup reviews relative paths, binds decisions to the scan and drops stale pages", async () => {
    const route = storage + "/cleanup";
    const cleanup = {
        enabled: false, review_id: "first", approved: false, scanning: false, checked_at: date,
        first_missing: date, items: 51, total: 100, files: 50, size_bytes: 3250000,
        queued: 0, reason: "Report only.", blocked: null, history: [],
    };
    let available = true;
    const {get, calls, navigate} = await page("/admin-eolab#storage", (url, options) => {
        if (url === storage) return available ? Response.json({...empty, cleanup}) : new Response(null, {status: 503});
        if (url.startsWith(route + "?")) {
            const item = {collection: "rain", item: "<rain>", paths: ["datasets/ab/rain.tif"], missing: true};
            return Response.json({review_id: cleanup.review_id,
                items: url.endsWith("=0") ? Array(50).fill(item) : [{...item, paths: []}]});
        }
        if (url === route) {
            const {action} = JSON.parse(options.body);
            cleanup.enabled = action !== "pause";
            cleanup.approved = action === "approve";
            return new Response(null, {status: 204});
        }
        return Response.json([]);
    });
    assert.equal(get("cleanup-mode").textContent, "Report only");
    assert.match(get("cleanup-checked").textContent, /2026-01-02 00:00 UTC/);
    assert.match(get("cleanup-space").textContent, /50 local files · 3.25 MB recoverable/);
    assert.equal(get("cleanup-report").hidden, true);
    navigate("");
    assert.equal(get("cleanup").hidden, true);
    navigate("#storage");
    assert.equal(get("cleanup").hidden, false);
    get("review-cleanup").click();
    await setImmediate();
    assert.equal(get("cleanup-rows").children.length, 50);
    assert.equal(get("cleanup-rows").querySelectorAll("code")[0].textContent, "datasets/ab/rain.tif");
    assert.equal(get("approve-cleanup").hidden, true);
    get("cleanup-next").click();
    await setImmediate();
    assert.equal(get("cleanup-range").textContent, "51–51 of 51");
    assert.equal(get("cleanup-rows").children[0].children[1].textContent, "No managed copy");
    get("enable-cleanup").click();
    await setImmediate();
    assert.equal(get("cleanup-mode").textContent, "Automatic");
    get("review-cleanup").click();
    await setImmediate();
    assert.equal(get("approve-cleanup").hidden, false);
    cleanup.review_id = "second";
    get("refresh").click();
    await setImmediate();
    assert.equal(get("cleanup-report").hidden, true);
    get("review-cleanup").click();
    await setImmediate();
    get("approve-cleanup").click();
    await setImmediate();
    get("pause-cleanup").click();
    await setImmediate();
    const writes = calls.filter(call => call.method === "POST");
    assert.deepEqual(writes.map(call => JSON.parse(call.body)), [
        {action: "enable", review_id: "first"}, {action: "approve", review_id: "second"},
        {action: "pause", review_id: "second"},
    ]);
    assert.ok(writes.every(call => call.url === route && call.headers["X-EOLab-Admin"] === "1"));
    assert.equal(get("cleanup-mode").textContent, "Report only");
    available = false;
    get("refresh").click();
    await setImmediate();
    assert.equal(get("cleanup").hidden, true);
});

test("an admin lists orphaned copies once per check, pages locally and copies a managed location", async () => {
    const route = storage + "/orphans";
    const copies = Array.from({length: 51}, (_, index) => {
        const version = (index + 1).toString(16).padStart(64, "0");
        return {version, example: "<rain>.tif", location: "datasets/00/" + version,
            files: 10, size_bytes: 1000000000, exclusive_bytes: 0, other_site: index === 0};
    });
    const snapshot = {checked_at: date, last_scan: date, scan_unfinished: true,
        copies, exclusive_bytes: 0, unverified: 1};
    let available = true;
    const {get, calls, document, navigate} = await page("/admin-eolab#storage", url => {
        if (url === storage) return Response.json(empty);
        if (url === route) return available ? Response.json(snapshot) : new Response(null, {status: 503});
        return Response.json([]);
    });
    assert.equal(calls.filter(c => c.url === route).length, 0);
    get("check-orphans").click();
    await setImmediate();
    assert.match(get("orphan-totals").textContent, /51 copies .*510 files .*51 GB .*0 B/);
    assert.match(get("orphan-warning").textContent, /scan.*incomplete/i);
    assert.match(get("orphan-warning").textContent, /1.*could not be verified/);
    const rows = get("orphan-rows");
    assert.equal(rows.children.length, 50);
    assert.match(rows.children[0].querySelector("summary").textContent, /<rain>.tif/);
    assert.match(rows.children[0].querySelector("th").children[1].textContent, /another site/);
    assert.equal(rows.children[0].querySelector("code").textContent, copies[0].location);
    let copied;
    document.defaultView.navigator = {clipboard: {writeText: async value => {copied = value;}}};
    rows.children[0].querySelector("button").click();
    await setImmediate();
    assert.equal(copied, copies[0].location);
    get("orphan-next").click();
    assert.equal(rows.children.length, 1);
    assert.equal(rows.children[0].querySelector("code").textContent, copies[50].location);
    assert.equal(get("orphan-next").disabled, true);
    get("orphan-prev").click();
    assert.equal(rows.children.length, 50);
    get("refresh").click();
    await setImmediate();
    assert.equal(calls.filter(c => c.url === route).length, 1);
    snapshot.copies = [];
    snapshot.unverified = 0;
    get("check-orphans").click();
    await setImmediate();
    assert.match(get("orphan-totals").textContent, /No orphaned copies/);
    assert.equal(get("orphan-table").hidden, true);
    available = false;
    get("check-orphans").click();
    await setImmediate();
    assert.match(get("orphan-message").textContent, /try again/i);
    assert.equal(get("orphan-totals").textContent, "");
    navigate("#overview");
    assert.equal(get("orphans").hidden, true);
    assert.ok(calls.every(c => c.method === "GET"));
});

test("a stale map confirmation preserves the server error until the administrator can refresh", async () => {
    const message = "The map changed. Refresh the map list before trying again.";
    const map = {slug: "north", title: "Flood exposure", revision: 7, editLinkRevision: 4};
    const {get, calls, document} = await page("/admin-eolab#maps", (url, options) => {
        if (options.method === "DELETE") return Response.json({detail: message}, {status: 409});
        return Response.json(url === maps ? [{...map}] : []);
    });
    get("rows").querySelector("button").click();
    const actions = get("record-actions");
    actions.querySelectorAll("button").find(button => button.textContent === "Delete map").click();
    get("confirm").onclick();
    await setImmediate();
    assert.deepEqual(calls.filter(c => c.method === "DELETE").map(c => c.url), [
        maps + "/north?revision=7&editLinkRevision=4",
    ]);
    assert.equal(get("dialog-status").textContent, message);
    assert.equal(document.activeElement, get("dismiss"));
    get("dismiss").click();
    Object.assign(map, {deletedAt: date, revision: 8});
    get("refresh").click();
    await setImmediate();
    get("rows").querySelector("button").click();
    actions.querySelectorAll("button").find(button => button.textContent === "Restore map").click();
    get("confirm").onclick();
    await setImmediate();
    assert.equal(calls.find(c => c.method === "POST").url, maps + "/north/restore?revision=8&editLinkRevision=4");
});

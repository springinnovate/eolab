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
const date = "2026-01-02T00:00:00Z";

/** Run the protected page entry against its markup and site-local API responses.
 * @param {string} path Initial administration URL including the selected section.
 * @param {(path:string, options:RequestInit)=>Response|Promise<Response>} respond Simulated server.
 * @returns {Promise<{document: SummaryControlDocument, navigate: (hash:string)=>void,
 *   get: (id:string)=>import("../test-support/raster/fake-controls-document.js").FakeRasterControlElement,
 *   calls: Array<RequestInit & {url:string}>}>} Visible controls, navigation and outgoing requests.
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
    runInNewContext(script, {window, document, location, fetch, URL});
    await setImmediate();
    return {get, document, navigate, calls};
}

test("overview distinguishes unavailable, empty, deleted and active records and preserves a stale list", async () => {
    let unavailable = true;
    const h = await page("/admin-eolab", url => {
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
    assert.deepEqual(calls.map(c => c.url).sort(), [keys, maps, layers]);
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
    assert.equal(calls.length, 4);
    assert.equal(calls.at(-1).url, maps);
    const rows = get("rows").children;
    assert.deepEqual(rows.map(row => row.querySelector("small").textContent), ["/maps/first", "/maps/second"]);
    rows[1].querySelector("button").click();
    assert.deepEqual(get("record-actions").children.map(b => b.textContent), ["Restore map"]);
    get("dismiss").click();
    navigate("#overview");
    assert.equal(get("maps-detail").textContent, "1 password-protected · 1 deleted map");
    unavailable = true;
    get("refresh").click();
    await setImmediate();
    assert.match(get("maps-detail").textContent, /out of date/);
    navigate("#maps");
    assert.equal(get("rows").children.length, 2);
    assert.equal(get("rows").querySelector("button").disabled, true);
});

test("one-time edit links stay in the dialog and closing returns focus to the same refreshed record", async () => {
    const {get, calls, document} = await page("/admin-eolab#maps", (url, options) => {
        if (options.method === "POST") return Response.json({editToken: "sample-token"});
        return Response.json(url === maps ? [{slug: "north", title: "Flood exposure"}] : []);
    });
    get("rows").querySelector("button").click();
    const actions = get("record-actions");
    assert.deepEqual(actions.querySelectorAll("a").map(link => link.href), ["/maps/north", "/admin-eolab/maps/north/edit"]);
    actions.querySelector("button").click();
    await setImmediate();
    const write = calls.find(c => c.method === "POST");
    assert.equal(write.url, maps + "/north/edit-link");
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
    const {get, calls} = await page("/admin-eolab#keys", (url, options) => {
        if (options.method === "POST") {
            issued = true;
            return Response.json({block: "sample-key"});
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
    get("dismiss").click();
    assert.equal(get("credential-value").value, "");
    assert.match(get("list-status").textContent, /Issued a key for Team/);
    assert.match(get("list-status").textContent, /Refresh/);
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
    assert.deepEqual(links.map(link => link.hash), ["#overview", "#keys", "", "#maps", "#layers"]);
    assert.equal(links.find(link => link.getAttribute("aria-current") === "page").textContent, "Habitat inputs");
});

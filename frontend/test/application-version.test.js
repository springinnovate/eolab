import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import test from "node:test";
import {readFile} from "node:fs/promises";
import { watchApplicationVersion } from "../src/application-version.js";

/** Supply a successful response from EOLab's liveness endpoint.
 * @param {string} version Deployed Git description.
 * @return {Response} Uncached server identity.
 */
function health(version) {
    return Response.json({status: "ok", service: "eolab", version});
}

/** Open a map with observable native dialog, navigation and status controls.
 * @param {string} version Version from the map's startup settings.
 * @param {Array<Response|Promise<Response>|Error>} replies Health checks in arrival order.
 * @param {Partial<Storage>|null} [storage] Storage shared across simulated page loads.
 * @param {string} [navigation] Type of browser navigation.
 * @return {{browser:EventTarget, document:EventTarget & {hidden:boolean},
 * dialog:EventTarget & {open:boolean}, announced:{textContent:string}, reload:EventTarget,
 * location:{reloads:number}, notice:{visible:boolean}, confirmed:{textContent:string},
 * requests:Array<{url:string, cache:string, signal:AbortSignal}>}} Observable map controls and requests.
 */
function openMap(version, replies, storage = null, navigation = "navigate") {
    const reload = new EventTarget();
    const announced = {textContent: ""};
    const confirmed = {textContent: ""};
    const dialog = Object.assign(new EventTarget(), {
        open: false,
        /** Mark the native dialog as open. @return {void} */
        showModal() { this.open = true; },
        querySelector: selector => selector === "button" ? reload : announced,
    });
    const notice = {
        visible: false,
        querySelector: () => confirmed,
        /** Display the confirmation. @return {void} */
        showPopover() { this.visible = true; },
        /** Dismiss the confirmation. @return {void} */
        hidePopover() { this.visible = false; },
    };
    const document = Object.assign(new EventTarget(), {
        hidden: false,
        querySelector: selector => ({"#application-update": dialog, "#application-reloaded": notice})[selector],
    });
    const requests = [];
    const location = {
        reloads: 0,
        /** Count reload requests without navigating. @return {void} */
        reload() { this.reloads++; },
    };
    const browser = Object.assign(new EventTarget(), {
        document, location, setTimeout, clearTimeout,
        performance: {getEntriesByType: () => [{type: navigation}]},
        fetch: async (url, options) => {
            requests.push({url, ...options});
            const reply = replies.shift();
            if (reply instanceof Error) throw reply;
            return reply;
        },
    });
    watchApplicationVersion(version, storage, browser);
    return {browser, document, dialog, announced, reload, location, notice, confirmed, requests};
}

test("the update dialog warns about unsaved work before the required reload", async () => {
    const markup = await readFile(new URL("../index.html", import.meta.url), "utf8");
    const dialog = markup.split('id="application-update"')[1].split("</dialog>")[0];
    assert.match(dialog, /aria-describedby="application-update-reason"/);
    const reason = dialog.split('id="application-update-reason"')[1].split("</p>")[0];
    assert.match(reason, /reload.*unsaved/i);
    assert.match(reason, /unfinished tool setups/i);
    assert.match(reason, /drafts in Planning/);
});

test("only a new healthy EOLab version blocks the map until a user reloads", async t => {
    t.mock.timers.enable({apis: ["setTimeout"]});
    const replies = [
        health("old"), new TypeError("offline"), new Response("", {status: 503}), new Response("not JSON"),
        Response.json({status: "ok", service: "other", version: "new"}),
        Response.json({status: "starting", service: "eolab", version: "new"}), health("  "),
    ];
    const map = openMap("old", [...replies, health("new")]);
    let shortcuts = 0;
    map.browser.addEventListener("keydown", () => shortcuts++);
    map.browser.dispatchEvent(new Event("keydown"));
    assert.equal(shortcuts, 1);
    assert.equal(map.requests.length, 0);
    for (const _ of replies) {
        t.mock.timers.tick(30000);
        await setImmediate();
        assert.equal(map.dialog.open, false);
    }
    assert.equal(map.requests[0].url, "/healthz");
    assert.equal(map.requests[0].cache, "no-store");
    t.mock.timers.tick(30000);
    await setImmediate();
    assert.equal(map.dialog.open, true);
    assert.equal(map.announced.textContent, "new");
    assert.equal(map.dialog.dispatchEvent(new Event("cancel", {cancelable: true})), false);
    const lateDialog = Object.assign(new Event("beforetoggle", {cancelable: true}), {newState: "open"});
    assert.equal(map.browser.dispatchEvent(lateDialog), false, "A delayed result cannot open over Reload");
    map.browser.dispatchEvent(new Event("keydown"));
    assert.equal(shortcuts, 1);
    map.browser.dispatchEvent(new Event("pageshow"));
    t.mock.timers.tick(60000);
    assert.equal(map.requests.length, replies.length + 1);
    assert.equal(map.location.reloads, 0);
    map.reload.dispatchEvent(new Event("click"));
    assert.equal(map.location.reloads, 1);
    assert.equal(map.dialog.open, true);
});

test("pause in the background, ignore late replies and check on return from the page cache", async t => {
    t.mock.timers.enable({apis: ["setTimeout"]});
    const stale = Promise.withResolvers();
    const map = openMap("a", [stale.promise, health("a"), health("b")]);
    t.mock.timers.tick(90000);
    assert.equal(map.requests.length, 1);
    map.document.hidden = true;
    map.document.dispatchEvent(new Event("visibilitychange"));
    assert.equal(map.requests[0].signal.aborted, true);
    t.mock.timers.tick(60000);
    assert.equal(map.requests.length, 1);
    map.document.hidden = false;
    map.document.dispatchEvent(new Event("visibilitychange"));
    stale.resolve(health("obsolete"));
    await setImmediate();
    assert.equal(map.requests.length, 2);
    assert.equal(map.dialog.open, false);
    map.browser.dispatchEvent(new Event("pagehide"));
    t.mock.timers.tick(60000);
    assert.equal(map.requests.length, 2);
    map.browser.dispatchEvent(new Event("pageshow"));
    await setImmediate();
    assert.equal(map.announced.textContent, "b");
});

test("confirm the version actually loaded for two seconds only on the first changed reload", async t => {
    t.mock.timers.enable({apis: ["setTimeout"]});
    for (const [version, navigation, expected] of [
        ["new", "reload", true], ["newer", "reload", true], ["old", "reload", false], ["new", "navigate", false],
    ]) {
        const entries = new Map();
        const storage = {
            getItem: key => entries.get(key), setItem: (key, value) => entries.set(key, value),
            removeItem: key => entries.delete(key),
        };
        const first = openMap("old", [health("new")], storage);
        t.mock.timers.tick(30000);
        await setImmediate();
        first.reload.dispatchEvent(new Event("click"));
        const next = openMap(version, [], storage, navigation);
        assert.equal(next.notice.visible, expected);
        assert.equal(next.dialog.open, false);
        if (expected) {
            assert.equal(next.confirmed.textContent, version);
            t.mock.timers.tick(1999);
            assert.equal(next.notice.visible, true);
            t.mock.timers.tick(1);
            assert.equal(next.notice.visible, false);
        }
        next.browser.dispatchEvent(new Event("pagehide"));
        const later = openMap("new", [], storage, "reload");
        assert.equal(later.notice.visible, false);
        later.browser.dispatchEvent(new Event("pagehide"));
    }
});

test("blocked tab storage cannot prevent a version change or a reload", async t => {
    t.mock.timers.enable({apis: ["setTimeout"]});
    const denied = () => { throw new Error("Storage denied"); };
    const map = openMap("old", [health("new")], {getItem: denied, setItem: denied});
    t.mock.timers.tick(30000);
    await setImmediate();
    assert.equal(map.dialog.open, true);
    map.reload.dispatchEvent(new Event("click"));
    assert.equal(map.location.reloads, 1);
});

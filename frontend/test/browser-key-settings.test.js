import assert from "node:assert/strict";
import test from "node:test";
import {setImmediate as nextEvent} from "node:timers/promises";
import {initializeBrowserKeySettings} from "../src/browser-key-settings.js";
import {CatalogAnalysisAccess} from "../src/catalog-access-client.js";
import {FakeRasterControlDocument} from "../test-support/raster/fake-controls-document.js";

const session = "/api/catalog/access-session";
const folder = {id:"7c2a9a20-5574-47f5-a22f-ca01a2334567", group_name:"forest-cover", ask_enabled:false, expires_at:null};
const combined = {...folder, id:"7c2a2bb1-8aa4-40e4-b5c2-66a054a31c42", ask_enabled:true, expires_at:"2027-06-30T15:00:00Z"};
const ask = {...combined, id:"b481eee3-02cc-460d-b688-2c3038b195fb", group_name:null};

/** Return the active permissions the Catalog would send for these browser keys.
 * @param {...import("../src/catalog-access-client.js").BrowserKey} keys Current browser keys.
 * @returns {Response} A fresh JSON response.
 */
function permissions(...keys) {
    const groups = [...new Set(keys.map(key => key.group_name).filter(Boolean))];
    return Response.json({keys, groups, ask_enabled:keys.some(key => key.ask_enabled)});
}

test("Settings distinguishes overlapping keys and confirms the exact loss before removing one", async context => {
    const doc = new FakeRasterControlDocument();
    // A document lookup cannot find the confirmation inside a discarded list row.
    const body = doc.createElement("div");
    const prompt = doc.querySelector("#settings-key-confirm");
    const question = doc.querySelector("#settings-key-question");
    const effect = doc.querySelector("#settings-key-effect");
    const list = doc.querySelector("#settings-key-list");
    doc.querySelector("#settings-access-keys").append(body);
    body.append(list, prompt);
    prompt.append(question, effect, doc.querySelector("#settings-key-keep"), doc.querySelector("#settings-key-remove"));
    const lookup = doc.querySelector.bind(doc);
    context.mock.method(doc, "querySelector", selector => {
        const node = lookup(selector);
        return prompt.contains(node) && !body.contains(node) ? null : node;
    });
    const changes = [];
    const requests = [];
    const replies = [
        permissions(folder, combined, ask),
        permissions(folder, combined, ask), permissions(folder, combined),
        permissions(folder, combined), permissions(folder),
        permissions(folder), permissions(),
    ];
    context.mock.method(globalThis, "fetch", async (url, options) => {
        requests.push([url, options.method, options.headers?.["X-EOLab-Catalog"]]);
        return replies.shift();
    });
    const settings = initializeBrowserKeySettings(doc, change => changes.push(change));
    const count = doc.querySelector("#settings-key-count");
    const keep = doc.querySelector("#settings-key-keep");
    const remove = doc.querySelector("#settings-key-remove");
    assert.equal(requests.length, 0);
    doc.querySelector("#settings-access-keys").open = true;
    settings.setActive(true);
    await nextEvent();
    assert.equal(count.textContent, "3 active in this browser");
    assert.deepEqual(list.querySelectorAll("strong").map(node => node.textContent), ["forest-cover", "forest-cover + AskEO", "AskEO"]);
    assert.equal(list.children[0].querySelector("small").textContent, "Key 7C2A9 · No expiration");
    assert.match(list.children[1].querySelector("small").textContent, /^Key 7C2A2 · Expires .*2027/);
    const first = list.querySelector("button");
    assert.equal(first.getAttribute("aria-label"), "Remove forest-cover key 7C2A9");
    first.click();
    assert.equal(doc.activeElement, keep);
    assert.match(effect.textContent, /still have access to forest-cover/);
    keep.click();
    assert.equal(doc.activeElement, first);
    assert.equal(requests.length, 1);
    list.children[2].querySelector("button").click();
    assert.doesNotMatch(effect.textContent, /clears/);
    remove.click();
    await nextEvent();
    assert.deepEqual(requests.at(-1), [session + "/keys/" + ask.id, "DELETE", "1"]);
    assert.deepEqual(changes, [{lostAsk:false}]);
    assert.ok(doc.activeElement === list.children[1].querySelector("button"));
    doc.activeElement.click();
    assert.equal(question.textContent, "Remove key 7C2A2 from this browser?");
    assert.ok(list.children[1].contains(prompt));
    assert.match(effect.textContent, /need a key to use AskEO/);
    assert.match(effect.textContent, /still have access to forest-cover/);
    assert.match(effect.textContent, /clears your AskEO conversation in this tab/);
    remove.click();
    await nextEvent();
    assert.equal(requests.at(-1)[0], session + "/keys/" + combined.id);
    assert.equal(changes[1].lostAsk, true);
    assert.equal(count.textContent, "1 active in this browser");
    assert.equal(list.querySelector("strong").textContent, "forest-cover");
    list.querySelector("button").click();
    remove.click();
    await nextEvent();
    assert.equal(changes[2].lostAsk, false);
    assert.equal(list.children.length, 0);
    assert.equal(count.textContent, "0 active in this browser");
    assert.ok(doc.activeElement === doc.querySelector("#settings-key-enter"));
});

test("Settings asks again if another tab changes which permissions this removal would lose", async context => {
    const doc = new FakeRasterControlDocument();
    const changes = [], deletions = [];
    let active = [folder, combined, ask];
    context.mock.method(globalThis, "fetch", async (url, options) => {
        if (options.method === "DELETE") {
            deletions.push(url);
            active = active.filter(key => !url.endsWith(key.id));
        }
        return permissions(...active);
    });
    const settings = initializeBrowserKeySettings(doc, change => changes.push(change));
    const list = doc.querySelector("#settings-key-list");
    const effect = doc.querySelector("#settings-key-effect");
    const remove = doc.querySelector("#settings-key-remove");
    const keep = doc.querySelector("#settings-key-keep");
    doc.querySelector("#settings-access-keys").open = true;
    settings.setActive(true);
    await nextEvent();
    list.children[1].querySelector("button").click();
    assert.match(effect.textContent, /still have access to forest-cover and AskEO/);
    active = [combined, folder];
    remove.click();
    await nextEvent();
    assert.deepEqual(deletions, []);
    assert.deepEqual(changes, []);
    assert.equal(doc.activeElement, keep);
    assert.match(doc.querySelector("#settings-key-question").textContent, /Access changed/);
    assert.match(effect.textContent, /need a key to use AskEO/);
    assert.match(effect.textContent, /still have access to forest-cover/);
    assert.match(effect.textContent, /unsent question/);
    assert.ok(list.children[0].contains(doc.querySelector("#settings-key-confirm")));
    keep.click();
    assert.equal(doc.activeElement, list.children[0].querySelector("button"));
    doc.activeElement.click();
    active = [combined];
    remove.click();
    await nextEvent();
    assert.deepEqual(deletions, []);
    assert.match(effect.textContent, /need a key to use forest-cover and AskEO/);
    remove.click();
    await nextEvent();
    assert.deepEqual(deletions, [session + "/keys/" + combined.id]);
    assert.deepEqual(changes, [{lostAsk:true}]);
});

test("A queued removal rechecks the original key after the preceding change and skips a missing key", async context => {
    const [first, second] = [new FakeRasterControlDocument(), new FakeRasterControlDocument()];
    const pending = Promise.withResolvers();
    const replies = [permissions(ask), permissions(ask), pending.promise, permissions(), permissions()];
    const requests = [], changes = [];
    context.mock.method(globalThis, "fetch", async url => {
        requests.push(url);
        return replies.shift();
    });
    for (const doc of [first, second]) {
        const settings = initializeBrowserKeySettings(doc, change => changes.push(change));
        settings.setActive(true);
        await nextEvent();
        doc.querySelector("#settings-key-list").querySelector("button").click();
    }
    first.querySelector("#settings-key-remove").click();
    second.querySelector("#settings-key-remove").click();
    await nextEvent();
    assert.deepEqual(requests.slice(2), [session + "/permissions"]);
    pending.resolve(permissions(ask));
    await nextEvent();
    await nextEvent();
    assert.deepEqual(requests.slice(3), [session + "/keys/" + ask.id, session + "/permissions"]);
    assert.deepEqual(changes, [{lostAsk:true}]);
    assert.match(second.querySelector("#settings-key-status").textContent, /no longer active/);
    assert.equal(second.querySelector("#settings-key-list").children.length, 0);
});

test("Settings rechecks retained analysis inputs when the issuer revokes a key outside this browser", async context => {
    const doc = new FakeRasterControlDocument();
    const access = new CatalogAnalysisAccess();
    const allowed = {"eolab:license-access": {analyze: "key_required", allowed: {analyze: true}}};
    const item = {collection: "rasters", id: "forest", properties: allowed};
    const denied = {properties: {"eolab:license-access": {analyze: "key_required", allowed: {analyze: false}}}};
    const late = Promise.withResolvers();
    const lists = [permissions(folder), permissions(), new Response(null, {status:503}), permissions(folder)];
    const items = [late.promise, denied, denied, item];
    context.mock.method(globalThis, "fetch", async () => lists.shift());
    const changes = [];
    const settings = initializeBrowserKeySettings(doc, change => changes.push(change),
        () => access.refresh([item], async () => items.shift()));
    settings.setActive(true);
    await nextEvent();
    assert.equal(doc.querySelector("#settings-key-count").textContent, "1 active in this browser");
    settings.setActive(false);
    settings.setActive(true);
    await nextEvent();
    assert.equal(doc.querySelector("#settings-key-count").textContent, "0 active in this browser");
    assert.equal(access.choice(item).analysisRestriction, "Access key required for analysis");
    late.resolve(item);
    await nextEvent();
    assert.equal(access.choice(item).available, false);

    const details = doc.querySelector("#settings-access-keys");
    details.open = true;
    details.dispatchEvent(new Event("toggle"));
    await nextEvent();
    doc.querySelector("#settings-key-retry").click();
    await nextEvent();
    assert.deepEqual(access.choice(item), {});
    assert.deepEqual(changes, [], "Checking access must not announce a browser key edit");
});

test("Settings submits once, recognizes duplicates and discards pasted keys on cancel, collapse and exit", async context => {
    const doc = new FakeRasterControlDocument();
    const requests = [];
    context.mock.method(globalThis, "fetch", async (url, options) => {
        requests.push([url, options.body]);
        if (options.body === JSON.stringify({block:"incomplete"})) {
            return Response.json({detail:"Paste the complete EOLab catalog key."}, {status:403});
        }
        if (url === session) return Response.json({id:folder.id, group:folder.group_name});
        return requests.length === 1 ? permissions() : permissions(folder);
    });
    const settings = initializeBrowserKeySettings(doc, () => {});
    const details = doc.querySelector("#settings-access-keys");
    const status = doc.querySelector("#settings-key-status");
    const value = doc.querySelector("#settings-key-value");
    const form = doc.querySelector("#settings-key-form");
    const enter = doc.querySelector("#settings-key-enter");
    settings.setActive(true);
    await nextEvent();
    assert.match(status.textContent, /No active access keys/);
    for (const message of [/Key added/, /already active/]) {
        enter.click();
        assert.equal(doc.activeElement, value);
        value.value = "complete example block";
        form.dispatchEvent(new Event("submit"));
        assert.equal(value.value, "");
        assert.equal(enter.disabled, true);
        await nextEvent();
        assert.match(status.textContent, message);
        assert.equal(doc.querySelector("#settings-key-list").children.length, 1);
    }
    assert.deepEqual(requests[1], [session, JSON.stringify({block:"complete example block"})]);
    assert.equal(requests.length, 5);
    details.open = true;
    enter.click();
    value.value = "incomplete";
    form.dispatchEvent(new Event("submit"));
    await nextEvent();
    assert.match(status.textContent, /Paste the complete/);
    assert.equal(form.hidden, false);
    assert.equal(value.value, "");
    assert.equal(doc.querySelector("#settings-key-retry").hidden, true);
    assert.equal(doc.querySelector("#settings-key-list").children.length, 1);
    doc.querySelector("#settings-key-cancel").click();
    details.open = false;
    for (const close of [() => doc.querySelector("#settings-key-cancel").click(),
        () => details.dispatchEvent(new Event("toggle")), () => settings.setActive(false)]) {
        enter.click();
        value.value = "unsent";
        close();
        assert.equal(value.value, "");
        assert.ok(form.hidden);
    }
});

test("A late list cannot overwrite a removal, and an unconfirmed save offers a read-only retry", async context => {
    const doc = new FakeRasterControlDocument();
    const late = Promise.withResolvers();
    const replies = [late.promise, permissions(ask), permissions(ask), permissions(), Response.json({id:folder.id}),
        new Response(null, {status:503}), permissions(folder)];
    const requests = [];
    context.mock.method(globalThis, "fetch", async url => {
        requests.push(url);
        return replies.shift();
    });
    const settings = initializeBrowserKeySettings(doc, () => {});
    const list = doc.querySelector("#settings-key-list");
    const retry = doc.querySelector("#settings-key-retry");
    settings.setActive(true);
    await settings.refresh();
    list.querySelector("button").click();
    doc.querySelector("#settings-key-remove").click();
    await nextEvent();
    late.resolve(permissions(ask));
    await nextEvent();
    assert.equal(list.children.length, 0);
    doc.querySelector("#settings-key-enter").click();
    doc.querySelector("#settings-key-value").value = "example";
    doc.querySelector("#settings-key-form").dispatchEvent(new Event("submit"));
    await nextEvent();
    assert.equal(retry.hidden, false);
    assert.match(doc.querySelector("#settings-key-status").textContent, /Key accepted/);
    retry.click();
    await nextEvent();
    assert.equal(requests.at(-1), session + "/permissions");
    assert.equal(requests.filter(url => url === session).length, 1);
    assert.equal(list.querySelector("strong").textContent, "forest-cover");
    assert.equal(retry.hidden, true);
});

test("Failed removal preserves access and a confirmed removal still takes effect after closing Settings", async context => {
    const doc = new FakeRasterControlDocument();
    const changes = [];
    const pending = Promise.withResolvers();
    const replies = [permissions(ask), permissions(ask), Response.json({detail:"Try again."}, {status:503}),
        permissions(ask), pending.promise, permissions()];
    context.mock.method(globalThis, "fetch", async () => replies.shift());
    const settings = initializeBrowserKeySettings(doc, change => changes.push(change));
    const list = doc.querySelector("#settings-key-list");
    const remove = doc.querySelector("#settings-key-remove");
    settings.setActive(true);
    await nextEvent();
    list.querySelector("button").click();
    remove.click();
    await nextEvent();
    assert.equal(doc.querySelector("#settings-key-status").textContent, "Try again.");
    assert.equal(list.querySelector("strong").textContent, "AskEO");
    assert.deepEqual(changes, []);
    list.querySelector("button").click();
    remove.click();
    settings.setActive(false);
    const other = doc.querySelector("#open-settings");
    other.focus();
    pending.resolve(permissions());
    await nextEvent();
    assert.deepEqual(changes, [{lostAsk:true}]);
    assert.equal(doc.activeElement, other);
    settings.setActive(true);
    await nextEvent();
    assert.equal(doc.querySelector("#settings-key-count").textContent, "0 active in this browser");
});

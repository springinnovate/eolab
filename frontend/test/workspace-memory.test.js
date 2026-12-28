import assert from "node:assert/strict";
import test from "node:test";
import { SavedMapViewLocalStorage } from "../src/saved-map-view/local-storage.js";
import { bindWorkspaceMemory } from "../src/workspace-memory.js";

/**
 * @typedef {EventTarget & {open:boolean, hidden:boolean, checked:boolean, textContent:string,
 *   returnValue:string, showModal:()=>void, close:(value?:string)=>void,
 *   showPopover:()=>void, hidePopover:()=>void}} WorkspaceControl
 */

/**
 * Connect the real storage adapters to one tab's controls and a shared browser profile.
 * @param {Map<string,string>} data Values shared by tabs and subsequent visits.
 * @param {string} [blockedKey] Simulate a write denied by the browser.
 * @param {string} [slug] Shared map name, or omit to open the personal workspace.
 * @return {{workspace:ReturnType<typeof bindWorkspaceMemory>, reads:string[],
 *   browser:EventTarget & {navigator:{userActivation:{hasBeenActive:boolean}}},
 *   find:(selector:string)=>WorkspaceControl|null, opened:string[], question:WorkspaceControl,
 *   toggle:WorkspaceControl, change:(enabled:boolean)=>void}} Bound stores and controls for this tab.
 */
function openTab(data, blockedKey, slug) {
    const reads = [];
    const storage = {
        get length() { return data.size; },
        key: index => [...data.keys()][index] ?? null,
        getItem: key => { reads.push(key); return data.get(key) ?? null; },
        setItem: (key, value) => {
            if (key === blockedKey) throw new Error("Quota exceeded");
            data.set(key, value);
        },
        removeItem: key => data.delete(key),
    };
    const controls = new Map();
    /** Return an existing control or create a dialog or input for the requested selector.
     * @param {string} selector Selector used by the workspace controls.
     * @return {WorkspaceControl|null} Mock element or null if no dialog is open.
     */
    function find(selector) {
        if (selector === "dialog[open]") return [...controls.values()].find(control => control.open) ?? null;
        if (!controls.has(selector)) {
            const control = Object.assign(new EventTarget(), {
                open: false, hidden: true, checked: false, textContent: "", returnValue: "",
                showModal: () => { control.open = true; },
                close: (value = "") => {
                    control.returnValue = value;
                    control.open = false;
                    control.dispatchEvent(new Event("close"));
                },
                showPopover: () => { control.hidden = false; },
                hidePopover: () => { control.hidden = true; },
            });
            controls.set(selector, control);
        }
        return controls.get(selector);
    }
    const browser = Object.assign(new EventTarget(), {
        navigator: {userActivation: {hasBeenActive: true}}, setTimeout: () => 1, clearTimeout: () => {},
    });
    const stores = Object.fromEntries(["map", "panels", "fading", "placeSearch", "decision"].map(
        key => [key, new SavedMapViewLocalStorage(storage, key)]));
    stores.visitorMap = slug ? SavedMapViewLocalStorage.visitorLayers(slug, storage) : null;
    stores.clearVisitorMaps = () => SavedMapViewLocalStorage.clearVisitorLayers(storage);
    const opened = [];
    const workspace = bindWorkspaceMemory({querySelector: find, defaultView: browser}, stores, () => opened.push("settings"));
    const toggle = find("#remember-workspace");
    return {workspace, reads, browser, find, opened, question: find("#workspace-question"), toggle,
        change: enabled => {
            toggle.checked = enabled;
            toggle.dispatchEvent(new Event("change"));
        }};
}

test("only an explicit yes restores the current map and preferences across visits", () => {
    const data = new Map([["map", "old map"], ["fading", "old setting"]]);
    const {workspace, reads, browser, question, toggle, find, opened} = openTab(data);
    assert.equal(toggle.checked, false);
    for (const store of Object.values(workspace)) assert.equal(store.read(), null);
    assert.deepEqual(reads, ["decision"]);
    browser.navigator.userActivation.hasBeenActive = false;
    assert.equal(workspace.map.write("initial view"), false);
    assert.equal(question.open, false);
    browser.navigator.userActivation.hasBeenActive = true;
    workspace.panels.write("layers");
    workspace.placeSearch.write("hidden");
    workspace.fading.clear();
    assert.equal(workspace.map.write("view with styled layer"), false);
    assert.equal(question.open, true);
    find("#prompt-cookie-info").dispatchEvent(new Event("click"));
    assert.equal(find("#cookie-info").open, true);
    assert.equal(find("#cookie-settings").hidden, true);
    find("#cookie-info").close();
    assert.equal(question.open, true);
    assert.deepEqual(Object.fromEntries(data), {map: "old map", fading: "old setting"});
    question.close("yes");
    assert.equal(toggle.checked, true);
    assert.equal(find("#workspace-outcome").hidden, false);
    find("#review-workspace-choice").dispatchEvent(new Event("click"));
    assert.deepEqual(opened, ["settings"]);
    find("#settings-cookie-info").dispatchEvent(new Event("click"));
    assert.equal(find("#cookie-info").open, true);
    assert.equal(find("#cookie-settings").hidden, true);
    find("#cookie-info").close();
    assert.equal(toggle.checked, true);
    assert.deepEqual(opened, ["settings"]);
    assert.equal(data.has("fading"), false);
    assert.equal(workspace.fading.write("custom"), true);
    const next = openTab(data);
    assert.equal(next.toggle.checked, true);
    assert.equal(next.workspace.map.read(), "view with styled layer");
    assert.equal(next.workspace.panels.read(), "layers");
    assert.equal(next.workspace.placeSearch.read(), "hidden");
    assert.equal(next.workspace.fading.read(), "custom");
    assert.equal(next.workspace.map.write("updated"), true);
    assert.equal(next.question.open, false);
});

for (const response of ["no", ""]) {
    test(`declining or dismissing the question (${response || "Escape"}) remembers only the refusal`, () => {
        const data = new Map([["map", "old"], ["drawings", "private"], ["runs", "recovery"]]);
        const first = openTab(data);
        first.workspace.map.write("current");
        first.question.close(response);
        assert.match(first.find("#workspace-result").textContent, /Personal drawings .*reopen/i);
        assert.equal(first.toggle.checked, false);
        const next = openTab(data);
        assert.equal(next.workspace.map.write("new"), false);
        assert.equal(next.question.open, false);
        assert.deepEqual(Object.fromEntries(data), {decision: "no", drawings: "private", runs: "recovery"});
        next.find("#version-cookie-info").dispatchEvent(new Event("click"));
        assert.equal(next.find("#cookie-settings").hidden, false);
        next.find("#cookie-settings").dispatchEvent(new Event("click"));
        assert.equal(next.find("#cookie-info").open, false);
        assert.deepEqual(next.opened, ["settings"]);
        next.change(true);
        assert.equal(data.get("map"), "new");
    });
}

test("one workspace choice keeps each shared link separate from other links and the personal map", () => {
    const data = new Map([["runs", "recovery"]]);
    const first = openTab(data, undefined, "survey");
    assert.deepEqual(Object.keys(first.workspace), ["map"]);
    assert.equal(first.workspace.map.read(), null);
    assert.equal(first.question.open, false);
    assert.equal(first.workspace.map.write("roads"), false);
    assert.equal(first.question.open, true);
    assert.match(first.find("#workspace-summary").textContent, /each shared map/);
    assert.equal(data.size, 1);
    first.question.close("yes");
    const personal = openTab(data);
    assert.equal(personal.toggle.checked, true);
    assert.equal(personal.workspace.map.read(), null);
    personal.workspace.map.write("personal map");
    personal.workspace.panels.write("personal layout");
    const other = openTab(data, undefined, "rain");
    assert.equal(other.workspace.map.read(), null);
    assert.ok(other.workspace.map.write("rainfall"));
    assert.equal(other.question.open, false);
    const next = openTab(data, undefined, "survey");
    assert.equal(next.workspace.map.read(), "roads");
    next.workspace.map.clear();
    assert.equal(openTab(data, undefined, "survey").workspace.map.read(), null);
    assert.equal(other.workspace.map.read(), "rainfall");
    assert.equal(personal.workspace.map.read(), "personal map");
    assert.equal(personal.workspace.panels.read(), "personal layout");
    next.workspace.map.write("rivers");
    personal.change(false);
    assert.equal(next.workspace.map.write("pending save"), false);
    assert.deepEqual(Object.fromEntries(data), {decision: "no", runs: "recovery"});
    assert.equal(openTab(data, undefined, "rain").workspace.map.read(), null);
});

test("withdrawal stops pending writes in both tabs before the storage event arrives", () => {
    const data = new Map([["decision", "yes"], ["map", "saved"], ["panels", "layers"], ["fading", "on"],
        ["placeSearch", "shown"], ["drawing", "independent"]]);
    const first = openTab(data);
    const second = openTab(data);
    assert.equal(first.workspace.map.read(), "saved");
    first.change(false);
    assert.match(first.find("#workspace-effect").textContent, /Saved copy removed/);
    assert.match(first.find("#workspace-effect").textContent, /Personal drawings .*reopen/i);
    assert.equal(first.workspace.map.write("delayed"), false);
    assert.equal(second.workspace.map.write("other tab"), false);
    second.browser.dispatchEvent(Object.assign(new Event("storage"), {key: "decision"}));
    assert.equal(second.toggle.checked, false);
    assert.deepEqual(Object.fromEntries(data), {decision: "no", drawing: "independent"});
    first.change(true);
    assert.equal(data.get("map"), "delayed");
});

test("a choice made in another tab dismisses the prompt without overwriting the answer", () => {
    const data = new Map();
    const first = openTab(data);
    const second = openTab(data);
    first.workspace.map.write("unsaved");
    second.workspace.map.write("chosen");
    second.question.close("yes");
    first.browser.dispatchEvent(Object.assign(new Event("storage"), {key: "decision"}));
    assert.equal(first.question.open, false);
    assert.equal(first.toggle.checked, true);
    assert.equal(data.get("map"), "chosen");
    data.clear();
    first.browser.dispatchEvent(Object.assign(new Event("storage"), {key: null}));
    assert.equal(first.toggle.checked, false);
    assert.equal(first.workspace.map.write("after clearing site data"), false);
    assert.equal(data.size, 0);
});

test("blocked or full storage never confirms a partial opt-in", () => {
    for (const blockedKey of ["decision", "fading"]) {
        const data = new Map();
        const tab = openTab(data, blockedKey);
        tab.workspace.map.write("view");
        tab.workspace.fading.write("on");
        tab.question.close("yes");
        assert.equal(tab.toggle.checked, false);
        assert.match(tab.find("#workspace-result").textContent, /storage settings/);
        assert.equal(data.has("map"), false);
        assert.equal(tab.workspace.map.write("still usable"), false);
        assert.equal(tab.question.open, false);
    }
});

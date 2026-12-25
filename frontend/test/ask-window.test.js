import assert from "node:assert/strict";
import {initializeCatalogPaneControls} from "../src/catalog-pane-controller.js";
import test from "node:test";
import {setImmediate as nextEvent} from "node:timers/promises";
import {initializeAskPanel} from "../src/ask-panel.js";
import {initializeAskWindow} from "../src/ask-window.js";
import {FakeRasterControlDocument} from "../test-support/raster/fake-controls-document.js";


test("AskEO takes the tool slot, keeps drafts on Back and only closes on explicit dismissal", () => {
    const doc = new FakeRasterControlDocument();
    const get = id => doc.querySelector("#" + id);
    const panel = get("ask-eolab-page"), launcher = get("open-ask-eolab");
    const restore = get("ask-restore"), question = get("ask-question");
    const back = get("ask-back-tools"), minimize = get("ask-minimize"), size = get("ask-size");
    restore.hidden = true;
    panel.append(back, size, minimize, question, get("ask-close"));
    const changes = [];
    const controls = initializeAskWindow(doc, {
        onLaunch:() => changes.push("hide tools"),
        onBack:() => { changes.push("show tools"); launcher.focus(); },
        onActiveChange:open => changes.push(open), returnFocus:() => launcher.focus(),
    });
    launcher.click();
    assert.deepEqual(changes, ["hide tools",true]);
    assert.equal(panel.matches(":popover-open"), true);
    assert.equal(launcher.getAttribute("aria-expanded"), "true");
    assert.equal(doc.activeElement, back);
    question.value = "How many layers?";
    size.click();
    assert.equal(size.dataset.expanded, "true");
    back.click();
    assert.equal(panel.matches(":popover-open"), false);
    assert.equal(restore.hidden, false);
    assert.equal(doc.activeElement, launcher);
    assert.deepEqual(changes, ["hide tools",true,"show tools"]);
    launcher.click();
    assert.equal(restore.hidden, true);
    assert.equal(doc.activeElement, question);
    assert.equal(question.value, "How many layers?");
    assert.equal(size.dataset.expanded, "true");
    minimize.click();
    assert.equal(doc.activeElement, restore);
    assert.equal(launcher.getAttribute("aria-expanded"), "false");
    restore.click();
    assert.equal(doc.activeElement, minimize);
    size.click();
    assert.equal(size.getAttribute("aria-label"), "Expand AskEO");

    const sharing = get("ask-sharing");
    sharing.open = true;
    panel.dispatchEvent(Object.assign(new Event("keydown"), {key:"Escape"}));
    assert.equal(sharing.open, false);
    assert.equal(panel.matches(":popover-open"), true);
    panel.dispatchEvent(Object.assign(new Event("keydown"), {key:"Escape"}));
    assert.equal(doc.activeElement, launcher);
    assert.equal(restore.hidden, true);
    assert.equal(controls.restore(), false);
    assert.deepEqual(changes, ["hide tools",true,"show tools","hide tools","hide tools",false]);
    launcher.click();
    const recommendation = doc.createElement("button");
    panel.append(recommendation);
    // Opening the tool can minimize the reader before the recommendation receives confirmation.
    controls.minimize();
    assert.equal(restore.hidden, false);
    controls.minimizeForMap(recommendation);
    restore.click();
    assert.equal(doc.activeElement, recommendation);
    assert.equal(question.value, "How many layers?");
    size.click();
    controls.minimizeForMap(recommendation);
    assert.equal(panel.matches(":popover-open"), false);
    assert.equal(restore.hidden, false);
    launcher.click();
    assert.equal(doc.activeElement, recommendation);
    assert.equal(size.dataset.expanded, "true");
    controls.minimizeForMap(recommendation);
    recommendation.remove();
    restore.click();
    assert.equal(doc.activeElement, minimize);
    controls.minimize();
    controls.close();
    assert.equal(restore.hidden, true);
    controls.destroy();
    launcher.click();
    assert.equal(panel.matches(":popover-open"), false);
});

test("a cited dataset keeps AskEO available and Back returns to the same source even after minimizing", () => {
    const doc = new FakeRasterControlDocument();
    const get = id => doc.querySelector("#" + id);
    const panel = get("ask-eolab-page"), citation = doc.createElement("button");
    citation.isConnected = true;
    get("catalog-item-inspector").hidden = get("ask-restore").hidden = true;
    panel.append(citation);
    const controls = initializeAskWindow(doc, {
        onLaunch:() => {}, onBack:() => {}, onActiveChange:() => {}, returnFocus:() => {},
    });
    const details = initializeCatalogPaneControls(doc, () => {}, () => {});
    get("open-ask-eolab").click();
    for (const action of ["stay", "minimize", "close"]) {
        details.showInspector({
            title:"Rainfall", context:"Dataset details", content:doc.createElement("div"), destination:"AskEO",
            opener:() => controls.restore() ? citation : null,
        });
        assert.equal(doc.activeElement, get("catalog-inspector-heading"));
        assert.equal(panel.matches(":popover-open"), true);
        if (action === "minimize") get("ask-minimize").click();
        if (action === "close") controls.close();
        get("catalog-details-back").click();
        assert.equal(panel.matches(":popover-open"), action !== "close");
        assert.equal(get("ask-restore").hidden, true);
        if (action !== "close") assert.equal(doc.activeElement, citation);
    }
    controls.destroy();
});

test("sending a question keeps the user's chosen reading width", async () => {
    const doc = new FakeRasterControlDocument();
    const get = id => doc.querySelector("#" + id);
    const size = get("ask-size");
    get("ask-restore").hidden = true;
    const panel = initializeAskPanel(doc, {
        workspace: () => ({layers:[]}),
        request: async url => url.endsWith("/status") ? Response.json({enabled:true,authorized:true}) :
            new Response(JSON.stringify({type:"done",answer:"Use the rainfall layer.",references:[]}) + "\n"),
    });
    const controls = initializeAskWindow(doc, {
        onBack:() => {}, onLaunch:() => {}, onActiveChange:panel.setActive, returnFocus:() => {},
    });
    get("open-ask-eolab").click();
    await nextEvent();
    /** Submit the draft through the same form that handles Enter and Send question.
     * @param {string} text Draft question, including any whitespace.
     * @returns {void}
     */
    function submit(text) {
        get("ask-question").value = text;
        get("ask-form").dispatchEvent(new Event("submit", {cancelable:true}));
    }
    submit("Where did it rain?");
    assert.equal(doc.activeElement, get("ask-question"));
    await nextEvent();
    assert.notEqual(size.dataset.expanded, "true");
    size.click();
    submit("Which month?");
    await nextEvent();
    get("ask-minimize").click();
    get("ask-restore").click();
    assert.equal(size.dataset.expanded, "true");
    controls.destroy();
    panel.destroy();
});

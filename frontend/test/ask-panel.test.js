import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import test from "node:test";
import {setImmediate as nextEvent} from "node:timers/promises";
import {initializeAskPanel} from "../src/ask-panel.js";
import {initializeCatalogKeyForm} from "../src/catalog-key-form.js";
import {FakeRasterControlDocument} from "../test-support/raster/fake-controls-document.js";

test("Ask opens with guidance and separate controls for sending and resizing", async () => {
    const markup = await readFile(new URL("../index.html", import.meta.url), "utf8");
    const greeting = markup.match(/<div id="ask-greeting"[^>]*>([\s\S]*?)<\/div>/)?.[1];
    assert.ok(greeting?.trim());
    assert.doesNotMatch(greeting, /<button\b/);
    const send = markup.match(/<button id="ask-send"[\s\S]*?<\/button>/)?.[0];
    assert.match(send, /type="submit"/);
    assert.match(send, /aria-label="Send question"/);
    assert.match(send, /<svg aria-hidden="true"/);
    assert.match(markup, /<button id="ask-resize" type="button"[^>]*aria-label="Resize [^"]*arrow keys"/);
});

/** Exercise the real key form and panel against deterministic same-origin replies.
 * @param {import("node:test").TestContext} context Restore the session transport after the test.
 * @return {Promise<void>}
 */
async function exerciseConversation(context) {
    const doc = new FakeRasterControlDocument();
    const get = id => doc.querySelector("#" + id);
    const submitted = [], opened = [], mapActions = [];
    let action = "add";
    let hasKey = false, exhausted = false;
    context.mock.method(globalThis, "fetch", async (url, options) => {
        if (url.endsWith("/permissions")) return Response.json({groups:[],ask_enabled:hasKey});
        assert.equal(url, "/api/catalog/access-session");
        assert.deepEqual(JSON.parse(options.body), {block:"Ask key"});
        hasKey = true;
        return Response.json({group:null});
    });
    const ref = {kind:"dataset",collection:"water",id:"rain-17",title:"Rainfall"};
    const tool = {kind:"browser",id:"point",title:"Inspect a point"};
    const model = {kind:"model",id:"raster-calculator",version:"1.0.0",title:"Raster calculator"};
    const workspace = {layers:["Rainfall"],area:null,catalog:true,histogram:true,inspect_point:true,run_models:true,model_ids:null};
    const panel = initializeAskPanel(doc, {
        workspace: () => workspace,
        unlock: initializeCatalogKeyForm(doc, () => panel.refreshAccess()),
        datasetAction: () => action,
        openReference: async (selected, button, requested) => {
            if (requested === "open") opened.push(selected);
            else {
                mapActions.push([selected, requested]);
                action = "reveal";
            }
        },
        request: async (url, options) => {
            if (url.endsWith("/status")) return Response.json({enabled:true,authorized:hasKey});
            submitted.push(JSON.parse(options.body));
            if (exhausted) return Response.json({detail:"Today's allowance is used."},{status:429});
            return new Response(JSON.stringify({type:"done",answer:"Rainfall <b>mm</b> [1]",references:[ref,tool,model]}) + "\n");
        },
    });
    panel.setActive(true);
    await nextEvent();
    assert.ok(get("ask-form").hidden);
    get("ask-unlock").click();
    await nextEvent();
    assert.ok(get("catalog-key-dialog").open);
    get("catalog-key-value").value = "Ask key";
    get("catalog-key-form").dispatchEvent(new Event("submit",{cancelable:true}));
    await nextEvent();
    assert.equal(get("ask-form").hidden, false);
    assert.equal(get("catalog-key-dialog").open, false);
    assert.equal(get("catalog-key-value").value, "");
    assert.equal(doc.activeElement, get("ask-question"));
    assert.equal(submitted.length, 0);
    get("ask-question").value = "Find rainfall.";
    get("ask-form").dispatchEvent(new Event("submit",{cancelable:true}));
    await nextEvent();
    assert.deepEqual(submitted[0],{question:"Find rainfall.",history:[],workspace});
    const reply = get("ask-transcript").children[1];
    const paragraph = reply.querySelector("p");
    assert.equal(paragraph.querySelector("b"), null);
    assert.equal(paragraph.querySelector("sup")?.textContent, "[1]");
    assert.equal(paragraph.children.map(child => child.textContent).join(""), "Rainfall <b>mm</b> [1]");
    const rows = reply.children.slice(2);
    assert.deepEqual(rows.map(row => row.firstElementChild?.textContent), ["[1]", "[2]", "[3]"]);
    const [catalog, map] = rows[0].querySelectorAll("button");
    assert.equal(catalog.textContent, "Rainfall");
    assert.equal(catalog.getAttribute("aria-label"), "View in Catalog — Rainfall");
    assert.equal(map.textContent, "Add to map");
    assert.match(map.getAttribute("aria-label"), /Rainfall/);
    map.click();
    map.click();
    assert.equal(map.textContent, "Adding…");
    await nextEvent();
    assert.deepEqual(mapActions, [[ref, "add"]]);
    assert.deepEqual(opened, []);
    assert.equal(map.textContent, "On map");
    map.click();
    await nextEvent();
    assert.deepEqual(mapActions, [[ref, "add"], [ref, "reveal"]]);
    catalog.click();
    await nextEvent();
    assert.deepEqual(opened,[ref]);
    assert.equal(mapActions.length, 2);
    action = "add";
    panel.refreshDatasets();
    assert.equal(map.textContent, "Add to map");
    action = "on-map";
    panel.refreshDatasets();
    assert.equal(map.textContent, "On map");
    map.click();
    assert.equal(mapActions.length, 2);
    action = null;
    panel.refreshDatasets();
    assert.ok(map.hidden);
    assert.ok(!catalog.hidden);
    for (const [row, reference] of [[rows[1], tool], [rows[2], model]]) {
        const buttons = row.querySelectorAll("button");
        assert.equal(buttons.length, 1);
        assert.equal(buttons[0].getAttribute("aria-label"), "Open " + reference.title);
        assert.deepEqual(buttons[0].children.map(child => child.textContent), [reference.title, "Open"]);
        buttons[0].click();
    }
    await nextEvent();
    assert.deepEqual(opened, [ref,tool,model]);
    panel.setActive(false); panel.setActive(true); await nextEvent();
    exhausted = true;
    get("ask-question").value = "How about next year?";
    get("ask-form").dispatchEvent(new Event("submit",{cancelable:true}));
    await nextEvent();
    assert.equal(submitted[1].history.length,2);
    assert.equal(get("ask-status").textContent,"Today's allowance is used.");
    assert.equal(get("ask-question").value,"How about next year?");
    assert.equal(get("ask-transcript").children.length,2);
    assert.equal(get("ask-question").readOnly, false);
    assert.equal(get("ask-send").disabled, false);
    exhausted = false;
    get("ask-form").dispatchEvent(new Event("submit",{cancelable:true}));
    await nextEvent();
    assert.deepEqual(submitted[2], submitted[1]);
    assert.equal(get("ask-question").value,"");
    panel.destroy();
}

test("unlock, follow a source and preserve conversation and failed question", exerciseConversation);

test("show formatted text before the final reply and keep interrupted turns out of history", async () => {
    const doc = new FakeRasterControlDocument();
    const get = id => doc.querySelector("#" + id);
    const submissions = [];
    /** @type {ReadableStreamDefaultController<Uint8Array>} */
    let writer;
    const panel = initializeAskPanel(doc, {
        workspace: () => ({layers:[]}),
        unlock: async () => {},
        request: async (url, options) => {
            if (url.endsWith("/status")) return Response.json({enabled:true,authorized:true});
            submissions.push(JSON.parse(options.body));
            return new Response(new ReadableStream({start:controller => {writer = controller;}}));
        },
    });
    panel.setActive(true);
    await nextEvent();
    const ask = get("ask-form");
    get("ask-question").value = "What is **biomass**?";
    ask.dispatchEvent(new Event("submit", {cancelable:true}));
    await nextEvent();
    const bytes = new TextEncoder().encode('{"type":"delta","text":"See **café**"}\n');
    const cut = bytes.indexOf(0xc3) + 1;
    writer.enqueue(bytes.slice(0,cut));
    writer.enqueue(bytes.slice(cut));
    await nextEvent();
    const transcript = get("ask-transcript");
    assert.equal(transcript.querySelector("strong")?.textContent, "café");
    assert.equal(transcript.children[0].querySelector("p").textContent, "What is **biomass**?");
    writer.enqueue(new TextEncoder().encode('{"type":"reset"}\n{"type":"delta","text":"**Results**"}\n'));
    await nextEvent();
    assert.equal(transcript.querySelector("strong").textContent, "Results");
    writer.close();
    await nextEvent();
    assert.equal(transcript.children.length,0);
    assert.equal(get("ask-question").value, "What is **biomass**?");
    ask.dispatchEvent(new Event("submit", {cancelable:true}));
    await nextEvent();
    assert.deepEqual(submissions[1].history,[]);
    writer.enqueue(new TextEncoder().encode('{"type":"delta","text":"Checking"}\n{"type":"error","status":429,"detail":"Try again in one minute."}\n'));
    writer.close();
    await nextEvent();
    assert.equal(get("ask-status").textContent, "Try again in one minute.");
    assert.equal(get("ask-question").value, "What is **biomass**?");
    assert.equal(get("ask-question").readOnly, false);
    assert.equal(transcript.children.length, 0);
    ask.dispatchEvent(new Event("submit", {cancelable:true}));
    await nextEvent();
    assert.deepEqual(submissions[2], submissions[1]);
    writer.enqueue(new TextEncoder().encode('{"type":"done","answer":"Try **again**","references":[]}\n'));
    writer.close();
    await nextEvent();
    assert.equal(transcript.querySelector("strong").textContent, "again");
    get("ask-question").value = "One more question";
    ask.dispatchEvent(new Event("submit", {cancelable:true}));
    await nextEvent();
    writer.enqueue(new TextEncoder().encode('{"type":"delta","text":"Still checking"}\n{"type":"error","status":403,"detail":"Enter your key."}\n'));
    writer.close();
    await nextEvent();
    assert.equal(get("ask-status").textContent,"Enter your key.");
    assert.equal(get("ask-unlock").hidden,false);
    assert.equal(ask.hidden,true);
    assert.equal(get("ask-index").textContent,"Answer 1 of 1");
    assert.equal(transcript.children.length,2);
    panel.destroy();
});

test("Ask explains a folder-only grant and accepts another key without losing folder access", async context => {
    const doc = new FakeRasterControlDocument();
    const get = id => doc.querySelector("#" + id);
    const groups = [];
    let ask = false;
    context.mock.method(globalThis, "fetch", async (url, options) => {
        if (url.endsWith("/status")) return Response.json({enabled:true,authorized:ask});
        if (url.endsWith("/permissions")) return Response.json({groups,ask_enabled:ask});
        const {block} = JSON.parse(options.body);
        if (block === "Folder key") groups.push("basins");
        if (block === "Ask key") ask = true;
        return Response.json({group:ask ? null : "basins"});
    });
    const panel = initializeAskPanel(doc, {
        unlock:initializeCatalogKeyForm(doc, () => panel.refreshAccess()),
        datasetAction:() => null,
        workspace:() => ({}), openReference:async () => {},
    });
    panel.setActive(true);
    await nextEvent();
    get("ask-unlock").click();
    await nextEvent();
    get("catalog-key-value").value = "Folder key";
    get("catalog-key-form").dispatchEvent(new Event("submit",{cancelable:true}));
    await nextEvent();
    assert.equal(get("catalog-key-dialog").open, true);
    assert.equal(get("ask-form").hidden, true);
    assert.equal(get("catalog-key-value").value, "");
    assert.match(get("catalog-key-groups").textContent, /basins/);
    assert.match(get("catalog-key-status").textContent, /does not include Ask EOLab/);
    assert.equal(doc.activeElement, get("catalog-key-value"));
    get("catalog-key-value").value = "Ask key";
    get("catalog-key-form").dispatchEvent(new Event("submit",{cancelable:true}));
    await nextEvent();
    assert.equal(get("catalog-key-dialog").open, false);
    assert.equal(doc.activeElement, get("ask-question"));
    get("catalog-key-open").click();
    await nextEvent();
    assert.match(get("catalog-key-groups").textContent, /basins, Ask EOLab/);
    panel.destroy();
});

test("a late Ask check cannot dismiss a reopened Catalog dialog or move focus", async context => {
    const doc = new FakeRasterControlDocument();
    const get = id => doc.querySelector("#" + id);
    const check = Promise.withResolvers();
    let ask = false;
    context.mock.method(globalThis, "fetch", async (url, options) => {
        if (url.endsWith("/permissions")) return Response.json({groups:[],ask_enabled:ask});
        ask = options.method === "POST";
        return Response.json({group:null});
    });
    const open = initializeCatalogKeyForm(doc, () => check.promise);
    await open(() => get("ask-question").focus());
    get("catalog-key-value").value = "Ask key";
    get("catalog-key-form").dispatchEvent(new Event("submit",{cancelable:true}));
    await nextEvent();
    assert.doesNotMatch(get("catalog-key-status").textContent, /remembered/);
    get("catalog-key-close").click();
    get("catalog-key-open").click();
    get("catalog-key-value").value = "Next key";
    check.resolve({enabled:true,authorized:true});
    await nextEvent();
    assert.equal(get("catalog-key-dialog").open, true);
    assert.equal(doc.activeElement, get("catalog-key-value"));
    assert.equal(get("catalog-key-value").value, "Next key");
    get("catalog-key-form").dispatchEvent(new Event("submit",{cancelable:true}));
    await nextEvent();
    assert.match(get("catalog-key-status").textContent, /Access saved/);
    assert.equal(get("catalog-key-dialog").open, true);
    get("catalog-key-forget").click();
    await nextEvent();
    assert.equal(get("catalog-key-forget").hidden, true);
    assert.equal(get("catalog-key-status").textContent, "Access keys forgotten in this browser.");
});

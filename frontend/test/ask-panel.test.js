import assert from "node:assert/strict";
import test from "node:test";
import {setImmediate as nextEvent} from "node:timers/promises";
import {initializeAskPanel} from "../src/ask-panel.js";
import {FakeRasterControlDocument} from "../test-support/raster/fake-controls-document.js";

/** Exercise the real panel against deterministic same-origin replies. @return {Promise<void>} */
async function exerciseConversation() {
    const doc = new FakeRasterControlDocument();
    const get = id => doc.querySelector("#" + id);
    const submitted = [], opened = [], mapActions = [];
    let action = "add";
    let hasKey = false, exhausted = false;
    const ref = {kind:"dataset",collection:"water",id:"rain-17",title:"Rainfall"};
    const tool = {kind:"browser",id:"point",title:"Inspect a point"};
    const workspace = {layers:["Rainfall"],area:null,catalog:true,histogram:true,inspect_point:true,run_models:true,model_ids:null};
    const panel = initializeAskPanel(doc, {
        workspace: () => workspace,
        unlock: async () => { hasKey = true; await panel.refreshAccess(); },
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
            return new Response(JSON.stringify({type:"done",answer:"Rainfall <b>mm</b> [1]",references:[ref,tool]}) + "\n");
        },
    });
    panel.setActive(true);
    await nextEvent();
    assert.ok(get("ask-form").hidden);
    get("ask-unlock").click();
    await nextEvent();
    assert.equal(get("ask-form").hidden, false);
    get("ask-question").value = "Find rainfall.";
    get("ask-form").dispatchEvent(new Event("submit",{cancelable:true}));
    await nextEvent();
    assert.deepEqual(submitted[0],{question:"Find rainfall.",history:[],workspace});
    const reply = get("ask-transcript").children[1];
    assert.equal(reply.querySelector("p").textContent,"Rainfall <b>mm</b> [1]");
    assert.equal(reply.querySelector("p").children.length,0);
    const controls = reply.children[2].querySelectorAll("button");
    assert.deepEqual(controls.map(button => button.textContent), ["Add to map", "View in Catalog"]);
    const [map, catalog] = controls;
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
    reply.children[3].click();
    await nextEvent();
    assert.deepEqual(opened, [ref,tool]);
    panel.setActive(false); panel.setActive(true); await nextEvent();
    exhausted = true;
    get("ask-question").value = "How about next year?";
    get("ask-form").dispatchEvent(new Event("submit",{cancelable:true}));
    await nextEvent();
    assert.equal(submitted[1].history.length,2);
    assert.equal(get("ask-status").textContent,"Today's allowance is used.");
    assert.equal(get("ask-question").value,"How about next year?");
    assert.equal(get("ask-transcript").children.length,2);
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

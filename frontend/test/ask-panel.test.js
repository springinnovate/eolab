import assert from "node:assert/strict";
import test from "node:test";
import {setImmediate as nextEvent} from "node:timers/promises";
import {initializeAskPanel} from "../src/ask-panel.js";
import {FakeRasterControlDocument} from "../test-support/raster/fake-controls-document.js";

/** Exercise the real panel against deterministic same-origin replies. @return {Promise<void>} */
async function exerciseConversation() {
    const doc = new FakeRasterControlDocument();
    const get = id => doc.querySelector("#" + id);
    const submitted = [], opened = [];
    let hasKey = false, exhausted = false;
    const ref = {kind:"dataset",collection:"water",id:"rain-17",title:"Rainfall"};
    const workspace = {layers:["Rainfall"],area:null,catalog:true,histogram:true,inspect_point:true,run_models:true,model_ids:null};
    const panel = initializeAskPanel(doc, {
        workspace: () => workspace,
        unlock: async () => { hasKey = true; await panel.refreshAccess(); },
        openReference: async selected => { opened.push(selected); },
        request: async (url, options) => {
            if (url.endsWith("/status")) return Response.json({enabled:true,authorized:hasKey});
            submitted.push(JSON.parse(options.body));
            if (exhausted) return Response.json({detail:"Today's allowance is used."},{status:429});
            return Response.json({answer:"Rainfall <b>mm</b> [1]",references:[ref]});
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
    assert.equal(reply.children[1].textContent,"Rainfall <b>mm</b> [1]");
    assert.equal(reply.children[1].children.length,0);
    reply.children[2].click();
    await nextEvent();
    assert.deepEqual(opened,[ref]);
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

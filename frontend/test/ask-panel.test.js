import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import test from "node:test";
import {setImmediate as nextEvent} from "node:timers/promises";
import {MapToolDirectory} from "../src/map-tool-directory.js";
import {initializeAskPanel} from "../src/ask-panel.js";
import {initializeCatalogKeyForm} from "../src/catalog-key-form.js";
import {redeemCatalogKey} from "../src/catalog-access-client.js";
import {FakeRasterControlDocument} from "../test-support/raster/fake-controls-document.js";

/** Match local controls against simulated directory responses.
 * @param {{id:string,name:string,instruction?:string}[]} [tools] Public command descriptions.
 * @returns {MapToolDirectory} Directory containing the controls offered in these examples.
 */
function workbenchTools(tools = [
    {id:"point", name:"Inspect point"},
    {id:"histogram-placement", name:"Raster histogram"},
    {id:"heat-map", name:"Heat map", instruction:"This can temporarily replace the map."},
    {id:"lasso", name:"Lasso features"},
    {id:"raster-statistics", name:"Raster statistics", instruction:"A previous sample may resume."},
    {id:"vector-statistics", name:"Vector layer statistics", instruction:"Reads the entire layer, including filtered-out features."},
]) {
    const modes = {point:"pixel", "histogram-placement":"box", lasso:"lasso"};
    const buttons = tools.map(({id}) => ({dataset:{mapTool:id, taskMode:modes[id]}, isConnected:true}));
    return new MapToolDirectory({querySelectorAll:() => buttons}, () => true, async () => Response.json({tools}));
}

/** Represent one example key per folder and a separate AskEO key when enabled.
 * @param {string[]} groups Accessible folders.
 * @param {boolean} ask Whether this browser has the AskEO key.
 * @returns {import("../src/catalog-access-client.js").BrowserKeyAccess} Active key permissions.
 */
function browserAccess(groups, ask) {
    const keys = groups.map(group => ({id:group, group_name:group, ask_enabled:false, expires_at:null}));
    if (ask) keys.push({id:"ask", group_name:null, ask_enabled:true, expires_at:null});
    return {groups, ask_enabled:ask, keys};
}

test("AskEO presents examples and a sharing disclosure before Send, with a route back to tools", async () => {
    const markup = await readFile(new URL("../index.html", import.meta.url), "utf8");
    const launcher = markup.match(/<button id="open-ask-eolab"[\s\S]*?<\/button>/)?.[0];
    assert.match(launcher, /<strong>AskEO<\/strong>/);
    const header = markup.match(/<header[^>]*>\s*<button[^>]*id="ask-back-tools"[\s\S]*?<\/header>/)?.[0];
    assert.match(header, /<h2 id="ask-eolab-heading"[^>]*>AskEO<\/h2>/);
    assert.match(header, /id="ask-manage-keys"[^>]*aria-label="Manage access keys"[\s\S]*id="ask-size"[\s\S]*id="ask-minimize"/);
    assert.match(markup, /id="ask-unlock"[^>]*>Enter access key<\/button>/);
    const jumps = markup.match(/id="ask-edge-nav"[^>]*>([\s\S]*?)<\/div>/)?.[1];
    assert.match(jumps, /id="ask-start"[\s\S]*>Jump to start of answer<\/span>/);
    assert.match(jumps, /id="ask-end"[\s\S]*>Jump to end of answer<\/span>/);
    assert.match(markup, /id="catalog-key-title">AskEO access<\/h2>/);
    const greeting = markup.match(/<div id="ask-greeting"[^>]*>([\s\S]*?)<\/div>/)?.[1];
    assert.match(greeting, /<h3[^>]*>What would you like to map, measure, or compare\?<\/h3>/);
    assert.equal(greeting.match(/<button[^>]*data-ask-example[^>]*>/g).length, 2);
    const form = markup.match(/<form id="ask-form"[\s\S]*?<\/form>/)?.[0];
    assert.match(form, /<details id="ask-sharing"[\s\S]*?What’s shared with OpenAI[\s\S]*?id="ask-sharing-summary"[\s\S]*?id="ask-sharing-details"/);
    const send = markup.match(/<button id="ask-send"[\s\S]*?<\/button>/)?.[0];
    assert.match(send, /type="submit"/);
    assert.match(send, /aria-label="Send question"/);
    assert.match(send, /<svg aria-hidden="true"/);
});

/** Collect the rendered paragraphs and layer names from the fake document.
 * @param {import("../test-support/raster/fake-controls-document.js").FakeRasterControlElement} node Disclosure or child.
 * @returns {string} Text in reading order, including labels.
 */
function sharingText(node) {
    return [node.textContent, ...node.children.map(sharingText)].join(" ");
}

test("examples only fill the draft and the sharing preview follows the exact submitted map", async context => {
    const doc = new FakeRasterControlDocument();
    const get = id => doc.querySelector("#" + id);
    const example = get("heat-example"), second = get("flood-example");
    for (const button of [example, second]) button.setAttribute("data-ask-example", "");
    example.textContent = "What can I compare?";
    second.textContent = "Which flood datasets cover this area?";
    const question = get("ask-question"), sharing = get("ask-sharing");
    const summary = get("ask-sharing-summary"), details = get("ask-sharing-details");
    const sent = [], reply = Promise.withResolvers();
    let current = {layers:["Heat <b>index</b>", "Clouds"], area:"Visible map area (west, south, east, north) 5, 0, 10, 8",
        catalog:true, run_models:true, model_ids:[],
        map_tool_ids:["histogram-placement","heat-map","lasso","raster-statistics","vector-statistics"]};
    let authorized = true;
    const panel = initializeAskPanel(doc, {
        mapTools:workbenchTools(),
        workspace: () => current,
        request: async (url, options) => {
            if (url.endsWith("/status")) return Response.json({enabled:true,authorized});
            sent.push(JSON.parse(options.body));
            return reply.promise;
        },
    });
    context.after(() => panel.destroy());
    get("ask-back-tools").focus();
    panel.setActive(true);
    await nextEvent();
    assert.equal(doc.activeElement, question);
    question.value = "My draft";
    question.dispatchEvent(new Event("input"));
    assert.ok(example.hidden && second.hidden);
    second.click();
    assert.equal(question.value, "My draft");
    question.value = "";
    question.dispatchEvent(new Event("input"));
    assert.ok(!example.hidden && !second.hidden);
    example.click();
    assert.equal(question.value, example.textContent);
    assert.ok(example.hidden && second.hidden);
    assert.equal(doc.activeElement, question);
    assert.deepEqual(sent, []);
    assert.match(summary.textContent, /2 layers/);
    await toggle(sharing);
    assert.match(sharingText(details), /OpenAI/);
    assert.ok(sharingText(details).includes(current.area));
    assert.deepEqual(details.querySelectorAll("li").map(item => item.textContent), current.layers);
    assert.equal(details.querySelector("b"), null);
    assert.match(sharingText(details), /Catalog.*Raster histogram/);
    assert.match(sharingText(details), /Heat map.*Lasso features.*Raster statistics.*Vector layer statistics/);
    assert.doesNotMatch(sharingText(details), /Inspect point|Data tools/);
    current = {...current,area:"Visible map area (west, south, east, north) 10, 2, 15, 10"};
    panel.refreshSharing();
    assert.ok(sharingText(details).includes(current.area));
    current = {...current,layers:["Parks"],area:"Selected features (2) in Parks",catalog:false,
        model_ids:null,map_tool_ids:["point","raster-statistics","vector-statistics"]};
    panel.refreshDatasets();
    assert.ok(sharingText(details).includes(current.area));
    assert.match(sharingText(details), /Inspect point.*Data tools/);
    assert.doesNotMatch(sharingText(details), /Heat map|Lasso features/);
    assert.match(sharingText(details), /Raster statistics.*Vector layer statistics/);
    assert.doesNotMatch(sharingText(details), /Visible map area|Clouds|Raster histogram|Catalog/);
    assert.match(summary.textContent, /1 layer\b/);
    get("ask-form").dispatchEvent(new Event("submit",{cancelable:true}));
    assert.deepEqual(sent, [{question:example.textContent, workspace:current, history:[]}]);
    current = {...current,area:"Visible map area (west, south, east, north) 8, 1, 13, 9",layers:[]};
    panel.refreshSharing();
    await toggle(sharing);
    await toggle(sharing);
    assert.ok(sharingText(details).includes(sent[0].workspace.area));
    assert.doesNotMatch(sharingText(details), /Visible map area/);
    reply.resolve(new Response('{"type":"done","answer":"Use Parks.","references":[]}\n'));
    await nextEvent();
    assert.ok(sharingText(details).includes(current.area));
    assert.match(sharingText(details), /2 recent messages/);
    assert.doesNotMatch(sharingText(details), /Parks/);
    authorized = false;
    await panel.refreshAccess();
    assert.equal(summary.textContent, "");
    assert.equal(details.children.length, 0);
});

test("a tool directory outage leaves AskEO usable and retries without another access key", async t => {
    const doc = new FakeRasterControlDocument();
    const get = id => doc.querySelector("#" + id);
    const root = {querySelectorAll:() => [{dataset:{mapTool:"measure"}, isConnected:true}]};
    const replies = [new Response(null, {status:503}), Response.json({tools:[{id:"measure",name:"Measure area"}]})];
    const mapTools = new MapToolDirectory(root, () => true, async () => replies.shift());
    let authorized = false;
    const requests = [];
    const panel = initializeAskPanel(doc, {
        mapTools, workspace:() => ({layers:[],catalog:true,map_tool_ids:mapTools.availableIds()}),
        request:async (url, options) => {
            if (url.endsWith("/status")) return Response.json({enabled:true, authorized});
            requests.push(JSON.parse(options.body).workspace);
            return new Response(JSON.stringify({type:"done", answer:"Try Catalog.", references:[]}) + "\n");
        },
    });
    t.after(() => panel.destroy());
    panel.setActive(true);
    await nextEvent();
    assert.equal(replies.length, 2);
    authorized = true;
    assert.ok((await panel.refreshAccess()).authorized);
    assert.match(get("ask-status").textContent, /Map tool suggestions are unavailable/);
    get("ask-question").value = "What datasets can I use?";
    get("ask-form").dispatchEvent(new Event("submit",{cancelable:true}));
    await nextEvent();
    assert.deepEqual(requests, [{layers:[],catalog:true,map_tool_ids:[]}]);
    panel.setActive(false);
    panel.setActive(true);
    await nextEvent();
    assert.deepEqual(mapTools.availableIds(), ["measure"]);
});

test("an unfamiliar command is offered by ID and a click only reveals its registered control", async t => {
    const doc = new FakeRasterControlDocument();
    const get = id => doc.querySelector("#" + id);
    const actions = [];
    const tool = {name:"Measure distance", id:"measure-distance", instruction:"Choose a starting point in Tools."};
    const mapTools = workbenchTools([tool]);
    const panel = initializeAskPanel(doc, {
        mapTools,
        workspace: () => ({catalog:false, layers:[],map_tool_ids:mapTools.availableIds()}),
        request: async (url, options) => {
            if (url.endsWith("/status")) return Response.json({enabled:true, authorized:true});
            actions.push(JSON.parse(options.body).workspace);
            return new Response(JSON.stringify({type:"done", answer:"Look here.", references:[
                {kind:"browser", id:tool.id, title:tool.name},
            ]}) + "\n");
        },
        openReference: async ref => { actions.push(ref.id); },
    });
    t.after(() => panel.destroy());
    panel.setActive(true);
    await nextEvent();
    get("ask-question").value = "How far is it?";
    get("ask-form").dispatchEvent(new Event("submit",{cancelable:true}));
    await nextEvent();
    const button = get("ask-transcript").querySelectorAll("button").find(button => button.dataset.askTool);
    assert.equal(button.getAttribute("aria-label"), "Show Measure distance in Tools");
    assert.equal(button.getAttribute("aria-description"), tool.instruction);
    assert.deepEqual(actions,[{catalog:false, layers:[],map_tool_ids:[tool.id]}]);
    button.click();
    await nextEvent();
    assert.equal(actions[1],tool.id);
});

test("AskEO distinguishes direct Lasso from commands that start work and retires the answer on map replacement", async t => {
    const doc = new FakeRasterControlDocument();
    const get = id => doc.querySelector("#" + id);
    const references = [
        {kind:"browser", id:"heat-map", title:"Heat map"},
        {kind:"browser", id:"lasso", title:"Lasso features"},
        {kind:"browser", id:"raster-statistics", title:"Raster statistics"},
        {kind:"browser", id:"vector-statistics", title:"Vector layer statistics"},
    ];
    const opened = [];
    let heatAvailable = true;
    const panel = initializeAskPanel(doc, {
        mapTools:workbenchTools(),
        workspace: () => ({layers:["Elevation","Parcels"],
            map_tool_ids:references.map(ref => ref.id).filter(id => heatAvailable || id !== "heat-map")}),
        request: async url => url.endsWith("/status") ? Response.json({enabled:true, authorized:true})
            : new Response(JSON.stringify({type:"done", answer:"Try these tools.", references}) + "\n"),
        openReference: async ref => {
            if (!heatAvailable && ref.id === "heat-map") throw new Error("Heat map is unavailable on this map.");
            opened.push(ref.id);
        },
    });
    t.after(() => panel.destroy());
    panel.setActive(true);
    await nextEvent();
    get("ask-question").value = "Which tools could help?";
    get("ask-form").dispatchEvent(new Event("submit",{cancelable:true}));
    await nextEvent();
    const buttons = get("ask-transcript").querySelectorAll("button").filter(button => button.dataset.askTool);
    assert.deepEqual(buttons.map(button => button.getAttribute("aria-label")), [
        "Show Heat map in Tools", "Open Lasso features", "Show Raster statistics in Tools", "Show Vector layer statistics in Tools",
    ]);
    assert.deepEqual(buttons.map(button => button.children[1].textContent), ["Show in Tools","Open","Show in Tools","Show in Tools"]);
    assert.match(buttons[0].getAttribute("aria-description"), /temporarily replace/);
    assert.match(buttons[2].getAttribute("aria-description"), /sample may resume/);
    assert.match(buttons[3].getAttribute("aria-description"), /including filtered-out features/);
    assert.deepEqual(opened, []);
    get("ask-question").value = "Keep this draft.";
    heatAvailable = false;
    buttons[0].click();
    await nextEvent();
    assert.equal(get("ask-status").textContent, "Heat map is unavailable on this map.");
    assert.equal(get("ask-question").value, "Keep this draft.");
    assert.deepEqual(opened, []);
    buttons[1].click();
    await nextEvent();
    assert.deepEqual(opened, ["lasso"]);
    assert.equal(get("ask-status").textContent, "");
    panel.resetContext();
    for (const button of buttons) {
        assert.equal(button.getAttribute("aria-disabled"), "true");
        button.click();
    }
    assert.deepEqual(opened, ["lasso"]);
});

/** Exercise the key form, answer copying and map actions against deterministic same-origin replies.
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
        if (url.endsWith("/permissions")) return Response.json(browserAccess([], hasKey));
        assert.equal(url, "/api/catalog/access-session");
        assert.deepEqual(JSON.parse(options.body), {block:"Ask key"});
        hasKey = true;
        return Response.json({id:"ask", group:null});
    });
    const ref = {kind:"dataset",collection:"water",id:"rain-17",title:"Rainfall",geographic_extent:"Worldwide"};
    const tool = {kind:"browser",id:"point",title:"Inspect a point"};
    const model = {kind:"model",id:"raster-calculator",version:"1.0.0",title:"Raster calculator"};
    const workspace = {layers:["Rainfall"],area:null,catalog:true,map_tool_ids:["histogram-placement","point"],run_models:true,model_ids:null};
    const panel = initializeAskPanel(doc, {
        workspace: () => workspace,
        mapTools:workbenchTools(),
        unlock: initializeCatalogKeyForm(doc, () => panel.refreshAccess()),
        datasetAction: () => action,
        addLayer: async (selected, opacity) => {
            assert.equal(opacity, undefined);
            mapActions.push([selected, "add"]);
            action = "reveal";
            return () => true;
        },
        openReference: async (selected, button, requested) => {
            if (requested === "open") opened.push(selected);
            else mapActions.push([selected, requested]);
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
    assert.equal(get("ask-manage-keys").hidden, true);
    assert.equal(get("ask-status").textContent, "AskEO requires an access key.");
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
    assert.equal(reply.querySelector("h3").textContent, "AskEO");
    const paragraph = reply.querySelector("p");
    assert.equal(paragraph.querySelector("b"), null);
    const rows = reply.children.slice(2);
    assert.deepEqual(rows.map(row => row.firstElementChild?.textContent), ["[1]", "[2]", "[3]"]);
    const [catalog, map] = rows[0].querySelectorAll("button");
    const footnote = paragraph.querySelector("sup")?.querySelector("button");
    assert.ok(footnote, "the numbered footnote lets the reader jump to the source");
    assert.equal(footnote.textContent, "[1]");
    assert.equal(paragraph.childNodes[0].textContent + footnote.textContent, "Rainfall <b>mm</b> [1]");
    assert.equal(footnote.getAttribute("aria-label"), "[1] Jump to Rainfall, answer 1");
    footnote.click();
    assert.equal(doc.activeElement, catalog);
    assert.deepEqual(opened, []);
    assert.deepEqual(mapActions, []);
    assert.equal(catalog.textContent, "Rainfall");
    assert.equal(rows[0].querySelector("small")?.textContent, "Geographic extent · Worldwide");
    assert.equal(catalog.getAttribute("aria-description"), "Geographic extent · Worldwide");
    assert.equal(catalog.getAttribute("aria-label"), "Rainfall — View in Catalog, answer 1");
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
    const copied = [];
    doc.defaultView.navigator = {clipboard:{writeText: async text => copied.push(text)}};
    const copy = reply.querySelector("button");
    assert.equal(copy.getAttribute("aria-label"), "Copy answer 1");
    copy.click();
    await nextEvent();
    assert.deepEqual(copied, ["Rainfall <b>mm</b> [1]\n\n[1] Rainfall\n[2] Inspect a point\n[3] Raster calculator"]);
    assert.equal(reply.querySelector("span").textContent, "Copied");
    panel.setActive(false); panel.setActive(true); await nextEvent();
    exhausted = true;
    get("ask-question").value = "How about next year?";
    get("ask-form").dispatchEvent(new Event("submit",{cancelable:true}));
    await nextEvent();
    assert.deepEqual(submitted[1].history, [
        {role:"user",text:"Find rainfall."},
        {role:"assistant",text:"Rainfall <b>mm</b> [1]",datasets:[{collection:"water",id:"rain-17",position:1}]},
    ]);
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

test("Add all uses that answer's datasets, keeps existing layers and reports partial success", async context => {
    const doc = new FakeRasterControlDocument();
    const get = id => doc.querySelector("#" + id);
    const datasets = ["sites", "rain", "protected", "height", "existing", "table"].map(id =>
        ({kind:"dataset",collection:id === "sites" ? "vector" : "other",id,title:id}));
    const added = [], removed = [];
    const visible = [];
    const responses = [
        {references:[...datasets, {kind:"browser",id:"point",title:"Inspect point"}],searches:[{query:"rain"}]},
        {references:[],map_layers:"previous"},
        {references:[],map_layers:"previous"},
    ];
    const panel = initializeAskPanel(doc, {
        workspace: () => ({catalog:true,layers:visible}),
        request: async url => {
            if (url.endsWith("/status")) return Response.json({enabled:true,authorized:true});
            assert.equal(url, "/api/ask/messages");
            return new Response(JSON.stringify({type:"done",answer:"Rain and height.",...responses.shift()}) + "\n");
        },
        layerKind: ref => ref.collection === "vector" ? "vector" : "raster",
        datasetAction: ref => ref.id === "existing" ? "reveal" : ref.id === "table" ? null : "add",
        addLayer: async (ref, opacity) => {
            if (ref.id === "protected") throw new Error("Enter an access key.");
            added.push([ref.id, opacity]);
            return () => { removed.push(ref.id); return true; };
        },
    });
    context.after(() => panel.destroy());
    panel.setActive(true);
    await nextEvent();
    get("ask-question").value = "Which datasets cover this area?";
    get("ask-form").dispatchEvent(new Event("submit",{cancelable:true}));
    await nextEvent();
    const answer = get("ask-transcript").children[1];
    const batch = answer.children.find(child => child.className === "ask-map-batch");
    const action = batch.querySelector("button");
    assert.equal(action.textContent, "Add all to map");
    assert.match(action.getAttribute("aria-label"), /6 layers from answer 1/);
    const choices = answer.querySelectorAll("input");
    assert.equal(choices.length, 6, "Only the cited datasets belong to this batch");
    assert.ok(choices.every(input => input.checked && input.type === "checkbox"));
    assert.deepEqual(added, []);
    action.click();
    action.click();
    await nextEvent();
    const order = [["height", 1], ["rain", 0.5], ["sites", 0.8]];
    assert.deepEqual(added, order);
    assert.equal(batch.querySelector("span").textContent, "3 added · 1 already on map · 2 unavailable");
    assert.ok(batch.querySelectorAll("li").some(row => row.textContent === "protected — Enter an access key."));
    assert.equal(action.textContent, "Undo");
    assert.ok(choices.every(input => input.disabled));
    action.click();
    assert.deepEqual(removed, ["sites", "rain", "height"]);
    assert.equal(action.textContent, "Add all to map");
    assert.ok(choices.every(input => !input.disabled));
    for (const input of choices) input.checked = false;
    choices[0].dispatchEvent(new Event("change"));
    assert.equal(action.disabled, true);
    for (const index of [1, 2, 4]) choices[index].checked = true;
    choices[1].dispatchEvent(new Event("change"));
    assert.equal(action.textContent, "Add selected to map");
    added.length = removed.length = 0;
    action.click();
    await nextEvent();
    assert.deepEqual(added, [["rain", 1]]);
    assert.equal(batch.querySelector("span").textContent, "1 added · 1 already on map · 1 unavailable");
    assert.equal(batch.querySelectorAll("li").length, 3);
    action.click();
    assert.deepEqual(removed, ["rain"]);
    for (const changed of [false, true]) {
        if (changed) panel.resetContext();
        if (changed) assert.equal(answer.querySelectorAll("input").length, 0);
        visible.push("Existing layer");
        added.length = 0;
        get("ask-question").value = "Add those layers.";
        get("ask-form").dispatchEvent(new Event("submit",{cancelable:true}));
        await nextEvent();
        assert.deepEqual(added, changed ? [] : [["height", 0.5], ["rain", 1/3], ["sites", 0.8]]);
    }
});

test("choosing two of three citations keeps duplicate titles distinct and Stop leaves only new copies to undo", async context => {
    const doc = new FakeRasterControlDocument();
    const get = id => doc.querySelector("#" + id);
    const references = ["may", "june", "july"].map(id => ({kind:"dataset",collection:"rain",id,title:"Rainfall"}));
    const added = [], removed = [];
    const panel = initializeAskPanel(doc, {
        workspace: () => ({catalog:true,layers:[]}),
        request: async url => url.endsWith("/status") ? Response.json({enabled:true,authorized:true}) :
            new Response(JSON.stringify({type:"done",answer:"Compare [1] with [3]. See also [2].",references}) + "\n"),
        layerKind: () => "raster", datasetAction: () => "add",
        addLayer: async (ref, opacity, signal) => {
            added.push([ref.id, opacity]);
            if (ref.id === "may") await new Promise(resolve => signal.addEventListener("abort", resolve, {once:true}));
            signal.throwIfAborted();
            return () => { removed.push(ref.id); return true; };
        },
    });
    context.after(() => panel.destroy());
    panel.setActive(true);
    await nextEvent();
    get("ask-question").value = "Which months should I compare?";
    get("ask-form").dispatchEvent(new Event("submit", {cancelable:true}));
    await nextEvent();
    const answer = get("ask-transcript").children[1];
    const batch = answer.children.find(child => child.className === "ask-map-batch");
    const [action, stop] = batch.querySelectorAll("button");
    const choices = answer.querySelectorAll("input");
    assert.deepEqual(choices.map(input => input.getAttribute("aria-label")),
        [1, 2, 3].map(number => "Select Rainfall [" + number + "] to add to the map, answer 1"));
    choices[1].checked = false;
    choices[1].dispatchEvent(new Event("change"));
    assert.equal(action.textContent, "Add selected to map");
    assert.equal(batch.querySelector("span").textContent, "2 of 3 datasets selected");
    action.focus();
    action.click();
    await nextEvent();
    assert.equal(doc.activeElement, stop);
    assert.equal(batch.querySelector("span").textContent, "Adding layer 2 of 2…");
    assert.ok(choices.every(input => input.disabled));
    assert.deepEqual(added, [["july", 1], ["may", 0.5]]);
    stop.click();
    await nextEvent();
    assert.equal(batch.querySelector("span").textContent, "Stopped. 1 added");
    assert.equal(doc.activeElement, action);
    assert.equal(action.textContent, "Undo");
    action.click();
    assert.deepEqual(removed, ["july"]);
    assert.equal(action.textContent, "Add selected to map");
    assert.deepEqual(choices.map(input => input.checked), [true, false, true]);
});

test("only the completed proposal runs, stopping during a lookup or when the map changes", async context => {
    const doc = new FakeRasterControlDocument();
    const get = id => doc.querySelector("#" + id);
    const layers = Array.from({length:12}, (_, index) =>
        ({kind:"dataset", collection:"rain", id:String(index), title:"Rain " + index}));
    const started = [];
    const panel = initializeAskPanel(doc, {
        workspace: () => ({catalog:true,layers:[]}),
        request: async url => {
            if (url.endsWith("/status")) return Response.json({enabled:true,authorized:true});
            const reply = {type:"done",answer:"Rain.",references:layers.slice(0,1),map_layers:layers};
            return new Response('{"type":"delta","text":"Add layers"}\n{"type":"reset"}\n' + JSON.stringify(reply) + "\n");
        },
        layerKind: () => "raster", datasetAction: () => "add",
        addLayer: async (ref, opacity, signal) => {
            started.push([ref.id, signal]);
            if (ref.id === "10") await new Promise(resolve => signal.addEventListener("abort", resolve, {once:true}));
            signal.throwIfAborted();
            return () => true;
        },
    });
    context.after(() => panel.destroy());
    panel.setActive(true);
    await nextEvent();
    for (const changeMap of [false,true]) {
        started.length = 0;
        get("ask-question").value = "Add all layers from Rain.";
        get("ask-form").dispatchEvent(new Event("submit",{cancelable:true}));
        await nextEvent();
        const answer = get("ask-transcript").children.at(-1);
        const batch = answer.children.find(child => child.className === "ask-map-batch");
        const [action, stop] = batch.querySelectorAll("button");
        assert.equal(answer.querySelectorAll("input").length, 0);
        assert.equal(stop.textContent, "Stop adding");
        assert.equal(stop.hidden, false);
        if (changeMap) panel.resetContext();
        else stop.click();
        await nextEvent();
        assert.deepEqual(started.map(([id]) => id), ["11", "10"]);
        assert.ok(started[1][1].aborted);
        if (changeMap) assert.ok(!answer.contains(batch));
        else {
            assert.equal(action.textContent, "Undo");
            assert.equal(batch.querySelector("span").textContent, "Stopped. 1 added");
        }
    }
});

test("a disabled site or failed access check offers neither key entry nor management", async context => {
    const doc = new FakeRasterControlDocument();
    const get = id => doc.querySelector("#" + id);
    const responses = [
        Response.json({enabled:true,authorized:true}),
        new Response(null,{status:503}),
        Response.json({enabled:false,authorized:false}),
    ];
    const panel = initializeAskPanel(doc, {workspace:() => ({layers:[]}), request:async () => responses.shift()});
    context.after(() => panel.destroy());
    panel.setActive(true);
    await nextEvent();
    assert.equal(get("ask-manage-keys").hidden, false);
    await panel.refreshAccess();
    assert.equal(get("ask-manage-keys").hidden, true);
    assert.equal(get("ask-unlock").hidden, true);
    assert.equal(get("ask-retry").hidden, false);
    get("ask-retry").click();
    await nextEvent();
    assert.equal(get("ask-status").textContent, "AskEO is not enabled on this site.");
    assert.equal(get("ask-manage-keys").hidden, true);
    assert.equal(get("ask-unlock").hidden, true);
    assert.equal(get("ask-retry").hidden, true);
});

test("a failed check keeps the draft and open matches until confirmed access loss", async context => {
    const doc = new FakeRasterControlDocument();
    const get = id => doc.querySelector("#" + id);
    const allowed = {enabled:true,authorized:true};
    let access = allowed, requests = 0;
    const submissions = [];
    const panel = initializeAskPanel(doc, {
        workspace: () => ({catalog:true,layers:[]}),
        request: async (url, options) => {
            if (url.endsWith("/status")) return access ? Response.json(access) : new Response(null,{status:503});
            if (url.endsWith("/messages")) {
                submissions.push(JSON.parse(options.body));
                return new Response(JSON.stringify({
                    type:"done",answer:"Rain",references:[],searches:[{query:"rain"}],
                }) + "\n");
            }
            assert.equal(url, "/api/ask/results");
            requests++;
            if (!access?.authorized) return new Response(null,{status:403});
            return new Response('{"type":"done"}\n');
        },
    });
    context.after(() => panel.destroy());
    panel.setActive(true);
    await nextEvent();
    get("ask-question").value = "Find rain";
    get("ask-form").dispatchEvent(new Event("submit",{cancelable:true}));
    await nextEvent();
    get("ask-question").value = "Which years?";
    panel.setActive(false);
    access = null;
    panel.setActive(true);
    await nextEvent();
    const results = get("ask-transcript").children[1].querySelector("details");
    results.open = true;
    results.dispatchEvent(new Event("toggle"));
    await nextEvent();
    assert.match(results.querySelector("p").textContent, /Check access again/);
    assert.equal(results.querySelectorAll("button").length, 0);
    assert.equal(get("ask-retry").hidden, false);
    assert.equal(get("ask-unlock").hidden, true);
    assert.equal(requests, 0);
    access = allowed;
    get("ask-retry").click();
    await nextEvent();
    assert.equal(get("ask-retry").hidden, true);
    assert.equal(get("ask-question").value, "Which years?");
    assert.equal(requests, 1);
    assert.match(results.querySelector("p").textContent, /No exact matches/);
    await panel.refreshAccess();
    assert.equal(requests, 1);
    access = {enabled:true,authorized:false};
    results.open = false;
    results.dispatchEvent(new Event("toggle"));
    results.open = true;
    results.dispatchEvent(new Event("toggle"));
    await nextEvent();
    assert.equal(requests, 2);
    assert.equal(get("ask-unlock").hidden, false);
    access = allowed;
    await panel.refreshAccess();
    get("ask-question").value = "Find land cover";
    get("ask-form").dispatchEvent(new Event("submit",{cancelable:true}));
    await nextEvent();
    assert.deepEqual(submissions.at(-1).history, []);
    assert.equal(requests, 2, "a new grant must not replay a former search");
    assert.equal(get("ask-transcript").children.length, 2);
    access = {enabled:false,authorized:false};
    await panel.refreshAccess();
    assert.match(get("ask-status").textContent, /not enabled/);
    assert.equal(get("ask-transcript").children.length, 0);
});

for (const outcome of ["retry", "cancel", "answer", "failure"]) {
    test(`a failed access check keeps Cancel available and recovery guidance current through ${outcome}`, async context => {
        const doc = new FakeRasterControlDocument();
        const get = id => doc.querySelector("#ask-" + id);
        const reply = Promise.withResolvers();
        let checkFails = false;
        const panel = initializeAskPanel(doc, {
            workspace: () => ({catalog:true,layers:[]}),
            request: async (url, {signal}) => {
                if (url.endsWith("/status")) return checkFails
                    ? new Response(null, {status:503}) : Response.json({enabled:true,authorized:true});
                signal.addEventListener("abort", () => reply.reject(signal.reason), {once:true});
                return reply.promise;
            },
        });
        context.after(() => panel.destroy());
        panel.setActive(true);
        await nextEvent();
        get("question").value = "Where did it rain?";
        get("form").dispatchEvent(new Event("submit", {cancelable:true}));
        checkFails = true;
        await panel.refreshAccess();
        assert.equal(get("form").hidden, false, "Cancel is inside the form");
        assert.equal(get("cancel").hidden, false);
        assert.equal(get("question").readOnly, true);
        assert.equal(get("send").disabled, true);
        assert.equal(get("manage-keys").hidden, true);
        assert.equal(get("retry").hidden, false);
        if (outcome === "retry") {
            checkFails = false;
            get("retry").click();
            await nextEvent();
            assert.equal(get("status").textContent, "");
            assert.equal(get("retry").hidden, true);
            assert.equal(get("form").getAttribute("aria-busy"), "true");
        }
        if (outcome === "cancel") get("cancel").click();
        else reply.resolve(outcome === "failure" ? new Response(null, {status:503})
            : new Response('{"type":"done","answer":"Near the coast.","references":[]}\n'));
        await nextEvent();
        assert.equal(get("form").getAttribute("aria-busy"), "false");
        assert.equal(get("form").hidden, checkFails);
        if (checkFails) {
            assert.match(get("status").textContent, /check AskEO access/);
            checkFails = false;
            get("retry").click();
            await nextEvent();
        }
        assert.equal(get("form").hidden, false);
        assert.equal(get("question").value, ["cancel", "failure"].includes(outcome) ? "Where did it rain?" : "");
    });
}

test("denial interrupts an in-flight question even if a late reply arrives after regrant", async context => {
    const doc = new FakeRasterControlDocument();
    const get = id => doc.querySelector("#" + id);
    const submissions = [];
    const late = Promise.withResolvers();
    let authorized = true;
    const panel = initializeAskPanel(doc, {
        workspace: () => ({catalog:true,layers:[]}),
        request: async (url, options) => {
            if (url.endsWith("/status")) return Response.json({enabled:true,authorized});
            submissions.push({signal:options.signal, ...JSON.parse(options.body)});
            if (submissions.length === 2) await late.promise;
            return new Response('{"type":"done","answer":"Rain","references":[]}\n');
        },
    });
    context.after(() => panel.destroy());
    panel.setActive(true);
    await nextEvent();
    for (const text of ["Find rainfall", "Where?"]) {
        get("ask-question").value = text;
        get("ask-form").dispatchEvent(new Event("submit",{cancelable:true}));
        await nextEvent();
    }
    assert.equal(submissions[1].history.length, 2);
    authorized = false;
    await panel.refreshAccess();
    assert.ok(submissions[1].signal.aborted);
    assert.equal(get("ask-unlock").hidden, false);
    assert.equal(get("ask-cancel").hidden, true);
    authorized = true;
    await panel.refreshAccess();
    get("ask-question").value = "Find wind";
    get("ask-form").dispatchEvent(new Event("submit",{cancelable:true}));
    late.resolve();
    await nextEvent();
    assert.deepEqual(submissions[2].history, []);
    assert.equal(get("ask-transcript").children.length, 2);
    assert.equal(get("ask-transcript").querySelector("p").textContent, "Find wind");
});

/** Dispatch the toggle sent by the browser when a summary is activated.
 * @param {HTMLDetailsElement} details Search or group to open or close.
 * @returns {Promise<void>}
 */
async function toggle(details) {
    details.open = !details.open;
    details.dispatchEvent(new Event("toggle"));
    await nextEvent();
}

test("Ask remembers only recent dataset positions and drops a late answer on map replacement", async () => {
    const doc = new FakeRasterControlDocument();
    const get = id => doc.querySelector("#" + id);
    const submissions = [];
    const references = [
        {kind:"browser",id:"point",title:"Inspect a point"},
        ...Array.from({length:9}, (_, index) => ({
            kind:"dataset",collection:"census",id:String(2010 + index),title:"Population",
        })),
    ];
    const searches = [{query:["people","population"],kind:"temporal",group_by:"risk",bounds:"world"}];
    let finish;
    const panel = initializeAskPanel(doc, {
        workspace: () => ({catalog:true,layers:[]}),
        datasetAction: () => "add",
        request: async (url, options) => {
            if (url.endsWith("/status")) return Response.json({enabled:true,authorized:true});
            if (url.endsWith("/results")) {
                const matches = [{...references.at(-1),groups:["heat"],scope:"global",dataset_kind:"temporal"}];
                return new Response(JSON.stringify({type:"matches",matches}) + '\n{"type":"done"}\n');
            }
            const body = JSON.parse(options.body);
            submissions.push(body);
            if (body.question === "Delayed") await new Promise(resolve => { finish = resolve; });
            return new Response(JSON.stringify({type:"done",answer:"Population [10] [1] and again [10].",references,searches}) + "\n");
        },
    });
    panel.setActive(true);
    await nextEvent();
    /** Send a question and let the panel process any immediate response.
     * @param {string} text Text entered in the Ask form.
     * @returns {Promise<void>}
     */
    async function send(text) {
        get("ask-question").value = text;
        get("ask-form").dispatchEvent(new Event("submit", {cancelable:true}));
        await nextEvent();
    }
    for (let i = 1; i <= 7; i++) await send("Question " + i);
    await toggle(get("ask-sharing"));
    const disclosure = get("ask-sharing-details");
    assert.match(sharingText(disclosure), /12 recent messages/);
    assert.match(sharingText(disclosure), /Catalog search filters/);
    const earlier = get("ask-transcript").children[1];
    const results = earlier.querySelector("details");
    await toggle(results);
    const heat = results.querySelector("details");
    await toggle(heat);
    const links = heat.querySelectorAll("button");
    assert.deepEqual(links.map(link => link.textContent), ["[10]"]);
    links[0].click();
    assert.equal(doc.activeElement, earlier.children[11].querySelector("button"));
    await send("Delayed");
    const footnotes = earlier.querySelector("p").querySelectorAll("button");
    assert.equal(footnotes.length, 3);
    for (const [index, number] of [10, 1, 10].entries()) {
        footnotes[index].click();
        assert.equal(doc.activeElement, earlier.children[number + 1].querySelector("button"));
        assert.equal(get("ask-index").textContent, "Answer 1 of 8");
    }
    const {history} = submissions.at(-1);
    assert.equal(history.length, 12);
    assert.equal(history[0].text, "Question 2");
    assert.deepEqual(history.at(-1).searches, searches);
    assert.deepEqual(history.at(-1).datasets, Array.from({length:8}, (_, index) => ({
        collection:"census",id:String(2010 + index),position:index + 2,
    })));
    panel.resetContext();
    finish();
    await nextEvent();
    assert.equal(earlier.children[2].querySelector("button").getAttribute("aria-disabled"), "true");
    assert.equal(earlier.children[2].querySelector("button").getAttribute("aria-label"), "Inspect a point");
    assert.equal(earlier.children[3].querySelector("button").getAttribute("aria-disabled"), "true");
    assert.equal(earlier.children[3].querySelectorAll("button")[1].hidden, true);
    assert.equal(get("ask-transcript").children.length, 14);
    assert.match(sharingText(disclosure), /No previous messages/);
    assert.doesNotMatch(sharingText(disclosure), /Catalog search filters/);
    assert.match(get("ask-context").textContent, /map changed.*name the dataset again/i);
    panel.setActive(false);
    panel.setActive(true);
    await nextEvent();
    assert.match(get("ask-context").textContent, /map changed/i);
    await send("What other data would help?");
    assert.deepEqual(submissions.at(-1).history, []);
    assert.equal(get("ask-context").textContent, "");
    panel.destroy();
});

test("expand current matches outside the citations, page through groups and keep map actions separate", async () => {
    const doc = new FakeRasterControlDocument();
    const get = id => doc.querySelector("#" + id);
    const search = {query:["flood","inundation"],bounds:"world",group_by:"risk",kind:"temporal"};
    const matches = Array.from({length:57}, (_, index) => ({
        kind:"dataset",dataset_kind:"temporal",collection:"series",id:String(index),title:index < 2 ? "Depth" : "Flood " + index,
        groups:index === 0 ? ["flood","heat"] : ["flood"],scope:"global",
    }));
    matches[2].title = matches[3].title = matches[4].title = "Rain";
    matches[1] = {...matches[1],scope:null,geographic_extent:"Worldwide"};
    matches[2].observation_dates = {datetime:"2020-05-04T00:00:00Z"};
    matches[3].observation_dates = matches[4].observation_dates = {
        start_datetime:"2021-05-01T00:00:00Z",end_datetime:"2021-05-31T00:00:00Z",
    };
    matches.push({...matches[0],id:"57",title:"<b>Unlabeled</b>",groups:[],scope:null});
    const opened = [], requests = [];
    let action = "add", finish;
    const panel = initializeAskPanel(doc, {
        workspace: () => ({catalog:true,layers:[]}),
        datasetAction: () => action,
        openReference: async (ref, button, operation) => opened.push([ref.id, operation]),
        addLayer: async (ref, opacity, signal) => {
            await nextEvent();
            signal.throwIfAborted();
            opened.push([ref.id, "add"]);
            return () => true;
        },
        request: async (url, options) => {
            if (url.endsWith("/status")) return Response.json({enabled:true,authorized:true});
            if (url.endsWith("/messages")) return new Response(JSON.stringify({
                type:"done",answer:"58 datasets",references:[],searches:[search],
            }) + "\n");
            assert.equal(url, "/api/ask/results");
            assert.equal(options.headers["X-EOLab-Ask"], "1");
            assert.deepEqual(JSON.parse(options.body), search);
            requests.push(options.signal);
            if (requests.length === 1) await new Promise(resolve => { finish = resolve; });
            const batch = JSON.stringify({type:"matches",matches}) + "\n";
            return new Response(requests.length === 2 ? batch : batch + '{"type":"done"}\n');
        },
    });
    panel.setActive(true);
    await nextEvent();
    get("ask-question").value = "Group by risk";
    get("ask-form").dispatchEvent(new Event("submit",{cancelable:true}));
    await nextEvent();
    const answer = get("ask-transcript").children[1];
    const results = answer.querySelector("details");
    assert.ok(results);
    assert.match(results.querySelector("summary").textContent, /flood.*inundation.*time series.*world.*risk/i);
    assert.equal(requests.length, 0);
    await toggle(results);
    await toggle(results);
    assert.ok(requests[0].aborted);
    finish();
    await nextEvent();
    assert.equal(results.querySelectorAll("details").length, 0);
    await toggle(results);
    assert.equal(results.querySelectorAll("details").length, 0);
    const retry = results.querySelector("button");
    assert.equal(retry.textContent, "Try again");
    retry.click();
    await nextEvent();
    const groups = results.querySelectorAll("details");
    const labels = groups.map(group => group.querySelector("summary").textContent);
    assert.ok(labels.includes("Flood (57)"));
    assert.ok(labels.includes("Heat (1)"));
    assert.ok(labels.includes("No risk label (1)"));
    assert.ok(labels.includes("Unknown coverage (1)"));
    const flood = groups[labels.indexOf("Flood (57)")];
    await toggle(flood);
    assert.equal(flood.querySelectorAll("button").length, 51);
    const coverageLabels = flood.querySelectorAll("small").map(node => node.textContent);
    assert.deepEqual(coverageLabels.filter(label => label !== "Geographic coverage · Global"), ["Geographic extent · Worldwide"]);
    assert.equal(coverageLabels.length, 25);
    assert.equal(flood.querySelector("button").textContent, "Depth (time series · 0)");
    const rain = flood.querySelectorAll("button").slice(4, 10);
    assert.equal(rain[0].textContent, "Rain (2020-05-04 00:00:00 UTC)");
    assert.match(rain[1].getAttribute("aria-label"), /Rain \(2020-05-04 00:00:00 UTC\)/);
    assert.equal(rain[2].textContent, "Rain (2021-05-01 00:00:00 UTC to 2021-05-31 00:00:00 UTC) (time series · 3)");
    assert.notEqual(rain[2].textContent, rain[4].textContent);
    const other = groups[labels.indexOf("Unknown coverage (1)")];
    await toggle(other);
    assert.equal(other.querySelector("button").textContent, "<b>Unlabeled</b>");
    assert.equal(other.querySelector("button").getAttribute("aria-description"), "Unknown coverage");
    assert.equal(other.querySelector("b"), null);
    flood.querySelectorAll("button").at(-1).click();
    flood.querySelectorAll("button").at(-1).click();
    const buttons = flood.querySelectorAll("button");
    assert.equal(buttons.length, 114);
    const [catalog, map] = buttons.slice(-2);
    assert.equal(catalog.textContent, "Flood 56");
    catalog.click();
    map.click();
    await nextEvent();
    assert.deepEqual(opened, [["56","open"],["56","add"]]);
    action = "reveal";
    panel.refreshDatasets();
    assert.equal(map.textContent, "On map");
    const heat = groups[labels.indexOf("Heat (1)")];
    const unlabeled = groups[labels.indexOf("No risk label (1)")];
    const depth = flood.querySelector("button");
    await toggle(heat);
    await toggle(unlabeled);
    assert.equal(results.querySelectorAll("button").filter(button => button.className === "ask-catalog").length, 58);
    assert.equal(heat.querySelector("button").textContent, "Depth (time series · 0)");
    assert.equal(unlabeled.querySelector("button").textContent, "<b>Unlabeled</b>");
    assert.match(flood.querySelector("p").textContent, /Heat/);
    await toggle(heat);
    assert.ok(flood.querySelector("button") === depth);
    assert.equal(flood.querySelectorAll("button").length, 114);
    assert.equal(requests.length, 3);
    search.group_by = "measurement";
    matches[0].groups = ["mL/day", "ML/day"];
    get("ask-question").value = "Group by measurement";
    get("ask-form").dispatchEvent(new Event("submit",{cancelable:true}));
    await nextEvent();
    const measurements = get("ask-transcript").children[3].querySelector("details");
    await toggle(measurements);
    const units = measurements.querySelectorAll("details").map(group => group.querySelector("summary").textContent);
    assert.ok(units.includes("mL/day (1)"));
    assert.ok(units.includes("ML/day (1)"));
    search.group_by = "scope";
    for (const match of matches) match.groups = match.scope ? [match.scope] : [];
    get("ask-question").value = "Group by geographic coverage";
    get("ask-form").dispatchEvent(new Event("submit",{cancelable:true}));
    await nextEvent();
    const coverage = get("ask-transcript").children[5].querySelector("details");
    await toggle(coverage);
    const scopes = coverage.querySelectorAll("details");
    assert.deepEqual(scopes.map(group => group.querySelector("summary").textContent), [
        "Global (56)", "Geographic extent only (1)", "Unknown coverage (1)",
    ]);
    await toggle(scopes[1]);
    assert.equal(scopes[1].querySelector("button").textContent, "Depth (time series · 1)");
    assert.equal(scopes[1].querySelector("small")?.textContent, "Geographic extent · Worldwide");
    action = "add";
    panel.refreshDatasets();
    const layerAlert = map.parentElement.querySelector("p");
    map.click();
    assert.equal(map.textContent, "Adding…");
    panel.resetContext();
    assert.equal(answer.querySelector("details"), null);
    await nextEvent();
    assert.deepEqual(opened, [["56","open"],["56","add"]], "a late addition must not change the replacement map");
    assert.equal(layerAlert.textContent, "");
    panel.destroy();
});

test("direct matches stay above a short, pageable list of related suggestions", async context => {
    const doc = new FakeRasterControlDocument();
    const get = id => doc.querySelector("#" + id);
    const direct = {kind:"dataset",collection:"heat",id:"days",title:"Heat days",dataset_kind:"raster",scope:"near-global",groups:[]};
    const suggestions = Array.from({length:32}, (_, i) => ({
        ...direct, id:String(i), title:"Forecast " + (i + 1), related:true,
    }));
    const panel = initializeAskPanel(doc, {
        workspace: () => ({catalog:true,layers:[]}),
        datasetAction: () => "add",
        request: async (url, options) => {
            if (url.endsWith("/status")) return Response.json({enabled:true,authorized:true});
            if (url.endsWith("/messages")) return new Response(JSON.stringify({
                type:"done",answer:"Heat",references:[],searches:[{query:"heat",semantic:true},{query:"forecast",semantic:true}],
            }) + "\n");
            const matches = JSON.parse(options.body).query === "heat" ? [direct, ...suggestions] : suggestions;
            return new Response(JSON.stringify({type:"matches",matches}) + '\n{"type":"done"}\n');
        },
    });
    context.after(() => panel.destroy());
    panel.setActive(true);
    await nextEvent();
    get("ask-question").value = "Find heat";
    get("ask-form").dispatchEvent(new Event("submit",{cancelable:true}));
    await nextEvent();
    const [heat, forecast] = get("ask-transcript").querySelectorAll("details");
    await toggle(heat);
    const related = heat.querySelector("details");
    assert.equal(related.querySelector("summary").textContent, "Related suggestions (32)");
    assert.equal(related.querySelector("button"), null);
    await toggle(related);
    assert.equal(heat.querySelector("button").textContent, "Heat days");
    assert.equal(heat.querySelector("button").getAttribute("aria-description"), "Geographic coverage · Near-global");
    const more = related.querySelectorAll("button").at(-1);
    assert.equal(more.textContent, "Show more datasets (5 of 32 shown)");
    more.click();
    assert.equal(doc.activeElement.textContent, "Forecast 6");
    assert.equal(more.textContent, "Show more datasets (30 of 32 shown)");
    more.click();
    assert.equal(doc.activeElement.textContent, "Forecast 31");
    assert.equal(related.querySelectorAll("button").at(-2).textContent, "Forecast 32");
    await toggle(heat);
    await toggle(forecast);
    assert.match(forecast.querySelector("p").textContent, /No exact matches/);
    await toggle(forecast.querySelector("details"));
    assert.equal(forecast.querySelector("button").textContent, "Forecast 1");
});

test("overlapping AskEO searches share rows only within the same answer", async context => {
    const doc = new FakeRasterControlDocument();
    const get = id => doc.querySelector("#" + id);
    const shared = {kind:"dataset", collection:"series", id:"1", title:"Rain", dataset_kind:"temporal", scope:null, groups:[]};
    const cited = {...shared, collection:"rasters", dataset_kind:"raster", scope:"global"};
    const searches = [{query:"rain",semantic:true}, {query:"precipitation"}];
    const panel = initializeAskPanel(doc, {
        workspace: () => ({catalog:true,layers:[]}),
        datasetAction: () => "add",
        request: async (url, options) => {
            if (url.endsWith("/status")) return Response.json({enabled:true,authorized:true});
            if (url.endsWith("/messages")) return new Response(JSON.stringify({
                type:"done",answer:"Rain [1]",references:[cited],searches,
            }) + "\n");
            const matches = JSON.parse(options.body).semantic
                ? [cited, shared, {...shared,id:"2",title:"Drizzle",related:true}]
                : [shared, {...shared,id:"2",title:"Drizzle",scope:"global"}];
            return new Response(JSON.stringify({type:"matches",matches}) + '\n{"type":"done"}\n');
        },
    });
    context.after(() => panel.destroy());
    panel.setActive(true);
    await nextEvent();
    for (const index of [1, 3]) {
        get("ask-question").value = "Find rain";
        get("ask-form").dispatchEvent(new Event("submit",{cancelable:true}));
        await nextEvent();
        const answer = get("ask-transcript").children[index];
        const [rain, precipitation] = answer.querySelectorAll("details");
        /** Read dataset names in this answer, excluding map buttons and footnote jumps.
         * @returns {string[]} Catalog button labels in reading order.
         */
        function catalogTitles() {
            return answer.querySelectorAll("button").filter(button => button.className === "ask-catalog")
                .map(button => button.textContent);
        }
        await toggle(rain);
        assert.match(rain.querySelector("p").textContent, /2 matches/);
        assert.deepEqual(catalogTitles(), ["Rain", "Rain (time series · 1)"]);
        const [unknown, related] = rain.querySelectorAll("details");
        await toggle(unknown);
        await toggle(related);
        assert.equal(catalogTitles().length, 3);
        await toggle(precipitation);
        assert.equal(catalogTitles().length, 3);
        assert.match(precipitation.querySelectorAll("p")[1].textContent, /rain/);
        assert.equal(related.querySelectorAll("button").length, 0);
        assert.match(related.querySelector("p").textContent, /precipitation/);
        await toggle(rain);
        assert.deepEqual(catalogTitles(), ["Rain", "Rain (time series · 1)", "Drizzle"]);
    }
});

test("same-title datasets keep their answer numbers on each accessible action", async () => {
    const doc = new FakeRasterControlDocument();
    const references = ["may", "june"].map(id => ({kind:"dataset", collection:"rain", id, title:"Rainfall"}));
    let action = "add";
    const panel = initializeAskPanel(doc, {
        workspace: () => ({layers:[]}), datasetAction: () => action,
        request: async url => url.endsWith("/status") ? Response.json({enabled:true,authorized:true}) :
            new Response(JSON.stringify({type:"done",answer:references.length === 2 ? "May [1] and June [2]" : "Glacier area [1]",references}) + "\n"),
    });
    panel.setActive(true);
    await nextEvent();
    doc.querySelector("#ask-question").value = "Compare rainfall.";
    doc.querySelector("#ask-form").dispatchEvent(new Event("submit", {cancelable:true}));
    await nextEvent();
    const answer = doc.querySelector("#ask-transcript").children[1];
    for (const state of ["add", "adding", "reveal", "on-map"]) {
        action = state;
        panel.refreshDatasets();
        for (const number of [1, 2]) {
            const buttons = answer.children[number + 1].querySelectorAll("button");
            assert.equal(buttons.length, 2);
            for (const button of buttons) {
                assert.ok(button.getAttribute("aria-label").includes(`Rainfall [${number}]`));
            }
        }
    }
    const transcript = doc.querySelector("#ask-transcript");
    const glacierRows = [];
    for (const year of [2017, 2021]) {
        references.splice(0, references.length, {kind:"dataset", collection:"ice", id:String(year), title:"Glacier area"});
        doc.querySelector("#ask-question").value = "Show glaciers in " + year;
        doc.querySelector("#ask-form").dispatchEvent(new Event("submit", {cancelable:true}));
        await nextEvent();
        glacierRows.push(transcript.children.at(-1).children[2]);
    }
    const copied = [];
    doc.defaultView.navigator = {clipboard:{writeText:async text => copied.push(text)}};
    const first = answer.querySelector("button");
    const last = transcript.children.at(-1).querySelector("button");
    assert.equal(last.getAttribute("aria-label"), "Copy answer 3");
    last.click();
    first.click();
    await nextEvent();
    assert.deepEqual(copied, [
        "Glacier area [1]\n\n[1] Glacier area",
        "May [1] and June [2]\n\n[1] Rainfall\n[2] Rainfall",
    ]);
    for (const state of ["add", "adding", "reveal", "on-map"]) {
        action = state;
        panel.refreshDatasets();
        for (const [index, row] of glacierRows.entries()) {
            const [catalog, map] = row.querySelectorAll("button");
            const origin = "answer " + (index + 2);
            assert.equal(catalog.getAttribute("aria-label"), "Glacier area — View in Catalog, " + origin);
            assert.ok(map.getAttribute("aria-label").startsWith(map.textContent));
            assert.ok(map.getAttribute("aria-label").endsWith(origin));
        }
    }
    panel.destroy();
});

test("Ask keeps a question ready to retry after gateway, network and invalid stream replies", async () => {
    const doc = new FakeRasterControlDocument();
    const get = id => doc.querySelector("#" + id);
    const example = get("flood-example");
    example.setAttribute("data-ask-example", "");
    let reply;
    const panel = initializeAskPanel(doc, {
        workspace: () => ({layers:[]}),
        unlock: async () => {},
        request: async url => url.endsWith("/status") ? Response.json({enabled:true,authorized:true}) : reply(),
    });
    panel.setActive(true);
    await nextEvent();
    get("ask-question").value = "Where is the river?";
    for (reply of [
        () => new Response("<html>Bad gateway</html>", {status:502}),
        () => new Response(null, {status:504}),
        () => { throw new TypeError("Failed to fetch"); },
        () => new Response("not JSON\n"),
        () => new Response(""),
    ]) {
        get("ask-form").dispatchEvent(new Event("submit",{cancelable:true}));
        await nextEvent();
        const message = get("ask-status").textContent;
        assert.match(message, /try (sending .*|)again/i);
        assert.doesNotMatch(message, /JSON|fetch|token|html/i);
        assert.equal(get("ask-question").value, "Where is the river?");
        assert.equal(example.hidden, true);
        assert.equal(get("ask-send").disabled, false);
        assert.equal(get("ask-transcript").children.length, 0);
    }
    panel.destroy();
});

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
    const transcript = get("ask-transcript");
    assert.equal(get("ask-progress").textContent, "Waiting for an answer…");
    assert.equal(get("ask-question").value, "", "the pending question is already visible in the conversation");
    assert.equal(transcript.querySelector(".ask-waiting").children.length, 3);
    assert.equal(transcript.querySelector("button"), null);
    const bytes = new TextEncoder().encode('{"type":"delta","text":"See **café** [1]"}\n');
    const cut = bytes.indexOf(0xc3) + 1;
    writer.enqueue(bytes.slice(0,cut));
    writer.enqueue(bytes.slice(cut));
    await nextEvent();
    assert.equal(transcript.querySelector("strong")?.textContent, "café");
    assert.equal(transcript.querySelector(".ask-waiting"), null);
    assert.equal(get("ask-progress").textContent, "");
    assert.equal(transcript.querySelector("button"), null);
    assert.equal(transcript.children[0].querySelector("p").textContent, "What is **biomass**?");
    writer.enqueue(new TextEncoder().encode('{"type":"reset"}\n'));
    await nextEvent();
    assert.equal(transcript.querySelector("strong"), null);
    assert.equal(transcript.querySelector(".ask-waiting").children.length, 3);
    assert.equal(get("ask-progress").textContent, "Waiting for an answer…");
    writer.enqueue(new TextEncoder().encode('{"type":"delta","text":"**Results**"}\n'));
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
    assert.equal(transcript.querySelector(".ask-waiting"), null);
    assert.equal(transcript.querySelector("button").getAttribute("aria-label"), "Copy answer 1");
    get("ask-question").value = "One more question";
    ask.dispatchEvent(new Event("submit", {cancelable:true}));
    await nextEvent();
    writer.enqueue(new TextEncoder().encode('{"type":"delta","text":"Still checking"}\n{"type":"error","status":403,"detail":"Enter your key."}\n'));
    writer.close();
    await nextEvent();
    assert.equal(get("ask-status").textContent,"Enter your key.");
    assert.equal(get("ask-unlock").hidden,false);
    assert.equal(get("ask-manage-keys").hidden,true);
    assert.equal(ask.hidden,true);
    assert.equal(transcript.children.length,0);
    await panel.refreshAccess();
    get("ask-question").value = "Another topic";
    ask.dispatchEvent(new Event("submit", {cancelable:true}));
    await nextEvent();
    assert.deepEqual(submissions.at(-1).history, []);
    writer.close();
    await nextEvent();
    panel.destroy();
});

test("a blocked clipboard offers the selected answer and never restores a forgotten conversation", async context => {
    const doc = new FakeRasterControlDocument();
    const get = id => doc.querySelector("#" + id);
    const late = Promise.withResolvers();
    const panel = initializeAskPanel(doc, {
        workspace: () => ({layers:[]}),
        request: async url => url.endsWith("/status") ? Response.json({enabled:true,authorized:true}) :
            new Response(JSON.stringify({type:"done",answer:"**Storm** rainfall [1]",references:[
                {kind:"browser", id:"point", title:"Inspect point"},
            ]}) + "\n"),
    });
    context.after(() => panel.destroy());
    panel.setActive(true);
    await nextEvent();
    get("ask-question").value = "Which tool?";
    get("ask-form").dispatchEvent(new Event("submit", {cancelable:true}));
    await nextEvent();
    const copy = get("ask-transcript").querySelector("button");
    copy.click();
    await nextEvent();
    const dialog = get("ask-copy-dialog");
    const field = get("ask-copy-text");
    assert.ok(dialog.open);
    assert.equal(field.selectedText, "Storm rainfall [1]\n\n[1] Inspect point");
    dialog.close();
    assert.equal(field.value, "");
    doc.defaultView.navigator = {clipboard:{writeText: () => late.promise}};
    copy.click();
    panel.clearConversation();
    late.reject(new Error("Permission denied"));
    await nextEvent();
    assert.equal(dialog.open, false);
    assert.equal(field.value, "");
});

test("Ask explains a folder-only grant and accepts another key without losing folder access", async context => {
    const doc = new FakeRasterControlDocument();
    const get = id => doc.querySelector("#" + id);
    const groups = [];
    let ask = false;
    context.mock.method(globalThis, "fetch", async (url, options) => {
        if (url.endsWith("/status")) return Response.json({enabled:true,authorized:ask});
        if (url.endsWith("/permissions")) return Response.json(browserAccess(groups, ask));
        const {block} = JSON.parse(options.body);
        if (block === "Folder key") groups.push("basins");
        if (block === "Ask key") ask = true;
        return Response.json({id:ask ? "ask" : "basins", group:ask ? null : "basins"});
    });
    const panel = initializeAskPanel(doc, {
        unlock:initializeCatalogKeyForm(doc, () => panel.refreshAccess()),
        datasetAction:() => null,
        workspace:() => ({layers:[]}), openReference:async () => {},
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
    assert.match(get("catalog-key-status").textContent, /does not include AskEO.*“Allow AskEO”/);
    assert.equal(doc.activeElement, get("catalog-key-value"));
    get("catalog-key-value").value = "Ask key";
    get("catalog-key-form").dispatchEvent(new Event("submit",{cancelable:true}));
    await nextEvent();
    assert.equal(get("catalog-key-dialog").open, false);
    assert.equal(doc.activeElement, get("ask-question"));
    assert.equal(get("ask-unlock").hidden, true);
    assert.equal(get("ask-manage-keys").hidden, false);
    get("ask-manage-keys").click();
    await nextEvent();
    assert.equal(get("catalog-key-dialog").open, true);
    assert.equal(get("catalog-key-forget").hidden, false);
    assert.match(get("catalog-key-groups").textContent, /basins, AskEO/);
    panel.destroy();
});

test("Key entry distinguishes unconfirmed permissions from a failed AskEO status check", async context => {
    const doc = new FakeRasterControlDocument();
    const get = id => doc.querySelector("#" + id);
    let access = browserAccess([], false);
    let group = "basins";
    let id;
    context.mock.method(globalThis, "fetch", async url =>
        Response.json(url.endsWith("/permissions") ? access : {id,group}));
    const open = initializeCatalogKeyForm(doc, async () => null);
    await open(() => get("ask-question").focus());
    for (const [accepted, groups, ask, saved, keyId] of [
        ["basins", [], false, false],
        ["basins", ["forests"], true, false],
        [null, ["basins"], false, false],
        [null, [], true, true],
        ["basins", ["basins"], false, true],
        ["basins", ["basins"], false, false, "another-basin-key"],
        [null, [], true, false, "another-ask-key"],
    ]) {
        group = accepted;
        id = keyId ?? group ?? "ask";
        access = browserAccess(groups, ask);
        const result = await redeemCatalogKey("Inline key");
        if (saved) assert.equal(result.warning, null);
        else assert.match(result.warning, /cookies.*again/i);
        assert.deepEqual(result.access, access);
        get("catalog-key-value").value = "Example key";
        get("catalog-key-form").dispatchEvent(new Event("submit",{cancelable:true}));
        await nextEvent();
        const message = get("catalog-key-status").textContent;
        assert.match(message, saved ? /Could not check AskEO access/ : /cookies.*again/i);
        assert.equal(get("catalog-key-value").value, "");
        assert.equal(get("catalog-key-forget").hidden, !groups.length && !ask);
    }
});

test("an accepted key can be checked again without resubmitting it after a failed permissions read", async context => {
    const doc = new FakeRasterControlDocument();
    const get = id => doc.querySelector("#" + id);
    let submitted = 0, offline = false;
    context.mock.method(globalThis, "fetch", async url => {
        if (url.endsWith("/permissions")) {
            if (offline) throw new TypeError("Failed to fetch");
            return Response.json(browserAccess(submitted ? ["forests"] : [], false));
        }
        submitted++;
        offline = true;
        return Response.json({id:"forests", group:"forests"});
    });
    let refreshes = 0;
    const open = initializeCatalogKeyForm(doc, async () => { refreshes++; return null; });
    await open(() => get("ask-question").focus());
    get("catalog-key-value").value = "Forest key";
    get("catalog-key-form").dispatchEvent(new Event("submit",{cancelable:true}));
    await nextEvent();
    assert.match(get("catalog-key-status").textContent, /Key accepted.*check/i);
    assert.equal(get("catalog-key-value").value, "");
    assert.equal(get("catalog-key-recheck").hidden, false);
    offline = false;
    get("catalog-key-recheck").click();
    await nextEvent();
    assert.equal(submitted, 1);
    assert.equal(refreshes, 2, "Refresh the Catalog and Ask after the successful retry");
    assert.match(get("catalog-key-groups").textContent, /forests/);
    assert.equal(get("catalog-key-recheck").hidden, true);
});

test("forgetting keys clears this tab's Ask turns only after success, including a late reply", async context => {
    const doc = new FakeRasterControlDocument();
    const get = id => doc.querySelector("#" + id);
    const submissions = [];
    const late = Promise.withResolvers();
    let allowed = true, denyRemoval = true;
    context.mock.method(globalThis, "fetch", async (url, options) => {
        if (url.endsWith("/permissions")) return Response.json(browserAccess([], allowed));
        if (url.endsWith("/status")) return Response.json({enabled:true,authorized:allowed});
        if (url.endsWith("/messages")) {
            submissions.push(JSON.parse(options.body));
            if (submissions.length === 2) await late.promise;
            return new Response(JSON.stringify({type:"done",answer:"Result",references:[]}) + "\n");
        }
        if (options.method === "DELETE" && denyRemoval) return Response.json({detail:"Try again."},{status:503});
        allowed = options.method === "POST";
        return allowed ? Response.json({id:"ask", group:null}) : new Response(null,{status:204});
    });
    const open = initializeCatalogKeyForm(doc, async ({forgotten}) => {
        if (forgotten) panel.clearConversation();
        return panel.refreshAccess();
    });
    const panel = initializeAskPanel(doc, {workspace: () => ({layers:[]}), unlock:open});
    context.after(() => panel.destroy());
    panel.setActive(true);
    await nextEvent();
    for (const text of ["Private question", "Delayed"]) {
        get("ask-question").value = text;
        get("ask-form").dispatchEvent(new Event("submit", {cancelable:true}));
        await nextEvent();
    }
    get("ask-manage-keys").click();
    await nextEvent();
    get("catalog-key-forget").click();
    await nextEvent();
    assert.equal(get("ask-transcript").children.length, 4);
    denyRemoval = false;
    get("catalog-key-forget").click();
    await nextEvent();
    assert.equal(get("ask-transcript").children.length, 0);
    assert.equal(get("ask-question").value, "");
    assert.equal(get("ask-index").textContent, "");
    get("catalog-key-value").value = "Another key";
    get("catalog-key-form").dispatchEvent(new Event("submit", {cancelable:true}));
    await nextEvent();
    get("ask-question").value = "Fresh question";
    get("ask-form").dispatchEvent(new Event("submit", {cancelable:true}));
    await nextEvent();
    late.resolve();
    await nextEvent();
    assert.equal(submissions.length, 3);
    assert.deepEqual(submissions.at(-1).history, []);
    assert.equal(get("ask-index").textContent, "Answer 1 of 1");
    assert.equal(get("ask-transcript").children.length, 2);
    assert.equal(get("ask-status").textContent, "");
});

test("a late AskEO check cannot dismiss a reopened key dialog or move focus", async context => {
    const doc = new FakeRasterControlDocument();
    const get = id => doc.querySelector("#" + id);
    const check = Promise.withResolvers();
    let ask = false;
    context.mock.method(globalThis, "fetch", async (url, options) => {
        if (url.endsWith("/permissions")) return Response.json(browserAccess([], ask));
        ask = options.method === "POST";
        return Response.json({id:"ask", group:null});
    });
    const open = initializeCatalogKeyForm(doc, () => check.promise);
    await open(() => get("ask-question").focus());
    get("catalog-key-value").value = "Ask key";
    get("catalog-key-form").dispatchEvent(new Event("submit",{cancelable:true}));
    await nextEvent();
    assert.doesNotMatch(get("catalog-key-status").textContent, /remembered/);
    get("catalog-key-close").click();
    await open(() => get("ask-question").focus());
    get("catalog-key-value").value = "Next key";
    check.resolve({enabled:true,authorized:true});
    await nextEvent();
    assert.equal(get("catalog-key-dialog").open, true);
    assert.equal(doc.activeElement, get("catalog-key-value"));
    assert.equal(get("catalog-key-value").value, "Next key");
    get("catalog-key-form").dispatchEvent(new Event("submit",{cancelable:true}));
    await nextEvent();
    assert.equal(get("catalog-key-dialog").open, false);
    assert.equal(doc.activeElement, get("ask-question"));
    await open(() => get("ask-question").focus());
    get("catalog-key-forget").click();
    await nextEvent();
    assert.equal(get("catalog-key-forget").hidden, true);
    assert.equal(get("catalog-key-status").textContent, "Access keys forgotten in this browser.");
});

import assert from "node:assert/strict";
import test from "node:test";
import {PlanningController} from "../../src/planning/controller.js";
import {PlanningView} from "../../src/planning/view.js";
import {SummaryControlDocument} from "../../test-support/processing/summary-document.js";

/** Return complete presentation state for the retained author form.
 * @return {Object} Editor state with a same-view AOI and parcel role.
 */
function editorState() {
    return {page: "editor", active: true, loading: false, saving: false, error: "", message: "", library: [], libraryStatus: {phase: "idle"}, dirty: true,
        choices: [{key: "custom", label: "Restoration parcels", filterSummary: "Region is north", idFields: [{name: "parcel_id", type: "int"}]}],
        draft: {title: "<script>text only</script>", aoiKey: "custom", parcelKey: "custom", parcelIdField: "parcel_id",
            interventions: [{id: "first", label: "Reforestation"}, {id: "second", label: "Silvopasture"}]},
        idCheck: {phase: "idle", message: ""}};
}

test("saved tool feedback follows the current list request and stays out of the editor", async () => {
    const view = new PlanningView(new SummaryControlDocument());
    let reply = Promise.withResolvers();
    const controller = new PlanningController({
        view, api: {list: () => reply.promise}, getLayerChoices: () => [], onClose() {},
    });

    const first = controller.loadLibrary();
    assert.equal(view.retryLibrary.hidden, true);
    assert.match(view.message.textContent, /loading saved planning tools/i);
    assert.equal(view.tools.children.length, 0);
    assert.equal(view.create.disabled, false);
    reply.reject(new Error("Temporarily unavailable")); await first;
    assert.equal(view.retryLibrary.hidden, false);
    assert.match(view.error.textContent, /temporarily unavailable/i);
    assert.equal(view.tools.children.length, 0);

    reply = Promise.withResolvers();
    view.retryLibrary.dispatchEvent(new Event("click"));
    assert.equal(view.retryLibrary.hidden, true);
    assert.equal(view.error.hidden, true);
    reply.resolve([{id: "tool-a", title: "Wetland restoration"}]); await new Promise(setImmediate);
    assert.equal(view.retryLibrary.hidden, true);
    assert.equal(view.tools.children[0].textContent, "Wetland restoration");
    assert.equal(view.message.hidden, true);

    reply = Promise.withResolvers();
    const refresh = controller.loadLibrary();
    assert.equal(view.tools.children[0].textContent, "Wetland restoration");
    assert.equal(view.tools.getAttribute("aria-busy"), "true");
    controller.newTool();
    reply.reject(new Error("Library request failed")); await refresh;
    assert.equal(view.error.hidden, true);

    reply = Promise.withResolvers();
    controller.showLibrary();
    const obsolete = reply;
    reply = Promise.withResolvers();
    const latest = controller.loadLibrary();
    obsolete.resolve([{id: "tool-b", title: "Old list"}]); await Promise.resolve();
    assert.match(view.message.textContent, /loading saved planning tools/i);
    assert.equal(view.tools.children[0].textContent, "Wetland restoration");
    reply.resolve([]); await latest;
    assert.equal(view.tools.children[0].textContent, "No planning tools saved yet.");
    assert.equal(view.tools.getAttribute("aria-busy"), "false");
    controller.destroy();
});

test("library choices protect unfinished names and interventions until the author discards them", async () => {
    const document = new SummaryControlDocument(), loads = [];
    document.body = document.createElement("body");
    const view = new PlanningView(document);
    const api = {list: async () => [{id: "wetland", title: "Wetland restoration"}],
        get: async id => { loads.push(id); throw new Error("Temporarily unavailable"); }};
    const controller = new PlanningController({view, api, getLayerChoices: () => [], onClose() {}, newId: () => "plant"});
    view.create.click();
    controller.editTitle("Forest plan");
    controller.addIntervention();
    controller.editIntervention("plant", "Native trees");
    view.back.click();
    await new Promise(setImmediate);
    view.create.click();
    assert.equal(controller.state.draft.title, "Forest plan");
    assert.equal(view.replacement.open, true);
    assert.equal(view.replacement.parentNode, document.body);
    view.keepEditing.click();
    assert.equal(controller.state.page, "editor");
    assert.equal(controller.state.draft.interventions[0].label, "Native trees");
    view.back.click();
    await new Promise(setImmediate);
    view.tools.children[0].click();
    assert.deepEqual(loads, []);
    assert.match(view.replaceMessage.textContent, /Forest plan.*Wetland restoration/);
    view.replacement.close();
    view.resume.click();
    assert.equal(controller.state.draft.title, "Forest plan");
    view.back.click();
    await new Promise(setImmediate);
    view.tools.children[0].click();
    view.discard.click();
    await new Promise(setImmediate);
    assert.deepEqual(loads, ["wetland"]);
    assert.equal(controller.state.draft.title, "Forest plan");
    view.create.click();
    view.discard.click();
    assert.equal(controller.state.draft.title, "");
    assert.deepEqual(controller.state.draft.interventions, []);
    assert.equal(controller.state.dirty, false);
    controller.destroy();
});

test("participant links keep unsaved work in its tab and retain their original destination", () => {
    const view = new PlanningView(new SummaryControlDocument()), state = editorState();
    view.addScenarioView(() => {});
    state.page = "library";
    state.library = [{id: "wetland", title: "Wetland restoration"}];
    for (const dirty of [true, false]) {
        state.dirty = dirty;
        view.render(state, new Map());
        const link = view.tools.children[0].children[1];
        assert.equal(link.href, "/?planningTool=wetland");
        assert.equal(link.target === "_blank", dirty);
        assert.equal(link.getAttribute("aria-label").includes("new tab"), dirty);
        assert.equal(link.textContent.includes("new tab"), dirty);
    }
});

test("real shell controls expose linked role filters and preserve intervention input focus while typing", () => {
    const document = new SummaryControlDocument(), view = new PlanningView(document), events = [];
    view.bind({onOpen: () => events.push("open"), onClose: () => events.push("close"), onFilter: role => events.push(role), onIntervention: (...values) => events.push(values), onSave: () => events.push("save")});
    const state = editorState(); view.render(state, new Map());
    const guidance = view.form.children.map(child => child.textContent).join(" ");
    assert.match(guidance, /link.*browser.*scenarios.*private/i);
    assert.equal(view.title.value, state.draft.title); assert.equal(view.aoi.value, "custom"); assert.equal(view.parcels.value, "custom");
    assert.equal(view.aoiSummary.textContent, "Region is north"); assert.equal(view.parcelSummary.textContent, "Region is north");
    view.openButton.dispatchEvent(new Event("click")); view.aoiFilter.dispatchEvent(new Event("click")); view.parcelFilter.dispatchEvent(new Event("click"));
    const input = view.interventionRows.get("first").input; input.focus(); input.value = "Native forest"; input.dispatchEvent(new Event("input"));
    state.draft.interventions[0].label = "Native forest"; view.render(state, new Map());
    assert.equal(view.interventionRows.get("first").input, input); assert.equal(document.activeElement, input);
    view.form.dispatchEvent(new Event("submit", {cancelable: true}));
    assert.deepEqual(events, ["open", "aoi", "parcels", ["first", "Native forest"], "save"]);
    assert.equal(input.getAttribute("aria-label"), "Intervention 1 name");
    document.querySelector("#close-planning").dispatchEvent(new Event("click"));
    assert.equal(events.at(-1), "close");
    view.destroy();
    view.openButton.dispatchEvent(new Event("click"));
    view.close.dispatchEvent(new Event("click"));
    assert.equal(events.length, 6);
});

test("unavailable saved layer is explicit and save progress disables editing", () => {
    const view = new PlanningView(new SummaryControlDocument()), state = editorState(); view.bind({});
    state.draft.parcelKey = "missing:parcel-layer";
    view.render(state, new Map([["parcel-layer", {customName: "Saved parcels", catalogItem: {id: "source"}}]]));
    assert.equal(view.parcels.value, "missing:parcel-layer"); assert.match(view.parcelSummary.textContent, /Saved parcels.*couldn’t restore/);
    assert.equal(view.parcelFilter.disabled, true); assert.equal(view.idField.disabled, true);
    state.saving = true; state.error = "IDs are not unique"; view.render(state, new Map());
    assert.equal(view.saveButton.disabled, true); assert.equal(view.title.disabled, true);
    assert.equal(view.interventionRows.get("first").input.disabled, true); assert.equal(view.error.hidden, false);
    assert.equal(view.error.getAttribute("role"), "alert"); assert.equal(view.panel.getAttribute("aria-busy"), "true");
});

test("intervention limit disables Add with the limit explained in the form", () => {
    const view = new PlanningView(new SummaryControlDocument()), state = editorState(); view.bind({});
    state.draft.interventions = Array.from({length: 64}, (_, index) => ({id: String(index), label: `Choice ${index}`}));
    view.render(state, new Map()); assert.equal(view.addIntervention.disabled, true);
    state.draft.interventions.pop(); view.render(state, new Map()); assert.equal(view.addIntervention.disabled, false);
});

test("drawn parcels show automatic IDs and restore Catalog ID controls when the parcel source changes", () => {
    const view = new PlanningView(new SummaryControlDocument()), state = editorState(); view.bind({});
    state.choices[0].builtInId = "id";
    state.choices[0].idFields = [{name: "id", type: "str"}];
    state.draft.parcelIdField = "id";
    view.render(state, new Map());
    assert.equal(view.idField.value, "id"); assert.equal(view.idField.disabled, true);
    assert.equal(view.checkIds.hidden, true);
    assert.match(view.idField.children[1].textContent, /Polygon ID \(automatic\)/);
    assert.match(view.idHelp.textContent, /permanent ID.*Names and notes can repeat/);
    const help = view.form.children.find(child => child.id === view.saveButton.getAttribute("aria-describedby"));
    assert.match(help.textContent, /scenarios link.*latest saved polygons.*hidden by filters/i);
    assert.match(help.textContent, /only the browser that created a drawing can edit it/i);
    assert.match(help.textContent, /scenarios stay private/i);
    state.choices.push({key: "catalog", label: "Counties", filterSummary: "", idFields: []});
    for (const [aoiKey, parcelKey] of [["custom", "catalog"], ["catalog", "custom"]]) {
        Object.assign(state.draft, {aoiKey, parcelKey});
        view.render(state, new Map());
        assert.match(help.textContent, /latest saved polygons/);
    }
    state.draft.aoiKey = "custom";
    delete state.choices[0].builtInId;
    state.choices[0].idFields = [{name: "parcel_id", type: "int"}];
    state.draft.parcelIdField = "parcel_id";
    view.render(state, new Map());
    assert.equal(view.idField.disabled, false); assert.equal(view.checkIds.hidden, false);
    assert.match(view.idHelp.textContent, /original text or integer field/);
    assert.doesNotMatch(help.textContent, /drawing|polygon/i);
});

test("an open scenario puts the active editor before lists while keeping the scenario switch and paging", () => {
    const owner = new PlanningView(new SummaryControlDocument(), {onDataTools() {}});
    const view = owner.addScenarioView(() => {});
    const selected = {id:{value:"C15"}, properties:{name:"Water meadow"}};
    const scenario = {id:"mine",name:"Spring planting"};
    const state = {tool:{title:"Management",interventions:[{id:"trees",label:"Plant trees"}]},
        scenario:null,scenarios:[scenario],page:{offset:0,rows:[],nextOffset:null},selected:null,
        assignments:new Map(),excluded:new Set(),busy:false,saving:false,message:"",error:"",choice:null};
    owner.render({...editorState(), page:"participant"}, new Map());
    view.render(state, false, false);
    assert.equal(view.switcher.open, true);
    assert.equal(view.back.hidden, false);
    assert.equal(view.roster.hidden, true);
    owner.document.body = owner.document.createElement("body");
    owner.document.body.focus();
    Object.assign(state, {scenario, selected, page:{offset:0,rows:[selected],nextOffset:null}});
    view.render(state, false, false);
    assert.equal(view.switcher.open, false);
    assert.ok(owner.document.activeElement === view.summary);
    assert.equal(view.selection.textContent, "Water meadow · C15");
    assert.deepEqual(view.roster.children, [view.pick, view.editor]);
    assert.deepEqual(view.root.children, [view.switcher, view.roster, view.status, view.error, view.lists]);
    assert.equal(view.count.textContent, "1");
    assert.equal(view.pages.hidden, true);
    assert.equal(view.assigned.children[0].textContent, "None saved");
    assert.equal(view.locate.disabled, true);
    state.choice = "trees";
    view.switcher.open = true;
    view.name.value = "Future plan";
    view.render(state, true, false);
    assert.equal(view.switcher.open, true);
    assert.equal(view.name.value, "Future plan");
    assert.equal(view.status.textContent, "Unsaved change");
    assert.match(view.parcels.children[0].textContent, /Unassigned/);
    assert.equal(view.save.disabled, false);
    state.assignments.set("C15", {parcelId:selected.id,interventionId:"trees"});
    state.page.nextOffset = 25;
    state.busy = true;
    view.render(state, false, false);
    assert.equal(view.pages.hidden, false);
    assert.equal(view.next.disabled, true);
    state.busy = false;
    view.render(state, false, false);
    assert.equal(view.previous.disabled, true);
    assert.equal(view.next.disabled, false);
    assert.equal(view.assigned.children[0].textContent, "C15 · Plant trees");
    assert.equal(view.parcels.children[0].title, "Water meadow · C15 · Intervention “Plant trees”");
    assert.equal(view.locate.disabled, false);
    state.page = {offset:25,rows:[selected],nextOffset:null};
    view.render(state, false, false);
    assert.equal(view.pages.hidden, false);
    assert.equal(view.previous.disabled, false);
    assert.equal(view.next.disabled, true);
    state.page = {offset:0,rows:[],nextOffset:null};
    state.excluded.add("C15");
    view.render(state, false, false);
    assert.match(view.selection.textContent, /C15.*Outside current filter/);
    assert.match(view.assigned.children[0].textContent, /C15.*Outside current filter/);
    assert.match(view.pagination.textContent, /No parcels/);
    assert.equal(view.pagination.hidden, false);
    owner.render({...editorState(), page:"library"}, new Map());
    assert.equal(view.back.hidden, true);
});

test("parcel choices distinguish clearing from a saved intervention named Unassigned", () => {
    const owner = new PlanningView(new SummaryControlDocument());
    const view = owner.addScenarioView(() => {});
    const selected = {id:{value:"47"}, properties:{name:"Meadow"}};
    const scenario = {id:"mine",name:"Spring"};
    const state = {tool:{title:"Management",interventions:[{id:"keep",label:"Unassigned"}]},
        scenario,scenarios:[scenario],page:{offset:0,rows:[selected],nextOffset:null},selected,
        assignments:new Map(),excluded:new Set(),busy:false,saving:false,message:"",error:"",choice:null};
    view.render(state, false);
    const cleared = view.parcels.children[0].textContent;
    assert.equal(view.current.textContent, "Spring");
    assert.equal(view.editor.getAttribute("aria-describedby"), view.current.id);
    assert.equal(view.selection.textContent, "Meadow · 47");
    assert.match(view.choice.children[0].textContent, /no intervention|clear/i);
    assert.match(view.choice.children[1].textContent, /assign.*Unassigned/i);
    state.assignments.set("47", {parcelId:selected.id,interventionId:"keep"});
    state.choice = "keep";
    view.render(state, false);
    assert.notEqual(view.parcels.children[0].textContent, cleared);
    for (const list of [view.parcels, view.assigned]) assert.match(list.children[0].textContent, /intervention.*Unassigned/i);
    state.choice = null;
    view.render(state, true);
    assert.match(view.save.textContent, /clear/i);
});

test("a missed map pick is announced beside the selection command without moving focus", () => {
    const owner = new PlanningView(new SummaryControlDocument());
    const view = owner.addScenarioView(() => {});
    const scenario = {id: "mine", name: "Spring"};
    const state = {tool: {title: "Management", interventions: []}, scenario, scenarios: [scenario],
        page: {offset: 0, rows: [], nextOffset: null}, assignments: new Map(), excluded: new Set(),
        message: "", pickMessage: "No parcel at that location.", error: ""};
    view.root.hidden = false;
    view.render(state, false, false);
    assert.equal(view.pickFeedback.textContent, state.pickMessage);
    assert.equal(view.pickFeedback.getAttribute("role"), "status");
    assert.equal(view.pickButton.getAttribute("aria-describedby"), view.pickFeedback.id);
    assert.deepEqual(view.pick.children, [view.pickButton, view.pickFeedback]);
    assert.equal(view.status.textContent, "");
    view.render(state, false, false);
    assert.deepEqual(view.pick.scrollRequests, [{block: "nearest"}]);
    state.pickMessage = "";
    view.render(state, false, true);
    assert.equal(view.pickFeedback.textContent, "");
    assert.equal(view.pickButton.textContent, "Cancel parcel selection");
});

test("an unavailable drawn reference keeps an actionable label without a Catalog identity", () => {
    const view = new PlanningView(new SummaryControlDocument()), state = editorState(); view.bind({});
    state.draft.aoiKey = "missing:drawing-view";
    view.render(state, new Map([["drawing-view", {drawingLayerId: "opaque-source"}]]));
    assert.match(view.aoiSummary.textContent, /Drawn polygons.*couldn’t restore/);
    assert.equal(view.aoiFilter.disabled, true);
});

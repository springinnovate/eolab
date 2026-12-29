import assert from "node:assert/strict";
import test from "node:test";
import {ScenarioWorkspace} from "../../src/planning/scenario-workspace.js";

/** Construct two pages and one independently saved private decision.
 * @return {Object} Workspace, service calls, displayed map labels, and mutable fixture controls.
 */
function fixture() {
    const rows = Array.from({length:27}, (_, index) => ({id:{type:"integer",value:String(9007199254740993n+BigInt(index))},
        properties:{},focus:{bounds:[index,0,index+1,1],position:[index+0.5,0.5]}}));
    const tool = {id:"tool", revision:2,parcelIdField:"original",parcelLayerId:"parcels",layers:[{id:"parcels"}],
        interventions:[{id:"restore",label:"Restore wetland"}]};
    const controls = {hidden:false,fail:false};
    let scenario = {id:"mine",toolId:"tool",toolRevision:2,revision:1,name:"Wetlands"};
    const assignments = new Map(), calls = [], markers = [];
    const picks = [];
    const workspace = new ScenarioWorkspace({
        requestParcelPick: (name, finish) => {
            picks.push({name, finish});
            return () => finish(null);
        },
        api:{
            definition:async () => tool, scenarios:async () => [scenario],
            assignments:async () => new Map(assignments),
            assign:async (previous, toolRevision, parcelId, interventionId) => {
                assert.equal(previous.revision,scenario.revision); assert.equal(toolRevision,2);
                if (controls.fail) throw new Error("Could not save the assignment.");
                if (interventionId) assignments.set(parcelId.value,{parcelId,interventionId}); else assignments.delete(parcelId.value);
                scenario = {...scenario, revision:scenario.revision+1}; return scenario;
            },
        }, view:{bind(){},render(){}}, restoreLayers:async () => [{id:"parcels",key:"live"}],
        getSource:() => ({version:String(controls.hidden),read:async query => {
            calls.push(query);
            const visible = controls.hidden ? rows.slice(0,25) : rows;
            if (query.locate) {
                const offset = Array.isArray(query.locate) ? 26 : visible.findIndex(row => row.id.value === query.locate.value);
                return {rows:visible[offset] ? [visible[offset]] : [],offset};
            }
            const {offset,limit} = query;
            return {rows:visible.slice(offset,offset+limit),offset,nextOffset:visible.length>offset+limit ? offset+limit : null};
        }}),
        showLocation:(focus,label,zoom) => { markers.push({focus,label,zoom}); return () => markers.push(null); },
    });
    return {workspace,rows,controls,calls,markers,picks};
}

test("a map click selects the same lossless ID on page two, and saving or clearing updates its map label", async () => {
    const {workspace,rows,calls,markers,picks} = fixture();
    workspace.setActive(true);
    await workspace.open("tool"); await workspace.chooseScenario("mine");
    assert.equal(picks.length,0);
    workspace.toggleMapPick();
    assert.equal(picks[0].name, "Wetlands");
    await picks[0].finish([26.5,0.5]);
    assert.deepEqual(workspace.state.selected.id,rows[26].id);
    assert.equal(workspace.state.page.offset,25);
    assert.deepEqual(calls.at(-1),{offset:25,limit:25});
    workspace.edit("restore");
    workspace.toggleMapPick();
    assert.equal(picks.length,1, "an unsaved change keeps its parcel");
    await workspace.save();
    assert.match(markers.at(-1).label,/9007199254741019 · Restore wetland/);
    await workspace.chooseScenario("mine"); await workspace.select(rows[26].id);
    assert.equal(workspace.state.choice,"restore"); assert.equal(markers.at(-1).zoom,true);
    workspace.edit(null); await workspace.save();
    assert.match(markers.at(-1).label,/Unassigned/);
    assert.equal(workspace.state.assignments.size,0);
    assert.match(workspace.state.message, /cleared/i);
    const cleared = markers.at(-1).label;
    workspace.state.tool.interventions.push({id:"keep",label:"Unassigned"});
    workspace.edit("keep"); await workspace.save();
    assert.notEqual(markers.at(-1).label, cleared);
    assert.match(markers.at(-1).label,/intervention.*Unassigned/i);
    assert.match(workspace.state.message, /saved.*Unassigned/i);
    assert.equal(workspace.state.assignments.get(rows[26].id.value).interventionId, "keep");
});

test("a missed map pick reports the filtered result and preserves the previous editor and assignment", async () => {
    const {workspace, rows, controls, markers, picks} = fixture();
    controls.hidden = true;
    workspace.setActive(true);
    await workspace.open("tool"); await workspace.chooseScenario("mine");
    workspace.toggleMapPick();
    await picks.at(-1).finish([26.5, 0.5]);
    assert.equal(workspace.state.pickMessage, "No parcel at that location.");
    assert.equal(workspace.state.selected, null);
    await workspace.select(rows[0].id); workspace.edit("restore"); await workspace.save();
    const before = markers.length;
    workspace.toggleMapPick();
    await picks.at(-1).finish([26.5, 0.5]);
    assert.equal(workspace.state.pickMessage, "No parcel at that location.");
    assert.equal(workspace.state.message, "");
    assert.equal(workspace.state.selected, rows[0]);
    assert.equal(workspace.state.choice, "restore");
    assert.equal(workspace.state.scenario.revision, 2);
    assert.equal(markers.length, before);
    workspace.toggleMapPick();
    assert.equal(workspace.state.pickMessage, "");
    picks.at(-1).finish(null);
    assert.equal(workspace.state.selected, rows[0]);
    workspace.toggleMapPick();
    await picks.at(-1).finish([26.5, 0.5]);
    await workspace.select(rows[1].id);
    assert.equal(workspace.state.pickMessage, "");
    assert.equal(workspace.state.selected, rows[1]);
});

test("save failures keep edits, and filter changes retain excluded assignments through re-inclusion", async () => {
    const {workspace,rows,controls} = fixture();
    workspace.setActive(true); await workspace.open("tool"); await workspace.chooseScenario("mine");
    await workspace.select(rows[26].id); workspace.edit("restore");
    controls.fail = true; await workspace.save();
    assert.equal(workspace.dirty,true); assert.match(workspace.state.error,/Could not save/);
    await workspace.select(rows[0].id); assert.equal(workspace.state.selected.id.value,rows[26].id.value);
    controls.fail = false; await workspace.save();
    controls.hidden = true; workspace.sourcesChanged(); await new Promise(resolve => setImmediate(resolve));
    assert.equal(workspace.state.excluded.has(rows[26].id.value),true);
    assert.equal(workspace.state.selected.focus,null); assert.equal(workspace.state.choice,"restore");
    controls.hidden = false; workspace.sourcesChanged(); await new Promise(resolve => setImmediate(resolve));
    assert.equal(workspace.state.excluded.size,0); assert.deepEqual(workspace.state.selected.focus,rows[26].focus);
    assert.equal(workspace.state.choice,"restore");
});

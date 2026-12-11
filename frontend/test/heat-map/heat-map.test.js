import test from "node:test";
import assert from "node:assert/strict";
import {calculateHeatCounts, classifyHeatCounts, heatCutoff, heatMapSubmission, heatMapStyle} from "../../src/heat-map/heat-map-calculation.js";
import {HeatMapController} from "../../src/heat-map/heat-map-controller.js";

const source = i => ({collectionId:"flood", itemId:"band-" + i});
const stats = {validSampleCount:5, sampleMinimum:0, sampleMaximum:100, percentiles:{p05:5,p50:50,p95:95},
    histogram:{edges:[0,100],counts:[5]}};
const viewport = {bounds:{west:0,south:0,east:1,north:1},pixelSize:250};
const model = {id:"raster-calculator",version:"1.0.0",definitionSha256:"a".repeat(64)};
const pause = ms => new Promise(resolve=>setTimeout(resolve,ms));

test("24 cutoff comparisons preserve absolute values, direction, and all sources on the map grid", () => {
    const rows=Array.from({length:24},(_,i)=>({source:source(i),cutoff:i===3?-5:i,atMost:i===23}));
    const doc=heatMapSubmission(model,rows,viewport,"request-key");
    assert.deepEqual(doc.inputs.area,{kind:"selectedArea",selectedBounds:viewport.bounds});
    assert.deepEqual(doc.inputs.calculation.grid,{kind:"custom",crs:"EPSG:3857",pixelSize:[250,250]});
    assert.deepEqual(doc.inputs.calculation.layers.map(r=>r.source),rows.map(r=>r.source));
    assert.match(doc.inputs.calculation.expression,/\(r3>=-5\)/);
    assert.match(doc.inputs.calculation.expression,/\(r23<=23\)/);
    const depths=[0];for(const c of doc.inputs.calculation.expression) depths.push(depths.at(-1)+(c==="("?1:c===")"?-1:0));
    assert.ok(Math.max(...depths)<10);
    assert.equal(heatCutoff({custom:false,stats},50),50);
    assert.equal(heatCutoff({custom:true,unit:"percentile",percentile:95,stats},50),95);
    assert.equal(heatCutoff({custom:true,unit:"value",value:0},90),0);
    assert.equal(heatCutoff({custom:false,stats:null},90),null);
    const {style,legend}=heatMapStyle(24,20);
    assert.deepEqual(style.categories.map(c=>c.value),[20,21,22,23,24]);
    assert.equal(legend.kind,"gradient");
    assert.deepEqual(legend.labels,["20","24"]);
    assert.deepEqual(heatMapStyle(4,1).legend.labels,["1","2","3","4"]);
    assert.deepEqual(heatMapStyle(20,1).legend.labels,["1","20"]);
    assert.deepEqual(heatMapStyle(4,4).legend.labels,["4"]);
    assert.deepEqual(heatMapStyle(1,0).legend.labels,["0","1"]);
    assert.match(legend.gradient, /#c44c40 0% 75%, #aa2d3b 100%/);
    assert.equal(style.unmapped.opacity,0);
    assert.deepEqual(heatMapStyle(1,0).style.categories.map(c=>c.value),[0,1]);
});

test("only the latest calculation paints, minimum changes reuse the result, and exit restores the ordinary map",async()=>{
    const submissions=[],pending=[],drawn=[],released=[],reads=[],modeChanges=[];
    const api={discoverModels: async()=>[model],submitModelRun: req=>{submissions.push(req);return new Promise(done=>pending.push(done));},
        deleteModelRun: async id=>released.push(id)};
    const c=new HeatMapController({api,view:{render(){}},onModeChange:active=>modeChanges.push(active),viewport:()=>viewport,loadStatistics:async s=>{reads.push(s);return stats;},
        publish:async({source:s})=>({layerName:s.jobId}),prepare:async()=>{},display:layers=>drawn.push(layers)});
    c.setAvailable(true);
    c.setLayers(Array.from({length:24},(_,i)=>({key:"k"+i,source:source(i),label:"Layer "+i,visible:false})));
    c.setPanel(true);
    await pause(240);assert.equal(reads.length,24);assert.equal(submissions.length,1);
    c.edit("overall",50);c.edit("overall",95);await pause(240);
    assert.ok(Number.isFinite(c.updateStartedAt));assert.equal(c.lastUpdateMs,null);
    assert.equal(submissions.length,2);assert.match(submissions[1].inputs.calculation.expression,/r23>=95/);
    const finish=(i,id)=>pending[i]({status:"ready",jobId:id,artifacts:{files:[{artifactId:"a",role:"result",mediaType:"image/tiff"}]}});
    finish(1,"new"); await pause(1);
    const duration=c.lastUpdateMs;
    assert.ok(Number.isFinite(duration));assert.equal(c.updateStartedAt,null);
    finish(0,"obsolete");await pause(1);
    assert.equal(drawn.at(-1)[0].layerName,"new");assert.deepEqual(released,["obsolete"]);
    c.setPanel(false);assert.equal(c.active,true);c.edit("minimum","all");await pause(1);
    assert.deepEqual(modeChanges,[true],"Hiding the heat controls keeps the data workspace locked");
    assert.deepEqual(drawn.at(-1)[0].styleDefinition.categories.map(r=>r.value),[24]);assert.equal(submissions.length,2);
    assert.equal(c.lastUpdateMs,duration);
    c.exit();await pause(1);assert.equal(drawn.at(-1),null);assert.deepEqual(released,["obsolete","new"]);
    assert.equal(c.overall,95);
    assert.equal(c.lastUpdateMs,null);
    assert.deepEqual(modeChanges,[true,false]);
});

test("missing source statistics wait for the layer or an explicit value; no partial heat map is submitted",async()=>{
    const submitted=[], visible=[];
    const c=new HeatMapController({api:{discoverModels:async()=>[model],submitModelRun:async req=>{submitted.push(req);throw Error("stop");}},
        view:{render(){}},viewport:()=>viewport,loadStatistics:async()=>{throw Error("Source unavailable");},display:x=>visible.push(x)});
    c.setAvailable(true);c.setLayers([{key:"k",label:"Flood",source:source(0)}]);c.setPanel(true);
    await pause(230);assert.equal(submitted.length,0);assert.match(c.message,/Source unavailable/);
    c.edit("marker",0,"k");await pause(240);assert.equal(submitted.length,1);assert.match(submitted[0].inputs.calculation.expression,/r0>=0/);
    c.edit("included",false,"k");assert.equal(c.active,true);assert.deepEqual(visible.at(-1),[]);
    c.setAvailable(false);assert.equal(c.active,false); assert.equal(visible.at(-1),null);
});

test("a single changed threshold reuses the aligned counts including on ties, and pan or inclusion changes rebuild", async () => {
    const requests = [];
    const id = "a".repeat(32), artifactId = "b".repeat(32);
    const api = {submitModelRun: async request => {
        requests.push(request.inputs.calculation);
        return {jobId:id, status:"ready", artifacts:{files:[{role:"result", mediaType:"image/tiff", artifactId}]}};
    }};
    const rules = Array.from({length:24}, (_, i) => ({source:source(i), cutoff:i, atMost:false}));
    const signal = new AbortController().signal;
    const count = await calculateHeatCounts(api, model, rules, viewport, null, signal, ()=>{});
    const previous = {...count, rules, viewport};
    const next = rules.with(4, {...rules[4], cutoff:8, atMost:true});
    await calculateHeatCounts(api, model, next, viewport, previous, signal, ()=>{});
    assert.deepEqual(requests.at(-1).layers.map(layer => layer.source), [count.source, source(4)]);
    assert.equal(requests.at(-1).expression, "r0-(r1>=4)+(r1<=8)");
    await calculateHeatCounts(api, model, next, {...viewport, pixelSize:500}, previous, signal, ()=>{});
    assert.equal(requests.at(-1).layers.length, 24);
    await calculateHeatCounts(api, model, next.slice(1), viewport, previous, signal, ()=>{});
    assert.equal(requests.at(-1).layers.length, 23);
});

test("a 300-layer count retires partial runs and GeoServer receives one category per visible legend range", async () => {
    const requests = [], released = [];
    const api = {submitModelRun: async request => {
        requests.push(request.inputs.calculation);
        const id = requests.length.toString(16).padStart(32,"0");
        return {jobId:id, status:"ready", artifacts:{files:[{role:"result",mediaType:"image/tiff",artifactId:id}]}};
    }};
    const signal = new AbortController().signal;
    const rules = Array.from({length:300}, (_, i)=>({source:source(i), cutoff:-i, atMost:false}));
    const count = await calculateHeatCounts(api, model, rules, viewport, null, signal, job=>released.push(job.jobId));
    assert.deepEqual(requests.slice(0,-1).map(req=>req.layers.length), [48,48,48,48,48,48,12]);
    assert.equal(requests.at(-1).layers.length,7);
    assert.equal(new Set(released).size,7); assert.ok(!released.includes(count.job.jobId));
    const {style,thresholds,legend} = heatMapStyle(300,136);
    assert.deepEqual(thresholds,[136,151,226,300]); assert.deepEqual(legend.labels,["136","300"]);
    assert.deepEqual(style.categories.map(c=>c.value),[1,2,3,4]);
    await classifyHeatCounts(api,model,{...count,viewport},thresholds,signal,()=>{});
    assert.deepEqual(requests.at(-1).layers.map(layer=>layer.source),[count.source]);
    assert.match(requests.at(-1).expression,/r0>=300/);
});

test("a result kept for 60 days stays visible when its lifetime exceeds the browser's timer range", async () => {
    const id = "a".repeat(32), artifactId = "b".repeat(32);
    const job = {status: "ready", jobId: id, expiresAt: new Date(Date.now() + 60 * 86400000).toISOString(),
        artifacts: {files: [{role: "result", mediaType: "image/tiff", artifactId}]}};
    const api = {discoverModels: async () => [model], submitModelRun: async () => job, deleteModelRun: async () => {}};
    const shown = [];
    const controller = new HeatMapController({api, view: {render() {}}, viewport: () => viewport,
        loadStatistics: async () => stats, publish: async () => ({layerName:"count"}), prepare: async () => {},
        display: layers => shown.push(layers)});
    try {
        controller.setAvailable(true);
        controller.setLayers([{key:"rain", source:source(0), label:"Rain"}]);
        controller.setPanel(true);
        await pause(250);
        assert.equal(controller.message, "Heat map up to date");
        assert.equal(shown.at(-1)[0].layerName, "count");
    } finally { controller.exit(); }
});

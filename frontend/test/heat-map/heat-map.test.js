import test from "node:test";
import {setImmediate as nextTurn} from "node:timers/promises";
import assert from "node:assert/strict";
import {calculateHeatCounts, classifyHeatCounts, heatCutoff, heatMapSubmission, heatMapStyle} from "../../src/heat-map/heat-map-calculation.js";
import {HeatMapView} from "../../src/heat-map/heat-map-view.js";
import {FakeRasterControlDocument} from "../../test-support/raster/fake-controls-document.js";
import {HeatMapController} from "../../src/heat-map/heat-map-controller.js";
import {RasterPins} from "../../src/raster/pins.js";
import {HeatMapReferences} from "../../src/heat-map/reference-layers.js";
import {MAX_TILE_BATCHES} from "../../src/map-tiles.js";

const source = i => ({collectionId:"flood", itemId:"band-" + i});
const stats = {validSampleCount:5, sampleMinimum:0, sampleMaximum:100, percentiles:{p05:5,p50:50,p95:95},
    histogram:{edges:[0,100],counts:[5]}};
const viewport = {bounds:{west:0,south:0,east:1,north:1},pixelSize:250};
const model = {id:"raster-calculator",version:"1.0.0",definitionSha256:"a".repeat(64)};

/** Control heat map deadlines while letting histogram and calculator promises settle.
 * @param {import("node:test").TestContext} t Test that owns the clock.
 * @return {() => Promise<void>} Advance one calculator debounce after pending reads finish.
 */
function startHeatMapClock(t) {
    t.mock.timers.enable({apis: ["Date", "setTimeout"], now: 1_800_000_000_000});
    return async () => {
        await nextTurn();
        t.mock.timers.tick(200);
        await nextTurn();
    };
}

test("collapsed rows distinguish estimated percentiles from entered values and missing data", () => {
    const card = new FakeRasterControlDocument();
    const row = {key: "rain", included: true, label: "Rainfall", stats: {...stats, estimated: true}};
    const status = card.querySelector(".raster-histogram-summary-status");
    HeatMapView.prototype.showRow(row, card, {overall: 90});
    assert.match(status.textContent, /90th percentile.*estimated from 5 valid pixels/);
    HeatMapView.prototype.showRow({...row, custom: true, unit: "value", value: 20}, card, {overall: 90});
    assert.match(status.textContent, /Custom · ≥ 20/);
    assert.doesNotMatch(status.textContent, /estimated/);
    HeatMapView.prototype.showRow({...row, custom: true, unit: "value", value: 20.001, valueUnit: "mm"}, card, {overall: 90});
    assert.match(status.textContent, /≥ 20\.001 mm$/);
    HeatMapView.prototype.showRow({...row, stats}, card, {overall: 90});
    assert.match(status.textContent, /estimated from the histogram/i);
    for (const exact of [0, 5, 50, 95, 100]) {
        HeatMapView.prototype.showRow({...row, stats}, card, {overall: exact});
        assert.doesNotMatch(status.textContent, /estimated/i);
    }
    HeatMapView.prototype.showRow({...row, stats: {...stats, sampleMaximum: 1,
        histogram: {integerBinWidth: 1, counts: [3, 2], edges: [-0.5, 0.5, 1.5]}}}, card, {overall: 90});
    assert.doesNotMatch(status.textContent, /estimated/i);
    const rain = {...row, valueUnit: "mm", stats: {
        validSampleCount: 3, sampleMinimum: 10000, sampleMaximum: 10002, percentiles: {p50: 10001},
        histogram: {integerBinWidth: 1, counts: [1, 1, 1], edges: [9999.5, 10000.5, 10001.5, 10002.5]},
    }};
    for (const [overall, expected] of [[0, "10,000"], [50, "10,001"], [100, "10,002"]]) {
        HeatMapView.prototype.showRow(rain, card, {overall});
        assert.ok(status.textContent.endsWith("≥ " + expected + " mm"), status.textContent);
    }
    const excluded = {...row, included: false, stats: null};
    HeatMapView.prototype.showRow(excluded, card, {overall: 90});
    assert.equal(status.textContent, "Excluded · Default 90th percentile");
    HeatMapView.prototype.showRow.call({doc: card}, excluded, card, {overall: 90, openKey: row.key});
    assert.match(status.textContent, /Excluded.*Waiting for histogram/);
    assert.doesNotMatch(status.textContent, /estimated/);
    HeatMapView.prototype.showRow({...row, included: false, analysisRestriction: "Analysis disabled"}, card, {overall: 90});
    assert.equal(card.querySelector('[type="checkbox"]').disabled, true);
    assert.equal(card.querySelector(".raster-histogram-summary-select").disabled, true);
    assert.equal(status.textContent, "Analysis disabled");
});

test("reference switches follow map order and keep independent visibility until exit", () => {
    const doc = new FakeRasterControlDocument();
    doc.getElementById = id => doc.querySelector("#" + id);
    const selections = [];
    const references = new HeatMapReferences(doc, () => null, keys => selections.push(keys));
    const list = doc.getElementById("heat-reference-list");
    const drawing = {key: "d", label: "Survey", visible: false, canShowAsReference: true};
    const boundary = {key: "b", label: "Boundary", visible: true, canShowAsReference: true};
    const raster = {key: "r", label: "Rain", visible: true};
    references.setLayers([drawing, raster, boundary]);
    assert.deepEqual(selections.at(-1), ["b"]);
    const [toggle, other] = list.querySelectorAll("input");
    assert.equal(toggle.getAttribute("aria-label"), "Survey visible");
    assert.equal(other.getAttribute("aria-label"), "Boundary visible");
    toggle.checked = true;
    toggle.dispatchEvent(new Event("change"));
    assert.deepEqual(selections.at(-1), ["d", "b"]);
    references.setLayers([boundary, {...drawing, label: "Transects"}]);
    assert.deepEqual(selections.at(-1), ["b", "d"]);
    assert.equal(toggle.getAttribute("aria-label"), "Transects visible");
    references.setLayers([drawing]);
    assert.deepEqual(selections.at(-1), ["d"]);
    references.setLayers([{...drawing, key: "new", label: "Sites", visible: true}, drawing]);
    assert.deepEqual(selections.at(-1), ["new", "d"]);
    assert.equal(list.querySelectorAll("input").length, 2);
    references.setLayers([]);
    references.setLayers([drawing]);
    assert.deepEqual(selections.at(-1), []);
});

test("empty Heat map recommends only available raster sources", () => {
    const doc = new FakeRasterControlDocument();
    const view = Object.assign(Object.create(HeatMapView.prototype), {get: id => doc.querySelector("#" + id)});
    for (const catalog of [false, true]) for (const rasterUploads of [false, true]) {
        view.setRasterSources({catalog, rasterUploads});
        const message = doc.querySelector("#heat-empty").textContent;
        assert.match(message, /Exit heat map.*View runs/);
        assert.equal(message.includes("Catalog"), catalog);
        assert.equal(message.includes("Your uploads"), rasterUploads);
    }
});

test("both mode bars give a dataset error the space used for the previous update time", () => {
    const doc = new FakeRasterControlDocument();
    const bars = ["top", "bottom"].map(() => ({
        bar: doc.createElement("section"), editButton: doc.createElement("button"),
        summary: doc.createElement("span"), status: doc.createElement("span"), timing: doc.createElement("span"),
    }));
    const view = Object.assign(Object.create(HeatMapView.prototype), {bars, get: id => doc.querySelector("#" + id)});
    const state = {active: true, rows: [{included: true}], panel: false, shown: {}, lastUpdateMs: 2000, updateStartedAt: null};
    const message = "Critical Natural Assets, land (solution A, 2 km) · An access key is required for analysis.";
    view.render({...state, error: true, message});
    for (const {status, timing} of bars) {
        assert.equal(status.textContent, message);
        assert.equal(status.title, message);
        assert.equal(timing.textContent, "");
        assert.ok(status.classList.contains("is-error"));
    }
    view.render({...state, error: false, message: ""});
    for (const {status, timing} of bars) {
        assert.equal(status.classList.contains("is-error"), false);
        assert.equal(timing.textContent, "Last update took 2 s");
    }
});

test("24 cutoff comparisons preserve absolute values, direction, and all sources on the map grid", () => {
    const rows=Array.from({length:24},(_,i)=>({source:source(i),cutoff:i===3?-5:i,atMost:i===23}));
    const doc=heatMapSubmission(model,rows,viewport,"request-key");
    assert.deepEqual(doc.inputs.area,{kind:"selectedArea",selectedBounds:viewport.bounds});
    assert.deepEqual(doc.inputs.calculation.grid,{kind:"custom",crs:"EPSG:3857",pixelSize:[250,250]});
    assert.deepEqual(doc.inputs.calculation.layers.map(r=>r.source),rows.map(r=>r.source));
    assert.ok(doc.inputs.calculation.layers.every(layer => layer.resampling === "overview"));
    assert.match(doc.inputs.calculation.expression, /^sum_available\(/);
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

test("only the latest calculation paints, minimum changes reuse the result, and exit restores the ordinary map", async t => {
    const settle = startHeatMapClock(t);
    const submissions=[],pending=[],drawn=[],released=[],reads=[],modeChanges=[];
    const pins = [];
    const api={discoverModels: async()=>[model],submitModelRun: req=>{submissions.push(req);return new Promise(done=>pending.push(done));},
        deleteModelRun: async id=>released.push(id)};
    const c=new HeatMapController({api,view:{render(){}},onModeChange:active=>modeChanges.push(active),viewport:()=>viewport,loadStatistics:async s=>{reads.push(s);return stats;},
        showPin: (kind, selection) => pins.push(selection),
        publish:async({source:s})=>({layerName:s.jobId}),prepare:async()=>{},display:layers=>drawn.push(layers)});
    c.setAvailable(true);
    c.setLayers([...Array.from({length:24},(_,i)=>({key:"k"+i,source:source(i),label:"Layer "+i,visible:false})),
        {key:"restricted", source:source(24), label:"View only", visible:true, analysisRestriction:"Analysis disabled"}]);
    c.setPanel(true);
    await settle();
    assert.deepEqual(reads, []);
    assert.deepEqual(submissions, []);
    c.edit("includeAll", true);
    await settle();assert.equal(reads.length,24);assert.equal(submissions.length,1);
    assert.deepEqual(submissions[0].inputs.calculation.layers.map(layer => layer.source),
        Array.from({length: 24}, (_, i) => source(i)));
    c.edit("overall",50);c.edit("overall",95);await settle();
    assert.ok(Number.isFinite(c.updateStartedAt));assert.equal(c.lastUpdateMs,null);
    assert.equal(submissions.length,2);assert.match(submissions[1].inputs.calculation.expression,/r23>=95/);
    assert.equal(pins.at(-1), null);
    const finish=(i,id)=>pending[i]({status:"ready",jobId:id,artifacts:{files:[{artifactId:"a",role:"result",mediaType:"image/tiff"}]}});
    finish(1,"new"); await nextTurn();
    const duration=c.lastUpdateMs;
    assert.ok(Number.isFinite(duration));assert.equal(c.updateStartedAt,null);
    finish(0,"obsolete");await nextTurn();
    assert.equal(drawn.at(-1)[0].layerName,"new");assert.deepEqual(released,["obsolete"]);
    c.edit("minimum",5);await nextTurn();
    const styled=drawn.at(-1)[0];
    assert.equal(pins.at(-1).name, "Heat map · 95th percentile");
    assert.equal(pins.at(-1).detail, "At least 5 of 24 matching rasters");
    assert.equal(pins.at(-1).sources[0].jobId, "new");
    assert.equal(styled.layerName,"new");
    assert.deepEqual(styled.styleDefinition.categories.map(r=>r.value),Array.from({length:20},(_,i)=>i+5));
    assert.equal(styled.styleDefinition.unmapped.opacity,0);
    const paints=drawn.length;
    c.edit("minimum",5);await nextTurn();
    assert.equal(drawn.length,paints,"releasing the slider after a pause must not request the same tiles twice");
    c.setPanel(false);assert.equal(c.active,true);c.edit("minimum","all");await nextTurn();
    assert.deepEqual(modeChanges,[true],"Hiding the heat controls keeps the data workspace locked");
    assert.deepEqual(drawn.at(-1)[0].styleDefinition.categories.map(r=>r.value),[24]);assert.equal(submissions.length,2);
    assert.equal(c.lastUpdateMs,duration);
    c.exit();await nextTurn();assert.equal(drawn.at(-1),null);assert.deepEqual(released,["obsolete","new"]);
    assert.equal(c.overall,95);
    assert.equal(c.lastUpdateMs,null);
    assert.deepEqual(modeChanges,[true,false]);
    assert.equal(pins.at(-1), null);
});

test("saved heat maps identify the actual raster, cutoff, direction and units", async t => {
    const settle = startHeatMapClock(t);
    let id = 0;
    const c = new HeatMapController({
        api: {discoverModels: async () => [model], deleteModelRun: async () => {},
            submitModelRun: async () => ({status:"ready", jobId:String(++id),
                artifacts:{files:[{artifactId:"a", role:"result", mediaType:"image/tiff"}]}})},
        view: {render() {}}, viewport: () => viewport, loadStatistics: async () => stats,
        publish: async ({source}) => ({layerName:source.jobId}), prepare: async () => {}, display() {},
    });
    c.setAvailable(true);
    const rain = {key: "rain", label: "Rainfall", source: source(0), valueUnit: "mm", visible: true};
    const slope = {key: "slope", label: "Slope", source: source(1), visible: false};
    c.setLayers([rain, slope]);
    c.setPanel(true);
    for (const [value, atMost, expected] of [[10, false, "Rainfall ≥ 10 mm"], [90, true, "Rainfall ≤ 90 mm"]]) {
        c.edit("marker", value, "rain");
        c.edit("atMost", atMost, "rain");
        await settle();
        assert.equal(c.pinSelection().name, "Heat map · " + expected);
        assert.equal(c.pinSelection().rules[0].cutoff, value);
    }
    c.edit("includeAll", false);
    assert.equal(c.pinSelection(), null);
    c.setPanel(false);
    c.setLayers([rain, slope]);
    c.setPanel(true);
    await settle();
    assert.equal(c.pinSelection(), null, "Reopening the editor must keep the empty selection");
    c.exit();
    c.setLayers([rain, {...slope, visible: true}]);
    c.setPanel(true);
    await settle();
    assert.deepEqual(c.pinSelection().rules.map(rule => rule.label), ["Rainfall (mm)", "Slope"]);
    c.setLayers([{...rain, analysisRestriction: "Analysis disabled"}]);
    assert.equal(c.rows[0].included, false);
    c.setLayers([rain, slope]);
    await settle();
    assert.match(c.pinSelection().name, /Rainfall ≤ 90 mm/);
    assert.equal(c.pinSelection().rules[0].label, "Rainfall (mm)");
    const sameName = ["b", "a"].map((letter, index) => ({key: "view-" + index, label: "Rain", valueUnit: "mm", visible: false,
        source: {kind: "pinnedRaster", pinId: letter.repeat(32)}}));
    c.setLayers(sameName);
    await settle();
    assert.deepEqual(c.pinSelection().rules.map(rule => rule.label), ["Rain (2) (mm)", "Rain (1) (mm)"]);
    const card = new FakeRasterControlDocument();
    HeatMapView.prototype.showRow(c.rows[0], card, c);
    assert.equal(card.querySelector(".raster-histogram-summary-name").textContent, "Rain (2)");
    assert.equal(card.querySelector('[type="checkbox"]').getAttribute("aria-label"), "Include Rain (2)");
    c.setLayers([sameName[1], sameName[0]]);
    assert.equal(c.rows[0].label, "Rain (1)");
    c.setLayers(sameName.map(layer => ({...layer, label: "R".repeat(512)})));
    await settle();
    const labels = c.pinSelection().rules.map(rule => rule.label);
    assert.ok(labels.every(label => label.length <= 512));
    assert.ok(labels[0].endsWith("(2) (mm)") && labels[1].endsWith("(1) (mm)"));
    c.exit();
});

test("saving the displayed counts preserves the current heat map until the new layer is included", async t => {
    const settle = startHeatMapClock(t);
    const doc = new FakeRasterControlDocument();
    for (const kind of ["observation", "summary", "heat"]) {
        doc.querySelector("#pin-" + kind).append(doc.createElement("span"));
    }
    const pinId = "d".repeat(32);
    t.mock.method(globalThis, "fetch", async (url, options) => Response.json({pinId, shared: false,
        metadata: {...JSON.parse(options.body), grid: {bounds: [0, 0, 1, 1]}}}));
    const layers = [{key: "first", label: "Elevation", source: source(0), visible: false}];
    const submissions = [], retired = [], reads = [];
    const pins = new RasterPins({doc, canSave: () => true, changed() {}, notify() {},
        display: async (raster, lifecycle, presentation) => {
            layers.push({key: presentation.key, label: raster.label, source: raster.source, visible: presentation.visible});
            controller.setLayers(layers, pins.savingHeatMapKey);
            return {entry: {key: presentation.key}};
        }});
    const controller = new HeatMapController({
        api: {discoverModels: async () => [model], deleteModelRun: async id => retired.push(id),
            submitModelRun: async request => {
                submissions.push(request);
                return {status: "ready", jobId: String(submissions.length).repeat(32),
                    artifacts: {files: [{artifactId: "a".repeat(32), role: "result", mediaType: "image/tiff"}]}};
            }},
        view: {render() {}}, viewport: () => viewport, loadStatistics: async ref => { reads.push(ref); return stats; },
        showPin: pins.offer.bind(pins), publish: async ({source}) => ({layerName: source.jobId}),
        prepare: async () => {}, display() {},
    });
    t.after(() => controller.exit());
    controller.setAvailable(true);
    controller.setLayers(layers);
    controller.setPanel(true);
    controller.edit("included", true, "first");
    controller.edit("minimum", "all");
    layers.push({key: "late", label: "Rainfall", visible: false, source: {kind: "pinnedRaster", pinId: "b".repeat(32)}});
    controller.setLayers(layers);
    await settle();
    const original = controller.pinSelection();
    assert.match(original.detail, /2 of 2/);
    controller.setPanel(false);
    await pins.capture("heat");
    assert.equal(layers.length, 3);
    controller.setLayers(layers, pins.savingHeatMapKey);
    controller.setPanel(true);
    await settle();
    assert.deepEqual(controller.pinSelection(), original);
    assert.deepEqual(controller.rows.map(row => row.included), [true, true, false]);
    assert.equal(doc.querySelector("#pin-heat").disabled, true);
    assert.equal(submissions.length, 1);
    assert.equal(reads.length, 2);
    assert.deepEqual(retired, []);
    controller.edit("included", true, layers[2].key);
    await settle();
    assert.equal(submissions.length, 2);
    assert.deepEqual(submissions[1].inputs.calculation.layers[2].source, {kind: "pinnedRaster", pinId});
    assert.match(controller.pinSelection().detail, /3 of 3/);
});

test("missing source statistics wait for the layer or an explicit value; no partial heat map is submitted", async t => {
    const settle = startHeatMapClock(t);
    const submitted=[], visible=[];
    const c=new HeatMapController({api:{discoverModels:async()=>[model],submitModelRun:async req=>{submitted.push(req);throw Error("stop");}},
        view:{render(){}},viewport:()=>viewport,loadStatistics:async()=>{throw Error("Source unavailable");},display:x=>visible.push(x)});
    c.setAvailable(true);c.setLayers([{key:"k",label:"Flood",source:source(0),visible:true}]);c.setPanel(true);
    await settle();assert.equal(submitted.length,0);assert.match(c.message,/Source unavailable/);
    c.edit("marker",0,"k");await settle();assert.equal(submitted.length,1);assert.match(submitted[0].inputs.calculation.expression,/r0>=0/);
    c.edit("included",false,"k");assert.equal(c.active,true);assert.deepEqual(visible.at(-1),[]);
    c.setLayers([{key:"k",label:"Flood",source:source(0),analysisRestriction:"Analysis unavailable"}]);
    c.setLayers([{key:"k",label:"Flood",source:source(0)}]);
    assert.equal(c.rows[0].included, false, "Rechecking access must not include a layer the user excluded");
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
    assert.deepEqual(requests.at(-1).layers.map(layer => layer.resampling), ["nearest", "overview"]);
    assert.equal(requests.at(-1).expression, "sum_available(r0,(r1<=8)-(r1>=4))");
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
    assert.equal(requests.at(-1).expression, "sum_available(r0,r1,r2,r3,r4,r5,r6)");
    assert.ok(requests.at(-1).layers.every(layer => layer.resampling === "nearest"));
    assert.equal(new Set(released).size,7); assert.ok(!released.includes(count.job.jobId));
    const {style,thresholds,legend} = heatMapStyle(300,136);
    assert.deepEqual(thresholds,[136,151,226,300]); assert.deepEqual(legend.labels,["136","300"]);
    assert.deepEqual(style.categories.map(c=>c.value),[1,2,3,4]);
    await classifyHeatCounts(api,model,{...count,viewport},thresholds,signal,()=>{});
    assert.deepEqual(requests.at(-1).layers.map(layer=>layer.source),[count.source]);
    assert.equal(requests.at(-1).layers[0].resampling, "nearest");
    assert.match(requests.at(-1).expression,/r0>=300/);
});

/** Drive controller interactions against owned, expiring calculator outputs.
 * @param {import("node:test").TestContext} t Test clock and cleanup.
 * @param {number} [count] Number of raster inputs.
 * @return {{controller:HeatMapController, requests:Object[], frames:string[][], retired:string[],
 * home:Object, east:Object, move:(view:Object)=>Promise<void>, settle:()=>Promise<void>,
 * options:{fail:string|null|(string|null)[],expiresIn:number,paintFailure:boolean,paint?:Promise<void>,submission?:Promise<void>}}}
 * Public interactions and observable work.
 */
function navigationFixture(t, count = 24) {
    const settle = startHeatMapClock(t);
    const requests = [], frames = [], retired = [];
    const pixelSize = 2 * Math.PI * 6378137 / 65536;
    const home = {pixelSize, bounds: {west: 0.1, east: 4.5, south: 0.1, north: 4.5}};
    const east = {pixelSize, bounds: {...home.bounds, west: 1.6, east: 6}};
    let view = home;
    const options = {fail: null, expiresIn: 60000, paintFailure: false};
    const api = {
        discoverModels: async () => [model],
        submitModelRun: async request => {
            requests.push(request.inputs);
            const id = String(requests.length).padStart(32, "0");
            await options.submission;
            const failure = Array.isArray(options.fail) ? options.fail.shift() : options.fail;
            if (failure) return {jobId: id, status: "failed", error: {code: failure, detail: "Run failed"}};
            return {status: "ready", jobId: id, expiresAt: new Date(Date.now() + options.expiresIn).toISOString(),
                artifacts: {files: [{artifactId: id, role: "result", mediaType: "image/tiff"}]}};
        },
        deleteModelRun: async id => retired.push(id),
    };
    const controller = new HeatMapController({
        api, view: {render() {}}, viewport: () => view, loadStatistics: async () => stats,
        publish: async ({source}) => ({layerName: source.jobId}),
        prepare: async () => {
            if (options.paintFailure) throw Error("Cannot load tiles");
            await options.paint;
        },
        display: layers => frames.push(layers?.map(layer => layer.layerName)),
    });
    controller.setAvailable(true);
    controller.setLayers(Array.from({length: count}, (_, i) => ({key: String(i), source: source(i), visible: true})));
    controller.enter();
    t.after(() => controller.exit());
    /** Navigate and wait for the new selection. @param {Object} next New viewport. @return {Promise<void>} */
    async function move(next) {
        view = next;
        controller.schedule();
        await settle();
    }
    return {controller, requests, frames, retired, home, east, move, settle, options};
}

test("empty groups in a large stack leave other counts intact and real failures visible", async t => {
    const {controller, requests, frames, retired, options, home, move, settle} = navigationFixture(t, 97);
    options.fail = ["no_shared_raster_coverage", null, null, null];
    await settle();
    assert.equal(controller.error, false);
    assert.equal(requests.length, 4);
    assert.equal(requests.at(-1).calculation.expression, "sum_available(r0,r1)");
    assert.deepEqual(requests.at(-1).calculation.layers.map(layer => Number(layer.source.jobId)), [2, 3]);
    assert.deepEqual(frames.at(-1), ["4".padStart(32, "0")]);
    assert.deepEqual(retired.map(Number), [1, 2, 3]);

    options.fail = "no_shared_raster_coverage";
    await move({...home, pixelSize: home.pixelSize / 2});
    assert.equal(controller.error, false);
    assert.match(controller.message, /No data from the included rasters/);
    assert.deepEqual(frames.at(-1), []);
    options.fail = [null, "raster_read_failed"];
    await move({...home, pixelSize: home.pixelSize / 4});
    assert.equal(controller.error, true);
    assert.match(controller.message, /Run failed/);
    assert.deepEqual(retired.map(Number).slice(-2), [9, 8]);
});

test("a single covered group remains available until the map releases its counts", async t => {
    const {controller, frames, retired, options, settle} = navigationFixture(t, 49);
    options.fail = [null, "no_shared_raster_coverage"];
    await settle();
    assert.deepEqual(frames.at(-1).map(Number), [1]);
    assert.deepEqual(retired.map(Number), [2]);
    controller.exit();
    await nextTurn();
    assert.deepEqual(retired.map(Number), [2, 1]);
});

test("24-raster pans calculate only uncovered blocks and revisiting a resolution reuses counts", async t => {
    const {controller, requests, frames, retired, home, east, move, settle} = navigationFixture(t);
    await settle();
    const original = frames.at(-1);
    assert.equal(requests.length, 1);
    await move({...home, bounds: {...home.bounds, west: 0.4, east: 4.8}});
    assert.equal(requests.length, 1, "pan within the same blocks must not recalculate");
    assert.equal(frames.at(-1), original, "retain the live WMS grid");
    const loading = move(east);
    assert.equal(controller.navigating, true);
    await loading;
    assert.equal(requests.length, 2, "group the two missing blocks in one column");
    const first = requests[0].area.selectedBounds, strip = requests[1].area.selectedBounds;
    assert.equal(strip.west, first.east);
    assert.equal(strip.north, first.north);
    assert.equal(strip.south, first.south);
    assert.ok(Math.abs((strip.east - strip.west) - (first.east - first.west) / 2) < 1e-12);
    assert.equal(frames.at(-1).length, 2);
    assert.ok(frames.at(-1).includes(original[0]));
    await move({...home, pixelSize: home.pixelSize / 2});
    assert.equal(requests.length, 3);
    await move(home);
    assert.equal(requests.length, 3, "the earlier zoom is still covered");
    assert.ok(frames.at(-1).includes(original[0]));
    assert.equal(retired.length, 0);
    controller.exit();
    assert.equal(new Set(retired).size, 3);
    assert.equal(retired.length, 3);
});

test("each visible batch uses its own counts on a one-layer edit and drops obsolete zooms", async t => {
    const {controller, requests, frames, retired, home, east, move, settle} = navigationFixture(t);
    await settle();
    const zoomed = {...home, pixelSize: home.pixelSize / 2};
    await move(zoomed);
    await move(east);
    const old = frames.at(-1);
    assert.equal(old.length, 2);
    controller.edit("marker", 55, "7");
    assert.equal(controller.navigating, false);
    await settle();
    assert.equal(requests.length, 5);
    for (const [i, {calculation}] of requests.slice(-2).entries()) {
        assert.deepEqual(calculation.layers.map(layer => layer.source),
            [{kind: "runArtifact", jobId: old[i], artifactId: old[i]}, source(7)]);
        assert.equal(calculation.expression, "sum_available(r0,(r1>=55)-(r1>=90))");
    }
    assert.equal(retired.length, 3);
    controller.edit("minimum", "all");
    await settle();
    assert.equal(requests.length, 5, "the minimum changes only the style");
    await move(zoomed);
    assert.equal(requests.length, 6, "never restore a zoom from different cutoffs");
    controller.edit("included", false, "3");
    await settle();
    assert.equal(requests.at(-1).calculation.layers.length, 23);
});

test("an empty strip is transparent while a failed tile load retains the previous map", async t => {
    const {controller, options, frames, requests, retired, home, east, move, settle} = navigationFixture(t);
    await settle();
    const original = frames.at(-1);
    options.fail = "no_shared_raster_coverage";
    await move(east);
    assert.equal(controller.error, false);
    assert.deepEqual(frames.at(-1), original);
    await move(home);
    await move(east);
    assert.equal(requests.length, 2, "coverage gaps also survive a return visit");
    options.fail = null;
    options.paintFailure = true;
    await move({...home, pixelSize: home.pixelSize / 2});
    assert.match(controller.message, /Cannot load tiles.*previous result/);
    assert.deepEqual(frames.at(-1), original);
    assert.deepEqual(retired, [2, 3].map(n => String(n).padStart(32, "0")));
    options.paintFailure = false;
    await move(home);
    assert.equal(controller.error, false);
    assert.equal(requests.length, 3);
});

test("offscreen expiry leaves the live map intact and visible expiry withdraws the plan", async t => {
    const {controller, options, frames, requests, retired, home, move, settle} = navigationFixture(t);
    options.expiresIn = 500;
    await settle();
    const old = frames.at(-1);
    options.expiresIn = 1000;
    await move({...home, pixelSize: home.pixelSize / 2});
    const zoomed = frames.at(-1);
    t.mock.timers.tick(310);
    assert.deepEqual(retired, old);
    assert.equal(frames.at(-1), zoomed);
    assert.equal(controller.error, false);
    await move(home);
    assert.equal(requests.length, 3);
    t.mock.timers.tick(1001);
    assert.equal(controller.error, true);
    assert.match(controller.message, /expired/);
    assert.deepEqual(frames.at(-1), []);
    assert.equal(new Set(retired).size, 3);
});

test("a strip finishing after its neighbors expired cannot republish or release them twice", async t => {
    const {controller, frames, retired, options, east, move, settle} = navigationFixture(t);
    options.expiresIn = 500;
    await settle();
    const delayed = Promise.withResolvers();
    options.submission = delayed.promise;
    await move(east);
    t.mock.timers.tick(310);
    delayed.resolve();
    await settle();
    assert.deepEqual(frames.at(-1), []);
    assert.equal(controller.error, true);
    assert.match(controller.message, /expired/);
    assert.equal(retired.length, 2);
    assert.equal(new Set(retired).size, 2);
});

test("returning while a new strip is drawing discards that strip and keeps the visible counts", async t => {
    const {controller, frames, retired, options, home, east, move, settle} = navigationFixture(t);
    await settle();
    const original = frames.at(-1);
    const delayed = Promise.withResolvers();
    options.paint = delayed.promise;
    await move(east);
    await move(home);
    delayed.resolve();
    await settle();
    assert.equal(frames.at(-1), original);
    assert.deepEqual(retired, [String(2).padStart(32, "0")]);
    assert.equal(controller.message, "");
});

test("a long pan evicts old jobs while retaining a recently revisited area", async t => {
    const {controller, requests, frames, retired, home, move, settle} = navigationFixture(t);
    await settle();
    const original = frames.at(-1);
    for (let i = 1; i < MAX_TILE_BATCHES; ++i) {
        await move({...home, bounds: {...home.bounds, west: i * 10, east: i * 10 + 4}});
    }
    await move(home);
    await move({...home, bounds: {...home.bounds, west: -20, east: -16}});
    assert.equal(retired.length, 1);
    assert.ok(!retired.includes(original[0]));
    await move(home);
    assert.deepEqual(frames.at(-1), original);
    assert.equal(requests.length, MAX_TILE_BATCHES + 1);
    controller.exit();
    assert.equal(new Set(retired).size, requests.length);
});

test("a 300-layer return visit reuses both the numeric counts and the display categories", async t => {
    const {controller, frames, requests, retired, home, move, settle} = navigationFixture(t, 300);
    await settle();
    const original = frames.at(-1);
    assert.equal(requests.length, 9);
    await move({...home, pixelSize: home.pixelSize / 2});
    await move(home);
    assert.equal(requests.length, 18);
    assert.deepEqual(frames.at(-1), original);
    controller.edit("minimum", "all");
    await settle();
    assert.equal(requests.length, 19);
    assert.equal(requests.at(-1).calculation.expression, "(r0>=300)");
    assert.ok(retired.includes(original[0]));
    controller.exit();
    assert.equal(new Set(retired).size, requests.length);
});

test("a result kept for 60 days stays visible when its lifetime exceeds the browser's timer range", async t => {
    const {controller, frames, options, retired, settle} = navigationFixture(t, 1);
    const timerLimit = 2_147_483_647;
    options.expiresIn = 60 * 86_400_000;
    const schedule = t.mock.method(globalThis, "setTimeout");
    await settle();
    const original = frames.at(-1);
    assert.equal(original.length, 1);
    assert.equal(controller.message, "");

    for (let remaining = options.expiresIn; remaining > timerLimit; remaining -= timerLimit) {
        assert.equal(schedule.mock.calls.at(-1).arguments[1], timerLimit);
        t.mock.timers.tick(timerLimit);
        await nextTurn();
        assert.deepEqual(frames.at(-1), original);
        assert.deepEqual(retired, []);
    }
    t.mock.timers.tick(options.expiresIn % timerLimit - 1);
    assert.deepEqual(frames.at(-1), original);
    t.mock.timers.tick(1);
    assert.deepEqual(frames.at(-1), []);
    assert.deepEqual(retired, original);
    assert.match(controller.message, /expired/);
});

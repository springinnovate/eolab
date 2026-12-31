import test from "node:test";
import {polygonSamplingArea} from "../../src/selected-area.js";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { csvParse } from "d3";
import { RasterSeriesCalculations } from "../../src/processing/raster-series-calculations.js";
import { RasterSeriesController } from "../../src/raster/series.js";
import { CalculationRequests } from "../../src/processing/calculation-requests.js";
import { CalculationSessionStorage } from "../../src/processing/calculation-session.js";
import { CATALOG_SELECTION } from "../../test-support/raster/fixtures.js";
import { ProcessingJobs } from "../../src/processing/jobs.js";
import { ProcessingApiClient, ProcessingRequestError } from "../../src/processing/api.js";
import { VectorSamplingController } from "../../src/vector/sampling.js";
import { VectorSamplingView } from "../../src/vector/sampling-view.js";
import { VectorFilterControls } from "../../src/vector/filter-controls.js";
import { EMPTY_VECTOR_FILTER, normalizeVectorFilter } from "../../src/vector/filter.js";
import { FakeRasterControlDocument } from "../../test-support/raster/fake-controls-document.js";
import { RasterSeriesView } from "../../src/raster/series-view.js";
import { RasterSeriesPlotsView } from "../../src/raster/series-plots-view.js";
import { RasterSamplingAreaControlsView } from "../../src/raster/sampling-area-controls-view.js";
import { modelVectorSources } from "../../src/model-vector-sources.js";
import { annotationSummaryPolygons, annotationSummaryTarget, describeDrawingVectorLayer } from "../../src/annotations/summary-area.js";

/** @param {number} west Longitude. @return {Object} Valid sampling box. */
const box = west => ({kind:"selectedArea",selectedBounds:{west,south:0,east:west+1,north:1}});
/** @param {string} id Catalog item ID. @return {Object} Retained raster snapshot. */
const source = id => ({key:id,label:"Raster "+id,item:{collection:"catalog",id},visible:true});
/** @return {Promise<void>} Drain queued lifecycle callbacks. */
const flush = async () => { for (let i=0;i<120;i++) await Promise.resolve(); };

/** Exercise independent calculation requests and their shared observer against a controlled Processing API.
 * @param {Object} [overrides={}] API fault injection.
 * @param {Map} [data=new Map()] Saved recovery record.
 * @param {(choice:string)=>void} [onAreaChoice] Composed response to a user's area choice.
 * @param {Object|null} [initialArea] Map selection available before opening the panel.
 * @param {()=>boolean} [canEditStyle] Whether result appearance controls are available.
 * @return {Object} Controllers, captured requests and explicit clock/job completion.
 */
function fixture(overrides = {}, data = new Map(), onAreaChoice = () => {}, initialArea = box(0), canEditStyle = () => true) {
    const requests=[],plans=new Map(),server=new Map(),timers=new Map();let serial=0,time=0;
    const clock={setTimeout(fn,delay){const id=++serial;timers.set(id,{fn,delay,at:time+delay});return id;},clearTimeout(id){timers.delete(id);}};
    const grid={nativeBlocks:1,width:10,height:10,crs:"EPSG:4326",storedUnit:null};
    const api={
        validateCalculation:async formulas=>{requests.push(["validate",formulas]);return {valid:true};},
        planCalculation:async intent=>{const planId=String(++serial).padStart(32,"0");requests.push(["plan",intent]);plans.set(planId,intent);return {planId,grid,expiresAt:"2099-01-01T00:00:00Z"};},
        discardPlan:async id=>{requests.push(["discard",id]);},
        submitCalculation:async submission=>{
            requests.push(["submit",submission]);
            const existing=[...server.values()].find(job=>job.requestId===submission.requestId); if(existing)return existing;
            const intent=submission.planId ? plans.get(submission.planId) : submission;
            const job={jobId:submission.planId ?? String(++serial).padStart(32,"0"),requestId:submission.requestId,operation:"raster.aggregate.v1",status:"running",progress:{phase:"calculating",completedBlocks:0,totalBlocks:1},grid,
                calculations:intent.calculations,sources:{a:intent.source},result:null};
            server.set(job.jobId,job);return job;
        },
        listJobs:async()=>[...server.values()],getJob:async id=>server.get(id),
        cancelJob:async id=>{requests.push(["cancel",id]);const job={...server.get(id),status:"cancelling"};server.set(id,job);return job;},
        /** @param {string[]} ids Requested IDs. @return {Promise<Object>} Owned statuses. */
        async readJobStatuses(ids) {
            const records = await this.listJobs();
            return {jobs: records.filter(job => ids.includes(job.jobId)),
                unavailableJobIds: ids.filter(id => !records.some(job => job.jobId === id))};
        },
        ...overrides,
    };
    const storage=new CalculationSessionStorage({get length(){return data.size;},key:index=>[...data.keys()][index]??null,
        getItem:key=>data.get(key),setItem:(key,value)=>data.set(key,value),removeItem:key=>data.delete(key)});
    const jobs=new ProcessingJobs(api,clock);
    const calculationRequests=new CalculationRequests({api,jobs,storage,requestId:()=>"request-"+String(++serial).padStart(16,"0")});
    const area=new RasterSeriesCalculations({requests:calculationRequests,clock,readBoxPreview: overrides.readBoxPreview});
    const view={bind(actions){this.actions=actions;},render(state){this.state=state;},downloadCsv(csv){this.csv=csv;},setSamplingAvailability(){}};
    const controller=new RasterSeriesController({view,areaStatistics:area,onClose(){},canEditStyle});
    controller.updateAvailableRasters([source("1"),source("2")]); controller.setArea(initialArea,"First box");
    if (initialArea) controller.chooseArea("selection");
    controller.onAreaChoice = onAreaChoice;
    const tick=async(delay=0)=>{for(const[id,t]of [...timers])if(t.delay===delay){timers.delete(id);t.fn();}await flush();};
    /** Advance the browser clock and execute only callbacks whose deadlines passed.
     * @param {number} milliseconds Elapsed time. @return {Promise<void>} Settled lifecycle callbacks.
     */
    const advance=async milliseconds=>{time+=milliseconds;for(const[id,t]of [...timers])if(t.at<=time){timers.delete(id);t.fn();}await flush();};
    /** Publish a simulated server result for the next status refresh.
     * @param {Object} job Active job to update.
     * @param {string} [status] Status returned by the server.
     * @param {boolean} [cacheHit] Whether the server reused a cached result.
     * @return {void}
     */
    const setJobStatus = (job, status = "ready", cacheHit = false) => {
        time += 100;
        const result = status === "ready" ? {
            cacheHit,
            rows: job.calculations.map((row, i) => ({
                ...row, value: i ? "22" : "-123.4567890123456789",
                unit: row.expression.startsWith("areaha") ? "ha" : null,
                state: "ok", valueType: "float", aggregates: [],
            })),
        } : null;
        const error = status === "failed" ? {detail: "Raster unavailable"} : null;
        server.set(job.jobId, {...job, status, result, error});
    };
    /** Complete one matching job and let the shared observer process it.
     * @param {string} [status] Status returned by the server.
     * @param {boolean} [cacheHit] Whether the server reused a cached result.
     * @param {string|null} [itemId] Specific raster, or the first active job when omitted.
     * @return {Promise<string>} ID of the updated job.
     * @throws {Error} If the fixture has no matching active job.
     */
    const finish=async(status="ready",cacheHit=false,itemId=null)=>{
        const old=[...server.values()].find(job=>["running","cancelling","queued"].includes(job.status) && (!itemId || job.sources.a.itemId===itemId));
        assert.ok(old,"an active job exists");
        setJobStatus(old,status,cacheHit);
        await jobs.refresh();await flush();return old.jobId;
    };
    const open=async()=>{controller.updateSamplingForPanelVisibility(true);await tick();};
    const close=()=>{area.destroy();calculationRequests.destroy();jobs.destroy();};
    return {api,calculationRequests,jobs,storage,data,area,controller,view,requests,plans,server,grid,tick,advance,setJobStatus,finish,open,close};
}

/** Check the completed-raster count in the same status element as the open panel.
 * @param {Object} h Area-series harness with the latest controller presentation.
 * @return {(completed:number|null)=>void} Check the displayed count, or its removal after a successful run.
 */
function assertRasterProgress(h) {
    const document = new FakeRasterControlDocument();
    document.defaultView.ResizeObserver = class { observe() {} disconnect() {} };
    document.createElement("label").append(document.querySelector("#raster-series-order"));
    const view = new RasterSeriesView(document);
    view.bind(h.view.actions);
    return completed => {
        view.draw(h.view.state);
        if (completed === null) {
            assert.equal(h.view.state.rows.some(row => row.state === "waiting"), false);
            assert.equal(view.status.textContent, "");
            assert.equal(view.status.hidden, true);
            return;
        }
        assert.equal(view.status.hidden, false);
        assert.ok(view.status.textContent.startsWith(`${completed} of 2 rasters complete.`), view.status.textContent);
    };
}

/** Bind production stack entry points to the real controller/execution boundary.
 * @param {Object} h Raster stack harness.
 * @param {Object|null} [area=null] Area already published through composition.
 * @return {Map<string,Function>} Click callbacks for the existing HTML controls.
 */
function stackOpeners(h, area = null) {
    const main = readFileSync(new URL("../../src/main.js", import.meta.url), "utf8");
    const start = main.indexOf('for (const id of ["open-raster-series",');
    const end = main.indexOf("    const vectorTimeSeries", start);
    assert.ok(start >= 0 && end > start, "Production stack entry points are present");
    const callbacks = new Map();
    new Function("document", "mapInspection", "rasterSeries", "rasterSeriesArea", main.slice(start, end))({
        querySelector: id => ({ addEventListener: (_, callback) => callbacks.set(id, callback) }),
    }, { showRasterSeries: () => h.controller.updateSamplingForPanelVisibility(true) }, h.controller, area);
    return callbacks;
}

test("Point opens without submitting an area and samples only the visible rasters at the clicked coordinates", async () => {
    const modes = [];
    const h = fixture({}, new Map(), mode => modes.push(mode), null);
    try {
        const third = source("3");
        third.item.assets = {data: {"raster:bands": [{unit: "m"}]}};
        const layers = [source("1"), {...source("2"), visible: false}, third];
        h.controller.updateAvailableRasters(layers);
        await h.open();
        assert.equal(h.view.state.area.areaChoice, "point");
        assert.deepEqual(modes, ["point"]);
        assert.equal(h.requests.length, 0);
        const point = {longitude: 4.5, latitude: -3.25};
        h.controller.setPosition(point);
        await h.tick();
        const submitted = h.requests.filter(([kind]) => kind === "submit").map(([, request]) => request);
        assert.deepEqual(submitted.map(request => request.source.itemId), ["1", "3"]);
        for (const request of submitted) {
            assert.deepEqual(request.pixelPoint, point);
            assert.deepEqual(request.calculations.map(row => row.expression), ["pixelValue(a)"]);
        }
        for (const job of h.server.values()) {
            job.grid = {...job.grid, storedUnit: job.sources.a.itemId === "1" ? "years" : null};
        }
        await h.finish();
        await h.finish();
        assert.deepEqual(h.view.state.rows.map(row => row.unit), ["years", "m"]);
        assert.deepEqual(csvParse(h.controller.exportCsv()).map(row => row.unit), ["years", "m"]);
        const saved = {key: "saved", label: "February", source: {kind: "pinnedRaster", pinId: "f".repeat(32)},
            valueUnit: "mm", visible: true};
        h.controller.updateAvailableRasters([saved, {...saved, key: "hidden", visible: false,
            source: {kind: "pinnedRaster", pinId: "a".repeat(32)}}]);
        await h.tick();
        const latest = h.requests.filter(([kind]) => kind === "submit").slice(submitted.length);
        assert.equal(latest.length, 1);
        assert.deepEqual(latest[0][1].source, {...saved.source, label: "February"});
        await h.finish();
        assert.deepEqual(h.view.state.rows.map(row => row.unit), ["mm"]);
        const [measurement] = csvParse(h.controller.exportCsv());
        assert.equal(measurement.unit, "mm");
        assert.deepEqual(JSON.parse(measurement.source), saved.source);
        h.controller.updateAvailableRasters(layers.map(layer => ({...layer, visible: false})));
        await h.tick();
        assert.deepEqual(h.view.state.rows, []);
        assert.equal(h.view.state.canDownload, false);
    } finally { h.close(); }
});

test("Sampling box opens all three statistics at the last click and keeps the original point separate", async () => {
    const h = fixture({}, new Map(), undefined, null);
    try {
        const point = {longitude: 4.5, latitude: -3.25};
        const placed = [];
        h.controller.placeSamplingBox = (center, width) => {
            placed.push([center, width]);
            return {kind: "samplingBox", samplingBox: {center, sideLengthKm: width}};
        };
        await h.open();
        h.controller.setPosition(point);
        h.view.actions.onArea("selection");
        await h.tick();
        assert.deepEqual(placed, [[point, 10]]);
        assert.equal(h.view.state.area.areaChoice, "selection");
        assert.deepEqual(h.view.state.statistics.map(s => s.preset), ["min", "mean", "max", "pixel"]);
        assert.deepEqual(h.area.pixelPoint, point);
        assert.equal(h.area.area.samplingBox.sideLengthKm, 10);
        h.view.actions.onEditFormula(1, {label: "Mean rainfall"});
        const [, mean, max] = h.view.state.statistics;
        const minimum = h.view.state.statistics[0];
        h.view.actions.onChooseStatistics([mean.id, minimum.id, max.id]);
        await h.tick();
        assert.deepEqual(h.view.state.statistics.map(s => s.label), ["Mean rainfall", "Minimum", "Maximum"]);
        const min = h.view.state.statistics[1];
        h.view.actions.onChooseStatistics([min.id]);
        assert.deepEqual(h.view.state.statistics.map(s => s.expression), ["min(a)"]);
        h.view.actions.onArea("point");
        h.controller.setSamplingAvailability({rasterValues: true, histogramBox: false});
        h.view.actions.onArea("selection");
        assert.equal(placed.length, 1);
        assert.equal(h.view.state.area.areaChoice, "point");
    } finally { h.close(); }
});

test("reopening a box retains an explicit pixel once and respects the formula limit", async () => {
    const h = fixture();
    try {
        await h.open();
        h.controller.setPosition({longitude: 0, latitude: 0});
        h.view.actions.onAddFormula("pixel");
        const pixel = h.controller.formulas[1];
        h.view.actions.onArea("selection");
        assert.deepEqual(h.view.state.statistics.map(s => s.preset), ["min", "mean", "max", "pixel"]);
        assert.equal(h.controller.formulas[3], pixel);
        h.view.actions.onChooseStatistics([pixel.id, "sum", "stdev", "percent", "range"]);
        const formulas = [...h.controller.formulas];
        assert.equal(h.view.actions.onArea("selection"), "limit");
        assert.deepEqual(h.controller.formulas, formulas);
    } finally { h.close(); }
});

test("a box chosen before the first click shows a pixel only while the point is available", async () => {
    const h = fixture({}, new Map(), undefined, null);
    try {
        await h.open();
        h.view.actions.onArea("selection");
        assert.deepEqual(h.controller.formulas.map(f => f.expression), ["min(a)", "mean(a)", "max(a)"]);
        h.controller.setPosition({longitude: 0, latitude: 0});
        assert.equal(h.controller.formulas[3].expression, "pixelValue(a)");
        h.controller.setSamplingAvailability({rasterValues: false, histogramBox: true});
        assert.deepEqual(h.controller.formulas.map(f => f.expression), ["min(a)", "mean(a)", "max(a)"]);
        h.controller.setSamplingAvailability({rasterValues: true, histogramBox: true});
        h.controller.setPosition({longitude: 1, latitude: 1});
        const pixel = h.controller.formulas[3];
        h.view.actions.onChooseStatistics([pixel.id]);
        h.controller.setPosition(null);
        assert.deepEqual(h.controller.formulas, [pixel], "a pixel kept as the only statistic is an explicit choice");
    } finally { h.close(); }
});

test("both stack openers activate Point and keep duplicate visible views in map order", async () => {
    for (const id of ["open-raster-series", "open-raster-series-dock"]) {
        const modes = [];
        const h = fixture({}, new Map(), mode => modes.push(mode), null);
        try {
            const layers = [source("1"), {...source("1"), key: "copy", label: "Second view"}, {...source("2"), visible: false}];
            h.controller.updateAvailableRasters(layers);
            h.controller.setArea(box(10), "Background map selection");
            stackOpeners(h).get(`#${id}`)(); await h.tick();
            assert.deepEqual(modes, ["point"]);
            assert.equal(h.requests.length, 0);
            assert.deepEqual(h.view.state.rows.map(row => row.label), ["Raster 1", "Second view"]);
        } finally { h.close(); }
    }
});

test("changing a live snapshot replaces automatic work under its retained view key", async () => {
    const h = fixture();
    const snapshot = {key: "weather-view", visible: true, label: "Temperature at 00:00",
        source: {collectionId: "eolab-temporal-datasets", itemId: "weather", variable: "temperature", time: "2000-01-01T00:00:00Z"}};
    try {
        h.controller.updateAvailableRasters([snapshot]); await h.open();
        h.controller.updateAvailableRasters([{...snapshot, label: "Temperature at 01:00",
            source: {...snapshot.source, time: "2000-01-01T01:00:00Z"}}]);
        await h.tick();
        assert.equal(h.requests.filter(([kind]) => kind === "cancel").length, 1);
        await h.finish("cancelled"); await h.tick(); await flush();
        const submissions = h.requests.filter(([kind]) => kind === "submit");
        assert.equal(submissions.length, 2);
        assert.equal(submissions[1][1].source.time, "2000-01-01T01:00:00Z");
        assert.deepEqual(h.controller.orderedSources().map(layer => layer.key), [snapshot.key]);
    } finally { h.close(); }
});

test("catalog, upload and drawing selections preserve captured background work when invalidated", async () => {
    for (const info of [{selection: CATALOG_SELECTION},
        {selection: {uploadId: "75bdc2b7-dcc1-420a-b9b1-ed9db35e789d", layerName: "basins", filter: CATALOG_SELECTION.filter}},
        {polygonArea: {id: "a".repeat(32), sha256: "b".repeat(64)}}]) {
        const h = fixture(); h.controller.updateSamplingForPanelVisibility(true);
        h.view.actions.onArea("vector");
        assert.equal(h.view.state.area.area, null);
        h.controller.setVectorSamplingArea({...info, label: "Reviewed polygons"});
        h.view.actions.onRetry(); await flush();
        const expected = info.polygonArea ? {kind: "polygonArea", polygonArea: info.polygonArea}
            : {kind: "catalogSelection", catalogSelection: info.selection};
        assert.deepEqual(h.requests.filter(([kind]) => kind === "submit").map(([, request]) => request.area), [expected, expected]);
        h.controller.updateSamplingForPanelVisibility(false);
        h.controller.clearVectorSamplingArea();
        assert.deepEqual(h.area.area, expected, "passive selection progress preserves hidden explicit inputs");
        assert.equal(h.requests.filter(([kind]) => kind === "cancel").length, 0);
        h.controller.clearVectorSamplingArea(); await flush();
        assert.equal(h.requests.filter(([kind]) => kind === "cancel").length, 0);
        await h.finish(); await h.finish();
        assert.equal(h.area.results.size, 2, "results retain the polygons captured when Calculate was chosen");
        h.close();
    }
});

test("invalidating the active automatic vector area cancels its work and ignores late results", async () => {
    const h = fixture();
    h.view.actions.onArea("vector");
    h.controller.setVectorSamplingArea({selection: CATALOG_SELECTION, label: "Selected countries"});
    await h.open();
    h.controller.clearVectorSamplingArea();
    await flush();
    assert.equal(h.requests.filter(([kind]) => kind === "cancel").length, 2);
    await h.finish(); await h.finish();
    assert.equal(h.area.results.size, 0);
    h.close();
});

test("accepting polygon features automatically starts recoverable background work", async () => {
    const choices = [];
    const h = fixture({}, new Map(), choice => choices.push(choice));
    h.view.actions.onArea("vector");
    await h.open();
    assert.equal(h.requests.length, 0, "choosing Vector waits for its selected features");
    h.controller.setVectorSamplingArea({selection: CATALOG_SELECTION, label: "Selected counties"});
    await h.tick();
    assert.equal(h.requests.filter(([kind]) => kind === "submit").length, 2);
    assert.equal(h.area.hasCapturedInputs, true, "all submitted calculations survive closing the panel");
    h.grid.storedUnit = "years";
    await h.finish(); await h.finish();
    assert.deepEqual(h.view.state.statistics.map(stat => stat.preset), ["min", "mean", "max"]);
    for (const stat of h.view.state.statistics) assert.deepEqual(stat.rows.map(row => row.unit), ["years", "years"]);
    assert.deepEqual(csvParse(h.controller.exportCsv()).map(row => row.unit), Array(6).fill("years"));
    h.view.actions.onArea("vector");
    assert.equal(h.view.state.area.area, null, "retrying Vector clears the previous selected features");
    assert.deepEqual(choices, ["vector", "vector", "vector"]);
    h.close();
});

test("changing area mode cancels polygon selection and ignores its late reply", async () => {
    const read = Promise.withResolvers();
    let sampling, signal;
    const h = fixture({}, new Map(), (choice, explicit) => {
        if (!explicit) return;
        if (choice === "vector") void sampling.use();
        else sampling.invalidate("Selection cancelled");
    });
    sampling = new VectorSamplingController({
        view: {bind() {}, render() {}, unbind() {}},
        getTargets: () => [{key: "counties", label: "Counties", item: CATALOG_SELECTION, filter: CATALOG_SELECTION.filter}],
        createArea: async (_item, _filter, requestedSignal) => { signal = requestedSignal; return read.promise; },
        onActivate: area => h.controller.setVectorSamplingArea({selection: area.selection, label: area.label}),
        onInvalidate: () => h.controller.clearVectorSamplingArea(),
        onEditFilter() {},
    });
    h.view.actions.onArea("vector"); await h.open();
    h.view.actions.onArea("point"); await h.tick();
    assert.equal(signal.aborted, true);
    read.resolve({selection: CATALOG_SELECTION, label: "Counties", matched: 2, total: 10,
        bbox: [-120, 30, -70, 50], filter: CATALOG_SELECTION.filter});
    await flush(); await h.tick();
    assert.equal(h.view.state.area.areaChoice, "point");
    const submissions = h.requests.filter(([kind]) => kind === "submit");
    assert.equal(submissions.length, 0);
    sampling.destroy(); h.close();
});


test("standard deviation submits the population formula per raster and retains results in series CSV", async () => {
    const h = fixture(); h.controller.addFormula("stdev"); await h.open();
    const submissions = h.requests.filter(([kind]) => kind === "submit");
    assert.equal(submissions.length, 2);
    for (const [, request] of submissions) assert.equal(request.calculations[1].expression, "stdev(a)");
    await h.finish(); await h.finish("ready", true);
    const statistic = h.view.state.statistics.find(row => row.expression === "stdev(a)");
    assert.equal(statistic.label, "Standard deviation");
    assert.deepEqual(statistic.rows.map(row => row.rawValue), ["22", "22"]);
    assert.match(h.controller.exportCsv(), /"Standard deviation","stdev\(a\)"/);
    h.close();
});

test("explicit calculations keep their sources, point and area while hidden and recover finished peers after reload", async () => {
    const h = fixture();

    h.controller.addFormula("pixel");
    h.controller.setPosition({longitude: 0.5, latitude: 0.5});
    await h.open();
    assert.equal(h.requests.filter(([kind]) => kind === "submit").length, 2);
    h.view.actions.onCancel(); await flush();
    await h.finish("cancelled"); await h.finish("cancelled");
    h.view.actions.onRetry(); await flush();
    await h.finish("ready", false, "1");
    h.controller.updateSamplingForPanelVisibility(false);
    h.controller.setArea(box(10), "Another map box");
    h.controller.setVectorSamplingArea({selection: CATALOG_SELECTION, label: "A different polygon area"});
    h.controller.setPosition({longitude: 10.5, latitude: 0.5});
    h.controller.updateAvailableRasters([source("3")]);
    await flush();
    assert.equal(h.requests.filter(([kind]) => kind === "cancel").length, 2, "only the earlier automatic jobs were cancelled");
    assert.deepEqual(h.area.area, box(0));
    assert.deepEqual(h.area.sources.map(source => source.key), ["1", "2"]);
    assert.equal(h.data.size, 2, "finished and unfinished requests are retained together");
    h.close();
    const restored = fixture(h.api, h.data);
    await restored.controller.start(); await flush();
    assert.deepEqual(restored.controller.formulas.map(formula => formula.expression), ["mean(a)", "pixelValue(a)"]);
    assert.deepEqual(restored.area.pixelPoint, {longitude: 0.5, latitude: 0.5});
    assert.equal(restored.area.results.size, 1);
    assert.equal(restored.area.pending.size, 1);
    assert.equal(h.requests.filter(([kind]) => kind === "submit").length, 4, "reload observes existing jobs");
    await h.finish("ready", false, "2");
    await restored.jobs.refresh(); await flush();
    assert.equal(restored.area.complete, true);
    assert.equal(restored.view.state.rows.filter(row => row.state === "value").length, 4);
    restored.view.actions.onCancel(); await flush();
    assert.equal(h.data.size, 0);
    await restored.open();
    restored.controller.setArea(box(20), "New area after recovery"); await restored.tick();
    assert.equal(h.requests.filter(([kind]) => kind === "submit").length, 6, "new edits calculate automatically after recovery");
    restored.close();
});

test("retrying a failed raster keeps the successful peer's saved result", async () => {
    const h = fixture(); h.controller.updateSamplingForPanelVisibility(true);
    h.view.actions.onRetry(); await flush();
    await h.finish("ready", false, "1"); await h.finish("failed", false, "2");
    h.view.actions.onRetry(); await flush();
    assert.equal(h.requests.filter(([kind]) => kind === "submit").length, 3);
    const records = [...h.data.values()].map(value => JSON.parse(value));
    assert.deepEqual(records.map(record => record.intent.source.itemId).sort(), ["1", "2"]);
    h.close();
});

test("editing a preset updates rows and CSV without replacing an explicit name", async () => {
    const h = fixture();
    h.controller.addFormula("area-threshold");
    h.controller.editFormula(2, {expression: "areaha(a > 25)"});
    h.controller.addFormula("percent");
    h.controller.editFormula(3, {threshold: 25});
    h.controller.editFormula(3, {expression: "max(a)"});
    h.controller.editFormula(1, {label: "My statistic"});
    h.controller.editFormula(1, {expression: "sum(a)"});
    await h.open();
    await h.finish();
    await h.finish("ready", true);
    assert.equal(h.view.state.statistics[1].rows[0].statisticLabel, "Area above 25");
    assert.match(h.controller.exportCsv(), /"Area above 25","areaha\(a > 25\)"/);
    assert.match(h.controller.exportCsv(), /"My statistic","sum\(a\)"/);
    assert.equal(h.view.state.statistics[2].rows[0].statisticLabel, "Maximum");
    assert.match(h.controller.exportCsv(), /"Maximum","max\(a\)"/);
    h.close();
});

test("formulas share one job per source, retain exact scalar/unit CSV, and presentation edits do not recalculate",async()=>{
    let styleEditing = false;
    const h=fixture({}, new Map(), () => {}, box(0), () => styleEditing);
    h.controller.addFormula("area");await h.open();
    assert.equal(h.requests.filter(([k])=>k==="submit").length,2);
    assert.equal(h.requests.find(([k])=>k==="submit")[1].calculations.length,2);
    await h.finish();await h.finish("ready",true);
    assert.equal(h.area.complete,true);
    assert.equal(h.requests.filter(([k])=>k==="submit").length,2);
    const before=h.requests.length;
    h.view.actions.onOrder("name","reverse");
    h.view.actions.onChartType("scatter");
    assert.equal(h.view.state.chartType, "bar", "A locked chart keeps its columns");
    h.controller.editFormula(1,{label:"Renamed"});
    h.view.actions.onAddPlot();
    h.view.actions.onStatisticDisplay(2, {plotId:2});
    h.view.actions.onPlotOptions(2,{scale:"log",bounds:[1,30],xBounds:null,pointSize:19});
    h.view.actions.onStatisticDisplay(2,{color:"#123456"});
    assert.equal(h.view.state.plots[1].pointSize, undefined);
    assert.equal(h.view.state.statistics[1].color, undefined);
    h.view.actions.onStatisticDisplay(1, {visible:false});
    assert.deepEqual(h.view.state.plots.map(({id,scale})=>({id,scale})),[{id:1,scale:"linear"},{id:2,scale:"log"}]);
    assert.deepEqual(h.view.state.statistics.map(row=>[row.id,row.visible,row.plotId,row.styleIndex]),[[1,false,1,0],[2,true,2,1]]);
    assert.deepEqual(h.view.state.statistics[1].rows.map(row=>[row.rawValue,row.unit]),[["22","ha"],["22","ha"]]);
    assert.equal(h.view.state.rows.length,4,"table retains hidden statistics");
    h.view.actions.onRemovePlot(2);
    h.view.actions.onRemovePlot(1);
    assert.deepEqual(h.view.state.plots.map(({id,scale})=>({id,scale})),[{id:1,scale:"linear"}]);
    assert.equal(h.view.state.statistics[1].plotId,1);
    const csv=h.controller.exportCsv();
    assert.match(csv,/"-123.4567890123456789"/);
    assert.match(csv,/"Renamed","mean\(a\)"/);
    assert.match(csv,/"area"/);
    assert.match(csv,/"job_id"/);
    styleEditing = true;
    h.view.actions.onChartType("scatter");
    assert.equal(h.view.state.chartType, "scatter");
    assert.equal(h.requests.length,before);
    h.close();
});





test("removing all secondary plots makes the next one Plot 2 with fresh controls", () => {
    const h = fixture();
    try {
        const { onAddPlot, onRemovePlot, onPlotOptions, onStatisticDisplay } = h.view.actions;
        const requestCount = h.requests.length;
        onAddPlot();
        onAddPlot();
        const [primary, second, third] = h.view.state.plots;
        onPlotOptions(third.id, { scale: "log", bounds: [1, 30], xBounds: null });
        onStatisticDisplay(1, { plotId: third.id });

        onRemovePlot(second.id);
        assert.deepEqual(h.view.state.plots.map(plot => plot.displayNumber), [1, 3]);
        assert.deepEqual(h.view.state.plots[1].bounds, [1, 30]);
        assert.equal(h.view.state.statistics[0].plotId, third.id);

        onRemovePlot(third.id);
        onAddPlot();
        const replacement = h.view.state.plots[1];
        assert.equal(replacement.displayNumber, 2);
        assert.ok(![primary.id, second.id, third.id].includes(replacement.id));
        assert.equal(replacement.scale, "linear");
        assert.equal(replacement.bounds, null);
        assert.equal(h.view.state.statistics[0].plotId, primary.id);
        assert.equal(h.requests.length, requestCount);
    } finally { h.close(); }
});

test("rapid area changes cancel submitted work and never mix old-area rows",async()=>{
    const h=fixture();await h.open();await h.finish();await h.finish();
    h.controller.setArea(box(10),"Second");await h.tick();
    assert.ok(h.view.state.previousRows);assert.equal(h.view.state.rows.some(row=>row.state==="value"),false);
    h.controller.setArea(box(20),"Third");await h.tick();
    assert.equal(h.requests.filter(([kind])=>kind==="cancel").length,2);
    await h.finish("cancelled");await h.finish("cancelled");await flush();
    const planned=h.requests.filter(([kind])=>kind==="submit").at(-1)[1];
    assert.equal(planned.area.selectedBounds.west,20);
    await h.finish();await h.finish();
    assert.equal(h.area.results.size,2);
    for(const result of h.area.results.values())assert.equal(result.calculationInputs.area.selectedBounds.west,20);
    h.close();
});

test("a waiting Sum plot shows raster stack progress until its first result arrives", async () => {
    const h = fixture();
    const plots = new RasterSeriesPlotsView(new FakeRasterControlDocument(), {});
    try {
        await h.open(); await h.finish(); await h.finish();
        h.view.actions.onAddPlot();
        h.view.actions.onAddFormula("sum");
        h.view.actions.onStatisticDisplay(2, {plotId: 2});
        await h.tick(700);

        plots.renderPlots(h.view.state);
        const sum = plots.cards.get(2);
        assert.equal(plots.cards.get(1).chart.querySelectorAll(".series-chart-point").length, 2);
        assert.equal(sum.chart.hidden, true);
        assert.equal(sum.pendingProgress.hidden, false);
        assert.match(sum.pendingDetail.textContent, /0 of 2 rasters complete/);
        assert.equal(sum.pendingBar.getAttribute("value"), null, "raster completion does not estimate work inside a job");

        await h.finish("ready", false, "1");
        plots.renderPlots(h.view.state);
        assert.equal(h.view.state.busy, true);
        assert.equal(sum.pendingProgress.hidden, true);
        assert.equal(sum.chart.querySelectorAll(".series-chart-point").length, 1);

        await h.finish("ready", false, "2");
        plots.renderPlots(h.view.state);
        assert.equal(h.view.state.busy, false);
        assert.equal(sum.chart.querySelectorAll(".series-chart-point").length, 2);
    } finally { h.close(); }
});

test("each raster finishes its box statistics independently of slower preview reads", async () => {
    const previews = new Map();
    const h = fixture({readBoxPreview(source) {
        const reply = Promise.withResolvers();
        previews.set(source.key, reply);
        return reply.promise;
    }});
    const assertProgress = assertRasterProgress(h);
    try {
        h.controller.addFormula("min");
        h.controller.setArea({kind: "samplingBox", samplingBox: {center: {longitude: -93, latitude: 42}, sideLengthKm: 1255}});
        await h.open();
        assert.deepEqual(h.view.state.rows.map(row => row.state), ["waiting", "waiting", "waiting", "waiting"]);
        assertProgress(0);
        previews.get("2").resolve({method: "exact", values: [{value: null, unit: "m"}]}); await flush();
        assert.equal(h.view.state.rows[2].state, "no_valid_data");
        assert.deepEqual(h.server.values().next().value.calculations, [{label: "stat-2", expression: "min(a)"}]);
        await h.finish("ready", false, "2");
        assertProgress(1);
        previews.get("1").resolve({method: "estimated", values: [{value: 0, unit: "m"}]}); await flush();
        assert.equal(h.view.state.rows[0].value, 0);
        assertProgress(1);
        await h.finish("ready", false, "1");
        assertProgress(null);
    } finally { h.close(); }
});

test("a finished preview stays partial through native recovery and cancellation", async () => {
    const h = fixture({readBoxPreview: async () => ({method: "estimated", values: [{value: 0, unit: "m"}]})});
    const assertProgress = assertRasterProgress(h);
    const submit = h.api.submitCalculation;
    let lost = true;
    h.api.submitCalculation = async input => {
        const job = await submit(input);
        if (lost) { lost = false; throw Error("Connection lost"); }
        return job;
    };
    try {
        h.controller.addFormula("max");
        h.controller.setArea({kind: "samplingBox", samplingBox: {center: {longitude: -93, latitude: 42}, sideLengthKm: 1255}});
        await h.open(); await h.finish("ready", false, "2");
        assert.equal(h.area.needsRecovery, true);
        assertProgress(1);
        await h.area.retryInterruptedCalculations();
        assertProgress(1);
        h.view.actions.onCancel(); await h.finish("cancelled");
        assertProgress(1);
        assert.equal(h.view.state.rows[0].value, 0);
    } finally { h.close(); }
});

test("leaving the box recovers a lost acceptance just to cancel the original job", async () => {
    const h = fixture({readBoxPreview: async () => ({method: "unavailable", values: [{value: null, unit: null}]})});
    const submit = h.api.submitCalculation;
    const attempts = [];
    h.api.submitCalculation = async request => {
        attempts.push(request.requestId);
        const job = await submit(request);
        if (attempts.length === 1) throw Error("Response lost");
        return job;
    };
    try {
        h.controller.updateAvailableRasters([source("1")]);
        h.controller.setArea({kind: "samplingBox", samplingBox: {center: {longitude: -93, latitude: 42}, sideLengthKm: 1255}});
        await h.open();
        assert.equal(h.area.needsRecovery, true);
        h.controller.updateSamplingForPanelVisibility(false); await flush();
        const [job] = h.server.values();
        assert.deepEqual(attempts, [job.requestId, job.requestId]);
        assert.deepEqual(h.requests.filter(([kind]) => kind === "cancel"), [["cancel", job.jobId]]);
        await h.finish("cancelled");
        assert.deepEqual(h.storage.savedClientNames(), []);
    } finally { h.close(); }
});

test("committed areas submit on the next turn and coalesce synchronous replacements",async()=>{
    const h=fixture();await h.open();await h.finish();await h.finish();
    h.controller.setArea(box(10),"Second");
    h.controller.setArea(box(20),"Latest");
    assert.equal(h.requests.filter(([kind])=>kind==="submit").length,2,"dispatch waits until the current event completes");
    await h.advance(0);
    const replacements=h.requests.filter(([kind])=>kind==="submit").slice(2);
    assert.equal(replacements.length,2);
    assert.ok(replacements.every(([,request])=>request.area.selectedBounds.west===20));
    await h.finish();await h.finish();
    await h.advance(700);
    assert.equal(h.requests.filter(([kind])=>kind==="submit").length,4,"no stale delayed submission follows");
    h.close();
});

test("opening area statistics and changing selected rasters require no editing pause",async()=>{
    const h=fixture();h.controller.updateSamplingForPanelVisibility(true);
    assert.equal(h.requests.length,0);
    await h.advance(0);
    assert.equal(h.requests.filter(([kind])=>kind==="submit").length,2);
    await h.finish();await h.finish();
    h.controller.updateAvailableRasters([source("1"), {...source("2"), visible: false}]);await h.advance(0);
    const submissions=h.requests.filter(([kind])=>kind==="submit");
    assert.equal(submissions.length,3);
    assert.equal(submissions.at(-1)[1].source.itemId,"1");
    h.close();
});


test("formula typing waits 700 ms after the latest expression and submits only that expression",async()=>{
    const h=fixture();await h.open();await h.finish();await h.finish();
    h.controller.editFormula(1,{expression:"mean(a)+1"});
    await h.advance(699);
    assert.equal(h.requests.filter(([kind])=>kind==="submit").length,2);
    h.controller.editFormula(1,{expression:"mean(a)+2"});
    await h.advance(699);
    assert.equal(h.requests.filter(([kind])=>kind==="submit").length,2,"the later edit restarts the pause");
    await h.advance(1);
    const replacements=h.requests.filter(([kind])=>kind==="submit").slice(2);
    assert.equal(replacements.length,2);
    assert.ok(replacements.every(([,request])=>request.calculations[0].expression==="mean(a)+2"));
    await h.finish();await h.finish();
    h.close();
});

for(const action of ["hide","cancel"]) {
    test(`${action} before the next turn prevents a committed-area submission`,async()=>{
        const h=fixture();await h.open();await h.finish();await h.finish();
        h.controller.setArea(box(10),"Pending");
        if(action==="hide")h.controller.updateSamplingForPanelVisibility(false);
        else h.area.cancelRemainingRasters();
        await h.advance(0);await h.advance(1000);
        assert.equal(h.requests.filter(([kind])=>kind==="submit").length,2);
        assert.equal(h.area.pending.size,0);
        h.close();
    });
}

test("hiding and reopening raster statistics keeps the same submitted work running",async()=>{
    const h=fixture();await h.open();h.controller.updateSamplingForPanelVisibility(false);await flush();
    assert.equal(h.requests.filter(([kind])=>kind==="cancel").length,0);
    h.controller.updateSamplingForPanelVisibility(true); await h.tick();
    await h.finish();await h.finish();
    assert.equal(h.requests.filter(([kind])=>kind==="submit").length,2);
    assert.equal(h.area.results.size,2);h.close();
});

test("retained raster visibility refreshes stack defaults and subsequent map-click calculations", async () => {
    const h = fixture();
    const rasters = Array.from({ length: 6 }, (_, index) => source(String(index + 1)));
    h.controller.updateAvailableRasters(rasters.map(raster => ({ ...raster, visible: false })));
    assert.equal(h.area.sources.length, 0, "hide-all clears untouched default choices");
    h.controller.updateAvailableRasters(rasters.map((raster, index) => ({ ...raster, visible: index < 3 })));
    h.controller.addFormula("pixel");
    h.controller.setPosition({ longitude: 1, latitude: 2 });
    await h.open();
    assert.deepEqual(h.area.sources.map(raster => raster.key), ["1", "2", "3"]);
    for (const raster of rasters.slice(0, 3)) await h.finish("ready", false, raster.key);

    h.controller.updateAvailableRasters(rasters);
    await h.advance(0);
    assert.deepEqual(h.view.state.sources.filter(raster => raster.selected).map(raster => raster.key),
        rasters.map(raster => raster.key));
    assert.deepEqual(h.area.sources.map(raster => raster.key), rasters.map(raster => raster.key));
    for (const raster of rasters) await h.finish("ready", false, raster.key);
    assert.equal(h.area.results.size, 6);

    h.controller.setPosition({ longitude: 3, latitude: 4 });
    h.controller.setArea(box(10), "Second clicked area");
    await h.advance(0);
    const replacements = h.requests.filter(([kind]) => kind === "submit").slice(-6);
    assert.deepEqual(replacements.map(([, request]) => request.source.itemId), rasters.map(raster => raster.key));
    assert.ok(replacements.every(([, request]) => request.pixelPoint.longitude === 3 &&
        request.pixelPoint.latitude === 4 && request.area.selectedBounds.west === 10));
    for (const raster of rasters) await h.finish("ready", false, raster.key);
    assert.equal(h.view.state.rows.length, 12, "both formulas have values for all six rasters");
    h.close();
});

test("reopening follows current visibility, names and order at the same point", async () => {
    const h = fixture({}, new Map(), () => {}, null);
    try {
        const location = {longitude: 5, latitude: 6};
        h.controller.setPosition(location); await h.open();
        await h.finish(); await h.finish();
        h.controller.updateSamplingForPanelVisibility(false);
        h.controller.updateAvailableRasters([{...source("2"), label: "Renamed raster"}, source("3"), {...source("1"), visible: false}]);
        await h.open();
        assert.deepEqual(h.view.state.rows.map(row => row.label), ["Renamed raster", "Raster 3"]);
        assert.deepEqual(h.area.pixelPoint, location);
        await h.finish(); await h.finish();
        h.controller.updateAvailableRasters([source("3"), {...source("2"), label: "Renamed raster"}]);
        assert.deepEqual(csvParse(h.controller.exportCsv()).map(row => row.raster), ["Raster 3", "Renamed raster"]);
        assert.equal(h.requests.filter(([kind]) => kind === "submit").length, 4);
    } finally { h.close(); }
});

test("visibility replacement cancels old jobs and ignores their late values", async () => {
    const h = fixture(); await h.open();
    h.controller.updateAvailableRasters([
        { ...source("1"), visible: false }, { ...source("2"), visible: false }, source("3"),
    ]);
    await h.advance(0);
    assert.equal(h.requests.filter(([kind]) => kind === "cancel").length, 2);
    assert.deepEqual(h.area.sources.map(raster => raster.key), ["3"]);
    await h.finish("ready", false, "1"); await h.finish("ready", false, "2");
    assert.equal(h.area.results.size, 0, "late hidden-source values cannot become current results");
    await h.finish("ready", false, "3");
    assert.deepEqual(h.view.state.rows.map(row => row.key), ["3"]);
    h.close();
});

test("source removal cancels older work and showing a layer samples it again",async()=>{
    const h=fixture();await h.open();
    h.controller.updateAvailableRasters([{...source("hidden"),visible:false}]);await h.advance(0);
    assert.equal(h.requests.filter(([kind])=>kind==="cancel").length,2);
    assert.equal(h.requests.filter(([kind])=>kind==="submit").length,2,"hidden sources start unchecked");
    assert.match(h.view.state.message,/No visible rasters/);
    await h.finish("cancelled");await h.finish("cancelled");
    h.controller.updateAvailableRasters([source("hidden")]);await h.advance(0);
    assert.equal(h.requests.filter(([kind])=>kind==="submit").at(-1)[1].source.itemId,"hidden");
    await h.finish();
    assert.deepEqual(h.view.state.rows.map(row=>row.key),["hidden"]);
    h.close();
});

test("completed series CSV escapes spreadsheet text and reopening reuses its results",async()=>{
    const h=fixture();
    h.controller.updateAvailableRasters([{...source("1"),label:'=SUM(1,2) "test"'}]);
    await h.open();await h.finish();
    const requests=h.requests.length;
    h.controller.updateSamplingForPanelVisibility(false);await h.open();
    assert.equal(h.requests.length,requests);
    const csv=h.controller.exportCsv();
    assert.ok(csv.includes('"\'=SUM(1,2) ""test"""'));
    assert.ok(csv.includes('"-123.4567890123456789"'));
    assert.match(csv,/"catalog","1"/);
    h.close();
});

test("Pixel value uses the same jobs as area formulas and captures the exact clicked point",async()=>{
    const h=fixture();
    h.controller.setPosition({longitude:0.123456789,latitude:0.87654321});
    h.controller.addFormula("pixel");await h.open();
    const submissions=h.requests.filter(([kind])=>kind==="submit").map(([,value])=>value);
    assert.equal(submissions.length,2,"one job per raster contains both formulas");
    assert.ok(submissions.every(value=>value.calculations[1].expression==="pixelValue(a)"));
    assert.deepEqual(submissions.map(value=>value.pixelPoint),[
        {longitude:0.123456789,latitude:0.87654321},{longitude:0.123456789,latitude:0.87654321}]);
    await h.finish();await h.finish();
    assert.equal(h.view.state.statistics[1].label,"Pixel value");
    assert.match(h.controller.exportCsv(),/""longitude"":0\.123456789,""latitude"":0\.87654321/);
    h.close();
});

test("changing the click affects pixel formulas but leaves unchanged area-only work cached",async()=>{
    const h=fixture();h.controller.chooseArea("selection");await h.open();await h.finish();await h.finish();
    h.controller.setPosition({longitude:1,latitude:2});await h.advance(0);
    assert.equal(h.requests.filter(([kind])=>kind==="submit").length,2);
    assert.ok(h.requests.filter(([kind])=>kind==="submit").every(([,value])=>!Object.hasOwn(value,"pixelPoint")));
    h.controller.editFormula(1,{expression:"pixelValue(a)"});await h.advance(700);
    h.controller.setPosition({longitude:3,latitude:4});await h.advance(0);
    assert.equal(h.requests.filter(([kind])=>kind==="cancel").length,2);
    await h.finish("cancelled");await h.finish("cancelled");await flush();
    const replacements=h.requests.filter(([kind])=>kind==="submit").slice(-2);
    assert.ok(replacements.every(([,value])=>value.pixelPoint.longitude===3&&value.pixelPoint.latitude===4));
    assert.ok(h.view.state.rows.every(row=>row.state!=="value"),"old-point responses cannot become current values");
    await h.finish();await h.finish();
    h.close();
});

test("pixel formulas explain missing clicks and clear invalid map coordinates",async()=>{
    const h=fixture();h.controller.editFormula(1,{expression:"pixelValue(a)"});await h.open();
    assert.equal(h.requests.length,0);
    assert.match(h.view.state.message,/Click the map.*pixelValue/);
    h.controller.setPosition({longitude:1,latitude:2});await h.advance(0);
    assert.equal(h.requests.filter(([kind])=>kind==="submit").length,2);
    h.controller.setPosition({longitude:200,latitude:2});await h.advance(0);
    assert.equal(h.requests.filter(([kind])=>kind==="cancel").length,2);
    assert.match(h.view.state.message,/Click the map.*pixelValue/);
    await h.finish("cancelled");await h.finish("cancelled");
    assert.equal(h.area.results.size,0);
    h.close();
});

test("per-raster failure leaves a gap and proceeds to the next raster",async()=>{
    const h=fixture();await h.open();await h.finish("failed");await h.finish();
    assert.equal(h.area.complete,true);
    assert.equal(h.view.state.rows[0].state,"error");
    assert.equal(h.view.state.rows[1].state,"value");
    assert.match(h.controller.exportCsv(),/Raster unavailable/);h.close();
});

test("uncertain submissions recover with their original key",async()=>{
    const h=fixture();const submit=h.api.submitCalculation;let lost=true;
    h.api.submitCalculation=async input=>{const job=await submit(input);if(lost){lost=false;throw Error("Connection lost");}return job;};
    await h.open();
    assert.equal(h.area.needsRecovery,true);
    const saved=h.storage.forClient("raster-series:0").read();
    await h.area.retryInterruptedCalculations();await flush();
    const submissions=h.requests.filter(([kind])=>kind==="submit");
    assert.equal(submissions.length,3);assert.deepEqual(submissions[0][1],submissions[2][1]);
    await h.finish();await h.finish();
    assert.equal(h.area.complete,true);
    assert.equal(h.area.results.size,2);
    const recoveredResult=[...h.area.results.values()].find(result=>result.job.requestId===saved.pending.requestId);
    h.close();
});

test("reload recovers automatically started work without cancelling or resubmitting",async()=>{
    const h=fixture();await h.open();
    const originals=[...h.server.values()];h.close();
    const recovered=fixture({},h.data);
    for(const job of originals)recovered.server.set(job.jobId,job);
    await recovered.area.start();await flush();
    assert.equal(recovered.requests.filter(([kind])=>kind==="cancel").length,0);
    await recovered.finish();await recovered.finish();
    assert.equal(recovered.requests.filter(([kind])=>kind==="submit").length,0);
    assert.equal(recovered.area.results.size,2);recovered.close();
});

test("catalog predicates and annotation uploads remain exact per-raster inputs",async()=>{
    for (const area of [{kind:"catalogSelection",catalogSelection:CATALOG_SELECTION},
        {kind:"polygonArea",polygonArea:{id:"a".repeat(32),sha256:"b".repeat(64)}}]) {
        const h=fixture();h.controller.chooseArea("vector");
        h.controller.setVectorSamplingArea({selection: area.catalogSelection, polygonArea: area.polygonArea, label:"Selected polygons"});await h.open();

        await h.area.calculateRemainingRasters();await flush();await h.finish();await h.finish();
        for(const [,intent]of h.requests.filter(([kind])=>kind==="submit"))assert.deepEqual(intent.area,area);
        assert.equal(h.area.complete,true);h.close();
        const restored = fixture({}, h.data);
        for (const [id, job] of h.server) restored.server.set(id, job);
        try {
            await restored.controller.start();
            assert.equal(restored.view.state.area.areaChoice, "vector");
            assert.deepEqual(restored.view.state.area.area, area);
            assert.equal(restored.requests.filter(([kind]) => kind === "submit").length, 0);
        } finally { restored.close(); }
    }
});

test("inline cached completions retain all source positions without queuing extra jobs",async()=>{
    const h=fixture(),submit=h.api.submitCalculation;
    h.api.submitCalculation=async input=>{
        const job=await submit(input);
        const ready={...job,status:"ready",result:{cacheHit:true,rows:job.calculations.map(row=>({...row,value:"0",state:"ok",valueType:"float",aggregates:[]}))}};
        h.server.set(job.jobId,ready);return ready;
    };
    h.controller.chooseArea("selection");await h.open();await flush();
    assert.equal(h.area.complete,true);
    assert.deepEqual(h.view.state.rows.map(row=>row.value),[0,0]);
    assert.equal(h.requests.filter(([kind])=>kind==="submit").length,2);h.close();
});

test("submission rejects invalid formulas with one shared explanation and retains the five-formula limit",async()=>{
    const h=fixture({submitCalculation:async()=>{throw new ProcessingRequestError("Unknown function bad",422);}});
    h.controller.editFormula(1,{expression:"bad(a)"});
    for(let i=0;i<8;i++)h.controller.addFormula("mean");
    assert.equal(h.controller.formulas.length,5);
    await h.open();
    assert.deepEqual(h.view.state.statistics.map(statistic=>statistic.styleIndex),[0,1,2,3,4]);
    h.controller.removeFormula(2);h.controller.addFormula("sum");
    assert.equal(h.controller.formulas.at(-1).id,6,"formula identities can exceed the number of available styles");
    assert.deepEqual(h.view.state.statistics.map(statistic=>statistic.styleIndex),[0,2,3,4,1],"reuse the removed formula's style without changing the others");
    h.controller.addFormula("mean");
    assert.equal(h.controller.formulas.length,5,"a sixth active formula is not accepted");
    await h.tick(700);
    assert.match(h.view.state.message,/Unknown function bad/);
    assert.equal(h.requests.filter(([kind])=>kind==="validate").length,0);
    assert.equal(h.area.results.size,2);
    assert.ok(h.view.state.rows.every(row=>row.errorMessage==="Not calculated."));
    assert.deepEqual(h.storage.savedClientNames(),[],"known rejection needs no recovery");h.close();
});

test("all three rasters submit without a formula preflight and an edited rejection can succeed",async()=>{
    const h=fixture({validateCalculation:()=>{throw Error("Unexpected validation preflight");}});
    h.controller.updateAvailableRasters(Array.from({length:3},(_,i)=>source(String(i))));
    const submit=h.api.submitCalculation;
    h.api.submitCalculation=async value=>{
        if(value.calculations[0].expression==="bad(a)") throw new ProcessingRequestError("Unknown function bad",422);
        return submit(value);
    };
    h.controller.editFormula(1,{expression:"bad(a)"});await h.open();
    assert.equal(h.area.results.size,3);assert.match(h.area.commonError,/Unknown function bad/);
    h.controller.editFormula(1,{expression:"mean(a)"});await h.tick(700);
    assert.equal(h.requests.filter(([kind])=>kind==="submit").length,3);
    assert.equal(h.area.commonError,"");assert.equal(h.area.pending.size,3);
    for(let i=0;i<3;i++) await h.finish();
    assert.equal(h.area.complete,true);assert.equal(h.area.hasErrors,false);h.close();
});

test("mixed raster failures retain their own explanations instead of a shared formula error",async()=>{
    const h=fixture();const submit=h.api.submitCalculation;
    h.api.submitCalculation=async value=>{
        if(value.source.itemId==="2") throw new ProcessingRequestError("Source is unavailable",404);
        return submit(value);
    };
    await h.open();await h.finish();
    assert.equal(h.area.commonError,"");assert.match(h.area.message,/Some rasters failed/);
    assert.match(h.view.state.rows.find(row=>row.key==="2").errorMessage,/Source is unavailable/);h.close();
});

test("reopening a completed area plot keeps its values without repeating a success message",async()=>{
    const h=fixture();await h.open();await h.finish();await h.finish();
    const count=h.requests.length;
    h.controller.updateSamplingForPanelVisibility(false);h.controller.updateSamplingForPanelVisibility(true);await h.tick();
    assert.equal(h.view.state.message, "");
    assert.equal(h.view.state.rows.filter(row => row.state === "value").length, 2);
    assert.equal(h.requests.length,count);h.close();
});

test("all statistics keep identities and raster positions through out-of-order results and new areas",async()=>{
    const h=fixture();h.controller.addFormula("min");h.controller.addFormula("max");await h.open();
    await h.finish("ready",false,"2");
    for(const statistic of h.view.state.statistics){
        assert.equal(statistic.visible,true);
        assert.equal(statistic.plotId,1);
        assert.deepEqual(statistic.rows.map(row=>[row.key,row.state]),[["1","waiting"],["2","value"]]);
    }
    const styles=h.view.state.statistics.map(statistic=>statistic.styleIndex);
    await h.finish();h.controller.setArea(box(10),"Next area");await h.tick();
    assert.equal(h.view.state.showingPrevious,true);
    assert.ok(h.view.state.statistics.every(statistic=>statistic.previousRows.every(row=>row.state==="value")));
    await h.finish("ready",false,"2");
    assert.equal(h.view.state.showingPrevious,false);
    assert.ok(h.view.state.statistics.every(statistic=>statistic.previousRows===null && statistic.rows[0].state==="waiting"));
    h.view.actions.onOrder("name","reverse");
    assert.deepEqual(h.view.state.statistics.map(statistic=>statistic.styleIndex),styles);
    assert.ok(h.view.state.statistics.every(statistic=>statistic.rows[0].key==="2"));
    h.controller.removeFormula(2);h.controller.addFormula("sum");
    assert.equal(h.view.state.statistics.find(statistic=>statistic.id===3).styleIndex,2);
    assert.equal(new Set(h.view.state.statistics.map(statistic=>statistic.styleIndex)).size,3);
    h.close();
});

test("later raster can finish while the first raster's submission response is still in flight",async()=>{
    const h=fixture(), gate=Promise.withResolvers(), submit=h.api.submitCalculation;
    h.api.submitCalculation=async intent=>{
        const result=await submit(intent);
        if(intent.source.itemId==="1")await gate.promise;
        return result;
    };
    await h.open();
    assert.equal(h.requests.filter(([kind])=>kind==="submit").length,2);
    await h.finish("ready",false,"2");
    assert.deepEqual(h.view.state.rows.map(row=>row.state),["waiting","value"]);
    assert.equal(h.area.busy,true);
    gate.resolve();await flush();await h.finish("ready",false,"1");
    assert.equal(h.area.complete,true);h.close();
});

test("unclassified submission rejection leaves an actionable gap and retries only failed rows",async()=>{
    const h=fixture(), submit=h.api.submitCalculation;let full=true;
    h.api.submitCalculation=async intent=>{
        if(full&&intent.source.itemId==="1")throw new ProcessingRequestError("Submission rejected. Try again.",429);
        return submit(intent);
    };
    await h.open();await h.finish("ready",false,"2");
    assert.match(h.view.state.rows[0].errorMessage,/Submission rejected/);
    assert.equal(h.area.hasErrors,true);assert.equal(h.area.busy,false);
    full=false;await h.area.calculateRemainingRasters();await flush();await h.finish("ready",false,"1");
    assert.equal(h.area.hasErrors,false);
    assert.equal(h.requests.filter(([kind])=>kind==="submit").length,2);h.close();
});

test("51 rasters dispatch without a browser worker limit and one cancel stops all",async()=>{
    const h=fixture();
    h.controller.updateAvailableRasters(Array.from({length:51},(_,i)=>source(String(i+1))));
    h.area.updateCalculationInputs(Array.from({length:51},(_,i)=>source(String(i+1))),box(0),"Box",[{id:1,label:"Mean",expression:"mean(a)"}]);
    h.area.updateCalculationForPanelVisibility(true);await h.tick();
    assert.equal(h.server.size,51);assert.equal(h.storage.savedClientNames().length,51);
    assert.equal(h.jobs.listeners.size,51,"all executors share the same observer");
    h.area.cancelRemainingRasters();await flush();
    assert.equal(h.requests.filter(([kind])=>kind==="cancel").length,51);
    h.close();
});

test("all 51 rasters finish automatically through a three-slot job queue",async context=>{
    context.mock.timers.enable({apis:["setTimeout"]});
    const h=fixture(), submit=h.api.submitCalculation;
    const attempts=new Map();let jobRejections=0;
    h.api.submitCalculation=async request=>{
        const prior=attempts.get(request.source.itemId);
        if(prior) assert.equal(request.requestId,prior,"capacity retries keep the same request key");
        attempts.set(request.source.itemId,request.requestId);
        if([...h.server.values()].filter(job=>job.status==="running").length>=3) {
            jobRejections++;throw new ProcessingRequestError("Queue full",429,"owner_queue_full",5);
        }
        return submit(request);
    };
    h.controller.updateAvailableRasters(Array.from({length:51},(_,i)=>source(String(i))));
    await h.open();
    assert.equal(h.area.hasErrors,false);
    assert.equal(h.server.size,3);
    assert.ok([...h.area.progress.values()].some(value=>/retrying automatically/.test(value.message)));
    for(let round=0;round<20 && !h.area.complete;round++) {
        for (const job of h.server.values()) {
            if (job.status === "running") h.setJobStatus(job);
        }
        await h.jobs.refresh();await flush();
        context.mock.timers.tick(31000);await flush();
    }
    assert.ok(jobRejections>0);
    assert.equal(attempts.size,51);
    assert.equal(h.area.complete,true);
    assert.equal(h.area.hasErrors,false);
    assert.equal(h.area.results.size,51);
    assert.equal(h.view.state.rows.length,51);
    assert.ok(h.view.state.rows.every(row => row.state === "value"));
    assert.equal(h.server.size,51,"each raster was accepted exactly once");
    assert.equal(h.requests.filter(([kind])=>kind==="plan").length,0);
    assert.equal(h.storage.savedClientNames().length,51,"completed results remain recoverable");
    h.close();
});

test("reload recovers all 51 independent submissions without cancelling them",async()=>{
    const h=fixture();
    h.controller.updateAvailableRasters(Array.from({length:51},(_,i)=>source(String(i))));
    await h.open();h.close();
    const recovered=fixture(h.api,h.data);
    await recovered.area.start();await flush();
    assert.equal(h.requests.filter(([kind])=>kind==="cancel").length,0);
    assert.equal(h.requests.filter(([kind])=>kind==="submit").length,51,"reload does not resubmit");
    assert.equal(recovered.area.pending.size,51);
    assert.ok([...h.server.values()].every(job=>job.status==="running"));
    recovered.close();
});





test("cancelling a series leaves concurrent clip jobs running",async()=>{
    const h=fixture();
    const clip={jobId:"c".repeat(32),operation:"raster.clip.v1",status:"running",sources:{a:{itemId:"clip"}}};
    h.server.set(clip.jobId,clip);h.jobs.accept(clip);
    await h.open();h.area.cancelRemainingRasters();await flush();
    const cancelled=h.requests.filter(([kind])=>kind==="cancel").map(([,id])=>h.server.get(id).sources.a.itemId);
    assert.deepEqual(cancelled.sort(),["1","2"]);
    assert.equal(h.server.get(clip.jobId).status,"running");h.close();
});

test("cancellation during uncertain concurrent submissions recovers all original keys",async()=>{
    const h=fixture(), submit=h.api.submitCalculation;
    h.api.submitCalculation=async input=>{await submit(input);throw Error("Lost reply");};
    await h.open();assert.equal(h.area.needsRecovery,true);
    const originals=h.requests.filter(([kind])=>kind==="submit").map(([,input])=>input);
    h.area.cancelRemainingRasters();h.api.submitCalculation=submit;
    await h.area.retryInterruptedCalculations();await flush();
    for(const input of originals)assert.equal(h.requests.filter(([kind,value])=>kind==="submit"&&value.requestId===input.requestId).length,2);
    assert.equal(h.server.size,2);assert.equal(h.requests.filter(([kind])=>kind==="cancel").length,2);
    await h.finish("cancelled");await h.finish("cancelled");
    assert.equal(h.area.results.size,0);assert.deepEqual(h.storage.savedClientNames(),[]);h.close();
});



test("reload recovers multiple lost submissions with original keys before cancellation",async()=>{
    const h=fixture(), submit=h.api.submitCalculation;
    h.api.submitCalculation=async input=>{await submit(input);throw Error("Lost reply");};
    await h.open();
    const originals=h.requests.filter(([kind])=>kind==="submit").map(([,input])=>input);
    const oldJobs=[...h.server];h.close();
    const restored=fixture({},h.data);
    for(const [id,job]of oldJobs)restored.server.set(id,job);
    await restored.area.start();await flush();
    assert.deepEqual(restored.requests.filter(([kind])=>kind==="submit").map(([,input])=>input),originals);
    assert.equal(restored.server.size,2);
    restored.area.cancelRemainingRasters(); await flush();
    assert.equal(restored.requests.filter(([kind])=>kind==="cancel").length,2);
    await restored.finish("cancelled");await restored.finish("cancelled");
    assert.deepEqual(restored.storage.savedClientNames(),[]);restored.close();
});

test("a full recovery store prevents submission of that raster without losing a peer record",async()=>{
    const h=fixture(), write=h.storage.storage.setItem;
    h.storage.storage.setItem=(key,value)=>{
        if(key.endsWith("raster-series:1"))throw Error("Storage full");
        write(key,value);
    };
    await h.open();
    assert.equal(h.server.size,1);
    assert.match(h.area.results.get("2").error,/Storage full/);
    assert.deepEqual(h.storage.savedClientNames(),["raster-series:0"]);
    await h.finish();h.close();
});

test("the shared activity indicator stays active until every submitted calculation settles",async()=>{
    const h=fixture(), activity=[];
    h.calculationRequests.dependencies.onActivity=area=>activity.push(area);
    await h.open();await h.finish();
    assert.deepEqual(activity.at(-1),box(0));
    await h.finish();assert.equal(activity.at(-1),null);h.close();
});

test("a box choice publishes its intent before composition commits a rectangle", () => {
    let h;
    h = fixture({}, new Map(), choice => {
        assert.equal(h.view.state.area.areaChoice, choice);
        h.controller.setArea(box(10), "New box");
    });
    try {
        h.controller.chooseArea("selection");
        assert.deepEqual(h.view.state.area.area, box(10));
        assert.equal(h.view.state.area.areaChoice, "selection");
    } finally { h.close(); }
});


test("adding an identical completed raster statistic reuses exact values with independent display settings", async () => {
    const h = fixture();
    try {
        await h.open(); await h.finish(); await h.finish("ready", true);
        const captured = [...h.area.results.values()];
        const requestCount = h.requests.length;
        h.view.actions.onAddFormula("mean");
        assert.equal(h.view.state.busy, false);
        assert.deepEqual(h.view.state.statistics[1].rows.map(row => [row.rawValue, row.unit, row.state]),
            h.view.state.statistics[0].rows.map(row => [row.rawValue, row.unit, row.state]));
        h.view.actions.onEditFormula(2, {label: "Another mean"});
        h.view.actions.onAddPlot(); h.view.actions.onStatisticDisplay(2, {plotId: 2, color: "#ff0000"});
        h.view.actions.onStatisticDisplay(1, {visible: false});
        assert.deepEqual(h.view.state.statistics.map(statistic => [statistic.id, statistic.label, statistic.visible, statistic.plotId, statistic.styleIndex]),
            [[1, "Mean", false, 1, 0], [2, "Another mean", true, 2, 1]]);
        assert.equal(h.view.state.statistics[1].color, "#ff0000");
        const rows = csvParse(h.controller.exportCsv());
        assert.deepEqual(rows.map(row => [row.statistic, row.formula, row.value, row.cached]), [
            ["Mean", "mean(a)", "-123.4567890123456789", "false"],
            ["Another mean", "mean(a)", "-123.4567890123456789", "false"],
            ["Mean", "mean(a)", "-123.4567890123456789", "true"],
            ["Another mean", "mean(a)", "-123.4567890123456789", "true"],
        ]);
        assert.deepEqual(rows.map(row => row.job_id), captured.flatMap(result => [result.job.jobId, result.job.jobId]));
        await h.tick(700);
        assert.equal(h.requests.length, requestCount);
        assert.deepEqual([...h.area.results.values()], captured);
        assert.ok(captured.every(result => result.calculationInputs.calculations.length === 1 && result.job.result.rows.length === 1),
            "reuse does not rewrite the completed job or its captured inputs");
        h.view.actions.onRemoveFormula(1);
        assert.equal(h.view.state.statistics[0].id, 2);
        assert.equal(h.view.state.statistics[0].rows[0].rawValue, "-123.4567890123456789");
        await h.tick(700);
        assert.equal(h.requests.length, requestCount);
        h.view.actions.onAddFormula("sum"); await h.tick(700);
        assert.equal(h.requests.filter(([kind]) => kind === "submit").length, 4,
            "an uncaptured expression uses the established calculation path");
    } finally { h.close(); }
});

/** Connect the production root's two polygon workflows to real statistics and DOM adapters.
 * Source transport, retained map records, dock foreground and viewport are fakes.
 * @param {Object} h Existing real Processing/calculation fixture.
 * @param {Object[]} [drawings=[]] Committed annotation layers.
 * @return {Object} Accepted filters, both controls, filter actions, scope presentation and recorded viewport events/fits.
 */
function samplingComposition(h, drawings = []) {
    const document = new FakeRasterControlDocument();
    document.createElement("label").append(document.querySelector("#raster-series-order"));
    document.defaultView.requestAnimationFrame = () => 1;
    document.defaultView.cancelAnimationFrame = () => {};
    document.defaultView.ResizeObserver = class {observe() {} disconnect() {}};
    const oldDocument = globalThis.document; globalThis.document = document;
    const samplingControls = new RasterSamplingAreaControlsView(document);
    const presentation = new RasterSeriesView(document, {onContextChange: context => samplingControls.setAreaContext(context)});
    presentation.bind(h.view.actions);
    const originalRender = h.view.render.bind(h.view);
    h.view.render = state => { originalRender(state); presentation.render(state); };
    const fields = [{name: "iso3", type: "string"}];
    const records = ["countries", "copy"].map(key => ({entry: {key, visible: true, label: key === "copy" ? "Other countries view" : "Countries"},
        filter: structuredClone(EMPTY_VECTOR_FILTER)}));
    const reads = [], pendingFilters = [], pendingReads = [], uploaded = [], released = [], clipAreas = [], histogramAreas = [];
    let composed, delayedFilters = false, delayedReads = false, foreground = "raster-series";
    /** Refresh accepted source snapshots through the actual root's layer-change statements.
     * @return {void}
     */
    const refresh = () => composed?.summarySampling.refresh();
    const adapter = {
        describeSource: () => ({geometryKind: "polygon", selection: CATALOG_SELECTION, source: {collectionId: CATALOG_SELECTION.collectionId,
            itemId: CATALOG_SELECTION.itemId}, fields}),
        exportFilterState: record => structuredClone(record.filter),
        describeFilter: record => ({filter: structuredClone(record.filter), status: "Authoritative layer count"}),
        cancelPendingFilter: () => {},
        applyFilterState: async (record, candidate) => {
            if (delayedFilters) await new Promise((resolve, reject) => pendingFilters.push({resolve, reject}));
            record.filter = normalizeVectorFilter(candidate, fields); refresh(); return record.filter;
        },
    };
    for (const record of records) record.adapter = adapter;
    const layers = {retainedRecords: records, getRecord: key => records.find(record => record.entry.key === key) ?? drawings.find(layer => layer.key === key) ?? null};
    const inspection = {showFilter() {foreground = "filter"; h.controller.updateSamplingForPanelVisibility(false);},
        hideFilter() {foreground = "raster-series"; h.controller.updateSamplingForPanelVisibility(true);}, updateFilterName() {}};
    const viewportEvents = new Map(), fits = [];
    const viewport = {
        /** Register the composition root's map listener.
         * @param {string} event Map event name. @param {()=>void} handler Listener.
         * @return {void}
         */
        on(event, handler) {viewportEvents.set(event, handler);},
        /** Record a composed fit and emit its ordinary map-movement event.
         * @param {Object} bounds Padded geographic envelope. @param {Object} options Fit settings.
         * @return {void}
         */
        fitBounds(bounds, options) {fits.push({bounds, options}); viewportEvents.get("movestart")?.();},
    };
    const leaflet = {
        /** Retain the bounds and padding supplied by browser composition.
         * @param {number[][]} positions South/west and north/east corners.
         * @return {{pad:(padding:number)=>{positions:number[][],padding:number}}} Inspectable bounds adapter.
         */
        latLngBounds(positions) {return {pad: padding => ({positions, padding})};},
    };
    const main = readFileSync(new URL("../../src/main.js", import.meta.url), "utf8");
    const polygons = main.slice(main.indexOf("    function spatialPolygonLayers("), main.indexOf("    const spatialViews ="));
    const editor = main.slice(main.indexOf("    function drawingFilterTarget("), main.indexOf("    models = new ModelsController({"));
    const workflows = main.slice(main.indexOf("    summarySampling = new VectorSamplingController({"),
        main.indexOf("    const vectorStyleControls = new VectorStyleControls();"));
    const mapHandoff = main.slice(main.indexOf("        onSamplingAreaChange: "),
        main.indexOf("        onSamplingMethodChange: ")).trim().slice(0, -1);
    assert.ok(editor.includes("const getPolygonTargets") && workflows.includes("summarySampling ="));
    const createArea = async (_source, filter, signal) => {
        reads.push({filter, signal});
        if (delayedReads) await new Promise((resolve, reject) => pendingReads.push({resolve, reject}));
        return {selection: {...CATALOG_SELECTION, filter}, matched: filter.rules.length ? 1 : 253,
            total: 253, filter, bbox: [-180, -85, 180, 85]};
    };
    const updateArea = (area, label) => h.controller.setArea(area, label);
    composed = new Function("document", "VectorFilterControls", "VectorSamplingController", "VectorSamplingView",
        "createVectorSamplingArea", "VectorSelectionOverlay", "leafletMap", "L", "mapInspection", "mapLayerController",
        "vectorMapLayerAdapter", "annotations", "processingApi", "rasterSeries", "updateRasterSeriesArea",
        "rasterVisualization", "models", "EMPTY_VECTOR_FILTER", "annotationSummaryPolygons", "polygonSamplingArea", "rasterClips", "resultLocator", "modelVectorSources", `
        let vectorFilterControls, summarySampling, modelArea, modelAreaDescription;
        let latestClipBox = null;
        ${polygons} ${editor} ${workflows}
        return {vectorFilterControls, summarySampling, ${mapHandoff}};`)(document, VectorFilterControls,
        VectorSamplingController, VectorSamplingView, createArea, class {load() {} clear() {}}, viewport, leaflet, inspection,
        layers, adapter, {filterTarget: () => null, summaryTargets: () => drawings.map(layer => annotationSummaryTarget(layer.key, layer)),
            describeVectorLayers: () => drawings.map(layer => describeDrawingVectorLayer({...layer, label: layer.name}))},
        {
            async uploadPolygonArea(polygons) {
                uploaded.push(polygons);
                if (polygons.length > 500) throw new Error("Too many polygons for an interactive area.");
                return {polygonArea: {id: String(uploaded.length).padStart(32, "0"), sha256: "a".repeat(64)}, matched: polygons.length};
            },
            async discardPolygonArea(id) { released.push(id); },
        }, h.controller, updateArea,
        {setVectorSelection: area => {
            histogramAreas.push(area);
            if (area?.selection) updateArea({kind: "catalogSelection", catalogSelection: area.selection}, area.label);
        }},
        {refreshMapArea() {}}, EMPTY_VECTOR_FILTER, annotationSummaryPolygons, polygonSamplingArea,
        {setSamplingBox: area => clipAreas.push(area)}, {setPolygon() {}}, modelVectorSources);
    h.controller.onAreaChoice = (choice, explicit) => {
        if (!explicit) return;
        if (choice === "vector") void composed.summarySampling.use();
        else composed.summarySampling.invalidate("");
    };
    h.controller.render();
    return {...composed, layers, document, samplingControls, presentation, records, reads, pendingFilters, pendingReads, viewportEvents, fits,
        uploaded, released, clipAreas, histogramAreas, refresh,
        get foreground() {return foreground;},
        delayFilters: () => {delayedFilters = true;}, delayReads: () => {delayedReads = true;},
        /** Apply a complete editor draft without waiting for its debounce timer.
         * @param {string} value Accepted country code. @return {Promise<void>} Settled composition callbacks.
         */
        async apply(value) {
            const controls = composed.vectorFilterControls;
            controls.draft = {enabled: true, match: "all", rules: [{field: "iso3", operator: "eq", value}]};
            controls.applyButton.dispatchEvent(new Event("click")); await flush();
        },
        /** Release callbacks, source reads and the fake global document. @return {void} */
        close() {
            composed.vectorFilterControls.destroy(); composed.summarySampling.destroy();
            globalThis.document = oldDocument;
        },
    };
}

test("retrieving a sampling box preserves independent polygon statistics", async () => {
    const layer = {key: "local:annotation:maui", name: "Maui drawings",
        polygons: [{name: "Maui", note: "", vertices: [[0, 0], [2, 0], [1, 2]]},
            {name: "Other", note: "", vertices: [[3, 0], [5, 0], [4, 2]]}],
        filter: {enabled: true, match: "all", rules: [{field: "name", operator: "eq", value: "Maui"}]}};
    const h = fixture(), c = samplingComposition(h, [layer]);
    try {
        assert.deepEqual(c.uploaded, [], "listing layers performs no upload");
        await c.summarySampling.choose("countries");
        const capturedArea = h.controller.getSelectedArea();
        c.onSamplingAreaChange(box(0), {waitingForPolygons: false, invalidatedArea: null});
        c.onSamplingAreaChange(null, {waitingForPolygons: true, invalidatedArea: null});
        assert.deepEqual(c.clipAreas, [box(0)], "unrelated histogram preparation preserves the clip draft");
        assert.deepEqual(h.controller.getSelectedArea(), capturedArea);
        assert.deepEqual(c.uploaded, []);
        assert.deepEqual(c.histogramAreas, []);
        assert.deepEqual(h.controller.getSelectedArea(), capturedArea);
    } finally { c.close(); h.close(); }
});

test("Vector layer follows its own map filter, including edits accepted while statistics is closed", async () => {
    const h = fixture(), c = samplingComposition(h);
    try {
        await h.open();
        h.view.actions.onArea("vector"); await flush(); await h.tick();
        assert.equal(h.view.state.area.area, null);
        assert.equal(c.reads.length, 0);
        await c.summarySampling.choose("countries"); await h.tick();
        assert.equal(h.view.state.area.area.catalogSelection.filter.rules.length, 0);
        c.vectorFilterControls.open("countries");
        await c.apply("PER");
        assert.equal(h.area.area.catalogSelection.filter.rules.length, 0, "submitted work keeps its original polygons in the background");
        c.vectorFilterControls.close(); await h.tick();
        assert.equal(h.area.area.catalogSelection.filter.rules[0].value, "PER");
        assert.equal(h.requests.filter(([kind]) => kind === "cancel").length, 2);
        c.vectorFilterControls.open("copy"); await c.apply("ECU"); c.vectorFilterControls.close(); await h.tick();
        assert.equal(h.area.area.catalogSelection.filter.rules[0].value, "PER", "another map view has its own filter");
        await c.summarySampling.choose("copy"); await h.tick();
        assert.equal(h.area.area.catalogSelection.filter.rules[0].value, "ECU");
    } finally { c.close(); h.close(); }
});

test("Intersects layer distinguishes matching names by map position and follows the same hidden copy after reorder", () => {
    const h = fixture(), c = samplingComposition(h);
    try {
        const [target, boundary] = c.records;
        boundary.entry.visible = false;
        boundary.filterViewId = "00000000-0000-4000-8000-000000000001";
        const other = {...boundary, entry: {...boundary.entry, key: "second", visible: true},
            filterViewId: "00000000-0000-4000-8000-000000000002"};
        c.records.push({entry: {key: "rain", label: "Rainfall"}}, other);
        target.filter.rules.push({operator: "intersects", layerId: boundary.filterViewId});
        const editor = c.vectorFilterControls;
        editor.open(target.entry.key);
        const picker = editor.rules.querySelector("select");
        assert.deepEqual(picker.children.slice(1, 3).map(option => option.textContent), [
            "Layer 2 · Other countries view (Authoritative layer count)",
            "Layer 4 · Other countries view (Authoritative layer count)",
        ]);
        assert.equal(editor.applied.textContent, "Applied: Intersects Layer 2 · Other countries view");
        [c.records[1], c.records[3]] = [other, boundary];
        editor.refresh();
        assert.equal(picker.value, boundary.filterViewId);
        assert.equal(editor.applied.textContent, "Applied: Intersects Layer 4 · Other countries view");
        other.entry.label = "Northern countries";
        editor.refresh();
        assert.equal(picker.value, boundary.filterViewId);
        assert.equal(editor.applied.textContent, "Applied: Intersects Other countries view");
    } finally { c.close(); h.close(); }
});

test("a superseded or failed polygon read cannot change a later point or box", async () => {
    for (const choice of ["point", "selection"]) {
        const h = fixture(), c = samplingComposition(h);
        try {
            await h.open(); c.delayReads(); h.view.actions.onArea("vector");
            void c.summarySampling.choose("countries"); await flush();
            h.view.actions.onArea(choice);
            assert.equal(c.reads.at(-1).signal.aborted, true);
            c.pendingReads.shift().reject(new Error("Obsolete polygons")); await flush(); await h.tick();
            assert.equal(h.view.state.area.areaChoice, choice);
            assert.deepEqual(h.view.state.area.area, choice === "point" ? null : box(0));
        } finally { c.close(); h.close(); }
    }
});

test("zooming to filtered features preserves statistics inputs and rejects obsolete fits", async () => {
    const h = fixture(), c = samplingComposition(h), pendingExtents = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (url, options) => {
        assert.equal(url, "/api/vector-sampling/extent");
        return new Promise(resolve => pendingExtents.push({input: JSON.parse(options.body), signal: options.signal, resolve}));
    };
    try {
        await h.open(); h.view.actions.onArea("vector"); await c.summarySampling.choose("countries"); await h.tick();
        const captured = h.view.state.area.area, initialCalls = h.requests.length;
        c.vectorFilterControls.open("countries");
        c.vectorFilterControls.zoomButton.dispatchEvent(new Event("click")); await flush();
        assert.deepEqual(pendingExtents[0].input.filter, EMPTY_VECTOR_FILTER);
        assert.deepEqual(h.view.state.area.area, captured);
        assert.equal(h.requests.length, initialCalls, "zoom does not invoke the filter opening's statistics commit callback");

        await c.apply("PER");
        assert.equal(pendingExtents[0].signal.aborted, true, "accepted filter replacement cancels its old extent");
        assert.equal(h.controller.getSelectedArea().catalogSelection.filter.rules[0].value, "PER");
        assert.deepEqual(h.area.area, captured, "the hidden calculation keeps its input during the map filter edit");
        pendingExtents[0].resolve(Response.json({matched: 253, bbox: [-180, -85, 180, 85]})); await flush();
        assert.equal(c.fits.length, 0, "obsolete pre-commit bounds cannot move the map");

        const committedCalls = h.requests.length;
        c.vectorFilterControls.zoomButton.dispatchEvent(new Event("click")); await flush();
        assert.equal(pendingExtents[1].input.filter.rules[0].value, "PER");
        pendingExtents[1].resolve(Response.json({matched: 1, bbox: [-5, -4, 3, 2]})); await flush();
        assert.deepEqual(c.fits, [{bounds: {positions: [[-4, -5], [2, 3]], padding: 0.15},
            options: {padding: [24, 24], maxZoom: 14}}]);
        assert.match(c.vectorFilterControls.zoomStatus.textContent, /Showing 1 matching feature/);
        assert.equal(h.requests.length, committedCalls, "a successful fit neither resubmits nor cancels statistics");

        c.vectorFilterControls.zoomButton.dispatchEvent(new Event("click")); await flush();
        c.viewportEvents.get("movestart")();
        assert.equal(pendingExtents[2].signal.aborted, true);
        pendingExtents[2].resolve(Response.json({matched: 1, bbox: [10, 10, 11, 11]})); await flush();
        assert.equal(c.fits.length, 1, "a user pan invalidates a pending composed fit");
        assert.equal(h.requests.length, committedCalls);

        c.vectorFilterControls.close();
        c.records[1].filter = {enabled: true, match: "all", rules: [{field: "iso3", operator: "eq", value: "ECU"}]};
        c.records[1].requestedSpatialFilter = {enabled: true, match: "all", rules: [
            {operator: "intersects", layerId: "d10e2ec6-2735-4dc7-b5ae-9c372a52fc47"}]};
        const messages = [];
        const zoom = c.layers.onZoomFiltered("copy", message => messages.push(message));
        assert.equal(pendingExtents[3].input.filter.rules[0].value, "ECU");
        pendingExtents[3].resolve(Response.json({matched: 1, bbox: [-81, -5, -75, 2]}));
        await zoom;
        assert.deepEqual(c.fits.at(-1).bounds.positions, [[-5, -81], [2, -75]]);
        assert.match(messages.at(-1), /Showing 1 matching feature/);
        assert.equal(c.foreground, "raster-series");
        assert.equal(h.controller.getSelectedArea().catalogSelection.filter.rules[0].value, "PER");

        const hiddenZoom = c.layers.onZoomFiltered("copy", message => messages.push(message));
        c.records[1].entry.visible = false;
        c.vectorFilterControls.refresh();
        assert.equal(pendingExtents[4].signal.aborted, true);
        pendingExtents[4].resolve(Response.json({matched: 1, bbox: [1, 2, 3, 4]}));
        await hiddenZoom;
        assert.equal(c.fits.length, 2);
    } finally {globalThis.fetch = originalFetch; c.close(); h.close();}
});

test("sampling-box statistics share a preview and automatically refine only estimates", async () => {
    const reads = [];
    const h = fixture({readBoxPreview(source, box, statistics, signal) {
        const reply = Promise.withResolvers();
        reads.push({source, box, statistics, signal, reply});
        return reply.promise;
    }});
    h.grid.storedUnit = "USD";
    const selection = longitude => ({kind: "samplingBox", samplingBox: {center: {longitude, latitude: 42}, sideLengthKm: 1255}});
    h.controller.addFormula("stdev");
    h.controller.addFormula("percent");
    h.controller.addFormula("percent");
    h.controller.editFormula(4, {threshold: -2.5});
    h.controller.setArea(selection(-93)); await h.open();
    assert.equal(reads.length, 2);
    assert.deepEqual(reads.map(read => read.statistics), Array(2).fill(["mean", "stdev", {percentAbove: 10}, {percentAbove: -2.5}]));
    h.controller.setArea(selection(-94)); await h.tick();
    assert.ok(reads.slice(0, 2).every(read => read.signal.aborted));
    const values = [0, 3, 12, 75].map((value, i) => ({value, unit: i < 2 ? "USD" : "%"}));
    for (const old of reads.slice(0, 2)) old.reply.resolve({method: "estimated", values: values.map(row => ({...row, value: 999}))});
    reads[2].reply.resolve({method: "estimated", values}); await flush();
    assert.equal(h.view.state.rows[0].statisticLabel, "Estimated mean");
    assert.equal(h.view.state.rows[0].value, 0);
    const assertProgress = assertRasterProgress(h);
    assertProgress(0);
    reads[3].reply.resolve({method: "exact", values: [{value: 18, unit: "USD"}, ...values.slice(1)]}); await flush();
    assertProgress(1);
    const names = ["mean", "standard deviation", "percent above 10", "percent above -2.5"];
    assert.deepEqual(h.view.state.rows.map(row => row.statisticLabel), ["Estimated", "Exact"].flatMap(method => names.map(name => method + " " + name)));
    assert.deepEqual(h.view.state.rows.slice(0, 4).map(row => [row.rawValue, row.unit]), [["0","USD"], ["3","USD"], ["12","%"], ["75","%"]]);
    assert.equal(h.view.state.canDownload, false);
    assert.equal(h.requests.filter(([kind]) => kind === "submit").length, 1);
    const jobId = await h.finish();
    assertProgress(null);
    const csv = csvParse(h.controller.exportCsv());
    assert.deepEqual(csv.filter(row => row.formula === "mean(a)").map(row => [row.statistic, row.method, row.value, row.job_id]),
        [["Exact mean", "exact", "-123.4567890123456789", jobId], ["Exact mean", "exact", "18", ""]]);
    assert.ok(h.view.state.rows.every(row => row.method === "exact"));
    assert.deepEqual(h.view.state.rows.slice(0, 4).map(row => row.unit), ["USD","USD","%","%"]);
    h.controller.setArea(selection(-95)); await h.tick();
    assert.equal(reads.length, 6);
    h.close();
});

test("exact statistics show each band unit in Values and CSV after a slow preview or retry", async () => {
    const units = new Map([["estimated", "m"], ["pending", "K"], ["failed", "mg/kg"], ["unitless", null]]);
    const pending = Promise.withResolvers();
    let failed = true;
    const unavailable = {method: "unavailable", values: Array(3).fill({value: null, unit: null})};
    const h = fixture({readBoxPreview: async source => {
        if (source.key === "failed" && failed) { failed = false; throw new Error("Source read failed"); }
        if (source.key === "pending") return pending.promise;
        if (source.key !== "estimated") return unavailable;
        return {method: "estimated", values: [{value: 1, unit: "m"}, {value: 2, unit: "m"}, {value: 30, unit: "%"}]};
    }});
    const c = samplingComposition(h);
    try {
        h.controller.updateAvailableRasters([...units.keys()].map(source));
        h.controller.addFormula("stdev");
        h.controller.addFormula("percent");
        h.controller.setArea({kind: "samplingBox", samplingBox: {center: {longitude: -93, latitude: 42}, sideLengthKm: 1255}});
        await h.open();
        pending.resolve(unavailable); await flush();
        /** @param {Object} job Pending native job for one selected raster. @return {Promise<void>} Its result is visible. */
        const finishWithBandUnit = async job => {
            job.grid = {...job.grid, storedUnit: units.get(job.sources.a.itemId)};
            await h.finish("ready", false, job.sources.a.itemId);
        };
        for (const job of h.server.values()) await finishWithBandUnit(job);
        c.presentation.draw(h.view.state);
        assert.equal(h.view.state.rows.find(row => row.key === "failed").errorMessage, "Source read failed");
        c.document.querySelector("#raster-series-retry").dispatchEvent(new Event("click")); await flush();
        await finishWithBandUnit([...h.server.values()].find(job => job.sources.a.itemId === "failed"));
        c.presentation.draw(h.view.state);
        c.presentation.valuesButton.dispatchEvent(new Event("click"));
        const comparison = c.document.querySelector("#raster-series-comparison").children[0];
        assert.deepEqual(comparison.children.slice(2).map(row => row.children.map(cell => cell.title || cell.textContent)),
            [...units].map(([id, unit]) => ["Raster " + id, "-123.4567890123456789" + (unit ? " " + unit : ""),
                "22" + (unit ? " " + unit : ""), "22 %"]));
        c.presentation.control("precision").click();
        c.presentation.download.dispatchEvent(new Event("click"));
        const expected = [...units].flatMap(([id, unit]) => [
            ["Raster " + id, "Exact mean", "-123.4567890123456789", unit ?? ""],
            ["Raster " + id, "Exact standard deviation", "22", unit ?? ""],
            ["Raster " + id, "Exact percent above 10", "22", "%"],
        ]);
        assert.deepEqual({
            table: c.presentation.table.children.map(row => row.children.slice(0, 3).map(cell => cell.textContent)),
            csv: csvParse(h.view.csv).map(row => [row.raster, row.statistic, row.value, row.unit]),
        }, {
            table: expected.map(([raster, statistic, value, unit]) => [raster, statistic, unit ? value + " " + unit : value]),
            csv: expected,
        });
    } finally { c.close(); h.close(); }
});

for (const area of [
    {kind:"samplingBox", samplingBox:{center:{longitude:2,latitude:3},sideLengthKm:12}},
    {kind:"catalogSelection", catalogSelection:CATALOG_SELECTION},
]) test(`named statistics keep native and percentage units in the plot, table and CSV for ${area.kind}`, async () => {
    const h = fixture({readBoxPreview: async () => ({method:"unavailable",
        values:Array(3).fill({value:null,unit:null})})});
    try {
        for (const preset of ["min", "max", "stdev", "percent"]) h.controller.addFormula(preset);
        h.controller.editFormula(2, {label:"Low"});
        h.controller.setArea(area, "Sample");
        await h.open();
        for (const job of h.server.values()) {
            const id = job.sources.a.itemId;
            job.grid = {...job.grid, storedUnit: id === "1" ? "mm" : "cm"};
            await h.finish("ready", false, id);
        }
        const expected = ["mm","mm","mm","mm","%","cm","cm","cm","cm","%"];
        assert.deepEqual(h.view.state.rows.map(row => row.unit), expected);
        assert.deepEqual(h.view.state.statistics[1].rows.map(row => row.unit), ["mm", "cm"]);
        assert.deepEqual(csvParse(h.controller.exportCsv()).map(row => row.unit), expected);
    } finally { h.close(); }
});

test("an unavailable box estimate starts exact statistics without another click", async () => {
    const h = fixture({readBoxPreview: async () => ({method: "unavailable", values: [{value: null, unit: null}]})});
    h.grid.storedUnit = "K";
    h.controller.updateAvailableRasters([source("human-footprint")]);
    h.controller.setArea({kind: "samplingBox", samplingBox: {center: {longitude: -93, latitude: 42}, sideLengthKm: 1255}});
    await h.open();
    assert.equal(h.view.state.busy, true, "an unavailable estimate should keep the calculation running");
    assert.equal(h.view.state.rows[0].state, "waiting");
    assert.match(h.view.state.message, /exact/i);
    assert.equal(h.server.size, 1);
    await h.finish();
    assert.deepEqual(h.view.state.rows.map(row => [row.statisticLabel, row.rawValue, row.unit]),
        [["Exact mean", "-123.4567890123456789", "K"]]);
    h.controller.addFormula("custom");
    h.controller.editFormula(2, {label: "My exact formula", expression: "mean(a)"});
    await h.tick(700);
    await h.finish();
    assert.deepEqual(h.view.state.rows.slice(0, 2).map(row => [row.state, row.method]),
        [["value", "exact"], ["value", null]]);
    assert.equal(h.view.state.rows[1].unit, "");
    h.close();
});

test("standard deviation and threshold percentage share a preview without selecting mean", async () => {
    const reads = [];
    const h = fixture({readBoxPreview: async (source, box, statistics) => {
        reads.push({source, box, statistics});
        return {method: "estimated", values: [{value: 3, unit: null}, {value: 25, unit: "%"}]};
    }});
    h.controller.addFormula("stdev");
    h.controller.addFormula("percent");
    h.controller.removeFormula(1);
    h.controller.setArea({kind: "samplingBox", samplingBox: {center: {longitude: -93, latitude: 42}, sideLengthKm: 1255}});
    await h.open();
    assert.equal(h.requests.filter(([kind]) => kind === "submit").length, 2);
    assert.deepEqual(reads.map(read => read.statistics), Array(2).fill(["stdev", {percentAbove: 10}]));
    assert.deepEqual(h.view.state.rows.slice(0, 2).map(row => [row.value, row.method]), [[3,"estimated"], [25,"estimated"]]);
    await h.finish(); await h.finish();
    assert.ok(h.view.state.rows.every(row => row.method === "exact"));
    h.close();
});

test("duplicate views share a raster preview while maximum runs exactly and retries independently", async () => {
    const reads = [];
    const h = fixture({readBoxPreview: async (source, box, statistics) => {
        reads.push(statistics);
        return {method: "estimated", values: [{value: 7, unit: "m"}]};
    }});
    const assertProgress = assertRasterProgress(h);
    h.controller.updateAvailableRasters([source("1"), {...source("1"), key: "copy", label: "Second view"}]);
    h.controller.addFormula("max");
    h.controller.setArea({kind: "samplingBox", samplingBox: {center: {longitude: -93, latitude: 42}, sideLengthKm: 1255}});
    await h.open();
    assert.deepEqual(reads, [["mean"]]);
    assertProgress(0);
    assert.deepEqual(h.view.state.rows.map(row => row.state), ["value", "waiting", "value", "waiting"]);
    for (const [, intent] of h.requests.filter(([kind]) => kind === "submit")) {
        assert.deepEqual(intent.calculations, [{label: "stat-1", expression: "mean(a)"}, {label: "stat-2", expression: "max(a)"}]);
    }
    await h.finish("failed");
    assertProgress(1);
    await h.finish();
    assertProgress(2);
    h.view.actions.onRetry(); await flush();
    assertProgress(1);
    assert.equal(reads.length, 1);
    await h.finish();
    assertProgress(null);
    assert.deepEqual(h.view.state.rows.map(row => [row.state, row.method]), [
        ["value", "exact"], ["value", null], ["value", "exact"], ["value", null],
    ]);
    h.close();
});

test("moving the box and leaving Raster statistics cancel pending reads and submitted exact jobs", async () => {
    const reads = [];
    const h = fixture({readBoxPreview(source, box, statistics, signal) {
        const reply = Promise.withResolvers(); reads.push({box, signal, reply}); return reply.promise;
    }});
    /** @param {number} longitude Placed box center in degrees. @return {Object} Sampling area for the map click. */
    const selection = longitude => ({kind: "samplingBox", samplingBox: {center: {longitude, latitude: 42}, sideLengthKm: 1000}});
    const unavailable = {method: "unavailable", values: [{value: null, unit: null}]};
    try {
        h.controller.setArea(selection(-93)); await h.open();
        reads[0].reply.resolve(unavailable); await flush();
        const first = [...h.server.keys()][0];
        h.controller.setArea(selection(-94)); await h.tick();
        assert.equal(reads[1].signal.aborted, true);
        assert.deepEqual(h.requests.filter(([kind]) => kind === "cancel"), [["cancel", first]]);
        reads[1].reply.resolve(unavailable); await flush();
        await h.finish("cancelled");
        reads[2].reply.resolve(unavailable); await flush();
        const second = [...h.server.keys()][1];
        h.controller.updateSamplingForPanelVisibility(false); await flush();
        assert.equal(reads[3].signal.aborted, true);
        assert.deepEqual(h.requests.filter(([kind]) => kind === "cancel").at(-1), ["cancel", second]);
        reads[3].reply.resolve({method: "exact", values: [{value: 999, unit: null}]});
        await h.finish("ready"); await h.tick();
        assert.equal(h.server.size, 2);
        assert.equal(h.view.state.rows.some(row => row.value === 999 || row.method === "exact"), false);
        assert.equal(h.view.state.busy, false);
        await h.open();
        await h.finish();
        reads.at(-1).reply.resolve({method: "exact", values: [{value: 0, unit: null}]}); await flush();
        assert.deepEqual(h.view.state.rows.map(row => row.rawValue), ["-123.4567890123456789", "0"]);
    } finally { h.close(); }
});

test("reload finishes cancelling a box submission whose acceptance arrived after leaving", async () => {
    const accepted = Promise.withResolvers();
    const h = fixture({readBoxPreview: async () => ({method: "estimated", values: [{value: 1, unit: "m"}, {value: 20, unit: "%"}]})});
    const submit = h.api.submitCalculation;
    h.api.submitCalculation = async request => { const job = await submit(request); await accepted.promise; return job; };
    h.controller.updateAvailableRasters([source("1")]);
    h.controller.addFormula("percent"); h.controller.editFormula(2, {threshold: 4.5});
    h.controller.setArea({kind: "samplingBox", samplingBox: {center: {longitude: -93, latitude: 42}, sideLengthKm: 1255}});
    await h.open();
    const [job] = h.server.values();
    assert.equal(job.calculations.length, 2);
    assert.match(job.calculations[1].expression, /4\.5/);
    h.controller.updateSamplingForPanelVisibility(false);
    const saved = new Map(h.data);
    h.close();
    accepted.resolve(); await flush();

    const restored = fixture({}, saved);
    try {
        restored.server.set(job.jobId, job);
        await restored.controller.start(); await flush();
        assert.deepEqual(restored.requests.filter(([kind]) => kind === "cancel"), [["cancel", job.jobId]]);
        assert.equal(restored.server.size, 1, "recovering the submission key must not create a second job");
        assert.equal(restored.area.hasCapturedInputs, false);
        await restored.finish("cancelled");
        assert.deepEqual(restored.storage.savedClientNames(), []);
    } finally { restored.close(); }
});

test("visible duplicate, empty and outside rasters keep their own results beside native jobs", async () => {
    const layers = [source("2"), source("3"), source("1"), {...source("3"), key: "copy", label: "Second view"}, source("empty"), source("outside")];
    layers.unshift({key: "saved", label: "Saved counts", source: {kind: "pinnedRaster", pinId: "d".repeat(32)},
        visible: true, valueUnit: "matches"});
    const reads = [];
    const h = fixture({readBoxPreview: async (layer, box) => {
        reads.push([layer.key, box.center.longitude]);
        if (layer.key === "saved") return {method: "exact", values: [{value: 0, unit: null}]};
        if (layer.key === "outside") throw Object.assign(new Error("Box outside raster"), {code: "sampling_box_outside_raster"});
        if (layer.key === "empty") return {method: "exact", values: [{value: null, unit: "cm"}]};
        const exact = layer.key === "3";
        return {method: exact ? "exact" : "estimated", values: [{value: exact ? 11 : 1, unit: exact ? "cm" : "m"}]};
    }});
    try {
        h.grid.storedUnit = "m";
        h.controller.updateAvailableRasters(layers);
        h.controller.setArea({kind: "samplingBox", samplingBox: {center: {longitude: -93, latitude: 42}, sideLengthKm: 1255}});
        await h.open();
        assert.equal(h.server.size, 2);
        await h.finish(); await h.finish();
        const means = csvParse(h.controller.exportCsv());
        assert.deepEqual(means.map(row => row.raster), layers.map(layer => layer.label));
        assert.deepEqual([means[0].value, means[0].unit], ["0", "matches"]);
        assert.deepEqual(means.filter(row => ["1", "2"].includes(row.item_id)).map(row => [row.value, row.unit]),
            [["-123.4567890123456789", "m"], ["-123.4567890123456789", "m"]]);
        assert.deepEqual(means.filter(row => row.item_id === "3").map(row => [row.value, row.unit, row.method, row.job_id]),
            [["11", "cm", "exact", ""], ["11", "cm", "exact", ""]]);
        assert.deepEqual(means.slice(-2).map(row => [row.status, row.value, row.error]),
            [["no_valid_data", "", ""], ["error", "", "Box outside raster"]]);
        assert.equal(means.at(-1).method, "unavailable");
        assert.deepEqual(reads, [["saved", -93], ["2", -93], ["3", -93], ["1", -93], ["empty", -93], ["outside", -93]]);
    } finally { h.close(); }
});

test("a single box shows measured reading progress and an ETA only after blocks advance", async () => {
    const preview = Promise.withResolvers();
    const h = fixture({readBoxPreview: () => preview.promise});
    const c = samplingComposition(h);
    try {
        h.controller.updateAvailableRasters([source("footprint")]);
        h.controller.setArea({kind: "samplingBox", samplingBox: {center: {longitude: 89.5, latitude: 24}, sideLengthKm: 1000}});
        await h.open();
        const view = c.presentation;
        view.draw(h.view.state);
        assert.equal(view.plotProgress.hidden, false);
        assert.match(view.plotProgressDetail.textContent, /Reading pixels/);
        assert.equal(view.plotProgressBar.getAttribute("value"), null);
        preview.resolve({method: "unavailable", values: [{value: null, unit: null}]}); await flush();
        const [job] = h.server.values();
        Object.assign(job, {status: "queued", progress: {phase: "queued"}});
        await h.jobs.refresh(); await flush(); view.draw(h.view.state);
        assert.match(view.plotProgressDetail.textContent, /Waiting for statistics/);
        assert.equal(view.plotProgressBar.getAttribute("value"), null);
        const start = Date.UTC(2026, 11, 1);
        for (const [elapsed, completed, eta] of [[0, 0, false], [1000, 1, false], [5000, 3, true], [10000, 9, false]]) {
            Object.assign(job, {status: "running", progress: {phase: "calculating", completedBlocks: completed, totalBlocks: 9},
                updatedAt: new Date(start + elapsed).toISOString()});
            await h.jobs.refresh(); await flush(); view.draw(h.view.state);
            assert.equal(view.plotProgress.hidden, false);
            assert.equal(view.plotProgressBar.getAttribute("max"), "9");
            assert.equal(view.plotProgressBar.getAttribute("value"), String(completed));
            assert.equal(view.plotProgressDetail.textContent.includes("about 10 seconds left to read"), eta);
            if (!eta) assert.doesNotMatch(view.plotProgressDetail.textContent, /left to read/);
        }
        await h.finish(); view.draw(h.view.state);
        assert.equal(view.plotProgress.hidden, true);
        assert.equal(c.document.querySelector("#raster-series-method").textContent, "Exact");
    } finally { c.close(); h.close(); }
});

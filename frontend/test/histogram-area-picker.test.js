import assert from "node:assert/strict";
import test from "node:test";
import {setImmediate as nextTurn} from "node:timers/promises";
import {HistogramAreaPicker} from "../src/histogram-area-picker.js";
import {FeatureSelectionAnalysis} from "../src/vector/selection-analysis.js";
import {resolveVisitorControls} from "../src/visitor-controls.js";
import {FakeRasterControlDocument} from "../test-support/raster/fake-controls-document.js";

test("the histogram opens on original polygons, switches areas and defaults to a box for lines or an empty selection", async t => {
    const document = new FakeRasterControlDocument();
    const get = document.getElementById = id => document.querySelector("#" + id);
    const areas = [], samples = [];
    const picker = new HistogramAreaPicker(document, {chooseArea: area => areas.push(area),
        samplePolygons: (selection, label) => samples.push({selection, label})});
    const features = new FeatureSelectionAnalysis({documentContext: document, getAvailability: resolveVisitorControls,
        selectFiltered() {}, selectPointLayer() {}, openAnalysis() {},
        onPolygonChoices: choices => picker.setChoices(choices), openPolygonHistogram: key => picker.openPolygons(key)});
    t.after(() => { features.destroy(); picker.destroy(); });
    const layers = [["Parcels", "polygon"], ["Basins", "polygon"], ["Streams", "line"]].map(([label, geometryKind]) => ({
        key: label, label, geometryKind, numericFields: [], filter: {enabled: true, match: "all", rules: []},
        selection: {collectionId: "shapes", itemId: label, assetKey: "data", layerName: label, filter: {}},
    }));
    features.setTargets(layers);
    picker.open();
    picker.setActive(true);
    assert.equal(areas.at(-1), "box");
    assert.equal(get("histogram-area-polygons").disabled, true);
    const observations = [1, 5].map(id => ({sourceId: "Parcels", layerLabel: "Parcels", featureId: String(id), properties: {}}));
    const selection = {...layers[0].selection, filter: {featureIds: ["1", "5"]}};
    features.setSample({state: "ready", method: "lasso", sourceId: "Parcels", observations, selection});
    picker.open();
    await nextTurn();
    assert.equal(areas.at(-1), "polygons");
    assert.equal(get("histogram-area-polygons").textContent, "Selected polygons (2)");
    assert.deepEqual(samples.at(-1), {selection, label: "Parcels · 2 polygons combined"});
    get("histogram-area-box").dispatchEvent(new Event("click"));
    assert.equal(get("histogram-area-box").getAttribute("aria-pressed"), "true");
    get("histogram-area-polygons").dispatchEvent(new Event("click"));
    await nextTurn();
    assert.deepEqual(samples.at(-1).selection, selection);
    features.setSample({state: "ready", method: "lasso", sourceId: "Streams", selection: layers[2].selection,
        observations: [{sourceId: "Streams", layerLabel: "Streams", featureId: "1", properties: {}}]});
    assert.equal(areas.at(-1), "box");
    const reads = [];
    t.mock.method(globalThis, "fetch", async (_url, options) => {
        const request = JSON.parse(options.body); reads.push(request);
        return Response.json({features: [{id: "9007199254740993"}]});
    });
    features.setSample({state: "ready", method: "click", observations: [
        ...observations, {sourceId: "Basins", layerLabel: "Basins", featureId: "basins.9", properties: {}},
        {sourceId: "Streams", layerLabel: "Streams", featureId: "8", properties: {}},
    ]});
    picker.open();
    assert.equal(areas.at(-1), "polygons");
    assert.equal(get("histogram-polygon-layer-choice").hidden, false);
    assert.equal(reads.length, 0, "a mixed point pick first asks which polygon layer to use");
    assert.equal(get("histogram-area-polygons").textContent, "Selected polygons (3 across 2 layers)");
    get("histogram-polygon-layer").value = "Basins";
    get("histogram-polygon-layer").dispatchEvent(new Event("change"));
    await nextTurn();
    assert.deepEqual(reads[0].featureIds, ["9"]);
    assert.deepEqual(samples.at(-1), {selection: {...layers[1].selection, filter: {featureIds: ["9007199254740993"]}}, label: "Basins · 1 polygon"});
    features.setSample({state: "empty", method: "click", observations: []});
    picker.open();
    assert.equal(areas.at(-1), "box");
    assert.equal(get("histogram-area-polygons").disabled, true);
});

test("committed drawing polygons can be sampled before a pick and a lasso uses only the chosen feature", async t => {
    const document = new FakeRasterControlDocument();
    document.getElementById = id => document.querySelector("#" + id);
    const samples = [];
    const picker = new HistogramAreaPicker(document, {chooseArea() {}, samplePolygons: area => samples.push(area)});
    const features = new FeatureSelectionAnalysis({documentContext: document, getAvailability: resolveVisitorControls,
        selectFiltered() {}, selectPointLayer() {}, openAnalysis() {}, onPolygonChoices: choices => picker.setChoices(choices),
        openPolygonHistogram: key => picker.openPolygons(key)});
    t.after(() => { features.destroy(); picker.destroy(); });
    const filter = {enabled: true, match: "all", rules: []};
    const selection = {kind: "localVector", key: "survey", filter};
    features.setTargets([{key: "survey", label: "Survey", geometryKind: "polygon", numericFields: [], filter,
        selection: {...selection, featureIds: ["west", "east"]}, featureCounts: {total: 3, matched: 2}}]);
    features.setSample({method: "click", state: "empty", observations: []});
    const polygons = document.getElementById("histogram-area-polygons");
    assert.equal(polygons.disabled, false, "committing a nonempty drawing makes it available");
    assert.equal(polygons.textContent, "Matching polygons (2)");
    polygons.dispatchEvent(new Event("click"));
    await nextTurn();
    assert.deepEqual(samples.at(-1).featureIds, ["west", "east"]);
    assert.equal(document.getElementById("histogram-area-scope").textContent, "Survey · 2 matching polygons combined");
    features.setSample({method: "lasso", state: "ready", sourceId: "survey", selection: {...selection, featureIds: ["east"]},
        observations: [{sourceId: "survey", layerLabel: "Survey", featureId: "east", properties: {}}]});
    await picker.openPolygons("survey");
    assert.deepEqual(samples.at(-1).featureIds, ["east"]);
    assert.equal(polygons.textContent, "Selected polygons (1)");
    picker.setActive(true);
    features.setSample({method: "click", state: "empty", observations: []});
    assert.equal(picker.usesPolygons, false, "an empty pick leaves committed drawings available for an explicit choice");
    features.setSample({method: "lasso", state: "empty", observations: []});
    assert.equal(polygons.disabled, true, "an empty lasso cannot silently expand to the whole drawing");
});

test("a late or failed picked-feature lookup cannot replace another area or reopen a departed task", async t => {
    const document = new FakeRasterControlDocument();
    const pending = [], samples = [];
    const picker = new HistogramAreaPicker(document, {chooseArea() {}, samplePolygons: selection => samples.push(selection)});
    t.after(() => picker.destroy());
    picker.setChoices([{key: "p", label: "Parcels", count: 1,
        read: signal => new Promise((resolve, reject) => pending.push({signal, resolve, reject}))}]);
    picker.setActive(true);
    picker.open();
    picker.openBox();
    assert.equal(pending[0].signal.aborted, true);
    pending[0].resolve("obsolete box replacement");
    await nextTurn();
    assert.deepEqual(samples, []);
    picker.open();
    picker.setActive(false);
    assert.equal(pending[1].signal.aborted, true);
    pending[1].resolve("departed task");
    await nextTurn();
    assert.deepEqual(samples, []);
    picker.setActive(true);
    await nextTurn();
    pending[2].reject(new Error("Original feature lookup failed."));
    await nextTurn();
    assert.match(document.querySelector("#histogram-area-scope").textContent, /Original feature lookup failed/);
    picker.open();
    pending[3].resolve("current membership");
    await nextTurn();
    assert.deepEqual(samples, ["current membership"]);
});

import assert from "node:assert/strict";
import test from "node:test";
import {setImmediate as nextTurn} from "node:timers/promises";
import {HistogramAreaPicker} from "../src/histogram-area-picker.js";
import {FeatureSelectionAnalysis} from "../src/vector/selection-analysis.js";
import {resolveVisitorControls} from "../src/visitor-controls.js";
import {FakeRasterControlDocument} from "../test-support/raster/fake-controls-document.js";

/** Commit a choice in the polygon source dropdown.
 * @param {EventTarget & {value:string}} select Polygon layer field.
 * @param {string} value Option to choose.
 * @return {void}
 */
function chooseOption(select, value) {
    select.value = value;
    select.dispatchEvent(new Event("change"));
}

test("the histogram opens on original polygons, switches areas and defaults to a box for lines or an empty selection", async t => {
    const document = new FakeRasterControlDocument();
    const get = document.getElementById = id => document.querySelector("#" + id);
    const areas = [], samples = [];
    const picker = new HistogramAreaPicker(document, {chooseArea: area => areas.push(area),
        samplePolygons: (selection, label) => samples.push({selection, label})});
    const features = new FeatureSelectionAnalysis({documentContext: document, getAvailability: resolveVisitorControls,
        selectFiltered() {}, selectPointLayer() {}, openAnalysis() {},
        onPolygonChoices: (choices, layers) => picker.setChoices(choices, layers), openPolygonHistogram: key => picker.openPolygons(key)});
    t.after(() => { features.destroy(); picker.destroy(); });
    const layers = [["Parcels", "polygon"], ["Basins", "polygon"], ["Streams", "line"]].map(([label, geometryKind]) => ({
        key: label, label, geometryKind, numericFields: [], filter: {enabled: true, match: "all", rules: []},
        selection: {collectionId: "shapes", itemId: label, assetKey: "data", layerName: label, filter: {}},
    }));
    const filter = {enabled: true, match: "all", rules: [{field: "region", operator: "eq", value: "Andes"}]};
    layers[0].selection.filter = layers[0].filter = filter;
    layers[0].layerCounts = {matched: 8, total: 42};
    layers[1].layerCounts = {matched: 36, total: 36};
    features.setTargets(layers);
    picker.open();
    picker.setActive(true);
    assert.equal(areas.at(-1), "box");
    assert.equal(get("histogram-area-polygons").disabled, true);
    assert.equal(get("histogram-area-layer").disabled, false);
    const box = get("histogram-area-box"), polygons = get("histogram-area-polygons");
    const layerOption = get("histogram-area-layer"), list = get("histogram-polygon-layer");
    assert.equal(box.checked, true);
    get("raster-sample-window-number").value = "68";
    layerOption.dispatchEvent(new Event("change"));
    assert.equal(get("histogram-polygon-layer-choice").hidden, false);
    assert.equal(list.value, "", "the current sample does not imply a layer choice");
    assert.deepEqual(list.children.map(option => option.value), ["", "Parcels", "Basins"], "only polygon layers appear");
    assert.match(list.children[1].textContent, /8 of 42 polygons match · region equals "Andes"/);
    assert.match(list.children[2].textContent, /Whole layer · 36 polygons/);
    assert.equal(get("histogram-current-sample").textContent, "Using the 68 km sampling box");
    assert.equal(samples.length, 0, "browsing layers keeps the sampling box");
    assert.deepEqual(areas, ["box"]);
    assert.equal(layerOption.checked, true);
    assert.equal(box.checked, false);
    get("histogram-area-picker").dispatchEvent(Object.assign(new Event("keydown"), {key: "Escape"}));
    assert.equal(document.activeElement, box);
    assert.equal(box.checked, true);
    assert.equal(layerOption.checked, false);
    assert.deepEqual(areas, ["box"], "cancelling a pending choice retains the sample");
    layerOption.dispatchEvent(new Event("change"));
    box.dispatchEvent(new Event("change"));
    assert.equal(get("histogram-polygon-layer-choice").hidden, true);
    const observations = [1, 5].map(id => ({sourceId: "Parcels", layerLabel: "Parcels", featureId: String(id), properties: {}}));
    const selection = {...layers[0].selection, filter: {featureIds: ["1", "5"]}};
    features.setSample({state: "ready", method: "lasso", sourceId: "Parcels", observations, selection});
    picker.open();
    await nextTurn();
    assert.equal(areas.at(-1), "polygons");
    assert.equal(polygons.getAttribute("aria-label"), "Selected polygons (2)");
    assert.deepEqual(samples.at(-1), {selection, label: "Parcels · 2 polygons combined"});
    assert.equal(get("histogram-layer-summary").textContent, "2 of 8 matching polygons selected");
    assert.equal(polygons.checked, true);
    assert.equal(list.value, "Parcels");
    layerOption.dispatchEvent(new Event("change"));
    assert.equal(samples.length, 1);
    assert.equal(list.value, "", "a selection is distinct from the entire layer");
    chooseOption(list, "Parcels");
    await nextTurn();
    assert.equal(get("histogram-current-sample").hidden, true);
    assert.equal(layerOption.checked, true);
    assert.equal(get("histogram-layer-summary").textContent, 'Filtered · 8 of 42 polygons match · region equals "Andes"');
    assert.equal(polygons.getAttribute("aria-label"), "Selected polygons (2)");
    assert.deepEqual(samples.at(-1), {selection: layers[0].selection, label: "Parcels · 8 matching polygons combined"});
    features.setSample({state: "empty", method: "lasso", observations: []});
    assert.equal(get("histogram-area-polygons").disabled, true);
    assert.equal(layerOption.checked, true, "clearing a lasso retains an explicit layer");
    features.setSample({state: "ready", method: "lasso", sourceId: "Parcels", observations, selection});
    assert.equal(samples.length, 2, "changing selected features does not reload the layer histogram");
    assert.equal(list.value, "Parcels");
    chooseOption(list, "Basins");
    await nextTurn();
    assert.deepEqual(samples.at(-1), {selection: layers[1].selection, label: "Basins · Whole layer · 36 polygons combined"});
    box.dispatchEvent(new Event("change"));
    assert.equal(box.checked, true);
    polygons.dispatchEvent(new Event("change"));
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
    assert.equal(polygons.getAttribute("aria-label"), "Selected polygons (3 across 2 layers)");
    get("histogram-polygon-layer").value = "Basins";
    get("histogram-polygon-layer").dispatchEvent(new Event("change"));
    await nextTurn();
    assert.deepEqual(reads[0].featureIds, ["9"]);
    assert.deepEqual(samples.at(-1), {selection: {...layers[1].selection, filter: {featureIds: ["9007199254740993"]}}, label: "Basins · 1 polygon"});
    features.setTargets([{...layers[0], label: "Layer 1 · Parcels"}, {...layers[1], label: "Layer 2 · Parcels"}, layers[2]]);
    assert.deepEqual(get("feature-analysis-layer").children.map(option => [option.value, option.textContent]), [
        ["", "All selected layers"], ["Parcels", "Layer 1 · Parcels"], ["Basins", "Layer 2 · Parcels"], ["Streams", "Streams"],
    ]);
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
        selectFiltered() {}, selectPointLayer() {}, openAnalysis() {}, onPolygonChoices: (choices, layers) => picker.setChoices(choices, layers),
        openPolygonHistogram: key => picker.openPolygons(key)});
    t.after(() => { features.destroy(); picker.destroy(); });
    const filter = {enabled: true, match: "all", rules: [{field: "name", operator: "contains", value: "Site"}]};
    const selection = {kind: "localVector", key: "survey", filter};
    features.setTargets([{key: "survey", label: "Survey", geometryKind: "polygon", numericFields: [], filter,
        selection: {...selection, featureIds: ["west", "east"]}, featureCounts: {total: 3, matched: 2}}]);
    features.setSample({method: "click", state: "empty", observations: []});
    const polygons = document.getElementById("histogram-area-polygons");
    const layerOption = document.getElementById("histogram-area-layer");
    assert.equal(polygons.disabled, true, "committing a drawing does not select features");
    assert.equal(layerOption.disabled, false, "committing a nonempty drawing makes it available");
    layerOption.dispatchEvent(new Event("change"));
    assert.equal(samples.length, 0, "even one drawing requires a choice");
    const source = document.getElementById("histogram-polygon-layer");
    assert.equal(source.value, "");
    chooseOption(source, "survey");
    await nextTurn();
    assert.deepEqual(samples.at(-1).featureIds, ["west", "east"]);
    assert.equal(document.getElementById("histogram-area-scope").textContent, "Survey · 2 matching polygons combined");
    features.setSample({method: "lasso", state: "ready", sourceId: "survey", selection: {...selection, featureIds: ["east"]},
        observations: [{sourceId: "survey", layerLabel: "Survey", featureId: "east", properties: {}}]});
    await picker.openPolygons("survey");
    assert.deepEqual(samples.at(-1).featureIds, ["east"]);
    assert.equal(polygons.getAttribute("aria-label"), "Selected polygons (1)");
    picker.setActive(true);
    features.setSample({method: "click", state: "empty", observations: []});
    assert.equal(picker.usesPolygons, false, "an empty pick leaves committed drawings available for an explicit choice");
    features.setSample({method: "lasso", state: "empty", observations: []});
    assert.equal(polygons.disabled, true, "an empty lasso cannot silently expand to the whole drawing");
    assert.equal(layerOption.disabled, false, "the drawing still allows an explicit layer choice");
});

test("zero matches, changed predicates and late layer reads cannot sample the whole layer", async t => {
    const document = new FakeRasterControlDocument();
    const reads = [], samples = [], releases = [], areas = [];
    const picker = new HistogramAreaPicker(document, {
        chooseArea: area => areas.push(area), samplePolygons: area => samples.push(area), releaseArea: area => releases.push(area),
        readLayer: (selection, signal) => new Promise(resolve => reads.push({selection, signal, resolve})),
    });
    t.after(() => picker.destroy());
    const selection = {itemId: "countries", filter: {rules: [{field: "iso3", operator: "eq", value: "PER"}]}};
    const layer = {key: "countries", label: "Countries", filterSummary: 'iso3 equals "PER"', selection,
        identity: JSON.stringify(selection), counts: null};
    const empty = {...layer, identity: "empty", counts: {matched: 0, total: 253}};
    const layerOption = document.querySelector("#histogram-area-layer");
    const list = document.querySelector("#histogram-polygon-layer");
    picker.setActive(true);
    picker.setChoices([], [empty]);
    picker.open();
    layerOption.dispatchEvent(new Event("change"));
    assert.equal(list.children[1].disabled, true);
    assert.match(list.children[1].textContent, /0 of 253 polygons match/);
    picker.setChoices([], [layer]);
    assert.equal(reads.length, 0);
    chooseOption(list, "countries");
    assert.equal(reads[0].selection, selection);
    picker.setChoices([], [empty]);
    assert.equal(reads[0].signal.aborted, true);
    reads[0].resolve({selection, matched: 1, total: 253});
    await nextTurn();
    assert.deepEqual(samples, []);
    assert.equal(picker.usesPolygons, false);
    picker.setChoices([], [layer]);
    layerOption.dispatchEvent(new Event("change"));
    chooseOption(list, "countries");
    reads[1].resolve({selection, matched: 1, total: 253});
    await nextTurn();
    assert.deepEqual(samples, [selection]);
    assert.match(document.querySelector("#histogram-layer-summary").textContent, /1 of 253 polygons match/);
    picker.setActive(false);
    picker.setChoices([], [{...layer, identity: "all", filterSummary: "", counts: {matched: 253, total: 253}}]);
    assert.equal(areas.at(-1), "polygons", "editing the filter stays in the filter editor");
    picker.setActive(true);
    await nextTurn();
    assert.equal(areas.at(-1), "box", "Back restores the box workflow before displaying any sample");
    assert.match(document.querySelector("#histogram-area-scope").textContent, /polygon layer changed/);
    assert.deepEqual(samples, [selection], "returning cannot automatically sample all countries");
    picker.setChoices([], []);
    assert.deepEqual(releases, [selection]);
    assert.equal(layerOption.disabled, true);
    assert.equal(picker.usesPolygons, false);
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
    const retry = document.querySelector("#histogram-area-retry");
    assert.equal(retry.hidden, false);
    retry.dispatchEvent(new Event("click"));
    assert.equal(retry.hidden, true);
    pending[3].resolve("current membership");
    await nextTurn();
    assert.deepEqual(samples, ["current membership"]);
});

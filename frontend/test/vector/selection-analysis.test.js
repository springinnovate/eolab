import assert from "node:assert/strict";
import test from "node:test";
import {setImmediate as nextTurn} from "node:timers/promises";
import {FakeRasterControlDocument} from "../../test-support/raster/fake-controls-document.js";
import {resolveVisitorControls} from "../../src/visitor-controls.js";
import {FeatureSelectionAnalysis} from "../../src/vector/selection-analysis.js";

test("whole-layer statistics keep their layer and field when another selection arrives", async t => {
    const document = new FakeRasterControlDocument();
    const get = document.getElementById = id => document.querySelector("#" + id);
    const filter = {enabled: true, match: "all", rules: [{field: "kind", operator: "eq", value: "forest"}]};
    const layers = ["Parcels", "Streams"].map((label, i) => ({
        key: label, label, geometryKind: i ? "line" : "polygon", numericFields: [{name: "area"}], filter,
        selection: {collectionId: "vectors", itemId: label, assetKey: "data", layerName: label, filter},
    }));
    const requests = [], filtered = [], analyses = [], polygonChoices = [], layerChoices = [];
    t.mock.method(globalThis, "fetch", async (_url, options) => {
        requests.push(JSON.parse(options.body));
        return Response.json([{field: "area", count: 11, mean: 10, minimum: 0, maximum: 100}]);
    });
    let access = resolveVisitorControls();
    const analysis = new FeatureSelectionAnalysis({documentContext: document, getAvailability: () => access,
        selectFiltered: source => filtered.push(source), selectPointLayer: () => {},
        onPolygonChoices: (choices, views) => { polygonChoices.push(choices); layerChoices.push(views); }, openPolygonHistogram: () => {},
        openAnalysis: (source, action) => analyses.push({source, action})});
    t.after(() => analysis.destroy());
    analysis.setTargets(layers);
    assert.deepEqual(layerChoices.at(-1).map(view => view.selection), [layers[0].selection]);
    assert.equal(requests.length, 0);
    analysis.setActivePage("vector-statistics");
    await nextTurn();
    assert.deepEqual(requests, [{source: {...layers[0].selection, filter: {}}, fields: ["area"]}]);
    const values = id => get(id).children.map(child =>
        child.children.length ? child.children.map(node => node.textContent) : child.textContent);
    assert.deepEqual(values("vector-statistics-result"), ["11 numeric values", ["Mean", "10", "Minimum", "0", "Maximum", "100"]]);
    const observations = [1, 3, null].map((value, i) => ({
        sourceId: "Streams", layerLabel: "Streams", featureId: String(i + 1), properties: {area: value},
    }));
    const selection = {...layers[1].selection, filter: {...filter, featureIds: ["1", "2", "3"]}};
    analysis.setSample({state: "ready", method: "lasso", sourceId: "Streams", selection, observations});
    assert.equal(get("vector-statistics-layer").value, "Parcels");
    assert.equal(requests.length, 1);
    assert.equal(get("selected-feature-context").textContent, "Streams · Lasso · 3 features");
    assert.deepEqual(values("feature-selection-source"), ["3 lines selected", "Streams"]);
    assert.deepEqual(values("inspected-selection-source"), values("feature-selection-source"));
    assert.equal(get("open-features").hidden, false);
    assert.equal(get("feature-area-title").textContent, "Use these features");
    assert.equal(get("feature-selection-histogram").hidden, true);
    assert.deepEqual(polygonChoices.at(-1), []);
    analysis.setActivePage("feature-summary");
    assert.deepEqual(values("feature-statistic-result"), ["2 numeric values", ["Mean", "2", "Minimum", "1", "Maximum", "3"]]);
    await analysis.open("tools");
    assert.deepEqual(analyses[0].source.selection, selection);
    assert.equal(analyses[0].source.label, "Streams · Lasso · 3 features");
    await analysis.inspectFilter();
    assert.deepEqual(filtered, [layers[0]]);
    const parcels = observations.map(row => ({...row, sourceId: "Parcels", layerLabel: "Parcels"}));
    const parcelSelection = {...layers[0].selection, filter: {...filter, featureIds: ["1", "2", "3"]}};
    analysis.setSample({state: "ready", method: "lasso", sourceId: "Parcels", selection: parcelSelection, observations: parcels});
    const [choice] = polygonChoices.at(-1);
    assert.equal(choice.label, "Parcels");
    assert.equal(choice.count, 3);
    assert.deepEqual(await choice.read(new AbortController().signal), parcelSelection);
    access = resolveVisitorControls({version: 1, choices: {inspectAndSelect: true, featurePicking: true}});
    analysis.refresh();
    await analysis.inspectFilter();
    assert.deepEqual(filtered, [layers[0]]);
    assert.equal(get("open-features").hidden, true);
    assert.equal(get("vector-filter-analysis").hidden, true);
    assert.deepEqual(polygonChoices.at(-1), []);
    assert.deepEqual(layerChoices.at(-1), [], "a published map can withhold histogram access");
});

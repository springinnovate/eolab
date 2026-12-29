import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {chooseComparisonField, compareCard, compareChart, compareControl, displayedText, setComparisonY} from "../../test-support/comparison-controls.js";
import { setImmediate as nextTurn } from "node:timers/promises";

import { FakeRasterControlDocument } from "../../test-support/raster/fake-controls-document.js";
import { numericInspectorFields } from "../../src/feature-field-formats.js";
import { EMPTY_VECTOR_FILTER, vectorFilterSummary } from "../../src/vector/filter.js";
import { vectorInspectionObservation, VectorFeatureInspectorController } from "../../src/vector/feature-inspector.js";
import { VectorFeatureProfileController } from "../../src/vector/feature-profile.js";
import { VectorTimeSeriesController } from "../../src/vector/time-series.js";

/**
 * Execute the production vector composition with real chart consumers.
 * The inspector boundary exposes its callbacks so tests can deliver its immutable
 * results without starting map/network work. Like browser-startup.test.js, this
 * evaluates existing initialization code rather than copying the callbacks.
 * @param {typeof fetch|null} [fetchImplementation=null] Use the real selection owner when supplied.
 * @return {{inspector:Object,profile:VectorFeatureProfileController,
 * series:VectorTimeSeriesController,documentContext:FakeRasterControlDocument,
 * records:Array<{entry:{label:string}}>,status:Object,mapActions:({highlight:number}|{zoom:import("../../src/vector/inspection-observation.js").VectorInspectionObservation["focus"]})[],
 * selectionDirections:("previous"|"next")[]}}
 * Composed consumers and their presentation outputs.
 */
function composition(fetchImplementation = null) {
  const source = readFileSync(new URL("../../src/main.js", import.meta.url), "utf8");
  const start = source.search(/const\s+vectorTimeSeries\s*=\s*new\s+VectorTimeSeriesController\s*\(/);
  const end = source.indexOf("featureAnalysis = new FeatureSelectionAnalysis", start);
  const documentContext = new FakeRasterControlDocument();
  const events = new EventTarget();
  documentContext.addEventListener = events.addEventListener.bind(events);
  documentContext.removeEventListener = events.removeEventListener.bind(events);
  const status = {};
  const mapActions = [];
  const selectionDirections = [];
  const comparison = documentContext.querySelector("#vector-time-series");
  comparison.hidden = true;
  const vectorMapLayerAdapter = {
    exportFilterState: () => EMPTY_VECTOR_FILTER,
    describeSource: record => ({
      selection: {
        collectionId: "eolab-mounted-vectors", itemId: record.itemId, assetKey: "data", layerName: record.itemId,
      },
      fields: ["name", "x", "y", "R1999", "R2000"].map(name => ({name})),
      numericFields: ["x", "y", "R1999", "R2000"].map(name => ({name})),
    }),
  };
  const records = ["habitat", "watersheds"].map(itemId => ({
    itemId, entry: { key: "catalog|" + itemId, label: itemId, visible: false }, adapter: vectorMapLayerAdapter,
  }));
  const dependencies = {
    openLayerFilter: () => assert.fail("Inspecting a chart must not open the layer filter"),
    numericInspectorFields, vectorFilterSummary, status,
    vectorTargets: new Map(records.map(record => [record.entry.key, {...record.entry, filter: EMPTY_VECTOR_FILTER,
      selection: {...vectorMapLayerAdapter.describeSource(record).selection, filter: EMPTY_VECTOR_FILTER}}])),
    pointInspection: {
      setFeatureSample(sample) { status.pointSample = sample; },
      /** Record which map copy the point view is asked to refresh.
       * @param {string} sourceId Key of the formatted map layer.
       * @return {void}
       */
      refreshFieldDisplay(sourceId) { status.updatedPointLayer = sourceId; },
    },
    savedMapViewController: {scheduleRemember() {status.remembered = true;}},
    vectorMapLayerAdapter,
    mapLayerController: {
      retainedRecords: records, getRecord: key => records.find(record => record.entry.key === key),
      /** Record the view chosen by the inspector.
       * @param {string} key Retained layer identity.
       * @return {boolean} Whether the fake map handled the request.
       */
      zoomToLayer(key) { status.zoomedLayer = key; return true; },
    },
    mapInteractionTools: {setSelectionDisplay: display => {status.display = display;},
      setLassoNavigation: navigation => {status.lassoNavigation = navigation;}},
    VectorTimeSeriesController: function (options) {
      return new VectorTimeSeriesController({...options, documentContext});
    },
    VectorFeatureProfileController: function (options) {
      return new VectorFeatureProfileController({...options, documentContext});
    },
    VectorFeatureInspectorController: function (options) {
      if (fetchImplementation) return new VectorFeatureInspectorController({...options, documentContext, fetchImplementation});
      return {
        ...options,
        showResult: index => mapActions.push({highlight: index}),
        navigateSelection: direction => selectionDirections.push(direction),
      };
    },
    mapInspection: {
      subscribeActiveTool(listener) { status.showTool = listener; listener(null); },
      showFeatureInspector() { documentContext.querySelector("#vector-feature-inspector").hidden = false; },
      hideFeatureInspector() { documentContext.querySelector("#vector-feature-inspector").hidden = true; },
      setVectorTimeSeriesIdentity() {},
      setVectorFeatureProfileIdentity() {},
      showVectorFeatureProfile() {},
      hideVectorFeatureProfile() {},
      showVectorTimeSeries() { comparison.hidden = false; },
      hideVectorTimeSeries() { comparison.hidden = true; },
      setClickResult(kind, result) { status[kind] = result; },
      setFeatureResultCount(count, options) { status.count = {count, ...options}; },
    },
    zoomInspectedVectorFeature: focus => { if (focus === null) return false; mapActions.push({zoom: focus}); return true; },
    L: {},
    leafletMap: {getContainer: () => documentContext.querySelector("#map"), removeLayer() {}},
    appGlobalConfiguration: {wmsUrl: "/wms"},
  };
  const controllers = new Function(...Object.keys(dependencies),
    `let vectorFeatureInspector, featureAnalysis, askSelectionLabel;
     const askPanel = {refreshSharing: () => { status.sharedSelection = askSelectionLabel; }};
     ${source.slice(start, end)}\n` +
    "return {inspector: vectorFeatureInspector, profile: vectorFeatureProfile, series: vectorTimeSeries};"
  )(...Object.values(dependencies));
  return {...controllers, records, documentContext, status, mapActions, selectionDirections};
}

/**
 * Construct an observation through the inspector's actual source-data boundary.
 * @param {number} id Source feature identity and contrasting numeric value.
 * @param {string} [layer="habitat"] Original layer identity.
 * @return {import("../../src/vector/inspection-observation.js").VectorInspectionObservation}
 * Immutable observation suitable for both chart consumers.
 */
function observation(id, layer = "habitat") {
  return vectorInspectionObservation({
    feature: {
      id: `habitat.${id}`,
      geometry: null,
      bbox: [20, 10, 20, 10],
      properties: { R1999: id, R2000: id + 1, nested: { ignored: true } },
    },
    target: { sourceId: "catalog|" + layer, label: layer[0].toUpperCase() + layer.slice(1) },
    inspectionPosition: { lng: 21, lat: 11 },
  });
}

test("the field editor previews and remembers settings for a hidden layer before any feature is selected", async t => {
  const {inspector, profile, series, documentContext: doc, records, status} = composition(() => {
    assert.fail("Editing names and units must not read a feature");
  });
  t.after(() => { inspector.destroy(); profile.destroy(); series.destroy(); });
  const layer = records[0];
  assert.equal(layer.entry.visible, false);
  inspector.openFieldEditor(layer.entry.key);
  const dialog = doc.querySelector("#vector-field-editor");
  assert.equal(dialog.open, true);
  const markup = readFileSync(new URL("../../index.html", import.meta.url), "utf8");
  assert.match(markup, /aria-labelledby="vector-field-editor-title vector-field-editor-layer"/);
  assert.match(markup, /<h2 id="vector-field-editor-title">Edit units and field names<\/h2>/);
  assert.equal(doc.querySelector("#vector-field-editor-layer").textContent, "habitat");
  const input = doc.querySelector("#import-vector-field-formats");
  input.files = [new Blob(["field,display_name,format,decimals,unit,currency\nx,Habitat area,number,1,ha,"])];
  input.dispatchEvent(new Event("change"));
  await nextTurn();
  const row = doc.querySelector("#vector-field-format-rows").children[0];
  assert.deepEqual(row.children.map(cell => cell.textContent), ["x", "x", "Habitat area", "Default", "Number, 1 decimal place, ha"]);
  assert.equal(layer.fieldFormats, undefined);
  assert.equal(status.updatedPointLayer, undefined);
  doc.querySelector("#apply-vector-field-formats").click();
  assert.equal(status.updatedPointLayer, layer.entry.key);
  assert.deepEqual(layer.fieldFormats, {x: {displayName: "Habitat area", format: "number", decimals: 1, unit: "ha"}});
  assert.equal(records[1].fieldFormats, undefined);
  assert.equal(status.remembered, true);
  assert.equal(layer.entry.visible, false);
  inspector.setStyleEditingEnabled(false);
  assert.equal(dialog.open, false);
  inspector.openFieldEditor(layer.entry.key);
  assert.equal(dialog.open, false);
});

test("inspection composition delivers distinct observations to both chart consumers", t => {
  const {inspector, profile, series, documentContext, status, mapActions} = composition();
  t.after(() => { profile.destroy(); series.destroy(); });
  const observations = Object.freeze([observation(1), observation(9)]);
  inspector.onSampleChange(Object.freeze({
    state: "ready", message: "Ready", observations,
  }));
  assert.equal(status.pointSample, undefined, "Changing the selected features preserves the last inspected point");
  assert.equal(status.sharedSelection, "Selected features (2) in Habitat");
  inspector.onCurrentObservationChange(observations[1], {
    position: 2, total: 2, canPrevious: true, canNext: false,
  });

  assert.equal(profile.currentObservation, observations[1]);
  assert.equal(documentContext.querySelector("#vector-feature-profile-position").textContent, "2 of 2 features");
  assert.equal(documentContext.querySelector("#previous-vector-feature-profile").disabled, false);
  assert.equal(documentContext.querySelector("#next-vector-feature-profile").disabled, true);
  assert.equal(series.observations[0], observations[0]);
  assert.equal(series.observations[1], observations[1]);
  inspector.onFeatureProfileRequested();
  documentContext.querySelector("#vector-feature-profile-values-button").dispatchEvent(new Event("click"));
  assert.deepEqual(documentContext.querySelector("#vector-feature-profile-table-body")
    .children.map(row => [row.children[0].children[0].textContent, ...row.children.slice(1).map(cell => cell.textContent)]),
    [["R1999", "1999", "9"], ["R2000", "2000", "10"]]);
  documentContext.querySelector("#zoom-vector-feature-profile-feature").dispatchEvent(new Event("click"));
  inspector.onTimeSeriesRequested();
  documentContext.querySelector("#vector-time-series-values-button").dispatchEvent(new Event("click"));
  assert.deepEqual(documentContext.querySelector("#vector-time-series-table-body")
    .children.map(row => row.children.map(displayedText)), [["habitat.1", "1"], ["habitat.9", "9"]]);
  assert.deepEqual(status.feature, {state: "ready", message: "2 features in 1 layer", position: null});
  assert.deepEqual(status.count, {count: 2, loading: false});
  assert.deepEqual(mapActions, [{zoom: { center: [20, 10], bounds: [20, 10, 20, 10] }}]);
  assert.deepEqual(observations[1].properties, { R1999: 9, R2000: 10 });
  assert.equal(Object.isFrozen(observations[1].properties), true);

  documentContext.querySelector("#vector-time-series-plot-button").dispatchEvent(new Event("click"));
  const chart = compareChart(documentContext);
  chart.querySelectorAll(".series-chart-point")[0].dispatchEvent(new Event("click"));
  assert.deepEqual(mapActions.slice(1), [{highlight: 0}]);
  documentContext.querySelector("#zoom-vector-time-series-feature").click();
  assert.deepEqual(mapActions.at(-1), {zoom: observations[0].focus});
  assert.equal(documentContext.querySelector("#vector-time-series").hidden, false);

  const compareValues = documentContext.querySelector("#vector-time-series-table-body");
  const profileValues = documentContext.querySelector("#vector-feature-profile-table-body");
  documentContext.querySelector("#vector-time-series-values-button").click();
  compareValues.children[1].children[1].children[0].click();
  const compareSearch = documentContext.querySelector("#vector-time-series-field-search");
  compareSearch.value = "2000";
  compareSearch.dispatchEvent(new Event("input"));
  inspector.onFeatureProfileRequested();
  profileValues.children[1].children[0].children[0].click();
  const profileSearch = documentContext.querySelector("#vector-feature-profile-field-search");
  profileSearch.value = "2000";
  profileSearch.dispatchEvent(new Event("input"));
  const renamed = observations.map(result => ({ ...result, layerLabel: "Wetlands" }));
  inspector.onCurrentObservationChange(renamed[1], {position: 2, total: 2, canPrevious: true, canNext: false}, "labels");
  inspector.onSampleChange({state: "ready", message: "Ready", observations: renamed}, "labels");
  assert.deepEqual([compareSearch.value, profileSearch.value], ["2000", "2000"]);
  assert.equal(profileValues.children[1].children[0].children[0].getAttribute("aria-pressed"), "true");
  assert.equal(documentContext.querySelector("#vector-feature-profile-selection-text").textContent, "R2000 · 10");
  inspector.onTimeSeriesRequested();
  assert.equal(compareValues.children[1].children[1].children[0].getAttribute("aria-pressed"), "true");
  assert.equal(compareControl(documentContext,"label-button").textContent, "habitat.9");
  assert.match(compareControl(documentContext,"source").textContent, /Wetlands/);
});

test("Compare finds the inspected row number without matching digits in its WMS layer name", t => {
  const {inspector, profile, series, documentContext: doc, mapActions} = composition();
  t.after(() => { profile.destroy(); series.destroy(); });
  const ids = ["sites65.68", "sites65.65", "sites65.65", "eolab:sites65.-7", "sites65.delta", "Estuary.8", "Delta.9", 0];
  const observations = ids.map((id, i) => vectorInspectionObservation({
    feature: {id, geometry: null, bbox: [i, 1, i, 1], properties: {x: i, name: i < 3 ? "River" : "Site " + i}},
    target: {
      sourceId: i === 2 ? "catalog|watersheds" : "catalog|habitat",
      label: i === 2 ? "Watersheds" : "Habitat",
      ...(i < 6 && {publication: {layerName: "eolab:sites65"}}),
    },
    inspectionPosition: {lng: 2, lat: 1},
  }));
  inspector.onSampleChange({state: "ready", method: "click", message: "Ready", observations});
  inspector.onTimeSeriesRequested();
  compareControl(doc, "values-button").click();
  const table = compareControl(doc, "table-body");
  const find = compareControl(doc, "find");
  const labels = () => table.children.map(row => displayedText(row.children[0]));
  assert.deepEqual(labels(), ["68", "65 · Habitat", "65 · Watersheds", "-7", "sites65.delta", "Estuary.8", "Delta.9", "0"]);
  assert.deepEqual(series.observations.map(o => o.featureId), ids);
  find.value = "65";
  find.dispatchEvent(new Event("input"));
  assert.deepEqual(labels(), ["65 · Habitat", "65 · Watersheds", "sites65.delta"]);
  table.children[1].children[0].children[0].click();
  assert.deepEqual(mapActions.at(-1), {highlight: 2});
  chooseComparisonField(doc, "label", "name");
  const rivers = ["River · Habitat · 65", "River · Watersheds · 65"];
  for (const [query, matches] of [
    ["sites65.65", rivers],
    ["river", ["River · Habitat · 68", ...rivers]],
    ["65", [...rivers, "Site 4"]],
    ["-7", ["Site 3"]],
  ]) {
    find.value = query;
    find.dispatchEvent(new Event("input"));
    assert.deepEqual(labels(), matches);
  }
});

test("a new inspection replaces the prior chart and communicates partial results", t => {
  const {inspector, profile, series, documentContext, status} = composition();
  t.after(() => { profile.destroy(); series.destroy(); });
  series.open();
  documentContext.querySelector("#vector-time-series-values-button").dispatchEvent(new Event("click"));
  inspector.onSampleChange({state: "ready", message: "Ready", observations: [observation(1)]});
  inspector.onSampleChange({state: "loading", message: "Reading features", observations: []});
  assert.equal(documentContext.querySelector("#vector-time-series-table-body").children.length, 0);
  assert.equal(documentContext.querySelector("#vector-time-series-status").textContent, "Reading features");
  assert.deepEqual(status.count, {count: 0, loading: true});
  assert.equal(status.feature.state, "loading");

  inspector.onSampleChange({state: "interrupted", message: "Inspection stopped before all layers were inspected.", observations: [observation(9)], failedLayers: 1});
  assert.equal(status.feature, null);
  assert.deepEqual(status.count, {count: 1, loading: false});
  assert.match(documentContext.querySelector("#vector-time-series-status").textContent, /Inspection stopped/);
  assert.equal(documentContext.querySelector("#vector-time-series-table-body").children[0].children[1].children[0].textContent, "9");

  inspector.onSampleChange({state: "ready", message: "Partial results", observations: [observation(9)], failedLayers: 1});
  assert.deepEqual(documentContext.querySelector("#vector-time-series-table-body")
    .children.map(row => [row.children[0].children[0].textContent, row.children[1].children[0].textContent]), [["habitat.9", "9"]]);
  assert.deepEqual(status.feature, {state: "error", message: "1 feature in 1 layer · 1 layer unavailable", position: null});
  assert.deepEqual(status.count, {count: 1, loading: false});

  inspector.onSampleChange({state: "invalidated", message: "Source removed", observations: []});
  assert.equal(series.observations.length, 0);
  assert.equal(documentContext.querySelector("#vector-time-series-table-body").children.length, 0);
  assert.deepEqual(status.feature, {state: "invalidated", message: "Source removed", position: null});
});

test("the history picker restores the inspector's chosen map selection without moving the camera", t => {
  const {inspector, profile, series, documentContext:doc, status, mapActions, selectionDirections} = composition();
  t.after(() => { profile.destroy(); series.destroy(); });
  series.open();
  const c=name=>compareControl(doc,name);
  assert.equal(c("history").disabled,true);
  const entries=[{id:12,label:"Map click · two features"},{id:8,label:"Lasso · first feature"}];
  inspector.onSelectionNavigationChange({entries,currentId:12,canPrevious:true,canNext:false});
  assert.equal(c("history").disabled,false);
  c("history-list").children[1].click(); assert.deepEqual(selectionDirections,[8]);
  const position={lng:21,lat:11}; const restored=[observation(1),observation(9)];
  inspector.onSampleChange({state:"ready",message:"Ready",observations:restored,position},{kind:"restore",featureIndex:1});
  assert.deepEqual(status.feature.position,position);
  assert.equal(c("label-button").textContent,"habitat.9");
  assert.equal(compareChart(doc).querySelectorAll(".series-chart-point")[1].getAttribute("aria-pressed"),"true");
  c("jump-view").click();
  assert.deepEqual(c("table-body").children.map(row=>displayedText(row.children.at(-1))),["1","9"]);
  assert.equal(c("table-body").children[1].getAttribute("aria-current"),"true");
  assert.deepEqual(mapActions,[]); assert.equal(doc.querySelector("#vector-time-series").hidden,false);
});

test("Lasso attributes feed real scatterplots and remain available after closing Features", async t => {
  const rows = [
    {id: "-7", properties: {name: "First CO2", x: 1.25, y: 4}},
    {id: "2147483648", properties: {name: "Second CO2", x: 2.5, y: null}},
    {id: "9007199254740993", properties: {name: "Café", x: -3, y: 0.5}},
  ];
  const {inspector, profile, series, documentContext: doc, status, mapActions, records} = composition(async url => {
    assert.equal(url, "/api/vector-sampling/lasso");
    return Response.json({matched: 3, featureIds: rows.map(row => row.id), geometry: null, features: rows});
  });
  t.after(() => {inspector.destroy(); profile.destroy(); series.destroy();});
  inspector.setPickingEnabled(false);
  await inspector.inspectSelection(inspector.getSelectionTargets()[0],
    {type: "Polygon", coordinates: [[[0, 0], [1, 0], [1, 1], [0, 0]]]}, new AbortController().signal);
  assert.equal(status.feature.state, "ready");
  assert.equal(status.feature.position, null);
  assert.equal(status.display.geometry, null);
  assert.equal(status.display.key, records[0].entry.key);
  doc.querySelector("#zoom-inspected-vector-layer").click();
  assert.equal(status.zoomedLayer, records[0].entry.key);
  assert.equal(inspector.getSelectionTargets()[0].visible, false);
  records[0].entry.visible = true;
  assert.equal(inspector.getSelectionTargets()[0].visible, true);
  records[0].entry.visible = false;
  assert.equal(compareControl(doc,"plots").children.length, 0, "A Lasso does not draw a closed comparison");
  assert.equal(doc.querySelector("#vector-time-series-table-body").children.length, 0);
  assert.equal(doc.querySelector("#vector-feature-profile-feature-list").children.length, 0);
  assert.equal(doc.querySelector("#vector-feature-field-display").hidden, false,
    "A hidden source still supplies editable field display settings");
  doc.querySelector("#vector-feature-field-display").click();
  const fieldImport = doc.querySelector("#import-vector-field-formats");
  fieldImport.files = [new Blob(["field,display_name,format,decimals,unit,currency\nx,Area,number,1,ha,\n"])];
  fieldImport.dispatchEvent(new Event("change"));
  await nextTurn();
  doc.querySelector("#apply-vector-field-formats").dispatchEvent(new Event("click"));
  assert.equal(status.remembered, true);
  assert.ok(doc.querySelector("#vector-feature-attributes").children.some(element => element.textContent === "Area"));
  const formattedArea = new Intl.NumberFormat(undefined, {minimumFractionDigits: 1, maximumFractionDigits: 1}).format(1.25) + " ha";
  assert.ok(doc.querySelector("#vector-feature-attributes").children.some(element => element.textContent === formattedArea));
  doc.querySelector("#open-vector-time-series").dispatchEvent(new Event("click"));
  chooseComparisonField(doc,"x","x"); setComparisonY(doc,"y");
  const marks = compareChart(doc).querySelectorAll(".series-chart-point");
  assert.equal(marks.length, 2, "The missing Y stays absent from the scatterplot");
  assert.deepEqual(series.observations.map(observation => observation.properties.x), [1.25, 2.5, -3],
    "Inspector formatting preserves the original values used by plots");
  assert.ok(Number(marks[0].getAttribute("cx")) < Number(marks[1].getAttribute("cx")), "Numeric X positions follow -3 then 1.25");
  assert.ok(Number(marks[0].getAttribute("cy")) > Number(marks[1].getAttribute("cy")), "Numeric Y positions follow 0.5 then 4");
  assert.match(marks[0].getAttribute("aria-label"), /9007199254740993/);
  assert.match(marks[1].getAttribute("aria-label"), /-7/);
  assert.equal(doc.querySelector("#vector-time-series-table-body").children.length, 0);
  doc.querySelector("#vector-time-series-values-button").dispatchEvent(new Event("click"));
  assert.equal(doc.querySelector("#vector-time-series-table-body").children.length, 3, "Values retain the feature with missing Y");
  status.showTool("feature");
  assert.equal(doc.querySelector("#vector-time-series-table-body").children.length, 0);
  status.showTool("time-series");
  assert.equal(doc.querySelector("#vector-time-series-table-body").children.length, 3);
  doc.querySelector("#vector-time-series-plot-button").dispatchEvent(new Event("click"));
  doc.querySelector("#close-vector-inspector").dispatchEvent(new Event("click"));
  assert.equal(inspector.results.length, 3);
  compareChart(doc).querySelectorAll(".series-chart-point")[0].dispatchEvent(new Event("click"));
  assert.equal(compareControl(doc,"label-button").textContent, rows[2].id);
  assert.deepEqual(mapActions, [], "Attribute-only observations must not invent a zoom point");
  doc.querySelector("#vector-time-series-one").dispatchEvent(new Event("click"));
  assert.deepEqual(profile.currentObservation.properties, rows[2].properties);
  assert.equal(doc.querySelector("#zoom-vector-feature-profile-feature").disabled, true);
  doc.querySelector("#clear-vector-selection").dispatchEvent(new Event("click"));
  assert.equal(profile.currentObservation, null);
  assert.equal(series.observations.length, 0);
  assert.equal(status.display, null);
});

for (const action of ["rename", "restore"]) {
  test(`Compare keeps the correct feature on its sorted page after a layer ${action}`, async t => {
    let rows = Array.from({length:1002}, (_, i) => ({id:String(i + 1), properties:{x:1002 - i, y:i + 10}}));
    const {inspector, profile, series, records, documentContext:doc} = composition(async () =>
      Response.json({matched:rows.length, featureIds:rows.map(row => row.id), geometry:null, features:rows}));
    t.after(() => {inspector.destroy(); profile.destroy(); series.destroy();});
    const lasso = () => inspector.inspectSelection(inspector.getSelectionTargets()[0],
      {type:"Polygon", coordinates:[[[0,0],[1,0],[1,1],[0,0]]]}, new AbortController().signal);
    const control = name => doc.querySelector("#vector-time-series-" + name);
    await lasso();
    series.open();
    chooseComparisonField(doc,"x","x"); setComparisonY(doc,"y");
    const range = control("row-range");
    range.value = "1000";
    range.dispatchEvent(new Event("change"));
    if (action === "rename") {
      control("values-button").dispatchEvent(new Event("click"));
      control("table-body").children[0].children[2].children[0].dispatchEvent(new Event("click"));
      assert.equal(control("label-button").textContent, "2");
      records[0].entry.label = "Renamed watershed";
      inspector.syncVisibleLayers();
      assert.equal(range.value, "1000");
      assert.equal(control("label-button").textContent, "2");
      assert.equal(control("source").textContent,"Renamed watershed");
      assert.deepEqual(control("reading-fields").querySelectorAll("dd").map(c=>c.textContent),["1001","11"]);
      assert.equal(control("table-body").children[0].getAttribute("aria-current"), "true");
    } else {
      compareChart(doc).querySelectorAll(".series-chart-point")[0].dispatchEvent(new Event("click"));
      assert.equal(control("label-button").textContent, "2");
      rows = rows.slice(2);
      await lasso();
      assert.equal(control("row-range-label").hidden,true,"The replacement fits on one page");
      assert.equal(compareChart(doc).querySelectorAll(".series-chart-point").length,1000);
      assert.equal(control("selection").hidden, false);
      assert.equal(doc.querySelector("#zoom-vector-time-series-feature").disabled, true);
      assert.equal(control("feature").hidden, true, "replacing a selection clears the previous feature");
      inspector.navigateSelection("previous");
      assert.equal(profile.currentObservation.featureId, "2");
      assert.equal(range.value, "1000");
      const mark = compareChart(doc).querySelectorAll(".series-chart-point")[0];
      assert.equal(mark.getAttribute("aria-pressed"), "true");
      assert.equal(control("label-button").textContent, "2");
    }
  });
}

for (const plotName of ["Compare features", "One feature"]) {
  test(`${plotName} rendering errors preserve the completed Lasso selection in Features and history`, async t => {
    const rows = [{id:"19", properties:{x:3}}, {id:"23", properties:{x:8}}];
    let matches = rows;
    const {inspector, profile, series, documentContext:doc, status} = composition(async () =>
      Response.json({matched:matches.length, featureIds:matches.map(row => row.id), geometry:null, features:matches}));
    t.after(() => {inspector.destroy(); profile.destroy(); series.destroy();});
    const renderProfile = profile.render.bind(profile);
    const plot = plotName === "Compare features" ? t.mock.method(series, "setSample", sample => {
      if (sample.state === "ready") throw new Error("The comparison could not draw.");
    }) : t.mock.method(profile, "render", () => {
      if (profile.currentObservation !== null) throw new Error("One feature could not draw.");
      renderProfile();
    });
    const lasso = () => inspector.inspectSelection(inspector.getSelectionTargets()[0],
      {type:"Polygon", coordinates:[[[0,0],[1,0],[1,1],[0,0]]]}, new AbortController().signal);
    await assert.rejects(lasso(), /could not draw/);
    assert.deepEqual(inspector.results.map(result => result.feature.id), ["19","23"]);
    assert.equal(inspector.lastSample.state, "ready");
    assert.deepEqual(status.count, {count:2, loading:false});
    assert.equal(status.display.count, 2);
    assert.ok(doc.querySelector("#vector-feature-attributes").children.some(cell => cell.textContent === "3"));
    plot.mock.restore();
    matches = [];
    await lasso();
    inspector.navigateSelection("previous");
    assert.deepEqual(series.observations.map(feature => feature.featureId), ["19","23"]);
  });
}

test("oversized JSON integers keep exact Values and explain unavailable absolute plots", async t => {
  const base = 10n ** 400n;
  const rows = [0n, 2n].map((offset, index) => ({id:String(index + 1), properties:{
    huge:{integer:String(base + offset)}, x:index + 1, ordinary:index ? -0.75 : 0.25,
    opposite:{integer:String(index ? -base : base)}, mixed:index ? 0.5 : {integer:String(base)},
    zFar:index ? {integer:String(15n * 10n ** 307n)} : 0,
  }}));
  const {inspector, profile, series, documentContext:doc} = composition(async () =>
    Response.json({matched:2, featureIds:["1","2"], geometry:null, features:rows}));
  t.after(() => {inspector.destroy(); profile.destroy(); series.destroy();});
  await inspector.inspectSelection(inspector.getSelectionTargets()[0],
    {type:"Polygon", coordinates:[[[0,0],[3,0],[3,1],[0,0]]]}, new AbortController().signal);
  const profileChart = doc.querySelector("#vector-feature-profile-chart");
  const unavailable = /too large.*plot.*Values/i;
  /** Check that a visible numeric abbreviation retains both ends of its reading.
   * @param {SVGElement} label Painted label.
   * @param {string} exact Original numeric text.
   * @return {void}
   */
  function assertAbbreviatedValue(label, exact) {
    assert.ok(label.textContent.length <= 28, "A long reading must fit a compact chart");
    assert.match(label.textContent, /…/, "An omitted middle must be explicit");
    assert.ok(label.textContent.startsWith(exact.slice(0, 10)));
    assert.ok(label.textContent.endsWith(exact.slice(-10)));
  }
  inspector.onFeatureProfileRequested();
  const settings = profile.settingsBySource.get(profile.currentObservation.sourceId);
  settings.selectedFields = ["huge", "ordinary"];
  for (const chartType of ["bar", "stacked", "scatter", "line"]) {
    settings.chartType = chartType;
    profile.render();
    assert.equal(profileChart.querySelectorAll(".series-chart-point").length, 0,
      "An unsupported field must not silently disappear from a mixed profile");
    assert.match(doc.querySelector("#vector-feature-profile-status").textContent, unavailable);
  }
  doc.querySelector("#vector-feature-profile-values-button").dispatchEvent(new Event("click"));
  const profileValue = doc.querySelector("#vector-feature-profile-table-body").children.find(row =>
    row.children[0].children[0].textContent === "huge").children.at(-1).textContent;
  assert.equal(profileValue, rows[0].properties.huge.integer);
  settings.selectedFields = ["huge"];
  settings.chartType = "scatter";
  doc.querySelector("#vector-feature-profile-plot-button").dispatchEvent(new Event("click"));
  profile.render();
  assertAbbreviatedValue(profileChart.querySelector(".vector-plot-value"), rows[0].properties.huge.integer);
  assert.ok(profileChart.querySelector(".series-chart-point").getAttribute("aria-label").includes(rows[0].properties.huge.integer));
  assert.ok(profileChart.querySelector(".series-chart-point").querySelector("title").textContent.includes(rows[0].properties.huge.integer));

  inspector.onTimeSeriesRequested();
  chooseComparisonField(doc,"x","x"); setComparisonY(doc,"huge","ordinary");
  assert.equal(compareChart(doc,"ordinary").querySelectorAll(".series-chart-point").length,2);
  const c=name=>compareControl(doc,name);
  c("values-button").click();
  const values=c("table-body").children;
  const hugeColumn=c("table-head").children.findIndex(cell=>displayedText(cell)==="huge");
  assert.deepEqual(values.map(row=>displayedText(row.children[hugeColumn])), rows.map(row=>row.properties.huge.integer));
  values[1].children[hugeColumn].querySelector("button").click();
  c("one").click(); assert.equal(profile.currentObservation.featureId,"2");
  inspector.onTimeSeriesRequested();c("plot-button").click();
  series.plotPanel.width=242;
  setComparisonY(doc,"huge");
  for (const style of ["points","connected"]) {
    c(style).click();
    const chart=compareChart(doc,"huge");
    const origin=chart.querySelectorAll(".series-chart-axis-title").find(label=>label.textContent.startsWith("100000"));
    assertAbbreviatedValue(origin,String(base)); assert.equal(origin.querySelector("title").textContent,String(base));
    assert.ok(chart.getAttribute("aria-label").includes(String(base)));
    const marks=chart.querySelectorAll(".series-chart-point"); assert.equal(marks.length,2);
    for(const [index,mark] of marks.entries()){
      assert.ok(mark.getAttribute("aria-label").includes(rows[index].properties.huge.integer));
      mark.dispatchEvent(new Event("pointermove"));
      const tooltip = chart.parentElement.children.find(child => child.classList.contains("chart-tooltip"));
      assert.ok(tooltip.textContent.includes(rows[index].properties.huge.integer));
    }
    assert.ok(Number(marks[0].getAttribute("cy"))>Number(marks[1].getAttribute("cy")));
  }
  for (const field of ["opposite","mixed"]) {
    for(const axis of ["x","y"]){
      chooseComparisonField(doc,"x",axis==="x"?field:"x"); setComparisonY(doc,axis==="y"?field:"ordinary");
      assert.equal(compareChart(doc).querySelectorAll(".series-chart-point").length,0);
      assert.match(displayedText(compareCard(doc)),unavailable);
    }
  }
  chooseComparisonField(doc,"x","x");setComparisonY(doc,"zFar");
  const large=compareChart(doc).querySelectorAll(".series-chart-point");
  assert.equal(large.length,2);
  assert.ok(large[1].getAttribute("aria-label").includes(rows[1].properties.zFar.integer));
  assert.ok(large.every(mark=>["cx","cy"].every(a=>Number.isFinite(Number(mark.getAttribute(a))))));
});

test("wide parcel attributes keep their exact values and numeric spacing in both plots", async t => {
  const base = 9007199254740992n;
  const minimumInt64 = -(2n ** 63n);
  const rows = [4n, 0n, 1n].map((offset, id) => ({id:String(id), properties:{
    x:{integer:String(base + offset)}, y:{integer:String(-base - 4n + offset)}, code:"9007199254740993",
    signedCode:{integer:String(minimumInt64 + offset)},
  }}));
  const {inspector, profile, series, documentContext:doc} = composition(async () =>
    Response.json({matched:3, featureIds:rows.map(row => row.id), geometry:null, features:rows}));
  t.after(() => {inspector.destroy(); profile.destroy(); series.destroy();});
  await inspector.inspectSelection(inspector.getSelectionTargets()[0],
    {type:"Polygon", coordinates:[[[0,0],[1,0],[1,1],[0,0]]]}, new AbortController().signal);
  assert.ok(doc.querySelector("#vector-feature-attributes").children.some(cell => cell.textContent === "9007199254740996"));
  const openProfile = doc.querySelector("#open-vector-feature-profile");
  assert.equal(openProfile.disabled, false, "Wide integers alone enable One feature");
  openProfile.dispatchEvent(new Event("click"));
  const profileSettings = profile.settingsBySource.get(profile.currentObservation.sourceId);
  profileSettings.selectedFields = ["y"];
  for (const shape of ["scatter", "stacked"]) {
    profileSettings.chartType = shape;
    profile.render();
    const mark = doc.querySelector("#vector-feature-profile-chart").querySelectorAll(".series-chart-point")[0];
    assert.ok(mark.getAttribute("aria-label").includes("-9007199254740992"));
  }
  doc.querySelector("#open-vector-time-series").dispatchEvent(new Event("click"));
  chooseComparisonField(doc,"x","x"); setComparisonY(doc,"y");
  const marks = compareChart(doc).querySelectorAll(".series-chart-point");
  assert.equal(marks.length, 3);
  assert.equal(series.observations[2].properties.code, "9007199254740993", "Numeric-looking text keeps its source type");
  const labels = marks.map(mark => mark.getAttribute("aria-label"));
  assert.ok(labels[1].includes("9007199254740993") && labels[1].includes("-9007199254740995"));
  for (const axis of ["cx", "cy"]) {
    const [a,b,c] = marks.map(mark => Number(mark.getAttribute(axis)));
    assert.ok(Math.abs((c-b)/(b-a) - 3) < 1e-9, axis + " must preserve one-unit and three-unit distances");
  }
  doc.querySelector("#vector-time-series-values-button").dispatchEvent(new Event("click"));
  const table = doc.querySelector("#vector-time-series-table-body").children;
  assert.deepEqual(table.map(row => displayedText(row.children.at(-1))),
    ["-9007199254740996","-9007199254740995","-9007199254740992"]);
  doc.querySelector("#vector-time-series-plot-button").dispatchEvent(new Event("click"));
  series.plotPanel.width = 242; // Chart width in the 320-pixel dock.
  chooseComparisonField(doc,"x","signedCode"); setComparisonY(doc,"signedCode");
  const compact=compareChart(doc);
  const readable=compact.querySelectorAll(".series-chart-point").map(p=>p.getAttribute("aria-label"));
  assert.deepEqual(readable.map((label,i)=>label.includes(String(minimumInt64 + [0n,1n,4n][i]))),[true,true,true]);
  const origin=compact.querySelectorAll(".series-chart-axis-title").find(label=>label.textContent===String(minimumInt64));
  assert.ok(origin,"The exact integer reference must stay visible on the narrow graph");
  assert.equal(compact.querySelectorAll(".series-chart-point").length,3);
  compareControl(doc,"connected").click();
  assert.equal(compareChart(doc).querySelectorAll(".series-chart-point").length,3);
});

test("feature plot benchmarks follow the original layer and ignore obsolete results", async t => {
  const {inspector, profile, series, documentContext, records} = composition();
  t.after(() => { profile.destroy(); series.destroy(); });
  const requests = [];
  t.mock.method(globalThis, "fetch", (url, options) => new Promise(resolve => {
    requests.push({url, ...JSON.parse(options.body), signal: options.signal, resolve});
  }));
  const control = suffix => documentContext.querySelector("#vector-feature-profile-" + suffix);
  inspector.onCurrentObservationChange(observation(1));
  inspector.onFeatureProfileRequested();
  assert.equal(requests.length, 0);
  assert.equal(control("statistics").hidden, true);

  control("statistics-button").dispatchEvent(new Event("click"));
  control("statistics-mean").checked = true;
  control("statistics-mean").dispatchEvent(new Event("change"));
  assert.equal(control("statistics-status").textContent, "Reading whole-layer statistics…");
  assert.deepEqual(requests[0].fields, ["R1999", "R2000"]);
  assert.deepEqual(requests[0].source, {
    collectionId: "eolab-mounted-vectors", itemId: "habitat", assetKey: "data", layerName: "habitat", filter: {},
  });

  const watershed = observation(9, "watersheds");
  inspector.onCurrentObservationChange(watershed);
  assert.equal(requests[0].signal.aborted, true);
  assert.equal(requests[1].source.itemId, "watersheds");
  inspector.onCurrentObservationChange({...watershed, layerLabel: "River basins"}, null, "labels");
  assert.equal(requests.length, 2, "renaming a layer must reuse its pending statistics request");
  assert.equal(requests[1].signal.aborted, false);
  const summary = (field, mean) => ({field, count: 4, mean, minimum: 0, maximum: 80});
  requests[1].resolve(Response.json([summary("R1999", 40), summary("R2000", 50)]));
  await nextTurn();
  const statistics = control("statistics-results");
  assert.equal(statistics.querySelector("h4").textContent, "River basins");
  assert.deepEqual(statistics.querySelectorAll("dd").map(cell => cell.textContent), ["40", "50"]);
  requests[0].resolve(Response.json([summary("R1999", 20), summary("R2000", 25)]));
  await nextTurn();
  assert.deepEqual(statistics.querySelectorAll("dd").map(cell => cell.textContent), ["40", "50"]);

  control("statistics-maximum").checked = true;
  control("statistics-maximum").dispatchEvent(new Event("change"));
  control("statistics-mean").checked = false;
  control("statistics-mean").dispatchEvent(new Event("change"));
  control("statistics-done").dispatchEvent(new Event("click"));
  assert.equal(documentContext.activeElement, control("statistics-button"));
  assert.deepEqual(statistics.querySelectorAll("dt").map(cell => cell.textContent), ["Maximum", "Maximum"]);
  assert.deepEqual(statistics.querySelectorAll("dd").map(cell => cell.textContent), ["80", "80"]);
  assert.equal(requests.length, 2);
  control("values-button").dispatchEvent(new Event("click"));
  assert.equal(control("table-body").children[0].children[2].textContent, "9");

  records[1].fieldFormats = {R1999: {displayName: "Runoff", unit: "mm"}};
  inspector.onCurrentObservationChange(observation(10, "watersheds"));
  assert.deepEqual(statistics.querySelectorAll("h5").map(cell => cell.textContent), ["Runoff (R1999)", "R2000"]);
  assert.deepEqual(statistics.querySelectorAll("dd").map(cell => cell.textContent), ["80 mm", "80"]);
  assert.equal(control("table-body").children[0].children[2].textContent, "10 mm");
  assert.equal(requests.length, 2, "display settings reuse the original whole-layer results");
});

test("each field shows measured selection and separate original-layer statistics beside its plotted values", async t => {
  const {inspector,profile,series,documentContext:doc,mapActions}=composition();
  t.after(()=>{profile.destroy();series.destroy();});
  const fetch=t.mock.method(globalThis,"fetch", async (url,options)=>{
    const {source,fields}=JSON.parse(options.body);assert.equal(url,"/api/vector-sampling/layer-statistics");
    assert.deepEqual(fields,["R1999"]);
    const minimum=source.itemId==="habitat"?-12:0;
    return Response.json([{field:"R1999",count:20,minimum,mean:50,maximum:100}]);
  });
  const samples=[observation(1),observation(3),observation(9,"watersheds")];
  inspector.onSampleChange({state:"ready",message:"Ready",observations:samples});
  inspector.onTimeSeriesRequested();
  const card=()=>compareCard(doc,"R1999"), c=name=>compareControl(doc,name);
  const statistics=()=>card().querySelectorAll("button").find(button=>button.textContent==="Statistics");
  const rows=()=>card().querySelector("tbody").children.map(row=>row.children.map(displayedText));
  statistics().click();await nextTurn();
  assert.equal(fetch.mock.callCount(),2);
  assert.deepEqual(rows(),[["Minimum","1","-12","0"],["Mean","4.33333","50","50"],
    ["Maximum","9","100","100"],["Valid readings","3","20","20"]]);
  assert.equal(card().querySelector("tbody").children[1].children[1].title,String(13/3));
  const check=card().querySelectorAll("input").find(i=>i.getAttribute("aria-label")==="Show whole-layer mean on plot · Watersheds");
  check.checked=true;check.dispatchEvent(new Event("change"));
  assert.match(displayedText(card()),/50 \(outside plot range\)/);
  compareChart(doc).querySelectorAll(".series-chart-point")[2].click();
  assert.deepEqual(mapActions,[{highlight:2}]);
  doc.querySelector("#zoom-vector-time-series-feature").click();await nextTurn();
  assert.deepEqual(mapActions.at(-1),{zoom:samples[2].focus});
  c("jump-view").click();assert.deepEqual(c("table-body").children.map(row=>displayedText(row.children.at(-1))),["1","3","9"]);
  inspector.onSampleChange({state:"ready",message:"Ready",observations:samples.map(o=>o.sourceId==="catalog|habitat"?{...o,layerLabel:"Wetlands"}:o)},"labels");
  c("plot-button").click();await nextTurn();
  assert.equal(statistics().getAttribute("aria-expanded"),"true");
  assert.deepEqual(card().querySelector("thead").children[0].children.slice(2).map(displayedText),
    ["Whole layer · Wetlands","Whole layer · Watersheds"]);
  assert.equal(fetch.mock.callCount(),2,"Layer renames, selected features and views reuse cached benchmarks");
  for(const [features,expected] of [[[observation(11)],["Whole layer · Habitat"]],[[observation(12,"watersheds"),observation(8)],["Whole layer · Watersheds","Whole layer · Habitat"]]]){
    inspector.onSampleChange({state:"loading",message:"Reading",observations:[]});
    inspector.onSampleChange({state:"ready",message:"Ready",observations:features});
    await nextTurn();
    const headers=card().querySelector("thead").children[0].children.slice(2);
    assert.deepEqual(headers.map(th=>th.title ? "Whole layer · "+th.title : th.textContent),expected);
  }
  assert.equal(fetch.mock.callCount(),2);
});

test("overlapping clicks keep pending layer reads and retry only a failed layer", async t => {
  const {inspector, profile, series, documentContext, status} = composition();
  t.after(() => { profile.destroy(); series.destroy(); });
  const requests = [];
  t.mock.method(globalThis, "fetch", (_url, {body, signal}) => new Promise(resolve => {
    requests.push({itemId: JSON.parse(body).source.itemId, signal, resolve});
  }));
  const samples = [observation(2), observation(4, "watersheds")];
  const show = observations => inspector.onSampleChange({state: "ready", message: "Ready", observations});
  const loading = () => inspector.onSampleChange({state: "loading", message: "Reading", observations: []});
  const response = mean => Response.json([{field: "R1999", count: 1, mean, minimum: mean, maximum: mean}]);
  const card=()=>compareCard(documentContext,"R1999");
  const statisticRow=index=>card().querySelector("tbody").children[index].children.slice(2).map(displayedText);
  show(samples);
  inspector.onTimeSeriesRequested();
  card().querySelectorAll("button").find(button=>button.textContent==="Statistics").click();
  loading();
  assert.equal(compareControl(documentContext,"plots").children.length,0);
  show([samples[0]]);
  assert.deepEqual(requests.map(request => request.itemId), ["habitat", "watersheds"]);
  assert.deepEqual(requests.map(request => request.signal.aborted), [false, true]);
  requests[0].resolve(response(14));
  await nextTurn();
  assert.deepEqual(statisticRow(1),["14"]);

  show(samples);
  requests[2].resolve(Response.json({}, {status: 503}));
  await nextTurn();
  assert.match(statisticRow(0)[1],/Could not read/);
  loading();
  show(samples);
  assert.deepEqual(requests.map(request => request.itemId), ["habitat", "watersheds", "watersheds", "watersheds"]);
  loading();
  status.showTool("feature");
  assert.equal(requests[3].signal.aborted, true, "leaving Compare during a selection cancels its pending read");
  show(samples);
  assert.equal(requests.length, 4, "finishing a selection while Compare is hidden starts no reads");
  status.showTool("time-series");
  requests[4].resolve(response(27));
  requests[3].resolve(response(98));
  requests[1].resolve(response(99));
  await nextTurn();
  assert.deepEqual(statisticRow(1),["14","27"]);
});

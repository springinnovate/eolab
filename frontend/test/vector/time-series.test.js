import assert from "node:assert/strict";
import test from "node:test";
import {setImmediate as nextTurn} from "node:timers/promises";
import {chooseComparisonField, compareCard, compareChart, compareControl, displayedText, setComparisonY} from "../../test-support/comparison-controls.js";

import { FakeRasterControlDocument } from "../../test-support/raster/fake-controls-document.js";
import {
  buildVectorFeatureComparison,
  summarizeVectorTimeSeriesFields,
  vectorTimeSeriesPresentation,
  VectorTimeSeriesController,
} from "../../src/vector/time-series.js";

/**
 * Return one immutable geometry-neutral feature focus for controller tests.
 *
 * @param {number} longitude WGS 84 longitude.
 * @param {number} latitude WGS 84 latitude.
 * @param {number[]|null} [bounds=null] Optional WGS 84 feature bounds.
 * @return {Readonly<Object>} Test focus contract.
 */
function focus(longitude, latitude, bounds = null) {
  return Object.freeze({
    center: Object.freeze([longitude, latitude]),
    bounds: bounds === null ? null : Object.freeze(bounds),
  });
}

function observations() {
  return [
    Object.freeze({
      sourceId: "catalog|risk-10",
      layerLabel: "risk-10.shp",
      featureId: "risk.10a",
      focus: focus(10, 1, [9, 0, 11, 2]),
      properties: Object.freeze({ year: 2010, score: 8, group: "east" }),
    }),
    Object.freeze({
      sourceId: "catalog|risk-2",
      layerLabel: "risk-2.shp",
      featureId: "risk.2a",
      focus: focus(2, 1),
      properties: Object.freeze({ year: 2002, score: 3, group: "west" }),
    }),
    Object.freeze({
      sourceId: "catalog|risk-2",
      layerLabel: "risk-2.shp",
      featureId: "risk.2b",
      focus: focus(3, 1),
      properties: Object.freeze({ year: 2002, score: 5, group: "west" }),
    }),
    Object.freeze({
      sourceId: "catalog|risk-11",
      layerLabel: "risk-11.shp",
      featureId: "risk.11a",
      focus: focus(11, 1),
      properties: Object.freeze({ year: null, score: "missing", group: "north" }),
    }),
  ];
}

/**
 * Connect a comparison plot to a test dock and record its map requests.
 * @param {(focus:import("../../src/vector/inspection-observation.js").VectorInspectionObservation["focus"])=>boolean}
 * [canZoom] Whether the requested feature can be fitted on the map.
 * @param {import("../../src/feature-field-formats.js").FeatureFieldFormats} [formats] Display settings for the sampled layers.
 * @param {MediaQueryList} [shortWindow] Current desktop height category and resize events.
 * @return {{controller:VectorTimeSeriesController,documentContext:FakeRasterControlDocument,
 * visibility:{visible:boolean,moveFocus:boolean}[],presentations:({label:string,title:string}|null)[],
 * zoomRequests:import("../../src/vector/inspection-observation.js").VectorInspectionObservation["focus"][]}}
 * Test dock and its recorded interactions.
 */
function fixture(canZoom = () => true, formats = {}, shortWindow) {
  const documentContext = new FakeRasterControlDocument();
  if (shortWindow) documentContext.defaultView.matchMedia = () => shortWindow;
  const events = new EventTarget();
  documentContext.addEventListener = events.addEventListener.bind(events);
  documentContext.removeEventListener = events.removeEventListener.bind(events);
  documentContext.dispatchEvent = events.dispatchEvent.bind(events);
  documentContext.querySelector("#vector-time-series").hidden = true;
  const visibility = [];
  const presentations = [];
  const zoomRequests = [];
  const controller = new VectorTimeSeriesController({
    documentContext, getFieldDisplay: () => ({formats}),
    onVisibilityChange: (visible, moveFocus) => {
      visibility.push({ visible, moveFocus });
      documentContext.querySelector("#vector-time-series").hidden = !visible;
    },
    onPresentationChange: (identity) => presentations.push(identity),
    onNavigateSelection() {},
    onFeatureZoom: (featureFocus) => {
      zoomRequests.push(featureFocus);
      return canZoom(featureFocus);
    },
  });
  return {
    controller,
    documentContext,
    visibility,
    presentations,
    zoomRequests,
  };
}

test("field summaries expose heterogeneous coverage without coercion", () => {
  assert.deepEqual(summarizeVectorTimeSeriesFields(observations()), {
    xFields: [
      { name: "group", count: 4, total: 4 },
      { name: "score", count: 4, total: 4 },
      { name: "year", count: 3, total: 4 },
    ],
    numericFields: [
      { name: "score", count: 3, total: 4 },
      { name: "year", count: 3, total: 4 },
    ],
  });
});

test("large selections retain every sorted page, searchable exact row and its original plotted feature", () => {
  const {controller, documentContext:doc} = fixture();
  const base = observations()[0];
  const rows = Array.from({length:1002}, (_, i) => ({...base, featureId:"parcel-" + (i + 1),
    properties:{year:1002 - i, score:i}}));
  const control = name => compareControl(doc,name);
  controller.setSample({state:"ready", message:"Ready", observations:rows});
  controller.open();
  assert.equal(compareChart(doc).querySelectorAll(".series-chart-point").length, 1000);
  assert.equal(control("table-body").children.length, 0);
  const range = control("row-range");
  assert.match(range.children[0].textContent, /1.000 of 1.002/);
  range.value = "1000";
  range.dispatchEvent(new Event("change"));
  control("values-button").click();
  assert.deepEqual(control("table-body").children.map(row => displayedText(row.children.at(-1))), ["1","0"]);
  assert.equal(control("plots").children.length, 0);
  control("find").value = "parcel-1002";
  control("find").dispatchEvent(new Event("input"));
  const match = control("table-body").children;
  assert.equal(match.length, 1);
  assert.equal(displayedText(match[0].children.at(-1)), "1001");
  match[0].children[0].querySelector("button").click();
  assert.equal(control("label-button").textContent, "parcel-1002");
  control("jump-view").click();
  assert.equal(range.value, "0");
  assert.equal(doc.activeElement.getAttribute("data-source-index"), "1001");
  control("jump-view").click();
  control("table-head").querySelector("button").click();
  assert.equal(range.value, "1000");
  assert.equal(control("table-body").children.at(-1).getAttribute("aria-current"), "true");
  control("plot-button").click();
  range.value = "all";
  range.dispatchEvent(new Event("change"));
  assert.equal(compareChart(doc).querySelectorAll(".series-chart-point").length, rows.length);
  control("values-button").click();
  assert.ok(control("table-body").children.length <= 1000);
  control("plot-button").click();
  assert.equal(range.value, "all");
  controller.setSample({state:"ready",message:"Ready",observations:rows});
  assert.equal(range.value, "0");
  assert.equal(compareChart(doc).querySelectorAll(".series-chart-point").length, 1000);

  const sparse = rows.map((row, i) => ({...row, properties: {...row.properties, score: i < 1000 ? null : i}}));
  controller.setSample({state:"ready",message:"Ready",observations:sparse});
  setComparisonY(doc, "score");
  assert.match(displayedText(compareCard(doc)), /No features in this range.*plot all features/i);
  range.value = "all";
  range.dispatchEvent(new Event("change"));
  assert.equal(compareChart(doc).querySelectorAll(".series-chart-point").length, 2);
  assert.doesNotMatch(displayedText(compareCard(doc)), /No features in this range/);
  controller.destroy();
});

test("plots and values distinguish identically named measurements and retain currency with a unit", () => {
  const gas = {format: "number", displayName: "CO₂", unit: "ppm"};
  const {controller, documentContext: doc} = fixture(undefined, {
    co2_jan: gas, co2_jul: gas, cost: {format: "currency", currency: "EUR", unit: "per ha"},
  });
  const rows = observations().slice(0, 2).map(o => ({...o, properties: {co2_jan: 380, co2_jul: 415, cost: 49}}));
  controller.setSample({state: "ready", observations: rows, message: "2 features found."});
  controller.open();
  setComparisonY(doc, "co2_jan", "co2_jul", "cost");
  for (const field of ["co2_jan", "co2_jul"]) {
    const chart = compareChart(doc, field);
    assert.ok(chart.getAttribute("aria-label").includes(field));
    assert.ok(chart.querySelector(".series-chart-point").getAttribute("aria-label").includes(field));
  }
  compareControl(doc, "values-button").click();
  assert.match(displayedText(compareControl(doc, "table-head")), /CO₂.*co2_jan.*ppm.*CO₂.*co2_jul.*ppm.*EUR per ha/);
  assert.match(displayedText(compareControl(doc, "table-body")), /380 ppm.*415 ppm.*49 EUR per ha/);
  controller.destroy();
});

test("two measurements share X positions and retain exact rows, distinct labels and explicit zoom", () => {
  const {controller,documentContext:doc,zoomRequests} = fixture();
  const sample = observations().slice(0,3).map((o,index) => ({
    ...o, featureId:["131","64","64"][index], properties:{
      year:[2018,2018,2025][index], runoff_mm:[0,null,42.654321987][index], temp_c:[8.2,9.1,"missing"][index],
      HYBAS_ID:[1061048150,1061048150,null][index],
    },
  }));
  controller.setSample({state:"ready",message:"Ready",observations:sample});
  controller.open();
  setComparisonY(doc,"runoff_mm","temp_c");
  const control = name => compareControl(doc,name);
  const zoom = doc.querySelector("#zoom-vector-time-series-feature");
  for (const field of ["runoff_mm","temp_c"]) {
    assert.ok(compareCard(doc, field).querySelector(".comparison-graph-reading"),
      field + " has its own readout below the graph, including before a point is picked");
  }
  assert.equal(control("selection").hidden, false, "the plot keeps the zoom action visible before a point is picked");
  assert.equal(zoom.disabled, true);
  assert.match(control("selection-hint").textContent, /Select a point/);
  control("values-button").click();
  assert.match(control("selection-hint").textContent, /Select a row/);
  assert.equal(control("selection").hidden, false);
  control("plot-button").click();
  assert.match(control("fields-button").textContent,/\+1/);
  const points = field => compareChart(doc,field).querySelectorAll(".series-chart-point");
  assert.deepEqual(points("runoff_mm").map(mark=>mark.getAttribute("data-source-index")),["0","2"]);
  assert.deepEqual(points("temp_c").map(mark=>mark.getAttribute("data-source-index")),["0","1"]);
  assert.equal(points("runoff_mm")[0].getAttribute("cx"),points("temp_c")[0].getAttribute("cx"));
  assert.equal(points("temp_c")[0].getAttribute("cx"),points("temp_c")[1].getAttribute("cx"));
  assert.match(displayedText(compareCard(doc,"temp_c")), /2 of 3 features plotted/);
  points("temp_c")[0].click();
  assert.deepEqual(zoomRequests,[]);
  assert.equal(zoom.disabled, false);
  assert.equal(control("selection-hint").hidden, true);
  assert.equal(control("label-button").textContent,"131");
  chooseComparisonField(doc,"label","HYBAS_ID");
  const label=control("label-button").textContent;
  assert.match(label,/1061048150/); assert.match(label,/131/);
  chooseComparisonField(doc,"x","Feature order");
  assert.equal(control("connected").disabled,true);
  assert.match(points("temp_c")[0].getAttribute("aria-label"),/1061048150/);
  control("jump-view").click();
  assert.deepEqual(control("table-body").children.map(row=>row.children.slice(1).map(displayedText)),
    [["0","8.2"],["No value","9.1"],["42.654321987","No value"]]);
  assert.equal(displayedText(control("table-body").children[2].children[0]),"64");
  const find=control("find");
  find.value="1061048150"; find.dispatchEvent(new Event("input"));
  const matches=control("table-body").children;
  assert.equal(matches.length,2);
  assert.notEqual(displayedText(matches[0].children[0]),displayedText(matches[1].children[0]));
  matches[1].children.at(-1).querySelector("button").click();
  assert.deepEqual(zoomRequests,[]);
  doc.querySelector("#zoom-vector-time-series-feature").click();
  assert.deepEqual(zoomRequests,[sample[1].focus]);
  control("jump-view").click();
  assert.equal(doc.activeElement.getAttribute("data-source-index"),"1");
  controller.destroy();
});

test("Add matches extends the chosen Y fields and each field height survives changes of view and field", () => {
  const shortWindow = Object.assign(new EventTarget(), {matches:false});
  const {controller,documentContext:doc} = fixture(undefined, {}, shortWindow), control=name=>compareControl(doc,name);
  const rows=observations().map((o,i)=>({...o,properties:{year:[2025,2018,2018,null][i],areaForest:[9,3,0,3.25][i],areaWetland:[-6,2,null,4][i]}}));
  controller.setSample({state:"ready",message:"Ready",observations:rows}); controller.open();
  setComparisonY(doc,"year"); control("field-search").value="area"; control("field-search").dispatchEvent(new Event("input"));
  control("select-matching").click();
  assert.deepEqual(control("plots").children.map(card=>card.getAttribute("data-field")),["year","areaForest","areaWetland"]);
  const before=compareChart(doc,"areaForest").getAttribute("viewBox");
  const height=compareCard(doc,"areaWetland").querySelectorAll("input").find(input=>input.type==="range");
  height.value="410"; height.dispatchEvent(new Event("input"));
  const wetland=compareChart(doc,"areaWetland").getAttribute("viewBox");
  assert.match(wetland,/ 410$/); assert.equal(compareChart(doc,"areaForest").getAttribute("viewBox"),before);
  shortWindow.matches = true;
  shortWindow.dispatchEvent(new Event("change"));
  const compact = compareChart(doc,"areaForest").getAttribute("viewBox");
  assert.match(compact,/ 224$/, "the default plot fits the short dock");
  assert.equal(compareCard(doc,"areaForest").querySelectorAll("input").find(input=>input.type==="range").value,"224");
  assert.equal(compareChart(doc,"areaWetland").getAttribute("viewBox"),wetland);
  control("values-button").click();
  control("table-body").children[0].querySelector("button").focus();
  shortWindow.matches = false;
  shortWindow.dispatchEvent(new Event("change"));
  assert.ok(control("table-body").contains(doc.activeElement), "resizing keeps focus on the feature in the table");
  control("plot-button").click();
  assert.equal(compareChart(doc,"areaForest").getAttribute("viewBox"),before);
  assert.equal(compareChart(doc,"areaWetland").getAttribute("viewBox"),wetland);
  shortWindow.matches = true;
  shortWindow.dispatchEvent(new Event("change"));
  setComparisonY(doc,"areaForest"); setComparisonY(doc,"areaForest","areaWetland");
  assert.equal(compareChart(doc,"areaWetland").getAttribute("viewBox"),wetland);
  compareCard(doc,"areaWetland").querySelectorAll("button").find(b=>b.textContent==="Reset height").click();
  assert.equal(compareChart(doc,"areaWetland").getAttribute("viewBox"),compact);
  shortWindow.matches = false;
  shortWindow.dispatchEvent(new Event("change"));
  assert.equal(compareChart(doc,"areaWetland").getAttribute("viewBox"),before);
  controller.destroy();
});

test("every returned feature has a table row and retains its own plotted position", () => {
  const sample = observations();
  const ascending = buildVectorFeatureComparison(sample, {
    xField: null, yFields: ["score"], direction: "ascending",
  });
  assert.deepEqual(ascending.plots[0].points.map(p => [p.observation.sourceId, p.observation.layerLabel, p.yValue]), [
    ["catalog|risk-10","risk-10.shp",8], ["catalog|risk-2","risk-2.shp",3],
    ["catalog|risk-2","risk-2.shp",5], ["catalog|risk-11","risk-11.shp",null],
  ]);
  const descending = buildVectorFeatureComparison(sample, {xField:"year",yFields:["score"],direction:"descending"});
  assert.deepEqual(descending.plots[0].points.map(p => [p.xValue,p.yValue]), [[2010,8],[2002,3],[2002,5]]);
  assert.equal(descending.rows.at(-1).observation.featureId, "risk.11a");
  assert.equal(descending.rows.at(-1).xValue, null);
});

test("mixed scalar X values sort naturally, keep tied features, and retain a missing measurement", () => {
  for (const values of [
    [-10,-2,"-5"],[-10,"-5",-2],[-2,-10,"-5"],[-2,"-5",-10],["-5",-10,-2],["-5",-2,-10],
  ]) {
    const sample = values.map((x,i) => ({...observations()[0],featureId:i,properties:{x,y:1}}));
    sample.push({...sample[0],featureId:"missing",properties:{x:"omitted",y:null}});
    for (const direction of ["ascending","descending"]) {
      const {rows,plots,xScale} = buildVectorFeatureComparison(sample,{xField:"x",yFields:["y"],direction});
      assert.equal(xScale,"ordinal");
      assert.deepEqual(plots[0].points.filter(p => p.yValue !== null).map(p => p.xValue),
        direction === "ascending" ? [-2,"-5",-10] : [-10,"-5",-2]);
      assert.equal(rows.length,4);
      assert.equal(plots[0].finiteCount,3);
    }
  }
  const sample = [2,"2",false,true].map((x,featureId) => ({...observations()[0],featureId,properties:{x,y:1}}));
  for (const direction of ["ascending","descending"]) {
    const {rows} = buildVectorFeatureComparison(sample,{xField:"x",yFields:["y"],direction});
    const equal = rows.filter(r=>r.xLabel==="2");
    assert.deepEqual(equal.map(r=>r.observation.featureId),[0,1]);
    assert.deepEqual(equal.map(r=>r.xValue),[2,"2"]);
    assert.deepEqual(rows.filter(r=>typeof r.xValue==="boolean").map(r=>r.xLabel),
      direction==="ascending"?["False","True"]:["True","False"]);
  }
});

test("mixed scalar points and Values retain natural order and feature identity", () => {
  const {controller,documentContext:doc}=fixture();
  controller.setSample({state:"ready",message:"Ready",observations:[-10,-2,"-5"].map((x,featureId)=>
    ({...observations()[0],featureId,properties:{x,y:1}}))});
  controller.open();
  chooseComparisonField(doc,"x","x"); setComparisonY(doc,"y");
  assert.equal(compareControl(doc,"connected").disabled,true);
  assert.deepEqual(compareChart(doc).querySelectorAll(".series-chart-point").map(m=>m.getAttribute("data-source-index")),["1","2","0"]);
  compareControl(doc,"values-button").click();
  assert.deepEqual(compareControl(doc,"table-body").children.map(row=>displayedText(row.children[1])),["-2","-5","-10"]);
  controller.destroy();
});

test("series presentation identifies a measure and all inspected source layers", () => {
  assert.deepEqual(vectorTimeSeriesPresentation(observations(),["score"]),{
    label:"score · 4 features", title:"score · 4 features · risk-10.shp, risk-2.shp, risk-11.shp",
    heading:"Features at map click", context:"risk-10.shp, risk-2.shp, risk-11.shp",
  });
  assert.equal(vectorTimeSeriesPresentation([],["score"]),null);
});

test("comparison retains unavailable chosen fields and clears obsolete charts for the new sample", () => {
  const {controller,documentContext:doc,visibility}=fixture(),c=name=>compareControl(doc,name);
  controller.setSample({state:"ready",observations:observations(),message:"4 features found."});
  controller.open();
  assert.match(compareChart(doc).getAttribute("aria-label"),/score by Feature order/);
  assert.match(displayedText(compareCard(doc)),/3 of 4 features plotted/);
  chooseComparisonField(doc,"x","year"); setComparisonY(doc,"score");
  c("values-button").click();
  controller.setSample({state:"ready",observations:[{...observations()[0],layerLabel:"later.shp",properties:{other:4}}],message:"1 feature found."});
  assert.equal(c("x-button").textContent,"year"); assert.equal(c("fields-button").textContent,"score");
  assert.equal(c("values").hidden,false);
  assert.deepEqual(c("table-body").children[0].children.map(displayedText),["risk.10a","No value","No value"]);
  c("plot-button").click();
  assert.match(displayedText(compareCard(doc)),/No selected features have values for both axes/);
  assert.equal(c("source").textContent,"later.shp");
  assert.equal(c("count").textContent,"1 selected feature");
  assert.deepEqual(visibility,[{visible:true,moveFocus:false}]);
  controller.destroy();
});

test("categorical and numeric X fields use proportional spacing, with gaps only for missing numeric Y", () => {
  const {controller,documentContext:doc}=fixture(), c=name=>compareControl(doc,name);
  const rows=observations().map((item,i)=>({...item,properties:{x:[12,14,25,48][i],y:[42,68,null,31][i]}}));
  controller.setSample({state:"ready",message:"Ready",observations:rows}); controller.open();
  setComparisonY(doc,"y");
  assert.equal(c("points").getAttribute("aria-pressed"),"true");
  assert.equal(c("connected").disabled,true);
  const centers=()=>compareChart(doc).querySelectorAll(".series-chart-point").map(m=>Number(m.getAttribute("cx")));
  const a=centers(); assert.ok(Math.abs((a[2]-a[1])/(a[1]-a[0])-2)<1e-10);
  chooseComparisonField(doc,"x","x"); const b=centers();
  assert.ok(Math.abs((b[2]-b[1])/(b[1]-b[0])-17)<1e-10);
  c("connected").click(); assert.equal(c("connected").getAttribute("aria-pressed"),"true");
  assert.equal((compareChart(doc).querySelector(".series-chart-line").getAttribute("d").match(/M/g)??[]).length,2);
  c("points").click(); assert.equal(compareChart(doc).querySelector(".series-chart-line"),null);
  controller.destroy();
});

test("loading and invalidation retain settings without stale charts or Values rows", () => {
  const {controller,documentContext:doc}=fixture(),c=name=>compareControl(doc,name);
  controller.open(); c("values-button").click();
  controller.setSample({state:"interrupted",observations:observations().slice(0,2),
    message:"Inspection stopped before all layers were inspected.",failedLayers:1});
  assert.match(c("status").textContent,/stopped before all layers/);
  assert.match(c("status").textContent,/1 layer could not be inspected/);
  assert.equal(c("table-body").children.length,2);
  controller.setSample({state:"ready",observations:observations(),message:"Ready"});
  controller.setSample({state:"invalidated",observations:[],message:"Visible vector layers changed. Click the map to sample again."});
  assert.equal(c("plots").children.length,0);
  assert.equal(c("table-body").children.length,0);
  assert.equal(c("status").textContent,"Visible vector layers changed. Click the map to sample again.");
  assert.deepEqual(controller.settings.yFields,["score"]);
  controller.destroy();
});

test("chart points identify observations and request zoom only through the main-map action", async () => {
  const {controller,documentContext:doc,zoomRequests,visibility}=fixture(),c=name=>compareControl(doc,name);
  const rows=observations();controller.setSample({state:"ready",observations:rows,message:"Ready"}); controller.open();
  chooseComparisonField(doc,"x","year");
  const points=compareChart(doc).querySelectorAll(".series-chart-point");
  points[0].click();
  assert.deepEqual(zoomRequests,[],"Selecting a point keeps the main map in place");
  assert.equal(c("label-button").textContent,"risk.2a");
  assert.equal(points[0].getAttribute("aria-pressed"),"true");
  assert.equal(c("selection").hidden,false);
  const zoom=doc.querySelector("#zoom-vector-time-series-feature");
  zoom.click(); await nextTurn();
  assert.deepEqual(zoomRequests,[rows[1].focus]);
  const keyboard=new Event("keydown",{cancelable:true});
  Object.defineProperty(keyboard,"key",{value:"Enter"}); points[2].dispatchEvent(keyboard);
  assert.equal(keyboard.defaultPrevented,true);
  assert.equal(c("label-button").textContent,"risk.10a");
  assert.deepEqual(zoomRequests,[rows[1].focus]);
  zoom.click(); await nextTurn();
  assert.deepEqual(zoomRequests,[rows[1].focus,rows[0].focus]);
  assert.deepEqual(visibility,[{visible:true,moveFocus:false}]);
  controller.destroy();
});

test("a missing feature location is reported beside the reading and another feature can zoom", async () => {
  const {controller,documentContext:doc,zoomRequests}=fixture(featureFocus=>featureFocus.bounds!==null);
  const rows=observations();controller.setSample({state:"ready",observations:rows,message:"Ready"}); controller.open();
  chooseComparisonField(doc,"x","year");
  const marks=compareChart(doc).querySelectorAll(".series-chart-point"), c=n=>compareControl(doc,n);
  const zoom=doc.querySelector("#zoom-vector-time-series-feature");
  marks[0].click();zoom.click();await nextTurn();
  assert.equal(marks[0].getAttribute("aria-pressed"),"true");
  assert.match(c("selection-text").textContent,/Feature location is unavailable/);
  marks[2].click();assert.equal(c("selection-text").textContent,"");
  assert.equal(c("label-button").textContent,"risk.10a"); zoom.click();await nextTurn();
  assert.deepEqual(zoomRequests,[rows[1].focus,rows[0].focus]);
  controller.setSample({state:"empty",observations:[],message:"No features found."});
  assert.equal(c("selection").hidden,true);
  controller.destroy();
});

test("a slow previous zoom cannot label the next feature as still being located", async t => {
  t.mock.timers.enable({apis: ["setTimeout"]});
  let finish;
  const {controller,documentContext:doc} = fixture(() => new Promise(resolve => { finish = resolve; }));
  try {
    controller.setSample({state:"ready",observations:observations(),message:"Ready"});
    controller.open();
    chooseComparisonField(doc,"x","year");
    const points = compareChart(doc).querySelectorAll(".series-chart-point");
    points[0].click();
    doc.querySelector("#zoom-vector-time-series-feature").click();
    points[2].click();
    await nextTurn();
    t.mock.timers.tick(220);
    await nextTurn();
    assert.equal(compareControl(doc,"selection-text").textContent, "");
  } finally {
    finish?.(false);
    await nextTurn();
    controller.destroy();
  }
});

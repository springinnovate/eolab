import assert from "node:assert/strict";
import test from "node:test";

import {
  formatVectorFeatureAttribute,
  vectorFeatureAttributes,
  vectorInspectionObservation,
  VectorFeatureInspectorController,
} from "../../src/vector/feature-inspector.js";
import { FakeRasterControlDocument } from "../../test-support/raster/fake-controls-document.js";
import { PointInspectionView } from "../../src/point-inspection-view.js";
import { normalizeVectorStyle } from "../../src/vector/style.js";
import { drawingSelectionTarget } from "../../src/annotations/selection.js";
import { EMPTY_VECTOR_FILTER } from "../../src/vector/filter.js";

const POLYGON_STYLE = normalizeVectorStyle({ geometryKind: "polygon", fillColor: "#228b22", fillOpacity: 0.6,
  strokeColor: "#000000", strokeOpacity: 1, strokeWidth: 1 });

/** Deliver Escape to the fake document with the control where the key was pressed.
 * @param {FakeRasterControlDocument} documentContext Document with the delegated keyboard listener.
 * @param {EventTarget} origin Original keyboard event target.
 * @return {Event} Dispatched event for checking whether dismissal handled it.
 */
function pressEscape(documentContext, origin) {
  const event = new Event("keydown", { bubbles: true, cancelable: true });
  Object.defineProperties(event, { key: { value: "Escape" }, target: { value: origin } });
  documentContext.dispatchEvent(event);
  return event;
}

test("a drawing lasso retains the entire original ring and its editor ID for area consumers", async t => {
  const h = createFixture(assert.fail);
  t.after(() => h.controller.destroy());
  const west = {id: "west", name: "Included", note: "", vertices: [[1, 1], [4, 1], [1, 4]]};
  const east = {id: "east", name: "Outside", note: "", vertices: [[6, 1], [8, 1], [6, 3]]};
  const drawn = drawingSelectionTarget({key: "sites", label: "Sites", polygons: [west, east], filter: EMPTY_VECTOR_FILTER},
    {kind: "localVector", key: "sites", filter: EMPTY_VECTOR_FILTER}, async (layer, predicate, signal) => {
      assert.deepEqual(layer.polygons, [west, east]);
      assert.deepEqual(predicate.lasso, lassoPolygon);
      assert.equal(signal.aborted, false);
      return [west.id];
    });
  h.selectionTargets.splice(0, h.selectionTargets.length, {...drawn, visible: false});
  await h.controller.inspectSelection(h.selectionTargets[0], lassoPolygon, new AbortController().signal);
  const sample = h.sampleChanges.at(-1);
  assert.deepEqual(sample.observations.map(row => [row.featureId, row.focus.bounds]), [["west", [1, 1, 4, 4]]]);
  const [selected] = drawn.features(sample.selection.featureIds);
  assert.deepEqual(selected.geometry.coordinates, [[...west.vertices, west.vertices[0]]]);
  assert.deepEqual(h.displays.at(-1).geometry.features.map(feature => feature.id), ["west"]);
});

test("renaming a layer updates inspected feature labels without another query", async t => {
  let reads = 0;
  const h = createFixture(async () => {
    reads++;
    return { ok: true, json: async () => ({ type: "FeatureCollection", features: [{
      type: "Feature", id: "parcels.1", geometry: null, properties: { name: "Habitat" },
    }] }) };
  });
  await h.controller.inspect(inspectionEvent(12, 24));
  const previousReads = reads;
  const currentChanges = t.mock.method(h.controller, "onCurrentObservationChange");
  h.targets[0] = { ...h.targets[0], label: "Workshop habitats" };
  h.controller.syncVisibleLayers();
  assert.equal(h.documentContext.querySelector("#vector-feature-layer").textContent, "Workshop habitats");
  assert.equal(reads, previousReads);
  assert.equal(h.controller.results[0].target.sourceId, "catalog|parcels");
  const visibleHighlight = h.wmsHighlights.at(-1);
  h.documentContext.querySelector("#close-vector-inspector").click();
  assert.equal(h.removedLayers.at(-1), visibleHighlight);
  const highlightCount = h.wmsHighlights.length;
  h.targets[0] = { ...h.targets[0], label: "Renamed after dismissal" };
  h.controller.syncVisibleLayers();
  assert.equal(h.wmsHighlights.length, highlightCount, "a label edit must not draw a dismissed highlight");
  assert.equal(h.currentObservationChanges.at(-1).layerLabel, "Renamed after dismissal");
  assert.equal(h.sampleChanges.at(-1).observations[0].layerLabel, "Renamed after dismissal");
  assert.equal(h.sampleChangeKinds.at(-1), "labels");
  assert.equal(currentChanges.mock.calls.at(-1).arguments[2], "labels");
  assert.equal(reads, previousReads);
  h.controller.destroy();
});

/**
 * Create an inspector with a controllable map and recorded UI callbacks.
 *
 * @param {typeof fetch} fetchImplementation Stub for feature-info responses.
 * @param {Object} [options] Test clock options.
 * @param {function():number} [options.now] Monotonic test clock.
 * @param {(key:string)=>import("../../src/vector/feature-field-display.js").FeatureFieldDisplay|null}
 * [options.getFieldDisplay] Current view's fields and display settings.
 * @return {Object} Inspector, map, targets, and recorded UI changes.
 */
function createFixture(fetchImplementation, { now = () => 0, getFieldDisplay = () => null } = {}) {
  const documentContext = new FakeRasterControlDocument();
  const documentEvents = new EventTarget();
  documentContext.addEventListener = documentEvents.addEventListener.bind(documentEvents);
  documentContext.removeEventListener = documentEvents.removeEventListener.bind(documentEvents);
  documentContext.dispatchEvent = documentEvents.dispatchEvent.bind(documentEvents);
  documentContext.querySelector("#vector-feature-inspector").hidden = true;
  documentContext.querySelector("#vector-feature-result").hidden = true;
  documentContext.querySelector("#open-vector-time-series").disabled = true;
  documentContext.querySelector("#open-vector-feature-profile").disabled = true;
  const targets = [
    {
      sourceId: "catalog|parcels",
      label: "Parcels",
      bbox: [0, 0, 10, 10],
      publication: { layerName: "eolab:parcels", styleName: "vector-polygon", style: POLYGON_STYLE },
      geometryKind: "polygon",
      propertyNames: ["name", "rank"],
      primaryGeometry: "geometry",
    },
  ];
  const selectionTargets = [{ key: "catalog|parcels", label: "Parcels", visible: true,
    selection: {collectionId: "vectors", itemId: "parcels", assetKey: "data", layerName: "parcels", filter: {}} }];
  const displays = [];
  const handlers = new Map();
  const removedLayers = [];
  const attachedLayers = new Set();
  const mapContainer = documentContext.createElement();
  const leafletMap = {
    options: { crs: {
      code: "EPSG:4326",
      project: ({ lat, lng }) => ({ x: lng, y: lat }),
      unproject: ({ x, y }) => ({ lng: x, lat: y }),
      scale: () => 1,
      transformation: { untransform: ({ x, y }) => ({ x: x / 80, y: 10 - y / 60 }) },
    } },
    getZoom: () => 0,
    getPixelBounds: () => ({ min: { x: 0, y: 0 }, max: { x: 800, y: 600 } }),
    getSize: () => ({ x: 800, y: 600 }),
    getBounds: () => ({
      getSouthWest: () => ({ lat: 0, lng: 0 }),
      getNorthEast: () => ({ lat: 10, lng: 10 }),
    }),
    getContainer: () => mapContainer,
    on(type, handler) { handlers.set(type, handler); },
    off(type, handler) {
      if (handlers.get(type) === handler) handlers.delete(type);
    },
    hasLayer: layer => attachedLayers.has(layer),
    removeLayer(layer) { attachedLayers.delete(layer); removedLayers.push(layer); },
    latLngToContainerPoint: () => ({ x: 10, y: 20 }),
  };
  const highlights = [];
  const wmsHighlights = [];
  const leaflet = {
    tileLayer: {
      wms(url, options) {
        const handlers = new Map();
        return {
          url,
          options,
          on(type, handler) { handlers.set(type, handler); return this; },
          addTo(map) {
            this.map = map;
            this.handlers = handlers;
            attachedLayers.add(this);
            wmsHighlights.push(this);
            return this;
          },
        };
      },
    },
    geoJSON(feature, options) {
      const layer = {
        feature,
        options,
        bindTooltip(label) { this.label = label.textContent; },
        /** Keep the focused overlay last in the fake map's draw order. @return {void} */
        bringToFront() { attachedLayers.delete(this); attachedLayers.add(this); },
        addTo(map) { this.map = map; attachedLayers.add(this); highlights.push(this); return this; },
      };
      return layer;
    },
    circleMarker(latlng, options) { return { latlng, options }; },
  };
  const inspectionChanges = [];
  const sampleChanges = [];
  const sampleChangeKinds = [];
  const selectionNavigation = [];
  let selectionHistory;
  const currentObservationChanges = [];
  const currentNavigationChanges = [];
  let featureProfileRequests = 0;
  let timeSeriesRequests = 0;
  const styleRequests = [];
  const featureZoomRequests = [];
  const controller = new VectorFeatureInspectorController({
    leaflet,
    leafletMap,
    getVisibleTargets: () => targets,
    getSelectionTargets: () => selectionTargets,
    onSelectionDisplayChange: display => displays.push(display),
    getFieldDisplay,
    wmsUrl: "/geoserver/eolab/wms",
    onInspectionChange: (visible) => {
      inspectionChanges.push(visible);
      documentContext.querySelector("#vector-feature-inspector").hidden = !visible;
    },
    onSampleChange: (sample, kind) => { sampleChanges.push(sample); sampleChangeKinds.push(kind); },
    onSelectionNavigationChange: navigation => {
      const {canPrevious, canNext} = navigation;
      selectionNavigation.push({canPrevious, canNext});
      selectionHistory = navigation;
    },
    onCurrentObservationChange: (observation, navigation) => {
      currentObservationChanges.push(observation);
      currentNavigationChanges.push(navigation);
    },
    onFeatureProfileRequested: () => { featureProfileRequests += 1; },
    onTimeSeriesRequested: () => { timeSeriesRequests += 1; },
    onStyleRequested: (sourceId) => styleRequests.push(sourceId),
    onLayerZoomRequested: () => true,
    onFeatureZoomRequested: (focus) => {
      featureZoomRequests.push(focus);
      return true;
    },
    documentContext,
    fetchImplementation,
    now,
  });
  return {
    controller,
    leafletMap,
    documentContext,
    targets,
    selectionTargets,
    displays,
    handlers,
    highlights,
    wmsHighlights,
    removedLayers,
    inspectionChanges,
    sampleChanges,
    sampleChangeKinds,
    selectionNavigation,
    get selectionHistory() { return selectionHistory; },
    currentObservationChanges,
    currentNavigationChanges,
    get featureProfileRequests() { return featureProfileRequests; },
    get timeSeriesRequests() { return timeSeriesRequests; },
    styleRequests,
    featureZoomRequests,
    mapContainer,
  };
}

test("the Feature inspector previews names and actual values before formatting the selected view", async () => {
  const fixtureValues = {area_ha: 1234.56, annual_cost: -18450, count: 0, missing: null, code: "001", ratio: 1.23456789};
  let reads = 0;
  let formats = {};
  const fields = Object.keys(fixtureValues);
  const numericFields = fields.filter(name => name !== "code");
  const h = createFixture(async () => {
    reads += 1;
    return {ok: true, json: async () => ({type: "FeatureCollection", features: [
      {type: "Feature", id: "parcels.1", geometry: null, properties: fixtureValues},
      {type: "Feature", id: "parcels.2", geometry: null, properties: {area_ha: 3}},
    ]})};
  }, {getFieldDisplay: key => {
    assert.equal(key, "catalog|parcels");
    return {label: "Parcels", fields, numericFields, formats, apply: next => { formats = next; return true; }};
  }});
  const control = selector => h.documentContext.querySelector(selector);
  const attributeValues = () => control("#vector-feature-attributes").children
    .filter(element => element.tagName === "dd").map(element => element.textContent);
  const attributeNames = () => control("#vector-feature-attributes").children
    .filter(element => element.tagName === "dt").map(element => element.textContent);
  const file = control("#import-vector-field-formats");
  const rows = control("#vector-field-format-rows");
  const apply = control("#apply-vector-field-formats");
  const status = control("#vector-field-format-status");
  const unchanged = control("#vector-field-format-unchanged");
  const showAll = control("#vector-field-format-all");
  const area = new Intl.NumberFormat(undefined, {minimumFractionDigits: 1, maximumFractionDigits: 1}).format(1234.56) + " ha";
  const cost = new Intl.NumberFormat(undefined, {style: "currency", currency: "USD"}).format(-18450);
  const input = "field,display_name,format,decimals,unit,currency\narea_ha,Habitat area,number,1,ha,\nannual_cost,Annual cost,currency,,,USD\ncount,,number,0,sites,\nmissing,,number,1,ha,\ncode,<b>Site code</b>,,,,\nratio,Ratio,,,,";
  await h.controller.inspect(inspectionEvent(12, 24));
  assert.equal(control("#vector-feature-field-display").hidden, false);
  control("#vector-feature-field-display").click();
  assert.ok(attributeValues().includes("1234.56"));
  file.files = [new File([input], "field-display.csv")];
  file.dispatchEvent(new Event("change"));
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(rows.children.map(row => row.children.map(cell => cell.textContent)), [
    ["area_ha", "area_ha", "Habitat area", "1234.56", area],
    ["annual_cost", "annual_cost", "Annual cost", "-18450", cost],
    ["count", "count", "count", "0", "0 sites"],
    ["missing", "missing", "missing", "No value", "No value"],
    ["code", "code", "<b>Site code</b>", "001", "001"],
    ["ratio", "ratio", "Ratio", "1.23456789", "1.23456789"],
  ]);
  assert.equal(rows.children[3].children[4].children[0]?.textContent, "Number, 1 decimal place, ha");
  assert.deepEqual(rows.children.map(row => row.children.filter(cell => cell.classList.contains("is-changed"))
    .map(cell => cell.textContent)), [
    ["Habitat area", area], ["Annual cost", cost], ["0 sites"], ["No value"], ["<b>Site code</b>"], ["Ratio"],
  ], "Only proposed changes get emphasis, even when a missing value hides a format change");
  assert.deepEqual(formats, {});
  assert.ok(attributeValues().includes("1234.56"));
  assert.deepEqual(attributeNames().slice(1), fields);

  apply.dispatchEvent(new Event("click"));
  assert.deepEqual(attributeValues().slice(1), [area, cost, "0 sites", "No value", "001", "1.23456789"]);
  assert.deepEqual(attributeNames().slice(1), ["Habitat area", "Annual cost", "count", "missing", "<b>Site code</b>", "Ratio"]);
  assert.equal(status.textContent, "Field formats applied.");
  assert.equal(reads, 1);
  const observed = h.currentObservationChanges.at(-1);
  assert.equal(observed.properties.area_ha, 1234.56);
  assert.equal(observed.properties.annual_cost, -18450);
  assert.equal(observed.properties.count, 0);
  assert.deepEqual(observed.properties, fixtureValues);

  const oneEdit = input.replace("Ratio", "Response ratio");
  file.files = [new File([oneEdit], "single-change.csv")];
  file.dispatchEvent(new Event("change"));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(status.textContent, "1 field will change.");
  assert.deepEqual(rows.children.map(row => row.children[0].textContent), ["ratio"]);
  assert.equal(unchanged.hidden, true);
  showAll.checked = true;
  showAll.dispatchEvent(new Event("change"));
  assert.equal(unchanged.hidden, false);
  assert.deepEqual(unchanged.children.map(row => row.children[0].textContent), fields.slice(0, -1));
  control("#cancel-vector-field-formats").click();
  assert.equal(unchanged.children.length, 0);
  assert.equal(formats.ratio.displayName, "Ratio");

  file.files = [new File(["field,display_name,format,decimals,unit,currency\narea_ha,,number,1,ha,"], "reset-names.csv")];
  file.dispatchEvent(new Event("change"));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(status.textContent, "6 fields will change. 5 will return to defaults.");
  assert.equal(rows.children[1].children[2].children[0]?.textContent, "Returns to defaults");
  assert.equal(showAll.checked, false);
  assert.deepEqual(rows.children[0].children.map(cell => cell.textContent),
    ["area_ha", "Habitat area", "area_ha", area, area]);
  control("#cancel-vector-field-formats").dispatchEvent(new Event("click"));
  assert.equal(attributeNames()[1], "Habitat area");
  file.files = [new File(["field,display_name,format,decimals,unit,currency\narea_ha,,number,1,ha,"], "reset-names.csv")];
  file.dispatchEvent(new Event("change"));
  await new Promise(resolve => setImmediate(resolve));
  apply.dispatchEvent(new Event("click"));
  assert.deepEqual(attributeNames().slice(1), fields);
  assert.equal(attributeValues()[1], area);
  assert.deepEqual(formats, {area_ha: {format: "number", decimals: 1, unit: "ha"}});

  file.files = [new File(["field,display_name,format,decimals,unit,currency\narea_ha,,number,1,ha,"], "no-change.csv")];
  file.dispatchEvent(new Event("change"));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(status.textContent, "No field settings will change.");
  assert.equal(unchanged.hidden, false);
  assert.deepEqual(unchanged.children.map(row => row.children[0].textContent), fields);

  file.files = [new File(["field,display_name,format,decimals,unit,currency\narea_ha,,,,,"], "defaults.csv")];
  file.dispatchEvent(new Event("change"));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(status.textContent, "1 field will return to defaults.");
  assert.deepEqual(rows.children.map(row => row.children[0].textContent), ["area_ha"]);

  const pending = Promise.withResolvers();
  file.files = [{size: input.length, arrayBuffer: () => pending.promise}];
  file.dispatchEvent(new Event("change"));
  h.controller.navigateResult("next");
  pending.resolve(await new Blob([input]).arrayBuffer());
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(control("#vector-field-format-preview").hidden, true);
  assert.equal(control("#vector-field-format-actions").hidden, true);
  assert.equal(status.textContent, "");
  h.controller.destroy();
});

function inspectionEvent(x, y, longitude = 5, latitude = 5) {
  return {
    latlng: { lng: longitude, lat: latitude },
    containerPoint: { x, y },
  };
}

const lassoPolygon = {type: "Polygon", coordinates: [[[0, 0], [8, 0], [8, 8], [0, 0]]]};

test("a point layer opens just its own attributes and plots, and the neighboring hit remains available", async () => {
  const requested = [];
  const delayed = [];
  let holdReads = false;
  const h = createFixture(async (_url, {body}) => {
    const layer = body.get("layers");
    requested.push(layer);
    const names = layer === "eolab:parcels" ? ["North", "South"] : ["Creek"];
    if (holdReads) await new Promise(resolve => delayed.push(resolve));
    return {ok: true, json: async () => ({type: "FeatureCollection", features: names.map((name, index) => ({
      type: "Feature", id: layer + "." + (index + 1), geometry: null, properties: {name, rank: index + 3},
    }))})};
  }, {getFieldDisplay: key => key === "catalog|parcels" ? {
    fields: ["name", "rank"], formats: {name: {displayName: "Parcel"}, rank: {displayName: "Parcel"}},
  } : null});
  h.targets.push({...h.targets[0], sourceId: "streams", label: "Streams",
    publication: {...h.targets[0].publication, layerName: "eolab:streams"}});
  const position = {lng: 5, lat: 5};
  await h.controller.inspect(inspectionEvent(10, 20));
  assert.equal(h.sampleChanges.at(-1).observations.length, 3);
  assert.equal(h.controller.selectPointLayer("streams", position), true);
  assert.equal(h.sampleChanges.at(-1).sourceId, "streams");
  assert.deepEqual(h.sampleChanges.at(-1).observations.map(row => row.properties.name), ["Creek"]);
  assert.equal(h.documentContext.querySelector("#vector-feature-position").textContent, "1 of 1");
  assert.equal(h.documentContext.querySelector("#open-vector-time-series").disabled, true);
  assert.equal(h.controller.selectPointLayer("catalog|parcels", {lng: 6, lat: 5}), false);
  assert.equal(h.controller.selectPointLayer("catalog|parcels", position), true);
  assert.deepEqual(h.sampleChanges.at(-1).observations.map(row => row.properties.name), ["North", "South"]);
  assert.deepEqual(h.documentContext.querySelector("#vector-feature-attributes").children.slice(2).map(cell => cell.textContent),
    ["Parcel (name)", "North", "Parcel (rank)", "3"]);
  assert.equal(h.documentContext.querySelector("#open-vector-time-series").disabled, false);
  assert.equal(requested.length, 2);
  const original = h.sampleChanges.at(-1), points = [];
  holdReads = true;
  const background = {onPointSample: sample => points.push(sample), keepSelection: true};
  const older = h.controller.inspect(inspectionEvent(30, 40, 4, 3), background);
  const newer = h.controller.inspect(inspectionEvent(50, 60, 6, 7), background);
  assert.equal(h.sampleChanges.at(-1), original, "Starting another point must keep the selected parcel values");
  h.targets[1] = {...h.targets[1], label: "Pending streams"};
  h.controller.syncVisibleLayers();
  delayed.pop()();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(points.at(-1).state, "loading");
  assert.equal(points.at(-1).observations[0].layerLabel, "Pending streams");
  assert.deepEqual(h.controller.pointAttributes("streams", {lng: 6, lat: 7}, 0), [
    {name: "name", value: "Creek"}, {name: "rank", value: "3"}, {name: "Feature ID", value: "eolab:streams.1"},
  ]);
  assert.equal(h.controller.selectPointLayer("streams", {lng: 6, lat: 7}), false);
  h.targets[1] = {...h.targets[1], label: "Wetland streams"};
  h.controller.syncVisibleLayers();
  assert.equal(points.at(-1).state, "loading");
  assert.equal(points.at(-1).observations[0].layerLabel, "Wetland streams");
  delayed.pop()();
  await newer;
  assert.deepEqual(points.at(-1).position, {lng: 6, lat: 7});
  assert.equal(points.at(-1).observations.length, 3);
  assert.equal(points.at(-1).observations[2].layerLabel, "Wetland streams");
  assert.deepEqual(h.controller.pointAttributes("catalog|parcels", {lng: 6, lat: 7}, 0).slice(0, 2), [
    {name: "Parcel (name)", value: "North"}, {name: "Parcel (rank)", value: "3"},
  ]);
  assert.deepEqual(h.currentObservationChanges.at(-1).properties.name, "North");
  delayed.forEach(finish => finish());
  await older;
  assert.equal(h.sampleChanges.at(-1), original);
  assert.equal(h.controller.selectPointLayer("streams", {lng: 4, lat: 3}), false);
  assert.equal(h.controller.selectPointLayer("streams", {lng: 6, lat: 7}), true);
  assert.equal(h.currentObservationChanges.at(-1).properties.name, "Creek");
  assert.equal(h.currentObservationChanges.at(-1).layerLabel, "Wetland streams");
  holdReads = false;
  const selected = h.sampleChanges.at(-1), previous = h.wmsHighlights.at(-1);
  await h.controller.inspect(inspectionEvent(1, 2, 3, 4), {onPointSample: sample => points.push(sample)});
  assert.equal(h.removedLayers.at(-1), previous);
  assert.equal(h.wmsHighlights.at(-1).options.featureid, "eolab:parcels.1");
  assert.equal(h.sampleChanges.at(-1), selected);
  h.controller.clearSelection();
  assert.equal(h.controller.selectPointLayer("streams", position), false);
  assert.deepEqual(h.controller.pointAttributes("streams", {lng: 3, lat: 4}, 0), []);
});

test("choose a line at a junction and inspect another location without replacing deliberate selections", async t => {
  const h = createFixture(async (_url, {body}) => {
    const names = {10: ["Red", "Blue"], 20: ["Green"]}[body.get("x")] ?? [];
    return Response.json({type: "FeatureCollection", features: names.map(name => ({
      type: "Feature", id: "roads." + name, geometry: null, properties: {name},
    }))});
  });
  t.after(() => h.controller.destroy());
  h.targets[0] = {...h.targets[0], geometryKind: "line", label: "Roads", sourceId: "roads",
    publication: {layerName: "eolab:roads", styleName: "vector-line", style: normalizeVectorStyle({
      geometryKind: "line", strokeColor: "#2b83ba", strokeWidth: 2, strokeOpacity: 1,
    })}};
  const page = new PointInspectionView(h.documentContext, {
    openFeatures: (key, position, index) => h.controller.selectPointLayer(key, position, index),
    previewFeature: (key, position, index) => h.controller.previewPointFeature(key, position, index),
    getAttributes: (key, position, index) => h.controller.pointAttributes(key, position, index),
  });
  page.setAvailability({featurePicking: true});
  const inspect = x => {
    const event = inspectionEvent(x, 20, x / 10, 5);
    page.begin(event.latlng, true);
    return h.controller.inspect(event, {onPointSample: (sample, options) => page.setFeatureSample(sample, options)});
  };
  await inspect(10);
  assert.equal(h.wmsHighlights.at(-1).options.featureid, "roads.Red");
  const rows = h.documentContext.querySelector("#point-feature-results").children;
  const first = rows[0].querySelector("button");
  assert.deepEqual(rows.map(row => row.children[0].children[0].textContent), ["Red", "Blue"]);
  assert.match(first.getAttribute("aria-label"), /Closest/);
  assert.equal(h.documentContext.querySelector("#point-feature-name").textContent, "Red");
  assert.equal(h.documentContext.querySelector("#point-feature-attributes").children.at(-1).textContent, "roads.Red");
  rows[1].querySelector("button").click();
  assert.equal(h.wmsHighlights.at(-1).options.featureid, "roads.Blue");
  h.documentContext.querySelector("#point-analyze-layer").click();
  assert.equal(h.currentObservationChanges.at(-1).featureId, "roads.Blue");
  const highlightCount = h.wmsHighlights.length;
  h.targets[0] = {...h.targets[0], label: "Town roads"};
  h.controller.syncVisibleLayers();
  assert.equal(h.documentContext.querySelector("#point-feature-layer").textContent, "Town roads");
  assert.equal(h.documentContext.querySelector("#point-feature-name").textContent, "Blue");
  assert.equal(h.documentContext.querySelector("#point-analyze-layer").getAttribute("aria-label"), "Analyze 2 features in this layer · Town roads");
  assert.match(h.documentContext.querySelector("#point-feature-results").children[0].querySelector("button").getAttribute("aria-label"), /Closest · Town roads/);
  assert.equal(h.wmsHighlights.length, highlightCount);
  const selected = h.sampleChanges.at(-1);
  await inspect(20);
  assert.equal(h.wmsHighlights.at(-1).options.featureid, "roads.Green");
  assert.equal(h.sampleChanges.at(-1), selected);
  assert.equal(h.currentObservationChanges.at(-1).featureId, "roads.Blue");
  first.click();
  assert.equal(h.wmsHighlights.at(-1).options.featureid, "roads.Green");
  await inspect(30);
  assert.equal(h.removedLayers.at(-1), h.wmsHighlights.at(-1));
  assert.equal(h.sampleChanges.at(-1), selected);
  assert.match(h.documentContext.querySelector("#point-feature-status").textContent, /No features/);
});

test("Lasso reads exact attributes from a hidden source with click picking disabled", async t => {
  const ids = ["-7", "2147483648", "9007199254740993"];
  const requests = [];
  let finishExtent;
  const h = createFixture(async (url, options) => {
    const body = JSON.parse(options.body);
    requests.push({url, body});
    if (url === "/api/vector-sampling/extent") return new Promise(resolve => {
      finishExtent = () => resolve(Response.json({matched: 1, bbox: [-82, 8, -80, 12]}));
    });
    return {ok: true, json: async () => ({
      matched: 3, featureIds: ids, geometry: null, features: ids.map((id, index) => ({id,
        ...(index === 1 ? {bbox: [-70, 12, -68, 14]} : {}),
        properties: {name: ["First CO2", "Second CO2", "Café"][index], x: index + 1, y: index === 1 ? null : 8 - index,
          geometry: "terrace", bbox: 4.5, the_geom: "ridge", boundedBy: 0}}))})};
  });
  t.after(() => h.controller.destroy());
  h.targets.splice(0);
  h.selectionTargets[0].visible = false;
  h.controller.setPickingEnabled(false);
  await h.controller.inspectSelection(h.selectionTargets[0], lassoPolygon, new AbortController().signal);
  const sample = h.sampleChanges.at(-1);
  assert.equal(sample.state, "ready");
  assert.equal(sample.position, null);
  assert.deepEqual(sample.observations.map(row => [row.featureId, row.properties.x, row.properties.y, row.focus]),
    [[ids[0], 1, 8, null], [ids[1], 2, null, {center: [-69, 13], bounds: [-70, 12, -68, 14]}], [ids[2], 3, 6, null]]);
  assert.deepEqual(h.documentContext.querySelector("#vector-feature-attributes").children.map(cell => cell.textContent),
    ["Feature ID", "-7", "name", "First CO2", "x", "1", "y", "8",
      "geometry", "terrace", "bbox", "4.5", "the_geom", "ridge", "boundedBy", "0"]);
  assert.deepEqual(requests.map(request => request.url), ["/api/vector-sampling/lasso"]);
  const signal = new AbortController().signal;
  const located = h.controller.readSelectedFeatureFocus(2, signal);
  assert.deepEqual(requests.at(-1), {url: "/api/vector-sampling/extent", body: {
    collectionId: "vectors", itemId: "parcels", filter: {lasso: lassoPolygon, featureIds: [ids[2]]},
  }});
  finishExtent();
  assert.deepEqual(await located, {center: [-81, 10], bounds: [-82, 8, -80, 12]});
  const again = h.controller.readSelectedFeatureFocus(2, signal);
  assert.equal(requests.length, 2, "revisiting the same feature reuses its authorized bounds");
  assert.deepEqual(await again, await located);
  const cancelled = new AbortController();
  const supersededByAnotherFeature = h.controller.readSelectedFeatureFocus(0, cancelled.signal);
  cancelled.abort();
  finishExtent();
  assert.equal(await supersededByAnotherFeature, null);
  assert.equal(h.wmsHighlights.length, 0);
  assert.equal(h.documentContext.querySelector("#open-vector-time-series").disabled, false);
  assert.equal(h.documentContext.querySelector("#zoom-inspected-vector-feature").disabled, true);
  assert.deepEqual(h.displays.at(-1), {key: h.selectionTargets[0].key, polygon: lassoPolygon, geometry: null, count: 3, label: "Parcels", report: "3 matched"});
  h.controller.close();
  h.controller.showResult(2);
  assert.equal(h.currentObservationChanges.at(-1).featureId, ids[2]);
  h.selectionTargets[0].label = "Hidden parcels";
  h.controller.syncVisibleLayers();
  assert.equal(h.currentObservationChanges.at(-1).layerLabel, "Hidden parcels");
  assert.equal(h.displays.at(-1).label, "Hidden parcels");
  assert.equal(h.documentContext.querySelector("#vector-feature-status").textContent,
    "3 features selected in Hidden parcels. Map highlights are unavailable; attributes and plots are ready.");
  assert.equal(h.sampleChanges.at(-1).message, h.documentContext.querySelector("#vector-feature-status").textContent);
  assert.equal(h.controller.results.length, 3);
  const stale = h.controller.readSelectedFeatureFocus(1, signal);
  h.selectionTargets.splice(0);
  h.controller.syncVisibleLayers();
  finishExtent();
  assert.equal(await stale, null);
  assert.equal(h.sampleChanges.at(-1).state, "invalidated");
  assert.equal(h.controller.results.length, 0);
  assert.equal(h.displays.at(-1), null);
});

test("Inspect one feature follows the lassoed road by native ID without moving the map", async t => {
  const roads = [12, 7].map(id => ({type: "Feature", id, properties: {},
    geometry: {type: "MultiLineString", coordinates: [[[id, 0], [id, 1]], [[id, 2], [id, 3]]]}}));
  const h = createFixture(async () => Response.json({
    matched: 2, featureIds: ["7", "12"], geometry: {type: "FeatureCollection", features: roads},
    features: [{id: "7", properties: {name: "Coast Road"}}, {id: "12", properties: {name: "Market Road"}}],
  }));
  t.after(() => h.controller.destroy());
  const target = h.selectionTargets[0];
  target.label = "Global Roads";
  await h.controller.inspectSelection(target, lassoPolygon, new AbortController().signal);
  assert.equal(h.highlights.length, 0, "Drawing alone does not focus a road");
  h.controller.setDetailsActive(true);
  const first = h.highlights.at(-1);
  assert.deepEqual(first?.feature, roads[1], "The first inspected road is highlighted above the selection");
  assert.equal(first.options.interactive, false);
  assert.equal(first.label, "Coast Road");
  assert.equal(h.documentContext.querySelector("#open-vector-feature-profile").hidden, true,
    "Lasso inspection only offers navigation and zoom alongside attributes");
  h.controller.inspectLassoFeature(12);
  assert.equal(h.currentObservationChanges.at(-1).properties.name, "Market Road");
  h.controller.inspectLassoFeature(7);
  const next = h.documentContext.querySelector("#next-vector-feature");
  const previous = h.documentContext.querySelector("#previous-vector-feature");
  next.focus();
  next.click();
  assert.equal(h.documentContext.activeElement, previous);
  assert.equal(h.leafletMap.hasLayer(first), false);
  assert.deepEqual(h.highlights.at(-1).feature, roads[0]);
  assert.equal(h.documentContext.querySelector("#vector-feature-inspector-heading").textContent, "Market Road");
  assert.equal(h.currentObservationChanges.at(-1).properties.name, "Market Road");
  h.controller.close();
  assert.equal(h.leafletMap.hasLayer(h.highlights.at(-1)), false);
  h.controller.setDetailsActive(true);
  assert.equal(h.leafletMap.hasLayer(h.highlights.at(-1)), true);
  assert.deepEqual(h.highlights.at(-1).feature, roads[0]);
  previous.click();
  assert.deepEqual(h.highlights.at(-1).feature, roads[1]);
  assert.deepEqual(h.featureZoomRequests, []);
  assert.deepEqual(h.displays.at(-1).geometry.features, roads);
  h.controller.setDetailsActive(false);
  assert.equal(h.leafletMap.hasLayer(h.highlights.at(-1)), false, "Back removes the single-road emphasis");
  h.controller.clearSelection();
  assert.equal(h.leafletMap.hasLayer(h.highlights.at(-1)), false);
});

test("Zoom to feature uses original bounds and ignores superseded road locations", async t => {
  const lookups = [];
  const h = createFixture(async (url, options) => {
    if (url.endsWith("/lasso")) return Response.json({
      matched: 2, featureIds: ["7", "12"], geometry: null,
      features: [{id: "7", properties: {}}, {id: "12", bbox: [0, 1, 2, 3], properties: {}}],
    });
    assert.equal(url, "/api/vector-sampling/extent");
    assert.deepEqual(JSON.parse(options.body).filter, {lasso: lassoPolygon, featureIds: ["7"]});
    const read = Promise.withResolvers();
    lookups.push({...read, signal: options.signal});
    return read.promise;
  });
  t.after(() => h.controller.destroy());
  await h.controller.inspectSelection(h.selectionTargets[0], lassoPolygon, new AbortController().signal);
  h.controller.setDetailsActive(true);
  const zoom = h.documentContext.querySelector("#zoom-inspected-vector-feature");
  const layer = h.documentContext.querySelector("#zoom-inspected-vector-layer");
  const status = h.documentContext.querySelector("#vector-feature-status");
  assert.match(h.documentContext.querySelector("#vector-feature-highlight").textContent, /No map highlight/);
  assert.equal(lookups.length, 0);
  zoom.click();
  assert.equal(zoom.disabled, true);
  assert.equal(status.textContent, "Locating feature…");
  h.controller.navigateResult("next");
  zoom.click();
  assert.deepEqual(h.featureZoomRequests, [{bounds: [0, 1, 2, 3], center: [1, 2]}]);
  assert.equal(lookups.length, 1);
  h.controller.navigateResult("previous");
  zoom.click();
  layer.click();
  zoom.click();
  h.handlers.get("movestart")();
  zoom.click();
  h.controller.setDetailsActive(false);
  assert.equal(lookups.length, 4);
  for (const read of lookups) {
    assert.equal(read.signal.aborted, true);
    read.resolve(Response.json({matched: 1, bbox: [-3, -2, 8, 6]}));
  }
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.featureZoomRequests.length, 1);
  h.controller.setDetailsActive(true);
  zoom.click();
  lookups.at(-1).reject(new Error("Offline"));
  await new Promise(resolve => setImmediate(resolve));
  assert.match(status.textContent, /Try zooming again/);
  assert.equal(zoom.disabled, false);
  zoom.click();
  lookups.at(-1).resolve(Response.json({matched: 1, bbox: [-3, -2, 8, 6]}));
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(h.featureZoomRequests.at(-1), {center: [2.5, 2], bounds: [-3, -2, 8, 6]});
  assert.equal(status.hidden, true);
  assert.equal(h.handlers.has("movestart"), false);
});

test("renaming Lasso layers refreshes active and restored status without another read", async t => {
  for (const count of [0, 1, 2]) await t.test(`${count} selected`, async t => {
    let reads = 0;
    const h = createFixture(async (url, options) => {
      reads++;
      const {selection} = JSON.parse(options.body);
      const ids = selection.itemId === "other" ? ["3"] : ["1", "2"].slice(0, count);
      const geometry = ids.length === 2 ? {type: "FeatureCollection", simplified: true,
        features: ids.map(id => ({type: "Feature", id, properties: {}, geometry: lassoPolygon}))} : null;
      return Response.json({matched: ids.length, featureIds: ids, geometry,
        features: ids.map(id => ({id, properties: {rank: Number(id)}}))});
    });
    t.after(() => h.controller.destroy());
    const original = h.selectionTargets[0];
    h.selectionTargets.push({key: "catalog|other", label: "Other layer", visible: true, selection: {...original.selection, itemId: "other"}});
    for (const target of h.selectionTargets) {
      await h.controller.inspectSelection(target, lassoPolygon, new AbortController().signal);
    }
    const completedReads = reads;
    assert.equal(h.selectionHistory.canUndoLasso, false, "A different copy's Lasso is not the prior edit on this layer");
    h.controller.setDetailsActive(true);
    original.label = h.targets[0].label = "Renamed parcels";
    h.controller.syncVisibleLayers();
    assert.match(h.selectionHistory.entries[1].label, /Lasso · Renamed parcels/);
    h.controller.navigateSelection("previous");
    if (count === 2) {
      const readCount = reads;
      assert.equal(h.highlights.at(-1)?.feature.id, "1", "Restoring the selection highlights its inspected row");
      h.controller.showResult(1);
      assert.equal(h.highlights.at(-1).feature.id, "2");
      assert.equal(h.currentObservationChanges.at(-1).featureId, "2");
      const focused = h.highlights.at(-1);
      original.visible = false;
      h.controller.syncVisibleLayers();
      assert.equal(h.leafletMap.hasLayer(focused), false, "Hide the focused polygon with its view");
      assert.match(h.documentContext.querySelector("#vector-feature-highlight").textContent, /Show this layer/);
      assert.equal(h.sampleChanges.at(-1).observations.length, 2);
      original.visible = true;
      h.controller.syncVisibleLayers();
      assert.equal(h.leafletMap.hasLayer(focused), true, "Restore the focused polygon without another plot click");
      assert.match(h.documentContext.querySelector("#vector-feature-highlight").textContent, /simplified/);
      original.visible = false;
      h.controller.syncVisibleLayers();
      h.controller.showResult(0);
      assert.equal(h.currentObservationChanges.at(-1).featureId, "1");
      assert.equal(h.highlights.at(-1), focused, "Choosing another row while hidden leaves the map clear");
      original.visible = true;
      h.controller.syncVisibleLayers();
      assert.equal(h.highlights.at(-1).feature.id, "1", "Show the feature currently chosen in the plot");
      assert.equal(reads, readCount);
    }
    for (const label of ["Renamed parcels", "Latest parcels"]) {
      original.label = h.targets[0].label = label;
      h.controller.syncVisibleLayers();
      const message = `${count} feature${count === 1 ? "" : "s"} selected in ${label}.` +
        (count === 1 ? " Map highlights are unavailable; attributes and plots are ready." : "") +
        (count === 2 ? " Map highlights show simplified shapes or points." : "");
      assert.equal(h.displays.at(-1).label, label);
      assert.equal(h.documentContext.querySelector("#vector-feature-status").textContent, message);
      assert.equal(h.sampleChanges.at(-1).message, message);
      h.controller.navigateSelection("next");
      h.controller.navigateSelection("previous");
      assert.equal(h.sampleChanges.at(-1).message, message);
    }
    assert.equal(reads, completedReads);
  });
});

test("cancelled Lasso restores the completed selection and Clear rejects late attributes", async t => {
  let finishAttributes;
  let pending = false;
  const h = createFixture(async url => {
    if (!url.endsWith("/lasso")) return {ok: true, json: async () => ({
      type: "FeatureCollection", features: [{type: "Feature", id: "parcels.1", properties: {rank: 1}, geometry: null}],
    })};
    const response = {ok: true, json: async () => ({matched: 1, featureIds: ["2"], geometry: null,
      features: [{id: "2", properties: {rank: 2}}]})};
    if (!pending) return response;
    return new Promise(resolve => {finishAttributes = () => resolve(response);});
  });
  t.after(() => h.controller.destroy());
  await h.controller.inspect(inspectionEvent(12, 24));
  const original = h.sampleChanges.at(-1);
  pending = true;
  const abort = new AbortController();
  const selection = h.controller.inspectSelection(h.selectionTargets[0], lassoPolygon, abort.signal);
  await new Promise(setImmediate);
  h.controller.setPickingEnabled(false);
  assert.equal(h.sampleChanges.at(-1).state, "loading", "Click acquisition must not cancel Lasso");
  abort.abort();
  assert.deepEqual(h.sampleChanges.at(-1).observations, original.observations);
  finishAttributes();
  await assert.rejects(selection, {name: "AbortError"});
  pending = false;
  await h.controller.inspectSelection(h.selectionTargets[0], lassoPolygon, new AbortController().signal);
  h.controller.navigateSelection("previous");
  assert.equal(h.currentObservationChanges.at(-1).featureId, "parcels.1");
  assert.equal(h.displays.at(-1), null);
  h.controller.navigateSelection("next");
  assert.equal(h.currentObservationChanges.at(-1).featureId, "2");
  assert.equal(h.displays.at(-1).count, 1);
  pending = true;
  const late = h.controller.inspectSelection(h.selectionTargets[0], lassoPolygon, new AbortController().signal);
  await new Promise(setImmediate);
  h.controller.clearSelection();
  finishAttributes();
  await assert.rejects(late, {name: "AbortError"});
  assert.equal(h.sampleChanges.at(-1).state, "empty");
  assert.deepEqual(h.selectionNavigation.at(-1), {canPrevious: false, canNext: false});
  assert.equal(h.displays.at(-1), null);
});

test("click display IDs never replace a different native feature's Lasso history", async t => {
  for (const displayId of ["parcels.1", "1", 1]) await t.test(`display ID ${JSON.stringify(displayId)}`, async t => {
    const h = createFixture(async url => ({ok: true, json: async () => {
      if (url.endsWith("/lasso")) return {matched: 1, featureIds: ["1"], geometry: null,
        features: [{id: "1", properties: {rank: 200}}]};
      return {type: "FeatureCollection", features: [{type: "Feature", id: displayId,
        geometry: null, properties: {rank: 10}}]};
    }}));
    t.after(() => h.controller.destroy());
    await h.controller.inspect(inspectionEvent(12, 24));
    const select = () => h.controller.inspectSelection(h.selectionTargets[0], lassoPolygon, new AbortController().signal);
    await select();
    assert.deepEqual(h.selectionNavigation.at(-1), {canPrevious: true, canNext: false});
    await select();
    h.controller.navigateSelection("previous");
    assert.equal(h.currentObservationChanges.at(-1).featureId, displayId);
    assert.equal(h.currentObservationChanges.at(-1).properties.rank, 10);
    h.controller.navigateSelection("next");
    assert.equal(h.currentObservationChanges.at(-1).featureId, "1");
    assert.equal(h.currentObservationChanges.at(-1).properties.rank, 200);
  });
});

test("empty and failed Lasso replacements never leave stale attributes in plots", async t => {
  let outcome = "ready";
  let reads = 0;
  const h = createFixture(async () => {
    reads++;
    if (outcome === "offline") throw new TypeError("Failed to fetch");
    if (outcome === "gateway") return new Response("Service unavailable", {status: 502});
    if (typeof outcome === "number") return Response.json({detail: "Draw the area again."}, {status: outcome});
    if (outcome === "error") return Response.json({detail: "This result has expired."}, {status: 410});
    if (outcome === "empty") return Response.json({matched: 0, featureIds: [], features: [], geometry: null});
    return Response.json({matched: 2, featureIds: ["1", "2"], geometry: null,
      features: [{id: "1", properties: {rank: 1}}, {id: "2", properties: {rank: 2}}]});
  });
  t.after(() => h.controller.destroy());
  /** Submit a stroke for the current sample layer and await its published result.
   * @param {"replace"|"add"|"remove"} [operation] How to apply the matches.
   * @return {Promise<void>} Resolves when selection is published.
   * @throws {Error} If the sample read fails.
   */
  const select = operation => h.controller.inspectSelection(h.selectionTargets[0], lassoPolygon, new AbortController().signal, operation);
  await select();
  outcome = "empty";
  await select();
  assert.equal(h.sampleChanges.at(-1).state, "empty");
  assert.equal(h.currentObservationChanges.at(-1), null);
  assert.equal(h.displays.at(-1).count, 0);
  const previous = h.documentContext.querySelector("#previous-vector-selection");
  const next = h.documentContext.querySelector("#next-vector-selection");
  const compare = h.documentContext.querySelector("#open-vector-time-series");
  assert.equal(compare.disabled, true);
  assert.equal(previous.disabled, false);
  previous.dispatchEvent(new Event("click"));
  assert.equal(h.currentObservationChanges.at(-1).featureId, "1");
  assert.equal(compare.disabled, false);
  assert.equal(next.disabled, false);
  next.dispatchEvent(new Event("click"));
  assert.equal(h.displays.at(-1).count, 0);
  assert.equal(h.documentContext.querySelector("#vector-feature-inspector").hidden, false,
    "Restoring zero Lasso matches keeps Previous selection reachable");
  assert.equal(next.disabled, true);
  previous.dispatchEvent(new Event("click"));
  assert.equal(reads, 2, "History in Features restores both selections without another read");
  const completed = h.displays.at(-1);
  const history = h.selectionNavigation.at(-1);
  for (const failure of [503, "offline", "gateway", 408, 429]) {
    outcome = failure;
    for (const operation of ["replace", "add", "remove"]) {
      await assert.rejects(select(operation), /Draw the area again/);
      assert.deepEqual(h.displays.at(-1), completed);
      assert.equal(h.sampleChanges.at(-1).state, "ready");
      assert.deepEqual(h.sampleChanges.at(-1).observations.map(row => row.featureId), ["1", "2"]);
      assert.deepEqual(h.selectionNavigation.at(-1), history);
    }
  }
  outcome = "error";
  await assert.rejects(select(), /expired/);
  assert.equal(h.sampleChanges.at(-1).failedLayers, 1);
  assert.equal(h.sampleChanges.at(-1).observations.length, 0);
  assert.equal(h.displays.at(-1), null);
  outcome = 503;
  await assert.rejects(select(), /Draw the area again/);
  assert.equal(h.displays.at(-1), null, "A later retry cannot revive a selection that expired");
  h.controller.activateLasso(h.selectionTargets[0]);
  assert.equal(h.displays.at(-1).count, 0);
  await assert.rejects(select(), /Draw the area again/);
  assert.equal(h.sampleChanges.at(-1).observations.length, 0, "Returning to a blank copy must not restore expired data");
  assert.deepEqual(h.selectionHistory.lassoCounts, {});
  for (const failure of [403, 404, 409, 422]) {
    outcome = "ready";
    await select();
    outcome = failure;
    await assert.rejects(select(), /Draw the area again/);
    assert.equal(h.displays.at(-1), null, "An unavailable source cannot be treated as a temporary outage");
    assert.equal(h.sampleChanges.at(-1).observations.length, 0);
  }
  h.controller.navigateSelection("previous");
  assert.equal(h.currentObservationChanges.at(-1).featureId, "1");
  h.selectionTargets[0].selection.filter = {rules: [{field: "rank", operator: "gt", value: 5}]};
  h.controller.syncVisibleLayers();
  assert.equal(h.sampleChanges.at(-1).state, "invalidated");
  assert.equal(h.selectionNavigation.at(-1).canPrevious, false);
});

test("Lasso history distinguishes empty views and exact native membership within one view", async t => {
  let ids = ["1", "9007199254740992"];
  const h = createFixture(async () => Response.json({matched:ids.length, featureIds:ids, geometry:null,
    features:ids.map(id => ({id, properties:{}}))}));
  t.after(() => h.controller.destroy());
  const parcels = h.selectionTargets[0];
  const basins = {...parcels, key:"view-2", label:"Basins"};
  const ridges = {...parcels, key:"view-3", label:"Ridges"};
  h.selectionTargets.push(basins, ridges);
  const lasso = target => h.controller.inspectSelection(target, lassoPolygon, new AbortController().signal);
  await lasso(parcels);
  ids = ["1", "9007199254740993"];
  await lasso(parcels);
  ids = [];
  await lasso(basins);
  await lasso(basins);
  await lasso(ridges);

  h.controller.navigateSelection("previous");
  assert.equal(h.displays.at(-1).label, "Basins");
  assert.equal(h.displays.at(-1).count, 0);
  for (const lastId of ["9007199254740993", "9007199254740992"]) {
    h.controller.navigateSelection("previous");
    assert.deepEqual(h.sampleChanges.at(-1).observations.map(row => row.featureId), ["1", lastId]);
  }
  assert.equal(h.selectionNavigation.at(-1).canPrevious, false);
});

test("Lasso switches restore each copy's own selection, undo and redo without editing history", async t => {
  const big = "9007199254740993";
  const batches = [["1", big], ["3"], ["4"], ["5"], ["6"]];
  const h = createFixture(async () => {
    const ids = batches.shift();
    return Response.json({matched: ids.length, featureIds: ids,
      features: ids.map(id => ({id, properties: {name: id}})),
      geometry: {type: "FeatureCollection", features: ids.map(id => ({type: "Feature", id,
        properties: {}, geometry: lassoPolygon}))}});
  });
  t.after(() => h.controller.destroy());
  const original = h.selectionTargets[0];
  const copy = {...original, key: "view-2"};
  h.selectionTargets.push(copy);
  const signal = new AbortController().signal;
  /** Apply the next batch of native IDs to one copy.
   * @param {{key:string, label:string, selection:Object, visible:boolean}} target Retained map layer.
   * @param {"add"|"replace"} [operation] Membership change requested by this stroke.
   * @return {Promise<void>} Resolves once the display and analysis sample have updated.
   */
  const pick = (target, operation) => h.controller.inspectSelection(target, lassoPolygon, signal, operation);
  h.controller.activateLasso(original);
  assert.equal(h.selectionHistory.entries.length, 0);
  await pick(original);
  const first = h.selectionHistory.currentId;
  h.controller.showResult(1);
  const sample = h.sampleChanges.at(-1);
  const firstHistory = h.selectionHistory.entries;
  h.controller.activateLasso(copy);
  assert.deepEqual(h.selectionHistory.entries, firstHistory);
  assert.equal(h.selectionHistory.canUndoLasso, false);
  assert.equal(h.displays.at(-1).count, 0);
  assert.equal(h.displays.at(-1).key, copy.key);
  assert.equal(h.sampleChanges.at(-1), sample);
  assert.equal(h.controller.selectedLassoKey, original.key);
  await pick(copy, "add");
  assert.deepEqual(h.sampleChanges.at(-1).selection.filter.featureIds, ["3"]);
  const second = h.selectionHistory.currentId;
  assert.deepEqual(h.selectionHistory.lassoCounts, {[original.key]: 2, [copy.key]: 1});
  assert.ok(Object.isFrozen(h.selectionHistory.lassoCounts));
  h.controller.navigateLasso("previous");
  assert.equal(h.displays.at(-1).key, copy.key);
  assert.equal(h.displays.at(-1).count, 0);
  assert.equal(h.selectionHistory.canUndoLasso, false);
  const before = h.selectionHistory.entries;
  h.controller.activateLasso(original);
  assert.equal(h.selectionHistory.currentId, first);
  assert.equal(h.currentObservationChanges.at(-1).featureId, big);
  assert.deepEqual(h.displays.at(-1).geometry.features.map(f => f.id), ["1", big]);
  assert.equal(h.selectionHistory.canRedoLasso, false);
  h.controller.activateLasso(copy);
  assert.deepEqual(h.selectionHistory.entries, before);
  assert.equal(h.selectionHistory.canRedoLasso, true);
  h.controller.navigateLasso("next");
  assert.equal(h.selectionHistory.currentId, second);
  h.controller.activateLasso(original);
  await pick(original, "add");
  assert.deepEqual(h.sampleChanges.at(-1).selection.filter.featureIds, ["1", big, "4"]);
  h.controller.navigateLasso("previous");
  assert.equal(h.selectionHistory.currentId, first);
  h.controller.activateLasso(copy);
  await pick(copy, "add");
  assert.deepEqual(h.sampleChanges.at(-1).selection.filter.featureIds, ["3", "5"]);
  h.controller.activateLasso(original);
  assert.equal(h.selectionHistory.canRedoLasso, true, "Editing another copy preserves this copy's Redo");
  await pick(original);
  assert.equal(h.selectionHistory.canRedoLasso, false);
  assert.deepEqual(h.selectionHistory.lassoCounts, {[original.key]: 1, [copy.key]: 2});
  h.controller.resetLasso(original);
  assert.equal(h.displays.at(-1).count, 0);
  h.controller.activateLasso(copy);
  h.controller.navigateLasso("previous");
  assert.equal(h.selectionHistory.currentId, second);
  h.controller.activateLasso(original);
  assert.equal(h.displays.at(-1).count, 0);
  h.controller.navigateLasso("previous");
  assert.equal(h.currentObservationChanges.at(-1).featureId, "6");
  h.controller.navigateSelection(second);
  assert.equal(h.displays.at(-1).key, copy.key);
  assert.equal(h.controller.selectedLassoKey, copy.key);
  assert.equal(h.selectionHistory.canRedoLasso, true);
  assert.equal(batches.length, 0);
  original.label = h.targets[0].label = "Renamed original";
  h.controller.syncVisibleLayers();
  h.controller.activateLasso(original);
  assert.equal(h.displays.at(-1).label, original.label);
  assert.equal(h.currentObservationChanges.at(-1).layerLabel, original.label);
  copy.selection = {...copy.selection, filter: {rules: [{field: "name", value: "5"}]}};
  h.controller.syncVisibleLayers();
  assert.deepEqual(h.selectionHistory.lassoCounts, {[original.key]: 1});
  h.controller.activateLasso(copy);
  assert.equal(h.displays.at(-1).count, 0);
  copy.label = "Filtered copy";
  h.controller.syncVisibleLayers();
  assert.equal(h.displays.at(-1).label, copy.label);
  h.selectionTargets.shift();
  h.controller.syncVisibleLayers();
  assert.deepEqual(h.selectionHistory.lassoCounts, {});
  assert.equal(h.controller.selectedLassoKey, null);
  assert.equal(h.displays.at(-1).key, copy.key);
});

test("Lasso on a blank copy leaves the displayed click intact through cancellation", async t => {
  let release;
  const h = createFixture(async url => {
    if (url.endsWith("/lasso")) return new Promise(resolve => {
      release = () => resolve(Response.json({matched: 0, featureIds: [], features: [], geometry: null}));
    });
    return Response.json({type: "FeatureCollection", features: [
      {type: "Feature", id: "parcels.1", properties: {rank: 1}, geometry: null},
    ]});
  });
  t.after(() => h.controller.destroy());
  await h.controller.inspect(inspectionEvent(12, 24));
  const prior = h.sampleChanges.at(-1);
  const click = h.selectionHistory.currentId;
  const target = h.selectionTargets[0];
  h.controller.activateLasso(target);
  assert.equal(h.controller.selectedLassoKey, null);
  assert.equal(h.sampleChanges.at(-1), prior);
  const abort = new AbortController();
  const reading = h.controller.inspectSelection(target, lassoPolygon, abort.signal);
  abort.abort();
  release();
  await assert.rejects(reading, {name:"AbortError"});
  assert.deepEqual(h.sampleChanges.at(-1).observations, prior.observations);
  assert.equal(h.selectionHistory.currentId, click);
  assert.equal(h.displays.at(-1).key, target.key);
  assert.equal(h.displays.at(-1).count, 0);
  assert.equal(h.selectionHistory.entries.length, 1);
  const other = {...target, key: "second"};
  h.selectionTargets.push(other);
  const late = h.controller.inspectSelection(target, lassoPolygon, new AbortController().signal);
  h.controller.activateLasso(other);
  release();
  await assert.rejects(late, {name:"AbortError"});
  assert.equal(h.displays.at(-1).key, other.key);
  assert.equal(h.selectionHistory.currentId, click);
  assert.deepEqual(h.sampleChanges.at(-1).observations, prior.observations);
});

test("retained Lasso sets share the history limit and survive an unrelated filter sample", async t => {
  let id = 0;
  const h = createFixture(async () => {
    const featureId = String(++id);
    return Response.json({matched: 1, featureIds: [featureId], geometry: null,
      features: [{id: featureId, properties: {rank: id}}]});
  });
  t.after(() => h.controller.destroy());
  const first = h.selectionTargets[0];
  const second = {...first, key: "copy"};
  h.selectionTargets.push(second);
  const signal = new AbortController().signal;
  for (const target of [first, second]) {
    h.controller.activateLasso(target);
    await h.controller.inspectSelection(target, lassoPolygon, signal);
  }
  h.controller.activateLasso(first);
  await h.controller.inspectSelection(first, null, signal);
  const filter = h.selectionHistory.currentId;
  assert.deepEqual(h.selectionHistory.lassoCounts, {[first.key]: 1, [second.key]: 1});
  h.controller.activateLasso(second);
  assert.equal(h.currentObservationChanges.at(-1).featureId, "2");
  h.controller.navigateSelection(filter);
  assert.equal(h.sampleChanges.at(-1).method, "filter");
  h.controller.activateLasso(first);
  for (let i = 0; i < 21; ++i) await h.controller.inspectSelection(first, lassoPolygon, signal);
  assert.equal(h.selectionHistory.entries.length, 20);
  assert.deepEqual(h.selectionHistory.lassoCounts, {[first.key]: 1});
  h.controller.activateLasso(second);
  assert.equal(h.displays.at(-1).count, 0);
  h.controller.clearSelection();
  assert.deepEqual(h.selectionHistory.lassoCounts, {});
  assert.equal(h.selectionHistory.entries.length, 0);
});

test("invalidated Lasso history keeps earlier and later selections on their own sides", async t => {
  for (const change of ["remove", "filter"]) for (const index of [0, 1, 2]) {
    await t.test(`${change} selection ${index + 1}`, async t => {
      const h = createFixture(async (url, options) => {
        const {selection} = JSON.parse(options.body);
        const id = selection.itemId;
        return Response.json({matched: 1, featureIds: [id], geometry: null,
          features: [{id, properties: {rank: Number(id)}}]});
      });
      t.after(() => h.controller.destroy());
      const original = h.selectionTargets[0];
      h.selectionTargets.splice(0, 1, ...["1", "2", "3"].map(id => ({
        key: `catalog|${id}`, label: `Layer ${id}`, selection: {...original.selection, itemId: id},
      })));
      for (const target of h.selectionTargets) {
        await h.controller.inspectSelection(target, lassoPolygon, new AbortController().signal);
      }
      for (let position = 2; position > index; position--) h.controller.navigateSelection("previous");
      if (change === "remove") h.selectionTargets.splice(index, 1);
      else h.selectionTargets[index].selection.filter = {rules: [{field: "rank", operator: "gt", value: 9}]};
      const retained = t.mock.method(h.controller, "getSelectionTargets");
      const visible = t.mock.method(h.controller, "getVisibleTargets");
      h.controller.syncVisibleLayers();
      h.controller.syncVisibleLayers();
      assert.equal(retained.mock.callCount(), 2, "Each refresh reads each source list once for the whole history");
      assert.equal(visible.mock.callCount(), 2);
      assert.equal(h.sampleChanges.at(-1).state, "invalidated");
      assert.deepEqual(h.selectionNavigation.at(-1), {canPrevious: index > 0, canNext: index < 2});
      if (index > 0) {
        h.controller.navigateSelection("previous");
        assert.equal(h.currentObservationChanges.at(-1).properties.rank, index);
      }
      if (index < 2) {
        h.controller.navigateSelection("next");
        assert.equal(h.currentObservationChanges.at(-1).properties.rank, index + 2);
      }
    });
  }
});

test("cancelling after the first history entry expires preserves forward selections", async t => {
  for (const action of ["abort", "close"]) await t.test(action, async t => {
    let finishRead;
    let pending = false;
    const h = createFixture(async (url, options) => {
      const {selection} = JSON.parse(options.body);
      const response = Response.json({matched: 1, featureIds: ["1"], geometry: null,
        features: [{id: "1", properties: {name: selection.itemId}}]});
      if (pending) return new Promise(resolve => { finishRead = () => resolve(response); });
      return response;
    });
    t.after(() => h.controller.destroy());
    const original = h.selectionTargets[0];
    h.selectionTargets.push({key: "catalog|later", label: "Later layer", selection: {...original.selection, itemId: "later"}});
    for (const target of h.selectionTargets) {
      await h.controller.inspectSelection(target, lassoPolygon, new AbortController().signal);
    }
    h.controller.navigateSelection("previous");
    h.selectionTargets.shift();
    h.controller.syncVisibleLayers();
    pending = true;
    const abort = new AbortController();
    const reading = h.controller.inspectSelection(h.selectionTargets[0], lassoPolygon, abort.signal);
    await new Promise(setImmediate);
    if (action === "abort") abort.abort();
    else h.controller.close();
    finishRead();
    await assert.rejects(reading, {name: "AbortError"});
    assert.deepEqual(h.selectionNavigation.at(-1), {canPrevious: false, canNext: true});
    h.controller.navigateSelection("next");
    assert.equal(h.currentObservationChanges.at(-1).properties.name, "later");
  });
});

test("feature queries keep the clicked location across Mercator zooms and map sizes", async () => {
  const circumference = 2 * Math.PI * 6378137;
  const h = createFixture(async (_url, { body }) => {
    requests.push(body);
    return { ok: true, json: async () => ({ type: "FeatureCollection", features: [] }) };
  });
  const requests = [];
  h.targets[0].bbox = [-180, -85, 180, 85];
  h.leafletMap.options.crs = {
    code: "EPSG:3857",
    scale: (zoom) => 256 * 2 ** zoom,
    transformation: {
      untransform: ({ x, y }, scale) => ({
        x: (x / scale - 0.5) * circumference,
        y: (0.5 - y / scale) * circumference,
      }),
    },
  };
  for (const zoom of [0, 3, 8]) {
    for (const [width, height] of [[842, 688], [1256, 688], [4096, 2160]]) {
      for (const latitude of [53.01478324585926, 0, -55]) {
        const longitude = -107.872;
        const scale = 256 * 2 ** zoom;
        const expectedX = longitude / 360 * circumference;
        const expectedY = 6378137 * Math.log(Math.tan(Math.PI / 4 + latitude * Math.PI / 360));
        const click = { x: width * 0.2, y: height * 0.25 };
        const min = {
          x: (expectedX / circumference + 0.5) * scale - click.x,
          y: (0.5 - expectedY / circumference) * scale - click.y,
        };
        h.leafletMap.getZoom = () => zoom;
        h.leafletMap.getSize = () => ({ x: width, y: height });
        h.leafletMap.getPixelBounds = () => ({
          min, max: { x: min.x + width, y: min.y + height },
        });
        await h.controller.inspect(inspectionEvent(click.x, click.y, longitude, latitude));
        const parameters = requests.at(-1);
        assert.equal(parameters.get("srs"), "EPSG:3857");
        const [west, south, east, north] = parameters.get("bbox").split(",").map(Number);
        const pixelWidth = (east - west) / Number(parameters.get("width"));
        const pixelHeight = (north - south) / Number(parameters.get("height"));
        const queryX = west + Number(parameters.get("x")) * pixelWidth;
        const queryY = north - Number(parameters.get("y")) * pixelHeight;
        // Integer WMS pixels and the existing large-display cap can round the click.
        assert.ok(Math.abs(queryX - expectedX) <= pixelWidth, `x at zoom ${zoom}`);
        assert.ok(Math.abs(queryY - expectedY) <= pixelHeight, `y at zoom ${zoom}, latitude ${latitude}`);
        assert.equal(h.controller.results.length, 0);
      }
    }
  }
  assert.equal(requests.length, 27);
});

test("geographic feature bounds stay independent of projected fallback highlighting", async () => {
  const feature = {
    type: "Feature", properties: {}, bbox: [-108, 54, -107, 55],
    geometry: { type: "GeometryCollection", geometries: [
      { type: "Point", coordinates: [-12022505, 7170156, 12] },
      { type: "Polygon", coordinates: [[[-12022505, 7170156], [-11911185, 7170156],
        [-11911185, 7361866], [-12022505, 7170156]]] },
    ] },
  };
  const original = structuredClone(feature);
  const h = createFixture(async () => ({
    ok: true, json: async () => ({ type: "FeatureCollection", features: [feature] }),
  }));
  h.targets[0].propertyNames = [];
  h.leafletMap.options.crs.unproject = ({ x, y }) => ({
    lng: x / 6378137 * 180 / Math.PI,
    lat: (2 * Math.atan(Math.exp(y / 6378137)) - Math.PI / 2) * 180 / Math.PI,
  });
  await h.controller.inspect(inspectionEvent(10, 20));
  const highlighted = h.highlights[0].feature;
  const [longitude, latitude, altitude] = highlighted.geometry.geometries[0].coordinates;
  assert.ok(Math.abs(longitude + 108) < 0.001);
  assert.ok(Math.abs(latitude - 54) < 0.001);
  assert.equal(altitude, 12);
  assert.deepEqual(feature, original);
  const bounds = h.currentObservationChanges.at(-1).focus.bounds;
  assert.ok(Math.abs(bounds[0] + 108) < 0.001);
  assert.ok(Math.abs(bounds[3] - 55) < 0.001);
});

test("attribute formatting is bounded and excludes the geometry field", () => {
  assert.equal(formatVectorFeatureAttribute(null), "No value");
  assert.equal(formatVectorFeatureAttribute(true), "True");
  assert.equal(formatVectorFeatureAttribute({ rank: 2 }), '{"rank":2}');
  assert.equal(formatVectorFeatureAttribute("x".repeat(1200)).length, 1000);
  assert.deepEqual(vectorFeatureAttributes({ id: "parcels.1", properties: {
    geometry: "not displayed",
    bbox: [0, 0, 1, 1],
    the_geom: "map geometry",
    boundedBy: "map bounds",
    parcel_shape: "declared geometry",
    habitat: "wetland",
    rank: 2,
  } }, "parcel_shape"), [
    { name: "Feature ID", value: "parcels.1" },
    { name: "habitat", value: "wetland" },
    { name: "rank", value: "2" },
  ]);
  const elapsed = {displayName: "Elapsed time", format: "number", unit: "years"};
  assert.deepEqual(vectorFeatureAttributes({ id: "sites.65", properties: {
    earliest: 32, latest: 40, count: 5, total: 7, id: 65, region: "West", geometry: 123,
  } }, null, {
    earliest: elapsed, latest: elapsed, total: {displayName: "count"}, id: {displayName: "Feature ID"},
    region: {displayName: "Region"}, geometry: {displayName: "Region"},
  }), [
    { name: "Feature ID", value: "sites.65" },
    { name: "Elapsed time (earliest)", value: "32 years" },
    { name: "Elapsed time (latest)", value: "40 years" },
    { name: "count", value: "5" },
    { name: "count (total)", value: "7" },
    { name: "Feature ID (id)", value: "65" },
    { name: "Region", value: "West" },
  ]);
  const labels = vectorFeatureAttributes({properties: {first: 1, second: 2, "Time (first)": 3}}, null, {
    first: {displayName: "Time"}, second: {displayName: "Time"},
  }).map(field => field.name);
  assert.equal(new Set(labels).size, 3, "A generated label must not hide a literal source field");
  assert.equal(labels[2], "Time (first)");
});

test("identified features use a filtered WMS highlight without geometry", async () => {
  const h = createFixture(async () => ({
    ok: true,
    json: async () => ({ type: "FeatureCollection", features: [{
      type: "Feature",
      id: "parcels.42",
      geometry: null,
      properties: { name: "Selected parcel" },
    }] }),
  }));

  await h.controller.inspect(inspectionEvent(12, 24));

  assert.equal(h.highlights.length, 0);
  assert.equal(h.wmsHighlights.length, 1);
  assert.equal(h.wmsHighlights[0].url, "/geoserver/eolab/wms");
  assert.deepEqual(h.wmsHighlights[0].options, {
    layers: "eolab:parcels",
    styles: "vector-highlight-polygon",
    format: "image/png",
    transparent: true,
    version: "1.1.1",
    featureid: "parcels.42",
    maxZoom: 22,
  });
  h.controller.setHighlightVisible(false);
  h.controller.syncVisibleLayers();
  assert.equal(h.leafletMap.hasLayer(h.wmsHighlights[0]), false);
  h.controller.setHighlightVisible(true);
  assert.equal(h.leafletMap.hasLayer(h.wmsHighlights[0]), true);
  assert.equal(h.wmsHighlights.at(-1), h.wmsHighlights[0]);
  assert.deepEqual(h.removedLayers, [h.wmsHighlights[0]]);
  h.controller.clearResults();
  assert.deepEqual(h.removedLayers, [h.wmsHighlights[0], h.wmsHighlights[0]]);
  assert.equal(h.leafletMap.hasLayer(h.wmsHighlights[0]), false);
});

test("the inspector heading follows returned IDs and clears with the results", async () => {
  const qualifiedId = `catalog.parcels.${"x".repeat(1100)}`;
  const h = createFixture(async () => ({
    ok: true,
    json: async () => ({ type: "FeatureCollection", features: [
      { type: "Feature", id: qualifiedId, geometry: null, properties: {} },
      { type: "Feature", id: 0, geometry: null, properties: {} },
      { type: "Feature", geometry: null, properties: {} },
    ] }),
  }));
  const heading = h.documentContext.querySelector("#vector-feature-inspector-heading");
  const previous = h.documentContext.querySelector("#previous-vector-feature");
  const next = h.documentContext.querySelector("#next-vector-feature");

  await h.controller.inspect(inspectionEvent(12, 24));
  assert.equal(heading.textContent, `Feature ${qualifiedId}`);
  assert.equal(heading.title, heading.textContent);

  next.dispatchEvent(new Event("click"));
  assert.equal(heading.textContent, "Feature 0");
  assert.equal(heading.title, heading.textContent);

  next.dispatchEvent(new Event("click"));
  assert.equal(heading.textContent, "Feature inspector");
  assert.equal(heading.title, heading.textContent);

  previous.dispatchEvent(new Event("click"));
  assert.equal(heading.textContent, "Feature 0");
  assert.equal(heading.title, heading.textContent);

  const plottedFeature = h.currentObservationChanges.at(-1);
  h.documentContext.querySelector("#close-vector-inspector")
    .dispatchEvent(new Event("click"));
  assert.equal(h.documentContext.querySelector("#vector-feature-inspector").hidden, true);
  assert.equal(h.currentObservationChanges.at(-1), plottedFeature, "closing Features keeps the plotted observation");
  assert.equal(heading.textContent, "Feature 0", "Closing details retains the selection used by plots");
  assert.equal(h.controller.results.length, 3);
  h.controller.showResult(0);
  assert.equal(h.currentObservationChanges.at(-1).featureId, qualifiedId);
  await h.controller.inspect(inspectionEvent(12, 24));
  const observationBeforeEscape = h.currentObservationChanges.at(-1);
  const panel = h.documentContext.querySelector("#vector-feature-inspector");
  panel.append(next);
  next.focus();
  pressEscape(h.documentContext, next);
  assert.equal(panel.hidden, true);
  assert.equal(h.currentObservationChanges.at(-1), observationBeforeEscape, "Escape keeps the same plotted feature");
  h.controller.clearSelection();
  assert.equal(heading.textContent, "Feature inspector");
  assert.equal(heading.title, heading.textContent);
  h.controller.destroy();
});

test("analysis observations are immutable and omit nested properties", () => {
  const observation = vectorInspectionObservation({
    feature: {
      id: "parcels.2",
      geometry: null,
      properties: { year: 2024, label: "Current", nested: { rank: 2 } },
    },
    target: { sourceId: "catalog|parcels-2024", label: "Parcels 2024" },
    inspectionPosition: { lng: 20, lat: 10 },
  });
  assert.deepEqual(observation, {
    sourceId: "catalog|parcels-2024",
    layerLabel: "Parcels 2024",
    featureId: "parcels.2",
    focus: { center: [20, 10], bounds: null },
    properties: { year: 2024, label: "Current" },
  });
  assert.equal(Object.isFrozen(observation), true);
  assert.equal(Object.isFrozen(observation.focus), true);
  assert.equal(Object.isFrozen(observation.properties), true);
});

test("feature focus uses returned geographic bounds independently of the click", () => {
  const bbox = [10, 20, 12, 24];
  const observation = vectorInspectionObservation({
    feature: { geometry: null, bbox, properties: {} },
    target: { sourceId: "catalog|focus", label: "Focus layer" },
    inspectionPosition: { lng: 9.99, lat: 21.5 },
  });
  assert.deepEqual(observation.focus, { center: [11, 22], bounds: bbox });
  assert.notEqual(observation.focus.bounds, bbox);
  assert.equal(Object.isFrozen(observation.focus.bounds), true);
  assert.equal(Object.isFrozen(bbox), false);
  bbox[0] = 0;
  assert.equal(observation.focus.bounds[0], 10);
});

test("inspector queries composed visible targets and navigates overlapping features", async () => {
  const requestedLayers = [];
  const requestedProperties = [];
  const features = [
    {
      type: "Feature",
      bbox: [1, 1, 2, 2],
      geometry: { type: "Polygon", coordinates: [
        [[1, 1], [2, 1], [2, 2], [1, 1]],
      ] },
      properties: { name: "First", geometry: "hidden" },
    },
    {
      type: "Feature",
      bbox: [7, 7, 8, 8],
      geometry: { type: "Polygon", coordinates: [
        [[7, 7], [8, 7], [8, 8], [7, 7]],
      ] },
      properties: { name: "Second" },
    },
  ];
  const h = createFixture(async (_url, { body: parameters }) => {
    assert.deepEqual(JSON.parse(parameters.get("vector_style")), POLYGON_STYLE);
    assert.equal(parameters.get("vector_feature_bounds"), "true");
    requestedLayers.push(parameters.get("layers"));
    requestedProperties.push(parameters.get("propertyName"));
    return {
      ok: true,
      json: async () => ({ type: "FeatureCollection", features }),
    };
  });
  await h.controller.inspect(inspectionEvent(12, 24));
  assert.deepEqual(h.inspectionChanges, [true]);
  assert.equal(h.handlers.has("click"), false);
  assert.deepEqual(requestedLayers, ["eolab:parcels"]);
  assert.deepEqual(requestedProperties, ["name,rank"]);
  assert.equal(h.documentContext.querySelector("#vector-feature-status").textContent,
    "2 features found.");
  assert.equal(h.documentContext.querySelector("#vector-feature-layer").textContent,
    "Parcels");
  assert.equal(h.documentContext.querySelector("#vector-feature-position").textContent,
    "1 of 2");
  assert.equal(h.highlights.length, 1);
  assert.deepEqual(h.sampleChanges.map((sample) => sample.state), [
    "loading",
    "ready",
  ]);
  assert.equal(h.sampleChanges[1].observations.length, 2);
  assert.equal(Object.isFrozen(h.sampleChanges[1]), true);
  assert.equal(
    h.documentContext.querySelector("#open-vector-time-series").disabled,
    false,
  );
  assert.equal(
    h.documentContext.querySelector("#vector-time-series-action-help").textContent,
    "Compare numeric fields.",
  );
  h.documentContext.querySelector("#open-vector-time-series")
    .dispatchEvent(new Event("click"));
  assert.equal(h.timeSeriesRequests, 1);
  h.documentContext.querySelector("#next-vector-feature")
    .dispatchEvent(new Event("click"));
  assert.equal(h.documentContext.querySelector("#vector-feature-position").textContent,
    "2 of 2");
  assert.equal(h.highlights.length, 2);
  assert.equal(h.removedLayers.length, 1);
  assert.equal(h.currentObservationChanges.at(-1).properties.name, "Second");
  const zoomButton = h.documentContext.querySelector(
    "#zoom-inspected-vector-feature",
  );
  assert.equal(zoomButton.disabled, false);
  zoomButton.dispatchEvent(new Event("click"));
  assert.deepEqual(h.featureZoomRequests, [{
    center: [7.5, 7.5], bounds: [7, 7, 8, 8],
  }]);
  assert.deepEqual(h.currentNavigationChanges.at(-1), {
    position: 2,
    total: 2,
    canPrevious: true,
    canNext: false,
  });
  const styleButton = h.documentContext.querySelector(
    "#style-inspected-vector-layer",
  );
  assert.equal(styleButton.hidden, false);
  assert.equal(styleButton.disabled, false);
  assert.equal(styleButton.getAttribute("aria-label"), "Style Parcels");
  styleButton.dispatchEvent(new Event("click"));
  assert.deepEqual(h.styleRequests, ["catalog|parcels"]);
  h.controller.setStyleEditingEnabled(false);
  h.controller.navigateResult("previous");
  assert.equal(h.currentObservationChanges.at(-1).properties.name, "First");
  assert.equal(styleButton.hidden, true);
  styleButton.dispatchEvent(new Event("click"));
  assert.deepEqual(h.styleRequests, ["catalog|parcels"]);
  h.controller.setStyleEditingEnabled(true);
  assert.equal(styleButton.hidden, false);
  assert.deepEqual(h.currentNavigationChanges.at(-1), {
    position: 1,
    total: 2,
    canPrevious: false,
    canNext: true,
  });
  zoomButton.dispatchEvent(new Event("click"));
  assert.deepEqual(h.featureZoomRequests.at(-1), {
    center: [1.5, 1.5], bounds: [1, 1, 2, 2],
  });
  assert.throws(() => h.controller.navigateResult("later"), /direction/);
});

test("inspector presents out-of-order layer results progressively in map order", async () => {
  const resolvers = new Map();
  let elapsedMilliseconds = 0;
  const h = createFixture((_url, { body }) => new Promise((resolve) => {
    const layerName = body.get("layers");
    resolvers.set(layerName, resolve);
  }), { now: () => elapsedMilliseconds });
  h.targets.push({
    sourceId: "catalog|habitats",
    label: "Habitats",
    bbox: [0, 0, 10, 10],
    publication: {
      layerName: "eolab:habitats",
      styleName: "vector-polygon",
      style: POLYGON_STYLE,
    },
    geometryKind: "polygon",
    propertyNames: ["name"],
    primaryGeometry: "geometry",
  });

  const inspection = h.controller.inspect(inspectionEvent(12, 24));
  assert.deepEqual(h.inspectionChanges, [true]);
  assert.equal(
    h.documentContext.querySelector("#vector-feature-status").textContent,
    "Inspecting 2 visible vector layers…",
  );

  elapsedMilliseconds = 400;
  resolvers.get("eolab:habitats")({
    ok: true,
    json: async () => ({ type: "FeatureCollection", features: [{
      type: "Feature",
      geometry: null,
      properties: { name: "Habitat result" },
    }] }),
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(
    h.documentContext.querySelector("#vector-feature-layer").textContent,
    "Habitats",
  );
  assert.equal(
    h.documentContext.querySelector("#vector-feature-position").textContent,
    "1 of 1",
  );
  assert.equal(
    h.documentContext.querySelector("#vector-feature-status").textContent,
    "1 feature found · 1 of 2 layers inspected…",
  );
  assert.deepEqual(
    h.sampleChanges.map((sample) => sample.state),
    ["loading", "loading"],
  );
  assert.equal(h.sampleChanges.at(-1).observations.length, 1);

  elapsedMilliseconds = 1200;
  resolvers.get("eolab:parcels")({
    ok: true,
    json: async () => ({ type: "FeatureCollection", features: [{
      type: "Feature",
      geometry: null,
      properties: { name: "Parcel result" },
    }] }),
  });
  await inspection;
  assert.equal(
    h.documentContext.querySelector("#vector-feature-layer").textContent,
    "Habitats",
  );
  assert.equal(
    h.documentContext.querySelector("#vector-feature-position").textContent,
    "2 of 2",
  );
  assert.equal(
    h.documentContext.querySelector("#vector-feature-status").textContent,
    "2 features found.",
  );
  assert.deepEqual(
    h.sampleChanges.at(-1).observations.map((observation) =>
      observation.layerLabel
    ),
    ["Parcels", "Habitats"],
  );
  h.documentContext.querySelector("#previous-vector-feature")
    .dispatchEvent(new Event("click"));
  assert.equal(
    h.documentContext.querySelector("#vector-feature-layer").textContent,
    "Parcels",
  );
});

test("current numeric feature actions publish separate plotting intents", async () => {
  const h = createFixture(async () => ({
    ok: true,
    json: async () => ({ type: "FeatureCollection", features: [{
      type: "Feature",
      geometry: null,
      properties: { node_nm: "North", R2000: 2, R2001: 4 },
    }, {
      type: "Feature",
      geometry: null,
      properties: { node_nm: "South", R2000: 3, R2001: 5 },
    }] }),
  }));
  await h.controller.inspect(inspectionEvent(12, 24));
  const profileButton = h.documentContext.querySelector(
    "#open-vector-feature-profile",
  );
  const selectedButton = h.documentContext.querySelector(
    "#open-vector-time-series",
  );
  assert.equal(profileButton.hidden, false);
  assert.equal(profileButton.disabled, false);
  assert.equal(selectedButton.disabled, false);
  profileButton.dispatchEvent(new Event("click"));
  selectedButton.dispatchEvent(new Event("click"));
  assert.equal(h.featureProfileRequests, 1);
  assert.equal(h.timeSeriesRequests, 1);
  assert.equal(h.currentObservationChanges.at(-1).properties.node_nm, "North");
  h.controller.clearResults();
  assert.equal(h.currentObservationChanges.at(-1), null);
  assert.equal(h.currentNavigationChanges.at(-1), null);
  assert.equal(profileButton.disabled, true);
});

test("one feature explains why plotting across features is unavailable", async () => {
  const h = createFixture(async () => ({
    ok: true,
    json: async () => ({ type: "FeatureCollection", features: [{
      type: "Feature",
      geometry: null,
      properties: { node_nm: "North", R2000: 2, R2001: 4 },
    }] }),
  }));
  await h.controller.inspect(inspectionEvent(12, 24));
  assert.equal(
    h.documentContext.querySelector("#open-vector-time-series").disabled,
    true,
  );
  assert.equal(
    h.documentContext.querySelector("#vector-time-series-action-help").textContent,
    "Select at least two features to compare their fields.",
  );
});

test("an empty click closes the transient inspection progress", async () => {
  const h = createFixture(async () => ({
    ok: true,
    json: async () => ({ type: "FeatureCollection", features: [] }),
  }));
  await h.controller.inspect(inspectionEvent(2, 3));
  assert.deepEqual(h.inspectionChanges, [true, false]);
  assert.equal(
    h.documentContext.querySelector("#vector-feature-inspector").hidden,
    true,
  );
  assert.equal(
    h.documentContext.querySelector("#vector-feature-status").textContent,
    "No vector feature was found at that location.",
  );
  assert.deepEqual(
    h.sampleChanges.map((sample) => [sample.state, sample.message]),
    [
      ["loading", "Inspecting 1 visible vector layer…"],
      ["empty", "No vector feature was found at that location."],
    ],
  );
});

test("an empty click clears and closes a previous feature result", async () => {
  let features = [{
    type: "Feature",
    geometry: { type: "Point", coordinates: [1, 2] },
    properties: { name: "Previous" },
  }];
  let reads = 0;
  const h = createFixture(async () => {
    reads += 1;
    return { ok: true, json: async () => ({ type: "FeatureCollection", features }) };
  });
  await h.controller.inspect(inspectionEvent(2, 3));
  const previousObservations = h.sampleChanges.at(-1).observations;
  features = [];
  await h.controller.inspect(inspectionEvent(4, 5, 6, 7));
  assert.deepEqual(h.inspectionChanges, [true, true, false]);
  assert.equal(
    h.documentContext.querySelector("#vector-feature-inspector").hidden,
    true,
  );
  assert.equal(
    h.documentContext.querySelector("#vector-feature-result").hidden,
    true,
  );
  assert.equal(h.removedLayers.length, 1);
  assert.equal(h.sampleChanges.at(-1).state, "empty");
  assert.deepEqual(h.selectionNavigation.at(-1), { canPrevious: true, canNext: false });

  h.controller.navigateSelection("previous");
  assert.deepEqual(h.sampleChanges.at(-1).observations, previousObservations);
  assert.deepEqual(h.sampleChanges.at(-1).position, { lng: 5, lat: 5 });
  assert.equal(h.documentContext.querySelector("#vector-feature-result").hidden, false);
  assert.deepEqual(h.highlights.at(-1).feature.geometry.coordinates, [1, 2]);
  assert.deepEqual(h.selectionNavigation.at(-1), { canPrevious: false, canNext: true });

  h.controller.navigateSelection("next");
  assert.equal(h.sampleChanges.at(-1).state, "empty");
  assert.deepEqual(h.sampleChanges.at(-1).position, { lng: 6, lat: 7 });
  assert.equal(h.documentContext.querySelector("#vector-feature-inspector").hidden, false,
    "Browsing back to an empty map click keeps the open history controls visible");
  assert.equal(h.removedLayers.length, 2);
  assert.equal(reads, 2, "browsing saved results does not inspect again");
});

test("an actionable inspection failure still opens the inspector", async () => {
  const h = createFixture(async () => ({
    ok: false,
    status: 503,
    json: async () => ({ detail: "GeoServer is warming up." }),
  }));
  await h.controller.inspect(inspectionEvent(2, 3));
  assert.deepEqual(h.inspectionChanges, [true]);
  assert.equal(
    h.documentContext.querySelector("#vector-feature-inspector").hidden,
    false,
  );
  assert.equal(
    h.documentContext.querySelector("#vector-feature-status").textContent,
    "GeoServer is warming up.",
  );
  assert.equal(h.sampleChanges.at(-1).state, "empty");
});

test("selection history restores the highlighted feature and drops only the replaced forward entries", async () => {
  let ids = [1, 2];
  const h = createFixture(async () => ({
    ok: true,
    json: async () => ({
      type: "FeatureCollection",
      features: ids.map(id => ({
        type: "Feature", id: `parcels.${id}`, geometry: null, properties: { rank: id },
      })),
    }),
  }));
  await h.controller.inspect(inspectionEvent(2, 3));
  h.controller.navigateResult("next");
  ids = [3];
  await h.controller.inspect(inspectionEvent(4, 5));
  ids = [4];
  await h.controller.inspect(inspectionEvent(6, 7));
  const [last, middle, first] = h.selectionHistory.entries;
  assert.equal(h.selectionHistory.currentId, last.id);
  assert.match(first.label, /2 features/);
  h.controller.navigateSelection(first.id);
  assert.equal(h.currentObservationChanges.at(-1).featureId, "parcels.2");
  const sampleCount = h.sampleChanges.length, highlightCount = h.wmsHighlights.length;
  const panelChanges = h.inspectionChanges.length;
  h.controller.showResult(0);
  assert.equal(h.wmsHighlights.at(-1).options.featureid, "parcels.1");
  assert.equal(h.wmsHighlights.length, highlightCount + 1);
  assert.equal(h.sampleChanges.length, sampleCount);
  assert.equal(h.inspectionChanges.length, panelChanges);
  assert.equal(h.currentObservationChanges.at(-1).featureId, "parcels.1");
  assert.equal(h.selectionHistory.currentId, first.id);
  h.controller.navigateSelection(last.id);

  h.controller.navigateSelection("previous");
  assert.deepEqual(h.sampleChanges.at(-1).observations.map(o => o.properties.rank), [3]);
  h.controller.navigateSelection("previous");
  assert.deepEqual(h.sampleChanges.at(-1).observations.map(o => o.properties.rank), [1, 2]);
  assert.equal(h.wmsHighlights.at(-1).options.featureid, "parcels.1");
  assert.equal(h.currentNavigationChanges.at(-1).position, 1);
  assert.equal(h.sampleChangeKinds.at(-1).featureIndex, 0);

  ids = [2, 1];
  await h.controller.inspect(inspectionEvent(3, 4));
  assert.deepEqual(h.selectionNavigation.at(-1), { canPrevious: false, canNext: true });
  h.controller.navigateSelection("next");
  assert.deepEqual(h.sampleChanges.at(-1).observations.map(o => o.properties.rank), [3]);
  assert.deepEqual(h.selectionNavigation.at(-1), { canPrevious: true, canNext: true });

  h.controller.navigateSelection("previous");
  ids = [5, 6];
  await h.controller.inspect(inspectionEvent(8, 9));
  assert.deepEqual(h.selectionNavigation.at(-1), { canPrevious: true, canNext: false });
  h.controller.navigateSelection("previous");
  assert.deepEqual(h.sampleChanges.at(-1).observations.map(o => o.properties.rank), [2, 1]);
  h.controller.navigateSelection("next");
  assert.deepEqual(h.sampleChanges.at(-1).observations.map(o => o.properties.rank), [5, 6]);
  assert.deepEqual(h.selectionNavigation.at(-1), { canPrevious: true, canNext: false });
  const replacement = h.selectionHistory.currentId;
  assert.deepEqual(h.selectionHistory.entries.map(entry => entry.id), [replacement, first.id]);
  assert.notEqual(replacement, last.id);
  h.controller.navigateSelection(middle.id);
  assert.equal(h.selectionHistory.currentId, replacement, "A discarded entry cannot navigate to another selection");
});

test("closing Features retains partial observations and failed layers when another read is pending", async () => {
  let finishLastRead;
  const h = createFixture(async (_url, { body }) => {
    if (body.get("layers") === "eolab:slow") return new Promise(resolve => { finishLastRead = resolve; });
    if (body.get("layers") === "eolab:offline") return { ok: false, status: 503 };
    return { ok: true, json: async () => ({ type: "FeatureCollection", features: [
      { type: "Feature", geometry: null, properties: { area: 19 } },
      { type: "Feature", geometry: null, properties: { area: 43 } },
    ] }) };
  });
  for (const name of ["slow", "offline"]) {
    const target = h.targets[0];
    h.targets.push({ ...target, sourceId: name, publication: { ...target.publication, layerName: "eolab:" + name } });
  }
  const inspection = h.controller.inspect(inspectionEvent(1, 1));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.sampleChanges.at(-1).failedLayers, 1);
  h.documentContext.querySelector("#close-vector-inspector").dispatchEvent(new Event("click"));
  const sample = h.sampleChanges.at(-1);
  assert.equal(sample.state, "interrupted");
  assert.equal(sample.failedLayers, 1);
  assert.deepEqual(sample.observations.map(row => row.properties.area), [19, 43]);
  assert.match(sample.message, /stopped before all layers/i);
  finishLastRead({ ok: true, json: async () => ({ type: "FeatureCollection", features: [] }) });
  assert.equal(await inspection, false);
  assert.equal(h.sampleChanges.at(-1), sample);
  h.controller.destroy();
});

test("returning to a completed selection supersedes pending reads and skips failed reads", async () => {
  let finishPending, pendingSignal;
  const h = createFixture(async (_url, { body, signal }) => {
    if (body.get("x") === "2") {
      pendingSignal = signal;
      return new Promise(resolve => { finishPending = resolve; });
    }
    if (body.get("x") === "3") return { ok: false, status: 503, json: async () => ({}) };
    return {
      ok: true,
      json: async () => ({ type: "FeatureCollection", features: [{
        type: "Feature", id: "parcels.1", geometry: null, properties: { rank: 7 },
      }] }),
    };
  });
  await h.controller.inspect(inspectionEvent(1, 1));
  const pending = h.controller.inspect(inspectionEvent(2, 2));
  assert.equal(h.sampleChanges.at(-1).state, "loading");
  assert.deepEqual(h.selectionNavigation.at(-1), { canPrevious: true, canNext: false });
  h.controller.navigateSelection("previous");
  assert.equal(pendingSignal.aborted, true);
  finishPending({ ok: true, json: async () => ({ type: "FeatureCollection", features: [] }) });
  assert.equal(await pending, false);
  assert.equal(h.sampleChanges.at(-1).observations[0].properties.rank, 7);

  await h.controller.inspect(inspectionEvent(3, 3));
  assert.equal(h.sampleChanges.at(-1).failedLayers, 1);
  assert.deepEqual(h.selectionNavigation.at(-1), { canPrevious: true, canNext: false });
  h.controller.navigateSelection("previous");
  assert.equal(h.sampleChanges.at(-1).observations[0].properties.rank, 7);
  assert.deepEqual(h.selectionNavigation.at(-1), { canPrevious: false, canNext: false });
});

test("inspector skips targets outside their authoritative Catalog bounds", async () => {
  const requestedLayers = [];
  const h = createFixture(async (_url, { body }) => {
    requestedLayers.push(
      body.get("layers"),
    );
    return {
      ok: true,
      json: async () => ({
        type: "FeatureCollection",
        features: [{
          type: "Feature",
          geometry: { type: "Point", coordinates: [5, 5] },
          properties: { name: "Inside" },
        }],
      }),
    };
  });
  h.targets.push({
    sourceId: "catalog|distant",
    label: "Distant points",
    bbox: [20, 20, 30, 30],
    publication: {
      layerName: "eolab:distant",
      styleName: "vector-point",
      style: normalizeVectorStyle({ ...POLYGON_STYLE, geometryKind: "point", pointSize: 8 }),
    },
    geometryKind: "point",
    propertyNames: ["name"],
    primaryGeometry: "geometry",
  });

  await h.controller.inspect(inspectionEvent(2, 3));
  assert.deepEqual(requestedLayers, ["eolab:parcels"]);
  assert.deepEqual(h.inspectionChanges, [true]);

  await h.controller.inspect(inspectionEvent(4, 5, 50, 50));
  assert.deepEqual(requestedLayers, ["eolab:parcels"]);
  assert.deepEqual(h.inspectionChanges, [true, false]);
  assert.equal(
    h.documentContext.querySelector("#vector-feature-result").hidden,
    true,
  );
  assert.equal(h.removedLayers.length, 1);
  assert.equal(h.sampleChanges.at(-1).state, "empty");
});

test("inspector validates the composition target contract at its boundary", () => {
  const h = createFixture(async () => {
    throw new Error("No request expected.");
  });
  h.targets[0].publication.layerName = null;
  assert.throws(
    () => h.controller.syncVisibleLayers(),
    /Invalid vector feature inspection target/,
  );
});

test("suspending picking restores the completed feature set and ignores a late replacement", async () => {
  let finishPending, pendingSignal;
  let requests = 0;
  /** Return one distinguishable feature for the inspector. @param {number} rank Attribute value. @return {Object} WMS response. */
  const featureResponse = rank => ({
    ok: true,
    json: async () => ({ type: "FeatureCollection", features: [{
      type: "Feature", id: "parcels." + rank, geometry: null, properties: { rank },
    }] }),
  });
  const h = createFixture(async (_url, { body, signal }) => {
    requests += 1;
    if (body.get("x") === "2") {
      pendingSignal = signal;
      return new Promise(resolve => { finishPending = resolve; });
    }
    return featureResponse(7);
  });
  await h.controller.inspect(inspectionEvent(1, 1));
  const retained = h.sampleChanges.at(-1).observations;
  const pending = h.controller.inspect(inspectionEvent(2, 2));
  assert.equal(h.sampleChanges.at(-1).state, "loading");
  h.controller.setPickingEnabled(false);
  assert.equal(pendingSignal.aborted, true);
  assert.equal(h.sampleChanges.at(-1).state, "ready");
  assert.deepEqual(h.sampleChanges.at(-1).observations, retained);
  finishPending(featureResponse(99));
  assert.equal(await pending, false);
  assert.deepEqual(h.sampleChanges.at(-1).observations, retained);
  assert.equal(await h.controller.inspect(inspectionEvent(3, 3)), false);
  assert.equal(requests, 2);
  h.controller.setPickingEnabled(true);
  assert.equal(await h.controller.inspect(inspectionEvent(3, 3)), true);
  assert.equal(requests, 3);
});

test("Inspect point retires unavailable hits and finishes interrupted reads on Back", async t => {
  for (const keepSelection of [false, true]) await t.test(keepSelection ? "another task is open" : "point is open", async () => {
    const response = {ok: true, json: async () => ({type: "FeatureCollection", features: [
      {type: "Feature", id: "parcels.7", geometry: null, properties: {name: "Marsh"}},
    ]})};
    let finish;
    const h = createFixture(async () => finish === null ? new Promise(resolve => { finish = resolve; }) : response);
    const page = new PointInspectionView(h.documentContext, {getAttributes: (...args) => h.controller.pointAttributes(...args)});
    const results = h.documentContext.querySelector("#point-feature-results");
    const status = h.documentContext.querySelector("#point-feature-status");
    const event = inspectionEvent(2, 3);
    const inspect = () => {
      page.begin(event.latlng, true);
      return h.controller.inspect(event, {keepSelection, onPointSample: sample => page.setFeatureSample(sample)});
    };
    page.setAvailability({featurePicking: true});
    try {
      await inspect();
      assert.equal(h.documentContext.querySelector("#point-feature-count").textContent, "1 vector feature");
      assert.equal(h.documentContext.querySelector("#point-feature-name").textContent, "Marsh");
      h.targets[0].publication = {...h.targets[0].publication, layerName: "eolab:filtered-parcels"};
      h.controller.syncVisibleLayers();
      assert.equal(results.children.length, 0);
      assert.match(status.textContent, /changed/i);
      for (const reason of ["mode", "layer"]) {
        finish = null;
        const pending = inspect();
        assert.match(status.textContent, /looking/i);
        if (reason === "mode") {
          h.controller.setPickingEnabled(false);
          h.controller.setPickingEnabled(true);
        } else {
          h.targets[0].publication = {...h.targets[0].publication, layerName: "eolab:other-parcels"};
          h.controller.syncVisibleLayers();
        }
        assert.match(status.textContent, reason === "mode" ? /stopped|cancelled/i : /changed/i);
        const terminal = status.textContent;
        finish(response);
        await pending;
        assert.equal(status.textContent, terminal);
        assert.equal(results.children.length, 0);
      }
    } finally { h.controller.destroy(); }
  });
});

test("a newer click owns presentation and closing does not disable later inspection", async () => {
  const resolvers = [];
  const h = createFixture((url, options) => new Promise((resolve, reject) => {
    options.signal.addEventListener("abort", () => {
      const error = new Error("aborted");
      error.name = "AbortError";
      reject(error);
    });
    resolvers.push(resolve);
  }));
  const first = h.controller.inspect(inspectionEvent(1, 1));
  const second = h.controller.inspect(inspectionEvent(2, 2));
  resolvers[1]({
    ok: true,
    json: async () => ({ type: "FeatureCollection", features: [{
      type: "Feature", geometry: null, properties: { name: "Newest" },
    }] }),
  });
  await Promise.all([first, second]);
  assert.equal(h.documentContext.querySelector("#vector-feature-status").textContent,
    "1 feature found.");

  h.documentContext.querySelector("#close-vector-inspector")
    .dispatchEvent(new Event("click"));
  assert.equal(
    h.documentContext.querySelector("#vector-feature-inspector").hidden,
    true,
  );
  assert.equal(h.documentContext.activeElement, h.mapContainer);

  const reopened = h.controller.inspect(inspectionEvent(3, 3));
  resolvers[2]({
    ok: true,
    json: async () => ({ type: "FeatureCollection", features: [] }),
  });
  await reopened;
  assert.equal(
    h.documentContext.querySelector("#vector-feature-inspector").hidden,
    true,
  );

  h.targets.length = 0;
  h.controller.syncVisibleLayers();
  assert.equal(h.handlers.has("click"), false);
  assert.deepEqual(h.inspectionChanges, [true, true, false, true, false]);
  assert.equal(h.sampleChanges.at(-1).state, "invalidated");
});

test("Escape dismisses a pending inspection and keeps map-originated focus on the map", async () => {
  let signal;
  const h = createFixture((_url, options) => {
    signal = options.signal;
    return new Promise((_resolve, reject) => signal.addEventListener("abort", () => {
      reject(new DOMException("Cancelled", "AbortError"));
    }));
  });
  const pending = h.controller.inspect(inspectionEvent(2, 3));
  const close = h.documentContext.querySelector("#close-vector-inspector");
  assert.equal(h.documentContext.querySelector("#vector-feature-inspector").contains(close), false);
  close.focus();
  const event = pressEscape(h.documentContext, close);
  await pending;
  assert.equal(event.defaultPrevented, true);
  assert.equal(signal.aborted, true);
  assert.deepEqual(h.controller.results, []);
  assert.equal(h.documentContext.querySelector("#vector-feature-result").hidden, true);
  assert.equal(h.documentContext.querySelector("#vector-feature-inspector").hidden, true);
  assert.equal(h.documentContext.activeElement, h.mapContainer);
  const nextInspection = h.controller.inspect(inspectionEvent(3, 4));
  const survivingTab = h.documentContext.createElement("button");
  close.addEventListener("click", () => survivingTab.focus());
  h.mapContainer.focus();
  const plotControl = h.documentContext.createElement("button");
  assert.equal(pressEscape(h.documentContext, plotControl).defaultPrevented, false,
    "an Escape from another tool still belongs to it after it returns focus to the map");
  assert.equal(signal.aborted, false);
  const retained = h.documentContext.querySelector("#vector-feature-inspector");
  retained.setAttribute("aria-hidden", "true");
  assert.equal(pressEscape(h.documentContext, h.mapContainer).defaultPrevented, false,
    "a retained feature page must leave Escape with the current map task");
  assert.equal(signal.aborted, false);
  retained.setAttribute("aria-hidden", "false");
  pressEscape(h.documentContext, h.mapContainer);
  assert.equal(await nextInspection, false);
  assert.equal(h.documentContext.activeElement, h.mapContainer, "the dock must not take focus from the map");
  assert.equal(h.documentContext.querySelector("#vector-feature-inspector").hidden, true);
  h.controller.destroy();
});

test("changing the visible vector set invalidates results but retains inspection", async () => {
  const h = createFixture(async () => ({
    ok: true,
    json: async () => ({
      type: "FeatureCollection",
      features: [{
        type: "Feature",
        geometry: null,
        properties: { score: 3 },
      }],
    }),
  }));
  await h.controller.inspect(inspectionEvent(2, 3));
  await h.controller.inspect(inspectionEvent(4, 5, 6, 7));
  h.controller.navigateSelection("previous");
  assert.deepEqual(h.selectionNavigation.at(-1), { canPrevious: false, canNext: true });
  h.targets.push({
    sourceId: "catalog|habitats",
    label: "Habitats",
    bbox: [0, 0, 10, 10],
    publication: {
      layerName: "eolab:habitats",
      styleName: "vector-polygon",
      style: POLYGON_STYLE,
    },
    geometryKind: "polygon",
    propertyNames: ["score"],
    primaryGeometry: "geometry",
  });
  h.controller.syncVisibleLayers();
  assert.equal(
    h.documentContext.querySelector("#vector-feature-status").textContent,
    "The selected layer or filter changed. Select the features again.",
  );
  assert.equal(h.sampleChanges.at(-1).state, "invalidated");
  assert.deepEqual(h.selectionNavigation.at(-1), { canPrevious: false, canNext: false });
  h.controller.navigateSelection("next");
  assert.equal(h.sampleChanges.at(-1).state, "invalidated");
  assert.equal(
    h.documentContext.querySelector("#vector-feature-inspector").hidden,
    false,
  );
});

test("crossing catalog bounds allow inspection on both sides and exclude Greenwich", async () => {
  let requests = 0;
  const h = createFixture(async () => {
    requests += 1;
    return { ok: true, json: async () => ({ type: "FeatureCollection", features: [] }) };
  });
  h.targets[0].bbox = [170, -10, -170, 10];
  h.controller.syncVisibleLayers();
  for (const longitude of [170, 175, 180, -180, -175, -170]) {
    await h.controller.inspect(inspectionEvent(12, 24, longitude, 0));
  }
  assert.equal(requests, 6);
  for (const [longitude, latitude] of [[0, 0], [169, 0], [-169, 0], [175, 11], [-175, -11]]) {
    await h.controller.inspect(inspectionEvent(12, 24, longitude, latitude));
  }
  assert.equal(requests, 6);
});

test("inspection still rejects invalid catalog bounds", () => {
  for (const bbox of [[181, 0, 0, 1], [0, 0, -181, 1], [0, -91, 1, 0],
                     [0, 0, 1, 91], [0, 2, 1, 1], [NaN, 0, 1, 1]]) {
    const h = createFixture(async () => { throw new Error("No request expected."); });
    h.targets[0].bbox = bbox;
    assert.throws(() => h.controller.syncVisibleLayers(), /Invalid vector feature inspection target/);
  }
});


test("unavailable feature location keeps attributes and explains the rejected zoom", async () => {
  const h = createFixture(async () => ({
    ok: true,
    json: async () => ({ type: "FeatureCollection", features: [{
      type: "Feature", id: "parcels.42", geometry: null, bbox: null,
      properties: { name: "Selected parcel" },
    }] }),
  }));
  h.controller.onFeatureZoomRequested = focus => {
    assert.equal(focus.bounds, null);
    return false;
  };
  await h.controller.inspect(inspectionEvent(12, 24));
  const zoom = h.documentContext.querySelector("#zoom-inspected-vector-feature");
  zoom.dispatchEvent(new Event("click"));
  assert.equal(zoom.disabled, true);
  assert.equal(h.documentContext.querySelector("#vector-feature-status").textContent,
    "Feature location is unavailable.");
  assert.equal(h.currentObservationChanges.at(-1).properties.name, "Selected parcel");
  h.targets[0] = {...h.targets[0], label: "Renamed parcels"};
  h.controller.syncVisibleLayers();
  assert.equal(zoom.disabled, true);
  assert.equal(h.documentContext.querySelector("#vector-feature-status").textContent,
    "Feature location is unavailable.");
  h.controller.destroy();
});


test("paging away from a feature without bounds clears obsolete zoom failure text", async () => {
  const h = createFixture(async () => ({
    ok: true,
    json: async () => ({ type: "FeatureCollection", features: [
      { type: "Feature", id: "parcels.1", geometry: null, bbox: null, properties: {} },
      { type: "Feature", id: "parcels.2", geometry: null, bbox: [1, 1, 2, 2], properties: {} },
    ] }),
  }));
  h.controller.onFeatureZoomRequested = focus => focus.bounds !== null;
  await h.controller.inspect(inspectionEvent(12, 24));
  const zoom = h.documentContext.querySelector("#zoom-inspected-vector-feature");
  const status = h.documentContext.querySelector("#vector-feature-status");
  zoom.dispatchEvent(new Event("click"));
  assert.match(status.textContent, /unavailable/);
  h.controller.navigateResult("next");
  assert.equal(status.textContent, "2 features found.");
  assert.equal(zoom.disabled, false);
  zoom.dispatchEvent(new Event("click"));
  assert.equal(status.textContent, "2 features found.");
  h.controller.destroy();
});

test("repeated lassos change exact membership, retain the filter and undo a clear", async t => {
  const big = "9007199254740993";
  const batches = [
    [["2", big], 1], [["2", "5"], 1], [["2", "9"], 1], [["5"], 1], [[], 0],
    [["7"], 0], [["7"]], [[], 0],
  ];
  const h = createFixture(async () => {
    const [ids, fullyInside] = batches.shift();
    return Response.json({featureIds: ids, matched: ids.length, fullyInside,
      features: ids.map(id => ({id, properties: {name: "Road " + id}})),
      geometry: {type: "FeatureCollection", features: ids.map(id => ({type: "Feature", id,
        properties: {}, geometry: {type: "LineString", coordinates: [[0, 0], [1, 1]]}}))}});
  });
  t.after(() => h.controller.destroy());
  const target = h.selectionTargets[0];
  target.selection.filter = {enabled: true, rules: [{field: "kind", value: "road"}]};
  const signal = new AbortController().signal;
  await h.controller.inspectSelection(target, lassoPolygon, signal, "replace");
  assert.match(h.displays.at(-1).report, /1 fully inside · 1 crossing/);
  await h.controller.inspectSelection(target, lassoPolygon, signal, "add");
  assert.deepEqual(h.sampleChanges.at(-1).selection.filter, {...target.selection.filter, featureIds: ["2", big, "5"]});
  assert.match(h.displays.at(-1).report, /1 added/);
  assert.equal(h.displays.at(-1).report, "2 matched (1 fully inside) · 1 added · 1 already selected");
  await h.controller.inspectSelection(target, lassoPolygon, signal, "remove");
  assert.deepEqual(h.sampleChanges.at(-1).selection.filter.featureIds, [big, "5"]);
  assert.deepEqual(h.displays.at(-1).geometry.features.map(f => f.id), [big, "5"]);
  assert.equal(h.displays.at(-1).report, "2 matched (1 fully inside) · 1 removed · 1 outside selection");
  assert.equal(target.selection.filter.featureIds, undefined);
  h.controller.resetLasso(target);
  assert.equal(h.displays.at(-1).count, 0);
  h.controller.navigateSelection("previous");
  assert.deepEqual(h.sampleChanges.at(-1).selection.filter.featureIds, [big, "5"]);
  h.controller.navigateSelection("next");
  assert.equal(h.displays.at(-1).count, 0);
  await h.controller.inspectSelection(target, lassoPolygon, signal, "replace");
  assert.equal(h.displays.at(-1).report, "1 fully inside");
  await h.controller.inspectSelection(target, lassoPolygon, signal, "replace");
  assert.equal(h.displays.at(-1).report, "0 matched");
  await h.controller.inspectSelection(target, lassoPolygon, signal, "add");
  assert.equal(h.displays.at(-1).report, "1 matched (0 fully inside) · 1 added");
  await h.controller.inspectSelection(target, lassoPolygon, signal, "remove");
  assert.equal(h.displays.at(-1).report, "1 matched · 1 removed");
  await h.controller.inspectSelection(target, lassoPolygon, signal, "add");
  assert.equal(h.displays.at(-1).report, "0 matched · 0 added");
});

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { describeLayerSource } from "../src/map-layers/layer-stack-view.js";
import { RasterPins } from "../src/raster/pins.js";
import { initializeCatalogPaneControls, initializeDataSources } from "../src/catalog-pane-controller.js";
import { updateDatasetDetails } from "../src/catalog-inspector-view.js";
import { FakeRasterControlDocument } from "../test-support/raster/fake-controls-document.js";
import { getRasterUpload, getUpload } from "../src/uploads/api.js";

class FakeClassList {
  constructor() {
    this.tokens = new Set();
  }

  toggle(token, force) {
    if (force) {
      this.tokens.add(token);
    } else {
      this.tokens.delete(token);
    }
  }

  contains(token) {
    return this.tokens.has(token);
  }
}

class FakeElement extends EventTarget {
  constructor(attributes = {}, ownerDocument = null) {
    super();
    this.attributes = new Map(Object.entries(attributes));
    this.classList = new FakeClassList();
    this.hidden = false;
    this.dataset = {};
    this.isConnected = true;
    this.ownerDocument = ownerDocument;
    this.textContent = "";
  }

  getAttribute(name) {
    return this.attributes.get(name) ?? null;
  }

  setAttribute(name, value) {
    this.attributes.set(name, value);
  }

  append(element) { element.parentElement = this; }
  /** Record which control contains the source name before its arrow.
   * @param {FakeElement} element Source label.
   * @return {void}
   */
  prepend(element) { element.parentElement = this; }

  /** Replace the displayed details in the fake inspector.
   * @param {...HTMLElement} children Mounted content.
   * @return {void}
   */
  replaceChildren(...children) { this.children = children; }

  focus() {
    this.ownerDocument.activeElement = this;
  }
}

function createCatalogPaneFixture() {
  const document = { activeElement: null, querySelector: null };
  const layout = new FakeElement({}, document);
  const inspectorPane = new FakeElement({}, document);
  inspectorPane.hidden = true;
  const inspectorBody = new FakeElement({}, document);
  const inspectorHeading = new FakeElement({}, document);
  inspectorPane.contains = target => target === inspectorHeading;
  const closeItemDetails = new FakeElement({}, document);
  const content = new FakeElement({}, document);
  const elements = new Map([
    ["#catalog-layout", layout],
    ["#catalog-search", new FakeElement({}, document)],
    ["#map-layers-heading", new FakeElement({}, document)],
    ["#catalog-item-inspector", inspectorPane],
    ["#catalog-item-context", new FakeElement({}, document)],
    ["#catalog-inspector-content", content],
    ["#catalog-inspector-body", inspectorBody],
    ["#catalog-inspector-heading", inspectorHeading],
    ["#close-catalog-item-details", closeItemDetails],
    ["#close-open-details", new FakeElement({}, document)],
    ["#catalog-details-back", new FakeElement({}, document)],
    ["#expand-catalog-details", new FakeElement({}, document)],
    ["#map-inspection-tab-details", new FakeElement({}, document)],
  ]);
  document.querySelector = selector => elements.get(selector) ?? null;
  const dock = {
    back: () => document.querySelector("#catalog-details-back").dispatchEvent(new Event("click")),
    get destination() { return document.querySelector("#catalog-details-back").textContent.slice("Back to ".length); },
  };
  const pane = initializeCatalogPaneControls(document, title => { dock.title = title; }, () => { layout.inert = false; });
  return {closeItemDetails, content, document, dock, inspectorBody, inspectorHeading, inspectorPane, layout, pane,
    resultsBody: new FakeElement({}, document)};
}

test("Add data focuses each mounted search and offers only the map's available sources", () => {
  const fixture = createCatalogPaneFixture();
  const bar = new FakeElement(), shortcut = new FakeElement(), picker = new FakeElement(), label = new FakeElement();
  const menu = new FakeElement(), uploads = new FakeElement(), drawings = new FakeElement(), shared = new FakeElement();
  const choices = ["catalog", "uploads", "drawings", "shared"].map((value, index) => {
    const button = new FakeElement({}, fixture.document);
    button.value = value;
    button.textContent = ["Catalog", "Your uploads", "Drawing layers", "Shared layers"][index];
    return button;
  });
  menu.querySelectorAll = () => choices;
  menu.hidePopover = () => { menu.open = false; };
  menu.matches = () => menu.open;
  const lookup = fixture.document.querySelector;
  const extra = new Map([["#add-data-actions", bar], ["#toggle-catalog-workspace", shortcut], ["#choose-data-source", picker],
    ["#close-add-data", new FakeElement()], ["#data-source-name", label], ["#data-source-options", menu], ["#source-uploads", uploads], ["#source-drawings", drawings], ["#source-shared", shared]]);
  fixture.document.querySelector = selector => extra.get(selector) ?? lookup(selector);
  const panes = [fixture.layout, uploads, drawings, shared];
  const searches = panes.map(pane => {
    const search = new FakeElement({}, fixture.document);
    pane.querySelector = () => search;
    return search;
  });
  const sources = [], data = initializeDataSources(fixture.document, name => sources.push(name));
  data.setAvailableSources({catalog: true, uploads: true, drawings: true, shared: true});
  fixture.resultsBody.scrollTop = 180;
  searches[0].value = "river";
  shortcut.setAttribute("aria-expanded", "false");
  const opening = Object.assign(new Event("beforetoggle"), {newState: "open"});
  menu.dispatchEvent(opening);
  assert.deepEqual(sources, ["catalog"], "opening the picker must reveal the current source");
  assert.notEqual(fixture.document.activeElement, searches[0], "leave focus available for the menu");
  shortcut.setAttribute("aria-expanded", "true");
  menu.dispatchEvent(opening);
  assert.deepEqual(sources, ["catalog"], "opening the menu again must not reload a visible source");
  sources.length = 0;
  for (const choice of [...choices, choices[0]]) {
    data.open(choice.value);
    assert.deepEqual(panes.map(pane => pane.hidden), choices.map(button => button !== choice));
    assert.equal(fixture.document.activeElement, searches[choices.indexOf(choice)]);
    assert.equal(label.textContent, choice.textContent);
    assert.equal(label.parentElement, picker);
    assert.equal(picker.getAttribute("aria-label"), `${choice.textContent}, choose a data source`);
    assert.equal(shortcut.value, choice.value, "reopening Add data keeps the source named on the button");
    assert.deepEqual(choices.filter(button => button.getAttribute("aria-current") === "true"), [choice]);
  }
  assert.deepEqual(sources, ["catalog", "uploads", "drawings", "shared", "catalog"]);
  assert.equal(fixture.resultsBody.scrollTop, 180);
  assert.equal(searches[0].value, "river");
  assert.equal(picker.hidden, false);
  sources.length = 0;
  data.setAvailableSources({catalog: true, uploads: false, shared: false});
  for (const name of ["catalog", "uploads", "drawings", "shared"]) data.open(name);
  assert.equal(picker.hidden, true);
  assert.deepEqual(panes.map(pane => pane.hidden), [false, true, true, true]);
  shortcut.disabled = true;
  data.open("catalog");
  assert.deepEqual(sources, ["catalog"]);
  shortcut.disabled = false;
  data.setAvailableSources({catalog: false, uploads: true, shared: false});
  assert.equal(shortcut.value, "uploads");
  assert.equal(label.parentElement, shortcut, "a single source stays visible on Add data");
  assert.equal(picker.hidden, true);
  assert.deepEqual(panes.map(pane => pane.hidden), [true, false, true, true]);
  data.open("catalog");
  data.open(shortcut.value);
  assert.equal(fixture.document.activeElement, searches[1], "visitors can reach their private uploads");
  assert.deepEqual(sources, ["catalog", "uploads"]);
  data.setAvailableSources({catalog: true, uploads: true, shared: false});
  assert.equal(shortcut.value, "catalog");
  assert.equal(picker.hidden, false);
  assert.deepEqual(choices.map(choice => choice.hidden), [false, false, true, true]);
  assert.equal(label.parentElement, picker);
  menu.open = true;
  choices[1].focus();
  bar.dispatchEvent(Object.assign(new Event("keydown", {cancelable: true}), {key: "ArrowDown"}));
  assert.equal(fixture.document.activeElement, choices[0]);
  data.setAvailableSources({catalog: false, uploads: false, shared: false});
  assert.ok(panes.every(pane => pane.hidden));
  data.open("uploads");
  assert.deepEqual(sources, ["catalog", "uploads"]);
});

test("Back restores the Catalog row and cancels pending work without resetting search", () => {
  const {document, dock, inspectorPane, inspectorHeading, inspectorBody, layout, pane} = createCatalogPaneFixture();
  const row = new FakeElement({}, document);
  layout.scrollTop = 1280;
  const visit = {title: "Fire", context: "Raster", destination: "Catalog", content: {}, opener: () => row, catalogActions: true};
  const signal = pane.showInspector(visit);
  assert.equal(inspectorPane.hidden, false);
  assert.equal(inspectorPane.dataset.catalogActions, "true");
  assert.equal(document.activeElement, inspectorHeading);
  assert.equal(inspectorBody.scrollTop, 0);
  layout.inert = true;
  pane.suspend();
  document.querySelector("#map-inspection-tab-details").dispatchEvent(new Event("click"));
  assert.equal(layout.inert, false, "resuming details restores the panel containing the Catalog result");
  assert.equal(document.activeElement, inspectorHeading);
  const expand = document.querySelector("#expand-catalog-details");
  expand.dispatchEvent(new Event("click"));
  assert.equal(expand.getAttribute("aria-pressed"), "true");
  const escape = Object.assign(new Event("keydown", {cancelable: true}), {key: "Escape"});
  inspectorPane.dispatchEvent(escape);
  assert.equal(escape.defaultPrevented, true);
  assert.equal(expand.getAttribute("aria-pressed"), "false");
  assert.equal(signal.aborted, true);
  assert.equal(document.activeElement, row);
  assert.equal(layout.scrollTop, 1280);
  assert.equal(layout.hidden, false);
  assert.equal(inspectorPane.hidden, true);
  pane.showInspector(visit);
  row.isConnected = false;
  document.querySelector("#close-catalog-item-details").dispatchEvent(new Event("click"));
  assert.equal(document.activeElement, document.querySelector("#catalog-search"));
});

test("only the latest source lookup can replace details and the Back target", async () => {
  const {pane, dock, inspectorHeading, document, inspectorPane} = createCatalogPaneFixture();
  const map = new AbortController();
  const first = new FakeElement({}, document);
  const last = new FakeElement({}, document);
  const early = Promise.withResolvers(), late = Promise.withResolvers();
  let pending;
  const older = pane.openAfterLookup(map.signal, signal => {
    pending = signal;
    return early.promise;
  }, title => pane.showInspector({title, destination: "AskEO", opener: () => first}));
  const newer = pane.openAfterLookup(map.signal, () => late.promise,
    title => pane.showInspector({title, destination: "AskEO", opener: () => last}));
  assert.equal(pending.aborted, true);
  late.resolve("Extreme drought");
  await newer;
  early.resolve("Severe drought");
  await older;
  assert.equal(inspectorHeading.textContent, "Extreme drought");
  assert.equal(dock.destination, "AskEO");
  dock.back();
  assert.equal(document.activeElement, last);

  const missing = Promise.withResolvers();
  const oldFailure = pane.openAfterLookup(map.signal, () => missing.promise, assert.fail);
  const visit = pane.showInspector({title: "Rain", destination: "Catalog", opener: () => first});
  missing.reject(new Error("Obsolete response"));
  await oldFailure;
  await assert.rejects(pane.openAfterLookup(map.signal, async () => { throw new Error("Access denied"); },
    assert.fail), /Access denied/);
  assert.equal(visit.aborted, false);
  assert.equal(inspectorHeading.textContent, "Rain");
  const dismissed = pane.openAfterLookup(map.signal, async () => "Snow", assert.fail);
  dock.back();
  await dismissed;
  assert.equal(inspectorPane.hidden, true);
  const stale = pane.openAfterLookup(map.signal, async () => "Ice", assert.fail);
  map.abort();
  await stale;
});

test("Back follows a renamed copy, restoring provenance, focus and scroll. Removal drops both levels", () => {
  const {document, inspectorBody, content, inspectorPane, pane, dock, layout} = createCatalogPaneFixture();
  let row = new FakeElement({}, document);
  const source = new FakeElement({}, document);
  const updates = [], visible = [];
  const copy = {title: "Change", context: "Result", destination: "Map layers", content: {}, opener: () => row,
    layerKey: "copy", onVisibility: shown => visible.push(shown), update: (layer, position) => {
      updates.push([layer.visible, position]);
      return "Result";
    }};
  const dataset = {title: "Canopy", context: "Dataset", content: {}, opener: () => source};
  const signal = pane.showInspector(copy);
  inspectorBody.scrollTop = 302;
  pane.showInspector(dataset, true);
  assert.equal(inspectorBody.scrollTop, 0);
  assert.equal(dock.destination, "Change");
  assert.deepEqual(visible, [true]);
  layout.inert = true;
  pane.suspend();
  assert.equal(inspectorPane.hidden, true);
  assert.equal(signal.aborted, false);
  document.querySelector("#map-inspection-tab-details").dispatchEvent(new Event("click"));
  assert.equal(layout.inert, false, "resuming a layer's source restores the panel containing Map layers");
  assert.equal(inspectorPane.hidden, false);
  assert.deepEqual(visible, [true, false, true]);
  pane.refreshLayer([{key: "original"}, {key: "copy", label: "West", visible: false}]);
  assert.equal(dock.destination, "West");
  assert.equal(dock.title, "Canopy");
  assert.deepEqual(updates, [[false, 2]]);
  dock.back();
  assert.equal(dock.title, "West");
  assert.equal(dock.destination, "Map layers");
  assert.equal(inspectorBody.scrollTop, 302);
  assert.equal(document.activeElement, source);
  assert.equal(content.children[0], copy.content);
  assert.equal(signal.aborted, false);
  row = new FakeElement({}, document);
  dock.back();
  assert.equal(document.activeElement, row);
  assert.equal(signal.aborted, true);

  assert.deepEqual(visible, [true, false, true, false]);
  const next = pane.showInspector(copy);
  pane.showInspector(dataset, true);
  pane.refreshLayer([{key: "original"}]);
  assert.equal(next.aborted, true);
  assert.equal(visible.at(-1), false);
  assert.equal(inspectorPane.hidden, true);
  assert.deepEqual(content.children, []);

  const range = pane.showInspector({...copy, matches: layer => layer.source.jobId === "first"});
  pane.refreshLayer([{key: "copy", source: {jobId: "later"}}]);
  assert.equal(range.aborted, true, "the same temporal row can now display a different result");
  assert.equal(inspectorPane.hidden, true);
});

test("closing Add data only dismisses details opened from its own search results", () => {
  const {pane, document, dock, inspectorBody, inspectorPane} = createCatalogPaneFixture();
  const source = readFileSync(new URL("../src/main.js", import.meta.url), "utf8");
  const layout = source.slice(source.indexOf("onCatalogChange: open =>"), source.indexOf("onPanelVisibility: visible =>"));
  const toggle = new Function("catalogPaneControls", "return ({" + layout + "}).onCatalogChange;")(pane);
  const opener = () => new FakeElement({}, document);
  for (const nested of [false, true]) {
    const signal = pane.showInspector({layerKey: "copy", title: "Change", destination: "Map layers", opener});
    inspectorBody.scrollTop = 210;
    if (nested) pane.showInspector({title: "Rain", opener, catalogActions: true}, true);
    toggle(true);
    toggle(false);
    assert.equal(signal.aborted, false, "closing the Catalog must not retire a layer");
    assert.equal(inspectorPane.hidden, true);
    assert.equal(dock.title, nested ? "Rain" : "Change");
    document.querySelector("#map-inspection-tab-details").dispatchEvent(new Event("click"));
    if (nested) dock.back();
    assert.equal(dock.destination, "Map layers");
    assert.equal(inspectorBody.scrollTop, 210);
    dock.back();
    assert.equal(signal.aborted, true);
  }
  const runSource = pane.showInspector({title: "Rain", destination: "run details", opener, catalogActions: true});
  toggle(true);
  toggle(false);
  assert.equal(runSource.aborted, false);
  toggle(true);
  const result = pane.showInspector({title: "Rain", destination: "Catalog", opener, catalogActions: true, fromCatalog: true});
  assert.equal(runSource.aborted, true);
  toggle(false);
  assert.equal(result.aborted, true);
  assert.equal(dock.title, null);
});

test("choosing a new subject replaces the previous visit and its related return path", () => {
  const {pane, dock, document} = createCatalogPaneFixture();
  const opener = () => null;
  const signal = pane.showInspector({layerKey: "other", title: "Old", opener});
  pane.showInspector({title: "Source", opener}, true);
  const name = new FakeElement({}, document);
  name.focus();
  const next = pane.showInspector({layerKey: "next", title: "Next copy", destination: "Map layers",
    opener: () => name, keepFocus: true});
  assert.equal(signal.aborted, true);
  assert.equal(document.activeElement, name, "following a layer leaves focus in the stack");
  assert.equal(dock.destination, "Map layers");
  assert.equal(dock.title, "Next copy");
  const current = pane.showInspector({title: "New", destination: "Catalog", opener});
  assert.equal(next.aborted, true);
  assert.equal(dock.destination, "Catalog");
  pane.refreshLayer([]);
  assert.equal(current.aborted, false);
  document.querySelector("#close-open-details").dispatchEvent(new Event("click"));
  assert.equal(current.aborted, true);
});

test("upload details keep reading while suspended and cancel both file types on replacement or close", async context => {
  const {document, pane} = createCatalogPaneFixture();
  document.createElement = () => new FakeElement({}, document);
  const requests = [];
  context.mock.method(globalThis, "fetch", (url, {signal}) => new Promise(resolve => {
    requests.push({url, signal, resolve});
  }));
  const source = readFileSync(new URL("../src/main.js", import.meta.url), "utf8");
  const start = source.indexOf("    async function showUploadDetails(");
  const showUploadDetails = new Function("document", "getRasterUpload", "getUpload", "createUploadDetails",
    source.slice(start, source.indexOf("\n    /**", start)) + "\nreturn showUploadDetails;"
  )(document, getRasterUpload, getUpload, (_doc, upload) => upload);
  const raster = new FakeElement(), vector = new FakeElement();
  const first = pane.showInspector({layerKey: "mask", title: "Mask", content: raster});
  const loadingMask = showUploadDetails(raster, "mask", true, first);
  pane.suspend();
  assert.equal(requests[0].signal, first, "the raster request must receive the visit signal");
  assert.equal(requests[0].signal.aborted, false);
  const second = pane.showInspector({layerKey: "sites", title: "Sites", content: vector});
  const loadingSites = showUploadDetails(vector, "sites", false, second);
  assert.equal(requests[0].signal.aborted, true);
  assert.equal(requests[1].signal, second, "the vector request must receive its own visit signal");
  assert.equal(requests[1].signal.aborted, false);
  pane.close();
  assert.equal(requests[1].signal.aborted, true);
  assert.deepEqual(requests.map(request => request.url), ["/api/raster-uploads/mask", "/api/vector-uploads/sites"]);
  // Responses already in flight may finish despite cancellation.
  for (const request of requests) request.resolve(Response.json({name: "Late file"}));
  await Promise.all([loadingMask, loadingSites]);
  assert.equal(raster.children, undefined);
  assert.equal(vector.children, undefined);
});

test("Catalog inspector shows requested metadata without a second disclosure", () => {
  const markup = readFileSync(new URL("../index.html", import.meta.url), "utf8");

  assert.doesNotMatch(markup, /id="toggle-catalog-results"/);
  assert.doesNotMatch(markup, />Data discovery</);
  assert.doesNotMatch(markup, />Catalog results</);
  assert.doesNotMatch(markup, /Selected record|toggle-catalog-inspector/);
  assert.doesNotMatch(markup, /id="catalog-item-details"/);
  assert.ok(markup.indexOf('id="catalog-map-actions"') < markup.indexOf('id="catalog-inspector-content"'));
  assert.match(markup, /id="close-catalog-item-details"[^>]+aria-label="Close details"/);
  assert.match(markup, /id="catalog-item-inspector"[^>]*hidden>[\s\S]*?id="catalog-details-back"/);
  assert.doesNotMatch(markup, /id="layer-information-dialog"/);
  assert.match(
    markup,
    /class="visually-hidden" id="catalog-results-heading" tabindex="-1"/,
  );
  assert.match(markup, /id="catalog-inspector-heading" tabindex="-1"/);
  assert.match(markup, /placeholder="Search catalog…"/);
  assert.doesNotMatch(markup, /More catalog actions|id="refresh-catalog"|id="catalog-key-open"/);
  assert.ok(
    markup.indexOf('id="catalog-search"') <
      markup.indexOf('id="catalog-results-scroll"'),
  );
});

test("Catalog selection delegates progressive presentation without feature coupling", () => {
  const mainSource = readFileSync(
    new URL("../src/main.js", import.meta.url),
    "utf8",
  );
  const controllerSource = readFileSync(
    new URL("../src/catalog-pane-controller.js", import.meta.url),
    "utf8",
  );
  const clearSelection = mainSource.slice(
    mainSource.indexOf("function clearCatalogSelection"),
    mainSource.indexOf("function selectCatalogItem"),
  );
  const selectItem = mainSource.slice(
    mainSource.indexOf("function inspectDataset"),
    mainSource.indexOf("function appendCatalogPage"),
  );
  const appendPage = mainSource.slice(
    mainSource.indexOf("function appendCatalogPage"),
    mainSource.indexOf("async function prefetchNextCatalogPage"),
  );

  assert.match(clearSelection, /catalogPaneControls\.close\(\)/);
  assert.match(selectItem, /catalogPaneControls\.showInspector\(/);
  assert.match(selectItem, /opener = \(\) => catalogState\.selectedButton/);
  assert.match(selectItem, /inspectDataset\(item, opener, destination, related, true, onVisibility\)/);
  assert.doesNotMatch(controllerSource, /askWindow|askPanel/);
  assert.match(mainSource, /mapInspection\.setDetailsTitle\(/);
  assert.doesNotMatch(
    controllerSource,
    /Leaflet|leaflet|raster|renderer|statistics|fetch\(/,
  );
  assert.doesNotMatch(appendPage, /leafletMap\.|L\.geoJSON/);
  assert.match(appendPage, /onZoom: \(item, key\) => catalogMapActions\.zoom\(item, key\)/);
});

test("access rechecks preserve the visit, fail closed, retry and ignore superseded reads", async () => {
  const {document, pane, dock} = createCatalogPaneFixture();
  const source = readFileSync(new URL("../src/main.js", import.meta.url), "utf8");
  const start = source.indexOf("    function inspectDataset(");
  const end = source.indexOf("\n    /**", source.indexOf("    function selectCatalogItem("));
  const catalogState = {resultViews: new Map(), selectedButton: null};
  const checks = [], outcomes = [];
  const bindings = {
    catalogState, document, isSharedViewer: false, catalogPaneControls: pane, appGlobalConfiguration: {},
    catalogMapActionStatus: {}, catalogMapActions: {applyAssessment() {}}, updateCatalogMapAction() {},
    rasterVisualization: {deactivateAnalysis() {}}, getCatalogVisualization: () => null,
    getCatalogItemKey: item => item.id, sourceActions: {describe: item => ({filename: item.id})},
    catalogItemClient: {get: () => new Promise((resolve, reject) => checks.push({resolve, reject}))},
    createDatasetDetails: (doc, item, collections, prefix, controls) => ({isConnected: true, controls}),
    updateDatasetDetails: (content, replacement) => outcomes.push(replacement.controls),
    catalogItemsMatch: (a, b) => a?.id === b.id, catalogKeyOutcome: () => "Confirmed",
  };
  const select = new Function(...Object.keys(bindings), source.slice(start, end) +
    "return selectCatalogItem;")(...Object.values(bindings));
  const rain = {id: "rain", properties: {}};
  select(rain);
  const initial = pane.refreshAccess(rain);
  assert.equal(outcomes.at(-1).check, "pending");
  assert.equal(catalogState.selectedAccessUnconfirmed, true);
  checks[0].reject(new Error("unavailable"));
  await initial;
  assert.equal(outcomes.at(-1).check, "failed");
  assert.equal(catalogState.selectedAccessUnconfirmed, true);
  const retry = outcomes.at(-1).retry();
  const fresh = {...rain};
  checks[1].resolve(fresh);
  await retry;
  assert.equal(catalogState.selectedItem, fresh);
  assert.equal(catalogState.selectedAccessUnconfirmed, false);
  assert.equal(dock.title, "rain");
  const delayed = pane.refreshAccess(fresh);
  const wind = {id: "wind", properties: {}};
  select(wind);
  checks[2].resolve(rain);
  await delayed;
  assert.equal(catalogState.selectedItem, wind);
  assert.equal(dock.title, "wind");
  assert.equal(outcomes.length, 5);
});

test("a late exchange for another source leaves the next key field and focus intact", () => {
  const doc = new FakeRasterControlDocument();
  const content = doc.createElement("div");
  const body = {scrollTop: 83};
  content.closest = () => body;
  const find = content.querySelector.bind(content);
  const heading = doc.createElement("h4");
  content.querySelector = selector => selector === ".dataset-access h4" ? heading : find(selector);
  const panel = doc.createElement("details");
  panel.setAttribute("class", "catalog-key-panel");
  panel.open = true;
  const field = doc.createElement("textarea");
  field.value = "unfinished";
  panel.append(field);
  content.append(panel);
  field.focus();
  for (const pending of [true, false]) {
    const replacement = doc.createElement("div");
    const section = doc.createElement("section");
    section.setAttribute("class", "dataset-access");
    const control = doc.createElement(pending ? "span" : "details");
    control.setAttribute("class", pending ? "is-pending" : "catalog-key-panel");
    section.append(control);
    replacement.append(section);
    updateDatasetDetails(content, replacement);
    assert.ok(content.querySelector("textarea") === field, "Retain the field while refreshing access");
    assert.equal(field.value, "unfinished");
    assert.equal(doc.activeElement, field);
    assert.equal(body.scrollTop, 83);
  }
});

test("appending a catalog page initializes the new actions without rewriting previous rows", () => {
  const first = {collection: "rasters", id: "canopy"};
  const next = {collection: "rasters", id: "rain"};
  const rendered = [];
  const revealed = [];
  const firstView = {item: first, update: state => rendered.push(state)};
  const resultViews = new Map([[first.id, firstView]]);
  const announcement = {textContent: ""};
  const actions = new Map([[first, "Add to map"], [next, "Remove from map"]]);
  const dependencies = {
    catalogState: {resultViews, selectedItem: first, searchSequence: 1},
    visitorAvailability: {mapContents: true},
    catalogMapActions: {applyAssessment() {}, state: item => actions.get(item)},
    MOUNTED_DATASET_TYPES: new Map(), buildCatalogResultPresentation: () => ({}),
    createCatalogResultView: ({item, onReveal}) => ({item, onReveal, element: {}, update: state => rendered.push(state)}),
    onRenderingWorkspaceRequested: () => revealed.push("open"),
    mapLayerStackView: {revealLayer: key => revealed.push(key)},
    selectCatalogItem() {}, getCatalogItemKey: item => item.id,
    catalogResultsElement: {childElementCount: 1, append() {}},
    catalogLoaded: announcement, resultStream: {hasNextPage: true}, updateCatalogMapAction() {},
  };
  const source = readFileSync(new URL("../src/main.js", import.meta.url), "utf8");
  const append = new Function(...Object.keys(dependencies),
    source.slice(source.indexOf("    function refreshCatalogMapAction("), source.indexOf("\n    let annotations =")) +
    source.slice(source.indexOf("    function revealCatalogLayer("), source.indexOf("    /** Prefetch one provider page")) +
    "\nreturn appendCatalogPage;",
  )(...Object.values(dependencies));

  append({features: [next]}, false);
  assert.deepEqual(rendered, ["Remove from map"]);
  assert.equal(resultViews.get(first.id), firstView);
  assert.equal(resultViews.get(next.id).item, next);
  assert.equal(announcement.textContent, "2 loaded");
  resultViews.get(next.id).onReveal("rain:second-view");
  assert.deepEqual(revealed, ["open", "rain:second-view"]);
});

for (const catalogAvailable of [true, false]) {
  test(`retained-layer details and actions share the displayed item (Catalog=${catalogAvailable})`, () => {
    const fixture = createCatalogPaneFixture();
    const {pane} = fixture;
    const opener = new FakeElement({}, fixture.document);
    opener.isConnected = true;
    const canopy = {collection: "rasters", id: "canopy"};
    const parcels = {collection: "vectors", id: "parcels", properties: {}};
    const layer = {item: parcels, key: "duplicate:parcels", label: "Survey area", styleEditingEnabled: true, canFilter: true};
    const actions = [];
    const state = {collectionsDocument: catalogAvailable ? {collections: []} : null,
      resultViews: new Map(), selectedItem: null, selectedButton: null};
    const zoom = new EventTarget(), style = new EventTarget(), toggle = new EventTarget();
    let displayedItem, actionItem, displayedLayer, commands;
    const dependencies = {
      document: fixture.document, isSharedViewer: true, catalogState: state,
      appGlobalConfiguration: {scanDisplayPathPrefix: ""}, catalogPaneControls: pane,
      catalogMapActionStatus: {textContent: ""},
      catalogLayerZoom: zoom, catalogLayerStyle: style,
      catalogLayerToggle: Object.assign(toggle, {dataset: {action: "add"}}),
      catalogCopy: Object.assign(new EventTarget(), {dataset: {layerKey: "canopy"}}),
      catalogMapActions: {
        applyAssessment() {},
        zoom: item => actions.push(["zoom", item]),
        style: item => actions.push(["style", item]),
        add: item => actions.push(["add", item]),
        remove: () => assert.fail("Visitors cannot remove a retained layer"),
      },
      getCatalogItemKey: item => JSON.stringify([item.collection, item.id]),
      getCatalogVisualization: () => null,
      createDatasetDetails: (_document, item) => { displayedItem = item; return {}; },
      sourceActions: {describe: item => ({filename: item.id})},
      describeLayerSource: () => ({label: "Catalog"}),
      createLayerActionIcon: () => null,
      mapLayerController: {getRecord: () => layer, snapshots: () => [layer],
        zoomToLayer: key => actions.push(["zoom view", key])},
      createLayerOverview: (_document, selectedLayer, actions) => {
        displayedLayer = selectedLayer; commands = actions;
        return {element: {}, update() {}};
      },
      mapLayerStackView: {setInspectedLayer: key => { fixture.inspected = key; }},
      layerStyleEditor: {open: key => actions.push(["style view", key]), dismissPopover: () => actions.push(["dismiss style"])},
      vectorFilterControls: {open: key => actions.push(["filter view", key])},
      updateCatalogMapAction: item => { actionItem = item; },
      rasterVisualization: {deactivateAnalysis() {}, activateAnalysis() {}},
      onLayerInspectionChange: visible => { fixture.showingLayer = visible; },
      onCatalogWorkspaceRequested: () => assert.fail("Layer details must not open Catalog"),
    };
    const source = readFileSync(new URL("../src/main.js", import.meta.url), "utf8");
    const selectionStart = source.indexOf("    function inspectDataset(");
    const selectionEnd = source.indexOf("\n    /**", source.indexOf("    function selectCatalogItem("));
    const retainedStart = source.indexOf("    function inspectRetainedMapLayer(");
    const retainedEnd = source.indexOf("    if (!isSharedViewer || visitorAvailability.catalog) await loadCatalog", retainedStart);
    const filterBinding = source.slice(source.indexOf("mapLayerController.onEditFieldDisplay ="), source.indexOf("mapLayerController.onZoomFiltered ="));
    const {select, inspect} = new Function(...Object.keys(dependencies), filterBinding +
      `${source.slice(selectionStart, selectionEnd)}\n${source.slice(retainedStart, retainedEnd)}\n` +
      "return {select: selectCatalogItem, inspect: inspectRetainedMapLayer};"
    )(...Object.values(dependencies));
    if (catalogAvailable) {
      const result = new FakeElement({}, fixture.document);
      result.classList = {add() {}, remove() {}};
      state.resultViews.set(dependencies.getCatalogItemKey(canopy), {detailsButton: result});
      select(canopy, result);
      assert.equal(displayedItem, canopy);
      assert.deepEqual(actions, [], "Opening Catalog details must leave the map unchanged");
      pane.closeCatalogResult();
      assert.equal(fixture.dock.title, null);
      select(canopy, null, undefined, "run details");
      pane.closeCatalogResult();
      assert.equal(fixture.dock.title, canopy.id, "a matching result does not make the Catalog the opener");
      pane.close();
    }
    opener.focus();
    inspect(layer, {opener: () => opener, keepFocus: false});
    assert.equal(displayedLayer, layer);
    assert.equal(fixture.inspectorPane.dataset.catalogActions, "false");
    assert.deepEqual(commands.map(command => command.label), ["Zoom to layer", "Edit style", "Filter features", "Dataset details"]);
    for (const command of commands) command.run();
    assert.equal(displayedItem, parcels);
    assert.equal(fixture.inspected, layer.key);
    assert.equal(fixture.showingLayer, true);
    assert.equal(fixture.inspectorPane.dataset.catalogActions, "false");
    assert.deepEqual(actions.splice(0), [["zoom view", layer.key], ["style view", layer.key], ["dismiss style"], ["filter view", layer.key]]);
    fixture.dock.back();
    assert.equal(fixture.dock.title, layer.label);
    fixture.closeItemDetails.dispatchEvent(new Event("click"));
    assert.equal(fixture.document.activeElement, opener);
    assert.equal(fixture.inspected, null);
    assert.equal(fixture.showingLayer, false);
    if (catalogAvailable) {
      select(canopy);
      for (const button of [zoom, style, toggle]) button.dispatchEvent(new Event("click"));
      assert.equal(actionItem, canopy);
      assert.deepEqual(actions, [["zoom", canopy], ["style", canopy], ["add", canopy]]);
    }
    assert.equal(dependencies.mapLayerController.getRecord(layer.key).item, parcels);
  });
}

for (const visit of ["open", "suspended", "source"]) {
  test(`publishing a saved raster refreshes its ${visit} layer visit without losing provenance`, async () => {
    const {document, pane, dock, inspectorPane} = createCatalogPaneFixture();
    document.createElement = () => new FakeElement({}, document);
    const context = document.querySelector("#catalog-item-context");
    const records = new Map(), provenance = [];
    const pins = new RasterPins({changed() {}, display: async (raster, _lifecycle, {key}) => {
      const record = {entry: {key}, raster};
      records.set(key, record);
      return record;
    }});
    const metadata = {name: "Rain", detail: "July", kind: "observation", grid: {}};
    const pin = {metadata, pinId: "a".repeat(32), shared: false};
    const other = {metadata, pinId: "b".repeat(32), shared: false};
    await pins.add(pin, {});
    await pins.add(other, {});
    const mapLayerController = {
      getRecord: key => records.get(key),
      snapshots: () => Array.from(records, ([key, {raster}]) => ({...raster, key, datasetKind: "raster"})),
    };
    const dependencies = {document, mapLayerController, pins, describeLayerSource, catalogPaneControls: pane,
      isSharedViewer: false, createLayerActionIcon: () => null, onLayerInspectionChange() {},
      mapLayerStackView: {setInspectedLayer() {}}, createLayerOverview: () => ({element: {}, update() {}}),
      showLayerProvenance: (_section, _job, metadata, signal) => provenance.push({metadata, signal})};
    const source = readFileSync(new URL("../src/main.js", import.meta.url), "utf8");
    const start = source.indexOf("    function inspectRetainedMapLayer(");
    const inspect = new Function(...Object.keys(dependencies),
      source.slice(start, source.indexOf("    catalogCopy.addEventListener", start)) + "\nreturn inspectRetainedMapLayer;"
    )(...Object.values(dependencies));
    inspect(mapLayerController.snapshots()[0], {opener: () => null});
    assert.equal(context.textContent, "Layer details · Saved · Private");
    Object.assign(other, {shared: true, pinId: "c".repeat(32)});
    pane.refreshLayer(mapLayerController.snapshots());
    assert.equal(context.textContent, "Layer details · Saved · Private", "another copy has the same title");
    if (visit === "source") pane.showInspector({title: "Rain", context: "Dataset details", content: {},
      opener: () => null}, true);
    if (visit === "suspended") pane.suspend();
    Object.assign(pin, {shared: true, pinId: "d".repeat(32)});
    pane.refreshLayer(mapLayerController.snapshots());
    if (visit === "source") {
      assert.equal(context.textContent, "Dataset details");
      dock.back();
    }
    if (visit === "suspended") {
      assert.equal(inspectorPane.hidden, true);
      document.querySelector("#map-inspection-tab-details").dispatchEvent(new Event("click"));
    }
    assert.equal(context.textContent, "Layer details · Raster · From published map");
    assert.equal(provenance.length, 1);
    assert.equal(provenance[0].metadata, metadata);
    assert.equal(provenance[0].signal.aborted, false);
  });
}

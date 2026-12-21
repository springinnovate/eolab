import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { initializeCatalogPaneControls, initializeDataSources } from "../src/catalog-pane-controller.js";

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

  focus() {
    this.ownerDocument.activeElement = this;
  }
}

function createCatalogPaneFixture() {
  const document = { activeElement: null, querySelector: null };
  const layout = new FakeElement({}, document);
  const resultsPane = new FakeElement({}, document);
  const resultsBody = new FakeElement({}, document);
  const resultsHeading = new FakeElement({}, document);
  const inspectorPane = new FakeElement(
    { "aria-hidden": "true" },
    document,
  );
  inspectorPane.hidden = true;
  const inspectorBody = new FakeElement({}, document);
  const inspectorHeading = new FakeElement({}, document);
  const closeItemDetails = new FakeElement({}, document);
  const elements = new Map([
    ["#catalog-layout", layout],
    ["#catalog-results-pane", resultsPane],
    ["#catalog-results-body", resultsBody],
    ["#catalog-results-heading", resultsHeading],
    ["#catalog-item-inspector", inspectorPane],
    ["#catalog-inspector-body", inspectorBody],
    ["#catalog-inspector-heading", inspectorHeading],
    ["#close-catalog-item-details", closeItemDetails],
  ]);
  document.querySelector = (selector) => elements.get(selector) ?? null;
  return {
    closeItemDetails,
    document,
    inspectorBody,
    inspectorHeading,
    inspectorPane,
    layout,
    resultsBody,
    resultsHeading,
    resultsPane,
  };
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

test("retained information stays in Map layers and Back finds the row after a rebuild", () => {
  const fixture = createCatalogPaneFixture();
  const mapLayersPane = new FakeElement({}, fixture.document);
  const controls = initializeCatalogPaneControls(fixture.document, () => {}, {mapLayersPane});
  const replacement = new FakeElement({}, fixture.document);
  fixture.resultsBody.scrollTop = 170;
  controls.showInspector({moveFocus: true, fromMapLayers: true, getLayerOpener: () => replacement});
  assert.equal(fixture.inspectorPane.parentElement, mapLayersPane);
  assert.equal(fixture.closeItemDetails.getAttribute("aria-label"), "Back to Map layers");
  assert.equal(fixture.layout.classList.contains("is-catalog-inspector-visible"), false);
  fixture.closeItemDetails.dispatchEvent(new Event("click"));
  assert.equal(fixture.document.activeElement, replacement);
  assert.equal(fixture.inspectorPane.parentElement, fixture.layout);
  assert.equal(fixture.resultsBody.scrollTop, 170);
  controls.showInspector({moveFocus: true});
  assert.equal(fixture.closeItemDetails.getAttribute("aria-label"), "Back to catalog results");
});

test("included-layer details open and close a dialog without revealing catalog results", () => {
  const fixture = createCatalogPaneFixture();
  const dialog = new EventTarget();
  dialog.open = false;
  dialog.append = element => { dialog.content = element; };
  dialog.showModal = () => { dialog.open = true; };
  dialog.close = () => { dialog.open = false; };
  const controls = initializeCatalogPaneControls(fixture.document, () => {}, { detailsDialog: dialog });
  const opener = new FakeElement({}, fixture.document);
  opener.isConnected = true;
  controls.showInspector({ moveFocus: true, fromMapLayers: true, returnFocusTarget: opener });
  assert.equal(dialog.open, true);
  assert.equal(dialog.content, fixture.inspectorPane);
  assert.equal(fixture.document.activeElement, fixture.inspectorHeading);
  assert.equal(fixture.closeItemDetails.getAttribute("aria-label"), "Back to Map layers");
  assert.equal(fixture.closeItemDetails.title, "Back to Map layers");
  fixture.closeItemDetails.dispatchEvent(new Event("click"));
  assert.equal(dialog.open, false);
  assert.equal(fixture.document.activeElement, opener);
  controls.showInspector({ returnFocusTarget: opener });
  assert.equal(fixture.closeItemDetails.getAttribute("aria-label"), "Back to catalog results");
  controls.showInspector({ returnFocusTarget: opener, backLabel: "Back to AskEO" });
  assert.equal(fixture.closeItemDetails.title, "Back to AskEO");
  dialog.dispatchEvent(new Event("cancel", { cancelable: true }));
  assert.equal(dialog.open, false);
  assert.equal(fixture.inspectorPane.hidden, true);
});

test("Catalog keeps results visible and reveals selection progressively", () => {
  const fixture = createCatalogPaneFixture();
  let layoutChanges = 0;
  const controls = initializeCatalogPaneControls(
    fixture.document,
    () => layoutChanges += 1,
  );

  assert.equal(fixture.resultsBody.hidden, false);
  assert.equal(fixture.inspectorPane.hidden, true);
  assert.equal(fixture.inspectorBody.hidden, true);
  assert.equal(controls.isInspectorVisible(), false);
  assert.equal(layoutChanges, 0);

  controls.showInspector({ moveFocus: true });

  assert.equal(fixture.inspectorPane.hidden, false);
  assert.equal(fixture.inspectorPane.getAttribute("aria-hidden"), "false");
  assert.equal(fixture.inspectorBody.hidden, false);
  assert.equal(
    fixture.layout.classList.contains("is-catalog-inspector-visible"),
    true,
  );
  assert.equal(fixture.document.activeElement, fixture.inspectorHeading);
  assert.equal(controls.isInspectorVisible(), true);
  assert.equal(layoutChanges, 1);

  controls.showInspector();
  assert.equal(layoutChanges, 1);

  controls.showResults();
  assert.equal(fixture.resultsBody.hidden, false);
  assert.equal(layoutChanges, 2);
});

test("Catalog validates its feature-neutral layout-change boundary", () => {
  const fixture = createCatalogPaneFixture();
  assert.throws(
    () => initializeCatalogPaneControls(fixture.document, null),
    /layout-change notifier must be callable/,
  );
});

test("Closing details focuses Catalog results when no originating row exists", () => {
  const fixture = createCatalogPaneFixture();
  const controls = initializeCatalogPaneControls(fixture.document);
  controls.showInspector();

  fixture.closeItemDetails.dispatchEvent(new Event("click"));

  assert.equal(fixture.inspectorPane.hidden, true);
  assert.equal(fixture.inspectorPane.getAttribute("aria-hidden"), "true");
  assert.equal(
    fixture.layout.classList.contains("is-catalog-inspector-visible"),
    false,
  );
  assert.equal(fixture.document.activeElement, fixture.resultsHeading);
});

test("More details reveals metadata immediately with scroll reset", () => {
  const fixture = createCatalogPaneFixture();
  const controls = initializeCatalogPaneControls(fixture.document);
  controls.showInspector();
  fixture.inspectorBody.scrollTop = 250;

  controls.showInspector({ moveFocus: true });

  assert.equal(fixture.inspectorBody.scrollTop, 0);
  assert.equal(controls.isInspectorVisible(), true);
  assert.equal(fixture.document.activeElement, fixture.inspectorHeading);
});

test("Closing details restores its origin, with a stale-row fallback", () => {
  const fixture = createCatalogPaneFixture();
  const controls = initializeCatalogPaneControls(fixture.document);
  const detailsButton = new FakeElement({}, fixture.document);
  detailsButton.isConnected = true;
  controls.showInspector({ moveFocus: true, returnFocusTarget: detailsButton });
  fixture.closeItemDetails.dispatchEvent(new Event("click"));
  assert.equal(fixture.document.activeElement, detailsButton);

  controls.showInspector({ returnFocusTarget: detailsButton });
  detailsButton.isConnected = false;
  fixture.closeItemDetails.dispatchEvent(new Event("click"));
  assert.equal(fixture.document.activeElement, fixture.resultsHeading);
});

test("Escape closes only the progressive inspector and restores results focus", () => {
  const fixture = createCatalogPaneFixture();
  const controls = initializeCatalogPaneControls(fixture.document);
  controls.showInspector();
  const escapeEvent = new Event("keydown", {
    bubbles: true,
    cancelable: true,
  });
  Object.defineProperty(escapeEvent, "key", { value: "Escape" });

  fixture.inspectorPane.dispatchEvent(escapeEvent);

  assert.equal(escapeEvent.defaultPrevented, true);
  assert.equal(fixture.inspectorPane.hidden, true);
  assert.equal(fixture.resultsBody.hidden, false);
  assert.equal(fixture.document.activeElement, fixture.resultsHeading);
});

test("Escape returns focus to the result that opened details", () => {
  const fixture = createCatalogPaneFixture();
  const controls = initializeCatalogPaneControls(fixture.document);
  const opener = new FakeElement({}, fixture.document);
  opener.isConnected = true;
  const previous = controls.showInspector({fromMapLayers: true});
  const current = controls.showInspector({ moveFocus: true, returnFocusTarget: opener });
  assert.equal(previous.aborted, true);
  assert.equal(current.aborted, false);
  fixture.inspectorPane.dispatchEvent(Object.assign(new Event("keydown"), { key: "Escape" }));
  assert.equal(current.aborted, true);
  assert.equal(fixture.document.activeElement, opener);
});

test("Catalog inspector shows requested metadata without a second disclosure", () => {
  const markup = readFileSync(new URL("../index.html", import.meta.url), "utf8");

  assert.doesNotMatch(markup, /id="toggle-catalog-results"/);
  assert.doesNotMatch(markup, />Data discovery</);
  assert.doesNotMatch(markup, />Catalog results</);
  assert.doesNotMatch(markup, /Selected record|toggle-catalog-inspector/);
  assert.doesNotMatch(markup, /id="catalog-item-details"/);
  assert.ok(markup.indexOf('id="catalog-map-actions"') < markup.indexOf('id="catalog-inspector-content"'));
  assert.match(
    markup,
    /<button\s+class="secondary-button catalog-inspector-close"\s+id="close-catalog-item-details"[\s\S]*aria-label="Back to catalog results"[\s\S]*Back<\/button>/,
  );
  assert.match(markup, /id="catalog-item-inspector"[\s\S]*aria-hidden="true"[\s\S]*hidden/);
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
    mainSource.indexOf("function selectCatalogItem"),
    mainSource.indexOf("function appendCatalogPage"),
  );
  const appendPage = mainSource.slice(
    mainSource.indexOf("function appendCatalogPage"),
    mainSource.indexOf("async function prefetchNextCatalogPage"),
  );

  assert.match(clearSelection, /catalogPaneControls\.showResults\(\)/);
  assert.match(
    selectItem,
    /catalogPaneControls\.showInspector\(\{\s*moveFocus: true, returnFocusTarget: returnFocusTarget \?\? itemButton,/,
  );
  assert.match(
    mainSource,
    /initializeCatalogPaneControls\(\s*document,\s*\(\) => layoutController\?\.notifyLayoutChange\(\)/s,
  );
  assert.doesNotMatch(
    controllerSource,
    /Leaflet|leaflet|raster|renderer|statistics|fetch\(/,
  );
  assert.doesNotMatch(appendPage, /leafletMap\.|L\.geoJSON/);
  assert.match(appendPage, /onZoom: \(item, key\) => catalogMapActions\.zoom\(item, key\)/);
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
    const dialog = new EventTarget();
    dialog.open = false;
    dialog.append = () => {};
    dialog.showModal = () => { dialog.open = true; };
    dialog.close = () => { dialog.open = false; };
    const pane = initializeCatalogPaneControls(fixture.document, () => {}, {detailsDialog: dialog});
    const opener = new FakeElement({}, fixture.document);
    opener.isConnected = true;
    const canopy = {collection: "rasters", id: "canopy"};
    const parcels = {collection: "vectors", id: "parcels"};
    const layer = {item: parcels, key: "duplicate:parcels", label: "Survey area", styleEditingEnabled: true, canFilter: true};
    const retained = new Set([canopy, parcels]);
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
      renderCatalogItemInspector: (item, _collections, _prefix, selectedLayer, actions) => {
        displayedItem = item; displayedLayer = selectedLayer; commands = actions;
      },
      CSS: {escape: value => value}, mapLayerStackView: {list: {querySelector: selector => {
        assert.ok(selector.includes(layer.key)); return opener;
      }}},
      layerStyleEditor: {open: key => actions.push(["style view", key])},
      vectorFilterControls: {open: key => actions.push(["filter view", key])},
      updateCatalogMapAction: item => { actionItem = item; },
      rasterVisualization: {deactivateAnalysis() {}, activateAnalysis() {}},
      onCatalogWorkspaceRequested: () => assert.fail("Layer details must not open Catalog"),
    };
    const source = readFileSync(new URL("../src/main.js", import.meta.url), "utf8");
    const selectionStart = source.indexOf("    function selectCatalogItem(");
    const selectionEnd = source.indexOf("\n    /**", selectionStart);
    const retainedStart = source.indexOf("    function inspectRetainedMapLayer(");
    const retainedEnd = source.indexOf("    if (!isSharedViewer || visitorAvailability.catalog) await loadCatalog", retainedStart);
    const {select, inspect} = new Function(...Object.keys(dependencies),
      `${source.slice(selectionStart, selectionEnd)}\n${source.slice(retainedStart, retainedEnd)}\n` +
      "return {select: selectCatalogItem, inspect: inspectRetainedMapLayer};"
    )(...Object.values(dependencies));
    if (catalogAvailable) {
      select(canopy);
      assert.equal(displayedItem, canopy);
      assert.deepEqual(actions, [], "Opening Catalog details must leave the map unchanged");
      pane.showResults();
    }
    opener.focus();
    inspect(layer);
    assert.equal(displayedItem, parcels);
    assert.equal(displayedLayer, layer);
    assert.equal(dialog.open, true);
    assert.deepEqual(commands.map(command => command.label), ["Edit style", "Filter features"]);
    commands[0].run();
    assert.equal(dialog.open, false, "the published information dialog yields to the editor");
    assert.deepEqual(actions, [["style view", layer.key]]);
    assert.equal(fixture.document.activeElement, opener);
    inspect(layer);
    fixture.closeItemDetails.dispatchEvent(new Event("click"));
    assert.equal(fixture.document.activeElement, opener);
    if (catalogAvailable) {
      select(canopy);
      for (const button of [zoom, style, toggle]) button.dispatchEvent(new Event("click"));
      assert.equal(actionItem, canopy);
      assert.deepEqual(actions.slice(1), [["zoom", canopy], ["style", canopy], ["add", canopy]]);
    }
    assert.ok(retained.has(parcels));
  });
}

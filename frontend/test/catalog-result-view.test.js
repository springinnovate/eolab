import assert from "node:assert/strict";
import test from "node:test";
import { createCatalogResultView } from "../src/catalog-result-view.js";
import { buildCatalogResultPresentation } from "../src/catalog-result-presentation.js";
import { getCatalogVisualization, MOUNTED_DATASET_TYPES, NONSPATIAL_COLLECTION_ID } from "../src/catalog.js";

/**
 * Create a result row with observable native events, focus and commands.
 * @param {Object} [presentation] Display metadata overrides.
 * @param {Object|null} [access] Server-projected permissions for the fixture Item.
 * @returns {Object} Row controls, recorded commands and a map-state update function.
 */
function fixture(presentation = {}, access = null) {
  const document = { activeElement: null, createElement: (tag) => new Element(tag) };
  class Element extends EventTarget {
    constructor(tag) {
      super();
      this.tagName = tag;
      this.children = [];
      this.attributes = new Map();
      this.dataset = {};
      this.className = "";
      this.textContent = "";
      this.classList = {
        contains: (name) => this.className.split(" ").includes(name),
        toggle: (name, force) => {
          const names = new Set(this.className.split(" "));
          if (force) names.add(name); else names.delete(name);
          this.className = [...names].join(" ");
        },
      };
    }
    setAttribute(name, value) { this.attributes.set(name, value); }
    getAttribute(name) { return this.attributes.get(name); }
    append(...children) { this.children.push(...children); }
    /** Match the disclosure's current browser state. @param {string} selector CSS selector. @return {boolean} Whether it matches. */
    matches(selector) { return selector === ":popover-open" && this.open === true; }
    /** Close this fixture's layer-actions disclosure. @return {void} */
    hidePopover() { this.open = false; }
    contains(node) { return node === this || this.children.some((child) => child.contains(node)); }
    focus() { document.activeElement = this; }
  }
  const item = { collection: "rasters", id: "wind" }, calls = [];
  if (access) item.properties = {"eolab:license-access": access};
  const view = createCatalogResultView({
    item, id: "row-1", documentContext: document,
    presentation: {
      filename: "wind.tif", fullTitle: "future/wind.tif", context: "future",
      datasetType: "Raster", accessibleLabel: "More details: future/wind.tif",
      ...presentation,
    },
    onAdd: requested => calls.push(["map", requested]),
    onRemove: (requested, key) => calls.push(["remove", requested, key]),
    onUnlock: async (block, requested) => { calls.push(["unlock", block, requested]); },
    onReveal: key => calls.push(["reveal", key]),
    onStyle: (requested, key) => calls.push(["style", requested, key]),
    onZoom: (requested, key) => calls.push(["zoom", requested, key]),
    onDetails: (requested, button) => calls.push(["details", requested, button]),
  });
  const actions = view.element.children.find((child) => child.className === "catalog-result-actions");
  const onMap = view.element.children.find(child => child.classList.contains("catalog-result-on-map"));
  const addButton = actions.children.find(child => child.className === "catalog-result-add");
  const reveal = view.element.children.find(child => child.className === "catalog-result-reveal");
  const layerActions = actions.children.find(child => child.className === "catalog-result-layer-actions");
  const menu = layerActions.popoverTargetElement;
  const removeButton = menu.children.find(child => child.className === "catalog-result-remove");
  const zoomButton = menu.children.find(child => child.className === "catalog-result-zoom");
  const styleButton = menu.children.find(child => child.className === "catalog-result-style");
  const status = view.element.children.at(-1);
  const update = (state = {}, canReveal = true) => view.update({ supported: true, retained: false,
    copies: state.retained ? [{key: "wind", label: "wind.tif", position: 1, visible: true}] : [],
    canRemove: state.retained === true,
    canZoom: true, canStyle: state.retained === true, pendingAction: null, feedback: null, ...state }, canReveal);
  update();
  return { view, item, document, calls, actions, menu, layerActions, onMap, reveal, addButton, removeButton, zoomButton, styleButton, status, update };
}

test("result row has separate native map/details buttons without nested buttons", () => {
  const f = fixture();
  assert.equal(f.view.element.tagName, "div");
  assert.equal(f.view.element.getAttribute("role"), "group");
  assert.equal(f.addButton.tagName, "button");
  assert.equal(f.view.detailsButton.tagName, "button");
  assert.equal(f.addButton.type, "button");
  assert.equal(f.view.detailsButton.getAttribute("aria-controls"), "catalog-item-inspector");
  f.addButton.dispatchEvent(new Event("click"));
  assert.deepEqual(f.calls, [["map", f.item]]);
  f.view.detailsButton.dispatchEvent(new Event("click"));
  assert.deepEqual(f.calls.at(-1), ["details", f.item, f.view.detailsButton]);
});

test("a key-guarded result accepts the complete key in the map action slot", async () => {
  const f = fixture({}, {view: "key_required", allowed: {view: false}});
  assert.equal(f.addButton.hidden, true);
  const keyPanel = f.view.element.children.find(child => child.className === "catalog-key-panel");
  const [summary, label, instructions, entry] = keyPanel.children;
  assert.equal(summary.textContent, "Enter access key");
  const [field, unlock] = entry.children;
  const [message, help] = label.children;
  assert.equal(instructions.hidden, true);
  help.dispatchEvent(new Event("click"));
  assert.equal(instructions.hidden, false);
  assert.match(instructions.children[1].textContent, /wind\.tif/);
  assert.equal(field.tagName, "textarea");
  assert.equal(field.rows, 1);
  assert.equal(unlock.textContent, "Use key");
  field.value = "EOLab catalog access key\n-----BEGIN EOLAB CATALOG KEY-----\nexample\n-----END EOLAB CATALOG KEY-----";
  const block = field.value;
  entry.dispatchEvent(new Event("submit", {cancelable: true}));
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(f.calls, [["unlock", block, f.item]]);
  assert.equal(field.value, "");
  f.view.showKeyResult(true);
  assert.match(message.textContent, /doesn’t grant additional access/);
  assert.match(message.textContent, /Access saved in this browser/);
  assert.equal(f.document.activeElement, field);
  field.value = "unfinished";
  const refreshed = fixture({}, {view: "key_required", allowed: {view: false}});
  refreshed.view.resumeKeyEntry(field, true);
  const nextPanel = refreshed.view.element.children.find(child => child.className === "catalog-key-panel");
  assert.equal(nextPanel.open, true);
  assert.equal(refreshed.document.activeElement.value, "unfinished");
  assert.equal(refreshed.calls.length, 0);
  const unavailable = fixture({}, {view: "disabled", allowed: {view: false}});
  assert.equal(unavailable.view.element.children.some(child => child.className === keyPanel.className), false);
  const admin = fixture({}, {view: "disabled", allowed: {view: true}});
  assert.equal(admin.addButton.disabled, false);
  assert.equal(admin.view.element.children.some(child => child.textContent === "Unlocked"), false);
  const permitted = fixture({}, {view: "key_required", allowed: {view: true}});
  assert.equal(permitted.addButton.hidden, false);
  permitted.view.showKeyResult(true);
  assert.equal(permitted.document.activeElement, permitted.addButton);
  assert.equal(permitted.view.element.children.some(child => child.className === keyPanel.className), false);
});

test("result hints distinguish analysis keys, viewing only and unrestricted access", () => {
  const access = {view: "public", analyze: "key_required", downloads: "disabled", shared_maps: "disabled",
    allowed: {view: true, analyze: false, downloads: false, shared_maps: false}};
  const hint = f => f.view.element.children.find(child => child.className === "catalog-result-access")?.textContent;
  const f = fixture({}, access);
  assert.equal(hint(f), "Analysis needs a key");
  assert.equal(f.addButton.hidden, false);
  assert.equal(hint(fixture({}, {...access, analyze: "disabled"})), "Viewing only");
  assert.notEqual(hint(fixture({}, {...access, analyze: "disabled", downloads: "key_required"})), "Viewing only");
  assert.equal(hint(fixture()), undefined);
});

test("result rows display curated titles and distinguish native vector layers", () => {
  for (const [layerName, title] of [
    ["habitat", "Central India habitat classes"],
    ["reference_sites", "Central India habitat classes"],
    ["habitat", "Central India habitat.gpkg — habitat classes"],
  ]) {
    const presentation = buildCatalogResultPresentation({
      id: layerName,
      properties: {
        title, "eolab:metadata": { title },
        "eolab:vector_source": {
          kind: "mounted", format: "geopackage", asset_key: "data", layer_name: layerName,
        },
      },
      assets: { support: { title: "supporting.tif" }, data: { title: "habitat.gpkg" } },
    }, "Vector");
    const { view } = fixture(presentation);
    assert.equal(view.detailsButton.children[0].textContent, title);
    assert.equal(view.detailsButton.children[1].textContent, `Vector · Layer: ${layerName}`);
    assert.equal(view.detailsButton.getAttribute("aria-label"),
      `Details for ${title}, Layer: ${layerName}, Vector`);
  }
});

test("Catalog rows display filenames containing a container suffix without inventing a layer", () => {
  for (const [folder, filename, type, vectorSource] of [
    ["Survey", "Wetlands.gpkg — cover.tif", "Raster", null],
    ["Transects", "Birds.gdb — counts.geojson", "Vector", {kind: "mounted", format: "geojson", asset_key: "data", layer_name: null}],
  ]) {
    const title = `${folder}/${filename}`;
    const properties = vectorSource ? {title, "eolab:vector_source": vectorSource} : {title};
    const presentation = buildCatalogResultPresentation({
      id: filename, properties, assets: {data: {title}},
    }, type);
    const {view} = fixture(presentation);
    assert.equal(view.detailsButton.children[0].textContent, filename);
    assert.equal(view.detailsButton.children[1].textContent, `${type} · ${folder}`);
    assert.equal(view.detailsButton.getAttribute("aria-label"),
      `Details for ${filename}, ${folder}, ${type}, Source: ${title}`);
  }
});

test("nonspatial Catalog results identify their type without enabling map actions", () => {
  const item = { collection: NONSPATIAL_COLLECTION_ID, id: "study", properties: { title: "Study results" } };
  const presentation = buildCatalogResultPresentation(item, MOUNTED_DATASET_TYPES.get(item.collection));
  const f = fixture(presentation);
  f.update({ supported: getCatalogVisualization(item) !== null });
  assert.equal(presentation.datasetType, "Nonspatial files");
  assert.match(f.view.detailsButton.getAttribute("aria-label"), /Nonspatial files/);
  assert.equal(f.addButton.hidden, true);
  assert.equal(f.layerActions.hidden, true);
  assert.equal(f.zoomButton.hidden, true);
  assert.equal(f.styleButton.hidden, true);
});

test("membership changes keep focus on the next available row action", () => {
  const f = fixture(), originalChildren = [...f.actions.children];
  f.addButton.focus();
  assert.equal(f.addButton.textContent, "Add to map");
  assert.equal(f.addButton.getAttribute("aria-label"), "Add to map: future/wind.tif");
  f.update({ pendingAction: { buttonText: "Adding to map...", statusText: "Checking raster" } });
  assert.equal(f.addButton.getAttribute("aria-disabled"), "true");
  f.addButton.dispatchEvent(new Event("click"));
  assert.deepEqual(f.calls, [], "pending Add is focusable and cannot submit twice");
  assert.equal(f.addButton.textContent, "Adding…");
  assert.equal(f.status.textContent, "Checking raster");
  assert.equal(f.status.getAttribute("aria-live"), "polite");
  assert.equal(f.addButton.getAttribute("aria-describedby"), f.status.id);
  f.update({ retained: true, feedback: { message: "Raster added to the map." } });
  assert.equal(f.reveal.hidden, false);
  assert.equal(f.addButton.hidden, true);
  assert.equal(f.layerActions.hidden, false);
  assert.equal(f.removeButton.textContent, "Remove from map");
  assert.equal(f.removeButton.getAttribute("aria-label"), "Remove from map for 1. wind.tif · Visible");
  assert.equal(f.removeButton.disabled, false);
  assert.equal(f.document.activeElement, f.reveal);
  assert.deepEqual(f.actions.children, originalChildren);
  f.menu.open = true;
  f.removeButton.focus();
  f.update();
  assert.equal(f.onMap.hidden, true);
  assert.equal(f.menu.open, false);
  assert.equal(f.layerActions.hidden, true);
  assert.equal(f.addButton.textContent, "Add to map");
  assert.equal(f.document.activeElement, f.addButton);
});

test("Show in Map layers follows the topmost retained view and its visitor permission", () => {
  const f = fixture();
  assert.equal(f.reveal.hidden, true);
  for (const key of ["temporal-copy-2", "temporal-copy-1"]) {
    const retained = {retained: true, copies: [{key, label: "Rainfall", position: 1, visible: true}]};
    f.update(retained, false);
    assert.equal(f.onMap.hidden, false);
    assert.equal(f.reveal.hidden, true);
    f.update(retained, true);
    assert.equal(f.reveal.hidden, false);
    assert.equal(f.onMap.textContent, "On map\nVisible", "retain membership and visibility without the shortcut");
    assert.equal(f.onMap.hidden, true, "show the separate status only when the visitor cannot open Map layers");
    assert.match(f.reveal.getAttribute("aria-label"), /On map · Visible — Show 1. Rainfall/);
    assert.equal(f.reveal.getAttribute("aria-controls"), "eomap-map-layers-region");
    f.update({...retained, copies: [{...retained.copies[0], visible: false}]}, true);
    assert.equal(f.onMap.textContent, "On map\nHidden");
    assert.match(f.reveal.getAttribute("aria-label"), /On map · Hidden — Show 1. Rainfall/);
    f.reveal.dispatchEvent(new Event("click"));
  }
  assert.deepEqual(f.calls, [["reveal", "temporal-copy-2"], ["reveal", "temporal-copy-1"]]);
  f.update();
  assert.equal(f.reveal.hidden, true);
});

test("Style follows Zoom to only for retained Items and does not invoke map or details actions", () => {
  const f = fixture();
  assert.equal(f.styleButton.hidden, true);
  f.update({ retained: true });
  assert.equal(f.styleButton.hidden, false);
  assert.equal(f.styleButton.disabled, false);
  assert.equal(f.styleButton.type, "button");
  assert.equal(f.styleButton.textContent, "Style");
  assert.equal(f.styleButton.getAttribute("aria-label"), "Style for 1. wind.tif · Visible");
  assert.equal(f.styleButton.getAttribute("aria-controls"), "layer-style-editor");
  assert.deepEqual(f.actions.children.filter(child => child.tagName === "button" && !child.hidden),
    [f.layerActions]);
  assert.equal(f.menu.popover, "auto");
  assert.equal(f.layerActions.getAttribute("aria-controls"), f.menu.id);
  assert.deepEqual(f.menu.children.slice(-3), [f.zoomButton, f.styleButton, f.removeButton]);
  f.styleButton.focus();
  f.styleButton.dispatchEvent(new Event("click"));
  assert.deepEqual(f.calls, [["style", f.item, "wind"]]);
  f.menu.open = true;
  f.update({ retained: true });
  assert.equal(f.document.activeElement, f.styleButton);
  assert.equal(f.menu.open, true, "an unchanged layer snapshot preserves the menu");
  f.update({ retained: true, copies: [
    {key: "wind", label: "wind.tif", position: 1, visible: true},
    {key: "second", label: "wind.tif", position: 2, visible: false},
  ] });
  assert.equal(f.menu.open, false, "an appended copy requires a fresh choice");
  assert.equal(f.document.activeElement, f.layerActions);
  f.styleButton.dispatchEvent(new Event("click"));
  assert.equal(f.calls.length, 1, "a stale command cannot act on either layer");
  f.update({ retained: true, pendingAction: { buttonText: "Adding…", statusText: "Checking" } });
  assert.equal(f.styleButton.disabled, true);
  f.update();
  assert.equal(f.styleButton.hidden, true);
});

test("Zoom to uses a separate native action and mirrors membership, bounds, and busy state", () => {
  const f = fixture();
  assert.equal(f.zoomButton.hidden, true);
  f.update({ retained: true });
  assert.equal(f.zoomButton.hidden, false);
  assert.equal(f.zoomButton.disabled, false);
  assert.equal(f.zoomButton.type, "button");
  assert.equal(f.zoomButton.textContent, "Zoom to layer");
  assert.equal(f.zoomButton.getAttribute("aria-label"), "Zoom to layer for 1. wind.tif · Visible");
  assert.equal(f.zoomButton.getAttribute("aria-controls"), "map");
  f.zoomButton.focus();
  f.zoomButton.dispatchEvent(new Event("click"));
  assert.deepEqual(f.calls, [["zoom", f.item, "wind"]]);
  assert.equal(f.document.activeElement, f.zoomButton);
  f.update({ retained: true, canZoom: false });
  assert.equal(f.zoomButton.disabled, true);
  assert.match(f.zoomButton.title, /no recorded extent/);
  assert.equal(f.styleButton.disabled, false);
  f.update({ retained: true, pendingAction: { buttonText: "Adding…", statusText: "Checking" } });
  assert.equal(f.zoomButton.disabled, true);
  f.update();
  assert.equal(f.zoomButton.hidden, true);
});

test("errors are visible beside the affected action; retries hide stale errors", () => {
  const f = fixture();
  const feedback = { message: "Unable to read raster metadata", isError: true, retryMap: true };
  f.update({ feedback });
  assert.equal(f.addButton.textContent, "Retry map");
  assert.equal(f.status.textContent, feedback.message);
  assert.equal(f.status.classList.contains("visually-hidden"), false);
  f.update({ feedback, pendingAction: { buttonText: "Adding to map...", statusText: "Retrying" } });
  assert.equal(f.status.textContent, "Retrying");
  assert.equal(f.status.classList.contains("visually-hidden"), true);
  const permitted = fixture({}, {allowed: {view: true, analyze: true}});
  permitted.update({feedback, visualization: {kind: "raster", metadata: {temporal: false}}});
  assert.match(permitted.status.textContent, /Unable to read raster metadata.*Analysis is allowed/);
  permitted.addButton.dispatchEvent(new Event("click"));
  assert.deepEqual(permitted.calls, [["map", permitted.item]]);
});

test("unsupported Items keep details, and source strings are rendered as text", () => {
  const f = fixture({ filename: "<img onerror=alert(1)>", context: null, datasetType: null });
  f.update({ supported: false });
  assert.equal(f.addButton.hidden, true);
  assert.equal(f.view.detailsButton.children[0].textContent, "<img onerror=alert(1)>");
  assert.equal(f.view.detailsButton.children[0].children.length, 0);
  f.view.detailsButton.dispatchEvent(new Event("click"));
  assert.equal(f.calls[0][0], "details");
});

test("hovering and tabbing through a result leave the map and details alone", () => {
  const f = fixture();
  f.view.element.dispatchEvent(new Event("pointerenter"));
  f.view.element.dispatchEvent(new Event("pointerleave"));
  f.view.element.dispatchEvent(new Event("focusin"));
  const internal = new Event("focusout");
  Object.defineProperty(internal, "relatedTarget", { value: f.view.detailsButton });
  f.view.element.dispatchEvent(internal);
  f.view.element.dispatchEvent(new Event("focusin"));
  const external = new Event("focusout");
  Object.defineProperty(external, "relatedTarget", { value: null });
  f.view.element.dispatchEvent(external);
  assert.deepEqual(f.calls, []);
});

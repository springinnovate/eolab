import assert from "node:assert/strict";
import test from "node:test";

import { SavedMapViewDomView } from "../../src/saved-map-view/dom-view.js";
import { VISITOR_CONTROL_PARENTS } from "../../src/visitor-controls.js";

/** Build the minimal semantic DOM required by the shared-map view.
 * @param {boolean} [privateEditor] Whether the page was opened with a private edit link.
 * @return {{view:SavedMapViewDomView,elements:Map<string,Object>}} View and test controls.
 */
function viewFixture(privateEditor = false) {
  function element() {
    const listeners = new Map();
    const attributes = new Map();
    return {
      textContent: "",
      value: "",
      hidden: false,
      disabled: false,
      dataset: {},
      open: false,
      children: [],
      addEventListener(type, listener) {
        const handlers = listeners.get(type) ?? [];
        handlers.push(listener);
        listeners.set(type, handlers);
      },
      removeEventListener(type, listener) {
        listeners.set(
          type,
          (listeners.get(type) ?? []).filter((handler) => handler !== listener),
        );
      },
      /** @param {string} name Attribute name. @return {string|undefined} Stored value. */
      getAttribute(name) { return attributes.get(name); },
      setAttribute(name, value) { attributes.set(name, value); },
      removeAttribute(name) {
        attributes.delete(name);
        if (name === "href") delete this.href;
      },
      replaceChildren() { this.children = []; },
      append(...children) { this.children.push(...children); },
      setCustomValidity(message) { this.validationMessage = message; },
      focus() {},
      select() {},
      showModal() { this.open = true; },
      close(returnValue = "") {
        this.open = false;
        this.returnValue = returnValue;
        for (const listener of [...(listeners.get("close") ?? [])]) listener();
      },
      click() {
        for (const listener of [...(listeners.get("click") ?? [])]) listener();
      },
      dispatch(type, event = {}) {
        for (const listener of [...(listeners.get(type) ?? [])]) listener({ ...event, currentTarget: this });
      },
    };
  }

  const selectors = new Map([
    ["#open-publish-map", element()],
    ["#reset-map-view", element()],
    ["#reset-map-label", element()],
    ["#undo-reset-label", element()],
    ["#show-unavailable-map-layers", element()],
    ["#unavailable-map-layers-label", element()],
    ["#saved-map-view-dialog", element()],
    ["#saved-map-view-dialog-title", element()],
    ["#saved-map-view-dialog-summary", element()],
    ["#saved-map-view-dialog-url", element()],
    ["#saved-map-view-dialog-details", element()],
    ["#cancel-open-map-view", element()],
  ]);
  const documentContext = {
    querySelector: (selector) => selectors.get(selector),
    createElement: () => element(),
  };
  for (const name of ["editor", "editor-heading", "edit-title", "edit-subtitle", "edit-url", "save", "cancel", "edit-status",
    "delete", "delete-dialog", "delete-target", "deleted"]) {
    selectors.set(`#published-map-${name}`, element());
  }
  for (const name of ["dialog", "form", "fields", "title", "subtitle", "slug", "preview", "status",
    "submit", "close", "result", "url", "open", "copy", "edit-link", "open-editor", "copy-editor"]) {
    selectors.set(`#publish-map-${name}`, element());
  }
  selectors.set("#visitor-control-options", { content: { cloneNode: () => ({}) } });
  for (const selector of ["#publish-map-visitor-controls", "#published-map-visitor-controls"]) {
    const controls = element();
    const children = element();
    const workspaceChildren = element();
    const modelChildren = element(), modelList = element(), modelStatus = element();
    controls.ownerDocument = documentContext;
    const inputs = new Map(Object.keys(VISITOR_CONTROL_PARENTS).map(id => [id, { ...element(), checked: false, dataset: { visitorControl: id } }]));
    const panels = new Map(["catalog", "mapContents"].map(id => [id, { checked: false, dataset: { visitorPanelOpen: id } }]));
    controls.querySelectorAll = query => query === "input[data-visitor-panel-open]" ? panels.values()
      : query === "input[data-visitor-model-id]" ? modelList.children.map(label => label.children[0]) : inputs.values();
    controls.querySelector = query => query === "[data-visitor-inspection-children]" ? children
      : query === "[data-visitor-workspace-children]" ? workspaceChildren
        : query === "[data-visitor-model-children]" ? modelChildren
        : query === "[data-visitor-model-list]" ? modelList
        : query === "[data-visitor-model-status]" ? modelStatus
        : inputs.get(query.match(/data-visitor-control="(\w+)"/)[1]);
    selectors.set(selector, controls);
  }
  return {
    elements: selectors,
    view: new SavedMapViewDomView(documentContext, {
      privateEditor,
      locationContext: { href: "https://viewer.example/" },
      clipboard: null,
    }),
  };
}

test("the layer link opens the personal map and is selectable when clipboard access fails", async () => {
  const {view, elements} = viewFixture();
  view.location.href = "https://viewer.example/maps/project/edit?viewer=shared#private-editor";
  const id = "48b52c91-c1fd-4318-ab60-73820bfb48c3";
  const expected = `https://viewer.example/?addLayer=${id}`;
  const copied = [];
  view.clipboard = {writeText: async url => copied.push(url)};
  await view.showLayerLink(id, "collaborative");
  assert.match(elements.get("#saved-map-view-dialog-summary").textContent, /hidden.*join.*own polygons/);
  assert.deepEqual(copied, [expected]);
  assert.match(elements.get("#saved-map-view-dialog-summary").textContent, /Link copied/);
  view.clipboard = {writeText: async () => { throw new Error("Clipboard unavailable"); }};
  await view.showLayerLink(id, "personal");
  assert.match(elements.get("#saved-map-view-dialog-summary").textContent, /hidden.*creating browser/);
  const field = elements.get("#saved-map-view-dialog-url");
  assert.equal(field.hidden, false);
  assert.equal(field.value, expected);
  assert.equal(elements.get("#saved-map-view-dialog").open, true);
  assert.match(elements.get("#saved-map-view-dialog-summary").textContent, /Copy this link/);
});

test("published-map editing shows fixed URL, explicit save, busy state and retained errors", () => {
  const { view, elements } = viewFixture();
  const el = name => elements.get(`#published-map-${name}`);
  let submitted;
  view.bind({ onSavePublishedMap: fields => { submitted = fields; } });
  const visitorControls = { version: 1, choices: { inspectAndSelect: false, featurePicking: true, lasso: false, polygonUploads: false } };
  const controls = el("visitor-controls");
  const children = controls.querySelector("[data-visitor-inspection-children]");
  const [parent, rasterValues, featurePicking, histogramBox, lasso] = [...controls.querySelectorAll()];
  view.showPublishedMapEditor({ title: "Amazon", subtitle: "Habitat", slug: "amazon", view: { visitorControls } }, true, []);
  assert.equal(el("editor").hidden, false);
  assert.equal(el("delete").hidden, true);
  assert.match(el("editor-heading").textContent, /Amazon/);
  assert.equal(el("edit-url").href, "/maps/amazon");
  assert.deepEqual([parent.checked, rasterValues.checked, featurePicking.checked, histogramBox.checked, lasso.checked],
    [false, false, true, false, false]);
  assert.equal(children.disabled, true);
  parent.checked = true;
  controls.querySelector('[data-visitor-control="styleEditing"]').checked = true;
  controls.dispatch("change");
  assert.equal(children.disabled, false);
  el("edit-title").value = "New title";
  el("editor").dispatch("submit", { preventDefault() {} });
  assert.deepEqual(submitted, { title: "New title", subtitle: "Habitat", visitorControls: { version: 1,
    choices: { inspectAndSelect: true, rasterValues: false, featurePicking: true, histogramBox: false, lasso: false,
      workspacePanels: false, catalog: false, mapContents: false, polygonUploads: false, rasterUploads: true,
      styleEditing: true, heatMap: false, runModels: false }, modelIds: [],
      initialPanels: { catalog: false, mapContents: false } } });
  view.setPublishedMapBusy(true);
  assert.equal(el("delete").disabled, true);
  assert.equal(el("cancel").hidden, true);
  assert.equal(el("edit-title").disabled, true);
  assert.equal(controls.disabled, true);
  view.showPublishedMapEditStatus("Save failed");
  view.setPublishedMapBusy(false);
  assert.equal(el("delete").disabled, false);
  assert.equal(el("edit-title").value, "New title");
  assert.equal(controls.disabled, false);
  assert.equal(parent.checked && featurePicking.checked, true);
  assert.equal(el("edit-status").textContent, "Save failed");
  view.showPublishedMapEditor({ title: "Amazon", subtitle: "", slug: "amazon", view: {} }, false, []);
  assert.equal(el("save").disabled, false);
  assert.match(el("edit-status").textContent, /Review the map before saving/);
  view.unbind();
});

test("a private editor confirms the saved map identity even with an unsaved title", async () => {
  const {view, elements} = viewFixture(true);
  const el = name => elements.get(`#published-map-${name}`);
  let deletions = 0;
  view.bind({onDeletePublishedMap: () => { deletions++; }});
  await view.showPublishedMapEditor({title: "Amazon", slug: "rain", subtitle: "", view: {}}, true, Promise.resolve([]));
  el("edit-title").value = "Other title";
  assert.equal(el("delete").hidden, false);
  el("delete").click();
  assert.equal(el("delete-dialog").open, true);
  assert.match(el("delete-target").textContent, /Amazon.*\/maps\/rain/);
  el("delete-dialog").close("cancel");
  assert.equal(deletions, 0);
  assert.equal(el("edit-title").value, "Other title");
  el("delete").click();
  el("delete-dialog").close("delete");
  assert.equal(deletions, 1);
  view.showPublishedMapDeleted();
  assert.equal(el("editor").hidden, true);
  assert.equal(el("deleted").hidden, false);
  view.unbind();
  el("delete-dialog").close("delete");
  assert.equal(deletions, 1);
});

test("the editor keeps individual and missing model choices when Run models is turned off and back on", async () => {
  const {view, elements} = viewFixture();
  let saved;
  view.bind({onSavePublishedMap: fields => { saved = fields.visitorControls; }});
  const controls = elements.get("#published-map-visitor-controls");
  const parent = controls.querySelector('[data-visitor-control="runModels"]');
  const group = controls.querySelector("[data-visitor-model-children]");
  const list = controls.querySelector("[data-visitor-model-list]");
  const status = controls.querySelector("[data-visitor-model-status]");
  const models = [{id: "summary", title: "Summary"}, {id: "clip", title: "Clip"}, {id: "clip", title: "Clip"}];
  const record = {title: "Area", slug: "area", subtitle: "", view: {
    visitorControls: {version: 1, choices: {runModels: false}, modelIds: ["clip", "missing"]},
  }};
  let finishDiscovery;
  const opening = view.showPublishedMapEditor(record, true, new Promise(resolve => { finishDiscovery = resolve; }));
  assert.match(status.textContent, /Loading/);
  elements.get("#published-map-editor").dispatch("submit", {preventDefault() {}});
  assert.deepEqual(saved.modelIds, ["clip", "missing"], "saving other changes preserves the stored selection during discovery");
  finishDiscovery(models);
  await opening;
  assert.equal(group.disabled, true);
  const inputs = controls.querySelectorAll("input[data-visitor-model-id]");
  assert.deepEqual(inputs.map(input => [input.dataset.visitorModelId, input.checked]),
    [["summary", false], ["clip", true], ["missing", true]]);
  assert.match(list.children[2].children.slice(1).join(""), /missing.*unavailable/);
  assert.match(status.textContent, /Selected tools/);
  parent.checked = true;
  controls.dispatch("change");
  assert.equal(group.disabled, false);
  inputs[0].checked = true;
  inputs[1].checked = false;
  parent.checked = false;
  controls.dispatch("change");
  elements.get("#published-map-editor").dispatch("submit", {preventDefault() {}});
  assert.deepEqual(saved.modelIds, ["summary", "missing"]);
  assert.equal(saved.choices.runModels, false);
  await view.showPublishedMapEditor({...record, view: {visitorControls: saved}}, true, Promise.resolve(null));
  assert.match(status.textContent, /saved choices/i);
  parent.checked = true;
  controls.dispatch("change");
  elements.get("#published-map-editor").dispatch("submit", {preventDefault() {}});
  assert.deepEqual(saved.modelIds, ["summary", "missing"]);
  assert.equal(saved.choices.runModels, true);
  await view.showPublishedMapEditor({...record, view: {}}, true, Promise.resolve(null));
  assert.match(parent.validationMessage, /Turn off Data tools/);
  parent.checked = false;
  controls.dispatch("change");
  assert.equal(parent.validationMessage, "");
});

test("sharing review names every blocker beside the action and clears them on the next review", async () => {
  const { view, elements } = viewFixture();
  const doc = view.document;
  const dialog = doc.createElement("dialog");
  const form = doc.createElement("form");
  elements.set("#shared-map-review", dialog);
  dialog.querySelector = () => form;
  const controls = new Map([
    ["[data-datasets]", doc.createElement("ul")],
    ["#shared-map-blockers", doc.createElement("div")],
    ["#shared-map-blocker-reasons", doc.createElement("ul")],
    ["[data-restricted]", doc.createElement("div")],
    ["[data-password-label]", doc.createElement("label")],
    ['button[type="submit"]', doc.createElement("button")],
    ["[data-cancel]", doc.createElement("button")],
  ]);
  form.querySelector = selector => controls.get(selector);
  const confirmed = doc.createElement("input"), password = doc.createElement("input");
  form.elements = { confirmed, password };
  form.reset = () => { confirmed.checked = false; password.value = ""; };

  const eligible = { title: "Forest cover", licenses: [], actions: ["view"], blocker: null };
  const provider = { ...eligible, title: "Routes", blocker: "Sharing is turned off." };
  const missingKey = { ...eligible, title: "Wetlands", blocker: "Enter a sharing key." };
  const review = { datasets: [provider, eligible, missingKey], password_required: true, review_id: "review" };
  const notice = controls.get("#shared-map-blockers");
  const reasons = controls.get("#shared-map-blocker-reasons");
  const fields = controls.get("[data-restricted]");
  const submit = controls.get('button[type="submit"]');
  const blocked = view.reviewMapSharing(review, false);
  assert.deepEqual(reasons.children.map(item => item.textContent), [
    "Routes — Sharing is turned off.", "Wetlands — Enter a sharing key.",
  ]);
  assert.equal(notice.hidden, false);
  assert.equal(submit.disabled, true);
  assert.equal(fields.hidden, true);
  assert.equal(password.required, false);
  assert.equal(confirmed.required, false);
  form.onsubmit({ preventDefault() {} });
  assert.equal(dialog.open, true);
  controls.get("[data-cancel]").onclick();
  assert.equal(await blocked, null);

  const allowed = view.reviewMapSharing({ ...review, datasets: [eligible] }, false);
  assert.equal(notice.hidden, true);
  assert.equal(reasons.children.length, 0);
  assert.equal(submit.disabled, false);
  assert.equal(fields.hidden, false);
  assert.equal(password.required, true);
  assert.equal(confirmed.required, true);
  confirmed.checked = true;
  password.value = "test map password";
  form.onsubmit({ preventDefault() {} });
  assert.deepEqual(await allowed, { confirmed: true, review_id: "review", password: "test map password" });
});

test("publication dialog shows separate public and private links after a successful save", async () => {
  const { view, elements } = viewFixture();
  const el = name => elements.get(`#publish-map-${name}`);
  let submitted;
  view.bind({ onPublish: fields => { submitted = fields; } });
  let finishPrevious, finishDiscovery;
  const previous = view.showPublicationForm({ title: "Previous", subtitle: "" }, new Promise(resolve => { finishPrevious = resolve; }));
  el("close").click();
  const opening = view.showPublicationForm({ title: "Amazon priorities", subtitle: "Explore habitat" }, new Promise(resolve => { finishDiscovery = resolve; }));
  assert.equal(el("slug").value, "amazon-priorities");
  const controls = el("visitor-controls");
  const runModels = controls.querySelector('[data-visitor-control="runModels"]');
  assert.equal(controls.querySelector('[data-visitor-control="polygonUploads"]').checked, true);
  const rasterUploads = controls.querySelector('[data-visitor-control="rasterUploads"]');
  assert.equal(rasterUploads.checked, true);
  rasterUploads.checked = false;
  assert.match(runModels.validationMessage, /Loading/);
  runModels.checked = false;
  controls.dispatch("change");
  assert.equal(runModels.validationMessage, "");
  runModels.checked = true;
  controls.dispatch("change");
  const [parent, ...children] = [...controls.querySelectorAll()].slice(0, 5);
  assert.ok(children.every(input => input.checked));
  parent.checked = false;
  controls.dispatch("change");
  assert.equal(controls.querySelector("[data-visitor-inspection-children]").disabled, true);
  el("title").value = "Peru & Brazil";
  el("title").dispatch("input");
  assert.equal(el("slug").value, "peru-brazil");
  el("slug").value = "my-map";
  el("slug").dispatch("input");
  el("title").value = "New title";
  el("title").dispatch("input");
  assert.equal(el("slug").value, "my-map");
  finishDiscovery([{id: "raster-clip", title: "Clip a raster"}]);
  await opening;
  finishPrevious([{id: "stale", title: "Previous model"}]);
  await previous;
  assert.equal(runModels.validationMessage, "");
  el("subtitle").value = "";
  el("form").dispatch("submit", { preventDefault() {} });
  assert.deepEqual(submitted, { title: "New title", subtitle: "", slug: "my-map", visitorControls: { version: 1,
    choices: { inspectAndSelect: false, rasterValues: true, featurePicking: true, histogramBox: true, lasso: true,
      workspacePanels: true, catalog: false, mapContents: true, polygonUploads: true, rasterUploads: false,
      styleEditing: true, heatMap: true, runModels: true }, modelIds: ["raster-clip"],
      initialPanels: { catalog: false, mapContents: true } } });
  view.setPublicationBusy(true);
  assert.equal(el("fields").disabled, true);
  view.showPublicationError("Name already taken");
  view.setPublicationBusy(false);
  assert.equal(el("status").textContent, "Name already taken");
  assert.equal(el("slug").value, "my-map");
  assert.equal(parent.checked, false);
  assert.ok(children.every(input => input.checked));
  const editToken = "b".repeat(64);
  const publicLink = "https://viewer.example/maps/my-map";
  const editLink = `${publicLink}/edit#${editToken}`;
  view.showPublishedMap("my-map", editToken);
  assert.equal(el("open").href, publicLink);
  assert.equal(el("url").value, publicLink);
  assert.equal(el("open-editor").href, editLink);
  assert.equal(el("edit-link").value, editLink);
  assert.equal(el("fields").hidden, true);
  assert.equal(el("result").hidden, false);
  const copied = [];
  view.clipboard = { async writeText(url) { copied.push(url); } };
  el("copy").dispatch("click");
  el("copy-editor").dispatch("click");
  assert.deepEqual(copied, [publicLink, editLink]);
  el("dialog").close();
  assert.equal(el("edit-link").value, "");
  assert.equal(el("open-editor").href, undefined);
  view.unbind();
});

test("author forms retain unavailable child and initial-open choices and reset them for a different map", () => {
  const { view, elements } = viewFixture();
  let submitted;
  view.bind({ onSavePublishedMap: fields => { submitted = fields; } });
  const controls = elements.get("#published-map-visitor-controls");
  const choice = id => controls.querySelector(`[data-visitor-control="${id}"]`);
  const [catalogOpen, contentsOpen] = [...controls.querySelectorAll("input[data-visitor-panel-open]")];
  const visitorControls = { version: 1, choices: { workspacePanels: false, catalog: true, mapContents: false },
    initialPanels: { catalog: true, mapContents: true } };
  view.showPublishedMapEditor({ title: "First", subtitle: "", slug: "first", view: { visitorControls } }, true, []);
  assert.equal(controls.querySelector("[data-visitor-workspace-children]").disabled, true);
  assert.equal(choice("catalog").checked, true);
  assert.equal(catalogOpen.checked, true);
  assert.equal(contentsOpen.checked, true);
  assert.equal(contentsOpen.disabled, true);
  choice("workspacePanels").checked = true;
  controls.dispatch("change");
  assert.equal(controls.querySelector("[data-visitor-workspace-children]").disabled, false);
  assert.equal(catalogOpen.disabled, false);
  elements.get("#published-map-editor").dispatch("submit", { preventDefault() {} });
  assert.deepEqual(submitted.visitorControls.initialPanels, visitorControls.initialPanels);
  assert.equal(submitted.visitorControls.choices.workspacePanels, true);
  assert.equal(submitted.visitorControls.choices.mapContents, false);
  view.showPublishedMapEditStatus("The map has changed since it was opened.");
  assert.equal(catalogOpen.checked, true);
  view.showPublishedMapEditor({ title: "Second", subtitle: "", slug: "second", view: {} }, true, []);
  assert.equal(choice("catalog").checked, false);
  assert.equal(choice("mapContents").checked, true);
  assert.equal(catalogOpen.checked, false);
  assert.equal(contentsOpen.checked, true);
  view.showPublicationForm({ title: "New", subtitle: "" }, []);
  const publish = elements.get("#publish-map-visitor-controls");
  publish.querySelector('[data-visitor-control="catalog"]').checked = true;
  elements.get("#publish-map-close").click();
  assert.equal(elements.get("#publish-map-dialog").open, false);
  view.showPublicationForm({ title: "New", subtitle: "" }, []);
  assert.equal(publish.querySelector('[data-visitor-control="catalog"]').checked, false);
  view.unbind();
});

test("successful shared maps dismiss loading without a final click", () => {
  const { elements, view } = viewFixture();
  const dialog = elements.get("#saved-map-view-dialog");
  const summary = elements.get("#saved-map-view-dialog-summary");

  view.showLoading();
  assert.equal(elements.get("#saved-map-view-dialog-title").textContent,
    "Opening map…");
  assert.equal(summary.textContent, "");
  view.showLayerProgress(0, 2);
  assert.equal(summary.textContent, "0 of 2 map items checked.");
  view.showLayerProgress(1, 2);
  assert.equal(summary.textContent, "1 of 2 map items checked.");
  view.showLayerProgress(2, 2);
  assert.equal(summary.textContent, "Applying map settings…");
  assert.equal(dialog.returnValue, undefined, "progress never closes and reopens the dialog");
  assert.equal(elements.get("#saved-map-view-dialog-details").hidden, true);
  assert.equal(dialog.open, true);

  view.showResults({ loaded: 2, total: 2, details: [] });

  assert.equal(dialog.open, false);
  assert.equal(dialog.returnValue, "loaded");

  view.showLoading();
  view.showLayerProgress(0, 0);
  assert.equal(summary.textContent, "Applying map settings…");
  view.showResults({ loaded: 0, total: 0, details: [] });
  assert.equal(dialog.open, false);
});

test("partial shared maps retain an actionable result dialog", () => {
  const { elements, view } = viewFixture();
  const dialog = elements.get("#saved-map-view-dialog");

  view.showLoading();
  view.showResults({
    loaded: 1,
    total: 2,
    details: ["Roads could not be loaded."],
  });

  assert.equal(dialog.open, true);
  assert.equal(elements.get("#saved-map-view-dialog-title").textContent,
    "Some layers didn’t load");
  assert.equal(elements.get("#cancel-open-map-view").textContent, "Close");
  assert.equal(elements.get("#saved-map-view-dialog-details").children.length, 1);
});

test("shared maps retain actionable restoration warnings", () => {
  const { elements, view } = viewFixture();

  view.showLoading();
  view.showResults({
    loaded: 1,
    total: 1,
    details: ["Roads: saved style was not applied."],
  });

  assert.equal(elements.get("#saved-map-view-dialog").open, true);
  assert.equal(elements.get("#saved-map-view-dialog-title").textContent,
    "Map opened with warnings");
});

test("saved map controls bind reset and one-step undo accessibly", () => {
  const { elements, view } = viewFixture();
  const actions = [];
  view.bind({
    onOpenPublication: () => actions.push("publish"),
    onResetOrUndo: () => actions.push("map action"),
  });

  const reset = elements.get("#reset-map-view");
  const publish = elements.get("#open-publish-map");
  publish.click();
  reset.click();
  view.setResetUndoAvailable(true);
  assert.equal(elements.get("#reset-map-label").getAttribute("aria-hidden"), "true");
  assert.equal(elements.get("#undo-reset-label").getAttribute("aria-hidden"), "false");
  assert.match(reset.title, /before adding a layer/);
  reset.click();
  view.setResetUndoAvailable(false);
  assert.equal(elements.get("#reset-map-label").getAttribute("aria-hidden"), "false");
  assert.equal(elements.get("#undo-reset-label").getAttribute("aria-hidden"), "true");
  assert.deepEqual(actions, ["publish", "map action", "map action"]);

  view.setBusy(true);
  for (const button of [publish, reset]) {
    assert.equal(button.disabled, true);
    assert.equal(button.getAttribute("aria-busy"), "true");
  }
  view.setBusy(false);
  view.unbind();
  reset.click();
  publish.click();
  assert.equal(actions.length, 3);
});

test("unavailable saved layers remain reachable after closing the dialog and remove only on an explicit action", () => {
  const {elements, view} = viewFixture();
  const actions = [];
  const layers = [{index: 2, label: "Wetland density", sourceSite: "https://other.example", fields: ["Density"]}];
  view.bind({onShowUnavailableLayers: () => {actions.push("open"); view.showUnavailableLayers(layers);},
    onRemoveUnavailableLayer: index => actions.push(index)});
  view.setUnavailableLayerCount(1);
  const entry = elements.get("#show-unavailable-map-layers");
  assert.equal(entry.hidden, false);
  assert.equal(elements.get("#unavailable-map-layers-label").textContent, "Unavailable layers (1)");
  entry.click();
  const dialog = elements.get("#saved-map-view-dialog");
  assert.equal(dialog.open, true);
  const row = elements.get("#saved-map-view-dialog-details").children[0];
  assert.equal(row.children[0].textContent, "Wetland density");
  assert.equal(row.children[1].textContent, "Site: https://other.example");
  assert.equal(row.children[2].textContent, "Calculated fields: Density");
  dialog.close();
  entry.click();
  assert.deepEqual(actions, ["open", "open"]);
  elements.get("#saved-map-view-dialog-details").children[0].children[3].click();
  assert.deepEqual(actions, ["open", "open", 2]);
  view.setBusy(true);
  assert.equal(entry.disabled, true);
  view.setUnavailableLayerCount(0);
  view.showUnavailableLayers([]);
  assert.equal(entry.hidden, true);
  assert.equal(elements.get("#saved-map-view-dialog-details").hidden, true);
  assert.match(elements.get("#saved-map-view-dialog-summary").textContent, /No unavailable/);
  view.unbind();
});

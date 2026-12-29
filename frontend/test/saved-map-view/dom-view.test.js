import assert from "node:assert/strict";
import test from "node:test";

import { SavedMapViewDomView } from "../../src/saved-map-view/dom-view.js";
import { resolveVisitorControls, VISITOR_CONTROL_PARENTS } from "../../src/visitor-controls.js";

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
      indeterminate: false,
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
      /** Replace the rendered children. @param {...Object} children New nodes. @returns {void} */
      replaceChildren(...children) { this.children = children; },
      append(...children) { this.children.push(...children); },
      setCustomValidity(message) { this.validationMessage = message; },
      focus() {},
      select() {},
      showModal() { this.open = true; },
      hidePopover() { this.open = false; },
      showPopover() { this.open = true; },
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
    ...["app-title", "visitor-map-changes", "visitor-added-count", "visitor-restyled-count", "review-visitor-reset",
      "visitor-reset-dialog", "visitor-reset-title", "visitor-removals", "visitor-removals-heading",
      "visitor-removal-list", "visitor-restyles", "visitor-restyles-heading", "visitor-restyle-list",
      "visitor-reset-consequence", "published-view-restored"].map(id => ["#" + id, element()]),
    ["#workspace-choice", element()],
    ["#reset-drawing-notice", element()],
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
  for (const name of ["dialog", "form", "fields", "new", "replace", "link", "status", "submit", "cancel"]) {
    selectors.set(`#publish-destination-${name}`, element());
  }
  selectors.set("#publish-map-heading", element());
  selectors.set("#publish-map-target", element());
  for (const name of ["editor", "editor-heading", "edit-title", "edit-subtitle", "edit-url", "save", "cancel", "edit-status",
    "delete", "delete-dialog", "delete-target", "deleted"]) {
    selectors.set(`#published-map-${name}`, element());
  }
  for (const name of ["dialog", "form", "fields", "layers", "title", "subtitle", "slug", "preview", "status", "excluded-drawings", "unavailable",
    "access", "scroll", "link-preview", "drawings", "personal", "collaborative", "included",
    "preview-title", "preview-subtitle", "submit", "close", "result", "url", "open", "copy", "edit-link", "open-editor", "copy-editor"]) {
    selectors.set(`#publish-map-${name}`, element());
  }
  selectors.set("#visitor-control-options", { content: { cloneNode: () => ({}) } });
  for (const selector of ["#publish-map-visitor-controls", "#published-map-visitor-controls"]) {
    const controls = element();
    const summary = element(), modelList = element(), modelStatus = element();
    controls.id = selector.slice(1);
    controls.form = controls;
    modelList.replaceWith = replacement => { controls.toolChoices = replacement; };
    controls.ownerDocument = documentContext;
    const inputs = new Map(Object.keys(VISITOR_CONTROL_PARENTS).map(id => [id, { ...element(), checked: false, dataset: { visitorControl: id } }]));
    const panels = new Map(["catalog", "mapContents"].map(id => [id, { checked: false, dataset: { visitorPanelOpen: id } }]));
    const all = element();
    const groups = [all, ...["workspacePanels", "inspectAndSelect", "runModels"].map(id => inputs.get(id))];
    const modelInputs = () => modelList.children.map(label => label.children[0]);
    for (const group of groups) {
      group.dataset.visitorGroup = group === all ? "all" : "";
      group.nextElementSibling = element();
      group.closest = () => ({querySelectorAll: () => {
        if (group === all) return [all, ...inputs.values(), ...panels.values(), ...modelInputs()];
        const parent = group.dataset.visitorControl;
        const members = [...inputs.values()].filter(input => VISITOR_CONTROL_PARENTS[input.dataset.visitorControl] === parent);
        if (parent === "workspacePanels") members.push(...panels.values());
        if (parent === "runModels") members.push(...modelInputs());
        return [group, ...members];
      }});
    }
    controls.toggle = input => {
      input.checked = !input.checked;
      input.indeterminate = false;
      controls.dispatch("change", {target: input});
    };
    controls.querySelectorAll = query => query === "input[data-visitor-panel-open]" ? panels.values()
      : query === "input[data-visitor-group]" ? groups
      : query === "input[data-visitor-model-id]" ? modelInputs() : inputs.values();
    controls.querySelector = query => query === "[data-visitor-summary]" ? summary
      : query === '[data-visitor-group="all"]' ? all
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
  const summary = elements.get("#saved-map-view-dialog-summary");
  assert.match(summary.textContent, /oldest layer links expire/);
  assert.doesNotMatch(summary.textContent, /dataset/);
  await view.showLayerLink(id);
  assert.match(summary.textContent, /own access to the dataset/);
  assert.match(summary.textContent, /oldest layer links expire/);
  assert.doesNotMatch(summary.textContent, /polygons/);
});

test("a publisher can inspect every cutoff before selecting a saved heat map", async () => {
  const {view, elements} = viewFixture();
  const cutoffDetails = "Rain (mm) ≥ 10 · Slope ≤ 25";
  await view.showPublicationForm(Promise.resolve([]), [
    {id: "flood", inclusion: "optional", name: "Heat map", privatePin: true, detail: "At least 1 of 2 matching rasters", pin: {cutoffDetails}},
  ]);
  const list = elements.get("#publish-map-layers").children[1];
  assert.equal(list.children[0].children[0].checked, false);
  assert.equal(list.children[1]?.children[1].textContent, cutoffDetails);
  const count = elements.get("#publish-map-layers").children[0].children[0];
  assert.equal(count?.textContent, "0 of 1 included");
  const input = list.children[0].children[0];
  input.checked = true;
  input.dispatch("change");
  assert.equal(count.textContent, "1 of 1 included");
  assert.match(elements.get("#publish-map-layers").children[2].textContent, /static copy/);
});

test("Publish map names automatic and excluded sources and limits access notices to those present", async () => {
  const {view, elements} = viewFixture();
  const field = name => elements.get("#publish-map-" + name);
  const sites = {name: "Team sites", inclusion: "automatic", detail: "Drawing", drawing: "collaborative", hidden: true};
  const mask = {name: "My mask", inclusion: "optional", id: "mask", detail: "Private raster mask"};
  const upload = {name: "Wetlands", inclusion: "automatic", detail: "Polygons", privateFile: "upload"};
  const result = {name: "Daily rainfall", inclusion: "excluded", detail: "Raster"};
  await view.showPublicationForm(Promise.resolve([]), [sites, mask, upload, result]);
  const [heading, list] = field("layers").children;
  const count = heading.children[0];
  assert.equal(count.textContent, "3 of 4 included");
  assert.equal(list.children[0].children[1].textContent, "Team sites");
  assert.match(list.children[0].children[1].children[0].textContent, /Included automatically.*Hidden/);
  assert.match(list.children[3].children[1].children[0].textContent, /Private result.*Not published/);
  const checkbox = list.children[1].children[0];
  checkbox.checked = false;
  checkbox.dispatch("change");
  assert.equal(count.textContent, "2 of 4 included");
  assert.equal(field("drawings").hidden, false);
  assert.equal(field("collaborative").hidden, false);
  assert.equal(field("personal").hidden, true);
  assert.match(list.children[2].children[1].children[0].textContent, /name and style.*uploaded file stays private/);
  await view.showPublicationForm(Promise.resolve([]), [result]);
  assert.equal(field("drawings").hidden, true);
  assert.equal(field("collaborative").hidden, true);
  assert.equal(field("included").hidden, true);
});

test("a publisher can clear all visitor options, enable only Lasso, then select its group or everything", async () => {
  const {view, elements} = viewFixture();
  let saved;
  view.bind({onPublish: fields => { saved = fields.visitorControls; }});
  const warning = elements.get("#publish-map-excluded-drawings");
  const omitted = elements.get("#publish-map-unavailable");
  await view.showPublicationForm(Promise.resolve([]), [], ["North", "<Park>"], null, ["July rain", "Reserve survey"]);
  assert.equal(omitted.hidden, false);
  assert.match(omitted.textContent, /July rain.*Reserve survey.*unavailable.*won’t be published/);
  assert.equal(warning.hidden, false);
  assert.match(warning.textContent, /North.*<Park>.*Share layer link/);
  assert.equal(elements.get("#publish-map-layers").children[0]?.children[0]?.textContent, "0 of 4 included");
  await view.showPublicationForm(Promise.resolve([{id: "clip", title: "Clip"}]));
  assert.equal(elements.get("#publish-map-layers").children[0].children[0].textContent, "No layers on the map");
  assert.equal(warning.hidden, true);
  assert.equal(warning.textContent, "");
  assert.equal(omitted.hidden, true);
  assert.equal(omitted.textContent, "");
  const controls = elements.get("#publish-map-visitor-controls");
  const all = controls.querySelector('[data-visitor-group="all"]');
  const inspect = controls.querySelector('[data-visitor-control="inspectAndSelect"]');
  const lasso = controls.querySelector('[data-visitor-control="lasso"]');
  const submit = () => elements.get("#publish-map-form").dispatch("submit", {preventDefault() {}});
  assert.equal(all.checked, true);
  assert.equal(controls.querySelector("[data-visitor-summary]").textContent, "13 of 13 on");
  assert.equal(elements.get("#publish-map-access").open, false);
  assert.equal(controls.toolChoices.open, false);
  controls.toggle(all);
  submit();
  assert.ok(Object.values(saved.choices).every(value => !value));
  assert.equal(controls.querySelector("[data-visitor-summary]").textContent, "0 of 13 on");
  assert.deepEqual(saved.initialPanels, {catalog: false, mapContents: false});
  assert.deepEqual(saved.modelIds, []);
  controls.toggle(lasso);
  submit();
  assert.deepEqual(Object.keys(saved.choices).filter(id => saved.choices[id]).sort(), ["inspectAndSelect", "lasso"]);
  assert.equal(resolveVisitorControls(saved).lasso, true);
  assert.equal(inspect.indeterminate, true);
  assert.equal(inspect.nextElementSibling.textContent, "1 of 4 on");
  assert.equal(all.nextElementSibling.textContent, "1 of 13 on");
  controls.toggle(inspect);
  submit();
  assert.deepEqual(Object.keys(saved.choices).filter(id => saved.choices[id]).sort(),
    ["featurePicking", "histogramBox", "inspectAndSelect", "lasso", "rasterValues"]);
  assert.equal(inspect.nextElementSibling.textContent, "All on");
  assert.equal(all.indeterminate, true);
  controls.toggle(inspect);
  controls.toggle(lasso);
  controls.toggle(lasso);
  assert.equal(inspect.nextElementSibling.textContent, "Off");
  assert.equal(all.indeterminate, false);
  assert.equal(all.checked, false);
  controls.toggle(lasso);
  controls.toggle(all);
  submit();
  assert.ok(Object.values(saved.choices).every(Boolean));
  assert.deepEqual(saved.initialPanels, {catalog: true, mapContents: true});
  assert.deepEqual(saved.modelIds, ["clip"]);
});

test("clearing the form also clears tools that load after the publisher selects one option", async () => {
  const {view, elements} = viewFixture();
  let saved, finish;
  view.bind({onPublish: fields => { saved = fields.visitorControls; }});
  const opening = view.showPublicationForm(new Promise(resolve => { finish = resolve; }));
  const controls = elements.get("#publish-map-visitor-controls");
  controls.toggle(controls.querySelector('[data-visitor-group="all"]'));
  controls.toggle(controls.querySelector('[data-visitor-control="heatMap"]'));
  finish([{id: "clip", title: "Clip"}]);
  await opening;
  elements.get("#publish-map-form").dispatch("submit", {preventDefault() {}});
  assert.deepEqual(saved.modelIds, []);
  assert.equal(saved.choices.runModels, false);
  assert.equal(saved.choices.heatMap, true);
});

test("published-map editing shows fixed URL, explicit save, busy state and retained errors", () => {
  const { view, elements } = viewFixture();
  const el = name => elements.get(`#published-map-${name}`);
  let submitted;
  view.bind({ onSavePublishedMap: fields => { submitted = fields; } });
  const visitorControls = { version: 1, choices: { inspectAndSelect: false, featurePicking: true, lasso: false, polygonUploads: false } };
  const controls = el("visitor-controls");
  const parent = controls.querySelector('[data-visitor-control="inspectAndSelect"]');
  const featurePicking = controls.querySelector('[data-visitor-control="featurePicking"]');
  view.showPublishedMapEditor({ title: "Amazon", subtitle: "Habitat", slug: "amazon", view: { visitorControls } }, true, []);
  assert.equal(el("editor").hidden, false);
  assert.equal(el("delete").hidden, true);
  assert.match(el("editor-heading").textContent, /Amazon/);
  assert.equal(el("edit-url").href, "/maps/amazon");
  assert.equal(parent.checked, false);
  assert.equal(featurePicking.checked, false, "an inactive saved child does not grant access");
  controls.toggle(featurePicking);
  controls.toggle(controls.querySelector('[data-visitor-control="styleEditing"]'));
  assert.equal(parent.indeterminate, true);
  el("edit-title").value = "New title";
  el("editor").dispatch("submit", { preventDefault() {} });
  assert.deepEqual(submitted, { title: "New title", subtitle: "Habitat", visitorControls: { version: 1,
    choices: { inspectAndSelect: true, rasterValues: false, featurePicking: true, histogramBox: false, lasso: false,
      workspacePanels: false, catalog: false, mapContents: false, polygonUploads: false, rasterUploads: false,
      styleEditing: true, heatMap: false, runModels: false }, modelIds: [],
      initialPanels: { catalog: false, mapContents: false } } });
  view.setPublishedMapBusy(true);
  assert.equal(el("delete").disabled, true);
  assert.equal(el("cancel").hidden, true);
  assert.equal(el("edit-title").disabled, true);
  assert.equal(controls.disabled, true);
  const editorStatus = el("edit-status");
  let revealed = false;
  editorStatus.focus = () => { view.document.activeElement = editorStatus; };
  editorStatus.scrollIntoView = () => { revealed = !el("cancel").hidden; };
  view.showPublishedMapEditStatus("Save failed", { focus: true });
  view.setPublishedMapBusy(false);
  assert.equal(revealed, true, "reveal the full outcome after the editor actions return to their final positions");
  assert.equal(el("delete").disabled, false);
  assert.equal(el("edit-title").value, "New title");
  assert.equal(controls.disabled, false);
  assert.equal(parent.indeterminate && featurePicking.checked, true);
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

test("the editor preserves selected and missing tools during discovery and clears them on explicit group changes", async () => {
  const {view, elements} = viewFixture();
  let saved;
  view.bind({onSavePublishedMap: fields => { saved = fields.visitorControls; }});
  const controls = elements.get("#published-map-visitor-controls");
  const parent = controls.querySelector('[data-visitor-control="runModels"]');
  const list = controls.querySelector("[data-visitor-model-list]");
  const status = controls.querySelector("[data-visitor-model-status]");
  const models = [{id: "summary", title: "Summary"}, {id: "clip", title: "Clip"}, {id: "clip", title: "Clip"}];
  const record = {title: "Area", slug: "area", subtitle: "", view: {
    visitorControls: {version: 1, choices: {runModels: true}, modelIds: ["clip", "missing"]},
  }};
  let finishDiscovery;
  const opening = view.showPublishedMapEditor(record, true, new Promise(resolve => { finishDiscovery = resolve; }));
  assert.match(status.textContent, /Loading/);
  await view.showPublicationForm(Promise.resolve([]));
  elements.get("#publish-map-close").click();
  elements.get("#published-map-editor").dispatch("submit", {preventDefault() {}});
  assert.deepEqual(saved.modelIds, ["clip", "missing"], "saving other changes preserves the stored selection during discovery");
  controls.toggle(controls.querySelectorAll("input[data-visitor-model-id]")[0]);
  finishDiscovery(models);
  await opening;
  assert.equal(parent.indeterminate, true);
  const inputs = controls.querySelectorAll("input[data-visitor-model-id]");
  assert.deepEqual(inputs.map(input => [input.dataset.visitorModelId, input.checked]),
    [["summary", false], ["clip", false], ["missing", true]]);
  assert.match(list.children[2].children.slice(1).join(""), /missing.*unavailable/);
  assert.match(status.textContent, /Selected tools/);
  controls.toggle(parent);
  assert.ok(inputs.every(input => input.checked));
  controls.toggle(parent);
  elements.get("#published-map-editor").dispatch("submit", {preventDefault() {}});
  assert.deepEqual(saved.modelIds, []);
  assert.equal(saved.choices.runModels, false);
  controls.toggle(inputs[0]);
  controls.toggle(inputs[2]);
  elements.get("#published-map-editor").dispatch("submit", {preventDefault() {}});
  assert.deepEqual(saved.modelIds, ["summary", "missing"]);
  assert.equal(saved.choices.runModels, true);
  await view.showPublishedMapEditor({...record, view: {visitorControls: saved}}, true, Promise.resolve(null));
  assert.match(status.textContent, /saved choices/i);
  elements.get("#published-map-editor").dispatch("submit", {preventDefault() {}});
  assert.deepEqual(saved.modelIds, ["summary", "missing"]);
  assert.equal(saved.choices.runModels, true);
  await view.showPublishedMapEditor({...record, view: {}}, true, Promise.resolve(null));
  assert.match(parent.validationMessage, /Turn off Data tools/);
  controls.toggle(parent);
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
    ["[data-licenses]", doc.createElement("details")],
    ["#shared-map-blockers", doc.createElement("div")],
    ["#shared-map-omissions", doc.createElement("div")],
    ["[data-omitted-layers]", doc.createElement("ul")],
    ["#shared-map-blocker-reasons", doc.createElement("ul")],
    ["[data-key-entry]", doc.createElement("div")],
    ["[data-access-key]", doc.createElement("textarea")],
    ["[data-use-key]", doc.createElement("button")],
    ["[data-recheck]", doc.createElement("button")],
    ["[data-key-status]", doc.createElement("p")],
    ["[data-restricted]", doc.createElement("div")],
    ["[data-remove-password]", doc.createElement("p")],
    ["#shared-map-review-heading", doc.createElement("h2")],
    ["[data-password-label]", doc.createElement("label")],
    ['button[type="submit"]', doc.createElement("button")],
    ["[data-cancel]", doc.createElement("button")],
  ]);
  form.querySelector = selector => controls.get(selector);
  const confirmed = doc.createElement("input"), password = doc.createElement("input");
  form.elements = { confirmed, password };
  form.reset = () => { confirmed.checked = false; password.value = ""; };

  const eligible = { title: "Forest cover", licenses: [], actions: ["view"], blocker: null };
  const provider = { ...eligible, title: "Routes", layer_names: ["Routes"], needs_access_key: false, blocker: "Sharing is turned off." };
  const missingKey = { ...eligible, title: "Wetlands", layer_names: ["Study area", "Risk heat map"],
    needs_access_key: true, blocker: "Enter a publishing key." };
  const another = {...missingKey, title: "Waterways", layer_names: ["Waterways"]};
  const review = { datasets: [provider, eligible, missingKey, another], password_required: true, review_id: "review" };
  const notice = controls.get("#shared-map-blockers");
  const reasons = controls.get("#shared-map-blocker-reasons");
  const fields = controls.get("[data-restricted]");
  const submit = controls.get('button[type="submit"]');
  const key = controls.get("[data-access-key]"), use = controls.get("[data-use-key]");
  const entry = controls.get("[data-key-entry]"), status = controls.get("[data-key-status]");
  const retry = controls.get("[data-recheck]");
  const keys = [];
  view.useAccessKey = async block => {
    keys.push(block);
    if (block === "incorrect") throw new Error("Invalid access key.");
    return null;
  };
  let checks = 0;
  const blocked = view.reviewMapSharing(review, false, false, async () => {
    checks++;
    return {...review, datasets: [provider, eligible]};
  });
  assert.deepEqual(reasons.children.map(item => item.textContent), [
    "Sharing is turned off.", "Enter a publishing key.",
  ]);
  assert.deepEqual(reasons.children[1].children[0].children.map(item => item.textContent),
    ["Study area (from Wetlands)", "Risk heat map (from Wetlands)", "Waterways"]);
  assert.equal(controls.get("[data-licenses]").open, false);
  assert.equal(entry.hidden, false);
  key.value = "incorrect";
  await use.onclick();
  assert.equal(status.textContent, "Invalid access key.");
  assert.equal(key.value, "");
  assert.equal(checks, 0);
  key.value = "partial";
  await use.onclick();
  assert.equal(entry.hidden, true);
  assert.equal(checks, 1);
  assert.equal(reasons.children.length, 1);
  assert.equal(reasons.children[0].children[0].children[0].textContent, "Routes");
  assert.equal(notice.hidden, false);
  assert.equal(submit.disabled, true);
  assert.equal(fields.hidden, true);
  assert.equal(password.required, false);
  assert.equal(confirmed.required, false);
  form.onsubmit({ preventDefault() {} });
  assert.equal(dialog.open, true);
  controls.get("[data-cancel]").onclick();
  assert.equal(await blocked, null);

  const updated = view.reviewMapSharing({...review, datasets: [missingKey]}, true, true, async () => {
    if (++checks === 2) throw new Error("Review unavailable.");
    return {...review, datasets: [eligible], review_id: "new"};
  });
  key.value = "administrator";
  await use.onclick();
  assert.equal(submit.disabled, true);
  assert.equal(retry.hidden, false);
  await retry.onclick();
  assert.deepEqual(keys, ["incorrect", "partial", "administrator"]);
  assert.equal(controls.get("[data-licenses]").open, true);
  assert.equal(dialog.open, true);
  assert.equal(notice.hidden, true);
  assert.equal(submit.disabled, false);
  assert.equal(confirmed.required, true);
  assert.equal(confirmed.checked, false);
  assert.equal(password.required, false);
  confirmed.checked = true;
  form.onsubmit({preventDefault() {}});
  assert.deepEqual(await updated, {confirmed: true, review_id: "new"});

  let finishKey;
  view.useAccessKey = () => new Promise(resolve => { finishKey = resolve; });
  const canceled = view.reviewMapSharing(review, true, true, async () => {
    checks++;
    return review;
  });
  key.value = "delayed";
  const pending = use.onclick();
  assert.equal(use.disabled, true);
  controls.get("[data-cancel]").onclick();
  assert.equal(await canceled, null);
  const allowed = view.reviewMapSharing({ ...review, datasets: [eligible] }, false, false);
  finishKey(null);
  await pending;
  assert.equal(checks, 3);
  assert.equal(status.textContent, "");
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

  const publicReview = {datasets: [], password_required: false, review_id: "public"};
  const omitted = controls.get("#shared-map-omissions");
  const partial = view.reviewMapSharing(publicReview, true, false, undefined, ["Layer 2 · Rainfall"]);
  assert.equal(omitted.hidden, false);
  assert.deepEqual(controls.get("[data-omitted-layers]").children.map(row => row.textContent), ["Layer 2 · Rainfall"]);
  assert.match(dialog.getAttribute("aria-describedby"), /shared-map-omissions/);
  assert.equal(submit.textContent, "Save without missing layers");
  controls.get("[data-cancel]").onclick();
  assert.equal(await partial, null);
  const warning = controls.get("[data-remove-password]");
  const removal = view.reviewMapSharing(publicReview, true, true);
  assert.equal(omitted.hidden, true);
  assert.doesNotMatch(dialog.getAttribute("aria-describedby"), /shared-map-omissions/);
  assert.equal(warning.hidden, false);
  assert.equal(submit.textContent, "Remove password and save");
  assert.equal(fields.hidden, true);
  assert.equal(password.required, false);
  form.onsubmit({preventDefault() {}});
  assert.deepEqual(await removal, {confirmed: true, review_id: "public", remove_password: true});

  for (const protectedMap of [false, true]) {
    const edit = view.reviewMapSharing({...review, datasets: [eligible]}, true, protectedMap);
    assert.equal(warning.hidden, true);
    assert.equal(password.required, !protectedMap);
    assert.equal(controls.get("[data-password-label]").textContent.includes("leave blank"), protectedMap);
    assert.equal(submit.textContent, "Save map");
    controls.get("[data-cancel]").onclick();
    assert.equal(await edit, null);
  }
});

test("the destination chooser defaults to new and clears the private link on switch, cancel and success", async () => {
  const {view, elements} = viewFixture(), choices = [];
  const el = name => elements.get(`#publish-destination-${name}`);
  const submit = () => el("form").dispatch("submit", {preventDefault() {}});
  const choose = replace => {
    el("new").checked = !replace;
    el("replace").checked = replace;
    el("form").dispatch("change");
  };
  const link = "https://viewer.example/maps/forest/edit#" + "b".repeat(64);
  view.bind({onChooseDestination: value => choices.push(value)});
  view.showPublicationDestination();
  assert.equal(el("new").checked, true);
  assert.equal(el("link").disabled, true);
  submit();
  assert.deepEqual(choices, [null]);
  choose(true);
  assert.equal(el("link").disabled, false);
  el("link").value = link;
  choose(false);
  assert.equal(el("link").value, "");
  choose(true);
  el("link").value = link;
  el("cancel").click();
  assert.equal(el("link").value, "");
  view.showPublicationDestination();
  choose(true);
  el("link").value = link;
  submit();
  assert.deepEqual(choices, [null, link]);
  view.showDestinationError("Check the private edit link.");
  assert.match(el("status").textContent, /Check/);
  assert.equal(el("dialog").open, true);
  const target = {slug: "forest", title: "Original forest", subtitle: "Sites",
    visitorControls: {version: 1, choices: {workspacePanels: false, runModels: false}}};
  await view.showPublicationForm(Promise.resolve([]), [], [], target);
  assert.equal(el("dialog").open, false);
  assert.equal(el("link").value, "");
  const field = name => elements.get(`#publish-map-${name}`);
  assert.equal(field("title").value, target.title);
  assert.equal(field("subtitle").value, target.subtitle);
  assert.equal(field("preview-title").textContent, target.title);
  assert.equal(field("preview-subtitle").textContent, target.subtitle);
  assert.equal(field("slug").readOnly, true);
  field("title").value = "Forest reserves";
  field("title").dispatch("input");
  assert.equal(field("slug").value, "forest");
  assert.equal(field("preview-title").textContent, "Forest reserves");
  assert.equal(field("preview").textContent, "https://viewer.example/maps/forest");
  assert.match(field("target").textContent, /Original forest.*\/maps\/forest/);
  assert.match(field("submit").textContent, /everyone/);
  assert.equal(field("visitor-controls").querySelector('[data-visitor-control="catalog"]').checked, false);
  let returnedToPublish = false;
  elements.get("#open-publish-map").focus = () => { returnedToPublish = true; };
  field("close").click();
  assert.equal(returnedToPublish, true);
  await view.showPublicationForm(Promise.resolve([]));
  assert.equal(field("slug").readOnly, false);
  assert.equal(field("preview-title").textContent, "");
  assert.equal(field("preview-subtitle").textContent, "");
  assert.equal(field("slug").value, "");
  assert.doesNotMatch(field("target").textContent, /Original forest/);
});

test("publication dialog previews the author's heading and shows separate public and private links after a successful save", async () => {
  const { view, elements } = viewFixture();
  const el = name => elements.get(`#publish-map-${name}`);
  let submitted;
  view.bind({ onPublish: fields => { submitted = fields; } });
  let finishPrevious, finishDiscovery;
  const previous = view.showPublicationForm(new Promise(resolve => { finishPrevious = resolve; }));
  el("title").value = "Previous";
  el("subtitle").value = "Old subtitle";
  el("slug").value = "previous-link";
  el("slug").dispatch("input");
  el("close").click();
  const opening = view.showPublicationForm(new Promise(resolve => { finishDiscovery = resolve; }));
  assert.equal(el("title").value, "");
  assert.equal(el("subtitle").value, "");
  assert.equal(el("slug").value, "");
  assert.equal(el("preview-title").textContent, "");
  assert.equal(el("preview-subtitle").textContent, "");
  el("title").value = "Amazon priorities";
  el("title").dispatch("input");
  assert.equal(el("slug").value, "amazon-priorities");
  assert.equal(el("preview").textContent, "https://viewer.example/maps/amazon-priorities");
  el("subtitle").value = "  Explore <habitat>  ";
  el("subtitle").dispatch("input");
  assert.equal(el("preview-title").textContent, "Amazon priorities");
  assert.equal(el("preview-subtitle").textContent, "Explore <habitat>");
  const controls = el("visitor-controls");
  const runModels = controls.querySelector('[data-visitor-control="runModels"]');
  assert.equal(controls.querySelector('[data-visitor-control="polygonUploads"]').checked, true);
  const rasterUploads = controls.querySelector('[data-visitor-control="rasterUploads"]');
  assert.equal(rasterUploads.checked, true);
  controls.toggle(rasterUploads);
  assert.match(runModels.validationMessage, /Loading/);
  controls.toggle(runModels);
  assert.equal(runModels.validationMessage, "");
  controls.toggle(runModels);
  const parent = controls.querySelector('[data-visitor-control="inspectAndSelect"]');
  const children = [...controls.querySelectorAll("input[data-visitor-control]")]
    .filter(input => VISITOR_CONTROL_PARENTS[input.dataset.visitorControl] === "inspectAndSelect");
  assert.ok(children.every(input => input.checked));
  controls.toggle(parent);
  assert.ok(children.every(input => !input.checked && !input.disabled));
  el("title").value = "Peru & Brazil";
  el("title").dispatch("input");
  assert.equal(el("slug").value, "peru-brazil");
  el("slug").value = "my-map";
  el("slug").dispatch("input");
  el("title").value = "New title";
  el("title").dispatch("input");
  assert.equal(el("slug").value, "my-map");
  assert.equal(el("preview-title").textContent, "New title");
  assert.equal(el("preview").textContent, "https://viewer.example/maps/my-map");
  finishDiscovery([{id: "raster-clip", title: "Clip a raster"}]);
  await opening;
  finishPrevious([{id: "stale", title: "Previous model"}]);
  await previous;
  assert.equal(runModels.validationMessage, "");
  el("form").dispatch("submit", { preventDefault() {} });
  assert.equal(submitted.title, el("preview-title").textContent);
  assert.equal(submitted.subtitle.trim(), el("preview-subtitle").textContent);
  el("subtitle").value = "";
  el("subtitle").dispatch("input");
  assert.equal(el("preview-subtitle").textContent, "");
  el("form").dispatch("submit", { preventDefault() {} });
  assert.deepEqual(submitted, { title: "New title", subtitle: "", slug: "my-map", visitorControls: { version: 1,
    choices: { inspectAndSelect: false, rasterValues: false, featurePicking: false, histogramBox: false, lasso: false,
      workspacePanels: true, catalog: true, mapContents: true, polygonUploads: true, rasterUploads: false,
      styleEditing: true, heatMap: true, runModels: true }, modelIds: ["raster-clip"],
      initialPanels: { catalog: true, mapContents: true } } });
  view.setPublicationBusy(true);
  assert.equal(el("fields").disabled, true);
  view.showPublicationError("Name already taken");
  view.setPublicationBusy(false);
  assert.equal(el("status").textContent, "Name already taken");
  assert.equal(el("slug").value, "my-map");
  assert.equal(parent.checked, false);
  assert.ok(children.every(input => !input.checked));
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

test("opening a panel enables just that panel, clearing it also clears opening, and new publications reset", async () => {
  const { view, elements } = viewFixture();
  let submitted;
  view.bind({ onSavePublishedMap: fields => { submitted = fields; } });
  const controls = elements.get("#published-map-visitor-controls");
  const choice = id => controls.querySelector(`[data-visitor-control="${id}"]`);
  const [catalogOpen, contentsOpen] = [...controls.querySelectorAll("input[data-visitor-panel-open]")];
  const visitorControls = { version: 1, choices: { workspacePanels: false, catalog: true, mapContents: false },
    initialPanels: { catalog: true, mapContents: true } };
  view.showPublishedMapEditor({ title: "First", subtitle: "", slug: "first", view: { visitorControls } }, true, []);
  assert.equal(choice("catalog").checked, false);
  assert.equal(catalogOpen.checked, false);
  assert.equal(contentsOpen.checked, false);
  controls.toggle(contentsOpen);
  assert.equal(choice("mapContents").checked, true);
  controls.toggle(choice("mapContents"));
  assert.equal(contentsOpen.checked, false);
  controls.toggle(choice("catalog"));
  assert.equal(catalogOpen.checked, false);
  controls.toggle(catalogOpen);
  assert.equal(choice("workspacePanels").nextElementSibling.textContent, "2 of 6 on");
  elements.get("#published-map-editor").dispatch("submit", { preventDefault() {} });
  assert.deepEqual(submitted.visitorControls.initialPanels, {catalog: true, mapContents: false});
  assert.equal(submitted.visitorControls.choices.workspacePanels, true);
  assert.equal(submitted.visitorControls.choices.mapContents, false);
  view.showPublishedMapEditStatus("The map has changed since it was opened.");
  assert.equal(catalogOpen.checked, true);
  view.showPublishedMapEditor({ title: "Second", subtitle: "", slug: "second", view: {} }, true, []);
  assert.equal(choice("catalog").checked, false);
  assert.equal(choice("mapContents").checked, true);
  assert.equal(catalogOpen.checked, false);
  assert.equal(contentsOpen.checked, true);
  view.showPublicationForm(Promise.resolve([]));
  const publish = elements.get("#publish-map-visitor-controls");
  publish.toggle(publish.querySelector('[data-visitor-control="catalog"]'));
  elements.get("#publish-map-close").click();
  assert.equal(elements.get("#publish-map-dialog").open, false);
  await view.showPublicationForm(Promise.resolve([]));
  assert.equal(publish.querySelector('[data-visitor-control="catalog"]').checked, true);
  assert.equal(publish.querySelector('[data-visitor-control="runModels"]').disabled, true);
  assert.equal(publish.querySelector('[data-visitor-group="all"]').checked, true);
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
  const details = elements.get("#saved-map-view-dialog-details");
  view.showLayerProgress(0, 2, ["<March>", "Annual flood risk"]);
  assert.equal(summary.textContent, "Preparing layers… 0 of 2 complete.");
  assert.equal(details.hidden, false);
  assert.deepEqual(details.children.map(item => item.textContent), ["<March>", "Annual flood risk"]);
  view.showLayerProgress(1, 2, ["<March>"]);
  assert.equal(summary.textContent, "Preparing layers… 1 of 2 complete.");
  assert.deepEqual(details.children.map(item => item.textContent), ["<March>"]);
  view.showLayerProgress(2, 2, []);
  assert.deepEqual(details.children, []);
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

test("the visitor reviews current removals separately from style changes before resetting", () => {
  const {view, elements} = viewFixture();
  let resets = 0;
  view.bind({onResetOrUndo: () => resets++});
  const dialog = elements.get("#visitor-reset-dialog");
  const review = elements.get("#review-visitor-reset");
  const notice = elements.get("#visitor-map-changes");
  elements.get("#app-title").textContent = "Fire in Africa";
  const restyled = [{key:"borders", label:"Country borders"}];
  view.showVisitorChanges({added:[{key:"grid", label:"Tanzania survey grid"},
    {key:"area", label:"Zambia study area"}], restyled}, false);
  assert.equal(elements.get("#reset-map-view").hidden, true);
  assert.equal(elements.get("#visitor-added-count").textContent, "2 layers added");
  assert.equal(elements.get("#visitor-restyled-count").textContent, "1 style changed");
  review.click();
  assert.equal(dialog.open, true);
  assert.equal(dialog.returnValue, "cancel");
  assert.equal(elements.get("#visitor-reset-title").textContent, "Fire in Africa");
  assert.deepEqual(elements.get("#visitor-removal-list").children.map(row => row.children.at(-1).textContent),
    ["Tanzania survey grid", "Zambia study area"]);
  assert.equal(elements.get("#visitor-restyle-list").children[0].children.at(-1).textContent, "Country borders");
  assert.match(elements.get("#visitor-reset-consequence").textContent, /uploaded files won’t be deleted/);
  dialog.close("cancel");
  assert.equal(resets, 0);
  assert.equal(notice.hidden, false);
  view.showVisitorChanges({added:[], restyled}, false);
  assert.equal(elements.get("#visitor-added-count").textContent, "");
  review.click();
  assert.equal(elements.get("#visitor-removals").hidden, true);
  assert.match(elements.get("#visitor-reset-consequence").textContent, /No layers will be removed/);
  dialog.close("reset");
  assert.equal(resets, 1);
  view.showVisitorChanges({added:[], restyled:[]}, true);
  assert.equal(notice.hidden, true);
  assert.equal(elements.get("#published-view-restored").open, true);
  view.unbind();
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
  view.setResetUndoAvailable(true, true);
  assert.equal(elements.get("#reset-drawing-notice").hidden, false);
  assert.equal(elements.get("#reset-map-label").getAttribute("aria-hidden"), "true");
  assert.equal(elements.get("#undo-reset-label").getAttribute("aria-hidden"), "false");
  assert.match(reset.title, /before adding a layer/);
  reset.click();
  view.setResetUndoAvailable(false);
  assert.equal(elements.get("#reset-drawing-notice").hidden, true);
  assert.equal(elements.get("#reset-map-label").getAttribute("aria-hidden"), "false");
  assert.equal(elements.get("#undo-reset-label").getAttribute("aria-hidden"), "true");
  assert.deepEqual(actions, ["publish", "map action", "map action"]);

  reset.hidden = true;
  view.setVisitorActionLocation(false);
  assert.equal(elements.get("#workspace-choice").children.at(-2), publish);
  assert.equal(elements.get("#workspace-choice").children.at(-1), reset);
  assert.equal(reset.hidden, false);
  assert.match(reset.title, /your added layers/);
  reset.click();
  assert.equal(actions.at(-1), "map action");

  view.setBusy(true);
  for (const button of [publish, reset]) {
    assert.equal(button.disabled, true);
    assert.equal(button.getAttribute("aria-busy"), "true");
  }
  view.setBusy(false);
  view.unbind();
  reset.click();
  publish.click();
  assert.equal(actions.length, 4);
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

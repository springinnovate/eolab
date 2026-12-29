import assert from "node:assert/strict";
import test from "node:test";

import { MapLayerController } from "../../src/map-layers/controller.js";
import { addBasemapControl } from "../../src/basemap-control.js";
import { createLeafletDouble } from "../../test-support/fake-basemap-leaflet.js";
import { SavedMapViewController } from "../../src/saved-map-view/controller.js";
import { SavedMapApiClient } from "../../src/saved-map-view/api-client.js";
import { createNamedMapFixture } from "../../test-support/named-map.js";
import { createSavedMapView, serializeSavedMapView } from "../../src/saved-map-view/model.js";
import { DEFAULT_RASTER_STYLE } from "../../src/raster/style.js";

/**
 * Create a test controller without uploaded or temporal layers unless supplied.
 * @param {Object} configuration Test-owned view, layer and persistence adapters.
 * @return {SavedMapViewController} Controller connected to those test adapters.
 */
function createController(configuration) {
  return new SavedMapViewController({
    exportTemporal: () => null,
    restoreTemporal: async () => { throw new Error("This test did not provide a temporal layer to restore."); },
    exportUpload: () => null,
    restoreUpload: async () => { throw new Error("This test did not provide an upload to restore."); },
    ...configuration,
  });
}

/** Build an additive Catalog restore fixture with observable staging and cleanup.
 * @param {Object} [options={}] Failure and delay controls.
 * @return {Object} Controller, retained records and source-owner observations.
 */
function additiveCatalogFixture(options = {}) {
  const definition = {catalogItem: {collection: "local", id: "parcels"}, isCustom: true, visible: false, opacity: 0.6,
    customName: "Restoration parcels", legendIncluded: false, style: {kind: "vector", definition: {}},
    filter: {enabled: true, match: "all", rules: [{field: "region", operator: "eq", value: "north"}]},
    calculatedFields: [{version: 1, name: "Scaled", expression: "'score' * 2", numericText: false}]};
  const existing = {entry: {key: "existing", item: {collection: "local", id: "existing"}, visible: true, opacity: 1, isCustom: false},
    adapter: {exportSavedState: () => ({kind: "vector", definition: {color: "#224477"}})}};
  const records = [existing], staged = [], discarded = [], removed = [], order = [];
  const mapLayers = {retainedRecords: records,
    restoreStagedLayer(value, index) {
      if (value.record.entry.item?.id === options.failAttach && options.failAttach !== undefined) throw new Error("Attach failed");
      records.splice(index, 0, value.record);
    },
    setLegendIncluded(key, included) { records.find(record => record.entry.key === key).entry.legendIncluded = included; },
    removeKey(key) { removed.push(key); const index = records.findIndex(record => record.entry.key === key); if (index >= 0) records.splice(index, 1); },
    restoreOrder(keys) { records.splice(0, records.length, ...keys.map(key => records.find(record => record.entry.key === key))); },
  };
  const controller = createController({view: createView(), viewerVersion: "1", viewerOrigin: "https://viewer.example",
    viewport: {snapshot: () => ({center: {latitude: 44, longitude: -120}, zoom: 7}),
      restore() { assert.fail("Additive layer restore must not move the map"); }}, mapLayers,
    catalogItems: {get: async identity => { await options.beforeRead?.(identity); return identity; }},
    catalogVisualization: {clear() { assert.fail("Additive layer restore must retain existing layers"); }, prepare: async item => item,
      stage: async (item, presentation) => {
        const record = {entry: {...presentation, item, label: item.id}, definitions: [], adapter: {
          restoreCalculatedFields(_record, fields) { order.push("fields"); record.definitions = fields; },
          applySavedState(_record, style) { order.push("style"); if (item.id === options.failStyle) throw new Error("Invalid saved style"); record.style = style; },
          applyFilterState(_record, filter) { order.push("filter"); record.filter = filter; },
          exportSavedState: () => record.style, exportFilterState: () => record.filter,
          exportCalculatedFields: () => record.definitions,
          discardStaged() { discarded.push(item.id); },
        }};
        const value = {key: presentation.key, record, layer: {remove() {}}}; staged.push(value); return value;
      }},
    ...options.configuration,
  });
  return {controller, definition, records, existing, staged, discarded, removed, order};
}

test("additive Catalog restore preserves existing map, strict settings and detached export values", async () => {
  const f = additiveCatalogFixture();
  const results = await f.controller.restoreLayers([f.definition], () => true);
  assert.equal(results.length, 1); assert.equal(results[0].error, null); assert.match(results[0].key, /^local:view:/);
  assert.deepEqual(f.order, ["fields", "style", "filter"]); assert.equal(f.records[1], f.existing);
  assert.deepEqual(f.controller.exportLayer(results[0].key), f.definition);
  const exported = f.controller.exportLayer(results[0].key); exported.filter.rules[0].value = "south";
  assert.equal(f.controller.exportLayer(results[0].key).filter.rules[0].value, "north");
  assert.throws(() => f.controller.exportLayer("removed"), /available layer/);
});

test("saved vector views of one source restore and export independent inspector formats", async () => {
  const f = additiveCatalogFixture();
  const primary = {...f.definition, fieldFormats: {Scaled: {displayName: "Habitat area", format: "number", decimals: 1, unit: "ha"},
    name: {displayName: "Site name"}}};
  const comparison = {...f.definition, fieldFormats: {Scaled: {displayName: "Annual cost", format: "currency", currency: "USD"}}};
  const results = await f.controller.restoreLayers([primary, comparison], () => true);
  assert.ok(results.every(({error}) => error === null));
  assert.notEqual(results[0].key, results[1].key);
  assert.deepEqual(f.controller.exportLayer(results[0].key).fieldFormats, primary.fieldFormats);
  assert.deepEqual(f.controller.exportLayer(results[1].key).fieldFormats, comparison.fieldFormats);
});

/** Build an ordinary linked drawing view with distinct local display settings.
 * @param {string} [customName] Local view name.
 * @return {Object} Portable source reference and appearance.
 */
function drawingDefinition(customName = "Priority parcels") {
  return {drawingLayerId: "11111111-1111-4111-8111-111111111111", isCustom: true, customName,
    visible: false, opacity: 0.6, legendIncluded: false,
    appearance: {color: "#1686b0", outline: "#202020", weight: 2, fillOpacity: 0.4, labels: true},
    filter: {enabled: true, match: "all", rules: [{field: "name", operator: "eq", value: "Priority"}]}};
}

test("a layer link carries one configured view, opens above existing layers and survives an immediate reload", async () => {
  const id = "c3cc0729-bf7c-4230-9b2f-af598f80c816";
  let shared;
  const source = additiveCatalogFixture({configuration: {publicationApi: {
    async createLayerLink(layer) { shared = structuredClone(layer); return id; },
  }}});
  const [added] = await source.controller.restoreLayers([source.definition], () => true, ["survey:area"]);
  source.records[0].filterViewId = "7d4702f9-111f-4378-aa09-0080513e03f8";
  let copied;
  source.controller.view.showLayerLink = async value => { copied = value; };
  await source.controller.shareLayerLink(added.key, async () => {});
  assert.equal(copied, id);
  assert.deepEqual(shared, source.definition);

  const storage = createStorage();
  const recipient = additiveCatalogFixture({configuration: {
    storage, publicationApi: {getLinkedLayer: async link => { assert.equal(link, id); return shared; }},
  }});
  const opened = await recipient.controller.openLayerLink(id);
  assert.ok(opened?.remembered, recipient.controller.view.error?.message);
  assert.deepEqual(recipient.records.map(record => record.entry.key), [opened.key, "existing"]);
  assert.deepEqual(recipient.controller.exportLayer(opened.key), shared);
  const remembered = JSON.parse(storage.read());
  assert.deepEqual(remembered.layers.map(layer => layer.catalogItem.id), ["parcels", "existing"]);
  assert.deepEqual(remembered.viewport, {center: {latitude: 44, longitude: -120}, zoom: 7});
  assert.deepEqual(await recipient.controller.openLayerLink(id), opened);
  assert.equal(recipient.records.length, 2);
});

test("a missing shared layer leaves the recipient's map available for a retry", async () => {
  const storage = createStorage();
  const recipient = additiveCatalogFixture({configuration: {
    storage, publicationApi: {getLinkedLayer: async () => { throw new Error("Check your catalog key"); }},
  }});
  assert.equal(await recipient.controller.openLayerLink("unavailable"), null);
  assert.match(recipient.controller.view.error.message, /catalog key/);
  assert.deepEqual(recipient.records, [recipient.existing]);
  assert.deepEqual(storage.writes, []);
});

test("a shared temporal layer opens the recorded variable and instant using its own appearance", async () => {
  const layer = {temporalSource: {collectionId: "weather", itemId: "rain", variable: "precip",
    time: "2026-08-17T10:00:00.000Z"}, customName: "Morning rain", visible: true, isCustom: false,
    opacity: 0.45, legendIncluded: false, style: {kind: "raster", appearanceVersion: 1, mode: "continuous",
      continuous: {definition: {...DEFAULT_RASTER_STYLE}, paletteName: "custom", styleWasEdited: true}, categorical: null}};
  const recipient = additiveCatalogFixture({configuration: {
    storage: createStorage(), publicationApi: {getLinkedLayer: async () => layer},
    exportTemporal: record => record.observation ?? null,
    restoreTemporal: async (definition, isCurrent) => {
      assert.deepEqual(definition, layer);
      assert.ok(isCurrent());
      recipient.records.unshift({entry: {key: "morning", isCustom: false, item: null}, observation: definition});
      return "morning";
    },
  }});
  assert.deepEqual(await recipient.controller.openLayerLink("observation"), {key: "morning", remembered: true});
  assert.deepEqual(recipient.controller.exportLayer("morning"), layer);
  assert.deepEqual(recipient.records.map(record => record.entry.key), ["morning", "existing"]);
});

test("a link applies the shared view to an existing collaborative drawing once", async () => {
  const layer = {sharedAnnotation: {id: "11111111-1111-4111-8111-111111111111", joinCode: "ABCDEFGH"},
    visible: true, isCustom: true, opacity: 0.4, legendIncluded: false,
    appearance: {outline: "#202020", weight: 1, fillOpacity: 0.25, labels: false},
    filter: {enabled: true, match: "all", rules: [{field: "note", operator: "contains", value: "survey"}]}};
  const drawing = {entry: {key: "survey", item: null, isCustom: true}, saved: {...layer, opacity: 1}};
  let restores = 0;
  const recipient = additiveCatalogFixture({configuration: {
    storage: createStorage(), publicationApi: {getLinkedLayer: async () => layer},
    exportAnnotation: record => record.saved,
    restoreAnnotation: async definition => { restores++; drawing.saved = definition; return drawing.entry.key; },
  }});
  recipient.records.push(drawing);
  const expected = {key: "survey", remembered: true};
  assert.deepEqual(await recipient.controller.openLayerLink("survey-link"), expected);
  assert.deepEqual(await recipient.controller.openLayerLink("survey-link"), expected);
  assert.deepEqual(recipient.records, [recipient.existing, drawing]);
  assert.deepEqual(recipient.controller.exportLayer("survey"), layer);
  assert.equal(restores, 1);
});

/** Connect drawing callbacks to the same retained map used by additive Catalog restoration.
 * @param {Object} [options] Catalog failures and a drawing source read callback.
 * @return {Object} Fixture with drawing restoration observations.
 */
function additiveDrawingFixture(options = {}) {
  const restored = [], discardedDrawings = [];
  const f = additiveCatalogFixture({...options, configuration: {
    exportDrawing: record => record.definition ?? null,
    stageDrawing: async (definition, isCurrent, existingKey) => {
      if (options.catalogExpected !== false) assert.equal(f.order.includes("filter"), true, "Catalog style and filter stage before attaching drawings");
      await options.readDrawing?.(definition);
      if (!isCurrent()) return null;
      if (existingKey) return {key: existingKey, refresh() { options.refreshDrawing?.(existingKey); }};
      const key = `local:annotation:${restored.length}`;
      const {workspaceBinding, filterViewId, ...settings} = definition;
      const record = {entry: {key, item: null, isCustom: true}, definition: structuredClone(settings),
        adapter: {discardStaged() { discardedDrawings.push(key); }}};
      restored.push(record);
      return {key, record, layer: {remove() {}}};
    },
  }});
  return {...f, restored, discardedDrawings};
}

test("additive mixed views preserve original order and export drawings through the common layer path", async () => {
  const f = additiveDrawingFixture();
  const drawing = drawingDefinition(), second = {...drawingDefinition("Another view"), visible: true, legendIncluded: true};
  const definitions = [drawing, f.definition, second];
  const results = await f.controller.restoreLayers(definitions, () => true);
  assert.ok(results.every(result => result.key && result.error === null));
  assert.deepEqual(f.records.map(record => record.entry.key), [...results.map(result => result.key), "existing"]);
  assert.deepEqual(results.map(result => f.controller.exportLayer(result.key)), definitions);
  const exported = f.controller.exportLayer(results[0].key);
  exported.appearance.color = "#ffffff"; exported.filter.rules[0].value = "Changed";
  assert.deepEqual(f.controller.exportLayer(results[0].key), drawing);
  assert.equal(f.restored.length, 2, "Repeated source references receive independent views");
});

test("a drawing-only addition uses the shared restore path without needing Catalog preparation", async () => {
  const f = additiveDrawingFixture({catalogExpected: false});
  const definition = drawingDefinition();
  const [result] = await f.controller.restoreLayers([definition], () => true);
  assert.equal(result.error, null);
  assert.deepEqual(f.records.map(record => record.entry.key), [result.key, "existing"]);
  assert.deepEqual(f.controller.exportLayer(result.key), definition);
  assert.equal(f.staged.length, 0);
});

test("reopening the same stored views leaves independent copies, changed filters and layer order intact", async () => {
  const f = additiveDrawingFixture({catalogExpected: false});
  const drawing = drawingDefinition();
  const [independent] = await f.controller.restoreLayers([drawing], () => true);
  const refs = ["area", "parcels"].map(role => "survey:" + role);
  /** Reopen two identical definitions from one tool. @return {Promise<Object[]>} Bound map keys. */
  const reopen = () => f.controller.restoreLayers([drawing, drawing], () => true, refs);
  const [area, parcels] = await reopen();
  assert.equal(new Set([area.key, parcels.key, independent.key]).size, 3);
  await assert.rejects(f.controller.restoreLayers([{...drawing, workspaceBinding: refs[1]}], () => true));
  const order = [independent.key, parcels.key, "existing", area.key];
  f.controller.mapLayers.restoreOrder(order);
  assert.deepEqual(await reopen(), [area, parcels]);
  assert.deepEqual(f.records.map(r => r.entry.key), order);
  const edited = f.records[1].definition;
  edited.filter.rules[0].value = "South";
  const [first, next] = await reopen();
  assert.deepEqual(first, area);
  assert.ok(next.key && !order.includes(next.key));
  assert.deepEqual(await reopen(), [area, next]);
  assert.deepEqual(f.records.filter(r => r.entry.key !== next.key).map(r => r.entry.key), order);
  assert.equal(f.controller.exportLayer(parcels.key).filter.rules[0].value, "South");
  assert.deepEqual(f.controller.exportLayer(next.key), drawing);
  assert.deepEqual(f.controller.exportLayer(independent.key), drawing);
});

test("a reopened Catalog view retains its key across repeated additions and rejects an unavailable source", async () => {
  let denied = false;
  const f = additiveCatalogFixture({beforeRead() { if (denied) throw new Error("Access denied"); }});
  /** Reopen one Catalog view. @return {Promise<Object[]>} Bound map key or failure. */
  const reopen = () => f.controller.restoreLayers([f.definition], () => true, ["survey:parcels"]);
  const [first] = await reopen();
  assert.deepEqual(await reopen(), [first]);
  denied = true;
  const [failed] = await reopen();
  assert.equal(failed.key, null);
  assert.match(failed.error, /Access denied/);
  assert.deepEqual(f.records.map(r => r.entry.key), [first.key, "existing"]);
});

test("a changed tool view leaves the old copy's spatial filter identity intact", async () => {
  const f = additiveDrawingFixture({catalogExpected: false});
  const drawing = {...drawingDefinition(), filterViewId: "7d4702f9-111f-4378-aa09-0080513e03f8"};
  const [old] = await f.controller.restoreLayers([drawing], () => true, ["survey:area"]);
  const changed = {...drawing, opacity: 0.41};
  const [added] = await f.controller.restoreLayers([changed], () => true, ["survey:area"]);
  assert.notEqual(added.key, old.key);
  assert.equal(f.controller.exportLayer(old.key).filterViewId, drawing.filterViewId);
  assert.notEqual(f.controller.exportLayer(added.key).filterViewId, drawing.filterViewId);
  assert.deepEqual(await f.controller.restoreLayers([changed], () => true, ["survey:area"]), [added]);
});

test("a drawing read failure discards detached drawings and Catalog views", async () => {
  const exposed = [];
  const f = additiveDrawingFixture({readDrawing: async layer => {
    if (layer.customName === "Missing") {
      exposed.push(...f.records);
      throw new Error("Drawing unavailable");
    }
  }});
  const results = await f.controller.restoreLayers([drawingDefinition(), f.definition, drawingDefinition("Missing")], () => true);
  assert.deepEqual(exposed, [f.existing], "an incomplete addition must not expose a drawing that rollback could delete after editing");
  assert.ok(results.every(result => result.key === null && /Drawing unavailable/.test(result.error)));
  assert.deepEqual(f.records, [f.existing]);
  assert.deepEqual(f.discarded, ["parcels"]);
  assert.deepEqual(f.removed, []);
  assert.deepEqual(f.discardedDrawings, [f.restored[0].entry.key]);
});

test("Catalog attachment failure rolls back drawing additions without touching preexisting views", async () => {
  const f = additiveDrawingFixture({failAttach: "parcels"});
  const results = await f.controller.restoreLayers([drawingDefinition(), f.definition], () => true);
  assert.ok(results.every(result => result.key === null && /Attach failed/.test(result.error)));
  assert.deepEqual(f.records, [f.existing]); assert.deepEqual(f.discarded, ["parcels"]);
  assert.deepEqual(f.removed, [f.restored[0].entry.key]);
});

test("superseded mixed additions discard detached drawings and Catalog views", async () => {
  let current = true;
  const f = additiveDrawingFixture({readDrawing: async layer => { if (layer.customName === "Slow") current = false; }});
  const results = await f.controller.restoreLayers([f.definition, drawingDefinition(), drawingDefinition("Slow")], () => current);
  assert.ok(results.every(result => result.key === null && /cancelled/.test(result.error)));
  assert.deepEqual(f.records, [f.existing]); assert.deepEqual(f.discarded, ["parcels"]);
  assert.deepEqual(f.removed, []);
  assert.deepEqual(f.discardedDrawings, [f.restored[0].entry.key]);
});

test("additive Catalog restore rejects failed style and discards all detached preparations", async () => {
  const f = additiveCatalogFixture({failStyle: "broken"});
  const broken = {...f.definition, catalogItem: {collection: "local", id: "broken"}, calculatedFields: []};
  const results = await f.controller.restoreLayers([f.definition, broken], () => true);
  assert.equal(results.every(result => result.key === null && /Invalid saved style/.test(result.error)), true);
  assert.deepEqual(f.records, [f.existing]); assert.deepEqual(f.discarded.sort(), ["broken", "parcels"]);
});

test("additive Catalog attachment failure rolls back only layers from that operation", async () => {
  const f = additiveCatalogFixture({failAttach: "broken"});
  const broken = {...f.definition, catalogItem: {collection: "local", id: "broken"}};
  const results = await f.controller.restoreLayers([f.definition, broken], () => true);
  assert.equal(results.every(result => result.key === null && /Attach failed/.test(result.error)), true);
  assert.deepEqual(f.records, [f.existing]); assert.deepEqual(f.removed, [f.staged[0].key]);
  assert.deepEqual(f.discarded, ["broken"]);
});

test("superseded additive Catalog restore discards prepared layers without attaching them", async () => {
  let current = true;
  const f = additiveCatalogFixture({beforeRead: async () => { current = false; }});
  const results = await f.controller.restoreLayers([f.definition], () => current);
  assert.deepEqual(f.records, [f.existing]); assert.deepEqual(f.discarded, ["parcels"]);
  assert.equal(results[0].key, null); assert.match(results[0].error, /cancelled/);
});

test("calculated fields restore before dependent styles and filters and unavailable definitions survive the next save", async () => {
  const fields = [{version: 1, name: "Density", expression: "'Population' / 10", numericText: false}];
  const layer = {catalogItem: {collection: "vectors", id: "available"}, isCustom: true, visible: true, opacity: 1,
    calculatedFields: fields, style: {kind: "vector", definition: {field: "Density"}},
    filter: {enabled: true, match: "all", rules: [{field: "Density", operator: "gt", value: 2}]}};
  const missing = {...structuredClone(layer), catalogItem: {collection: "vectors", id: "missing"}};
  const artifact = {...structuredClone(layer), runArtifact: {jobId: "a".repeat(32), artifactId: "b".repeat(32), layerName: "results"}};
  delete artifact.catalogItem;
  const saved = {...emptySavedMap(0, 0, 2), layers: [missing, layer, artifact]};
  const view = createView(), records = [], order = [];
  const publication = createNamedMapFixture(saved);
  const controller = createController({ ...publication.editor, view, viewerVersion: "1", viewerOrigin: saved.viewer.origin,
    viewport: {restore() {}, snapshot: () => saved.viewport},
    mapLayers: {retainedRecords: records, commitStaged(staged) {records.push(...staged.map(value => value.record));},
      setLegendIncluded() {}},
    catalogVisualization: {clear() {records.length = 0;}, prepare: async item => item,
      stage: async (item, presentation) => {
        const record = {entry: {item, ...presentation}, definitions: [], adapter: {
          restoreCalculatedFields: async (_record, definitions) => {order.push("fields"); record.definitions = definitions;},
          applySavedState: async () => {assert.deepEqual(record.definitions, fields); order.push("style");},
          applyFilterState: async () => {assert.deepEqual(record.definitions, fields); order.push("filter");},
          exportCalculatedFields: () => record.definitions,
          exportSavedState: () => layer.style, exportFilterState: () => layer.filter,
        }};
        return {record};
      }},
    catalogItems: {get: async identity => {if (identity.id === "missing" && !catalogRecovered) throw new Error("Source unavailable"); return identity;}},
    restoreArtifact: async () => {throw new Error("Result expired");},
  });
  await controller.restoreStartupView();
  assert.deepEqual(order, ["fields", "style", "filter"]);
  assert.equal(view.result.loaded, 1);
  assert.match(view.result.details.join(" "), /still saved/);
  const copied = await publication.saveEdits(controller);
  assert.deepEqual(copied.layers, saved.layers);
});

test("missing raster and GeoJSON results stay in the personal workspace and out of publication", async () => {
  const view = createView(), timers = createTimers(), publication = createNamedMapFixture();
  const saved = emptySavedMap(0, 0, 2);
  const layers = [{kind: "raster", appearanceVersion: 1, mode: "continuous",
    continuous: {definition: {...DEFAULT_RASTER_STYLE}, paletteName: "custom", styleWasEdited: true}, categorical: null},
    {kind: "vector", definition: {fillColor: "#123456"}}].map((style, index) => ({
      runArtifact: {jobId: "a".repeat(32), artifactId: String(index).repeat(32)}, visible: true, opacity: 1, style,
      resultName: index ? "Town boundaries" : "March rainfall",
      ...(index ? {customName: "My towns"} : {}),
    }));
  const storage = createStorage(JSON.stringify({...saved, layers}));
  const controller = createController({...publication.author, ...timers, view, storage,
    viewerVersion: "1", viewerOrigin: saved.viewer.origin, viewport: {snapshot: () => saved.viewport, restore() {}},
    mapLayers: {retainedRecords: [], commitStaged() {}}, catalogVisualization: {clear() {}},
    restoreArtifact: async () => { throw new Error("Result expired"); }});
  await controller.restoreStartupView();
  assert.equal(view.unavailableCount, 2);
  assert.match(view.result.details.join(" "), /March rainfall: Result expired/);
  assert.match(view.result.details.join(" "), /My towns: Result expired/);
  view.handlers.onShowUnavailableLayers();
  assert.deepEqual(view.unavailableLayers.map(layer => layer.label), ["March rainfall", "My towns"]);
  timers.runOnly();
  assert.deepEqual(JSON.parse(storage.read()).layers, layers);
  assert.deepEqual((await publication.publish(controller)).layers, []);
});

test("live unavailable results keep their definitions in the personal workspace only", async () => {
  const saved = emptySavedMap(0, 0, 2), view = createView();
  const fields = [{version: 1, name: "Scaled", expression: "'score' * 2", numericText: false}];
  const layers = ["a", "b"].map(id => ({runArtifact: {jobId: "c".repeat(32), artifactId: id.repeat(32), layerName: "results"},
    visible: true, opacity: 1, calculatedFields: fields, style: {kind: "vector", definition: {}}}));
  const records = layers.map((layer, index) => ({entry: {key: String(index), label: `Result ${index}`, item: null, isCustom: true}, layer}));
  const publication = createNamedMapFixture(), storage = createStorage();
  const controller = createController({ ...publication.author, view, storage, viewerVersion: "1", viewerOrigin: saved.viewer.origin,
    viewport: {snapshot: () => saved.viewport}, mapLayers: {retainedRecords: records}, exportArtifact: record => record.layer});
  for (const key of ["0", "1"]) {
    controller.retainUnavailableLayer(key);
    records.splice(records.findIndex(record => record.entry.key === key), 1);
  }
  assert.match(view.result.details[0], /Result 1.*remain saved/);
  controller.flushWorkspace();
  assert.deepEqual(JSON.parse(storage.read()).layers, layers.map(layer => ({...layer, isCustom: true})));
  assert.deepEqual((await publication.publish(controller)).layers, []);
  assert.equal(records.length, 0);
});

test("unavailable private references keep their origin and can be explicitly removed to save this site's private layers", async () => {
  const saved = {...emptySavedMap(0, 0, 2), layers: [{runArtifact: {jobId: "a".repeat(32), artifactId: "b".repeat(32), layerName: "results"},
    visible: true, opacity: 1, calculatedFields: [{version: 1, name: "Scaled", expression: "'score' * 2", numericText: false}],
    style: {kind: "vector", definition: {}}}]};
  const view = createView(), records = [];
  const publication = createNamedMapFixture(saved);
  const controller = createController({ ...publication.editor, view, viewerVersion: "1", viewerOrigin: "https://other.example",
    viewport: {snapshot: () => saved.viewport, restore() {}}, mapLayers: {retainedRecords: records, commitStaged() {}},
    catalogVisualization: {clear() {}}, restoreArtifact: async () => assert.fail("foreign private source was requested"),
    exportArtifact: record => record.layer});
  await controller.restoreStartupView();
  assert.match(view.result.details.join(" "), /original EOLab site/);
  const copied = await publication.saveEdits(controller);
  assert.equal(copied.viewer.origin, saved.viewer.origin);
  assert.deepEqual(copied.layers, saved.layers);
  records.push({entry: {key: "local-result", item: null, isCustom: true}, layer: saved.layers[0]});
  await controller.savePublishedMapChanges({ title: "Survey", subtitle: "" });
  assert.match(view.editStatus, /layers linked to different EOLab sites/);
  assert.equal(view.unavailableCount, 1);
  view.handlers.onShowUnavailableLayers();
  assert.deepEqual(view.unavailableLayers, [{index: 0, label: "Private run result", sourceSite: saved.viewer.origin, fields: ["Scaled"]}]);
  view.handlers.onRemoveUnavailableLayer(view.unavailableLayers[0].index);
  assert.equal(view.unavailableCount, 0);
  assert.deepEqual(view.unavailableLayers, []);
  const afterRemoval = await publication.saveEdits(controller);
  assert.equal(afterRemoval.viewer.origin, "https://other.example");
  assert.deepEqual(afterRemoval.layers, [{...saved.layers[0], isCustom: true}]);
  assert.equal(records.length, 1);
});

test("removing an unavailable saved layer preserves the order of remaining live and unavailable layers", async () => {
  const fields = [{version: 1, name: "Scaled", expression: "'score' * 2", numericText: false}];
  const layers = ["A", "B", "C", "D"].map(name => ({catalogItem: {collection: "vectors", id: name},
    visible: true, opacity: 1, isCustom: true, calculatedFields: fields, style: {kind: "vector", definition: {}}}));
  layers[2].customName = "Population 2020";
  const saved = {...emptySavedMap(0, 0, 2), layers}, view = createView(), records = [];
  const publication = createNamedMapFixture(saved);
  const controller = createController({ ...publication.editor, view, viewerVersion: "1", viewerOrigin: saved.viewer.origin,
    viewport: {restore() {}, snapshot: () => saved.viewport},
    mapLayers: {retainedRecords: records, commitStaged(staged) {records.push(...staged.map(value => value.record));}, setLegendIncluded() {}},
    catalogVisualization: {clear() {}, prepare: async item => item,
      stage: async (item, presentation) => ({record: {entry: {...presentation, item}, adapter: {
        restoreCalculatedFields() {}, applySavedState() {}, exportSavedState: () => layers[0].style, exportCalculatedFields: () => fields,
      }}})},
    catalogItems: {get: async identity => {
      if (["A", "C"].includes(identity.id)) throw new Error("Source unavailable");
      return identity;
    }},
  });
  await controller.restoreStartupView();
  view.handlers.onShowUnavailableLayers();
  assert.match(view.result.details.join(" "), /Population 2020: Source unavailable/);
  assert.deepEqual(view.unavailableLayers.map(layer => layer.label), ["A", "Population 2020"]);
  view.handlers.onRemoveUnavailableLayer(view.unavailableLayers[0].index);
  const copied = await publication.saveEdits(controller);
  assert.deepEqual(copied.layers.map(layer => layer.catalogItem.id), ["B", "C", "D"]);
  view.handlers.onRemoveUnavailableLayer(view.unavailableLayers[0].index);
  const afterBothRemoved = await publication.saveEdits(controller);
  assert.deepEqual(afterBothRemoved.layers.map(layer => layer.catalogItem.id), ["B", "D"]);
});

test("published drafts ignore personal autosave and write only on explicit save or deletion", async () => {
  const view = createView(), storage = createStorage("private"), submissions = [], headings = [];
  view.showPublishedMapEditor = (saved, complete) => { view.editor = { saved, complete }; };
  view.showPublishedMapEditStatus = (message, { focus = false } = {}) => {
    view.editStatus = message;
    view.statusFocused = focus;
  };
  view.setPublishedMapBusy = busy => { view.editorBusy = busy; };
  let position = emptySavedMap(10, 20, 6).viewport;
  const loaded = { slug: "amazon", title: "Original", subtitle: "", revision: 1, view: emptySavedMap(10, 20, 6) };
  const visitorControls = { version: 1, choices: { inspectAndSelect: false, lasso: true,
    workspacePanels: false, catalog: true, mapContents: true }, initialPanels: { catalog: true, mapContents: false } };
  let finishDiscovery;
  const deletions = [];
  let finishDeletion;
  const controller = createController({ view, storage, editPublishedMap: true, namedMapSlug: "amazon",
    listPublisherModels: () => new Promise(resolve => { finishDiscovery = resolve; }),
    viewerVersion: "0.6.0", viewerOrigin: loaded.view.viewer.origin,
    publicationApi: {
      async review() { return { datasets: [] }; },
      async getForEditing(slug) { assert.equal(slug, "amazon"); return loaded; },
      async deletePublishedMap(slug, revision) {
        deletions.push({slug, revision});
        if (deletions.length === 1) throw new Error("Deletion failed");
        await new Promise(resolve => { finishDeletion = resolve; });
      },
      async update(slug, request) {
        submissions.push({ slug, request });
        if (submissions.length === 1) throw new Error("Storage unavailable");
        if (submissions.length === 2) throw new Error("The map has changed since it was opened.");
        return { ...request, slug, revision: request.revision + 1 };
      },
    },
    applyMapHeading: (...values) => headings.push(values),
    applyVisitorControls: () => assert.fail("The authenticated editor must keep its author tools"),
    viewport: { snapshot: () => position, restore(value) { position = value; } },
    catalogVisualization: { clear() {} }, mapLayers: { retainedRecords: [], commitStaged() {} },
  });
  const opening = controller.restoreStartupView();
  await flushAsyncWork();
  assert.ok(view.editor, "a slow model list must not block editing the map");
  assert.equal(view.editor.complete, true);
  position = emptySavedMap(30, 40, 8).viewport;
  controller.scheduleRemember();
  assert.equal(storage.reads, 0);
  assert.deepEqual(storage.writes, []);
  assert.equal(submissions.length, 0);
  await controller.savePublishedMapChanges({ title: "Changed", subtitle: "Edited", visitorControls });
  assert.match(view.editStatus, /Storage unavailable/);
  assert.equal(view.editorBusy, false);
  await controller.savePublishedMapChanges({ title: "Changed", subtitle: "Edited", visitorControls });
  assert.match(view.editStatus, /since it was opened/);
  assert.equal(view.statusFocused, true, "bring the conflict into view after submitting from the title field");
  assert.equal(submissions[1].request.revision, 1);
  assert.deepEqual(submissions[1].request.view.viewport, position);
  await controller.savePublishedMapChanges({ title: "Changed", subtitle: "Edited", visitorControls });
  assert.equal(submissions[2].request.revision, 1);
  assert.deepEqual(headings.at(-1), ["Changed", "Edited"]);
  await controller.savePublishedMapChanges({ title: "Changed again", subtitle: "", visitorControls });
  assert.equal(submissions[3].request.revision, 2);
  assert.ok(submissions.every(({ request }) => request.view.visitorControls === visitorControls));
  assert.deepEqual(headings.at(-1), ["Changed again", ""]);
  assert.match(view.editStatus, /Saved/);
  assert.equal(view.statusFocused, true, "show the save result even when the editor is scrolled to the title");
  view.showPublishedMapDeleted = () => { view.deleted = true; };
  view.handlers.onDeletePublishedMap();
  await flushAsyncWork();
  assert.match(view.editStatus, /Deletion failed/);
  assert.equal(view.editorBusy, false);
  assert.equal(view.deleted, undefined);
  const deleting = controller.deletePublishedMap();
  assert.equal(view.editorBusy, true);
  assert.equal(view.busy.at(-1), true);
  await controller.savePublishedMapChanges({ title: "During deletion" });
  await controller.deletePublishedMap();
  finishDeletion();
  await deleting;
  assert.equal(view.deleted, true);
  view.handlers.onOpenPublication();
  assert.equal(view.choosingDestination, undefined, "a deleted map no longer offers publication");
  await controller.savePublishedMapChanges({ title: "After deletion" });
  await controller.deletePublishedMap();
  assert.deepEqual(deletions, [{slug: "amazon", revision: 3}, {slug: "amazon", revision: 3}]);
  assert.equal(submissions.length, 4);
  finishDiscovery([]);
  await opening;
  controller.destroy();
  assert.deepEqual(storage.writes, []);
});

for (const keepAvailableLayer of [true, false]) test(`published map saves current layers after restoration failures (available layer: ${keepAvailableLayer})`, async () => {
  const view = createView(), submissions = [], records = [];
  const omissions = [];
  view.reviewMapSharing = async (_review, _editing, _protected, _retry, omittedLayers) => {
    omissions.push(omittedLayers);
    return omissions.length === 1 ? null : undefined;
  };
  view.showPublishedMapEditor = (saved, complete) => { view.complete = complete; };
  view.showPublishedMapEditStatus = message => { view.editStatus = message; };
  view.setPublishedMapBusy = () => {};
  const available = { catalogItem: { collection: "c", id: "available" },
    visible: false, opacity: 0.5, style: { kind: "vector", definition: {} } };
  const saved = { ...emptySavedMap(10, 20, 6), layers: [
    ...(keepAvailableLayer ? [available] : []), { ...available, catalogItem: { collection: "c", id: "gone" } },
  ] };
  const controller = createController({ view, editPublishedMap: true, namedMapSlug: "amazon",
    viewerVersion: "0.6.0", viewerOrigin: saved.viewer.origin,
    publicationApi: { review: async () => ({ datasets: [] }),
      getForEditing: async () => ({ title: "Map", subtitle: "", revision: 1, view: saved }),
      async update(slug, request) { submissions.push({ slug, request }); return { ...request, slug, revision: 2 }; } },
    viewport: { restore() {}, snapshot: () => saved.viewport },
    mapLayers: { retainedRecords: records, commitStaged(staged) { records.push(...staged.map(layer => layer.record)); },
      setLegendIncluded(key, value) { records.find(record => record.entry.key === key).entry.legendIncluded = value; } },
    catalogVisualization: { clear() {}, prepare: async item => item,
      async stage(item, presentation) { return { record: { entry: { item, ...presentation },
        adapter: { applySavedState() {}, exportSavedState: () => available.style } } }; } },
    catalogItems: { async get(item) { if (item.id === "gone") throw new Error("unavailable"); return item; } },
  });
  await controller.openNamedMap();
  assert.equal(view.complete, false);
  assert.equal(submissions.length, 0, "partial restoration must not save automatically");
  await controller.savePublishedMapChanges({ title: "Map", subtitle: "" });
  assert.equal(submissions.length, 0, "Back must keep the published revision even when no datasets loaded");
  const missing = [`Layer ${saved.layers.length} · gone`];
  assert.deepEqual(omissions, [missing]);
  await controller.savePublishedMapChanges({ title: "Map", subtitle: "" });
  assert.deepEqual(omissions, [missing, missing], "review the same missing layer again after going back");
  assert.equal(submissions.length, 1);
  assert.equal(submissions[0].slug, "amazon");
  assert.equal(submissions[0].request.revision, 1);
  assert.deepEqual(submissions[0].request.view.layers, keepAvailableLayer ? [{ ...available, isCustom: false }] : []);
  assert.match(view.editStatus, /Saved/);
  await controller.savePublishedMapChanges({ title: "New heading", subtitle: "" });
  assert.equal(omissions.length, 2, "do not warn again after saving this revision");
  assert.equal(submissions[1].request.revision, 2);
});

test("a protected map retains a missing source until the editor deliberately removes it and confirms public access", async () => {
  const view = createView(), submissions = [], reviews = [];
  const original = emptySavedMap(10, 20, 6);
  const missing = { catalogItem: { collection: "c", id: "restricted" },
    visible: false, opacity: 0.5, style: { kind: "vector", definition: {} } };
  const protectedReview = { datasets: [{ title: "Boundaries" }], password_required: true, review_id: "restricted" };
  const publicReview = { datasets: [], password_required: false, review_id: "public" };
  let decision = { confirmed: true, review_id: protectedReview.review_id };
  view.reviewMapSharing = async (review, editing, passwordProtected) => {
    reviews.push({review, editing, passwordProtected});
    return decision;
  };
  const controller = createController({ view, editPublishedMap: true, namedMapSlug: "amazon",
    viewerVersion: "0.6.0", viewerOrigin: original.viewer.origin,
    publicationApi: {
      getForEditing: async () => ({title: "Map", subtitle: "", revision: 1, passwordProtected: true,
        view: {...original, layers: [missing]}}),
      review: async snapshot => snapshot.layers.length ? protectedReview : publicReview,
      async create(request) { view.copy = request.view; return request; },
      async update(slug, request) {
        submissions.push(request);
        return {...request, slug, revision: request.revision + 1, passwordProtected: request.view.layers.length > 0};
      },
    },
    viewport: {restore() {}, snapshot: () => original.viewport},
    mapLayers: {retainedRecords: [], commitStaged() {}},
    catalogVisualization: {clear() {}},
    catalogItems: {async get() { throw new Error("Catalog temporarily unavailable"); }},
  });
  await controller.openNamedMap();
  assert.equal(view.error, null);
  await controller.openPublicationDialog();
  await controller.publishMap({ title: "Copy", subtitle: "", slug: "amazon-copy" });
  assert.deepEqual(view.copy.layers, [], "Publish map must omit unavailable layers even from the editor");
  const edit = { title: "New title", subtitle: "" };
  await controller.savePublishedMapChanges(edit);
  assert.equal(submissions.length, 1, view.editStatus);
  assert.deepEqual(submissions[0].view.layers, [missing]);
  assert.deepEqual(reviews[0], {review: protectedReview, editing: true, passwordProtected: true});
  view.handlers.onShowUnavailableLayers();
  assert.equal(view.unavailableLayers[0].label, "restricted");
  view.handlers.onRemoveUnavailableLayer(view.unavailableLayers[0].index);
  decision = null;
  await controller.savePublishedMapChanges(edit);
  assert.deepEqual(reviews[1], {review: publicReview, editing: true, passwordProtected: true});
  assert.equal(submissions.length, 1, "Back must leave the published map unchanged");
  decision = { confirmed: true, review_id: publicReview.review_id, remove_password: true };
  await controller.savePublishedMapChanges(edit);
  assert.deepEqual(submissions[1].sharing, decision);
  assert.equal(submissions[1].revision, 2);
  assert.deepEqual(submissions[1].view.layers, []);
  await controller.savePublishedMapChanges(edit);
  assert.equal(reviews.length, 3, "the map no longer has a password to remove");
  assert.equal(submissions[2].sharing, undefined);
});

test("a title-only edit keeps a newly published pin visible until the editor hides it", async () => {
  const initial = emptySavedMap(0, 0, 2), view = createView(), records = [], writes = [];
  const sessionId = "a".repeat(32), sharedId = "b".repeat(32);
  const style = {kind: "raster", appearanceVersion: 1, mode: "continuous",
    continuous: {definition: {...DEFAULT_RASTER_STYLE}, paletteName: "custom", styleWasEdited: true}, categorical: null};
  const layers = {retainedRecords: records, commitStaged() {},
    setVisible(key, visible) { records.find(record => record.entry.key === key).entry.visible = visible; }};
  const controller = createController({view, editPublishedMap: true, namedMapSlug: "rain",
    viewerVersion: "1", viewerOrigin: initial.viewer.origin, pinForRecord: record => record.pin,
    viewport: {restore() {}, snapshot: () => initial.viewport}, mapLayers: layers, catalogVisualization: {clear() {}},
    publicationApi: {review: async () => ({datasets: []}),
      getForEditing: async () => ({title: "Rain", revision: 1, view: initial}),
      async update(slug, request) {
        writes.push(request.view.layers);
        const saved = structuredClone(request);
        saved.view.layers[0].pinId = sharedId;
        return {...saved, slug, revision: request.revision + 1};
      }}});
  await controller.openNamedMap();
  records.push({entry: {key: "rain", item: null, visible: false, opacity: 0.6, isCustom: false},
    adapter: {exportSavedState: () => style}, pin: {metadata: {name: "Rain", detail: "July"}, shared: false, pinId: sessionId}});
  await controller.savePublishedMapChanges({title: "Rain", selectedLayers: [sessionId]});
  await controller.savePublishedMapChanges({title: "July rainfall"});
  layers.setVisible("rain", false);
  await controller.savePublishedMapChanges({title: "July rainfall"});
  assert.deepEqual(writes.map(([layer]) => [layer.pinId, layer.visible]),
    [[sessionId, true], [sharedId, true], [sharedId, false]]);
});

test("only checked pins reach review and publication, independently of the map eyes", async () => {
  const author = createNamedMapFixture(), view = createView();
  const style = {kind: "raster", appearanceVersion: 1, mode: "continuous",
    continuous: {definition: {...DEFAULT_RASTER_STYLE}, paletteName: "custom", styleWasEdited: true}, categorical: null};
  const records = ["a", "b", "c"].map((id, index) => ({
    entry: {key: id, item: null, label: id, customName: "Rain " + id, visible: index === 1, opacity: 0.6, isCustom: true},
    adapter: {exportSavedState: () => style}, pin: {metadata: {name: "Rainfall", detail: "July"}, shared: false, pinId: id.repeat(32)},
  }));
  records[1].entry.customName = null;
  const original = emptySavedMap(0, 0, 2);
  const reviewed = [];
  const controller = createController({...author.author, view, viewerVersion: "1", viewerOrigin: original.viewer.origin,
    viewport: {snapshot: () => original.viewport}, mapLayers: {retainedRecords: records},
    pinForRecord: record => record.pin, thumbnail: record => "/preview/" + record.entry.key,
    exportUpload: record => record.upload ?? null,
    deviceDrawingNames: () => ["North", "Wetlands"],
    publicationApi: {review: async snapshot => { reviewed.push(snapshot); return {datasets: []}; },
      create: async candidate => { author.record.view = candidate.view; return candidate; }}});
  view.showPublicationForm = (models, choices, excluded) => { view.choices = choices; view.excluded = excluded; };
  await controller.openPublicationDialog();
  assert.deepEqual(view.excluded, ["North", "Wetlands"]);
  assert.deepEqual(view.choices.map(row => row.thumbnail), ["/preview/a", "/preview/b", "/preview/c"]);
  assert.deepEqual(view.choices.map(row => row.name), ["Rain a", "Rainfall", "Rain c"]);
  const fields = {title: "Rain", slug: "rain", subtitle: ""};
  await controller.publishMap(fields);
  assert.deepEqual(author.record.view.layers, []);
  await controller.openPublicationDialog();
  await controller.publishMap({...fields, selectedLayers: [records[2].pin.pinId, records[0].pin.pinId]});
  const published = author.record.view.layers;
  assert.deepEqual(published.map(layer => layer.pinId), ["a".repeat(32), "c".repeat(32)]);
  assert.deepEqual(reviewed.at(-1).layers, published);
  assert.ok(published.every(layer => layer.visible && layer.opacity === 0.6 && !layer.temporalSource));
  assert.equal(published[0].customName, "Rain a");
  assert.deepEqual(published[0].style, style);
  assert.equal(records[0].entry.visible, false);

  records.push({entry: {key: "private", item: null, label: "Mask", customName: "Basin mask", isCustom: true},
    upload: {uploadId: "11111111-1111-4111-8111-111111111111", visible: true, opacity: 1, customName: "Basin mask", style}});
  await controller.openPublicationDialog();
  const mask = view.choices.at(-1);
  assert.equal(mask.name, "Basin mask");
  assert.match(mask.detail, /private.*name and style.*(can’t|cannot) open/i);
});

test("publication captures once and preserves that view while correcting a duplicate name", async () => {
  const view = createView(), submissions = [];
  let finishDiscovery;
  let current = emptySavedMap(10, 20, 6).viewport;
  Object.assign(view, {
    showPublicationForm() { this.formOpened = true; },
    setPublicationBusy(value) { this.publishing = value; },
    showPublicationError(message) { this.publicationError = message; },
    showPublishedMap(slug) { this.published = slug; },
  });
  const controller = createController({ view, allowPublishing: true,
    listPublisherModels: () => new Promise(resolve => { finishDiscovery = resolve; }),
    viewport: { snapshot: () => current }, mapLayers: { retainedRecords: [] },
    viewerVersion: "0.6.0", viewerOrigin: "https://viewer.example",
    basemap: { snapshot: () => "none" },
    publicationApi: { async review() { return { datasets: [] }; }, async create(candidate) {
      submissions.push(candidate);
      if (submissions.length === 1) throw new Error("Name already in use");
      return candidate;
    } },
  });
  const opening = controller.openPublicationDialog();
  assert.equal(view.formOpened, true, "the author can edit while discovery is pending");
  current = emptySavedMap(0, 0, 2).viewport;
  const visitorControls = { version: 1, choices: { inspectAndSelect: false, rasterValues: true, featurePicking: true, runModels: false }, modelIds: [] };
  await controller.publishMap({ title: "New title", subtitle: "", slug: "taken", visitorControls });
  assert.match(view.publicationError, /already in use/);
  await controller.publishMap({ title: "New title", subtitle: "", slug: "new-name", visitorControls });
  assert.equal(view.published, "new-name");
  assert.equal(view.publishing, false);
  assert.deepEqual(submissions[0].view, submissions[1].view);
  assert.deepEqual(submissions[1].view.visitorControls, visitorControls);
  assert.deepEqual(submissions[1].view.viewport, emptySavedMap(10, 20, 6).viewport);
  assert.equal(submissions[1].view.basemap, "none");
  assert.equal(submissions[1].subtitle, "");
  finishDiscovery([]);
  await opening;
});

test("Publish map lists automatic inclusions and private previews alongside the exact raster choices", async () => {
  const source = emptySavedMap(0, 0, 2), view = createView(), reviewed = [], created = [];
  const vector = {kind: "vector", definition: {geometryKind: "point"}};
  const raster = {kind: "raster", appearanceVersion: 1, mode: "continuous",
    continuous: {definition: {...DEFAULT_RASTER_STYLE}, paletteName: "custom", styleWasEdited: true}, categorical: null};
  const appearance = {outline: "#000000", weight: 1, fillOpacity: 0.3, labels: false};
  const runArtifact = {jobId: "a".repeat(32), artifactId: "b".repeat(32)};
  const id = "11111111-1111-4111-8111-111111111111";
  const records = [
    {name: "Sites", style: vector, customName: "Study sites", item: {collection: "geo", id: "sites"}},
    {name: "July heat", style: raster, item: {collection: "geo", id: "heat"}},
    {name: "Private input", source: {uploadId: id, style: vector}},
    {name: "Saved sites", source: {runArtifact: {...runArtifact, layerName: "sites"}, style: vector}},
    {name: "Private raster", source: {runArtifact, style: raster}},
    {name: "Private GeoJSON", source: {runArtifact, style: vector}},
    {name: "Habitat", source: {drawingLayerId: id, appearance: {...appearance, color: "#ffccdd"}}},
    {name: "Team", source: {sharedAnnotation: {id, joinCode: "ABCDWXYZ"}, appearance}},
  ].map(({name, source, item, customName, style}) => ({
    entry: {key: name, label: name, customName, item: item ?? null, isCustom: true, visible: false, opacity: 1},
    adapter: {exportSavedState: () => style}, source: source && {...source, visible: false, opacity: 1},
  }));
  let rows;
  view.showPublicationForm = (_models, layers) => { rows = layers; };
  const controller = createController({view, viewerVersion: "1", viewerOrigin: source.viewer.origin,
    viewport: {snapshot: () => source.viewport}, mapLayers: {retainedRecords: records},
    exportUpload: record => record.source,
    publicationApi: {review: async candidate => { reviewed.push(candidate); return {datasets: []}; },
      create: async candidate => { created.push(candidate); return candidate; }}});
  await controller.openPublicationDialog();
  assert.deepEqual(rows.map(row => row.name), ["Study sites", "July heat", "Private input", "Saved sites",
    "Private raster", "Private GeoJSON", "Habitat", "Team"]);
  assert.deepEqual(rows.map(row => row.inclusion), ["automatic", "optional", "automatic", "automatic",
    "excluded", "excluded", "automatic", "automatic"]);
  assert.equal(rows[0].detail, "Points");
  assert.equal(rows[0].hidden, true);
  assert.equal(rows[2].privateFile, "upload");
  assert.equal(rows[3].privateFile, "result");
  assert.equal(rows[6].drawing, "personal");
  assert.equal(rows[7].drawing, "collaborative");
  records.length = 0;
  await controller.publishMap({title: "Map", slug: "new-map", subtitle: "", selectedLayers: []});
  assert.deepEqual(created[0].view, reviewed[0]);
  assert.deepEqual(reviewed[0].layers.map(layer => layer.customName ?? layer.uploadId ??
    layer.runArtifact?.layerName ?? layer.drawingLayerId ?? layer.sharedAnnotation.id), ["Study sites", id, "sites", id, id]);
  assert.ok(reviewed[0].layers.every(layer => !layer.visible));
});

test("a shared view can replace a different protected map or publish a new independent copy", async () => {
  const view = createView(), writes = [], reviews = [];
  const original = emptySavedMap(10, 20, 6), target = emptySavedMap(40, 50, 8);
  const token = "c".repeat(64), link = `${original.viewer.origin}/maps/park/edit#${token}`;
  const visitorControls = {version: 1, choices: {catalog: false, workspacePanels: false}};
  let position, decision = null, stale = true;
  const reviewedViews = [];
  view.reviewMapSharing = async (_review, editing, protectedMap, reviewAgain) => {
    reviews.push([editing, protectedMap]);
    if (reviews.length === 1) await reviewAgain();
    return decision;
  };
  const controller = createController({view, namedMapSlug: "source", restoreSharedMap: true,
    viewerVersion: "1", viewerOrigin: original.viewer.origin,
    viewport: {snapshot: () => position, restore(value) { position = value; }},
    catalogVisualization: {clear() {}}, mapLayers: {retainedRecords: [], commitStaged() {}},
    publicationApi: new SavedMapApiClient(async (url, options) => {
      if (url === "/api/saved-maps/source") return Response.json({slug: "source", title: "Source", view: original});
      if (url.endsWith("/review")) {
        assert.equal(options.headers.Authorization, undefined);
        reviewedViews.push(JSON.parse(options.body));
        return Response.json({datasets: [], password_required: false});
      }
      if (options.method === "GET") {
        assert.equal(url, "/api/saved-maps/park/edit");
        assert.equal(options.headers.Authorization, "Bearer " + token);
        return Response.json({slug: "park", title: "Park", subtitle: "Old", revision: 3,
          view: {...target, visitorControls}, passwordProtected: true});
      }
      const body = JSON.parse(options.body);
      writes.push({url, body, auth: options.headers.Authorization});
      if (stale) return Response.json({detail: "Map changed."}, {status: 409});
      return Response.json({...body, revision: 4, passwordProtected: false, editToken: "d".repeat(64)});
    }),
  });
  await controller.restoreStartupView();
  view.handlers.onOpenPublication();
  assert.equal(view.choosingDestination, true);
  await view.handlers.onChooseDestination(original.viewer.origin + "/maps/park");
  assert.match(view.destinationError, /private edit link/);
  await controller.publishMap({title: "Rejected", slug: "park"});
  assert.deepEqual(writes, [], "a public link cannot fall back to a new map");
  await view.handlers.onChooseDestination(link);
  assert.deepEqual(position, original.viewport, "checking a link never opens the target on the map");
  const fields = {title: "New park", subtitle: "", slug: "ignored", visitorControls};
  await controller.publishMap(fields);
  assert.deepEqual(reviews, [[true, true]]);
  assert.equal(reviewedViews.length, 2);
  assert.deepEqual(reviewedViews[1], reviewedViews[0]);
  assert.deepEqual(writes, [], "declining password removal must cancel the replacement");
  decision = {confirmed: true, remove_password: true, review_id: "review"};
  await controller.publishMap(fields);
  assert.match(view.publicationError, /changed.*check the private edit link/i);
  assert.equal(writes.length, 1);
  assert.equal(writes[0].url, "/api/saved-maps/park/edit");
  assert.equal(writes[0].auth, "Bearer " + token);
  assert.equal(writes[0].body.revision, 3);
  assert.equal(writes[0].body.slug, "park");
  assert.deepEqual(writes[0].body.view.viewport, original.viewport);
  assert.deepEqual(writes[0].body.sharing, decision);
  view.handlers.onClosePublication();
  await controller.publishMap(fields);
  assert.equal(writes.length, 1);
  stale = false;
  await view.handlers.onChooseDestination(link);
  await controller.publishMap(fields);
  assert.equal(view.published, "park");
  await view.handlers.onChooseDestination(null);
  await controller.publishMap({...fields, slug: "copy"});
  assert.equal(view.published, "copy");
  assert.equal(writes[2].url, "/api/saved-maps");
  assert.equal(writes[2].auth, undefined);
  assert.equal(writes[2].body.revision, undefined);
  assert.equal(writes[2].body.sharing, undefined);
  assert.deepEqual(writes[2].body.view.viewport, original.viewport);
  assert.equal(reviews.length, 3, "a new public map has no password to remove");
});

for (const mixed of [false, true]) test(`replacing the open editor's map reviews omissions and keeps them out of the next save (mixed: ${mixed})`, async () => {
  const original = emptySavedMap(10, 20, 6), view = createView();
  const layers = [drawingDefinition("Reserve survey")], reviews = [];
  if (mixed) layers.push({catalogItem: {collection: "c", id: "gone"}, customName: "Extra view",
    visible: false, opacity: 0.5, style: {kind: "vector", definition: {}}});
  const fixture = createNamedMapFixture({...original, layers});
  view.showPublicationForm = (_models, _choices, _drawings, _target, omitted) => { view.omitted = omitted; };
  view.reviewMapSharing = async (_review, _editing, _protected, _retry, omitted) => {
    reviews.push(omitted);
    return reviews.length === 1 ? null : undefined;
  };
  const controller = createController({...fixture.editor, view, viewerVersion: "1", viewerOrigin: original.viewer.origin,
    catalogItems: {async get() { throw new Error("Catalog temporarily unavailable"); }},
    stageDrawing: async () => { throw new Error("Drawing temporarily unavailable"); },
    viewport: {snapshot: () => original.viewport, restore() {}},
    catalogVisualization: {clear() {}}, mapLayers: {retainedRecords: [], commitStaged() {}}});
  await controller.restoreStartupView();
  assert.equal(view.unavailableCount, 1);
  view.handlers.onOpenPublication();
  assert.equal(view.choosingDestination, true);
  await view.handlers.onChooseDestination(`${original.viewer.origin}/maps/survey/edit#${"a".repeat(64)}`);
  await controller.publishMap({title: "New survey", subtitle: "", slug: "survey"});
  assert.equal(fixture.record.revision, 1, "Back must keep every original layer, even when none opened");
  assert.deepEqual(fixture.record.view.layers, layers);
  const names = layers.map(layer => layer.customName);
  assert.deepEqual(view.omitted, names);
  const missing = names.map((name, i) => `Layer ${i + 1} · ${name}`);
  assert.deepEqual(reviews, [missing]);
  await controller.publishMap({title: "New survey", subtitle: "", slug: "survey"});
  assert.equal(fixture.record.revision, 2);
  assert.equal(fixture.record.title, "New survey");
  assert.deepEqual(fixture.record.view.layers, []);
  await fixture.saveEdits(controller);
  assert.equal(fixture.record.revision, 3);
  assert.deepEqual(fixture.record.view.layers, []);
  assert.deepEqual(reviews, [missing, missing], "only the two attempts to replace the map need the warning");
  assert.equal(view.unavailableCount, 0);
});

for (const removal of ["none", "missing", "loaded", "only loaded"]) test(`mixed failures keep original positions for review and draft order for saving (remove ${removal})`, async () => {
  const original = emptySavedMap(10, 20, 6), view = createView(), records = [], reviews = [];
  const available = {catalogItem: {collection: "c", id: "available"}, visible: true, opacity: 1,
    style: {kind: "vector", definition: {}}};
  const gone = {...available, catalogItem: {collection: "c", id: "gone"}};
  const drawings = [drawingDefinition("North"), drawingDefinition("South")];
  const removeLoaded = removal.endsWith("loaded");
  const layers = [drawings[0], gone, drawings[1]];
  if (removeLoaded) layers.unshift({...available, catalogItem: {collection: "c", id: "first"}});
  if (removal !== "only loaded") layers.push(available);
  const fixture = createNamedMapFixture({...original, layers});
  view.reviewMapSharing = async (_review, _editing, _protected, _retry, omitted) => {
    reviews.push(omitted);
    return reviews.length === 2 ? undefined : null;
  };
  const controller = createController({...fixture.editor, view, viewerVersion: "1", viewerOrigin: original.viewer.origin,
    stageDrawing: async () => { throw new Error("Unavailable"); },
    viewport: {snapshot: () => original.viewport, restore() {}},
    mapLayers: {retainedRecords: records, commitStaged(staged) { records.push(...staged.map(layer => layer.record)); },
      setLegendIncluded() {}},
    catalogItems: {async get(item) { if (item.id === "gone") throw new Error("Unavailable"); return item; }},
    catalogVisualization: {clear() {}, prepare: async item => item,
      async stage(item, presentation) { return {record: {entry: {item, ...presentation},
        adapter: {applySavedState() {}, exportSavedState: () => available.style}}}; }},
  });
  await controller.restoreStartupView();
  if (removal === "missing") controller.removeUnavailableLayer(0);
  if (removeLoaded) records.shift();
  const link = `${original.viewer.origin}/maps/survey/edit#${"a".repeat(64)}`;
  await controller.openPublicationDialog(link);
  await controller.publishMap({title: "Survey", subtitle: "", slug: "survey"});
  const missing = removeLoaded ? "Layer 3 · gone" : "Layer 2 · gone";
  assert.deepEqual(reviews[0], removeLoaded ? ["Layer 2 · North", missing, "Layer 4 · South"] :
    removal === "missing" ? [missing, "Layer 3 · South"] : ["Layer 1 · North", missing, "Layer 3 · South"]);
  assert.equal(fixture.record.revision, 1);
  view.handlers.onClosePublication();
  const saved = await fixture.saveEdits(controller);
  assert.deepEqual(reviews[1], [missing]);
  const kept = removal === "missing" ? [drawings[1]] : drawings;
  assert.deepEqual(saved.layers, removal === "only loaded" ? kept : [...kept, {...available, isCustom: false}]);
  await controller.openPublicationDialog(link);
  await controller.publishMap({title: "Survey", subtitle: "", slug: "survey"});
  assert.deepEqual(reviews[2], kept.map((layer, i) => `Layer ${i + 1} · ${layer.customName}`));
});

test("named URLs take precedence over private state and restore the published basemap", async () => {
  const view = createView(), storage = createStorage("private"), loaded = [], headings = [], basemaps = [], visitorChoices = [];
  let position;
  const visitorControls = { version: 1, choices: { inspectAndSelect: false, rasterValues: true,
    workspacePanels: true, catalog: false, mapContents: true }, initialPanels: { catalog: false, mapContents: true } };
  const saved = { ...emptySavedMap(10, 20, 6), basemap: "none", visitorControls };
  const controller = createController({ view, storage, restoreSharedMap: true, namedMapSlug: "amazon",
    publicationApi: { async get(slug) { loaded.push(slug); return { title: "Amazon", subtitle: "", view: saved }; } },
    applyMapHeading: (...values) => headings.push(values),
    applyVisitorControls: value => visitorChoices.push(value),
    beforeRestore: () => assert.equal(visitorChoices.at(-1), visitorControls),
    viewport: { snapshot: () => position, restore(value) { position = value; } },
    basemap: { restore: async id => { basemaps.push(id); return null; } },
    catalogVisualization: { clear() {} }, mapLayers: { retainedRecords: [], commitStaged() {} },
  });
  await controller.restoreStartupView();
  position = emptySavedMap(0, 0, 2).viewport;
  await controller.resetView();
  assert.deepEqual(position, saved.viewport);
  assert.deepEqual(loaded, ["amazon", "amazon"]);
  assert.deepEqual(headings, [["Amazon", ""], ["Amazon", ""]]);
  assert.deepEqual(basemaps, ["none", "none"]);
  assert.deepEqual(visitorChoices, [visitorControls, visitorControls]);
  assert.equal(storage.reads, 0);
  assert.equal(storage.writes.length, 0);
});

test("missing named maps never fall back to private maps", async () => {
  const view = createView(), storage = createStorage("private"), visitorStorage = createStorage("additions");
  const controller = createController({ view, storage, visitorStorage, restoreSharedMap: true, namedMapSlug: "missing",
    publicationApi: { async get() { throw new Error("Saved map not found."); } },
  });
  await controller.restoreStartupView();
  assert.match(view.error.message, /not found/);
  assert.equal(storage.reads, 0);
  assert.equal(visitorStorage.reads, 0);
  assert.equal(visitorStorage.serialized, "additions");
  assert.equal(view.errorOperation, "open");
  view.handlers.onOpenPublication();
  assert.equal(view.choosingDestination, undefined);
});

test("mixed shared maps export invitations, preserve layer order and restore presentation only", async () => {
  const annotation = { sharedAnnotation: { id: "11111111-1111-4111-8111-111111111111", joinCode: "ABCDEFGH" },
    visible: true, isCustom: true, legendIncluded: false, opacity: 0.7, appearance: { outline: "#202020", weight: 1, fillOpacity: 0.25, labels: false } };
  const catalog = { catalogItem: { collection: "vectors", id: "included" },
    visible: true, isCustom: false, legendIncluded: false, opacity: 1, style: { kind: "vector", definition: {} } };
  const saved = { ...emptySavedMap(10, 20, 6), mapLegend: { visible: false, collapsed: true }, layers: [catalog, annotation] };
  const view = createView(), records = [], restorations = [], ordered = [];
  const annotationRecord = { entry: { key: "local:annotation:mine", item: null, isCustom: true }, polygons: ["private polygon"] };
  let legendPreferences;
  const publication = createNamedMapFixture(saved);
  const controller = createController({ ...publication.editor, view,
    viewerVersion: "0.6.0", viewerOrigin: saved.viewer.origin,
    viewport: { snapshot: () => saved.viewport, restore() {} },
    mapLayers: { retainedRecords: records,
      setCustomLayer(key, value) { records.find(record => record.entry.key === key).entry.isCustom = value; },
      setLegendIncluded(key, value) { records.find(record => record.entry.key === key).entry.legendIncluded = value; },
      commitStaged(staged, {drawingOrder}) { records.unshift(...staged.map(s => s.record)); ordered.push(drawingOrder); } },
    mapLegend: { snapshot: () => legendPreferences, restore(value) { legendPreferences = value; } },
    catalogItems: { get: async identity => identity },
    catalogVisualization: { clear() { records.splice(0, records.length, ...records.filter(r => r.entry.item === null)); },
      prepare: async item => item,
      stage: async (item, presentation) => ({ record: { entry: { item, ...presentation }, adapter: {
        applySavedState() {}, exportSavedState: () => catalog.style,
      } } }) },
    exportAnnotation: record => record === annotationRecord ? annotation : null,
    restoreAnnotation: async (layer, isCurrent) => {
      assert.equal(isCurrent(), true); restorations.push(layer);
      if (!records.includes(annotationRecord)) records.push(annotationRecord);
      return annotationRecord.entry.key;
    },
  });
  await controller.restoreStartupView();
  assert.equal(view.result.loaded, 2);
  assert.deepEqual(legendPreferences, saved.mapLegend);
  assert.ok(records.every(record => record.entry.legendIncluded === false));
  assert.deepEqual(ordered.at(-1), [records[0].entry.key, "local:annotation:mine"]);
  records.push({ entry: { key: "local:private", item: null }, polygons: ["do not share"] });
  const exported = await publication.saveEdits(controller);
  assert.deepEqual(exported.layers, saved.layers);
  assert.deepEqual(exported.mapLegend, saved.mapLegend);
  assert.equal(JSON.stringify(exported).includes("private polygon"), false);
  await controller.restoreStartupView();
  assert.deepEqual(restorations, [annotation, annotation]);
  assert.deepEqual(annotationRecord.polygons, ["private polygon"]);
  const foreign = { ...saved, viewer: { ...saved.viewer, origin: "https://another-site.example" } };
  publication.record.view = foreign;
  await controller.restoreStartupView();
  assert.match(view.result.details[0], /original EOLab site/);
  assert.equal(restorations.length, 2, "foreign invitations never reach the annotation API");
});

test("ordinary map save and restore includes independent drawing views with Catalog layers", async () => {
  const catalog = {catalogItem: {collection: "vectors", id: "regions"}, isCustom: true,
    visible: true, opacity: 1, style: {kind: "vector", definition: {}}};
  const first = drawingDefinition(), second = {...drawingDefinition("Second drawing view"), visible: true};
  const saved = createSavedMapView({...emptySavedMap(12, 22, 7), layers: [first, catalog, second]});
  const records = [], view = createView(), storage = createStorage(serializeSavedMapView(saved)), timers = createTimers();
  const reads = [];
  const publication = createNamedMapFixture();
  const controller = createController({ ...publication.author, view, storage, setTimer: timers.setTimer, clearTimer: timers.clearTimer,
    viewerVersion: "1", viewerOrigin: saved.viewer.origin,
    initialViewport: saved.viewport,
    viewport: {snapshot: () => saved.viewport, restore() {}},
    beforeRestore: () => { records.length = 0; },
    mapLayers: {retainedRecords: records,
      setCustomLayer(key, value) { records.find(record => record.entry.key === key).entry.isCustom = value; },
      setLegendIncluded(key, value) { records.find(record => record.entry.key === key).entry.legendIncluded = value; },
      commitStaged(staged) { records.push(...staged.map(value => value.record)); },
      restoreOrder(keys) { records.splice(0, records.length, ...keys.map(key => records.find(record => record.entry.key === key))); },
    },
    catalogItems: {get: async identity => identity},
    catalogVisualization: {clear() {}, prepare: async item => item,
      stage: async (item, presentation) => ({record: {entry: {item, ...presentation},
        adapter: {applySavedState() {}, exportSavedState: () => catalog.style}}})},
    exportDrawing: record => record.definition ?? null,
    stageDrawing: async (definition, isCurrent) => {
      assert.equal(isCurrent(), true); reads.push(definition.drawingLayerId);
      const key = `drawing:${reads.length}`;
      return {key, record: {entry: {key, item: null, isCustom: true}, definition: structuredClone(definition), adapter: {}}, layer: {remove() {}}};
    },
  });
  await controller.restoreStartupView();
  assert.equal(records.length, 3);
  assert.deepEqual(records.map(record => record.entry.item?.id ?? record.definition.customName), [first.customName, "regions", second.customName]);
  assert.deepEqual(reads, [first.drawingLayerId, first.drawingLayerId]);
  records.push({entry: {key: "unsaved-local", item: null}, polygons: ["private local geometry"]});
  controller.scheduleRemember(); timers.runOnly();
  assert.deepEqual(JSON.parse(storage.serialized).layers, saved.layers);
  const shared = await publication.publish(controller);
  assert.deepEqual(shared.layers, saved.layers);
  assert.equal(JSON.stringify(shared).includes("private local geometry"), false);
  await controller.resetView();
  assert.equal(records.length, 0);
  await controller.undoReset();
  assert.equal(records.length, 3);
  assert.deepEqual(records.map(record => record.entry.item?.id ?? record.definition.customName), [first.customName, "regions", second.customName]);
});

for (const foreign of [false, true]) {
  test(`unavailable drawing references remain saved with their source origin (${foreign ? "foreign site" : "source error"})`, async () => {
    const drawing = drawingDefinition(); delete drawing.customName;
    const saved = createSavedMapView({...emptySavedMap(0, 0, 2), layers: [drawing]});
    const view = createView(), records = []; let reads = 0;
    const publication = createNamedMapFixture(saved);
    const controller = createController({ ...publication.editor, view, viewerVersion: "1", viewerOrigin: foreign ? "https://other.example" : saved.viewer.origin,
      viewport: {snapshot: () => saved.viewport, restore() {}},
      mapLayers: {retainedRecords: records, commitStaged() {}}, catalogVisualization: {clear() {}},
      exportDrawing: record => record.definition ?? null,
      stageDrawing: async () => { reads++; throw new Error("Drawing unavailable"); },
    });
    await controller.restoreStartupView();
    assert.equal(view.result.loaded, 0); assert.equal(reads, foreign ? 0 : 1);
    assert.match(view.result.details.join(" "), foreign ? /original EOLab site/ : /Drawing unavailable/);
    assert.equal(view.unavailableCount, 1);
    controller.showUnavailableLayers();
    assert.deepEqual(view.unavailableLayers, [{index: 0, label: "Saved drawing", sourceSite: foreign ? saved.viewer.origin : null, fields: []}]);
    const copied = await publication.saveEdits(controller);
    assert.deepEqual(copied.layers, saved.layers); assert.equal(copied.viewer.origin, saved.viewer.origin);
    if (foreign) {
      records.push({entry: {key: "this-site-drawing", item: null, isCustom: true}, definition: drawingDefinition("This site's drawing")});
      await controller.savePublishedMapChanges({ title: "Survey", subtitle: "" });
      assert.match(view.editStatus, /layers linked to different EOLab sites/);
    }
    controller.removeUnavailableLayer(0);
    assert.equal(view.unavailableCount, 0);
  });
}

test("shared viewer restores its starting presentation and never reads or writes author autosave", async () => {
  const view = createView(), storage = createStorage("private map"), visitorStorage = createStorage(), applied = [];
  let changes;
  let restored;
  let color = "red";
  const snapshots = () => records.map(({entry}) => ({...entry, label: entry.customName ?? entry.item.id,
    legend: {kind: "fixed", symbol: {stroke: color}}}));
  const saved = emptySavedMap(10, 20, 6);
  const layer = { catalogItem: { collection: "vectors", id: "included" },
    visible: true, opacity: 0.6, style: { kind: "vector", definition: { color: "red" } },
    filter: { enabled: true, match: "all", rules: [] } };
  let position;
  const records = [];
  const visitorControls = {version: 1, choices: {workspacePanels: true, catalog: true}};
  const publication = createNamedMapFixture({ ...saved, layers: [layer], visitorControls });
  const controller = createController({ ...publication.viewer, view, storage, visitorStorage,
    onVisitorChanges: (current, reset) => { changes = current; restored = reset; },
    setTimer: setImmediate, clearTimer: clearImmediate,
    viewport: { snapshot: () => position, restore: value => { position = value; } },
    mapLayers: { retainedRecords: records, snapshots, commitStaged: staged => records.push(...staged.map(item => item.record)),
      setLegendIncluded(key, value) { records.find(record => record.entry.key === key).entry.legendIncluded = value; } },
    catalogItems: { get: async identity => identity },
    catalogVisualization: {
      clear() { records.length = 0; }, prepare: async item => item,
      stage: async (item, presentation) => ({ record: { entry: { item, ...presentation }, adapter: {
        applySavedState: (_record, style) => applied.push(style),
        applyFilterState: (_record, filter) => applied.push(filter),
        exportSavedState: () => ({kind: "vector", definition: {color}}),
      } } }),
    }, viewerVersion: "0.6.0", viewerOrigin: "https://viewer.example",
  });
  await controller.restoreStartupView();
  assert.equal(records.length, 1);
  assert.deepEqual(changes, {added: [], restyled: []});
  assert.equal(restored, false);
  records[0].entry.visible = false;
  controller.updateVisitorChanges(snapshots());
  assert.deepEqual(changes.restyled, []);
  color = "blue";
  controller.updateVisitorChanges(snapshots());
  assert.equal(changes.restyled[0].published.legend.symbol.stroke, "red");
  assert.equal(changes.restyled[0].current.legend.symbol.stroke, "blue");
  records[0].entry.opacity = 0.3;
  controller.updateVisitorChanges(snapshots());
  assert.equal(changes.restyled.length, 1, "one change per published row");
  color = "red";
  controller.updateVisitorChanges(snapshots());
  assert.equal(changes.restyled.length, 1, "opacity alone differs");
  records[0].entry.opacity = 0.6;
  controller.updateVisitorChanges(snapshots());
  assert.deepEqual(changes.restyled, []);
  position = emptySavedMap(0, 0, 2).viewport;
  controller.scheduleRemember();
  await flushAsyncWork();
  assert.equal(visitorStorage.clears, 0, "an untouched tab must not clear additions made in another tab");
  await controller.resetView();
  assert.deepEqual(position, saved.viewport);
  assert.equal(records[0].entry.visible, true);
  assert.equal(records[0].entry.opacity, 0.6);
  assert.deepEqual(applied, [layer.style, layer.filter, layer.style, layer.filter]);
  assert.equal(view.undoVisible, false);
  assert.equal(visitorStorage.writes.length, 0, "opening and moving a shared map must not prompt for storage");
  records.unshift({entry: {...records[0].entry, key: "added", item: {collection: "vectors", id: "roads"},
    customName: "My roads", opacity: 0.35}, adapter: records[0].adapter});
  controller.scheduleRemember();
  await flushAsyncWork();
  publication.record.view = {...publication.record.view, layers: [{...layer, opacity: 0.8}]};
  await controller.restoreStartupView();
  assert.deepEqual(records.map(({entry}) => [entry.item.id, entry.opacity]), [["roads", 0.35], ["included", 0.8]]);
  assert.equal(records[0].entry.customName, "My roads");
  assert.deepEqual(JSON.parse(visitorStorage.read()).layers.map(row => row.catalogItem.id), ["roads"]);
  records[0].entry.visible = false;
  controller.scheduleRemember();
  controller.flushWorkspace();
  await controller.restoreStartupView();
  assert.deepEqual(records.map(record => record.entry.visible), [false, true], "a quick reload keeps just the visitor's change");
  assert.deepEqual(changes.added.map(row => row.label), ["My roads"]);
  assert.deepEqual(changes.restyled, [], "the new published opacity is the baseline");
  controller.scheduleRemember();
  await controller.resetView();
  await flushAsyncWork();
  assert.deepEqual(records.map(record => record.entry.item.id), ["included"]);
  assert.equal(visitorStorage.read(), null);
  assert.equal(restored, true);
  assert.deepEqual(changes, {added: [], restyled: []});
  assert.equal(publication.record.revision, 1);
  assert.deepEqual([storage.reads, storage.writes.length, storage.clears], [0, 0, 0]);
  assert.equal(storage.serialized, "private map");
});

test("a visitor's private raster copies reopen on this map and only a successful reset discards them", async t => {
  const saved = emptySavedMap(10, 20, 6), view = createView(), visitorStorage = createStorage();
  const style = {kind: "raster", appearanceVersion: 1, mode: "continuous",
    continuous: {definition: {...DEFAULT_RASTER_STYLE}, paletteName: "custom", styleWasEdited: true}, categorical: null};
  const published = {pinId: "f".repeat(32), visible: true, opacity: 1, isCustom: true, style};
  const publication = createNamedMapFixture({...saved, layers: [published],
    visitorControls: {version: 1, choices: {workspacePanels: true, mapContents: true}}});
  const records = [], removed = [];
  const controller = createController({...publication.viewer, view, visitorStorage,
    viewerVersion: "1", viewerOrigin: saved.viewer.origin, viewport: {restore() {}},
    catalogVisualization: {clear() { records.length = 0; }},
    mapLayers: {retainedRecords: records, commitStaged(staged) { records.push(...staged.map(value => value.record)); },
      setCustomLayer() {}, setLegendIncluded() {}},
    pinForRecord: record => record.pin, removePin: id => removed.push(id),
    restorePin: async layer => {
      const {pinId, ...entry} = layer;
      return {record: {pin: {pinId, shared: pinId === published.pinId}, entry: {...entry, key: pinId, item: null},
        adapter: {exportSavedState: () => layer.style}}};
    },
  });
  t.after(() => controller.destroy());
  await controller.restoreStartupView();
  const additions = ["heat", "observation", "summary"].map((kind, i) => ({
    pin: {pinId: String(i + 1).repeat(32), shared: false, metadata: {kind}},
    entry: {key: kind, item: null, customName: "Rain " + kind, visible: i === 1, opacity: 0.5, isCustom: true},
    adapter: {exportSavedState: () => style},
  }));
  records.unshift(...additions);
  controller.scheduleRemember();
  controller.flushWorkspace();
  const ids = additions.map(record => record.pin.pinId);
  assert.deepEqual(JSON.parse(visitorStorage.read())?.layers.map(layer => layer.pinId), ids);
  await controller.restoreStartupView();
  assert.deepEqual(records.map(record => record.pin.pinId), [...ids, published.pinId]);
  assert.deepEqual(records.map(record => record.entry.visible), [false, true, false, true]);
  assert.equal(records[0].entry.customName, "Rain heat");
  const get = t.mock.method(publication.viewer.publicationApi, "get", async () => { throw new Error("Offline"); });
  await controller.resetView();
  assert.equal(view.error.message, "Offline");
  assert.ok(visitorStorage.read());
  assert.deepEqual(removed, []);
  get.mock.restore();
  await controller.resetView();
  assert.deepEqual(removed, ids);
  assert.deepEqual(records.map(record => record.pin.pinId), [published.pinId]);
  assert.equal(visitorStorage.read(), null);
  assert.equal(publication.record.revision, 1);
});

test("the current publication controls which private layers reach their source owners", async () => {
  const saved = emptySavedMap(10, 20, 6);
  const polygon = {uploadId: "11111111-1111-4111-8111-111111111111", visible: true, opacity: 0.8,
    style: {kind: "vector", definition: {}}};
  const mask = {...polygon, uploadId: "22222222-2222-4222-8222-222222222222",
    style: {kind: "raster", appearanceVersion: 1, mode: "continuous",
      continuous: {definition: {...DEFAULT_RASTER_STYLE}, paletteName: "custom", styleWasEdited: true}, categorical: null}};
  const catalog = {catalogItem: {collection: "survey", id: "roads"}, visible: true, opacity: 1, style: polygon.style};
  const pin = {pinId: "a".repeat(32), visible: false, opacity: 1, style: mask.style};
  const added = {...saved, layers: [polygon, mask, catalog, pin],
    visitorControls: {version: 1, choices: {workspacePanels: true, catalog: true}}};
  for (const [choices, expected] of [
    [{workspacePanels: true, polygonUploads: false}, [mask.uploadId]],
    [{workspacePanels: true, rasterUploads: false}, [polygon.uploadId]],
    [{workspacePanels: true, catalog: true, polygonUploads: false, rasterUploads: false}, ["roads"]],
    [{workspacePanels: false, catalog: true, rasterUploads: true, polygonUploads: true, mapContents: true}, []],
    [{workspacePanels: true, mapContents: true, polygonUploads: false, rasterUploads: false}, [pin.pinId]],
  ]) {
    const view = createView(), requests = [], removed = [], visitorStorage = createStorage(serializeSavedMapView(added));
    const publication = createNamedMapFixture({...saved, visitorControls: {version: 1, choices}});
    const controller = createController({...publication.viewer, view, visitorStorage,
      viewerVersion: "1", viewerOrigin: saved.viewer.origin, viewport: {restore() {}},
      mapLayers: {retainedRecords: [], commitStaged() {}}, catalogVisualization: {clear() {}},
      catalogItems: {async get(item) { requests.push(item.id); throw new Error("Access denied"); }},
      restoreUpload: async layer => { requests.push(layer.uploadId); throw new Error("Upload expired"); },
      restorePin: async layer => { requests.push(layer.pinId); throw new Error("Access denied"); },
      removePin: id => removed.push(id),
    });
    await controller.restoreStartupView();
    assert.deepEqual(requests, expected);
    assert.equal(view.result.loaded, 0);
    assert.equal(view.result.total, expected.length);
    if (expected.length) assert.match(view.result.details.join(" "), /Upload expired|Access denied/);
    controller.scheduleRemember();
    controller.flushWorkspace();
    const retained = JSON.parse(visitorStorage.read())?.layers ?? [];
    assert.deepEqual(retained.map(layer => layer.uploadId ?? layer.pinId ?? layer.catalogItem.id), expected);
    assert.deepEqual(removed, [], "Losing access must not delete a private copy");
    if (expected.includes(pin.pinId)) {
      controller.removeUnavailableLayer(retained.findIndex(layer => layer.pinId === pin.pinId));
      assert.deepEqual(removed, [pin.pinId]);
    }
    controller.destroy();
  }
});

test("broken visitor storage cannot replace the current map or bypass its password", async () => {
  const saved = emptySavedMap(10, 20, 6);
  const view = createView(), visitorStorage = createStorage("broken JSON"), positions = [];
  let unlocked = false;
  view.unlockSharedMap = async () => unlocked;
  const controller = createController({view, visitorStorage, restoreSharedMap: true, namedMapSlug: "survey",
    viewerOrigin: saved.viewer.origin, viewerVersion: "1", viewport: {restore: position => positions.push(position)},
    publicationApi: {get: async () => {
      if (!unlocked) throw Object.assign(new Error("Locked"), {status: 401});
      return {view: saved, title: "Survey", subtitle: ""};
    }},
    catalogVisualization: {clear() {}}, mapLayers: {retainedRecords: [], commitStaged() {}},
  });
  await controller.restoreStartupView();
  assert.equal(visitorStorage.reads, 0);
  assert.deepEqual(positions, []);
  assert.match(view.error.message, /password/);
  unlocked = true;
  await controller.restoreStartupView();
  assert.deepEqual(positions, [saved.viewport]);
  assert.equal(visitorStorage.clears, 1);
  controller.destroy();
});

test("a shared viewer without a map name leaves the private map untouched", async () => {
  const view = createView(), storage = createStorage("private map");
  const controller = createController({ view, storage, restoreSharedMap: true });
  await controller.restoreStartupView();
  assert.match(view.error.message, /published map link/);
  await controller.resetView();
  assert.equal(view.errorOperation, "open");
  assert.deepEqual([storage.reads, storage.writes.length, storage.clears], [0, 0, 0]);
});

test("saved filters restore before commit and invalid filters never expose an unfiltered layer", async () => {
  for (const valid of [true, false]) {
    const state = { enabled: false, match: "all", rules: [{ field: "year", operator: "gt", value: 2020 }] };
    const view = createView(), calls = [];
    const saved = createSavedMapView({
      viewer: { version: "0.5.0", origin: "https://viewer.example" }, createdAt: "2026-09-01T12:00:00Z",
      viewport: { center: { latitude: 0, longitude: 0 }, zoom: 4 },
      layers: [{ catalogItem: { collection: "vectors", id: "quakes" },
        visible: true, opacity: 1, style: { kind: "vector", definition: {} }, filter: state }],
    });
    const layers = { retainedRecords: [],
      commitStaged(staged) { calls.push("commit"); this.retainedRecords = staged.map(value => value.record); },
      setLegendIncluded(key, value) { this.retainedRecords.find(record => record.entry.key === key).entry.legendIncluded = value; } };
    const publication = createNamedMapFixture(saved);
    const controller = createController({ ...publication.viewer, view,
      viewport: { snapshot: () => saved.viewport, restore() {} }, mapLayers: layers,
      catalogItems: { get: async (identity) => identity },
      catalogVisualization: { clear() {}, prepare: async (item) => item,
        stage: async (item, presentation) => ({ record: { entry: { item, ...presentation, label: "Quakes" }, adapter: {
          applySavedState() { calls.push("style"); },
          applyFilterState(_record, restored) {
            calls.push("filter"); assert.deepEqual(restored, state);
            if (!valid) throw new Error("Filter field is no longer present");
          },
        } } }),
      }, viewerVersion: "0.5.0", viewerOrigin: "https://viewer.example",
    });
    await controller.restoreStartupView();
    assert.deepEqual(calls, ["style", "filter", "commit"]);
    assert.equal(layers.retainedRecords.length, valid ? 1 : 0);
    if (!valid) assert.match(view.result.details[0], /Filter field is no longer present/);
  }
});

/**
 * Create an inspectable view boundary for controller tests.
 *
 * @return {Object} Mutable saved-map presentation test double.
 */
function createView() {
  return {
    busy: [],
    result: null,
    loading: null,
    progress: [],
    preparing: [],
    error: null,
    undoVisible: false,
    bind(handlers) { this.handlers = handlers; },
    unbind() { this.handlers = null; },
    setBusy(value) { this.busy.push(value); },
    showPublicationDestination() { this.choosingDestination = true; },
    showPublicationForm() {},
    showDestinationError(message) { this.destinationError = message; },
    setPublicationBusy() {},
    showPublishedMap(slug) { this.published = slug; },
    showPublicationError(message) { this.publicationError = message; },
    showPublishedMapEditor() {},
    setPublishedMapBusy() {},
    showPublishedMapEditStatus(message) { this.editStatus = message; },
    showResults(result) { this.result = result; },
    setUnavailableLayerCount(count) { this.unavailableCount = count; },
    showUnavailableLayers(layers) { this.unavailableLayers = layers; },
    showLoading() { this.loading = true; },
    showLayerProgress(completed, total, names) {
      this.progress.push([completed, total]);
      this.preparing.push(names);
    },
    showError(error, operation) {
      this.error = error;
      this.errorOperation = operation;
    },
    /** @param {boolean} available Whether the footer offers Undo reset. @return {void} */
    setResetUndoAvailable(available) { this.undoVisible = available; },
  };
}

/**
 * Create an inspectable opaque storage adapter for controller tests.
 *
 * @param {string|null} [serialized] Initially remembered content.
 * @return {Object} Mutable storage boundary test double.
 */
function createStorage(serialized = null) {
  return {
    serialized,
    reads: 0,
    writes: [],
    clears: 0,
    read() {
      this.reads += 1;
      return this.serialized;
    },
    write(value) {
      this.serialized = value;
      this.writes.push(value);
      return true;
    },
    clear() {
      this.serialized = null;
      this.clears += 1;
      return true;
    },
  };
}

/**
 * Create deterministic debounce timer boundaries.
 *
 * @return {Object} Timer functions and inspectable scheduled handlers.
 */
function createTimers() {
  let nextIdentifier = 1;
  const scheduled = new Map();
  return {
    scheduled,
    setTimer(handler, delay) {
      const identifier = nextIdentifier;
      nextIdentifier += 1;
      scheduled.set(identifier, { handler, delay });
      return identifier;
    },
    clearTimer(identifier) { scheduled.delete(identifier); },
    runOnly() {
      assert.equal(scheduled.size, 1);
      const [[identifier, { handler }]] = scheduled;
      scheduled.delete(identifier);
      handler();
    },
  };
}

/**
 * Build one empty validated saved-map document with a chosen viewport.
 *
 * @param {number} latitude Canonical center latitude.
 * @param {number} longitude Canonical center longitude.
 * @param {number} zoom Leaflet zoom level.
 * @return {Readonly<Object>} Validated saved-map document.
 */
function emptySavedMap(latitude, longitude, zoom) {
  return createSavedMapView({
    viewer: { version: "0.2.0", origin: "https://viewer.example" },
    createdAt: "2026-09-01T12:00:00Z",
    viewport: { center: { latitude, longitude }, zoom },
    layers: [],
  });
}

/** Allow detached async persistence to finish after a timer handler. */
async function flushAsyncWork() {
  await new Promise((resolve) => setImmediate(resolve));
}

test("saved map controller publishes ordered Catalog layers and current viewport", async () => {
  const view = createView();
  const item = { collection: "vectors", id: "roads" };
  const record = {
    entry: { item, isCustom: false, visible: true, opacity: 0.4, label: "Workshop roads", customName: "Workshop roads" },
    adapter: {
      exportSavedState: () => ({ kind: "vector", definition: { width: 2 } }),
      exportFilterState: () => ({ enabled: false, match: "all", rules: [{ field: "year", operator: "gt", value: 2020 }] }),
    },
  };
  const publication = createNamedMapFixture();
  const controller = createController({ ...publication.author,
    view,
    viewport: { snapshot: () => ({
      center: { latitude: 10, longitude: 20 }, zoom: 4,
    }) },
    mapLayers: { retainedRecords: [record] },
    catalogVisualization: {},
    catalogItems: {},
    viewerVersion: "0.2.0",
    viewerOrigin: "https://viewer.example",
    clock: () => new Date("2026-09-01T12:00:00Z"),
  });

  const copied = await publication.publish(controller);
  assert.deepEqual(copied.layers[0].catalogItem, item);
  assert.equal(copied.layers[0].customName, "Workshop roads");
  assert.deepEqual(copied.layers[0].filter, record.adapter.exportFilterState());
  assert.equal(Object.hasOwn(copied.layers[0].style, "filter"), false);
  assert.equal(view.published, "survey");
  assert.deepEqual(view.busy, [true, false, true, false]);
});

for (const kind of ["raster", "vector"]) test(`repeated ${kind} views survive export and reload and can be removed independently`, async () => {
  const style = kind === "vector" ? { kind, definition: { color: "#123456" } } : {
    kind, appearanceVersion: 1, mode: "continuous",
    continuous: { definition: { ...DEFAULT_RASTER_STYLE }, paletteName: "custom", styleWasEdited: true },
    categorical: null,
  };
  const first = { catalogItem: { collection: kind, id: "source" }, customName: "First view",
    visible: true, isCustom: false, opacity: 0.7, style,
    ...(kind === "vector" ? { filter: { enabled: true, match: "all",
      rules: [{ field: "ISO3", operator: "eq", value: "PER" }] } } : {}) };
  const second = { ...structuredClone(first), customName: "Second view", visible: false,
    opacity: 0.3, isCustom: true, legendIncluded: false };
  if (kind === "vector") {
    second.style.definition.color = "#ABCDEF";
    second.filter.rules[0].value = "BRA";
  } else {
    second.style.continuous.definition.minimumColor = "#ABCDEF";
  }
  const saved = { ...emptySavedMap(10, 20, 6), layers: [first, second] };
  const view = createView(), storage = createStorage(serializeSavedMapView(saved)), timers = createTimers();
  const mapLayers = new MapLayerController({
    leafletMap: { removeLayer() {} },
    view: { bind() {}, unbind() {}, render() {}, setStatus() {} },
  });
  const adapter = {
    label: item => item.id,
    publish: async item => ({ id: item.id }),
    createState: () => ({}),
    createLayer: () => ({ addTo() {}, setOpacity() {}, setZIndex() {} }),
    renderDescriptor: record => ({ layerName: record.publication.id }),
    snapshot: () => ({ datasetKind: kind }),
    tileErrorMessage: "Test layer tiles unavailable",
    applySavedState(record, value) { record.state.style = structuredClone(value); },
    exportSavedState: record => record.state.style,
    ...(kind === "vector" ? {
      applyFilterState(record, value) { record.state.filter = structuredClone(value); },
      exportFilterState: record => record.state.filter,
    } : {}),
  };
  const publication = createNamedMapFixture();
  const controller = createController({ ...publication.author, view, storage, mapLayers,
    viewport: { snapshot: () => saved.viewport, restore() {} },
    catalogItems: { get: async identity => identity },
    catalogVisualization: { clear: () => mapLayers.clear(), prepare: async item => item,
      stage: (item, presentation) => mapLayers.stage(item, adapter, presentation) },
    viewerVersion: "0.9.0", viewerOrigin: saved.viewer.origin,
    setTimer: timers.setTimer.bind(timers), clearTimer: timers.clearTimer.bind(timers),
  });
  await controller.restoreStartupView();
  assert.equal(view.result, null, "successful private recovery is silent");
  assert.equal(mapLayers.retainedRecords.length, 2);
  assert.deepEqual(mapLayers.retainedRecords.map(record => record.entry.isCustom), [false, true]);
  const originalKeys = mapLayers.retainedRecords.map(record => record.entry.key);
  assert.equal(new Set(originalKeys).size, 2);
  const exported = await publication.publish(controller);
  assert.deepEqual(exported.layers, saved.layers);
  controller.scheduleRemember();
  timers.runOnly();
  assert.deepEqual(JSON.parse(storage.serialized).layers, saved.layers);
  await controller.restoreStartupView();
  const restored = mapLayers.retainedRecords;
  assert.equal(restored.length, 2);
  assert.ok(restored.every(record => !originalKeys.includes(record.entry.key)));
  assert.deepEqual(restored.map(record => record.entry.isCustom), [false, true]);
  mapLayers.removeKey(restored[0].entry.key);
  assert.equal(mapLayers.retainedRecords[0], restored[1]);
  const remaining = await publication.publish(controller);
  assert.deepEqual(remaining.layers, [second]);
  controller.destroy();
  mapLayers.destroy();
});

test("saved map controller stages concurrently and commits final saved order", async () => {
  const view = createView();
  const viewportCalls = [];
  const calls = [];
  const mapLayers = {
    retainedRecords: [{ entry: { item: { collection: "old", id: "layer" } } }],
    setLegendIncluded(key, value) { this.retainedRecords.find(record => record.entry.key === key).entry.legendIncluded = value; },
    commitStaged(staged, options) {
      calls.push([
        "commit",
        staged.map(({ record }) => record.entry.item.id),
        options,
      ]);
      this.retainedRecords = staged.map(({ record }) => record);
    },
  };
  const catalogVisualization = {
    clear() {
      calls.push(["clear"]);
      mapLayers.retainedRecords = [];
    },
    prepare: async (item) => ({ ...item, prepared: true }),
    async stage(item, presentation) {
      calls.push(["stage", item.id, presentation]);
      const record = {
        entry: { item, ...presentation, label: item.id.toUpperCase() },
        adapter: {
          async applySavedState(_record, style) {
            calls.push(["style", item.id, style.kind]);
          },
        },
      };
      return { key: presentation.key, record, layer: {} };
    },
  };
  const saved = createSavedMapView({
    viewer: { version: "0.1.0", origin: "https://other.example" },
    createdAt: "2026-09-01T12:00:00Z",
    viewport: { center: { latitude: 3, longitude: 4 }, zoom: 5 },
    layers: [
      {
        catalogItem: { collection: "vectors", id: "top" },
        customName: "Protected areas",
        visible: true,
        opacity: 0.5,
        style: { kind: "vector", definition: { width: 2 } },
      },
      {
        catalogItem: { collection: "rasters", id: "bottom" },
        visible: false,
        opacity: 0.8,
        style: {
          kind: "raster", appearanceVersion: 1, mode: "continuous",
          continuous: { definition: { ...DEFAULT_RASTER_STYLE }, paletteName: "custom", styleWasEdited: true },
          categorical: null,
        },
      },
    ],
  });
  const publication = createNamedMapFixture(saved);
  const controller = createController({ ...publication.viewer,
    view,
    viewport: {
      snapshot: () => saved.viewport,
      restore: (value) => {
        viewportCalls.push(value);
        calls.push(["viewport"]);
      },
    },
    mapLayers,
    catalogVisualization,
    catalogItems: { get: async (identity) => ({ ...identity }) },
    viewerVersion: "0.2.0",
    viewerOrigin: "https://viewer.example",
  });

  await controller.restoreStartupView();

  const restoredKeys = mapLayers.retainedRecords.map(record => record.entry.key);
  assert.equal(new Set(restoredKeys).size, 2);
  assert.deepEqual(calls.filter(([kind]) => kind === "stage"), [
    ["stage", "top", { key: restoredKeys[0], visible: true, isCustom: false, opacity: 0.5, customName: "Protected areas",
      savedStyle: saved.layers[0].style }],
    ["stage", "bottom", { key: restoredKeys[1], visible: false, isCustom: false, opacity: 0.8,
      deferredStyle: saved.layers[1].style }],
  ]);
  assert.deepEqual(calls.filter(([kind]) => kind === "commit"), [
    ["commit", ["top", "bottom"], { fitToBounds: false }],
  ]);
  assert.ok(
    calls.findIndex(([kind]) => kind === "viewport") <
    calls.findIndex(([kind]) => kind === "commit")
  );
  assert.equal(view.result.loaded, 2);
  assert.equal(view.loading, true);
  assert.deepEqual(view.progress.at(-1), [2, 2]);
  assert.deepEqual(view.result.details, []);
  assert.deepEqual(viewportCalls, [saved.viewport]);
});

test("saved map restoration bounds work and isolates layer failures", async () => {
  const view = createView();
  const activeCounts = [];
  const otherLayersStaged = Promise.withResolvers(), finalLayer = Promise.withResolvers();
  let stagedBeforeLast = 0;
  let active = 0;
  let commitWhileActive = null;
  let committed = null;
  const layers = Array.from({ length: 9 }, (_, index) => ({
    catalogItem: { collection: "vectors", id: `layer-${index}` },
    ...(index === 8 ? {customName: "March heat map"} : {}),
    visible: index % 2 === 0,
    opacity: 0.5,
    style: { kind: "vector", definition: {} },
  }));
  const saved = createSavedMapView({
    viewer: { version: "0.2.0", origin: "https://viewer.example" },
    createdAt: "2026-09-01T12:00:00Z",
    viewport: { center: { latitude: 0, longitude: 0 }, zoom: 3 },
    layers,
  });
  const mapLayers = {
    retainedRecords: [],
    setLegendIncluded(key, value) { this.retainedRecords.find(record => record.entry.key === key).entry.legendIncluded = value; },
    commitStaged(staged) {
      commitWhileActive = active;
      committed = staged;
      this.retainedRecords = staged.map(value => value.record);
    },
  };
  const catalogVisualization = {
    clear() {},
    prepare: async (item) => item,
    async stage(item, presentation) {
      active += 1;
      activeCounts.push(active);
      await flushAsyncWork();
      if (item.id === "layer-8") await finalLayer.promise;
      else if (++stagedBeforeLast === layers.length - 1) otherLayersStaged.resolve();
      active -= 1;
      if (item.id === "layer-4") {
        throw new Error("publication failed");
      }
      const record = {
        entry: { item, ...presentation, label: item.id.toUpperCase() },
        adapter: {
          async applySavedState() {
            if (item.id === "layer-6") {
              throw new Error("style changed");
            }
          },
        },
      };
      return { key: presentation.key, record, layer: {} };
    },
  };
  const publication = createNamedMapFixture(saved);
  const controller = createController({ ...publication.viewer,
    view,
    viewport: { restore() {} },
    mapLayers,
    catalogVisualization,
    catalogItems: { get: async (identity) => ({ ...identity }) },
    viewerVersion: "0.2.0",
    viewerOrigin: "https://viewer.example",
  });

  const opening = controller.restoreStartupView();
  await otherLayersStaged.promise;
  await flushAsyncWork();
  const progressWhileWaiting = [...view.progress];
  const committedWhileWaiting = committed;
  finalLayer.resolve();
  await opening;

  assert.deepEqual(progressWhileWaiting, layers.map((_, checked) => [checked, layers.length]));
  assert.deepEqual(view.preparing[0], ["Layer 1", "Layer 2", "Layer 3", "Layer 4"]);
  assert.deepEqual(view.preparing[8], ["March heat map"]);
  assert.deepEqual(view.preparing.at(-1), []);
  assert.deepEqual(view.progress.at(-1), [9, 9]);
  assert.equal(committedWhileWaiting, null);
  assert.equal(Math.max(...activeCounts), 4);
  assert.equal(commitWhileActive, 0);
  assert.deepEqual(
    committed.map(({ record }) => record.entry.item.id),
    layers.map(({ catalogItem }) => catalogItem.id)
      .filter((id) => id !== "layer-4"),
  );
  assert.equal(view.result.loaded, 8);
  assert.equal(view.result.total, 9);
  assert.equal(view.result.details.length, 2);
  assert.match(view.result.details[0], /publication failed/);
  assert.match(view.result.details[1], /saved style was not applied: style changed/);
});

test("destroyed saved map restoration never commits its detached batch", async () => {
  const view = createView();
  let releaseStage;
  let reportStageStarted;
  const stageStarted = new Promise((resolve) => {
    reportStageStarted = resolve;
  });
  const stageReleased = new Promise((resolve) => {
    releaseStage = resolve;
  });
  let committed = false;
  const layer = {
    catalogItem: { collection: "vectors", id: "roads" },
    visible: true,
    opacity: 1,
    style: { kind: "vector", definition: {} },
  };
  const saved = createSavedMapView({
    viewer: { version: "0.2.0", origin: "https://viewer.example" },
    createdAt: "2026-09-01T12:00:00Z",
    viewport: { center: { latitude: 0, longitude: 0 }, zoom: 3 },
    layers: [layer],
  });
  const publication = createNamedMapFixture(saved);
  const controller = createController({ ...publication.viewer,
    view,
    viewport: { restore: () => assert.fail("stale viewport restored") },
    mapLayers: {
      retainedRecords: [],
      commitStaged() { committed = true; },
    },
    catalogVisualization: {
      clear() {},
      prepare: async (item) => item,
      async stage(item, presentation) {
        reportStageStarted();
        await stageReleased;
        return {
          key: presentation.key,
          record: {
            entry: { item, ...presentation, label: "Roads" },
            adapter: { applySavedState() {} },
          },
          layer: {},
        };
      },
    },
    catalogItems: { get: async (identity) => ({ ...identity }) },
    viewerVersion: "0.2.0",
    viewerOrigin: "https://viewer.example",
  });
  const opening = controller.restoreStartupView();

  await stageStarted;
  controller.destroy();
  releaseStage();
  await opening;

  assert.equal(committed, false);
  assert.equal(view.result, null);
  assert.deepEqual(view.progress, [[0, 1]], "a destroyed map cannot report later progress");
});

for (const [preferred, fallback] of [["maptiler", "detailed"], ["outlines", "none"]]) {
  test(`personal saves retain ${preferred} until the user explicitly chooses ${fallback}`, async () => {
    const saved = {...emptySavedMap(10, 20, 6), basemap: preferred};
    const storage = createStorage(serializeSavedMapView(saved)), view = createView();
    const {leaflet, leafletMap} = createLeafletDouble();
    const config = {url: "https://tile.opentopomap.org/{z}/{x}/{y}.png", attribution: "OpenTopoMap"};
    const bounds = [[-90, -180], [90, 180]];
    const basemap = addBasemapControl(leaflet, leafletMap, config, bounds, async () => ({ok: false}));
    let position, published;
    const controller = createController({
      view, storage, basemap, viewerVersion: saved.viewer.version, viewerOrigin: saved.viewer.origin,
      viewport: {restore: value => { position = value; }, snapshot: () => position},
      catalogVisualization: {clear() {}}, mapLayers: {retainedRecords: [], commitStaged() {}},
      publicationApi: {review: async () => ({datasets: []}),
        create: async candidate => { published = candidate.view; return candidate; }},
    });
    await controller.restoreStartupView();
    controller.flushWorkspace();
    assert.deepEqual(position, saved.viewport);
    assert.equal(basemap.snapshot(), fallback);
    assert.equal(JSON.parse(storage.serialized).basemap, preferred);
    assert.equal(view.result, null, "a background warning alone must not open a layer report");
    const status = basemap.root.querySelector("p");
    assert.equal(status.hidden, false);
    assert.match(status.textContent, preferred === "outlines" ? /Country outlines.*None/ : /Satellite.*OpenTopoMap/);
    position = emptySavedMap(-15, 35, 7).viewport;
    controller.scheduleRemember();
    controller.flushWorkspace();
    const remembered = JSON.parse(storage.serialized);
    assert.deepEqual(remembered.viewport, position);
    assert.equal(remembered.basemap, preferred);
    assert.doesNotMatch(storage.serialized, /tile\.opentopomap/);
    await controller.openPublicationDialog();
    await controller.publishMap({title: "Survey", slug: "survey", subtitle: ""});
    assert.equal(published.basemap, fallback, "publication captures the displayed map");

    const recovered = createLeafletDouble();
    const restored = addBasemapControl(recovered.leaflet, recovered.leafletMap, {...config,
      maptiler: {url: "https://example.test/{z}/{x}/{y}?key=test-key", attribution: "Satellite"}},
      bounds, async () => ({ok: true, json: async () => ({type: "FeatureCollection", features: []})}));
    assert.equal(await restored.restore(remembered.basemap), null);
    assert.equal(restored.snapshot(), preferred);
    assert.equal(restored.root.querySelector("p").hidden, true);
    const select = basemap.root.querySelector("select");
    assert.notEqual(select.value, fallback);
    assert.equal(select.children.find(option => option.disabled).textContent,
      preferred === "outlines" ? "Country outlines → None" : "Satellite → OpenTopoMap");
    select.value = fallback;
    select.dispatchEvent(new Event("change"));
    controller.scheduleRemember();
    controller.flushWorkspace();
    assert.equal(JSON.parse(storage.serialized).basemap, fallback);
    assert.equal(status.hidden, true);
    controller.destroy();
  });
}

test("layer warnings survive a fallback and omit a background that recovered during startup", async () => {
  const saved = {...emptySavedMap(10, 20, 6), basemap: "outlines", layers: [{
    catalogItem: {collection: "rivers", id: "banks"}, visible: true, opacity: 1,
    style: {kind: "vector", definition: {}},
  }]};
  for (const retry of [false, true]) {
    const view = createView(), {leaflet, leafletMap} = createLeafletDouble();
    let available = false;
    const basemap = addBasemapControl(leaflet, leafletMap, {url: "https://example.test/{z}/{x}/{y}", attribution: "Test"},
      [[-90, -180], [90, 180]], async () => ({ok: available, json: async () => ({type: "FeatureCollection", features: []})}));
    let failLayer;
    const controller = createController({
      view, basemap, storage: createStorage(serializeSavedMapView(saved)), viewerOrigin: saved.viewer.origin,
      viewport: {restore() {}, snapshot: () => saved.viewport}, mapLayers: {retainedRecords: [], commitStaged() {}},
      catalogVisualization: {clear() {}}, catalogItems: {get: () => new Promise((_, reject) => { failLayer = reject; })},
    });
    const restoring = controller.restoreStartupView();
    await flushAsyncWork();
    if (retry) {
      available = true;
      const select = basemap.root.querySelector("select");
      select.value = "outlines";
      select.dispatchEvent(new Event("change"));
      await flushAsyncWork();
    }
    failLayer(new Error("Source unavailable"));
    await restoring;
    assert.equal(view.result.total, 1);
    assert.ok(view.result.details.some(message => message.includes("rivers/banks: Source unavailable")));
    assert.equal(view.result.details.some(message => message.includes("Country outlines")), !retry);
    controller.destroy();
  }
});

test("startup silently restores a valid remembered map through the transaction", async () => {
  const remembered = emptySavedMap(-15, 35, 6);
  const storage = createStorage(serializeSavedMapView(remembered));
  const timers = createTimers();
  const calls = [];
  const view = createView();
  const controller = createController({
    view,
    viewport: { restore: (viewport) => calls.push(["viewport", viewport]) },
    mapLayers: {
      retainedRecords: [],
      commitStaged: (layers, options) => calls.push(["commit", layers, options]),
    },
    catalogVisualization: { clear: () => calls.push(["clear"]) },
    catalogItems: {},
    viewerVersion: "0.2.0",
    viewerOrigin: "https://viewer.example",
    storage,
    setTimer: timers.setTimer.bind(timers),
    clearTimer: timers.clearTimer.bind(timers),
  });

  await controller.restoreStartupView();

  assert.equal(storage.reads, 1);
  assert.deepEqual(calls, [
    ["clear"],
    ["viewport", remembered.viewport],
    ["commit", [], { fitToBounds: false }],
  ]);
  assert.equal(view.loading, null);
  assert.equal(view.result, null);
  assert.equal(view.error, null);
});

for (const destroyDuringLoad of [false, true]) {
  test(`private startup applies appearance before loading and preserves later choices (${destroyDuringLoad ? "destroyed" : "completed"})`, async () => {
    const saved = {
      ...emptySavedMap(10, 20, 6),
      basemap: "outlines",
      mapLegend: { visible: false, collapsed: true },
      layers: ["slow", "missing", "fast"].map(id => ({
        catalogItem: { collection: "vectors", id },
        visible: id !== "missing", opacity: id === "missing" ? 0.35 : 1, style: { kind: "vector", definition: {} },
      })),
    };
    const storage = createStorage(serializeSavedMapView(saved));
    const view = createView(), timers = createTimers(), records = [], requested = [];
    const appearanceCalls = [];
    let catalogRecovered = false;
    let position = emptySavedMap(0, 0, 2).viewport;
    let background = "detailed", legend = { visible: true, collapsed: false };
    let finishReadiness, finishLayer, finishBasemap;
    const pendingReadiness = new Promise(resolve => { finishReadiness = resolve; });
    const pendingLayer = new Promise(resolve => { finishLayer = resolve; });
    const pendingBasemap = new Promise(resolve => { finishBasemap = resolve; });
    const controller = createController({
      view, storage, viewerVersion: "0.9.0", viewerOrigin: saved.viewer.origin,
      beforeRestore: () => pendingReadiness,
      setTimer: timers.setTimer.bind(timers), clearTimer: timers.clearTimer.bind(timers),
      viewport: {
        snapshot: () => position,
        restore(value) { position = value; appearanceCalls.push("viewport"); },
      },
      basemap: {
        snapshot: () => background,
        restore(value) { background = value; appearanceCalls.push("basemap"); return pendingBasemap; },
      },
      mapLegend: {
        snapshot: () => legend,
        restore(value) { legend = value; appearanceCalls.push("legend"); },
      },
      mapLayers: {
        retainedRecords: records,
        commitStaged(layers, options) {
          assert.deepEqual(options, { fitToBounds: false });
          records.push(...layers.map(layer => layer.record));
        },
        setLegendIncluded(key, included) {
          records.find(record => record.entry.key === key).entry.legendIncluded = included;
        },
      },
      catalogItems: { async get(identity) {
        requested.push(identity.id);
        if (identity.id === "slow") await pendingLayer;
        if (identity.id === "missing" && !catalogRecovered) throw new Error("Source unavailable");
        return identity;
      } },
      catalogVisualization: {
        clear() {}, prepare: async item => item,
        stage: async (item, presentation) => ({ record: {
          entry: { item, ...presentation, label: item.id },
          adapter: { applySavedState() {}, exportSavedState: () => ({ kind: "vector", definition: {} }) },
        } }),
      },
    });

    const restoring = controller.restoreStartupView();
    assert.deepEqual(position, saved.viewport);
    assert.equal(background, saved.basemap);
    assert.deepEqual(legend, saved.mapLegend);
    assert.equal(storage.reads, 1, "capture the saved document before waiting for other startup work");
    assert.deepEqual(requested, [], "layer preparation waits for composition readiness");
    assert.equal(view.loading, null, "private startup does not open a blocking progress dialog");

    position = emptySavedMap(50, 60, 10).viewport;
    background = "none";
    legend = { visible: true, collapsed: false };
    controller.scheduleRemember();
    assert.equal(timers.scheduled.size, 0, "do not autosave an incomplete map while startup is waiting");
    assert.deepEqual(storage.writes, []);
    finishReadiness();
    await flushAsyncWork();
    assert.deepEqual(requested, ["slow", "missing", "fast"], "ready layers load while the basemap is still pending");
    if (destroyDuringLoad) controller.destroy();
    finishLayer();
    finishBasemap(null);
    await restoring;

    assert.deepEqual(view.progress, [], "private startups stay silent while preparing layers");
    assert.deepEqual(position, emptySavedMap(50, 60, 10).viewport);
    assert.equal(background, "none");
    assert.deepEqual(legend, { visible: true, collapsed: false });
    assert.deepEqual(appearanceCalls, ["viewport", "basemap", "legend"]);
    if (destroyDuringLoad) {
      assert.equal(records.length, 0);
      assert.equal(view.result, null);
      assert.equal(timers.scheduled.size, 0);
      assert.deepEqual(storage.writes, []);
    } else {
      assert.deepEqual(records.map(record => record.entry.item.id), ["slow", "fast"]);
      assert.equal(view.result.loaded, 2);
      assert.equal(view.result.total, 3);
      assert.ok(view.result.details.some(detail => /vectors\/missing: Source unavailable/.test(detail)));
      timers.runOnly();
      const remembered = JSON.parse(storage.serialized);
      assert.deepEqual(remembered.viewport, position);
      assert.equal(remembered.basemap, background);
      assert.deepEqual(remembered.mapLegend, legend);
      assert.deepEqual(remembered.layers.map(layer => layer.catalogItem.id), ["slow", "missing", "fast"]);
      assert.equal(remembered.layers[1].opacity, saved.layers[1].opacity);
      assert.deepEqual(remembered.layers[1].style, saved.layers[1].style);
      records.length = 0;
      catalogRecovered = true;
      await controller.restoreStartupView();
      assert.deepEqual(records.map(record => record.entry.item.id), ["slow", "missing", "fast"]);
      assert.equal(records[1].entry.opacity, saved.layers[1].opacity);
    }
    assert.equal(storage.clears, 0);
    controller.destroy();
  });
}

test("destroyed startup cannot prepare or commit layers after composition becomes ready", async t => {
  for (const shared of [false, true]) {
    await t.test(shared ? "shared" : "private", async () => {
      const saved = { ...emptySavedMap(10, 20, 6), layers: [{
        catalogItem: { collection: "vectors", id: "waiting" },
        visible: true, opacity: 1, style: { kind: "vector", definition: {} },
      }] };
      const storage = createStorage(serializeSavedMapView(saved));
      let finishReadiness;
      const pendingReadiness = new Promise(resolve => { finishReadiness = resolve; });
      let markRestoreStarted;
      const restoreStarted = new Promise(resolve => { markRestoreStarted = resolve; });
      const positions = [];
      const requested = [];
      const readinessCurrent = [];
      let cleared = 0;
      const view = createView();
      const controller = createController({ view, storage, ...(shared ? createNamedMapFixture(saved).viewer : {}),
        beforeRestore: async isCurrent => {
          readinessCurrent.push(isCurrent()); markRestoreStarted(); await pendingReadiness;
          readinessCurrent.push(isCurrent());
        },
        viewport: { restore: value => positions.push(value) },
        catalogItems: { get(identity) { requested.push(identity); return identity; } },
        catalogVisualization: { clear() { cleared++; } },
        mapLayers: { retainedRecords: [], commitStaged() { assert.fail("Stale startup must not commit layers"); } },
      });
      const restoring = controller.restoreStartupView();
      await restoreStarted;
      assert.deepEqual(positions, shared ? [] : [saved.viewport]);
      assert.equal(cleared, 1, "clear at the explicit restore request, before waiting");
      controller.destroy();
      finishReadiness();
      await restoring;
      assert.deepEqual(positions, shared ? [] : [saved.viewport]);
      assert.equal(cleared, 1, "never clear again after waiting");
      assert.deepEqual(requested, [], "stale startup must not prepare layers");
      assert.deepEqual(readinessCurrent, [true, false], "composition can stop stale cleanup after awaiting readiness");
      assert.deepEqual(storage.writes, []);
      assert.equal(storage.clears, 0);
      assert.equal(view.error, null);
    });
  }
});

test("startup without a remembered view leaves readiness and current appearance alone", async () => {
  const storage = createStorage();
  const view = createView();
  const controller = createController({ view, storage,
    beforeRestore() { assert.fail("No saved view needs a layer restoration"); },
    viewport: { restore() { assert.fail("Keep the current viewport"); } },
    catalogVisualization: { clear() { assert.fail("Keep the current map"); } },
    mapLayers: { retainedRecords: [] },
  });
  await controller.restoreStartupView();
  assert.equal(storage.reads, 1);
  assert.deepEqual(view.busy, []);
  assert.deepEqual(storage.writes, []);
  controller.destroy();
});

test("startup discards corrupt remembered content without blocking the map", async () => {
  const storage = createStorage("not valid saved-map JSON");
  let clearedMap = false;
  const view = createView();
  const controller = createController({
    view,
    viewport: {},
    mapLayers: { retainedRecords: [] },
    catalogVisualization: { clear: () => { clearedMap = true; } },
    catalogItems: {},
    viewerVersion: "0.2.0",
    viewerOrigin: "https://viewer.example",
    storage,
  });

  await controller.restoreStartupView();

  assert.equal(storage.clears, 1);
  assert.equal(clearedMap, false);
  assert.equal(view.error, null);
  assert.deepEqual(view.busy, []);
});

test("remembered map persistence coalesces complete validated snapshots", async () => {
  const item = { collection: "vectors", id: "roads" };
  const record = {
    entry: { item, isCustom: false, visible: false, opacity: 0.35, label: "Workshop roads", customName: "Workshop roads" },
    adapter: {
      exportSavedState: () => ({ kind: "vector", definition: { width: 4 } }),
    },
  };
  const storage = createStorage();
  const timers = createTimers();
  const controller = createController({
    view: createView(),
    viewport: { snapshot: () => ({
      center: { latitude: 8, longitude: 9 }, zoom: 5,
    }) },
    mapLayers: { retainedRecords: [record] },
    catalogVisualization: {},
    catalogItems: {},
    viewerVersion: "0.2.0",
    viewerOrigin: "https://viewer.example",
    storage,
    clock: () => new Date("2026-09-01T12:00:00Z"),
    setTimer: timers.setTimer.bind(timers),
    clearTimer: timers.clearTimer.bind(timers),
  });

  controller.scheduleRemember();
  controller.scheduleRemember();

  assert.equal(timers.scheduled.size, 1);
  assert.equal([...timers.scheduled.values()][0].delay, 350);
  timers.runOnly();
  await flushAsyncWork();

  assert.equal(storage.writes.length, 1);
  const remembered = JSON.parse(storage.writes[0]);
  assert.deepEqual(remembered.viewport, {
    center: { latitude: 8, longitude: 9 }, zoom: 5,
  });
  assert.deepEqual(remembered.layers, [{
    catalogItem: item,
    isCustom: false,
    visible: false,
    opacity: 0.35,
    customName: "Workshop roads",
    style: { kind: "vector", definition: { width: 4 } },
  }]);
  assert.deepEqual(Object.keys(remembered).sort(), [
    "basemap", "createdAt", "format", "layers", "schemaVersion", "viewer", "viewport",
  ]);
});

test("remembered private raster copies reopen in order and expire only when reset becomes final", async () => {
  const storage = createStorage(), timers = createTimers(), view = createView();
  const initial = emptySavedMap(0, 0, 2);
  const style = {kind: "raster", appearanceVersion: 1, mode: "continuous",
    continuous: {definition: {...DEFAULT_RASTER_STYLE}, paletteName: "custom", styleWasEdited: true}, categorical: null};
  const originals = ["heat", "observation", "summary"].map((kind, index) => ({
    entry: {key: kind, item: null, customName: "Rain " + kind, isCustom: true, visible: index === 1,
      opacity: 0.5, legendIncluded: index !== 2},
    adapter: {exportSavedState: () => style},
    pin: {pinId: String(index + 1).repeat(32), shared: false, metadata: {kind}},
  }));
  const records = [...originals], restored = [], expired = [];
  const options = {view, storage, initialViewport: initial.viewport, viewerVersion: "1", viewerOrigin: initial.viewer.origin,
    viewport: {snapshot: () => initial.viewport, restore() {}},
    catalogVisualization: {clear() { records.length = 0; }},
    mapLayers: {retainedRecords: records, commitStaged(staged) { records.push(...staged.map(value => value.record)); },
      setCustomLayer() {}, setLegendIncluded() {}},
    pinForRecord: record => record.pin, removePin: id => expired.push(id),
    restorePin: async layer => {
      restored.push(layer);
      const original = originals.find(record => record.pin.pinId === layer.pinId);
      return {record: original};
    },
    setTimer: timers.setTimer.bind(timers), clearTimer: timers.clearTimer.bind(timers)};
  const first = createController(options);
  first.scheduleRemember();
  first.flushWorkspace(true);
  assert.equal(timers.scheduled.size, 0);
  first.destroy();
  const reopened = createController(options);
  await reopened.restoreStartupView();
  assert.deepEqual(restored, originals.map(({entry, pin}) => ({pinId: pin.pinId, customName: entry.customName,
    visible: entry.visible, opacity: 0.5, isCustom: true, style, ...(entry.legendIncluded ? {} : {legendIncluded: false})})));
  await reopened.resetView();
  reopened.flushWorkspace(false);
  assert.deepEqual(JSON.parse(storage.read()).layers, []);
  await reopened.undoReset();
  assert.deepEqual(expired, []);
  assert.deepEqual(JSON.parse(storage.read()).layers, restored.slice(0, 3));
  await reopened.resetView();
  records.push({...originals[0], pin: {...originals[0].pin, pinId: "f".repeat(32)}});
  reopened.scheduleRemember();
  assert.deepEqual(expired, originals.map(({pin}) => pin.pinId));
  await reopened.resetView();
  reopened.flushWorkspace(true);
  reopened.destroy();
  assert.deepEqual(expired, [...originals.map(({pin}) => pin.pinId), "f".repeat(32)]);
});

test("unavailable workspace layers stay out of publication and can be removed separately", async () => {
  const view = createView(), timers = createTimers(), initial = emptySavedMap(0, 0, 2);
  const style = {kind: "raster", appearanceVersion: 1, mode: "continuous",
    continuous: {definition: {...DEFAULT_RASTER_STYLE}, paletteName: "custom", styleWasEdited: true}, categorical: null};
  const layers = ["a", "b"].map(id => ({pinId: id.repeat(32), visible: false, opacity: 0.4, isCustom: true, style}));
  layers.push({catalogItem: {collection: "rasters", id: "elevation"}, visible: true, opacity: 1, style},
    {...drawingDefinition("Reserve survey"), workspaceBinding: "survey:area"});
  const storage = createStorage(serializeSavedMapView({...initial, layers}));
  const records = [], removed = [], reviewed = [];
  view.showPublicationForm = (_models, _choices, _drawings, _target, unavailable) => { view.omitted = unavailable; };
  const controller = createController({view, storage, viewerVersion: "1", viewerOrigin: initial.viewer.origin,
    viewport: {snapshot: () => initial.viewport, restore() {}}, catalogVisualization: {clear() {}},
    catalogItems: {async get() { throw new Error("Catalog temporarily unavailable"); }},
    stageDrawing: async () => { throw new Error("Drawing temporarily unavailable"); },
    mapLayers: {retainedRecords: records, commitStaged(staged) { records.push(...staged.map(value => value.record)); },
      setCustomLayer() {}, setLegendIncluded() {}},
    pinForRecord: record => record.pin, removePin: id => removed.push(id),
    restorePin: async layer => {
      if (layer.pinId === layers[0].pinId) throw new Error("Access denied");
      return {record: {pin: {pinId: layer.pinId, shared: false, metadata: {name: "Rain", detail: "July"}},
        entry: {key: "rain", item: null, isCustom: true, visible: false, opacity: 0.4}, adapter: {exportSavedState: () => style}}};
    },
    publicationApi: {review: async snapshot => { reviewed.push(snapshot.layers); return {datasets: []}; },
      create: async candidate => candidate},
    setTimer: timers.setTimer.bind(timers), clearTimer: timers.clearTimer.bind(timers)});
  await controller.restoreStartupView();
  timers.runOnly();
  assert.equal(view.result.loaded, 1);
  assert.deepEqual(JSON.parse(storage.read()).layers, layers);
  await controller.openPublicationDialog();
  await controller.publishMap({title: "Rain", slug: "rain", selectedLayers: [layers[0].pinId, layers[1].pinId]});
  assert.deepEqual(reviewed, [[{...layers[1], visible: true}]]);
  assert.deepEqual(view.omitted, ["Saved raster", "elevation", "Reserve survey"]);
  controller.removeUnavailableLayer(0);
  timers.runOnly();
  assert.deepEqual(removed, [layers[0].pinId]);
  assert.deepEqual(JSON.parse(storage.read()).layers, layers.slice(1));
  controller.destroy();
});

test("reset undo remembers a restored private raster and reports an expired copy", async () => {
  const storage = createStorage(), view = createView(), timers = createTimers();
  const initial = emptySavedMap(0, 0, 2);
  const style = {kind: "raster", appearanceVersion: 1, mode: "continuous",
    continuous: {definition: {...DEFAULT_RASTER_STYLE}, paletteName: "custom", styleWasEdited: true}, categorical: null};
  const pin = {pinId: "a".repeat(32), shared: false, metadata: {name: "Rainfall", detail: "July"}};
  const record = {pin, entry: {key: "rain", item: null, customName: "Summer rain", isCustom: true, visible: false, opacity: 0.4},
    adapter: {exportSavedState: () => style}};
  const records = [record], restored = [];
  let expired = false;
  const controller = createController({view, storage, initialViewport: initial.viewport,
    viewerVersion: "1", viewerOrigin: initial.viewer.origin,
    viewport: {snapshot: () => initial.viewport, restore() {}},
    catalogVisualization: {clear() { records.length = 0; }},
    mapLayers: {retainedRecords: records, commitStaged(staged) { records.push(...staged.map(value => value.record)); },
      setCustomLayer() {}, setLegendIncluded() {}},
    pinForRecord: candidate => candidate.pin,
    restorePin: async (layer, isCurrent) => {
      if (expired) throw new Error("This pin has expired.");
      assert.equal(isCurrent(), true);
      restored.push(layer);
      return {record};
    },
    setTimer: timers.setTimer.bind(timers), clearTimer: timers.clearTimer.bind(timers),
  });
  await controller.resetView();
  assert.equal(records.length, 0);
  await controller.undoReset();
  assert.deepEqual(restored, [{pinId: pin.pinId, customName: "Summer rain", isCustom: true, visible: false, opacity: 0.4, style}]);
  assert.equal(records.length, 1);
  timers.runOnly();
  assert.deepEqual(JSON.parse(storage.read()).layers, restored);
  expired = true;
  await controller.resetView();
  await controller.undoReset();
  assert.equal(records.length, 0);
  assert.match(view.result.details.join(" "), /expired/);
  timers.runOnly();
  assert.ok(storage.writes.length >= 4);
  assert.deepEqual(JSON.parse(storage.read()).layers, []);
  controller.destroy();
});

test("reset and one-step undo reuse complete validated restore documents", async () => {
  const initialViewport = {
    center: { latitude: 0, longitude: 0 }, zoom: 2,
  };
  const workingViewport = {
    center: { latitude: 12, longitude: 13 }, zoom: 7,
  };
  const item = { collection: "vectors", id: "roads" };
  const style = { kind: "vector", definition: { width: 3 } };
  const originalRecord = {
    entry: { item, isCustom: true, visible: true, opacity: 0.6, label: "Roads" },
    adapter: { exportSavedState: () => style },
  };
  let currentViewport = workingViewport;
  const calls = [];
  const mapLayers = {
    retainedRecords: [originalRecord],
    setLegendIncluded(key, value) { this.retainedRecords.find(record => record.entry.key === key).entry.legendIncluded = value; },
    commitStaged(staged) {
      this.retainedRecords = staged.map(({ record }) => record);
      // Replacing the empty state with a layer changes the center of the uncovered map.
      if (staged.length) {
        const { center, zoom } = currentViewport;
        currentViewport = { center: { ...center, latitude: center.latitude + 0.85 }, zoom };
      }
      calls.push(["commit", this.retainedRecords.map(({ entry }) => entry.item.id)]);
    },
  };
  const catalogVisualization = {
    clear() { mapLayers.retainedRecords = []; },
    prepare: async (catalogItem) => catalogItem,
    async stage(catalogItem, presentation) {
      const restoredRecord = {
        entry: {
          item: catalogItem,
          label: "Roads",
          ...presentation,
        },
        adapter: {
          exportSavedState: () => style,
          applySavedState(_record, restoredStyle) {
            calls.push(["style", restoredStyle]);
          },
        },
      };
      return {
        key: presentation.key,
        record: restoredRecord,
        layer: {},
      };
    },
  };
  const view = createView();
  const savedMap = emptySavedMap(1, 2, 3);
  const storage = createStorage();
  const timers = createTimers();
  const drawingActions = [];
  /** Simulate the center shift when the drawing warning changes the panel height.
   * @param {boolean} available Whether the footer offers Undo reset.
   * @param {boolean} [hasDrawings=false] Whether the deletion warning is visible.
   * @return {void}
   */
  view.setResetUndoAvailable = (available, hasDrawings = false) => {
    view.undoVisible = available;
    const {center, zoom} = currentViewport;
    currentViewport = {center: {...center, latitude: center.latitude + (hasDrawings ? 0.5 : -0.5)}, zoom};
  };
  const controller = createController({
    view,
    resetPersonalDrawings: async () => {
      drawingActions.push("reset");
      return {
        restore: async () => { drawingActions.push("restore"); },
        discard: () => { drawingActions.push("discard"); },
      };
    },
    viewport: {
      snapshot: () => currentViewport,
      restore(viewport) {
        currentViewport = viewport;
        calls.push(["viewport", viewport]);
      },
    },
    mapLayers,
    catalogVisualization,
    catalogItems: { get: async (identity) => ({ ...identity }) },
    viewerVersion: "0.2.0",
    viewerOrigin: "https://viewer.example",
    storage,
    initialViewport,
    clock: () => new Date("2026-09-01T12:00:00Z"),
    setTimer: timers.setTimer.bind(timers),
    clearTimer: timers.clearTimer.bind(timers),
  });

  for (const incompatible of [{...savedMap, schemaVersion: 3}, {...savedMap, layers: [{obsoleteSettings: true}]}]) {
    const original = JSON.stringify(incompatible);
    storage.serialized = original;
    controller.scheduleRemember();
    await controller.restoreStartupView("");
    assert.match(view.error.message, /Reset map/);
    controller.scheduleRemember();
    assert.equal(timers.scheduled.size, 0);
    assert.equal(storage.serialized, original);
  }
  await controller.resetView();

  assert.deepEqual(currentViewport, initialViewport);
  assert.deepEqual(mapLayers.retainedRecords, []);
  assert.deepEqual(drawingActions, ["reset"]);
  assert.equal(view.undoVisible, true);
  assert.deepEqual(JSON.parse(storage.serialized).layers, []);

  controller.scheduleRemember();
  timers.runOnly();
  await flushAsyncWork();

  assert.equal(
    view.undoVisible,
    true,
    "programmatic restore events must not consume reset undo",
  );

  view.handlers.onResetOrUndo();
  await flushAsyncWork();

  assert.deepEqual(currentViewport, workingViewport);
  assert.deepEqual(drawingActions, ["reset", "restore"]);
  assert.deepEqual(
    mapLayers.retainedRecords.map(({ entry }) => entry.item),
    [item],
  );
  assert.deepEqual(calls.filter(([kind]) => kind === "style"), [
    ["style", style],
  ]);
  assert.equal(view.undoVisible, false);
  assert.deepEqual(JSON.parse(storage.serialized).layers[0], {
    catalogItem: item,
    isCustom: true,
    visible: true,
    opacity: 0.6,
    style,
  });

  await controller.resetView();
  currentViewport = {
    center: { latitude: 1, longitude: 1 }, zoom: 3,
  };
  controller.scheduleRemember();
  timers.runOnly();
  await flushAsyncWork();

  assert.equal(
    view.undoVisible,
    true,
    "reset undo remains available until it is used or replaced",
  );

  mapLayers.retainedRecords.push(originalRecord);
  assert.deepEqual(drawingActions, ["reset", "restore", "reset"]);
  controller.scheduleRemember();
  assert.equal(view.undoVisible, false, "adding a layer immediately ends the previous reset");
  assert.deepEqual(drawingActions, ["reset", "restore", "reset", "discard"]);
  mapLayers.retainedRecords.pop();
  controller.scheduleRemember();
  await controller.undoReset();
  assert.deepEqual(mapLayers.retainedRecords, [], "removing that layer cannot revive the old map");
});

test("shared map links exclude private local annotation contents", async () => {
  const view = createView();
  const publication = createNamedMapFixture();
  const controller = createController({ ...publication.author, view,
    viewport: {snapshot: () => ({center: {latitude: 0, longitude: 0}, zoom: 4})},
    mapLayers: {retainedRecords: [{entry: {item: null, label: "Private workshop"},
      adapter: {exportSavedState() {throw new Error("Local data must never be exported here");}}}]},
    catalogVisualization: {}, catalogItems: {}, viewerVersion: "0.5.0", viewerOrigin: "https://viewer.example",
  });
  const copied = await publication.publish(controller);
  assert.deepEqual(copied.layers, []);
});

test("upload references survive autosave and links with their field formats, appearance and map order", async () => {
  const upload = { uploadId: "11111111-1111-4111-8111-111111111111", customName: "Wetlands",
    visible: false, isCustom: true, opacity: 0.4, legendIncluded: false,
    style: { kind: "vector", definition: { fillColor: "#123456" } },
    filter: { enabled: true, match: "all", rules: [{ field: "label", operator: "eq", value: "Café wetlands" }] } };
  const fieldFormats = {wetland_area: {displayName: "Wetland area", format: "number", decimals: 2, unit: "ha"},
    name: {displayName: "Site name"}};
  const record = { fieldFormats, entry: { item: null, isCustom: true, key: `local:upload:${upload.uploadId}`, legendIncluded: false } };
  const storage = createStorage(), view = createView(), timers = createTimers();
  const saved = emptySavedMap(10, 20, 6);
  const publication = createNamedMapFixture();
  const controller = createController({ ...publication.author, view, storage,
    viewport: { snapshot: () => saved.viewport }, mapLayers: { retainedRecords: [record] },
    viewerVersion: "0.9.0", viewerOrigin: saved.viewer.origin,
    exportUpload: candidate => candidate === record ? upload : null,
    setTimer: timers.setTimer.bind(timers), clearTimer: timers.clearTimer.bind(timers),
  });
  controller.scheduleRemember();
  timers.runOnly();
  assert.deepEqual(JSON.parse(storage.serialized).layers, [{...upload, fieldFormats}]);
  const linked = await publication.publish(controller);
  assert.deepEqual(linked.layers, [{...upload, fieldFormats}]);
  controller.destroy();

  const restoredView = createView(), records = [], restored = [], order = [];
  const restarted = createController({ view: restoredView, storage,
    viewerVersion: "0.9.0", viewerOrigin: saved.viewer.origin,
    viewport: { restore() {} }, catalogVisualization: { clear() {} },
    mapLayers: { retainedRecords: records, commitStaged(_layers, {drawingOrder}) { order.push(drawingOrder); },
      getRecord: key => records.find(record => record.entry.key === key),
      setCustomLayer(key, value) { assert.equal(key, record.entry.key); record.entry.isCustom = value; },
      setLegendIncluded(key, included) { assert.equal(key, record.entry.key); assert.equal(included, false); } },
    restoreUpload: async (layer, isCurrent) => {
      assert.equal(isCurrent(), true); restored.push(layer); records.push({entry: {...record.entry}}); return record.entry.key;
    },
    setTimer: timers.setTimer.bind(timers), clearTimer: timers.clearTimer.bind(timers),
  });
  await restarted.restoreStartupView();
  assert.deepEqual(restored, [{...upload, fieldFormats}]);
  assert.deepEqual(records[0].fieldFormats, fieldFormats);
  assert.deepEqual(order, [[record.entry.key]]);
  assert.equal(restoredView.result, null, "successful private restoration stays quiet");
  restarted.destroy();
});

test("unavailable private uploads are explained after refresh and when opening links", async () => {
  const upload = { uploadId: "11111111-1111-4111-8111-111111111111", customName: "Wetlands",
    visible: true, opacity: 1, style: { kind: "vector", definition: {} } };
  const saved = { ...emptySavedMap(10, 20, 6), layers: [upload] };
  const serialized = serializeSavedMapView(saved);
  for (const useLink of [false, true]) {
    const view = createView(), timers = createTimers();
    let attempts = 0;
    const controller = createController({ view, storage: createStorage(serialized),
      ...(useLink ? createNamedMapFixture(saved).viewer : {}),
      viewerVersion: "0.9.0", viewerOrigin: saved.viewer.origin,
      viewport: { restore() {} }, catalogVisualization: { clear() {} },
      mapLayers: { retainedRecords: [], commitStaged() {} },
      restoreUpload: async () => { attempts += 1; throw new Error("This upload is unavailable. Open it in the browser that uploaded it; it may have been deleted."); },
      setTimer: timers.setTimer.bind(timers), clearTimer: timers.clearTimer.bind(timers),
    });
    await controller.restoreStartupView();
    assert.equal(attempts, 1);
    assert.equal(view.result.loaded, 0);
    assert.equal(view.result.total, 1);
    assert.match(view.result.details[0], /Wetlands:.*browser that uploaded it/);
    controller.viewerOrigin = "https://different-site.example";
    await controller.restoreStartupView();
    assert.equal(attempts, 1, "foreign upload identifiers never reach local source access");
    assert.match(view.result.details[0], /original EOLab site/);
    controller.destroy();
  }
});

test("removing a restored upload while another layer loads does not discard the saved map", async () => {
  const upload = { uploadId: "11111111-1111-4111-8111-111111111111", customName: "Wetlands",
    visible: true, opacity: 1, style: { kind: "vector", definition: {} } };
  const later = { ...upload, uploadId: "22222222-2222-4222-8222-222222222222", customName: "Forest" };
  const saved = { ...emptySavedMap(10, 20, 6), layers: [upload, later] };
  const records = [], ordered = [], view = createView(), timers = createTimers();
  const storage = createStorage(serializeSavedMapView(saved));
  let finishLater;
  const waiting = new Promise(resolve => { finishLater = resolve; });
  const controller = createController({ view, storage,
    viewerVersion: "0.9.0", viewerOrigin: saved.viewer.origin,
    viewport: { restore() {} }, catalogVisualization: { clear() {} },
    mapLayers: { retainedRecords: records, commitStaged(_layers, {drawingOrder}) { ordered.push(drawingOrder); },
      setLegendIncluded(key) { assert.ok(records.some(record => record.entry.key === key), "only retained layers receive legend changes"); } },
    restoreUpload: async layer => {
      if (layer.uploadId === later.uploadId) await waiting;
      const key = `local:upload:${layer.uploadId}`;
      records.push({ entry: { key, item: null } });
      return key;
    },
    setTimer: timers.setTimer.bind(timers), clearTimer: timers.clearTimer.bind(timers),
  });
  const restoring = controller.restoreStartupView();
  await flushAsyncWork();
  assert.equal(records.length, 1);
  records.length = 0;
  finishLater();
  await restoring;
  assert.equal(storage.clears, 0);
  assert.equal(view.result.loaded, 1);
  assert.equal(view.result.total, 2);
  assert.match(view.result.details[0], /Wetlands was removed from the map/);
  assert.deepEqual(ordered, [[`local:upload:${later.uploadId}`]]);
  controller.destroy();
});

test("undoing Reset explains an upload deleted after the reset", async () => {
  const upload = { uploadId: "11111111-1111-4111-8111-111111111111", customName: "Wetlands",
    visible: true, opacity: 1, style: { kind: "vector", definition: {} } };
  const saved = emptySavedMap(10, 20, 6), view = createView(), timers = createTimers();
  const records = [{ entry: { key: `local:upload:${upload.uploadId}`, item: null, isCustom: true } }];
  const controller = createController({ view, storage: createStorage(), initialViewport: saved.viewport,
    viewerVersion: "0.9.0", viewerOrigin: saved.viewer.origin,
    viewport: { snapshot: () => saved.viewport, restore() {} },
    catalogVisualization: { clear() {} }, beforeRestore() { records.length = 0; },
    mapLayers: { retainedRecords: records, commitStaged() {} }, exportUpload: () => upload,
    restoreUpload: async () => { throw new Error("This private upload was deleted."); },
    setTimer: timers.setTimer.bind(timers), clearTimer: timers.clearTimer.bind(timers),
  });
  await controller.resetView();
  assert.equal(view.undoVisible, true);
  await controller.undoReset();
  assert.equal(view.undoVisible, false);
  assert.equal(view.result.loaded, 0);
  assert.equal(view.result.total, 1);
  assert.match(view.result.details[0], /Wetlands:.*deleted/);
  controller.destroy();
});


test("temporal views restore independently in mixed map order and retain unavailable selections", async () => {
  const style = { kind: "raster", appearanceVersion: 1, mode: "continuous",
    continuous: { definition: { ...DEFAULT_RASTER_STYLE }, paletteName: "custom", styleWasEdited: true },
    categorical: null };
  const temporal = { temporalSource: { collectionId: "eolab-temporal-datasets", itemId: "era5",
    variable: "air_temperature", time: "2020-01-15T12:00:00.000Z" },
    customName: "First", visible: true, isCustom: false, opacity: 0.6, legendIncluded: false, style };
  const catalog = { catalogItem: { collection: "vectors", id: "roads" }, visible: false,
    opacity: 0.8, isCustom: false, style: { kind: "vector", definition: {} } };
  const saved = { ...emptySavedMap(10, 20, 6), layers: [temporal, catalog,
    { ...structuredClone(temporal), customName: "Second", isCustom: true, opacity: 0.3 }] };
  const records = [], view = createView(), order = [];
  const publication = createNamedMapFixture(saved);
  const controller = createController({ ...publication.editor, view,
    viewerVersion: "0.9.0", viewerOrigin: saved.viewer.origin,
    viewport: { snapshot: () => saved.viewport, restore() {} },
    mapLayers: { retainedRecords: records,
      setCustomLayer(key, value) { records.find(record => record.entry.key === key).entry.isCustom = value; },
      commitStaged(staged, {drawingOrder}) {
        records.push(...staged.map(value => value.record));
        order.push(drawingOrder);
        records.sort((a, b) => drawingOrder.indexOf(a.entry.key) - drawingOrder.indexOf(b.entry.key));
      },
      setLegendIncluded(key, value) { records.find(record => record.entry.key === key).entry.legendIncluded = value; } },
    catalogItems: { get: async identity => identity },
    catalogVisualization: { clear() { records.length = 0; }, prepare: async item => item,
      stage: async (item, presentation) => ({ record: { entry: { item, ...presentation },
        adapter: { applySavedState() {}, exportSavedState: () => catalog.style } } }) },
    exportTemporal: record => record.savedTemporal ?? null,
    restoreTemporal: async (layer, isCurrent) => {
      assert.equal(isCurrent(), true);
      const key = `local:temporal:${layer.customName}`;
      records.push({ entry: { key, item: null, isCustom: false }, savedTemporal: layer,
        error: layer.customName === "Second" ? "This observation is unavailable." : null });
      return key;
    },
  });
  await controller.restoreStartupView();
  assert.equal(view.result.loaded, 3);
  assert.deepEqual(order, [["local:temporal:First", records[1].entry.key, "local:temporal:Second"]]);
  assert.match(records[2].error, /unavailable/);
  assert.deepEqual(records.map(record => record.entry.isCustom), [false, false, true]);
  const copied = await publication.saveEdits(controller);
  assert.deepEqual(copied.layers, saved.layers);
  controller.destroy();
});

test("superseded temporal restoration cannot add a late row or commit its saved view", async () => {
  const view = createView();
  let begin, release;
  const started = new Promise(resolve => { begin = resolve; });
  const waiting = new Promise(resolve => { release = resolve; });
  const saved = { ...emptySavedMap(0, 0, 3), layers: [{
    temporalSource: { collectionId: "eolab-temporal-datasets", itemId: "era5",
      variable: "air_temperature", time: "2020-01-15T12:00:00.000Z" },
    visible: true, opacity: 1,
    style: { kind: "raster", appearanceVersion: 1, mode: "continuous",
      continuous: { definition: { ...DEFAULT_RASTER_STYLE }, paletteName: "custom", styleWasEdited: true },
      categorical: null },
  }] };
  const publication = createNamedMapFixture(saved);
  const controller = createController({ ...publication.viewer, view,
    viewerVersion: "0.9.0", viewerOrigin: saved.viewer.origin,
    viewport: { restore: () => assert.fail("superseded viewport restored") },
    catalogVisualization: { clear() {} },
    mapLayers: { retainedRecords: [], commitStaged() { assert.fail("superseded view committed"); } },
    restoreTemporal: async (_layer, isCurrent) => {
      begin(); await waiting;
      assert.equal(isCurrent(), false);
      return null;
    },
  });
  const opening = controller.restoreStartupView();
  await started;
  controller.destroy(); release(); await opening;
  assert.equal(view.result, null);
});

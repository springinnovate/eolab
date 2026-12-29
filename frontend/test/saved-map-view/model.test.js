import assert from "node:assert/strict";
import test from "node:test";
import { resolveVisitorControls, visitorControlChoices, visitorInitialPanels } from "../../src/visitor-controls.js";
import { readFileSync } from "node:fs";
import { DEFAULT_RASTER_STYLE } from "../../src/raster/style.js";

test("version five shares drawing view definitions with the server without copying source data", () => {
  const fixture = JSON.parse(readFileSync(new URL("../../../tests/fixtures/saved-map-v5.json", import.meta.url), "utf8"));
  assert.deepEqual(parseSavedMapView(JSON.stringify(fixture)), fixture);
  assert.deepEqual(parseSavedMapView(serializeSavedMapView(createSavedMapView(fixture))), fixture);
  for (const schemaVersion of [1, 2, 3, 4, 6]) {
    const view = {...fixture, schemaVersion, layers: []};
    if (schemaVersion < 3) delete view.basemap;
    assert.throws(() => parseSavedMapView(JSON.stringify(view)), /version|schema/i);
  }
  assert.equal(fixture.layers[1].drawingLayerId, fixture.layers[2].drawingLayerId);
  for (const mutate of [
    value => { value.layers[1].drawingLayerId = "../drawing"; },
    value => { value.layers[1].isCustom = false; },
    value => { value.layers[1].customName = " "; },
    value => { value.layers[1].legendIncluded = "false"; },
    value => { value.layers[1].appearance.color = "red"; },
    value => { value.layers[1].appearance.weight = 11; },
    value => { value.layers[1].appearance.labels = "true"; },
    value => { value.layers[1].filter = []; },
    value => { value.layers[1].filter = {excess: "x".repeat(8192)}; },
    ...["features", "geometry", "credential", "revision", "canEdit", "browserHash", "catalogItem", "uploadId", "workspaceBinding"]
      .map(field => value => { value.layers[1][field] = "not part of a portable drawing"; }),
  ]) {
    const invalid = structuredClone(fixture); mutate(invalid);
    assert.throws(() => parseSavedMapView(JSON.stringify(invalid)));
  }
  const renamed = structuredClone(fixture); renamed.layers[1].customName = "  Priority drawing  ";
  assert.equal(createSavedMapView(renamed).layers[1].customName, "Priority drawing");
  renamed.layers[1].customName = null;
  assert.equal(createSavedMapView(renamed).layers[1].customName, null);
});

test("saved maps round-trip calculated vectors, raster uploads and run results without values or credentials", () => {
  const fields = [{version: 1, name: "Density", expression: "'Population' / 'Area km2'", numericText: false}];
  const presentation = {isCustom: true, visible: true, opacity: 1, calculatedFields: fields,
    fieldFormats: {Density: {displayName: "Population density", format: "number", decimals: 1, unit: "people/km²"},
      name: {displayName: "Site name"}},
    style: {kind: "vector", definition: {graduated: {field: "Density"}}},
    filter: {enabled: true, match: "all", rules: [{field: "Density", operator: "gt", value: 2}]}};
  const view = createSavedMapView({...savedMapCandidate(), layers: [
    {...presentation, catalogItem: {collection: "vectors", id: "regions"}},
    {...presentation, runArtifact: {jobId: "a".repeat(32), artifactId: "b".repeat(32), layerName: "results"}},
    {...presentation, uploadId: "11111111-1111-4111-8111-111111111111"},
    {uploadId: "22222222-2222-4222-8222-222222222222", visible: false, opacity: 0.5,
      style: savedMapCandidate().layers[0].style},
    {runArtifact: {jobId: "a".repeat(32), artifactId: "c".repeat(32)}, resultName: "March rainfall", visible: true, opacity: 0.6,
      style: savedMapCandidate().layers[0].style},
    {runArtifact: {jobId: "a".repeat(32), artifactId: "d".repeat(32)}, visible: false, opacity: 1,
      style: {kind: "vector", definition: {fillColor: "#123456"}}},
  ]});
  assert.deepEqual(parseSavedMapView(serializeSavedMapView(view)), view);
  for (const mutate of [
    value => { value.layers[0].calculatedFields[0].values = [1, 2]; },
    value => { value.layers[0].calculatedFields[0].numericText = "true"; },
    value => { value.layers[0].calculatedFields.push({...fields[0]}); },
    value => { value.layers[1].runArtifact.path = "private/file.gpkg"; },
    value => { value.layers[0].fieldFormats.Density.decimals = -1; },
    value => { value.layers[0].fieldFormats.Density.currency = "USD"; },
    ...[null, "", " ", " Site name ", "line\nbreak", "tab\tname", "x".repeat(161), 123]
      .map(displayName => value => { value.layers[0].fieldFormats.name.displayName = displayName; }),
    value => { value.layers[0].fieldFormats.name.format = null; },
    value => { value.layers[0].fieldFormats.name.decimals = 2; },
    value => { value.layers[0].fieldFormats.name.unit = "ha"; },
    value => { value.layers[0].fieldFormats.name = {}; },
    value => { value.layers[1].fieldFormats.Density.unit = null; },
    value => { value.layers[2].fieldFormats = null; },
    value => { value.layers[3].fieldFormats = {cost: {format: "currency", currency: "USD"}}; },
    value => { value.layers[1].runArtifact.jobId = "../private"; },
    value => { value.layers[4].runArtifact.path = "private/file.tif"; },
    value => { value.layers[4].resultName = "  "; },
    value => { value.layers[1].resultName = "Private result"; },
    value => { value.layers[0].resultName = "Catalog result"; },
    value => { value.layers[4].runArtifact.artifactId = "../private"; },
    value => { value.layers[4].runArtifact.layerName = "results"; },
    value => { value.layers[4].filter = presentation.filter; },
    value => { value.layers[5].calculatedFields = fields; },
    value => { value.layers[5].runArtifact.geometry = {}; },
  ]) {
    const invalid = structuredClone(view); mutate(invalid);
    assert.throws(() => parseSavedMapView(JSON.stringify(invalid)));
  }
  for (const layer of view.layers.slice(0, 3)) {
    const raster = structuredClone(layer);
    raster.style = savedMapCandidate().layers[0].style;
    assert.throws(() => createSavedMapView({...savedMapCandidate(), layers: [raster]}), /require a vector style/);
  }
});

test("shared maps accept only portable annotation references", () => {
  const fixture = JSON.parse(readFileSync(new URL("../../../tests/fixtures/saved-map-shared.json", import.meta.url), "utf8"));
  assert.deepEqual(parseSavedMapView(JSON.stringify(fixture)), fixture);
  for (const field of ["features", "credential", "contributorId", "browserHash", "collection"]) {
    const candidate = structuredClone(fixture);
    candidate.layers[0].sharedAnnotation[field] = "must not be exported";
    assert.throws(() => parseSavedMapView(JSON.stringify(candidate)), /unsupported fields/);
  }
  for (const notes of [false, true]) {
    const candidate = structuredClone(fixture);
    candidate.schemaVersion = 5;
    candidate.basemap = "none";
    candidate.layers[0].appearance.notes = notes;
    assert.throws(() => parseSavedMapView(JSON.stringify(candidate)), /unsupported fields/);
  }
  fixture.layers.push(structuredClone(fixture.layers[0]));
  assert.throws(() => parseSavedMapView(JSON.stringify(fixture)), /repeat/);
});

import {
  createSavedMapView,
  MAX_SAVED_MAP_VIEW_BYTES,
  parseSavedMapView,
  serializeSavedMapView,
} from "../../src/saved-map-view/model.js";

test("private upload references preserve appearance without accepting data or credentials", () => {
  const candidate = createSavedMapView({ ...savedMapCandidate(), layers: [{
    uploadId: "11111111-1111-4111-8111-111111111111", customName: "Wetlands",
    visible: false, opacity: 0.4, legendIncluded: false,
    style: { kind: "vector", definition: { fillColor: "#123456" } },
    filter: { enabled: true, match: "all", rules: [{ field: "label", operator: "eq", value: "Café wetlands" }] },
  }] });
  assert.deepEqual(parseSavedMapView(serializeSavedMapView(candidate)), candidate);
  for (const field of ["catalogItem", "sourcePath", "fields", "features", "browserHash", "publication"]) {
    const invalid = structuredClone(candidate);
    invalid.layers[0][field] = "not part of a map reference";
    assert.throws(() => parseSavedMapView(JSON.stringify(invalid)), /unsupported fields/);
  }
  const duplicate = structuredClone(candidate);
  duplicate.layers.push(structuredClone(duplicate.layers[0]));
  duplicate.layers[1].customName = "Another wetlands view";
  duplicate.layers[1].isDuplicate = true;
  duplicate.layers[1].style.definition.fillColor = "#abcdef";
  assert.deepEqual(parseSavedMapView(JSON.stringify(duplicate)), duplicate);
  const invalidId = structuredClone(candidate);
  invalidId.layers[0].uploadId = "../private.gpkg";
  assert.throws(() => parseSavedMapView(JSON.stringify(invalidId)), /identifier/);
  const raster = structuredClone(candidate);
  raster.layers[0].style = savedMapCandidate().layers[0].style;
  assert.throws(() => parseSavedMapView(JSON.stringify(raster)), /cannot have polygon filters/);
  delete raster.layers[0].filter;
  assert.deepEqual(parseSavedMapView(JSON.stringify(raster)), raster);
  raster.layers[0].isDuplicate = true;
  assert.throws(() => parseSavedMapView(JSON.stringify(raster)), /duplicated vector view/);
  delete raster.layers[0].isDuplicate;
  raster.layers[0].calculatedFields = [{version: 1, name: "Weight", expression: "2", numericText: false}];
  assert.throws(() => parseSavedMapView(JSON.stringify(raster)), /require a vector style/);
});

test("saved map serialization preserves vector CSV rules as an opaque owner definition", async () => {
  const { parseCategoricalVectorCsv } = await import("../../src/vector/categorical-csv.js");
  const { normalizeVectorStyle } = await import("../../src/vector/style.js");
  const categorical = parseCategoricalVectorCsv("value,label,color,opacity\n01,Wetland,#0000ff,0.25\nA,Hidden,#00ff00,0", { name: "class", type: "str" }, { otherColor: "#abcdef", missingColor: "#112233" });
  const definition = normalizeVectorStyle({ geometryKind: "polygon", fillColor: "#ffffff", fillOpacity: 0.4,
    strokeColor: "#123456", strokeOpacity: 0.8, strokeWidth: 2, categorical });
  const candidate = savedMapCandidate();
  candidate.layers[0].catalogItem = { collection: "vectors", id: "landcover" };
  candidate.layers[0].style = { kind: "vector", definition };
  const restored = parseSavedMapView(serializeSavedMapView(createSavedMapView(candidate)));
  assert.deepEqual(normalizeVectorStyle(restored.layers[0].style.definition), definition);
  assert.deepEqual(restored.layers[0].catalogItem, candidate.layers[0].catalogItem);
});

test("backend parity fixture preserves the browser saved-map document", () => {
  const text = readFileSync(new URL("../../../tests/fixtures/saved-map-catalog.json", import.meta.url), "utf8");
  assert.deepEqual(parseSavedMapView(text), JSON.parse(text));
  assert.deepEqual(JSON.parse(serializeSavedMapView(parseSavedMapView(text))), JSON.parse(text));
});

test("custom catalog names round-trip as bounded presentation text without changing identity", () => {
  const candidate = savedMapCandidate();
  const identity = structuredClone(candidate.layers[0].catalogItem);
  candidate.layers[0].customName = "  Protected areas <custom>  ";
  let parsed = parseSavedMapView(serializeSavedMapView(createSavedMapView(candidate)));
  assert.equal(parsed.layers[0].customName, "Protected areas <custom>");
  assert.deepEqual(parsed.layers[0].catalogItem, identity);
  for (const invalid of ["", "  ", 4, {}, "x".repeat(161)]) {
    candidate.layers[0].customName = invalid;
    assert.throws(() => createSavedMapView(candidate), /1 to 160/);
  }
  candidate.layers[0].customName = "🌲".repeat(160);
  assert.equal(createSavedMapView(candidate).layers[0].customName, candidate.layers[0].customName);
  candidate.layers[0].customName = null;
  assert.equal(createSavedMapView(candidate).layers[0].customName, null);
});

/**
 * Return one valid portable map candidate with one raster layer.
 *
 * @return {Object} Valid saved-map construction fields.
 */
function savedMapCandidate() {
  return {
    viewer: { version: "0.2.0", origin: "https://viewer.example" },
    createdAt: "2026-09-01T12:00:00Z",
    viewport: {
      center: { latitude: 12.5, longitude: -42.25 },
      zoom: 6,
    },
    layers: [{
      catalogItem: { collection: "rasters", id: "rainfall" },
      visible: true,
      opacity: 0.65,
      style: {
        kind: "raster", appearanceVersion: 1, mode: "continuous",
        continuous: { definition: { ...DEFAULT_RASTER_STYLE }, paletteName: "custom", styleWasEdited: true },
        categorical: null,
      },
    }],
  };
}

test("saved map model round trips the versioned bounded contract", () => {
  const saved = createSavedMapView(savedMapCandidate());
  const parsed = parseSavedMapView(serializeSavedMapView(saved));

  assert.deepEqual(parsed, saved);
  assert.equal(parsed.format, "eolab-map-view");
  assert.equal(parsed.schemaVersion, 5);
  assert.equal(Object.isFrozen(parsed.layers), true);
});

test("reopening a saved map preserves every visible layer in order", () => {
  for (const extraIds of [
    ["temperature", "vegetation"],
    Array.from({ length: 50 }, (_, index) => `raster-${index + 1}`),
  ]) {
    const candidate = savedMapCandidate();
    for (const id of extraIds) {
      candidate.layers.push({
        ...candidate.layers[0],
        catalogItem: { collection: "rasters", id },
      });
    }

    const saved = createSavedMapView(candidate);
    const reopened = parseSavedMapView(serializeSavedMapView(saved));
    assert.deepEqual(reopened.layers.map(layer => layer.catalogItem.id), ["rainfall", ...extraIds]);
    assert.ok(reopened.layers.every(layer => layer.visible));
  }
});

test("saved map model rejects incompatible and unbounded input", () => {
  const incompatible = createSavedMapView(savedMapCandidate());
  assert.throws(
    () => parseSavedMapView(JSON.stringify({ ...incompatible, schemaVersion: 6 })),
    /unsupported format.*version 5/,
  );

  const extended = savedMapCandidate();
  extended.sourcePath = "file:///not-authority/data.tif";
  assert.throws(() => createSavedMapView(extended), /unsupported fields/);

  const oldLayer = savedMapCandidate();
  oldLayer.layers[0].sourceRevision = null;
  assert.throws(() => createSavedMapView(oldLayer), /unsupported fields/);

  assert.throws(
    () => parseSavedMapView(" ".repeat(MAX_SAVED_MAP_VIEW_BYTES + 1)),
    /512 KiB/,
  );
});

test("saved maps retain repeated Catalog sources with independent appearance and order", () => {
  const candidate = savedMapCandidate();
  candidate.layers.push({...structuredClone(candidate.layers[0]), customName: "Another view", opacity: 0.25});
  const saved = createSavedMapView(candidate);
  assert.deepEqual(parseSavedMapView(serializeSavedMapView(saved)), saved);
  assert.deepEqual(saved.layers[0].catalogItem, saved.layers.at(-1).catalogItem);
  assert.equal(saved.layers.at(-1).customName, "Another view");
  assert.equal(saved.layers.at(-1).opacity, 0.25);
});

test("Catalog and Custom presentation round-trips for every source kind with strict Boolean values", () => {
  const candidate = savedMapCandidate();
  candidate.layers[0].isCustom = false;
  const annotation = JSON.parse(readFileSync(new URL(
    "../../../tests/fixtures/saved-map-shared.json", import.meta.url
  ), "utf8")).layers[0];
  candidate.layers.push(
    { ...structuredClone(candidate.layers[0]), isCustom: true, customName: "Rainfall comparison" },
    { uploadId: "11111111-1111-4111-8111-111111111111", isCustom: true, visible: false,
      opacity: 0.4, style: { kind: "vector", definition: { fillColor: "#123456" } } },
    { temporalSource: { collectionId: "eolab-temporal-datasets", itemId: "era5",
      variable: "air_temperature", time: "2020-01-15T12:00:00.000Z" },
      isCustom: true, visible: true, opacity: 0.6, style: structuredClone(candidate.layers[0].style) },
    { ...annotation, isCustom: true },
  );
  const saved = createSavedMapView(candidate);
  assert.deepEqual(parseSavedMapView(serializeSavedMapView(saved)), saved);
  assert.deepEqual(saved.layers, candidate.layers);
  for (let index = 0; index < saved.layers.length; index++) {
    for (const value of [null, "false", 0, 1, {}]) {
      const invalid = structuredClone(saved);
      invalid.layers[index].isCustom = value;
      assert.throws(() => parseSavedMapView(JSON.stringify(invalid)), /presentation must be boolean/);
    }
  }
});

test("map legend preferences round-trip for catalog and shared layers", () => {
  const candidate = JSON.parse(readFileSync(new URL("../../../tests/fixtures/saved-map-shared.json", import.meta.url), "utf8"));
  candidate.mapLegend = { visible: false, collapsed: true };
  for (const layer of candidate.layers) layer.legendIncluded = false;
  assert.deepEqual(parseSavedMapView(JSON.stringify(candidate)), candidate);
  for (const value of [null, "false", 0, {}]) {
    assert.throws(() => parseSavedMapView(JSON.stringify({ ...candidate, mapLegend: value })));
    assert.throws(() => parseSavedMapView(JSON.stringify({ ...candidate, mapLegend: { visible: value, collapsed: true } })));
    for (let index = 0; index < candidate.layers.length; index++) {
      const invalid = structuredClone(candidate); invalid.layers[index].legendIncluded = value;
      assert.throws(() => parseSavedMapView(JSON.stringify(invalid)), /inclusion/);
    }
  }
});

test("visitor controls preserve parent overrides and default only unconfigured maps to the familiar profile", () => {
  const legacy = JSON.parse(readFileSync(new URL("../../../tests/fixtures/saved-map-shared.json", import.meta.url), "utf8"));
  const defaults = { inspectAndSelect: true, rasterValues: true, featurePicking: true, histogramBox: true, lasso: true,
    workspacePanels: true, catalog: false, mapContents: true, polygonUploads: true, rasterUploads: true,
    styleEditing: true, heatMap: true, runModels: true, allowedModelIds: null };
  assert.deepEqual(resolveVisitorControls(parseSavedMapView(JSON.stringify(legacy)).visitorControls), defaults);
  const candidate = { ...legacy, visitorControls: { version: 1, choices: { inspectAndSelect: false, featurePicking: true, lasso: true } } };
  const saved = parseSavedMapView(JSON.stringify(candidate));
  assert.deepEqual(saved, candidate);
  assert.deepEqual(visitorControlChoices(saved.visitorControls), {
    inspectAndSelect: false, rasterValues: false, featurePicking: true, histogramBox: false, lasso: true,
    workspacePanels: false, catalog: false, mapContents: false, polygonUploads: true, rasterUploads: true,
    styleEditing: false, heatMap: false, runModels: false,
  });
  assert.deepEqual(resolveVisitorControls(saved.visitorControls), {
    inspectAndSelect: false, rasterValues: false, featurePicking: false, histogramBox: false, lasso: false,
    workspacePanels: false, catalog: false, mapContents: false, polygonUploads: false, rasterUploads: false,
    styleEditing: false, heatMap: false, runModels: false, allowedModelIds: [],
  });
  const reenabled = parseSavedMapView(JSON.stringify({
    ...saved, visitorControls: { version: 1, choices: { ...saved.visitorControls.choices, inspectAndSelect: true, styleEditing: true, heatMap: true } },
  }));
  assert.deepEqual(resolveVisitorControls(reenabled.visitorControls), {
    inspectAndSelect: true, rasterValues: false, featurePicking: true, histogramBox: false, lasso: true,
    workspacePanels: false, catalog: false, mapContents: false, polygonUploads: false, rasterUploads: false,
    styleEditing: true, heatMap: true, runModels: false, allowedModelIds: [],
  });
  for (const visitorControls of [null, {}, { version: 2, choices: {} }, { version: true, choices: {} },
    { version: 1, choices: [] }, { version: 1, choices: { lasso: "true" } }, { version: 1, choices: { zoom: true } },
    { version: 1, choices: {}, unknown: true }, { version: 1, choices: {}, initialPanels: null },
    { version: 1, choices: {}, initialPanels: { catalog: 1 } },
    { version: 1, choices: {}, initialPanels: { canvas: true } },
    ...[null, "raster-clip", ["raster-clip", "raster-clip"], ["../clip"], [42]].map(modelIds => ({version: 1, choices: {}, modelIds}))]) {
    assert.throws(() => parseSavedMapView(JSON.stringify({ ...candidate, visitorControls })), /visitor/i);
  }
});

test("a saved model selection survives disabling its parent, including an unavailable recipe", () => {
  const original = JSON.parse(readFileSync(new URL("../../../tests/fixtures/saved-map-catalog.json", import.meta.url), "utf8"));
  for (const modelIds of [[], ["raster-clip"], ["raster-clip", "retired-tool"]]) {
    for (const runModels of [true, false]) {
      const visitorControls = {version: 1, choices: {runModels, heatMap: !runModels}, modelIds};
      const saved = parseSavedMapView(serializeSavedMapView({...original, visitorControls}));
      assert.deepEqual(saved.visitorControls, visitorControls);
      assert.deepEqual(resolveVisitorControls(saved.visitorControls).allowedModelIds, runModels ? modelIds : []);
      assert.equal(resolveVisitorControls(saved.visitorControls).heatMap, !runModels);
    }
  }
});

test("workspace availability and initial disclosures round trip without changing saved layers or inspection", () => {
  const original = JSON.parse(readFileSync(new URL("../../../tests/fixtures/saved-map-catalog.json", import.meta.url), "utf8"));
  assert.deepEqual(visitorInitialPanels(), { catalog: false, mapContents: true });
  assert.deepEqual(visitorInitialPanels({ version: 1, choices: {} }), { catalog: false, mapContents: false });
  for (const workspacePanels of [false, true]) {
    for (const catalog of [false, true]) {
      for (const mapContents of [false, true]) {
        const settings = { version: 1, choices: { workspacePanels, catalog, mapContents,
          inspectAndSelect: true, featurePicking: true }, initialPanels: { catalog: true, mapContents: false } };
        const saved = parseSavedMapView(serializeSavedMapView({ ...original, visitorControls: settings }));
        assert.deepEqual(saved.visitorControls, settings);
        assert.deepEqual(saved.layers, original.layers);
        const resolved = resolveVisitorControls(saved.visitorControls);
        assert.equal(resolved.catalog, workspacePanels && catalog);
        assert.equal(resolved.mapContents, workspacePanels && mapContents);
        assert.equal(resolved.polygonUploads, workspacePanels);
        assert.equal(resolved.rasterUploads, workspacePanels);
        assert.equal(resolved.featurePicking, true);
        assert.deepEqual(visitorInitialPanels(saved.visitorControls), settings.initialPanels);
      }
    }
  }
});

test("versioned raster appearance round-trips both configurations without interpreting them", () => {
  const candidate = JSON.parse(readFileSync(new URL(
    "../../../tests/fixtures/saved-map-categorical.json", import.meta.url
  ), "utf8"));
  for (const mode of ["categorical", "continuous"]) {
    candidate.layers[0].style.mode = mode;
    assert.deepEqual(parseSavedMapView(serializeSavedMapView(candidate)), candidate);
  }
  candidate.layers[0].style.categorical = null;
  assert.deepEqual(parseSavedMapView(serializeSavedMapView(candidate)), candidate);
});

test("saved raster appearance rejects mixed envelopes, invalid edit state and unbounded definitions", () => {
  const fixture = JSON.parse(readFileSync(new URL(
    "../../../tests/fixtures/saved-map-categorical.json", import.meta.url
  ), "utf8"));
  for (const mutate of [
    style => { delete style.appearanceVersion; },
    style => { style.appearanceVersion = 2; },
    style => { style.appearanceVersion = true; },
    style => { style.mode = "unknown"; },
    style => { style.definition = {}; },
    style => { style.continuous = null; },
    style => { style.continuous.styleWasEdited = "false"; },
    style => { style.continuous.paletteName = "x".repeat(101); },
    style => { style.categorical = null; },
    style => { delete style.categorical; },
    style => { style.categorical = { text: "🌲".repeat(17000) }; },
    style => { style.continuous.definition = { text: "x".repeat(65536) }; }
  ]) {
    const candidate = structuredClone(fixture);
    mutate(candidate.layers[0].style);
    assert.throws(() => parseSavedMapView(JSON.stringify(candidate)));
  }
  const candidate = structuredClone(fixture);
  candidate.layers[0].style = { kind: "raster", definition: { ...DEFAULT_RASTER_STYLE }, paletteName: "custom" };
  assert.throws(() => parseSavedMapView(JSON.stringify(candidate)), /missing or unsupported fields/);
});


test("temporal views preserve explicit observations and independent appearance without rendering identities", () => {
  const candidate = savedMapCandidate();
  const layer = {
    temporalSource: { collectionId: "eolab-temporal-datasets", itemId: "era5", variable: "air_temperature",
      time: "2020-01-15T04:00:00-08:00" },
    customName: "Temperature", visible: true, opacity: 0.6, legendIncluded: false,
    style: candidate.layers[0].style,
  };
  candidate.layers = [layer, { ...structuredClone(layer), customName: "Comparison", opacity: 0.3 }];
  const awaitingDates = structuredClone(layer);
  delete awaitingDates.temporalSource.time;
  candidate.layers.push(awaitingDates);
  const parsed = parseSavedMapView(serializeSavedMapView(createSavedMapView(candidate)));
  for (const expected of candidate.layers.slice(0, 2)) expected.temporalSource.time = "2020-01-15T12:00:00.000Z";
  assert.deepEqual(parsed.layers, candidate.layers);
  for (const time of [null, "bad date", "2020-01-15T12:00:00"]) {
    const invalid = structuredClone(candidate);
    invalid.layers[0].temporalSource.time = time;
    assert.throws(() => createSavedMapView(invalid), /timestamp with a timezone/);
  }
  for (const field of ["path", "publication", "viewId"]) {
    const invalid = structuredClone(candidate);
    invalid.layers[0].temporalSource[field] = "not saved";
    assert.throws(() => createSavedMapView(invalid), /unsupported fields/);
  }
  const invalidStyle = structuredClone(candidate);
  invalidStyle.layers[0].style = { kind: "vector", definition: {} };
  assert.throws(() => createSavedMapView(invalidStyle), /raster style/);
  const invalidFilter = structuredClone(candidate);
  invalidFilter.layers[0].filter = {};
  assert.throws(() => createSavedMapView(invalidFilter), /unsupported fields/);
});

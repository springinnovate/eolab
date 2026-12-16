import assert from "node:assert/strict";
import test from "node:test";

import { createVectorMapLayerAdapter } from "../../src/vector/map-layer-adapter.js";

const PUBLICATION = Object.freeze({
  layerName: "eolab:geopackage-0123456789abcdef01234567",
  bbox: [-123, 48, -122, 49],
  geometryKind: "polygon",
  styleName: "vector-polygon",
  style: {
    geometryKind: "polygon",
    fillColor: "#fd8d3c",
    fillOpacity: 1,
    strokeColor: "#800026",
    strokeOpacity: 0,
    strokeWidth: 2,
        pointSize: null,
        categorical: null,
        graduated: null,
        label: null,
  },
});

test("Catalog map labels preserve curated titles and distinguish container layers", () => {
  const { adapter } = createAdapterFixture(false);
  for (const layerName of ["habitat", "reference_sites"]) {
    const title = "Central India habitat classes";
    assert.equal(adapter.label({
      id: layerName,
      properties: {
        title, "eolab:metadata": { title },
        "eolab:vector_source": {
          kind: "mounted", format: "geopackage", asset_key: "data", layer_name: layerName,
        },
      },
      assets: { support: { title: "supporting.tif" }, data: { title: "habitat.gpkg" } },
    }), `${title} — ${layerName}`);
  }
});

test("run artifacts use ordinary vector metadata, style actions and owner lifecycle callbacks", async () => {
  const fixture = createAdapterFixture(false), {adapter} = fixture;
  const source = {kind: "runArtifact", jobId: "a".repeat(32), artifactId: "b".repeat(32), name: "Processed regions",
    layerName: "processed", fields: {region_code: "int", score: "float"}, defaultNumericField: "score"};
  const publication = await adapter.publish(source);
  assert.equal(fixture.numericCalls[0].field, "score");
  const lifecycleCalls = [];
  const record = {entry: {key: "result-view"}, publication,
    state: adapter.createState({source: {vector: source, lifecycle: {info: () => lifecycleCalls.push("info"),
      removed: () => lifecycleCalls.push("removed"), copy: (appearance, filter) => ({kind: "owned-result", appearance, filter})}}, publication})};
  adapter.createLayer(record, () => {});
  const described = adapter.describeSource(record);
  assert.deepEqual(described.source, {kind: "runArtifact", jobId: source.jobId, artifactId: source.artifactId});
  assert.deepEqual(described.selection, {...described.source, layerName: "processed"});
  assert.deepEqual(described.numericFields.map(field => field.name), ["region_code", "score"]);
  assert.equal(adapter.snapshot(record).canFilter, true);
  assert.equal(adapter.snapshot(record).canShowAsReference, true);
  await adapter.applyStyle(record, {...PUBLICATION.style, fillColor: "#00ff00"});
  assert.equal(fixture.wmsCalls[0].layer.styleRequests[0].styles, "vector-style-0123456789abcdef01234567-aaaaaaaaaaaa");
  const copied = adapter.copyLayerForUndo(record);
  assert.equal(copied.kind, "owned-result"); assert.equal(copied.appearance.definition.fillColor, "#00ff00");
  adapter.info(record); adapter.removed(record);
  assert.deepEqual(lifecycleCalls, ["info", "removed"]);
});

test("removing a vector cancels its single pending download", async t => {
  const {adapter} = createAdapterFixture(false);
  const item = {collection: "eolab-mounted-vectors", id: "sites", properties: {
    "eolab:vector_source": {kind: "mounted", format: "geopackage", asset_key: "data", layer_name: "sites"},
  }};
  const record = {entry: {item}, state: adapter.createState({item, publication: PUBLICATION})};
  const fetch = t.mock.method(globalThis, "fetch", async (url, {signal}) =>
    new Promise((resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason))));
  const pending = adapter.download(record);
  assert.equal(adapter.snapshot(record).downloading, true);
  assert.equal(await adapter.download(record), null);
  assert.equal(fetch.mock.callCount(), 1);
  adapter.removed(record);
  assert.equal(await pending, null);
  assert.ok(!adapter.snapshot(record).downloading);
});

/**
 * Create a focused adapter fixture with inspectable WMS and fit calls.
 *
 * @param {boolean} fitToBounds Whether new layers should fit the map.
 * @param {Object|null} [classifyResult] Optional response to numeric classification.
 * @param {Object[]} [categoryValues] Typed values in the source summary.
 * @return {{adapter:Object,wmsCalls:Object[],fitCalls:Object[],categoryCalls:Object[],numericCalls:Object[],tileErrors:Object[]}} Adapter and recorded calls.
 */
function createAdapterFixture(fitToBounds, classifyResult = null, categoryValues = []) {
  const wmsCalls = [];
  const fitCalls = [];
  const tileErrors = [];
  const categoryCalls = [];
  const numericCalls = [];
  const leaflet = {
    tileLayer: {
      wms(url, options) {
        const layer = {
          on() {},
          styleRequests: [],
          once(type, handler) {
            this.errorHandler = { type, handler };
          },
          setParams(parameters) {
            this.styleRequests.push(parameters);
          },
        };
        wmsCalls.push({ url, options, layer });
        return layer;
      },
    },
  };
  const leafletMap = {
    fitBounds(bounds, options) {
      fitCalls.push({ bounds, options });
    },
  };
  return {
    adapter: createVectorMapLayerAdapter({
      leaflet,
      leafletMap,
      wmsUrl: "/geoserver/eolab/wms",
      onTileError(message, item) {
        tileErrors.push({ message, item });
      },
      fitToBounds,
      publish: async () => PUBLICATION,
      style: async (_item, style) => ({
        styleName: style.fillColor === "#00ff00"
          ? "vector-style-0123456789abcdef01234567-aaaaaaaaaaaa"
          : "vector-style-0123456789abcdef01234567-bbbbbbbbbbbb",
        style,
      }),
      summarize: async (item, field) => {
        categoryCalls.push({ item, field });
        return { field, values: categoryValues };
      },
      classify: async (item, field, method, classCount) => {
        numericCalls.push({ item, field, method, classCount });
        if (classifyResult !== null) {
          return structuredClone(classifyResult);
        }
        return { field, method, requestedClassCount: classCount };
      },
    }),
    wmsCalls,
    fitCalls,
    tileErrors,
    categoryCalls,
    numericCalls,
  };
}

test("vector map-layer adapter owns publication, WMS, legend, and optional fit", async () => {
  const fitted = createAdapterFixture(true);
  const item = {
    collection: "eolab-mounted-vectors",
    id: "geopackage-0123456789abcdef01234567",
    properties: {
      title: "Parcels",
      "table:primary_geometry": "geometry",
      "table:columns": [
        { name: "geometry", type: "Polygon" },
        { name: "name", type: "str" },
        { name: "area", type: "float" },
      ],
    },
  };

  const initialized = await fitted.adapter.publish(item);
  assert.equal(initialized.style.label, null);
  assert.match(initialized.defaultStyleNotice, /numeric coloring was unavailable/);
  assert.deepEqual(fitted.numericCalls.splice(0), [{
    item, field: "area", method: "percentile-interval", classCount: 5,
  }]);
  assert.equal(fitted.adapter.label(item), "Parcels");
  const record = {
    publication: PUBLICATION,
    entry: { item },
    error: "Vector map tiles could not be rendered.",
  };
  record.state = fitted.adapter.createState({ item, publication: PUBLICATION });
  assert.deepEqual(record.state.labelFields, [
    { name: "name", type: "str" },
    { name: "area", type: "float" },
  ]);
  const layer = fitted.adapter.createLayer(record, () => {});
  assert.deepEqual(JSON.parse(fitted.wmsCalls[0].options.vector_style), PUBLICATION.style);
  assert.deepEqual(
    await fitted.adapter.summarizeCategories(record, "name"),
    { field: "name", values: [] },
  );
  assert.deepEqual(fitted.categoryCalls, [{ item, field: "name" }]);
  assert.deepEqual(
    await fitted.adapter.classifyNumbers(record, "area", "quantile", 5),
    { field: "area", method: "quantile", requestedClassCount: 5 },
  );
  assert.deepEqual(fitted.numericCalls, [{
    item,
    field: "area",
    method: "quantile",
    classCount: 5,
  }]);
  assert.equal(
    layer.errorHandler.type,
    "tileerror",
  );
  assert.deepEqual(fitted.adapter.snapshot(record), {
    datasetKind: "vector",
    sourceOrigin: "catalog",
    canShowAsReference: true,
    canInfo: true,
    canFilter: true,
    canEditFieldDisplay: true,
    canCalculateFields: true,
    error: null,
    filterActive: false,
    filterStatus: "",
    legend: {
      kind: "fixed",
      label: "Polygon",
      symbol: { shape: "polygon", fill: "#fd8d3c", fillOpacity: 1, stroke: "#800026", strokeOpacity: 0, strokeWidth: 2, pointSize: null },
    },
  });
  fitted.adapter.added(record);
  assert.deepEqual(fitted.fitCalls[0].bounds, [[48, -123], [49, -122]]);
  fitted.adapter.tileError(record);
  assert.deepEqual(fitted.tileErrors, [{ message: record.error, item }]);
  const appliedStyle = {
    ...PUBLICATION.style,
    fillColor: "#00ff00",
    fillOpacity: 0.6,
  };
  assert.deepEqual(
    await fitted.adapter.applyStyle(record, appliedStyle),
    appliedStyle,
  );
  assert.deepEqual(layer.styleRequests, [{
    styles: "vector-style-0123456789abcdef01234567-aaaaaaaaaaaa",
    vector_style: JSON.stringify(appliedStyle),
  }]);
  assert.equal(fitted.adapter.snapshot(record).legend.symbol.fill, "#00ff00");
  const reappliedStyle = {
    ...appliedStyle,
    fillColor: "#ff0000",
  };
  assert.deepEqual(
    await fitted.adapter.applyStyle(record, reappliedStyle),
    reappliedStyle,
  );
  assert.deepEqual(layer.styleRequests, [
    {
      styles: "vector-style-0123456789abcdef01234567-aaaaaaaaaaaa",
      vector_style: JSON.stringify(appliedStyle),
    },
    {
      styles: "vector-style-0123456789abcdef01234567-bbbbbbbbbbbb",
      vector_style: JSON.stringify(reappliedStyle),
    },
  ]);
  assert.equal(fitted.adapter.snapshot(record).legend.symbol.fill, "#ff0000");
  assert.deepEqual(fitted.adapter.exportSavedState(record), {
    kind: "vector",
    definition: reappliedStyle,
  });
  assert.equal(
    fitted.adapter.checkSavedStateCompatibility(record, {
      kind: "vector",
      definition: reappliedStyle,
    }),
    null,
  );
  assert.match(
    fitted.adapter.checkSavedStateCompatibility(record, {
      kind: "raster",
      definition: {},
    }),
    /Only copied vector styles/,
  );
  assert.match(
    fitted.adapter.checkSavedStateCompatibility(record, {
      kind: "vector",
      definition: {
        ...reappliedStyle,
        geometryKind: "point",
        pointSize: 8,
      },
    }),
    /point style cannot be pasted onto a polygon layer/,
  );
  assert.match(
    fitted.adapter.checkSavedStateCompatibility(record, {
      kind: "vector",
      definition: {
        ...reappliedStyle,
        label: {
          field: "missing-name",
          fontFamily: "SansSerif",
          fontSize: 12,
          fontWeight: "normal",
          fontColor: "#111111",
          haloColor: "#ffffff",
          haloWidth: 1,
          placement: "center",
          minimumZoom: 0,
        },
      },
    }),
    /does not contain label field/,
  );
  assert.match(
    fitted.adapter.checkSavedStateCompatibility(record, {
      kind: "vector",
      definition: {
        ...reappliedStyle,
        categorical: {
          field: "area",
          limit: 20,
          rules: [{
            value: { kind: "string", value: "large" },
            color: "#ff0000",
            label: null, opacity: 1,
          }],
          otherColor: null,
          missingColor: null,
        },
      },
    }),
    /does not contain compatible category field/,
  );
  const csvStyle = {
    ...reappliedStyle,
    categorical: { field: "name", limit: 2, otherColor: "#abcdef", missingColor: "#112233",
      rules: [{ value: { kind: "string", value: "Z" }, color: "#0000ff", label: "Wetland", opacity: 0.25 },
        { value: { kind: "string", value: "A" }, color: "#00ff00", label: "Hidden", opacity: 0 }] },
  };
  assert.equal(fitted.adapter.checkSavedStateCompatibility(record, { kind: "vector", definition: csvStyle }), null);
  await fitted.adapter.applySavedState(record, { kind: "vector", definition: csvStyle });
  assert.deepEqual(fitted.adapter.exportSavedState(record).definition.categorical, csvStyle.categorical);
  const unknownCategoryField = structuredClone(csvStyle);
  unknownCategoryField.categorical.rules[0].expression = "untrusted";
  assert.match(fitted.adapter.checkSavedStateCompatibility(record, { kind: "vector", definition: unknownCategoryField }), /unsupported fields/);
  await fitted.adapter.applySavedState(record, {
    kind: "vector",
    definition: appliedStyle,
  });
  assert.equal(record.state.style.fillColor, "#00ff00");
  await assert.rejects(
    () => fitted.adapter.applySavedState(record, {
      kind: "vector",
      definition: { ...appliedStyle, sld: "<StyledLayerDescriptor/>" },
    }),
    /unsupported fields/,
  );

  const unfitted = createAdapterFixture(false);
  unfitted.adapter.added(record);
  assert.deepEqual(unfitted.fitCalls, []);
  assert.throws(
    () => createVectorMapLayerAdapter({
      leaflet: {},
      leafletMap: {},
      wmsUrl: "/wms",
      onTileError() {},
      fitToBounds: "yes",
    }),
    TypeError,
  );
});

test("a Catalog symbol and category labels reach the first WMS request and legend", async () => {
  const { adapter, numericCalls, categoryCalls, wmsCalls } = createAdapterFixture(false);
  const defaults = {
    ...PUBLICATION.style, opacity: 0.4, fillColor: "#124875",
    label: { field: "name", fontFamily: "Serif", fontSize: 15, fontWeight: "bold",
      fontColor: "#000000", haloColor: "#ffffff", haloWidth: 2, placement: "center", minimumZoom: 7 },
    categorical: { field: "name", limit: 1, otherColor: "#eeeeee", missingColor: "#777777",
      rules: [{ value: { kind: "string", value: "01" }, label: "North", color: "#123456", opacity: 0.25 }] },
  };
  const item = { properties: { "eolab:vector_style": defaults,
    "table:columns": [{ name: "name", type: "str" }, { name: "score", type: "float64" }] } };
  const publication = await adapter.publish(item);
  const record = { publication, entry: { item }, state: adapter.createState({ item, publication }) };
  adapter.createLayer(record, () => {});
  const { opacity, ...expected } = defaults;
  assert.equal(publication.initialOpacity, opacity);
  assert.deepEqual(JSON.parse(wmsCalls[0].options.vector_style), expected);
  assert.equal(wmsCalls[0].options.styles, publication.styleName);
  const { entries } = adapter.snapshot(record).legend;
  assert.deepEqual(entries.map(entry => entry.label), ["North", "Other", "No value"]);
  assert.equal(entries[0].symbol.fillOpacity, 0.25);
  assert.deepEqual(categoryCalls, []);
  assert.deepEqual(numericCalls, []);
  assert.deepEqual(adapter.exportSavedState(record).definition, expected);
});

test("omitted rules use the requested field and palette while explicit rules stay exact", async () => {
  const categoryValues = ["A", "B"].map(value => ({ value: { kind: "string", value } }));
  const { adapter, numericCalls, categoryCalls } = createAdapterFixture(false, {
    actualClassCount: 2, classes: [{ minimum: null, maximum: 7 }, { minimum: 7, maximum: null }],
  }, categoryValues);
  const item = { properties: {
    "table:columns": [{ name: "cost", type: "float" }, { name: "score", type: "int" }, { name: "name", type: "str" }],
    "eolab:vector_style": { ...PUBLICATION.style, fillColor: "#123456" },
  } };
  const defaults = item.properties["eolab:vector_style"];
  assert.equal((await adapter.publish(item)).style.fillColor, "#123456");
  defaults.categorical = { field: "name", limit: 1, otherColor: "#999999" };
  const categories = (await adapter.publish(item)).style.categorical;
  assert.deepEqual(categories.rules, [{ value: categoryValues[0].value, color: "#d60000", label: null, opacity: 1 }]);
  assert.equal(categories.otherColor, "#999999");
  assert.equal(defaults.categorical.rules, undefined);
  defaults.categorical.rules = [];
  assert.deepEqual((await adapter.publish(item)).style.categorical.rules, []);
  assert.deepEqual(categoryCalls, [{ item, field: "name" }]);
  defaults.categorical = null;
  defaults.graduated = { field: "score", method: "quantile", classCount: 4,
    palette: "viridis", missingColor: "#aaaaaa" };
  const classified = (await adapter.publish(item)).style.graduated;
  assert.deepEqual(classified.rules, [
    { minimum: null, maximum: 7, color: "#440154" },
    { minimum: 7, maximum: null, color: "#fde725" },
  ]);
  assert.equal(classified.missingColor, "#aaaaaa");
  defaults.graduated.rules = [
    { minimum: null, maximum: 0, color: "#abcd00" },
    { minimum: 0, maximum: null, color: "#112233" },
  ];
  assert.deepEqual((await adapter.publish(item)).style.graduated, defaults.graduated);
  assert.deepEqual(numericCalls, [{ item, field: "score", method: "quantile", classCount: 4 }]);
});

test("an unavailable Catalog style leaves the authorized publication usable", async () => {
  const adapter = createVectorMapLayerAdapter({
    onTileError() {}, publish: async () => PUBLICATION,
    style: async () => { throw new Error("Style service unavailable"); },
  });
  const publication = await adapter.publish({ properties: {
    "eolab:vector_style": { ...PUBLICATION.style, opacity: 0, fillColor: "#000000" },
  } });
  assert.equal(publication.styleName, PUBLICATION.styleName);
  assert.deepEqual(publication.style, PUBLICATION.style);
  assert.match(publication.defaultStyleNotice, /Catalog style/);
});

test("copied graduated styles use the target vector classification", async () => {
  const targetClassification = {
    field: "score",
    fieldType: "float",
    method: "quantile",
    requestedClassCount: 5,
    actualClassCount: 2,
    classes: [
      { minimum: null, maximum: 12, count: 6 },
      { minimum: 12, maximum: null, count: 4 },
    ],
    observedMinimum: 2,
    observedMaximum: 20,
    numericValueCount: 10,
    scannedFeatureCount: 10,
    featureCount: 10,
    nullCount: 0,
    unsupportedValueCount: 0,
    complete: true,
    defaultClassCount: 5,
    minimumClassCount: 2,
    maximumClassCount: 9,
  };
  const fixture = createAdapterFixture(false, targetClassification);
  const item = {
    collection: "eolab-mounted-vectors",
    id: "shapefile-target",
    properties: {
      title: "Target points",
      "table:primary_geometry": "geometry",
      "table:columns": [
        { name: "geometry", type: "Point" },
        { name: "score", type: "float" },
      ],
    },
  };
  const targetStyle = {
    geometryKind: "point",
    fillColor: "#2563eb",
    fillOpacity: 0.7,
    strokeColor: "#1e3a8a",
    strokeOpacity: 1,
    strokeWidth: 1,
    pointSize: 8,
    categorical: null,
    graduated: null,
    label: null,
  };
  const copiedStyle = {
    ...targetStyle,
    fillColor: "#a855f7",
    graduated: {
      field: "score",
      method: "quantile",
      classCount: 5,
      palette: "viridis",
      rules: [
        { minimum: null, maximum: 3, color: "#440154" },
        { minimum: 3, maximum: 7, color: "#21918c" },
        { minimum: 7, maximum: null, color: "#fde725" },
      ],
      missingColor: "#d1d5db",
    },
  };
  const publication = {
    ...PUBLICATION,
    geometryKind: "point",
    style: targetStyle,
  };
  const record = { publication, entry: { item } };
  record.state = fixture.adapter.createState({ item, publication });
  fixture.adapter.createLayer(record, () => {});

  await fixture.adapter.applySavedState(record, {
    kind: "vector",
    definition: copiedStyle,
  });

  assert.deepEqual(fixture.numericCalls, [{
    item,
    field: "score",
    method: "quantile",
    classCount: 5,
  }]);
  assert.deepEqual(record.state.style.graduated, {
    field: "score",
    method: "quantile",
    classCount: 5,
    palette: "viridis",
    rules: [
      { minimum: null, maximum: 12, color: "#440154" },
      { minimum: 12, maximum: null, color: "#fde725" },
    ],
    missingColor: null,
  });
  assert.equal(record.state.style.fillColor, "#a855f7");
  fixture.numericCalls.length = 0;
  await fixture.adapter.restoreSavedState(record, { kind: "vector", definition: copiedStyle });
  assert.deepEqual(record.state.style.graduated.rules, copiedStyle.graduated.rules, "Undo preserves the original boundaries");
  assert.deepEqual(fixture.numericCalls, [], "Undo must not reclassify like a cross-layer style paste");
});

test("adding a crossing vector shows both map edges and preserves its catalog bounds", () => {
    const fixture = createAdapterFixture(true);
    const publication = { ...PUBLICATION, bbox: [170, -10, -170, 10] };
    fixture.adapter.added({ publication });
    assert.deepEqual(fixture.fitCalls[0].bounds, [[-10, -180], [10, 180]]);
    assert.deepEqual(publication.bbox, [170, -10, -170, 10]);
    fixture.adapter.added({ publication }, { fitToBounds: false });
    assert.equal(fixture.fitCalls.length, 1);
});

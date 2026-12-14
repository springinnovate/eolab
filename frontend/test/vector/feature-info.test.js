import assert from "node:assert/strict";
import test from "node:test";

import {
  buildVectorFeatureInfoUrl,
  fetchVectorFeatureInfo,
  VECTOR_FEATURE_INFO_BUFFER_PIXELS,
  VECTOR_FEATURE_INFO_LIMIT,
  VectorFeatureInfoError,
} from "../../src/vector/feature-info.js";
import { normalizeVectorStyle } from "../../src/vector/style.js";

const PUBLICATION = Object.freeze({
  layerName: "eolab:parcels",
  styleName: "vector-polygon",
  style: normalizeVectorStyle({ geometryKind: "polygon", fillColor: "#228b22", fillOpacity: 0.6,
    strokeColor: "#000000", strokeOpacity: 1, strokeWidth: 1 }),
});
const PROPERTY_NAMES = Object.freeze(["name", "R2000", "R2024"]);

const VIEWPORT = Object.freeze({
  crs: "EPSG:4326",
  bbox: Object.freeze([20, 10, 40, 30]),
  width: 4096,
  height: 2048,
  x: 1024,
  y: 512,
});

test("feature info scales a large viewport and click under the WMS limit", () => {
  const url = new URL(buildVectorFeatureInfoUrl({
    wmsUrl: "https://viewer.test/geoserver/eolab/wms",
    publication: PUBLICATION,
    propertyNames: PROPERTY_NAMES,
    viewport: VIEWPORT,
  }));
  assert.equal(url.searchParams.get("request"), "GetFeatureInfo");
  assert.equal(url.searchParams.get("layers"), PUBLICATION.layerName);
  assert.equal(url.searchParams.get("query_layers"), PUBLICATION.layerName);
  assert.equal(url.searchParams.get("styles"), PUBLICATION.styleName);
  assert.deepEqual(JSON.parse(url.searchParams.get("vector_style")), PUBLICATION.style);
  assert.equal(url.searchParams.get("version"), "1.1.1");
  assert.equal(url.searchParams.get("srs"), "EPSG:4326");
  assert.equal(url.searchParams.get("bbox"), "20,10,40,30");
  assert.equal(url.searchParams.get("width"), "2048");
  assert.equal(url.searchParams.get("height"), "1024");
  assert.equal(url.searchParams.get("x"), "512");
  assert.equal(url.searchParams.get("y"), "256");
  assert.equal(url.searchParams.get("feature_count"), String(VECTOR_FEATURE_INFO_LIMIT));
  assert.equal(url.searchParams.get("buffer"), String(VECTOR_FEATURE_INFO_BUFFER_PIXELS));
  assert.equal(url.searchParams.get("info_format"), "application/json");
  assert.equal(url.searchParams.get("propertyName"), "name,R2000,R2024");
  assert.equal(url.searchParams.has("vector_feature_bounds"), false);
  assert.throws(() => buildVectorFeatureInfoUrl({
    wmsUrl: "https://viewer.test/geoserver/eolab/wms",
    publication: PUBLICATION,
    propertyNames: PROPERTY_NAMES,
    viewport: {...VIEWPORT, width: 0},
  }), {name: "VectorFeatureInfoError", message: /visible map area/});
});

test("feature info accepts only a bounded GeoJSON FeatureCollection", async () => {
  const feature = {
    type: "Feature",
    geometry: { type: "Point", coordinates: [20, 10] },
    properties: { name: "Wetland" },
  };
  const calls = [];
  const features = await fetchVectorFeatureInfo({
    wmsUrl: "/geoserver/eolab/wms",
    publication: PUBLICATION,
    propertyNames: PROPERTY_NAMES,
    viewport: VIEWPORT,
    signal: new AbortController().signal,
  }, async (url, options) => {
    calls.push({ url, options });
    return {
      ok: true,
      json: async () => ({ type: "FeatureCollection", features: [feature] }),
    };
  });
  assert.deepEqual(features, [feature]);
  assert.equal(calls[0].url, "/geoserver/eolab/wms");
  assert.equal(calls[0].options.method, "POST");
  assert.deepEqual(JSON.parse(calls[0].options.body.get("vector_style")), PUBLICATION.style);
  assert.equal(calls[0].options.body.get("request"), "GetFeatureInfo");
  assert.equal(calls[0].options.headers.Accept, "application/json");
  assert.equal(calls[0].options.headers["X-EOLab-Uploads"], "1");
  assert.equal(calls[0].options.headers["X-EOLab-Processing"], "1");

  await assert.rejects(
    () => fetchVectorFeatureInfo({
      wmsUrl: "/wms",
      publication: PUBLICATION,
      propertyNames: PROPERTY_NAMES,
      viewport: VIEWPORT,
      signal: new AbortController().signal,
    }, async () => ({
      ok: true,
      json: async () => ({ type: "FeatureCollection", features: [
        ...Array.from({ length: VECTOR_FEATURE_INFO_LIMIT + 1 }, () => feature),
      ] }),
    })),
    VectorFeatureInfoError,
  );
});

test("explicit line clicks try one screen pixel first and widen only after a successful miss", async () => {
  const road = {type: "Feature", id: "roads.33436", geometry: null, properties: {name: "South"}};
  const other = {...road, id: "roads.32747"};
  const publication = {layerName: "eolab:roads", styleName: "vector-line", style: normalizeVectorStyle({
    geometryKind: "line", strokeColor: "#2b83ba", strokeWidth: 2, strokeOpacity: 1,
  })};
  const config = {wmsUrl: "/wms", publication, propertyNames: ["name"], viewport: VIEWPORT,
    includeBounds: true, signal: new AbortController().signal};
  for (const [direct, nearby, expected] of [
    [[road], [other, road], [road]], [[road, other], [], [road, other]], [[], [road], [road]], [[], [], []],
  ]) {
    const calls = [];
    const found = await fetchVectorFeatureInfo(config, async (_url, {body, signal}) => {
      calls.push(body);
      assert.equal(signal, config.signal);
      return Response.json({type: "FeatureCollection", features: body.get("buffer") === "1" ? direct : nearby});
    });
    assert.deepEqual(found, expected);
    assert.deepEqual(calls.map(body => body.get("buffer")), direct.length ? ["1"] : ["1", "8"]);
    for (const body of calls) {
      const [west, south, east, north] = body.get("bbox").split(",").map(Number);
      const dx = (east - west) / Number(body.get("width")), dy = (north - south) / Number(body.get("height"));
      assert.equal(dx, 20 / VIEWPORT.width);
      assert.equal(dy, 20 / VIEWPORT.height);
      assert.equal(west + dx * Number(body.get("x")), 25);
      assert.equal(north - dy * Number(body.get("y")), 25);
      assert.equal(body.get("vector_feature_bounds"), "true");
      assert.equal(body.get("feature_count"), "5");
      assert.deepEqual(JSON.parse(body.get("vector_style")), publication.style);
    }
  }
  const hover = [];
  await fetchVectorFeatureInfo({...config, includeBounds: false}, async (_url, {body}) => {
    hover.push(body.get("buffer"));
    return Response.json({type: "FeatureCollection", features: []});
  });
  assert.deepEqual(hover, ["8"]);
  for (const cancelled of [true, false]) {
    const controller = new AbortController(), requests = [];
    await assert.rejects(fetchVectorFeatureInfo({...config, signal: controller.signal}, async (_url, {body}) => {
      requests.push(body.get("buffer"));
      if (!cancelled) return Response.json({detail: "Layer unavailable"}, {status: 503});
      controller.abort();
      return Response.json({type: "FeatureCollection", features: []});
    }), cancelled ? {name: "AbortError"} : /Layer unavailable/);
    assert.deepEqual(requests, ["1"]);
  }
});

test("feature info exposes safe proxy failures", async () => {
  await assert.rejects(
    () => fetchVectorFeatureInfo({
      wmsUrl: "/wms",
      publication: PUBLICATION,
      propertyNames: PROPERTY_NAMES,
      viewport: VIEWPORT,
      signal: new AbortController().signal,
    }, async () => ({
      ok: false,
      status: 502,
      json: async () => ({ detail: "Feature response exceeded its limit" }),
    })),
    /exceeded its limit/,
  );
});


test("explicit inspection requests feature bounds while ordinary queries stay attribute-only", () => {
  const url = new URL(buildVectorFeatureInfoUrl({
    wmsUrl: "https://viewer.test/wms", publication: PUBLICATION,
    propertyNames: PROPERTY_NAMES, viewport: VIEWPORT, includeBounds: true,
  }));
  assert.equal(url.searchParams.get("vector_feature_bounds"), "true");
  assert.equal(url.searchParams.get("propertyName"), "name,R2000,R2024");
});

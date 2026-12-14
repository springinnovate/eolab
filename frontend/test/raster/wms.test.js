import assert from "node:assert/strict";
import test from "node:test";

import {
  buildCategoricalRasterStyleParameter,
  buildRasterStyleEnvironment,
  continuousRasterDescriptor,
  rasterWmsParameters,
} from "../../src/raster/wms.js";
import {
  DEFAULT_RASTER_STYLE,
  deriveRasterStyleFromStatistics,
} from "../../src/raster/style.js";
import {
  CONSTANT_RASTER_STATISTICS,
} from "../../test-support/raster/fixtures.js";

test("raster style builds the dynamic SLD environment contract", () => {
  assert.equal(
    buildRasterStyleEnvironment(DEFAULT_RASTER_STYLE),
    "min:0;med:50;max:100;cmin:#2b83ba;cmed:#ffffbf;" +
      "cmax:#d7191c;amin:1;amed:1;amax:1",
  );
  const valueOverride = { value: -9999.5, color: "#AABBCC", opacity: 0.35 };
  assert.equal(buildRasterStyleEnvironment({ ...DEFAULT_RASTER_STYLE, valueOverride }),
    buildRasterStyleEnvironment(DEFAULT_RASTER_STYLE) + ";vexact:-9999.5;cexact:#aabbcc;aexact:0.35");
  const rangeOverrides = [
    { minimum: null, maximum: 1, color: "#004466", opacity: 1 },
    { minimum: 100, maximum: null, color: "#FF00FF", opacity: 1 },
    { minimum: -4.5, maximum: -0.1, color: "#999999", opacity: 0 },
  ];
  assert.equal(buildRasterStyleEnvironment({ ...DEFAULT_RASTER_STYLE, valueOverride, rangeOverrides }),
    buildRasterStyleEnvironment({ ...DEFAULT_RASTER_STYLE, valueOverride }) +
    ";ranges:,1,#004466,1|100,,#ff00ff,1|-4.5,-0.1,#999999,0");
  assert.throws(() => buildRasterStyleEnvironment({ ...DEFAULT_RASTER_STYLE, rangeOverrides: Array(17).fill(rangeOverrides[0]) }), /16 ranges/);
});

test("two endpoints and long ramps survive structured WMS requests within the byte budget", () => {
  const endpoints = {minimum: 0, maximum: 10000, minimumColor: "#234567", maximumColor: "#fedcba",
    minimumOpacity: 0, maximumOpacity: 0.75};
  const interiorStops = Array.from({length: 2000}, (_, i) => ({value: i + 1, color: "#aabbcc", opacity: 0.5}));
  for (const count of [0, 30, 500]) {
    const descriptor = continuousRasterDescriptor({...endpoints, interiorStops: interiorStops.slice(0, count)});
    const query = rasterWmsParameters(descriptor);
    assert.deepEqual(Object.keys(query), ["raster_style"]);
    assert.deepEqual(JSON.parse(query.raster_style), {mode: "continuous", stops: [
      {value: 0, color: "#234567", opacity: 0}, ...interiorStops.slice(0, count),
      {value: 10000, color: "#fedcba", opacity: 0.75},
    ]});
  }
  assert.throws(() => rasterWmsParameters(continuousRasterDescriptor({...endpoints, interiorStops})),
    /too large to display/);
});

test("raster style environment rejects invalid thresholds, colors, and alpha", () => {
  assert.throws(
    () => buildRasterStyleEnvironment({
      ...DEFAULT_RASTER_STYLE,
      minimum: NaN,
    }),
    /number for each color stop/,
  );
  assert.throws(
    () => buildRasterStyleEnvironment({
      ...DEFAULT_RASTER_STYLE,
      midpoint: 101,
    }),
    /Midpoint must be between/,
  );
  assert.throws(
    () => buildRasterStyleEnvironment({
      ...DEFAULT_RASTER_STYLE,
      maximumColor: "red",
    }),
    /six-digit hex/,
  );
});

test("WMS sends independent stop opacities, defaulting legacy styles to opaque", () => {
  const style = { ...DEFAULT_RASTER_STYLE, minimumOpacity: 0, midpointOpacity: 0.25 };
  assert.match(buildRasterStyleEnvironment(style), /;amin:0;amed:0.25;amax:1$/);
  delete style.minimumOpacity;
  delete style.midpointOpacity;
  delete style.maximumOpacity;
  assert.match(buildRasterStyleEnvironment(style), /;amin:1;amed:1;amax:1$/);
  assert.throws(() => buildRasterStyleEnvironment({ ...style, maximumOpacity: Infinity }), /opacity/);
});

test("constant raster suggestions build valid WMS environments", () => {
  assert.doesNotThrow(() => buildRasterStyleEnvironment(
    deriveRasterStyleFromStatistics(
      DEFAULT_RASTER_STYLE,
      CONSTANT_RASTER_STATISTICS,
    ),
  ));
  assert.doesNotThrow(() => buildRasterStyleEnvironment(
    deriveRasterStyleFromStatistics(
      DEFAULT_RASTER_STYLE,
      CONSTANT_RASTER_STATISTICS,
      { lower: 10, middle: 50, upper: 90 },
    ),
  ));
});

test("categorical WMS parameter carries canonical JSON without ENV or URL encoding", () => {
  const serialized = buildCategoricalRasterStyleParameter({
    mode: "categorical",
    categories: [
      { value: 41, label: " Forest & trees ", color: "#22ABCC" },
      { value: -1, label: "Water", color: "#112233", opacity: 0.5 },
    ],
  });
  assert.equal(serialized,
    '{"mode":"categorical","categories":[' +
    '{"value":41,"label":"Forest & trees","color":"#22abcc","opacity":1},' +
    '{"value":-1,"label":"Water","color":"#112233","opacity":0.5}],' +
    '"unmapped":{"color":"#808080","opacity":1}}');
  assert.throws(() => buildCategoricalRasterStyleParameter(DEFAULT_RASTER_STYLE),
    /unknown fields/);
  assert.throws(() => buildCategoricalRasterStyleParameter({
    mode: "categorical", categories: [],
  }), /1 to 256 rows/);
});

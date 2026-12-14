import assert from "node:assert/strict";
import test from "node:test";

import {
  applyRasterColorPalette,
  buildRasterLegend,
  DEFAULT_RASTER_STYLE,
  deriveInitialRasterStyleFromStatistics,
  deriveRasterStyleFromStatistics,
  getRasterStops,
  getRasterStyleColor,
  getRasterStyleOpacity,
  validateRasterStyle,
  withRasterStops,
} from "../../src/raster/style.js";
import { DEFAULT_RASTER_PERCENTILES } from "../../src/raster/statistics.js";
import {
  RASTER_STATISTICS,
  SELECTED_RASTER_STATISTICS,
  TINY_RASTER_STATISTICS,
} from "../../test-support/raster/fixtures.js";

test("raster palettes preserve thresholds and drive the numeric legend", () => {
  const style = applyRasterColorPalette(
    { ...DEFAULT_RASTER_STYLE, midpoint: 25 },
    "viridis",
  );

  assert.deepEqual(style, {
    ...DEFAULT_RASTER_STYLE,
    minimum: 0,
    midpoint: 25,
    maximum: 100,
    minimumColor: "#440154",
    midpointColor: "#21918c",
    maximumColor: "#fde725",
  });
  assert.deepEqual(buildRasterLegend(style), {
    midpointPosition: 25,
    gradient:
      "linear-gradient(90deg, #440154 0%, #21918c 25%, #fde725 100%)",
    description:
      "Color ramp: 0 at #440154, 25 at #21918c, and 100 at #fde725.",
  });
});

test("per-color opacity interpolates at actual thresholds and clamps endpoints", () => {
  const style = { ...DEFAULT_RASTER_STYLE, midpoint: 20,
    minimumOpacity: 0, midpointOpacity: 0.4, maximumOpacity: 1 };
  assert.deepEqual([-10, 0, 10, 20, 60, 100, 150].map(value =>
    getRasterStyleOpacity(style, value)), [0, 0, 0.2, 0.4, 0.7, 1, 1]);
  const legacy = { ...style };
  for (const stop of ["minimum", "midpoint", "maximum"]) delete legacy[`${stop}Opacity`];
  assert.equal(getRasterStyleOpacity(legacy, 10), 1);
  assert.equal(validateRasterStyle(legacy), legacy);
  for (const value of [-0.1, 1.1, NaN, Infinity, -Infinity, "0.5", null]) {
    for (const stop of ["minimum", "midpoint", "maximum"]) {
      assert.throws(() => validateRasterStyle({ ...style, [`${stop}Opacity`]: value }),
        error => error.fieldGroup === "opacities");
    }
  }
});

test("palette and histogram-range edits preserve alpha and legends expose it", () => {
  const style = { ...DEFAULT_RASTER_STYLE,
    minimumOpacity: 0, midpointOpacity: 0.5, maximumOpacity: 1 };
  for (const result of [applyRasterColorPalette(style, "viridis"),
    deriveRasterStyleFromStatistics(style, RASTER_STATISTICS)]) {
    assert.deepEqual([result.minimumOpacity, result.midpointOpacity, result.maximumOpacity], [0, 0.5, 1]);
  }
  const legend = buildRasterLegend(style);
  assert.match(legend.gradient, /#2b83ba00 0%/);
  assert.match(legend.gradient, /#ffffbf80 50%/);
  assert.match(legend.gradient, /#d7191cff 100%/);
  assert.match(legend.description, /0%, 50%, 100%/);
  const fractional = buildRasterLegend({ ...style,
    minimumOpacity: 0.004, midpointOpacity: 0.125, maximumOpacity: 0.996 });
  assert.match(fractional.description, /0\.4%, 12\.5%, 99\.6%/);
  // Histogram colors remain readable even for transparent map values.
  assert.equal(getRasterStyleColor(style, 0), DEFAULT_RASTER_STYLE.minimumColor);
});

test("raster palettes reject names outside their fixed contract", () => {
  assert.throws(
    () => applyRasterColorPalette(DEFAULT_RASTER_STYLE, "constructor"),
    /Unknown raster palette/,
  );
});

test("raster histogram percentiles drive strict canonical styles", () => {
  assert.deepEqual(
    deriveRasterStyleFromStatistics(DEFAULT_RASTER_STYLE, RASTER_STATISTICS),
    {
      ...DEFAULT_RASTER_STYLE,
      minimum: -4,
      midpoint: 3,
      maximum: 20,
    },
  );
  assert.deepEqual(
    deriveRasterStyleFromStatistics(
      DEFAULT_RASTER_STYLE,
      RASTER_STATISTICS,
      { lower: 0, middle: 25, upper: 100 },
    ),
    {
      ...DEFAULT_RASTER_STYLE,
      minimum: -10,
      midpoint: 0,
      maximum: 30,
    },
  );
  assert.throws(
    () => deriveRasterStyleFromStatistics(
      DEFAULT_RASTER_STYLE,
      RASTER_STATISTICS,
      { lower: 50, middle: 50, upper: 95 },
    ),
    /in increasing order/,
  );
});

test("tiny raster suggestions preserve strict style ordering", () => {
  assert.deepEqual(
    deriveRasterStyleFromStatistics(DEFAULT_RASTER_STYLE, TINY_RASTER_STATISTICS),
    {
      ...DEFAULT_RASTER_STYLE,
      minimum: -0.0000001,
      midpoint: 0,
      maximum: 0.0000001,
    },
  );
});

test("late statistics never replace a manually edited style", () => {
  assert.deepEqual(
    deriveInitialRasterStyleFromStatistics(
      DEFAULT_RASTER_STYLE,
      RASTER_STATISTICS,
      true,
    ),
    null,
  );
  assert.equal(
    deriveInitialRasterStyleFromStatistics(
      DEFAULT_RASTER_STYLE,
      RASTER_STATISTICS,
      false,
    ).minimum,
    -4,
  );
});

test("histogram colors follow the committed three-stop raster ramp", () => {
  assert.equal(getRasterStyleColor(DEFAULT_RASTER_STYLE, -1), "#2b83ba");
  assert.equal(getRasterStyleColor(DEFAULT_RASTER_STYLE, 0), "#2b83ba");
  assert.equal(getRasterStyleColor(DEFAULT_RASTER_STYLE, 50), "#ffffbf");
  assert.equal(getRasterStyleColor(DEFAULT_RASTER_STYLE, 100), "#d7191c");
  assert.equal(getRasterStyleColor(DEFAULT_RASTER_STYLE, 101), "#d7191c");
  assert.equal(getRasterStyleColor(DEFAULT_RASTER_STYLE, 25), "#95c1bd");
});

test("selected histogram percentiles provide a rescaling range", () => {
  const selectedStatistics = {
    ...SELECTED_RASTER_STATISTICS,
    percentiles: { p05: 0.002, p50: 0.015, p95: 0.4 },
    suggestedRange: { minimum: 0.002, midpoint: 0.015, maximum: 0.4 },
  };

  assert.deepEqual(
    deriveRasterStyleFromStatistics(
      DEFAULT_RASTER_STYLE,
      selectedStatistics,
      DEFAULT_RASTER_PERCENTILES,
    ),
    {
      ...DEFAULT_RASTER_STYLE,
      minimum: 0.002,
      midpoint: 0.015,
      maximum: 0.4,
    },
  );

  for (const [minimum, midpoint, maximum] of [[0, 0, 2], [0, 2, 2], [0, 0, 0]]) {
    const tied = {...selectedStatistics, sampleMinimum: 0, sampleMaximum: 2,
      percentiles: {p05: minimum, p50: midpoint, p95: maximum},
      suggestedRange: {minimum: minimum === midpoint ? minimum - 0.000002 : minimum,
        midpoint, maximum: midpoint === maximum ? maximum + 0.000002 : maximum}};
    const result = deriveRasterStyleFromStatistics(DEFAULT_RASTER_STYLE, tied, DEFAULT_RASTER_PERCENTILES);
    assert.deepEqual([result.minimum, result.midpoint, result.maximum], [minimum, midpoint, maximum]);
    assert.deepEqual(deriveRasterStyleFromStatistics(DEFAULT_RASTER_STYLE, tied), result);
  }
});

test("tied stops paint endpoints or three exact classes with their own opacity", () => {
  const palette = {...DEFAULT_RASTER_STYLE, minimumColor: "#000000", midpointColor: "#ff0000",
    maximumColor: "#ffffff", minimumOpacity: 0, midpointOpacity: 0.25, maximumOpacity: 1};
  for (const midpoint of [0, 2]) {
    const style = {...palette, minimum: 0, midpoint, maximum: 2};
    assert.deepEqual([-1, 0, 1, 2, 3].map(value => getRasterStyleColor(style, value)),
      ["#000000", "#000000", "#808080", "#ffffff", "#ffffff"]);
    assert.deepEqual([-1, 0, 1, 2, 3].map(value => getRasterStyleOpacity(style, value)), [0, 0, 0.5, 1, 1]);
    const legend = buildRasterLegend(style, DEFAULT_RASTER_PERCENTILES);
    assert.match(legend.gradient, /#80808080 50%/);
    assert.doesNotMatch(legend.gradient, /#ff0000/);
    assert.match(legend.description, midpoint === 0 ? /5th and 50th percentiles/ : /50th and 95th percentiles/);
  }
  const flat = {...palette, minimum: 0, midpoint: 0, maximum: 0};
  const values = [-Number.MIN_VALUE, -0, Number.MIN_VALUE];
  assert.deepEqual(values.map(value => getRasterStyleColor(flat, value)), ["#000000", "#ff0000", "#ffffff"]);
  assert.deepEqual(values.map(value => getRasterStyleOpacity(flat, value)), [0, 0.25, 1]);
  const legend = buildRasterLegend(flat, DEFAULT_RASTER_PERCENTILES);
  assert.doesNotMatch(legend.gradient, /NaN/);
  assert.match(legend.description, /Below 0/);
  assert.match(legend.description, /Above 0/);
  const rangeOverrides = [{minimum: null, maximum: 0, color: "#00ff00", opacity: 0.5}];
  assert.match(buildRasterLegend({...flat, rangeOverrides}).gradient, /#00ff0080 33.333% 66.667%/);
  const zero = {...flat, rangeOverrides, valueOverride: {value: 0, color: "#123456", opacity: 0}};
  assert.match(buildRasterLegend(zero).gradient, /#12345600 33.333% 66.667%/);
});

const CUSTOM_STOPS = [
  {value: -10, color: "#000000", opacity: 0},
  {value: 0, color: "#ff0000", opacity: 0.25},
  {value: 30, color: "#0000ff", opacity: 0.75},
  {value: 90, color: "#ffffff", opacity: 1},
];

test("edited stops drive colors, opacity and the gradient at actual values", () => {
  const rules = {valueOverride: {value: 12, color: "#555555", opacity: 1},
    rangeOverrides: [{minimum: 3, maximum: 8, color: "#ffffff", opacity: 0}]};
  const style = validateRasterStyle(withRasterStops({...DEFAULT_RASTER_STYLE, ...rules}, CUSTOM_STOPS));
  assert.deepEqual(getRasterStops(style), CUSTOM_STOPS);
  assert.equal(Object.hasOwn(style, "midpoint"), false);
  assert.deepEqual([-11, -5, 0, 15, 30, 60, 100].map(value => getRasterStyleColor(style, value)),
    ["#000000", "#800000", "#ff0000", "#800080", "#0000ff", "#8080ff", "#ffffff"]);
  assert.deepEqual([-11, -5, 0, 15, 30, 60, 100].map(value => getRasterStyleOpacity(style, value)),
    [0, 0.125, 0.25, 0.5, 0.75, 0.875, 1]);
  const legend = buildRasterLegend(style);
  assert.deepEqual(legend.valueLabels, ["-10", null, "90"]);
  assert.match(legend.gradient, /#ff000040 10%/);
  assert.match(legend.gradient, /#0000ffbf 40%/);
  assert.match(legend.description, /0 at #ff0000, 30 at #0000ff/);
  assert.deepEqual(legend.overrides.map(entry => entry.color), ["#555555", "#ffffff"]);
  const recolored = getRasterStops(applyRasterColorPalette(style, "grayscale"));
  assert.deepEqual(recolored.map(stop => stop.color), ["#000000", "#555555", "#aaaaaa", "#ffffff"]);
  assert.deepEqual(recolored.map(({value, opacity}) => [value, opacity]), CUSTOM_STOPS.map(({value, opacity}) => [value, opacity]));
  const two = withRasterStops(style, [CUSTOM_STOPS[0], CUSTOM_STOPS.at(-1)]);
  assert.equal(getRasterStyleColor(two, 40), "#808080");
  assert.equal(getRasterStyleOpacity(two, 40), 0.5);
  assert.deepEqual(two.interiorStops, []);
  assert.deepEqual(withRasterStops(two, getRasterStops(DEFAULT_RASTER_STYLE)), {...DEFAULT_RASTER_STYLE, ...rules});
});

test("a large list keeps every stop and rejects invalid interior values", () => {
  const points = Array.from({length: 300}, (_, value) => ({value, color: value === 257 ? "#fedcba" : "#010203", opacity: 1}));
  const style = validateRasterStyle(withRasterStops(DEFAULT_RASTER_STYLE, points));
  assert.equal(getRasterStyleColor(style, 257), "#fedcba");
  assert.deepEqual(getRasterStops(style), points);
  for (const patch of [{value: 0}, {value: 2}, {value: NaN}, {value: Infinity}, {color: "blue"}, {opacity: -1}, {opacity: 2}]) {
    const interiorStops = [{...points[1], ...patch}, points[2]];
    assert.throws(() => validateRasterStyle({...style, interiorStops}));
  }
});

test("percentile matching redistributes the existing colors without dropping manual stops", () => {
  const style = withRasterStops(DEFAULT_RASTER_STYLE, CUSTOM_STOPS);
  const rescaled = deriveRasterStyleFromStatistics(style, RASTER_STATISTICS);
  const stops = getRasterStops(rescaled);
  assert.deepEqual(stops.map(stop => [stop.color, stop.opacity]),
    CUSTOM_STOPS.map(stop => [stop.color, stop.opacity]));
  assert.deepEqual(stops.map(stop => +stop.value.toFixed(3)), [-4, 0.667, 8.667, 20]);
  assert.deepEqual(deriveRasterStyleFromStatistics(rescaled, RASTER_STATISTICS), rescaled);
  const constant = {...RASTER_STATISTICS, sampleMinimum: 5, sampleMaximum: 5};
  assert.throws(() => deriveRasterStyleFromStatistics(style, constant), /different percentiles/);
  assert.deepEqual(getRasterStops(style), CUSTOM_STOPS);
});

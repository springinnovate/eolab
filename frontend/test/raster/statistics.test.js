import assert from "node:assert/strict";
import test from "node:test";

import {
  DEFAULT_RASTER_PERCENTILES,
  estimateRasterHistogramPercentile,
  normalizeRasterSamplingArea,
  rasterStatisticsMatchesSelection,
  validateRasterStatistics,
} from "../../src/raster/statistics.js";
import {
  CONSTANT_RASTER_STATISTICS,
  RASTER_STATISTICS,
  SELECTED_BOUNDS,
  SELECTED_RASTER_STATISTICS,
  CATALOG_SELECTION,
  CATALOG_SELECTION_RASTER_STATISTICS,
} from "../../test-support/raster/fixtures.js";

test("raster statistics validate their fixed bounded response contract", () => {
  assert.equal(validateRasterStatistics(RASTER_STATISTICS), RASTER_STATISTICS);
  assert.deepEqual(
    validateRasterStatistics(SELECTED_RASTER_STATISTICS),
    SELECTED_RASTER_STATISTICS,
  );
  assert.equal(
    validateRasterStatistics(CATALOG_SELECTION_RASTER_STATISTICS),
    CATALOG_SELECTION_RASTER_STATISTICS,
  );
  for (const invalid of [{sampleMean: NaN}, {sampleStandardDeviation: -1}]) {
    assert.throws(() => validateRasterStatistics({...RASTER_STATISTICS, ...invalid}), /sample mean or standard deviation/);
  }

  assert.throws(
    () => validateRasterStatistics({
      ...RASTER_STATISTICS,
      sourcePixelCount: 1,
    }),
    /invalid sample counts/,
  );
  assert.throws(
    () => validateRasterStatistics({
      ...RASTER_STATISTICS,
      histogram: {
        ...RASTER_STATISTICS.histogram,
        counts: new Array(64).fill(1),
      },
    }),
    /invalid histogram counts/,
  );
  assert.throws(
    () => validateRasterStatistics({
      ...RASTER_STATISTICS,
      suggestedRange: { minimum: 1, midpoint: 1, maximum: 2 },
    }),
    /invalid suggested range/,
  );
  assert.throws(
    () => validateRasterStatistics({
      ...RASTER_STATISTICS,
      selectedBounds: SELECTED_BOUNDS,
    }),
    /invalid whole-raster scope/,
  );
  assert.throws(
    () => validateRasterStatistics({
      ...SELECTED_RASTER_STATISTICS,
      selectedBounds: { ...SELECTED_BOUNDS, west: 179, east: -179 },
    }),
    /invalid selected bounds/,
  );
  assert.throws(
    () => validateRasterStatistics({
      ...CATALOG_SELECTION_RASTER_STATISTICS,
      catalogSelection: "../../server-file",
    }),
    /Invalid vector selection identity/,
  );
});

test("raster statistics apply only to their current whole or selected scope", () => {
  const otherBounds = { ...SELECTED_BOUNDS, west: -120, east: -118 };

  assert.equal(rasterStatisticsMatchesSelection(
    RASTER_STATISTICS,
    { kind: "wholeRaster" },
  ), true);
  assert.equal(
    rasterStatisticsMatchesSelection(
      RASTER_STATISTICS,
      { kind: "selectedArea", selectedBounds: SELECTED_BOUNDS },
    ),
    false,
  );
  assert.equal(
    rasterStatisticsMatchesSelection(
      SELECTED_RASTER_STATISTICS,
      { kind: "selectedArea", selectedBounds: SELECTED_BOUNDS },
    ),
    true,
  );
  assert.equal(
    rasterStatisticsMatchesSelection(
      SELECTED_RASTER_STATISTICS,
      { kind: "selectedArea", selectedBounds: otherBounds },
    ),
    false,
  );
  assert.equal(
    rasterStatisticsMatchesSelection(
      CATALOG_SELECTION_RASTER_STATISTICS,
      { kind: "catalogSelection", catalogSelection: CATALOG_SELECTION },
    ),
    true,
  );
  assert.equal(
    rasterStatisticsMatchesSelection(
      CATALOG_SELECTION_RASTER_STATISTICS,
      {
        kind: "catalogSelection",
        catalogSelection: { ...CATALOG_SELECTION, itemId: "other-countries" },
      },
    ),
    false,
  );
});

test("raster sampling areas form one strict immutable union", () => {
  assert.deepEqual(normalizeRasterSamplingArea(), { kind: "wholeRaster" });
  assert.deepEqual(
    normalizeRasterSamplingArea({
      kind: "selectedArea",
      selectedBounds: SELECTED_BOUNDS,
    }),
    { kind: "selectedArea", selectedBounds: SELECTED_BOUNDS },
  );
  assert.throws(
    () => normalizeRasterSamplingArea({
      kind: "wholeRaster",
      selectedBounds: SELECTED_BOUNDS,
    }),
    /sampling area is invalid/,
  );
});

test("raster histogram percentiles remain monotonic across the sample", () => {
  const discrete = {...RASTER_STATISTICS, validSampleCount:4, sampleMinimum:0, sampleMaximum:2,
    percentiles:{p05:0, p50:1, p95:2}, histogram:{integerBinWidth:1, counts:[2,0,2], edges:[-0.5,0.5,1.5,2.5]}};
  assert.equal(estimateRasterHistogramPercentile(discrete, 25), 0);
  assert.ok(Math.abs(estimateRasterHistogramPercentile(discrete, 40) - 0.4) < 1e-12);
  assert.equal(DEFAULT_RASTER_PERCENTILES.lower, 5);
  assert.equal(estimateRasterHistogramPercentile(RASTER_STATISTICS, 5), -4);
  assert.equal(estimateRasterHistogramPercentile(RASTER_STATISTICS, 25), 0);
  assert.equal(estimateRasterHistogramPercentile(RASTER_STATISTICS, 95), 20);
  assert.equal(
    estimateRasterHistogramPercentile(CONSTANT_RASTER_STATISTICS, 25),
    7,
  );

  const estimates = Array.from(
    { length: 101 },
    (_, percentile) => estimateRasterHistogramPercentile(
      RASTER_STATISTICS,
      percentile,
    ),
  );
  assert.ok(estimates.slice(1).every(
    (estimate, index) => estimate >= estimates[index],
  ));
});

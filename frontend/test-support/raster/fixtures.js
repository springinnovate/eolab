/** @type {Readonly<Object>} Mounted GeoTIFF Item shared by frontend tests. */
export const MOUNTED_GEOTIFF_ITEM = Object.freeze({
  collection: "eolab-mounted-geotiffs",
  id: "geotiff-0123456789abcdef01234567",
  assets: {
    data: {
      href: "file:///scan-source/folder/annual%20temperature.tif",
    },
  },
});

/** @type {Readonly<Object>} Representative validated whole-raster statistics. */
export const RASTER_STATISTICS = Object.freeze({
  band: 1,
  scope: "wholeRaster",
  selectedBounds: null,
  sourceWidth: 1024,
  sourceHeight: 512,
  sourcePixelCount: 524288,
  sampleWidth: 127,
  sampleHeight: 63,
  sampledPixelCount: 8001,
  validSampleCount: 8000,
  samplingMethod: "sampleGrid",
  estimated: true,
  sampleMinimum: -10,
  sampleMaximum: 30,
  sampleMean: 5.432109876,
  sampleStandardDeviation: 9.807,
  percentiles: { p05: -4, p50: 3, p95: 20 },
  histogram: {
    counts: new Array(64).fill(125),
    edges: Array.from({ length: 65 }, (_, index) => -10 + index * 0.625),
  },
  suggestedRange: { minimum: -4, midpoint: 3, maximum: 20 },
});

/** @type {Readonly<Object>} Representative exact bounded statistics. */
export const EXACT_RASTER_STATISTICS = Object.freeze({
  ...RASTER_STATISTICS,
  sourceWidth: 64,
  sourceHeight: 32,
  sourcePixelCount: 2048,
  sampleWidth: 64,
  sampleHeight: 32,
  sampledPixelCount: 2048,
  validSampleCount: 2048,
  samplingMethod: "exactSourceWindow",
  estimated: false,
  histogram: {
    ...RASTER_STATISTICS.histogram,
    counts: new Array(64).fill(32),
  },
});

/** @type {Readonly<Object>} Representative canonical selected-area bounds. */
export const SELECTED_BOUNDS = Object.freeze({
  west: -123,
  south: 48,
  east: -121,
  north: 50,
});

/** @type {Readonly<Object>} Statistics associated with SELECTED_BOUNDS. */
export const SELECTED_RASTER_STATISTICS = Object.freeze({
  ...RASTER_STATISTICS,
  scope: "selectedArea",
  selectedBounds: SELECTED_BOUNDS,
});

/** @type {Readonly<Object>} Complete immutable catalog selection. */
export const CATALOG_SELECTION = Object.freeze({
  collectionId: "eolab-mounted-vectors", itemId: "countries", assetKey: "data",
  layerName: "countries",
  filter: { enabled: true, match: "all", rules: [{ field: "iso3", operator: "eq", value: "PER" }] },
});

/** @type {Readonly<Object>} Representative catalog-selection statistics. */
export const CATALOG_SELECTION_RASTER_STATISTICS = Object.freeze({
  ...RASTER_STATISTICS,
  scope: "catalogSelection",
  selectedBounds: null,
  catalogSelection: CATALOG_SELECTION,
});

/** @type {Readonly<Object>} Constant-value raster statistics. */
export const CONSTANT_RASTER_STATISTICS = Object.freeze({
  ...RASTER_STATISTICS,
  sampleMinimum: 7,
  sampleMaximum: 7,
  sampleMean: 7,
  sampleStandardDeviation: 0,
  percentiles: { p05: 7, p50: 7, p95: 7 },
  suggestedRange: { minimum: 6.999993, midpoint: 7, maximum: 7.000007 },
});

/** @type {Readonly<Object>} Very-small-value raster statistics. */
export const TINY_RASTER_STATISTICS = Object.freeze({
  ...RASTER_STATISTICS,
  sampleMinimum: -0.0000002,
  sampleMaximum: 0.0000003,
  sampleMean: 1e-8,
  sampleStandardDeviation: 8e-8,
  percentiles: { p05: -0.0000001, p50: 0, p95: 0.0000001 },
  suggestedRange: {
    minimum: -0.0000001,
    midpoint: 0,
    maximum: 0.0000001,
  },
});

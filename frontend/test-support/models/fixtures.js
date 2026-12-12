/** Example model definitions, inputs and run responses for model-library tests. */
export const model = {schema: "eolab.model/v1", id: "raster-summary", version: "1.0.0", definitionSha256: "a".repeat(64), title: "Raster summary",
    description: "Calculate a scalar expression over a raster and area.", inputs: {raster: {type: "raster", label: "Raster"}, area: {type: "summary_area", label: "Analysis area"}},
    parameters: {summary: {type: "summary_expression", label: "Summary formula", alias: "a", grammar: "eolab.scalar/v1", default: "sum(a)"}},
    outputs: {statistics: {source: "calculate.statistics", role: "result", presentation: "table", saveEligible: true}},
    outputFiles: {statistics: {label: "Raster statistic for the chosen area", mediaType: "text/csv", multipleFiles: false}}};
export const raster = {collectionId: "eolab-mounted-geotiffs", itemId: "population", label: "Population", visible: true};
export const area = {kind: "selectedArea", selectedBounds: {west: 0, south: 0, east: 1, north: 1}};
export const invocation = {model: {...model, definition: model}, inputs: {raster: {collectionId: raster.collectionId, itemId: raster.itemId}, area}, parameters: {summary: "sum(a)"}, label: "Population total"};
export const selection = {collectionId: "eolab-mounted-vectors", itemId: "watersheds", assetKey: "data", layerName: "basins",
    filter: {enabled: true, match: "all", rules: [{field: "BASIN", operator: "eq", value: "North"}]}};

/** Read the complete text of a preview including its highlighted name.
 * @param {import("../raster/fake-controls-document.js").FakeRasterControlElement} node Preview in the test document.
 * @return {string} Visible text across child nodes.
 */
export function previewText(node) {
    return node.textContent + node.children.map(previewText).join("");
}

/** A recipe using downstream capabilities with input names chosen by YAML. */
export const downstreamModel = {...model, id: "downstream-beneficiaries", title: "Downstream ecosystem beneficiaries",
    outputs: {
        masked_values: {source: "analysis.masked_values", role: "result", presentation: "map"},
        coverage: {source: "analysis.coverage", role: "result", presentation: "map"},
        statistics: {source: "analysis.statistics", role: "result", presentation: "table"},
        routing_dem: {source: "analysis.routing_dem", role: "intermediate", presentation: "map"},
    },
    outputFiles: {
        masked_values: {label: "Positive raster values within the downstream area", mediaType: "image/tiff", multipleFiles: false},
        coverage: {label: "Downstream area including the buffer", mediaType: "image/tiff", multipleFiles: false},
        statistics: {label: "Raster statistic for the downstream area", mediaType: "text/csv", multipleFiles: false},
        routing_dem: {label: "Routing DEM (pit-filled)", mediaType: "image/tiff", multipleFiles: true},
    },
    inputs: {start: {type: "mask_source", label: "Starting mask"}, people: {type: "raster", label: "Values to summarize"}},
    steps: [{id: "analysis", operation: "hydrology.downstream_beneficiaries.v1", inputs: {starting_mask: {input: "start"}, values: {input: "people"},
        hydrology: {value: {dem: {collectionId: raster.collectionId, itemId: "prepared-dem"},
            watersheds: {collectionId: selection.collectionId, itemId: "watersheds"},
            topology: {idField: "HYBAS_ID", downstreamField: "NEXT_DOWN", terminal: {field: "NEXT_SINK", equalsField: "HYBAS_ID"}}}}}}],
    parameters: {summary: model.parameters.summary, buffer: {type: "number", label: "Buffer radius", unit: "m", minimum: 0, default: 5000},
        cutoff: {type: "optional_number", label: "Maximum straight-line distance", unit: "m", exclusiveMinimum: 0, default: null}}};

/** Create an independent run status.
 * @param {Object} [changes={}] Overridden state or identity.
 * @return {Object} Model run response.
 */
export function job(changes = {}) {
    const name = changes.name ?? changes.label ?? "Population total";
    const nameTimestamp = changes.nameTimestamp ?? "2026_10_08_00_00_00";
    return {jobId: "1".repeat(32), operation: "model.run.v1", model: {id: model.id, version: model.version, definitionSha256: model.definitionSha256, title: model.title},
        status: "queued", createdAt: "2026-10-08T00:00:00Z", updatedAt: "2026-10-08T00:00:00Z",
        expiresAt: null, metadataExpiresAt: null, progress: {phase: "preparing"}, result: null, error: null,
        artifacts: {jobId: changes.jobId ?? "1".repeat(32), expiresAt: changes.expiresAt ?? null,
            availability: ["queued", "running", "cancelling"].includes(changes.status ?? "queued") ? "pending" : "unavailable",
            files: [], totalBytes: 0}, ...changes,
        name, nameTimestamp, label: `${name} · ${nameTimestamp}`};
}

/** Describe a run output added to Map layers before setup reads the run history.
 * @param {Object} run Completed run with a file manifest.
 * @param {number} [index=0] Position of the raster in the manifest.
 * @return {Object} Map input with the file identity, label and visibility.
 */
export function runRasterLayer(run, index = 0) {
    const file = run.artifacts.files[index];
    return {kind: "runArtifact", jobId: run.jobId, artifactId: file.artifactId, label: file.displayName, visible: true};
}

/** Installed clip recipe shape, using the same raster input and a restricted area. */
export const clipModel = {...model, id: "raster-clip", title: "Raster clip", description: "Download a GeoTIFF within a chosen area.",
    inputs: {...model.inputs, area: {type: "clip_area", label: "Analysis area"}}, parameters: {},
    outputs: {raster: {source: "clip.raster", role: "result", presentation: "map", saveEligible: true}},
    outputFiles: {raster: {label: "Clipped raster", mediaType: "image/tiff", multipleFiles: false}}};

/** A completed private GeoTIFF with native grid and download metadata. */
export const clipResult = {name: "raster", label: "Clipped raster", role: "result", presentation: "map", kind: "raster", mediaType: "image/tiff", filename: "population-clip.tif", bytes: 4096,
    sha256: "c".repeat(64), validPixels: 90, url: `/api/processing/jobs/${"1".repeat(32)}/result`,
    provenanceUrl: `/api/processing/jobs/${"1".repeat(32)}/provenance`,
    grid: {width: 10, height: 10, window: [0, 0, 10, 10], crs: "EPSG:4326", dtype: "int16", transform: [0.1, 0, 0, 0, -0.1, 1],
        nodata: null, nativeBlocks: 1, estimatedRawBytes: 300}};

/** A completed summary result with one formula row and CSV download metadata. */
export const statisticsResult = {name: "statistics", label: "Statistics", role: "result", presentation: "table", kind: "statistics",
    mediaType: "text/csv", filename: "statistics.csv", bytes: 128, sha256: "d".repeat(64), cacheHit: false,
    url: clipResult.url, provenanceUrl: clipResult.provenanceUrl,
    rows: [{label: "Total", expression: "sum(a)", state: "ok", value: "42", valueType: "integer", aggregates: []}]};

/** An area-series recipe with a scalar statistic and no precipitation conversion. */
export const seriesModel = {...model, id: "regional-time-series", title: "Area time series", parameters: {},
    inputs: {source: {type: "temporal_interval", label: "Dataset and period"}, area: model.inputs.area,
        statistic: {type: "area_statistic", label: "Statistic"}},
    steps: [{id: "calculate", operation: "temporal.series.v1", inputs: {
        source: {input: "source"}, area: {input: "area"}, statistic: {input: "statistic"},
    }, parameters: {}}],
    outputFiles: {series: {label: "Area time series", mediaType: "text/csv", multipleFiles: false}},
    outputs: {series: {type: "timeSeries", label: "Area time series", source: "calculate.series",
        role: "result", presentation: "download", saveEligible: false}}};

/** A completed CSV with one spatial mean for each available observation. */
export const timeSeriesResult = {name: "series", label: "Area time series", role: "result", presentation: "download", kind: "timeSeries",
    mediaType: "text/csv", filename: "series.csv", bytes: 256, sha256: "d".repeat(64), calculations: [{label: "mean", expression: "mean(a)"}],
    url: clipResult.url, provenanceUrl: clipResult.provenanceUrl,
    temporalCoverage: {unit: "K", observationCount: 3,
        firstObservation: "2000-01-01T00:00:00Z", lastObservation: "2000-01-03T12:00:00Z"}};

/** Build a run-owned inventory with a result, coverage intermediate and provenance.
 * @return {Object} Independent manifest for API and presentation tests.
 */
export function fileManifest() {
    const jobId = job().jobId;
    return {jobId, availability: "available", expiresAt: "2099-01-01T00:00:00Z", totalBytes: 8192,
        files: [
            {artifactId: "a".repeat(32), name: "raster", label: "Clipped raster", role: "result", filename: "result.tif", mediaType: "image/tiff", bytes: 4096},
            {artifactId: "b".repeat(32), name: "coverage", label: "Coverage", role: "intermediate", filename: "coverage.tif", mediaType: "image/tiff", bytes: 2048},
            {artifactId: "c".repeat(32), name: "provenance", label: "Provenance", role: "provenance", filename: "provenance.json", mediaType: "application/json", bytes: 128},
        ].map(file => ({...file, displayName: `${file.label} · ${job().label}`,
            sha256: "a".repeat(64), url: `/api/processing/jobs/${jobId}/artifacts/${file.artifactId}`}))};
}

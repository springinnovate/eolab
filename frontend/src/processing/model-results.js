/** Validate scientific output types independently of model recipes and operations. */

/** Check up to five formula results, their numeric values and pixel counts.
 * @param {Object[]} rows Calculation rows returned by the Processing API.
 * @return {void}
 * @throws {Error} If rows, calculation states, numeric values or pixel counts are invalid.
 */
export function validateCalculationRows(rows) {
    if (!Array.isArray(rows) || rows.length < 1 || rows.length > 5 || rows.some(row =>
        typeof row.label !== "string" || typeof row.expression !== "string" ||
        !["ok", "no_matches", "no_valid_data", "invalid_arithmetic", "overflow"].includes(row.state) ||
        !(row.value === null || typeof row.value === "string" &&
            (row.valueType === "integer" ? /^-?\d+$/.test(row.value) : row.valueType === "float" && Number.isFinite(Number(row.value)))) ||
        !Array.isArray(row.aggregates) || row.aggregates.some(aggregate =>
            typeof aggregate.function !== "string" ||
            ![aggregate.validPixels, aggregate.matchedPixels, aggregate.invalidArithmeticPixels]
                .every(value => Number.isSafeInteger(value) && value >= 0)))) {
        throw new Error("Processing returned an invalid calculation result table.");
    }
}

/** Check a raster result's grid, valid pixels, input coverage and local validation scale.
 * Coverage describes the observations or prepared tiles used by the run.
 * @param {Object} result Raster output from the Processing API.
 * @return {void}
 * @throws {Error} If the grid, validity count or coverage is invalid.
 */
function validateRasterResult(result) {
    const grid = result.grid;
    if (!grid || ![grid.width, grid.height].every(value => Number.isSafeInteger(value) && value > 0) ||
        typeof grid.crs !== "string" || !grid.crs || typeof grid.dtype !== "string" || !grid.dtype ||
        !Array.isArray(grid.transform) || grid.transform.length !== 6 || !grid.transform.every(Number.isFinite) ||
        !Number.isSafeInteger(result.validPixels) || result.validPixels < 0 || result.validPixels > grid.width * grid.height ||
        result.rows !== undefined) throw new Error("Processing returned invalid raster result details.");
    if (result.temporalCoverage !== undefined) validateTemporalCoverage(result.temporalCoverage);
    if (result.preparedInputCoverage !== undefined) {
        const coverage = result.preparedInputCoverage;
        if (!coverage || ![coverage.requiredTiles, coverage.cachedTiles, coverage.missingTiles]
            .every(count => Number.isSafeInteger(count) && count >= 0) || coverage.cachedTiles === 0 ||
            coverage.requiredTiles !== coverage.cachedTiles + coverage.missingTiles) {
            throw new Error("Processing returned invalid prepared input coverage.");
        }
    }
    if (result.inputMaps !== undefined) {
        const maps = result.inputMaps;
        if (!/^[a-f0-9]{64}$/.test(maps?.configurationSha256) || !maps.bands || Array.isArray(maps.bands) ||
            typeof maps.bands !== "object" || !Object.entries(maps.bands).length ||
            !Object.entries(maps.bands).every(([id, label]) => id && typeof label === "string" && label))
            throw new Error("Processing returned invalid ecosystem input map choices.");
    }
    if (result.localValidation !== undefined) {
        const validation = result.localValidation;
        if (!validation || !Number.isFinite(validation.blockWidthMeters) || validation.blockWidthMeters <= 0 ||
            !Number.isSafeInteger(validation.foldCount) || validation.foldCount < 2) {
            throw new Error("Processing returned an invalid local validation scale.");
        }
    }
}

/** Check the saved observation count, units, timestamps and optional date labels.
 * @param {Object} coverage Temporal coverage from the Processing API.
 * @return {void}
 * @throws {Error} If the coverage or its explicit interval starts are invalid.
 */
function validateTemporalCoverage(coverage) {
    const labels = coverage?.observationLabels;
    const validTime = value => typeof value === "string" && Number.isFinite(Date.parse(value));
    if (!coverage || typeof coverage.unit !== "string" ||
        !Number.isSafeInteger(coverage.observationCount) || coverage.observationCount < 1 ||
        ![coverage.firstObservation, coverage.lastObservation].every(validTime) ||
        labels !== undefined && (typeof labels?.period !== "string" || labels.period === "explicit" &&
            !(Array.isArray(labels.explicitStarts) && labels.explicitStarts.length === 2 && labels.explicitStarts.every(validTime)))) {
        throw new Error("Processing returned invalid temporal coverage.");
    }
}

/** Check a CSV time series' named formulas and saved observation coverage.
 * @param {Object} result Time-series output from the Processing API.
 * @return {void}
 * @throws {Error} If the calculation list or temporal coverage is invalid.
 */
function validateTimeSeriesResult(result) {
    if (!Array.isArray(result.calculations) || result.calculations.length < 1 || result.calculations.length > 5 ||
        result.calculations.some(calculation => typeof calculation?.label !== "string" || typeof calculation.expression !== "string"))
        throw new Error("Processing returned invalid time-series calculations.");
    validateTemporalCoverage(result.temporalCoverage);
}

/** Check formula results and whether the server reused a cached calculation.
 * @param {Object} result Statistics output from the Processing API.
 * @return {void}
 * @throws {Error} If rows or cache metadata are invalid.
 */
function validateStatisticsResult(result) {
    validateCalculationRows(result.rows);
    if (result.cacheHit != null && typeof result.cacheHit !== "boolean")
        throw new Error("Processing returned invalid cache metadata.");
}

/** Check the layer identity and feature count of a generated vector file.
 * @param {Object} result Vector result from the Processing API.
 * @return {void}
 * @throws {Error} If the layer, count or preferred numeric coloring field is invalid.
 */
function validateVectorResult(result) {
    if (typeof result.layerName !== "string" || !result.layerName ||
        !Number.isSafeInteger(result.featureCount) || result.featureCount < 0 ||
        result.defaultNumericField !== undefined && (typeof result.defaultNumericField !== "string" || !result.defaultNumericField)) {
        throw new Error("Processing returned invalid vector result details.");
    }
}

/** Require the count of original features written to the downloadable CSV.
 * @param {Object} result Published per-feature table metadata.
 * @return {void}
 * @throws {Error} If the published row count is invalid.
 */
function validateFeatureTable(result) {
    if (!Number.isSafeInteger(result.featureCount) || result.featureCount < 0)
        throw new Error("Processing returned an invalid polygon count.");
}

const RESULT_TYPES = new Map([
    ["featureTable", {mediaType: "text/csv", presentation: "download", validate: validateFeatureTable}],
    ["raster", {mediaType: "image/tiff", presentation: "map", validate: validateRasterResult}],
    ["statistics", {mediaType: "text/csv", presentation: "table", validate: validateStatisticsResult}],
    ["timeSeries", {mediaType: "text/csv", presentation: "download", validate: validateTimeSeriesResult}],
    ["vector", {mediaType: "application/geopackage+sqlite3", presentation: "map", validate: validateVectorResult}],
]);

/** Check a model result's file metadata and details for its declared output type.
 * The API client checks session-specific download URLs before calling this function.
 * @param {Object} result API output, including its saved YAML name and label.
 * @return {void}
 * @throws {Error} If the type, file metadata or scientific values are invalid.
 */
export function validateModelResult(result) {
    const resultType = RESULT_TYPES.get(result.kind);
    if (!resultType) throw new Error("Processing returned an unsupported model result type.");
    if (result.mediaType !== resultType.mediaType || result.presentation !== resultType.presentation || result.role !== "result" ||
        typeof result.name !== "string" || !/^[a-z][a-z0-9_-]{0,63}$/.test(result.name) ||
        typeof result.label !== "string" || !result.label || [...result.label].length > 80 ||
        typeof result.filename !== "string" || !result.filename ||
        !Number.isSafeInteger(result.bytes) || result.bytes <= 0 || !/^[a-f0-9]{64}$/.test(result.sha256))
        throw new Error("Processing returned invalid model result details.");
    resultType.validate(result);
}

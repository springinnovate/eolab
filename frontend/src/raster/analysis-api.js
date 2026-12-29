/** Same-origin adapters for rendering-independent raster analysis. */

import { rasterSourceReference } from "../raster-source.js";

import {
    normalizeRasterSamplingArea,
    validateRasterStatisticsForSelection,
} from "./statistics.js";
import { normalizeCategoryValues, rasterStatisticsMatchCategories } from "./categorical-statistics.js";
import { histogramShapeError, histogramValueRange } from "./histogram-bins.js";
import {
    normalizeRasterPairedSamplingArea,
    validateRasterPairedStatisticsForSelection,
} from "./paired-statistics.js";

/**
 * Represent one browser-safe raster-analysis failure.
 *
 * @property {number} status Analysis API HTTP response status.
 * @property {string|null} code Machine-readable failure classification.
 */
export class RasterAnalysisRequestError extends Error {
    /**
     * Create an analysis failure.
     *
     * @param {string} message Concise user-facing failure explanation.
     * @param {number} status Analysis API HTTP response status.
     * @param {string|null} [code=null] Optional machine-readable failure code.
     */
    constructor(message, status, code = null) {
        super(message);
        this.name = "RasterAnalysisRequestError";
        this.status = status;
        this.code = code;
    }
}

/**
 * Distinguish temporary statistics admission conflicts from invalid requests.
 * @param {Error} error Current analysis failure.
 * @return {boolean} Whether waiting and retrying may acquire read capacity.
 */
export function isRasterStatisticsCapacityError(error) {
    return error instanceof RasterAnalysisRequestError && error.status === 409 &&
        error.code === "statistics_capacity_busy";
}

/**
 * Convert one failed analysis response into a browser-safe error.
 *
 * @param {Response} response Failed analysis response.
 * @param {string} action User-facing request description.
 * @return {Promise<RasterAnalysisRequestError>} Structured detail or a status
 * fallback.
 */
async function analysisRequestError(response, action) {
    const fallbackMessage = `${action} failed (${response.status})`;
    if (!response.headers.get("content-type")?.toLowerCase().includes(
        "application/json"
    )) {
        return new RasterAnalysisRequestError(fallbackMessage, response.status);
    }
    try {
        const errorDocument = await response.json();
        const detail = errorDocument.detail;
        const message = typeof detail === "string" ? detail : detail?.message;
        return new RasterAnalysisRequestError(
            typeof message === "string" && message.trim() !== ""
                ? message
                : fallbackMessage,
            response.status,
            typeof detail?.code === "string" ? detail.code : null
        );
    } catch {
        return new RasterAnalysisRequestError(fallbackMessage, response.status);
    }
}

/**
 * Read one band-one pixel from the selected raster source.
 *
 * @param {Object} item Catalog Item or original-source descriptor.
 * @param {{longitude: number, latitude: number}} position WGS 84 position.
 * @param {AbortSignal} signal Cancellation signal for a superseded position.
 * @param {typeof globalThis.fetch} [fetchImplementation=globalThis.fetch]
 * Browser fetch implementation.
 * @return {Promise<Object>} Source cell, bounds state, and value.
 * @throws {RasterAnalysisRequestError} If EOLab cannot sample the raster.
 */
export async function sampleRasterPixel(
    item,
    position,
    signal,
    fetchImplementation = globalThis.fetch
) {
    const response = await fetchImplementation.call(
        globalThis,
        "/api/raster-analysis/pixels",
        {
            method: "POST",
            headers: {
                Accept: "application/json",
                "Content-Type": "application/json",
                "X-EOLab-Processing": "1",
                ...(rasterSourceReference(item).kind === "uploadedRaster" ? {"X-EOLab-Uploads": "1"} : {})
            },
            body: JSON.stringify({
                ...analysisSourceBody(item),
                longitude: position.longitude,
                latitude: position.latitude
            }),
            signal, credentials: "same-origin", cache: "no-store"
        }
    );
    if (!response.ok) {
        throw await analysisRequestError(response, "Pixel sample request");
    }
    return response.json();
}

/**
 * Decode one row-major cell per sample and verify membership against the plotted counts.
 * @param {Object} statistics Validated grid dimensions and histogram from the server.
 * @return {Promise<Uint8Array>} Zero for excluded cells and one-based bin numbers elsewhere.
 * @throws {Error} If the payload cannot represent this bounded distribution.
 */
async function decodeSpatialPattern(statistics) {
    const {data, encoding} = statistics.spatialPattern ?? {};
    const size = statistics.sampleWidth * statistics.sampleHeight;
    const invalid = new Error("The spatial pattern does not match this histogram.");
    if (typeof data !== "string" || data.length > 4 * Math.ceil(size / 3) ||
        (encoding !== "raw" && encoding !== "gzip")) throw invalid;
    const bytes = Uint8Array.from(atob(data), character => character.charCodeAt(0));
    let cells = bytes;
    if (encoding === "gzip") {
        cells = new Uint8Array(size);
        const reader = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip")).getReader();
        let offset = 0;
        while (true) {
            const {value, done} = await reader.read();
            if (done) break;
            if (offset + value.length > size) {
                await reader.cancel();
                throw invalid;
            }
            cells.set(value, offset);
            offset += value.length;
        }
        if (offset !== size) throw invalid;
    } else if (bytes.length !== size) throw invalid;
    const {counts} = statistics.windowHistogram ?? statistics.histogram;
    const observed = new Uint32Array(counts.length + 1);
    for (const id of cells) {
        if (id > counts.length) throw invalid;
        observed[id]++;
    }
    if (counts.some((count, index) => count !== observed[index + 1])) throw invalid;
    return cells;
}

/**
 * Load bounded band-1 statistics for one original raster and sampling area.
 *
 * @param {Object} item Catalog Item or original-source descriptor.
 * @param {Object} samplingArea Whole raster, rectangle, geodesic box, filtered vector source or private polygon reference.
 * @param {AbortSignal} signal Cancellation signal for stale UI intent.
 * @param {typeof globalThis.fetch} [fetchImplementation=globalThis.fetch]
 * Browser fetch implementation.
 * @param {number[]|null} [categoryValues=null] Optional exact category codes.
 * @param {[number,number]|null} [histogramRange=null] Inclusive value limits for a histogram of the same sample.
 * @param {"nonzero"|{direction:"below"|"above",value:number}|null} [histogramFilter=null] Exclude zero or values strictly beyond a cutoff before computing the distribution.
 * @param {boolean} [includeSpatialPattern=false] Request bin membership for one inspected continuous chart.
 * @return {Promise<Object>} Validated statistics with optional window, category distribution or decoded spatialPattern bytes.
 * @throws {Error} If the area or response violates the analysis contract.
 */
export async function loadRasterStatistics(
    item,
    samplingArea,
    signal,
    fetchImplementation = globalThis.fetch,
    categoryValues = null,
    histogramRange = null,
    histogramFilter = null,
    includeSpatialPattern = false
) {
    const normalizedArea = normalizeRasterSamplingArea(samplingArea);
    const codes = categoryValues === null ? null : normalizeCategoryValues(categoryValues);
    const requestDocument = analysisSourceBody(item);
    if (normalizedArea.kind === "selectedArea") {
        requestDocument.selectedBounds = normalizedArea.selectedBounds;
    }
    if (normalizedArea.kind === "samplingBox") {
        requestDocument.samplingBox = normalizedArea.samplingBox;
    } else if (normalizedArea.kind === "catalogSelection") {
        requestDocument.catalogSelection = normalizedArea.catalogSelection;
    } else if (normalizedArea.kind === "polygonArea") {
        requestDocument.polygonArea = normalizedArea.polygonArea;
    }
    if (codes !== null) requestDocument.categoryValues = codes;
    if (histogramRange !== null) requestDocument.histogramRange = histogramRange;
    if (histogramFilter !== null) requestDocument.histogramFilter = histogramFilter;
    if (includeSpatialPattern) requestDocument.includeSpatialPattern = true;
    const response = await requestRasterStatistics(item, requestDocument, signal, fetchImplementation);
    const statistics = validateRasterStatisticsForSelection(await response.json(), normalizedArea);
    if (!rasterStatisticsMatchCategories(statistics, codes)) {
        throw new Error("Raster statistics returned a different category classification.");
    }
    if (histogramRange !== null) {
        const bins = statistics.windowHistogram;
        const integer = Boolean(statistics.histogram.integerBinWidth);
        if (histogramShapeError(bins) || Boolean(bins.integerBinWidth) !== integer ||
            bins.counts.reduce((sum, count) => sum + count, 0) > statistics.validSampleCount) {
            throw new Error("The histogram returned invalid bins for this value range.");
        }
        const [first, last] = histogramValueRange(bins);
        if (first !== (integer ? Math.ceil(histogramRange[0]) : histogramRange[0]) ||
            last !== (integer ? Math.floor(histogramRange[1]) : histogramRange[1])) {
            throw new Error("The histogram returned invalid bins for this value range.");
        }
    }
    if (includeSpatialPattern) return {...statistics, spatialPattern: await decodeSpatialPattern(statistics)};
    return statistics;
}

/** Read the selected statistics from one window of one original raster.
 * @param {Object} source Original raster identity.
 * @param {Object} box Validated sampling box with its center and side length.
 * @param {import("../sampling-box-statistics.js").BoxStatistic[]} statistics Ordered box statistics to calculate together.
 * @param {AbortSignal} signal Aborts the read when the box changes.
 * @param {typeof fetch} [fetchImplementation=globalThis.fetch] Same-origin transport.
 * @return {Promise<import("../sampling-box-statistics.js").SamplingBoxPreview>} Sample method and one result per requested statistic.
 * @throws {Error} If the request fails or the returned values do not match the request.
 */
export async function loadSamplingBoxPreview(source, box, statistics, signal, fetchImplementation = globalThis.fetch) {
    const response = await requestRasterStatistics(source,
        {...analysisSourceBody(source), samplingBox: box, measure: "preview", previewStatistics: statistics}, signal, fetchImplementation);
    const preview = await response.json();
    if (!["exact", "estimated", "unavailable"].includes(preview?.method) ||
        !Array.isArray(preview.values) || preview.values.length !== statistics.length ||
        preview.values.some(row => !row || !(row.unit === null || typeof row.unit === "string") ||
            (row.value === null ? preview.method === "estimated" : !Number.isFinite(row.value) || preview.method === "unavailable"))) {
        throw new Error("The sampling-box statistics could not be read.");
    }
    return preview;
}

/** Post an authorized statistic request and translate structured analysis errors.
 * @param {Object} item Original raster identity.
 * @param {Object} requestDocument Path-free source, sampling area and requested measure.
 * @param {AbortSignal} signal Cancellation of superseded work.
 * @param {typeof fetch} fetchImplementation Same-origin transport.
 * @return {Promise<Response>} Successful response ready for its statistic-specific decoder.
 * @throws {RasterAnalysisRequestError} If the statistics service rejects the request.
 */
async function requestRasterStatistics(item, requestDocument, signal, fetchImplementation) {
    const response = await fetchImplementation.call(
        globalThis,
        "/api/raster-analysis/statistics",
        {
            method: "POST",
            headers: {
                Accept: "application/json",
                "Content-Type": "application/json",
                "X-EOLab-Processing": "1",
                ...(requestDocument.catalogSelection?.uploadId || requestDocument.catalogSelection?.filter.rules.some(rule => rule.operator === "intersects") || rasterSourceReference(item).kind === "uploadedRaster" ? { "X-EOLab-Uploads": "1" } : {}),
            },
            body: JSON.stringify(requestDocument),
            signal, credentials: "same-origin", cache: "no-store"
        }
    );
    if (!response.ok) {
        throw await analysisRequestError(
            response,
            "Raster statistics request"
        );
    }
    return response;
}

/**
 * Load bounded paired statistics for two ordered original raster sources.
 *
 * @param {Object} xItem Raster source assigned to the X reference grid.
 * @param {Object} yItem Raster source aligned to X, possibly the same source.
 * @param {Object} samplingArea Whole overlap, rectangle, geodesic box, filtered vector source or private polygon reference.
 * @param {AbortSignal} signal Cancellation signal for stale pair intent.
 * @param {typeof globalThis.fetch} [fetchImplementation=globalThis.fetch]
 * Browser fetch implementation.
 * @param {import("./paired-statistics.js").PairedHistogramWindow|null} [histogramWindow=null]
 * Inclusive value limits for recounting this pair without changing its full distribution.
 * @return {Promise<Object>} Validated 2D histogram and marginals.
 * @throws {Error} If request or response violates the paired contract.
 */
export async function loadRasterPairedStatistics(
    xItem,
    yItem,
    samplingArea,
    signal,
    fetchImplementation = globalThis.fetch,
    histogramWindow = null
) {
    const normalizedArea = normalizeRasterPairedSamplingArea(samplingArea);
    const requestDocument = {
        xRaster: rasterSourceReference(xItem),
        yRaster: rasterSourceReference(yItem),
    };
    if (histogramWindow) requestDocument.histogramWindow = histogramWindow;
    if (normalizedArea.kind === "selectedArea") {
        requestDocument.selectedBounds = normalizedArea.selectedBounds;
    }
    if (normalizedArea.kind === "samplingBox") requestDocument.samplingBox = normalizedArea.samplingBox;
    if (normalizedArea.kind === "catalogSelection") requestDocument.catalogSelection = normalizedArea.catalogSelection;
    if (normalizedArea.kind === "polygonArea") requestDocument.polygonArea = normalizedArea.polygonArea;
    const response = await fetchImplementation.call(
        globalThis,
        "/api/raster-analysis/paired-statistics",
        {
            method: "POST",
            headers: {
                Accept: "application/json",
                "Content-Type": "application/json",
                "X-EOLab-Processing": "1",
                ...(normalizedArea.catalogSelection?.uploadId || normalizedArea.catalogSelection?.filter.rules.some(rule => rule.operator === "intersects") || [requestDocument.xRaster, requestDocument.yRaster].some(source => source.kind === "uploadedRaster") ? { "X-EOLab-Uploads": "1" } : {}),
            },
            body: JSON.stringify(requestDocument),
            signal, credentials: "same-origin", cache: "no-store"
        }
    );
    if (!response.ok) {
        throw await analysisRequestError(
            response,
            "Paired raster statistics request"
        );
    }
    return validateRasterPairedStatisticsForSelection(
        await response.json(),
        normalizedArea,
        histogramWindow
    );
}

/** Build analysis fields for a Catalog raster or an explicit source selection.
 * @param {Object} value Catalog Item or source descriptor.
 * @return {Object} Path-free analysis request fields.
 * @throws {TypeError} If the source identity is invalid.
 */
function analysisSourceBody(value) {
    const source = rasterSourceReference(value);
    return source.kind !== undefined || source.variable !== undefined ? {source} : {...source};
}

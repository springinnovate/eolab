/** Numeric ranges and response validation for single-raster histogram bins. */

/**
 * @typedef {Object} HistogramBins
 * @property {number[]} counts Number of valid sampled pixels in each bin.
 * @property {number[]} edges Ordered plot boundaries, including the final right edge.
 * @property {number} [integerBinWidth] Integers per full bin. The final bin may be shorter.
 */

/** Read the displayed value limits for one bin or the entire histogram.
 * @param {HistogramBins} histogram Validated numeric distribution.
 * @param {number} [index] Bin index. Omit for the full range.
 * @return {[number,number]} First and last values, inside the half-unit plot edges for integers.
 */
export function histogramValueRange({edges, integerBinWidth}, index) {
    const padding = integerBinWidth ? 0.5 : 0;
    const rightEdge = index === undefined ? edges.at(-1) : edges[index + 1];
    return [edges[index ?? 0] + padding, rightEdge - padding];
}

/** Position bars in a compact overview, including a shorter last integer group.
 * @param {{counts:number[],edges?:number[],integerBinWidth?:number}} histogram Numeric bins or a counts-only preview.
 * @return {number[]} Edges relative to the overview's left side, in integers or continuous bin slots.
 */
export function histogramOverviewEdges(histogram) {
    return histogram.integerBinWidth ? histogram.edges.map(edge => edge - histogram.edges[0])
        : Array.from({length:histogram.counts.length + 1}, (_, i) => i);
}

/** Identify invalid counts or boundaries in a numeric histogram received from the API.
 * @param {HistogramBins|null|undefined} histogram Unvalidated full or zoomed distribution.
 * @return {"histogram counts"|"histogram edges"|null} Invalid field group, or null for a valid shape.
 */
export function histogramShapeError(histogram) {
    const {counts, edges, integerBinWidth} = histogram ?? {};
    const integer = integerBinWidth !== undefined;
    if (!Array.isArray(counts) || !counts.length || counts.length > 64 ||
        (!integer && counts.length !== 64) || !counts.every(count => Number.isSafeInteger(count) && count >= 0)) {
        return "histogram counts";
    }
    if (!Array.isArray(edges) || edges.length !== counts.length + 1 ||
        !edges.every((edge, i) => Number.isFinite(edge) && (i === 0 || edge > edges[i - 1]))) {
        return "histogram edges";
    }
    if (integer && (!Number.isSafeInteger(integerBinWidth) || integerBinWidth < 1 ||
        !edges.every(edge => Math.abs(edge % 1) === 0.5) ||
        !counts.every((_, i) => i === counts.length - 1
            ? edges[i + 1] - edges[i] <= integerBinWidth : edges[i + 1] - edges[i] === integerBinWidth))) {
        return "histogram edges";
    }
    return null;
}

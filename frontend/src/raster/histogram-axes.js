/** Compute histogram scales and format the measured values shown on their axes and bins. */

import { createHistogramAxis } from "./histogram-axis-scale.js";
import { histogramValueRange } from "./histogram-bins.js";
import { formatRasterValue } from "./value-format.js";

/** @type {number} Default 1D bar height in CSS pixels and fixed reference for automatic scale selection. */
export const HISTOGRAM_PLOT_HEIGHT = 116;

/** Format a histogram limit or bin width for a compact panel.
 * @param {number} value Finite raster value or interval width.
 * @param {number} precision Maximum number of significant digits to display.
 * @param {string} [unit=""] Display unit of the measured raster value.
 * @return {string} Compact measurement in grouped decimal or scientific notation with its unit.
 */
export function formatHistogramMagnitude(value, precision, unit = "") {
    const magnitude = Math.abs(value);
    const number = value.toLocaleString("en-US", {
        maximumSignificantDigits: precision,
        notation: magnitude >= 1e9 || (magnitude > 0 && magnitude < 1e-4) ? "scientific" : "standard",
    });
    return formatRasterValue(number, unit);
}

/**
 * Format a tick with enough precision for its spacing, without scientific
 * notation for ordinary values or floating-point tails around zero.
 * @param {number} value Tick value.
 * @param {number} step Distance between adjacent ticks.
 * @return {string} Compact, distinct numeric label.
 */
export function formatHistogramTick(value, step) {
    if (Math.abs(value) < Math.abs(step) * 1e-8 || value === 0) return "0";
    const magnitude = Math.floor(Math.log10(Math.abs(value)));
    const precision = Math.min(15, Math.max(0, magnitude - Math.floor(Math.log10(step)) + 1));
    if (Math.abs(value) >= 1e6 || Math.abs(value) < 0.001) {
        const [mantissa, exponent] = value.toExponential(Math.max(1, precision)).split("e");
        return `${Number(mantissa)}e${Number(exponent)}`;
    }
    return String(Number(value.toFixed(Math.min(15, Math.max(0, 1 - Math.floor(Math.log10(step)))))));
}

/**
 * Show both edges of a histogram bin with enough precision to distinguish them.
 * @param {number} minimum Lower bin edge in the source band's units.
 * @param {number} maximum Upper bin edge in the source band's units.
 * @param {string} unit Display unit for this axis.
 * @param {number} [offset=0] Shared offset printed on the axis for closely spaced values.
 * @return {string} Compact bin interval and its unit, with an offset hint when applicable.
 */
export function formatHistogramBinRange(minimum, maximum, unit, offset = 0) {
    const step = (maximum - minimum) / 100;
    const range = `${formatHistogramTick(minimum - offset, step)}–${formatHistogramTick(maximum - offset, step)}`;
    return formatRasterValue(range, unit) + (offset ? " + axis offset" : "");
}

/** Label the integer or inclusive group of integers represented by a bar.
 * @param {import("./histogram-bins.js").HistogramBins} bins Integer histogram.
 * @param {number} index Index of the inspected bar.
 * @return {string} A whole value such as "2" or a range such as "10–19".
 */
export function integerBinLabel(bins, index) {
    const [first, last] = histogramValueRange(bins, index);
    return first === last ? String(first) : `${first}–${last}`;
}

/** Center labels on integer bins, thinning to whole-number axis ticks when space is tight.
 * @param {import("./histogram-bins.js").HistogramBins} bins Integer histogram.
 * @param {ReturnType<typeof createHistogramAxis>} axis Displayed raster-value axis.
 * @param {number} width Available plot width in CSS pixels.
 * @return {{ticks:{fraction:number,label:string}[],edgeLabels:boolean}} Positioned labels and endpoint alignment.
 */
function integerHistogramTicks(bins, axis, width) {
    const ticks = bins.counts.map((_, i) => ({
        fraction: axis.position((bins.edges[i] + bins.edges[i + 1]) / 2), label: integerBinLabel(bins, i),
    }));
    if (ticks.length === 1 || ticks.every(({label}, i) =>
        (bins.edges[i + 1] - bins.edges[i]) / (axis.maximum - axis.minimum) * width >= label.length * 7 + 8)) {
        return {ticks, edgeLabels:false};
    }
    const [first, last] = histogramValueRange(bins);
    const labelSpace = Math.max(String(first).length, String(last).length) * 7 + 16;
    const intervals = Math.max(1, Math.min(4, Math.floor(width / labelSpace) - 1));
    const values = new Set(Array.from({length:intervals + 1}, (_, i) => Math.round(first + (last - first) * i / intervals)));
    return {ticks:Array.from(values, value => ({fraction:axis.position(value), label:String(value)})), edgeLabels:true};
}

/**
 * Create linear x ticks and a zero-based percentage scale for one chart.
 * Actual bin edges, not sample extrema, define the x domain (including padded
 * constant-value bins). A labeled offset preserves small differences around
 * large values without overlapping long tick labels.
 * @param {Object} statistics Validated histogram counts and edges.
 * @param {number} plotWidth Horizontal drawing space in CSS pixels.
 * @param {Object|null} [axes=null] Resolved display-only x/y transforms.
 * @return {Object} X domain, positioned labels, optional offset, and y maximum.
 */
export function histogramScales(statistics, plotWidth, axes = null) {
    const { counts, edges } = statistics.histogram;
    const distribution = { edges, counts, total: statistics.validSampleCount };
    const xAxis = axes?.x ?? createHistogramAxis(distribution);
    const yAxis = axes?.y ?? createHistogramAxis({ ...distribution, frequency: true, nice: true });
    const { minimum, maximum, offset } = xAxis;
    const span = maximum - minimum;
    if (statistics.histogram.integerBinWidth) {
        return {minimum, maximum, span, offset:0, ...integerHistogramTicks(statistics.histogram, xAxis, plotWidth),
            maximumPercent:yAxis.maximum, xAxis, yAxis};
    }
    /** Format a fractional position; intervals determine numeric precision. */
    const label = (fraction, intervals) => formatHistogramTick(
        xAxis.valueAt(fraction) - offset, span / intervals
    );
    const longest = Math.max(...[0, 0.25, 0.5, 0.75, 1].map(fraction => label(fraction, 4).length));
    const intervals = plotWidth >= 4 * (longest * 7 + 16) ? 4 : 2;
    const ticks = Array.from({ length: intervals + 1 }, (_, index) => ({
        fraction: index / intervals, label: label(index / intervals, intervals),
    }));
    return { minimum, maximum, span, offset, ticks, edgeLabels:true, maximumPercent: yAxis.maximum, xAxis, yAxis };
}

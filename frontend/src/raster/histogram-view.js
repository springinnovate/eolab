/**
 * SVG presentation adapter for raster histograms.
 *
 * This module renders and clears a numeric histogram from already
 * validated statistics and a committed raster style. Statistics loading,
 * percentile decisions, and broader controls visibility remain outside it.
 */
import { formatRasterLabelWithUnit, formatRasterValue } from "./value-format.js";
import { getRasterStyleColor } from "./style.js";
import { scaleLinear } from "d3";
import { bindChartInspection, createChartTooltip, drawChartAxes } from "../charts/chart-presentation.js";
import { formatHistogramBinRange, formatHistogramTick, HISTOGRAM_PLOT_HEIGHT, histogramScales, integerBinLabel } from "./histogram-axes.js";
import { appendHistogramThresholdMarkers } from "./histogram-threshold-markers.js";
import { drawHistogramStatisticMarkers } from "./histogram-statistic-markers.js";

const SVG_NAMESPACE = "http://www.w3.org/2000/svg";
const HISTOGRAM_CHART_WIDTH = 640;
const chartObservers = new WeakMap();

/** Distinguish rare values from empty bins and almost-full bins from full coverage.
 * @param {number} percent Share of valid sampled pixels in one bin, from 0 to 100.
 * @return {string} Percentage for the tooltip and accessible name.
 */
export function formatBinShare(percent) {
    const rounded = percent.toFixed(2);
    if (percent > 0 && rounded === "0.00") return "<0.01%";
    if (percent < 100 && rounded === "100.00") return ">99.99%";
    return rounded + "%";
}

/**
 * Draw candidate style thresholds above the plot.
 *
 * @param {SVGSVGElement} chart Histogram chart element.
 * @param {Object} plot Plot coordinates in SVG units.
 * @param {Object} scales Validated histogram scales.
 * @param {Array<{label:string,value:number,color:string}>} markers Candidate
 * style thresholds.
 * @param {string} valueUnit Display unit of the sampled raster band.
 * @param {Document} documentContext DOM document; injectable for tests.
 * @return {SVGElement[]} Focusable threshold markers.
 */
function drawHistogramThresholdMarkers(
    chart,
    plot,
    scales,
    markers,
    valueUnit,
    documentContext
) {
    if (markers.length === 0) return [];
    const group = documentContext.createElementNS(SVG_NAMESPACE, "g");
    group.classList.add("raster-histogram-thresholds");
    const right = plot.left + plot.width;
    const projected = markers.flatMap((marker, index) => {
        const fraction = scales.xAxis.position(marker.value);
        return Number.isFinite(fraction) ? [{
            ...marker, id: String(index), label: marker.label.slice(0, 1).toUpperCase(),
            description: `${marker.label} at ${formatRasterValue(marker.value, valueUnit)}`,
            position: Math.max(plot.left, Math.min(right, plot.left + fraction * plot.width)),
        }] : [];
    });
    const targets = appendHistogramThresholdMarkers(documentContext, group, projected, {
        axis: "x", edge: plot.top, guideEnd: plot.bottom, minimum: plot.left, maximum: right, glyphSize: 10,
    });
    chart.append(group);
    return targets;
}

/**
 * Render the validated bins and retain keyboard focus through redraws.
 *
 * SVG elements do not implement HTMLElement.hidden, so visibility is changed
 * through the actual attribute that the stylesheet consumes.
 *
 * @param {SVGSVGElement} chart Histogram chart element.
 * @param {Object} statistics Validated raster statistics.
 * @param {Object} style Committed raster color-map style.
 * @param {Document} documentContext DOM document; injectable for tests.
 * @param {number} width Current chart content width in CSS pixels.
 * @param {string} valueUnit Display unit of the sampled raster band.
 * @param {Array<{label:string,value:number,color:string}>} markers Candidate
 * style thresholds.
 * @param {Object|null} axes Optional resolved x/y display transforms.
 * @param {import("./histogram-statistic-markers.js").HistogramAnnotationOptions|null} annotations Selected sample values and copy action.
 * @param {((layout:HistogramPlot)=>void)|null} onPlot Receive the new bar geometry after each draw.
 * @return {void}
 */
function drawRasterHistogramChart(
    chart,
    statistics,
    style,
    documentContext,
    width,
    valueUnit,
    markers,
    axes,
    annotations,
    onPlot
) {
    const focusedElement = chart.contains(documentContext.activeElement) ? documentContext.activeElement : null;
    const focusedBin = focusedElement?.getAttribute("data-bin-index");
    const focusedMarker = focusedElement?.getAttribute("data-threshold-id");
    const focusedStatistic = focusedElement?.getAttribute("data-statistic-label");
    const { counts, edges, integerBinWidth } = statistics.histogram;
    // A compact panel can shorten the bars without scaling the text or changing the automatic scale.
    const plotHeight = Number(documentContext.defaultView?.getComputedStyle?.(chart)
        .getPropertyValue("--histogram-plot-height")) || HISTOGRAM_PLOT_HEIGHT;
    const plot = {left: 36, top: 28, width: width - 42, height: plotHeight, bottom: 28 + plotHeight};
    const scales = histogramScales(statistics, plot.width, axes);
    const yTicks = [0, 0.5, 1];
    const yLabels = yTicks.map(fraction => formatHistogramTick(scales.yAxis.valueAt(fraction),
        scales.yAxis.scale === "log" ? scales.yAxis.valueAt(fraction) / 10 : (scales.yAxis.maximum - scales.yAxis.minimum) / 2));
    const caption = [
        valueUnit,
        scales.offset ? `offset ${scales.offset >= 0 ? "+" : ""}${scales.offset}` : "",
        scales.xAxis.scale === "log" ? "log" : "",
    ].filter(Boolean).join(" · ");
    const height = plot.bottom + (caption ? 33 : 19);
    chart.setAttribute("preserveAspectRatio", "none");
    chart.setAttribute("role", "group");
    chart.setAttribute("tabindex", "-1");
    const bars = [];
    const title = documentContext.createElementNS(SVG_NAMESPACE, "title");
    const provenance = statistics.estimated
        ? "Estimated"
        : "Exact";
    const markerDescription = markers.length === 0
        ? ""
        : " Markers: " + markers.map((marker) =>
            `${marker.label} at ${formatRasterValue(marker.value, valueUnit)}`
        ).join(", ") + ".";
    title.textContent =
        `${provenance} band 1 histogram with ${counts.length} bins from ` +
        `${statistics.validSampleCount.toLocaleString()} valid values. ` +
        `Values range from ${formatRasterValue(statistics.sampleMinimum, valueUnit)} to ${formatRasterValue(statistics.sampleMaximum, valueUnit)}. ` +
        (statistics.percentiles ? `The 5th, 50th, and 95th percentiles are ${formatRasterValue(statistics.percentiles.p05, valueUnit)}, ` +
        `${formatRasterValue(statistics.percentiles.p50, valueUnit)}, and ${formatRasterValue(statistics.percentiles.p95, valueUnit)}. ` : "") +
        `Horizontal axis: ${formatRasterLabelWithUnit("Raster value", valueUnit)}${scales.offset === 0 ? "" : `, tick offset ${scales.offset}`}. ` +
        `Vertical axis: percentage of valid sampled pixels, from ${scales.yAxis.minimum} to ${scales.maximumPercent}%. ` +
        `X scale: ${scales.xAxis.scale}; Y scale: ${scales.yAxis.scale}. ` +
        markerDescription;
    chart.replaceChildren(title);
    const axisGroup = drawChartAxes(documentContext, chart, plot,
        {scale: scaleLinear([0, 1], [plot.left, plot.left + plot.width]), values: scales.ticks.map(tick => tick.fraction),
            format: fraction => scales.ticks.find(tick => tick.fraction === fraction).label, edgeLabels: scales.edgeLabels},
        {scale: scaleLinear([0, 1], [plot.bottom, plot.top]), values: yTicks,
            format: fraction => yLabels[yTicks.indexOf(fraction)]},
        caption ? [{text: caption, x: plot.left + plot.width / 2, y: plot.bottom + 29}] : []);
    for (const tick of axisGroup.querySelector(".series-chart-y-axis").querySelectorAll("text")) {
        if (tick.textContent.length > 4) {
            tick.setAttribute("textLength", String(plot.left - 10));
            tick.setAttribute("lengthAdjust", "spacingAndGlyphs");
        }
    }
    for (const [binIndex, count] of counts.entries()) {
        const samplePercent = count / statistics.validSampleCount * 100;
        const share = formatBinShare(samplePercent);
        const interval = scales.xAxis.interval(edges[binIndex], edges[binIndex + 1]);
        if (interval === null) continue;
        const barHeight = Math.max(0, Math.min(1, scales.yAxis.position(samplePercent))) * plot.height;
        const x = plot.left + interval[0] * plot.width;
        const barWidth = (interval[1] - interval[0]) * plot.width * (integerBinWidth ? 1 : 0.9);
        const bar = documentContext.createElementNS(SVG_NAMESPACE, "rect");
        bar.classList.add("raster-histogram-bar");
        bar.setAttribute("tabindex", "0");
        bar.setAttribute("role", "img");
        bar.setAttribute("data-bin-index", String(binIndex));
        if (samplePercent > scales.yAxis.maximum || samplePercent < scales.yAxis.minimum ||
            edges[binIndex] < scales.minimum || edges[binIndex + 1] > scales.maximum) {
            bar.classList.add("histogram-axis-clipped");
        }
        bar.setAttribute("x", String(x));
        bar.setAttribute(
            "y",
            String(plot.bottom - barHeight)
        );
        bar.setAttribute("width", String(barWidth));
        bar.setAttribute("height", String(barHeight));
        const binMidpoint = edges[binIndex] / 2 + edges[binIndex + 1] / 2;
        bar.style.fill = getRasterStyleColor(style, binMidpoint);
        const rangeLabel = integerBinWidth
            ? formatRasterValue(integerBinLabel(statistics.histogram, binIndex), valueUnit)
            : formatHistogramBinRange(edges[binIndex], edges[binIndex + 1], valueUnit, scales.offset);
        const binDescription = integerBinWidth
            ? `${rangeLabel}, ${count.toLocaleString()} pixels, ${share} of the valid sample.` :
            `Bin midpoint ${formatRasterValue(binMidpoint, valueUnit)}; ` +
            `${share} of the valid sample ` +
            `(${count.toLocaleString()} pixels). Value range ` +
            `${formatRasterValue(edges[binIndex], valueUnit)} to ` +
            `${formatRasterValue(edges[binIndex + 1], valueUnit)}.`;
        bar.setAttribute("aria-label", binDescription);
        chart.append(bar);
        bars.push({binIndex, bar, center: x + barWidth / 2, rangeLabel, share,
            left: x, right: x + barWidth, fill: bar.style.fill});
    }
    const {padding, targets} = annotations ? drawHistogramStatisticMarkers(chart, plot, scales.xAxis.position, annotations)
        : {padding:0, targets:[]};
    chart.style.height = `${height + padding}px`;
    chart.setAttribute("viewBox", `0 ${-padding} ${width} ${height + padding}`);
    const thresholdTargets = drawHistogramThresholdMarkers(
        chart,
        plot,
        scales,
        markers,
        valueUnit,
        documentContext
    );
    const tooltip = createChartTooltip(documentContext, chart);
    let activeBar = null;
    const inspectionState = {focused: null, hovered: null};
    /** Show one bin's exact counts through the shared chart inspection contract.
     * @param {{binIndex:number,bar:SVGRectElement,center:number,rangeLabel:string,share:string}|null} inspection Inspected bin, or dismissal.
     * @return {void}
     */
    const inspectBin = inspection => {
        activeBar?.classList.remove("is-hovered");
        activeBar = inspection?.bar ?? null;
        if (!inspection) { tooltip.hide(); return; }
        activeBar.classList.add("is-hovered");
        const {binIndex, center, rangeLabel, share} = inspection;
        const count = counts[binIndex];
        tooltip.show(rangeLabel + "\n" +
            `${count.toLocaleString()} pixels · ${share} of sample`, center);
    };
    for (const inspection of bars) {
        bindChartInspection(inspection.bar, inspection, inspectBin, inspectionState);
    }
    chart.setAttribute("aria-label", title.textContent);
    chart.removeAttribute("hidden");
    onPlot?.({top:plot.top, bottom:plot.bottom, bars});
    if (focusedStatistic != null) {
        (targets.find(target => target.getAttribute("data-statistic-label") === focusedStatistic) ?? chart).focus({preventScroll:true});
    } else if (focusedMarker != null) {
        (thresholdTargets.find(marker => marker.getAttribute("data-threshold-id") === focusedMarker) ?? chart)
            .focus({preventScroll: true});
    } else if (focusedBin != null) {
        (bars.find(item => String(item.binIndex) === focusedBin)?.bar ?? chart).focus({preventScroll: true});
    }
}

/** @typedef {{top:number,bottom:number,bars:Array<{bar:SVGRectElement,binIndex:number,left:number,right:number,fill:string}>}} HistogramPlot */

/**
 * Render histogram bars, ticks, raster-value units, and inspection in the chart SVG.
 * The adjacent bar-height controls supply the visible Y-axis label.
 * Resize observation keeps fonts/margins in CSS pixels rather than shrinking
 * labels along with the bars. Re-render/clear disconnects the previous owner.
 * @param {SVGSVGElement} chart Histogram SVG (static or dynamically created).
 * @param {Object} statistics Validated current statistics, with nonempty bins.
 * @param {Object} style Committed raster color-map style.
 * @param {Document} [documentContext=globalThis.document] Owning DOM document.
 * @param {string} [valueUnit=""] Display unit of the sampled raster band.
 * @param {Array<{label:string,value:number,color:string}>} [markers=[]]
 * Candidate style thresholds drawn over the distribution.
 * @param {Object|null} [axes=null] Optional resolved x/y display transforms.
 * @param {import("./histogram-statistic-markers.js").HistogramAnnotationOptions|null} [annotations=null] Sample values annotated on this histogram.
 * @param {((layout:HistogramPlot)=>void)|null} [onPlot] Update linked inspection after drawing or resizing.
 * @return {void}
 * @throws {TypeError} If marker identity, value, or color is invalid.
 */
export function renderRasterHistogramChart(
    chart,
    statistics,
    style,
    documentContext = globalThis.document,
    valueUnit = "",
    markers = [],
    axes = null,
    annotations = null,
    onPlot = null
) {
    if (
        !Array.isArray(markers) ||
        markers.some((marker) => (
            marker === null ||
            typeof marker !== "object" ||
            typeof marker.label !== "string" ||
            marker.label === "" ||
            !Number.isFinite(marker.value) ||
            !/^#[0-9a-f]{6}$/i.test(marker.color)
        ))
    ) {
        throw new TypeError("Raster histogram threshold markers are invalid");
    }
    chartObservers.get(chart)?.disconnect();
    chartObservers.delete(chart);
    let width = Math.max(180, chart.clientWidth || HISTOGRAM_CHART_WIDTH);
    drawRasterHistogramChart(
        chart,
        statistics,
        style,
        documentContext,
        width,
        valueUnit,
        markers,
        axes,
        annotations,
        onPlot
    );
    const Observer = documentContext.defaultView?.ResizeObserver;
    if (!Observer) return;
    /** Refit live coordinates; never redraw a replaced or cleared chart. */
    const observer = new Observer(entries => {
        if (chartObservers.get(chart) !== observer) return;
        const nextWidth = entries[0]?.contentRect.width;
        // Ignore hidden/detached charts; they redraw when visible again.
        if (!(nextWidth > 0) || Math.abs(nextWidth - width) < 0.5) return;
        width = Math.max(180, nextWidth);
        drawRasterHistogramChart(
            chart,
            statistics,
            style,
            documentContext,
            width,
            valueUnit,
            markers,
            axes,
            annotations,
            onPlot
        );
    });
    chartObservers.set(chart, observer);
    observer.observe(chart);
}

/**
 * Remove a histogram and hide its SVG through the SVG attribute contract.
 *
 * @param {SVGSVGElement} chart Histogram chart element.
 * @return {void}
 */
export function clearRasterHistogramChart(chart) {
    chartObservers.get(chart)?.disconnect();
    chartObservers.delete(chart);
    chart.replaceChildren();
    chart.setAttribute("hidden", "");
}

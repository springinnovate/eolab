import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  clearRasterHistogramChart,
  renderRasterHistogramChart,
} from "../../src/raster/histogram-view.js";
import { createHistogramAxis } from "../../src/raster/histogram-axis-scale.js";
import { DEFAULT_RASTER_STYLE } from "../../src/raster/style.js";
import {
  createFakeResizeObservers,
} from "../../test-support/raster/fakes.js";
import { FakeRasterControlDocument } from "../../test-support/raster/fake-controls-document.js";
import { RASTER_STATISTICS } from "../../test-support/raster/fixtures.js";

/** Create a histogram SVG using the shared DOM fake.
 * @return {{chart:import("../../test-support/raster/fake-controls-document.js").FakeRasterControlElement,documentContext:FakeRasterControlDocument}} Isolated chart and document.
 */
function createChart() {
  const documentContext = new FakeRasterControlDocument();
  const chart = documentContext.createElementNS("http://www.w3.org/2000/svg", "svg");
  return {chart, documentContext};
}

test("raster histogram rendering displays all 64 SVG bars", () => {
  const {chart, documentContext} = createChart();
  chart.setAttribute("hidden", "");

  renderRasterHistogramChart(
    chart,
    RASTER_STATISTICS,
    DEFAULT_RASTER_STYLE,
    documentContext,
  );

  assert.equal(chart.getAttribute("hidden"), null);
  assert.equal(chart.children[0].tagName, "title");
  const bars = chart.children.filter(
    (child) => child.classNames.includes("raster-histogram-bar"),
  );
  const tooltip = chart.children.find(
    (child) => child.classNames.includes("chart-tooltip"),
  );
  assert.equal(bars.length, 64);
  assert.ok(bars.every(
    (bar) => bar.tagName === "rect" &&
      bar.classNames.includes("raster-histogram-bar") &&
      bar.children.length === 0 &&
      bar.attributes.get("aria-label").includes("Bin midpoint") &&
      bar.attributes.get("aria-label").includes("1.56% of the valid sample") &&
      /^#[0-9a-f]{6}$/.test(bar.style.fill),
  ));
  assert.equal(tooltip.tagName, "g");
  assert.equal(tooltip.getAttribute("hidden"), "");

  bars[0].dispatchEvent(new Event("pointermove"));
  assert.equal(bars[0].classList.contains("is-hovered"), true);
  assert.equal(tooltip.getAttribute("hidden"), null);
  assert.equal(tooltip.attributes.get("transform"), "translate(4 4)");
  assert.equal(tooltip.children[1].textContent, "-10–-9.375");
  assert.match(tooltip.children[2].textContent, /125 pixels · 1\.56%/);

  bars[63].dispatchEvent(new Event("pointermove"));
  assert.equal(bars[0].classList.contains("is-hovered"), false);
  assert.equal(bars[63].classList.contains("is-hovered"), true);
  assert.equal(tooltip.attributes.get("transform"), "translate(276 4)");
  bars[0].dispatchEvent(new Event("pointerleave"));
  assert.equal(tooltip.getAttribute("hidden"), null);
  bars[63].dispatchEvent(new Event("pointerleave"));
  assert.equal(bars[63].classList.contains("is-hovered"), false);
  assert.equal(tooltip.getAttribute("hidden"), "");

  assert.equal(bars[1].getAttribute("tabindex"), "0");
  bars[1].dispatchEvent(new Event("focus"));
  assert.equal(tooltip.getAttribute("hidden"), null);
  assert.equal(tooltip.children[1].textContent, "-9.375–-8.75");
  bars[63].dispatchEvent(new Event("pointermove"));
  bars[63].dispatchEvent(new Event("pointerleave"));
  assert.equal(tooltip.children[1].textContent, "-9.375–-8.75", "leaving the pointer restores the focused bin");
  const escape = new Event("keydown", {cancelable: true}); Object.defineProperty(escape, "key", {value: "Escape"});
  bars[1].dispatchEvent(escape);
  assert.equal(tooltip.getAttribute("hidden"), "");
  assert.equal(bars[1].classList.contains("is-hovered"), false);
  assert.equal(escape.defaultPrevented, true, "active inspection consumes Escape before the panel shortcut");
  const closePanel = new Event("keydown", {cancelable: true}); Object.defineProperty(closePanel, "key", {value: "Escape"});
  bars[1].dispatchEvent(closePanel);
  assert.equal(closePanel.defaultPrevented, false, "a second Escape is available to the surrounding panel");

  clearRasterHistogramChart(chart);
  assert.equal(chart.getAttribute("hidden"), "");
  assert.equal(chart.children.length, 0);
});

test("integer bars touch, label whole values and inspect their actual pixel counts", () => {
  const {chart, documentContext} = createChart();
  const statistics = {...RASTER_STATISTICS, validSampleCount:1000, sampleMinimum:0, sampleMaximum:5,
    histogram:{integerBinWidth:1, edges:[-0.5, 0.5, 1.5, 2.5, 3.5, 4.5, 5.5], counts:[60,170,340,240,130,60]}};
  renderRasterHistogramChart(chart, statistics, DEFAULT_RASTER_STYLE, documentContext, "days");
  const bars = chart.children.filter(child => child.classList.contains("raster-histogram-bar"));
  const ticks = chart.querySelector(".series-chart-x-axis").querySelectorAll("text");
  assert.deepEqual(ticks.map(tick => tick.textContent), ["0","1","2","3","4","5"]);
  for (let index = 1; index < bars.length; index++) {
    const previous = bars[index - 1];
    assert.ok(Math.abs(Number(bars[index].getAttribute("x")) - Number(previous.getAttribute("x")) -
      Number(previous.getAttribute("width"))) < 1e-8);
  }
  bars[2].dispatchEvent(new Event("focus"));
  const tooltip = chart.children.find(child => child.classList.contains("chart-tooltip"));
  assert.equal(tooltip.children[1].textContent, "2 days");
  assert.equal(tooltip.children[2].textContent, "340 pixels · 34.00% of sample");
  assert.match(bars[2].getAttribute("aria-label"), /2 days/);
  const grouped = {...statistics, histogram:{integerBinWidth:3, counts:[60,0,940], edges:[-5.5,-2.5,0.5,2.5]}};
  renderRasterHistogramChart(chart, grouped, DEFAULT_RASTER_STYLE, documentContext, "days");
  const groups = chart.children.filter(child => child.classList.contains("raster-histogram-bar"));
  groups[2].dispatchEvent(new Event("pointermove"));
  assert.equal(chart.children.find(child => child.classList.contains("chart-tooltip")).children[1].textContent, "1–2 days");
  assert.equal(Number(groups[1].getAttribute("height")), 0);
  assert.ok(Math.abs(3 * Number(groups[2].getAttribute("width")) - 2 * Number(groups[0].getAttribute("width"))) < 1e-8);
});

test("every bin fits inside labeled axes across container widths and compact plot heights", () => {
  for (const [width, height = 116] of [[228, 84], [280], [320], [391], [600], [1000]]) {
    const {chart, documentContext} = createChart();
    chart.clientWidth = width;
    if (height === 84) documentContext.defaultView.getComputedStyle = () => ({
      getPropertyValue: name => name === "--histogram-plot-height" ? "84" : "",
    });
    renderRasterHistogramChart(chart, RASTER_STATISTICS, DEFAULT_RASTER_STYLE, documentContext);
    assert.equal(chart.attributes.get("viewBox"), `0 0 ${width} ${height + 47}`);
    assert.equal(chart.attributes.get("preserveAspectRatio"), "none");
    assert.equal(chart.attributes.get("role"), "group");
    const bars = chart.children.filter(child => child.classList.contains("raster-histogram-bar"));
    assert.equal(bars.length, 64);
    assert.equal(Number(bars[0].attributes.get("height")), 125 / 8000 * 100 / 2 * height);
    for (const bar of bars) {
      const x = Number(bar.attributes.get("x")), y = Number(bar.attributes.get("y"));
      assert.ok(x >= 36 && x + Number(bar.attributes.get("width")) <= width - 6);
      assert.ok(y >= 28 && Math.abs(y + Number(bar.attributes.get("height")) - (28 + height)) < 1e-8);
    }
    const axes = chart.querySelector(".chart-axes");
    const labels = axes.querySelectorAll("text").map(child => child.textContent);
    assert.match(chart.getAttribute("aria-label"), /Vertical axis: percentage of valid sampled pixels/);
    assert.ok(!labels.includes("Raster value"));
    assert.deepEqual(axes.querySelector(".series-chart-y-axis").querySelectorAll("text").map(tick => tick.textContent), ["0", "1", "2"]);
    assert.ok(labels.includes("-10") && labels.includes("30"));
    bars.at(-1).dispatchEvent(new Event("pointermove"));
    const tooltip = chart.children.at(-1);
    const tooltipX = Number(tooltip.attributes.get("transform").match(/translate\((\S+)/)[1]);
    assert.ok(tooltipX >= 4 && tooltipX + Number(tooltip.children[0].attributes.get("width")) <= width - 4);
  }
});

test("constant and non-uniform bins retain correct positions and finite heights", () => {
  const {chart, documentContext} = createChart();
  chart.clientWidth = 391;
  const data = { ...RASTER_STATISTICS, sampleMinimum: 0, sampleMaximum: 0, validSampleCount: 64,
    histogram: { counts: Array.from({length:64}, (_, i) => i === 32 ? 64 : 0),
      edges: Array.from({length:65}, (_, i) => -0.5 + i / 64) } };
  renderRasterHistogramChart(chart, data, DEFAULT_RASTER_STYLE, documentContext);
  let bars = chart.children.filter(child => child.classList.contains("raster-histogram-bar"));
  assert.equal(Number(bars[32].attributes.get("height")), 116);
  assert.equal(Number(bars[32].attributes.get("x")), 36 + (391 - 42) / 2);
  assert.equal(bars.filter(bar => Number(bar.attributes.get("height")) > 0).length, 1);
  data.histogram.edges = Array.from({length:65}, (_, i) => (i / 64) ** 2);
  renderRasterHistogramChart(chart, data, DEFAULT_RASTER_STYLE, documentContext);
  bars = chart.children.filter(child => child.classList.contains("raster-histogram-bar"));
  assert.equal(Number(bars[32].attributes.get("x")), 36 + (391 - 42) / 4);
  assert.ok(bars.every(bar => [...bar.attributes.values()].every(value => !/NaN|Infinity/.test(value))));
});

test("candidate style thresholds are colored, labeled, and clamped to the plot", () => {
  const {chart, documentContext} = createChart();
  chart.clientWidth = 391;
  const markers = [
    { label: "lower 5%", value: -100, color: "#123456" },
    { label: "middle 50%", value: 10, color: "#abcdef" },
    { label: "upper 95%", value: 100, color: "#fedcba" },
  ];

  renderRasterHistogramChart(
    chart,
    RASTER_STATISTICS,
    DEFAULT_RASTER_STYLE,
    documentContext,
    "m",
    markers,
  );

  const group = chart.children.find(child =>
    child.classList.contains("raster-histogram-thresholds")
  );
  const guides = group.children.map(marker => marker.children[0]);
  const ticks = group.children.map(marker => marker.children[1]);
  const labels = group.children.map(marker => marker.children[3]);
  assert.deepEqual(guides.map(line => line.style.stroke), markers.map(marker => marker.color));
  assert.deepEqual(guides.map(line => Number(line.attributes.get("x1"))), [36, 210.5, 385]);
  assert.ok(ticks.every(tick => tick.getAttribute("y1") === "24" && tick.getAttribute("y2") === "28"));
  assert.ok(labels.every(label => Number(label.getAttribute("y")) < 28));
  assert.deepEqual(labels.map(label => label.textContent), ["L", "M", "U"]);
  assert.ok(group.children.every(marker => marker.getAttribute("tabindex") === "0"));
  assert.match(group.children[0].getAttribute("aria-label"), /lower 5% at -100 m/);
  assert.match(chart.attributes.get("aria-label"), /lower 5% at -100 m/);

  assert.throws(
    () => renderRasterHistogramChart(
      chart,
      RASTER_STATISTICS,
      DEFAULT_RASTER_STYLE,
      documentContext,
      "",
      [{ label: "lower", value: 0, color: "red" }],
    ),
    /threshold markers are invalid/,
  );
});

test("equal values retain exact guide positions and separately focusable letters through a redraw", () => {
  const {chart, documentContext} = createChart();
  const {ResizeObserver, instances} = createFakeResizeObservers();
  documentContext.defaultView.ResizeObserver = ResizeObserver;
  const markers = ["lower", "middle", "upper"].map(label => ({label, value: 10, color: "#abcdef"}));
  const draw = () => renderRasterHistogramChart(chart, RASTER_STATISTICS, DEFAULT_RASTER_STYLE, documentContext,
    "", markers);
  draw();
  const targets = chart.children.find(child => child.classList.contains("raster-histogram-thresholds")).children;
  assert.equal(new Set(targets.map(marker => marker.children[0].getAttribute("x1"))).size, 1);
  const letters = targets.map(marker => Number(marker.children[3].getAttribute("x")));
  assert.equal(letters[1], Number(targets[1].children[0].getAttribute("x1")));
  assert.ok(letters[1] - letters[0] >= 20 && letters[2] - letters[1] >= 20);
  assert.deepEqual(targets.map(marker => marker.children[0].classList.contains("is-coincident")),
    [false, true, true]);
  for (const [guide, tick, , label] of targets.map(marker => marker.children)) {
    assert.equal(tick.getAttribute("x1"), label.getAttribute("x"));
    assert.equal(tick.getAttribute("x2"), guide.getAttribute("x1"));
  }
  targets[1].focus();
  instances[0].resize(280);
  assert.notEqual(documentContext.activeElement, targets[1]);
  assert.equal(documentContext.activeElement.getAttribute("data-threshold-id"), "x:1");
  draw();
  assert.equal(documentContext.activeElement.getAttribute("data-threshold-id"), "x:1");
});

test("resizing redraws the plot and stale observers cannot revive cleared charts", () => {
  const { ResizeObserver, instances } = createFakeResizeObservers();
  const {chart, documentContext} = createChart();
  documentContext.defaultView.ResizeObserver = ResizeObserver;
  renderRasterHistogramChart(chart, RASTER_STATISTICS, DEFAULT_RASTER_STYLE, documentContext);
  const focusedBin = chart.children.find(child => child.getAttribute("data-bin-index") === "3");
  focusedBin.focus();
  instances[0].resize(280);
  assert.equal(chart.attributes.get("viewBox"), "0 0 280 163");
  assert.equal(documentContext.activeElement.getAttribute("data-bin-index"), "3");
  assert.notEqual(documentContext.activeElement, focusedBin, "redraw restores the same bin in the new SVG nodes");
  instances[0].resize(600);
  assert.equal(chart.attributes.get("viewBox"), "0 0 600 163");
  instances[0].resize(0);
  assert.equal(chart.attributes.get("viewBox"), "0 0 600 163");
  renderRasterHistogramChart(chart, RASTER_STATISTICS, DEFAULT_RASTER_STYLE, documentContext);
  assert.equal(instances[0].disconnected, true);
  instances[0].resize(999);
  assert.equal(chart.attributes.get("viewBox"), "0 0 640 163");
  clearRasterHistogramChart(chart);
  assert.equal(instances[1].disconnected, true);
  instances[1].resize(391);
  assert.equal(chart.children.length, 0);
  assert.equal(chart.getAttribute("hidden"), "");
});

test("raster histogram hover styles emphasize only the active bar", () => {
  const stylesheet = readFileSync(
    new URL("../../src/style.css", import.meta.url),
    "utf8",
  );

  assert.match(
    stylesheet,
    /\.raster-histogram-bar\.is-hovered\s*\{[^}]*opacity:\s*1[^}]*stroke:/s,
  );
  assert.match(stylesheet, /\.raster-histogram-threshold-target\s*\{[^}]*pointer-events:\s*all/s);
});

test("histogram labels and tooltips distinguish rare pixels from zero and full coverage", () => {
  const {chart, documentContext} = createChart();
  const statistics = {...RASTER_STATISTICS, validSampleCount: 65536,
    histogram: {edges: [-0.5, 0.5, 1.5, 2.5], counts: [65535, 0, 1], integerBinWidth: 1}};
  renderRasterHistogramChart(chart, statistics, DEFAULT_RASTER_STYLE, documentContext);
  const bars = chart.children.filter(child => child.classNames.includes("raster-histogram-bar"));
  const tooltip = chart.children.find(child => child.classNames.includes("chart-tooltip"));
  for (const [index, share] of [">99.99%", "0.00%", "<0.01%"].entries()) {
    assert.ok(bars[index].attributes.get("aria-label").includes(share + " of the valid sample"));
    bars[index].dispatchEvent(new Event("pointermove"));
    assert.ok(tooltip.children[2].textContent.includes(share + " of sample"));
  }
});

test("log bar heights preserve signed bin positions, hover counts and style marker coordinates", () => {
  const {chart, documentContext} = createChart();
  const statistics = { ...RASTER_STATISTICS, validSampleCount: 10,
    histogram: { edges: [-1, 1, 10, 100], counts: [3, 5, 2] } };
  const original = structuredClone(statistics);
  const distribution = { ...statistics.histogram, total: 10 };
  const x = createHistogramAxis(distribution);
  const y = createHistogramAxis({ ...distribution, frequency: true }, "log");
  renderRasterHistogramChart(chart, statistics, DEFAULT_RASTER_STYLE, documentContext,
    "", [{ label: "Middle", value: 10, color: "#123456" }], { x, y });
  const bars = chart.children.filter(child => child.classNames.includes("raster-histogram-bar"));
  assert.equal(bars.length, 3, "The bin spanning zero remains visible on the raster-value axis");
  assert.ok(Number(bars[1].attributes.get("height")) > Number(bars[0].attributes.get("height")));
  bars[1].dispatchEvent(new Event("pointermove"));
  const tooltip = chart.children.find(child => child.classNames.includes("chart-tooltip"));
  assert.equal(tooltip.children[1].textContent, "1–10");
  assert.match(tooltip.children[2].textContent, /5 pixels · 50.00%/);
  const markers = chart.children.find(child => child.classNames.includes("raster-histogram-thresholds"));
  assert.equal(Number(markers.children[0].children[0].attributes.get("x1")), Number(bars[2].attributes.get("x")));
  assert.deepEqual(statistics, original);
});

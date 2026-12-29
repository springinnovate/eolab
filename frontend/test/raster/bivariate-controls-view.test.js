import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { getBivariateColorForValues } from "../../src/raster/bivariate.js";
import { createPaletteCanvas } from "../../test-support/raster/fake-controls-document.js";
import { createFakeResizeObservers } from "../../test-support/raster/fakes.js";

import {
  BivariateRasterControlsView,
} from "../../src/raster/bivariate-controls-view.js";

class FakeElement extends EventTarget {
  /** Create a minimal HTML/SVG element for focused view testing. */
  constructor(tagName, documentContext) {
    super();
    this.tagName = tagName.toUpperCase();
    this.ownerDocument = documentContext;
    this.children = [];
    this.attributes = new Map();
    this.dataset = {};
    this.style = {
      /** Store a plot dimension for the slider layout.
       * @param {string} name CSS property.
       * @param {string} value Relative position or size.
       * @return {void}
       */
      setProperty(name, value) { this[name] = value; },
    };
    this.hidden = false;
    this.disabled = false;
    this.checked = false;
    this.value = "";
    this.textContent = "";
    this.classes = new Set();
    this.classList = {
      add: (...names) => names.forEach((name) => this.classes.add(name)),
      remove: (...names) => names.forEach((name) => this.classes.delete(name)),
      contains: (name) => this.classes.has(name),
      toggle: (name, enabled) => enabled ? this.classes.add(name) : this.classes.delete(name),
    };
  }

  /** Append one or more child elements. */
  append(...children) {
    this.children.push(...children);
  }

  /** Replace every child element. */
  replaceChildren(...children) {
    this.children = children;
  }

  /** Copy a native option's value and caption for the paired style sheet. @return {FakeElement} Option copy. */
  cloneNode() {
    const copy = this.ownerDocument.createElement(this.tagName);
    copy.value = this.value;
    copy.textContent = this.textContent;
    return copy;
  }

  /** Check whether this element owns a candidate focus target.
   * @param {FakeElement|null|undefined} element Candidate element.
   * @return {boolean} Whether it is this node or a descendant.
   */
  contains(element) {
    return this === element || this.children.some(child => child.contains(element));
  }

  /** Store one string attribute and synchronize class names. */
  setAttribute(name, value) {
    this.attributes.set(name, String(value));
    if (name === "class") {
      this.classes = new Set(String(value).split(/\s+/).filter(Boolean));
    }
  }

  /** Remove one attribute. */
  removeAttribute(name) {
    this.attributes.delete(name);
  }

  /** Read one attribute or null. */
  getAttribute(name) {
    return this.attributes.get(name) ?? null;
  }

  /** Return this rectangle's bounds in the histogram's SVG coordinates.
   * @return {{x:number,y:number,width:number,height:number}} Unscaled bin or bar bounds.
   */
  getBBox() {
    return Object.fromEntries(["x", "y", "width", "height"].map(name => [name, Number(this.getAttribute(name))]));
  }

  /** Focus this control in its owning fake document. @return {void} */
  focus() {
    this.ownerDocument.activeElement = this;
  }
}

class FakeBivariateDocument {
  /** Create all fixed bivariate-control elements. */
  constructor() {
    const selectors = [
      "#raster-bivariate-controls",
      "#raster-comparison-mode",
      "#histogram-1d",
      "#histogram-2d",
      "#raster-bivariate-axes",
      "#raster-bivariate-paused",
      "#raster-bivariate-pause-message",
      "#show-bivariate-layers",
      "#raster-bivariate-x",
      "#raster-bivariate-y",
      "#raster-bivariate-status",
      "#raster-bivariate-panel",
      "#raster-bivariate-palette",
      "#paired-style-palette",
      "#paired-style-label",
      "#swap-raster-bivariate-axes",
      "#raster-bivariate-legend",
      "#raster-bivariate-legend-x-range",
      "#raster-bivariate-legend-y-range",
      "#raster-bivariate-statistics",
      "#raster-bivariate-statistics-heading",
      "#raster-bivariate-statistics-status",
      "#raster-bivariate-statistics-x-label",
      "#raster-bivariate-statistics-y-label",
      "#retry-raster-paired-statistics",
      "#raster-bivariate-histogram",
      "#raster-bivariate-zoom",
      "#raster-bivariate-sliders",
      "#raster-bivariate-limits",
      "#raster-bivariate-histogram-summary",
      "#paired-sample-count", "#paired-size-key", "#paired-bin-inspector",
      "#paired-swatch", "#paired-pixels", "#paired-share", "#paired-bin-width",
      "#paired-x-interval", "#paired-y-interval", "#paired-neighbors",
      "#paired-key-tab", "#paired-neighbors-tab", "#paired-key", "#paired-key-x", "#paired-key-y",
      "#raster-bivariate-style-ranges",
      ...["x", "y"].flatMap((axis) => [
        `#bivariate-${axis}-range-label`,
        `#bivariate-${axis}-range-status`, `#match-bivariate-${axis}-percentiles`,
        `#bivariate-${axis}-percentiles`,
      ]),
    ];
    this.elements = new Map(selectors.map((selector) => [
      selector,
      new FakeElement(selector.slice(1), this),
    ]));
    this.elements.get("#raster-bivariate-histogram").namespaceURI = "http://www.w3.org/2000/svg";
  }

  /** Resolve one fixed ID selector. */
  querySelector(selector) {
    return this.elements.get(selector) ?? null;
  }

  /** Create controls and record colors drawn to palette canvases.
   * @param {string} tagName HTML element name.
   * @return {FakeElement|ReturnType<typeof createPaletteCanvas>} New element or palette canvas.
   */
  createElement(tagName) {
    if (tagName === "canvas") return createPaletteCanvas();
    return new FakeElement(tagName, this);
  }

  /** Create one SVG element. */
  createElementNS(_namespace, tagName) {
    return new FakeElement(tagName, this);
  }
}

/**
 * Build a sample with one occupied bin at X 6–7 and Y 4–5.
 * @param {number} [count=9] Number of paired pixels in that bin.
 * @return {Object} Paired sample with matching marginal counts.
 */
function pairedStatistics(count = 9) {
  const size = 32;
  const counts = Array.from({ length: size }, () => Array(size).fill(0));
  counts[4][6] = count;
  return {
    approximate: true,
    pairedSampleCount: count,
    sampleWidth: 8,
    sampleHeight: 8,
    sampledCellCount: 64,
    xMinimum: 0,
    xMaximum: 32,
    yMinimum: 0,
    yMaximum: 32,
    histogram: {
      xEdges: Array.from({ length: size + 1 }, (_, index) => index),
      yEdges: Array.from({ length: size + 1 }, (_, index) => index),
      counts,
      xMarginalCounts: Array.from(
        { length: size },
        (_, index) => index === 6 ? count : 0,
      ),
      yMarginalCounts: Array.from(
        { length: size },
        (_, index) => index === 4 ? count : 0,
      ),
    },
  };
}

const PRESENTATION = {
  xItem: {}, yItem: {},
  paletteName: "orangeBlue",
  xLabel: "temperature.tif",
  yLabel: "moisture.tif",
  xStyle: {
    minimum: 0,
    midpoint: 16,
    maximum: 32,
    minimumColor: "#000000",
    midpointColor: "#ff8000",
    maximumColor: "#ffcc00",
  },
  yStyle: {
    minimum: 0,
    midpoint: 16,
    maximum: 32,
    minimumColor: "#000000",
    midpointColor: "#408020",
    maximumColor: "#00ffff",
  },
};

test("paired zoom coalesces axes, preserves full percentages, and cancels replaced windows", async t => {
  t.mock.timers.enable({apis: ["setTimeout"]});
  const view = new BivariateRasterControlsView(new FakeBivariateDocument());
  const sample = pairedStatistics();
  const requests = [];
  view.bind({
    onLoadPairedHistogramWindow: (source, limits, signal) => new Promise(resolve =>
      requests.push({source, limits, signal, resolve})),
  });
  view.renderStatistics(sample, PRESENTATION);
  const {x, y, toggle, reset} = view.zoom;
  const yMax = y.grips.get("maximum");
  assert.equal(yMax.getAttribute("aria-orientation"), "vertical");
  assert.equal(view.zoomHosts.sliders.hidden, false);
  x.inputs[0].value = "2";
  x.inputs[0].dispatchEvent(new Event("input"));
  y.track.getBoundingClientRect = () => ({width: 26, height: 320});
  yMax.setPointerCapture = () => {};
  yMax.dispatchEvent(Object.assign(new Event("pointerdown"), {button: 0, pointerId: 5, clientY: 30}));
  yMax.dispatchEvent(Object.assign(new Event("pointermove"), {pointerId: 5, clientY: 110}));
  yMax.dispatchEvent(new Event("lostpointercapture"));
  t.mock.timers.tick(200);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].source, sample);
  assert.deepEqual(requests[0].limits, {x: [2, 32], y: [0, 24]});
  const window = {
    xEdges: Array.from({length: 33}, (_, i) => 2 + i * 30 / 32),
    yEdges: Array.from({length: 33}, (_, i) => i * 24 / 32),
    counts: Array.from({length: 32}, () => Array(32).fill(0)),
    xMarginalCounts: Array(32).fill(0),
    yMarginalCounts: Array(32).fill(0),
  };
  const empty = structuredClone(window);
  window.counts[31][31] = window.xMarginalCounts[31] = window.yMarginalCounts[31] = 3;
  requests[0].resolve(window);
  await Promise.resolve();
  assert.equal(view.statisticsStatus.textContent, "");
  assert.match(view.histogram.getAttribute("aria-label"), /3 pixels \(33\.33%\)/);
  assert.equal(view.axes.y.maximum, 24);
  view.highlightPair(32, 24);
  assert.match(view.histogramSummary.textContent, /^Selected bin/);
  assert.equal(view.documentContext.querySelector("#paired-share").textContent, "33.33% of sample");
  assert.equal(view.documentContext.querySelector("#paired-sample-count").textContent, "Estimated · 3 of 9 paired pixels · 55 excluded");
  const originalTrack = x.track;
  toggle.dispatchEvent(new Event("click"));
  view.renderStatistics(sample, {...PRESENTATION, paletteName: "steelRose"});
  assert.equal(view.zoomHosts.sliders.hidden, true);
  assert.equal(view.zoom.x.track, originalTrack);
  assert.equal(view.axes.x.minimum, 2);
  assert.equal(view.axes.y.maximum, 24);
  toggle.dispatchEvent(new Event("click"));
  assert.equal(view.cells.get("31:31").classList.contains("is-sampled"), true);
  x.reset.dispatchEvent(new Event("click"));
  t.mock.timers.tick(200);
  assert.deepEqual(requests[1].limits, {x: [0, 32], y: [0, 24]});
  y.inputs[1].value = "20";
  y.inputs[1].dispatchEvent(new Event("input"));
  assert.ok(requests[1].signal.aborted);
  t.mock.timers.tick(200);
  empty.xEdges = sample.histogram.xEdges;
  empty.yEdges = Array.from({length: 33}, (_, i) => i * 20 / 32);
  requests[2].resolve(empty);
  await Promise.resolve();
  requests[1].resolve(window);
  await Promise.resolve();
  assert.match(view.histogramSummary.textContent, /No paired pixels/);
  assert.equal(view.documentContext.querySelector("#paired-bin-inspector").hidden, true);
  assert.equal(view.documentContext.querySelector("#paired-size-key").hidden, true);
  assert.equal(view.axes.y.maximum, 20);
  assert.equal(view.cells.size, 0);
  reset.dispatchEvent(new Event("click"));
  assert.equal(view.axes.y.maximum, 32);
  assert.equal(view.cells.size, 1);
  assert.match(view.histogram.getAttribute("aria-label"), /9 pixels \(100\.00%\)/);
  assert.equal(view.documentContext.querySelector("#paired-bin-inspector").hidden, false);
  assert.ok(reset.disabled);
  y.inputs[0].value = "1";
  y.inputs[0].dispatchEvent(new Event("input"));
  t.mock.timers.tick(200);
  view.clearStatistics();
  assert.ok(requests[3].signal.aborted);
  requests[3].resolve(window);
  await Promise.resolve();
  assert.equal(view.histogram.children.length, 0);
  assert.deepEqual(sample, pairedStatistics());
});

test("bivariate controls render a labeled legend and inspectable paired histogram", () => {
  const {ResizeObserver, instances} = createFakeResizeObservers();
  const documentContext = new FakeBivariateDocument();
  documentContext.defaultView = {ResizeObserver};
  const view = new BivariateRasterControlsView(documentContext);
  view.bind({});
  view.populatePalettes();
  view.renderMode({ active: true, ...PRESENTATION });
  view.renderStatistics(pairedStatistics(), PRESENTATION);

  assert.equal(view.palette.children.length, 8);
  assert.deepEqual(view.sheetPalette.children.map(option => [option.value, option.textContent]),
    view.palette.children.map(option => [option.value, option.textContent]));
  assert.equal(view.panel.hidden, false);
  assert.equal(view.statisticsPanel.hidden, false);
  assert.equal(
    view.statisticsHeading.textContent,
    "temperature.tif vs. moisture.tif",
  );
  assert.equal(view.statisticsXLabel.textContent, "temperature.tif");
  assert.equal(view.statisticsYLabel.textContent, "moisture.tif");
  assert.equal(view.legend.children.length, 146);
  assert.equal(view.legend.children.at(-1).getAttribute("hidden"), null);
  assert.match(view.legend.getAttribute("aria-label"), /temperature\.tif/);
  assert.match(view.legend.getAttribute("aria-label"), /moisture\.tif/);
  assert.equal(view.cells.size, 1);
  const cell = view.cells.get("6:4");
  assert.equal(cell.getAttribute("tabindex"), "0");
  assert.equal(cell.getAttribute("role"), "button");
  assert.match(cell.getAttribute("aria-label"), /9 pixels/);
  assert.match(view.histogram.getAttribute("aria-label"), /temperature\.tif/);
  assert.doesNotMatch(view.histogram.getAttribute("aria-label"), /Raster A/);
  assert.match(view.histogram.getAttribute("aria-label"), /Densest bin/);
  assert.equal(
    view.histogram.children.some((child) => child.tagName === "TITLE"),
    false,
  );
  assert.equal(view.histogramSummary.textContent, "");
  const tooltip = view.histogram.children.find(
    (child) => child.classList.contains("chart-tooltip"),
  );
  assert.ok(tooltip);
  assert.equal(tooltip.getAttribute("hidden"), "");
  const xMarginals = view.histogram.children.filter(
    (child) => child.classList.contains("raster-bivariate-marginal") &&
      child.getAttribute("data-marginal-axis") === "x",
  );
  const yMarginals = view.histogram.children.filter(
    (child) => child.classList.contains("raster-bivariate-marginal") &&
      child.getAttribute("data-marginal-axis") === "y",
  );
  const xGuide = view.histogram.children.find(
    (child) => child.getAttribute("data-projection-axis") === "x",
  );
  const yGuide = view.histogram.children.find(
    (child) => child.getAttribute("data-projection-axis") === "y",
  );
  assert.equal(xMarginals.length, 32);
  assert.equal(yMarginals.length, 32);
  assert.equal(xGuide.getAttribute("hidden"), "");
  assert.equal(yGuide.getAttribute("hidden"), "");

  cell.dispatchEvent(new Event("pointerenter"));
  assert.equal(cell.classList.contains("is-hovered"), true);
  assert.equal(xGuide.getAttribute("hidden"), null);
  assert.equal(yGuide.getAttribute("hidden"), null);
  assert.equal(xGuide.getAttribute("x"), "238.75");
  assert.equal(xGuide.getAttribute("width"), "13.125");
  assert.equal(yGuide.getAttribute("y"), "428.375");
  assert.equal(yGuide.getAttribute("height"), "13.125");
  assert.equal(xMarginals[6].classList.contains("is-projected"), true);
  assert.equal(yMarginals[4].classList.contains("is-projected"), true);
  assert.equal(tooltip.getAttribute("hidden"), "", "The bin readout must not obscure adjacent squares");
  assert.equal(documentContext.querySelector("#paired-x-interval").textContent, "6–7");
  assert.equal(documentContext.querySelector("#paired-y-interval").textContent, "4–5");
  assert.equal(documentContext.querySelector("#paired-pixels").textContent, "9 pixels");
  assert.equal(documentContext.querySelector("#paired-share").textContent, "100.00% of sample");
  cell.dispatchEvent(new Event("pointerleave"));
  assert.equal(cell.classList.contains("is-hovered"), false);
  assert.equal(xGuide.getAttribute("hidden"), "");
  assert.equal(yGuide.getAttribute("hidden"), "");
  assert.equal(xMarginals[6].classList.contains("is-projected"), false);
  assert.equal(yMarginals[4].classList.contains("is-projected"), false);
  assert.equal(tooltip.getAttribute("hidden"), "");

  xMarginals[6].dispatchEvent(new Event("pointerenter"));
  assert.equal(xMarginals[6].classList.contains("is-hovered"), true);
  assert.equal(xMarginals[6].classList.contains("is-projected"), true);
  assert.equal(xGuide.getAttribute("hidden"), null);
  assert.equal(yGuide.getAttribute("hidden"), "");
  assert.deepEqual(
    tooltip.children.slice(1).map((line) => line.textContent),
    ["X: 6–7", "9 pixels · 100.00% of sample"],
  );
  assert.match(xMarginals[6].getAttribute("aria-label"), /temperature\.tif/);
  const [, tooltipX, tooltipY] = tooltip.getAttribute("transform").match(/translate\((\S+) (\S+)\)/);
  const viewBoxHeight = Number(view.histogram.getAttribute("viewBox").split(" ").at(-1));
  assert.ok(Number(tooltipX) >= 4 && Number(tooltipX) + 360 <= 656);
  assert.ok(Number(tooltipY) >= 4 && Number(tooltipY) + Number(tooltip.children[0].getAttribute("height")) <= viewBoxHeight - 4);
  xMarginals[6].dispatchEvent(new Event("pointerleave"));
  assert.equal(xGuide.getAttribute("hidden"), "");
  assert.equal(xMarginals[6].classList.contains("is-projected"), false);

  yMarginals[4].dispatchEvent(new Event("pointerenter"));
  assert.equal(yMarginals[4].classList.contains("is-hovered"), true);
  assert.equal(yMarginals[4].classList.contains("is-projected"), true);
  assert.equal(xGuide.getAttribute("hidden"), "");
  assert.equal(yGuide.getAttribute("hidden"), null);
  assert.deepEqual(
    tooltip.children.slice(1).map((line) => line.textContent),
    ["Y: 4–5", "9 pixels · 100.00% of sample"],
  );
  assert.match(yMarginals[4].getAttribute("aria-label"), /moisture\.tif/);
  yMarginals[4].dispatchEvent(new Event("pointerleave"));
  assert.equal(yGuide.getAttribute("hidden"), "");
  assert.equal(yMarginals[4].classList.contains("is-projected"), false);
  assert.equal(tooltip.getAttribute("hidden"), "");
  const xAxisTitles = view.histogram.children.filter(
    (child) => child.getAttribute("data-axis") === "x",
  );
  const yAxisTitles = view.histogram.children.filter(
    (child) => child.getAttribute("data-axis") === "y",
  );
  assert.deepEqual(xAxisTitles.map((title) => title.textContent), [
    "temperature.tif",
  ]);
  assert.deepEqual(yAxisTitles.map((title) => title.textContent), [
    "moisture.tif",
  ]);

  const keyboardEvent = new Event("keydown");
  Object.defineProperty(keyboardEvent, "key", { value: "Enter" });
  cell.dispatchEvent(keyboardEvent);
  assert.equal(cell.classList.contains("is-selected"), true);
  assert.match(view.histogramSummary.textContent, /100\.00%/);

  view.highlightPair(6.5, 4.5);
  assert.equal(cell.classList.contains("is-sampled"), true);
  assert.match(view.histogramSummary.textContent, /Selected bin/);

  const viewBoxWidth = Number(view.histogram.getAttribute("viewBox").split(" ")[2]);
  cell.dispatchEvent(new Event("focus"));
  assert.equal(tooltip.getAttribute("hidden"), "");
  cell.dispatchEvent(new Event("blur"));
  xMarginals[6].dispatchEvent(new Event("pointerenter"));
  for (const width of [336, 774]) {
    view.histogram.clientWidth = width;
    instances[0].resize(width);
    assert.equal(tooltip.getAttribute("hidden"), null);
    const tooltipScale = Number(tooltip.getAttribute("transform").match(/scale\(([^)]+)\)/)?.[1] ?? 1);
    const screenScale = width / viewBoxWidth * tooltipScale;
    assert.ok(Math.abs(screenScale - 1) < 1e-10,
      `At ${width}px the tooltip renders at ${screenScale} times the shared font size`);
    assert.ok(Number(tooltip.children[0].getAttribute("width")) * screenScale <= width - 8);
  }
  xMarginals[6].dispatchEvent(new Event("pointerleave"));
  instances[0].resize(336);
  assert.equal(tooltip.getAttribute("hidden"), "");

  for (const [xUnit, yUnit] of [["%", "m/s"], ["m/s", "%"]]) {
    view.renderStatistics(pairedStatistics(), {...PRESENTATION, xUnit, yUnit});
    const bin = view.cells.get("6:4");
    bin.dispatchEvent(new Event("pointerenter"));
    assert.equal(documentContext.querySelector("#paired-x-interval").textContent, `6–7 ${xUnit}`);
    assert.equal(documentContext.querySelector("#paired-y-interval").textContent, `4–5 ${yUnit}`);
    assert.equal(documentContext.querySelector("#paired-share").textContent, "100.00% of sample");
    assert.ok(bin.getAttribute("aria-label").includes(`6 to 7 ${xUnit}`));
  }
  view.unbind();
  assert.ok(instances[0].disconnected);
});

test("paired bins keep their map colors and grow with pixel count", () => {
  const view = new BivariateRasterControlsView(new FakeBivariateDocument());
  const sample = pairedStatistics();
  const {counts, xMarginalCounts, yMarginalCounts} = sample.histogram;
  counts[4][0] = xMarginalCounts[0] = 1;
  counts[4][3] = xMarginalCounts[3] = 3;
  sample.pairedSampleCount = yMarginalCounts[4] = 13;
  view.renderStatistics(sample, PRESENTATION);

  assert.equal(view.cells.size, 3);
  assert.match(view.histogram.getAttribute("aria-label"), /Larger squares represent more pixels/);
  for (const [x, fraction] of [[0, 0.35], [3, 0.67], [6, 0.99]]) {
    const color = getBivariateColorForValues(
      PRESENTATION.paletteName, PRESENTATION.xStyle, PRESENTATION.yStyle, x + 0.5, 4.5,
    );
    const square = view.histogram.children.find(child => child.style.fill === color);
    assert.ok(square, `Expected map color ${color} at X bin ${x}`);
    const side = 13.125 * fraction;
    assert.ok(Math.abs(Number(square.getAttribute("width")) - side) < 1e-10);
    assert.equal(square.getAttribute("height"), square.getAttribute("width"));
    assert.equal(Number(square.getAttribute("x")) + side / 2, 160 + (x + 0.5) * 13.125);
    assert.equal(Number(square.getAttribute("y")) + side / 2, 494 - 4.5 * 13.125);
  }
  const sparse = view.cells.get("0:4");
  assert.equal(sparse.getAttribute("width"), "13.125");
  sparse.dispatchEvent(new Event("focus"));
  assert.match(view.histogramSummary.textContent, /1 pixel \(7\.69%\)/);

  const rare = pairedStatistics(5039);
  rare.sampleWidth = rare.sampleHeight = 71;
  rare.pairedSampleCount = rare.histogram.yMarginalCounts[4] = 5041;
  rare.histogram.counts[4][0] = rare.histogram.xMarginalCounts[0] = 2;
  view.renderStatistics(rare, PRESENTATION);
  assert.match(view.histogram.getAttribute("aria-label"), /99\.96%/);
  const cell = view.cells.get("0:4");
  cell.dispatchEvent(new Event("focus"));
  assert.match(view.histogramSummary.textContent, /2 pixels \(0\.04%\)/);
  assert.match(cell.getAttribute("aria-label"), /2 pixels \(0\.04%\)/);

  view.renderStatistics(pairedStatistics(1), {...PRESENTATION, paletteName: "steelRose"});
  const color = getBivariateColorForValues("steelRose", PRESENTATION.xStyle, PRESENTATION.yStyle, 6.5, 4.5);
  const square = view.histogram.children.find(child => child.style.fill === color);
  assert.equal(Number(square.getAttribute("width")), 13.125 * 0.35);
  assert.equal(view.histogram.classList.contains("has-dark-plot"), false);

  const mixed = pairedStatistics(1);
  mixed.histogram.counts[23][31] = 1;
  mixed.histogram.xMarginalCounts[31] = mixed.histogram.yMarginalCounts[23] = 1;
  mixed.pairedSampleCount = 2;
  view.renderStatistics(mixed, PRESENTATION);
  const yellow = view.histogram.children.find(child => child.style.fill === "#ffff89");
  assert.ok(yellow, "Keep the pale yellow map color for the single pixel at X 31, Y 23");
  assert.equal(view.histogram.classList.contains("has-dark-plot"), false);
  const lattice = view.histogram.children.find(child => child.classList.contains("raster-bivariate-grid"));
  assert.equal(lattice.getAttribute("d").match(/M/g).length, 62, "Show every interior bin edge, including empty bins");
  const dark = view.histogram.children.find(child => child.style.fill === "#7a4f09");
  assert.equal(dark.style.stroke, undefined);
  assert.match(yellow.style.stroke, /^#[0-9a-f]{6}$/);
  assert.notEqual(yellow.style.stroke, yellow.style.fill);

  view.renderStatistics(mixed, {...PRESENTATION, paletteName: "redCyan"});
  const red = view.histogram.children.find(child => child.style.fill === "#9b3715");
  assert.equal(red.style.stroke, undefined, "Keep dark colors unoutlined on the light grid");
});

test("nearby bins follow the chosen values, show high Y at the top and never wrap at the edges", () => {
  const doc = new FakeBivariateDocument();
  const view = new BivariateRasterControlsView(doc);
  const sample = pairedStatistics(6);
  const {counts, xMarginalCounts, yMarginalCounts} = sample.histogram;
  counts[5][6] = yMarginalCounts[5] = 2;
  counts[4][7] = xMarginalCounts[7] = 1;
  counts[0][0] = xMarginalCounts[0] = yMarginalCounts[0] = 1;
  sample.pairedSampleCount = 10;
  xMarginalCounts[6] = 8;
  yMarginalCounts[4] = 7;
  const presentation = {...PRESENTATION, xUnit: "°C", yUnit: "%"};
  view.renderMode({active: true, ...presentation});
  view.renderStatistics(sample, presentation);
  const neighbors = doc.querySelector("#paired-neighbors");
  const share = doc.querySelector("#paired-share");
  assert.equal(share.textContent, "60.00% of sample");
  assert.equal(doc.querySelector("#paired-bin-width").textContent, "Bin width 1 °C × 1 %");
  assert.deepEqual(neighbors.children.map(button => button.textContent), ["0","2","0","0","6","1","0","0","0"]);
  assert.equal(neighbors.children[0].disabled, true);
  assert.equal(neighbors.children[4].getAttribute("aria-current"), "true");
  assert.match(neighbors.children[1].getAttribute("aria-label"), /5.*6 %/);
  const right = view.cells.get("7:4");
  right.dispatchEvent(new Event("pointerenter"));
  assert.equal(share.textContent, "10.00% of sample");
  right.dispatchEvent(new Event("pointerleave"));
  assert.equal(share.textContent, "60.00% of sample");
  neighbors.children[1].dispatchEvent(new Event("click"));
  assert.equal(share.textContent, "20.00% of sample");
  assert.equal(doc.querySelector("#paired-y-interval").textContent, "5–6 %");
  const swatch = doc.querySelector("#paired-swatch");
  const previous = swatch.style["--bin-color"];
  view.renderStatistics(sample, {...presentation, paletteName: "steelRose"});
  assert.equal(share.textContent, "20.00% of sample");
  assert.notEqual(swatch.style["--bin-color"], previous);
  view.cells.get("6:5").dispatchEvent(Object.assign(new Event("keydown"), {key: "ArrowDown"}));
  assert.equal(doc.activeElement, view.cells.get("6:4"));
  assert.equal(share.textContent, "60.00% of sample");
  doc.querySelector("#paired-key-tab").dispatchEvent(new Event("click"));
  assert.equal(neighbors.hidden, true);
  assert.equal(doc.querySelector("#paired-key").hidden, false);
  doc.querySelector("#paired-key-tab").dispatchEvent(Object.assign(new Event("keydown"), {key: "ArrowRight"}));
  assert.equal(neighbors.hidden, false);
  view.cells.get("0:0").dispatchEvent(new Event("click"));
  assert.equal(neighbors.children[6].getAttribute("aria-current"), "true");
  assert.ok(neighbors.children[6].getAttribute("aria-label").includes("0 to 1 °C"));
  view.renderStatistics(pairedStatistics(3), presentation);
  assert.equal(share.textContent, "100.00% of sample");
  view.clearStatistics();
  assert.equal(doc.querySelector("#paired-bin-inspector").hidden, true);
});

test("paired histogram ticks distinguish close values on both axes", () => {
  const view = new BivariateRasterControlsView(new FakeBivariateDocument());
  const sample = pairedStatistics();
  view.renderMode({ active: true, ...PRESENTATION });
  for (const [x, y, expected] of [
    [[0, 32], [0, 32], ["0", "16", "32", "0", "16", "32"]],
    [[10000, 10002], [300.01, 300.03], ["10,000", "10,001", "10,002", "300.01", "300.02", "300.03"]],
  ]) {
    for (const [axis, [low, high]] of [["x", x], ["y", y]]) {
      sample[axis + "Minimum"] = low;
      sample[axis + "Maximum"] = high;
      sample.histogram[axis + "Edges"] = Array.from({length: 33}, (_, i) => low + (high - low) * i / 32);
    }
    view.renderStatistics({...sample}, PRESENTATION);
    const ticks = view.histogram.children.filter(child =>
      child.getAttribute("class") === "raster-bivariate-axis-label");
    assert.deepEqual(ticks.map(tick => tick.textContent), expected);
  }
});

test("bivariate histogram wraps long raster basenames clear of Y ticks", () => {
  const documentContext = new FakeBivariateDocument();
  const view = new BivariateRasterControlsView(documentContext);
  const longPresentation = {
    ...PRESENTATION,
    xLabel: "barley_NitrogenApplication_Rate_for_2026_scenario_output.tif",
    yLabel: "grassland_carbon_sequestration_reference_projection_2026.tif",
  };
  view.renderMode({ active: true, ...longPresentation });
  view.renderStatistics(pairedStatistics(), longPresentation);

  const xAxisTitles = view.histogram.children.filter(
    (child) => child.getAttribute("data-axis") === "x",
  );
  const yAxisTitles = view.histogram.children.filter(
    (child) => child.getAttribute("data-axis") === "y",
  );
  assert.ok(xAxisTitles.length > 1);
  assert.ok(yAxisTitles.length > 1);
  assert.equal(
    xAxisTitles.map((title) => title.textContent).join(""),
    longPresentation.xLabel,
  );
  assert.equal(
    yAxisTitles.map((title) => title.textContent).join(""),
    longPresentation.yLabel,
  );
  assert.ok(
    yAxisTitles.every((title) => Number(title.getAttribute("x")) < 100),
  );
  assert.equal(
    view.statisticsHeading.textContent,
    `${longPresentation.xLabel} vs. ${longPresentation.yLabel}`,
  );
});

test("the placement header stages a paired comparison only while two usable rasters are available", () => {
  const view = new BivariateRasterControlsView(new FakeBivariateDocument());
  const changes = [];
  const selections = [];
  const elevation = {key: "z", label: "Elevation", unit: "m", categorical: false};
  const cover = {key: "c", label: "Cover", unit: "", categorical: true};
  const choices = [elevation, cover,
    {key: "a", label: "Rain", unit: "mm", categorical: false},
    {key: "b", label: "Slope", unit: "", categorical: false}];
  view.bind({onBivariateModeChange: mode => changes.push(mode),
    onBivariateAxisChange: (axis, key) => selections.push([axis, key])});
  view.renderMode({active: false});
  view.setBoxPlacement(true);
  view.setAvailability([elevation], [], "Add a second raster.");
  assert.equal(view.root.hidden, false);
  assert.equal(view.mode.disabled, true);
  view.setAvailability(choices, ["z", "a"], "Compare two rasters.");
  assert.equal(view.root.hidden, false);
  assert.equal(view.axisPicker.hidden, true);
  view.mode.checked = true;
  view.mode.dispatchEvent(new Event("change"));
  view.renderMode({active: false});
  assert.equal(view.compareNextBox, true);
  assert.equal(view.axisPicker.hidden, false);
  assert.deepEqual([view.xRaster.value, view.yRaster.value], ["z", "a"]);
  const axisLinks = () => [view.xRaster.dataset.histogramKey, view.yRaster.dataset.histogramKey];
  assert.deepEqual(axisLinks(), ["z", "a"]);
  assert.deepEqual(view.xRaster.children.map(option => [option.textContent, option.disabled]), [
    ["Elevation (m)", false], ["Cover (categorical)", true], ["Rain (mm) · Y axis", true], ["Slope", false]]);
  assert.equal(view.yRaster.children[0].disabled, true);
  view.yRaster.value = "b";
  view.yRaster.dispatchEvent(new Event("change"));
  assert.deepEqual(selections, [["y", "b"]]);
  assert.deepEqual(changes, [], "Choosing 2D before placement must not sample the whole overlap");
  assert.deepEqual(axisLinks(), ["z", "a"], "A pending choice does not relabel a displayed result");
  view.setAvailability(choices, ["b", "z"], "Compare two rasters.");
  assert.deepEqual(axisLinks(), ["b", "z"]);
  view.setBoxPlacement(false);
  assert.equal(view.mode.checked, false);
  assert.equal(view.axisPicker.hidden, true);
  view.setAvailability([elevation, cover], [], "Categorical layers cannot be compared.");
  assert.deepEqual(axisLinks(), [undefined, undefined]);
  assert.equal(view.root.hidden, false);
  assert.equal(view.mode.disabled, true);
  assert.equal(view.status.classList.contains("visually-hidden"), false);
  view.setAvailability([elevation], [], "Add a second raster.");
  assert.equal(view.root.hidden, false);
  assert.equal(view.mode.disabled, true);
  view.unbind();
  view.xRaster.dispatchEvent(new Event("change"));
  assert.equal(selections.length, 1);
  view.unbind();
});

test("bivariate controls forward native mode, palette, swap, and retry actions", () => {
  const documentContext = new FakeBivariateDocument();
  const view = new BivariateRasterControlsView(documentContext);
  const actions = [];
  view.populatePalettes();
  view.bind({
    onBivariatePercentileInput: (axis) => actions.push(["percentile", axis]),
    onBivariateModeChange: (mode) => actions.push(["mode", mode]),
    onBivariatePaletteChange: (palette) => actions.push(["palette", palette]),
    onBivariateSwapAxes: () => actions.push(["swap"]),
    onRetryPairedStatistics: () => actions.push(["retry"]),
  });

  view.mode.checked = true;
  view.mode.dispatchEvent(new Event("change"));
  view.palette.value = "steelRose";
  view.palette.dispatchEvent(new Event("change"));
  view.sheetPalette.value = "greenPurple";
  view.sheetPalette.dispatchEvent(new Event("change"));
  view.swapButton.dispatchEvent(new Event("click"));
  view.retryButton.dispatchEvent(new Event("click"));
  view.rangeControls.x.bar.inputs.lower.dispatchEvent(new Event("input"));
  view.rangeControls.y.rescale.dispatchEvent(new Event("change"));
  view.unbind();
  view.sheetPalette.dispatchEvent(new Event("change"));
  view.rangeControls.x.bar.inputs.lower.dispatchEvent(new Event("input"));
  view.rangeControls.y.rescale.dispatchEvent(new Event("change"));

  assert.deepEqual(actions, [
    ["mode", "bivariate"],
    ["palette", "steelRose"],
    ["palette", "greenPurple"],
    ["swap"],
    ["retry"],
    ["percentile", "x"],
    ["percentile", "y"],
  ]);
});

test("paired range controls show estimates, validity, and disabled unavailable actions", () => {
  const view = new BivariateRasterControlsView(new FakeBivariateDocument());
  assert.deepEqual(view.readPercentiles("x"), { lower: 5, middle: 50, upper: 95, rescale: false });
  view.renderPercentiles("x", {
    settings: {lower: 5, middle: 50, upper: 95, rescale: false}, available: true,
    values: { lower: "2", middle: "4", upper: "9" },
    message: "Estimated from the map sample", applicable: true, invalid: false,
  });
  assert.equal(view.rangeControls.x.bar.inputs.middle.getAttribute("aria-valuetext"), "50% ≈ 4");
  assert.equal(view.rangeControls.x.rescale.disabled, false);
  view.renderPercentiles("x", {
    settings: {lower: 5, middle: 50, upper: 95, rescale: false}, available: false,
    values: null, message: "Waiting", applicable: false, invalid: false,
  });
  assert.equal(view.rangeControls.x.rescale.disabled, true);
  assert.equal(view.rangeControls.x.bar.inputs.middle.getAttribute("aria-valuetext"), "50% ≈ —");
  view.renderPercentiles("y", {
    settings: {lower: 50, middle: 50, upper: 95, rescale: true}, available: true,
    values: null, message: "Choose increasing percentiles", applicable: false, invalid: true,
  });
  assert.equal(view.rangeControls.y.bar.inputs.lower.getAttribute("aria-invalid"), "true");
  assert.equal(view.rangeControls.y.bar.inputs.lower.disabled, false, "invalid drafts remain editable");
  assert.equal(view.rangeControls.y.rescale.disabled, false, "matching remains operable to turn off");
  view.renderPercentiles("y", {
    settings: {lower: 5, middle: 50, upper: 95, rescale: true}, available: false,
    values: null, range: null, message: "Waiting", applicable: false, invalid: false,
  });
  assert.equal(view.rangeControls.y.bar.inputs.lower.disabled, true);
  assert.equal(view.rangeControls.y.rescale.disabled, false);
  assert.equal(view.rangeControls.y.rescale.checked, true);
});

test("the 2D legend uses actual threshold spacing including an off-center midpoint", () => {
  const view = new BivariateRasterControlsView(new FakeBivariateDocument());
  view.populatePalettes();
  const state = {
    ...PRESENTATION, active: true,
    xStyle: { ...PRESENTATION.xStyle, minimum: 2, midpoint: 3, maximum: 20 },
    yStyle: { ...PRESENTATION.yStyle, minimum: 100, midpoint: 125, maximum: 132 },
  };
  view.renderMode(state);
  assert.equal(view.legend.children[1].style.fill, getBivariateColorForValues(
    state.paletteName, state.xStyle, state.yStyle, 2 + 18 / 24, 100 + 32 / 24,
  ));
  assert.equal(view.legendXRange.textContent, "X → temperature.tif 2–20");
  const preview = view.palette.style["--palette-preview"];
  assert.ok(preview);
  assert.equal(preview, view.sheetPalette.style["--palette-preview"]);
  assert.equal(preview, view.palette.children[0].style["--palette-preview"]);
  const pixels = preview.match(/#[0-9a-f]{6}/g);
  assert.equal(pixels.length, 144);
  assert.equal(pixels[0], view.legend.children[133].style.fill);
  assert.equal(pixels[143], view.legend.children[12].style.fill);
  const next = view.palette.children.at(-1);
  assert.notEqual(next.style["--palette-preview"], preview);
  assert.equal(view.sheetPalette.children.at(-1).style["--palette-preview"], next.style["--palette-preview"]);
  view.renderMode({...state, paletteName: next.value});
  assert.equal(view.palette.style["--palette-preview"], next.style["--palette-preview"]);
  const previous = next.style["--palette-preview"];
  view.renderMode({...state, paletteName: next.value, xStyle: state.yStyle, yStyle: state.xStyle});
  assert.notEqual(next.style["--palette-preview"], previous);
  assert.equal(view.sheetPalette.style["--palette-preview"], next.style["--palette-preview"]);
});

test("bivariate projection guides remain transient and pointer-transparent", () => {
  const stylesheet = readFileSync(
    new URL("../../src/style.css", import.meta.url),
    "utf8",
  );

  assert.match(
    stylesheet,
    /\.raster-bivariate-projection-guide\s*\{[^}]*pointer-events:\s*none/s,
  );
  assert.match(
    stylesheet,
    /\.raster-bivariate-projection-guide\[hidden\]\s*\{[^}]*display:\s*none/s,
  );
});

/**
 * Return the rendered threshold targets for one paired axis.
 * @param {BivariateRasterControlsView} view Rendered controls view.
 * @param {"x"|"y"} axis Marginal axis.
 * @return {FakeElement[]} Marker targets in L/M/H order.
 */
function thresholdTargets(view, axis) {
  const group = view.thresholdMarkers.children.find(
    (element) => element.getAttribute("data-threshold-axis") === axis,
  );
  return group?.children ?? [];
}

test("marginal markers use numeric thresholds and inverted vertical coordinates", () => {
  const view = new BivariateRasterControlsView(new FakeBivariateDocument());
  view.renderMode({ active: true, ...PRESENTATION });
  view.renderStatistics(pairedStatistics(), {
    ...PRESENTATION,
    xStyle: { ...PRESENTATION.xStyle, minimum: -2, midpoint: 8, maximum: 40 },
  });
  assert.deepEqual(thresholdTargets(view, "x").map(marker => Number(marker.children[0].getAttribute("x1"))),
    [160, 265, 580]);
  assert.deepEqual(thresholdTargets(view, "y").map(marker => Number(marker.children[0].getAttribute("y1"))),
    [494, 284, 74]);
  assert.deepEqual(thresholdTargets(view, "x").map(marker => Number(marker.getAttribute("data-value"))),
    [-2, 8, 40]);
  assert.equal(view.rangeControls.x.label.textContent, PRESENTATION.xLabel);
  assert.equal(view.rangeControls.y.label.textContent, PRESENTATION.yLabel);
  for (const group of view.thresholdMarkers.children) {
    assert.deepEqual(group.children.map(marker => marker.children[3].textContent),
      ["L", "M", "H"]);
    assert.ok(group.children.every(marker => marker.getAttribute("tabindex") === "0"));
  }
  const [topTick, rightTick] = ["x", "y"].map(axis => thresholdTargets(view, axis)[1].children[1]);
  assert.deepEqual([topTick.getAttribute("y1"), topTick.getAttribute("y2")], ["16", "20"]);
  assert.deepEqual([rightTick.getAttribute("x1"), rightTick.getAttribute("x2")], ["638", "634"]);
  assert.match(thresholdTargets(view, "x")[1].getAttribute("aria-label"), /Mid threshold for .+ \(X\) at 8/);
});

test("crowded marginal labels lead back to the clipped X and inverted Y threshold positions", () => {
  const view = new BivariateRasterControlsView(new FakeBivariateDocument());
  view.renderStatistics(pairedStatistics(), {
    ...PRESENTATION,
    xStyle: {...PRESENTATION.xStyle, minimum: -3, midpoint: -2, maximum: -1},
    yStyle: {...PRESENTATION.yStyle, minimum: 15.99, midpoint: 16, maximum: 16.01},
  });
  const x = thresholdTargets(view, "x");
  const xLabels = x.map(marker => Number(marker.children[3].getAttribute("x")));
  assert.ok(xLabels[0] >= 160 && xLabels[0] < xLabels[1] && xLabels[1] < xLabels[2]);
  for (const {children: [guide, tick, , label]} of x) {
    assert.equal(tick.getAttribute("x1"), label.getAttribute("x"));
    assert.equal(tick.getAttribute("x2"), guide.getAttribute("x1"));
    assert.equal(guide.getAttribute("x1"), "160");
  }
  const y = thresholdTargets(view, "y");
  const centers = y.map(marker => Number(marker.children[1].getAttribute("y1")));
  assert.ok(centers[0] > centers[1] && centers[1] > centers[2]);
  for (const {children: [guide, tick, hitArea]} of y) {
    const center = Number(hitArea.getAttribute("y")) + Number(hitArea.getAttribute("height")) / 2;
    assert.equal(Number(tick.getAttribute("y1")), center);
    assert.equal(tick.getAttribute("y2"), guide.getAttribute("y1"));
  }
  assert.ok(Number(y[0].children[0].getAttribute("y1")) - Number(y[2].children[0].getAttribute("y1")) < 1);
});

test("range previews preserve histogram interactions and clear on stale or invalid data", () => {
  const documentContext = new FakeBivariateDocument();
  const view = new BivariateRasterControlsView(documentContext);
  view.bind({});
  view.renderStatistics(pairedStatistics(), PRESENTATION);
  const cell = view.cells.get("6:4");
  cell.dispatchEvent(new Event("focus"));
  const candidate = {
    settings: {lower: 5, middle: 25, upper: 95, rescale: false}, available: true,
    values: { lower: "4", middle: "8", upper: "24" },
    range: { minimum: 4, midpoint: 8, maximum: 24 },
    message: "Estimated", applicable: true, invalid: false,
  };
  view.renderPercentiles("x", candidate);
  thresholdTargets(view, "x")[1].focus();
  assert.equal(thresholdTargets(view, "x")[1].getAttribute("data-value"), "8");
  assert.equal(thresholdTargets(view, "y")[1].getAttribute("data-value"), "16");
  assert.equal(documentContext.activeElement, thresholdTargets(view, "x")[1]);
  assert.equal(view.cells.get("6:4"), cell);
  assert.equal(cell.classList.contains("is-hovered"), true);
  view.renderPercentiles("x", { ...candidate, applicable: false, invalid: true });
  assert.equal(thresholdTargets(view, "x")[1].getAttribute("data-value"), "16");
  view.renderPercentiles("x", candidate);
  view.setStatisticsLoading("Loading");
  assert.equal(view.thresholdMarkers.children.length, 0);
  view.renderStatisticsError(new Error("Unavailable"), true);
  assert.equal(view.thresholdMarkers.children.length, 0);
  view.renderStatistics(pairedStatistics(), { ...PRESENTATION,
    xStyle: PRESENTATION.yStyle, yStyle: PRESENTATION.xStyle });
  assert.equal(thresholdTargets(view, "x")[1].getAttribute("data-value"), "16");
  view.clearStatistics();
  assert.equal(view.histogram.children.length, 0);
  view.unbind();
});

test("2D percentiles stay visible beneath the histogram and markers cannot intercept hover", () => {
  const markup = readFileSync(new URL("../../index.html", import.meta.url), "utf8");
  const section = markup.slice(markup.indexOf('<section class="raster-bivariate-statistics"'),
    markup.indexOf('id="raster-bivariate-statistics-status"'));
  assert.match(section, /<section[^>]*id="raster-bivariate-style-ranges"[^>]*aria-label="Percentiles and colors"/);
  assert.doesNotMatch(section, /<details[^>]*id="raster-bivariate-style-ranges"|calculate-bivariate-|raster-bivariate-axis-controls/);
  assert.ok(section.indexOf('id="raster-bivariate-style-ranges"') > section.indexOf("</svg>"));
  assert.ok(section.indexOf('id="raster-bivariate-palette"') < section.indexOf('id="bivariate-y-percentiles"'));
  for (const id of ['raster-bivariate-palette', 'raster-bivariate-legend']) {
    assert.ok(section.includes(`id="${id}"`));
    assert.equal(markup.split(`id="${id}"`).length, 2);
    assert.ok(section.indexOf(`id="${id}"`) > section.indexOf('id="raster-bivariate-style-ranges"'));
  }
  assert.doesNotMatch(markup, /id="layer-paired-style"|id="raster-bivariate-[xy]-label"/);
  assert.ok(section.includes('id="paired-size-key"'));
  assert.doesNotMatch(section, /id="layer-style-opacity"/);
  assert.doesNotMatch(section, /Download [XY] clip|id="download-bivariate-/i);
  for (const axis of ["x", "y"]) {
    const bar = section.indexOf(`id="bivariate-${axis}-percentiles"`);
    const match = section.indexOf(`id="match-bivariate-${axis}-percentiles"`);
    assert.ok(match > bar);
    assert.ok(section.includes(`Rescale map colors to ${axis.toUpperCase()} percentiles`));
    assert.ok(bar > section.indexOf('id="raster-bivariate-palette"'));
  }
  const stylesheet = readFileSync(new URL("../../src/style.css", import.meta.url), "utf8");
  assert.match(stylesheet, /\.raster-bivariate-thresholds\s*\{[^}]*pointer-events:\s*none/s);
});

test('the left palette describes the current pair without stealing focus from analysis', () => {
  const documentContext = new FakeBivariateDocument();
  const view = new BivariateRasterControlsView(documentContext);
  view.mode.focus();
  view.renderMode({ active: true, ...PRESENTATION });
  view.renderStatistics(pairedStatistics(), PRESENTATION);
  assert.equal(documentContext.activeElement, view.mode);
  assert.equal(view.pairLabel.textContent, 'temperature.tif × moisture.tif');
  assert.equal(view.sheetPalette.value, PRESENTATION.paletteName);
  assert.equal(view.statisticsPanel.hidden, false);
  view.setStyleEditingEnabled(false);
  assert.equal(view.styleRanges.hidden, false, "Percentiles and the chart color key remain accessible");
  assert.equal(documentContext.activeElement, view.mode);
  assert.equal(view.paired.getAttribute("aria-selected"), "true");
  assert.equal(view.single.tabIndex, -1);
  view.paired.dispatchEvent(Object.assign(new Event("keydown"), {key: "ArrowLeft"}));
  assert.equal(documentContext.activeElement, view.single);
  assert.equal(view.paired.getAttribute("aria-selected"), "true", "Focus alone must not change the sample");
});

test("automatic paired axes align cells, marginal hover bands and markers without new analysis", () => {
  const doc = new FakeBivariateDocument(), view = new BivariateRasterControlsView(doc);
  const statistics = pairedStatistics(), original = structuredClone(statistics);
  view.bind({
    onBivariateModeChange: () => assert.fail("Display edits must not change analysis mode"),
    onBivariatePercentileInput: () => assert.fail("Display edits must not change styling"),
    onRetryPairedStatistics: () => assert.fail("Display edits must not resample"),
  });
  view.renderStatistics(statistics, PRESENTATION);
  view.highlightPair(6.5, 4.5);
  const cell = view.cells.get("6:4");
  assert.equal(cell.classList.contains("is-sampled"), true);
  cell.dispatchEvent(new Event("pointerenter"));
  const xGuide = view.histogram.children.find(child => child.getAttribute("data-projection-axis") === "x");
  const yGuide = view.histogram.children.find(child => child.getAttribute("data-projection-axis") === "y");
  assert.ok(Math.abs(Number(xGuide.getAttribute("x")) - (160 + 6 / 32 * 420)) < 1e-10);
  assert.ok(Math.abs(Number(yGuide.getAttribute("y")) - (74 + (1 - 5 / 32) * 420)) < 1e-10);
  const xBars = view.histogram.children.filter(child => child.getAttribute("data-marginal-axis") === "x");
  const hovered = xBars.find(child => child.classList.contains("is-projected"));
  assert.ok(hovered);
  assert.equal(Number(hovered.getAttribute("x")), Number(xGuide.getAttribute("x")));
  hovered.dispatchEvent(new Event("pointerenter"));
  assert.equal(yGuide.getAttribute("hidden"), "");
  const group = view.thresholdMarkers.children.find(child => child.getAttribute("data-threshold-axis") === "x");
  const middle = group.children.find(child => child.getAttribute("data-threshold") === "midpoint").children[0];
  assert.ok(Math.abs(Number(middle.getAttribute("x1")) - (160 + 16 / 32 * 420)) < 1e-10);
  assert.deepEqual(statistics, original);

  view.setStatisticsLoading("New sample");
  assert.equal(view.statisticsIsCurrent, false);
});

for (const axis of ["x", "y"]) {
  test(`paired ${axis} clamps only the edited slider before notifying its coordinator`, () => {
    const doc = new FakeBivariateDocument();
    const view = new BivariateRasterControlsView(doc);
    const received = [];
    const initial = { lower: 5, middle: 50, upper: 95, rescale: true };
    const state = { settings: initial, available: true, values: null, range: null,
      applicable: true, invalid: false, message: "Estimated" };
    view.bind({ onBivariatePercentileInput: changedAxis => {
      const settings = view.readPercentiles(changedAxis);
      received.push({ axis: changedAxis, settings });
      view.renderPercentiles(changedAxis, { ...state, settings });
    } });
    const otherAxis = axis === "x" ? "y" : "x";
    const untouched = view.readPercentiles(otherAxis);
    view.renderPercentiles(axis, state);
    const exact = view.rangeControls[axis].bar.ranks.middle;
    assert.match(exact.getAttribute("aria-label"), new RegExp("Mid percentile for " + axis.toUpperCase() + " rank"));
    exact.value = "35";
    exact.dispatchEvent(new Event("change"));
    assert.deepEqual(received.at(-1), { axis, settings: { ...initial, middle: 35 } });
    assert.deepEqual(view.readPercentiles(otherAxis), untouched);
    for (const [name, requests, expected] of [
      ["lower", [60, 100, 49, 30], [49, 49, 49, 30]],
      ["middle", [0, 5, 6, 20, 100, 95, 94, 70], [6, 6, 6, 20, 94, 94, 94, 70]],
      ["upper", [40, 0, 51, 80], [51, 51, 51, 80]],
    ]) {
      view.renderPercentiles(axis, state);
      const input = view.rangeControls[axis].bar.inputs[name];
      input.focus();
      for (let index = 0; index < requests.length; index++) {
        input.value = String(requests[index]);
        input.dispatchEvent(new Event("input"));
        assert.deepEqual(received.at(-1), { axis, settings: { ...initial, [name]: expected[index] } });
        assert.deepEqual(view.readPercentiles(otherAxis), untouched);
        assert.equal(doc.activeElement, input);
        assert.equal(input.value, String(expected[index]));
        assert.equal(input.getAttribute("aria-invalid"), "false");
        assert.ok(input.getAttribute("aria-valuetext").startsWith(`${expected[index]}%`));
      }
    }
    view.renderPercentiles(axis, { ...state, applicable: false, values: { lower: "4", middle: "4", upper: "4" },
      message: "All three percentiles have the same value." });
    assert.equal(view.rangeControls[axis].bar.inputs.lower.getAttribute("aria-invalid"), "false");
    assert.match(view.rangeControls[axis].status.textContent, /same value/);
    assert.equal(view.rangeControls[axis].rescale.disabled, false);
    view.unbind();
  });
}

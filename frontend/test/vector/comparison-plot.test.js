import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { FakeRasterControlDocument } from "../../test-support/raster/fake-controls-document.js";
import { ComparisonPlotsView } from "../../src/vector/comparison-plot.js";

/** Create representative externally visible field plots from one inspection page.
 * @param {Record<string,number|bigint|null>[]} records Original feature attribute rows.
 * @param {string[]} fields Y fields plotted independently.
 * @param {number[]} [page] Original indices on this page that have an X attribute.
 * @return {import("../../src/vector/comparison-plot.js").ComparisonPresentation} Render input, including all original observations.
 */
function comparison(records, fields, page = records.map((_, index) => index)) {
  const observations = records.map((properties, index) => ({
    sourceId:index % 2 ? "riverB" : "riverA", layerLabel:"River", featureId:index + 100,
    focus:null, properties,
  }));
  const plots = fields.map(field => {
    const points = page.filter(i => records[i].distance !== null).map(i => ({
      observation:observations[i], sourceIndex:i, xValue:records[i].distance,
      xLabel:String(records[i].distance), yValue:records[i][field],
    }));
    return {field, points, finiteCount:points.filter(point => point.yValue !== null).length};
  });
  return {observations, plots, xLabel:"Distance (km)", xScale:"numeric", descending:false, connected:true,
    width:340, labelFeature:observation => "Basin " + observation.featureId,
    fieldLabel:field => field + " (km²)", formatValue:(_observation, _field, value) => String(value) + " km²"};
}

/** Connect the plot DOM to selectable source indices and two original layer statistics descriptors.
 * @return {{view:ComparisonPlotsView,host:HTMLElement,doc:Document,selected:Array<[number,string]>}} Plot host and observed selections.
 */
function plotHost() {
  const doc = new FakeRasterControlDocument();
  const host = doc.querySelector("#vector-time-series-plots");
  const selected = [];
  const view = new ComparisonPlotsView({documentContext:doc,host,
    onSelect:(index, field) => selected.push([index,field]),
    describeStatisticsSource:id => ({
      selection:{collectionId:"rivers", itemId:id,assetKey:"data",layerName:"basins"},
      fields:[{name:"Area"}, {name:"Limit"}],
    }),
  });
  return {view,host,doc,selected};
}

test("field plots align X coordinates across separate Y scales, retain exact wide values and resize independently", () => {
  const {view,host,doc,selected} = plotHost();
  const first = 9223372036854775802n;
  const states = comparison([
    {distance:first, Area:7, Limit:first}, {distance:first+1n, Area:null, Limit:first+1n},
    {distance:first+8n, Area:19, Limit:first+3n},
  ], ["Area","Limit"]);
  view.render(states);
  const [area,limit] = host.children;
  const charts = [area,limit].map(c => c.querySelector("svg"));
  const marks = charts.map(c => c.querySelectorAll(".series-chart-point"));
  assert.equal(marks[0].length, 2);
  assert.equal(marks[1].length, 3);
  for (const [a,b] of [[0,0],[1,2]]) {
    assert.equal(marks[0][a].getAttribute("cx"), marks[1][b].getAttribute("cx"));
  }
  assert.equal(charts[0].querySelector(".series-chart-line").getAttribute("d").split("M").length, 3);
  const exactLabel = marks[1][1].getAttribute("aria-label");
  assert.ok(exactLabel.includes("Basin 101") && exactLabel.includes(String(first + 1n)));
  marks[1][1].dispatchEvent(new Event("focus"));
  const tooltip = charts[1].parentElement.children.find(child => child.classList.contains("chart-tooltip"));
  assert.equal(tooltip.textContent, exactLabel);
  const height = Number(charts[1].getAttribute("viewBox").split(" ")[3]);
  for (const mark of [marks[1][0], marks[1][2]]) {
    mark.dispatchEvent(new Event("focus"));
    const y = Number(mark.getAttribute("cy"));
    assert.equal(tooltip.style.top, 100 * y / height + "%", "the reading follows the plotted height");
    assert.equal(tooltip.classList.contains("above-point"), y > height / 2);
    assert.equal(tooltip.textContent, mark.getAttribute("aria-label"));
  }
  marks[1][1].dispatchEvent(new Event("click"));
  assert.deepEqual(selected, [[1,"Limit"]]);
  view.select(1);
  assert.equal(marks[1][1].getAttribute("aria-pressed"), "true");
  assert.equal(view.focusSelected(1, "Area"), true);
  assert.equal(doc.activeElement, marks[1][1]);
  charts[1].dispatchEvent(new Event("focusin"));
  assert.equal(tooltip.scrollRequests.at(-1)?.block, "nearest");
  assert.equal(marks[1][1].scrollRequests.at(-1)?.block, "nearest");

  const box = charts.map(c => c.getAttribute("viewBox"));
  const slider = area.querySelectorAll("input").find(input => input.type === "range");
  assert.deepEqual([slider.min,slider.value,slider.max], ["224","304","672"]);
  slider.value = "448";
  slider.dispatchEvent(new Event("input"));
  assert.equal(charts[0].getAttribute("viewBox"), "0 0 340 448");
  assert.equal(charts[1].getAttribute("viewBox"), box[1]);
  assert.equal(charts[0].querySelectorAll(".series-chart-point")[1].getAttribute("cx"), marks[0][1].getAttribute("cx"));

  view.clear();
  view.render(states);
  assert.equal(host.children[0].querySelector("svg").getAttribute("viewBox"), "0 0 340 448");
  const reset = host.children[0].querySelectorAll("button").find(button => button.textContent === "Reset height");
  reset.click();
  assert.equal(host.children[0].querySelector("svg").getAttribute("viewBox"), box[0]);
  view.destroy();
});

test("statistics use all selected Y values and preserve distinct original-source means outside the plotted domain", async t => {
  const {view,host} = plotHost();
  t.after(() => view.destroy());
  const calls = [];
  t.mock.method(globalThis, "fetch", async (_url, options) => {
    const {source, fields} = JSON.parse(options.body);
    calls.push(source);
    const mean = source.itemId === "riverA" ? 4 : 90;
    return Response.json(fields.map(field => ({field,count:10,minimum:1,mean,maximum:104})));
  });
  view.render(comparison([
    {distance:0, Area:2}, {distance:null, Area:122}, {distance:10, Area:6},
    {distance:11, Area:null}, {distance:12, Area:30},
  ], ["Area"], [0,1,2,3]));
  const card = host.children[0];
  const chart = card.querySelector("svg");
  assert.equal(chart.querySelectorAll(".series-chart-point").length, 2);
  assert.equal(calls.length, 0);
  const statistics = card.querySelectorAll("button").find(button => button.textContent === "Statistics");
  assert.equal(statistics.getAttribute("aria-expanded"), "false", "Statistics is an inline disclosure");
  const guides = card.querySelectorAll("input").filter(input => input.type === "checkbox");
  assert.equal(guides.length, 2, "both original layers offer a mean directly on the plot before opening Statistics");
  guides[0].checked = true;
  guides[0].dispatchEvent(new Event("change"));
  await nextTurn();
  assert.deepEqual(calls.map(source => [source.itemId, source.filter]), [["riverA",{}],["riverB",{}]]);
  assert.equal(chart.querySelectorAll(".comparison-plot-mean-guide").length, 1);
  assert.equal(statistics.getAttribute("aria-expanded"), "false");
  statistics.click();
  assert.equal(statistics.getAttribute("aria-expanded"), "true");
  const disclosure = card.children.find(child => child.id === statistics.getAttribute("aria-controls"));
  assert.equal(disclosure.hidden, false);
  assert.equal(disclosure.getAttribute("popover"), null);
  assert.ok(card.children.indexOf(disclosure) < card.children.indexOf(chart.parentElement));
  const table = card.querySelector("table");
  const rows = table.querySelector("tbody").children.map(row => row.children.map(cell => cell.textContent));
  assert.deepEqual(rows, [
    ["Minimum","2","1","1"], ["Mean","40","4","90"],
    ["Maximum","122","104","104"], ["Valid readings","4","10","10"],
  ]);
  assert.deepEqual(table.querySelector("thead").children[0].children.map(cell => cell.textContent),
    ["", "Selection", "Whole layer · River · riverA", "Whole layer · River · riverB"]);
  const checkboxes = card.querySelectorAll("input").filter(input => input.type === "checkbox");
  for (const checkbox of checkboxes) {
    checkbox.checked = true;
    checkbox.dispatchEvent(new Event("change"));
  }
  assert.equal(chart.querySelectorAll(".comparison-plot-mean-guide").length, 1);
  assert.ok(card.children.find(node => node.className === "comparison-plot-mean-note").textContent.includes("90 (outside plot range)"));
  const firstForm = card.querySelectorAll("button").find(button => button.textContent === "Statistics");
  firstForm.click();
  await nextTurn();
  assert.equal(disclosure.hidden, true);
  assert.equal(chart.querySelectorAll(".comparison-plot-mean-guide").length, 1, "closing the statistics keeps the guide on the plot");
  assert.equal(calls.length, 2, "reopening Statistics reuses original layer reads");

  view.render(comparison([{distance:20, Area:6}, {distance:null, Area:50}], ["Area"]));
  firstForm.click();
  const replacement = card.querySelector("table").querySelector("tbody").children;
  assert.deepEqual(replacement.map(row => row.children[1].textContent), ["6","28","50","2"],
    "a new selection replaces the field summary even when both original sources and the Y field stay the same");
  assert.equal(calls.length, 2, "the original whole-layer numbers remain reusable");
});

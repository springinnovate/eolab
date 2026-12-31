import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { FakeRasterControlDocument } from "../../test-support/raster/fake-controls-document.js";
import { RasterSeriesView } from "../../src/raster/series-view.js";
import { RasterResultLocator } from "../../src/raster/series-locator.js";
import { RasterSeriesPlotsView } from "../../src/raster/series-plots-view.js";
import { CATALOG_SELECTION } from "../../test-support/raster/fixtures.js";

/** Create a real view with a manually advanced browser frame clock.
 * @return {Object} View, fake document and pending frame callbacks.
 */
function fixture() {
    const document = new FakeRasterControlDocument();
    document.defaultView.ResizeObserver = class {
        /** Retain the native callback for explicit layout notifications.
         * @param {Function} callback Resize notifications. */
        constructor(callback) { this.callback = callback; }
        /** Record the observed root in this document without a layout engine.
         * @param {Object} element Target element. @return {void} */
        observe(element) { this.element = element; }
        /** Forget labels from the previous comparison. @return {void} */
        disconnect() { this.element = null; }
    };
    for (const id of ["order", "direction", "temporal-variable"]) {
        const label = document.createElement("label");
        label.append(document.querySelector("#raster-series-" + id));
    }
    const frames = new Map();
    let serial = 0;
    document.defaultView.requestAnimationFrame = callback => { frames.set(++serial, callback); return serial; };
    document.defaultView.cancelAnimationFrame = id => frames.delete(id);
    const view = new RasterSeriesView(document);
    const frame = () => { const callbacks = [...frames.values()]; frames.clear(); for (const callback of callbacks) callback(); };
    return { document, view, frames, frame };
}

/** Create area-series controls and record calls to their plot view.
 * @return {Object} Frame fixture, mutable presentation and plot-call snapshots.
 */
function controlsFixture() {
    const h = fixture();
    const create = h.document.createElement.bind(h.document);
    h.document.createElement = tag => {
        const element = create(); element.tagName = tag; element.dataset = {};
        return element;
    };
    const plots = [];
    h.view.plotsView = { renderPlots: state => { plots.push(state); return false; } };
    h.view.actions = {};
    const source = { key: "a", label: "Raster A", selected: true };
    const formula = { id: 1, label: "Mean", expression: "mean(a)", visible: true, plotId: 1, styleIndex: 0,
        rows: [{ label: "Raster A", statisticLabel: "Mean", state: "waiting", value: null, rawValue: null }] };
    const state = { active: true, busy: true, sources: [source], rows: formula.rows, previousRows: null,
        showingPrevious: false, message: "Preparing", canDownload: false, chartType: "line",
        statistics: [formula], plots: [{ id: 1, displayNumber: 1, scale: "linear" }],
        area: { formulas: [formula], sources: [source], results: new Map(), areaChoice: "selection", areaLabel: "Sampling box",
            hasErrors: false, recoverable: false } };
    const draw = () => { h.view.render(state); h.frame(); };
    return { ...h, plots, state, draw };
}

test("Point, Sampling box and Vector layer sit directly above results with no source or area disclosure", async () => {
    const html = await readFile(new URL("../../index.html", import.meta.url), "utf8");
    const panel = html.slice(html.indexOf('<section id="raster-series"'), html.indexOf('<template id="raster-series-formula-help"'));
    assert.match(panel, /id="raster-series-dock-side">Dock below map</,
        "Statistics should open on the right and offer the wider table below the map");
    const ids = ["result-button", "area-picker", "pick-point", "pick-selection", "pick-vector", "box-controls",
        "vector-area", "results", "measure", "reading", "plots", "values", "statistics", "data-settings"];
    const positions = ids.map(id => panel.indexOf(`id="raster-series-${id}"`));
    assert.ok(positions.every((pos, index) => pos >= 0 && (!index || pos > positions[index - 1])));
    assert.match(panel, /id="raster-series-pick-point"[^>]*aria-pressed="true"><svg aria-hidden="true".*<\/svg>Point</);
    assert.match(panel, /id="raster-series-range-box".*id="raster-series-markers".*id="raster-series-comparison"/s);
    assert.doesNotMatch(panel, /id="raster-series-(presets|interval|mean-box)"/);
    for (const marker of ["min", "mean", "max"]) {
        assert.ok(panel.includes(`id="series-show-${marker}" type="checkbox" checked`));
    }
    assert.doesNotMatch(panel, /<summary>(Choose statistics|Plot options)/);
    assert.match(panel, /id="raster-series-area-picker"[^>]*aria-label="Choose sample area">/);
    assert.doesNotMatch(panel, /sources-done|area-done|pick-whole|source-button|open-area|data-vector-sampling="filter"/);
});

/** Populate three visible layers with independent measurements for comparison.
 * @param {[string,string,number[]][]} measures Preset, displayed label and values in map order.
 * @return {Object} Interactive controls, presentation and rendered comparison.
 */
function comparisonFixture(measures) {
    const h = controlsFixture();
    h.view.bindComparison();
    for (const key of ["min", "mean", "max"]) h.document.querySelector("#series-show-" + key).checked = true;
    const statistics = measures.map(([preset, label, values], index) => ({
        ...h.state.statistics[0], id: index + 1, label, expression: preset + "(a)", preset,
        rows: values.map((value, i) => ({key: "rain-" + i, label: ["March", "April", "May"][i],
            statisticLabel: label, state: "value", value, rawValue: String(value), unit: "mm"})),
    }));
    Object.assign(h.state, {statistics, rows: statistics.flatMap(s => s.rows), busy: false, canDownload: true});
    h.state.area.formulas = statistics;
    h.state.area.area = {kind: "samplingBox", samplingBox: {center: {longitude: 36, latitude: -1}, sideLengthKm: 10}};
    h.draw();
    return {...h, result: h.document.querySelector("#raster-series-comparison")};
}

test("Statistics remembers an explicit bottom dock and works when browser storage is unavailable", () => {
    const saved = new Map();
    const store = {getItem: key => saved.get(key), setItem: (key, value) => saved.set(key, value)};
    const first = controlsFixture(), next = controlsFixture(), blocked = controlsFixture();
    first.document.defaultView.localStorage = next.document.defaultView.localStorage = store;
    first.view.bindComparison();
    first.view.control("dock-side").click();
    next.view.bindComparison();
    assert.equal(next.view.control("dock-side").textContent, "Dock right");
    Object.defineProperty(blocked.document.defaultView, "localStorage", {get() { throw new Error("blocked"); }});
    blocked.view.bindComparison();
    assert.equal(blocked.view.control("dock-side").textContent, "Dock below map");
    blocked.view.control("dock-side").click();
    assert.ok(blocked.view.root.classList.contains("series-below"));
});

test("larger tables compare statistics across each layer and retain raw values and missing results", () => {
    const h = comparisonFixture([["min", "Minimum", [0, 1, 2]], ["mean", "Mean", [2, 3, 4]]]);
    for (const stat of h.state.statistics) {
        const row = {...stat.rows[0], key: "other", label: "June", unit: "m", value: 7.459365367889404,
            rawValue: "7.459365367889404"};
        if (stat.preset === "min") Object.assign(row, {state: "no_valid_data", rawValue: null, value: null});
        stat.rows.push(row);
        h.state.rows.push(row);
    }
    h.view.valuesButton.click();
    const table = h.result.children[0];
    const placement = h.view.control("dock-side");
    assert.equal(placement.textContent, "Dock below map");
    placement.click();
    assert.equal(h.view.root.classList.contains("series-below"), true);
    assert.equal(placement.textContent, "Dock right");
    placement.click();
    assert.equal(h.view.root.classList.contains("series-below"), false);
    assert.equal(h.result.children[0], table, "docking keeps the sample and the exact same table");
    assert.deepEqual(table.children.slice(1).map(row => row.children.map(cell => cell.textContent)), [
        ["Layer", "Minimum", "Mean"], ["March", "0 mm", "2 mm"], ["April", "1 mm", "3 mm"],
        ["May", "2 mm", "4 mm"], ["June", "NoData", "7.45937 m"]]);
    assert.equal(table.children[5].children[2].title, "7.459365367889404 m");
    for (const stat of h.state.statistics) stat.label = "Rain";
    h.draw();
    assert.deepEqual(h.result.children[0].children[1].children.map(cell => cell.textContent),
        ["Layer", "Rain · min(a)", "Rain · mean(a)"]);
    h.view.control("precision").click();
    assert.equal(h.view.table.children.length, 8);
    assert.equal(h.view.table.children.at(-1).children[2].textContent, "7.459365367889404 m");
});

test("projection tables separate literal scenarios and retain units for mixed formulas", () => {
    const h = comparisonFixture([["min", "Minimum", [0, 1, 2, 3]], ["mean", "Mean", [2, 3, 4, 5]]]);
    for (const stat of h.state.statistics) {
        stat.rows[0].label = "Projected return period of the historical 10-year river flood, 2071–2100 (SSP2-4.5)";
        stat.rows[1].label = "Projected return period of the historical 30-year river flood, 2071–2100 (SSP5-8.5)";
        stat.rows[2].label = "Rainfall — Projected SSP2-4.5 20-Year Average, 2081–2100 (CMIP6)";
        stat.rows[3].label = "Change (SSP2-4.5) vs (SSP5-8.5)";
    }
    h.state.statistics[1].rows[2].unit = "m";
    h.view.valuesButton.click();
    const rows = h.result.children[0].children.slice(1);
    assert.deepEqual(rows.map(row => row.children.map(cell => cell.textContent)), [
        ["Layer", "Scenario", "Unit", "Minimum", "Mean"], ["10-year", "SSP2-4.5", "mm", "0", "2"],
        ["30-year", "SSP5-8.5", "mm", "1", "3"], ["Rainfall", "SSP2-4.5", "", "2 mm", "4 m"],
        ["Change (SSP2-4.5) vs (SSP5-8.5)", "", "mm", "3", "5"]]);
    assert.equal(rows[1].children[0].title, h.state.statistics[0].rows[0].label);
    assert.equal(rows[1].children[3].title, "0 mm");
});

test("Point shows one pixel per visible layer without a bar, even at zero", () => {
    const h = comparisonFixture([["pixel", "Pixel value", [0, 17, 31]]]);
    Object.assign(h.state.area, {areaChoice: "point", area: {kind: "wholeRaster"}});
    h.state.lastClick = {longitude: 20, latitude: -8};
    h.state.boxWidthKm = 10;
    h.draw();
    assert.equal(h.result.children.length, 3);
    assert.equal(h.view.control("current").textContent, "Pixel at last click");
    assert.equal(h.view.control("range-label").textContent, "Range in 10 km box");
    assert.equal(h.view.control("count").textContent, "3 visible rasters · 1 pixel each");
    assert.equal(h.result.children[0].children.length, 1);
    assert.equal(h.result.children[0].children[0].children[1].textContent, "0");
    const choices = [];
    h.view.actions.onArea = choice => { choices.push(choice); };
    const edit = h.view.control("edit");
    assert.equal(edit.hidden, false);
    edit.click();
    assert.equal(h.view.control("area-page").hidden, false);
    assert.equal(h.document.activeElement, h.view.control("edit-selection"));
    h.view.control("cancel-area").click();
    assert.equal(h.view.control("area-page").hidden, true);
    assert.equal(h.document.activeElement, edit);
    assert.deepEqual(choices, [], "cancel keeps the point and its results");
    h.view.control("range-box").click();
    assert.deepEqual(choices, ["selection"]);
});

test("Edit statistics from Point opens the chosen area's statistics and respects sampling availability", () => {
    const h = comparisonFixture([["pixel", "Pixel value", [8, 17, 31]]]);
    const edit = h.view.control("edit");
    const box = h.view.control("edit-selection");
    h.state.area.areaChoice = "point";
    h.draw();
    h.view.actions.onArea = () => "boundary";
    edit.click();
    box.click();
    assert.equal(h.view.control("summary-page").hidden, false);
    assert.match(h.view.control("choice-error").textContent, /date line/);
    for (const choice of ["selection", "vector"]) {
        h.state.area.areaChoice = "point";
        h.view.setSamplingAvailability({rasterValues: true, histogramBox: choice === "selection"});
        h.view.actions.onArea = mode => {
            assert.equal(mode, choice);
            h.state.area.areaChoice = mode;
            h.state.statistics[0].preset = "mean";
            h.draw();
        };
        edit.click();
        assert.equal(box.disabled, choice === "vector");
        const button = h.view.control("edit-" + choice);
        assert.equal(h.document.activeElement, button);
        button.click();
        assert.equal(h.view.control("area-page").hidden, true);
        assert.equal(h.view.control("picker-page").hidden, false);
        assert.equal(h.document.querySelector("#series-choices").children[2].children[0].checked, true);
        h.document.querySelector("#series-formula-page").onclick();
        assert.equal(h.view.control("editor-page").hidden, false);
        h.document.querySelector("#series-editor-done").click();
        assert.equal(h.document.activeElement, edit);
    }
});

test("three layer rows keep color, full value and unit through sorting and changing results", () => {
    const h = comparisonFixture([["mean", "Mean", [42, 17, 31]]]);
    const [march, april, may] = h.result.children;
    const colors = [march, april, may].map(row => row.style.getPropertyValue("--layer-color"));
    assert.equal(new Set(colors).size, 3);
    assert.equal(march.children[0].children[1].textContent, "42");
    assert.equal(h.result.children.length, 3);
    h.view.control("sort").click();
    const second = h.result.children[1];
    assert.equal(second.children[0].children[0].textContent, "May");
    assert.equal(second.children[0].children[1].textContent, "31");
    assert.equal(second.children[0].children[1].children[0].textContent, " mm");
    assert.equal(second.style.getPropertyValue("--layer-color"), colors[2]);
    assert.deepEqual(h.state.rows.map(row => row.label), ["March", "April", "May"]);
    Object.assign(h.state.rows[1], {value: 17.12506789123, rawValue: "17.12506789123"});
    h.draw();
    const precise = h.result.children[2].children[0].children[1];
    assert.equal(precise.textContent, "17.1251");
    assert.equal(precise.title, "17.12506789123 mm");
    h.state.rows[2].unit = "K";
    h.draw();
    assert.match(h.result.children[0].textContent, /Different units/);
    assert.equal(h.view.control("sort").hidden, true);
    assert.equal(h.result.children[1].children.length, 1, "no bar on a misleading common axis");
});

test("negative and zero readings keep their signs and stay distinct from NoData", () => {
    const h = comparisonFixture([["mean", "Mean", [-6, 0, 6]]]);
    assert.deepEqual(h.result.children.map(row => row.children[0].children[1].textContent), ["-6", "0", "6"]);
    h.state.rows[0].method = "estimated";
    h.state.rows[1].state = "no_valid_data";
    h.state.rows[2].state = "error";
    h.state.rows[2].errorMessage = "Read failed";
    h.draw();
    assert.deepEqual(h.result.children.slice(0, 3).map(row => row.children[0].children[1].textContent),
        ["Estimated -6", "NoData", "Read failed"]);
    assert.equal(h.result.children[1].children.length, 1);
});

test("range markers use the selected measurements and Table separates the point from the sampling box", () => {
    const h = comparisonFixture([["min", "Minimum", [18, 11, 13]], ["mean", "Mean", [37.8, 22.4, 33.6]],
        ["max", "Maximum", [65, 43, 57]], ["pixel", "Pixel value", [42, 17, 31]]]);
    const march = h.result.children[0];
    const edit = h.view.control("edit");
    assert.equal(edit.hidden, false);
    edit.click();
    assert.equal(h.view.control("picker-page").hidden, false);
    assert.equal(h.document.querySelector("#series-formula-page").disabled, false);
    h.document.querySelector("#series-cancel-choice").onclick();
    const ticks = march.children[1].children.filter(node => ["series-cap", "series-average"].includes(node.className));
    assert.deepEqual(ticks.map(node => parseFloat(node.style.left).toFixed(2)), ["22.50", "47.25", "81.25"]);
    assert.match(march.getAttribute("aria-label"), /Minimum 18 mm, Mean 37.8 mm, Maximum 65 mm/);
    for (const key of ["max", "min"]) {
        const marker = h.document.querySelector("#series-show-" + key);
        marker.checked = false;
        marker.dispatchEvent(new Event("change"));
    }
    assert.equal(h.document.querySelector("#series-show-mean").disabled, true);
    const remaining = h.result.children[0].children[1].children;
    assert.deepEqual(remaining.map(node => node.className), ["series-rail", "series-average", "series-annotation"]);
    assert.equal(remaining[1].style.left, ticks[1].style.left, "hiding endpoints keeps the common scale");
    h.view.valuesButton.click();
    const cells = h.result.children[0].children.map(row => row.children.map(cell => cell.textContent));
    assert.equal(h.result.children[0].children[0].textContent, "Pixel at last click · Sampling box · 10 km wide");
    assert.deepEqual(cells.slice(1), [["Layer", "Minimum", "Mean", "Maximum", "Pixel value"],
        ["March", "18 mm", "37.8 mm", "65 mm", "42 mm"], ["April", "11 mm", "22.4 mm", "43 mm", "17 mm"],
        ["May", "13 mm", "33.6 mm", "57 mm", "31 mm"]]);
    const choices = [];
    h.view.actions.onChooseStatistics = values => choices.push(values);
    const difference = h.document.querySelector("#series-show-range");
    assert.equal(h.view.control("range-difference").hidden, false);
    h.state.rows[0].rawValue = "18.000000000";
    h.draw();
    assert.equal(h.view.control("precision").hidden, false);
    h.view.control("precision").click();
    assert.equal(h.view.control("range-difference").hidden, false);
    difference.checked = true;
    difference.dispatchEvent(new Event("change"));
    assert.deepEqual(choices, [[1, 2, 3, 4, "range"]]);
    h.view.actions.onArea = () => {};
    h.view.selectArea("selection");
    h.draw();
    assert.equal(h.view.valuesButton.getAttribute("aria-pressed"), "true", "a sampling box opens the numerical table");
    h.view.summaryButton.click();
    assert.equal(h.view.control("markers").hidden, false);
    assert.ok(h.view.markers.every(marker => marker.checked && !marker.disabled));
});

test("a compact table keeps long readings legible with the original digits available in Full precision", () => {
    const h = comparisonFixture([["min", "Minimum", [1133.81396484375, 1276.6285400390625, 1244.732421875]],
        ["mean", "Mean", [1224.1445534446023, 1328.3128884055398, 1248.6161887428977]]]);
    h.view.valuesButton.click();
    const cell = h.result.children[0].children.at(-1).children[1];
    assert.equal(cell.textContent, "1,224.14 mm");
    assert.equal(cell.title, "1224.1445534446023 mm");
    h.view.control("precision").click();
    assert.equal(h.view.values.hidden, false);
    assert.equal(h.view.table.children[3].children[2].textContent, "1224.1445534446023 mm");
    h.view.control("precision").click();
    assert.equal(h.result.hidden, false);
});

test("nearby rainfall intervals open immediately with labeled endpoints and a separate mean tick", () => {
    const h = comparisonFixture([["min", "Minimum", [1133.81, 1276.63, 1244.732421875]],
        ["mean", "Mean", [1224.14, 1328.31, 1248.6161887428977]], ["max", "Maximum", [1233.18, 1333.48, 1287.45]]]);
    assert.equal(h.result.children.at(-1).children[0].textContent, "1,100");
    const interval = h.result.children[0].children[1];
    const span = interval.children.find(el => el.className === "series-span");
    const mean = interval.children.find(el => el.className === "series-average");
    assert.equal(parseFloat(span.style.width).toFixed(2), "39.75");
    assert.equal(parseFloat(mean.style.left).toFixed(2), "49.66");
    const labels = interval.children.filter(el => el.className === "series-annotation");
    assert.deepEqual(labels.map(el => el.children[0].textContent), ["Min", "Mean", "Max"]);
    assert.deepEqual(labels.map(el => el.classList.contains("is-mean")), [false, true, false]);
    const close = h.result.children[2];
    assert.equal(close.children[0].children[1].textContent, "Mean 3.88 mm above min");
    assert.equal(h.result.children[1].children[0].children[1].textContent, "Mean 5.17 mm below max");
    close.click();
    assert.equal(close.getAttribute("aria-pressed"), "true");
    const other = h.result.children[1];
    other.dispatchEvent(new Event("pointerenter"));
    assert.equal(other.classList.contains("is-active"), true);
    assert.equal(close.classList.contains("is-active"), false);
    other.dispatchEvent(new Event("pointerleave"));
    assert.equal(close.classList.contains("is-active"), true);
    close.dispatchEvent(Object.assign(new Event("keydown"), {key: "Escape"}));
    assert.equal(close.getAttribute("aria-pressed"), "false");
    assert.equal(close.classList.contains("is-active"), false);
});

test("an unavailable hidden endpoint does not suppress the distance from the visible one", () => {
    const h = comparisonFixture([["min", "Minimum", [-20, -10, -8]], ["mean", "Mean", [-10, -6, -4]],
        ["max", "Maximum", [-4, -3, -2]]]);
    Object.assign(h.state.statistics[0].rows[0], {state: "error", value: null, errorMessage: "Read failed"});
    h.draw();
    assert.match(h.result.children[0].children[1].textContent, /Minimum Read failed/);
    const marker = h.document.querySelector("#series-show-min");
    marker.checked = false;
    marker.dispatchEvent(new Event("change"));
    assert.equal(h.result.children[0].children[0].children[1].textContent, "Mean 6.00 mm below max");
});

test("Edit statistics stages at most five choices and Cancel retains the current result", () => {
    const h = comparisonFixture([["mean", "Average rainfall", [42, 17, 31]]]);
    const chosen = [];
    h.view.actions.onChooseStatistics = values => chosen.push(values);
    const edit = h.view.control("edit");
    const formulas = h.document.querySelector("#series-formula-page");
    edit.click();
    const inputs = h.document.querySelector("#series-choices").children.map(label => label.children[0]);
    for (const index of [0, 1, 3, 4]) {
        inputs[index].checked = true;
        inputs[index].dispatchEvent(new Event("change"));
        assert.equal(formulas.disabled, false, "each valid selection can open the formula editor");
    }
    assert.equal(inputs[5].disabled, true);
    assert.deepEqual(chosen, []);
    h.document.querySelector("#series-cancel-choice").onclick();
    assert.equal(h.document.activeElement, edit);
    assert.deepEqual(chosen, []);
    edit.click();
    h.document.querySelector("#series-choices").children[1].children[0].checked = true;
    h.document.querySelector("#series-apply-choice").onclick();
    assert.deepEqual(chosen, [["min", 1]]);

    edit.click();
    formulas.onclick();
    assert.equal(h.view.control("editor-page").hidden, false);
    assert.deepEqual(chosen, [["min", 1]], "opening unchanged formulas does not recalculate");
    h.document.querySelector("#series-editor-done").click();
    edit.click();
    const choices = h.document.querySelector("#series-choices").children.map(label => label.children[0]);
    choices[2].checked = false;
    choices[2].dispatchEvent(new Event("change"));
    assert.equal(formulas.disabled, true, "no formulas are selected");
    choices[4].checked = true;
    choices[4].dispatchEvent(new Event("change"));
    assert.equal(formulas.disabled, false);
    formulas.onclick();
    assert.deepEqual(chosen, [["min", 1], ["stdev"]], "the editor uses the checked statistic instead of the old formula");
    assert.equal(h.view.control("picker-page").hidden, true);
    assert.equal(h.view.control("editor-page").hidden, false);
    assert.equal(h.document.activeElement, h.document.querySelector("#series-editor-done"));
});

test("only temporal layers offer a time range and changing it retains keyboard focus", () => {
    const h = controlsFixture(), events = [];
    h.view.actions = {onTimeRange: key => events.push(key)};
    h.state.sources.push({key: "pressure", label: "Pressure", selected: true, temporalDatasetKey: "weather"});
    h.draw();
    const input = h.view.ranges.querySelector("input");
    assert.equal(h.view.ranges.querySelectorAll("input").length, 1);
    input.focus(); input.checked = true; input.dispatchEvent(new Event("change"));
    h.state.sources[1].rangeSelected = true; h.draw();
    assert.equal(h.document.activeElement.dataset.rasterKey, "pressure");
    assert.equal(h.document.activeElement.checked, true);
    assert.deepEqual(events, ["pressure"]);
});

test("series publishes selected raster and owned area context while inactive without drawing", () => {
    const h = controlsFixture(), contexts = [];
    const view = new RasterSeriesView(h.document, { onContextChange: context => contexts.push(context) });
    view.render({ ...h.state, active: false });
    assert.deepEqual(contexts.at(-1), { source: "Raster A", scope: "Sampling box", usesSamplingBox: true });
    assert.equal(h.frames.size, 0);
    view.render({ ...h.state, active: false, sources: [...h.state.sources, { label: "Raster B", selected: true }],
        area: { ...h.state.area, areaChoice: "vector", area: {kind: "catalogSelection"}, areaLabel: "Selected watershed polygons" } });
    assert.deepEqual(contexts.at(-1), { source: "2 selected rasters", scope: "Selected watershed polygons", usesSamplingBox: false });
    assert.equal(h.frames.size, 0);
    view.render({ ...h.state, active: false, area: { ...h.state.area, areaChoice: "selection",
        area: { kind: "selectedArea" }, areaLabel: "Sampling box" } });
    assert.equal(contexts.at(-1).usesSamplingBox, true);
});

/** Observe writes to existing controls, including redundant assignments a fake DOM normally hides.
 * @param {FakeRasterControlDocument} document Fake owning document.
 * @return {Object[]} Mutable log of presentation writes.
 */
function observeControlWrites(document) {
    const writes = [], visited = new Set();
    const elements = [...document.elements.values()];
    while (elements.length) {
        const element = elements.pop();
        if (visited.has(element)) continue;
        visited.add(element); elements.push(...element.children);
        for (const property of ["textContent", "hidden", "disabled", "checked", "value"]) {
            let value = element[property];
            Object.defineProperty(element, property, { configurable: true, get: () => value,
                set: next => { writes.push({ element, property, value: next }); value = next; } });
        }
        for (const method of ["setAttribute", "replaceChildren"]) {
            const original = element[method].bind(element);
            element[method] = (...args) => { writes.push({ element, property: method }); return original(...args); };
        }
        const toggle = element.classList.toggle;
        element.classList.toggle = (...args) => { writes.push({ element, property: "classList.toggle" }); return toggle(...args); };
    }
    return writes;
}

test("unchanged area snapshots perform no control writes; progress changes only its displayed text", () => {
    const h = controlsFixture(); h.draw();
    const writes = observeControlWrites(h.document);
    for (let i = 0; i < 25; i++) h.draw();
    assert.deepEqual(writes, []);
    h.state.message = "1 of 25 complete"; h.draw();
    assert.deepEqual(writes, [{ element: h.view.status, property: "textContent", value: "1 of 25 complete" }]);
});

test("changed controls remain current without overwriting a focused formula edit", () => {
    const h = controlsFixture(); h.draw();
    const row = h.view.formulaRows.children[0];
    const inputs = row.querySelectorAll("input");
    const expression = inputs.find(input => input.dataset.field === "expression");
    expression.value = "mean(a) + "; expression.focus();
    Object.assign(h.state.statistics[0], { label: "Average", visible: false, plotId: 5 });
    h.state.plots.push({ id: 5, displayNumber: 2, scale: "log" });
    h.state.sources[0].label = "Renamed raster";
    h.state.busy = false; h.state.canDownload = true;
    h.state.area.recoverable = true;
    h.draw();
    assert.equal(expression.value, "mean(a) + ");
    assert.equal(h.document.activeElement, expression);
    assert.equal(inputs.find(input => input.dataset.field === "label").value, "Average");
    assert.equal(inputs[0].checked, false);
    assert.equal(inputs[0].getAttribute("aria-label"), "Show Average on plot");
    assert.equal(row.querySelector("select").value, "5");
    assert.deepEqual(row.querySelector("select").children.map(option => option.textContent), ["Plot 1", "Plot 2"]);
    assert.equal(row.querySelector("select").getAttribute("aria-label"), "Plot for Average");
    assert.equal(h.document.querySelector("#raster-series-plot-title").textContent, "Renamed raster");
    assert.equal(h.view.root.getAttribute("aria-busy"), "false");
    assert.equal(h.view.download.disabled, false);
    assert.equal(h.document.querySelector("#raster-series-retry").hidden, true);
    assert.equal(h.document.querySelector("#raster-series-cancel").hidden, false);
    assert.equal(h.document.querySelector("#raster-series-recover").hidden, false);
    h.document.activeElement = null; h.draw();
    assert.equal(expression.value, "mean(a)", "unfocused inputs reflect the supplied state");

    const name = inputs.find(input => input.dataset.field === "label");
    h.state.statistics[0].label = "Percent above 10"; h.draw();
    name.focus();
    h.state.statistics[0].label = "Percent above 25"; h.draw();
    assert.equal(name.value, "Percent above 25", "tabbing from Threshold focuses the name before the next frame");
    name.value = "My percentage"; h.draw();
    assert.equal(name.value, "My percentage", "preserve an in-progress name edit");
});

test("retry is available only for failed work, not ordinary pending inputs", () => {
    const h = controlsFixture();
    h.state.busy = false;
    h.draw();
    const calculate = h.document.querySelector("#raster-series-retry");
    assert.equal(calculate.hidden, true);
    h.draw();
    assert.equal(calculate.hidden, true);
    h.state.area.hasErrors = true; h.draw();
    assert.equal(calculate.hidden, false);
    h.state.busy = true; h.draw();
    assert.equal(calculate.hidden, true, "running work is controlled by Cancel");
});

test("an exact pixel retains its reported digits in Summary and Table", () => {
    const h = controlsFixture();
    h.state.area.areaChoice = "point";
    h.state.rows = h.state.statistics[0].rows = [{label:"Raster A", statisticLabel:"Pixel value",
        state:"value", value:1000001, rawValue:"1000001", unit:"people"}];
    h.draw();
    assert.equal(h.document.querySelector("#raster-series-method").textContent, "Exact");
    assert.equal(h.document.querySelector("#raster-series-number").textContent.replaceAll(",", ""), "1000001");
    h.view.valuesButton.click();
    assert.equal(h.view.table.children[0].children[2].textContent, "1000001 people");
});

test("one raster leads with its statistic and Values retains full precision for every formula", () => {
    const h = controlsFixture();
    h.state.rows = [{label:"Raster A",statisticLabel:"Pixel value",state:"value",value:3,rawValue:"3"},
        {label:"Raster A",statisticLabel:"Mean",state:"value",value:2.5,rawValue:"2.5000000000000001",unit:"K"},
        {label:"Raster A",statisticLabel:"Cyclone frequency",state:"value",value:0,rawValue:"0",unit:"1"}];
    h.state.statistics[0].rows = [h.state.rows[1]];
    h.draw();
    assert.equal(h.view.reading.hidden, false);
    assert.equal(h.document.querySelector("#raster-series-number").textContent, "2.5");
    assert.equal(h.document.querySelector("#raster-series-unit").textContent, "K");
    assert.equal(h.view.values.hidden, true);
    h.view.valuesButton.dispatchEvent(new Event("click"));
    assert.equal(h.plots.length,0);
    assert.equal(h.view.chartToolbar.hidden,true,"a scalar result needs no chart geometry controls");
    assert.equal(h.view.values.hidden,false);
    assert.equal(h.view.root.classList.contains("raster-series-single-result"),true);
    assert.deepEqual(h.view.table.children.map(row=>row.children.map(cell=>cell.textContent)),[
        ["Raster A","Pixel value","3",""],["Raster A","Mean","2.5000000000000001 K",""],
        ["Raster A","Cyclone frequency","0",""]]);
    assert.equal(h.view.valueCaption.textContent,"Raster A");
    h.state.statistics[0].rows = [h.state.rows[2]];
    h.view.resultButton.dispatchEvent(new Event("click"));
    assert.equal(h.document.querySelector("#raster-series-number").textContent, "0");
    assert.equal(h.document.querySelector("#raster-series-unit").textContent, "");
});

test("result presentation counts requested positions, including waiting, failed and NoData values", () => {
    const h = controlsFixture();
    const rows = h.state.statistics[0].rows;
    h.state.rows = rows;
    h.draw();
    assert.equal(h.view.values.hidden, true, "one pending position starts in Result");
    assert.equal(h.view.results.hidden, true, "setup and progress replace the empty result card");
    assert.equal(h.view.plots.hidden, true);
    assert.equal(h.view.addPlot.hidden, true);
    for (const [state, status] of [["error", "Unavailable"], ["no_valid_data", "No valid data"]]) {
        rows[0].state = state; h.draw();
        assert.equal(h.document.querySelector("#raster-series-number").textContent, status);
        assert.equal(h.view.results.hidden, false, "completed nonnumeric outcomes remain inspectable");
        assert.equal(h.view.plots.hidden, true);
        assert.equal(h.plots.length, 0);
    }
    rows.push({...rows[0], label: "Raster B", state: "value", value: 4, rawValue: "4"});
    h.draw();
    assert.equal(h.view.comparison.root.hidden, false);
    h.view.resultButton.click();
    assert.equal(h.view.values.hidden, true);
    assert.equal(h.plots.length, 1, "one successful value among several positions remains a graph");
    assert.equal(h.plots[0], h.state);
    assert.equal(h.view.plots.hidden, false);
    assert.equal(h.view.addPlot.hidden, false);
    h.view.valuesButton.dispatchEvent(new Event("click"));
    assert.equal(h.view.table.children.length, 2);
    assert.equal(h.view.valueCaption.textContent, "");
    assert.equal(h.view.root.classList.contains("raster-series-single-result"), false);
    h.view.resultButton.dispatchEvent(new Event("click"));
    rows.length = 0; h.draw();
    assert.equal(h.view.values.hidden, true, "zero positions do not masquerade as a scalar");
    assert.equal(h.view.results.hidden, true);
    assert.equal(h.view.plots.hidden, true, "the retained old plot does not show for empty input");
});

test("the single result locator uses the source extent and only outlines the matching polygon selection", () => {
    const h = controlsFixture(), rectangles = [], drawn = [], fitted = [], markers = [];
    const credits = h.document.createElement("div");
    const map = {attributionControl: {setPrefix() {}, getContainer: () => credits}, invalidateSize() {}, project: ([y, x]) => ({x, y}), fitBounds(bounds) { fitted.push(bounds); }};
    const layer = {addTo() { return this; }, remove() {}, getBounds() { return {isValid: () => true}; }};
    let tileStyle, extentStyle;
    const leaflet = {map: () => map, tileLayer(url, options) { tileStyle = options; return layer; },
        polygon: () => layer,
        rectangle(corners, options) { rectangles.push(corners); extentStyle = options; return layer; },
        circleMarker(point, options) { markers.push({point, options}); return layer; },
        geoJSON(geometry, options) {
            drawn.push(geometry);
            if (geometry.features?.[0]?.geometry.type === "Point") options.pointToLayer?.(geometry.features[0], [5, 5]);
            return layer;
        }};
    const locator = new RasterResultLocator(h.document, leaflet, {url: "", attribution: ""});
    const frame = h.document.createElement("div");
    frame.append(locator.figure);
    locator.container.append(credits);
    h.view.locator = locator;
    h.state.area.area = {kind: "wholeRaster"};
    h.state.resultBounds = [170, -15, 0, -170, 15, 100];
    Object.assign(h.state.rows[0], {state: "value", value: 8, rawValue: "8"});
    h.draw();
    assert.deepEqual(rectangles, [[[-15, 170], [15, 190]]], "3-D extent across the dateline");
    assert.equal(tileStyle.className, "eolab-basemap");
    assert.equal(extentStyle.className, "map-selection-footprint");
    assert.ok(frame.children[1] === credits, "the original map credits sit below the thumbnail");
    assert.equal(locator.caption.textContent, "Entire raster");
    h.state.area.area = {kind: "selectedArea", selectedBounds: {west: -3, south: 2, east: 4, north: 8}};
    h.state.area.areaLabel = "Sampling box";
    h.draw();
    assert.equal(locator.caption.textContent, "Sampling box");
    h.state.area.areaLabel = "Visible map area";
    h.draw();
    assert.deepEqual(rectangles.at(-1), [[2, -3], [8, 4]]);
    assert.equal(locator.caption.textContent, "Visible map area");
    assert.equal(locator.container.getAttribute("aria-label"), "Visible map area");
    h.state.area.area = {kind: "samplingBox", samplingBox: {center: {longitude: 1, latitude: 2}, sideLengthKm: 10}};
    h.draw();
    assert.equal(locator.caption.textContent, "Sampling box · 10 × 10 km");
    const reference = {id: "a", sha256: "b"};
    h.state.area.area = {kind: "polygonArea", polygonArea: reference};
    h.draw();
    assert.equal(locator.figure.hidden, true);
    assert.equal(h.document.querySelector("#raster-series-number").textContent, "8");
    const geometry = {type: "GeometryCollection", geometries: []};
    locator.setPolygon({polygonArea: {id: "different", sha256: "c"}}, geometry);
    assert.equal(locator.figure.hidden, true);
    locator.setPolygon({polygonArea: reference}, geometry);
    assert.deepEqual(drawn, [geometry]);
    assert.equal(locator.caption.textContent, "Drawn polygons");
    h.state.area.area = {kind: "catalogSelection", catalogSelection: CATALOG_SELECTION};
    h.draw();
    locator.setPolygon({selection: CATALOG_SELECTION}, geometry);
    assert.equal(locator.caption.textContent, "Matching features");
    const picked = {...CATALOG_SELECTION, filter: {...CATALOG_SELECTION.filter, featureIds: ["12"]}};
    h.state.area.area = {kind: "catalogSelection", catalogSelection: picked};
    h.draw();
    locator.setPolygon({selection: picked}, geometry);
    assert.equal(locator.caption.textContent, "Selected polygons (1)");
    const locations = {type: "FeatureCollection", features: [
        {type: "Feature", properties: {}, geometry: {type: "Point", coordinates: [5, 5]}},
    ]};
    locator.setPolygon({selection: picked, bbox: [0, 0, 10, 10]}, locations);
    assert.deepEqual(fitted.at(-1), [[0, 0], [10, 10]]);
    assert.equal(locator.caption.textContent, "Selected polygon locations");
    assert.equal(markers.length, 1);
    assert.equal(markers[0].options.interactive, false);
    h.view.valuesButton.dispatchEvent(new Event("click"));
    assert.equal(locator.figure.hidden, true);
    assert.equal(h.view.table.children[0].children[2].textContent, "8");
});

test("previous numerical results remain visible while their replacements are pending", () => {
    const h = controlsFixture();
    h.state.statistics[0].rows.push({...h.state.rows[0], label: "Raster B"});
    h.state.statistics[0].previousRows = h.state.rows.map(row => ({...row, state: "value", value: 2, rawValue: "2"}));
    h.state.showingPrevious = true;
    h.draw();
    assert.equal(h.view.chartNote.hidden, false);
    assert.equal(h.view.comparison.root.hidden, false);
    h.view.resultButton.click();
    assert.equal(h.view.results.hidden, false);
    assert.equal(h.view.plots.hidden, false);
    assert.equal(h.view.chartNote.hidden, false);
    assert.equal(h.plots.at(-1), h.state);
    h.state.showingPrevious = false;
    h.state.busy = false;
    for (const row of h.state.rows) row.state = "no_valid_data";
    h.draw();
    assert.equal(h.view.results.hidden, false);
    assert.equal(h.view.plots.hidden, true, "NoData outcomes keep the table without an empty graph");
});

test("pending raster comparisons keep plot setup available without an empty chart", () => {
    const h = controlsFixture();
    const second = { key: "b", label: "Raster B", selected: true };
    h.state.sources.push(second);
    h.state.area.sources.push(second);
    h.state.area.area = { kind: "wholeRaster" };
    h.state.rows.push({ ...h.state.rows[0], label: second.label });
    h.draw();
    h.view.resultButton.click();

    assert.equal(h.view.results.hidden, false, "the plot toolbar is reachable while waiting");
    assert.equal(h.view.chartToolbar.hidden, false);
    const chartStyle = h.document.querySelector("#raster-series-chart-style");
    assert.equal(chartStyle.hidden, false);
    h.state.styleEditingEnabled = false;
    h.draw();
    assert.equal(chartStyle.hidden, true);
    assert.equal(h.view.addPlot.hidden, false);
    assert.equal(h.view.plots.hidden, true);
    assert.equal(h.view.plotHeading.hidden, true);
    assert.equal(h.view.values.hidden, true);
    const assignment = h.view.formulaRows.querySelector("select");
    assert.equal(assignment.hidden, true, "only Plot 1 is available");

    h.state.plots.push({ id: 2, scale: "linear" });
    h.draw();
    assert.equal(assignment.hidden, false);
    assert.deepEqual(assignment.children.map(option => option.value), ["1", "2"]);
    h.state.statistics[0].plotId = 2;
    h.draw();
    assert.equal(assignment.value, "2");
    assert.equal(h.plots.length, 0, "plot setup does not draw empty charts");

    Object.assign(h.state.rows[0], { state: "value", value: 2, rawValue: "2" });
    h.draw();
    assert.equal(h.view.plots.hidden, false);
    assert.equal(h.plots.at(-1).statistics[0].plotId, 2);
});

test("one temporal observation shows its timestamp and scalar; several observations use the plot", () => {
    const h = controlsFixture();
    h.view.renderTemporalControls = () => {};
    h.state.sources = [];
    h.state.temporal = {item: {properties: {title: "Temperature", "cube:variables": {temperature: {description: "Air temperature",unit:"K"}}}}, variable: "temperature",
        periodMode: "times", startTime: "2000-01-01T00:00", endTime: "2000-01-01T02:00"};
    const rows = h.state.statistics[0].rows;
    rows.length = 0; h.draw();
    assert.equal(h.view.values.hidden, true, "pending temporal results have an unknown observation count");
    const row = {label: "2000-01-01 00:00 UTC", statisticLabel: "Mean", state: "value",
        value: 280.5, rawValue: "280.5", unit: "K"};
    rows.push(row); h.state.rows = rows; h.draw();
    assert.equal(h.view.resultButton.textContent, "Summary");
    assert.equal(h.document.querySelector("#raster-series-number").textContent, "280.5");
    assert.equal(h.document.querySelector("#raster-series-observation").textContent, row.label);
    h.view.valuesButton.dispatchEvent(new Event("click"));
    assert.equal(h.view.values.hidden, false);
    assert.equal(h.view.valueCaption.textContent, row.label);
    assert.deepEqual(h.view.table.children[0].children.map(cell => cell.textContent),
        [row.label, "Mean", "280.5 K", ""]);
    rows.push({...row, label: "2000-01-01 01:00 UTC", state: "no_valid_data", value: null, rawValue: null});
    h.draw();
    assert.equal(h.view.values.hidden, false);
    h.view.resultButton.dispatchEvent(new Event("click"));
    assert.equal(h.plots.at(-1), h.state);
    h.view.valuesButton.dispatchEvent(new Event("click"));
    assert.equal(h.view.table.children.length, 2);
});

test("closed values create no table rows and opening shows the latest results", () => {
    const h = controlsFixture();
    const rows = Array.from({length: 1000}, (_, index) => ({label: `Observation ${index}`,
        statisticLabel: "Mean", state: "value", value: index, rawValue: String(index), unit: "K"}));
    h.state.rows = rows; h.state.statistics[0].rows = rows;
    h.state.canDownload = true;
    h.draw();
    assert.equal(h.view.values.hidden, true);
    assert.equal(h.view.table.children.length, 0);
    assert.equal(h.view.download.disabled, false, "downloads do not depend on opening the table");
    rows.at(-1).rawValue = "999.125"; rows.at(-1).value = 999.125;
    h.draw();
    assert.equal(h.view.table.children.length, 0, "closed updates leave all values in the owner snapshot");
    h.view.valuesButton.dispatchEvent(new Event("click"));
    assert.equal(h.view.table.children.length, rows.length);
    assert.deepEqual(h.view.table.children.at(-1).children.map(cell => cell.textContent),
        ["Observation 999", "Mean", "999.125 K", ""]);
    const firstRow = h.view.table.children[0];
    h.view.valuesButton.dispatchEvent(new Event("click"));
    assert.equal(h.view.table.children[0], firstRow, "unchanged opening events retain table nodes");
    h.state.active = false; h.view.render(h.state);
    rows.at(-1).rawValue = "1000";
    h.view.valuesButton.dispatchEvent(new Event("click"));
    assert.equal(h.view.table.children[0], firstRow, "a queued disclosure event does not draw after closing the panel");
});

test("the first temporal calculation opens a prominent plot progress area with measured work", () => {
    const h = controlsFixture();
    h.view.renderTemporalControls = () => {};
    h.state.temporal = {periodMode: "month", startTime: "2000-01-01T00:00", endTime: "2000-02-01T00:00"};
    h.state.area.area = {kind: "wholeRaster"};
    h.state.statistics[0].rows = []; h.state.rows = [];
    h.state.message = "Preparing calculation…";
    h.draw();
    assert.equal(h.view.results.hidden, false, "the result area opens before any values arrive");
    assert.equal(h.view.plotProgress.hidden, false);
    assert.equal(h.view.status.hidden, true, "progress has one prominent presentation");
    assert.equal(h.view.chartToolbar.hidden, false);
    assert.equal(h.view.plotProgressBar.getAttribute("value"), null, "preparation has no invented percentage");
    h.state.temporal.selectionError = "Enter a valid period."; h.draw();
    assert.equal(h.view.plotProgress.hidden, true, "incomplete inputs do not flash a calculation indicator");
    h.state.temporal.selectionError = "";
    h.state.workProgress = {completed: 2, total: 8, unit: "blocks"};
    h.state.message = "Summarizing each observation · 2 of 8 blocks";
    h.draw();
    assert.equal(h.view.plotProgressDetail.textContent, "Summarizing each observation · 2 of 8 blocks");
    assert.equal(h.view.plotProgressBar.getAttribute("max"), "8");
    assert.equal(h.view.plotProgressBar.getAttribute("value"), "2");
    h.state.busy = false; h.state.message = "Calculation cancelled."; h.draw();
    assert.equal(h.view.results.hidden, true);
    assert.equal(h.view.plotProgress.hidden, true);
    assert.equal(h.view.status.hidden, false);
    h.state.busy = true; h.state.workProgress = null; h.state.message = "Preparing calculation…"; h.draw();
    assert.equal(h.view.plotProgressBar.getAttribute("value"), null, "replacement work does not inherit an old counter");
    h.state.busy = false;
    const row = {label: "2000-01-01 00:00 UTC", statisticLabel: "Mean", state: "value", value: 280, rawValue: "280"};
    h.state.statistics[0].rows = [row]; h.state.rows = [row]; h.draw();
    assert.equal(h.view.plotProgress.hidden, true);
    assert.equal(h.view.results.hidden, false);
    assert.equal(h.view.reading.hidden, false, "one returned observation displays the scalar");
});

test("progress and layer visibility changes preserve the selected Values view and focus", () => {
    const h = controlsFixture(); h.draw();
    const row = h.state.statistics[0].rows[0];
    h.view.resultButton.dispatchEvent(new Event("click"));
    h.view.download.focus();
    h.state.message = "Calculating"; h.draw();
    assert.equal(h.view.values.hidden, true, "do not reopen a disclosure the user closed");
    assert.equal(h.document.activeElement, h.view.download);
    h.state.statistics[0].rows.push({...row, label: "Raster B"}); h.draw();
    h.view.valuesButton.dispatchEvent(new Event("click")); h.draw();
    assert.equal(h.view.values.hidden, false, "multi-result table also retains the user's choice");
    h.state.statistics[0].rows.pop(); h.draw();
    assert.equal(h.view.values.hidden, false);
    assert.equal(h.plots.length, 0, "pending and single-result updates never create an empty plot");
    h.state.showingPrevious = true; h.draw();
    assert.equal(h.view.chartNote.hidden, true, "the current-values table does not claim to show previous-area plots");
});

test("compact rows retain focused drafts and editor disclosures when other statistics change", () => {
    const h = controlsFixture(); h.draw();
    const row = h.view.formulaRows.children[0], editor = row.querySelector("details");
    assert.equal(editor.open, false, "preset editors start collapsed");
    editor.open = true;
    const expression = row.querySelectorAll("input").find(input => input.dataset.field === "expression");
    expression.value = "mean(a) + "; expression.focus();
    const custom = { ...h.state.statistics[0], id: 2, label: "Custom", expression: "", styleIndex: 1 };
    h.state.statistics.push(custom); h.state.area.formulas = h.state.statistics;
    h.draw();
    assert.equal(h.view.formulaRows.children[0], row);
    assert.equal(h.document.activeElement, expression);
    assert.equal(expression.value, "mean(a) + ");
    assert.equal(editor.open, true);
    assert.equal(h.view.formulaRows.children[1].querySelector("details").open, true, "blank custom formulas expose their editor");
    assert.equal(row.querySelector("button").disabled, false);
    h.state.statistics.pop(); h.draw();
    assert.equal(h.view.formulaRows.children[0], row);
    assert.equal(expression.value, "mean(a) + ");
    assert.equal(editor.open, true);
    assert.equal(row.querySelector("button").disabled, true, "the remaining statistic cannot be removed");
    assert.equal(h.view.formulaNodes.size, 1, "removed rows are released");
});

test("removing a focused statistic returns focus to Add statistic", () => {
    const h = controlsFixture();
    h.state.area.formulas = h.state.statistics;
    h.state.statistics.push({ ...h.state.statistics[0], id: 2, styleIndex: 1 });
    h.draw();
    h.view.formulaRows.children[1].querySelector("button").focus();
    h.state.statistics.pop(); h.draw();
    assert.equal(h.document.activeElement, h.document.querySelector("#raster-series-add-formula"));
});

test("the active mode is pressed and its controls stay visible across result updates", () => {
    const h = controlsFixture(), calls = [];
    h.view.bind({onArea: mode => calls.push(mode)});
    for (const mode of ["point", "selection", "vector"]) {
        h.state.area.areaChoice = mode;
        h.draw();
        const button = h.document.querySelector("#raster-series-pick-" + mode);
        assert.equal(button.getAttribute("aria-pressed"), "true");
        assert.equal(h.document.querySelector("#raster-series-vector-area").hidden, mode !== "vector");
        button.dispatchEvent(new Event("click"));
    }
    assert.deepEqual(calls, ["point", "selection", "vector"]);
});

test("graph context identifies its rasters, variable, period and area independently of Inputs", () => {
    const h = controlsFixture();
    h.view.period = {render() {}};
    const title = h.document.querySelector("#raster-series-plot-title");
    const context = h.document.querySelector("#raster-series-plot-context");
    h.state.statistics[0].rows = h.state.rows = [1, 2].map(value => ({label: `Raster ${value}`, state: "value", value}));
    h.draw();
    h.view.resultButton.click();
    assert.equal(h.view.plotHeading.hidden, false);
    assert.equal(title.textContent, "Raster A");
    assert.equal(context.textContent, "Sampling box");
    h.state.sources.push({key: "b", label: "Raster B", selected: true});
    h.state.area.areaChoice = "vector"; h.state.area.areaLabel = "Selected county polygons";
    h.draw();
    assert.equal(title.textContent, "Raster comparison");
    assert.equal(context.textContent, "Selected county polygons");
    h.state.temporal = {item: {properties: {title: "Weather observations", "cube:variables": {
        pressure: {description: "Surface pressure"}}}}, variable: "pressure", variableBound: true,
        periodMode: "month", startTime: "2000-01-01T00:00", endTime: "2000-02-01T00:00", selectionError: ""};
    h.draw();
    assert.equal(title.textContent, "Surface pressure");
    assert.match(context.textContent, /^Weather observations · Selected county polygons · January 2000/);
    const originalContext = context.textContent;
    h.state.showingPrevious = true;
    h.state.statistics[0].previousRows = h.state.rows;
    h.state.area.areaLabel = "A different county";
    h.state.temporal.startTime = "2000-02-01T00:00"; h.state.temporal.endTime = "2000-03-01T00:00";
    h.draw();
    assert.equal(context.textContent, originalContext, "retained results must not be labelled with replacement inputs");
    h.state.showingPrevious = false; h.draw();
    assert.match(context.textContent, /A different county · February 2000/);
});

test("temporal controls reuse the period editor and preserve focused input while availability changes", () => {
    const h = controlsFixture();
    const actions = Object.fromEntries(["onClose", "onSelect", "onOrder", "onChartType", "onDownload", "onArea",
        "onEditArea", "onAddFormula", "onEditFormula", "onRemoveFormula", "onStatisticDisplay", "onAddPlot",
        "onRemovePlot", "onPlotOptions", "onRetry", "onCancel", "onRecover", "onTimeRange",
        "onTemporalVariable"].map(key => [key, () => assert.fail(key)]));
    actions.onTemporalEdit = change => { Object.assign(h.state.temporal, change); h.draw(); };
    actions.onTimeRange = key => {
        assert.equal(key, null);
        h.state.temporal = null; h.state.sources[1].rangeSelected = false; h.draw();
    };
    h.view.bind(actions);
    h.view.plotsView = {renderPlots() {}};
    h.state.busy = false;
    h.state.area.area = {kind: "wholeRaster"};
    h.state.temporal = {datasets: [{key: "observations", label: "Weather observations"}], datasetKey: "observations",
        item: {properties: {title: "Weather observations", "cube:variables": {temperature: {
            description: "Air temperature", unit: "K", "eolab:time_support": "instantaneous"}}}},
        variable: "temperature", periodMode: "month", startTime: "2000-01-01T00:00", endTime: "2000-02-01T00:00",
        loading: false, selectionError: ""};
    h.state.sources = [h.state.sources[0], {key: "weather-view", label: "Weather · Jan 1, 2000 00:00 UTC",
        selected: true, temporalDatasetKey: "observations", rangeSelected: true}];
    h.draw();
    const inputs = () => h.view.ranges.querySelectorAll("input");
    assert.equal(inputs().length, 1);
    assert.equal(inputs()[0].checked, true);
    const field = id => h.document.querySelector("#raster-series-" + id);
    assert.notEqual(field("data-settings").open, true, "choosing a temporal source does not open optional chart settings");
    assert.equal(field("order").parentElement.hidden, true);
    assert.equal(field("value-source").textContent, "Time (UTC)");
    assert.equal(field("temporal-variable").children[1].textContent, "Air temperature (K)");
    assert.equal(h.view.period.periodMode.value, "month");
    h.view.period.periodMode.value = "times";
    h.view.period.periodMode.dispatchEvent(new Event("change"));
    h.view.period.startTime.focus();
    h.view.period.startTime.value = "03:15";
    h.view.period.startTime.dispatchEvent(new Event("input"));
    assert.equal(h.state.temporal.startTime, "2000-01-01T03:15");
    h.state.temporal.loading = true; h.draw();
    assert.equal(h.document.activeElement, h.view.period.startTime);
    assert.equal(h.view.period.startTime.value, "03:15");
    assert.equal(h.view.period.startTime.step, "any");
    inputs()[0].focus(); inputs()[0].checked = false; inputs()[0].dispatchEvent(new Event("change"));
    assert.equal(h.document.activeElement, inputs()[0], "focus stays on the range toggle when it is turned off");
    assert.equal(field("temporal").hidden, true);
    assert.equal(field("order").parentElement.hidden, false);
    assert.equal(field("ranges").hidden, false);
    assert.equal(field("value-source").textContent, "Raster");
});

test("compact statistic controls send stable identities through the existing owner callbacks", () => {
    const h = controlsFixture(), events = [];
    h.view.actions = {
        onStatisticDisplay: (...args) => events.push(["display", ...args]),
        onEditFormula: (...args) => events.push(["edit", ...args]),
        onRemoveFormula: id => events.push(["remove", id]),
    };
    h.draw();
    const row = h.view.formulaRows.children[0];
    const inputs = row.querySelectorAll("input");
    const visible = inputs.find(input => input.dataset.field === "visible");
    visible.checked = false; visible.dispatchEvent(new Event("change"));
    const name = inputs.find(input => input.dataset.field === "label");
    name.value = "Average"; name.dispatchEvent(new Event("input"));
    const expression = inputs.find(input => input.dataset.field === "expression");
    expression.value = "mean(a) + 1"; expression.dispatchEvent(new Event("input"));
    const color = inputs.find(input => input.dataset.field === "color");
    color.value = "#ff0000"; color.dispatchEvent(new Event("input"));
    const plot = row.querySelector("select"); plot.value = "2"; plot.dispatchEvent(new Event("change"));
    assert.deepEqual(events, [["display", 1, { visible: false }], ["edit", 1, { label: "Average" }],
        ["edit", 1, { expression: "mean(a) + 1" }], ["display", 1, {color: "#ff0000"}], ["display", 1, { plotId: 2 }]]);
});

test("results return immediately and a burst draws only its latest snapshot", () => {
    const h = fixture(), drawn = [];
    h.view.draw = state => drawn.push(state);
    for (let i = 0; i < 25; i++) h.view.render({ active: true, completed: i + 1, sources: [], area: {} });
    assert.equal(drawn.length, 0, "receiving results never calls drawing synchronously");
    assert.equal(h.frames.size, 1);
    h.frame();
    assert.deepEqual(drawn, [{ active: true, completed: 25, sources: [], area: {} }]);
    assert.equal(h.frames.size, 0);
});

test("updates during drawing schedule one subsequent frame with the latest state", () => {
    const h = fixture(), drawn = [];
    h.view.draw = state => {
        drawn.push(state.completed);
        if (state.completed === 1) {
            h.view.render({ active: true, completed: 2, sources: [], area: {} });
            h.view.render({ active: true, completed: 3, sources: [], area: {} });
        }
    };
    h.view.render({ active: true, completed: 1, sources: [], area: {} });
    h.frame();
    assert.deepEqual(drawn, [1]);
    assert.equal(h.frames.size, 1);
    h.frame();
    assert.deepEqual(drawn, [1, 3]);
});

test("closing cancels drawing; reopening draws current inputs rather than an old area", () => {
    const h = fixture(), drawn = [];
    h.view.draw = state => drawn.push(state.area.areaLabel);
    h.view.render({ active: true, sources: [], area: { areaLabel: "old" } });
    h.view.render({ active: false, sources: [], area: { areaLabel: "old" } });
    assert.equal(h.frames.size, 0);
    h.view.render({ active: false, sources: [], area: { areaLabel: "new" } });
    h.frame();
    assert.deepEqual(drawn, []);
    h.view.render({ active: true, sources: [], area: { areaLabel: "new" } });
    h.frame();
    assert.deepEqual(drawn, ["new"]);
});

test("plot signatures ignore progress and catalog metadata, but retain display changes", () => {
    const h = fixture(), calls = [];
    const view = new RasterSeriesPlotsView(h.document, {});
    view.cards.set(1, view.createPlotCard({id:1,scale:"linear"}));
    view.renderPlot = (...args) => calls.push(args);
    const row = { label: "Raster", state: "value", value: 2, rawValue: "2.000", unit: "ha",
        item: { toJSON() { throw Error("Catalog metadata must never be serialized for drawing"); } } };
    const statistic = { id: 1, label: "Mean", expression: "mean(a)", styleIndex: 0, visible: true, plotId: 1, rows: [row] };
    const state = { plots: [{ id: 1, displayNumber: 1, scale: "linear" }], statistics: [statistic], chartType: "line", showingPrevious: false };
    view.renderPlots(state);
    row.errorMessage = "Progress changed";
    view.renderPlots(state);
    assert.equal(calls.length, 1);
    row.value = 3; row.rawValue = "3.000";
    view.renderPlots(state);
    statistic.label = "Average";
    view.renderPlots(state);
    state.plots[0].scale = "log";
    view.renderPlots(state);
    state.showingPrevious = true; statistic.previousRows = [{ ...row, value: 4 }];
    view.renderPlots(state);
    statistic.visible = false;
    view.renderPlots(state);
    assert.equal(calls.length, 6);
});

test("a previously hidden plot draws at its visible width as soon as it has a value", () => {
    const h = fixture();
    const view = new RasterSeriesPlotsView(h.document, {});
    const rows = [
        { label: "Raster A", state: "value", value: 2, rawValue: "2" },
        { label: "Raster B", state: "value", value: 4, rawValue: "4" },
    ];
    const statistic = { id: 1, label: "Sum", expression: "sum(a)", styleIndex: 0, visible: true, plotId: 1, rows };
    const state = {
        plots: [
            { id: 1, displayNumber: 1, scale: "linear", bounds: null, xBounds: null },
            { id: 2, displayNumber: 2, scale: "linear", bounds: null, xBounds: null },
        ],
        statistics: [statistic], chartType: "line", showingPrevious: false,
    };
    view.renderPlots(state);
    const chart = view.cards.get(2).chart;
    Object.defineProperty(chart, "clientWidth", {
        get() { return chart.getAttribute("hidden") === null ? 640 : 0; },
    });
    assert.equal(chart.clientWidth, 0, "CSS hides the unassigned SVG");

    statistic.plotId = 2;
    view.renderPlots(state);
    assert.equal(chart.getAttribute("hidden"), null);
    assert.equal(chart.getAttribute("viewBox").split(" ")[2], "640");
    assert.equal(chart.querySelectorAll(".series-chart-point").length, 2);

    const savedRows = rows.map(row => ({...row}));
    state.busy = false;
    for (const row of rows) Object.assign(row, {state: "error", value: null, rawValue: null});
    view.renderPlots(state);
    assert.match(view.cards.get(2).empty.textContent, /No values to plot/);
    rows.forEach((row, index) => Object.assign(row, savedRows[index]));
    state.busy = true;
    for (const row of rows) Object.assign(row, { state: "waiting", value: null, rawValue: null });
    view.renderPlots(state);
    assert.equal(chart.clientWidth, 0, "the plot is hidden while waiting for replacement values");

    Object.assign(rows[0], { state: "value", value: 6, rawValue: "6" });
    view.renderPlots(state);
    assert.equal(chart.getAttribute("hidden"), null);
    assert.equal(chart.getAttribute("viewBox").split(" ")[2], "640");
    assert.equal(chart.querySelectorAll(".series-chart-point").length, 1);

    rows.forEach((row, index) => Object.assign(row, {state: "value", valueType: "integer",
        rawValue: String(18014398509481984n + BigInt(index)), value: Number(18014398509481984n + BigInt(index))}));
    view.renderPlots(state);
    const [lower, higher] = chart.querySelectorAll(".series-chart-point");
    assert.ok(Number(lower.getAttribute("cy")) > Number(higher.getAttribute("cy")), "adjacent exact integers have distinct heights");
    assert.match(lower.getAttribute("aria-label"), /18014398509481984/);
    assert.match(higher.getAttribute("aria-label"), /18014398509481985/);
    const [minimum, maximum] = view.cards.get(2).domains.yDomain;
    assert.ok(minimum < maximum, "automatic bounds seed distinct absolute numbers in the editor");

    rows.forEach((row, index) => Object.assign(row, {state: "value", valueType: "float", value: index ? 1e308 : -1e308,
        rawValue: index ? "1e308" : "-1e308"}));
    view.renderPlots(state);
    const unavailable = view.cards.get(2);
    assert.equal(chart.hidden, true, "Finite readings can still exceed the chart's supported range");
    assert.equal(chart.getAttribute("hidden"), "");
    assert.equal(unavailable.empty.hidden, false, "An unrepresentable domain must explain the missing chart");
    assert.match(unavailable.empty.textContent, /range.*too large.*plot.*table.*CSV/i);
    assert.deepEqual(rows.map(row => row.rawValue), ["-1e308", "1e308"], "Exact results remain available");
    rows.forEach((row, index) => Object.assign(row, {value: index + 6, rawValue: String(index + 6)}));
    view.renderPlots(state);
    assert.equal(chart.getAttribute("hidden"), null);
    assert.equal(unavailable.empty.hidden, true);
    assert.equal(chart.querySelectorAll(".series-chart-point").length, 2);
});

test("temporal plots use actual UTC spacing and retain NoData gaps through presentation changes", () => {
    const h = controlsFixture();
    const view = new RasterSeriesPlotsView(h.document, {});
    const rows = [0, 1, 2, 6].map(hour => ({
        label: `1 Jan 2000 ${String(hour).padStart(2, "0")}:00 UTC`,
        xValue: Date.UTC(2000, 0, 1, hour), state: hour === 2 ? "no_valid_data" : "value",
        value: hour === 2 ? null : hour + 1, rawValue: hour === 2 ? null : `${hour + 1}.0000000000000001`, unit: "K",
    }));
    const state = { plots: [{ id: 1, displayNumber: 1, scale: "linear" }], chartType: "line", temporal: {}, showingPrevious: false,
        statistics: [{ id: 1, label: "Mean", expression: "mean(a)", styleIndex: 0, visible: true, plotId: 1, rows }] };
    view.renderPlots(state);
    const chart = view.cards.get(1).chart;
    assert.equal(view.cards.get(1).title.parentElement.hidden, true, "one plot needs no numbered title above its legend");
    assert.equal(view.cards.get(1).legend.hidden, false, "even one statistic has a color and marker legend");
    assert.equal(view.cards.get(1).legend.children[0].querySelector("span").textContent, "Mean");
    const points = chart.querySelectorAll(".series-chart-point");
    const x = points.map(point => Number(point.getAttribute("cx")));
    assert.deepEqual(points.map(point => point.getAttribute("data-point-index")), ["0", "1", "3"]);
    assert.ok(Math.abs((x[1] - x[0]) / (x[2] - x[0]) - 1 / 6) < 1e-12);
    assert.equal(chart.querySelector(".series-chart-line").getAttribute("d").split("M").length - 1, 2,
        "the unavailable observation breaks the line rather than becoming zero");
    assert.equal(chart.querySelector(".series-chart-axis-title").textContent, "Time (UTC)");
    const yTitle = chart.querySelectorAll(".series-chart-axis-title")[1];
    assert.equal(yTitle.textContent, "Value (K)");
    assert.equal(yTitle.getAttribute("transform"), null, "the Y label sits above the plot, matching histograms");
    assert.equal(yTitle.getAttribute("text-anchor"), "start");
    assert.equal(yTitle.getAttribute("y"), "15");
    assert.equal(yTitle.getAttribute("style"), "font-size: 12px");
    assert.equal(chart.querySelector(".series-chart-x-axis").querySelector("text").style.getPropertyValue("font-size"), "11px");
    chart.querySelector(".series-chart-line-hit").dispatchEvent(new Event("pointermove"));
    assert.equal(view.cards.get(1).tooltip.element.getAttribute("hidden"), "", "the line does not repeat the statistic name on hover");
    points[1].dispatchEvent(new Event("pointermove"));
    assert.equal(view.cards.get(1).tooltip.element.getAttribute("hidden"), null, "points retain their observation values");
    points[0].dispatchEvent(new Event("focus"));
    assert.match(view.cards.get(1).tooltip.element.textContent, /1\.0000000000000001 K/);
    const escape = new Event("keydown", {cancelable:true}); Object.defineProperty(escape, "key", {value:"Escape"});
    points[0].dispatchEvent(escape);
    assert.equal(view.cards.get(1).tooltip.element.getAttribute("hidden"), "");
    assert.equal(escape.defaultPrevented, true, "inspection owns its first Escape");
    assert.match(points[1].getAttribute("aria-label"), /1 Jan 2000 01:00 UTC/);
    assert.match(points[1].getAttribute("aria-label"), /2\.0000000000000001 K/);
    state.chartType = "scatter";
    view.renderPlots(state);
    assert.deepEqual(chart.querySelectorAll(".series-chart-point").map(point => Number(point.getAttribute("cx"))), x);
    assert.equal(chart.querySelector(".series-chart-line"), null);
    state.chartType = "bar";
    view.renderPlots(state);
    const bars = chart.querySelectorAll(".series-chart-bar");
    const barX = bars.map(point => Number(point.getAttribute("cx")));
    assert.equal(bars.length, 3);
    assert.ok(Math.abs((barX[1] - barX[0]) / (barX[2] - barX[0]) - 1 / 6) < 1e-12);
    assert.match(bars[1].getAttribute("aria-label"), /2\.0000000000000001 K/);
    state.plots[0].scale = "log";
    view.renderPlots(state);
    assert.match(view.cards.get(1).note.textContent, /Bars start at the displayed axis bound/);
    state.chartType = "scatter";
    state.temporal = null;
    view.renderPlots(state);
    assert.equal(chart.querySelector(".series-chart-axis-title").textContent, "Raster");
    const ordinalX = chart.querySelectorAll(".series-chart-point").map(point => Number(point.getAttribute("cx")));
    assert.ok(Math.abs((ordinalX[1] - ordinalX[0]) / (ordinalX[2] - ordinalX[0]) - 1 / 3) < 1e-12);
    for (const row of rows) row.unit = "1";
    view.renderPlots(state);
    assert.equal(chart.querySelectorAll(".series-chart-axis-title")[1].textContent, "Value · log");
    chart.querySelector(".series-chart-point").dispatchEvent(new Event("focus"));
    assert.match(view.cards.get(1).tooltip.element.textContent, /1\.0000000000000001$/);
    rows[1].unit = "%";
    view.renderPlots(state);
    assert.match(view.cards.get(1).note.textContent, /Mixed units: dimensionless, %/);
    assert.match(chart.querySelectorAll(".series-chart-point")[1].getAttribute("aria-label"), /2\.0000000000000001 %$/);
});

test("axis editors redraw retained observations and preserve the valid plot during incomplete edits", () => {
    const h = fixture();
    const rows = [0,1,6].map(hour => ({label: `${hour}:00 UTC`, xValue: Date.UTC(2000,0,1,hour),
        state:"value",value:hour+1,rawValue:String(hour+1),unit:"K"}));
    const state = {plots:[{id:1,displayNumber:1,scale:"linear",bounds:null,xBounds:null}],chartType:"bar",temporal:{},showingPrevious:false,
        statistics:[{id:1,label:"Mean",expression:"mean(a)",styleIndex:0,visible:true,plotId:1,rows}]};
    const original = JSON.stringify(rows), changes = [];
    const view = new RasterSeriesPlotsView(h.document, {onPlotOptions(id, change) {
        changes.push(change); Object.assign(state.plots[0],change); view.renderPlots(state);
    }});
    view.renderPlots(state);
    const controls = view.cards.get(1), y = controls.axes.y, x = controls.axes.x;
    for (const [name, value] of [["pointSize", 3], ["xTickCount", 3], ["yTickCount", 7], ["axisFontSize", 14]]) {
        controls.appearance[name].value = String(value); controls.appearance[name].dispatchEvent(new Event("input"));
        assert.equal(state.plots[0][name], value);
    }
    state.chartType = "scatter"; view.renderPlots(state);
    assert.equal(controls.chart.querySelector(".series-chart-point").getAttribute("r"), "1.5");
    assert.equal(controls.chart.querySelector(".series-chart-axis-title").getAttribute("style"), "font-size: 15px");
    assert.equal(controls.chart.querySelector(".series-chart-x-axis").querySelector("text").style.getPropertyValue("font-size"), "14px");
    state.statistics[0].color = "#ff0000"; view.renderPlots(state);
    assert.match(controls.chart.querySelectorAll("g").find(node => node.getAttribute("data-series-id") === "1").getAttribute("style"), /#ff0000/);
    state.chartType = "bar"; view.renderPlots(state);
    y.range.value="custom"; y.range.dispatchEvent(new Event("change"));
    y.fields[0].value="1"; y.fields[0].dispatchEvent(new Event("input"));
    y.fields[1].value="8"; y.fields[1].dispatchEvent(new Event("input"));
    assert.deepEqual(state.plots[0].bounds,[1,8]);
    const beforeInvalid = controls.signature;
    y.fields[0].value="9"; y.fields[0].dispatchEvent(new Event("input"));
    assert.equal(controls.error.hidden,false); assert.equal(controls.signature,beforeInvalid);
    y.fields[0].value="1"; y.fields[0].dispatchEvent(new Event("input"));
    controls.scale.value="log"; controls.scale.dispatchEvent(new Event("change"));
    assert.equal(state.plots[0].scale,"log");
    x.range.value="custom"; x.range.dispatchEvent(new Event("change"));
    x.fields[0].value="2000-01-01 00:30"; x.fields[0].dispatchEvent(new Event("input"));
    x.fields[1].value="2000-01-01 03:00"; x.fields[1].dispatchEvent(new Event("input"));
    assert.deepEqual(state.plots[0].xBounds,[Date.UTC(2000,0,1,0,30),Date.UTC(2000,0,1,3)]);
    assert.equal(controls.chart.querySelectorAll("rect").filter(node=>node.getAttribute("data-point-index")!==null).length,1);
    assert.equal(JSON.stringify(rows),original,"display bounds never remove observations from the result contract");
    assert.ok(changes.length>0); assert.equal(controls.error.hidden,true);
    const temporalBounds = state.plots[0].xBounds;
    state.temporal=null; view.renderPlots(state);
    y.fields[1].value="9"; y.fields[1].dispatchEvent(new Event("input"));
    assert.deepEqual(state.plots[0].xBounds,temporalBounds,"editing Y for ordinary rasters preserves hidden temporal display bounds");
});

test("adding a secondary plot reveals it once; initial drawing and updates preserve scroll and focus", () => {
    const h = fixture();
    const view = new RasterSeriesPlotsView(h.document, {});
    const state = { plots: [{ id: 1, displayNumber: 1, scale: "linear" }], statistics: [], chartType: "line", showingPrevious: false };
    view.renderPlots(state);
    assert.deepEqual(view.cards.get(1).card.scrollRequests, []);
    state.plots.push({ id: 5, displayNumber: 2, scale: "linear" });
    view.renderPlots(state);
    const added = view.cards.get(5);
    assert.equal(view.cards.get(1).title.parentElement.hidden, false);
    assert.equal(added.title.parentElement.hidden, false);
    assert.equal(added.title.textContent, "Plot 2");
    assert.equal(added.card.getAttribute("aria-label"), "Plot 2");
    assert.equal(added.scale.getAttribute("aria-label"), "Plot 2 Y axis");
    assert.equal(added.empty.textContent, "Assign a statistic to Plot 2.");
    assert.deepEqual(added.card.scrollRequests, [{ block: "start", inline: "nearest" }]);
    added.scale.focus();
    view.renderPlots(state);
    state.plots[1].scale = "log";
    view.renderPlots(state);
    state.showingPrevious = true;
    view.renderPlots(state);
    assert.equal(added.card.scrollRequests.length, 1);
    assert.equal(h.document.activeElement, added.scale);
    assert.equal(view.cards.get(1).scale.value, "linear");
    assert.equal(added.scale.value, "log");
});

test("a mixed mean plot names each point's precision in its legend and accessible tooltip", () => {
    const h = fixture();
    const view = new RasterSeriesPlotsView(h.document, {});
    const rows = [
        {label: "Iowa", state: "value", method: "estimated", statisticLabel: "Estimated mean", value: 0.8, rawValue: "0.8"},
        {label: "Small raster", state: "value", method: "exact", statisticLabel: "Exact mean", value: 1, rawValue: "1"},
    ];
    const plot = {id: 1, displayNumber: 1, scale: "linear", bounds: null, xBounds: null};
    const statistic = {id: 1, label: "Mean", expression: "mean(a)", styleIndex: 0, visible: true, plotId: 1, rows};
    view.renderPlots({plots: [plot], statistics: [statistic], chartType: "scatter", showingPrevious: false});
    const card = view.cards.get(1);
    assert.match(card.legend.children[0].getAttribute("aria-label"), /Estimated mean.*Exact mean/);
    assert.match(card.chart.getAttribute("aria-label"), /Estimated mean.*Exact mean/);
    assert.match(card.chart.querySelectorAll(".series-chart-point")[0].getAttribute("aria-label"), /Iowa.*Estimated mean: 0.8/s);
    assert.match(card.chart.querySelectorAll(".series-chart-point")[1].getAttribute("aria-label"), /Small raster.*Exact mean: 1/s);
});

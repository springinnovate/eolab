import assert from "node:assert/strict";
import test from "node:test";
import {chooseComparisonField,compareChart,compareControl,displayedText,setComparisonY} from "../../test-support/comparison-controls.js";

import { FakeRasterControlDocument } from "../../test-support/raster/fake-controls-document.js";
import { vectorInspectionObservation } from "../../src/vector/feature-inspector.js";
import { VectorFeatureProfileController } from "../../src/vector/feature-profile.js";
import { VectorTimeSeriesController } from "../../src/vector/time-series.js";

/**
 * Produce an inspected feature through the same contract used by composition.
 * @param {Record<string,string|number|null>} properties Feature attributes.
 * @param {string} [id="site"] Feature identity.
 * @return {import("../../src/vector/inspection-observation.js").VectorInspectionObservation}
 * Immutable chart input.
 */
function observation(properties, id = "site") {
    return vectorInspectionObservation({
        target: { sourceId: "catalog:depths", label: "Depth observations" },
        feature: { id, properties, bbox: [10, 20, 12, 22] },
        inspectionPosition: { lng: 11, lat: 21 },
    });
}

/**
 * Dispatch a real select change through a controller's registered handler.
 * @param {FakeRasterControlDocument} documentContext Controller document.
 * @param {string} selector Select ID.
 * @param {string} value New value.
 * @return {void}
 */
function change(documentContext, selector, value) {
    const select = documentContext.querySelector(selector);
    select.value = value;
    select.dispatchEvent(new Event("change"));
}

/**
 * Read horizontal painted centers, including rect geometry in bar mode.
 * @param {import("../../test-support/raster/fake-controls-document.js").FakeRasterControlElement}
 * chart Rendered SVG.
 * @return {number[]} Painted centers in observation order.
 */
function positions(chart) {
    return chart.querySelectorAll(".series-chart-point").map((point) =>
        point.tagName === "rect"
            ? Number(point.getAttribute("x")) + Number(point.getAttribute("width")) / 2
            : Number(point.getAttribute("cx"))
    );
}

/**
 * Check left-to-right order and the intended ratio between consecutive gaps.
 * @param {number[]} x Three painted horizontal centers.
 * @param {number} ratio Expected second gap divided by the first.
 * @return {void}
 */
function assertSpacing(x, ratio) {
    assert.equal(x.length, 3);
    assert.ok(x[0] < x[1] && x[1] < x[2], `Expected increasing positions: ${x}`);
    assert.ok(Math.abs((x[2] - x[1]) / (x[1] - x[0]) - ratio) < 1e-10);
}

/**
 * Read the visible horizontal tick labels in their painted left-to-right order.
 * @param {import("../../test-support/raster/fake-controls-document.js").FakeRasterControlElement}
 * chart Rendered SVG.
 * @return {string[]} Tick labels ordered by position.
 */
function axisLabels(chart) {
    return chart.querySelector(".series-chart-x-axis").querySelectorAll(".tick")
        .map(tick => ({
            x: Number(tick.getAttribute("transform").match(/^translate\(([^,]+)/)[1]),
            label: tick.querySelector("text").textContent,
        }))
        .sort((left, right) => left.x - right.x)
        .map(tick => tick.label);
}

for (const chartType of ["line", "scatter", "bar"]) {
    test(`feature ${chartType} follows numeric and categorical order without changing values`, () => {
        const documentContext = new FakeRasterControlDocument();
        const controller = new VectorFeatureProfileController({
            documentContext,
            onVisibilityChange() {},
            onPresentationChange() {},
            onNavigateFeature() {},
            onFeatureZoom() { return true; },
        });
        controller.setCurrentObservation(observation({ depth_2_cm: 0, depth_8_cm: -7, depth_26_cm: 11 }));
        controller.open();
        const showValues = () => documentContext.querySelector("#vector-feature-profile-values-button").dispatchEvent(new Event("click"));
        const showPlot = () => documentContext.querySelector("#vector-feature-profile-plot-button").dispatchEvent(new Event("click"));
        change(documentContext, "#vector-feature-profile-chart-type", chartType);
        const chart = documentContext.querySelector("#vector-feature-profile-chart");
        const table = documentContext.querySelector("#vector-feature-profile-table-body");
        assertSpacing(positions(chart), 3);
        assert.deepEqual(axisLabels(chart), ["2", "8", "26"]);
        const ascendingY = chart.querySelectorAll(".series-chart-point").map(point => point.getAttribute("cy"));

        change(documentContext, "#vector-feature-profile-direction", "descending");
        assertSpacing(positions(chart), 1 / 3);
        assert.deepEqual(axisLabels(chart), ["26", "8", "2"]);
        assert.deepEqual(chart.querySelectorAll(".series-chart-point").map(point => point.getAttribute("cy")), ascendingY.toReversed());
        assert.deepEqual(chart.querySelectorAll(".series-chart-point").map(point => point.getAttribute("aria-label")), [
            "depth_26_cm: 11", "depth_8_cm: -7", "depth_2_cm: 0",
        ]);
        showValues();
        assert.deepEqual(table.children.map(row => [row.children[0].children[0].textContent, ...row.children.slice(1).map(cell => cell.textContent)]), [
            ["depth_26_cm", "26", "11"], ["depth_8_cm", "8", "-7"], ["depth_2_cm", "2", "0"],
        ]);

        controller.setCurrentObservation(observation({ depth_2_cm: 0, depth_8_cm: null, depth_26_cm: 11 }));
        assert.equal(table.children[1].children[2].textContent, "No value");
        showPlot();
        const withGap = positions(chart);
        assert.equal(withGap.length, 2);
        assert.ok(withGap[0] < withGap[1]);
        assert.match(documentContext.querySelector("#vector-feature-profile-status").textContent, /One field has no numeric value/);
        if (chartType === "line") assert.doesNotMatch(chart.querySelector(".series-chart-line").getAttribute("d"), /L/);

        controller.setCurrentObservation(observation({ annual_CO2: 0, stored_CO2: -7, total_CO2: 11 }));
        documentContext.querySelector("#vector-feature-profile-clear-fields").dispatchEvent(new Event("click"));
        documentContext.querySelector("#vector-feature-profile-select-matching").dispatchEvent(new Event("click"));
        assertSpacing(positions(chart), 1);
        assert.deepEqual(axisLabels(chart), ["total_CO2", "stored_CO2", "annual_CO2"]);
        showValues();
        assert.deepEqual(table.children.map(row => row.children[1].textContent), ["total_CO2", "stored_CO2", "annual_CO2"]);
        change(documentContext, "#vector-feature-profile-direction", "ascending");
        assert.deepEqual(table.children.map(row => row.children[1].textContent), ["annual_CO2", "stored_CO2", "total_CO2"]);
        showPlot();
        assertSpacing(positions(chart), 1);
        controller.destroy();
    });

}

for (const style of ["points","connected"]) {
    test(`across-feature ${style} keeps numeric positions, corresponding table rows and selection aligned`, () => {
        const doc = new FakeRasterControlDocument(), zooms = [];
        const controller = new VectorTimeSeriesController({documentContext:doc,
            onVisibilityChange() {}, onPresentationChange() {}, onNavigateSelection() {},
            onFeatureZoom: (focus,index)=>{zooms.push({focus,index});return true;}});
        const samples = [
            observation({depth:8, score:-7, site:"Beta"},"middle"), observation({depth:26, score:11, site:"Gamma"},"deep"),
            observation({depth:2, score:0, site:"Alpha"},"shallow"), observation({depth:14, score:null, site:"Delta"},"missing"),
        ];
        controller.setSample({state:"ready",observations:samples,message:"Ready"}); controller.open();
        const c=name=>compareControl(doc,name);
        setComparisonY(doc,"score"); chooseComparisonField(doc,"x","depth");c(style).click();
        assertSpacing(positions(compareChart(doc)),3);
        const ascendingTicks=axisLabels(compareChart(doc)).map(Number);
        assert.deepEqual([ascendingTicks[0],ascendingTicks.at(-1)],[2,26]);
        assert.deepEqual(ascendingTicks,[...ascendingTicks].sort((a,b)=>a-b));
        c("values-button").click(); c("table-head").querySelector("button").click();
        assert.deepEqual(c("table-body").children.map(row=>row.children.map(displayedText)), [
            ["deep","26","11"],["missing","14","No value"],["middle","8","-7"],["shallow","2","0"],
        ]);
        c("plot-button").click();
        assertSpacing(positions(compareChart(doc)),1/3);
        assert.deepEqual(axisLabels(compareChart(doc)).map(Number),ascendingTicks.toReversed());
        const marks=compareChart(doc).querySelectorAll(".series-chart-point");
        marks[0].click(); assert.equal(c("label-button").textContent,"deep");
        const enter=new Event("keydown",{cancelable:true}); Object.defineProperty(enter,"key",{value:"Enter"});
        marks[2].dispatchEvent(enter);
        assert.equal(enter.defaultPrevented,true); assert.equal(c("label-button").textContent,"shallow");
        assert.deepEqual(zooms,[]); doc.querySelector("#zoom-vector-time-series-feature").click();
        assert.deepEqual(zooms,[{focus:samples[2].focus,index:2}]);
        chooseComparisonField(doc,"x","site");
        assert.equal(c("connected").disabled,true);
        assert.deepEqual(axisLabels(compareChart(doc)),["Alpha","Beta","Delta","Gamma"]);
        assert.equal(compareChart(doc).querySelector(".series-chart-line"),null);
        controller.destroy();
    });
}

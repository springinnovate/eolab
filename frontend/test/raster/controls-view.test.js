import assert from "node:assert/strict";
import test from "node:test";

import { RasterControlsView } from "../../src/raster/controls-view.js";
import { DEFAULT_RASTER_STYLE } from "../../src/raster/style.js";
import {
    FakeRasterControlDocument,
    FakeRasterControlElement,
} from "../../test-support/raster/fake-controls-document.js";
import {
    EXACT_RASTER_STATISTICS,
    RASTER_STATISTICS,
} from "../../test-support/raster/fixtures.js";

test("RasterControlsView owns style values and semantic control events", () => {
    const documentContext = new FakeRasterControlDocument();
    const view = new RasterControlsView(documentContext);
    view.populatePalettes({
        viridis: {
            label: "Viridis",
        },
    });
    assert.equal(documentContext.querySelector("#raster-palette").children.length, 2);

    const style = {
        minimumOpacity: 1,
        midpointOpacity: 1,
        maximumOpacity: 1,
        minimum: -5,
        midpoint: 2,
        maximum: 9,
        minimumColor: "#000000",
        midpointColor: "#888888",
        maximumColor: "#ffffff",
    };
    view.setStyle(style, "viridis");
    view.setAppearanceStatus("Applied the Viridis palette.");
    assert.deepEqual(view.readStyle(), style);
    assert.equal(view.getPaletteName(), "viridis");
    assert.equal(
        documentContext.querySelector("#raster-appearance-status").textContent,
        "Applied the Viridis palette."
    );
    assert.match(
        documentContext.querySelector("#raster-legend").style.backgroundImage,
        /#000000/
    );

    const received = [];
    view.bind({
        onStyleInput: (isColor) => received.push(["style", isColor]),
        onStyleChange: () => received.push(["commit"]),
        onPaletteChange: () => received.push(["palette"]),
        onResetStyle: () => received.push(["reset"]),
        onRetryStatistics: () => received.push(["retry"]),
        onSampleWindowRangeInput: (value) => received.push(["range", value]),
        onSampleWindowNumberInput: (value) => received.push(["number", value]),
        onSampleWindowNumberChange: (value) => received.push(["change", value]),
    });
    documentContext
        .querySelector("#raster-stop-choices").children[1].querySelectorAll("input")[1]
        .dispatchEvent(new Event("input"));
    view.setSampleWindowSize(80, 14152);
    documentContext
        .querySelector("#raster-sample-window-range")
        .dispatchEvent(new Event("input"));
    assert.deepEqual(received, [["style", true], ["range", "80"]]);

    documentContext.querySelector("#raster-histogram").hidden = true;
    documentContext.querySelector("#raster-appearance-controls").hidden = true;
    view.setControlsVisible(true);
    view.showHistogramWidget();
    assert.equal(documentContext.querySelector("#raster-histogram").hidden, false);
    view.setRenderingControlsAvailable(true);
    assert.equal(documentContext.querySelector("#raster-histogram").hidden, false);
    assert.equal(
        documentContext.querySelector("#raster-appearance-controls").hidden,
        false
    );

    view.unbind();
    documentContext
        .querySelector("#raster-stop-choices").children[1].querySelectorAll("input")[1]
        .dispatchEvent(new Event("input"));
    assert.deepEqual(received, [["style", true], ["range", "80"]]);
});

test("RasterControlsView describes the active sampling area and box state", () => {
    const documentContext = new FakeRasterControlDocument();
    const view = new RasterControlsView(documentContext);
    view.setSamplingAreaMode(
        "catalogSelection",
        "AOI · area.gpkg · boundary"
    );
    assert.equal(view.isSamplingBoxSelected(), false);
    assert.equal(
        documentContext.querySelector("#raster-sampling-area-summary").textContent,
        "AOI · area.gpkg · boundary"
    );
    view.setSamplingAreaMode("selectedArea");
    assert.equal(view.isSamplingBoxSelected(), true);
    view.setSamplingAreaMode("none");
    assert.equal(view.isSamplingBoxSelected(), false);
});

test("composed controls present one catalog selection consistently", () => {
    const documentContext = new FakeRasterControlDocument();
    const view = new RasterControlsView(documentContext);
    for (const mode of ["vector", "catalogSelection"]) {
        view.setSamplingAreaMode(mode, "Vector selection · Peru");
        assert.equal(view.isSamplingBoxSelected(), false);
        assert.equal(documentContext.querySelector("#raster-sampling-area-summary").textContent, "Vector selection · Peru");
    }
    assert.equal(view.setTemporaryAoiAvailability, undefined);
});

test("RasterControlsView clears histogram visibility through its DOM contract", () => {
    const documentContext = new FakeRasterControlDocument();
    const view = new RasterControlsView(documentContext);
    const chart = documentContext.querySelector("#raster-histogram-chart");
    chart.append(new FakeRasterControlElement());

    view.clearStatistics();

    assert.equal(chart.children.length, 0);
    assert.equal(chart.getAttribute("hidden"), "");
    assert.equal(documentContext.querySelector("#retry-raster-statistics").hidden, true);
});

test("RasterControlsView delegates retained histogram summaries", () => {
    const documentContext = new FakeRasterControlDocument();
    const view = new RasterControlsView(documentContext);

    view.renderLayerHistograms([
        {
            key: "retained-raster",
            label: "retained-raster.tif",
            state: "ready",
            counts: [1, 3, 2],
        },
    ], "retained-raster");
    view.setActiveLayer("retained-raster.tif");

    assert.equal(
        documentContext.querySelector("#raster-histogram-list").children.length,
        1
    );
    assert.equal(
        documentContext.querySelector("#raster-histogram-detail-layer")
            .textContent,
        "Histogram – retained-raster.tif"
    );
    assert.equal(
        documentContext.querySelector("#layer-style-title").textContent,
        ""
    );
    assert.equal(documentContext.querySelector("#retry-raster-statistics").disabled, false);
});

test("RasterControlsView updates histogram availability independently of area status", () => {
    const documentContext = new FakeRasterControlDocument();
    const view = new RasterControlsView(documentContext);
    const histogram = documentContext.querySelector("#raster-histogram");
    const samplingStatus = documentContext.querySelector(
        "#raster-sample-window-status"
    );
    const appearance = documentContext.querySelector(
        "#raster-appearance-controls"
    );

    view.setStatisticsBusy(true);
    view.setStatisticsStatus("Calculating selected-area histogram...");
    view.setSampleWindowStatus("Selected geographic map window.");
    view.setControlsVisible(false);

    assert.equal(histogram.hidden, true);
    assert.equal(histogram.getAttribute("aria-busy"), "true");
    assert.equal(
        documentContext.querySelector("#raster-histogram-status").textContent,
        "Calculating selected-area histogram..."
    );
    assert.equal(samplingStatus.textContent, "Selected geographic map window.");
    assert.equal(appearance.hidden, false);

    view.setControlsVisible(true);
    assert.equal(histogram.hidden, false);
    assert.equal(appearance.hidden, false);
    view.setRenderingControlsAvailable(true);
    assert.equal(appearance.hidden, false);
    view.showHistogramWidget();
    assert.equal(histogram.hidden, false);
    assert.equal(histogram.getAttribute("aria-busy"), "true");
    assert.equal(samplingStatus.textContent, "Selected geographic map window.");
    view.setSamplingAreaContext({scope: "Point", usesSamplingBox: false});
    assert.equal(samplingStatus.textContent, "", "Point must never announce the histogram's scope");
    view.setSamplingAreaContext({scope: "Sampling box", usesSamplingBox: true});
    assert.equal(samplingStatus.textContent, "");
    view.setSampleWindowStatus("The box extends beyond the map.", true);
    assert.equal(samplingStatus.textContent, "The box extends beyond the map.");
    view.setSamplingAreaContext({scope: "Vector layer", usesSamplingBox: false});
    assert.equal(samplingStatus.textContent, "");
    view.setSamplingAreaContext(null);
    assert.equal(samplingStatus.textContent, "The box extends beyond the map.");
});

test("RasterControlsView reveals a successful histogram presentation", () => {
    const documentContext = new FakeRasterControlDocument();
    const view = new RasterControlsView(documentContext);
    const chart = documentContext.querySelector("#raster-histogram-chart");
    chart.namespaceURI = "http://www.w3.org/2000/svg";
    chart.setAttribute("hidden", "");

    view.renderHistogram(RASTER_STATISTICS, DEFAULT_RASTER_STYLE);

    assert.equal(chart.getAttribute("hidden"), null);
    assert.equal(
        chart.children.filter(
            (child) => child.classNames.includes("raster-histogram-bar")
        ).length,
        64
    );
    assert.equal(
        chart.children.filter(
            (child) => child.classNames.includes("chart-tooltip")
        ).length,
        1
    );
    const [left, top, width, height] = chart.getAttribute("viewBox").split(" ").map(Number);
    assert.deepEqual([left, width, top + height], [0, 640, 163]);
    assert.ok(top < 0, "The statistic labels fit above the plot");
    assert.match(chart.getAttribute("aria-label"), /percentage of valid sampled pixels/);

});

test("RasterControlsView labels exact bounded histogram provenance", () => {
    const documentContext = new FakeRasterControlDocument();
    const view = new RasterControlsView(documentContext);
    const chart = documentContext.querySelector("#raster-histogram-chart");
    chart.namespaceURI = "http://www.w3.org/2000/svg";

    view.renderHistogram(EXACT_RASTER_STATISTICS, DEFAULT_RASTER_STYLE, "K");

    assert.match(chart.children[0].textContent, /^Exact band 1/);
    assert.match(chart.getAttribute("aria-label"), /^Exact band 1/);
    assert.match(chart.getAttribute("aria-label"), /Horizontal axis: Raster value \(K\)/);
});

test("RasterControlsView rejects an incomplete application document", () => {
    assert.throws(
        () => new RasterControlsView({ querySelector: () => null }),
        /Required raster control is missing: #raster-appearance-controls/
    );
});

test("RasterControlsView exposes the current raster viewer controls", () => {
    const view = new RasterControlsView(new FakeRasterControlDocument());
    const expectedMethods = [
        "populatePalettes",
        "setActiveLayer",
        "renderLayerHistograms",
        "bind",
        "unbind",
        "readStyle",
        "setStyle",
        "cancelCategoricalImport",
        "getPaletteName",
        "setPaletteName",
        "renderStyleError",
        "renderLegend",
        "clearStatistics",
        "setStatisticsBusy",
        "setStatisticsStatus",
        "renderHistogram",
        "clearHistogram",
        "setStatisticsRetryVisible",
        "setSampleWindowSize",
        "setSampleWindowInvalid",
        "setSampleWindowStatus",
        "setSamplingAreaMode",
        "showHistogramWidget",
        "setRenderingControlsAvailable",
        "setControlsVisible",
    ];

    for (const methodName of expectedMethods) {
        assert.equal(typeof view[methodName], "function", methodName);
    }
});

test("RasterControlsView forwards import cancellation without committing category drafts", async () => {
    const documentContext = new FakeRasterControlDocument();
    const view = new RasterControlsView(documentContext);
    view.bind({ onCategoricalStyleChange: () => assert.fail("Cancellation cannot commit") });
    let resolveRead;
    const fileRead = new Promise(resolve => { resolveRead = resolve; });
    const input = documentContext.querySelector("#raster-category-csv-file");
    input.files = [{ name: "pending.csv", size: 100, arrayBuffer: () => fileRead }];
    input.dispatchEvent(new Event("change"));
    view.cancelCategoricalImport();
    resolveRead(new TextEncoder().encode("value,label,color\n1,Forest,#112233").buffer);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(documentContext.querySelector("#raster-category-csv-preview").hidden, true);
    assert.equal(documentContext.querySelector("#raster-category-csv-status").textContent, "");
    assert.throws(() => view.readCategoricalStyle(), /Category 1 value/);
});

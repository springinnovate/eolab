import assert from "node:assert/strict";
import test from "node:test";

import {
    RasterHistogramControlsView,
} from "../../src/raster/histogram-controls-view.js";
import { DEFAULT_RASTER_STYLE, getRasterStyleColor } from "../../src/raster/style.js";
import { RASTER_STATISTICS } from "../../test-support/raster/fixtures.js";
import { createFakeResizeObservers } from "../../test-support/raster/fakes.js";
import {
    FakeRasterControlDocument,
    FakeRasterControlElement,
} from "../../test-support/raster/fake-controls-document.js";

test("an empty vector histogram describes the missing area instead of missing rasters", () => {
    const doc = new FakeRasterControlDocument();
    const view = new RasterHistogramControlsView(doc);
    view.renderLayerHistograms([], null);
    view.setSamplingAreaMode("vector");
    const empty = doc.querySelector("#raster-histogram-empty");
    assert.equal(empty.hidden, false);
    assert.equal(empty.textContent, "Select polygons to sample.");
    view.setSamplingAreaMode("wholeRaster");
    assert.match(empty.textContent, /Show a raster layer/);
    view.unbind();
});

test("a box outside every raster shows one empty result and hides the detailed histogram", () => {
    const doc = new FakeRasterControlDocument();
    const view = new RasterHistogramControlsView(doc);
    const empty = doc.querySelector("#raster-histogram-empty");
    const detail = doc.querySelector("#raster-histogram");
    view.setActiveRasterAvailable(true);
    view.renderLayerHistograms([], null, true);
    view.setSamplingAreaMode("selectedArea");
    view.showWidget();
    assert.equal(doc.querySelector("#raster-histogram-list").children.length, 0);
    assert.equal(detail.hidden, true);
    assert.equal(detail.getAttribute("aria-hidden"), "true");
    assert.equal(empty.hidden, false);
    assert.equal(empty.textContent, "No raster layers overlap this sampling box.");
    view.setModeCompatible(false);
    assert.equal(empty.hidden, true);
    view.setModeCompatible(true);
    assert.equal(empty.hidden, false);
    view.renderLayerHistograms([], null);
    assert.match(empty.textContent, /Show a raster layer/);
    view.unbind();
});

test("histogram adapter owns status, chart, retry, and direct presentation", () => {
    const documentContext = new FakeRasterControlDocument();
    const view = new RasterHistogramControlsView(documentContext);
    const received = [];
    view.bind({
        onRetryStatistics: () => received.push("retry"),
    });
    view.setActiveRasterAvailable(true);
    view.setSamplingAreaMode("selectedArea");
    view.showWidget();
    view.setStatisticsBusy(true);
    view.setStatisticsStatus("Ready.");
    view.renderHistogram(RASTER_STATISTICS, DEFAULT_RASTER_STYLE);
    view.setStatisticsRetryVisible(true);
    view.enableActiveRasterActions();

    documentContext.querySelector("#retry-raster-statistics")
        .dispatchEvent(new Event("click"));

    assert.deepEqual(received, ["retry"]);
    assert.equal(
        documentContext.querySelector("#raster-histogram").hidden,
        false
    );
    assert.deepEqual(
        documentContext.querySelector("#raster-histogram").scrollRequests,
        []
    );
    assert.equal(
        documentContext.querySelector("#raster-histogram")
            .getAttribute("aria-busy"),
        "true"
    );
    assert.equal(
        documentContext.querySelector("#raster-histogram-chart")
            .getAttribute("hidden"),
        null
    );
    view.clearStatistics();
    assert.equal(
        documentContext.querySelector("#raster-histogram-chart")
            .getAttribute("hidden"),
        ""
    );

    view.setActiveRasterAvailable(false);
    assert.equal(
        documentContext.querySelector("#raster-histogram").hidden,
        true
    );
    view.setActiveRasterAvailable(true);
    view.showWidget(true);
    assert.equal(
        documentContext.activeElement,
        documentContext.querySelector("#raster-histogram-chart")
    );

    view.unbind();
    documentContext.querySelector("#retry-raster-statistics")
        .dispatchEvent(new Event("click"));
    assert.equal(received.length, 1);
});

test("histogram adapter clears an independently populated chart", () => {
    const documentContext = new FakeRasterControlDocument();
    const view = new RasterHistogramControlsView(documentContext);
    const chart = documentContext.querySelector("#raster-histogram-chart");
    chart.append(new FakeRasterControlElement());

    view.clearHistogram();

    assert.equal(chart.children.length, 0);
    assert.equal(chart.getAttribute("hidden"), "");
});

test("unchanged cards retain chart observers; changed cards and unbinding release them", () => {
    const doc = new FakeRasterControlDocument();
    const { ResizeObserver, instances } = createFakeResizeObservers();
    doc.defaultView = { ResizeObserver };
    const view = new RasterHistogramControlsView(doc);
    const summary = { key: "first", label: "drought.tif",
        automatic: true, state: "ready", counts: RASTER_STATISTICS.histogram.counts,
        statistics: RASTER_STATISTICS, style: DEFAULT_RASTER_STYLE };
    view.renderLayerHistograms([summary], "first");
    const replaced = instances[0].target;
    view.renderLayerHistograms([summary], "first");
    assert.equal(instances.length, 1);
    assert.equal(instances[0].disconnected, false);
    view.renderLayerHistograms([{ ...summary, label: "Renamed raster" }], "first");
    assert.equal(instances[0].disconnected, true);
    instances[0].resize(391);
    assert.equal(replaced.children.length, 0);
    view.renderHistogram(RASTER_STATISTICS, DEFAULT_RASTER_STYLE);
    view.unbind();
    assert.equal(instances.length, 3);
    assert.ok(instances.every(observer => observer.disconnected));
});

test("pending and failed summaries do not present cached charts as the current sample", () => {
    const doc = new FakeRasterControlDocument();
    const view = new RasterHistogramControlsView(doc);
    const summary = {
        key: "first", label: "drought.tif",
        automatic: true, counts: [1, 4, 2], statistics: RASTER_STATISTICS,
        style: DEFAULT_RASTER_STYLE, valueUnit: "%",
    };
    const list = doc.querySelector("#raster-histogram-list");
    for (const state of ["loading", "error", "ready"]) {
        view.renderLayerHistograms([{ ...summary, state }], "first");
        const row = list.children[0];
        assert.equal(row.children[0].title, "drought.tif");
        assert.equal(row.children.some(child => child.classList.contains("raster-histogram-chart")), state === "ready");
        assert.equal(row.children[1].textContent, {
            loading: "Updating histogram…", error: "Histogram unavailable", ready: "",
        }[state]);
        assert.equal(row.children[1].hidden, state === "ready");
        if (state === "ready") {
            const chart = row.children.find(child => child.classList.contains("raster-histogram-chart"));
            const [left, top, width, height] = chart.getAttribute("viewBox").split(" ").map(Number);
            assert.deepEqual([left, width, top + height], [0, 640, 177]);
            assert.ok(top < 0, "Reserve space above the plot for the selected statistic labels");
            assert.match(chart.getAttribute("aria-label"), /Horizontal axis: Raster value \(%\)/);
            const bar = chart.children.find(child => child.getAttribute("data-bin-index") === "32");
            bar.dispatchEvent(new Event("pointermove"));
            const tooltip = chart.children.find(child => child.classList.contains("chart-tooltip"));
            assert.deepEqual(tooltip.children.slice(1).map(line => line.textContent),
                ["10–10.625 %", "125 pixels · 1.56% of sample"]);
            assert.match(bar.getAttribute("aria-label"), /Bin midpoint 10\.3125 %/);
            assert.equal(view.summaryCards.get("first").axisControls.binWidth.textContent, "64 bins · width 0.625 %");
        }
    }
    view.renderLayerHistograms([{ ...summary, state: "error", errorMessage: "No finite pixels in this sample." }], "first");
    assert.equal(list.children[0].children[1].textContent, "Histogram unavailable: No finite pixels in this sample.");
});

test("unavailable presentation replaces continuous charts without changing their lifecycle", () => {
    const doc = new FakeRasterControlDocument();
    const view = new RasterHistogramControlsView(doc);
    view.bind({});
    const unavailableMessage = "Categorical area summaries are not available yet.";
    const list = doc.querySelector("#raster-histogram-list");
    for (const automatic of [false, true]) {
        for (const state of ["idle", "loading", "ready", "error"]) {
            const summary = Object.freeze({
                key: "landcover", label: "landcover.tif",
                automatic, state, counts: RASTER_STATISTICS.histogram.counts,
                statistics: RASTER_STATISTICS, style: DEFAULT_RASTER_STYLE,
                unavailableMessage,
            });
            view.renderLayerHistograms([summary], "landcover");
            const row = list.children[0];
            const content = automatic ? row : row.children[0];
            assert.equal(content.children[1].textContent, unavailableMessage);
            assert.equal(content.children[1].hidden, false);
            assert.equal(content.children[1].getAttribute("role"), "status");
            assert.equal(content.children.some((child) =>
                child.classList.contains("raster-histogram-chart") ||
                child.classList.contains("raster-histogram-summary-preview")
            ), false);
            assert.equal(view.summaryCards.get("landcover").axisControls, null);
            assert.equal(summary.state, state);
        }
    }
    view.unbind();
});

test("unavailable presentation releases previous chart observers and can resume ordinary charts", () => {
    const doc = new FakeRasterControlDocument();
    const { ResizeObserver, instances } = createFakeResizeObservers();
    doc.defaultView = { ResizeObserver };
    const view = new RasterHistogramControlsView(doc);
    const summary = {
        key: "landcover", label: "landcover.tif",
        automatic: true, state: "ready", counts: RASTER_STATISTICS.histogram.counts,
        statistics: RASTER_STATISTICS, style: DEFAULT_RASTER_STYLE,
    };
    view.renderLayerHistograms([summary], "landcover");
    const previousChart = instances[0].target;
    view.renderLayerHistograms([{
        ...summary, counts: null, statistics: null,
        unavailableMessage: "Categorical area summaries are not available yet.",
    }], "landcover");
    assert.equal(instances[0].disconnected, true);
    instances[0].resize(391);
    assert.equal(previousChart.children.length, 0);
    assert.equal(instances.length, 1);
    view.renderLayerHistograms([summary], "landcover");
    assert.equal(instances.length, 2);
    assert.ok(view.summaryCards.get("landcover").axisControls);
    assert.throws(() => view.renderLayerHistograms([{
        ...summary, unavailableMessage: false,
    }], "landcover"), /summary is invalid/);
    view.unbind();
});

test("histogram adapter owns labeled per-raster summaries without double binding", () => {
    const documentContext = new FakeRasterControlDocument();
    const view = new RasterHistogramControlsView(documentContext);
    const selected = [];
    view.bind({
        onRetryStatistics() {},
        onSelectHistogram: (key) => selected.push(key),
    });
    view.setActiveRasterAvailable(true);
    view.setActiveLayer("second-raster.tif");
    const summaries = [
        {
            key: "first",
            label: "first-raster.tif",
            state: "ready",
            counts: [1, 4, 2],
        },
        {
            key: "second",
            label: "second-raster.tif",
            state: "loading",
            counts: null,
        },
    ];

    view.renderLayerHistograms(summaries, "second");
    const list = documentContext.querySelector("#raster-histogram-list");
    const firstRow = list.children[0];
    const secondRow = list.children[1];
    const firstButton = firstRow.children[0];
    const secondButton = secondRow.children[0];
    firstButton.dispatchEvent(new Event("click"));
    assert.equal(firstRow.children.length, 1, "Only the chart selection belongs in this card");
    view.showWidget();

    assert.deepEqual(selected, ["first"]);
    assert.equal(list.children.length, 2);
    assert.equal(firstRow.getAttribute("aria-label"),
        "Histogram — first-raster.tif");
    assert.equal(firstButton.getAttribute("aria-label"),
        "Show detailed histogram for first-raster.tif");
    assert.equal(
        firstButton.getAttribute("aria-controls"),
        "raster-histogram"
    );
    assert.equal(firstButton.children.at(-1).classNames.includes(
        "raster-histogram-summary-preview"
    ), true);
    assert.equal(secondButton.getAttribute("aria-expanded"), "true");
    assert.equal(
        documentContext.querySelector("#raster-histogram-empty").hidden,
        true
    );
    assert.equal(
        documentContext.querySelector("#raster-histogram-detail-layer")
            .textContent,
        "Histogram – second-raster.tif"
    );
    assert.equal(documentContext.querySelector("#raster-histogram-detail-layer").title,
        "second-raster.tif");

    secondButton.focus();
    view.renderLayerHistograms(summaries, "first");
    assert.equal(documentContext.activeElement, list.children[1].children[0]);
    assert.ok(firstButton === list.children[0].children[0]);
    list.children[0].children[0].dispatchEvent(new Event("click"));
    assert.deepEqual(selected, ["first", "first"]);

    view.unbind();
    firstButton.dispatchEvent(new Event("click"));
    assert.equal(list.children.length, 0);
    assert.deepEqual(selected, ["first", "first"]);
});

test("bar scale changes redraw only the local chart and persist through a new sample", () => {
    const doc = new FakeRasterControlDocument(), view = new RasterHistogramControlsView(doc);
    view.bind({ onRetryStatistics: () => assert.fail("Axes must not request statistics") });
    view.renderHistogram(RASTER_STATISTICS, DEFAULT_RASTER_STYLE);
    const original = structuredClone(RASTER_STATISTICS);
    const header = doc.querySelector("#raster-histogram-bar-height");
    const log = view.detailAxisControls.scaleInputs[1];
    view.setStatisticsBusy(true);
    assert.equal(log.disabled, true);
    view.setStatisticsBusy(false);
    log.dispatchEvent(new Event("change"));
    assert.match(view.histogramChart.getAttribute("aria-label"), /Y scale: log/);
    view.renderHistogram({ ...RASTER_STATISTICS }, DEFAULT_RASTER_STYLE);
    assert.match(view.histogramChart.getAttribute("aria-label"), /Y scale: log/);
    assert.deepEqual(RASTER_STATISTICS, original);
    view.clearStatistics();
    assert.equal(view.detailAxesHost.children.length, 0);
    assert.equal(header.children.length, 0);
    assert.equal(log.disabled, true);
    view.unbind();
});

test("histogram links identify displayed copies even when names match and the current layer changes", () => {
    const view = new RasterHistogramControlsView(new FakeRasterControlDocument());
    const copies = ["first", "second", "third"].map(key => ({
        key, label: "Rain", automatic: true, state: "loading", counts: null, style: DEFAULT_RASTER_STYLE,
    }));
    const subjects = () => [...view.histogramList.children].flatMap(({dataset}) =>
        dataset.histogramKey ? [[dataset.histogramKey, dataset.histogramAxis]] : []);
    view.inspectHistogram({...copies[1], hidden: false});
    view.renderLayerHistograms(copies, "first");
    assert.deepEqual(subjects(), [["second", undefined]]);
    view.compare.click();
    view.inspectHistogram({...copies[2], hidden: false});
    assert.deepEqual(subjects(), [["first", "Y"], ["second", "X"]]);
    view.left.value = "third";
    view.choices.dispatchEvent(new Event("change"));
    assert.deepEqual(subjects(), [["first", "Y"], ["third", "X"]]);
    view.overview.click();
    assert.deepEqual(subjects(), copies.map(({key}) => [key, undefined]));
    view.setModeCompatible(false);
    assert.deepEqual(subjects(), []);
    view.setModeCompatible(true);
    view.overview.click();
    view.renderLayerHistograms(copies.slice(0, 2), "first");
    assert.deepEqual(subjects(), [], "An absent inspected copy has no substitute");
    const notice = view.documentContext.querySelector("#histogram-hidden-layer");
    const title = view.documentContext.querySelector("#histogram-hidden-title");
    view.inspectHistogram({key: "third", label: "Rain", hidden: true});
    assert.equal(title.textContent, "Rain is hidden");
    assert.equal(notice.dataset.layerKey, "third");
    assert.equal(notice.hidden, false);
    assert.equal(view.inclusion.hidden, true);
    assert.deepEqual(subjects(), []);
    view.compare.click();
    assert.equal(notice.hidden, true);
    assert.deepEqual(subjects(), [["first", "X"], ["second", "Y"]]);
    view.overview.click();
    assert.equal(notice.hidden, true);
    view.overview.click();
    assert.equal(notice.hidden, false);
    view.setModeCompatible(false);
    assert.equal(notice.hidden, true);
    view.setModeCompatible(true);
    view.renderLayerHistograms(copies.slice(0, 1), "first");
    assert.equal(view.headerStatistics.hidden, true, "Do not offer another layer’s statistics");
    view.renderLayerHistograms([], null);
    assert.equal(notice.hidden, false);
    assert.equal(view.histogramEmpty.hidden, true);
    view.inspectHistogram({key: "third", label: "April", hidden: true});
    assert.equal(title.textContent, "April is hidden");
    view.inspectHistogram({key: "third", label: "April", hidden: false});
    assert.equal(notice.hidden, true);
    assert.equal(notice.dataset.layerKey, undefined);
    view.renderLayerHistograms(copies, "first");
    assert.equal(view.headerStatistics.hidden, false);
    assert.deepEqual(subjects(), [["third", undefined]]);
    view.inspectHistogram({key: "fourth", label: "Outside", hidden: false});
    assert.equal(notice.hidden, true, "Visibility cannot be inferred from missing bins");
    assert.equal(view.inclusion.hidden, false);
    view.inspectHistogram({key: "third", label: "April", hidden: true});
    view.inspectHistogram(null);
    assert.equal(notice.hidden, true, "A removed copy is no longer a visibility target");
    view.unbind();
});

test("spatial inspection loads only the single chart and keeps keyboard highlights local", async () => {
    const doc = new FakeRasterControlDocument(), view = new RasterHistogramControlsView(doc);
    const requests = [], painted = [];
    const create = doc.createElement.bind(doc);
    doc.createElement = tag => {
        if (tag !== "canvas") return create(tag);
        const canvas = new FakeRasterControlElement("", doc);
        canvas.getContext = () => ({
            createImageData: (w, h) => ({data: new Uint8ClampedArray(w * h * 4)}),
            putImageData: image => painted.push(image.data.slice()),
        });
        return canvas;
    };
    view.bind({onLoadHistogramPattern: (sample, bins, signal) => {
        const request = {...Promise.withResolvers(), sample, bins, signal};
        requests.push(request);
        return request.promise;
    }});
    const histogram = {counts: [1, 0, 2], edges: [-0.5, 1.5, 3.5, 4.5], integerBinWidth: 2};
    const statistics = {...RASTER_STATISTICS, histogram, sampleWidth: 2, sampleHeight: 2,
        sampledPixelCount: 4, validSampleCount: 3, sampleMinimum: 0, sampleMaximum: 4, estimated: false};
    const first = {key:"first", label:"Rain", automatic:true, state:"ready", counts:histogram.counts,
        statistics, style:DEFAULT_RASTER_STYLE, valueUnit:"mm"};
    const second = {...first, key:"second", label:"Other rain", statistics:{...statistics}};
    view.inspectHistogram(first);
    view.renderLayerHistograms([first, second], first.key);
    const {root, chart, pattern, redraw} = view.summaryCards.get(first.key);
    assert.equal(root.children.indexOf(pattern.toggle), root.children.indexOf(chart) + 1);
    assert.equal(pattern.checkbox.checked, false);
    assert.equal(view.summaryCards.get(second.key).pattern.toggle.hidden, true);
    assert.equal(requests.length, 0);
    pattern.checkbox.checked = true;
    pattern.checkbox.dispatchEvent(new Event("change"));
    assert.equal(requests.length, 1);
    assert.equal(requests[0].sample, statistics);
    assert.equal(requests[0].bins, histogram);
    view.compare.click();
    assert.equal(requests[0].signal.aborted, true);
    assert.equal(pattern.toggle.hidden, true);
    const cells = new Uint8Array([3, 1, 0, 3]);
    requests[0].resolve(cells);
    await Promise.resolve();
    assert.equal(painted.length, 0);
    view.compare.click();
    requests[1].reject(new Error("Unavailable"));
    await Promise.resolve();
    assert.equal(pattern.action.textContent, "Retry");
    assert.equal(chart.hidden, false);
    pattern.action.click();
    requests[2].resolve(cells);
    await Promise.resolve();
    assert.equal(pattern.size.textContent, "Exact · 2 × 2");
    assert.equal(painted.at(-1)[11], 0, "The excluded pixel is transparent");
    const bars = () => chart.children.filter(node => node.classList.contains("raster-histogram-bar"));
    const key = (i, key, shiftKey = false) => {
        const event = Object.assign(new Event("keydown", {cancelable:true}), {key, shiftKey});
        Object.defineProperty(event, "target", {value: bars()[i]});
        chart.dispatchEvent(event);
        return event.defaultPrevented;
    };
    assert.ok(key(2, "Enter"));
    assert.equal(pattern.count.textContent, "2 pixels · 66.67%");
    assert.deepEqual([...painted.at(-1).slice(0, 4)], [207, 0, 95, 255]);
    assert.notDeepEqual(painted.at(-1).slice(0, 4), painted.at(-1).slice(4, 8));
    assert.ok(key(2, "ArrowLeft", true));
    assert.equal(pattern.range.textContent, "2–4 mm");
    assert.ok(key(1, "ArrowLeft", true));
    assert.ok(key(0, "Enter"));
    redraw();
    assert.equal(pattern.range.textContent, "0–4 mm");
    assert.equal(pattern.count.textContent, "3 pixels · 100.00%");
    assert.ok(bars().every(bar => bar.classList.contains("is-pattern-match")));
    assert.ok(key(0, "Escape"));
    assert.equal(key(0, "Escape"), false);
    assert.equal(pattern.action.hidden, true);
    assert.equal(requests.length, 3);
    view.setActive(false);
    view.inspectHistogram(second);
    assert.equal(pattern.canvas.width, 0);
    assert.equal(requests.length, 3);
    view.setActive(true);
    assert.equal(requests[3].sample, second.statistics);
    const other = view.summaryCards.get(second.key).pattern;
    other.checkbox.checked = false;
    other.checkbox.dispatchEvent(new Event("change"));
    assert.equal(requests[3].signal.aborted, true);
    assert.equal(other.panel.hidden, true);
    view.unbind();
});

test("the Statistics menu follows each raster, groups equal values, and copies the selected sample value", async t => {
    t.mock.timers.enable({apis: ["setTimeout"]});
    const doc = new FakeRasterControlDocument(), view = new RasterHistogramControlsView(doc);
    const writes = [];
    doc.defaultView.navigator = {clipboard:{writeText:async value => writes.push(value)}};
    const first = {key:"first", label:"Rain", automatic:true, state:"ready", counts:RASTER_STATISTICS.histogram.counts,
        statistics:RASTER_STATISTICS, style:DEFAULT_RASTER_STYLE, valueUnit:"mm"};
    const second = {...first, key:"second", label:"Other rain", statistics:{...RASTER_STATISTICS, sampleMean:3}};
    view.renderLayerHistograms([first], first.key);
    const card = view.summaryCards.get(first.key), menu = card.statisticsMenu;
    assert.equal(menu.root.parentElement, doc.querySelector("#histogram-header-statistics"));
    const targets = () => card.chart.querySelectorAll(".histogram-statistic-label");
    const mean = targets().find(target => target.getAttribute("data-statistic-label") === "mean");
    assert.match(mean.getAttribute("aria-label"), /5.4321 mm/);
    mean.isConnected = true;
    mean.getBoundingClientRect = () => ({left:20,top:22,bottom:42});
    mean.click();
    await Promise.resolve();
    assert.deepEqual(writes, ["5.432109876"]);
    assert.equal(menu.feedback.textContent, "Copied to clipboard");
    t.mock.timers.tick(1600);
    assert.equal(menu.feedback.popoverOpen, false);
    const check = menu.inputs.get("mean");
    check.checked = false;
    check.dispatchEvent(new Event("change"));
    assert.deepEqual(targets().map(target => target.getAttribute("data-statistic-label")), ["minimum","median","maximum"]);
    view.renderLayerHistograms([first,second], first.key);
    assert.equal(menu.root.parentElement, card.root);
    const other = view.summaryCards.get("second");
    view.inspectHistogram({...second, hidden: false});
    assert.equal(card.root.hidden, true);
    assert.equal(other.root.hidden, false);
    view.compare.click();
    assert.equal(card.root.hidden, false);
    assert.equal(other.root.hidden, false);
    assert.equal(view.left.value, second.key);
    assert.equal(view.right.value, first.key);
    view.inspectHistogram({...first, hidden: false});
    assert.equal(view.choices.hidden, false, "Changing the current layer keeps the comparison open");
    assert.deepEqual([view.left.value, view.right.value], [second.key, first.key]);
    view.compare.click();
    assert.equal(view.choices.hidden, true);
    assert.equal(other.root.hidden, true);
    assert.equal(menu.inputs.get("mean").checked, false, "The first layer keeps its own annotations");
    view.overview.click();
    view.inspectHistogram({...second, hidden: false});
    assert.equal(card.root.hidden, false, "The overview keeps all the sampled layers visible");
    assert.equal(other.root.hidden, false);
    assert.equal(other.statisticsMenu.inputs.get("mean").checked, true);
    assert.equal(other.chart.querySelectorAll(".histogram-statistic-label").length, 3);
    assert.ok(other.chart.querySelectorAll(".histogram-statistic-label").some(target => target.getAttribute("data-statistic-label") === "mean+median"));
    view.renderLayerHistograms([first], first.key);
    assert.equal(menu.root.parentElement, doc.querySelector("#histogram-header-statistics"));
    view.unbind();
    assert.equal(menu.root.parentElement, null);
});

test("zoom inputs debounce, repaint counted bins, and reject stale windows", async t => {
    t.mock.timers.enable({apis: ["setTimeout"]});
    const doc = new FakeRasterControlDocument(), view = new RasterHistogramControlsView(doc);
    const requests = [];
    view.bind({onLoadHistogramRange: (sample, range, signal) => new Promise(resolve => {
        requests.push({sample, range, signal, resolve});
    })});
    view.renderHistogram(RASTER_STATISTICS, DEFAULT_RASTER_STYLE);
    const editor = view.detailAxisControls, nav = editor.navigator;
    const [min, max] = nav.inputs;
    min.value = "2";
    min.dispatchEvent(new Event("input"));
    max.value = "5";
    max.dispatchEvent(new Event("input"));
    t.mock.timers.tick(199);
    assert.equal(requests.length, 0);
    t.mock.timers.tick(1);
    assert.deepEqual(requests[0].range, [2, 5]);
    const toggle = nav.root.children.find(child => child.textContent === "Zoom");
    assert.equal(nav.track.hidden, true);
    toggle.dispatchEvent(new Event("click"));
    assert.equal(nav.track.hidden, false);
    assert.equal(toggle.getAttribute("aria-expanded"), "true");
    assert.equal(toggle.getAttribute("aria-controls"), nav.track.id);
    toggle.dispatchEvent(new Event("click"));
    assert.equal(nav.track.hidden, true);
    assert.equal(toggle.getAttribute("aria-expanded"), "false");
    toggle.dispatchEvent(new Event("click"));
    assert.equal(nav.track.hidden, false);
    assert.deepEqual(nav.range, [2, 5]);
    assert.equal(requests[0].signal.aborted, false);
    assert.equal(requests[0].sample, RASTER_STATISTICS);
    max.value = "6";
    max.dispatchEvent(new Event("input"));
    assert.equal(requests[0].signal.aborted, true);
    assert.equal(max.value, "6");
    t.mock.timers.tick(200);
    const bins = {edges: Array.from({length: 65}, (_, i) => 2 + i / 16), counts: Array(64).fill(0)};
    bins.counts[32] = 2;
    requests[1].resolve(bins);
    await Promise.resolve();
    requests[0].resolve({edges: [2, 5], counts: [200]});
    await Promise.resolve();
    const bars = view.histogramChart.children.filter(node => node.classList.contains("raster-histogram-bar"));
    assert.equal(bars.length, 64);
    assert.match(bars[32].getAttribute("aria-label"), /0.03% of the valid sample \(2 pixels\)/);
    assert.equal(bars[32].style.fill, getRasterStyleColor(DEFAULT_RASTER_STYLE, 4 + 1 / 32));
    assert.equal(editor.binWidth.textContent, "64 bins · width 0.0625");
    assert.equal(editor.heightAxis.maximum, 0.05);
    assert.deepEqual(view.histogramChart.querySelectorAll(".histogram-statistic-label").map(target => target.getAttribute("data-statistic-label")),
        ["median","mean"]);
    assert.match(view.detailStatisticsMenu.inputs.get("maximum").getAttribute("aria-label"), /outside displayed range/);
    const key = new Event("keydown", {cancelable: true});
    Object.defineProperty(key, "key", {value: "End"});
    nav.grips.get("pan").dispatchEvent(key);
    t.mock.timers.tick(200);
    assert.deepEqual(requests[2].range, [26, 30]);
    requests[2].resolve({edges: bins.edges.map(edge => edge + 24), counts: Array(64).fill(0)});
    await Promise.resolve();
    assert.match(nav.status.textContent, /No sampled pixels/);
    nav.reset.dispatchEvent(new Event("click"));
    assert.deepEqual(nav.inputs.map(input => input.value), ["-10", "30"]);
    assert.equal(editor.binWidth.textContent, "64 bins · width 0.625");
    min.value = "3";
    min.dispatchEvent(new Event("input"));
    t.mock.timers.tick(200);
    view.clearHistogram();
    assert.equal(requests.at(-1).signal.aborted, true);
    requests.at(-1).resolve(bins);
    await Promise.resolve();
    assert.equal(view.histogramChart.children.length, 0);
    view.unbind();
});

test("integer zoom selects a single whole value and keeps the full sample denominator", async t => {
    t.mock.timers.enable({apis:["setTimeout"]});
    const view = new RasterHistogramControlsView(new FakeRasterControlDocument());
    const sample = {...RASTER_STATISTICS, sampleMinimum:-2, sampleMaximum:2, validSampleCount:100,
        histogram:{integerBinWidth:1, edges:[-2.5,-1.5,-0.5,0.5,1.5,2.5], counts:[10,0,40,20,30]}};
    const requests = [];
    view.bind({onLoadHistogramRange: async (_, range) => {
        requests.push(range);
        return {integerBinWidth:1, edges:[-0.5,0.5], counts:[40]};
    }});
    view.renderHistogram(sample, DEFAULT_RASTER_STYLE);
    const nav = view.detailAxisControls.navigator;
    assert.deepEqual(nav.inputs.map(input => input.value), ["-2","2"]);
    nav.inputs[0].value = "-0.5";
    nav.inputs[0].dispatchEvent(new Event("input"));
    assert.match(nav.status.textContent, /whole numbers/);
    for (const input of nav.inputs) {
        input.value = "0";
        input.dispatchEvent(new Event("input"));
    }
    t.mock.timers.tick(200);
    await Promise.resolve();
    assert.deepEqual(requests, [[0,0]]);
    const bar = view.histogramChart.children.find(child => child.classList.contains("raster-histogram-bar"));
    assert.match(bar.getAttribute("aria-label"), /40 pixels, 40.00%/);
    assert.equal(nav.track.style.getPropertyValue("--window-left"), "40%");
    assert.equal(nav.track.style.getPropertyValue("--window-right"), "40%");
    nav.reset.dispatchEvent(new Event("click"));
    assert.deepEqual(nav.inputs.map(input => input.value), ["-2","2"]);
    view.unbind();
});

test("overview labels fit compact panels and keep close full-range endpoints distinguishable", () => {
    const view = new RasterHistogramControlsView(new FakeRasterControlDocument());
    for (const [low, high, labels, shortLimits] of [
        [-0.0015827168247178197, 0.009182731493204832, ["-0.00158272", "Set range…", "0.00918273"], ["-0.001583", "0.009183"]],
        [1e20, 2e20, ["1E20", "Set range…", "2E20"], ["1E20", "2E20"]],
        [1.35468391234701, 1.35468391234912, ["1.35468391234701", "Set range…", "1.35468391234912"], ["1.35468391234701", "1.35468391234912"]],
    ]) {
        const edges = Array.from({length: 65}, (_, i) => low + (high - low) * i / 64);
        view.renderHistogram({...RASTER_STATISTICS, histogram: {edges, counts: RASTER_STATISTICS.histogram.counts}}, DEFAULT_RASTER_STYLE);
        const {root, inputs, limitReadouts} = view.detailAxisControls.navigator;
        const ticks = root.children[1].children;
        assert.deepEqual(limitReadouts.map(node => node.textContent), shortLimits);
        assert.deepEqual(inputs.map(input => Number(input.value.replaceAll(",", ""))), [low, high]);
        assert.deepEqual(ticks.map(tick => tick.textContent), labels);
        assert.ok(ticks[1].popoverTargetElement.contains(inputs[0]));
        assert.equal(Number(ticks[0].title.replaceAll(",", "")), low);
    }
    view.unbind();
});

test("replacing a card's source discards its pending recount even with identical full bins", async t => {
    t.mock.timers.enable({apis: ["setTimeout"]});
    const view = new RasterHistogramControlsView(new FakeRasterControlDocument());
    const requests = [];
    view.bind({onLoadHistogramRange: (sample, range, signal) => new Promise(resolve =>
        requests.push({sample, signal, resolve}))});
    const summary = {key: "layer", sourceKey: "first-observation", label: "Flow", automatic: true,
        state: "ready", counts: RASTER_STATISTICS.histogram.counts, statistics: RASTER_STATISTICS, style: DEFAULT_RASTER_STYLE};
    view.renderLayerHistograms([summary], "layer");
    const first = view.summaryCards.get("layer");
    first.axisControls.setValueWindow([0, 1]);
    t.mock.timers.tick(200);
    const replacement = structuredClone({...summary, sourceKey: "next-observation"});
    view.renderLayerHistograms([replacement], "layer");
    assert.equal(requests[0].signal.aborted, true);
    requests[0].resolve({edges: [0, 1], counts: [99]});
    await Promise.resolve();
    assert.equal(first.chart.children.length, 0);
    t.mock.timers.tick(200);
    assert.equal(requests[1].sample, replacement.statistics);
    view.unbind();
    assert.equal(requests[1].signal.aborted, true);
});

test("bar-height choices reveal rare bins above each chart with zoom immediately below", () => {
    const doc = new FakeRasterControlDocument(), view = new RasterHistogramControlsView(doc);
    const statistics = { ...RASTER_STATISTICS, validSampleCount: 10000,
        sampleMinimum: 0, sampleMaximum: 2.5, histogram: {edges: [0, 1, 2, 3, 4], counts: [9990, 9, 1, 0]} };
    const summary = { key: "first", label: "Flood depth", automatic: true, state: "ready",
        counts: statistics.histogram.counts, statistics, style: DEFAULT_RASTER_STYLE };
    view.renderLayerHistograms([summary, {...summary, key: "second", label: "Rainfall",
        statistics: RASTER_STATISTICS, counts: RASTER_STATISTICS.histogram.counts}], "first");
    const [first, second] = doc.querySelector("#raster-histogram-list").children;
    const toolbar = first.children.find(child => child.className === "histogram-chart-toolbar");
    const [sample, group] = toolbar.children;
    assert.equal(sample.className, "histogram-sample-count");
    assert.equal(group.className, "histogram-bar-height-scale");
    const chartIndex = first.children.indexOf(toolbar) + 1;
    assert.equal(first.children[chartIndex], first.querySelector("svg"));
    assert.equal(first.children[chartIndex + 1], view.summaryCards.get("first").axisControls.navigator.root);
    const [label, choices] = group.children;
    assert.equal(label.textContent, "Pixels (%)");
    assert.equal(choices.getAttribute("role"), "radiogroup");
    const [linear, log, auto] = choices.children.map(option => option.children[0]);
    assert.equal(auto.type, "radio");
    assert.equal(linear.name, auto.name);
    assert.notEqual(linear.name, view.summaryCards.get("second").axisControls.scaleInputs[0].name);
    const chart = first.querySelector("svg");
    const otherChart = second.querySelector("svg");
    const bars = () => chart.children.filter(child => child.classList.contains("raster-histogram-bar"));
    assert.match(chart.getAttribute("aria-label"), /Y scale: log/);
    assert.equal(auto.parentElement.children[1].textContent, "Auto (log)");
    assert.equal(auto.checked, true);
    assert.equal(log.checked, false);
    const automaticHeights = bars().map(bar => bar.getAttribute("height"));
    assert.ok(Number(automaticHeights[2]) > 10);
    assert.equal(Number(automaticHeights[3]), 0);
    linear.dispatchEvent(new Event("change"));
    assert.equal(auto.checked, false);
    const originalBars = bars();
    assert.ok(Number(originalBars[2].getAttribute("height")) < 1);
    assert.equal(linear.checked, true);
    log.focus();
    log.dispatchEvent(new Event("change"));
    assert.equal(log.checked, true);
    assert.equal(doc.activeElement, log);
    assert.ok(Number(bars()[2].getAttribute("height")) > 10);
    assert.equal(Number(bars()[3].getAttribute("height")), 0);
    for (const attr of ["x", "width", "aria-label"]) {
        assert.deepEqual(bars().map(bar => bar.getAttribute(attr)), originalBars.map(bar => bar.getAttribute(attr)));
    }
    assert.match(otherChart.getAttribute("aria-label"), /Y scale: linear/);
    linear.dispatchEvent(new Event("change"));
    assert.equal(linear.checked, true);
    assert.deepEqual(bars().map(bar => bar.getAttribute("height")), originalBars.map(bar => bar.getAttribute("height")));
    auto.dispatchEvent(new Event("change"));
    assert.deepEqual(bars().map(bar => bar.getAttribute("height")), automaticHeights);
    view.unbind();
});

test("Auto counts only nonempty bars shorter than two pixels on the rounded linear axis", () => {
    const view = new RasterHistogramControlsView(new FakeRasterControlDocument());
    for (const [counts, scale] of [
        [[600, 16, 16, 16, 352, 0, 0], "log"], // 1.856 pixels each with the rounded 100% ceiling.
        [[60, 1, 1, 38], "linear"], // Exactly half are short.
        [[113, 2, 1, 0], "linear"], // The second bar is exactly two pixels tall.
        [[100, 0, 0, 0], "linear"],
    ]) {
        const edges = Array.from({length: counts.length + 1}, (_, i) => i - 0.5);
        view.renderHistogram({...RASTER_STATISTICS, validSampleCount: counts.reduce((a, b) => a + b),
            histogram: {counts, edges, integerBinWidth: 1}}, DEFAULT_RASTER_STYLE);
        assert.equal(view.detailAxisControls.scaleInputs.find(button => button.value === "auto").parentElement.children[1].textContent,
            `Auto (${scale})`);
        assert.ok(view.histogramChart.getAttribute("aria-label").includes(`Y scale: ${scale}`));
    }
    view.unbind();
});

test("Auto follows zoomed bins and resets while a manual scale stays selected", async t => {
    t.mock.timers.enable({apis: ["setTimeout"]});
    const view = new RasterHistogramControlsView(new FakeRasterControlDocument());
    const sample = {...RASTER_STATISTICS, validSampleCount: 1000, sampleMinimum: 0, sampleMaximum: 3,
        histogram: {integerBinWidth: 1, edges: [-0.5, 0.5, 1.5, 2.5, 3.5], counts: [980, 0, 10, 10]}};
    view.bind({onLoadHistogramRange: async (_, [start]) => start === 1
        ? {integerBinWidth: 1, edges: [0.5, 1.5], counts: [0]}
        : {integerBinWidth: 1, edges: [1.5, 2.5, 3.5], counts: [10, 10]}});
    view.renderHistogram(sample, DEFAULT_RASTER_STYLE);
    const controls = view.detailAxisControls;
    const [linear, log, auto] = controls.scaleInputs;
    assert.equal(auto.parentElement.children[1].textContent, "Auto (log)");
    for (const range of [[2, 3], [1, 1]]) {
        controls.setValueWindow(range);
        t.mock.timers.tick(200);
        await Promise.resolve();
        assert.equal(auto.parentElement.children[1].textContent, "Auto (linear)");
        assert.match(view.histogramChart.getAttribute("aria-label"), /Y scale: linear/);
        controls.setValueWindow(null);
        assert.equal(auto.parentElement.children[1].textContent, "Auto (log)");
    }
    log.dispatchEvent(new Event("change"));
    controls.setValueWindow([2, 3]);
    t.mock.timers.tick(200);
    await Promise.resolve();
    assert.match(view.histogramChart.getAttribute("aria-label"), /Y scale: log/);
    linear.dispatchEvent(new Event("change"));
    controls.setValueWindow(null);
    assert.match(view.histogramChart.getAttribute("aria-label"), /Y scale: linear/);
    view.unbind();
});

test("another raster completing preserves a zoom edit and its focused controls", async () => {
    const doc = new FakeRasterControlDocument();
    const view = new RasterHistogramControlsView(doc);
    const first = { key: "first", label: "drought.tif",
        automatic: true, state: "ready", counts: RASTER_STATISTICS.histogram.counts,
        statistics: RASTER_STATISTICS, style: DEFAULT_RASTER_STYLE };
    const second = { ...first, key: "second", label: "rain.tif", state: "loading" };
    view.renderLayerHistograms([first, second], "first");
    const list = doc.querySelector("#raster-histogram-list");
    const card = list.children[0];
    const editor = view.summaryCards.get("first").axisControls;
    const maximum = editor.navigator.inputs[1];
    maximum.focus();
    maximum.value = "1";
    maximum.dispatchEvent(new Event("input"));
    view.renderLayerHistograms([structuredClone(first), { ...second, state: "ready" }], "first");
    assert.ok(list.children[0] === card);
    assert.equal(doc.activeElement, maximum);
    assert.equal(maximum.value, "1");
    assert.deepEqual(view.axisStates.get("first").range, [-10, 1]);
    view.unbind();
});

test("card reordering preserves action focus; removing the focused card moves focus and disables old actions", () => {
    const doc = new FakeRasterControlDocument();
    const view = new RasterHistogramControlsView(doc);
    const retried = [];
    view.bind({ onRetryHistogram: key => retried.push(key) });
    const first = { key: "first", label: "drought.tif",
        automatic: true, state: "error", canRetry: true, counts: null };
    const second = { ...first, key: "second", label: "rain.tif" };
    view.renderLayerHistograms([first, second], "first");
    const list = doc.querySelector("#raster-histogram-list");
    const firstCard = list.children[0];
    const secondCard = list.children[1];
    const retry = firstCard.children.at(-1).children[0];
    retry.focus();
    view.renderLayerHistograms([second, first], "first");
    assert.ok(list.children[0] === secondCard && list.children[1] === firstCard);
    assert.ok(doc.activeElement === retry);
    retry.dispatchEvent(new Event("click"));
    assert.deepEqual(retried, ["first"]);
    view.renderLayerHistograms([second], "second");
    assert.ok(doc.activeElement === secondCard);
    retry.dispatchEvent(new Event("click"));
    assert.deepEqual(retried, ["first"]);
    view.renderLayerHistograms([], null);
    assert.ok(doc.activeElement === view.histogramEmpty);
    assert.equal(view.histogramEmpty.hidden, false);
    assert.equal(list.children.length, 0);
    view.unbind();
    view.bind({ onRetryHistogram: key => retried.push(key) });
    view.renderLayerHistograms([first], "first");
    retry.dispatchEvent(new Event("click"));
    list.children[0].children.at(-1).children[0].dispatchEvent(new Event("click"));
    assert.deepEqual(retried, ["first", "first"]);
    view.unbind();
});

test("categorical expansion and focus survive another result, then continuous and legacy transitions clean up", () => {
    const doc = new FakeRasterControlDocument();
    const { ResizeObserver, instances } = createFakeResizeObservers();
    doc.defaultView = { ResizeObserver };
    const view = new RasterHistogramControlsView(doc);
    const first = { key: "land", label: "landcover.tif",
        automatic: true, state: "ready", counts: null,
        categorical: { validHectares: 15, nodataHectares: 0, sampledPixelCount: 15,
            rows: Array.from({ length: 15 }, (_, code) => ({ code, label: `Class ${code}`,
                hectares: 1, percentage: 100 / 15, color: "#ffffff", opacity: 1 })) } };
    const second = { key: "second", label: "rain.tif",
        automatic: true, state: "loading", counts: null };
    view.renderLayerHistograms([first, second], "land");
    const list = doc.querySelector("#raster-histogram-list");
    const card = list.children[0];
    const categoryChart = card.children[2];
    const toggle = categoryChart.children[2];
    toggle.dispatchEvent(new Event("click"));
    toggle.focus();
    view.renderLayerHistograms([structuredClone(first), { ...second, state: "error", canRetry: true }], "land");
    assert.ok(list.children[0] === card);
    assert.ok(doc.activeElement === toggle);
    assert.equal(toggle.getAttribute("aria-expanded"), "true");
    assert.equal(categoryChart.children[1].children.length, 15);
    const continuous = { ...first, categorical: null, statistics: RASTER_STATISTICS,
        style: DEFAULT_RASTER_STYLE, counts: RASTER_STATISTICS.histogram.counts };
    view.renderLayerHistograms([continuous], "land");
    assert.ok(view.summaryCards.get("land").axisControls);
    assert.equal(instances.length, 1);
    view.renderLayerHistograms([{ ...first, automatic: false }], "land");
    assert.equal(instances[0].disconnected, true);
    const legacyCard = view.summaryCards.get("land");
    assert.equal(legacyCard.axisControls, null);
    const restoredChart = legacyCard.root.children[1];
    assert.equal(restoredChart.className, "categorical-area-chart");
    assert.ok(!legacyCard.button.contains(restoredChart), "Category controls must not be nested inside a button");
    assert.equal(restoredChart.children[2].getAttribute("aria-expanded"), "true");
    view.unbind();
});

test("invalid zoom drafts survive unrelated updates and disposal disables the controls", async () => {
    const doc = new FakeRasterControlDocument();
    const view = new RasterHistogramControlsView(doc);
    const first = { key: "first", label: "drought.tif",
        automatic: true, state: "ready", counts: RASTER_STATISTICS.histogram.counts,
        statistics: RASTER_STATISTICS, style: DEFAULT_RASTER_STYLE };
    view.renderLayerHistograms([first], "first");
    const editor = view.summaryCards.get("first").axisControls;
    const maximum = editor.navigator.inputs[1];
    maximum.value = "-100";
    maximum.dispatchEvent(new Event("input"));
    const error = editor.navigator.status.textContent;
    assert.match(error, /Minimum must be below maximum/);
    view.renderLayerHistograms([first, { ...first, key: "second", state: "error" }], "first");
    assert.equal(view.summaryCards.get("first").axisControls, editor);
    assert.equal(maximum.value, "-100");
    assert.equal(editor.navigator.status.textContent, error);
    view.renderLayerHistograms([], null);
    assert.equal(editor.enabled, false);
    view.unbind();
    assert.equal(view.summaryCards.size, 0);
    assert.equal(view.axisStates.size, 0);
});

test("style changes repaint the chart without interrupting a zoom edit", async () => {
    const doc = new FakeRasterControlDocument();
    const { ResizeObserver, instances } = createFakeResizeObservers();
    doc.defaultView = { ResizeObserver };
    const view = new RasterHistogramControlsView(doc);
    const first = { key: "first", label: "drought.tif",
        automatic: true, state: "ready", counts: RASTER_STATISTICS.histogram.counts,
        statistics: RASTER_STATISTICS, style: DEFAULT_RASTER_STYLE };
    const second = { ...first, key: "second", label: "rain.tif" };
    view.renderLayerHistograms([first, second], "first");
    const card = view.summaryCards.get("first"), untouched = view.summaryCards.get("second");
    const chart = card.chart, editor = card.axisControls;
    const otherChartContents = [...untouched.chart.children];
    const maximum = editor.navigator.inputs[1];
    maximum.focus();
    maximum.value = "1";
    maximum.dispatchEvent(new Event("input"));
    const recolored = { ...first, style: { ...DEFAULT_RASTER_STYLE,
        minimumColor: "#000000", midpointColor: "#000000", maximumColor: "#000000" } };
    view.renderLayerHistograms([recolored, second], "first");
    assert.ok(view.summaryCards.get("first") === card);
    assert.ok(card.chart === chart && card.axisControls === editor);
    assert.equal(doc.activeElement, maximum);
    assert.equal(maximum.value, "1");
    const bars = chart.children.filter(child => child.classList.contains("raster-histogram-bar"));
    assert.ok(bars.length > 0 && bars.every(bar => bar.style.fill === "#000000"));
    assert.ok(view.summaryCards.get("second") === untouched);
    assert.ok(untouched.chart.children.every((child, index) => child === otherChartContents[index]));
    editor.scaleInputs[1].dispatchEvent(new Event("change"));
    assert.match(chart.getAttribute("aria-label"), /Y scale: log/);
    assert.deepEqual(chart.children.filter(child => child.classList.contains("raster-histogram-bar"))
        .map(bar => bar.style.fill), bars.map(() => "#000000"), "Later axis edits use the latest colors");
    view.renderLayerHistograms([second], "second");
    assert.equal(editor.enabled, false);
    assert.equal(chart.children.length, 0);
    assert.ok(instances.filter(observer => observer.target === chart).every(observer => observer.disconnected));
    view.unbind();
});

test("changed sample, units and retry state refresh only that card", () => {
    const doc = new FakeRasterControlDocument();
    const view = new RasterHistogramControlsView(doc);
    const retries = [];
    view.bind({ onRetryHistogram: key => retries.push(key) });
    const first = { key: "first", label: "drought.tif",
        automatic: true, state: "ready", counts: RASTER_STATISTICS.histogram.counts,
        statistics: RASTER_STATISTICS, style: DEFAULT_RASTER_STYLE };
    const second = { ...first, key: "second", label: "rain.tif" };
    view.renderLayerHistograms([first, second], "first");
    const untouched = view.summaryCards.get("second");
    let previous = view.summaryCards.get("first");
    for (const change of [
        { label: "Renamed raster" },
        { valueUnit: "mm" },
        { statistics: { ...RASTER_STATISTICS, validSampleCount: RASTER_STATISTICS.validSampleCount - 1 } },
        { state: "error", errorMessage: "Try again", canRetry: true },
    ]) {
        view.renderLayerHistograms([{ ...first, ...change }, second], "first");
        assert.ok(view.summaryCards.get("second") === untouched);
        const current = view.summaryCards.get("first");
        assert.ok(current !== previous);
        assert.equal(previous.axisControls?.enabled, previous.axisControls ? false : undefined);
        previous = current;
    }
    const retry = previous.root.children.at(-1).children.at(-1);
    retry.dispatchEvent(new Event("click"));
    assert.deepEqual(retries, ["first"]);
    view.renderLayerHistograms([first, second], "first");
    retry.dispatchEvent(new Event("click"));
    assert.deepEqual(retries, ["first"]);
    assert.throws(() => view.renderLayerHistograms([first, first], "first"), /keys must be unique/);
    assert.ok(view.summaryCards.get("second") === untouched);
    view.unbind();
});


test("each histogram inspects percentiles immediately and keeps controls through recoloring and pending data", () => {
    const doc = new FakeRasterControlDocument(), view = new RasterHistogramControlsView(doc);
    const received = [];
    view.bind({ onHistogramPercentiles: (key, settings) => received.push({ key, settings }) });
    const settings = { lower: 5, middle: 50, upper: 95, rescale: false };
    const first = { key: "first", label: "Temperature",
        automatic: true, state: "ready", counts: RASTER_STATISTICS.histogram.counts,
        statistics: RASTER_STATISTICS, style: DEFAULT_RASTER_STYLE,
        percentileSettings: settings, canRescale: true, percentileMessage: "" };
    const second = { ...first, key: "second" };
    view.renderLayerHistograms([first, second], "first");
    const card = view.summaryCards.get("first"), other = view.summaryCards.get("second");
    const chartIndex = card.root.children.indexOf(card.chart);
    assert.equal(card.root.children[chartIndex - 1].className, "histogram-chart-toolbar");
    assert.equal(card.root.children[chartIndex + 1], card.axisControls.navigator.root);
    assert.equal(card.root.children[chartIndex + 2].tagName.toLowerCase(), "fieldset");
    assert.equal(card.root.children[chartIndex + 2], card.percentileControls.root);
    assert.equal(card.root.children[0].textContent, first.label);
    const input = card.percentileControls.bar.inputs.lower;
    input.focus();
    input.value = "20";
    input.dispatchEvent(new Event("input"));
    assert.match(card.chart.getAttribute("aria-label"), /Low 20%/);
    assert.deepEqual(received, [{ key: "first", settings: { ...settings, lower: 20 } }]);
    assert.equal(other.percentileControls.bar.inputs.lower.value, "5");
    assert.equal(card.style, DEFAULT_RASTER_STYLE, "Inspection leaves committed colors alone");

    card.percentileControls.rescaleInput.checked = true;
    card.percentileControls.rescaleInput.dispatchEvent(new Event("change"));
    const applied = { ...first, percentileSettings: received.at(-1).settings,
        style: { ...DEFAULT_RASTER_STYLE, minimumColor: "#000000" } };
    view.renderLayerHistograms([applied, second], "first");
    assert.equal(view.summaryCards.get("first"), card);
    assert.equal(card.percentileControls.bar.inputs.lower, input);
    assert.equal(doc.activeElement, input);
    assert.equal(input.value, "20");
    assert.equal(card.percentileControls.markers[0].color, "#000000");
    assert.equal(view.summaryCards.get("second"), other);

    const oldControls = card.percentileControls;
    view.renderLayerHistograms([{ ...applied, state: "loading", statistics: null, counts: null,
        canRescale: false, percentileMessage: "Updating this histogram…" }, second], "first");
    const pending = view.summaryCards.get("first");
    assert.equal(pending.chart, null);
    assert.ok(pending.root.children.includes(pending.percentileControls.root), "Percentiles stay visible during resampling");
    assert.equal(pending.percentileControls.bar.inputs.lower.disabled, true);
    assert.equal(pending.percentileControls.rescaleInput.checked, true);
    assert.equal(pending.percentileControls.rescaleInput.disabled, false);
    const before = received.length;
    oldControls.bar.inputs.lower.dispatchEvent(new Event("input"));
    assert.equal(received.length, before, "Replaced controls detach their listeners");
    pending.percentileControls.rescaleInput.checked = false;
    pending.percentileControls.rescaleInput.dispatchEvent(new Event("change"));
    assert.deepEqual(received.at(-1), { key: "first", settings: { ...settings, lower: 20, rescale: false } });
    view.renderLayerHistograms([first, second], "second");
    for (const entry of view.summaryCards.values()) {
        assert.ok(entry.root.children.includes(entry.percentileControls.root));
    }
    view.renderLayerHistograms([{ ...first, label: "Renamed" }, second], "first");
    const renamed = view.summaryCards.get("first");
    assert.ok(renamed.root.children.includes(renamed.percentileControls.root));
    view.unbind();
});

test("cutoff drafts keep focus and direction through missing results, filtered charts and reset", () => {
    const doc = new FakeRasterControlDocument(), view = new RasterHistogramControlsView(doc);
    const received = [];
    view.bind({onHistogramFilter: (key, choice) => received.push({key, ...choice})});
    const layer = {key: "a", label: "Rainfall", valueUnit: "mm", automatic: true, state: "ready",
        statistics: RASTER_STATISTICS, counts: RASTER_STATISTICS.histogram.counts, style: DEFAULT_RASTER_STYLE,
        percentileSettings: {lower: 5, middle: 50, upper: 95, rescale: false}, canRescale: true, percentileMessage: ""};
    view.renderLayerHistograms([layer], layer.key);
    const card = view.summaryCards.get(layer.key), controls = card.percentileControls;
    const [all, nonzero, minimum, maximum] = controls.filterInputs;
    assert.ok(card.root.children.indexOf(controls.filterRow) < card.root.children.indexOf(card.toolbar));
    assert.equal(all.checked, true);
    assert.equal(controls.threshold.hidden, true);
    assert.deepEqual(controls.filterInputs.map(input => input.parentElement.children[1].textContent),
        ["All", "Nonzero", "At least", "At most"]);
    nonzero.dispatchEvent(new Event("change"));
    assert.deepEqual(received.at(-1), {key: "a", mode: "nonzero", cutoff: ""});
    minimum.dispatchEvent(new Event("change"));
    assert.deepEqual(received.at(-1), {key: "a", mode: "below", cutoff: ""});
    view.renderLayerHistograms([{...layer, filter: {...received.at(-1), total: 100000, included: null},
        statistics: null, counts: null, canRescale: false, percentileMessage: "Enter a cutoff."}], layer.key);
    assert.equal(controls.threshold.hidden, false);
    assert.equal(controls.cutoff.getAttribute("aria-label"), "Minimum included (mm) for Rainfall");
    controls.cutoff.focus();
    controls.cutoff.value = "1.25";
    controls.cutoff.dispatchEvent(new Event("change"));
    assert.deepEqual(received.at(-1), {key: "a", mode: "below", cutoff: "1.25"});
    const filter = {...received.at(-1), total: 100000, included: 0};
    view.renderLayerHistograms([{...layer, filter, statistics: null, counts: null,
        canRescale: false, percentileMessage: "No sampled pixels match."}], layer.key);
    assert.equal(doc.activeElement, controls.cutoff);
    assert.equal(card.chart, null);
    assert.equal(controls.bar.inputs.middle.disabled, true);
    assert.equal(controls.status.textContent, "No sampled pixels match.");
    maximum.dispatchEvent(new Event("change"));
    assert.deepEqual(received.at(-1), {key: "a", mode: "above", cutoff: "1.25"});
    view.renderLayerHistograms([{...layer, filter: {...filter, mode: "above", included: 862}}], layer.key);
    assert.equal(view.summaryCards.get(layer.key).percentileControls, controls);
    assert.equal(controls.cutoff.getAttribute("aria-label"), "Maximum included (mm) for Rainfall");
    assert.match(controls.count.textContent, /862 of .* pixels \(0[.,]862%\)/);
    assert.equal(controls.bar.inputs.middle.disabled, false);
    assert.ok(card.chart);
    all.dispatchEvent(new Event("change"));
    assert.deepEqual(received.at(-1), {key: "a", mode: "all", cutoff: ""});
    view.unbind();
});

test("detached histogram percentile inspection works without a rendering target and survives redraw", () => {
    const doc = new FakeRasterControlDocument(), view = new RasterHistogramControlsView(doc);
    const received = [];
    view.bind({ onHistogramPercentiles: (key, settings) => received.push({ key, settings }) });
    const context = { key: "catalog-temperature", settings: { lower: 5, middle: 50, upper: 95, rescale: false },
        canRescale: false, message: "Add this raster to the map to rescale its colors." };
    view.renderHistogram(RASTER_STATISTICS, DEFAULT_RASTER_STYLE, "Temperature (K)", context);
    const controls = view.detailPercentileControls, axes = view.detailAxisControls;
    assert.equal(controls.rescaleInput.disabled, true);
    assert.equal(controls.bar.inputs.lower.disabled, false);
    controls.bar.inputs.lower.focus();
    controls.bar.inputs.lower.value = "15";
    controls.bar.inputs.lower.dispatchEvent(new Event("input"));
    assert.equal(received[0].key, "catalog-temperature");
    assert.equal(received[0].settings.rescale, false);
    assert.match(doc.querySelector("#raster-histogram-chart").getAttribute("aria-label"), /Low 15%/);
    view.renderHistogram(RASTER_STATISTICS, { ...DEFAULT_RASTER_STYLE, maximumColor: "#000000" },
        "Temperature (K)", { ...context, settings: received[0].settings });
    assert.equal(view.detailPercentileControls, controls);
    assert.equal(view.detailAxisControls, axes);
    assert.equal(doc.activeElement, controls.bar.inputs.lower);
    assert.equal(controls.markers[2].color, "#000000");
    view.clearHistogram();
    controls.bar.inputs.lower.dispatchEvent(new Event("input"));
    assert.equal(received.length, 1);
    assert.equal(view.detailPercentileControls, null);
    view.unbind();
});

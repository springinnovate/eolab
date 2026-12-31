import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { MapInspectionController } from "../src/map-inspection-controller.js";
import { readLocalVectorInput } from "../src/model-vector-sources.js";
import { HistogramAreaPicker } from "../src/histogram-area-picker.js";
import { isCanonicalWgs84Position } from "../src/raster/geometry.js";
import { RasterSamplingAreaControlsView } from "../src/raster/sampling-area-controls-view.js";
import { FakeRasterControlDocument } from "../test-support/raster/fake-controls-document.js";

/**
 * Build a retained map surface with focus and lifecycle spies.
 * @param {(doc: FakeRasterControlDocument) => void} [configureDocument] Optional layout setup.
 * @return {Object} Controller and its document elements.
 */
function fixture(configureDocument = () => {}) {
    const doc = new FakeRasterControlDocument();
    const events = new EventTarget();
    doc.addEventListener = events.addEventListener.bind(events);
    doc.removeEventListener = events.removeEventListener.bind(events);
    doc.dispatchEvent = events.dispatchEvent.bind(events);
    const root = doc.querySelector("#map-inspection");
    const histogram = doc.querySelector("#map-histogram-panel");
    const filter = doc.querySelector("#vector-filter-panel");
    const feature = doc.querySelector("#vector-feature-inspector");
    const vectorTimeSeries = doc.querySelector("#vector-time-series");
    const vectorFeatureProfile = doc.querySelector("#vector-feature-profile");
    doc.querySelector("#map-inspection-context").hidden = true;
    doc.querySelector("#catalog-item-inspector").hidden = true;
    doc.querySelector("#models-panel").hidden = true;
    doc.querySelector("#planning-panel").hidden = true;
    doc.querySelector("#settings-panel").hidden = true;
    doc.querySelector("#annotations-panel").hidden = true;
    doc.querySelector("#raster-series").hidden = true;
    histogram.hidden = filter.hidden = feature.hidden =
        vectorTimeSeries.hidden = vectorFeatureProfile.hidden = true;
    const close = doc.querySelector("#close-map-histogram");
    const calls = [];
    const presentationOrder = [];
    root.showPopover = () => { calls.push("show"); presentationOrder.push("dock-open"); };
    root.hidePopover = () => { calls.push("hide"); };
    const toolbar = doc.querySelector("#map-tools-toolbar");
    toolbar.getBoundingClientRect = () => ({ height: toolbar.hidden ? 0 : 44 });
    const toolActions = doc.querySelector("#workspace-tool-actions");
    const mapToolsButton = doc.querySelector("#map-tool-chooser");
    const markup = readFileSync(new URL("../index.html", import.meta.url), "utf8");
    doc.mountOpenViews(markup, "map-inspection-tabs");
    configureDocument(doc);
    const toolRequests = [];
    const layouts = [];
    const controller = new MapInspectionController({
        onToolRequest: () => toolRequests.push("show"),
        documentContext: doc, onLayoutChange: layout => layouts.push(layout),
    });
    doc.querySelector("#open-raster-series-dock").addEventListener("click", () => controller.showRasterSeries());
    return {
        layouts, toolRequests,
        toolActions, mapToolsButton, toolbar,
        doc,
        histogram,
        filter,
        feature,
        vectorTimeSeries,
        vectorFeatureProfile,
        panels: doc.querySelector("#map-inspection-panels"),
        root,
        minimizeButton: doc.querySelector("#toggle-map-inspection-dock"),
        expandButton: doc.querySelector("#open-map-tools"),
        featureTab: doc.querySelector("#map-inspection-tab-feature"),
        timeSeriesTab: doc.querySelector("#map-inspection-tab-time-series"),
        featureProfileTab: doc.querySelector("#map-inspection-tab-feature-profile"),
        histogramTab: doc.querySelector("#map-click-histogram"),
        filterTab: doc.querySelector("#map-inspection-tab-filter"),
        close,
        calls,
        controller,
        map: doc.querySelector("#map"),
    };
}

test("Choose a tool is the initial home and survives background results, page visits and hiding", () => {
    const h = fixture();
    assert.equal(h.controller.activeTool, "home");
    assert.equal(h.toolActions.hidden, false);
    assert.deepEqual(h.calls, ["show"]);
    h.controller.showHistogram(2, {activate: false});
    assert.equal(h.controller.activeTool, "home");
    h.controller.showPointInspection();
    assert.equal(h.controller.activeTool, "point");
    assert.equal(h.doc.querySelector("#point-inspection-page").hidden, false);
    assert.equal(h.feature.hidden, true);
    assert.equal(h.toolActions.hidden, true);
    h.mapToolsButton.dispatchEvent(new Event("click"));
    assert.equal(h.controller.activeTool, "home");
    assert.equal(h.doc.querySelector("#point-inspection-page").hidden, true);
    assert.equal(h.toolActions.hidden, false);
    h.minimizeButton.dispatchEvent(new Event("click"));
    assert.equal(h.expandButton.hidden, true);
    h.mapToolsButton.click();
    assert.equal(h.toolActions.hidden, false);
    h.controller.showHistogram();
    h.minimizeButton.click();
    assert.equal(h.doc.querySelector("#folded-tool-name").textContent, "Raster histogram");
    h.expandButton.click();
    assert.equal(h.controller.activeTool, "histogram");
    h.controller.destroy();
});

test("the Pan shortcut follows the visible sampler heading and returns to the directory", () => {
    const h = fixture(doc => {
        for (const id of ["workspace-tool-actions", "point-inspection-page", "lasso-task-page",
            "histogram-placement-page", "map-histogram-panel"]) {
            const heading = doc.createElement("div");
            heading.setAttribute("class", "sampler-heading");
            doc.querySelector("#" + id).append(heading);
        }
    });
    const pan = h.doc.querySelector("#sampler-pan");
    assert.ok(h.toolActions.contains(pan));
    h.controller.showPointInspection();
    assert.ok(h.doc.querySelector("#point-inspection-page").contains(pan));
    h.controller.showLasso();
    assert.ok(h.doc.querySelector("#lasso-task-page").contains(pan));
    h.controller.inspectAreaHistogram(false);
    assert.ok(h.doc.querySelector("#histogram-placement-page").contains(pan));
    h.controller.showHistogram();
    assert.ok(h.histogram.contains(pan));
    h.controller.showPanMap();
    assert.ok(h.toolActions.contains(pan));
    h.controller.destroy();
});

test("Settings opens from Tools, restores the prior tool on close, and returns keyboard focus", () => {
    const h = fixture();
    h.controller.showFilter("Land cover");
    const panel = h.doc.querySelector("#settings-panel");
    const open = h.doc.querySelector("#open-settings");
    const close = h.doc.querySelector("#close-settings");
    open.dispatchEvent(new Event("click"));
    assert.equal(h.root.getAttribute("aria-label"), "Settings");
    assert.equal(panel.getAttribute("data-map-inspection-active"), "true");
    assert.equal(h.doc.activeElement, panel);
    close.dispatchEvent(new Event("click"));
    assert.equal(panel.hidden, true);
    assert.equal(h.controller.activeTool, "filter");
    assert.equal(h.doc.activeElement, h.mapToolsButton);
    open.dispatchEvent(new Event("click"));
    const escape = Object.assign(new Event("keydown", {cancelable: true}), {key: "Escape"});
    h.doc.dispatchEvent(escape);
    assert.equal(escape.defaultPrevented, true);
    assert.equal(panel.hidden, true);
    assert.equal(h.doc.activeElement, h.mapToolsButton);
    h.controller.destroy();
    open.dispatchEvent(new Event("click"));
    assert.equal(panel.hidden, true);
});

test("statistics menu action remains enabled in every panel state", () => {
    const h = fixture();
    for (const update of [() => {}, () => h.controller.showHistogram(),
        () => h.minimizeButton.dispatchEvent(new Event("click")),
        () => h.controller.closeHistogram()]) {
        update();
        const action = h.doc.querySelector("#open-raster-series");
        assert.equal(action.hidden, false);
        assert.equal(action.disabled, false);
    }
    h.controller.destroy();
});

test("Features opens before a click and retains Lasso context through unrelated raster clicks", () => {
    const h = fixture();
    h.controller.showModels();
    h.controller.showPointInspection();
    assert.equal(h.controller.activeTool, "point");
    assert.equal(h.feature.hidden, true);
    h.doc.querySelector("#open-features").dispatchEvent(new Event("click"));
    assert.equal(h.controller.activeTool, "feature");
    assert.equal(h.featureTab.disabled, false);
    h.controller.setClickResult("feature", {state: "ready", message: "117 selected features", position: null});
    h.controller.setFeatureResultCount(117);
    h.controller.beginMapClick({lng: 12, lat: 24});
    assert.equal(h.featureTab.parentElement.children.at(-1).textContent, "Selected features");
    assert.equal(h.featureTab.textContent, "Features · 117");
    h.controller.hideFeatureInspector();
    h.doc.querySelector("#open-features").dispatchEvent(new Event("click"));
    assert.equal(h.featureTab.textContent, "Features · 117");
    assert.equal(h.featureTab.parentElement.children.at(-1).textContent, "Selected features");
    h.controller.destroy();
});

test("explicit destination cues restart without stealing focus or reacting to passive updates", t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const h = fixture();
    const root = h.doc.querySelector("#map-inspection");
    h.map.focus();
    h.controller.highlightActiveTool();
    assert.equal(root.classList.contains("is-tool-highlighted"), false);

    for (const open of [
        () => h.controller.showFilter("Resistance"),
        () => h.controller.showHistogram(2), // Active paired-raster styles.
        () => h.controller.showAnnotations(),
    ]) {
        open();
        assert.equal(root.classList.contains("is-tool-highlighted"), false,
            "opening a panel alone does not imply a shortcut cue");
        h.controller.highlightActiveTool();
        assert.equal(root.classList.contains("is-tool-highlighted"), true);
        t.mock.timers.tick(700);
        open();
        h.controller.highlightActiveTool();
        t.mock.timers.tick(200);
        assert.equal(root.classList.contains("is-tool-highlighted"), true,
            "the previous expiry must not end the repeated cue");
        t.mock.timers.tick(700);
        assert.equal(root.classList.contains("is-tool-highlighted"), false);
        assert.equal(h.doc.activeElement, h.map, "cue presentation does not move focus");
    }

    h.controller.showFilter("Resistance");
    h.controller.highlightActiveTool();
    t.mock.timers.tick(500);
    h.controller.updateFilterName("Renamed resistance");
    t.mock.timers.tick(400);
    assert.equal(root.classList.contains("is-tool-highlighted"), false,
        "renaming the source does not restart attention");
    h.controller.destroy();
});

test("destination cues clear when their presentation closes, minimizes, switches or is destroyed", t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const h = fixture();
    const root = h.doc.querySelector("#map-inspection");
    for (const dismiss of [
        () => h.controller.hideFilter(),
        () => h.minimizeButton.dispatchEvent(new Event("click")),
        () => h.controller.showAnnotations(),
        () => h.controller.destroy(),
    ]) {
        h.controller.showFilter("Resistance");
        h.controller.highlightActiveTool();
        assert.equal(root.classList.contains("is-tool-highlighted"), true);
        dismiss();
        assert.equal(root.classList.contains("is-tool-highlighted"), false);
        t.mock.timers.tick(900);
        assert.equal(root.classList.contains("is-tool-highlighted"), false);
    }
});

test("Tools replaces the empty folded panel and search opens and dismisses the directory", () => {
    const h = fixture();
    const input = h.doc.querySelector("#find-tool");
    h.minimizeButton.dispatchEvent(new Event("click"));
    assert.equal(h.toolbar.hidden, true);
    assert.equal(h.expandButton.hidden, true);
    assert.equal(h.doc.activeElement, h.mapToolsButton);
    input.focus();
    input.dispatchEvent(new Event("focus"));
    assert.equal(h.toolbar.hidden, false);
    assert.equal(h.panels.hidden, true);
    assert.equal(h.doc.activeElement, input);
    assert.equal(h.mapToolsButton.getAttribute("aria-expanded"), "true");
    h.doc.dispatchEvent(Object.assign(new Event("keydown", {cancelable: true}), {key: "Escape"}));
    assert.equal(h.doc.activeElement, h.mapToolsButton);
    assert.equal(h.toolActions.hidden, true);
    h.mapToolsButton.click();
    assert.equal(h.doc.activeElement, input);
    h.mapToolsButton.click();
    assert.equal(h.toolActions.hidden, true);
    assert.equal(h.expandButton.hidden, true);
    h.controller.destroy();
});

test("Find a tool offers first-use Data tools results alongside matching commands and renamed setups", async t => {
    const h = fixture();
    t.after(() => h.controller.destroy());
    const input = h.doc.querySelector("#find-tool"), match = h.doc.querySelector("#open-matching-data-tools");
    const status = h.doc.querySelector("#no-matching-tools"), title = h.doc.querySelector("#matching-data-tools-name");
    const settings = h.doc.querySelector("#open-settings"), resume = h.doc.querySelector("#resume-model-setup");
    settings.textContent = "Settings";
    resume.hidden = true;
    h.toolActions.querySelectorAll = () => [settings, resume];
    const opened = [];
    h.controller.setDataToolSearch(async query => ["calculator", "Raster calculator"].includes(query)
        ? ["Raster calculator"] : [], query => opened.push(query));
    for (const query of ["calculator", "Raster calculator"]) {
        input.value = query;
        input.dispatchEvent(new Event("input"));
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(status.hidden, true);
        assert.equal(match.hidden, false);
        assert.equal(title.textContent, "Raster calculator");
        assert.equal(settings.classList.contains("outside-search"), true);
        match.click();
        resume.hidden = false;
        resume.textContent = "Resume tool setup · Forest changes";
    }
    assert.deepEqual(opened, ["calculator", "Raster calculator"]);
    for (const [query, command] of [["settings", settings], ["forest", resume]]) {
        input.value = query;
        await h.controller.filterCommands();
        assert.equal(command.classList.contains("outside-search"), false);
        assert.equal(status.hidden, true);
        assert.equal(match.hidden, true);
    }
    assert.deepEqual(h.toolRequests, []);
});

test("Find a tool ignores superseded results and distinguishes failed discovery from no matches", async t => {
    const h = fixture();
    t.after(() => h.controller.destroy());
    const input = h.doc.querySelector("#find-tool"), match = h.doc.querySelector("#open-matching-data-tools");
    const status = h.doc.querySelector("#no-matching-tools");
    const pending = Promise.withResolvers();
    h.controller.setDataToolSearch(async query => {
        if (query === "earlier") return pending.promise;
        if (query === "offline") throw new Error("Service unavailable");
        return query === "raster" ? ["Raster calculator", "Clip a raster"] : [];
    }, assert.fail);
    input.value = "earlier";
    const search = h.controller.filterCommands();
    assert.doesNotMatch(status.textContent, /No matching tools/);
    input.value = "nothing installed";
    await h.controller.filterCommands();
    pending.resolve(["Late tool"]);
    await search;
    assert.equal(status.hidden, false);
    assert.equal(status.textContent, "No matching tools");
    assert.equal(match.hidden, true);
    input.value = "offline";
    await h.controller.filterCommands();
    assert.equal(status.hidden, false);
    assert.match(status.textContent, /Data tools/);
    input.value = "raster";
    await h.controller.filterCommands();
    assert.equal(h.doc.querySelector("#matching-data-tools-name").textContent, "2 matching tools");
    assert.equal(match.hidden, false);
    h.controller.showToolActions();
    assert.equal(match.hidden, true);
});

test("Choose a tool focuses a command directly without opening a submenu", () => {
    const h = fixture(), action = h.doc.createElement("button");
    h.toolActions.querySelector = () => action;
    h.controller.showFilter("Watersheds");
    h.controller.showToolActions("#toggle-map-legend");
    assert.equal(h.doc.activeElement, action);
    assert.equal(h.controller.activeTool, "home");
    assert.equal(h.filter.hidden, false);
    h.controller.destroy();
});

test("automatic presentation does not move focus and close retains results", () => {
    const h = fixture();
    const chart = h.doc.createElement();
    chart.textContent = "Sampled drought distribution";
    h.histogram.append(chart);
    h.map.focus();
    h.controller.showHistogram();
    h.controller.showHistogram();
    assert.deepEqual(h.calls, ["show"]);
    assert.equal(h.doc.activeElement, h.map);
    assert.equal(h.histogram.hidden, false);

    h.close.dispatchEvent(new Event("click"));
    assert.equal(h.histogram.hidden, true);
    assert.equal(h.doc.activeElement, h.map);
    assert.deepEqual(h.calls, ["show"]);

    h.controller.showHistogram();
    assert.equal(h.histogram.children.at(-1), chart);
    assert.equal(chart.textContent, "Sampled drought distribution");
    assert.deepEqual(h.calls, ["show"]);
    h.controller.destroy();
});

test("task headers retain their own source and scope while clicks and peer contexts change", () => {
    const h = fixture();
    const context = h.doc.querySelector("#map-inspection-context");
    const histogramContext = { source: "6 raster layers", scope: "200 km map sample" };
    h.controller.setToolContext("histogram", histogramContext);
    histogramContext.scope = "Mutated caller state";
    assert.equal(h.controller.activeTool, "home", "context does not open its page");
    h.controller.showFilter("GEA South Africa");
    h.map.focus();
    h.controller.beginMapClick({ lat: 37.5, lng: 14 });
    h.controller.setClickResult("histogram", { state: "ready" });
    assert.equal(h.root.getAttribute("aria-label"), "Filter");
    assert.equal(context.textContent, "GEA South Africa");
    assert.match(h.featureTab.parentElement.children.at(-1).textContent, /37\.5000, 14\.0000/);
    assert.equal(h.doc.activeElement, h.map);
    h.controller.updateFilterName("South Africa renamed");
    assert.equal(context.textContent, "South Africa renamed");
    h.controller.showFilter("WWF Biomes");
    assert.equal(h.root.getAttribute("aria-label"), "Filter");
    assert.equal(context.textContent, "WWF Biomes");
    h.controller.setToolContext("raster-series", { source: "GEA Italy", scope: "Whole raster" });
    h.controller.showRasterSeries();
    h.controller.setToolContext("histogram", { source: "6 raster layers", scope: "New map sample" });
    assert.equal(h.root.getAttribute("aria-label"), "Raster statistics");
    assert.equal(context.textContent, "GEA Italy · Whole raster");
    h.controller.beginMapClick({ lat: 40, lng: 20 });
    assert.equal(h.root.getAttribute("aria-label"), "Raster statistics");
    assert.equal(context.textContent, "GEA Italy · Whole raster");
    h.minimizeButton.dispatchEvent(new Event("click"));
    assert.equal(h.root.getAttribute("aria-label"), "Raster statistics");
    assert.equal(context.textContent, "GEA Italy · Whole raster");
    h.controller.showHistogram();
    assert.equal(h.root.getAttribute("aria-label"), "Raster histogram");
    assert.equal(context.textContent, "6 raster layers · New map sample");
    h.controller.showFeatureInspector();
    assert.match(context.textContent, /Point · 40\.0000, 20\.0000/);
    h.controller.destroy();
    assert.equal(h.doc.querySelector("#open-raster-series").hidden, false);
});

test("raster task actions are available before a result and Open views retains the chosen result", () => {
    const h = fixture();
    h.controller.showFilter("Countries");
    const retained = h.doc.querySelector("#open-raster-series-dock");
    for (const action of ["task-inspect-histogram", "open-raster-series"]) {
        assert.equal(h.doc.querySelector(`#${action}`).hidden, false);
    }
    assert.equal(retained.parentElement.hidden, true);
    h.controller.setToolContext("raster-series", {source: "Resistance", scope: "Whole raster"});
    h.map.focus();
    h.controller.showRasterSeries();
    assert.equal(h.doc.activeElement, h.map);
    assert.equal(retained.parentElement.hidden, false);
    assert.equal(h.controller.activeTool, "raster-series");
    assert.equal(h.doc.querySelector("#raster-series").getAttribute("aria-labelledby"), retained.id);
    assert.equal(h.doc.querySelector("#map-inspection-context").textContent, "Resistance · Whole raster");

    h.minimizeButton.dispatchEvent(new Event("click"));
    assert.equal(h.panels.hidden, true);
    h.expandButton.dispatchEvent(new Event("click"));
    assert.equal(h.panels.hidden, false);
    assert.equal(h.controller.activeTool, "raster-series");
    h.controller.hideRasterSeries();
    assert.equal(h.controller.activeTool, "filter");
    assert.equal(retained.parentElement.hidden, true);
    assert.equal(h.doc.querySelector("#open-raster-series").disabled, false);
    h.controller.destroy();
});

test("context validates its presentation boundary and vector identities clear without moving focus", () => {
    const h = fixture();
    for (const invalid of [{ source: 3, scope: "" }, { source: "Layer" }, "Layer"]) {
        assert.throws(() => h.controller.setToolContext("raster-series", invalid), TypeError);
    }
    assert.throws(() => h.controller.setToolContext("unknown", null), RangeError);
    h.controller.showVectorTimeSeries();
    h.map.focus();
    h.controller.setVectorTimeSeriesIdentity({ label: "Temperature", title: "Climate zones · Temperature" });
    assert.equal(h.doc.querySelector("#map-inspection-context").textContent,
        "Climate zones · Temperature · Selected features");
    assert.equal(h.doc.querySelector("#map-inspection-context").hidden, true, "the vector panel already identifies the plotted features");
    assert.equal(h.doc.activeElement, h.map);
    h.controller.setVectorTimeSeriesIdentity(null);
    assert.equal(h.doc.querySelector("#map-inspection-context").hidden, true);
    h.controller.destroy();
});

test("compact Features navigation preserves progress, errors and unread results without stealing focus", () => {
    const h = fixture();
    h.controller.showHistogram();
    h.map.focus();
    h.controller.beginMapClick({ lat: 37.5, lng: 14 });
    h.controller.showFeatureInspector({ activate: false });
    h.controller.setClickResult("feature", { state: "loading", message: "Inspecting point" });
    const status = h.doc.querySelector("#map-click-feature-status");
    assert.equal(h.featureTab.hidden, false);
    assert.equal(h.featureTab.getAttribute("data-loading"), "true");
    assert.equal(status.hidden, true, "background progress is indicated in its compact navigation");
    h.controller.setClickResult("feature", { state: "error", message: "Point inspection failed" });
    assert.equal(status.hidden, true, "the histogram page keeps feature errors in their own result");
    assert.match(status.textContent, /Point inspection failed.*New results/);
    assert.equal(h.controller.activeTool, "histogram");
    assert.equal(h.doc.activeElement, h.map);
    h.controller.setFeatureResultCount(3);
    h.controller.setClickResult("feature", { state: "ready", message: "3 features found" });
    assert.equal(status.hidden, true, "routine completed feedback does not repeat the count");
    assert.equal(h.featureTab.textContent, "Features · 3");
    assert.equal(h.featureTab.getAttribute("data-unread"), "true");
    h.featureTab.dispatchEvent(new Event("click"));
    assert.equal(h.controller.activeTool, "feature");
    assert.equal(h.featureTab.getAttribute("data-unread"), "false");
    h.controller.showRasterSeries();
    assert.equal(h.featureTab.hidden, false);
    h.minimizeButton.dispatchEvent(new Event("click"));
    assert.notEqual(h.controller.activeTool, "feature");
    assert.equal(h.doc.activeElement, h.expandButton);
    h.controller.destroy();
});

test("map-click summaries retain the chosen panel and expose unseen peer results", () => {
    const h = fixture();
    const activity = [];
    h.controller.subscribeClickResultActivity(active => activity.push(active));
    h.controller.showHistogram();
    h.map.focus();
    h.controller.beginMapClick({lat: 22, lng: 78});
    h.controller.showHistogram(null, {activate: false});
    h.controller.showFeatureInspector({activate: false});
    h.controller.setClickResult("histogram", {state: "loading"});
    h.controller.keepVisibleClickResultReadable();
    h.controller.setClickResult("histogram", {state: "ready"});
    h.controller.beginMapClick({lat: 23, lng: 79});
    h.controller.setClickResult("histogram", {state: "loading"});
    h.controller.keepVisibleClickResultReadable();
    assert.deepEqual(activity, [false, true], "consecutive samples keep the same result readable");
    h.controller.setClickResult("feature", {state: "ready", message: "3 features returned", position: {lat: 22, lng: 78}});
    assert.equal(h.featureTab.parentElement.children.at(-1).textContent, "Point · 22.0000, 78.0000");
    assert.equal(h.controller.activeTool, "histogram");
    assert.equal(h.doc.activeElement, h.map);
    assert.equal(h.doc.querySelector("#map-inspection-tab-feature").getAttribute("data-unread"), "true");
    assert.equal(h.histogram.getAttribute("data-inspection-loading"), "true");
    h.doc.querySelector("#map-inspection-tab-feature").dispatchEvent(new Event("click"));
    assert.equal(h.controller.activeTool, "feature");
    assert.equal(h.doc.querySelector("#map-inspection-tab-feature").getAttribute("data-unread"), "false");
    h.controller.setClickResult("histogram", {state: "ready"});
    assert.deepEqual(activity, [false, true, false], "a late histogram cannot activate the Features tab");
    assert.equal(h.controller.activeTool, "feature");
    assert.equal(h.histogramTab.getAttribute("data-unread"), "true");
    h.controller.beginMapClick({lat: 24, lng: 80});
    h.controller.showHistogram(null, {activate: false});
    h.controller.showFeatureInspector({activate: false});
    h.controller.setClickResult("feature", {state: "loading", message: "Inspecting features"});
    h.controller.keepVisibleClickResultReadable();
    const replay = [];
    const unsubscribe = h.controller.subscribeClickResultActivity(active => replay.push(active));
    h.minimizeButton.dispatchEvent(new Event("click"));
    h.controller.beginMapClick({lat: 24, lng: 80});
    h.controller.keepVisibleClickResultReadable();
    h.controller.setClickResult("feature", {state: "ready", message: "One feature"});
    h.expandButton.dispatchEvent(new Event("click"));
    assert.deepEqual(replay, [true, false], "minimizing releases the result until the next explicit sample");
    unsubscribe();
    h.controller.beginMapClick({lat: 24, lng: 80});
    h.controller.keepVisibleClickResultReadable();
    assert.equal(h.controller.activeTool, "feature");
    assert.equal(h.histogramTab.getAttribute("data-unread"), "false");
    assert.match(h.doc.querySelector("#map-inspection-context").textContent, /24\.0000, 80\.0000/);
    h.controller.destroy();
    assert.deepEqual(activity, [false, true, false, true, false, true, false]);
    assert.deepEqual(replay, [true, false]);
});

test("raster buttons stay stable beside point results and other retained tools", () => {
    const h = fixture();
    const tabs = h.doc.querySelector("#map-inspection-tabs");
    const raster = h.doc.querySelector("#map-click-histogram");
    const feature = h.doc.querySelector("#map-inspection-tab-feature");
    h.controller.showHistogram();
    h.controller.showFeatureInspector({activate: false});
    assert.equal(h.root.getAttribute("aria-label"), "Raster histogram");
    assert.equal(h.histogramTab.hidden, false);
    h.controller.beginMapClick({lat: 22, lng: 78});
    h.controller.setClickResult("histogram", {state: "ready"});
    h.controller.setClickResult("feature", {state: "ready", message: "One feature"});
    assert.equal(h.histogramTab.hidden, false);
    assert.equal(h.featureTab.hidden, false);
    assert.equal(tabs.hidden, false);
    assert.equal(h.controller.activeTool, "histogram");
    assert.notEqual(h.controller.activeTool, "feature");
    h.controller.showFilter("Countries");
    h.controller.showRasterSeries();
    raster.dispatchEvent(new Event("click"));
    assert.equal(tabs.hidden, false);
    assert.equal(raster.parentElement.hidden, false);
    assert.equal(h.filterTab.parentElement.hidden, false);
    h.filterTab.dispatchEvent(new Event("click"));
    assert.notEqual(h.controller.activeTool, "histogram");
    feature.dispatchEvent(new Event("click"));
    assert.equal(h.controller.activeTool, "feature");
    h.minimizeButton.dispatchEvent(new Event("click"));
    assert.equal(h.toolbar.hidden, true);
    assert.equal(h.doc.querySelector("#map-inspection").getAttribute("data-minimized"), "true");
    h.expandButton.dispatchEvent(new Event("click"));
    assert.equal(h.controller.activeTool, "feature");
    h.controller.setClickResult("histogram", null);
    assert.equal(h.histogramTab.hidden, false, "retained histogram remains reachable without a click card");
    h.controller.destroy();
});

test("distributions remain reachable before a click and after empty or failed area results", () => {
    const h = fixture();
    const button = h.doc.querySelector("#map-click-histogram");
    h.controller.showFilter("Countries");
    h.controller.setToolContext("histogram", { source: "Visible rasters", scope: "Whole raster" });
    h.controller.showHistogram();
    assert.equal(h.controller.activeTool, "histogram");
    assert.equal(h.controller.hasClick, false, "opening a view does not fabricate a map click");
    assert.equal(h.featureTab.disabled, false);
    for (const state of ["empty", "error", "invalidated"]) {
        h.controller.showFilter("Countries");
        h.controller.setClickResult("histogram", { state });
        assert.equal(button.disabled, false);
        button.dispatchEvent(new Event("click"));
        assert.equal(h.controller.activeTool, "histogram");
        assert.equal(h.doc.querySelector("#map-inspection-context").textContent, "Visible rasters · Whole raster");
        assert.equal(h.featureTab.disabled, false);
    }
    h.controller.destroy();
});

test("Open views lists a named workspace inspection without replacing the histogram or reopening the dock", t => {
    const h = fixture();
    t.after(() => h.controller.destroy());
    h.controller.showHistogram();
    const details = h.doc.querySelector("#map-inspection-tab-details");
    h.controller.setDetailsTitle("Canopy");
    assert.equal(h.controller.activeTool, "histogram");
    assert.equal(details.textContent, "Canopy");
    assert.equal(h.doc.querySelector("#open-panels-count").textContent, "2");
    const requests = h.toolRequests.length;
    h.doc.querySelector("#expand-inspection").click();
    assert.equal(h.toolRequests.length, requests + 1, "expansion makes room for the histogram");
    h.minimizeButton.click();
    h.controller.setDetailsTitle("Renamed");
    assert.equal(details.textContent, "Renamed");
    assert.equal(h.controller.minimized, true);
    h.controller.setDetailsTitle(null);
    assert.ok(details.hidden);
    assert.equal(h.doc.querySelector("#open-panels-count").textContent, "1");
    assert.equal(h.controller.activeTool, "histogram");
});

test("Open views lists only opened work and restores the original layer editor", t => {
    const h = fixture();
    t.after(() => h.controller.destroy());
    const retained = h.doc.querySelector("#retained-map-tasks");
    assert.equal(retained.hidden, true);
    const toggle = h.doc.querySelector("#open-panels");
    const popup = h.doc.querySelector("#open-panels-list");
    const count = h.doc.querySelector("#open-panels-count");
    h.controller.showFilter("Iowa land cover");
    h.controller.showHistogram();
    h.controller.showHistogram();
    assert.equal(count.textContent, "2", "Reopening the histogram keeps a single panel");
    assert.equal(toggle.getAttribute("aria-label"), "Open views (2)");
    assert.equal(h.doc.querySelector("#histogram-open").hidden, false);
    assert.equal(popup.hidden, true);
    toggle.click();
    assert.equal(toggle.getAttribute("aria-expanded"), "true");
    assert.equal(h.doc.activeElement, h.histogramTab);
    assert.equal(h.histogramTab.getAttribute("aria-current"), "page");
    const escape = Object.assign(new Event("keydown", {cancelable: true}), {key: "Escape"});
    h.doc.dispatchEvent(escape);
    assert.equal(popup.hidden, true);
    assert.equal(h.doc.activeElement, toggle);
    assert.equal(h.controller.activeTool, "histogram");
    h.controller.setToolPage("models", {key: "runs", label: "Runs", available: () => true, restore: () => {}}, null);
    h.controller.showModels();
    const model = h.doc.querySelector("#map-inspection-tab-models");
    assert.equal(retained.hidden, false);
    assert.equal(model.hidden, true, "View runs is a destination");
    assert.equal(count.textContent, "2");
    assert.equal(h.controller.activeTool, "models");
    h.controller.showToolActions();
    h.controller.showAnnotations();
    h.doc.querySelector("#map-task-back").click();
    assert.equal(h.controller.activeTool, "models", "Back from Polygons restores the tool in one step through Choose a tool");
    assert.equal(h.histogramTab.parentElement.hidden, false);
    assert.equal(h.featureTab.parentElement.hidden, true);
    assert.equal(h.filterTab.getAttribute("aria-label"), "Filter Iowa land cover");
    h.filterTab.click();
    assert.equal(h.filter.getAttribute("aria-hidden"), "false");
    assert.notEqual(h.controller.activeTool, "models");
    assert.equal(h.controller.activeTool, "filter");
    h.controller.updateFilterName("Land cover");
    assert.equal(h.filterTab.getAttribute("aria-label"), "Filter Land cover");
    h.controller.hideModels();
    assert.equal(model.parentElement.hidden, true);
    assert.equal(h.controller.activeTool, "filter");
});

test("empty and failed streams remain understandable without opening unavailable results", () => {
    const h = fixture();
    h.controller.beginMapClick({lat: 0, lng: 0});
    h.controller.setClickResult("histogram", null);
    h.controller.setClickResult("feature", {state: "empty", message: "No features at this click"});
    assert.equal(h.doc.querySelector("#map-click-histogram").hidden, true);
    assert.equal(h.doc.querySelector("#task-inspect-histogram").disabled, false);
    assert.equal(h.doc.querySelector("#map-inspection-tab-feature").disabled, false);
    assert.equal(h.controller.activeTool, "home");
    assert.deepEqual(h.calls, ["show"]);
    h.controller.setClickResult("feature", {state: "error", message: "Inspection unavailable"});
    h.doc.querySelector("#open-features").click();
    assert.equal(h.controller.activeTool, "feature");
    h.controller.showRasterSeries();
    h.controller.beginMapClick({lat: 1, lng: 1});
    h.controller.showFeatureInspector({activate:false});
    h.controller.showHistogram(null, {activate:false});
    assert.equal(h.controller.activeTool, "raster-series");
    h.minimizeButton.dispatchEvent(new Event("click"));
    assert.equal(h.doc.querySelector("#map-inspection").getAttribute("data-minimized"), "true");
    h.controller.destroy();
});

test("launching a floating command returns to the task behind the directory", () => {
    const {doc, controller} = fixture();
    const ask = doc.querySelector("#open-ask-eolab");
    ask.addEventListener("click", () => controller.returnFromDirectory());
    ask.click();
    assert.equal(controller.activeTool, "home", "Ask is independent of the task pages");
    const heat = doc.querySelector("#open-heat-map");
    heat.click();
    controller.closeHeatMapPage();
    ask.click();
    assert.equal(controller.activeTool, "home", "Ask must not reopen the exited cutoff editor");
    controller.showHistogram(1);
    controller.showToolActions();
    ask.click();
    assert.equal(controller.activeTool, "histogram");
    assert.equal(doc.querySelector("#map-histogram-panel").hidden, false);
    controller.showPointInspection();
    controller.showToolActions();
    ask.click();
    assert.equal(controller.activeTool, "point");
    doc.querySelector("#map-task-back").click();
    assert.equal(controller.activeTool, "histogram");
    controller.showPointInspection();
    controller.showToolActions();
    heat.click();
    assert.equal(doc.querySelector("#map-tool-chooser").hidden, true, "Only Exit heat map can leave cutoffs");
    assert.equal(doc.querySelector("#find-tool").hidden, true);
    assert.equal(doc.querySelector("#heat-map-exit-hint").hidden, false);
    assert.equal(doc.querySelector("#retained-map-tasks").hidden, true);
    assert.equal(doc.querySelector("#map-task-back").hidden, true);
    assert.equal(doc.querySelector("#map-tools-toolbar").hidden, true);
    doc.querySelector("#map-task-back").click();
    controller.showToolActions();
    controller.showPointInspection();
    assert.equal(controller.activeTool, "heat-map");
    doc.querySelector("#toggle-map-inspection-dock").click();
    controller.showHistogram();
    assert.equal(controller.minimized, true, "A late result cannot reopen another panel");
    assert.equal(controller.activeTool, "heat-map");
    heat.click();
    assert.equal(doc.querySelector("#heat-map-page").hidden, false);
    controller.closeHeatMapPage();
    assert.equal(controller.activeTool, "home");
    assert.equal(doc.querySelector("#heat-map-exit-hint").hidden, true);
    assert.equal(doc.querySelector("#retained-map-tasks").hidden, false);
    assert.equal(doc.querySelector("#map-tools-toolbar").hidden, false);
    ask.click();
    assert.equal(controller.activeTool, "point", "Exit preserves the preceding task");
    doc.querySelector("#map-task-back").click();
    assert.equal(controller.activeTool, "histogram", "Back skips the closed editor in earlier history");
    controller.destroy();
});

test("Back consumes the last ten distinct visits and ignores directory detours, background results and hiding", () => {
    const h = fixture(), back = h.doc.querySelector("#map-task-back");
    const pages = ["point", "lasso", "vector-statistics"];
    const open = [() => h.controller.showPointInspection(), () => h.controller.showLasso(),
        () => h.doc.querySelector("#open-vector-statistics").click()];
    assert.equal(back.hidden, true);
    for (let i = 0; i < 13; i++) {
        h.controller.showToolActions();
        open[i % 3]();
        open[i % 3]();
        h.controller.showHistogram(null, {activate: false});
    }
    h.minimizeButton.click();
    h.expandButton.click();
    for (let i = 11; i >= 2; i--) {
        assert.equal(back.hidden, false);
        back.click();
        assert.equal(h.controller.activeTool, pages[i % 3]);
    }
    assert.equal(back.hidden, true, "The oldest two visits have fallen off the stack");
    h.controller.showToolActions();
    assert.equal(back.hidden, false);
    back.click();
    assert.equal(h.controller.activeTool, pages[2]);
    assert.equal(back.hidden, true);
    h.controller.destroy();
});

test("Back restores the previous pointer, skips unavailable modes and never reopens closed work", () => {
    const h = fixture(), back = h.doc.querySelector("#map-task-back");
    let mode = "pixel", lassoAllowed = true;
    h.controller.bindMapModeHistory({current: () => mode, available: value => value !== "lasso" || lassoAllowed,
        restore: value => { mode = value; }});
    h.controller.showPointInspection();
    h.controller.showToolActions();
    h.controller.inspectAreaHistogram(false);
    mode = "box";
    h.controller.showHistogram();
    h.controller.showToolActions();
    h.controller.showLasso();
    mode = "lasso";
    h.controller.showAnnotations();
    h.controller.showModels();
    h.controller.hideAnnotations();
    lassoAllowed = false;
    h.controller.refreshBackButton();
    back.click();
    assert.equal(h.controller.activeTool, "histogram");
    assert.equal(mode, "box");
    back.click();
    assert.equal(h.controller.activeTool, "point");
    assert.equal(mode, "pixel");
    assert.equal(back.hidden, true, "Placing a square and its result are one task");
    h.controller.showToolActions();
    h.controller.showPanMap();
    mode = "pan";
    h.controller.showModels();
    back.click();
    assert.equal(h.controller.activeTool, "pan");
    assert.equal(h.doc.activeElement, h.map);
    back.click();
    assert.equal(h.controller.activeTool, "point");
    lassoAllowed = true;
    h.controller.showLasso();
    mode = "lasso";
    h.controller.showModels();
    h.controller.showAnnotations();
    lassoAllowed = false;
    mode = "pan";
    back.click();
    assert.equal(h.controller.activeTool, "models", "An unavailable pointer must not hide an otherwise usable tool");
    assert.equal(mode, "pan");
    h.controller.destroy();
});

test("Back reopens the retained statistics panel and explicit Close returns to its histogram", () => {
    const h = fixture();
    h.controller.showHistogram();
    h.controller.showRasterSeries();
    const statistics = h.doc.querySelector("#raster-series");
    assert.equal(statistics.getAttribute("data-map-inspection-active"), "true");
    assert.equal(h.histogram.hidden, false);
    assert.equal(h.histogram.contains(h.close), false, "the close action lives in Open views");
    h.histogramTab.dispatchEvent(new Event("click"));
    assert.equal(statistics.getAttribute("aria-hidden"), "true");
    assert.equal(h.histogram.getAttribute("data-map-inspection-active"), "true");
    h.doc.querySelector("#map-task-back").click();
    assert.equal(statistics.getAttribute("data-map-inspection-active"), "true");
    h.controller.hideRasterSeries();
    assert.equal(statistics.hidden, true);
    assert.equal(h.histogram.getAttribute("data-map-inspection-active"), "true");
    h.controller.destroy();
});

test("a hidden dock pauses Raster statistics and restores only the retained, unminimized tool", () => {
    let notifyResize;
    let width = 360;
    const h = fixture(doc => {
        doc.querySelector("#map-inspection").getBoundingClientRect = () => ({width});
        doc.defaultView.ResizeObserver = class {
            /** @param {ResizeObserverCallback} callback Capture changes to the dock's layout. */
            constructor(callback) { notifyResize = callback; }
            /** @return {void} Layout changes are delivered explicitly. */
            observe() {}
            /** @return {void} No native observations to release. */
            disconnect() {}
        };
    });
    const activity = [];
    h.controller.subscribeActiveTool(tool => activity.push(tool));
    h.controller.showRasterSeries();
    width = 0;
    notifyResize();
    assert.deepEqual(activity, ["home", "raster-series", null], "Add data must pause new calculations");
    assert.equal(h.controller.activeTool, "raster-series");
    assert.equal(h.doc.querySelector("#raster-series").hidden, false, "the sample stays open");
    const late = [];
    h.controller.subscribeActiveTool(tool => late.push(tool));
    notifyResize();
    width = 480;
    notifyResize();
    assert.deepEqual(late, [null, "raster-series"]);
    h.minimizeButton.click();
    width = 0;
    notifyResize();
    width = 360;
    notifyResize();
    assert.deepEqual(late, [null, "raster-series", null], "closing Catalog respects Hide panel");
    h.controller.destroy();
});

test("a histogram link reveals the same plot without reactivating its selection or overriding Hide panel", () => {
    const h = fixture();
    let width = 360;
    h.root.getBoundingClientRect = () => ({width});
    h.controller.onToolRequest = () => { width = 360; };
    const visible = [], linked = [];
    h.controller.subscribeActiveTool(tool => visible.push(tool));
    h.controller.subscribeActiveTool(tool => linked.push(tool), {includeHidden: true});
    h.controller.showHistogram(2);
    width = 0;
    h.controller.syncVisibility();
    h.controller.revealSelectedTool();
    assert.deepEqual(visible, ["home", "histogram", null, "histogram"]);
    assert.deepEqual(linked, ["home", "histogram"], "keep the existing button and its keyboard focus");
    h.minimizeButton.click();
    width = 0;
    h.controller.revealSelectedTool();
    assert.equal(width, 0);
    assert.equal(linked.at(-1), null);
    h.controller.destroy();
});

test("active-tool subscriptions report expanded presentation, support detachment, and clear on destroy", () => {
    const h = fixture(); const changes = [];
    const unsubscribe = h.controller.subscribeActiveTool(tool => changes.push(tool));
    h.controller.showRasterSeries();
    h.controller.showHistogram(1, {activate:false});
    h.controller.showFeatureInspector({activate:false});
    assert.deepEqual(changes, ["home", "raster-series"]);
    h.minimizeButton.dispatchEvent(new Event("click"));
    assert.equal(h.root.getAttribute("aria-label"), "Raster statistics");
    h.expandButton.dispatchEvent(new Event("click"));
    assert.equal(h.root.getAttribute("aria-label"), "Raster statistics");
    h.histogramTab.dispatchEvent(new Event("click"));
    assert.deepEqual(changes, ["home", "raster-series", null, "raster-series", "histogram"]);
    unsubscribe(); h.controller.showRasterSeries();
    assert.equal(changes.at(-1), "histogram");
    const final = []; h.controller.subscribeActiveTool(tool => final.push(tool));
    h.controller.destroy(); assert.deepEqual(final, ["raster-series", null]);
});

test("layout reports follow dock transitions, not repeated result updates", () => {
    const h = fixture();
    assert.deepEqual(h.layouts, [{ open: true, expanded: true, wide: false, tall: false, toolbarHeight: 44 }]);
    h.controller.beginMapClick({ lat: 0, lng: 0 });
    h.controller.setClickResult("feature", { state: "empty", message: "No features" });
    assert.deepEqual(h.layouts.at(-1), { open: true, expanded: true, wide: false, tall: false, toolbarHeight: 44 });
    h.controller.showHistogram();
    assert.deepEqual(h.layouts.at(-1), { open: true, expanded: true, wide: false, tall: true, toolbarHeight: 44 });
    const count = h.layouts.length;
    for (let i = 0; i < 25; i++) {
        h.controller.showHistogram(i, { activate: false });
        h.controller.setClickResult("histogram", { state: "loading" });
    }
    assert.equal(h.layouts.length, count, "result content does not change shell layout");
    h.controller.showVectorTimeSeries();
    assert.deepEqual(h.layouts.at(-1), { open: true, expanded: true, wide: true, tall: false, toolbarHeight: 44 });
    h.minimizeButton.dispatchEvent(new Event("click"));
    assert.deepEqual(h.layouts.at(-1), { open: true, expanded: false, wide: true, tall: false, toolbarHeight: 0 });
    h.expandButton.dispatchEvent(new Event("click"));
    assert.deepEqual(h.layouts.at(-1), { open: true, expanded: true, wide: true, tall: false, toolbarHeight: 44 });
    h.controller.hideVectorTimeSeries();
    assert.equal(h.controller.activeTool, "histogram");
    assert.deepEqual(h.layouts.at(-1), { open: true, expanded: true, wide: false, tall: true, toolbarHeight: 44 });
    h.controller.closeHistogram();
    assert.deepEqual(h.layouts.at(-1), { open: true, expanded: true, wide: false, tall: false, toolbarHeight: 44 });
    h.controller.destroy();
    assert.deepEqual(h.layouts.at(-1), { open: false, expanded: false, wide: false, tall: false, toolbarHeight: 44 });
});

test("toolbar reflow reports its height and positions the open task panel", () => {
    let notifyResize;
    let height = 44;
    const h = fixture(doc => {
        doc.querySelector("#map-tools-toolbar").getBoundingClientRect = () => ({ height });
        doc.defaultView.ResizeObserver = class {
            /** Capture native geometry notifications.
             * @param {ResizeObserverCallback} callback Geometry callback.
             */
            constructor(callback) { notifyResize = callback; }
            /** Accept each observed presentation element.
             * @param {Element} _element Observed element. @return {void}
             */
            observe(_element) {}
            /** Release the test observer. @return {void} */
            disconnect() {}
        };
    });
    const rootStyle = h.doc.querySelector("#map-inspection").style;
    assert.deepEqual(h.layouts.at(-1), {open: true, expanded: true, wide: false, tall: false, toolbarHeight: 44});
    const count = h.layouts.length;
    height = 119.5;
    notifyResize();
    assert.equal(h.layouts.length, count + 1);
    assert.deepEqual(h.layouts.at(-1), {open: true, expanded: true, wide: false, tall: false, toolbarHeight: 120});
    assert.equal(rootStyle.getPropertyValue("--map-tools-height"), "120px");
    assert.deepEqual(h.calls, ["show"], "filter geometry leaves the directory in place");
    notifyResize();
    assert.equal(h.layouts.length, count + 1, "unchanged filter geometry does not rewrite layout");
    height = 44;
    notifyResize();
    assert.equal(rootStyle.getPropertyValue("--map-tools-height"), "44px");
    assert.equal(h.layouts.length, count + 2);
    assert.equal(h.layouts.at(-1).toolbarHeight, 44);
    h.controller.destroy();
});

test("toolbar reflow reports its height without losing retained tools", () => {
    let notifyResize;
    const observed = [];
    let disconnected = false;
    let height = 48;
    const h = fixture(doc => {
        const toolbar = doc.querySelector("#map-tools-toolbar");
        toolbar.getBoundingClientRect = () => ({ height: toolbar.hidden ? 0 : height });
        doc.defaultView.ResizeObserver = class {
            /** Capture the native resize callback for deterministic delivery.
             * @param {ResizeObserverCallback} callback Geometry notification.
             */
            constructor(callback) { notifyResize = callback; }
            /** Record each owned presentation element.
             * @param {Element} element Observed dock, toolbar or Tools popover.
             * @return {void}
             */
            observe(element) { observed.push(element); }
            /** Record lifecycle cleanup. @return {void} */
            disconnect() { disconnected = true; }
        };
    });
    for (const element of [h.doc.querySelector("#map-inspection"), h.toolActions, h.toolbar]) {
        assert.ok(observed.includes(element));
    }
    const rootStyle = h.doc.querySelector("#map-inspection").style;
    assert.equal(rootStyle.getPropertyValue("--map-tools-height"), "48px");
    h.controller.showHistogram();
    h.controller.showFilter("Countries");
    h.minimizeButton.dispatchEvent(new Event("click"));
    assert.equal(h.layouts.at(-1).expanded, false);
    const count = h.layouts.length;
    notifyResize();
    assert.equal(h.layouts.length, count);
    height = 72.25;
    notifyResize();
    assert.equal(h.layouts.length, count, "the collapsed toolbar occupies no space");
    assert.equal(rootStyle.getPropertyValue("--map-tools-height"), "0px");
    assert.equal(h.histogram.hidden, false);
    assert.equal(h.filter.hidden, false);
    assert.equal(h.controller.activeTool, "filter");
    h.expandButton.dispatchEvent(new Event("click"));
    assert.equal(h.layouts.at(-1).expanded, true);
    assert.equal(h.layouts.at(-1).toolbarHeight, 73);
    const expandedCount = h.layouts.length;
    height = 96;
    notifyResize();
    assert.equal(h.layouts.length, expandedCount + 1);
    assert.equal(h.layouts.at(-1).toolbarHeight, 96);
    assert.equal(rootStyle.getPropertyValue("--map-tools-height"), "96px");
    h.controller.destroy();
    assert.equal(disconnected, true);
    assert.equal(h.layouts.at(-1).open, false);
});

test("Raster statistics keeps the open Filter button reachable without showing its context", () => {
    const h = fixture();
    const label = "Long raster name with assessment year and administrative region.tif";
    h.controller.showFilter(label);
    h.controller.showRasterSeries();
    assert.equal(h.filterTab.hidden, false);
    assert.equal(h.doc.querySelector("#map-inspection-tabs").hidden, false);
    assert.equal(h.root.getAttribute("aria-label"), "Raster statistics");
    assert.equal(h.doc.querySelector("#map-inspection-context").hidden, true);
    assert.equal(h.filter.hidden, false, "the inactive editor stays open");

    const renamed = `${label} renamed`;
    h.controller.updateFilterName(renamed);
    assert.equal(h.filterTab.hidden, false);
    assert.equal(h.controller.activeTool, "raster-series");
    h.controller.hideRasterSeries();
    assert.equal(h.controller.activeTool, "filter");
    assert.equal(h.filterTab.hidden, false);
    assert.equal(h.filterTab.textContent, "Filter");
    assert.equal(h.filterTab.getAttribute("aria-label"), `Filter ${renamed}`);
    h.controller.showRasterSeries();
    h.controller.showFilter(renamed);
    assert.equal(h.filter.getAttribute("data-map-inspection-active"), "true");
    assert.equal(h.doc.querySelector("#map-inspection-context").textContent, renamed);
    h.controller.destroy();
});

test("histogram and filter have independent visibility on one persistent surface", () => {
    const h = fixture();
    h.controller.showFilter("Coastal resistance.tif");
    assert.equal(h.filter.getAttribute("data-map-inspection-active"), "true");
    assert.equal(h.controller.activeTool, "filter");
    assert.equal(h.filterTab.textContent, "Filter");
    assert.equal(h.filterTab.getAttribute("aria-label"), "Filter Coastal resistance.tif");
    assert.equal(h.filterTab.title, "Filter Coastal resistance.tif");
    h.controller.showHistogram(2);
    assert.equal(h.filter.hidden, false);
    assert.equal(h.histogram.hidden, false);
    assert.equal(h.filter.getAttribute("data-map-inspection-active"), "false");
    assert.equal(h.histogram.getAttribute("data-map-inspection-active"), "true");
    assert.equal(h.filterTab.hidden, false);
    assert.equal(h.histogramTab.hidden, false);
    assert.equal(h.histogramTab.textContent, "Raster histogram");
    assert.equal(h.histogramTab.title, "2 raster results");
    h.controller.closeHistogram();
    assert.equal(h.filter.hidden, false);
    assert.equal(h.filter.getAttribute("data-map-inspection-active"), "true");
    assert.deepEqual(h.calls, ["show"]);
    h.controller.showHistogram();
    h.controller.hideFilter();
    assert.equal(h.histogram.hidden, false);
    assert.deepEqual(h.calls, ["show"]);
    h.controller.destroy();
    assert.deepEqual(h.calls, ["show", "hide"]);
});

test("automatic histogram cleanup retains features and current focus", () => {
    const h = fixture();
    h.controller.showFeatureInspector();
    h.controller.showHistogram(1);
    h.featureTab.focus();

    h.controller.closeHistogram(false);

    assert.equal(h.histogram.hidden, true);
    assert.equal(h.histogramTab.hidden, true);
    assert.notEqual(h.controller.activeTool, "histogram");
    assert.equal(h.feature.hidden, false);
    assert.equal(h.feature.getAttribute("data-map-inspection-active"), "true");
    assert.equal(h.doc.activeElement, h.featureTab);
    assert.deepEqual(h.calls, ["show"]);
    h.controller.destroy();
});

test("combined map results prefer counted features and retain filter context", () => {
    const h = fixture();
    h.controller.showFilter("Parcels");
    h.controller.showHistogram(1);
    h.controller.showFeatureInspector();
    h.controller.setFeatureResultCount(0, {loading: true});
    assert.equal(h.featureTab.textContent, "Features…");
    assert.equal(h.featureTab.title, "Inspecting vector features");
    assert.equal(h.feature.getAttribute("data-map-inspection-active"), "true");

    h.controller.setFeatureResultCount(1, { loading: true });
    assert.equal(h.featureTab.textContent, "Features · 1…");
    assert.equal(
        h.featureTab.title,
        "1 feature found; vector inspection continues"
    );
    h.controller.setFeatureResultCount(3);
    assert.equal(h.featureTab.textContent, "Features · 3");
    assert.equal(
        h.featureTab.title,
        "3 features selected"
    );
    assert.equal(h.histogram.hidden, false);
    assert.equal(h.filter.hidden, false);

    h.controller.hideFeatureInspector();
    assert.equal(h.featureTab.textContent, "Features · 3");
    assert.equal(h.histogram.getAttribute("data-map-inspection-active"), "true");
    assert.equal(h.filterTab.textContent, "Filter");
    assert.equal(h.filterTab.getAttribute("aria-label"), "Filter Parcels");
    h.controller.hideFilter();
    assert.equal(h.filterTab.textContent, "Filter");
    h.controller.destroy();
});

test("map result counts reject invalid presentation values", () => {
    const h = fixture();
    for (const count of [-1, 1.5, NaN]) {
        assert.throws(
            () => h.controller.showHistogram(count),
            /non-negative integer/
        );
        assert.throws(
            () => h.controller.setFeatureResultCount(count),
            /non-negative integer/
        );
    }
    assert.throws(
        () => h.controller.setVectorTimeSeriesIdentity({ label: "", title: "x" }),
        /non-empty label and title/
    );
    assert.throws(
        () => h.controller.setVectorFeatureProfileIdentity({
            label: "Feature · A",
            title: "",
        }),
        /non-empty label and title/
    );
    h.controller.destroy();
});

test("vector feature inspection shares the map-side surface independently", () => {
    const h = fixture();
    const retainedResult = h.doc.createElement();
    retainedResult.textContent = "R2024: -13.09";
    h.feature.append(retainedResult);
    h.controller.showFeatureInspector();
    assert.equal(h.feature.hidden, false);
    assert.equal(h.feature.getAttribute("data-map-inspection-active"), "true");
    assert.deepEqual(h.calls, ["show"]);
    h.controller.showFilter("Watersheds");
    assert.equal(h.feature.hidden, false);
    assert.equal(h.feature.getAttribute("data-map-inspection-active"), "false");
    assert.equal(h.filter.getAttribute("data-map-inspection-active"), "true");
    h.featureTab.dispatchEvent(new Event("click"));
    assert.equal(h.feature.getAttribute("data-map-inspection-active"), "true");
    assert.equal(h.filter.getAttribute("data-map-inspection-active"), "false");
    assert.equal(retainedResult.textContent, "R2024: -13.09");
    h.controller.hideFeatureInspector();
    assert.equal(h.filter.hidden, false);
    assert.equal(h.filter.getAttribute("data-map-inspection-active"), "true");
    assert.deepEqual(h.calls, ["show"]);
    h.controller.hideFilter();
    assert.deepEqual(h.calls, ["show"]);
    h.controller.destroy();
});

test("restoring a minimized dock retains work for selection in the task directory", () => {
    const h = fixture();
    h.controller.showFeatureInspector();
    h.controller.showFilter("Watersheds");

    h.minimizeButton.dispatchEvent(new Event("click"));
    assert.equal(h.panels.hidden, true);
    assert.equal(h.expandButton.hidden, false);
    assert.equal(h.toolbar.hidden, true);
    assert.equal(h.feature.hidden, false);
    assert.equal(h.filter.hidden, false);
    assert.equal(h.controller.activeTool, "filter");

    h.expandButton.click();
    h.controller.showToolActions();
    h.featureTab.click();
    assert.equal(h.panels.hidden, false);
    assert.equal(h.expandButton.hidden, true);
    assert.equal(h.toolbar.hidden, false);
    assert.equal(h.feature.getAttribute("data-map-inspection-active"), "true");
    assert.equal(h.filter.getAttribute("data-map-inspection-active"), "false");
    h.controller.destroy();
});

test("native Open views buttons preserve browser shortcuts and activate their own region", () => {
    const h = fixture();
    h.controller.showVectorTimeSeries();
    h.controller.showFilter("Watersheds");
    h.controller.showToolActions();
    h.timeSeriesTab.focus();
    const back = Object.assign(new Event("keydown", {cancelable: true}), {key: "ArrowLeft", altKey: true});
    h.timeSeriesTab.dispatchEvent(back);
    assert.equal(back.defaultPrevented, false);
    assert.equal(h.controller.activeTool, "home");
    h.timeSeriesTab.click();
    assert.equal(h.controller.activeTool, "time-series");
    assert.equal(h.vectorTimeSeries.getAttribute("aria-hidden"), "false");
    h.controller.destroy();
});

test("vector time series is an independent retained map-side panel", () => {
    const h = fixture();
    h.controller.setVectorTimeSeriesIdentity({
        label: "R2024 · 4 features",
        title: "R2024 across 4 features · Layer: corridors.shp",
    });
    h.controller.showFeatureInspector();
    h.controller.showVectorTimeSeries();
    assert.equal(h.feature.hidden, false);
    assert.equal(h.vectorTimeSeries.hidden, false);
    assert.equal(h.vectorFeatureProfile.hidden, true);
    assert.equal(h.timeSeriesTab.textContent, "R2024 · 4 features");
    assert.equal(
        h.timeSeriesTab.title,
        "R2024 across 4 features · Layer: corridors.shp"
    );
    assert.deepEqual(h.calls, ["show"]);
    h.controller.hideFeatureInspector();
    assert.equal(h.vectorTimeSeries.hidden, false);
    assert.deepEqual(h.calls, ["show"]);
    h.controller.hideVectorTimeSeries(true);
    assert.equal(h.doc.activeElement, h.map);
    assert.deepEqual(h.calls, ["show"]);
    h.controller.setVectorTimeSeriesIdentity(null);
    assert.equal(h.timeSeriesTab.textContent, "Compare features");
});

test("selected-feature drill downs return to their selection with unrelated results retained", () => {
    const h = fixture(), back = h.doc.querySelector("#task-parent");
    h.controller.showVectorTimeSeries();
    h.controller.showFeatureInspector();
    for (const [button, page] of [["open-selected-feature-details", "feature-details"],
        ["open-selected-field-summary", "feature-summary"]]) {
        h.doc.querySelector("#" + button).click();
        assert.equal(h.controller.activeTool, page);
        assert.equal(back.hidden, false);
        back.click();
        assert.equal(h.controller.activeTool, "feature");
        assert.equal(h.vectorTimeSeries.hidden, false);
    }
    h.controller.showModels();
    assert.equal(back.hidden, false);
    h.controller.showToolActions();
    h.controller.showModels();
    assert.equal(back.hidden, true);
    h.controller.destroy();
});

test("the two series modes share one exclusive presentation position", () => {
    const h = fixture();
    h.controller.setVectorFeatureProfileIdentity({
        label: "Feature · Northern corridor",
        title: "Fields from Northern corridor · Layer: corridors.shp",
    });
    h.controller.showFeatureInspector();
    h.controller.showVectorTimeSeries();
    h.controller.showVectorFeatureProfile();
    assert.equal(h.feature.hidden, false);
    assert.equal(h.vectorTimeSeries.hidden, true);
    assert.equal(h.vectorFeatureProfile.hidden, false);
    assert.equal(h.featureProfileTab.textContent, "Feature · Northern corridor");
    h.controller.showVectorTimeSeries();
    assert.equal(h.vectorTimeSeries.hidden, false);
    assert.equal(h.vectorFeatureProfile.hidden, true);
    assert.deepEqual(h.calls, ["show"]);
    h.controller.hideVectorTimeSeries();
    h.controller.hideFeatureInspector();
    assert.deepEqual(h.calls, ["show"]);
});

test("Escape is focus-scoped and destroy detaches presentation listeners", () => {
    const h = fixture();
    /** Dispatch one keyboard Escape at the owning document. */
    const escape = () => {
        const event = new Event("keydown", { cancelable: true });
        Object.defineProperty(event, "key", { value: "Escape" });
        h.doc.dispatchEvent(event);
        return event.defaultPrevented;
    };
    h.controller.showHistogram();
    h.map.focus();
    assert.equal(escape(), false);
    assert.equal(h.histogram.hidden, false);
    h.close.focus();
    assert.equal(escape(), true);
    assert.equal(h.histogram.hidden, true);
    h.controller.destroy();
    h.close.dispatchEvent(new Event("click"));
    assert.equal(escape(), false);
    assert.equal(h.histogram.hidden, true);
    assert.deepEqual(h.calls, ["show", "hide"]);
});


test("closing the last tool hides its empty surface while raster navigation remains usable", () => {
    const h = fixture();
    h.controller.beginMapClick({ lat: -10, lng: -60 });
    h.controller.setClickResult("histogram", { state: "ready" });
    h.controller.showHistogram(1);
    const retained = h.doc.querySelector("#map-click-histogram");
    assert.equal(h.panels.hidden, false);

    h.close.dispatchEvent(new Event("click"));

    assert.equal(h.histogram.hidden, true);
    assert.equal(h.panels.hidden, true, "the empty top-layer container must not intercept map clicks");
    assert.equal(h.doc.querySelector("#open-features").disabled, false);
    assert.equal(h.doc.querySelector("#task-inspect-histogram").disabled, false);
    assert.equal(retained.parentElement.hidden, true);
    assert.deepEqual(h.calls, ["show"], "retained results keep their popover");
    assert.equal(h.doc.activeElement, h.map);

    h.minimizeButton.dispatchEvent(new Event("click"));
    h.expandButton.dispatchEvent(new Event("click"));
    assert.equal(h.panels.hidden, true, "expanding only the result cards must not restore an empty surface");

    h.controller.showHistogram();
    assert.equal(h.panels.hidden, false);
    assert.equal(h.histogram.hidden, false);
    h.controller.showFilter("Raster");
    h.controller.showHistogram(1);
    h.close.dispatchEvent(new Event("click"));
    assert.equal(h.panels.hidden, false, "an open fallback tool still needs its surface");
    assert.equal(h.filter.getAttribute("data-map-inspection-active"), "true");
    h.controller.hideFilter();
    assert.equal(h.panels.hidden, true);
    h.controller.destroy();
});


for (const [name, show, hide, args] of [
    ["histogram", "showHistogram", "closeHistogram", []],
    ["features", "showFeatureInspector", "hideFeatureInspector", []],
    ["field across features", "showVectorTimeSeries", "hideVectorTimeSeries", []],
    ["fields from feature", "showVectorFeatureProfile", "hideVectorFeatureProfile", []],
    ["summaries", "showRasterSeries", "hideRasterSeries", []],
    ["filter", "showFilter", "hideFilter", ["Countries"]],
]) {
    test(`closing ${name} hides the shared surface beneath retained map results`, () => {
        const h = fixture();
        h.controller.beginMapClick({ lat: -10, lng: -60 });
        h.controller.setClickResult("histogram", { state: "ready" });
        h.controller.setClickResult("feature", { state: "ready", message: "Feature ready" });
        h.controller[show](...args);
        assert.equal(h.panels.hidden, false);
        h.controller[hide]();
        assert.equal(h.panels.hidden, true);
        assert.equal(h.featureTab.parentElement.hidden, true);
        assert.deepEqual(h.calls, ["show"]);
        h.controller.destroy();
    });
}

test("mixed raster and vector clicks never restore an empty inspection surface", () => {
    const h = fixture();
    h.controller.beginMapClick({ lat: -10, lng: -60 });
    h.controller.setClickResult("histogram", { state: "loading" });
    h.controller.showHistogram();
    h.controller.setClickResult("feature", { state: "ready", message: "Two features" });
    h.controller.showFeatureInspector({ activate: false });
    h.doc.querySelector("#map-inspection-tab-feature").dispatchEvent(new Event("click"));
    h.controller.showVectorFeatureProfile();
    h.controller.showFilter("Countries");
    h.controller.hideFilter();
    h.controller.hideVectorFeatureProfile();
    h.controller.hideFeatureInspector();
    assert.equal(h.panels.hidden, false, "histogram remains open");
    h.controller.closeHistogram();
    assert.equal(h.panels.hidden, true);

    h.controller.beginMapClick({ lat: -11, lng: -61 });
    h.controller.setClickResult("histogram", { state: "ready" });
    h.controller.setClickResult("feature", { state: "empty", message: "No features" });
    assert.equal(h.panels.hidden, true, "new result cards alone do not occupy panel space");
    h.controller.showHistogram();
    assert.equal(h.panels.hidden, false);
    h.controller.closeHistogram(false);
    h.controller.setClickResult("histogram", null);
    h.controller.setClickResult("feature", null);
    assert.equal(h.panels.hidden, true);
    assert.deepEqual(h.calls, ["show"]);
    h.controller.destroy();
});

test("annotation panel closes independently and cannot leave a hidden input-blocking surface", () => {
    const h = fixture();
    const annotations = h.doc.querySelector("#annotations-panel");
    const tab = h.doc.querySelector("#map-inspection-tab-annotations");
    tab.id = "map-inspection-tab-annotations";
    assert.equal(tab.hidden, true);
    h.controller.showHistogram();
    h.controller.showAnnotations();
    assert.equal(h.controller.activeTool, "annotations");
    assert.equal(tab.hidden, false);
    assert.equal(h.root.getAttribute("aria-label"), "Polygons");
    assert.equal(h.doc.querySelector("#map-inspection-context").hidden, true);
    assert.equal(annotations.getAttribute("aria-labelledby"), tab.id);
    assert.equal(annotations.getAttribute("data-map-inspection-active"), "true");
    assert.equal(h.histogram.getAttribute("data-map-inspection-active"), "false");
    h.controller.hideAnnotations();
    assert.equal(h.controller.activeTool, "histogram");
    assert.equal(annotations.hidden, true);
    assert.equal(tab.hidden, true);
    h.controller.closeHistogram();
    assert.equal(h.panels.hidden, true);
    h.controller.showAnnotations();
    h.controller.hideAnnotations();
    assert.equal(h.panels.hidden, true);
    assert.equal(h.controller.activeTool, "home");
    h.controller.showAnnotations();
    h.controller.showHistogram();
    const focused = h.doc.querySelector("#map-click-histogram");
    focused.focus();
    h.controller.hideAnnotations();
    assert.equal(h.controller.activeTool, "histogram");
    assert.equal(h.doc.activeElement, focused);
});

test("raster series remains active during map inspection and closes without hiding peer results", () => {
    const h = fixture();
    const activity = [];
    h.controller.subscribeActiveTool(tool => activity.push(tool));
    h.controller.showRasterSeries();
    assert.equal(h.controller.activeTool, "raster-series");
    h.controller.beginMapClick({ lat: 22, lng: 78 });
    h.controller.showHistogram(2, { activate: false });
    h.controller.showFeatureInspector({ activate: false });
    const statisticsButton = h.doc.querySelector("#open-raster-series-dock");
    statisticsButton.focus();
    for (const state of ["loading", "ready", "error"]) {
        h.controller.setClickResult("histogram", { state });
        assert.equal(h.histogramTab.getAttribute("data-loading"), String(state === "loading"));
        assert.equal(h.controller.activeTool, "raster-series");
        assert.equal(h.doc.activeElement, statisticsButton);
        assert.equal(h.histogramTab.title, "2 raster results");
    }
    h.controller.hideRasterSeries();
    assert.notEqual(activity.at(-1), "raster-series");
    assert.equal(h.doc.querySelector("#raster-series").hidden, true);
    assert.equal(h.histogram.hidden, false);
    h.controller.destroy();
});

test("annotation click details remain active while independent raster and vector results arrive", () => {
    const h = fixture();
    h.controller.beginMapClick({ lat: 22, lng: 78 });
    h.controller.showHistogram(2, { activate: false });
    h.controller.showFeatureInspector({ activate: false });
    h.controller.showAnnotations();
    h.controller.setClickResult("histogram", { state: "ready" });
    h.controller.setClickResult("feature", { state: "ready", message: "1 feature" });
    h.controller.setFeatureResultCount(1);
    assert.equal(h.controller.activeTool, "annotations");
    assert.equal(h.histogram.hidden, false);
    assert.equal(h.feature.hidden, false);
    h.controller.destroy();
});

test("choosing the area histogram task reopens the sampled square or starts placement", () => {
    const h = fixture();
    h.controller.showFilter("Countries");
    h.controller.inspectAreaHistogram(false);
    assert.equal(h.controller.activeTool, "histogram-placement");
    h.controller.inspectAreaHistogram(true);
    assert.equal(h.controller.activeTool, "histogram");
    h.controller.inspectAreaHistogram(false);
    h.doc.querySelector("#map-task-back").click();
    assert.equal(h.controller.activeTool, "filter", "Back skips results from the superseded area");
    assert.equal(h.histogram.hidden, true, "an unplaced box has no result to reopen from Panels");
    h.controller.destroy();
});

test("a box click opens the loading histogram over another task and Back returns in one step", () => {
    const h = fixture();
    const main = readFileSync(new URL("../src/main.js", import.meta.url), "utf8");
    const [handler] = main.match(/function exploreMap\(event\) \{[\s\S]*?\n    \}/);
    const dependencies = {
        mapInspection: h.controller, mapLayerEditing: false, drawingEditing: false, planning: null,
        mapPointerActions: {histogramBox: true}, visitorAvailability: {rasterValues: false},
        isCanonicalWgs84Position, rasterSeries: {usesMapSamplingBox: true},
        latestHistogramPresentation: {state: "loading"},
        inspectedRaster: {key: "rain", label: "Rain", hidden: false},
        updateRasterSeriesArea() {},
        rasterVisualization: {exploreAt: () => {
            h.controller.showHistogram(null, {activate: false});
            return true;
        }},
    };
    const exploreMap = new Function(...Object.keys(dependencies),
        `let rasterClickSelected = false, selectingMapClick = false;
        ${handler}
        return exploreMap;`)(...Object.values(dependencies));
    const back = h.doc.querySelector("#map-task-back");
    h.controller.showPlanning();
    const picks = [];
    dependencies.mapPointerActions.pickParcel = position => picks.push(position);
    exploreMap({latlng: {lat: 22, lng: 78}});
    assert.deepEqual(picks, [[78, 22]]);
    assert.equal(h.controller.activeTool, "planning");
    delete dependencies.mapPointerActions.pickParcel;
    exploreMap({latlng: {lat: 23, lng: 79}});
    assert.equal(h.controller.activeTool, "histogram");
    assert.equal(picks.length, 1);
    h.controller.showFilter("Counties");
    for (const hidden of [false, true]) {
        if (hidden) h.minimizeButton.click();
        exploreMap({latlng: {lat: 22, lng: 78}});
        assert.equal(h.histogram.getAttribute("aria-hidden"), "false");
        assert.equal(h.histogram.getAttribute("data-inspection-loading"), "true");
        exploreMap({latlng: {lat: 23, lng: 79}});
        assert.equal(back.hidden, false);
        back.click();
        assert.equal(h.controller.activeTool, "filter");
        h.controller.setClickResult("histogram", {state: "ready"});
        assert.equal(h.filter.getAttribute("aria-hidden"), "false");
    }
    h.controller.showRasterSeries();
    exploreMap({latlng: {lat: 24, lng: 80}});
    assert.equal(h.controller.activeTool, "raster-series", "placing the statistics box must keep its calculation active");
    h.controller.showHistogram();
    dependencies.rasterVisualization.exploreAt = () => false;
    dependencies.rasterVisualization.selectSamplingBox = () => null;
    dependencies.inspectedRaster.hidden = true;
    exploreMap({latlng: {lat: 24, lng: 80}});
    assert.equal(h.controller.activeTool, "histogram", "Keep Show layer reachable when no raster can be sampled");
    dependencies.inspectedRaster.hidden = false;
    exploreMap({latlng: {lat: 24, lng: 80}});
    assert.equal(h.histogram.hidden, true, "Without a recoverable hidden copy, close the empty result");
    assert.equal(h.controller.activeTool, "raster-series");
    h.controller.destroy();
});

test("one sidebar editor follows the active sampling task and keeps each task's area", async () => {
    const h = fixture();
    const view = new RasterSamplingAreaControlsView(h.doc);
    const editor = h.doc.querySelector("#raster-sampling-editor");
    const main = readFileSync(new URL("../src/main.js", import.meta.url), "utf8");
    const composition = main.slice(main.indexOf("    let activeSamplingTool ="),
        main.indexOf("    const calculationRequests ="));
    const modes = [], selectedAreas = [];
    let histogramActive;
    let boxVisible = true;
    const viewer = {
        useHistogramBox: () => true,
        setVectorSelection: area => selectedAreas.push(area),
        setSamplingBoxVisible: visible => { boxVisible = visible; },
    };
    const [presentContext, picker] = new Function("document", "rasterControls", "mapInspection", "HistogramAreaPicker",
        "leafletMap", "visitorAvailability", "mapInteractionTools", "rasterVisualization", "latestHistogramPresentation",
        "readLocalVectorInput", "releasePolygonSamplingArea", "annotations", "processingApi",
        `${composition}\nreturn [presentSamplingContext, histogramAreaPicker];`)(h.doc,
        {setSamplingAreaContext: (context, placingBox) => view.setAreaContext(context, placingBox),
            setHistogramActive: active => { histogramActive = active; }}, h.controller,
        HistogramAreaPicker, {on() {}}, {histogramBox: true}, {restoreMode: mode => modes.push(mode)}, viewer, {},
        readLocalVectorInput, () => {}, {exportVectorLayer: () => ({features: [
            {id: "east", geometry: {type: "Polygon", coordinates: [[[4, 0], [5, 0], [5, 1], [4, 0]]]}},
            {id: "west", geometry: {type: "Polygon", coordinates: [[[1, 0], [2, 0], [2, 1], [1, 0]]]}},
        ]})}, {uploadPolygonArea: async polygons => ({polygons})});
    view.setSampleWindowSize(200, 14000);
    view.setSamplingAreaMode("wholeRaster", "Whole raster");
    h.controller.inspectAreaHistogram(false);
    assert.equal(histogramActive, false);
    assert.equal(editor.parentElement, h.doc.querySelector("#histogram-placement-controls"));
    assert.equal(view.mapBoxControls.hidden, false);
    assert.equal(view.isSamplingBoxSelected(), false, "opening placement does not commit an area");
    view.setSamplingAreaMode("selectedArea", "Sampling box");
    h.controller.showHistogram(1);
    assert.equal(histogramActive, true);
    assert.equal(editor.parentElement, h.doc.querySelector("#histogram-result-controls"));
    assert.equal(boxVisible, true);
    h.mapToolsButton.click();
    assert.equal(boxVisible, false, "Choose a tool hides the box even with the histogram open in Panels");
    h.controller.setClickResult("histogram", {state: "ready"});
    assert.equal(boxVisible, false, "a late result cannot reveal the box");
    h.doc.querySelector("#map-task-back").click();
    assert.equal(boxVisible, true);
    h.minimizeButton.click();
    assert.equal(boxVisible, false);
    assert.equal(histogramActive, false);
    h.expandButton.click();
    assert.equal(boxVisible, true);
    assert.equal(histogramActive, true);
    presentContext("raster-series", {source: "Temperature", scope: "Reference polygons", usesSamplingBox: false});
    h.controller.showRasterSeries();
    assert.equal(editor.parentElement, h.doc.querySelector("#raster-series-box-controls"));
    assert.equal(view.mapBoxControls.hidden, true, "statistics keeps its own captured polygon area");
    assert.equal(boxVisible, false);
    presentContext("raster-series", {source: "Temperature", scope: "Sampling box", usesSamplingBox: true});
    assert.equal(view.mapBoxControls.hidden, false);
    assert.equal(boxVisible, true);
    for (const open of [() => h.controller.showModels(), () => h.controller.showFilter("Countries"), () => h.controller.showAnnotations()]) {
        open();
        assert.equal(boxVisible, false);
        assert.equal(view.sampleWindowNumber.value, "200");
        assert.equal(view.isSamplingBoxSelected(), true);
    }
    h.doc.querySelector("#toggle-map-inspection-dock").dispatchEvent(new Event("click"));
    h.controller.showHistogram(1);
    assert.equal(editor.parentElement, h.doc.querySelector("#histogram-result-controls"));
    assert.equal(view.sampleWindowNumber.value, "200");
    const selection = {itemId: "counties", filter: {featureIds: ["3", "11"]}};
    picker.setChoices([{key: "counties", label: "Counties", count: 2, read: async () => selection}]);
    await picker.openPolygons("counties");
    assert.equal(histogramActive, true, "a polygon histogram stays active with no sampling box");
    assert.equal(modes.at(-1), "pan");
    assert.equal(boxVisible, false);
    assert.deepEqual(selectedAreas, [{selection, label: "Counties · 2 polygons combined"}]);
    picker.setChoices([{key: "survey", label: "Survey", count: 1,
        read: async () => ({kind: "localVector", key: "survey", featureIds: ["east"]})}]);
    await picker.openPolygons("survey");
    assert.deepEqual(selectedAreas.at(-1), {label: "Survey · 1 polygon",
        polygons: [{type: "Polygon", coordinates: [[[4, 0], [5, 0], [5, 1], [4, 0]]]}]});
    assert.equal(picker.element.parentElement, h.doc.querySelector("#histogram-result-controls"));
    assert.equal(editor.hidden, true);
    picker.openBox();
    assert.equal(modes.at(-1), "box");
    assert.equal(boxVisible, true);
    assert.equal(editor.hidden, false);
    assert.equal(h.controller.activeTool, "histogram");
    picker.destroy();
    h.controller.destroy();
});

test("Planning retains its place while ordinary layer filters are edited", () => {
    const h = fixture(), panel = h.doc.querySelector("#planning-panel"), tab = h.doc.querySelector("#map-inspection-tab-planning");
    const active = [];
    h.controller.subscribeActiveTool(tool => active.push(tool));
    h.controller.showPlanning();
    assert.equal(panel.hidden, false);
    assert.equal(h.controller.activeTool, "planning");
    assert.equal(h.root.getAttribute("aria-label"), "Planning");
    h.controller.showFilter("Restoration parcels");
    assert.equal(h.controller.activeTool, "filter");
    assert.equal(tab.hidden, false);
    tab.dispatchEvent(new Event("click"));
    assert.equal(h.controller.activeTool, "planning");
    assert.equal(active.at(-1), "planning");
    h.controller.hidePlanning();
    assert.equal(panel.hidden, true);
    assert.equal(h.controller.activeTool, "filter");
    h.controller.destroy();
});

test("Data tools keeps the open setup reachable across View runs and another editor", () => {
    const h = fixture(), models = h.doc.querySelector("#models-panel"), tab = h.doc.querySelector("#map-inspection-tab-models");
    const title = h.doc.querySelector("#models-setup-heading");
    title.hidden = true;
    let resumed = false;
    const setup = {key: "setup:1", label: "Clip a raster", detail: "Unfinished setup · Rainfall",
        available: () => true, restore: () => {
            resumed = true;
            title.hidden = false;
            h.controller.setToolPage("models", setup, setup);
        }};
    h.controller.setToolPage("models", {key: "runs", label: "Runs", available: () => true, restore: () => {}}, setup);
    h.controller.showModels();
    assert.equal(tab.textContent, "Clip a raster");
    assert.equal(tab.getAttribute("aria-current"), null);
    const retainedTabs = h.doc.querySelector("#map-inspection-tabs");
    assert.equal(h.root.getAttribute("aria-label"), "Data tools");
    assert.equal(retainedTabs.hidden, false);
    assert.equal(tab.parentElement.hidden, false);
    assert.ok(tab.parentElement.contains(h.doc.querySelector("#models-close")));
    assert.equal(h.doc.querySelector("#map-inspection-context").hidden, true);
    assert.equal(tab.hidden, false);
    assert.equal(h.controller.activeTool, "models");
    assert.equal(models.getAttribute("data-map-inspection-active"), "true");
    h.controller.showFilter("Population");
    assert.equal(h.root.getAttribute("aria-label"), "Filter");
    assert.equal(retainedTabs.hidden, false, "both retained tools are available for switching");
    assert.equal(tab.parentElement.hidden, false);
    assert.equal(tab.hidden, false);
    tab.dispatchEvent(new Event("click"));
    assert.equal(resumed, true);
    assert.equal(h.controller.activeTool, "models");
    assert.equal(h.root.getAttribute("aria-label"), "Data tools");
    tab.focus();
    h.controller.hideFilter();
    assert.equal(h.doc.activeElement, tab, "focus stays on the surviving tab");
    h.controller.showToolActions();
    h.doc.querySelector("#map-task-back").click();
    assert.equal(h.controller.activeTool, "models");
    assert.ok(h.doc.activeElement === title, "Back returns focus to the setup heading in the dock header");
    h.controller.destroy();
});

test("compact layer-editor tabs retain full targets through rename, switching and close", () => {
    const h = fixture(), context = h.doc.querySelector("#map-inspection-context");
    const label = "Sabah habitat condition across coastal and inland administrative regions · 2025";
    h.controller.showFilter(label);
    h.map.focus();
    const tab = h.doc.querySelector("#map-inspection-tab-filter");
    assert.equal(tab.textContent, "Filter");
    assert.equal(tab.getAttribute("aria-label"), `Filter ${label}`);
    assert.equal(tab.title, `Filter ${label}`);
    const active = h.controller.activeTool;
    const renamed = `${label} renamed`;
    h.controller.updateFilterName(renamed);
    assert.equal(h.controller.activeTool, active, "renaming never activates an editor");
    assert.equal(h.doc.activeElement, h.map);
    assert.equal(tab.textContent, "Filter");
    assert.equal(tab.getAttribute("aria-label"), `Filter ${renamed}`);
    assert.equal(tab.title, `Filter ${renamed}`);
    tab.dispatchEvent(new Event("click"));
    assert.equal(h.controller.activeTool, "filter");
    assert.equal(h.root.getAttribute("aria-label"), "Filter");
    assert.equal(context.hidden, true, "the editor owns the visible target");
    h.controller.hideFilter();
    assert.equal(tab.getAttribute("aria-label"), "Filter", "closing clears the target");
    assert.equal(tab.title, "");
    h.controller.showFilter("New target");
    assert.equal(tab.getAttribute("aria-label"), `Filter New target`);
    assert.equal(tab.title, `Filter New target`);
    h.map.focus();
    h.controller.destroy();
});

test("direct and nested lasso inspection return through the dock's Back history", () => {
    const h = fixture(), back = h.doc.querySelector("#map-task-back");
    let mode = "lasso";
    h.controller.bindMapModeHistory({current: () => mode, available: () => true, restore: next => { mode = next; }});
    h.controller.showLasso();
    h.controller.showFeatureInspector({activate: false});
    assert.equal(h.controller.activeTool, "lasso");
    h.doc.querySelector("#inspect-lasso-feature").click();
    mode = "pan";
    assert.equal(h.controller.activeTool, "feature-details");
    assert.equal(h.doc.querySelector("#task-parent").hidden, true);
    back.click();
    assert.equal(h.controller.activeTool, "lasso");
    assert.equal(mode, "lasso");
    h.controller.showFeatureInspector();
    mode = "pan";
    h.doc.querySelector("#open-selected-feature-details").click();
    back.click();
    assert.equal(h.controller.activeTool, "feature");
    back.click();
    assert.equal(h.controller.activeTool, "lasso");
    assert.equal(mode, "lasso");
    h.controller.destroy();
});

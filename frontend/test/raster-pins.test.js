import test from "node:test";
import assert from "node:assert/strict";
import {heatMapStyle} from "../src/heat-map/heat-map-calculation.js";
import {describePinnedSettings, heatPinAppearance, RasterPins} from "../src/raster/pins.js";
import {normalizeRasterAppearanceState} from "../src/raster/appearance-state.js";
import {rasterThumbnailUrl} from "../src/raster/thumbnail.js";
import {rasterSourceKey, rasterSourceReference} from "../src/raster-source.js";
import {buildRasterStyleEnvironment} from "../src/raster/wms.js";
import {getRasterStyleOpacity} from "../src/raster/style.js";
import {FakeRasterControlDocument} from "../test-support/raster/fake-controls-document.js";

test("Timeline provenance keeps the saved observation and the requested range and statistic", () => {
    const metadata = {kind: "observation", detail: "July 2020 · Rainfall", unit: "mm", source: {variable: "total_rain"}};
    assert.deepEqual(describePinnedSettings(metadata), [
        {label: "Observation", value: "July 2020 · Rainfall"}, {label: "Unit", value: "mm"},
    ]);
    assert.deepEqual(describePinnedSettings({...metadata, kind: "summary", detail: "Maximum, 2020–2022"}), [
        {label: "Variable", value: "total rain"}, {label: "Statistic and dates", value: "Maximum, 2020–2022"},
        {label: "Unit", value: "mm"},
    ]);
    assert.deepEqual(describePinnedSettings({kind: "heat", minimum: 0, rules: [
        {label: "Slope (°)", atMost: true, cutoff: 0}, {label: "Rain (mm)", atMost: false, cutoff: 2.5},
    ]}).map(row => row.value), ["0 of 2", "Slope (°) ≤ 0", "Rain (mm) ≥ 2.5"]);
});

test("saving a heat map follows the displayed result and leaves a hidden copy in Map layers", async t => {
    const doc = new FakeRasterControlDocument(), notices = [];
    for (const kind of ["observation", "summary", "heat"]) {
        const label = doc.createElement("span");
        label.textContent = "Save to Map layers";
        doc.querySelector("#pin-" + kind).append(label);
        doc.querySelector("#pin-" + kind).hidden = true;
    }
    const button = doc.querySelector("#pin-heat"), label = button.querySelector("span");
    const selection = {name: "Heat map · 90th percentile", detail: "At least 1 of 3 matching rasters",
        sources: [{kind: "runArtifact", jobId: "b".repeat(32), artifactId: "c".repeat(32)}],
        rules: ["Rain", "Flood", "Fire"].map(name => ({label: name, cutoff: 10, atMost: false})),
        minimum: 1, ...heatMapStyle(3, 1)};
    const stored = Promise.withResolvers();
    t.mock.method(globalThis, "fetch", async () => stored.promise);
    let layer, mapLayersAvailable = false;
    const pins = new RasterPins({doc, canSave: () => mapLayersAvailable, changed() {}, record: () => null,
        notify: message => notices.push(message), display: async (raster, lifecycle, presentation) => {
            layer = {raster, lifecycle, presentation};
            return {entry: {key: presentation.key}};
        }});
    pins.offer("heat", selection);
    assert.ok(button.hidden && button.disabled, "A map without Map layers has no save destination");
    assert.ok(doc.querySelector("#heat-save-help").hidden);
    mapLayersAvailable = true;
    pins.offer("heat", null);
    assert.ok(button.disabled && !button.hidden, "Show Save as soon as Map layers is available");
    assert.equal(doc.querySelector("#heat-save-help").hidden, false);
    pins.offer("heat", selection);
    assert.equal(button.disabled, false);
    const saving = pins.capture("heat");
    assert.equal(label.textContent, "Saving…");
    assert.ok(button.disabled);
    stored.resolve(Response.json({pinId: "a".repeat(32), shared: false, metadata: {
        kind: "heat", name: selection.name, detail: selection.detail, minimum: selection.minimum,
        rules: selection.rules, grid: {bounds: [77,20,79,24]}}}));
    await saving;
    assert.equal(layer.raster.label, selection.name + " · " + selection.detail);
    assert.equal(layer.presentation.visible, false);
    assert.equal("pin" in layer.raster, false);
    const saved = pins.layers.get(layer.presentation.key);
    assert.equal(saved.cutoffDetails, "Rain ≥ 10 · Flood ≥ 10 · Fire ≥ 10");
    assert.deepEqual(describePinnedSettings(saved.metadata).map(row => row.value),
        ["1 of 3", "Rain ≥ 10", "Flood ≥ 10", "Fire ≥ 10"]);
    assert.equal(label.textContent, "Saved");
    assert.ok(button.disabled);
    assert.match(notices.at(-1), /Saved.*Map layers/);
    pins.offer("heat", {...selection, minimum: 2});
    assert.equal(label.textContent, "Save to Map layers");
    assert.equal(button.disabled, false);
    pins.offer("heat", selection);
    assert.equal(label.textContent, "Saved");
    layer.lifecycle.removed();
    assert.equal(label.textContent, "Save to Map layers");
    assert.equal(button.disabled, false);

    // A new copy that fails to reach Map layers has no Remove button.
    const pinId = "b".repeat(32), requests = [];
    t.mock.method(globalThis, "fetch", async (path, {method}) => {
        requests.push([method, path]);
        if (method === "DELETE") return new Response(null, {status: 204});
        return Response.json({pinId, shared: false, metadata: {name: selection.name, kind: "heat", grid: {}}});
    });
    t.mock.method(pins, "display", async () => { throw new Error("Map unavailable."); });
    await pins.capture("heat");
    assert.deepEqual(requests, [["POST", "/api/raster-pins"], ["DELETE", "/api/raster-pins/" + pinId]]);
    assert.match(notices.at(-1), /Could not save.*Map unavailable/);
    assert.equal(button.disabled, false);
});

test("restored views use their saved identity and only the final removal deletes the private file", async t => {
    const pinId = "a".repeat(32), url = "/api/raster-pins/" + pinId;
    const records = new Map(), requests = [], notices = [];
    t.mock.method(globalThis, "fetch", async (path, options) => {
        requests.push({path, ...options});
        if (options.method === "DELETE") return new Response(null, {status: 204});
        return Response.json({pinId, shared: false, metadata: {
            name: "Rain", detail: "Mean, May 2024", grid: {bounds: [77,20,79,24]}, kind: "summary"}});
    });
    const pins = new RasterPins({changed() {}, record: key => records.get(key),
        notify: message => notices.push(message), display: async (raster, lifecycle, presentation) => {
            const record = {entry: {key: presentation.key}, raster, lifecycle, presentation};
            records.set(presentation.key, record);
            return {key: presentation.key, record};
        }});
    const layer = {pinId, customName: "May rain", visible: true, opacity: 0.42, style: {kind: "raster"}};
    const {key: first} = await pins.restore(layer, () => true);
    const {key: second} = await pins.restore({...layer, visible: false}, () => true);
    assert.equal(pins.layers.size, 0);
    records.get(first).lifecycle.added();
    records.get(second).lifecycle.added();
    assert.notEqual(first, second);
    assert.equal(records.get(first).presentation.customName, layer.customName);
    assert.equal(records.get(first).presentation.opacity, layer.opacity);
    assert.equal(records.get(second).presentation.visible, false);
    assert.deepEqual(records.get(first).presentation.appearance, layer.style);
    records.get(first).lifecycle.removed();
    records.delete(first);
    await pins.removePrivateCopy(pinId);
    records.get(second).lifecycle.removed();
    records.delete(second);
    assert.deepEqual(requests.map(({method, path}) => [method, path]), [["GET", url], ["GET", url]]);
    await pins.removePrivateCopy(pinId);
    assert.deepEqual(requests[2], {method: "DELETE", path: url, keepalive: true, headers: {"X-EOLab-Processing": "1"}});
    assert.deepEqual(notices, []);
});

test("compact cards start with the date or summary so pins from the same long dataset stay distinct", async () => {
    const labels = [];
    const pins = new RasterPins({changed() {}, display: async (raster, lifecycle, presentation) => {
        labels.push(presentation.sourceName);
        return {entry: {key: presentation.key}};
    }});
    const name = "Annual mean total fire fuel load, 2003–2021";
    for (const [kind, detail] of [["observation", "2003 · Fuel"], ["summary", "Sum, 2003–2021"]]) {
        await pins.add({pinId: String(labels.length).repeat(32), metadata: {kind, detail, name, grid: {}}}, {});
    }
    assert.deepEqual(labels, ["2003 · Fuel · " + name, "Sum, 2003–2021 · " + name]);
});

test("previews use the captured WMS style and a private path-free pin identity", () => {
    const pinId = "b".repeat(32);
    const descriptor = {kind: "pinnedRaster", pinId};
    assert.deepEqual(rasterSourceReference({...descriptor, path: "/ignored"}), descriptor);
    assert.throws(() => rasterSourceReference({...descriptor, pinId: "../other"}));
    assert.equal(rasterSourceKey(descriptor), "local:pin:" + pinId);
    const style = heatMapStyle(4, 2).style;
    const bounds = {getWest: () => -10, getEast: () => 20, getSouth: () => -10, getNorth: () => 10};
    const crs = {project: ({lat, lng}) => ({x: lng, y: lat})};
    const url = new URL(rasterThumbnailUrl("/wms", {layerName: "eolab:pin_" + pinId,
        styleName: "dynamic-raster", styleDefinition: style}, bounds, crs, [45, 0, 50, 8]), "https://viewer.example");
    assert.equal(url.searchParams.get("bbox"), "45,0,50,8");
    assert.ok(url.searchParams.get("raster_style"));
    assert.equal(url.searchParams.get("layers"), "eolab:pin_" + pinId);
    assert.equal(url.searchParams.has("env"), false);
    const gradient = {mode: "continuous", stops: [
        {value: -10, color: "#002244", opacity: 0.25}, {value: 40, color: "#eeaa55", opacity: 1},
    ]};
    const rampUrl = new URL(rasterThumbnailUrl("/wms", {layerName: "eolab:pin_" + pinId,
        styleName: "dynamic-raster", styleDefinition: gradient}, bounds, crs, null), "https://viewer.example");
    assert.deepEqual(JSON.parse(rampUrl.searchParams.get("raster_style")), gradient);
    assert.equal(rampUrl.searchParams.has("env"), false);
});

test("pins retain raw heat counts for zero matches and for large classification tables", () => {
    for (const [total, minimum] of [[4, 0], [4, 4], [256, 200], [300, 300]]) {
        const frame = heatMapStyle(total, minimum);
        const appearance = normalizeRasterAppearanceState(heatPinAppearance({...frame, rules: Array(total)}));
        if (!frame.thresholds) assert.deepEqual(appearance.categorical, frame.style);
        else {
            const style = appearance.continuous.definition;
            assert.equal(getRasterStyleOpacity(style, minimum - 1), 0);
            assert.equal(style.rangeOverrides[0].minimum, minimum);
            assert.ok(buildRasterStyleEnvironment(style).endsWith(`${total},${total},#aa2d3b,1`));
        }
    }
});

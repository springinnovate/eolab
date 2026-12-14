import test from "node:test";
import assert from "node:assert/strict";
import {heatMapStyle} from "../src/heat-map/heat-map-calculation.js";
import {heatPinAppearance, RasterPins} from "../src/raster/pins.js";
import {normalizeRasterAppearanceState} from "../src/raster/appearance-state.js";
import {rasterThumbnailUrl} from "../src/raster/thumbnail.js";
import {rasterSourceKey, rasterSourceReference} from "../src/raster-source.js";
import {buildRasterStyleEnvironment} from "../src/raster/wms.js";
import {getRasterStyleOpacity} from "../src/raster/style.js";
import {FakeRasterControlDocument} from "../test-support/raster/fake-controls-document.js";

test("saving a heat map follows the displayed result and leaves a hidden copy in Map layers", async t => {
    const doc = new FakeRasterControlDocument(), notices = [];
    for (const kind of ["observation", "summary", "heat"]) {
        const label = doc.createElement("span");
        label.textContent = "Save to Map layers";
        doc.querySelector("#pin-" + kind).append(label);
    }
    const button = doc.querySelector("#pin-heat"), label = button.querySelector("span");
    const selection = {name: "Heat map · 90th percentile", detail: "At least 1 of 3 matching rasters",
        sources: [{kind: "runArtifact", jobId: "b".repeat(32), artifactId: "c".repeat(32)}],
        rules: ["Rain", "Flood", "Fire"].map(name => ({label: name, cutoff: 10, atMost: false})),
        minimum: 1, ...heatMapStyle(3, 1)};
    const stored = Promise.withResolvers();
    t.mock.method(globalThis, "fetch", async () => stored.promise);
    let layer;
    const pins = new RasterPins({doc, authoring: true, changed() {}, record: () => null,
        notify: message => notices.push(message), display: async (raster, lifecycle, presentation) => {
            layer = {raster, lifecycle, presentation};
            return {entry: {key: presentation.key}};
        }});
    pins.offer("heat", null);
    assert.ok(button.disabled && !button.hidden);
    pins.offer("heat", selection);
    assert.equal(button.disabled, false);
    const saving = pins.capture("heat");
    assert.equal(label.textContent, "Saving…");
    assert.ok(button.disabled);
    stored.resolve(Response.json({pinId: "a".repeat(32), shared: false, metadata: {
        kind: "heat", name: selection.name, detail: selection.detail, rules: selection.rules, grid: {bounds: [77,20,79,24]}}}));
    await saving;
    assert.equal(layer.raster.label, selection.name + " · " + selection.detail);
    assert.equal(layer.presentation.visible, false);
    assert.equal(layer.raster.pin.cutoffDetails, "Rain ≥ 10 · Flood ≥ 10 · Fire ≥ 10");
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
});

test("compact cards start with the date or summary so pins from the same long dataset stay distinct", async () => {
    const labels = [];
    const pins = new RasterPins({authoring: false, changed() {}, display: async (raster, lifecycle, presentation) => {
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

import test from "node:test";
import assert from "node:assert/strict";
import {heatMapStyle} from "../src/heat-map/heat-map-calculation.js";
import {heatPinAppearance, RasterPins} from "../src/raster/pins.js";
import {normalizeRasterAppearanceState} from "../src/raster/appearance-state.js";
import {rasterThumbnailUrl} from "../src/raster/thumbnail.js";
import {rasterSourceKey, rasterSourceReference} from "../src/raster-source.js";
import {buildRasterStyleEnvironment} from "../src/raster/wms.js";
import {getRasterStyleOpacity} from "../src/raster/style.js";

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

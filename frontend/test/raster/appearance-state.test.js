import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { normalizeRasterAppearanceState } from "../../src/raster/appearance-state.js";

/**
 * Read an independent portable appearance from the browser/server fixture.
 * @return {Object} Complete appearance preserving both configurations.
 */
function appearance() {
    return JSON.parse(readFileSync(new URL(
        "../../../tests/fixtures/saved-map-categorical.json", import.meta.url
    ), "utf8")).layers[0].style;
}

test("portable appearance preserves both styles and remains independent of its caller", () => {
    const candidate = appearance();
    candidate.continuous.definition.midpoint = candidate.continuous.definition.minimum;
    candidate.continuous.definition.valueOverride = {value: -9999, color: "#223344", opacity: 0};
    candidate.continuous.definition.rangeOverrides = [
        {minimum: null, maximum: 1, color: "#223344", opacity: 1},
        {minimum: 100, maximum: null, color: "#ff00ff", opacity: 1},
    ];
    const normalized = normalizeRasterAppearanceState(candidate);
    assert.deepEqual(normalized, candidate);
    candidate.continuous.definition.minimum = -500;
    candidate.continuous.definition.valueOverride.value = 1;
    assert.equal(normalized.continuous.definition.valueOverride.value, -9999);
    assert.ok(Object.isFrozen(normalized.continuous.definition.valueOverride));
    candidate.continuous.definition.rangeOverrides[0].maximum = -100;
    assert.equal(normalized.continuous.definition.rangeOverrides[0].maximum, 1);
    assert.ok(Object.isFrozen(normalized.continuous.definition.rangeOverrides));
    assert.ok(Object.isFrozen(normalized.continuous.definition.rangeOverrides[0]));
    candidate.categorical.categories[0].label = "Changed";
    assert.equal(normalized.continuous.definition.minimum, 0);
    assert.equal(normalized.categorical.categories[0].label, "Forest");
    assert.ok(Object.isFrozen(normalized));
    assert.ok(Object.isFrozen(normalized.continuous.definition));
    assert.ok(Object.isFrozen(normalized.categorical.categories[0]));
    const switched = normalizeRasterAppearanceState({ ...normalized, mode: "continuous" });
    assert.deepEqual(switched.categorical, normalized.categorical);
    assert.equal(switched.continuous.styleWasEdited, false);
});

test("portable appearance rejects malformed modes, retained styles, and category tables", () => {
    const mutations = [
        candidate => { candidate.continuous.definition.rangeOverrides = []; },
        candidate => { candidate.continuous.definition.rangeOverrides = [{minimum: 0, maximum: null, color: "#000000", opacity: 1, other: true}]; },
        candidate => { candidate.continuous.definition.rangeOverrides = [{minimum: null, maximum: null, color: "#000000", opacity: 1}]; },
        candidate => { candidate.continuous.definition.rangeOverrides = [{minimum: 2, maximum: 1, color: "#000000", opacity: 1}]; },
        candidate => { candidate.continuous.definition.rangeOverrides = [{minimum: "1", maximum: null, color: "#000000", opacity: 1}]; },
        candidate => { candidate.continuous.definition.valueOverride = {value: 0, color: "#000000", opacity: 1, other: true}; },
        candidate => { candidate.continuous.definition.valueOverride = {value: 0, color: "blue", opacity: 1}; },
        candidate => { candidate.continuous.definition.valueOverride = {value: "0", color: "#000000", opacity: 1}; },
        candidate => { candidate.continuous.definition.valueOverride = {value: 0, color: "#000000", opacity: 1.01}; },
        candidate => { candidate.kind = "vector"; },
        candidate => { delete candidate.appearanceVersion; },
        candidate => { candidate.appearanceVersion = 2; },
        candidate => { candidate.appearanceVersion = true; },
        candidate => { candidate.mode = "other"; },
        candidate => { candidate.definition = {}; },
        candidate => { candidate.categorical = null; },
        candidate => { delete candidate.categorical; },
        candidate => { candidate.continuous.styleWasEdited = "false"; },
        candidate => { candidate.continuous.paletteName = "unknown"; },
        candidate => { candidate.continuous.definition.extra = 0; },
        candidate => { delete candidate.continuous.definition.minimumOpacity; },
        candidate => {
            for (const stop of ["minimum", "midpoint", "maximum"]) delete candidate.continuous.definition[`${stop}Opacity`];
        },
        candidate => { candidate.continuous.definition.minimumOpacity = undefined; },
        candidate => { candidate.continuous.definition.minimumColor = ["#000000"]; },
        candidate => { candidate.continuous.definition.minimum = 200; },
        candidate => { candidate.categorical.categories[1].value = 41; },
        candidate => { candidate.categorical.categories[0].value = 1.5; },
        candidate => { candidate.categorical.categories[0].label = " "; },
        candidate => { candidate.categorical.categories[0].opacity = 2; },
        candidate => { candidate.categorical.sourcePath = "/data.tif"; },
        candidate => { candidate.mode = "continuous"; candidate.categorical.categories = []; }
    ];
    for (const mutate of mutations) {
        const candidate = appearance();
        mutate(candidate);
        assert.throws(() => normalizeRasterAppearanceState(candidate));
    }
    const unused = appearance(); unused.mode = "continuous"; unused.categorical = null;
    assert.equal(normalizeRasterAppearanceState(unused).categorical, null);
    assert.throws(() => normalizeRasterAppearanceState({
        kind: "raster", definition: unused.continuous.definition, paletteName: "custom"
    }), /missing or unsupported fields/);
});

test("portable appearance keeps category resource limits at the raster boundary", () => {
    const candidate = appearance();
    candidate.categorical.categories = Array.from({ length: 257 }, (_, value) => ({
        value, label: "Land", color: "#000000", opacity: 1
    }));
    assert.throws(() => normalizeRasterAppearanceState(candidate), /256/);
    candidate.categorical.categories = candidate.categorical.categories.slice(0, 256)
        .map(category => ({ ...category, label: "🌲".repeat(128) }));
    assert.throws(() => normalizeRasterAppearanceState(candidate), /64 KiB/);
});

test("portable gradients retain arbitrary stops independently and enforce the saved map budget", () => {
    const candidate = appearance();
    const style = candidate.continuous.definition;
    for (const name of ["midpoint", "midpointColor", "midpointOpacity"]) delete style[name];
    style.interiorStops = [];
    assert.deepEqual(normalizeRasterAppearanceState(candidate), candidate);
    const low = {value: 1, color: "#33cc66", opacity: 0.5};
    const high = {value: 2, color: "#003300", opacity: 0.8};
    style.interiorStops = [low, high];
    const snapshot = normalizeRasterAppearanceState(candidate);
    assert.deepEqual(snapshot, candidate);
    const retained = snapshot.continuous.definition.interiorStops;
    assert.ok(Object.isFrozen(retained) && Object.isFrozen(retained[0]));
    style.interiorStops[0].opacity = 0;
    assert.equal(retained[0].opacity, 0.5);
    for (const entries of [null, {}, [low], [low, low], [high, low], [low, null],
        [low, {...high, other: true}], [low, {...high, color: ["#00ffff"]}],
        [low, {...high, opacity: undefined}], [low, {...high, value: "2"}]]) {
        style.interiorStops = entries;
        assert.throws(() => normalizeRasterAppearanceState(candidate));
    }
    style.interiorStops = Array.from({length: 1500}, (_, i) => ({...low, value: (i + 1) / 2000}));
    assert.throws(() => normalizeRasterAppearanceState(candidate), /64 KiB/);
});

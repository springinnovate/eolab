import assert from "node:assert/strict";
import test from "node:test";

import { RasterPercentileControlsView } from "../../src/raster/percentile-controls-view.js";
import { DEFAULT_RASTER_STYLE } from "../../src/raster/style.js";
import { estimateRasterHistogramPercentile } from "../../src/raster/statistics.js";
import { RASTER_STATISTICS } from "../../test-support/raster/fixtures.js";
import { FakeRasterControlDocument } from "../../test-support/raster/fake-controls-document.js";

const SETTINGS = { lower: 5, middle: 50, upper: 95, rescale: false };

test("percentile inspection reports immediate estimates and independent rescale choices", () => {
    const doc = new FakeRasterControlDocument();
    const received = [];
    const view = new RasterPercentileControlsView(doc, settings => received.push(settings));
    const second = new RasterPercentileControlsView(doc, () => assert.fail("Another histogram must remain untouched"));
    view.render(RASTER_STATISTICS, DEFAULT_RASTER_STYLE, SETTINGS, true, "");
    second.render(RASTER_STATISTICS, DEFAULT_RASTER_STYLE, SETTINGS, true, "");

    for (const [name, label] of [["lower", "Low"], ["middle", "Mid"], ["upper", "High"]]) {
        const input = view.bar.inputs[name];
        assert.equal(input.parentElement.children[0].textContent, label);
        assert.equal(input.getAttribute("aria-label"), label + " percentile");
    }
    assert.equal(view.rescaleLabel.children[1].textContent, "Rescale map colors to these percentiles");
    assert.ok(view.root.children.indexOf(view.rescaleLabel) > view.root.children.indexOf(view.bar.root));
    assert.equal(view.rescaleInput.checked, false);
    assert.match(view.bar.values.lower.textContent, /^≈ /);
    assert.equal(view.bar.inputs.lower.getAttribute("aria-valuetext"), "5% " + view.bar.values.lower.textContent);
    view.bar.inputs.lower.value = "20";
    view.bar.inputs.lower.dispatchEvent(new Event("input"));
    assert.deepEqual(received, [{ ...SETTINGS, lower: 20 }]);
    assert.equal(view.markers[0].value, estimateRasterHistogramPercentile(RASTER_STATISTICS, 20));
    assert.equal(view.markers[0].label, "Low 20%");
    assert.equal(view.markers[0].color, DEFAULT_RASTER_STYLE.minimumColor);
    assert.equal(second.bar.inputs.lower.value, "5");
    assert.equal(second.rescaleInput.checked, false);

    view.rescaleInput.checked = true;
    view.rescaleInput.dispatchEvent(new Event("change"));
    assert.deepEqual(received.at(-1), { ...SETTINGS, lower: 20, rescale: true });
    view.bar.inputs.lower.focus();
    view.render(RASTER_STATISTICS, { ...DEFAULT_RASTER_STYLE, minimumColor: "#000000" }, received.at(-1), true, "");
    assert.ok(doc.activeElement === view.bar.inputs.lower);
    assert.equal(view.bar.inputs.lower.value, "20");
    assert.equal(view.markers[0].color, "#000000");

    view.dispose();
    view.bar.inputs.lower.dispatchEvent(new Event("input"));
    view.rescaleInput.dispatchEvent(new Event("change"));
    assert.equal(received.length, 2);
    second.dispose();
});

test("exact ranks update the same ordered markers, survive redraws and stop editing with the sample", () => {
    const received = [];
    const view = new RasterPercentileControlsView(new FakeRasterControlDocument(), s => received.push(s), "mm");
    view.render(RASTER_STATISTICS, DEFAULT_RASTER_STYLE, SETTINGS, true, "");
    const middle = view.bar.ranks.middle;
    middle.focus();
    middle.value = "3";
    view.render(RASTER_STATISTICS, DEFAULT_RASTER_STYLE, SETTINGS, true, "");
    assert.equal(middle.value, "3", "A redraw must not overwrite an unfinished number");
    middle.value = "35";
    middle.dispatchEvent(new Event("change"));
    assert.deepEqual(received, [{ ...SETTINGS, middle: 35 }]);
    assert.equal(view.markers[1].value, estimateRasterHistogramPercentile(RASTER_STATISTICS, 35));
    assert.match(view.bar.inputs.middle.getAttribute("aria-valuetext"), /^35% ≈ .*mm$/);
    middle.value = "100";
    middle.dispatchEvent(new Event("change"));
    assert.equal(middle.value, "94");
    middle.value = "";
    middle.dispatchEvent(new Event("change"));
    assert.equal(middle.value, "94");
    view.render(null, DEFAULT_RASTER_STYLE, received.at(-1), false, "Updating this histogram…");
    assert.ok(middle.disabled);
    view.dispose();
    middle.value = "44";
    middle.dispatchEvent(new Event("change"));
    assert.equal(received.length, 2);
});

test("dragging a close grip uses its own rank, clamps at neighbors and releases on cancel", () => {
    const edits = [];
    const view = new RasterPercentileControlsView(new FakeRasterControlDocument(), settings => edits.push(settings));
    const { track, inputs, ranks } = view.bar;
    track.setPointerCapture = id => assert.equal(id, 7);
    const initial = { ...SETTINGS, lower: 0, middle: 1, upper: 2 };
    view.render(RASTER_STATISTICS, DEFAULT_RASTER_STYLE, initial, true, "");
    /** Send a pointer position on the fixture's 120 px track.
     * @param {string} type Pointer event name.
     * @param {number} x Horizontal coordinate in CSS pixels.
     * @return {Event} Pointer event with a stable pointer ID.
     */
    const pointer = (type, x) => Object.assign(new Event(type), {pointerId: 7, button: 0, clientX: x});
    inputs.upper.dispatchEvent(pointer("pointerdown", 48));
    track.dispatchEvent(pointer("pointermove", 60));
    assert.deepEqual(edits, [{ ...initial, upper: 12 }]);
    track.dispatchEvent(pointer("pointermove", 60.1));
    assert.equal(edits.length, 1);
    track.dispatchEvent(pointer("pointermove", 170));
    assert.equal(ranks.upper.value, "100");
    track.dispatchEvent(pointer("pointercancel", 170));
    assert.deepEqual(edits.at(-1), initial);
    track.dispatchEvent(pointer("pointermove", 72));
    assert.equal(edits.length, 3);
    track.dispatchEvent(pointer("pointerdown", 90));
    track.dispatchEvent(pointer("pointerup", 90));
    assert.deepEqual(edits.at(-1), { ...initial, upper: 75 });
    view.dispose();
});

test("unavailable results retain the off switch and recover estimates", () => {
    const view = new RasterPercentileControlsView(new FakeRasterControlDocument(), () => {});
    view.render(RASTER_STATISTICS, DEFAULT_RASTER_STYLE, SETTINGS, true, "");
    view.render(null, DEFAULT_RASTER_STYLE, { ...SETTINGS, rescale: true }, false, "Updating this histogram…");
    assert.equal(view.bar.inputs.lower.disabled, true);
    assert.equal(view.rescaleInput.disabled, false);
    assert.equal(view.rescaleInput.checked, true);
    assert.equal(view.bar.inputs.lower.getAttribute("aria-valuetext"), "5% ≈ —");
    assert.equal(view.status.textContent, "Updating this histogram…");
    view.rescaleInput.checked = false;
    view.rescaleInput.dispatchEvent(new Event("change"));
    assert.equal(view.rescaleInput.disabled, true);

    view.render(RASTER_STATISTICS, DEFAULT_RASTER_STYLE, SETTINGS, false, "Add this raster to the map to rescale its colors.");
    assert.equal(view.bar.inputs.lower.disabled, false);
    assert.equal(view.rescaleInput.disabled, true);
    assert.equal(view.bar.inputs.lower.getAttribute("aria-invalid"), "false");
    assert.equal(view.markers.length, 3);
    view.dispose();
});

test("constant histograms show the shared value and its applied color", () => {
    const view = new RasterPercentileControlsView(new FakeRasterControlDocument(), () => {});
    const constant = { ...RASTER_STATISTICS, sampleMinimum: 7, sampleMaximum: 7,
        percentiles: { p05: 7, p50: 7, p95: 7 } };
    view.render(constant, DEFAULT_RASTER_STYLE, SETTINGS, true, "");
    assert.deepEqual(view.markers.map(marker => marker.value), [7, 7, 7]);
    assert.equal(view.rescaleInput.disabled, false);
    view.render(constant, {...DEFAULT_RASTER_STYLE, minimum: 7, midpoint: 7, maximum: 7},
        {...SETTINGS, rescale: true}, true, "");
    assert.deepEqual(view.markers.map(marker => marker.color), Array(3).fill(DEFAULT_RASTER_STYLE.midpointColor));
    view.dispose();
});

for (const [name, requested, accepted] of [
    ["lower", [60, 100, 49, 30], [49, 49, 49, 30]],
    ["middle", [0, 5, 6, 20, 100, 95, 94, 70], [6, 6, 6, 20, 94, 94, 94, 70]],
    ["upper", [40, 0, 51, 80], [51, 51, 51, 80]],
]) {
    test(`${name} percentile clamps crossings and resumes with accepted estimates`, () => {
        const doc = new FakeRasterControlDocument();
        const received = [];
        const view = new RasterPercentileControlsView(doc, settings => {
            received.push(settings);
            view.render(RASTER_STATISTICS, DEFAULT_RASTER_STYLE, settings, true, "");
        });
        const initial = { ...SETTINGS, rescale: true };
        view.render(RASTER_STATISTICS, DEFAULT_RASTER_STYLE, initial, true, "");
        const input = view.bar.inputs[name];
        input.focus();
        for (let index = 0; index < requested.length; index++) {
            input.value = String(requested[index]);
            input.dispatchEvent(new Event("input"));
            const expected = { ...initial, [name]: accepted[index] };
            assert.deepEqual(received.at(-1), expected);
            assert.equal(view.bar.inputs[name], input);
            assert.equal(doc.activeElement, input);
            assert.equal(input.value, String(accepted[index]));
            assert.equal(input.getAttribute("aria-invalid"), "false");
            assert.equal(view.status.textContent, "");
            assert.equal(view.rescaleInput.disabled, false);
            assert.deepEqual(view.markers.map(marker => marker.value),
                ["lower", "middle", "upper"].map(stop =>
                    estimateRasterHistogramPercentile(RASTER_STATISTICS, expected[stop])));
            assert.ok(input.getAttribute("aria-valuetext").startsWith(`${accepted[index]}%`));
        }
        view.dispose();
    });
}

test("adjacent percentile labels stay ordered at the center and both ends of the scale", () => {
    const view = new RasterPercentileControlsView(new FakeRasterControlDocument(), () => {});
    for (const settings of [
        { lower: 0, middle: 1, upper: 2, rescale: false },
        { lower: 49, middle: 50, upper: 51, rescale: false },
        { lower: 98, middle: 99, upper: 100, rescale: false },
    ]) {
        for (const name of ["lower", "middle", "upper"]) {
            for (const requested of [0, 100]) {
                view.render(RASTER_STATISTICS, DEFAULT_RASTER_STYLE, settings, true, "");
                assert.match(view.bar.inputs.middle.getAttribute("aria-description"), /Move /);
                view.bar.inputs[name].value = String(requested);
                view.bar.inputs[name].dispatchEvent(new Event("input"));
                const accepted = view.settings;
                assert.ok(0 <= accepted.lower && accepted.lower < accepted.middle &&
                    accepted.middle < accepted.upper && accepted.upper <= 100);
                for (const other of ["lower", "middle", "upper"].filter(stop => stop !== name)) {
                    assert.equal(accepted[other], settings[other]);
                }
            }
        }
    }
    view.dispose();
});

test("percentile markers sample all parts of a custom color ramp", () => {
    const view = new RasterPercentileControlsView(new FakeRasterControlDocument(), () => {});
    const style = {minimum: -4, minimumColor: "#000000", maximum: 20, maximumColor: "#ffffff",
        interiorStops: [{value: 2, color: "#ff0000", opacity: 0.75}, {value: 4, color: "#0000ff", opacity: 1}]};
    view.render(RASTER_STATISTICS, style, SETTINGS, true, "");
    assert.deepEqual(view.markers.map(marker => marker.color), ["#000000", "#800080", "#ffffff"]);
    view.dispose();
});

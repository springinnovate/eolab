import assert from "node:assert/strict";
import test from "node:test";

import {
    RasterAppearanceControlsView,
} from "../../src/raster/appearance-controls-view.js";
import { DEFAULT_RASTER_STYLE, RASTER_COLOR_PALETTES, validateRasterStyle } from "../../src/raster/style.js";
import {
    FakeRasterControlDocument,
} from "../../test-support/raster/fake-controls-document.js";

/** Find editable controls in a rendered stop row, using the current selection by default.
 * @param {FakeRasterControlDocument} doc Mounted controls.
 * @param {number} [index] Explicit zero-based row.
 * @return {{choice:HTMLButtonElement,remove:HTMLButtonElement,value:HTMLInputElement,color:HTMLInputElement,hex:HTMLInputElement,opacity:HTMLInputElement}} Buttons and fields for this stop.
 */
function stopFields(doc, index) {
    const rows = doc.querySelector("#raster-stop-choices").children;
    const row = index === undefined
        ? rows.find(item => item.querySelector("button").getAttribute("aria-pressed") === "true")
        : rows[index];
    const [choice, remove] = row.querySelectorAll("button");
    const [value, color, hex, opacity] = row.querySelectorAll("input");
    return {choice, remove, value, color, hex, opacity};
}

test("appearance adapter owns style reads, direct presentation, and listeners", () => {
    const documentContext = new FakeRasterControlDocument();
    const view = new RasterAppearanceControlsView(documentContext);
    const received = [];
    view.populatePalettes({ viridis: { label: "Viridis" } });
    view.setStyle({...DEFAULT_RASTER_STYLE, midpoint: 0}, "viridis", {lower: 5, middle: 50, upper: 95});
    assert.equal(view.readStyle().midpoint, 0);
    assert.equal(view.legendLabels.minimum.textContent, "0 (5th and 50th percentiles)");
    assert.equal(view.legendLabels.midpoint.hidden, true);
    view.setStyle({...DEFAULT_RASTER_STYLE, midpoint: 0, maximum: 0}, "viridis");
    assert.equal(view.legendLabels.midpoint.hidden, false);
    assert.ok(view.legend.classList.contains("raster-legend-classes"));
    view.setStyle(DEFAULT_RASTER_STYLE, "viridis");
    assert.equal(view.legend.classList.contains("raster-legend-classes"), false);
    view.bind({
        onStyleInput: (isColor) => received.push(["input", isColor]),
        onStyleChange: () => received.push(["change"]),
        onPaletteChange: () => received.push(["palette"]),
        onResetStyle: () => received.push(["reset"]),
    });
    documentContext.querySelector("#raster-appearance-controls").hidden = true;
    view.setActiveRasterAvailable(true);
    assert.equal(
        documentContext.querySelector("#raster-appearance-controls").hidden,
        false
    );
    assert.equal(
        documentContext.querySelector("#raster-appearance-controls")
            .getAttribute("aria-hidden"),
        "false"
    );

    stopFields(documentContext).color
        .dispatchEvent(new Event("input"));
    stopFields(documentContext).value
        .dispatchEvent(new Event("change"));
    documentContext.querySelector("#raster-palette")
        .dispatchEvent(new Event("change"));
    documentContext.querySelector("#reset-raster-style")
        .dispatchEvent(new Event("click"));

    assert.deepEqual(view.readStyle(), DEFAULT_RASTER_STYLE);
    assert.equal(view.getPaletteName(), "viridis");
    assert.equal(
        documentContext.querySelector("#raster-palette").children.length,
        2
    );
    assert.deepEqual(received, [
        ["input", true],
        ["change"],
        ["palette"],
        ["reset"],
    ]);
    view.reverseColorsButton.dispatchEvent(new Event("click"));
    assert.deepEqual(view.readStyle(), {
        ...DEFAULT_RASTER_STYLE,
        minimumColor: DEFAULT_RASTER_STYLE.maximumColor,
        maximumColor: DEFAULT_RASTER_STYLE.minimumColor,
    });
    view.reverseColorsButton.dispatchEvent(new Event("click"));
    assert.deepEqual(received.slice(4), [["input", true], ["change"], ["input", true], ["change"]]);
    view.setEnabled(false);
    assert.equal(view.reverseColorsButton.disabled, true);
    view.setEnabled(true);
    assert.equal(view.reverseColorsButton.disabled, false);

    view.setActiveRasterAvailable(false);
    assert.equal(
        documentContext.querySelector("#raster-appearance-controls").hidden,
        true
    );
    assert.equal(
        documentContext.querySelector("#raster-appearance-controls")
            .getAttribute("aria-hidden"),
        "true"
    );
    view.setActiveRasterAvailable(true);
    assert.equal(
        documentContext.querySelector("#raster-appearance-controls").hidden,
        false
    );
    assert.equal(
        documentContext.querySelector("#raster-appearance-controls")
            .getAttribute("aria-hidden"),
        "false"
    );
    assert.deepEqual(view.readStyle(), DEFAULT_RASTER_STYLE);
    assert.equal(view.getPaletteName(), "viridis");

    const error = Object.assign(new Error("Invalid colors"), {
        fieldGroup: "colors",
    });
    view.renderStyleError(error);
    assert.equal(
        stopFields(documentContext).hex
            .getAttribute("aria-invalid"),
        "true"
    );
    view.setStatus("Applied the Viridis palette.");
    assert.equal(
        documentContext.querySelector("#raster-appearance-status").textContent,
        "Applied the Viridis palette."
    );
    assert.throws(
        () => view.setStatus(null),
        /Raster appearance status must be a string/
    );
    view.unbind();
    documentContext.querySelector("#reset-raster-style")
        .dispatchEvent(new Event("click"));
    view.reverseColorsButton.dispatchEvent(new Event("click"));
    assert.deepEqual(view.readStyle(), DEFAULT_RASTER_STYLE);
    assert.equal(received.length, 8);
});

test("palette choices preview the current stops, including edited colors and opacity", () => {
    const view = new RasterAppearanceControlsView(new FakeRasterControlDocument());
    view.populatePalettes(RASTER_COLOR_PALETTES);
    const viridis = view.palette.children.find(option => option.value === "viridis");
    const custom = view.palette.children.at(-1);
    view.setStyle({...DEFAULT_RASTER_STYLE, midpoint: 25}, "blue-yellow-red");
    assert.equal(viridis.style.getPropertyValue("--palette-preview"),
        "linear-gradient(90deg, #440154 0%, #21918c 25%, #fde725 100%)");
    for (const [name, label, low, middle, high] of [
        ["dry-wet", "Dry–wet", "#914612", "#f7f2df", "#006d71"],
        ["blues", "Blues", "#dceff9", "#50a6d4", "#073a78"],
        ["greens", "Greens", "#eef5c6", "#77ba64", "#00553f"],
        ["plum", "Plum", "#f3eaf7", "#b17ac3", "#501762"],
        ["rust-indigo", "Rust–indigo", "#b74315", "#f5f3ee", "#504198"],
    ]) {
        const option = view.palette.children.find(choice => choice.value === name);
        assert.equal(option?.textContent, label);
        assert.equal(option.style.getPropertyValue("--palette-preview"),
            `linear-gradient(90deg, ${low} 0%, ${middle} 25%, ${high} 100%)`);
    }
    assert.equal(view.palette.style.getPropertyValue("--palette-preview"),
        "linear-gradient(90deg, #2b83ba 0%, #ffffbf 25%, #d7191c 100%)");

    view.setPaletteName("custom");
    view.renderLegend({...DEFAULT_RASTER_STYLE, minimumColor: "#dd4422", minimumOpacity: 0.5});
    const preview = custom.style.getPropertyValue("--palette-preview");
    assert.match(preview, /#dd442280 0%/);
    assert.equal(view.palette.style.getPropertyValue("--palette-preview"), preview);
    assert.match(view.legend.style.backgroundImage, /#dd442280 20%/, "the editor leaves space to move the first stop");
    assert.match(viridis.style.getPropertyValue("--palette-preview"), /#44015480 0%/);
});

test("appearance adapter requires its semantic subgroup root", () => {
    assert.throws(
        () => new RasterAppearanceControlsView({ querySelector: () => null }),
        /Required raster control is missing: #raster-appearance-controls/
    );
});

test("one exact value has its own editor, validation and swatch alongside the gradient", () => {
    const doc = new FakeRasterControlDocument();
    const view = new RasterAppearanceControlsView(doc);
    const events = [];
    view.bind({ onValueOverrideInput: () => events.push("override"), onStyleChange: () => events.push("commit") });
    const gradient = { ...DEFAULT_RASTER_STYLE, minimumOpacity: 0.49999 };
    view.setStyle(gradient, "viridis");
    const add = doc.querySelector("#add-raster-exact-value");
    const remove = doc.querySelector("#remove-raster-exact-value");
    const fields = doc.querySelector("#raster-value-override-fields");
    const value = doc.querySelector("#raster-override-value");
    assert.equal(fields.hidden, true);
    assert.equal(add.disabled, false);
    add.click();
    assert.equal(fields.hidden, false);
    assert.equal(doc.activeElement, value);
    assert.equal(add.disabled, true, "only one exact value may be added");
    value.value = "-9999.5";
    doc.querySelector("#raster-override-opacity").value = "35";
    const color = doc.querySelector("#raster-override-color");
    color.value = "#226699";
    color.dispatchEvent(new Event("input"));
    color.dispatchEvent(new Event("change"));
    const override = { value: -9999.5, opacity: 0.35, color: "#226699" };
    assert.deepEqual(view.readStyle(), { ...gradient, valueOverride: override });
    assert.deepEqual(events, ["commit", "override", "commit"]);
    assert.equal(view.getPaletteName(), "viridis");
    view.renderLegend(view.readStyle());
    const [entry] = doc.querySelector("#raster-override-legend").children;
    assert.equal(entry.children[1].textContent, "Value -9999.5 · 35% opacity");
    assert.equal(entry.children[0].children[0].style.opacity, "0.35");
    value.value = "";
    assert.throws(() => validateRasterStyle(view.readStyle()), error => {
        view.renderStyleError(error);
        return value.getAttribute("aria-invalid") === "true" && doc.querySelector("#raster-override-error").textContent !== "";
    });
    remove.click();
    assert.equal(fields.hidden, true);
    assert.equal(doc.activeElement, add);
    assert.equal(add.disabled, false);
    assert.deepEqual(view.readStyle(), gradient);
    view.setStyle({...gradient, valueOverride: override}, "viridis");
    assert.equal(fields.hidden, false, "a previously saved exact value reopens for editing");
    assert.equal(add.disabled, true);
    assert.deepEqual(view.readStyle().valueOverride, override);
    view.setEnabled(false);
    assert.equal(add.disabled, true);
    assert.equal(remove.disabled, true);
    assert.equal(color.disabled, true);
    view.unbind();
});

test("open-ended color ranges use ordered swatches alongside the gradient", () => {
    const doc = new FakeRasterControlDocument();
    const view = new RasterAppearanceControlsView(doc);
    view.setStyle(DEFAULT_RASTER_STYLE, "viridis");
    view.bind({onValueOverrideInput() {}, onStyleChange() {}});
    const add = doc.querySelector("#add-raster-color-range");
    const rows = doc.querySelector("#raster-color-ranges");
    add.dispatchEvent(new Event("click"));
    const [lowFrom, lowThrough, lowColor] = rows.children[0].querySelectorAll("input");
    assert.equal(doc.activeElement, lowFrom);
    assert.throws(() => validateRasterStyle(view.readStyle()), error => {
        view.renderStyleError(error);
        return lowThrough.getAttribute("aria-invalid") === "true" && /lower or upper/.test(error.message);
    });
    lowThrough.value = "1";
    lowColor.value = "#004466";
    add.dispatchEvent(new Event("click"));
    const [highFrom] = rows.children[1].querySelectorAll("input");
    highFrom.value = "100";
    const style = validateRasterStyle(view.readStyle());
    assert.deepEqual(style.rangeOverrides, [
        {minimum: null, maximum: 1, color: "#004466", opacity: 1},
        {minimum: 100, maximum: null, color: "#ff00ff", opacity: 1},
    ]);
    view.setStyle(style, "viridis");
    assert.deepEqual(view.readStyle(), style);
    const legend = doc.querySelector("#raster-override-legend");
    assert.deepEqual(legend.children.map(row => row.children[1].textContent),
        ["Value ≤ 1 · 100% opacity", "Value ≥ 100 · 100% opacity"]);
    view.setEnabled(false);
    assert.ok(add.disabled && rows.children.every(row => row.disabled));
    view.setStyle(DEFAULT_RASTER_STYLE, "viridis");
    assert.equal(legend.hidden, true);
    assert.equal(rows.children.length, 0);
    view.unbind();
});

test("each table row edits its stop and keeps the swatch, exact color and opacity together", () => {
    const doc = new FakeRasterControlDocument();
    const view = new RasterAppearanceControlsView(doc);
    const applied = [];
    view.bind({
        onStyleInput() {
            try { validateRasterStyle(view.readStyle()); view.renderStyleError(); }
            catch (error) { view.renderStyleError(error); }
        },
        onStyleChange() { applied.push(validateRasterStyle(view.readStyle())); },
    });
    view.setStyle({...DEFAULT_RASTER_STYLE, minimum: -10, minimumOpacity: 0}, "custom", null, "°C");
    const rows = doc.querySelector("#raster-stop-choices").children;
    assert.deepEqual(rows.map(row => row.querySelectorAll("input").length), [4, 4, 4]);
    assert.equal(doc.querySelector("#raster-stop-heading").textContent, "Value (°C)");
    const [value, swatch, hex, opacity] = rows[0].querySelectorAll("input");
    assert.equal(opacity.value, "0");
    hex.value = "#aB";
    hex.dispatchEvent(new Event("input"));
    assert.equal(hex.getAttribute("aria-invalid"), "true");
    assert.ok(view.reverseColorsButton.disabled);
    doc.querySelector("#add-raster-stop-after").click();
    assert.equal(rows.length, 3);
    assert.equal(hex.value, "#aB");
    assert.equal(swatch.value, DEFAULT_RASTER_STYLE.minimumColor);
    hex.value = "#aB10Fe";
    hex.dispatchEvent(new Event("input"));
    assert.equal(hex.getAttribute("aria-invalid"), null);
    assert.equal(view.reverseColorsButton.disabled, false);
    assert.equal(swatch.value, "#ab10fe");
    assert.equal(doc.querySelector("#raster-stop-markers").children[0].getAttribute("aria-pressed"), "true");
    value.focus();
    value.value = "55.000005";
    value.dispatchEvent(new Event("input"));
    value.dispatchEvent(new Event("change"));
    assert.ok(doc.activeElement === value);
    assert.ok(stopFields(doc, 1).value === value);
    assert.equal(applied[0].midpoint, 55.000005);
    assert.equal(applied[0].midpointColor, "#ab10fe");
    assert.equal(applied[0].midpointOpacity, 0);
    swatch.value = "#ff00aa";
    swatch.dispatchEvent(new Event("input"));
    assert.equal(hex.value, "#ff00aa");
    stopFields(doc, 2).remove.click();
    assert.equal(applied.at(-1).maximum, 55.000005);
    assert.equal(applied.at(-1).maximumColor, "#ff00aa");
    view.setStyle(DEFAULT_RASTER_STYLE, "custom", null, "");
    assert.equal(doc.querySelector("#raster-stop-heading").textContent, "Value");
    doc.querySelector("#add-raster-stop-before").click();
    const duplicate = stopFields(doc, 1).value;
    duplicate.value = "0";
    duplicate.dispatchEvent(new Event("input"));
    const last = stopFields(doc, 3);
    last.hex.value = "#14789c";
    last.hex.dispatchEvent(new Event("input"));
    assert.equal(duplicate.getAttribute("aria-invalid"), "true");
    assert.equal(stopFields(doc, 0).value.getAttribute("aria-invalid"), "true");
    assert.equal(last.value.getAttribute("aria-invalid"), null);
    assert.equal(last.color.value, "#14789c");
    duplicate.value = "25";
    duplicate.dispatchEvent(new Event("input"));
    duplicate.dispatchEvent(new Event("change"));
    assert.equal(applied.at(-1).maximumColor, "#14789c");
    view.unbind();
});

test("opacity controls convert percent, validate blanks, and share the edit lifecycle", () => {
    const doc = new FakeRasterControlDocument();
    const view = new RasterAppearanceControlsView(doc);
    const events = [];
    view.bind({ onStyleInput: value => events.push(value), onStyleChange: () => events.push("commit") });
    view.setStyle({ ...DEFAULT_RASTER_STYLE, minimumOpacity: 0, midpointOpacity: 0.35 }, "viridis");
    const input = stopFields(doc).opacity;
    assert.equal(input.value, "35");
    assert.equal(view.readStyle().minimumOpacity, 0);
    assert.equal(view.readStyle().midpointOpacity, 0.35);
    input.value = "75";
    input.dispatchEvent(new Event("input"));
    input.dispatchEvent(new Event("change"));
    assert.deepEqual(events, [false, "commit"]);
    assert.equal(view.getPaletteName(), "viridis", "opacity does not change the RGB palette");
    assert.equal(view.readStyle().midpointOpacity, 0.75);
    input.value = "7.5e-3";
    assert.equal(view.readStyle().midpointOpacity, 0.000075);
    input.value = "";
    let error;
    try { validateRasterStyle(view.readStyle()); } catch (caught) { error = caught; }
    view.renderStyleError(error);
    assert.equal(input.getAttribute("aria-invalid"), "true");
    assert.equal(stopFields(doc).value.getAttribute("aria-invalid"), null);
    view.setStyle(DEFAULT_RASTER_STYLE, "blue-yellow-red");
    assert.equal(input.value, "100");
    assert.equal(input.getAttribute("aria-invalid"), null);
    view.setEnabled(false);
    assert.equal(input.disabled, true);
    view.unbind();
    input.dispatchEvent(new Event("input"));
    assert.equal(events.length, 2);
});

test("add, sort and remove color stops without separating each value from its appearance", () => {
    const doc = new FakeRasterControlDocument();
    const view = new RasterAppearanceControlsView(doc);
    const edits = [];
    view.bind({onStyleInput: color => edits.push(color), onStyleChange: () => edits.push("commit")});
    const style = {...DEFAULT_RASTER_STYLE, minimumOpacity: 0,
        valueOverride: {value: 0, color: "#112233", opacity: 0.2}};
    view.setStyle(style, "blue-yellow-red");
    const choices = doc.querySelector("#raster-stop-choices");
    const before = doc.querySelector("#add-raster-stop-before");
    const after = doc.querySelector("#add-raster-stop-after");
    assert.equal(choices.children.length, 3);
    before.click();
    assert.equal(choices.children.length, 4);
    const {value, color, opacity} = stopFields(doc);
    assert.equal(doc.activeElement, value);
    assert.equal(Number(value.value), 25);
    assert.equal(value.selectedText, "25");
    assert.equal(color.value, "#95c1bd");
    assert.equal(opacity.value, "50");
    assert.deepEqual(edits, [true, "commit"]);
    assert.deepEqual(validateRasterStyle(view.readStyle()).valueOverride, style.valueOverride);
    value.value = "99.5";
    value.dispatchEvent(new Event("input"));
    value.dispatchEvent(new Event("change"));
    stopFields(doc, 1).choice.click();
    assert.equal(Number(stopFields(doc).value.value), 50);
    stopFields(doc, 2).choice.click();
    assert.equal(Number(value.value), 99.5);
    assert.equal(color.value, "#95c1bd");
    assert.equal(opacity.value, "50");
    view.reverseColorsButton.click();
    assert.equal(color.value, style.midpointColor);
    assert.equal(opacity.value, "50");
    view.reverseColorsButton.click();
    stopFields(doc).remove.click();
    assert.deepEqual(view.readStyle(), style);
    stopFields(doc, 0).choice.click();
    before.click();
    assert.equal(Number(stopFields(doc).value.value), -25);
    assert.equal(stopFields(doc).opacity.value, "0");
    stopFields(doc).remove.click();
    stopFields(doc, 2).choice.click();
    after.click();
    assert.equal(Number(stopFields(doc).value.value), 125);
    stopFields(doc).remove.click();
    stopFields(doc).remove.click();
    assert.equal(choices.children.length, 2);
    assert.equal(stopFields(doc).remove.disabled, true);
    assert.equal(validateRasterStyle(view.readStyle()).maximum, 50);
    view.setEnabled(false);
    assert.ok(before.disabled && after.disabled && choices.querySelectorAll("button").every(button => button.disabled));
    view.setEnabled(true);
    // A rounded midpoint in raster units must not shift a half-channel or the opacity percentage.
    view.setStyle({...style, minimum: 0.05, minimumColor: "#eb8d6e", minimumOpacity: 0.275,
        midpoint: 0.09816814959049225, midpointColor: "#ffffbf"}, "custom");
    stopFields(doc, 0).choice.click();
    after.click();
    assert.equal(stopFields(doc).opacity.value, "63.75");
    assert.equal(stopFields(doc).color.value, "#f5c697");
    view.unbind();
    const previous = edits.length;
    after.click();
    assert.equal(edits.length, previous);
});

test("the ruler stays fixed as endpoints move and each gradient click has a visible result", () => {
    const doc = new FakeRasterControlDocument();
    const view = new RasterAppearanceControlsView(doc);
    view.bind({onStyleInput() {}, onStyleChange: () => view.renderLegend(validateRasterStyle(view.readStyle()))});
    view.setStyle({...DEFAULT_RASTER_STYLE, minimum: 10, midpoint: 25, maximum: 40}, "blue-yellow-red", null, "°C");
    doc.createElement("div").append(...Object.values(view.legendLabels));
    view.legend.clientWidth = 500;
    view.legend.getBoundingClientRect = () => ({left: 0, width: 500});
    doc.defaultView.matchMedia = () => ({matches: false});
    const markers = doc.querySelector("#raster-stop-markers").children;
    const position = doc.querySelector("#raster-stop-position");
    const first = markers[0];
    first.setPointerCapture = () => {};
    first.dispatchEvent(Object.assign(new Event("pointerdown"), {button: 0, pointerId: 1, clientX: 100}));
    first.dispatchEvent(Object.assign(new Event("pointermove"), {pointerId: 1, clientX: 40}));
    assert.equal(first.style.left, "8%", "the handle follows the pointer to 40 of 500 pixels");
    assert.equal(markers[1].style.left, "50%");
    assert.equal(markers[2].style.left, "80%");
    first.dispatchEvent(Object.assign(new Event("pointerup"), {pointerId: 1, clientX: 40}));
    assert.equal(view.readStyle().minimum, 4);
    assert.match(view.legend.style.backgroundImage, / 8%, .* 50%, .* 80%/);
    assert.equal(view.legendLabels.minimum.textContent, "0");
    assert.equal(view.legendLabels.maximum.textContent, "50");
    view.legend.dispatchEvent(Object.assign(new Event("pointermove"), {clientX: 150}));
    assert.match(position.textContent, /Add at 15 °C/);
    view.legend.dispatchEvent(Object.assign(new Event("click"), {clientX: 150}));
    assert.equal(stopFields(doc).value.valueAsNumber, 15);
    assert.match(position.textContent, /Added.*15 °C/);
    view.legend.dispatchEvent(Object.assign(new Event("click"), {clientX: 250}));
    assert.equal(stopFields(doc).value.valueAsNumber, 25);
    assert.equal(doc.querySelector("#raster-stop-markers").children.length, 4);
    assert.match(position.textContent, /Selected.*25 °C/);
    const bad = stopFields(doc, 0).hex;
    bad.value = "#12";
    view.renderStyleError(Object.assign(new Error("Use a hex color."), {fieldGroup: "colors"}));
    view.legend.dispatchEvent(Object.assign(new Event("click"), {clientX: 220}));
    assert.equal(bad.value, "#12");
    assert.match(position.textContent, /[Cc]orrect/);
    view.unbind();
});

test("gradient clicks interpolate at actual values, drags preview until release, and arrow keys keep decimals", () => {
    const doc = new FakeRasterControlDocument();
    const view = new RasterAppearanceControlsView(doc);
    const commits = [];
    view.bind({onStyleInput() {}, onStyleChange: () => {
        const style = validateRasterStyle(view.readStyle());
        commits.push(style);
        view.renderLegend(style);
    }});
    view.setStyle({...DEFAULT_RASTER_STYLE, midpoint: 20, maximum: 120}, "blue-yellow-red");
    doc.createElement("div").append(...Object.values(view.legendLabels));
    // Preserve one data unit per pixel and the previous pointer targets inside the padded scale.
    view.legend.clientWidth = 200;
    view.legend.getBoundingClientRect = () => ({left: -40, width: 200});
    doc.defaultView.matchMedia = () => ({matches: false});
    const position = doc.querySelector("#raster-stop-position");
    view.legend.dispatchEvent(Object.assign(new Event("pointermove"), {clientX: 30}));
    assert.equal(position.textContent, "+ Add at 30 · 35%");
    assert.equal(commits.length, 0);
    view.legend.dispatchEvent(Object.assign(new Event("click"), {clientX: 70}));
    const value = stopFields(doc).value;
    const markers = doc.querySelector("#raster-stop-markers");
    assert.equal(Number(value.value), 70);
    assert.deepEqual(commits[0].interiorStops[1], {value: 70, color: "#eb8c6e", opacity: 1});
    const movable = markers.children[2];
    const capture = [];
    movable.setPointerCapture = id => capture.push(id);
    movable.dispatchEvent(Object.assign(new Event("pointerdown"), {button: 0, pointerId: 8, clientX: 70}));
    assert.deepEqual(capture, [8]);
    movable.dispatchEvent(Object.assign(new Event("pointermove"), {pointerId: 8, clientX: 90}));
    assert.equal(Number(value.value), 90);
    assert.match(view.legend.style.backgroundImage, /65%/);
    assert.equal(commits.length, 1, "Intermediate pointer positions stay local to the editor");
    movable.dispatchEvent(Object.assign(new Event("pointerup"), {pointerId: 8, clientX: 90}));
    assert.equal(commits[1].interiorStops[1].value, 90);
    movable.dispatchEvent(Object.assign(new Event("pointerdown"), {button: 0, pointerId: 10, clientX: 90}));
    movable.dispatchEvent(Object.assign(new Event("pointermove"), {pointerId: 10, clientX: 54}));
    doc.defaultView.dispatchEvent(Object.assign(new Event("keydown"), {key: "Escape"}));
    movable.dispatchEvent(Object.assign(new Event("pointerup"), {pointerId: 10, clientX: 54}));
    assert.equal(Number(value.value), 90, "Escape cancels the gesture before closing the editor");
    assert.equal(commits.length, 2);
    movable.dispatchEvent(Object.assign(new Event("pointerdown"), {button: 0, pointerId: 9, clientX: 90}));
    movable.dispatchEvent(Object.assign(new Event("pointermove"), {pointerId: 9, clientX: 60}));
    stopFields(doc, 0).value.dispatchEvent(new Event("focus"));
    movable.dispatchEvent(Object.assign(new Event("lostpointercapture"), {pointerId: 9}));
    assert.equal(view.readStyle().minimum, 0);
    assert.equal(Number(value.value), 90);
    assert.equal(commits.length, 2);
    value.value = "90.25";
    value.dispatchEvent(new Event("change"));
    movable.dispatchEvent(Object.assign(new Event("keydown"), {key: "ArrowRight"}));
    assert.equal(commits.at(-1).interiorStops[1].value, 91.25);
    assert.equal(markers.children[1].getAttribute("data-crowded"), "");
    stopFields(doc, 1).choice.click();
    assert.equal(markers.children[1].getAttribute("data-crowded"), null);
    assert.equal(Number(stopFields(doc).value.value), 20);
    doc.querySelector("#add-raster-stop").click();
    assert.equal(Number(stopFields(doc).value.value), 55.625);
    markers.children[2].dispatchEvent(Object.assign(new Event("keydown"), {key: "Delete"}));
    assert.equal(markers.children.length, 4);
    assert.equal(commits.at(-1).interiorStops[1].value, 91.25);
    view.setStyle({...DEFAULT_RASTER_STYLE, minimum: 0.45, midpoint: 200, maximum: 399.7}, "blue-yellow-red", null, "m");
    view.legend.clientWidth = 320;
    view.legend.getBoundingClientRect = () => ({left: 0, width: 320});
    for (const [clientX, expected] of [[64, "Select 0.45 m · 20%"], [255.9, "Select 399.7 m · 80%"]]) {
        view.legend.dispatchEvent(Object.assign(new Event("pointermove"), {clientX}));
        assert.equal(position.textContent, expected);
        view.legend.dispatchEvent(Object.assign(new Event("click"), {clientX}));
        assert.equal(markers.children.length, 3);
    }
    view.unbind();
});

test("select and separate tied percentile values before inserting another stop", () => {
    const doc = new FakeRasterControlDocument();
    const view = new RasterAppearanceControlsView(doc);
    view.bind({onStyleInput() {}, onStyleChange: () => validateRasterStyle(view.readStyle())});
    view.setStyle({...DEFAULT_RASTER_STYLE, midpoint: 0}, "blue-yellow-red");
    const choices = doc.querySelector("#raster-stop-choices");
    assert.deepEqual(choices.children.map(row => row.querySelector("button").title), ["0 (minimum)", "0 (midpoint)", "100"]);
    const after = doc.querySelector("#add-raster-stop-after");
    after.click();
    assert.match(doc.querySelector("#raster-style-error").textContent, /share a value/);
    assert.equal(choices.children.length, 3);
    const value = stopFields(doc).value;
    value.value = "10";
    value.dispatchEvent(new Event("change"));
    after.click();
    assert.equal(choices.children.length, 4);
    assert.equal(Number(stopFields(doc).value.value), 55);
    view.unbind();
});

test("appearance mode switches editors without erasing retained continuous or categorical inputs", () => {
    const doc = new FakeRasterControlDocument();
    const view = new RasterAppearanceControlsView(doc);
    const events = [];
    view.bind({ onAppearanceModeChange: mode => events.push(mode) });
    view.setStyle(DEFAULT_RASTER_STYLE, "viridis");
    view.setCategoricalStyle({
        mode: "categorical",
        categories: [{ value: 0, label: "Water", color: "#0022ff", opacity: 0 }],
        unmapped: { color: "#808080", opacity: 1 },
    });
    const mode = doc.querySelector("#raster-appearance-mode");
    mode.value = "categorical";
    mode.dispatchEvent(new Event("change"));
    assert.deepEqual(events, ["categorical"]);
    assert.equal(doc.querySelector("#raster-continuous-controls").hidden, true);
    assert.equal(doc.querySelector("#raster-categorical-editor").hidden, false);
    assert.equal(doc.querySelector("#reset-raster-style").hidden, true);
    assert.deepEqual(view.readStyle(), DEFAULT_RASTER_STYLE);
    assert.equal(view.readCategoricalStyle().categories[0].value, 0);
    view.setAppearanceMode("continuous");
    assert.equal(mode.value, "continuous");
    assert.equal(doc.querySelector("#raster-continuous-controls").hidden, false);
    assert.equal(doc.querySelector("#raster-categorical-editor").hidden, true);
    assert.equal(view.readCategoricalStyle().categories[0].opacity, 0);
    view.setEnabled(false);
    assert.equal(mode.disabled, true);
    assert.equal(doc.querySelector("#raster-unmapped-opacity").disabled, true);
    view.unbind();
    mode.dispatchEvent(new Event("change"));
    assert.deepEqual(events, ["categorical"]);
});

test("appearance mode and target availability discard pending CSV reads", async t => {
    for (const [name, transition] of [
        ["continuous mode", view => view.setAppearanceMode("continuous")],
        ["unavailable target", view => view.setActiveRasterAvailable(false)],
        ["explicit cancellation", view => view.cancelCategoricalImport()],
    ]) {
        await t.test(name, async () => {
            const doc = new FakeRasterControlDocument();
            const view = new RasterAppearanceControlsView(doc);
            view.bind({ onCategoricalStyleChange: () => assert.fail("Late import cannot commit") });
            view.setAppearanceMode("categorical");
            let resolveRead;
            const fileRead = new Promise(resolve => { resolveRead = resolve; });
            const input = doc.querySelector("#raster-category-csv-file");
            input.files = [{ name: "pending.csv", size: 100, arrayBuffer: () => fileRead }];
            input.dispatchEvent(new Event("change"));
            transition(view);
            resolveRead(new TextEncoder().encode("value,label,color\n1,Forest,#112233").buffer);
            await new Promise(resolve => setImmediate(resolve));
            assert.equal(doc.querySelector("#raster-category-csv-preview").hidden, true);
            assert.equal(doc.querySelector("#raster-category-csv-status").textContent, "");
            assert.equal(doc.querySelector("#apply-raster-category-csv").disabled, true);
            assert.throws(() => view.readCategoricalStyle(), /Category 1 value/);
        });
    }
});

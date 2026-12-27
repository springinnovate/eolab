import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";

import { createVectorMapLayerAdapter } from "../../src/vector/map-layer-adapter.js";
import { VectorStyleControls } from "../../src/vector/style-controls.js";
import { MapLayerStyleEditor } from "../../src/map-layers/style-editor.js";
import { classifyVectorNumbers, summarizeVectorCategories } from "../../src/vector/api.js";
import { FakeRasterControlDocument } from "../../test-support/raster/fake-controls-document.js";
import { SUMMARY_MARKUP, SummaryControlDocument } from "../../test-support/processing/summary-document.js";

/**
 * Create a deterministic timeout queue for debounce assertions.
 *
 * @return {Object} Injectable timer functions and test inspection helpers.
 */
function debounceClock() {
    let nextHandle = 0;
    const callbacks = new Map();
    return {
        /**
         * Retain one callback until the clock is flushed.
         * @param {() => void} callback Scheduled callback.
         * @return {number} Opaque timeout handle.
         */
        schedule(callback) {
            assert.ok(this === undefined, "the scheduler must be callable without a receiver");
            const handle = ++nextHandle;
            callbacks.set(handle, callback);
            return handle;
        },
        /**
         * Remove one scheduled callback.
         * @param {number} handle Opaque timeout handle.
         * @return {void}
         */
        cancel(handle) {
            assert.ok(this === undefined, "the cancellation callback must be callable without a receiver");
            callbacks.delete(handle);
        },
        /** Run every currently scheduled callback once. @return {void} */
        flush() {
            const current = [...callbacks.values()];
            callbacks.clear();
            for (const callback of current) callback();
        },
        /**
         * Return the number of callbacks waiting for the quiet period.
         * @return {number} Pending callback count.
         */
        pendingCount() {
            return callbacks.size;
        },
    };
}

/**
 * Flush the debounce clock and promise continuations.
 * @param {Object} fixture Style control test fixture.
 * @return {Promise<void>} Resolves after automatic style application settles.
 */
async function settleStyle(fixture) {
    fixture.clock.flush();
    await nextTurn();
}

/** Mount the color-mode radios declared in the page, including their shared selection and change event.
 * @param {FakeRasterControlDocument} documentContext Document hosting the controls under test.
 * @return {(mode:string)=>void} Click a color choice as a user would.
 */
function mountColorModes(documentContext) {
    const group = documentContext.querySelector("#vector-style-mode");
    const fieldset = SUMMARY_MARKUP.match(/<fieldset\b[^>]*id="vector-style-mode"[^>]*>([\s\S]*?)<\/fieldset>/)[1];
    const radios = new Map();
    let selected;
    let groupName;
    for (const [tag] of fieldset.matchAll(/<input\b[^>]*type="radio"[^>]*>/g)) {
        const value = tag.match(/\bvalue="([^"]+)"/)[1];
        const name = tag.match(/\bname="([^"]+)"/)[1];
        groupName ??= name;
        assert.equal(name, groupName, "color choices share one native radio group");
        const radio = documentContext.createElement("input");
        radio.type = "radio";
        radio.value = value;
        if (/\bchecked\b/.test(tag)) selected = radio;
        Object.defineProperty(radio, "checked", {
            get: () => selected === radio,
            set: checked => { if (checked) selected = radio; },
        });
        radio.addEventListener("click", () => {
            if (selected === radio) return;
            radio.checked = true;
            group.dispatchEvent(new Event("change", {bubbles: true}));
        });
        group.append(radio);
        radios.set(value, radio);
    }
    group.querySelector = selector => selector === "input:checked" ? selected :
        radios.get(selector.match(/^input\[value="([^"]+)"\]$/)?.[1]) ?? null;
    return mode => radios.get(mode).click();
}

/** Create style controls with a deterministic clock and narrow test target.
 * @param {FakeRasterControlDocument} [documentContext] Test DOM, optionally checked against current markup.
 * @return {Object} Controls, document, clock, applied styles and target factory.
 */
function styleFixture(documentContext = new FakeRasterControlDocument()) {
    const clock = debounceClock();
    const chooseMode = mountColorModes(documentContext);
    const controls = new VectorStyleControls(documentContext, {
        schedule: clock.schedule,
        cancel: clock.cancel,
        debounceMilliseconds: 450,
    });
    const applied = [];
    return {
        controls,
        chooseMode,
        documentContext,
        clock,
        applied,
        target(geometryKind, style) {
            return {
                key: geometryKind,
                style,
                fields: [
                    { name: "name", type: "str" },
                    { name: "value", type: "float" },
                ],
                async summarize(field) {
                    return {
                        field,
                        fieldType: field === "value" ? "float" : "str",
                        values: [
                            { value: { kind: "string", value: "A" }, count: 4 },
                            { value: { kind: "string", value: "B" }, count: 3 },
                            { value: { kind: "string", value: "C" }, count: 1 },
                            { value: { kind: "string", value: "D" }, count: 1 },
                        ],
                        observedDistinctCount: 4,
                        distinctCount: 4,
                        scannedFeatureCount: 10,
                        featureCount: 10,
                        nullCount: 1,
                        unsupportedValueCount: 0,
                        complete: true,
                        defaultLimit: 20,
                        maximumLimit: 50,
                    };
                },
                async classify(field, method, classCount) {
                    return {
                        field,
                        fieldType: "float",
                        method,
                        requestedClassCount: classCount,
                        actualClassCount: 3,
                        classes: [
                            { minimum: null, maximum: 1, count: 4 },
                            { minimum: 1, maximum: 2, count: 3 },
                            { minimum: 2, maximum: null, count: 2 },
                        ],
                        observedMinimum: 0,
                        observedMaximum: 3,
                        numericValueCount: 9,
                        scannedFeatureCount: 10,
                        featureCount: 10,
                        nullCount: 1,
                        unsupportedValueCount: 0,
                        complete: true,
                        defaultClassCount: 5,
                        minimumClassCount: 2,
                        maximumClassCount: 9,
                    };
                },
                async apply(nextStyle) {
                    applied.push(nextStyle);
                    return nextStyle;
                },
            };
        },
    };
}

/**
 * Select one UTF-8 file through the real vector import boundary.
 * @param {Object} fixture Active vector controls fixture.
 * @param {string} text File contents.
 * @return {Promise<void>} Resolves when the preview has finished reading.
 */
async function previewVectorCsv(fixture, text) {
    const bytes = new TextEncoder().encode(text);
    const file = fixture.controls.categoryCsv.controls.file;
    file.files = [{ name: "categories.csv", size: bytes.length, async arrayBuffer() { return bytes.buffer; } }];
    file.dispatchEvent(new Event("change"));
    await nextTurn();
}

/** @return {Object} A geometry-complete single-color polygon fixture. */
function csvPolygonStyle() {
    return { geometryKind: "polygon", fillColor: "#00ff00", fillOpacity: 0.4,
        strokeColor: "#123456", strokeOpacity: 0.8, strokeWidth: 2 };
}

test("vector CSV preview replaces a complete ordered editable table through existing apply", async () => {
    const fixture = styleFixture();
    fixture.controls.show(fixture.target("polygon", csvPolygonStyle()));
    fixture.chooseMode("categories");
    await nextTurn();
    await settleStyle(fixture); fixture.applied.length = 0;
    await previewVectorCsv(fixture, 'value,label,color,opacity\nZ,"<b>Last first</b>",#0000FF,.25\nA,First last,#FF0000,0');
    const csv = fixture.controls.categoryCsv.controls;
    assert.equal(csv.apply.disabled, false);
    const firstRow = csv.rows.children[0];
    assert.deepEqual(Array.from(firstRow.children, cell => cell.textContent), ["1", "Z", "<b>Last first</b>", "#0000ff", "0.25"]);
    assert.equal(firstRow.style.getPropertyValue("--category-color"), "#0000ff");
    assert.equal(csv.rows.children[1].children[4].textContent, "0");
    assert.equal(csv.rows.children[0].children[2].textContent, "<b>Last first</b>");
    assert.equal(fixture.applied.length, 0);
    csv.apply.focus();
    csv.apply.dispatchEvent(new Event("click")); await settleStyle(fixture);
    assert.equal(fixture.documentContext.activeElement, csv.file);
    const table = fixture.applied[0].categorical;
    assert.deepEqual(table.rules.map(rule => rule.value.value), ["Z", "A"]);
    assert.equal(table.rules[0].color, "#0000ff"); assert.equal(table.rules[0].opacity, 0.25);
    assert.equal(table.rules[1].opacity, 0); assert.equal(table.otherColor, "#9ca3af");
    assert.equal(csv.preview.hidden, true); assert.equal(fixture.controls.categoryLimit.disabled, true);
    const fields = fixture.controls.categoryList.children[0].children[1];
    const label = fields.children[0].children[1]; const opacity = fields.children[1].children[1];
    label.value = "Updated label"; label.dispatchEvent(new Event("input"));
    assert.equal(opacity.value, "25");
    assert.equal(opacity.max, "100");
    opacity.value = "50"; opacity.dispatchEvent(new Event("input")); await settleStyle(fixture);
    assert.equal(fixture.applied.at(-1).categorical.rules[0].label, "Updated label");
    assert.equal(fixture.applied.at(-1).categorical.rules[0].opacity, 0.5);
    opacity.value = ""; opacity.dispatchEvent(new Event("input")); await settleStyle(fixture);
    assert.match(fixture.controls.status.textContent, /opacity.*0.*100/); assert.equal(fixture.applied.length, 2);
    fixture.controls.destroy();
});

test("restored imported categories do not require discovery and survive mode changes", async () => {
    const fixture = styleFixture();
    const style = { ...csvPolygonStyle(), categorical: { field: "name", limit: 2, otherColor: "#abcdef", missingColor: "#112233",
        rules: [{ value: { kind: "string", value: "Z" }, label: "Custom Z", color: "#ff0000", opacity: 0 },
            { value: { kind: "string", value: "A" }, label: "Custom A", color: "#00ff00", opacity: 0.5 }] } };
    const target = fixture.target("polygon", JSON.parse(JSON.stringify(style)));
    target.summarize = async () => { assert.fail("Explicit styling must not require a category count"); };
    fixture.controls.show(target);
    fixture.controls.fillOpacity.value = "60"; fixture.controls.fillOpacity.dispatchEvent(new Event("input")); await settleStyle(fixture);
    assert.deepEqual(fixture.applied[0].categorical, style.categorical);
    fixture.chooseMode("single"); await nextTurn(); await settleStyle(fixture);
    fixture.chooseMode("categories"); await nextTurn(); await settleStyle(fixture);
    assert.deepEqual(fixture.applied.at(-1).categorical, style.categorical);
    fixture.controls.destroy();
});

for (const [mode, colors] of [
    ["categorical", { field: "name", limit: 20, otherColor: null, missingColor: null,
        rules: [{ value: { kind: "string", value: "Z" }, label: null, color: "#123456", opacity: 1 }] }],
    ["graduated", { field: "value", method: "quantile", classCount: 3, palette: "blues", missingColor: null,
        rules: [{ minimum: null, maximum: 0, color: "#123456" }, { minimum: 0, maximum: null, color: "#fedcba" }] }],
]) {
    for (const rules of [colors.rules, []]) {
        test(`editing fill opacity preserves ${mode} rules (count ${rules.length})`, async () => {
            const fixture = styleFixture();
            const settings = { ...colors, rules };
            const style = { ...csvPolygonStyle(), [mode]: settings };
            const item = { properties: { "eolab:vector_style": style } };
            const adapter = createVectorMapLayerAdapter({ onTileError() {} });
            const state = adapter.createState({ item, publication: { style } });
            fixture.controls.show({ ...fixture.target("polygon", style), ...adapter.describeStyle({ state }) });
            await nextTurn();
            fixture.controls.fillOpacity.value = "60";
            fixture.controls.fillOpacity.dispatchEvent(new Event("input"));
            await settleStyle(fixture);
            assert.equal(fixture.applied[0].fillOpacity, 0.6);
            assert.deepEqual(fixture.applied[0][mode], settings);
            if (mode === "graduated" && rules.length) {
                assert.equal(fixture.controls.graduatedPalette.value, "custom");
                fixture.controls.graduatedPalette.value = "viridis";
                fixture.controls.graduatedPalette.dispatchEvent(new Event("change"));
                await settleStyle(fixture);
                assert.deepEqual(fixture.applied.at(-1).graduated.rules.map(rule => rule.color),
                    ["#440154", "#fde725"]);
            }
            fixture.controls.destroy();
        });
    }
}

test("an imported table supersedes a late category discovery without changing its values", async () => {
    const fixture = styleFixture(); const target = fixture.target("polygon", csvPolygonStyle());
    const summary = await target.summarize("name"); let complete;
    target.summarize = () => new Promise(resolve => { complete = resolve; });
    fixture.controls.show(target); fixture.chooseMode("categories");
    await previewVectorCsv(fixture, "value,label,color\nZ,Not in the bounded count,#ff0000");
    fixture.controls.categoryCsv.controls.apply.dispatchEvent(new Event("click")); await settleStyle(fixture);
    complete(summary); await nextTurn(); await settleStyle(fixture);
    assert.deepEqual(fixture.applied.at(-1).categorical.rules.map(rule => rule.value.value), ["Z"]);
    fixture.controls.destroy();
});

test("invalid, cancelled and oversize vector files leave the style unchanged", async () => {
    const fixture = styleFixture(); fixture.controls.show(fixture.target("polygon", csvPolygonStyle()));
    fixture.chooseMode("categories");
    await nextTurn(); await settleStyle(fixture); fixture.applied.length = 0;
    const csv = fixture.controls.categoryCsv.controls;
    await previewVectorCsv(fixture, "value,label,color\nA,First,#000000\nA,Again,#ffffff");
    assert.equal(csv.apply.disabled, true); assert.match(csv.status.textContent, /CSV row 3/);
    await previewVectorCsv(fixture, "value,label,color\nA,First,#000000");
    csv.cancel.dispatchEvent(new Event("click")); assert.equal(csv.preview.hidden, true);
    csv.file.files = [{ name: "too-big.csv", size: 131073, arrayBuffer() { assert.fail("Oversize files must not be read"); } }];
    csv.file.dispatchEvent(new Event("change")); await nextTurn();
    assert.match(csv.status.textContent, /128 KiB/); assert.equal(csv.apply.disabled, true); assert.equal(fixture.applied.length, 0);
    csv.file.files = [{ name: "invalid-utf8.csv", size: 2, async arrayBuffer() { return new Uint8Array([0xc3, 0x28]).buffer; } }];
    csv.file.dispatchEvent(new Event("change")); await nextTurn();
    assert.match(csv.status.textContent, /valid UTF-8/); assert.equal(csv.apply.disabled, true);
    fixture.controls.destroy();
});

test("field, target, mode, cancellation and closing invalidate outstanding vector CSV reads", async () => {
    for (const transition of ["field", "target", "mode", "cancel", "close"]) {
        const fixture = styleFixture(); fixture.controls.show(fixture.target("polygon", csvPolygonStyle()));
        fixture.chooseMode("categories");
        await nextTurn(); await settleStyle(fixture); fixture.applied.length = 0;
        const csv = fixture.controls.categoryCsv.controls; let complete;
        csv.root.open = true;
        csv.file.files = [{ name: "slow.csv", size: 45, arrayBuffer: () => new Promise(resolve => { complete = resolve; }) }];
        csv.file.dispatchEvent(new Event("change"));
        if (transition === "close") fixture.controls.hide();
        else if (transition === "cancel") csv.cancel.dispatchEvent(new Event("click"));
        else if (transition === "mode") { fixture.chooseMode("single"); }
        else if (transition === "target") { const target = fixture.target("polygon", csvPolygonStyle()); target.key = "different-source"; fixture.controls.show(target); }
        else { fixture.controls.categoryField.value = "value"; fixture.controls.categoryField.dispatchEvent(new Event("change")); }
        complete(new TextEncoder().encode("value,label,color\nA,Wrong field,#000000").buffer);
        await nextTurn();
        assert.equal(csv.preview.hidden, true); assert.equal(csv.apply.disabled, true);
        if (transition === "target") assert.equal(csv.root.open, false);
        if (transition === "cancel") assert.equal(csv.root.open, true);
        assert.equal(fixture.controls.categoryTable, null);
        fixture.controls.destroy();
    }
});

test("vector style controls show fields owned by each geometry", () => {
    const fixture = styleFixture();
    fixture.controls.show(fixture.target("line", {
        geometryKind: "line",
        strokeColor: "#f97316",
        strokeOpacity: 1,
        strokeWidth: 3,
    }));
    assert.equal(fixture.controls.fillGroup.hidden, true);
    assert.equal(fixture.controls.pointGroup.hidden, true);
    assert.equal(fixture.controls.heading.textContent, "Line style");
    assert.equal(fixture.controls.labelEnabled.checked, false);
    assert.equal(fixture.controls.labelField.children.length, 2);
    assert.equal(fixture.controls.labelFontFamily.value, "SansSerif");
    assert.equal(fixture.controls.labelFontSize.value, "12");
    assert.equal(fixture.controls.labelFontWeight.value, "normal");
    assert.equal(fixture.controls.labelFontColor.value, "#111827");
    assert.equal(fixture.controls.labelHaloColor.value, "#ffffff");
    assert.equal(fixture.controls.labelHaloWidth.value, "1.5");
    assert.equal(fixture.controls.labelMinimumZoom.value, "0");

    fixture.controls.show(fixture.target("point", {
        geometryKind: "point",
        fillColor: "#06b6d4",
        fillOpacity: 1,
        strokeColor: "#083344",
        strokeOpacity: 1,
        strokeWidth: 1.5,
        pointSize: 9,
    }));
    assert.equal(fixture.controls.fillGroup.hidden, false);
    assert.equal(fixture.controls.pointGroup.hidden, false);
    fixture.controls.destroy();
});

test("vector style controls apply one complete validated state", async () => {
    const fixture = styleFixture();
    fixture.controls.show(fixture.target("polygon", {
        geometryKind: "polygon",
        fillColor: "#a855f7",
        fillOpacity: 0.38,
        strokeColor: "#581c87",
        strokeOpacity: 1,
        strokeWidth: 2,
    }));
    assert.equal(fixture.controls.status.textContent, "");
    fixture.controls.fillColor.value = "#00ff00";
    fixture.controls.fillOpacity.value = "55";
    fixture.controls.strokeWidth.value = "4";
    fixture.controls.strokeWidth.dispatchEvent(new Event("input"));
    assert.equal(fixture.controls.status.textContent, "Updating map…");
    assert.equal(fixture.applied.length, 0);
    await settleStyle(fixture);

    assert.deepEqual(fixture.applied, [{
        geometryKind: "polygon",
        fillColor: "#00ff00",
        fillOpacity: 0.55,
        strokeColor: "#581c87",
        strokeOpacity: 1,
        strokeWidth: 4,
        pointSize: null,
        categorical: null,
        graduated: null,
        label: null,
    }]);
    assert.equal(fixture.controls.status.textContent, "");
    fixture.controls.destroy();
});

test("vector controls start labels off, suggest a name field, and allow labels on", async () => {
    const { deriveDefaultVectorStyle } = await import("../../src/vector/defaults.js");
    const fixture = styleFixture();
    const style = deriveDefaultVectorStyle({
        geometryKind: "polygon", fillColor: "#2b83ba", fillOpacity: 0.7,
        strokeColor: "#000000", strokeOpacity: 1, strokeWidth: 0.75,
    });
    const target = { ...fixture.target("polygon", style), notice: "Numeric coloring unavailable." };
    fixture.controls.show(target);
    assert.equal(fixture.controls.labelEnabled.checked, false);
    assert.equal(fixture.controls.labelFieldsRoot.hidden, true);
    assert.equal(fixture.controls.labelNote.hidden, true);
    assert.equal(fixture.controls.labelNote.textContent, "");
    assert.equal(fixture.controls.labelField.value, "name");
    assert.equal(fixture.controls.labelMinimumZoom.value, "0");
    assert.equal(fixture.controls.graduatedPalette.value, "blue-yellow-red");
    assert.equal(fixture.controls.graduatedMethod.value, "percentile-interval");
    assert.equal(fixture.controls.status.textContent, target.notice);
    fixture.controls.labelEnabled.checked = true;
    fixture.controls.labelEnabled.dispatchEvent(new Event("change"));
    assert.equal(fixture.controls.labelFieldsRoot.hidden, false);
    await settleStyle(fixture);
    assert.equal(fixture.applied[0].label.field, "name");
    assert.equal(fixture.applied[0].strokeWidth, 0.75);
    fixture.controls.destroy();
});

test("vector style controls coalesce rapid edits into the latest style", async () => {
    const fixture = styleFixture();
    fixture.controls.show(fixture.target("line", {
        geometryKind: "line",
        strokeColor: "#f97316",
        strokeOpacity: 1,
        strokeWidth: 2,
    }));

    fixture.controls.strokeWidth.value = "3";
    fixture.controls.strokeWidth.dispatchEvent(new Event("input"));
    fixture.controls.strokeWidth.value = "4";
    fixture.controls.strokeWidth.dispatchEvent(new Event("input"));

    assert.equal(fixture.clock.pendingCount(), 1);
    assert.equal(fixture.applied.length, 0);
    await settleStyle(fixture);
    assert.equal(fixture.applied.length, 1);
    assert.equal(fixture.applied[0].strokeWidth, 4);
    fixture.controls.destroy();
});

test("vector layer swatches retain unfinished fields and submit a valid edit to its original layer", async () => {
    const fixture = styleFixture();
    const doc = fixture.documentContext;
    doc.mountLayerStyleSheet();
    const written = [];
    let holdRoadWrite;
    const targets = new Map(["roads", "streams"].map(key => {
        const target = fixture.target("line", {
            geometryKind: "line", strokeColor: "#277499", strokeOpacity: 1, strokeWidth: 2,
        });
        target.key = key;
        target.apply = async style => {
            written.push([key, style.strokeWidth]);
            if (key === "roads" && style.strokeWidth === 8) await holdRoadWrite;
            target.style = style;
            editor.refresh();
            return style;
        };
        return [key, target];
    }));
    const editor = new MapLayerStyleEditor({
        documentContext: doc, mapLayers: {snapshots: () => [...targets.keys()].map(key => ({key, label: key, visible: true}))},
        canEditStyle: () => true, onTargetChange() {}, getDrawingAppearance: () => null,
        rasterViewer: {openStyle: () => false, closeStyle() {}},
        vectorStyleControls: fixture.controls, getVectorStyleTarget: key => targets.get(key),
    });
    editor.toggle("roads");
    const input = fixture.controls.strokeWidth;
    input.value = "-2";
    input.dispatchEvent(new Event("input"));
    editor.toggle("roads");
    editor.toggle("roads");
    assert.equal(input.value, "-2", "an unfinished field survives closing and reopening the same sheet");
    assert.deepEqual(written, []);
    input.value = "7";
    input.dispatchEvent(new Event("input"));
    editor.toggle("streams");
    assert.equal(input.value, "2");
    await settleStyle(fixture);
    assert.deepEqual(written, [["roads", 7]], "switching swatches during the debounce should preserve the previous valid change");
    editor.toggle("roads");
    assert.equal(input.value, "7");
    const write = Promise.withResolvers();
    holdRoadWrite = write.promise;
    input.value = "8";
    input.dispatchEvent(new Event("input"));
    fixture.clock.flush();
    input.value = "9";
    input.dispatchEvent(new Event("input"));
    editor.toggle("streams");
    input.value = "4";
    input.dispatchEvent(new Event("input"));
    editor.toggle("roads");
    assert.deepEqual(written, [["roads", 7], ["roads", 8]]);
    write.resolve();
    await settleStyle(fixture);
    assert.deepEqual(written, [["roads", 7], ["roads", 8], ["roads", 9], ["streams", 4]],
        "queued edits keep their values, layer identities, and write order across swatch switches");
    assert.equal(targets.get("roads").style.strokeWidth, 9);
    assert.equal(targets.get("streams").style.strokeWidth, 4);
    assert.equal(input.value, "9", "returning to Roads shows its latest appearance when both writes finish");
    editor.destroy();
    fixture.controls.destroy();
});

test("label settings retain controls, values and toggle focus through off/on cycles", async () => {
    const fixture = styleFixture(new SummaryControlDocument());
    fixture.controls.show(fixture.target("line", {
        geometryKind: "line",
        strokeColor: "#f97316",
        strokeOpacity: 1,
        strokeWidth: 3,
    }));
    fixture.controls.labelEnabled.checked = true;
    fixture.controls.labelEnabled.dispatchEvent(new Event("change"));
    fixture.controls.labelField.value = "value";
    fixture.controls.labelFontFamily.value = "Monospaced";
    fixture.controls.labelFontSize.value = "14";
    fixture.controls.labelFontWeight.value = "bold";
    fixture.controls.labelFontColor.value = "#112233";
    fixture.controls.labelHaloColor.value = "#ffffff";
    fixture.controls.labelHaloWidth.value = "2";
    fixture.controls.labelPlacement.value = "follow-line";
    fixture.controls.labelMinimumZoom.value = "7";
    fixture.controls.labelMinimumZoom.dispatchEvent(new Event("input"));
    await settleStyle(fixture);

    assert.deepEqual(fixture.applied[0].label, {
        field: "value",
        fontFamily: "Monospaced",
        fontSize: 14,
        fontWeight: "bold",
        fontColor: "#112233",
        haloColor: "#ffffff",
        haloWidth: 2,
        placement: "follow-line",
        minimumZoom: 7,
    });
    assert.equal(
        fixture.controls.labelNote.textContent,
        "Labels may overlap to keep names visible.",
    );
    assert.equal(fixture.controls.labelNote.hidden, false);
    const savedLabel = fixture.applied[0].label;
    const labelInputs = [...fixture.controls.labelInputs];
    fixture.controls.labelEnabled.focus();
    fixture.controls.labelEnabled.checked = false;
    fixture.controls.labelEnabled.dispatchEvent(new Event("change"));
    assert.equal(fixture.controls.labelFieldsRoot.hidden, true);
    assert.equal(fixture.controls.labelNote.hidden, true);
    assert.equal(fixture.controls.labelNote.textContent, "");
    assert.ok(labelInputs.every(input => input.disabled));
    assert.equal(fixture.documentContext.activeElement, fixture.controls.labelEnabled);
    await settleStyle(fixture);
    assert.equal(fixture.applied[1].label, null);

    fixture.controls.labelEnabled.checked = true;
    fixture.controls.labelEnabled.dispatchEvent(new Event("change"));
    assert.equal(fixture.controls.labelFieldsRoot.hidden, false);
    assert.equal(fixture.controls.labelNote.hidden, false);
    assert.ok(labelInputs.every((input, index) => input === fixture.controls.labelInputs[index] && !input.disabled));
    assert.equal(fixture.documentContext.activeElement, fixture.controls.labelEnabled);
    await settleStyle(fixture);
    assert.deepEqual(fixture.applied[2].label, savedLabel);

    const {strokeWidth, labelHaloWidth, labelMinimumZoom, status} = fixture.controls;
    for (const [input, name] of [
        [strokeWidth, /Outline width/],
        [labelHaloWidth, /halo width/],
        [labelMinimumZoom, /minimum zoom/],
    ]) {
        const valid = input.value;
        input.value = "";
        input.dispatchEvent(new Event("input"));
        await settleStyle(fixture);
        assert.equal(fixture.applied.length, 3, "an empty field must leave the map unchanged");
        assert.match(status.textContent, name);
        assert.equal(input.value, "", "allow an unfinished edit");
        input.value = valid;
        input.dispatchEvent(new Event("input"));
    }
    for (const input of [strokeWidth, labelHaloWidth, labelMinimumZoom]) {
        input.value = "0";
        input.dispatchEvent(new Event("input"));
    }
    await settleStyle(fixture);
    assert.equal(fixture.applied[3].strokeWidth, 0);
    assert.deepEqual(fixture.applied[3].label, {...savedLabel, haloWidth: 0, minimumZoom: 0});
    fixture.controls.destroy();
});

test("saved labels reveal settings while unavailable label fields retain useful guidance", () => {
    const fixture = styleFixture(new SummaryControlDocument());
    const target = fixture.target("line", {
        geometryKind: "line", strokeColor: "#f97316", strokeOpacity: 1, strokeWidth: 3,
        label: {field: "value", fontFamily: "Serif", fontSize: 18, fontWeight: "bold",
            fontColor: "#112233", haloColor: "#ffffff", haloWidth: 2, placement: "follow-line", minimumZoom: 7},
    });
    fixture.controls.show(target);
    assert.equal(fixture.controls.labelEnabled.checked, true);
    assert.equal(fixture.controls.labelEnabled.disabled, false);
    assert.equal(fixture.controls.labelFieldsRoot.hidden, false);
    assert.equal(fixture.controls.labelField.value, "value");
    assert.equal(fixture.controls.labelFontFamily.value, "Serif");
    assert.equal(fixture.controls.labelFontSize.value, "18");
    assert.equal(fixture.controls.labelNote.hidden, false);

    fixture.controls.show({...target, key: "without-fields", fields: []});
    assert.equal(fixture.controls.labelEnabled.checked, false);
    assert.equal(fixture.controls.labelEnabled.disabled, true);
    assert.equal(fixture.controls.labelFieldsRoot.hidden, true);
    assert.equal(fixture.controls.labelNote.hidden, false);
    assert.equal(fixture.controls.labelNote.textContent, "This layer has no fields available for labels.");

    fixture.controls.show({...target, key: "missing-saved-field", fields: [{name: "name", type: "str"}]});
    assert.equal(fixture.controls.labelEnabled.checked, false);
    assert.equal(fixture.controls.labelEnabled.disabled, false);
    assert.equal(fixture.controls.labelFieldsRoot.hidden, true);
    assert.equal(fixture.controls.labelField.value, "name");
    assert.equal(fixture.controls.labelNote.hidden, true);
    assert.equal(fixture.applied.length, 0);
    fixture.controls.destroy();
});

for (const [otherColor, limit] of [[null, 1], ["#33aa33", 1], ["#33aa33", 20], [null, 20]]) {
    test(`an opacity edit preserves the catalog Other color (${otherColor}) with category limit ${limit}`, async () => {
        const fixture = styleFixture();
        const defaults = { field: "name", limit, otherColor, missingColor: null };
        const rules = ["A", "B", "C", "D"].slice(0, limit).map(value => ({
            value: { kind: "string", value }, color: "#123456", label: null, opacity: 1,
        }));
        const style = { ...csvPolygonStyle(), categorical: { ...defaults, rules } };
        const item = { properties: { "eolab:vector_style": { ...style, categorical: defaults } } };
        const adapter = createVectorMapLayerAdapter({ onTileError() {} });
        const state = adapter.createState({ item, publication: { style } });
        const { controls } = fixture;
        controls.show({ ...fixture.target("polygon", style), ...adapter.describeStyle({ state }) });
        await nextTurn();
        controls.fillOpacity.value = "60";
        controls.fillOpacity.dispatchEvent(new Event("input"));
        await settleStyle(fixture);
        assert.equal(fixture.applied[0].fillOpacity, 0.6);
        assert.deepEqual(fixture.applied[0].categorical, style.categorical);
        if (limit === 1) {
            assert.match(controls.categoryStatus.textContent, otherColor ? /use Other/ : /Other values are hidden/);
        } else {
            assert.match(controls.categoryStatus.textContent, otherColor
                ? /1 feature with no value uses Other/ : /1 feature with no value is hidden/);
        }
        if (otherColor === null) {
            const show = controls.categoryList.children.at(-1);
            assert.equal(show.textContent, "Show Other values");
            show.dispatchEvent(new Event("click"));
            await settleStyle(fixture);
            assert.equal(fixture.applied.at(-1).categorical.otherColor, "#9ca3af");
            assert.match(controls.categoryStatus.textContent, /uses? Other/);
        }
        controls.destroy();
    });
}

test("vector category controls preserve colors as the bounded limit changes", async () => {
    const fixture = styleFixture();
    fixture.controls.show(fixture.target("polygon", {
        geometryKind: "polygon",
        fillColor: "#a855f7",
        fillOpacity: 0.38,
        strokeColor: "#581c87",
        strokeOpacity: 1,
        strokeWidth: 2,
    }));
    fixture.chooseMode("categories");
    await nextTurn();

    fixture.controls.categoryLimit.value = "2";
    fixture.controls.categoryLimit.dispatchEvent(new Event("input"));
    const firstColor = fixture.controls.categoryList.children[0].children[0];
    firstColor.value = "#123456";
    firstColor.dispatchEvent(new Event("input"));
    fixture.controls.categoryLimit.value = "3";
    fixture.controls.categoryLimit.dispatchEvent(new Event("input"));

    assert.equal(
        fixture.controls.categoryList.children[0].children[0].value,
        "#123456",
    );
    assert.equal(fixture.controls.categoryList.children.length, 4);
    assert.equal(fixture.documentContext.querySelector("#vector-no-value-count").textContent, "1 feature");
    await settleStyle(fixture);

    assert.equal(fixture.applied[0].categorical.field, "name");
    assert.equal(fixture.applied[0].categorical.limit, 3);
    assert.equal(fixture.applied[0].categorical.rules.length, 3);
    assert.equal(fixture.applied[0].categorical.rules[0].color, "#123456");
    assert.equal(fixture.applied[0].categorical.otherColor, "#9ca3af");
    assert.equal(fixture.applied[0].categorical.missingColor, "#d1d5db");

    const {categoryLimit, categoryList, categoryStatus} = fixture.controls;
    for (const draft of ["", "3.2", "0", "51"]) {
        categoryLimit.value = draft;
        categoryLimit.dispatchEvent(new Event("input"));
        await settleStyle(fixture);
        assert.equal(fixture.applied.length, 1, "keep the previous limit while editing");
        assert.equal(categoryLimit.value, draft);
        assert.equal(categoryLimit.getAttribute("aria-invalid"), "true");
        assert.equal(fixture.controls.categoryRegenerate.disabled, true);
        assert.match(categoryStatus.textContent, /whole number.*1.*50/);
        assert.equal(categoryList.children.length, 4);
        assert.equal(categoryList.children[0].children[0].value, "#123456");
    }
    for (const limit of [1, 50]) {
        categoryLimit.value = String(limit);
        categoryLimit.dispatchEvent(new Event("input"));
        await settleStyle(fixture);
        assert.equal(categoryLimit.getAttribute("aria-invalid"), null);
        assert.equal(fixture.controls.categoryRegenerate.disabled, false);
        assert.equal(fixture.applied.at(-1).categorical.limit, limit);
        assert.equal(fixture.applied.at(-1).categorical.rules[0].color, "#123456");
    }
    fixture.controls.destroy();
});

test("same-layer refresh preserves an in-flight category discovery", async () => {
    const fixture = styleFixture();
    const baseTarget = fixture.target("polygon", {
        geometryKind: "polygon",
        fillColor: "#a855f7",
        fillOpacity: 0.38,
        strokeColor: "#581c87",
        strokeOpacity: 1,
        strokeWidth: 2,
    });
    const summary = await baseTarget.summarize("name");
    let finishSummary;
    fixture.controls.show({
        ...baseTarget,
        summarize: () => new Promise(resolve => { finishSummary = resolve; }),
    });
    fixture.chooseMode("categories");

    fixture.controls.show(baseTarget);
    finishSummary(summary);
    await nextTurn();

    assert.equal(fixture.controls.categoryList.children.length, 4);
    assert.equal(fixture.documentContext.querySelector("#vector-no-value-count").textContent, "1 feature");
    assert.equal(fixture.clock.pendingCount(), 1);
    fixture.controls.destroy();
});

for (const mode of ["categories", "graduated"]) {
    const category = mode === "categories";
    const operation = category ? "summarize" : "classify";
    const api = category ? summarizeVectorCategories : classifyVectorNumbers;
    const summaryProperty = category ? "categorySummary" : "graduatedSummary";
    const fieldProperty = category ? "categoryField" : "graduatedField";
    const statusProperty = category ? "categoryStatus" : "graduatedStatus";

    test(`${mode} applies and reopens a separate style for an all-null field`, async () => {
        const fixture = styleFixture();
        const target = fixture.target("polygon", csvPolygonStyle());
        const wireResult = category
            ? { ...await target.summarize("name"), values: [],
                observedDistinctCount: 0, distinctCount: 0 }
            : { ...await target.classify("value", "percentile-interval", 5), classes: [],
                actualClassCount: 0, numericValueCount: 0, observedMinimum: null, observedMaximum: null };
        wireResult.nullCount = wireResult.featureCount;
        target[operation] = (...args) => api(
            { collection: "vectors", id: "measurements" }, ...args,
            async () => new Response(JSON.stringify(wireResult)),
        );
        fixture.controls.show(target);
        fixture.chooseMode(mode);
        await nextTurn();
        await settleStyle(fixture);

        const styleKey = category ? "categorical" : "graduated";
        assert.equal(fixture.applied.length, 1);
        assert.deepEqual(fixture.applied[0][styleKey].rules, []);
        assert.equal(fixture.applied[0][styleKey].missingColor, "#d1d5db");
        assert.match(fixture.controls[statusProperty].textContent, /This field is empty/);
        const enabled = fixture.documentContext.querySelector("#vector-no-value-separate");
        const color = fixture.documentContext.querySelector("#vector-no-value-color");
        assert.equal(enabled.checked, true);
        color.value = "#a05732";
        color.dispatchEvent(new Event("input"));
        await settleStyle(fixture);
        assert.equal(fixture.applied.at(-1)[styleKey].missingColor, "#a05732");

        fixture.controls.hide();
        fixture.controls.show({ ...target, style: fixture.applied.at(-1) });
        await nextTurn();
        assert.equal(enabled.checked, true);
        assert.equal(color.value, "#a05732");

        enabled.checked = false;
        enabled.dispatchEvent(new Event("change"));
        await settleStyle(fixture);
        assert.deepEqual(fixture.applied.at(-1)[styleKey].rules, []);
        assert.equal(fixture.applied.at(-1)[styleKey].missingColor, null);
        fixture.controls.destroy();
    });

    test(`${mode} retains edits made before discovery and styles zero independently`, async () => {
        const fixture = styleFixture();
        const color = "#08519c";
        const zero = { value: { kind: "number", value: 0 }, color };
        const range = { minimum: null, maximum: null, color };
        const target = fixture.target("polygon", {
            ...csvPolygonStyle(),
            ...(category ? { categorical: { field: "value", limit: 20, rules: [zero] } }
                : { graduated: { field: "value", method: "percentile-interval",
                    classCount: 5, palette: "blues", rules: [range] } }),
        });
        const wireResult = category
            ? { ...await target.summarize("value"), values: [{ value: zero.value, count: 2 }],
                observedDistinctCount: 1, distinctCount: null }
            : { ...await target.classify("value", "percentile-interval", 5),
                classes: [{ minimum: null, maximum: null, count: 2 }], actualClassCount: 1,
                numericValueCount: 2, observedMinimum: 0, observedMaximum: 0 };
        Object.assign(wireResult, { complete: false, scannedFeatureCount: 2, nullCount: 0 });
        let finishDiscovery;
        target[operation] = (...args) => api(
            { collection: "vectors", id: "measurements" }, ...args,
            () => new Promise(resolve => { finishDiscovery = resolve; }),
        );
        fixture.controls.show(target);
        const checkbox = fixture.documentContext.querySelector("#vector-no-value-separate");
        const swatch = fixture.documentContext.querySelector("#vector-no-value-color");
        assert.equal(checkbox.checked, false);
        checkbox.checked = true;
        checkbox.dispatchEvent(new Event("change"));
        swatch.value = "#a05732";
        swatch.dispatchEvent(new Event("input"));
        assert.equal(fixture.clock.pendingCount(), 0);
        finishDiscovery(new Response(JSON.stringify(wireResult)));
        await nextTurn();
        await settleStyle(fixture);

        assert.match(fixture.documentContext.querySelector("#vector-no-value-count").textContent, /^0 in scanned features$/);
        assert.equal(fixture.applied.length, 1);
        const classified = fixture.applied[0][category ? "categorical" : "graduated"];
        assert.equal(classified.missingColor, "#a05732");
        assert.equal(classified.rules.length, 1);
        if (category) {
            assert.deepEqual(classified.rules[0].value, zero.value);
            assert.equal(classified.rules[0].color, color);
        } else {
            assert.deepEqual(classified.rules[0], { ...range, color: "#6baed6" });
        }
        fixture.controls.destroy();
    });

    test(`${mode} controls consume frozen API results and surface boundary errors`, async () => {
        const fixture = styleFixture();
        const target = fixture.target("polygon", csvPolygonStyle());
        const wireResult = category ? await target.summarize("name")
            : await target.classify("value", "percentile-interval", 5);
        let result;
        target[operation] = async (...args) => {
            result = await api({ collection: "vectors", id: "measurements" }, ...args,
                async () => new Response(JSON.stringify(wireResult)));
            return result;
        };
        fixture.controls.show(target);
        fixture.chooseMode(mode);
        await nextTurn();
        assert.equal(Object.isFrozen(result), true);
        assert.equal(Object.isFrozen(category ? result.values : result.classes), true);
        assert.equal(fixture.controls[summaryProperty], result);
        await settleStyle(fixture);
        assert.equal(fixture.applied.length, 1);
        assert.equal(fixture.applied[0][category ? "categorical" : "graduated"].field, wireResult.field);

        wireResult.field = "unexpected";
        fixture.controls[fieldProperty].dispatchEvent(new Event("change"));
        await nextTurn();
        await settleStyle(fixture);
        assert.equal(fixture.controls[summaryProperty], null);
        assert.match(fixture.controls[statusProperty].textContent, /invalid response/);
        assert.equal(fixture.applied.length, 1);
        fixture.controls.destroy();
    });

    test(`${mode} controls discard replies after target, mode, close or control changes`, async t => {
        const changes = ["target", "mode", "close", "field"];
        if (!category) changes.push("method", "count");
        for (const change of changes) {
            await t.test(change, async () => {
                const fixture = styleFixture();
                const target = fixture.target("polygon", csvPolygonStyle());
                const response = category ? await target.summarize("name")
                    : await target.classify("value", "percentile-interval", 5);
                let finish;
                target[operation] = (...args) => api(
                    { collection: "vectors", id: "measurements" }, ...args,
                    () => new Promise(resolve => { finish = () => resolve(new Response(JSON.stringify(response))); }),
                );
                fixture.controls.show(target);
                fixture.chooseMode(mode);
                if (change === "target") fixture.controls.show({ ...target, key: "other" });
                else if (change === "close") fixture.controls.hide();
                else if (change === "mode") {
                    fixture.chooseMode("single");
                } else if (change === "field") fixture.controls[fieldProperty].value = "other";
                else if (change === "method") fixture.controls.graduatedMethod.value = "quantile";
                else fixture.controls.graduatedClassCount.value = "4";
                finish();
                await nextTurn();
                assert.equal(fixture.controls[summaryProperty], null);
                fixture.controls.destroy();
            });
        }
    });

    test(`${mode} controls keep the newest reply when equivalent requests finish out of order`, async () => {
        const fixture = styleFixture();
        const target = fixture.target("polygon", csvPolygonStyle());
        const response = category ? await target.summarize("name")
            : await target.classify("value", "percentile-interval", 5);
        const pending = [];
        target[operation] = (...args) => api(
            { collection: "vectors", id: "measurements" }, ...args,
            () => new Promise(resolve => { pending.push(resolve); }),
        );
        fixture.controls.show(target);
        fixture.chooseMode(mode);
        fixture.controls[fieldProperty].dispatchEvent(new Event("change"));
        assert.equal(pending.length, 2);
        pending[1](new Response(JSON.stringify({ ...response, nullCount: 0 })));
        await nextTurn();
        const newest = fixture.controls[summaryProperty];
        assert.equal(newest.nullCount, 0);
        pending[0](new Response(JSON.stringify(response)));
        await nextTurn();
        assert.equal(fixture.controls[summaryProperty], newest);
        assert.equal(fixture.controls[category ? "categoryLoading" : "graduatedLoading"], false);
        fixture.controls.destroy();
    });
}

test("graduated controls classify, palette, and optionally style missing values", async () => {
    const fixture = styleFixture(new SummaryControlDocument());
    fixture.controls.show(fixture.target("polygon", {
        geometryKind: "polygon",
        fillColor: "#a855f7",
        fillOpacity: 0.38,
        strokeColor: "#581c87",
        strokeOpacity: 1,
        strokeWidth: 2,
    }));
        fixture.controls.graduatedClassCount.value = "3";
    fixture.chooseMode("graduated");
    await nextTurn();

    assert.equal(fixture.controls.graduatedField.value, "value");
    assert.equal(fixture.controls.graduatedList.children.length, 3);
    assert.equal(fixture.documentContext.querySelector("#vector-no-value-count").textContent, "1 feature");
    const firstBoundary = fixture.controls.graduatedList.children[0].children[1].children[1];
    const secondBoundary = fixture.controls.graduatedList.children[1].children[1].children[1];
    firstBoundary.value = "0.75";
    firstBoundary.dispatchEvent(new Event("input"));
    secondBoundary.value = "2.25";
    secondBoundary.dispatchEvent(new Event("input"));
    assert.match(fixture.controls.graduatedStatus.textContent, /Using custom ranges/);
    assert.equal(fixture.controls.graduatedList.children[0].children[2].textContent, "—");
    assert.equal(
        fixture.controls.graduatedList.children[2].children[1].children[0].textContent,
        "Values > 2.25",
    );
    fixture.controls.graduatedPalette.value = "viridis";
    fixture.controls.graduatedPalette.dispatchEvent(new Event("change"));
    const separate = fixture.documentContext.querySelector("#vector-no-value-separate");
    assert.equal(separate.checked, true);
    const missingColor = fixture.documentContext.querySelector("#vector-no-value-color");
    missingColor.value = "#abcdef";
    missingColor.dispatchEvent(new Event("input"));
    await settleStyle(fixture);

    assert.deepEqual(fixture.applied[0].graduated, {
        field: "value",
        method: "percentile-interval",
        classCount: 3,
        palette: "viridis",
        rules: [
            { minimum: null, maximum: 0.75, color: "#440154" },
            { minimum: 0.75, maximum: 2.25, color: "#21918c" },
            { minimum: 2.25, maximum: null, color: "#fde725" },
        ],
        missingColor: "#abcdef",
    });
    assert.equal(fixture.applied[0].categorical, null);

    const restore = fixture.documentContext.querySelector("#vector-graduated-restore");
    const actions = fixture.documentContext.querySelector("#vector-graduated-restore-controls");
    assert.equal(actions.hidden, false);
    assert.match(fixture.documentContext.querySelector("#vector-graduated-restore-note").textContent, /replace/i);
    restore.click();
    await settleStyle(fixture);
    assert.deepEqual(fixture.applied[1].graduated, {
        ...fixture.applied[0].graduated,
        rules: [
            { minimum: null, maximum: 1, color: "#440154" },
            { minimum: 1, maximum: 2, color: "#21918c" },
            { minimum: 2, maximum: null, color: "#fde725" },
        ],
    });
    assert.deepEqual([...fixture.controls.graduatedList.children].map(row => row.children[2].textContent),
        ["4", "3", "2"]);
    assert.equal(actions.hidden, true);
    assert.equal(fixture.documentContext.activeElement, fixture.controls.graduatedList.children[0].children[1].children[1]);
    fixture.controls.destroy();
});

test("graduated controls reject incomplete or non-increasing custom breaks", async () => {
    const fixture = styleFixture();
    fixture.controls.show(fixture.target("polygon", {
        geometryKind: "polygon",
        fillColor: "#a855f7",
        fillOpacity: 0.38,
        strokeColor: "#581c87",
        strokeOpacity: 1,
        strokeWidth: 2,
    }));
        fixture.controls.graduatedClassCount.value = "3";
    fixture.chooseMode("graduated");
    await nextTurn();

    const firstBoundary = fixture.controls.graduatedList.children[0].children[1].children[1];
    firstBoundary.value = "";
    firstBoundary.dispatchEvent(new Event("input"));
    assert.equal(fixture.clock.pendingCount(), 0);
    assert.equal(
        fixture.controls.graduatedStatus.textContent,
        "Enter a number for each upper bound.",
    );
    assert.equal(firstBoundary.getAttribute("aria-invalid"), "true");

    firstBoundary.value = "2";
    firstBoundary.dispatchEvent(new Event("input"));
    assert.equal(fixture.clock.pendingCount(), 0);
    assert.equal(
        fixture.controls.graduatedStatus.textContent,
        "Upper bounds must increase from top to bottom.",
    );

    firstBoundary.value = "0.5";
    firstBoundary.dispatchEvent(new Event("input"));
    assert.equal(fixture.clock.pendingCount(), 1);
    assert.equal(firstBoundary.getAttribute("aria-invalid"), null);
    fixture.controls.graduatedClassCount.value = "4";
    fixture.controls.graduatedClassCount.dispatchEvent(new Event("change"));
    assert.equal(fixture.documentContext.querySelector("#vector-graduated-restore-controls").hidden, true,
        "do not offer the previous bounds while the next classification loads");
    fixture.controls.destroy();
});

test("graduated controls retain exact applied breaks when reopened", async () => {
    const fixture = styleFixture();
    fixture.controls.show(fixture.target("polygon", {
        geometryKind: "polygon",
        fillColor: "#a855f7",
        fillOpacity: 0.38,
        strokeColor: "#581c87",
        strokeOpacity: 1,
        strokeWidth: 2,
        graduated: {
            field: "value",
            method: "percentile-interval",
            classCount: 3,
            palette: "blue-yellow-red",
            rules: [
                { minimum: null, maximum: 0.25, color: "#2b83ba" },
                { minimum: 0.25, maximum: 2.75, color: "#ffffbf" },
                { minimum: 2.75, maximum: null, color: "#d7191c" },
            ],
            missingColor: null,
        },
    }));
    await nextTurn();

    assert.equal(
        fixture.controls.graduatedList.children[0].children[1].children[1].value,
        "0.25",
    );
    assert.equal(
        fixture.controls.graduatedList.children[1].children[1].children[1].value,
        "2.75",
    );
    assert.match(fixture.controls.graduatedStatus.textContent, /Using custom ranges/);
    fixture.controls.destroy();
});

test("restoring a collapsed suggestion requires a palette if the saved colors no longer fit", async () => {
    const fixture = styleFixture();
    const target = fixture.target("polygon", {
        ...csvPolygonStyle(),
        graduated: {
            field: "value", method: "quantile", classCount: 2, palette: "blues",
            rules: [
                {minimum: null, maximum: 1, color: "#123456"},
                {minimum: 1, maximum: null, color: "#654321"},
            ],
            missingColor: null,
        },
    });
    target.explicitRules = true;
    const summary = await target.classify("value", "quantile", 2);
    target.classify = async () => ({
        ...summary, actualClassCount: 1, classes: [{minimum: null, maximum: null, count: 9}],
    });
    fixture.controls.show(target);
    await nextTurn();
    const restore = fixture.documentContext.querySelector("#vector-graduated-restore");
    const palette = fixture.controls.graduatedPalette;
    assert.equal(palette.value, "custom");
    assert.equal(restore.disabled, true);
    assert.match(fixture.documentContext.querySelector("#vector-graduated-restore-note").textContent,
        /Choose a palette/);
    palette.value = "viridis";
    palette.dispatchEvent(new Event("change"));
    assert.equal(restore.disabled, false);
    restore.click();
    await settleStyle(fixture);
    const {classCount, method, palette: appliedPalette, rules} = fixture.applied[0].graduated;
    assert.deepEqual([classCount, method, appliedPalette, rules.length], [2, "quantile", "viridis", 1]);
    assert.equal(fixture.documentContext.activeElement, fixture.controls.graduatedMethod);
    fixture.controls.destroy();
});

test("closing during an apply cannot disable or overwrite a reopened form", async () => {
    const fixture = styleFixture();
    let finishApply;
    const style = {
        geometryKind: "line",
        strokeColor: "#f97316",
        strokeOpacity: 1,
        strokeWidth: 3,
    };
    fixture.controls.show({
        key: "line",
        style,
        fields: [{ name: "name", type: "str" }],
        apply: () => new Promise(resolve => { finishApply = resolve; }),
    });
    fixture.controls.strokeWidth.value = "4";
    fixture.controls.strokeWidth.dispatchEvent(new Event("input"));
    fixture.clock.flush();
    assert.equal(fixture.controls.strokeWidth.disabled, false);
    assert.equal(fixture.controls.status.textContent, "Updating map…");
    fixture.controls.hide();
    fixture.controls.show(fixture.target("line", style));
    assert.equal(fixture.controls.strokeWidth.disabled, false);
    fixture.controls.status.textContent = "New target";
    finishApply(style);
    await nextTurn();

    assert.equal(fixture.controls.status.textContent, "New target");
    assert.equal(fixture.controls.strokeWidth.disabled, false);
    fixture.controls.destroy();
});

test("an in-flight vector style reopens immediately and a late rejection preserves a newer invalid draft", async () => {
    const fixture = styleFixture();
    const write = Promise.withResolvers();
    const target = fixture.target("line", {
        geometryKind: "line", strokeColor: "#f97316", strokeOpacity: 1, strokeWidth: 2,
    });
    target.apply = () => write.promise;
    fixture.controls.show(target);
    fixture.controls.strokeWidth.value = "6";
    fixture.controls.strokeWidth.dispatchEvent(new Event("input"));
    fixture.clock.flush();
    fixture.controls.hide(true);
    fixture.controls.show(target);
    assert.equal(fixture.controls.strokeWidth.value, "6");
    assert.equal(fixture.controls.root.getAttribute("aria-busy"), "true");
    fixture.controls.strokeWidth.value = "-1";
    fixture.controls.strokeWidth.dispatchEvent(new Event("input"));
    const validationMessage = fixture.controls.status.textContent;
    assert.match(validationMessage, /width/i);
    write.reject(new Error("Earlier update failed"));
    await settleStyle(fixture);
    assert.equal(fixture.controls.strokeWidth.value, "-1");
    assert.equal(fixture.controls.status.textContent, validationMessage);
    assert.equal(fixture.controls.root.getAttribute("aria-busy"), null);
    fixture.controls.destroy();
});

test("destroying the editor releases unstarted writes from previously opened layers", async () => {
    const fixture = styleFixture();
    const write = Promise.withResolvers();
    const target = fixture.target("line", {
        geometryKind: "line", strokeColor: "#f97316", strokeOpacity: 1, strokeWidth: 2,
    });
    fixture.controls.show({...target, key: "roads", apply: () => write.promise});
    fixture.controls.strokeWidth.value = "3";
    fixture.controls.strokeWidth.dispatchEvent(new Event("input"));
    fixture.clock.flush();
    fixture.controls.hide(true);
    fixture.controls.show({...target, key: "streams"});
    fixture.controls.strokeWidth.value = "5";
    fixture.controls.strokeWidth.dispatchEvent(new Event("input"));
    fixture.controls.hide(true);
    fixture.controls.show({...target, key: "boundaries"});
    fixture.controls.destroy();
    write.resolve(target.style);
    await settleStyle(fixture);
    assert.deepEqual(fixture.applied, [], "the closed editor cannot start a queued write for Streams");
});

test("edits remain enabled and the newest style follows an in-flight update", async () => {
    const fixture = styleFixture();
    const requested = [];
    let finishFirst;
    const style = {
        geometryKind: "line",
        strokeColor: "#f97316",
        strokeOpacity: 1,
        strokeWidth: 2,
    };
    fixture.controls.show({
        ...fixture.target("line", style),
        async apply(nextStyle) {
            requested.push(nextStyle);
            if (requested.length === 1) {
                return new Promise(resolve => { finishFirst = resolve; });
            }
            return nextStyle;
        },
    });

    fixture.controls.strokeWidth.value = "3";
    fixture.controls.strokeWidth.dispatchEvent(new Event("input"));
    fixture.clock.flush();
    fixture.controls.strokeWidth.value = "5";
    fixture.controls.strokeWidth.dispatchEvent(new Event("input"));
    assert.equal(fixture.controls.strokeWidth.disabled, false);
    fixture.clock.flush();
    assert.equal(fixture.controls.status.textContent, "Updating map…");

    finishFirst(requested[0]);
    await nextTurn();
    assert.deepEqual(requested.map(({ strokeWidth }) => strokeWidth), [3, 5]);
    assert.equal(fixture.controls.status.textContent, "");
    fixture.controls.destroy();
});

test("a failed automatic update reports the error and permits another edit", async () => {
    const fixture = styleFixture();
    fixture.controls.show({
        ...fixture.target("line", {
            geometryKind: "line",
            strokeColor: "#f97316",
            strokeOpacity: 1,
            strokeWidth: 2,
        }),
        async apply() {
            throw new Error("Vector renderer unavailable.");
        },
    });

    fixture.controls.strokeWidth.value = "3";
    fixture.controls.strokeWidth.dispatchEvent(new Event("input"));
    await settleStyle(fixture);
    assert.equal(fixture.controls.status.textContent, "Vector renderer unavailable.");
    assert.equal(fixture.controls.root.getAttribute("aria-busy"), null);

    fixture.controls.strokeWidth.value = "4";
    fixture.controls.strokeWidth.dispatchEvent(new Event("input"));
    assert.equal(fixture.clock.pendingCount(), 1);
    fixture.controls.destroy();
});

test("closing before the quiet period cancels the pending update", () => {
    const fixture = styleFixture();
    fixture.controls.show(fixture.target("line", {
        geometryKind: "line",
        strokeColor: "#f97316",
        strokeOpacity: 1,
        strokeWidth: 2,
    }));
    fixture.controls.strokeWidth.value = "3";
    fixture.controls.strokeWidth.dispatchEvent(new Event("input"));

    fixture.controls.hide();
    fixture.clock.flush();
    assert.equal(fixture.applied.length, 0);
    fixture.controls.destroy();
});

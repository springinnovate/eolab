import assert from "node:assert/strict";
import test from "node:test";

import {
    categoryValueKey,
    formatCategoryValue,
    formatNumericRanges,
    normalizeVectorCategorySummary,
    normalizeVectorNumericClassification,
    normalizeVectorStyle,
    qualitativeCategoryColor,
    sequentialPaletteColors,
    vectorCategoricalFields,
    vectorLabelFields,
    vectorNumericFields,
    vectorStyleLegend,
} from "../../src/vector/style.js";

test("vector styles normalize geometry-specific symbol state", () => {
    const point = normalizeVectorStyle({
        geometryKind: "point",
        fillColor: "#ABCDEF",
        fillOpacity: 0.5,
        strokeColor: "#123456",
        strokeOpacity: 1,
        strokeWidth: 2,
        pointSize: 12,
    });
    const line = normalizeVectorStyle({
        geometryKind: "line",
        strokeColor: "#FEDCBA",
        strokeOpacity: 0.8,
        strokeWidth: 3.5,
    });

    assert.equal(point.fillColor, "#abcdef");
    assert.equal(point.pointSize, 12);
    assert.equal(point.categorical, null);
    assert.equal(point.graduated, null);
    assert.equal(point.label, null);
    assert.equal(line.fillColor, null);
    assert.equal(line.pointSize, null);
    assert.deepEqual(vectorStyleLegend(line), {
        kind: "fixed",
        label: "Line",
        symbol: { shape: "line", fill: null, fillOpacity: 0, stroke: "#fedcba", strokeOpacity: 0.8, strokeWidth: 3.5, pointSize: null },
    });
});

test("graduated styles normalize server ranges, palettes, and legends", () => {
    const summary = normalizeVectorNumericClassification({
        field: "score",
        fieldType: "float",
        method: "quantile",
        requestedClassCount: 5,
        actualClassCount: 2,
        classes: [
            { minimum: null, maximum: 1, count: 6 },
            { minimum: 1, maximum: null, count: 4 },
        ],
        observedMinimum: 0,
        observedMaximum: 9,
        numericValueCount: 10,
        scannedFeatureCount: 11,
        featureCount: 11,
        nullCount: 1,
        unsupportedValueCount: 0,
        complete: true,
        defaultClassCount: 5,
        minimumClassCount: 2,
        maximumClassCount: 9,
    });
    const colors = sequentialPaletteColors("viridis", summary.actualClassCount);
    const style = normalizeVectorStyle({
        geometryKind: "polygon",
        fillColor: "#a855f7",
        fillOpacity: 0.38,
        strokeColor: "#581c87",
        strokeOpacity: 1,
        strokeWidth: 2,
        graduated: {
            field: summary.field,
            method: summary.method,
            classCount: summary.requestedClassCount,
            palette: "viridis",
            rules: summary.classes.map((classification, index) => ({
                minimum: classification.minimum,
                maximum: classification.maximum,
                color: colors[index],
            })),
            missingColor: "#D1D5DB",
        },
    });

    assert.equal(summary.actualClassCount, 2);
    assert.deepEqual(colors, ["#440154", "#fde725"]);
    assert.deepEqual(formatNumericRanges(summary.classes), ["≤ 1", "> 1"]);
    assert.deepEqual(vectorNumericFields([
        { name: "score", type: "float" },
        { name: "rank", type: "int32" },
        { name: "risk", type: "str" },
    ]), [
        { name: "score", type: "float" },
        { name: "rank", type: "int32" },
    ]);
    assert.deepEqual(vectorStyleLegend(style), {
        kind: "graduated",
        label: "score",
        entries: [
            { label: "≤ 1", color: "#440154" },
            { label: "> 1", color: "#fde725" },
            { label: "No value", color: "#d1d5db" },
        ].map(entry => ({ ...entry, symbol: { shape: "polygon", fill: entry.color, fillOpacity: 0.38,
            stroke: "#581c87", strokeOpacity: 1, strokeWidth: 2, pointSize: null } })),
    });
    assert.throws(
        () => normalizeVectorStyle({ ...style, categorical: {
            field: "risk",
            limit: 1,
            rules: [{ value: { kind: "string", value: "high" }, color: "#d60000" }],
        } }),
        /cannot combine/,
    );
});

test("normalized graduated rules retain open bounds and compact numeric labels", () => {
    for (const [rules, labels] of [
        [[{ minimum: null, maximum: null, color: "#123456" }], ["All values"]],
        [[
            { minimum: null, maximum: -1000000, color: "#123456" },
            { minimum: -1000000, maximum: 0.0001, color: "#abcdef" },
            { minimum: 0.0001, maximum: null, color: "#fedcba" },
        ], ["≤ -1.000e+6", "> -1.000e+6 to ≤ 1.000e-4", "> 1.000e-4"]],
        ...[
            [98.12341, 98.12342, "98.12341", "98.12342"],
            [1000000, 1000001, "1.000000e+6", "1.000001e+6"],
            [0.000100001, 0.000100002, "1.00001e-4", "1.00002e-4"],
            [1, 1 + Number.EPSILON, "1", "1.0000000000000002"],
            [0.00099999999, 0.001, "9.9999999e-4", "0.001"],
        ].map(([first, second, lower, upper]) => [[
            { minimum: null, maximum: first, color: "#123456" },
            { minimum: first, maximum: second, color: "#abcdef" },
            { minimum: second, maximum: null, color: "#fedcba" },
        ], [`≤ ${lower}`, `> ${lower} to ≤ ${upper}`, `> ${upper}`]]),
    ]) {
        const style = normalizeVectorStyle({
            geometryKind: "line",
            strokeColor: "#000000",
            strokeOpacity: 0.5,
            strokeWidth: 2,
            graduated: { field: "score", method: "equal-interval", classCount: 3, palette: "blues", rules },
        });
        assert.deepEqual(formatNumericRanges(style.graduated.rules), labels);
        assert.deepEqual(vectorStyleLegend(style), {
            kind: "graduated",
            label: "score",
            entries: labels.map((label, index) => ({ label, color: rules[index].color,
                symbol: { shape: "line", fill: null, fillOpacity: 0, stroke: rules[index].color,
                    strokeOpacity: 0.5, strokeWidth: 2, pointSize: null } })),
        });
    }
});

test("categorical styles preserve explicit value types and qualitative colors", () => {
    const style = normalizeVectorStyle({
        geometryKind: "polygon",
        fillColor: "#a855f7",
        fillOpacity: 0.38,
        strokeColor: "#581c87",
        strokeOpacity: 1,
        strokeWidth: 2,
        categorical: {
            field: "risk",
            limit: 20,
            rules: [
                { value: { kind: "integer", value: 1 }, color: "#D60000" },
                { value: { kind: "number", value: 1 }, color: "#018700" },
                { value: { kind: "string", value: "1" }, color: "#00acc6" },
                { value: { kind: "boolean", value: true }, color: "#e6a500" },
                { value: { kind: "boolean", value: false }, color: "#8c3bff" },
                { value: { kind: "string", value: "  forest  " }, color: "#ff7ed1" },
                { value: { kind: "string", value: "" }, color: "#000000" },
                { value: { kind: "string", value: "Other" }, color: "#003366" },
                { value: { kind: "string", value: "No value" }, color: "#004477" },
                { value: { kind: "string", value: "Active" }, label: "Other", color: "#005588" },
            ],
            otherColor: "#9CA3AF",
            missingColor: "#D1D5DB",
        },
    });

    assert.equal(style.categorical.rules[0].color, "#d60000");
    assert.notEqual(
        categoryValueKey(style.categorical.rules[0].value),
        categoryValueKey(style.categorical.rules[1].value),
    );
    assert.equal(new Set(style.categorical.rules.map(rule => categoryValueKey(rule.value))).size, 10);
    assert.notEqual(qualitativeCategoryColor(0), qualitativeCategoryColor(1));
    assert.notEqual(qualitativeCategoryColor(0), qualitativeCategoryColor(0, 1));
    assert.deepEqual(vectorStyleLegend(style), {
        kind: "categories",
        label: "risk",
        entries: [
            { label: "1", color: "#d60000" },
            { label: "1", color: "#018700" },
            { label: "1", color: "#00acc6" },
            { label: "True", color: "#e6a500" },
            { label: "False", color: "#8c3bff" },
            { label: "  forest  ", color: "#ff7ed1" },
            { label: "", color: "#000000" },
            { label: "Category “Other”", color: "#003366" },
            { label: "Category “No value”", color: "#004477" },
            { label: "Other (category “Active”)", color: "#005588" },
            { label: "Other", color: "#9ca3af" },
            { label: "No value", color: "#d1d5db" },
        ].map(entry => ({ ...entry, symbol: { shape: "polygon", fill: entry.color, fillOpacity: 0.38,
            stroke: "#581c87", strokeOpacity: 1, strokeWidth: 2, pointSize: null } })),
    });
});

test("classified line keys color the stroke and point keys retain their outline", () => {
    const categorical = { field: "name", limit: 1, rules: [{ value: { kind: "string", value: "A" }, color: "#ff00ff" }] };
    const base = { strokeColor: "#123456", strokeWidth: 3, strokeOpacity: 0.5, categorical };
    const line = vectorStyleLegend(normalizeVectorStyle({ ...base, geometryKind: "line" })).entries[0].symbol;
    assert.equal(line.fill, null);
    assert.equal(line.stroke, "#ff00ff");
    const point = vectorStyleLegend(normalizeVectorStyle({ ...base, geometryKind: "point", fillColor: "#ffffff", fillOpacity: 0.2, pointSize: 12 })).entries[0].symbol;
    assert.equal(point.fill, "#ff00ff");
    assert.equal(point.stroke, "#123456");
    assert.equal(point.fillOpacity, 0.2);
    assert.equal(point.pointSize, 12);
});

test("category summaries advertise bounded complete values and eligible fields", () => {
    const summary = normalizeVectorCategorySummary({
        field: "risk",
        fieldType: "str:40",
        values: [{ value: { kind: "string", value: "high" }, count: 4 }],
        observedDistinctCount: 1,
        distinctCount: 1,
        scannedFeatureCount: 4,
        featureCount: 4,
        nullCount: 0,
        unsupportedValueCount: 0,
        complete: true,
        defaultLimit: 20,
        maximumLimit: 50,
    });

    assert.equal(summary.values[0].value.kind, "string");
    assert.equal(formatCategoryValue(summary.values[0].value), "high");
    const repeatedSummary = normalizeVectorCategorySummary(JSON.parse(JSON.stringify(summary)));
    assert.equal(categoryValueKey(summary.values[0].value), categoryValueKey(repeatedSummary.values[0].value));
    assert.deepEqual(vectorCategoricalFields([
        { name: "risk", type: "str:40" },
        { name: "score", type: "float" },
        { name: "observed", type: "date" },
    ]), [
        { name: "risk", type: "str:40" },
        { name: "score", type: "float" },
    ]);
    assert.throws(
        () => normalizeVectorCategorySummary({ ...summary, complete: false }),
        /Distinct count must agree/,
    );
});

test("vector labels normalize optional presentation and Catalog fields", () => {
    const style = normalizeVectorStyle({
        geometryKind: "line",
        strokeColor: "#FEDCBA",
        strokeOpacity: 0.8,
        strokeWidth: 3.5,
        label: {
            field: "name",
            fontFamily: "SansSerif",
            fontSize: 13,
            fontWeight: "bold",
            fontColor: "#123456",
            haloColor: "#FFFFFF",
            haloWidth: 1.5,
            placement: "follow-line",
            minimumZoom: 6,
        },
    });
    const fields = vectorLabelFields({
        properties: {
            "table:primary_geometry": "geometry",
            "table:columns": [
                { name: "geometry", type: "LineString" },
                { name: "name", type: "str" },
                { name: "magnitude", type: "float" },
                { name: "name", type: "duplicate" },
            ],
        },
    });

    assert.equal(style.label.haloColor, "#ffffff");
    assert.equal(style.label.placement, "follow-line");
    assert.deepEqual(fields, [
        { name: "name", type: "str" },
        { name: "magnitude", type: "float" },
    ]);
    assert.throws(
        () => normalizeVectorStyle({
            ...style,
            geometryKind: "point",
            fillColor: "#ffffff",
            fillOpacity: 1,
            pointSize: 8,
        }),
        /Only line labels/,
    );
});

test("vector styles reject invalid ranges and cross-geometry controls", () => {
    const line = {
        geometryKind: "line",
        strokeColor: "#000000",
        strokeOpacity: 1,
        strokeWidth: 2,
    };

    assert.throws(
        () => normalizeVectorStyle({ ...line, fillColor: "#ffffff" }),
        /does not apply/,
    );
    assert.throws(
        () => normalizeVectorStyle({ ...line, strokeWidth: 21 }),
        /from 0 to 20/,
    );
    assert.throws(
        () => normalizeVectorStyle({
            ...line,
            geometryKind: "point",
            fillColor: "#ffffff",
            fillOpacity: 1,
        }),
        /Point size/,
    );
});

import test from "node:test";
import assert from "node:assert/strict";
import { validateModelResult } from "../../src/processing/model-results.js";
import { renderModelResult } from "../../src/models/result-view.js";
import { FakeRasterControlDocument } from "../../test-support/raster/fake-controls-document.js";
import { clipResult, fileManifest, timeSeriesResult } from "../../test-support/models/fixtures.js";

/** Render one validated result without Catalog, map or controller collaborators.
 * @param {Object} result Saved result metadata.
 * @param {Object|null} [manifest=null] Available result files, or null before the inventory loads.
 * @return {string[]} Text from the result card.
 */
function getResultCardText(result, manifest = null) {
    const document = new FakeRasterControlDocument();
    const root = document.createElement("section");
    /** Create a result-card element with its displayed text.
     * @param {string} tag HTML tag.
     * @param {string} [text=""] Displayed text.
     * @param {string} [className=""] Presentation class.
     * @return {HTMLElement} Result element.
     */
    function element(tag, text = "", className = "") {
        const node = document.createElement(tag);
        node.textContent = text;
        node.className = className;
        return node;
    }
    renderModelResult(root, result, manifest, element, () => {});
    return root.children[0].children.map(node => node.textContent);
}

test("temporal raster results show saved coverage without assuming count files or missing-data rules", () => {
    const temporalCoverage = {unit: "K", observationCount: 3,
        firstObservation: "2000-01-01T00:00:00Z", lastObservation: "2000-01-03T12:00:00Z"};
    const manifest = fileManifest();
    manifest.files[1] = {...manifest.files[1], name: "count", label: "Valid observation count",
        displayName: "Valid observation count", role: "result"};
    for (const files of [manifest.files.slice(0, 1), manifest.files]) {
        const text = getResultCardText({...clipResult, label: "Period map", temporalCoverage}, {...manifest, files});
        assert.ok(text.includes("Units: K"));
        assert.ok(text.includes("Observations in this run: 3"));
        assert.ok(text.includes("First observation: 2000-01-01 00:00:00 UTC"));
        assert.ok(text.includes("Last observation: 2000-01-03 12:00:00 UTC"));
        assert.equal(text.some(value => /missing values|count map/i.test(value)), false);
        assert.ok(text.includes("10 × 10 pixels · 90 valid pixels"));
    }
});

test("ordinary raster results do not show temporal coverage", () => {
    const text = getResultCardText(clipResult);
    assert.equal(text.some(value => /observation|Units:/.test(value)), false);
    assert.ok(text.includes(clipResult.label));
    assert.ok(text.includes("10 × 10 pixels · 90 valid pixels"));
});

test("a compact reference result describes where predictions were tested", () => {
    const text = getResultCardText({...clipResult, localValidation: {blockWidthMeters: 1000, foldCount: 4}});
    assert.ok(text.includes("The model checked predictions within your reference area using 4 groups of 1,000 m blocks. Accuracy farther from these sites is untested."));
    assert.equal(getResultCardText(clipResult).some(value => value.includes("within your reference area")), false);
});

test("reopened period-map and CSV cards label the observations used by the run", () => {
    const base = {unit: "mm", observationCount: 2,
        firstObservation: "2024-01-01T00:00:00Z", lastObservation: "2025-01-01T00:00:00Z"};
    for (const [observationLabels, first, last] of [
        [{period: "calendar_year"}, "2023", "2024"],
        [{period: "year"}, "2024", "2025"],
        [{period: "explicit", explicitStarts: ["2023-09-15T12:00:00Z", "2024-03-01T06:30:45Z"]},
            "2023-09-15 12:00:00 to 2024-01-01 00:00:00 UTC (end excluded)",
            "2024-03-01 06:30:45 to 2025-01-01 00:00:00 UTC (end excluded)"],
    ]) {
        for (const result of [clipResult, timeSeriesResult]) {
            const text = getResultCardText({...result, temporalCoverage: {...base, observationLabels}});
            assert.ok(text.includes(`First observation: ${first}`), text);
            assert.ok(text.includes(`Last observation: ${last}`), text);
        }
    }
});

test("prepared input coverage shows tile counts and explains gaps only when tiles are missing", () => {
    const full = getResultCardText({...clipResult, preparedInputCoverage: {requiredTiles: 35, cachedTiles: 35, missingTiles: 0}});
    const partial = getResultCardText({...clipResult, preparedInputCoverage: {requiredTiles: 35, cachedTiles: 32, missingTiles: 3}});
    assert.ok(full.includes("Prepared inputs: 35 of 35 tiles used."));
    assert.equal(full.some(value => value.includes("NoData")), false);
    assert.ok(partial.includes("Prepared inputs: 32 of 35 tiles used."));
    assert.ok(partial.includes("Areas without prepared inputs are shown as NoData."));
    assert.equal(getResultCardText(clipResult).some(value => value.includes("Prepared inputs")), false);
});

test("time-series results name each saved calculation and omit unspecified shared units", () => {
    const text = getResultCardText({...timeSeriesResult,
        calculations: [{label: "mean", expression: "mean(a)"}, {label: "Positive area", expression: "areaha(a > 0)"}],
        temporalCoverage: {...timeSeriesResult.temporalCoverage, unit: ""}});
    assert.ok(text.includes("Statistic: Mean"));
    assert.ok(text.includes("Statistic: Positive area"));
    assert.ok(text.includes("mean(a)"));
    assert.ok(text.includes("areaha(a > 0)"));
    assert.equal(text.some(value => value.startsWith("Units:")), false);
    assert.ok(text.includes("Observations in this run: 3"));
    assert.ok(text.includes("The CSV contains each calculation's value and valid pixel count for every available observation."));
});

test("per-polygon downloads show the number of captured features, including an empty selection", () => {
    for (const [featureCount, label] of [[0, "0 features"], [1, "1 feature"], [2, "2 features"]]) {
        const result = {...timeSeriesResult, kind: "featureTable", featureCount,
            name: "summary", label: "Statistics for each polygon (CSV)"};
        validateModelResult(result);
        assert.ok(getResultCardText(result).includes(label));
    }
});

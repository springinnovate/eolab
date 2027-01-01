import assert from "node:assert/strict";
import test from "node:test";
import {PointInspectionView} from "../src/point-inspection-view.js";
import {FakeRasterControlDocument} from "../test-support/raster/fake-controls-document.js";

test("point comparison matches each value to both label differences and offers exact readings", () => {
    const doc = new FakeRasterControlDocument();
    const page = new PointInspectionView(doc, {setPin() {}});
    page.setAvailability({rasterValues: true, featurePicking: false});
    page.begin({lng: 2, lat: 3}, false);
    const samples = [["10", "A", "0"], ["30", "B", "3.0175082683563232"], ["30", "A", "7.459365367889404"], ["10", "B", "2"]]
        .map(([period, scenario, numberText], index) => ({key: String(index), state: "value", unit: "yr",
            label: `Projected return period of the historical ${period}-year river flood, 2071–2100 (${scenario})`,
            numberText, value: Number(numberText), displayValue: numberText + " yr"}));
    page.setRasterSample({position: {longitude: 2, latitude: 3}, samples});
    const results = doc.querySelector("#point-raster-results");
    const table = results.children[0].children[0];
    assert.deepEqual(table.children.slice(1).map(row => row.children.map(cell => cell.textContent)),
        [["yr", "A", "B"], ["10-year", "0", "2"], ["30-year", "7.459", "3.018"]]);
    assert.equal(table.children[3].children[1].title, samples[2].label + " · " + samples[2].displayValue);
    const precision = doc.querySelector("#point-full-values");
    precision.click();
    assert.deepEqual(results.children.map(row => row.children.map(cell => cell.textContent)),
        samples.map(sample => [sample.label, sample.displayValue]));
    precision.click();
    const projection = "Projected SSP2-4.5 20-Year Average, 2081–2100 (CMIP6)";
    const climate = ["Dangerous heat", "Hottest day"].map((name, i) =>
        ({...samples[i], label: name + " — " + projection, unit: "°C", displayValue: samples[i].numberText + " °C"}));
    page.setRasterSample({position: {longitude: 2, latitude: 3}, samples: climate});
    assert.equal(results.children[0].textContent, projection);
    assert.deepEqual(results.children.slice(1).map(row => row.children[0].textContent), ["Dangerous heat", "Hottest day"]);
    const custom = ["Annual temperature during  season in Brazil", "Annual temperature during wet season in Brazil"];
    page.setRasterSample({position: {longitude: 2, latitude: 3},
        samples: climate.map((sample, index) => ({...sample, label: custom[index]}))});
    assert.deepEqual(results.children.map(row => row.children[0].textContent), custom);
    page.setRasterSample({position: {longitude: 2, latitude: 3}, samples: climate});
    precision.click();
    assert.deepEqual(results.children.map(row => row.children[0].textContent), climate.map(sample => sample.label));
    page.clear();
    precision.click();
    assert.deepEqual(results.children, []);
});

test("the point page retains clicked coordinates, exact raster states and only its own feature hits", () => {
    const document = new FakeRasterControlDocument(), opened = [];
    const pins = [], previews = [];
    let parkFields = [{name: "Label", value: "parks1"}];
    const page = new PointInspectionView(document, {
        openFeatures: (key, position, index) => { opened.push([key, position, index]); return true; },
        previewFeature: (key, position, index) => { previews.push([key, position, index]); return true; },
        getAttributes: (key, position, index) => key === "parks" && index === 1
            ? parkFields : [{name: "Label", value: key + index}],
        setPin: position => pins.push(position),
    });
    page.setActive(true);
    const get = id => document.querySelector("#" + id);
    const rowValues = id => get(id).children.map(row => row.children.map(child => child.textContent));
    const position = {lat: 12, lng: -104};
    const rasterPosition = {latitude: 12, longitude: -104};
    page.setAvailability({rasterValues: true, featurePicking: true});
    page.begin(position, true);
    assert.equal(get("point-inspection-instructions").hidden, true);
    const samples = [
        {label: "Rain", state: "value", value: 0, unit: "mm", displayValue: "0 mm"}, {label: "Land cover", state: "value", value: 2, displayValue: "Wetland (2)"},
        {label: "Height", state: "nodata"}, {label: "Neighboring tile", state: "outside"}, {label: "Unavailable raster", state: "error", errorMessage: "Expired"},
    ];
    page.setRasterSample({position: rasterPosition, samples: [samples[0]]});
    assert.equal(get("point-raster-count").textContent, "1 raster value");
    assert.equal(get("point-pin-raster").textContent, "0 mm");
    assert.equal(get("point-raster-results").classList.contains("point-single-raster"), true);
    assert.equal(get("point-raster-results").children[0].children[1].className, "point-result-value");
    page.setRasterSample({position: rasterPosition, samples});
    assert.equal(get("point-raster-results").classList.contains("point-single-raster"), false);
    assert.deepEqual(rowValues("point-raster-results"), [
        ["Rain", "0 mm"], ["Land cover", "Wetland (2)"], ["Height", "No data"], ["Neighboring tile", "Outside raster"], ["Unavailable raster", "Expired"],
    ]);
    const county = {sourceId: "county", layerLabel: "Counties", geometryKind: "polygon", properties: {NAME: "Wetland"}};
    const park = {sourceId: "parks", layerLabel: "Parks", geometryKind: "polygon", properties: {name: "Reserve"}};
    const observations = [county, park, {...park, properties: {}, featureId: 0}];
    assert.equal(get("point-raster-count").textContent, "2 raster values");
    assert.equal(get("point-pin-raster").textContent, "2 values");
    assert.deepEqual(pins.at(-1), position);
    const sample = {method: "click", position, state: "ready", observations, failedLayers: 0};
    page.setFeatureSample({...sample, state: "loading"});
    assert.equal(get("point-analyze-layer").hidden, true);
    assert.equal(get("point-feature-name").textContent, "Wetland");
    assert.equal(get("point-feature-attributes").children[1].textContent, "county0");
    assert.equal(get("point-feature-navigation").hidden, true);
    page.setFeatureSample(sample);
    page.setFeatureSample({...sample, sourceId: "parks", observations: observations.slice(1)});
    assert.equal(get("point-feature-count").textContent, "3 vector features");
    assert.equal(get("point-pin-features").textContent, "3 features");
    assert.equal(get("point-feature-name").textContent, "Wetland");
    assert.equal(get("point-feature-position").textContent, "1 of 3");
    assert.equal(get("point-analyze-layer").getAttribute("aria-label"), "Analyze 1 feature in this layer · Counties");
    assert.equal(get("point-feature-breakdown").textContent, "2 layers");
    assert.deepEqual(get("point-feature-results").children.map(item => item.children[0].children.map(n => n.textContent)),
        [["Wetland", "Counties"], ["Reserve", "Parks"], ["Polygon 0", "Parks"]]);
    get("point-feature-next").click();
    assert.deepEqual(previews, [["parks", position, 0]]);
    assert.equal(get("point-feature-attributes").children[1].textContent, "parks0");
    get("point-feature-results").children[2].children[0].click();
    assert.equal(get("point-feature-next").disabled, true);
    assert.equal(get("point-feature-position").textContent, "3 of 3");
    assert.equal(get("point-analyze-layer").getAttribute("aria-label"), "Analyze 2 features in this layer · Parks");
    get("point-analyze-layer").click();
    assert.deepEqual(opened, [["parks", position, 1]]);
    page.setActive(false);
    parkFields = [{name: "Maximum elapsed time", value: "40.0 years"}];
    page.refreshFieldDisplay("county");
    assert.equal(get("point-feature-attributes").children[1].textContent, "parks1");
    page.refreshFieldDisplay("parks");
    page.setActive(true);
    assert.deepEqual(get("point-feature-attributes").children.map(cell => cell.textContent),
        ["Maximum elapsed time", "40.0 years"]);
    assert.equal(get("point-feature-position").textContent, "3 of 3");
    assert.deepEqual(previews.at(-1), ["parks", position, 1]);
    page.setFeatureSample({...sample, method: "lasso", position: null});
    assert.equal(get("point-feature-results").children.length, 3);
    assert.deepEqual(rowValues("point-raster-results")[0], ["Rain", "0 mm"]);
    get("point-feature-previous").click();
    assert.equal(get("point-feature-name").textContent, "Reserve");
    page.setFeatureSample({...sample, observations: [county, {...park, layerLabel: "Central parks"}, observations[2]]}, {rename: true});
    assert.equal(get("point-feature-position").textContent, "2 of 3");
    assert.equal(get("point-feature-layer").textContent, "Central parks");
    page.begin({lat: 40, lng: 50}, false);
    page.setFeatureSample(sample);
    page.setRasterSample({position: rasterPosition, samples});
    assert.deepEqual(rowValues("point-feature-results"), []);
    assert.deepEqual(rowValues("point-raster-results"), []);
    assert.match(get("point-inspection-position").textContent, /40\.00000°.*50\.00000°/);
    assert.equal(get("point-feature-status").textContent, "No visible feature layers.");
    page.setAvailability({rasterValues: false, featurePicking: true});
    assert.equal(get("point-inspection-position").hidden, true);
    assert.equal(pins.at(-1), null);
    assert.equal(get("point-feature-details").hidden, true);
    assert.equal(get("point-inspection-instructions").hidden, false);
    page.setRasterSample({position: {latitude: 40, longitude: 50}, samples});
    assert.equal(get("point-raster-group").hidden, true);
    assert.deepEqual(rowValues("point-raster-results"), []);
    page.setAvailability({rasterValues: true, featurePicking: true});
    page.setFeatureSample(sample);
    assert.deepEqual(rowValues("point-feature-results"), []);
});

test("a single WMS hit keeps the full ID in its expandable fields and zooms to its own bounds", () => {
    const document = new FakeRasterControlDocument(), zooms = [];
    const get = id => document.querySelector("#" + id);
    const position = {lng: 3, lat: 10}, focus = {center: [3, 10], bounds: [2, 9, 4, 11]};
    const featureId = "catchments.10243";
    const fields = ["Basin", "Area", "Outlet", "Region", "Feature ID"].map(name =>
        ({name, value: name === "Feature ID" ? featureId : name}));
    const page = new PointInspectionView(document, {
        getAttributes: () => fields,
        zoomFeature: target => { zooms.push(target); return true; },
    });
    page.setAvailability({rasterValues: false, featurePicking: true});
    page.begin(position, true);
    const hit = {sourceId: "catchments", layerLabel: "Basins", geometryKind: "polygon", featureId, properties: {}, focus};
    const sample = {method: "click", position, state: "ready", observations: [hit], failedLayers: 0};
    page.setFeatureSample(sample);
    assert.equal(get("point-feature-name").textContent, "Polygon 10243");
    assert.equal(get("point-feature-navigation").hidden, true);
    assert.equal(get("point-feature-choices").hidden, true);
    assert.equal(get("point-pin-cell").hidden, true);
    assert.equal(get("point-feature-attributes").children.length, 8);
    get("point-more-attributes").click();
    assert.equal(get("point-feature-attributes").children.at(-1).textContent, featureId);
    fields[1] = {name: "Catchment area", value: "123 ha"};
    page.refreshFieldDisplay("catchments");
    assert.equal(get("point-feature-attributes").children[2].textContent, "Catchment area");
    assert.equal(get("point-feature-attributes").children.at(-1).textContent, featureId);
    assert.equal(get("point-more-attributes").getAttribute("aria-expanded"), "true");
    page.setFeatureSample({...sample, observations: [{...hit, layerLabel: "Named basins"}]}, {rename: true});
    assert.equal(get("point-feature-layer").textContent, "Named basins");
    assert.equal(get("point-more-attributes").getAttribute("aria-expanded"), "true");
    assert.equal(get("point-feature-attributes").children.at(-1).textContent, featureId);
    get("point-feature-zoom").click();
    assert.deepEqual(zooms, [focus]);
    page.setFeatureSample({...sample, observations: [1, 2].map(featureId => ({
        ...hit, featureId, focus: null, geometryKind: "line", properties: {name: "Fork"},
    }))});
    assert.equal(get("point-feature-zoom").hidden, true);
    assert.deepEqual(get("point-feature-results").children.map(item => item.children[0].children[0].textContent),
        ["Fork · 1", "Fork · 2"]);
});

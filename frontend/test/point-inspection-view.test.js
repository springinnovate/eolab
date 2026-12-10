import assert from "node:assert/strict";
import test from "node:test";
import {PointInspectionView} from "../src/point-inspection-view.js";
import {FakeRasterControlDocument} from "../test-support/raster/fake-controls-document.js";

test("the point page retains clicked coordinates, exact raster states and only its own feature hits", () => {
    const document = new FakeRasterControlDocument(), opened = [];
    const page = new PointInspectionView(document, (key, position) => { opened.push([key, position]); return true; });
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
    assert.equal(get("point-raster-results").classList.contains("point-single-raster"), true);
    assert.equal(get("point-raster-results").children[0].children[1].className, "point-result-value");
    page.setRasterSample({position: rasterPosition, samples});
    assert.equal(get("point-raster-results").classList.contains("point-single-raster"), false);
    assert.deepEqual(rowValues("point-raster-results"), [
        ["Rain", "0 mm"], ["Land cover", "Wetland (2)"], ["Height", "NoData"], ["Neighboring tile", "Outside raster"], ["Unavailable raster", "Expired"],
    ]);
    const observations = [{sourceId: "county", layerLabel: "Counties"}, {sourceId: "parks", layerLabel: "Parks"}, {sourceId: "parks", layerLabel: "Parks"}];
    const sample = {method: "click", position, state: "ready", observations, failedLayers: 0};
    page.setFeatureSample({...sample, state: "loading"});
    assert.equal(get("point-feature-results").children[0].children[1].disabled, true);
    page.setFeatureSample(sample);
    page.setFeatureSample({...sample, sourceId: "parks", observations: observations.slice(1)});
    assert.deepEqual(rowValues("point-feature-results"), [["Counties", "1 feature"], ["Parks", "2 features"]]);
    get("point-feature-results").children[1].children[1].dispatchEvent(new Event("click"));
    assert.deepEqual(opened, [["parks", position]]);
    page.setFeatureSample({...sample, method: "lasso", position: null});
    assert.equal(get("point-feature-results").children.length, 2);
    page.begin({lat: 40, lng: 50}, false);
    page.setFeatureSample(sample);
    page.setRasterSample({position: rasterPosition, samples});
    assert.deepEqual(rowValues("point-feature-results"), []);
    assert.deepEqual(rowValues("point-raster-results"), []);
    assert.match(get("point-inspection-position").textContent, /40\.00000°.*50\.00000°/);
    assert.equal(get("point-feature-status").textContent, "No visible feature layers.");
    page.setAvailability({rasterValues: false, featurePicking: true});
    assert.equal(get("point-inspection-position").hidden, true);
    assert.equal(get("point-inspection-instructions").hidden, false);
    page.setRasterSample({position: {latitude: 40, longitude: 50}, samples});
    assert.equal(get("point-raster-group").hidden, true);
    assert.deepEqual(rowValues("point-raster-results"), []);
    page.setAvailability({rasterValues: true, featurePicking: true});
    page.setFeatureSample(sample);
    assert.deepEqual(rowValues("point-feature-results"), []);
});

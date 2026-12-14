import assert from "node:assert/strict";
import test from "node:test";
import {initialRasterColors} from "../../src/raster/initial-palette.js";
import {RASTER_COLOR_PALETTES} from "../../src/raster/style.js";

test("measurement names, abbreviations and spelling variants select existing raster palettes", () => {
    for (const [name, expected] of [
        ["CHELSA_Precip_2020.tif", "blues"],
        ["growing_season_avg_precipita.tif", "blues"],
        ["annual preciptation", "blues"],
        ["AGB_CCI-v6_2010.tif", "greens"],
        ["model-181-realized-polllination-on-ag.tif", "greens"],
        ["ndvi_90th_percentile", "greens"],
        ["ASTGTM_compressed.tif", "terrain"],
        ["SRTM_30m.tif", "terrain"],
        ["drought_mean_SPI_90_day", "dry-wet"],
        ["SPEI12", "dry-wet"],
        ["Drought severity in July 2022 (self-calibrating Palmer index)", "dry-wet"],
        ["GHS-POP-E2020", "plum"],
        ["LandScan Global", "plum"],
        ["Population below 10 m elevation", "plum"],
        ["Population exposed to flooding", "plum"],
        ["wetland-flood-depth-difference", "rust-indigo"],
        ["Change in population", "rust-indigo"],
        ["Hottest-day temperature change", "blue-yellow-red"],
        ["Annual temperture", "yellow-red"],
        ["Rainfall-triggered landslides", "yellow-red"],
        ["Sediment export under avoided forest conversion", "yellow-red"],
        ["Months with a detected burn", "magma"],
        ["10 metre U wind component", "rust-indigo"],
        ["Surface solar radiation downwards", "magma"],
        ["epidemic drainage training", "viridis"],
        ["rainfall and temperature", "viridis"],
        ["unknown", "viridis"],
    ]) {
        const {paletteName, rasterStyle} = initialRasterColors({source: {}, label: name});
        assert.equal(paletteName, expected, name);
        assert.equal(rasterStyle.maximumColor, RASTER_COLOR_PALETTES[expected].maximumColor, name);
    }
});

test("the selected variable identifies the measurement in a multi-variable dataset", () => {
    const item = {source: {variable: "mean_total_precipitation_rate"}, label: "Weather and temperature"};
    assert.equal(initialRasterColors(item).paletteName, "blues");
});

test("a known sidecar palette wins, then band, title, filename, keywords and distinct units", () => {
    const annotations = {raster_palette: "plum"};
    const metadata = {title: "Elevation", annotations};
    const band = {description: "Tree cover", unit: "°C"};
    const item = {properties: {"eolab:metadata": metadata, keywords: ["ndvi"]},
        assets: {data: {href: "https://example.test/rain%20fall/annual%20rainfall.tif", "raster:bands": [band]}}};
    assert.equal(initialRasterColors(item).paletteName, "plum");
    for (const invalid of ["custom", "toString", ["plum"], "unknown"]) {
        annotations.raster_palette = invalid;
        assert.equal(initialRasterColors(item).paletteName, "greens");
    }
    delete band.description;
    assert.equal(initialRasterColors(item).paletteName, "terrain");
    delete item.properties["eolab:metadata"];
    assert.equal(initialRasterColors(item).paletteName, "blues");
    item.assets.data.href = "https://example.test/forest/sample.tif";
    assert.equal(initialRasterColors(item).paletteName, "greens");
    item.properties.keywords = [];
    assert.equal(initialRasterColors(item).paletteName, "yellow-red");
    band.unit = "m";
    assert.equal(initialRasterColors(item).paletteName, "viridis");
    item.properties.keywords = ["vegetation", "elevation"];
    assert.equal(initialRasterColors(item).paletteName, "viridis");
});

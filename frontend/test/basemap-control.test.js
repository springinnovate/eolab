import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { addBasemapControl } from "../src/basemap-control.js";
import { createSavedMapView, parseSavedMapView, serializeSavedMapView } from "../src/saved-map-view/model.js";
import { createLeafletDouble } from "../test-support/fake-basemap-leaflet.js";

const configured = { url: "https://tiles.example/{z}/{x}/{y}.png", attribution: "Detailed attribution" };
const bounds = [[-90, -180], [90, 180]];
const carto = { url: "https://basemaps.cartocdn.com/rastertiles/light_all/{z}/{x}/{y}.png?key=test-key",
    attribution: "CARTO and OSM", maxNativeZoom: 20 };
const geometry = { type: "FeatureCollection", features: [] };
const maptiler = { url: "https://api.maptiler.com/tiles/satellite-v2/{z}/{x}/{y}.jpg?key=test-key",
    attribution: 'MapTiler <img alt="MapTiler logo"> and OpenStreetMap', maxNativeZoom: 22 };
const maptilerStreets = { ...maptiler,
    url: "https://api.maptiler.com/maps/streets-v4/256/{z}/{x}/{y}.png?key=test-key" };

test("saved basemaps expose provider IDs and unavailable providers report a fallback", async () => {
    const { leaflet, leafletMap: map, calls } = createLeafletDouble();
    const control = addBasemapControl(leaflet, map, { ...configured, maptiler }, bounds);
    assert.equal(await control.restore("maptiler"), null);
    assert.equal(control.snapshot(), "maptiler");
    assert.equal(calls.basemap.url, maptiler.url);
    assert.equal(calls.basemap.options.referrerPolicy, "strict-origin");
    await choose(control, "none");
    assert.equal(calls.event, "basemapchange");
    for (const [id, name] of [["carto", "Light (CARTO)"], ["maptiler-streets", "Street map"]]) {
        const warning = await control.restore(id);
        assert.match(warning, /unavailable|not configured/);
        assert.equal(control.snapshot(), "detailed");
        assert.equal(control.snapshot({preferred: true}), id);
        const status = control.root.querySelector("p");
        assert.equal(status.hidden, false);
        assert.equal(status.textContent, warning);
        assert.ok(warning.includes(name) && warning.includes("Default basemap"));
        assert.doesNotMatch(warning, /test-key/);
        const select = control.root.querySelector("select");
        assert.notEqual(select.value, "detailed", "the displayed fallback must remain an explicit choice");
        assert.equal(select.children.filter(option => option.disabled).length, 1);
        assert.deepEqual([...map.attributions.keys()], [configured.attribution]);
    }
    await control.restore("none");
    assert.equal(control.snapshot(), "none");
    assert.equal(control.root.querySelector("p").hidden, true);
    assert.equal(control.root.querySelector("select").children.some(option => option.disabled), false);
    control.remove();
});

/**
 * Dispatch the user's choice and await pending promise continuations.
 * @param {Object} control Mounted basemap control double.
 * @param {string} value Selected background identifier.
 * @return {Promise<void>} Settles after pending selection callbacks.
 */
async function choose(control, value) {
    const select = control.getContainer().querySelector("select");
    select.value = value;
    select.dispatchEvent(new Event("change"));
    await new Promise(resolve => setImmediate(resolve));
}

test("basemap control starts with configured tiles and omits unconfigured CARTO", () => {
    const { leaflet, leafletMap: map, calls } = createLeafletDouble();
    const control = addBasemapControl(leaflet, map, configured, bounds);
    const select = control.root.querySelector("select");
    assert.equal(control.options.position, "bottomright");
    assert.deepEqual(control.root.children.filter(element => !element.hidden), [select]);
    assert.equal(select.getAttribute("aria-label"), "Basemap");
    assert.deepEqual(select.children.map(option => option.value), ["detailed", "outlines", "none"]);
    assert.equal(select.value, "detailed");
    assert.equal(calls.layers.length, 1);
    assert.equal(calls.basemap.url, configured.url);
    assert.equal(calls.basemap.options.maxNativeZoom, 17);
    assert.ok(!calls.basemap.options.referrerPolicy, "Detailed tiles inherit the page referrer policy");
    assert.equal(map.getPane("eolab-basemap-pane").style.zIndex, "150");
    assert.equal(map.getPane("eolab-basemap-pane").style.pointerEvents, "none");
    assert.deepEqual(calls.stoppedClicks, [control.root]);
    assert.deepEqual(calls.stoppedScrolls, [control.root]);
    control.remove();
});

test("switching and None affect only backgrounds and keep other attributions and viewport", async () => {
    const { leaflet, leafletMap: map, calls } = createLeafletDouble();
    const dataLayer = leaflet.tileLayer("data", { attribution: "Data source" }).addTo(map);
    map.setView([12, 34], 7);
    const viewport = calls.setView;
    const control = addBasemapControl(leaflet, map, { ...configured, carto }, bounds);
    assert.equal(calls.layers.length, 2, "CARTO is not requested before selection");
    await choose(control, "carto");
    assert.equal(calls.basemap.url, carto.url);
    assert.equal(calls.basemap.options.maxNativeZoom, 20);
    assert.ok(!calls.basemap.options.referrerPolicy, "CARTO tiles inherit the page referrer policy");
    assert.equal(calls.basemap.options.maxZoom, 22);
    assert.equal(calls.basemap.options.noWrap, true);
    assert.deepEqual(calls.basemap.options.bounds, bounds);
    assert.deepEqual([...map.attributions.keys()], ["Data source", carto.attribution]);
    for (let i = 0; i < 4; i++) {
        await choose(control, "none");
        assert.deepEqual([...map.attached], [dataLayer]);
        assert.deepEqual([...map.attributions.keys()], ["Data source"]);
        await choose(control, "detailed");
        assert.equal(map.attached.size, 2);
        await choose(control, "carto");
    }
    assert.equal(calls.layers.length, 3, "switching reuses at most one layer per background");
    assert.equal(calls.controls.length, 1);
    assert.equal(calls.setView, viewport);
    control.remove();
    assert.deepEqual([...map.attached], [dataLayer]);
    await choose(control, "detailed");
    assert.deepEqual([...map.attached], [dataLayer], "removed controls have no change listener");
});

test("outlines load locally on demand, remain below overlays, and are reused", async () => {
    const { leaflet, leafletMap: map, calls } = createLeafletDouble();
    const requests = [];
    const control = addBasemapControl(leaflet, map, configured, bounds, async (url, options) => {
        requests.push({ url, options });
        return { ok: true, json: async () => geometry };
    });
    assert.equal(requests.length, 0);
    await choose(control, "outlines");
    assert.equal(requests.length, 1);
    assert.match(requests[0].url.pathname, /assets\/country-outlines\.geojson$/);
    const layer = [...map.attached][0];
    assert.equal(layer.kind, "outlines");
    assert.equal(layer.options.interactive, false);
    assert.equal(layer.options.pane, "eolab-basemap-pane");
    assert.equal(layer.options.style.fill, false);
    assert.match([...map.attributions.keys()][0], /Natural Earth/);
    await choose(control, "none");
    await choose(control, "outlines");
    assert.equal(requests.length, 1);
    assert.equal(calls.layers.length, 2);
    assert.equal([...map.attached][0], layer);
    control.remove();
});

test("satellite loads only when selected, preserves overlays, and removes its attribution with the background", async () => {
    const { leaflet, leafletMap: map, calls } = createLeafletDouble();
    const dataLayer = leaflet.geoJSON(geometry, { attribution: "Data source" }).addTo(map);
    map.setView([12, 34], 7);
    const viewport = calls.setView;
    const control = addBasemapControl(leaflet, map, { ...configured, carto, maptiler }, bounds);
    assert.equal(calls.layers.length, 2, "satellite tiles are not created before selection");
    assert.deepEqual(control.root.querySelector("select").children.map(option => option.value),
        ["carto", "maptiler", "detailed", "outlines", "none"]);
    await choose(control, "maptiler");
    const satellite = calls.layers.at(-1);
    assert.equal(satellite.data, maptiler.url);
    assert.equal(satellite.options.maxNativeZoom, 22);
    assert.equal(satellite.options.pane, "eolab-basemap-pane");
    assert.deepEqual([...map.attributions.keys()], ["Data source", maptiler.attribution]);
    await choose(control, "none");
    assert.deepEqual([...map.attached], [dataLayer]);
    assert.deepEqual([...map.attributions.keys()], ["Data source"]);
    await choose(control, "maptiler");
    assert.equal(calls.layers.length, 3, "switching reuses the satellite layer");
    assert.equal(calls.setView, viewport);
    control.remove();
    assert.deepEqual([...map.attached], [dataLayer]);
    assert.deepEqual([...map.attributions.keys()], ["Data source"]);
});

test("Retry requests only failed tiles for each active background and leaves map data alone", async () => {
    const { leaflet, leafletMap: map, calls, document } = createLeafletDouble();
    const overlay = leaflet.geoJSON(geometry, { attribution: "Data source" }).addTo(map);
    map.setView([12, 34], 7);
    const viewport = calls.setView;
    const control = addBasemapControl(leaflet, map, { ...configured, carto, maptiler, maptilerStreets }, bounds);
    const status = control.root.querySelector("p"), retry = control.root.querySelector("button");
    for (const id of ["detailed", "carto", "maptiler", "maptiler-streets"]) {
        if (id !== "detailed") await choose(control, id);
        const tiles = calls.layers.at(-1);
        const visible = { src: "placeholder" }, discarded = { src: "placeholder" };
        tiles.fire("tileerror", { tile: visible, coords: { z: 7, x: 76, y: 59 } });
        assert.equal(status.hidden, false, id);
        assert.doesNotMatch(status.textContent, /test-key|https:|quota/);
        assert.equal(retry.hidden, false);
        tiles.fire("tileerror", { tile: discarded, coords: { z: 7, x: 75, y: 59 } });
        tiles.fire("tileunload", { tile: discarded });
        retry.focus();
        retry.click();
        assert.match(visible.src, /\/7\/76\/59\./);
        assert.equal(discarded.src, "placeholder");
        assert.equal(status.hidden, true);
        assert.equal(retry.hidden, true);
        assert.equal(document.activeElement, control.root.querySelector("select"));
        assert.equal(control.snapshot(), id);
        assert.deepEqual([...map.attached], [overlay, tiles]);
        assert.equal(calls.setView, viewport);
        tiles.fire("tileerror", { tile: visible, coords: { z: 7, x: 76, y: 59 } });
        assert.equal(retry.hidden, false);
        tiles.fire("tileunload", { tile: visible });
        assert.equal(retry.hidden, true);
    }
    control.remove();
});

test("satellite tile failures are visible only for the active background and allow switching away", async () => {
    const { leaflet, leafletMap: map, calls } = createLeafletDouble();
    const control = addBasemapControl(leaflet, map, { ...configured, maptiler }, bounds);
    await choose(control, "maptiler");
    const satellite = calls.layers.at(-1), status = control.root.children[1];
    satellite.fire("tileerror", { tile: {}, coords: { z: 5, x: 10, y: 12 } });
    assert.equal(status.hidden, false);
    assert.match(status.textContent, /satellite tiles could not load/);
    assert.doesNotMatch(status.textContent, /test-key/);
    await choose(control, "detailed");
    satellite.fire("tileerror");
    assert.equal(status.hidden, true, "late errors cannot overwrite another background's status");
    await choose(control, "maptiler");
    assert.equal(status.hidden, true);
    control.remove();
    satellite.fire("tileerror");
    assert.equal(status.hidden, true, "removal releases the error listener");
});

test("Street map loads on demand and restores from a saved map", async () => {
    const { leaflet, leafletMap: map, calls } = createLeafletDouble();
    const dataLayer = leaflet.geoJSON(geometry, { attribution: "Data source" }).addTo(map);
    map.setView([12, 34], 7);
    const viewport = calls.setView;
    const control = addBasemapControl(leaflet, map, { ...configured, carto, maptiler, maptilerStreets }, bounds);
    const select = control.getContainer().querySelector("select");
    assert.deepEqual(select.children.map(option => option.value),
        ["carto", "maptiler", "detailed", "maptiler-streets", "outlines", "none"]);
    assert.equal(select.value, "detailed");
    assert.equal(select.children.find(option => option.value === "maptiler-streets")?.textContent, "Street map");
    assert.equal(calls.layers.length, 2, "Street map loads only when selected");

    await choose(control, "maptiler-streets");
    const streets = calls.layers.at(-1);
    assert.equal(streets.data, maptilerStreets.url);
    assert.equal(streets.options.pane, "eolab-basemap-pane");
    assert.deepEqual([...map.attributions.keys()], ["Data source", maptilerStreets.attribution]);

    const catalogMapUrl = new URL("../../tests/fixtures/saved-map-catalog.json", import.meta.url);
    const catalogMap = parseSavedMapView(await readFile(catalogMapUrl, "utf8"));
    const savedMap = createSavedMapView({ ...catalogMap, basemap: control.snapshot() });
    const restoredMap = parseSavedMapView(serializeSavedMapView(savedMap));

    const status = control.root.querySelector("p");
    streets.fire("tileerror", { tile: {}, coords: { z: 5, x: 10, y: 12 } });
    assert.equal(status.hidden, false);
    assert.match(status.textContent, /street map tiles could not load/);
    assert.doesNotMatch(status.textContent, /test-key/);
    await choose(control, "none");
    streets.fire("tileerror");
    assert.equal(status.hidden, true);
    assert.deepEqual([...map.attached], [dataLayer]);
    assert.deepEqual([...map.attributions.keys()], ["Data source"]);

    assert.equal(await control.restore(restoredMap.basemap), null);
    assert.deepEqual([...map.attached], [dataLayer, streets]);
    assert.equal(calls.basemap.options.referrerPolicy, "strict-origin");
    assert.equal(calls.layers.length, 3, "restoring reuses the street layer");
    assert.equal(calls.setView, viewport);
    control.remove();
});

test("late outline responses cannot replace None or a removed map control", async () => {
    for (const remove of [false, true]) {
        const { leaflet, leafletMap: map, calls } = createLeafletDouble();
        let finish, signal;
        const control = addBasemapControl(leaflet, map, configured, bounds, (url, options) => {
            signal = options.signal;
            return new Promise(resolve => { finish = resolve; });
        });
        await choose(control, "outlines");
        assert.equal(control.root.children[1].textContent, "Loading country outlines…");
        if (remove) control.remove(); else await choose(control, "none");
        assert.equal(signal.aborted, true);
        finish({ ok: true, json: async () => geometry });
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(map.attached.size, 0);
        assert.equal(calls.layers.length, 1, "canceled load does not create a vector layer");
    }
});

test("outline load failure displays None while retaining Country outlines for retry", async () => {
    const { leaflet, leafletMap: map } = createLeafletDouble();
    let fail = true;
    const control = addBasemapControl(leaflet, map, configured, bounds, async () => {
        if (fail) return { ok: false };
        return { ok: true, json: async () => geometry };
    });
    await choose(control, "outlines");
    assert.equal(control.snapshot(), "none");
    assert.equal(control.snapshot({preferred: true}), "outlines");
    assert.notEqual(control.root.querySelector("select").value, "none", "None must remain an explicit choice");
    assert.match(control.root.children[1].textContent, /Country outlines.*None/);
    assert.match(control.root.children[1].textContent, /unavailable.*retry/);
    assert.equal(map.attached.size, 0);
    fail = false;
    await choose(control, "outlines");
    assert.equal(map.attached.size, 1);
    assert.equal(control.snapshot(), "outlines");
    assert.equal(control.root.children[1].hidden, true);
    control.remove();
});

test("bundled Natural Earth outlines contain only display polygons in one world", async () => {
    const data = JSON.parse(await readFile(new URL("../src/assets/country-outlines.geojson", import.meta.url), "utf8"));
    assert.equal(data.type, "FeatureCollection");
    assert.equal(data.features.length, 177);
    for (const feature of data.features) {
        assert.deepEqual(feature.properties, {});
        assert.ok(["Polygon", "MultiPolygon"].includes(feature.geometry.type));
        const rings = feature.geometry.type === "Polygon" ? feature.geometry.coordinates : feature.geometry.coordinates.flat();
        for (const ring of rings) {
            assert.deepEqual(ring[0], ring.at(-1));
            for (const [longitude, latitude] of ring) {
                assert.ok(Math.abs(longitude) <= 180 && Math.abs(latitude) <= 90);
            }
        }
    }
});

test("background selection has no catalog, analysis, or data-layer dependencies", async () => {
    const source = await readFile(new URL("../src/basemap-control.js", import.meta.url), "utf8");
    assert.equal([...source.matchAll(/^import\s/gm)].length, 0);
});

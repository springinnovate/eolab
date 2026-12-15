import assert from "node:assert/strict";
import test from "node:test";
import { addMapRenderStatus } from "../../src/map-layers/map-render-status.js";
import { createLeafletDouble } from "../../test-support/fake-basemap-leaflet.js";
import { LeafletLayerSet } from "../../src/map-layers/leaflet-layer-set.js";

test("status reports incomplete tiles accessibly and sends a targeted retry action", () => {
    const { leaflet, leafletMap, calls } = createLeafletDouble();
    let retries = 0;
    const view = addMapRenderStatus(leaflet, leafletMap, () => retries++);
    const root = calls.controls[0].root;
    const [message, button] = root.children;
    assert.equal(root.hidden, true);
    assert.equal(message.getAttribute("role"), "status");
    assert.equal(message.getAttribute("aria-atomic"), "true");
    view.update({ phase: "preparing", total: 0, loaded: 0, failed: 0 });
    assert.equal(root.hidden, false);
    assert.match(message.textContent, /Loading map layers/);
    view.update({ phase: "loading", total: 6, loaded: 2, failed: 0 });
    assert.equal(root.hidden, false);
    assert.match(message.textContent, /Loading.*2 of 6 visible tiles/);
    assert.equal(button.hidden, true);
    view.update({ phase: "incomplete", total: 6, loaded: 4, failed: 2 });
    assert.match(message.textContent, /incomplete.*2 missing/);
    assert.equal(button.hidden, false);
    assert.equal(button.textContent, "Retry missing tiles");
    button.dispatchEvent(new Event("click"));
    assert.equal(retries, 1);
    view.update({ phase: "retrying", total: 6, loaded: 4, failed: 0 });
    assert.match(message.textContent, /Retrying/);
    assert.equal(button.hidden, true);
    view.update({ phase: "complete", total: 6, loaded: 6, failed: 0 });
    assert.equal(root.hidden, true);
    assert.equal(message.textContent, "");
    view.updateOverlayFailures(1);
    view.update({ phase: "complete", total: 6, loaded: 6, failed: 0 });
    assert.equal(root.hidden, false);
    assert.equal(message.textContent, "Reference layers incomplete · 1 tile missing");
    assert.equal(button.hidden, false);
    assert.equal(button.textContent, "Retry missing tiles");
    view.update({ phase: "loading", total: 3, loaded: 1, failed: 0 });
    assert.match(message.textContent, /Loading.*Reference layers incomplete/);
    view.updateOverlayFailures(0);
    assert.doesNotMatch(message.textContent, /Reference layers/);
    assert.equal(button.hidden, true);
    assert.equal(root.hidden, false);
    assert.match(message.textContent, /Loading.*1 of 3 visible tiles/);
    view.update({ phase: "error", total: 0, loaded: 0, failed: 0, message: "Try later." });
    assert.equal(root.hidden, false);
    assert.match(message.textContent, /Try later/);
    assert.equal(button.textContent, "Retry loading layers");
    view.update({ phase: "idle", total: 0, loaded: 0, failed: 0 });
    assert.equal(root.hidden, true);
    assert.deepEqual(calls.stoppedClicks, [root]);
    assert.deepEqual(calls.stoppedScrolls, [root]);
    view.remove(); button.dispatchEvent(new Event("click"));
    assert.equal(retries, 1);
});

test("a slow addition dims only until the first visible tile, then leaves pans to the corner control", t => {
    t.mock.timers.enable({apis: ["setTimeout", "Date"]});
    const {leaflet, leafletMap, calls} = createLeafletDouble();
    const view = addMapRenderStatus(leaflet, leafletMap, () => {});
    const corner = calls.controls[0].root;
    const layers = new LeafletLayerSet(leafletMap, {
        update() { view.update({phase: "preparing", total: 0, loaded: 0, failed: 0}); },
    }, {onSelection: view.selectLayers});
    const rain = {key: "rain", label: "Rainfall", visible: true, opacity: 1, descriptor: {layerName: "rain"}};
    const wind = {...rain, key: "wind", label: "Wind", descriptor: {layerName: "wind"}};
    const loading = {phase: "loading", total: 6, loaded: 0, failed: 0};
    layers.add(rain.key, {setOpacity() {}, setZIndex() {}}, rain);
    layers.render([rain]);
    t.mock.timers.tick(2000);
    layers.render([rain]);
    view.update(loading);
    t.mock.timers.tick(999);
    assert.equal(corner.hidden, false);
    t.mock.timers.tick(1);
    const overlay = leafletMap.getContainer().firstElementChild;
    assert.equal(overlay?.hidden, false, "the map shows the wait notice after three seconds");
    assert.equal(corner.hidden, true);
    assert.equal(overlay.querySelector("strong").textContent, "The GeoServer is thinking…");
    assert.equal(overlay.querySelector("strong").getAttribute("role"), "status");
    assert.equal(overlay.querySelector(".map-wait-caption").textContent, "Loading Rainfall");
    assert.equal(overlay.querySelector(".map-wait-elapsed").textContent, "3 s elapsed");
    const stats = overlay.querySelector(".map-wait-activity");
    assert.equal(stats.hidden, true);
    view.setQueue({running: 2, waiting: 6});
    assert.equal(stats.hidden, false);
    assert.equal(stats.firstElementChild.textContent, "All users");
    assert.deepEqual(stats.children.slice(1).map(child => child.children.map(part => part.textContent).join("")),
        ["2 rendering", "6 queued"]);
    view.setQueue({running: 1, waiting: 0});
    assert.deepEqual(stats.querySelectorAll("b").map(count => count.textContent), ["1", "0"]);
    layers.add(wind.key, {setOpacity() {}, setZIndex() {}}, wind);
    layers.render([wind, rain]);
    assert.equal(overlay.querySelector(".map-wait-caption").textContent, "Loading 2 map layers");
    t.mock.timers.tick(1000);
    assert.equal(overlay.querySelector(".map-wait-elapsed").textContent, "4 s elapsed");
    view.setQueue(null);
    assert.equal(stats.hidden, true, "an unavailable sample clears both counts");
    view.update({...loading, loaded: 1});
    assert.equal(overlay.hidden, true);
    assert.equal(corner.hidden, false);
    assert.match(corner.firstElementChild.textContent, /1 of 6 visible tiles loaded/);
    layers.render([rain, wind]);
    view.update(loading);
    t.mock.timers.tick(5000);
    assert.equal(overlay.hidden, true, "a reordering or new viewport cannot rearm a finished addition");
    view.remove();
    assert.equal(leafletMap.getContainer().children.length, 0);
});

test("fast tiles, empty views, errors and retries leave no delayed notice", t => {
    t.mock.timers.enable({apis: ["setTimeout", "Date"]});
    const {leaflet, leafletMap, calls} = createLeafletDouble();
    const view = addMapRenderStatus(leaflet, leafletMap, () => {});
    const overlay = leafletMap.getContainer().firstElementChild;
    const layer = {key: "climate", label: "Climate", added: true};
    for (const status of [
        {phase: "loading", total: 6, loaded: 1, failed: 0},
        {phase: "complete", total: 0, loaded: 0, failed: 0},
        {phase: "retrying", total: 1, loaded: 0, failed: 0},
        {phase: "idle", total: 0, loaded: 0, failed: 0},
    ]) {
        view.selectLayers([layer], false);
        t.mock.timers.tick(2999);
        view.update(status);
        t.mock.timers.tick(3000);
        assert.equal(overlay.hidden, true, status.phase);
    }
    view.selectLayers([layer], false);
    t.mock.timers.tick(3000);
    assert.equal(overlay.hidden, false);
    view.update({phase: "error", total: 0, loaded: 0, failed: 0, message: "Try later."});
    assert.equal(overlay.hidden, true);
    const corner = calls.controls[0].root;
    assert.equal(corner.hidden, false);
    assert.equal(corner.children[1].hidden, false, "retry stays available");
    view.remove();
});

test("hiding, replacing and clearing additions cancel the old wait", t => {
    t.mock.timers.enable({apis: ["setTimeout", "Date"]});
    const {leaflet, leafletMap} = createLeafletDouble();
    const view = addMapRenderStatus(leaflet, leafletMap, () => {});
    const overlay = leafletMap.getContainer().firstElementChild;
    const layers = new LeafletLayerSet(leafletMap, {update() {}, clear() {}}, {onSelection: view.selectLayers});
    const rain = {key: "rain", label: "Rainfall", visible: true, opacity: 1, descriptor: {layerName: "rain"}};
    const wind = {...rain, key: "wind", label: "Wind", descriptor: {layerName: "wind"}};
    layers.add(rain.key, {setOpacity() {}, setZIndex() {}}, rain);
    layers.render([rain]);
    t.mock.timers.tick(3000);
    assert.equal(overlay.hidden, false);
    layers.render([{...rain, visible: false}]);
    assert.equal(overlay.hidden, true);
    layers.render([rain]);
    t.mock.timers.tick(3000);
    assert.equal(overlay.hidden, true, "showing an existing layer is not an addition");
    layers.remove(rain.key);
    layers.add(wind.key, {setOpacity() {}, setZIndex() {}}, wind);
    layers.render([wind]);
    t.mock.timers.tick(2000);
    layers.remove(wind.key);
    layers.add(rain.key, {setOpacity() {}, setZIndex() {}}, rain);
    layers.render([rain]);
    t.mock.timers.tick(1000);
    assert.equal(overlay.hidden, true, "the replacement gets its own three seconds");
    t.mock.timers.tick(2000);
    assert.equal(overlay.hidden, false);
    layers.clear();
    assert.equal(overlay.hidden, true);
    view.selectLayers([{...rain, added: true}], false);
    view.remove();
    t.mock.timers.tick(3000);
    assert.equal(overlay.hidden, true, "removing the control cancels its timer");
});

test("on a map with annotations only the added grids can end the wait", t => {
    t.mock.timers.enable({apis: ["setTimeout", "Date"]});
    const {leaflet, leafletMap, calls} = createLeafletDouble();
    const view = addMapRenderStatus(leaflet, leafletMap, () => {});
    const overlay = leafletMap.getContainer().firstElementChild;
    view.selectLayers([
        {key: "old", label: "Terrain", added: false},
        {key: "a", label: "Rainfall", added: true},
        {key: "b", label: "Wind", added: true},
    ], true);
    const firstTile = {phase: "loading", total: 4, loaded: 1, failed: 0};
    view.update({phase: "idle", total: 0, loaded: 0, failed: 0});
    view.updateLayer("old", firstTile);
    view.update({...firstTile, total: 12});
    view.updateLayer("b", {phase: "complete", total: 0, loaded: 0, failed: 0});
    t.mock.timers.tick(3000);
    assert.equal(overlay.hidden, false);
    assert.equal(overlay.querySelector(".map-wait-caption").textContent, "Loading Rainfall");
    view.update({...firstTile, failed: 1});
    assert.equal(overlay.hidden, false, "an older grid can still report missing tiles");
    assert.equal(calls.controls[0].root.hidden, false, "retry stays available while the new layer loads");
    view.updateLayer("a", firstTile);
    assert.equal(overlay.hidden, true);
    view.remove();
});

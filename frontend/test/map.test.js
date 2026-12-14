import assert from "node:assert/strict";
import test from "node:test";
import { createLeafletDouble } from "../test-support/fake-basemap-leaflet.js";

import {
  createSingleWorldMap,
  formatSingleWorldPosition,
  getCatalogItemMapBounds,
  SINGLE_WORLD_BOUNDS,
} from "../src/map.js";

test("catalog bounds convert 2D and 3D axis order without mutating the Item", () => {
  for (const bbox of [[-123, 48, -122, 49], [-123, 48, -100, -122, 49, 500]]) {
    const item = { bbox }, before = structuredClone(item);
    assert.deepEqual(getCatalogItemMapBounds(item), [[48, -123], [49, -122]]);
    assert.deepEqual(item, before);
  }
});

test("catalog bounds retain points and global extents and fit crossing bounds in one world", () => {
  assert.deepEqual(getCatalogItemMapBounds({ bbox: [10, 20, 10, 20] }), [[20, 10], [20, 10]]);
  assert.deepEqual(getCatalogItemMapBounds({ bbox: [-180, -90, 180, 90] }), SINGLE_WORLD_BOUNDS);
  assert.deepEqual(getCatalogItemMapBounds({ bbox: [177, -20, -178, -16] }), [[-20, -180], [-16, 180]]);
});

test("missing and malformed catalog bounds never reach Leaflet", () => {
  assert.equal(getCatalogItemMapBounds(null), null);
  for (const bbox of [undefined, null, "0,0,1,1", [], [0, 0, 1], [0, 0, 1, 1, 2],
    [0, 0, 1, NaN], [0, 0, Infinity, 1], ["0", 0, 1, 1], [null, 0, 1, 1],
    [0, 10, 1, 5], [-181, 0, 1, 1], [0, 0, 181, 1], [0, -91, 1, 1],
    [0, 0, 1, 91], [0, 0, 100, 1, 1, 50]]) {
    assert.equal(getCatalogItemMapBounds({ bbox }), null, JSON.stringify(bbox));
  }
});

test("application map is bounded to one strict WGS 84 world", () => {
  const { calls, leaflet, leafletMap } = createLeafletDouble();
  const configuration = {
    basemap: {
      url: "https://tiles.example/{z}/{x}/{y}.png",
      attribution: "Example tiles",
    },
    initialView: { latitude: 20, longitude: -25, zoom: 2 },
  };

  assert.equal(createSingleWorldMap(leaflet, configuration), leafletMap);
  assert.equal(calls.attributionPrefix, false);
  assert.deepEqual([...leafletMap.attributions.keys()], ["Example tiles"]);
  assert.deepEqual(calls.map, {
    container: "map",
    options: {
      zoomControl: false,
      minZoom: 0,
      maxZoom: 22,
      maxBounds: SINGLE_WORLD_BOUNDS,
      maxBoundsViscosity: 1,
      worldCopyJump: false,
      updateWhenIdle: true,
      updateWhenZooming: false,
      wheelDebounceTime: 120,
    },
  });
  assert.deepEqual(calls.setView, {
    center: [20, -25],
    zoom: 2,
  });
  assert.equal(leafletMap.zoomControl, undefined);
});

test("basemap tile requests do not wrap into another world", () => {
  const { calls, leaflet, leafletMap } = createLeafletDouble();

  createSingleWorldMap(leaflet, {
    basemap: {
      url: "https://tiles.example/{z}/{x}/{y}.png",
      attribution: "Example tiles",
    },
    initialView: { latitude: 0, longitude: 0, zoom: 1 },
  });

  assert.deepEqual(calls.basemap, {
    url: "https://tiles.example/{z}/{x}/{y}.png",
    options: {
      attribution: "Example tiles",
      className: "eolab-basemap",
      pane: "eolab-basemap-pane",
      errorTileUrl:
        "data:image/svg+xml,%3Csvg xmlns=%22http://www.w3.org/2000/svg%22 " +
        "width=%221%22 height=%221%22/%3E",
      maxZoom: 22,
      maxNativeZoom: 17,
      noWrap: true,
      bounds: SINGLE_WORLD_BOUNDS,
    },
    map: leafletMap,
  });
});

test("map position text never presents coordinates outside one world", () => {
  assert.equal(
    formatSingleWorldPosition({ lat: 48.12345, lng: -122.98765 }),
    "48.123, -122.988",
  );
  assert.equal(
    formatSingleWorldPosition({ lat: 20, lng: -180 }),
    "20.000, -180.000",
  );
  assert.equal(
    formatSingleWorldPosition({ lat: 20, lng: 180 }),
    "20.000, 180.000",
  );
  assert.equal(
    formatSingleWorldPosition({ lat: 20, lng: -180.001 }),
    "Outside map bounds",
  );
  assert.equal(
    formatSingleWorldPosition({ lat: 20, lng: 180.001 }),
    "Outside map bounds",
  );
});

/** Build the application map through its public initialization boundary.
 * @return {Object} Leaflet test double with fine handlers installed.
 */
function fineZoomMap() {
  const result = createLeafletDouble();
  createSingleWorldMap(result.leaflet, {
    basemap: {url: "https://tiles.example/{z}/{x}/{y}.png", attribution: "Example"},
    initialView: {latitude: 20, longitude: -25, zoom: 2},
  });
  return result;
}

test("wheel modifiers use separate native batches and restore ordinary sensitivity", () => {
  const {leafletMap: map, calls} = fineZoomMap();
  const normal = {shiftKey: false, deltaMode: 0, deltaY: -100}, fine = {...normal, shiftKey: true};
  map.scrollWheelZoom._onWheelScroll(normal);
  map._animatingZoom = true;
  map.scrollWheelZoom._onWheelScroll(fine);
  assert.equal(calls.zoomTransitionsFinished, 1);
  assert.equal(map._animatingZoom, false);
  assert.deepEqual(calls.wheelBatches.map(({zoomSnap, wheelPxPerZoomLevel}) =>
    [zoomSnap, wheelPxPerZoomLevel]), [[1, 60]]);
  map.scrollWheelZoom._onWheelScroll(normal);
  assert.deepEqual(calls.wheelBatches.map(({zoomSnap, wheelPxPerZoomLevel}) =>
    [zoomSnap, wheelPxPerZoomLevel]), [[1, 60], [0.1, 600]]);
  map.scrollWheelZoom._performZoom();
  assert.equal(calls.wheelBatches[2].zoomSnap, 1);
  assert.equal(calls.wheelEvent, normal);
  assert.equal(map.options.zoomSnap, 0.1);
  assert.equal(map.options.wheelPxPerZoomLevel, 60);
  const horizontal = {shiftKey: false, deltaMode: 0, deltaX: 40, deltaY: 0};
  map.scrollWheelZoom._onWheelScroll(horizontal);
  assert.equal(calls.wheelEvent, normal, "a horizontal swipe must not queue a whole-level zoom");
});

test("small scrolls carry partial zoom steps only within the same gesture", context => {
  const {leafletMap: map, calls} = fineZoomMap();
  map.setZoomAround = context.mock.fn();
  const wheel = map.scrollWheelZoom;
  /** Finish one group of pixel movements at the map's wheel handler.
   * @param {number} timeStamp Time in milliseconds since the page opened.
   * @param {number} deltaY Vertical CSS pixels.
   * @param {boolean} [shiftKey] Whether fine zoom is active.
   * @return {void}
   */
  function scroll(timeStamp, deltaY, shiftKey = false) {
    wheel._onWheelScroll({timeStamp, deltaMode: 0, deltaY, shiftKey});
    wheel._performZoom();
  }
  scroll(0, -6);
  assert.equal(calls.wheelBatches, undefined, "a partial step must not trigger whole-level zoom");
  assert.equal(map.setZoomAround.mock.callCount(), 0);
  scroll(140, -4);
  assert.equal(map.setZoomAround.mock.calls[0].arguments[1], 2.1);
  scroll(280, -6);
  scroll(420, 10);
  assert.equal(map.setZoomAround.mock.calls[1].arguments[1], 1.9, "reversing discards the partial step");
  scroll(560, 9);
  scroll(1100, 1);
  scroll(1240, 99, true);
  scroll(1380, 9);
  wheel.disable();
  wheel.enable();
  scroll(1520, 1);
  assert.equal(map.setZoomAround.mock.callCount(), 2, "idle, Shift and disabling must clear partial steps");
});

test("focused-map keys retain fine and ordinary zoom", () => {
  const {leafletMap: map, calls} = fineZoomMap();
  const key = {shiftKey: true, keyCode: 187};
  map._animatingZoom = true;
  map.keyboard._onKeyDown(key);
  assert.equal(calls.zoomTransitionsFinished, 1);
  assert.deepEqual(calls.setZoom, {zoom: 2.1, options: {animate: false}});
  assert.equal(calls.stoppedEvent, key);
  for (const event of [{shiftKey: false, keyCode: 187},
    {shiftKey: true, keyCode: 37}, {shiftKey: true, ctrlKey: true, keyCode: 187}]) {
    map.keyboard._onKeyDown(event);
    assert.equal(calls.nativeKey, event);
  }
});

test("middle drag uses the map's native drag while a tool owns the primary button", () => {
  const {leaflet, leafletMap: map, document} = fineZoomMap();
  const container = map.getContainer();
  const starts = [], finishes = [];
  const draggable = {
    /** Accept mouse dragging. @return {void} */
    enable() { this.enabled = true; },
    /** Release mouse dragging. @return {void} */
    disable() { this.enabled = false; },
    /** Record the starting screen position. @param {MouseEvent} event Drag input. @return {void} */
    _onDown(event) {
      starts.push([event.clientX, event.clientY]);
      leaflet.Draggable._dragging = this;
    },
    /** Record how the drag ended. @param {boolean} cancelled Whether to skip inertia. @return {void} */
    finishDrag(cancelled) {
      finishes.push(cancelled);
      leaflet.Draggable._dragging = false;
    },
  };
  leaflet.Draggable = {};
  map.dragging._draggable = draggable;
  map.dragging.disable();

  /** Dispatch a mouse press at the map and report whether the browser keeps its default action.
   * @param {number} button Changed mouse button.
   * @param {number} buttons Pressed button mask.
   * @return {boolean} True when the default action is allowed.
   */
  function pressMapButton(button, buttons) {
    return container.dispatchEvent(Object.assign(new Event("mousedown", {cancelable: true}), {
      button, buttons, clientX: 230, clientY: 150,
    }));
  }
  assert.equal(pressMapButton(0, 1), true);
  assert.equal(pressMapButton(2, 2), true);
  assert.equal(pressMapButton(1, 5), true, "A second button must not start a middle-button pan");
  assert.deepEqual(starts, []);
  assert.equal(pressMapButton(1, 4), false, "Dragging the map must suppress browser autoscroll");
  assert.equal(pressMapButton(0, 5), false);
  document.defaultView.dispatchEvent(Object.assign(new Event("mouseup"), {button: 0}));
  assert.deepEqual(starts, [[230, 150]]);
  assert.deepEqual(finishes, []);
  assert.equal(map.dragging.enabled(), false);
  document.defaultView.dispatchEvent(Object.assign(new Event("mouseup"), {button: 1}));
  assert.deepEqual(finishes, [false]);
  assert.equal(draggable.enabled, false);

  map.dragging.enable();
  assert.equal(pressMapButton(1, 4), false);
  document.defaultView.dispatchEvent(new Event("blur"));
  assert.deepEqual(finishes, [false, true]);
  assert.equal(draggable.enabled, true, "Leave primary dragging available when the active tool permits it");
});

test("fit bounds retain whole-level snapping and disabling wheel discards queued work", context => {
  const {leafletMap: map, calls} = fineZoomMap();
  const bounds = [[10, 20], [30, 40]], padding = [12, 24];
  assert.equal(map.getBoundsZoom(bounds, true, padding), 3);
  assert.deepEqual(calls.fit, {bounds, inside: true, padding, snap: 1});
  assert.equal(map.options.zoomSnap, 0.1);
  context.mock.timers.enable({apis: ["setTimeout"]});
  map.scrollWheelZoom._timer = setTimeout(() => assert.fail("removed map zoomed"), 120);
  map.scrollWheelZoom._delta = 40;
  map.scrollWheelZoom._startTime = 1;
  map.scrollWheelZoom.disable();
  context.mock.timers.runAll();
  assert.equal(map.scrollWheelZoom._delta, 0);
  assert.equal(map.scrollWheelZoom._startTime, null);
  assert.equal(calls.wheelDetached, true);
});

test("fit and pan limits reserve the complete footprints of faded panels", () => {
  const { leaflet, calls } = createLeafletDouble();
  const workspace = {left: 0, top: 0, right: 350, bottom: 600};
  const inspection = {left: 900, top: 0, right: 1000, bottom: 600};
  const map = createSingleWorldMap(leaflet, {
    basemap: {url: "https://tiles.example/{z}/{x}/{y}.png", attribution: "Example"},
    initialView: {latitude: 0, longitude: 0, zoom: 2},
  }, undefined, [
    {style: {opacity: "0.4"}, getBoundingClientRect: () => workspace},
    {style: {opacity: "0"}, getBoundingClientRect: () => inspection},
  ]);
  const options = {paddingTopLeft: [10, 20], paddingBottomRight: [30, 40], maxZoom: 9};
  map.fitBounds(SINGLE_WORLD_BOUNDS, options);

  assert.equal(calls.fitView.maxZoom, 9);
  assert.equal(map.getContainer().style.getPropertyValue("--map-uncovered-inset"), "0px 100px 0px 350px");
  assert.ok(calls.fitView.paddingTopLeft.equals(leaflet.point(235, 20)));
  assert.ok(calls.fitView.paddingBottomRight.equals(leaflet.point(255, 40)));
  // The 550 px clear area is centered on the fitted location.
  assert.ok(calls.viewPixels.min.equals(leaflet.point(-275, -300)));
  assert.ok(calls.viewPixels.max.equals(leaflet.point(275, 300)));
  assert.deepEqual(calls.setView.center, {lat: 0, lng: -125});

  inspection.right = inspection.left;
  map.fitBounds(SINGLE_WORLD_BOUNDS, options);
  assert.equal(map.getContainer().style.getPropertyValue("--map-uncovered-inset"), "0px 0px 0px 350px");
  assert.ok(calls.fitView.paddingTopLeft.equals(leaflet.point(185, 20)));
  assert.ok(calls.fitView.paddingBottomRight.equals(leaflet.point(205, 40)));
});

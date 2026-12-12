import assert from "node:assert/strict";
import test from "node:test";
import {heatGrid, heatSelection, MAX_HEAT_BATCHES, planHeatTiles} from "../../src/heat-map/heat-map-tiles.js";

test("tile selections round trip at world edges, fractional zoom and the last zoom level", () => {
    for (const zoom of [0, 1, 8, 8.3, 22]) {
        const pixelSize = 2 * Math.PI * 6378137 / (256 * 2 ** zoom);
        for (const bounds of [
            {west: -180, east: -179.998, south: -85.0511, north: -85.051},
            {west: 179.98, east: 180, south: 85.05, north: 85.0511},
            {west: -0.000001, east: 0.000001, south: -0.000001, north: 0.000001},
        ]) {
            const grid = heatGrid({bounds, pixelSize});
            const selection = heatSelection(grid);
            assert.deepEqual(heatGrid(selection), grid);
            assert.equal(selection.pixelSize, pixelSize);
            assert.ok(selection.bounds.west >= -180 && selection.bounds.east <= 180);
            assert.ok(selection.bounds.south >= -85.051129 && selection.bounds.north <= 85.051129);
        }
    }
});

test("adjacent cached rows leave a single new column and ignore other resolutions", () => {
    const grid = {west: -2, east: 2, south: 1, north: 4, pixelSize: 5};
    const lower = {grid: {...grid, east: 1, north: 3}};
    const upper = {grid: {...grid, east: 1, south: 3}};
    const plan = planHeatTiles(grid, [lower, upper, {grid: {...grid, pixelSize: 2.5}}]);
    assert.deepEqual(plan.reuse, [lower, upper]);
    assert.deepEqual(plan.missing, [{...grid, west: 1}]);
});

test("diagonal pans and gaps never recalculate covered cells or leave holes", () => {
    const grid = {west: -3, east: 3, south: -3, north: 3, pixelSize: 10};
    const cache = [
        {grid: {...grid, west: -4, east: 0, south: 1, north: 4}},
        {grid: {...grid, west: 1, south: -1, north: 2}},
        {grid: {...grid, east: -2, north: -1}},
    ];
    const {reuse, missing} = planHeatTiles(grid, cache);
    assert.deepEqual(reuse, cache);
    for (let y = grid.south; y < grid.north; ++y) {
        for (let x = grid.west; x < grid.east; ++x) {
            const covering = [...cache.map(entry => entry.grid), ...missing].filter(area =>
                area.west <= x && x < area.east && area.south <= y && y < area.north);
            assert.equal(covering.length, 1, `block ${x},${y}`);
        }
    }
});

test("a fragmented map is compacted before the layer budget is exceeded", () => {
    const grid = {west: 0, east: 2 * MAX_HEAT_BATCHES, south: 0, north: 2, pixelSize: 4};
    const cache = Array.from({length: MAX_HEAT_BATCHES}, (_, i) => ({grid: {...grid, west: 2 * i, east: 2 * i + 1}}));
    assert.deepEqual(planHeatTiles(grid, cache), {reuse: [], missing: [grid], compact: true});
});

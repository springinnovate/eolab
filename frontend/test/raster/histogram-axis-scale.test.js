import assert from "node:assert/strict";
import test from "node:test";
import { createHistogramAxis } from "../../src/raster/histogram-axis-scale.js";

const distribution = { edges: [-1, 0, 1, 2, 3], counts: [0, 1, 3, 6], total: 20 };

test("linear and log heights use the entire sample when only some pixels are in the zoom window", () => {
    const frequency = {...distribution, frequency: true};
    const linear = createHistogramAxis(frequency);
    assert.equal(linear.minimum, 0);
    assert.equal(linear.maximum, 30);
    assert.equal(linear.position(15), 0.5);
    const log = createHistogramAxis(frequency, "log");
    assert.equal(log.minimum, 0.5);
    assert.equal(log.maximum, 30);
    assert.ok(Math.abs(log.valueAt(log.position(5)) - 5) < 1e-10);
    assert.equal(log.position(0), -Infinity);
});

test("value intervals retain empty bins and signed values at their original positions", () => {
    const axis = createHistogramAxis(distribution);
    assert.equal(axis.minimum, -1);
    assert.equal(axis.maximum, 3);
    assert.deepEqual(axis.interval(-1, 0), [0, 0.25]);
    assert.equal(axis.interval(3, 4), null);
    assert.throws(() => createHistogramAxis({...distribution, total: 0}), RangeError);
    assert.throws(() => createHistogramAxis({...distribution, frequency: true, counts: [0, 0, 0, 0]}), RangeError);
    assert.throws(() => createHistogramAxis({...distribution, edges: [2, 2]}), RangeError);
});

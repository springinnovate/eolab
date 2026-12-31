import assert from "node:assert/strict";
import test from "node:test";
import {MapToolDirectory} from "../src/map-tool-directory.js";

test("only installed, enabled commands can be followed, even after the user changes the map", async () => {
    const measure = {dataset:{mapTool:"measure"}, isConnected:true, className:"outside-search"};
    const point = {dataset:{mapTool:"point",taskMode:"pixel"}, isConnected:true};
    const missing = {dataset:{mapTool:"local-only"}, isConnected:true};
    const root = {querySelectorAll:() => [measure,point,missing]};
    let enabled = true, reads = 0;
    const directory = new MapToolDirectory(root, () => enabled, async (url, options) => {
        assert.equal(url, "/api/tools?kind=browser");
        assert.equal(options.cache, "no-store");
        reads++;
        return Response.json({tools:[
            {id:"point", name:"Read here"},
            {id:"measure", name:"Distance", direct:true, instruction:"Choose two points."},
            {id:"server-only", name:"Other"},
        ]});
    });
    assert.deepEqual(directory.availableIds(), []);
    await directory.load(new AbortController().signal);
    await directory.load(new AbortController().signal);
    assert.equal(reads, 1);
    assert.deepEqual(directory.availableIds(), ["point","measure"]);
    assert.equal(directory.get("point").direct, true);
    assert.equal(directory.get("measure").direct, false);
    assert.equal(directory.get("measure").instruction, "Choose two points.");
    assert.equal(directory.command("measure"), measure);
    assert.equal(directory.command("server-only"), undefined);
    assert.equal(directory.command("local-only"), undefined);
    point.disabled = true;
    measure.hidden = true;
    assert.deepEqual(directory.availableIds(), []);
    assert.equal(directory.command("measure"), undefined);
    assert.equal(directory.get("measure").name, "Distance");
    measure.hidden = false;
    enabled = false;
    assert.equal(directory.command("measure"), undefined);
    enabled = true;
    assert.equal(directory.command("measure"), measure);
    measure.isConnected = false;
    assert.equal(directory.command("measure"), undefined);
});

test("failed and superseded reads leave no commands and allow a fresh lookup", async () => {
    const root = {querySelectorAll:() => [{dataset:{mapTool:"measure"}, isConnected:true}]};
    const old = Promise.withResolvers();
    const responses = [new Response(null, {status:503}), old.promise,
        Response.json({tools:[{id:"measure", name:"Measure area"}]})];
    const directory = new MapToolDirectory(root, () => true, async () => responses.shift());
    await assert.rejects(directory.load(new AbortController().signal), /load map tools/);
    assert.deepEqual(directory.availableIds(), []);
    const cancelled = new AbortController();
    const late = directory.load(cancelled.signal);
    cancelled.abort();
    await directory.load(new AbortController().signal);
    old.resolve(Response.json({tools:[{id:"measure", name:"Old action"}]}));
    await assert.rejects(late, {name:"AbortError"});
    assert.equal(directory.get("measure").name, "Measure area");
});

test("the default browser transport uses the window as its receiver", async t => {
    t.mock.method(globalThis, "fetch", async function () {
        assert.equal(this, globalThis);
        return Response.json({tools:[]});
    });
    const directory = new MapToolDirectory({querySelectorAll:() => []}, () => true);
    await directory.load(new AbortController().signal);
});

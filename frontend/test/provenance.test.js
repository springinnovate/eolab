import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {CatalogMapActions} from "../src/catalog-map-actions.js";
import {buildCatalogResultPresentation} from "../src/catalog-result-presentation.js";
import {createSourceDatasets, datasetViewRestriction, loadSourceDatasets} from "../src/provenance.js";
import {FakeRasterControlDocument} from "../test-support/raster/fake-controls-document.js";

/** Connect the actual browser commands to a controlled map and Catalog.
 * @param {Object} dependencies Map state, Catalog actions and inspector controls.
 * @return {import("../src/provenance.js").SourceDatasetActions} Composed source commands.
 */
function sourceCommands(dependencies) {
    const source = readFileSync(new URL("../src/main.js", import.meta.url), "utf8");
    const start = source.indexOf("    const catalogAvailable =");
    const end = source.indexOf("    /** Resolve an input by", start);
    const bindings = {isSharedViewer: true, MOUNTED_DATASET_TYPES: new Map(), buildCatalogResultPresentation,
        datasetViewRestriction, ...dependencies};
    return new Function(...Object.keys(bindings), source.slice(start, end) + "return sourceActions;")(...Object.values(bindings));
}

test("sources use collection and item, preserve focus while adding and reveal a hidden view without toggling it", async () => {
    const doc = new FakeRasterControlDocument();
    const datasets = await loadSourceDatasets([["eolab-mounted-geotiffs", "rain"], ["eolab-mounted-vectors", "rain"]],
        async ({collectionId, itemId}) => ({collection: collectionId, id: itemId, properties: {title: "Rain"}}));
    const [raster, vector] = datasets.values();
    const retained = new Map([[vector, {key: "hidden-vector", visible: false}]]);
    const publication = Promise.withResolvers();
    const events = [];
    const visitorAvailability = {catalog: true, mapContents: true};
    const catalogMapActions = new CatalogMapActions({
        getBounds: () => null, allowRemoval: false,
        prepare: async item => item, onPrepared() {}, onChange: () => view.refresh(),
        show: async item => {
            events.push(item.collection);
            await publication.promise;
            retained.set(item, {key: "added-raster", visible: true});
            publishLayers();
            return {};
        },
        remove: () => assert.fail("No provenance command removes a layer"),
    });
    /** Publish the latest layer snapshots as composition does. @return {void} */
    const publishLayers = () => catalogMapActions.setLayers(Array.from(retained, ([item, layer]) => ({item, ...layer})));
    publishLayers();
    const commands = sourceCommands({visitorAvailability, catalogMapActions,
        catalogPaneControls: {isShowingMapLayer: () => true, showResults: () => events.push("back")},
        revealCatalogLayer: key => events.push(key), dataSources: {open: name => events.push(name)},
        selectCatalogItem: item => events.push(item)});
    const view = createSourceDatasets(doc, datasets, commands);
    const [title, add, , reveal] = view.element.querySelectorAll("button");
    assert.match(add.getAttribute("aria-label"), /Rain · eolab-mounted-geotiffs/);
    assert.equal(reveal.textContent, "On map");
    title.click();
    assert.deepEqual(events, ["catalog", raster]);
    add.focus();
    add.click();
    add.click();
    assert.equal(add.textContent, "Adding…");
    assert.equal(add.getAttribute("aria-busy"), "true");
    publication.resolve();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(doc.activeElement, add);
    assert.equal(add.textContent, "On map");
    reveal.click();
    assert.deepEqual(events.slice(2), [raster.collection, "back", "hidden-vector"]);
    assert.equal(retained.get(vector).visible, false);
    retained.delete(raster);
    publishLayers();
    view.refresh();
    assert.equal(add.textContent, "Add to map");
    visitorAvailability.mapContents = false;
    view.refresh();
    assert.equal(reveal.getAttribute("aria-disabled"), "true");
    reveal.click();
    assert.equal(events.length, 5);
    visitorAvailability.catalog = false;
    view.refresh();
    assert.ok(title.disabled && add.hidden && reveal.hidden);
});

test("a restricted or unavailable source cannot hide the other sources or offer to add it", async () => {
    const datasets = await loadSourceDatasets([["weather", "missing"], ["weather", "rain"], ["weather", "wind"]],
        async ({collectionId, itemId}) => {
            if (itemId === "missing") throw new Error("Unavailable");
            return {collection: collectionId, id: itemId, properties: {title: itemId,
                "eolab:license-access": {view: "key_required", allowed: {view: itemId !== "rain"}}}};
        });
    const view = createSourceDatasets(new FakeRasterControlDocument(), datasets, {
        action: () => "add", available: () => true, describe: buildCatalogResultPresentation,
        add: async () => { throw new Error("Try again later."); },
    });
    const [unavailable, denied, permitted] = view.element.querySelectorAll("p");
    const [, missing, , rain, , wind] = view.element.querySelectorAll("button");
    assert.ok(missing.hidden && rain.hidden && !wind.hidden);
    assert.match(unavailable.textContent, /unavailable/);
    assert.match(denied.textContent, /access key/);
    wind.click();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(permitted.textContent, "Try again later.");
    assert.equal(wind.textContent, "Add to map");
});

import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { LeafletLayerSet } from "../../src/map-layers/leaflet-layer-set.js";

import { getCatalogItemKey } from "../../src/catalog-item-identity.js";
import { CatalogAnalysisAccess } from "../../src/catalog-access-client.js";
import { CatalogVisualizationCoordinator } from "../../src/catalog-visualization.js";
import { EMPTY_VECTOR_FILTER } from "../../src/vector/filter.js";
import { createVectorMapLayerAdapter } from "../../src/vector/map-layer-adapter.js";
import { makeFieldFormatTemplate, parseFieldFormatCsv } from "../../src/vector/field-format-csv.js";
import { MapLayerController } from "../../src/map-layers/controller.js";
import { MapLayerStackView } from "../../src/map-layers/layer-stack-view.js";
import { SummaryControlDocument } from "../../test-support/processing/summary-document.js";

test("tile recovery updates and clears warnings without republishing layers or restarting rendering", async () => {
    let changes = 0;
    const view = createView();
    const controller = new MapLayerController({ leafletMap: createMap(), view, onLayersChange: () => changes++ });
    const item = catalogItem("first"), key = getCatalogItemKey(item);
    await controller.show(item, createAdapter("Vector"));
    const before = changes;
    controller.leafletLayers.hasTileRecovery = candidate => candidate === key;
    controller.getLeafletLayer(key).onTileError();
    assert.equal(view.layers[0].error, null, "recoverable errors do not create a sticky warning");
    controller.leafletLayers.render = () => { throw new Error("Tile feedback must not restart rendering"); };
    controller.updateTileStatus(key, { phase: "incomplete", total: 3, loaded: 2, failed: 1 });
    assert.match(view.layers[0].error, /1 map tile.*Retry missing tiles/);
    controller.updateTileStatus(key, { phase: "complete", total: 3, loaded: 3, failed: 0 });
    assert.equal(view.layers[0].error, null);
    controller.updateTileStatus("removed", { phase: "incomplete", total: 1, loaded: 0, failed: 1 });
    assert.equal(changes, before);
    controller.leafletLayers.render = () => {};
    controller.destroy();
});

for (const retryFails of [false, true]) {
    test(`2D layer warning ${retryFails ? "stays when the retry still misses a tile" : "clears after a successful retry"}`, async t => {
        const map = Object.assign(new EventEmitter(), createMap(), {
            getZoom: () => 1,
            getPixelBounds: () => ({min: {x: 0, y: 0}, max: {x: 512, y: 256}}),
        });
        const view = createView();
        const leafletLayers = new LeafletLayerSet(map, {update() {}, clear() {}}, {
            onStatus() {},
            onLayerStatus: (key, status) => controller.updateTileStatus(key, status),
        });
        const controller = new MapLayerController({leafletMap: map, view, leafletLayers});
        t.after(() => controller.destroy());
        const adapter = createAdapter("Raster");
        const {createLayer} = adapter;
        adapter.createLayer = (record, onTileError) => {
            const grid = Object.assign(new EventEmitter(), createLayer(record, onTileError), {
                loading: true, redraws: 0,
                isLoading: () => grid.loading,
                getTileSize: () => ({x: 256, y: 256}),
                redraw() { grid.loading = true; grid.redraws++; },
            });
            grid.once("tileerror", onTileError);
            grid.on("load", () => { grid.loading = false; });
            return grid;
        };
        const x = catalogItem("future"), y = catalogItem("historical");
        await controller.show(x, adapter);
        await controller.show(y, adapter);
        controller.setIndividualRendering([getCatalogItemKey(x), getCatalogItemKey(y)]);
        const xGrid = controller.getLeafletLayer(getCatalogItemKey(x));
        const yGrid = controller.getLeafletLayer(getCatalogItemKey(y));
        /** Read the warning shown for the historical layer. @return {string|null} Current row error. */
        const warning = () => view.layers.find(layer => layer.item === y).error;
        const coords = {x: 0, y: 0, z: 1};
        const right = {tile: {}, coords: {...coords, x: 1}};
        // Both axes need the first retry. The last grid to finish always recovers.
        for (const grid of [yGrid, xGrid]) {
            grid.left = {tile: {}, coords};
            grid.emit("tileloadstart", grid.left);
            grid.emit("tileerror", grid.left);
            grid.emit("load");
        }
        await Promise.resolve();
        for (const grid of [yGrid, xGrid]) {
            assert.equal(grid.redraws, 1);
            grid.emit("tileunload", grid.left);
            grid.left = {tile: {}, coords};
            grid.emit("tileloadstart", grid.left);
        }
        assert.equal(warning(), adapter.tileErrorMessage);
        yGrid.emit("tileloadstart", right);
        await Promise.resolve();
        assert.equal(warning(), adapter.tileErrorMessage, "starting the retry has not filled the gap");
        yGrid.emit(retryFails ? "tileerror" : "tileload", yGrid.left);
        yGrid.emit("tileload", right);
        yGrid.emit("load"); // Leaflet also ends an unsuccessful batch with load.
        xGrid.emit("tileload", xGrid.left);
        xGrid.emit("load");
        await Promise.resolve();
        assert.equal(warning(), retryFails ? adapter.tileErrorMessage : null);
        assert.equal(view.layers.find(layer => layer.item === x).error, null, "the other grid recovered");
        if (retryFails) return;

        // The same grid stays attached when the user pans after the comparison appears.
        yGrid.emit("tileunload", yGrid.left);
        const missing = {tile: {}, coords};
        yGrid.emit("tileloadstart", missing);
        yGrid.emit("tileerror", missing);
        yGrid.emit("load");
        await Promise.resolve();
        assert.equal(warning(), adapter.tileErrorMessage, "a later failure still reaches this row");
        yGrid.emit("tileunload", missing);
        await Promise.resolve();
        assert.equal(warning(), null, "the failed image left the view");
    });
}

test("initial opacity applies on first display and leaves retained and saved views alone", async () => {
    const controller = new MapLayerController({leafletMap: createMap(), view: createView()});
    const item = catalogItem("sites"), key = getCatalogItemKey(item);
    const adapter = createAdapter("Vector", async () => ({initialOpacity: 0}));
    try {
        await controller.show(item, adapter);
        assert.equal(controller.getRecord(key).entry.opacity, 0);
        assert.equal(controller.getLeafletLayer(key).opacity, 0);
        controller.setOpacity(key, 0.7);
        await controller.show(item, adapter);
        assert.equal(controller.getRecord(key).entry.opacity, 0.7);
        const saved = await controller.stage(item, adapter, { key: "saved", opacity: 0.6 });
        assert.equal(saved.record.entry.opacity, 0.6);
    } finally {
        controller.destroy();
    }
});

test("a group addition owns only a new view and a canceled publication cannot join the map", async t => {
    const controller = new MapLayerController({leafletMap:createMap(), view:createView()});
    t.after(() => controller.destroy());
    const item = catalogItem("sites"), key = getCatalogItemKey(item);
    const adapter = createAdapter("Vector", async () => ({initialOpacity:0.7}));
    const cancel = new AbortController();
    const entries = [];
    const addition = {opacity:0.5, signal:cancel.signal, onAdded:entry => entries.push(entry)};
    await controller.show(item, adapter, addition);
    assert.equal(entries[0], controller.getRecord(key).entry);
    assert.equal(controller.getLeafletLayer(key).opacity, 0.5);
    assert.equal(controller.getRecord(key).entry.visible, true);
    controller.setVisible(key, false);
    controller.setOpacity(key, 0.9);
    await controller.show(item, adapter, addition);
    assert.equal(controller.getRecord(key).entry.opacity, 0.9);
    assert.equal(controller.getRecord(key).entry.visible, false);
    controller.removeKey(key);
    const pending = controller.show(item, adapter, addition);
    cancel.abort();
    assert.equal(await pending, null);
    assert.equal(controller.getRecord(key), null);
    await controller.show(item, adapter);
    assert.notEqual(controller.getRecord(key).entry, entries[0]);
    assert.equal(entries.length, 1);
});

test("only new catalog views copy inspector defaults and prefill the import template", async () => {
    const controller = new MapLayerController({leafletMap: createMap(), view: createView()});
    const item = {...catalogItem("parcels"), properties: {
        "eolab:field_formats": {price: {displayName: "Parcel price", format: "currency", currency: "USD"}},
    }};
    const adapter = createAdapter("Vector");
    adapter.initialFieldFormats = createVectorMapLayerAdapter({onTileError() {}}).initialFieldFormats;
    try {
        await controller.show(item, adapter);
        const record = controller.getRecord(getCatalogItemKey(item));
        const csv = makeFieldFormatTemplate(["price"], record.fieldFormats);
        assert.deepEqual(parseFieldFormatCsv(csv, ["price"], ["price"]), item.properties["eolab:field_formats"]);
        item.properties["eolab:field_formats"].price.displayName = "Revised price";
        assert.equal(record.fieldFormats.price.displayName, "Parcel price");

        record.fieldFormats = {};
        await controller.show(item, adapter);
        assert.deepEqual(record.fieldFormats, {});
        const restored = await controller.stage(item, adapter, {key: "saved-empty"});
        assert.equal(restored.record.fieldFormats, undefined);
        controller.remove(item);
        await controller.show(item, adapter);
        assert.equal(controller.getRecord(getCatalogItemKey(item)).fieldFormats.price.displayName, "Revised price");
    } finally {
        controller.destroy();
    }
});

test("custom names change presentation and sorting without changing source or renderer identity", async () => {
    const view = createView();
    let publications = 0;
    const adapter = createAdapter("Raster", async item => { publications++; return { id: item.id }; });
    const controller = new MapLayerController({ leafletMap: createMap(), view });
    const item = catalogItem("first");
    await controller.show(item, adapter);
    await controller.show(catalogItem("second"), adapter);
    const key = getCatalogItemKey(item), record = controller.getRecord(key);
    const source = structuredClone(item), renderer = controller.getLeafletLayer(key), state = record.state;
    controller.renameLayer(key, "  <b>Protected areas</b>  ");
    assert.equal(record.entry.label, "<b>Protected areas</b>");
    assert.equal(record.entry.customName, "<b>Protected areas</b>");
    assert.equal(record.entry.isCustom, false, "a name or appearance change does not create a custom layer");
    assert.equal(controller.snapshots().find(layer => layer.key === key).sourceName, "Raster first");
    controller.sortLayers("name-ascending");
    assert.equal(controller.snapshots()[0].key, key);
    assert.deepEqual(item, source);
    assert.equal(record.state, state);
    assert.equal(controller.getLeafletLayer(key), renderer);
    assert.equal(publications, 2);
    for (const invalid of [" ", "x".repeat(161), 12]) assert.throws(() => controller.renameLayer(key, invalid), /1 to 160/);
    assert.equal(record.entry.label, "<b>Protected areas</b>");
    controller.renameLayer(key, null);
    assert.equal(record.entry.label, "Raster first");
    assert.equal(record.entry.customName, null);
    controller.destroy();
});

test("staged custom names survive attachment and removal Undo snapshots", async () => {
    const view = createView(), adapter = createAdapter("Vector");
    adapter.exportSavedState = () => ({ kind: "vector", definition: {} });
    const controller = new MapLayerController({ leafletMap: createMap(), view });
    const staged = await controller.stage(catalogItem("boundaries"), adapter, { customName: "Countries" });
    controller.commitStaged([staged]);
    const key = staged.key;
    assert.equal(controller.getRecord(key).entry.customName, "Countries");
    controller.removeWithUndo(key);
    const [removal] = controller.removals;
    assert.equal(removal.snapshot.customName, "Countries");
    const restored = await controller.stage(catalogItem("boundaries"), adapter, removal.snapshot);
    controller.restoreStagedLayer(restored, 0);
    assert.equal(controller.snapshots()[0].label, "Countries");
    assert.equal(controller.snapshots()[0].customName, "Countries");
    controller.renameLayer(key, null);
    assert.equal(controller.snapshots()[0].label, "Vector boundaries");
    controller.destroy();
});

test("local views stay detached until the ordinary staged commit and retain owner presentation", () => {
    for (const batch of [false, true]) {
        const map = createMap(), view = createView();
        const controller = new MapLayerController({leafletMap: map, view});
        const adapter = createAdapter("Local");
        adapter.snapshot = () => ({datasetKind: "annotation"});
        let additions = 0;
        adapter.added = () => { additions++; };
        const source = {key: "local:drawing", label: "Source", sourceName: "Source", customName: "Parcels",
            visible: false, opacity: 0.4, isCustom: true, group: {id: "local:group", label: "Drawings"}, canAddView: true};
        const staged = controller.stageLocal(source, adapter);
        assert.equal(controller.getRecord(source.key), null);
        assert.equal(view.layers.length, 0);
        assert.equal(map.attached.size, 0);
        assert.equal(additions, 0);
        if (batch) controller.commitStaged([staged], {fitToBounds: false});
        else controller.restoreStagedLayer(staged, 0);
        assert.equal(additions, 1);
        assert.equal(map.attached.size, 0, "hidden local views stay hidden after commit");
        const record = controller.getRecord(source.key);
        assert.equal(record.entry.label, "Parcels");
        assert.equal(record.entry.sourceName, "Source");
        assert.equal(record.entry.opacity, 0.4);
        assert.equal(record.entry.isCustom, true);
        assert.deepEqual(record.entry.group, source.group);
        assert.equal(record.canAddView, true);
        assert.throws(() => controller.commitStaged([staged]), /duplicated/);
        assert.equal(controller.getRecord(source.key), record);
        controller.destroy();
    }
});

test("Catalog removal targets follow live names and topmost source matches, including hidden views", async () => {
    const item = catalogItem("rain"), adapter = createAdapter("Raster"), updates = [];
    let controller;
    controller = new MapLayerController({leafletMap: createMap(), view: createView(),
        onLayersChange: () => updates.push(controller?.removalTarget(item) ?? null)});
    try {
        assert.equal(controller.removalTarget(item), null);
        const top = await controller.stage(item, adapter, {key: "local:view:top", customName: "Dry season"});
        const bottom = await controller.stage(item, adapter, {key: "local:view:bottom", customName: "Wet season"});
        const unrelated = await controller.stage({...item, collection: "other"}, adapter);
        controller.commitStaged([unrelated, top, bottom]);
        assert.deepEqual(controller.removalTarget(item), {key: top.key, label: "Dry season", count: 2});
        controller.renameLayer(bottom.key, "Annual rainfall");
        controller.reorder(bottom.key, 0);
        controller.setVisible(bottom.key, false);
        const target = {key: bottom.key, label: "Annual rainfall", count: 2};
        assert.deepEqual(updates.at(-1), target, "the existing layers-change callback exposes the latest Catalog target");
        assert.equal(controller.findLayerKey(item), target.key);
        controller.remove(item);
        assert.equal(controller.getRecord(bottom.key), null);
        assert.deepEqual(controller.removalTarget(item), {key: top.key, label: "Dry season", count: 1});
        controller.remove(item);
        assert.equal(controller.removalTarget(item), null);
        assert.ok(controller.getRecord(unrelated.key), "matching uses collection as well as Item ID");
    } finally { controller.destroy(); }
});

test("a saved local source replaces the duplicate at its existing key, order and presentation", async () => {
    const map = createMap(), view = createView();
    const controller = new MapLayerController({leafletMap: map, view});
    const adapter = createAdapter("Vector");
    const describe = adapter.renderDescriptor;
    adapter.renderDescriptor = record => describe({
        ...record, entry: {...record.entry, item: record.entry.item ?? record.publication},
    });
    const item = catalogItem("watersheds");
    const key = getCatalogItemKey(item), copyKey = "local:view:duplicate";
    await controller.show(item, adapter);
    const copy = await controller.stage(item, adapter, {key: copyKey, isCustom: true, customName: "Project area", opacity: 0.42});
    controller.restoreStagedLayer(copy, 1);
    controller.setLegendIncluded(copyKey, false);
    const before = controller.getRecord(copyKey);
    const fieldFormats = Object.freeze({area_ha: Object.freeze({displayName: "Habitat area", format: "number", unit: "ha"})});
    before.fieldFormats = fieldFormats;
    before.filterViewId = "watershed-comparison";
    const original = controller.getRecord(key);
    const staged = controller.stageLocal({
        key: copyKey, label: "Saved watershed", sourceName: "Saved watershed",
        publication: {id: "saved-copy"}, canAddView: true, isDuplicate: true,
    }, adapter, before);
    assert.equal(controller.getRecord(copyKey), before, "preparation keeps the old source current");
    assert.equal(controller.replaceStagedLayer(before, staged), true);
    assert.deepEqual(view.layers.map(layer => layer.key), [key, copyKey]);
    assert.equal(controller.getRecord(key), original);
    assert.equal(controller.findLayerKey(item), key, "Catalog membership follows the surviving Catalog view");
    assert.equal(controller.getRecord(copyKey).publication.id, "saved-copy");
    assert.equal(controller.getLeafletLayer(copyKey).opacity, 0.42);
    assert.equal(view.layers[1].label, "Project area");
    assert.equal(view.layers[1].legendIncluded, false);
    assert.equal(controller.getRecord(copyKey).isDuplicate, true);
    assert.deepEqual(controller.getRecord(copyKey).fieldFormats, fieldFormats);
    assert.equal(controller.getRecord(copyKey).filterViewId, "watershed-comparison");
    assert.equal(controller.replaceStagedLayer(before, staged), false);
    controller.destroy();
});

/** Create a Catalog Item with the identity required by the layer boundary. */
function catalogItem(id) {
    return { collection: "observations", id };
}

/** Create an inspectable semantic view adapter. */
function createView() {
    return {
        handlers: null,
        layers: [],
        activeKey: null,
        status: "",
        announcement: "",
        bind(handlers) {
            this.handlers = handlers;
        },
        unbind() {
            this.handlers = null;
        },
        render(layers, activeKey) {
            this.layers = layers;
            this.activeKey = activeKey;
        },
        setStatus(status) {
            this.status = status;
            this.announcement = status;
        },
        announceStatus(status) {
            this.status = "";
            this.announcement = status;
        },
    };
}

/** Create an inspectable Leaflet-compatible map. */
function createMap() {
    return {
        attached: new Set(),
        removeLayer(layer) {
            this.attached.delete(layer);
        },
    };
}

/** Create an independently owned map-layer adapter. */
function createAdapter(owner, publish = async (item) => ({ id: item.id })) {
    const events = [];
    return {
        events,
        label: (item) => `${owner} ${item.id}`,
        publish,
        createState: ({ item }) => ({ owner, item }),
        renderDescriptor: (record) => ({
            layerName: `eolab:${record.entry.item.id}`,
            styleName: `${owner}-style`,
            styleDefinition: { owner },
        }),
        createLayer: (record, onTileError) => ({
            record,
            onTileError,
            addTo(targetMap) {
                targetMap.attached.add(this);
                return this;
            },
            setOpacity(opacity) {
                this.opacity = opacity;
            },
            setZIndex(zIndex) {
                this.zIndex = zIndex;
            },
        }),
        snapshot: (record) => ({
            legend: {
                kind: "gradient",
                gradient: "linear-gradient(#000000, #ffffff)",
                description: `${record.state.owner} test gradient`,
                labels: [0, 0.5, 1],
            },
        }),
        deactivate: (record, next) =>
            events.push(["deactivate", record.entry.key, next.entry.key]),
        activate: (record) => events.push(["activate", record.entry.key]),
        visibilityChanged: (record, visible) =>
            events.push(["visibility", record.entry.key, visible]),
        orderChanged: (record) =>
            events.push(["order", record.entry.key]),
        tileErrorMessage: `${owner} tiles unavailable`,
    };
}

test("adding a licensed Catalog area retains its WMS polygons and reuses only its matching view", async t => {
    const map = createMap(), view = createView();
    const layers = new MapLayerController({leafletMap: map, view});
    t.after(() => layers.destroy());
    const fullBounds = [12, -24, 31, -12], northBounds = [17, -19, 21, -16];
    const item = {collection: "eolab-mounted-vectors", id: "kaza", properties: {
        title: "KAZA", "eolab:vector_source": {asset_key: "data", layer_name: "aoi"},
        "table:columns": [{name: "region", type: "str"}],
        "eolab:vector_rendering": {policy: "vector-v1", eligible: true, geometry_kind: "polygon", reader_contract: "geoserver-3.0.1-geotools-35.1-vector-v1"},
    }};
    const selection = {collectionId: item.collection, itemId: item.id, assetKey: "data", layerName: "aoi", filter: EMPTY_VECTOR_FILTER};
    const filter = {...EMPTY_VECTOR_FILTER, rules: [{field: "region", operator: "eq", value: "North"}]};
    const north = {...selection, filter};
    const requests = [];
    let allowViewing = true, denyFilter = false;
    t.mock.method(globalThis, "fetch", async (url, options) => {
        requests.push(url);
        if (url !== "/api/vector-rendering/layers" || !allowViewing) return Response.json({detail: "Viewing requires access."}, {status: 403});
        assert.deepEqual(JSON.parse(options.body), {collectionId: item.collection, itemId: item.id});
        return Response.json({bbox: fullBounds, layerName: "eolab:kaza", geometryKind: "polygon",
            styleName: "vector-polygon", style: {geometryKind: "polygon", fillColor: "#2b83ba", fillOpacity: 0.5,
                strokeColor: "#000000", strokeOpacity: 1, strokeWidth: 2, pointSize: null, categorical: null, graduated: null, label: null}});
    });
    const leaflet = {tileLayer: {wms(_url, parameters) { return {
        parameters, addTo(target) {target.attached.add(this); return this;}, setZIndex() {}, setOpacity() {}, on() {}, once() {},
        setParams(changes) { Object.assign(this.parameters, changes); },
    }; }}};
    const styles = [];
    let rejectDefault = false;
    const adapter = createVectorMapLayerAdapter({leaflet, leafletMap: map, wmsUrl: "/wms", fitToBounds: false, onTileError() {},
        style: async (_source, style) => {
            styles.push(style.fillColor);
            if (style.fillColor === "#000001") throw new Error("Style unavailable.");
            if (rejectDefault) throw new Error("Default unavailable.");
            return {styleName: "vector-polygon", style};
        },
        filter: async (_source, requested) => {
            assert.deepEqual(requested, filter);
            if (denyFilter) throw new Error("Filter publication unavailable.");
            return {layerName: "eolab:kaza-north", count: {matched: 1, total: 2, complete: true}};
        },
    });
    const catalog = new CatalogVisualizationCoordinator({}, layers, adapter);
    const signal = new AbortController().signal;
    const extent = async (source, requested) => { assert.deepEqual(requested, filter); assert.equal(source.itemId, item.id);
        return {matched: 1, bbox: northBounds}; };
    assert.deepEqual(await catalog.showVectorSelection(item, selection, signal, extent), fullBounds);
    const [whole] = layers.retainedRecords;
    assert.equal(whole.entry.label, "KAZA — aoi");
    assert.equal([...map.attached][0].parameters.layers, "eolab:kaza");
    layers.setVisible(whole.entry.key, false);
    await catalog.showVectorSelection(item, selection, signal, extent);
    assert.deepEqual(requests, ["/api/vector-rendering/layers"]);
    assert.equal(map.attached.size, 1);
    assert.equal(whole.entry.visible, true);

    denyFilter = true;
    await assert.rejects(catalog.showVectorSelection(item, north, signal, extent), /Filter publication unavailable/);
    assert.equal(layers.snapshots().length, 1);
    denyFilter = false;
    assert.deepEqual(await catalog.showVectorSelection(item, north, signal, extent), northBounds);
    assert.deepEqual([...map.attached].map(layer => layer.parameters.layers).sort(), ["eolab:kaza", "eolab:kaza-north"].sort());
    const [filtered] = layers.retainedRecords;
    assert.deepEqual(adapter.exportFilterState(filtered), filter);
    assert.deepEqual(adapter.exportFilterState(whole), EMPTY_VECTOR_FILTER);
    await catalog.showVectorSelection(item, north, signal, extent);
    assert.equal(layers.snapshots().length, 2);
    layers.removeKey(filtered.entry.key);
    const cancel = new AbortController();
    await assert.rejects(catalog.showVectorSelection(item, north, cancel.signal, async (...args) => {
        cancel.abort(); return extent(...args);
    }), {name: "AbortError"});
    await assert.rejects(catalog.showVectorSelection(item, north, signal, async () => ({matched: 0, bbox: null})), /No features/i);
    assert.deepEqual(layers.retainedRecords, [whole]);
    const picked = {...selection, filter: {...EMPTY_VECTOR_FILTER, featureIds: ["17"]}};
    assert.deepEqual(await catalog.showVectorSelection(item, picked, signal, async (_source, requested) => {
        assert.deepEqual(requested.featureIds, ["17"]); return {matched: 1, bbox: northBounds};
    }), northBounds);
    assert.deepEqual(layers.retainedRecords, [whole], "a saved pick zooms to its own bounds and reuses the full source layer");
    const deferredStyle = adapter.exportSavedState(whole);
    layers.removeKey(whole.entry.key);
    const savedStyle = structuredClone(deferredStyle);
    savedStyle.definition.fillColor = "#ff8800";
    styles.length = 0;
    const visible = await catalog.stage(item, {key: "visible", visible: true, opacity: 0.7, savedStyle});
    await adapter.restoreSavedState(visible.record, savedStyle);
    assert.deepEqual(styles, ["#ff8800"], "the saved symbol is the first and only style submitted");
    assert.deepEqual(adapter.exportSavedState(visible.record), savedStyle);
    assert.equal(visible.record.entry.opacity, 0.7);
    assert.equal(JSON.parse(visible.layer.parameters.vector_style).fillColor, "#ff8800");
    const rejected = structuredClone(savedStyle);
    rejected.definition.fillColor = "#000001";
    styles.length = 0;
    const fallback = await catalog.stage(item, {key: "fallback", visible: true, savedStyle: rejected});
    await assert.rejects(adapter.restoreSavedState(fallback.record, rejected), /Style unavailable/);
    assert.deepEqual(styles, ["#000001", "#2b83ba"]);
    assert.deepEqual(adapter.exportSavedState(fallback.record), deferredStyle);
    rejectDefault = true;
    const fixed = await catalog.stage(item, {key: "fixed", visible: true, savedStyle: rejected});
    await assert.rejects(adapter.restoreSavedState(fixed.record, rejected), /Style unavailable/);
    assert.match(fixed.record.state.defaultStyleNotice, /single color/);
    assert.deepEqual(adapter.exportSavedState(fixed.record), deferredStyle);
    rejectDefault = false;
    const before = requests.length;
    const hidden = await catalog.stage(item, {key: "saved", visible: false, deferredStyle});
    assert.equal(requests.length, before, "a hidden published vector needs no initial WMS layer");
    await adapter.restoreSavedState(hidden.record, deferredStyle);
    await adapter.applyFilterState(hidden.record, EMPTY_VECTOR_FILTER);
    layers.commitStaged([hidden], {fitToBounds: false});
    assert.deepEqual(adapter.exportSavedState(hidden.record), deferredStyle);
    assert.equal(requests.length, before);
    assert.equal(map.attached.size, 0);
    assert.deepEqual(await catalog.showVectorSelection(item, selection, signal, extent), fullBounds);
    assert.deepEqual(layers.retainedRecords, [hidden.record]);
    assert.equal(requests.length, before + 1);
    assert.equal([...map.attached][0].parameters.layers, "eolab:kaza");
    assert.deepEqual(adapter.exportSavedState(hidden.record), deferredStyle);
    await adapter.applyFilterState(hidden.record, filter);
    assert.equal([...map.attached][0].parameters.layers, "eolab:kaza-north");
    layers.removeKey(hidden.key);
    const editable = await catalog.stage(item, {key: "editable", visible: false, deferredStyle});
    layers.commitStaged([editable], {fitToBounds: false});
    await adapter.applyStyle(editable.record, {...deferredStyle.definition, fillColor: "#00ff00"});
    assert.equal(adapter.exportSavedState(editable.record).definition.fillColor, "#00ff00");
    assert.equal(map.attached.size, 0);
    const count = requests.length;
    layers.setVisible(editable.key, true);
    assert.equal(map.attached.size, 1);
    assert.equal(requests.length, count);
    layers.removeKey(editable.key);
    allowViewing = false;
    await assert.rejects(catalog.showVectorSelection(item, selection, signal, extent), /access|permission/i);
    assert.deepEqual(layers.retainedRecords, []);
    assert.deepEqual([...new Set(requests)], ["/api/vector-rendering/layers"], "display never requests an outline or original geometry");
});

test("controller owns cross-adapter visibility, ordering, and removal", async () => {
    const map = createMap();
    const view = createView();
    const controller = new MapLayerController({ leafletMap: map, view });
    const firstOwner = createAdapter("first");
    const secondOwner = createAdapter("second");
    const first = catalogItem("one");
    const second = catalogItem("two");
    const third = catalogItem("three");

    await controller.show(first, firstOwner);
    await controller.show(second, secondOwner);
    await controller.show(third, firstOwner);

    assert.equal(view.status, "");
    assert.equal(view.announcement, "first three was added and is visible.");

    assert.equal(controller.retainedRecords.length, 3);
    assert.deepEqual(secondOwner.events, [
        ["activate", getCatalogItemKey(second)],
        [
            "deactivate",
            getCatalogItemKey(second),
            getCatalogItemKey(third),
        ],
    ]);
    assert.equal(controller.visibleCount, 3);
    assert.equal(controller.isAttached(getCatalogItemKey(third)), true);

    view.handlers.onVisibility(getCatalogItemKey(first), false);
    assert.equal(controller.visibleCount, 2);
    assert.equal(view.status, "");
    view.setStatus("Show the layer on the map before editing its geometry.");
    view.handlers.onVisibility(getCatalogItemKey(first), true);
    assert.equal(view.status, "", "showing the layer clears the editing instruction");
    assert.equal(controller.visibleCount, 3);
    controller.setOpacity(getCatalogItemKey(third), 0.35);
    assert.equal(view.status, "");
    view.handlers.onReorder(getCatalogItemKey(first), 1);

    assert.equal(controller.getLeafletLayer(getCatalogItemKey(third)).opacity, 0.35);
    assert.deepEqual(firstOwner.events.at(-1), [
        "order",
        getCatalogItemKey(first),
    ]);
    assert.deepEqual(
        controller.snapshots().map(({ item }) => item.id),
        ["three", "one", "two"],
    );
    assert.equal(view.status, "");
    assert.match(view.announcement, /position 2 of 3/i);

    controller.removeOwned(firstOwner);

    assert.deepEqual(
        controller.snapshots().map(({ item }) => item.id),
        ["two"],
    );
    assert.equal(controller.contains(second), true);
    assert.equal(controller.contains(first), false);
});

test("removal preserves a replacement presentation activated by its adapter", async () => {
    const view = createView();
    const controller = new MapLayerController({
        leafletMap: createMap(),
        view,
    });
    const fallback = catalogItem("fallback");
    const removed = catalogItem("removed");
    const fallbackKey = getCatalogItemKey(fallback);
    const fallbackAdapter = createAdapter("fallback");
    const removedAdapter = createAdapter("removed");
    removedAdapter.beforeRemove = () => ({ activateFallback: false });
    removedAdapter.removed = () => controller.activate(fallbackKey);

    await controller.show(fallback, fallbackAdapter);
    await controller.show(removed, removedAdapter);
    controller.remove(removed);

    assert.equal(controller.activeKey, fallbackKey);
    assert.equal(view.activeKey, fallbackKey);
    assert.deepEqual(fallbackAdapter.events.at(-1), ["activate", fallbackKey]);
});

test("controller forwards authoritative Items to composition callbacks", async () => {
    const view = createView();
    const received = [];
    const controller = new MapLayerController({
        leafletMap: createMap(),
        view,
        onItemZoom: item => { received.push(["zoom", item]); return true; },
        onLayerInfo: (layer, focus) => received.push(["info", layer.item, focus]),
    });
    const item = catalogItem("navigation");
    const key = getCatalogItemKey(item);
    await controller.show(item, createAdapter("test"));

    view.handlers.onZoom(key);
    assert.equal(controller.zoomToLayer(key), true);
    assert.equal(controller.zoomToLayer("missing"), false);
    const navigation = {opener: () => null, keepFocus: true};
    view.handlers.onInfo(controller.snapshots()[0], navigation);

    assert.deepEqual(received, [
        ["zoom", item],
        ["zoom", item],
        ["info", item, navigation],
    ]);
});

test("controller rejects invalid Item navigation boundaries", () => {
    assert.throws(
        () => new MapLayerController({
            leafletMap: createMap(),
            view: createView(),
            onItemZoom: null,
        }),
        /navigation callbacks must be callable/,
    );
    assert.throws(
        () => new MapLayerController({
            leafletMap: createMap(),
            view: createView(),
            onLayerInfo: "details",
        }),
        /navigation callbacks must be callable/,
    );
});

test("on-map membership survives hiding a layer until it is removed", async () => {
    const map = createMap();
    const controller = new MapLayerController({ leafletMap: map, view: createView() });
    const item = catalogItem("membership");
    const key = getCatalogItemKey(item);

    await controller.show(item, createAdapter("test"));
    assert.equal(controller.contains(item), true);
    assert.equal(controller.isAttached(key), true);

    controller.setVisible(key, false);
    assert.equal(controller.contains(item), true);
    assert.equal(controller.isAttached(key), false);

    controller.remove(item);
    assert.equal(controller.contains(item), false);
});

test("controller coalesces publication and invalidates removed pending work", async () => {
    const map = createMap();
    const view = createView();
    let resolvePublication;
    let calls = 0;
    const publication = new Promise((resolve) => {
        resolvePublication = resolve;
    });
    const adapter = createAdapter("delayed", async () => {
        calls += 1;
        return publication;
    });
    const item = catalogItem("pending");
    const controller = new MapLayerController({ leafletMap: map, view });
    const firstRequest = controller.show(item, adapter);
    const repeatedRequest = controller.show({ ...item }, adapter);
    controller.remove(item);
    resolvePublication({ id: item.id });

    assert.equal(await firstRequest, null);
    assert.equal(await repeatedRequest, null);
    assert.equal(calls, 1);
    assert.equal(controller.contains(item), false);
    assert.equal(map.attached.size, 0);
});

test("controller stages layers detached and commits one ordered snapshot", async () => {
    const map = createMap();
    const view = createView();
    let renderCount = 0;
    const render = view.render.bind(view);
    view.render = (...arguments_) => {
        renderCount += 1;
        render(...arguments_);
    };
    const layerChanges = [];
    const controller = new MapLayerController({
        leafletMap: map,
        view,
        onLayersChange: (layers) => layerChanges.push(
            layers.map(({ item }) => item.id)
        ),
    });
    const adapter = createAdapter("batch");
    const publish = adapter.publish.bind(adapter);
    adapter.publish = (item, fetchImplementation = globalThis.fetch) => {
        assert.equal(fetchImplementation, globalThis.fetch, "ordinary adapters keep their publication arguments");
        return publish(item);
    };
    adapter.added = (record, context) =>
        adapter.events.push(["added", record.entry.key, context.fitToBounds]);
    const top = await controller.stage(
        catalogItem("top"),
        adapter,
        { visible: true, opacity: 0.4, savedStyle: {kind: "vector"} }
    );
    const bottom = await controller.stage(
        catalogItem("bottom"),
        adapter,
        { visible: false, opacity: 0.7 }
    );

    assert.equal(map.attached.size, 0);
    assert.deepEqual(controller.retainedRecords, []);
    assert.equal(renderCount, 1);
    assert.deepEqual(layerChanges, [[]]);

    const committed = controller.commitStaged(
        [top, bottom],
        { fitToBounds: false }
    );

    assert.deepEqual(committed.map(({ entry }) => entry.item.id), [
        "top",
        "bottom",
    ]);
    assert.deepEqual(view.layers.map(({ item }) => item.id), ["top", "bottom"]);
    assert.equal(map.attached.size, 1);
    assert.equal(controller.isAttached(top.key), true);
    assert.equal(controller.isAttached(bottom.key), false);
    assert.equal(controller.getLeafletLayer(top.key).opacity, 0.4);
    assert.equal(controller.getLeafletLayer(bottom.key).opacity, 0.7);
    assert.ok(
        controller.getLeafletLayer(top.key).zIndex >
        controller.getLeafletLayer(bottom.key).zIndex
    );
    assert.equal(renderCount, 2);
    assert.deepEqual(layerChanges, [[], ["top", "bottom"]]);
    assert.deepEqual(
        adapter.events.filter(([event]) => event === "added"),
        [
            ["added", top.key, false],
            ["added", bottom.key, false],
        ]
    );
});

test("controller copies portable style and layer opacity onto a compatible target", async () => {
    const map = createMap();
    const view = createView();
    const adapter = createAdapter("raster");
    adapter.createState = ({ item }) => ({
        owner: "raster",
        item,
        style: { color: item.id === "source" ? "red" : "blue" },
    });
    adapter.exportSavedState = (record) => ({
        kind: "raster",
        definition: record.state.style,
    });
    adapter.checkSavedStateCompatibility = (_record, savedState) =>
        savedState.kind === "raster" ? null : "Raster style required.";
    adapter.applySavedState = async (record, savedState) => {
        record.state.style = structuredClone(savedState.definition);
    };
    let styleEditing = true;
    const controller = new MapLayerController({ leafletMap: map, view, canEditStyle: () => styleEditing });
    const source = catalogItem("source");
    const target = catalogItem("target");
    await controller.show(source, adapter);
    await controller.show(target, adapter);
    const sourceKey = getCatalogItemKey(source);
    const targetKey = getCatalogItemKey(target);
    controller.setOpacity(sourceKey, 0.37);
    controller.setOpacity(targetKey, 0.82);

    assert.equal(
        controller.snapshots().find(({ key }) => key === targetKey)
            .styleClipboard.canPaste,
        false,
    );
    assert.equal(controller.copyStyle(sourceKey), true);
    assert.equal(view.status, "");
    assert.equal(view.announcement, "Style copied.");
    controller.getRecord(sourceKey).state.style.color = "green";
    const targetClipboard = controller.snapshots().find(
        ({ key }) => key === targetKey,
    ).styleClipboard;
    assert.equal(targetClipboard.canPaste, true);
    assert.equal(controller.styleClipboard.sourceLabel, "raster source");

    styleEditing = false;
    assert.equal(controller.copyStyle(targetKey), false);
    assert.equal(await controller.pasteStyle(targetKey), false);
    assert.equal(controller.getLeafletLayer(targetKey).opacity, 0.82);
    styleEditing = true;
    assert.equal(await controller.pasteStyle(targetKey), true);
    assert.deepEqual(controller.getRecord(targetKey).state.style, { color: "red" });
    assert.equal(controller.getRecord(targetKey).entry.opacity, 0.37);
    assert.equal(controller.getLeafletLayer(targetKey).opacity, 0.37);
    assert.equal(view.status, "");
    assert.equal(view.announcement, "Style pasted to raster target.");
});

/** Mount the Add data Undo notice beside the map layer list.
 * @return {SummaryControlDocument} Document for controller and layer-list integration tests.
 */
function layerStackDocument() {
    const document = new SummaryControlDocument();
    const notice = document.querySelector("#data-removal");
    notice.append(document.createElement("span"), document.createElement("button"));
    return document;
}

test("the style brush stays active after all targets and through concurrent completion and clipboard replacement", async t => {
    const doc = layerStackDocument(), view = new MapLayerStackView(doc);
    const controller = new MapLayerController({leafletMap: createMap(), view});
    t.after(() => controller.destroy());
    const pending = new Map(), adapter = createAdapter("raster");
    doc.body = doc.createElement("body");
    const snapshot = adapter.snapshot;
    adapter.snapshot = record => ({...snapshot(record), datasetKind: record.entry.item.id === "incompatible" ? "vector" : "raster"});
    let applyCalls = 0;
    adapter.createState = ({item}) => ({owner: "raster", item, style: {color: "red"}});
    adapter.exportSavedState = record => ({kind: record.entry.item.id === "incompatible" ? "vector" : "raster", definition: record.state.style});
    adapter.checkSavedStateCompatibility = (record, saved) => record.entry.item.id === "incompatible" || saved.kind !== "raster" ? "Incompatible style." : null;
    adapter.applySavedState = (record, saved) => new Promise((resolve, reject) => {
        applyCalls++;
        pending.set(record.entry.key, {resolve: () => { record.state.style = structuredClone(saved.definition); resolve(); }, reject});
    });
    const items = ["source", "first", "second", "incompatible"].map(catalogItem);
    for (const item of items) await controller.show(item, adapter);
    const [source, first, second, incompatible] = items.map(getCatalogItemKey);
    /** @param {string} key Layer key. @param {string} intent Action name. @return {Object|undefined} Current rendered button. */
    const action = (key, intent) => doc.querySelector("#raster-layer-list").querySelectorAll("button")
        .find(button => button.dataset.layerKey === key && button.dataset.layerAction === intent);
    /** @param {string} key Layer key. @param {string} intent Action name. @return {void} Activate a focused native button. */
    const click = (key, intent) => {
        const more = action(key, "details");
        if (intent === "copy-style" && more.getAttribute("aria-expanded") === "false") more.dispatchEvent(new Event("click"));
        const button = action(key, intent);
        button.focus();
        button.dispatchEvent(new Event("click"));
    };
    /** @param {string} key Layer key. @param {Error|null} [error=null] Optional service failure. @return {Promise<void>} Complete the pending adapter request and render. */
    const complete = async (key, error = null) => {
        if (error) pending.get(key).reject(error); else pending.get(key).resolve();
        pending.delete(key); await new Promise(resolve => setImmediate(resolve));
    };

    /** End this brush with Escape before any workspace shortcut runs. @return {void} */
    const exit = () => {
        const escape = Object.assign(new Event("keydown", {cancelable: true}), {key: "Escape"});
        doc.defaultView.dispatchEvent(escape);
        assert.equal(escape.defaultPrevented, true);
        assert.equal(controller.styleClipboard, null);
        assert.equal(action(first, "style-target"), undefined);
    };
    controller.setVisible(first, false);
    assert.equal(action(first, "style-target"), undefined);
    controller.setOpacity(source, 0.37);
    click(source, "copy-style");
    assert.equal(action(source, "details").getAttribute("aria-expanded"), "false", "copying closes the menu to paint rows");
    assert.equal(doc.activeElement, action(source, "style-target"));
    assert.equal(action(first, "paste-style"), undefined);
    assert.equal(action(first, "style-target").getAttribute("aria-label"), "Paste style to raster first");
    assert.match(action(incompatible, "style-target").getAttribute("aria-description"), /needs a vector style.*copied a raster style from raster source/);
    click(incompatible, "style-target");
    click(source, "style-target");
    assert.equal(applyCalls, 0, "neither an incompatible row nor the source starts a paste");

    click(first, "style-target");
    assert.equal(doc.activeElement, action(first, "style-target"));
    assert.equal(action(first, "style-target").getAttribute("aria-disabled"), "true");
    assert.equal(action(first, "style-target").getAttribute("aria-busy"), "true");
    assert.equal(action(first, "style-target").disabled, false);
    click(first, "style-target");
    assert.equal(applyCalls, 1, "a busy button cannot start another paste");
    click(second, "style-target");
    await complete(second);
    assert.ok(view.status.classList.contains("visually-hidden"), view.status.textContent);
    assert.equal(doc.activeElement, action(second, "style-target"));
    assert.equal(action(second, "style-target").getAttribute("aria-busy"), "false");
    await complete(first);
    assert.equal(doc.activeElement, action(second, "style-target"), "the earlier paste cannot steal focus back");
    for (const key of [first, second]) {
        assert.equal(action(key, "details").getAttribute("aria-expanded"), "false");
        assert.equal(action(key, "style-target").getAttribute("aria-disabled"), "true");
        assert.equal(controller.getRecord(key).entry.opacity, 0.37);
    }

    assert.equal(controller.getRecord(first).entry.visible, false, "pasting does not reveal the hidden layer");
    click(first, "style-target");
    assert.equal(applyCalls, 2, "clicking an already painted layer is harmless");
    exit();
    assert.equal(doc.activeElement, action(first, "name"));
    click(source, "copy-style");
    click(first, "style-target");
    exit();
    controller.getRecord(second).state.style.color = "green";
    click(second, "copy-style");
    click(first, "style-target");
    assert.equal(applyCalls, 3);
    assert.equal(action(first, "style-target").getAttribute("aria-busy"), "true");
    const outside = doc.querySelector("#models-query"); outside.focus();
    await complete(first);
    assert.equal(doc.activeElement, outside);
    assert.equal(controller.getRecord(first).state.style.color, "red", "an in-flight paste keeps its captured source");

    assert.equal(action(first, "style-target").getAttribute("aria-disabled"), "false",
        "success with an earlier brush does not mark the current style as pasted");
    controller.remove(items[2]);
    click(first, "style-target");
    await complete(first);
    assert.equal(controller.getRecord(first).state.style.color, "green", "the copied style survives source removal");
    assert.equal(action(first, "style-target").getAttribute("aria-busy"), "false");

    click(source, "style-target");
    exit();
    click(incompatible, "copy-style");
    action(first, "style-target").focus();
    await complete(source);
    assert.equal(action(first, "style-target").getAttribute("aria-disabled"), "true");
    assert.match(action(first, "style-target").getAttribute("aria-description"), /needs a raster style/);
    assert.equal(doc.activeElement, action(first, "style-target"), "a stale completion preserves focus");
    doc.defaultView.dispatchEvent(new Event("click"));
    assert.equal(controller.styleClipboard, null);
    assert.equal(action(first, "style-target"), undefined);

    controller.getRecord(source).state.style.color = "red";
    click(source, "copy-style");
    click(first, "style-target");
    await complete(first, new Error("Style service unavailable"));
    assert.equal(doc.activeElement, action(first, "style-target"));
    assert.equal(action(first, "style-target").getAttribute("aria-busy"), "false");
    assert.match(view.status.textContent, /Style service unavailable/);
    assert.equal(view.status.classList.contains("visually-hidden"), false);
    assert.equal(controller.getRecord(first).state.style.color, "green");
    click(first, "style-target");
    await complete(first);
    assert.equal(controller.getRecord(first).state.style.color, "red");
    assert.equal(view.status.classList.contains("visually-hidden"), true, "a successful retry clears the visible error");

    exit();
    adapter.checkSavedStateCompatibility = () => "The style requires a different band.";
    click(source, "copy-style");
    assert.equal(action(first, "style-target").getAttribute("aria-description"), "The style requires a different band.");
    click(first, "style-target");
    assert.equal(pending.size, 0);
    exit();
});

test("controller rejects incompatible and failed pastes without changing opacity", async () => {
    const map = createMap();
    const view = createView();
    const raster = createAdapter("raster");
    raster.createState = ({ item }) => ({ owner: "raster", item, style: "source" });
    raster.exportSavedState = (record) => ({
        kind: "raster",
        definition: record.state.style,
    });
    raster.checkSavedStateCompatibility = () => null;
    raster.applySavedState = async () => {};
    const vector = createAdapter("vector");
    vector.createState = ({ item }) => ({ owner: "vector", item, style: "target" });
    vector.exportSavedState = (record) => ({
        kind: "vector",
        definition: record.state.style,
    });
    vector.checkSavedStateCompatibility = (_record, savedState) =>
        savedState.kind === "vector" ? null : "Only vector styles are compatible.";
    vector.applySavedState = async () => {
        throw new Error("The target fields changed.");
    };
    const controller = new MapLayerController({ leafletMap: map, view });
    const source = catalogItem("source");
    const target = catalogItem("target");
    await controller.show(source, raster);
    await controller.show(target, vector);
    const sourceKey = getCatalogItemKey(source);
    const targetKey = getCatalogItemKey(target);
    controller.setOpacity(sourceKey, 0.25);
    controller.setOpacity(targetKey, 0.75);
    controller.copyStyle(sourceKey);

    const incompatible = controller.snapshots().find(
        ({ key }) => key === targetKey,
    ).styleClipboard;
    assert.equal(incompatible.canPaste, false);
    assert.equal(incompatible.pasteReason, "Only vector styles are compatible.");
    assert.equal(await controller.pasteStyle(targetKey), false);
    assert.equal(controller.getRecord(targetKey).state.style, "target");
    assert.equal(controller.getRecord(targetKey).entry.opacity, 0.75);

    vector.checkSavedStateCompatibility = () => null;
    assert.equal(await controller.pasteStyle(targetKey), false);
    assert.equal(controller.getRecord(targetKey).state.style, "target");
    assert.equal(controller.getRecord(targetKey).entry.opacity, 0.75);
    assert.match(view.status, /The target fields changed/);
});

test("bulk visibility preserves layers and notifies owners and composition once", async () => {
    const map = createMap();
    const basemap = {};
    map.attached.add(basemap);
    map.fitBounds = () => assert.fail("Visibility must not change the viewport");
    const view = createView();
    const changes = [];
    const controller = new MapLayerController({
        leafletMap: map, view, onLayersChange: layers => changes.push(layers),
    });
    const raster = createAdapter("raster");
    const vector = createAdapter("vector");
    for (const adapter of [raster, vector]) {
        const originalSnapshot = adapter.snapshot;
        adapter.snapshot = record => ({
            ...originalSnapshot(record), datasetKind: record.state.owner,
        });
    }
    await controller.show(catalogItem("raster"), raster);
    await controller.show(catalogItem("vector"), vector);
    const [vectorRecord, rasterRecord] = controller.retainedRecords;
    vectorRecord.state.filter = { field: "year", value: 2020 };
    rasterRecord.state.style = { minimum: 0, maximum: 100 };
    controller.setOpacity(rasterRecord.entry.key, 0.35);
    controller.setVisible(vectorRecord.entry.key, false);
    const before = controller.snapshots();
    const state = controller.retainedRecords.map(record => structuredClone(record.state));
    const activeKey = controller.activeKey;
    const layers = controller.retainedRecords.map(record => controller.getLeafletLayer(record.entry.key));
    changes.length = 0;
    raster.events.length = 0;
    vector.events.length = 0;

    view.handlers.onAllVisibility(false);
    assert.equal(changes.length, 1);
    assert.deepEqual(raster.events, [["visibility", rasterRecord.entry.key, false]]);
    assert.deepEqual(vector.events, [], "Already hidden layers are untouched");
    assert.deepEqual([...map.attached], [basemap]);
    assert.equal(view.announcement, "1 map item hidden.");
    view.handlers.onAllVisibility(false);
    assert.equal(changes.length, 1, "A no-op does not refresh consumers");

    view.handlers.onAllVisibility(true);
    assert.equal(changes.length, 2);
    assert.ok(changes[1].every(layer => layer.visible));
    assert.deepEqual(controller.snapshots(), before.map(layer => ({ ...layer, visible: true })));
    assert.deepEqual(controller.retainedRecords.map(record => record.state), state);
    assert.equal(controller.activeKey, activeKey);
    assert.deepEqual(
        controller.retainedRecords.map(record => controller.getLeafletLayer(record.entry.key)), layers,
    );
    assert.equal(map.attached.size, 3);
    assert.deepEqual(vector.events, [["visibility", vectorRecord.entry.key, true]]);
    view.handlers.onAllVisibility(true);
    assert.equal(changes.length, 2);
    view.handlers.onVisibility(vectorRecord.entry.key, false);
    assert.equal(controller.visibleCount, 1, "Individual toggles still work");
    assert.equal(changes.length, 3);
});

test("bulk visibility does not change empty stacks or pending additions", async () => {
    const view = createView();
    const changes = [];
    const controller = new MapLayerController({
        leafletMap: createMap(), view, onLayersChange: layers => changes.push(layers),
    });
    changes.length = 0;
    view.handlers.onAllVisibility(false);
    view.handlers.onAllVisibility(true);
    assert.equal(changes.length, 0);
    assert.throws(() => controller.setAllVisible(null), /visibility must be boolean/);
    let finish;
    const pending = controller.show(catalogItem("pending"), createAdapter("raster",
        () => new Promise(resolve => { finish = resolve; })));
    view.handlers.onAllVisibility(false);
    finish({ id: "pending" });
    await pending;
    assert.equal(controller.visibleCount, 1);
});

test("local layers keep their identity and survive Catalog clearing and restoration", async () => {
    const view = createView(), map = createMap();
    const information = [];
    const controller = new MapLayerController({leafletMap: map, view, onLayerInfo: layer => information.push([layer.item, layer.key])});
    const local = createAdapter("local");
    local.snapshot = () => ({ datasetKind: "annotation" });
    let zoomed = 0, inspected = 0;
    local.zoom = () => zoomed++;
    local.info = () => inspected++;
    const record = controller.addLocal({key: "local:annotation:one", label: "Workshop"}, local);
    assert.equal(record.entry.item, null);
    view.handlers.onZoom(record.entry.key);
    view.handlers.onInfo(controller.snapshots()[0], {opener: () => null, keepFocus: false});
    assert.deepEqual(information, [[null, record.entry.key]]);
    assert.equal(inspected, 0);
    view.handlers.onSourceInfo(record.entry.key);
    assert.equal(zoomed, 1);
    assert.equal(inspected, 1);
    const catalog = createAdapter("raster");
    await controller.show(catalogItem("raster"), catalog);
    controller.clear({preserveLocal: true});
    assert.deepEqual(controller.retainedRecords, [record]);
    controller.activate(record.entry.key);
    const staged = await controller.stage(catalogItem("restored"), catalog);
    controller.commitStaged([staged]);
    assert.deepEqual(local.events.at(-1), ["deactivate", record.entry.key, staged.key]);
    assert.equal(controller.retainedRecords.length, 2);
    assert.equal(controller.getRecord(record.entry.key), record);
    controller.setVisible(record.entry.key, false);
    controller.setOpacity(record.entry.key, 0.4);
    assert.equal(record.entry.visible, false);
    assert.equal(record.entry.opacity, 0.4);
    assert.throws(() => controller.addLocal({key: record.entry.key, label: "duplicate"}, local));
});

test("a failed staged restore preserves the order and active controls of the retained layers", async t => {
    const view = createView();
    const controller = new MapLayerController({leafletMap: createMap(), view});
    t.after(() => controller.destroy());
    const local = createAdapter("local");
    const back = controller.addLocal({key: "local:back", label: "Back"}, local);
    const front = controller.addLocal({key: "local:front", label: "Front"}, local);
    controller.activate(back.entry.key);
    const catalog = createAdapter("raster");
    catalog.added = () => { throw new Error("Attachment failed"); };
    const staged = await controller.stage(catalogItem("restored"), catalog);
    const drawingOrder = [back.entry.key, staged.key, front.entry.key];
    assert.throws(() => controller.commitStaged([staged], {drawingOrder}), /Attachment failed/);
    assert.deepEqual(controller.retainedRecords, [front, back]);
    assert.equal(controller.activeKey, back.entry.key);
    assert.equal(view.activeKey, back.entry.key);
    assert.ok(controller.getLeafletLayer(front.entry.key).zIndex > controller.getLeafletLayer(back.entry.key).zIndex);
});

test("local source names update generated labels and groups while preserving custom names and Undo", () => {
    const controller = new MapLayerController({leafletMap: createMap(), view: createView()});
    const adapter = createAdapter("output");
    adapter.copyLayerForUndo = () => ({kind: "output"});
    const originalGroup = {id: "run", label: "Original run"};
    adapter.snapshot = () => ({datasetKind: "raster", group: originalGroup});
    const record = controller.addLocal({key: "local:output", label: "Coverage · Original run",
        sourceName: "Coverage · Original run", group: originalGroup}, adapter);
    const renderer = controller.getLeafletLayer(record.entry.key), state = record.state;
    const presentation = {sourceName: "Coverage · Renamed run", group: {id: "run", label: "Renamed run"}};
    controller.updateLocalPresentation(record.entry.key, presentation);
    assert.equal(record.entry.label, presentation.sourceName);
    assert.equal(controller.snapshots()[0].group.label, "Renamed run");
    controller.renameLayer(record.entry.key, "My coverage");
    controller.updateLocalPresentation(record.entry.key, {...presentation, sourceName: "Coverage · Latest run"});
    assert.equal(record.entry.label, "My coverage");
    assert.equal(controller.captureLayerSnapshot(record.entry.key).customName, "My coverage");
    assert.equal(controller.getLeafletLayer(record.entry.key), renderer);
    assert.equal(record.state, state);
    controller.renameLayer(record.entry.key, null);
    assert.equal(record.entry.label, "Coverage · Latest run");
    const annotation = controller.addLocal({key: "local:annotation", label: "Workshop"}, adapter);
    assert.throws(() => controller.renameLayer(annotation.entry.key, "Wrong editor"), /layer editor/);
    controller.updateLocalPresentation(annotation.entry.key, presentation);
    assert.equal(annotation.entry.label, "Workshop");
    controller.removeKey(record.entry.key);
    controller.updateLocalPresentation(record.entry.key, presentation);
    assert.equal(controller.snapshots().length, 1);
    controller.destroy();
});


test("name sorts use displayed numeric names, retain ties and preserve layer state", async () => {
    const map = createMap(), view = createView(), changes = [];
    const controller = new MapLayerController({ leafletMap: map, view,
        onOrderChange: layers => changes.push(layers.map(layer => layer.key)) });
    const adapter = createAdapter("raster");
    adapter.snapshot = record => ({ datasetKind: "raster", label: record.state.title });
    const records = [];
    for (const [id, title] of [["one", "Layer 10"], ["two", "Layer 2"], ["three", "layer 2"], ["four", "Alpha"]]) {
        await controller.show(catalogItem(id), adapter);
        const record = controller.getRecord(getCatalogItemKey(catalogItem(id)));
        record.state.title = title;
        records.push(record);
    }
    const keys = records.map(record => record.entry.key);
    controller.restoreOrder(keys);
    controller.setVisible(keys[1], false);
    controller.setOpacity(keys[0], 0.3);
    const originalState = records.map(record => ({ ...record.entry }));
    const activeKey = controller.presentationActiveKey;
    adapter.events.length = 0;
    view.handlers.onSort("name-ascending");
    assert.deepEqual(changes, [[keys[3], keys[1], keys[2], keys[0]]]);
    assert.deepEqual(controller.leafletLayers.order, changes[0]);
    assert.ok(controller.leafletLayers.get(keys[3]).zIndex > controller.leafletLayers.get(keys[0]).zIndex);
    assert.deepEqual(records.map(record => ({ ...record.entry })), originalState);
    assert.equal(controller.presentationActiveKey, activeKey);
    assert.equal(controller.leafletLayers.isAttached(keys[1]), false);
    assert.deepEqual(adapter.events, [["order", keys[3]], ["order", keys[0]]]);
    assert.equal(view.status, "");
    assert.match(view.announcement, /Name A–Z/);
    view.handlers.onSort("name-ascending");
    assert.equal(changes.length, 1, "already sorted layers do not notify or refresh renderers");
    view.handlers.onSort("name-descending");
    assert.deepEqual(changes.at(-1), [keys[0], keys[1], keys[2], keys[3]], "descending preserves equal-name order too");
    controller.reorder(keys[3], 0);
    assert.deepEqual(changes.at(-1), [keys[3], keys[0], keys[1], keys[2]], "manual ordering still works");
    records[0].state.title = "A changed name";
    controller.render();
    assert.deepEqual(controller.snapshots().map(layer => layer.key), changes.at(-1), "name edits do not automatically resort");
    assert.throws(() => controller.sortLayers("reverse-stack"), TypeError);
});

test("visibility and type grouping keep each group's current order without changing visibility", () => {
    const view = createView();
    const controller = new MapLayerController({ leafletMap: createMap(), view });
    for (const [key, kind, visible] of [
        ["r1", "raster", true], ["v1", "vector", false], ["a1", "annotation", false],
        ["r2", "raster", false], ["a2", "annotation", true], ["v2", "vector", true],
    ]) {
        const adapter = createAdapter(kind);
        adapter.snapshot = () => ({ datasetKind: kind });
        controller.addLocal({ key: `local:${key}`, label: key, visible }, adapter);
    }
    controller.restoreOrder(["r1", "v1", "a1", "r2", "a2", "v2"].map(key => `local:${key}`));
    view.handlers.onSort("visible-first");
    assert.deepEqual(controller.snapshots().map(layer => layer.label), ["r1", "a2", "v2", "v1", "a1", "r2"]);
    view.handlers.onSort("layer-type");
    assert.deepEqual(controller.snapshots().map(layer => layer.label), ["a2", "a1", "v2", "v1", "r1", "r2"]);
    assert.deepEqual(controller.snapshots().map(layer => layer.visible), [true, false, true, false, true, false]);
    controller.setVisible("local:r2", true);
    assert.equal(controller.snapshots().at(-1).label, "r2", "visibility changes do not automatically regroup");
});

test("saved ordering applies atomically without user-reorder callbacks or focus requests", async () => {
    const view = createView(), renders = [], reorders = [];
    view.render = (...args) => renders.push(args);
    const controller = new MapLayerController({ leafletMap: createMap(), view,
        onOrderChange: layers => reorders.push(layers.map(layer => layer.key)) });
    const adapter = createAdapter("raster");
    await controller.show(catalogItem("one"), adapter);
    await controller.show(catalogItem("two"), adapter);
    const original = controller.snapshots().map(layer => layer.key);
    assert.equal(reorders.length, 0);
    const renderCount = renders.length;
    const status = view.status;
    controller.restoreOrder([...original].reverse());
    assert.equal(renders.length, renderCount + 1);
    assert.equal(reorders.length, 0);
    assert.equal(view.status, status);
    assert.equal(renders.at(-1)[2], null);
    controller.reorder(original[0], 0);
    assert.deepEqual(reorders, [original]);
});

/**
 * Wire the real removal lifecycle to a detached, controllable Catalog adapter.
 * @return {Object} Controller, presentation, source owner and delayed-restore hooks.
 */
function undoFixture() {
    const view = createView();
    view.showRemovals = (cards, restoring, latest) => { view.cards = cards; view.restoring = restoring; view.latestRemoval = latest; };
    const adapter = createAdapter("undo");
    adapter.exportSavedState = record => ({ color: record.state.color ?? "red" });
    const fixture = { beforeRestore: async () => {}, finalized: [] };
    const controller = new MapLayerController({ leafletMap: createMap(), view,
        onRemovalFinalized: snapshot => fixture.finalized.push(snapshot.key),
        restoreRemovedLayer: async (snapshot, isCurrent) => {
            await fixture.beforeRestore();
            if (!isCurrent()) throw new Error("Superseded");
            const staged = await controller.stage(snapshot.item, adapter, snapshot);
            if (!isCurrent()) throw new Error("Superseded");
            staged.record.state.color = snapshot.style.color;
            controller.restoreStagedLayer(staged, snapshot.index);
        },
    });
    return Object.assign(fixture, { controller, view, adapter });
}

test("Add another view restores copied presentation through its owner without removing the original", async () => {
    const {controller, adapter} = undoFixture();
    await controller.show(catalogItem("source"), adapter);
    const first = controller.retainedRecords[0];
    first.state.color = "blue";
    const fieldFormats = Object.freeze({area: Object.freeze({displayName: "Habitat area", format: "number", unit: "ha"})});
    first.fieldFormats = fieldFormats;
    controller.renameLayer(first.entry.key, "Blue view");
    controller.setVisible(first.entry.key, false);
    controller.setOpacity(first.entry.key, 0.3);
    controller.setLegendIncluded(first.entry.key, false);
    const key = await controller.addAnotherView(first.entry.key);
    const second = controller.getRecord(key);
    assert.notEqual(key, first.entry.key);
    assert.deepEqual(controller.snapshots().map(layer => layer.key), [key, first.entry.key]);
    assert.equal(second.entry.label, "Blue view");
    assert.equal(second.entry.visible, false);
    assert.equal(second.entry.opacity, 0.3);
    assert.equal(second.entry.legendIncluded, false);
    assert.equal(first.entry.isCustom, false);
    assert.equal(second.entry.isCustom, true);
    assert.equal(second.isDuplicate, true);
    assert.equal(second.state.color, "blue");
    assert.deepEqual(second.fieldFormats, fieldFormats);
    second.state.color = "red";
    second.fieldFormats = Object.freeze({});
    controller.renameLayer(key, "Red view");
    controller.removeKey(key);
    assert.equal(first.state.color, "blue");
    assert.deepEqual(first.fieldFormats, fieldFormats);
    assert.equal(first.entry.label, "Blue view");
    assert.deepEqual(controller.removals, [], "adding a view does not create a removal Undo");
    controller.destroy();
});

test("Catalog and custom layers retain their explicit kind in a mixed stack through removal and Undo", async () => {
    const {controller, adapter, view} = undoFixture();
    await controller.show(catalogItem("source"), adapter);
    const originalKey = controller.activeKey;
    await controller.show(catalogItem("other"), adapter);
    const otherKey = controller.activeKey;
    controller.getRecord(originalKey).filterViewId = "original-polygon-view";
    const customKey = await controller.addAnotherView(originalKey);
    assert.notEqual(controller.getRecord(customKey).filterViewId, "original-polygon-view");
    controller.getRecord(customKey).filterViewId = "filtered-polygon-view";
    controller.reorder(customKey, 1);
    controller.renameLayer(customKey, "Comparison");
    controller.setVisible(customKey, false);
    const expected = [[otherKey, false], [customKey, true], [originalKey, false]];
    assert.deepEqual(controller.snapshots().map(layer => [layer.key, layer.isCustom]), expected);
    controller.removeWithUndo(customKey);
    assert.equal(view.latestRemoval.snapshot.key, customKey);
    assert.equal(controller.removals[0].snapshot.isCustom, true);
    await controller.undoLayerRemoval();
    assert.deepEqual(controller.snapshots().map(layer => [layer.key, layer.isCustom]), expected);
    assert.equal(controller.getRecord(customKey).entry.visible, false);
    assert.equal(controller.getRecord(customKey).entry.label, "Comparison");
    assert.equal(controller.getRecord(customKey).filterViewId, "filtered-polygon-view");
    controller.removeWithUndo(originalKey);
    assert.equal(view.latestRemoval.snapshot.key, originalKey);
    assert.equal(controller.removals[0].snapshot.isCustom, false);
    await controller.undoLayerRemoval();
    assert.deepEqual(controller.snapshots().map(layer => [layer.key, layer.isCustom]), expected);
    controller.destroy();
});

test("restored Catalog keys do not imply custom presentation and restoring kind leaves order untouched", async () => {
    const {controller, adapter} = undoFixture();
    const regular = await controller.stage(catalogItem("source"), adapter, {key: "local:view:restored"});
    const custom = await controller.stage(catalogItem("other"), adapter, {isCustom: true});
    controller.commitStaged([regular, custom]);
    assert.deepEqual(controller.snapshots().map(layer => [layer.key, layer.isCustom]), [
        [regular.key, false], [custom.key, true],
    ]);
    const order = controller.snapshots().map(layer => layer.key);
    controller.setCustomLayer(regular.key, true);
    assert.deepEqual(controller.snapshots().map(layer => layer.key), order);
    assert.equal(controller.getRecord(regular.key).entry.isCustom, true);
    controller.destroy();
});

test("pending view additions cannot outlive their source view and failures can be retried", async () => {
    const h = undoFixture();
    await h.controller.show(catalogItem("source"), h.adapter);
    const key = h.controller.activeKey;
    let finish;
    h.beforeRestore = () => new Promise(resolve => { finish = resolve; });
    const adding = h.controller.addAnotherView(key);
    assert.equal(h.controller.snapshots()[0].addingView, true);
    assert.equal(await h.controller.addAnotherView(key), null);
    h.controller.removeKey(key);
    finish();
    assert.equal(await adding, null);
    assert.equal(h.controller.retainedRecords.length, 0);
    await h.controller.show(catalogItem("source"), h.adapter);
    h.beforeRestore = async () => { throw new Error("Publication unavailable"); };
    assert.equal(await h.controller.addAnotherView(key), null);
    assert.match(h.view.status, /Could not create a copy.*Publication unavailable/);
    assert.equal(h.controller.snapshots()[0].addingView, false);
    h.beforeRestore = async () => {};
    assert.ok(await h.controller.addAnotherView(key));
    h.controller.destroy();
});

test("same-source views retain independent presentation and Undo restores the exact removed view", async () => {
    const { controller, adapter } = undoFixture();
    const item = catalogItem("shared-source");
    let publications = 0;
    adapter.publish = async () => { publications++; return { id: item.id }; };
    const first = await controller.stage(item, adapter, { customName: "First view" });
    const second = await controller.stage(item, adapter, {
        key: "local:view:second", customName: "Second view", visible: false, opacity: 0.4,
    });
    first.record.state.color = "red";
    second.record.state.color = "blue";
    controller.commitStaged([second, first], { fitToBounds: false });

    assert.deepEqual(controller.snapshots().map(layer => layer.key), [second.key, first.key]);
    assert.notEqual(second.record.state, first.record.state);
    assert.equal(controller.getLeafletLayer(second.key).opacity, 0.4);
    assert.equal(controller.isAttached(second.key), false);
    controller.renameLayer(second.key, "Blue view");
    assert.equal(first.record.entry.label, "First view");
    await controller.show({...item}, adapter);
    assert.equal(controller.activeKey, second.key);
    assert.equal(publications, 2, "selecting a retained source does not republish it");

    controller.removeWithUndo(second.key);
    assert.equal(controller.contains(item), true);
    assert.equal(controller.findLayerKey(item), first.key);
    await controller.undoLayerRemoval();
    const restored = controller.getRecord(second.key);
    assert.equal(restored.entry.label, "Blue view");
    assert.equal(restored.entry.visible, false);
    assert.equal(restored.entry.opacity, 0.4);
    assert.equal(restored.state.color, "blue");
    assert.equal(controller.getRecord(first.key), first.record);
    assert.equal(first.record.state.color, "red");
    controller.remove(item);
    assert.equal(controller.getRecord(second.key), null);
    assert.equal(controller.contains(item), true);
    controller.remove(item);
    assert.equal(controller.contains(item), false);
    controller.destroy();
});

test("Undo restores the last removed layer's order, visibility, opacity and appearance without activating it", async () => {
    const { controller, view, adapter } = undoFixture();
    for (const id of ["a", "b", "c"]) await controller.show(catalogItem(id), adapter);
    const key = getCatalogItemKey(catalogItem("b"));
    controller.setVisible(key, false);
    controller.setOpacity(key, 0.25);
    controller.getRecord(key).state.color = "blue";
    const active = controller.activeKey;
    const priorLayer = controller.getLeafletLayer(key);
    view.handlers.onRemove(key);
    assert.equal(controller.getLeafletLayer(key), null);
    assert.equal(view.cards[0].snapshot.label, "undo b");
    const [middle] = view.cards;
    view.handlers.onRemove(getCatalogItemKey(catalogItem("a")));
    const bottom = view.cards[1];
    await controller.undoLayerRemoval(middle);
    assert.deepEqual(controller.snapshots().map(layer => layer.item.id), ["c", "b"]);
    assert.deepEqual(view.cards, [bottom]);
    await controller.undoLayerRemoval(bottom);
    assert.deepEqual(controller.snapshots().map(layer => layer.item.id), ["c", "b", "a"]);
    assert.equal(controller.activeKey, active);
    assert.equal(controller.getRecord(key).state.color, "blue");
    assert.equal(controller.getRecord(key).entry.opacity, 0.25);
    assert.equal(controller.getRecord(key).entry.visible, false);
    assert.notEqual(controller.getLeafletLayer(key), priorLayer);
    assert.deepEqual(view.cards, []);
});

test("deleting a source cancels its pending Undo without affecting another layer", async () => {
    const h = undoFixture();
    await h.controller.show(catalogItem("a"), h.adapter);
    await h.controller.show(catalogItem("b"), h.adapter);
    await h.controller.show(catalogItem("c"), h.adapter);
    h.controller.removeWithUndo(getCatalogItemKey(catalogItem("c")));
    const [other] = h.view.cards;
    const key = getCatalogItemKey(catalogItem("a"));
    h.controller.removeWithUndo(key);
    let finish;
    h.beforeRestore = () => new Promise(resolve => { finish = resolve; });
    const pending = h.controller.undoLayerRemoval();
    h.controller.forgetUnavailableRemoval(snapshot => snapshot.key === key);
    finish(); await pending;
    assert.equal(h.controller.getRecord(key), null);
    assert.deepEqual(h.view.cards, [other]);
    assert.equal(h.controller.snapshots().length, 1);
    h.beforeRestore = async () => {};
    await h.controller.undoLayerRemoval(other);
    assert.deepEqual(h.controller.snapshots().map(layer => layer.item.id), ["c", "b"]);
});

test("restoring from Add data keeps focus there while a Map layers Undo can focus its restored row", async () => {
    const {controller, view, adapter} = undoFixture();
    const item = catalogItem("rainfall"), key = getCatalogItemKey(item);
    const render = view.render.bind(view), focus = [];
    view.render = (layers, active, target) => { render(layers, active); if (target) focus.push(target); };
    await controller.show(item, adapter);
    controller.removeWithUndo(key);
    focus.length = 0;
    await controller.undoLayerRemoval(view.latestRemoval, {focusRestoredLayer: false});
    assert.equal(controller.getRecord(key).entry.key, key);
    assert.deepEqual(focus, []);
    controller.removeWithUndo(key);
    await controller.undoLayerRemoval(view.latestRemoval);
    assert.deepEqual(focus.at(-1), {key, action: "remove"});
});

test("one Undo restores nonadjacent copies in order around an independent removal", async () => {
    const {controller, adapter, view, finalized} = undoFixture();
    for (const id of ["a","b","c","d","e"]) await controller.show(catalogItem(id), adapter);
    const original = controller.snapshots().map(layer => layer.key);
    const [e,d,c,b,a] = original;
    controller.getRecord(b).state.color = "green";
    controller.removeWithUndo(c);
    const other = view.latestRemoval;
    const changes = [];
    controller.onLayersChange = layers => changes.push(layers.map(layer => layer.key));
    assert.equal(controller.removeLayersWithUndo([b,d]), true);
    assert.deepEqual(changes, [[e,a]]);
    assert.equal(view.cards.length, 2);
    await controller.undoLayerRemoval(view.latestRemoval);
    assert.deepEqual(controller.snapshots().map(layer => layer.key), [e,d,b,a]);
    assert.equal(controller.getRecord(b).state.color, "green");
    await controller.undoLayerRemoval(other);
    assert.deepEqual(controller.snapshots().map(layer => layer.key), original);
    assert.deepEqual(finalized, []);
});

test("reopening one removed key leaves the rest of the Undo batch and independent cards alone", async () => {
    const {controller, adapter, view, finalized} = undoFixture();
    for (const id of ["a","b","c","d"]) await controller.show(catalogItem(id), adapter);
    const original = controller.snapshots().map(layer => layer.key);
    const [d,c,b,a] = original;
    controller.removeWithUndo(c);
    const other = view.latestRemoval;
    controller.removeLayersWithUndo([b,d]);
    const batch = view.latestRemoval;
    assert.equal(await controller.restorePendingLayer(b), true);
    assert.deepEqual(controller.snapshots().map(layer => layer.key), [b,a]);
    assert.deepEqual(batch.slots.map(slot => slot.snapshot.key), [d]);
    assert.equal(await controller.restorePendingLayer(b), false);
    await controller.undoLayerRemoval(batch);
    await controller.undoLayerRemoval(other);
    assert.deepEqual(controller.snapshots().map(layer => layer.key), original);
    assert.deepEqual(finalized, []);
});

test("a superseded reopen cannot fall through to adding a replacement", async () => {
    const fixture = undoFixture();
    const {controller, adapter} = fixture;
    const item = catalogItem("a"), key = getCatalogItemKey(item);
    await controller.show(item, adapter);
    controller.removeWithUndo(key);
    const waiting = Promise.withResolvers();
    fixture.beforeRestore = () => waiting.promise;
    const restoring = controller.restorePendingLayer(key);
    controller.clear();
    waiting.resolve();
    await assert.rejects(restoring, /Could not restore/);
    assert.deepEqual(controller.snapshots(), []);
});

test("reject a stale, duplicated or protected batch before detaching any layer", async () => {
    const {controller, adapter, view} = undoFixture();
    for (const id of ["a","b"]) await controller.show(catalogItem(id), adapter);
    const [b,a] = controller.snapshots().map(layer => layer.key);
    for (const keys of [[b,"missing"],[a,a],[]]) assert.equal(controller.removeLayersWithUndo(keys), false);
    controller.removalBlocker = key => key === a ? "Save the geometry edit." : null;
    assert.equal(controller.removeLayersWithUndo([b,a]), false);
    assert.equal(controller.removeWithUndo(a), false);
    assert.deepEqual(controller.snapshots().map(layer => layer.key), [b,a]);
    controller.removalBlocker = () => null;
    const capture = adapter.exportSavedState;
    adapter.exportSavedState = record => {
        if (record.entry.key === a) throw new Error("Finish editing.");
        return capture(record);
    };
    assert.equal(controller.removeLayersWithUndo([b,a]), false);
    assert.deepEqual(controller.snapshots().map(layer => layer.key), [b,a]);
    assert.equal(view.latestRemoval, undefined);
});

test("a batch is recoverable across the deadline and only unclaimed copies reach cleanup", async t => {
    t.mock.timers.enable({apis:["Date","setTimeout"]});
    const fixture = undoFixture();
    const {controller, adapter, view, finalized} = fixture;
    for (const id of ["a","b","c"]) await controller.show(catalogItem(id), adapter);
    const keys = controller.snapshots().map(layer => layer.key);
    assert.equal(controller.removeLayersWithUndo(keys, keys[1]), true);
    assert.equal(view.cards.length, 1);
    assert.equal(view.cards[0].label, "3 layers");
    assert.equal(controller.snapshots().length, 0);
    const loading = Promise.withResolvers();
    fixture.beforeRestore = () => loading.promise;
    t.mock.timers.tick(3999);
    const restoring = controller.undoLayerRemoval();
    controller.forgetUnavailableRemoval(snapshot => snapshot.key === keys[1]);
    t.mock.timers.tick(2000);
    loading.resolve();
    await restoring;
    assert.deepEqual(controller.snapshots().map(layer => layer.key), [keys[0], keys[2]]);
    assert.deepEqual(finalized, [keys[1]]);
    assert.deepEqual(view.cards, []);
    const releases = [];
    controller.onRemovalFinalized = (snapshot, pending) =>
        releases.push([snapshot.key, pending.map(member => member.key)]);
    controller.removeLayersWithUndo([keys[0],keys[2]]);
    t.mock.timers.tick(4000);
    assert.deepEqual(releases, [[keys[0],[keys[2]]],[keys[2],[]]]);
    assert.deepEqual(view.cards, []);
});

test("failed batch members retry independently without reattaching successful copies", async () => {
    const fixture = undoFixture();
    const {controller, adapter, view} = fixture;
    for (const id of ["a","b","c"]) await controller.show(catalogItem(id), adapter);
    const keys = controller.snapshots().map(layer => layer.key);
    controller.removeLayersWithUndo(keys);
    let attempts = 0;
    fixture.beforeRestore = async () => {
        if (++attempts === 2) throw new Error("Source unavailable");
    };
    await controller.undoLayerRemoval();
    assert.deepEqual(controller.snapshots().map(layer => layer.key), [keys[0], keys[2]]);
    assert.match(view.cards[0].error, /Source unavailable/);
    assert.equal(view.cards[0].label, "undo b");
    await controller.undoLayerRemoval();
    assert.deepEqual(controller.snapshots().map(layer => layer.key), keys);
    assert.equal(attempts, 4);
    assert.deepEqual(view.cards, []);
});

test("reset cancels the entire pending batch including later attachments", async () => {
    const fixture = undoFixture();
    const {controller, adapter, view} = fixture;
    for (const id of ["a","b"]) await controller.show(catalogItem(id), adapter);
    const keys = controller.snapshots().map(layer => layer.key);
    controller.removeLayersWithUndo(keys);
    const waiting = Promise.withResolvers();
    fixture.beforeRestore = () => waiting.promise;
    const undo = controller.undoLayerRemoval();
    controller.clear();
    waiting.resolve();
    await undo;
    assert.deepEqual(controller.snapshots(), []);
    assert.deepEqual(view.cards, []);
    assert.deepEqual(fixture.finalized, keys);
});

test("each explicit removal stays undoable, including the final layer, across internal removals", async () => {
    const { controller, view, adapter } = undoFixture();
    for (const id of ["a", "b", "c"]) await controller.show(catalogItem(id), adapter);
    controller.removeWithUndo(getCatalogItemKey(catalogItem("b")));
    controller.removeWithUndo(getCatalogItemKey(catalogItem("a")));
    controller.remove(catalogItem("c"));
    assert.equal(controller.snapshots().length, 0);
    assert.deepEqual(view.cards.map(card => card.snapshot.label), ["undo b", "undo a"]);
    await controller.undoLayerRemoval();
    assert.deepEqual(controller.snapshots().map(layer => layer.item.id), ["a"]);
    controller.removeWithUndo(getCatalogItemKey(catalogItem("a")));
    assert.equal(controller.snapshots().length, 0);
    assert.equal(view.cards.some(card => card.snapshot.label === "undo a"), true);
    await controller.undoLayerRemoval();
    await controller.undoLayerRemoval();
    assert.deepEqual(controller.snapshots().map(layer => layer.item.id), ["b", "a"]);
});

test("failed restoration keeps Undo for retry and never overwrites a re-added layer", async () => {
    const fixture = undoFixture();
    const { controller, view, adapter } = fixture;
    const item = catalogItem("a");
    const key = getCatalogItemKey(item);
    await controller.show(item, adapter);
    controller.removeWithUndo(key);
    fixture.beforeRestore = async () => { throw new Error("Source unavailable"); };
    await controller.undoLayerRemoval();
    assert.match(view.cards[0].error, /Source unavailable/);
    assert.equal(view.restoring, null);
    fixture.beforeRestore = async () => {};
    await controller.show(item, adapter);
    const readded = controller.getRecord(key);
    await controller.undoLayerRemoval();
    assert.equal(controller.getRecord(key), readded);
    assert.ok(view.cards[0].error);
    controller.remove(item);
    await controller.undoLayerRemoval();
    assert.equal(controller.snapshots().length, 1);
    assert.deepEqual(view.cards, []);
});

test("each layer removal expires after four seconds even when more layers are removed", async t => {
    t.mock.timers.enable({apis: ["Date", "setTimeout"]});
    const {controller, view, adapter, finalized} = undoFixture();
    for (const id of ["a", "b"]) await controller.show(catalogItem(id), adapter);
    controller.removeWithUndo(getCatalogItemKey(catalogItem("a")));
    const first = view.latestRemoval;
    t.mock.timers.tick(1000);
    controller.removeWithUndo(getCatalogItemKey(catalogItem("b")));
    const second = view.latestRemoval;
    t.mock.timers.tick(2999);
    assert.equal(view.cards.length, 2);
    assert.deepEqual(finalized, []);
    t.mock.timers.tick(1);
    assert.deepEqual(finalized, [first.snapshot.key]);
    assert.deepEqual(view.cards, [second]);
    await controller.undoLayerRemoval(first);
    assert.equal(controller.snapshots().length, 0);
    t.mock.timers.tick(1000);
    assert.deepEqual(view.cards, []);
    assert.deepEqual(finalized, [first.snapshot.key, second.snapshot.key]);
    assert.equal(view.latestRemoval, undefined);
    await controller.undoLayerRemoval();
    assert.equal(controller.snapshots().length, 0);
});

test("a layer Undo started before expiry can finish after four seconds", async t => {
    t.mock.timers.enable({apis: ["Date", "setTimeout"]});
    const fixture = undoFixture();
    const {controller, view, adapter} = fixture;
    await controller.show(catalogItem("slow"), adapter);
    controller.removeWithUndo(getCatalogItemKey(catalogItem("slow")));
    const loading = Promise.withResolvers();
    fixture.beforeRestore = () => loading.promise;
    t.mock.timers.tick(3999);
    const restoring = controller.undoLayerRemoval();
    t.mock.timers.tick(2000);
    loading.resolve();
    await restoring;
    assert.deepEqual(controller.snapshots().map(layer => layer.item.id), ["slow"]);
    assert.deepEqual(view.cards, []);
    assert.deepEqual(fixture.finalized, []);
});

test("reset invalidates a delayed Undo and removing another layer preserves both independent actions", async () => {
    for (const reset of [true, false]) {
        const fixture = undoFixture();
        const { controller, view, adapter } = fixture;
        for (const id of ["a", "b"]) await controller.show(catalogItem(id), adapter);
        controller.removeWithUndo(getCatalogItemKey(catalogItem("a")));
        let release;
        fixture.beforeRestore = () => new Promise(resolve => { release = resolve; });
        const undo = controller.undoLayerRemoval();
        if (reset) controller.clear({preserveLocal: true});
        else controller.removeWithUndo(getCatalogItemKey(catalogItem("b")));
        release();
        await undo;
        assert.deepEqual(controller.snapshots().map(layer => layer.item.id), reset ? [] : ["a"]);
        assert.deepEqual(view.cards.map(card => card.snapshot.label), reset ? [] : ["undo b"]);
        assert.deepEqual(fixture.finalized, reset ? [getCatalogItemKey(catalogItem("a"))] : []);
        if (reset) assert.equal(view.latestRemoval, undefined);
        fixture.beforeRestore = async () => {};
        await controller.undoLayerRemoval();
        assert.deepEqual(controller.snapshots().map(layer => layer.item.id), reset ? [] : ["b", "a"]);
    }
});

test("a source re-added while Undo is preparing is never overwritten at attachment", async () => {
    const { controller, adapter } = undoFixture();
    const item = catalogItem("race");
    const staged = await controller.stage(item, adapter);
    await controller.show(item, adapter);
    const existing = controller.getRecord(staged.key);
    assert.throws(() => controller.restoreStagedLayer(staged, 0), /already on the map/);
    assert.equal(controller.getRecord(staged.key), existing);
    assert.equal(controller.snapshots().length, 1);
});

test("owner cleanup invalidates in-flight Undo without extending its original deadline", async t => {
    t.mock.timers.enable({apis: ["Date", "setTimeout"]});
    const fixture = undoFixture();
    const { controller, adapter, view } = fixture;
    const item = catalogItem("a");
    await controller.show(item, adapter);
    controller.removeWithUndo(getCatalogItemKey(item));
    let release;
    fixture.beforeRestore = () => new Promise(resolve => { release = resolve; });
    const undo = controller.undoLayerRemoval();
    controller.removeOwned(adapter);
    release();
    await undo;
    assert.equal(controller.snapshots().length, 0);
    assert.equal(view.cards[0].snapshot.label, "undo a");
    const retry = controller.undoLayerRemoval();
    controller.removeOwned(adapter);
    t.mock.timers.tick(4000);
    release();
    await retry;
    assert.deepEqual(view.cards, []);
});

test("dismissing one card preserves neighboring Undo offers and their drawing positions", async () => {
    const { controller, view, adapter } = undoFixture();
    for (const id of ["a", "b", "c"]) await controller.show(catalogItem(id), adapter);
    controller.removeWithUndo(getCatalogItemKey(catalogItem("b")));
    const [middle] = view.cards;
    assert.equal(middle.cardIndex, 1);
    controller.removeWithUndo(getCatalogItemKey(catalogItem("a")));
    const bottom = view.cards[1];
    assert.equal(bottom.snapshot.label, "undo a");
    assert.equal(bottom.cardIndex, 2);
    view.handlers.onDismissRemoval(middle);
    assert.deepEqual(view.cards, [bottom]);
    assert.equal(bottom.cardIndex, 1);
    await controller.undoLayerRemoval(bottom);
    assert.deepEqual(controller.snapshots().map(layer => layer.item.id), ["c", "a"]);
    controller.removeWithUndo(getCatalogItemKey(catalogItem("c")));
    assert.equal(view.cards[0].cardIndex, 0);
    await controller.undoLayerRemoval();
    assert.deepEqual(controller.snapshots().map(layer => layer.item.id), ["c", "a"]);
});

test("dismissing an in-flight Undo prevents its delayed response from restoring the layer", async () => {
    const fixture = undoFixture();
    const { controller, view, adapter } = fixture;
    await controller.show(catalogItem("a"), adapter);
    controller.removeWithUndo(getCatalogItemKey(catalogItem("a")));
    let release;
    fixture.beforeRestore = () => new Promise(resolve => { release = resolve; });
    const undo = controller.undoLayerRemoval();
    controller.dismissLayerRemoval();
    assert.deepEqual(view.cards, []);
    release();
    await undo;
    assert.equal(controller.snapshots().length, 0);
    assert.deepEqual(view.cards, []);
});

test("legend inclusion changes presentation without changing visibility or requesting map tiles", async () => {
    const view = createView();
    let latest;
    const controller = new MapLayerController({ leafletMap: createMap(), view, onLayersChange: layers => { latest = layers; } });
    const item = catalogItem("legend"), key = getCatalogItemKey(item);
    await controller.show(item, createAdapter("Vector"));
    const render = controller.leafletLayers.render;
    controller.leafletLayers.render = () => { throw new Error("Legend changes must not restart rendering"); };
    controller.setLegendIncluded(key, false);
    assert.equal(latest[0].legendIncluded, false);
    assert.equal(latest[0].visible, true);
    assert.equal(view.layers[0].legendIncluded, false);
    assert.throws(() => controller.setLegendIncluded(key, "false"), /boolean/);
    controller.setLegendIncluded(key, true);
    assert.equal(latest[0].legendIncluded, true);
    controller.leafletLayers.render = render;
    controller.destroy();
});


test("opacity updates preserve rows and send rendering, owner persistence and composed consumers the current value", async () => {
    const doc = layerStackDocument(), view = new MapLayerStackView(doc);
    const calls = [], plans = [], saved = [], ownerSaves = [], timelineLayers = [];
    const visitorLayers = [];
    const edit = {key: null, close() { calls.push(["geometry-close"]); this.key = null; }};
    let controller;
    const source = await readFile(new URL("../../src/main.js", import.meta.url), "utf8");
    const start = source.indexOf("onLayersChange:", source.indexOf("const mapLayerController = new MapLayerController"));
    const end = source.indexOf("onOrderChange:", start);
    const observer = new Function("mapLegend", "layerStyleEditor", "mapFeatureHover", "savedMapViewController",
        "refreshCatalogMapAction", "annotations", "rasterSeries", "rasterVisualization", "vectorFeatureInspector",
        "vectorFilterControls", "modelFilterControls", "vectorFieldCalculator", "summarySampling", "models", "mapInspection",
        "temporalDatasets", "planning", "timeline", "refreshSpatialFilters", "mapInteractionTools", "rasterClips", "polygonGeometryEditor",
        "uploadsDialog", "annotationSessions", "CatalogAnalysisAccess", "showInspectionKey", "inspectedRaster", "catalogPaneControls",
        `${source.slice(source.indexOf("const analysisAccess ="), source.indexOf("const temporalDatasets ="))}
        let rasterClickSelected = true, featureAnalysis = null, heatMap = null; return ({${source.slice(start, end)}}).onLayersChange;`)(
        { update: layers => calls.push(["legend", layers]) }, { refresh: () => calls.push(["style"]) },
        { hide: () => calls.push(["hover"]) }, {
            scheduleRemember: () => { if (controller) saved.push(controller.snapshots()); },
            updateVisitorChanges: layers => visitorLayers.push(layers),
        },
        () => calls.push(["catalog"]), { observeLayerOrder: () => calls.push(["annotations-order"]) },
        { updateAvailableRasters: () => calls.push(["series"]) }, { syncVisibleLayers: () => calls.push(["raster-analysis"]) },
        { syncVisibleLayers: () => calls.push(["vector-analysis"]) }, { refresh: () => calls.push(["filter"]) },
        { refresh: () => calls.push(["model-filter"]) },
        { refresh: () => calls.push(["fields"]) },
        { refresh: () => calls.push(["summary"]) }, { refreshMapLayers: () => calls.push(["models"]) },
        { setClickResult() {}, closeHistogram() { calls.push(["histogram-close"]); } }, () => [],
        { refreshMapLayers: () => calls.push(["planning"]) },
        { setLayers: layers => timelineLayers.push(layers) },
        () => calls.push(["spatial-filters"]), { refresh: () => calls.push(["map-tools"]) },
        { syncLayerDownloads: () => calls.push(["downloads"]) }, edit,
        { syncMapActions: () => calls.push(["uploads"]) }, { syncLibrary: () => calls.push(["shared-layers"]) }, CatalogAnalysisAccess, () => {}, null, {refreshLayer() {}},
    );
    const map = createMap();
    controller = new MapLayerController({ leafletMap: map, view, onLayersChange: observer,
        leafletLayers: new LeafletLayerSet(map, { clear() {}, update: layers => plans.push(layers) }) });
    const adapter = createAdapter("Raster");
    adapter.opacityChanged = (record, opacity) => ownerSaves.push([record.entry.key, opacity]);
    await controller.show(catalogItem("bottom"), adapter);
    const top = catalogItem("top");
    await controller.show({...top, properties: {...top.properties,
        "eolab:license-access": {analyze: "disabled", allowed: {view: true, analyze: false}}}}, adapter);
    const key = getCatalogItemKey(catalogItem("top"));
    const rows = [...view.list.children];
    calls.length = saved.length = plans.length = timelineLayers.length = 0;
    visitorLayers.length = 0;
    for (const opacity of [0.4, 0, 0.75]) controller.setOpacity(key, opacity);
    assert.deepEqual([...view.list.children], rows, "controller uses the opacity-only view path");
    assert.deepEqual(calls.map(([name]) => name), Array(3).fill(["legend", "planning", "style", "hover"]).flat());
    assert.deepEqual(calls.filter(([name]) => name === "legend").map(([, layers]) => layers[0].opacity), [0.4, 0, 0.75]);
    assert.deepEqual(saved.map(layers => layers[0].opacity), [0.4, 0, 0.75], "autosave captures each latest value");
    assert.deepEqual(visitorLayers.map(layers => layers[0].opacity), [0.4, 0, 0.75], "reset review follows opacity edits");
    assert.deepEqual(timelineLayers.map(layers => layers[0].opacity), [0.4, 0, 0.75], "the timeline follows drawing visibility");
    assert.ok(timelineLayers.every(layers => layers[0].analysisRestriction === "Analysis disabled"));
    assert.deepEqual(ownerSaves, [[key, 0.4], [key, 0], [key, 0.75]], "annotation-style persistence hooks still run");
    assert.deepEqual(plans.map(layers => layers.find(layer => layer.layerName === "eolab:top")?.opacity), [0.4, undefined, 0.75]);
    assert.equal(controller.getLeafletLayer(key).opacity, 0.75);
    calls.length = 0;
    controller.reorder(key, 1);
    assert.ok(calls.some(([name]) => name === "model-filter"), "reordering refreshes inline polygon positions");
    calls.length = 0;
    controller.setVisible(key, false);
    for (const name of ["catalog", "uploads", "shared-layers", "annotations-order", "series", "raster-analysis", "vector-analysis", "filter", "fields", "summary", "models", "planning", "downloads", "spatial-filters", "map-tools"]) {
        assert.ok(calls.some(([called]) => called === name), `${name} still receives general layer changes`);
    }
    edit.key = key;
    controller.removeKey(key);
    assert.equal(edit.key, null);
    assert.equal(calls.filter(([name]) => name === "geometry-close").length, 1);
    controller.destroy();
});

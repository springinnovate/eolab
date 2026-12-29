import test from "node:test";
import assert from "node:assert/strict";
import { AnnotationController } from "../../src/annotations/controller.js";
import { exportAnnotationGeoJSON } from "../../src/annotations/geojson.js";
import { AnnotationModel, readAnnotationLayers } from "../../src/annotations/model.js";
import { MapLayerController } from "../../src/map-layers/controller.js";
import { FakeRasterControlDocument } from "../../test-support/raster/fake-controls-document.js";

/**
 * Connect annotation ordering to the real layer controller without drawing DOM controls.
 * @return {Object} Annotation owner, layer stack, saved documents and source adapter.
 */
function fixture() {
    const saved = [];
    const annotations = Object.create(AnnotationController.prototype);
    Object.assign(annotations, { model: new AnnotationModel(), layers: new Map(), loaded: false, orderRestored: false,
        save() { saved.push(this.model.document()); } });
    const layers = new MapLayerController({
        leafletMap: { removeLayer() {} },
        view: { bind() {}, render() {}, setStatus() {}, announceStatus() {} },
        onLayersChange: snapshots => annotations.observeLayerOrder(snapshots),
        onOrderChange: snapshots => annotations.observeLayerOrder(snapshots, true),
    });
    annotations.mapLayers = layers;
    const adapter = {
        tileErrorMessage: "Test tiles unavailable", label: item => item.id, publish: async () => ({}), createState: () => ({}), snapshot: () => ({}),
        renderDescriptor: () => ({ layerName: "test", styleName: "test", styleDefinition: {} }),
        createLayer: () => ({ addTo() { return this; }, setOpacity() {}, setZIndex() {} }),
    };
    return { annotations, layers, saved, adapter };
}

/**
 * Load saved annotations through the layer boundary, as the annotation owner does on startup.
 * @param {Object} context Fixture with annotation and map-layer owners.
 * @param {Object} document Previously saved annotation document.
 * @return {void}
 */
function loadAnnotations({ annotations, layers, adapter }, document) {
    annotations.model.layers = readAnnotationLayers(document);
    for (const layer of [...annotations.model.layers].reverse()) {
        layers.addLocal({ key: `local:annotation:${layer.id}`, label: layer.name, visible: layer.visible }, adapter);
        annotations.layers.set(layer.id, {});
    }
    annotations.loaded = true;
}

/** Connect the real drawing and map controls without starting a browser.
 * @return {Object} Owners with in-memory storage, map and controls.
 */
function controlsFixture() {
    const {annotations, layers, saved} = fixture();
    const labels = [];
    Object.assign(annotations, {
        document: new FakeRasterControlDocument(), controls: new Map(), clearedFilterLayerIds: new Set(),
        shared: new Map(), sharedLayerIds: new Set(), inspectionMatches: [], styleEditingEnabled: true, onHoverInvalidated() {},
        panel: { registerLayerControls() {}, renameLayer(key, name) { labels.push([key, name]); } },
        map: { getPane() {} }, labelLayout: {register() {}, schedule() {}},
        leaflet: { DomUtil: { create: () => ({style: {}}) }, svg() {}, featureGroup: () => ({ addTo() {} }) },
    });
    return {annotations, layers, saved, labels};
}

test("a bound drawing reopens with its legend choice after a device-only reload", () => {
    const {annotations, layers, saved} = controlsFixture();
    const layer = annotations.model.createLayer();
    layer.workspaceBinding = "survey:parcels";
    layer.drawingSource = {id: "11111111-1111-4111-8111-111111111111", sourceName: layer.name,
        revision: 1, canEdit: false, pending: false};
    layer.legendIncluded = false;
    annotations.attachLayer(layer);
    annotations.loaded = true;
    annotations.restoreLayerOrder();
    assert.equal(layers.snapshots()[0].legendIncluded, false);
    layers.setLegendIncluded(`local:annotation:${layer.id}`, true);
    const [reopened] = readAnnotationLayers(saved.at(-1));
    assert.equal(reopened.legendIncluded, true);
});

test("standard layer rename and restore stay in sync with saved drawings and their controls", () => {
    const {annotations, layers, saved, labels} = controlsFixture();
    const layer = annotations.model.createLayer();
    const key = `local:annotation:${layer.id}`;
    const original = layer.name;
    annotations.attachLayer(layer);
    assert.equal(layers.snapshots()[0].sourceName, original);
    assert.equal(layers.snapshots()[0].canShowAsReference, true);
    layers.renameLayer(key, "  Survey sites  ");
    assert.deepEqual(labels.at(-1), [key, "Survey sites"]);
    assert.equal(annotations.controls.get(layer.id).draw.getAttribute("aria-label"), "Edit geometry: Survey sites");
    const [restored] = readAnnotationLayers(saved.at(-1));
    assert.equal(restored.name, "Survey sites");
    const {source} = annotations.createLayerAttachment(restored);
    assert.equal(source.sourceName, original);
    assert.equal(source.customName, "Survey sites");
    assert.equal(annotations.model.createLayer().name, "User vector layer 2");
    annotations.renameDrawing(layer.id, "Wetlands");
    assert.equal(layers.snapshots()[0].label, "Wetlands");
    assert.equal(layers.snapshots()[0].sourceName, original);
    layers.renameLayer(key, null);
    assert.equal(layer.name, original);
    assert.equal(layers.snapshots()[0].customName, null);
    assert.deepEqual(labels.at(-1), [key, original]);

    const session = {name: "Survey", collections: [], contributors: [], canContribute: false};
    annotations.updateSharedLayer(layer.id, session);
    assert.equal(layers.snapshots()[0].canShowAsReference, true);
    layers.renameLayer(key, "My survey");
    annotations.updateSharedLayer(layer.id, session);
    assert.equal(layers.snapshots()[0].label, "My survey");
    assert.equal(annotations.shared.get(layer.id).name, "Survey");
    layers.renameLayer(key, null);
    assert.equal(layer.name, "Survey");
    assert.equal(annotations.shared.get(layer.id).canContribute, false);
});

test("annotation positions round trip between Catalog layers whichever startup load finishes first", async () => {
    const model = new AnnotationModel();
    const bottom = model.createLayer(), middle = model.createLayer(), top = model.createLayer();
    [top.position, middle.position, bottom.position] = [0, 2, 4];
    middle.visible = false;
    const document = model.document();
    for (const annotationFirst of [true, false]) {
        const context = fixture();
        const { annotations, layers, saved, adapter } = context;
        if (annotationFirst) loadAnnotations(context, document);
        const staged = await Promise.all(["raster", "vector"].map(id => layers.stage({ collection: "catalog", id }, adapter)));
        layers.commitStaged(staged);
        if (!annotationFirst) loadAnnotations(context, document);
        assert.equal(saved.length, 0, "startup insertions must not overwrite saved positions");
        annotations.restoreLayerOrder();
        const order = layers.snapshots().map(layer => layer.key);
        assert.deepEqual(order, [`local:annotation:${top.id}`, staged[0].key,
            `local:annotation:${middle.id}`, staged[1].key, `local:annotation:${bottom.id}`]);
        assert.equal(layers.getRecord(`local:annotation:${middle.id}`).entry.visible, false);
        assert.deepEqual(annotations.model.document(), document);
        layers.reorder(staged[1].key, 0);
        assert.deepEqual(saved.at(-1).layers.map(layer => layer.position), [1, 3, 4]);
        annotations.restoreLayerOrder();
        assert.equal(layers.snapshots()[0].key, staged[1].key, "startup order applies only once");
    }
});

for (const firstAttempt of ["succeeds", "fails", "becomes stale"]) {
    test(`a late Catalog addition preserves both drawings when recovery ${firstAttempt}`, async () => {
        const context = fixture();
        const {annotations, layers, saved, adapter} = context;
        const model = new AnnotationModel();
        const layer = model.createLayer();
        layer.polygons = [{id: "ridge", name: "Ridge", note: "Local", vertices: [[0, 0], [2, 0], [1, 2]]}];
        const server = exportAnnotationGeoJSON(layer);
        server.features[0].properties.note = "Shared";
        loadAnnotations(context, model.document());
        annotations.restoreLayerOrder();
        const publication = Promise.withResolvers();
        const adding = layers.show({collection: "catalog", id: "rain"}, {...adapter, publish: () => publication.promise});
        const writing = Promise.withResolvers(), commit = Promise.withResolvers();
        // Use the real save loop and delay the device write or its completion.
        Object.assign(annotations, {
            save: AnnotationController.prototype.save, resetDrawings: [],
            shared: new Map([[layer.id, {canContribute: true}]]), drawingSaveErrors: new Map(),
            unavailableDrawingSources: new Set(), status: {}, retryButton: {}, refreshLayer: () => layers.render(),
            storage: {
                /** Hold the first recovery while the Catalog layer joins the map.
                 * @param {import("../../src/annotations/model.js").AnnotationDocument} document Staged drawings.
                 * @param {import("../../src/annotations/model.js").AnnotationLayer[]} _reset Unused Undo reset copy.
                 * @param {()=>boolean} [isCurrent] Recovery guard checked just before the write.
                 * @return {Promise<void>} Completion of the simulated transaction.
                 * @throws {Error} If stale or the transaction fails.
                 */
                async save(document, _reset, isCurrent) {
                    if (isCurrent) {
                        writing.resolve();
                        if (firstAttempt === "becomes stale") await commit.promise;
                        if (!isCurrent()) throw new Error("Drawing changed");
                    }
                    await commit.promise;
                    if (isCurrent && firstAttempt === "fails" && !saved.length) throw new Error("Write failed");
                    saved.push(document);
                },
            },
        });
        const recovery = annotations.recoverSharedContribution(layer.id, server, () => true);
        await writing.promise;
        publication.resolve({});
        await adding;
        commit.resolve();
        if (firstAttempt !== "succeeds") {
            await assert.rejects(recovery, firstAttempt === "fails" ? /Write failed/ : /Drawing changed/);
            assert.deepEqual(readAnnotationLayers(saved.at(-1)), [{...layer, position: 1}]);
            await annotations.recoverSharedContribution(layer.id, server, () => true);
        } else await recovery;
        const reopened = readAnnotationLayers(saved.at(-1));
        assert.equal(reopened.length, 2);
        const [copy, shared] = reopened;
        assert.equal(copy.offMap, true);
        assert.deepEqual(copy.polygons, layer.polygons);
        assert.equal(shared.id, layer.id);
        assert.equal(shared.position, 1);
        assert.equal(shared.polygons[0].note, "Shared");
        const contribution = annotations.sharableLayers().find(item => item.id === layer.id);
        assert.deepEqual(contribution.collection, exportAnnotationGeoJSON(shared));
    });
}

test("unavailable Catalog layers clamp saved positions while preserving annotation order", () => {
    const model = new AnnotationModel();
    const second = model.createLayer(), first = model.createLayer();
    first.position = 3; second.position = 8;
    const context = fixture();
    loadAnnotations(context, model.document());
    context.annotations.restoreLayerOrder();
    assert.deepEqual(context.saved.at(-1).layers.map(layer => [layer.id, layer.position]), [[first.id, 0], [second.id, 1]]);
});

test("remembered map order wins over shared-layer positions changed in a published map", () => {
    const model = new AnnotationModel();
    const first = model.createLayer(), imported = model.createLayer(), last = model.createLayer();
    first.position = 9; imported.position = 1; last.position = 0;
    const context = fixture();
    loadAnnotations(context, model.document());
    context.layers.restoreOrder([first, last, imported].map(layer => `local:annotation:${layer.id}`));
    context.annotations.restoreLayerOrder({ mapOrderedLayerIds: [first.id, last.id] });
    assert.deepEqual(context.layers.snapshots().map(layer => layer.key), [first, imported, last].map(layer => `local:annotation:${layer.id}`));
});

test("a user reorder before startup finishes replaces the saved annotation position", async () => {
    const model = new AnnotationModel();
    const annotation = model.createLayer();
    annotation.position = 0;
    const context = fixture();
    const staged = await context.layers.stage({ collection: "catalog", id: "raster" }, context.adapter);
    context.layers.commitStaged([staged]);
    loadAnnotations(context, model.document());
    context.layers.reorder(`local:annotation:${annotation.id}`, 1);
    context.annotations.restoreLayerOrder();
    assert.deepEqual(context.layers.snapshots().map(layer => layer.key), [staged.key, `local:annotation:${annotation.id}`]);
    assert.equal(context.saved.at(-1).layers[0].position, 1);
});

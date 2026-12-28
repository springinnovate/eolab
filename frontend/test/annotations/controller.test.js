import test from "node:test";
import assert from "node:assert/strict";
import { AnnotationController } from "../../src/annotations/controller.js";
import { AnnotationSessionsController } from "../../src/annotation-sessions/controller.js";
import { AnnotationLayerControls } from "../../src/annotations/layer-controls.js";
import { PointInspectionView } from "../../src/point-inspection-view.js";
import { FakeRasterControlDocument } from "../../test-support/raster/fake-controls-document.js";
import { AnnotationStorage } from "../../src/annotations/storage.js";
import { AnnotationModel, readAnnotationLayers } from "../../src/annotations/model.js";
import { exportAnnotationGeoJSON } from "../../src/annotations/geojson.js";
import { EMPTY_VECTOR_FILTER } from "../../src/vector/filter.js";

/**
 * Connect controller status behavior to a model and minimal browser/storage substitutes.
 * @return {AnnotationController} Controller with closed panel and successful empty storage.
 */
function controller() {
    const annotations = Object.create(AnnotationController.prototype);
    Object.assign(annotations, {
        model: new AnnotationModel(), layers: new Map(), shared: new Map(), sharedLayerIds: new Set(), redoPoints: [], mapSlug: null,
        drawingSaveErrors: new Map(), unavailableDrawingSources: new Set(), deviceSaveError: null,
        downloadDialog: { async choose(filename) { return filename; } }, exportInProgress: false, loaded: true, dirty: false, saving: false, pendingSave: false,
        controls: new Map(), clearedFilterLayerIds: new Set(), inspectionMatches: [], inspectedPolygon: null, onHoverInvalidated() {},
        panel: { open: false, show() { this.open = true; }, showLayer(key) { this.open = true; this.selectedKey = key; } }, status: { textContent: "" }, storageStatus: { textContent: "", hidden: true },
        fileStatus: { textContent: "", classList: { add() {}, remove() {} } },
        retryButton: { hidden: true }, drawButton: { disabled: true },
        storage: { async load() { return []; }, async save() {} },
        document: { createElement() { return { remove() {} }; } },
    });
    return annotations;
}

test("contributor zoom uses current saved geometry for that person and layer without changing filters or ownership", () => {
    const annotations = controller();
    const layer = annotations.model.createLayer();
    layer.polygons = [{ id: "own-polygon", vertices: [[10, 20], [12, 20], [10, 22]] }];
    layer.filter = { enabled: true, match: "all", rules: [{ field: "name", operator: "eq", value: "matches nothing" }] };
    layer.visible = false;
    annotations.model.createLayer().polygons = [{ id: "unrelated", vertices: [[-100, -50]] }];
    const contributors = [{ id: "own", own: true }, { id: "peer", own: false }, { id: "empty", own: false }];
    const peer = { id: "peer-polygon", contributorId: "peer", vertices: [[30, 40], [32, 40], [30, 42]] };
    annotations.shared.set(layer.id, { contributors, polygons: [peer], canContribute: false });
    const fits = [];
    annotations.leaflet = { latLngBounds: () => ({ points: [], extend(point) { this.points.push(point); }, isValid() { return this.points.length > 0; } }) };
    annotations.map = { fitBounds: (bounds, options) => fits.push({ points: bounds.points, options }) };
    const before = structuredClone(layer);
    annotations.zoomToContributorPolygons(layer.id, "own");
    assert.deepEqual(fits[0], { points: [[20, 10], [20, 12], [22, 10]], options: { padding: [40, 40], maxZoom: 12 } });
    annotations.zoomToContributorPolygons(layer.id, "peer");
    assert.deepEqual(fits[1].points, [[40, 30], [40, 32], [42, 30]], "read-only viewers can zoom to peers");
    assert.deepEqual(layer, before, "zoom leaves visibility, filters, polygons and ownership unchanged");
    peer.vertices = [[35, 45], [36, 45], [35, 46]];
    annotations.zoomToContributorPolygons(layer.id, "peer");
    assert.deepEqual(fits[2].points, [[45, 35], [45, 36], [46, 35]], "later clicks use updated geometry");
    annotations.model.draft = { layerId: layer.id, polygon: { vertices: [[-80, -40]] } };
    annotations.zoomToContributorPolygons(layer.id, "own");
    assert.deepEqual(fits[3].points, fits[0].points, "unfinished edits are excluded");
    annotations.zoomToContributorPolygons(layer.id, "empty");
    annotations.zoomToContributorPolygons(layer.id, "unknown");
    annotations.zoomToContributorPolygons("removed-layer", "peer");
    annotations.shared.get(layer.id).polygons = [];
    annotations.zoomToContributorPolygons(layer.id, "peer");
    layer.polygons = [];
    annotations.zoomToContributorPolygons(layer.id, "own");
    assert.equal(fits.length, 4, "empty, unloaded, removed or unknown contributions leave the map unchanged");
});

test("shared viewer keeps private layers stored but never attaches or exposes them as summary targets", async () => {
    const annotations = controller();
    const privateLayer = annotations.model.createLayer("Private notes");
    privateLayer.name = "Private notes";
    const original = annotations.model.document();
    const attached = [];
    annotations.storage.load = async () => structuredClone(original.layers);
    annotations.attachLayer = layer => { attached.push(layer.id); annotations.layers.set(layer.id, {}); };
    await annotations.load({ attachSavedLayers: false });
    assert.deepEqual(attached, []);
    assert.deepEqual(annotations.summaryTargets(), []);
    await annotations.restoreSharedContribution("Included shared layer", { type: "FeatureCollection", features: [] });
    assert.equal(attached.length, 1);
    assert.equal(annotations.model.layer(privateLayer.id).name, "Private notes");
    assert.equal(annotations.sharableLayers().some(layer => layer.id === privateLayer.id), true, "private data is retained during saves");
    assert.equal(annotations.summaryTargets().length, 1);
});

test("root startup retains cached polygons but attaches shared layers only when its saved map asks for them", async () => {
    const annotations = controller();
    const root = annotations.model.createLayer("Root layer");
    const visited = annotations.model.createLayer("Published-map layer");
    const imported = annotations.model.createLayer("Imported polygons");
    const original = annotations.model.document();
    annotations.storage.load = async () => structuredClone(original.layers);
    const attached = [];
    annotations.attachLayer = layer => { attached.push(layer.id); annotations.layers.set(layer.id, {}); };
    await annotations.load({ sharedLayerIds: [root.id, visited.id] });
    assert.deepEqual(attached, [imported.id]);
    assert.equal(annotations.sharableLayers().length, 3, "cached edits remain available off-map");
    await annotations.restoreSharedContribution(root.name, exportAnnotationGeoJSON(root), { localId: root.id });
    assert.equal(annotations.isLayerOnMap(root.id), true);
    assert.equal(annotations.isLayerOnMap(visited.id), false);
    assert.deepEqual(annotations.model.layer(visited.id), visited);
});

/** Connect the drawing lifecycle to the real model and recorded presentation/save boundaries.
 * @return {Object} Controller, layer and observed UI transitions.
 */
function drawingController() {
    const annotations = controller();
    const layer = annotations.model.createLayer("Habitat areas");
    const calls = [];
    annotations.controls = new Map([[layer.id, { clearPolygonInspection() {}, refresh() { calls.push("controls"); } }]]);
    annotations.layers = new Map();
    annotations.undoButton = {};
    annotations.onEditingChange = editing => calls.push(["editing", editing]);
    annotations.mapLayers = { setVisible() {} };
    annotations.editor = {
        render(draft, message, style, name) { calls.push(["render", !!draft, name, message]); },
        focusTextField(field) { calls.push(["focus", field]); },
        showSaveStatus(status, message) { calls.push(["status", status, message]); },
    };
    annotations.refreshLayer = (...args) => calls.push(["refresh", ...args]);
    return { annotations, layer, calls };
}

/** Connect private layer creation to existing drawing and device-save boundaries.
 * @return {{annotations:AnnotationController,calls:Array<unknown[]|string>}} Empty annotation controller and observed editor/layer actions.
 */
function privateDrawingController() {
    const { annotations, calls } = drawingController();
    annotations.model = new AnnotationModel();
    annotations.controls.clear();
    annotations.attachLayer = layer => {
        calls.push(["attach", layer.id]);
        annotations.layers.set(layer.id, { setEditingPolygon() {}, setInspectedPolygon() {} });
        annotations.controls.set(layer.id, { clearPolygonInspection() {} });
    };
    return { annotations, calls };
}

test("Draw polygon creates a private device layer whose saved polygons enter ordinary analysis targets", async () => {
    const { annotations, calls } = privateDrawingController();
    const saved = [];
    annotations.storage.save = async document => saved.push(structuredClone(document));
    annotations.drawPrivatePolygon();
    await annotations.savePromise;
    const [layer] = annotations.model.layers;
    assert.equal(layer.name, "User vector layer 1");
    assert.equal(annotations.shared.size, 0);
    assert.equal(annotations.layers.has(layer.id), true);
    assert.equal(annotations.panel.selectedKey, `local:annotation:${layer.id}`);
    assert.equal(annotations.model.draft.layerId, layer.id);
    assert.equal(calls.some(call => call[0] === "editing" && call[1]), true);
    annotations.model.updateDraftText("Assessment forest", "Private sketch");
    [[0, 0], [2, 0], [1, 2]].forEach(point => annotations.model.addVertex(point));
    assert.deepEqual(saved[0].layers[0].polygons, [], "unfinished drawing is never persisted");
    assert.deepEqual(annotations.summaryTargets()[0].polygons, [], "unfinished drawing is never sampled");
    annotations.finishPolygon();
    await annotations.savePromise;
    assert.equal(annotations.model.draft, null);
    assert.equal(annotations.summaryTargets()[0].polygons[0].note, "Private sketch");
    assert.deepEqual(readAnnotationLayers(saved.at(-1)), annotations.model.layers);
    assert.equal(annotations.shared.size, 0, "saving never creates a shared membership");
});

test("Reset map sets aside personal drawings on and off the map until Undo reset ends", async () => {
    const {annotations} = privateDrawingController();
    const saved = [];
    annotations.storage.save = async (document, pending) => saved.push(structuredClone({document, pending}));
    annotations.drawPrivatePolygon();
    const [layer] = annotations.model.layers;
    [[0, 0], [2, 0], [1, 2]].forEach(point => annotations.model.addVertex(point));
    annotations.finishPolygon();
    layer.visible = false;
    layer.opacity = 0.35;
    const other = annotations.model.createLayer();
    other.offMap = true;
    const top = annotations.createPrivateLayer();
    layer.position = 2;
    const shared = annotations.model.createLayer();
    annotations.sharedLayerIds.add(shared.id);
    const linked = annotations.model.createLayer();
    linked.drawingSource = {id: "linked"};
    annotations.model.deleted = {layerId: layer.id};
    annotations.undoButton.hidden = false;
    const original = structuredClone(layer);
    const key = `local:annotation:${layer.id}`;
    const topKey = `local:annotation:${top.id}`;
    const order = [topKey, "roads", key];
    const attached = new Map([[key, layer], [topKey, top]]);
    annotations.orderRestored = true;
    annotations.restoredLayers = new WeakMap();
    annotations.mapLayers = {
        captureLayerSnapshot: key => ({key, local: structuredClone(attached.get(key)), index: order.indexOf(key)}),
        /** Detach a drawing and keep its device copy. @param {string} key Map row. @return {void} */
        removeKey(key) {
            const drawing = attached.get(key);
            drawing.offMap = true;
            annotations.layers.delete(drawing.id);
            order.splice(order.indexOf(key), 1);
        },
        restoreLayerSnapshot: (snapshot, current) => annotations.restoreRemovedLayer(snapshot, current),
        snapshots: () => order.map(key => ({key})),
        /** Reproduce the order notification for each restored drawing.
         * @param {string} key Restored map row. @param {number} index Top-first position. @return {void}
         */
        reorder(key, index) {
            order.splice(order.indexOf(key), 1);
            order.splice(index, 0, key);
            annotations.observeLayerOrder(this.snapshots(), true);
        },
    };
    const attach = annotations.attachLayer;
    annotations.attachLayer = value => {
        attach(value);
        order.unshift(`local:annotation:${value.id}`);
        annotations.observeLayerOrder(annotations.mapLayers.snapshots());
    };
    await annotations.save();
    const reset = annotations.resetPersonalDrawings();
    await annotations.savePromise;
    assert.deepEqual(order, ["roads"]);
    assert.deepEqual(annotations.summaryTargets(), []);
    assert.equal(annotations.undoButton.hidden, true);
    assert.equal(annotations.model.deleted, null);
    assert.deepEqual(saved.at(-1).document.layers, [linked, shared]);
    assert.deepEqual(saved.at(-1).pending.map(item => item.id), [top.id, other.id, layer.id]);
    await reset.restore(() => true);
    assert.deepEqual(order, [topKey, "roads", key]);
    assert.deepEqual(annotations.model.layers.filter(item => annotations.isPersonalDrawing(item)).map(item => item.id),
        [top.id, other.id, layer.id], "temporary map positions do not reorder the drawing library");
    assert.deepEqual(annotations.model.layer(layer.id), original);
    assert.equal(annotations.isLayerOnMap(other.id), false);
    assert.deepEqual(annotations.model.layer(other.id), other);
    assert.equal(annotations.model.deleted, null);

    const nextReset = annotations.resetPersonalDrawings();
    await annotations.savePromise;
    const added = annotations.createPrivateLayer();
    nextReset.discard();
    await annotations.savePromise;
    assert.deepEqual(saved.at(-1).document.layers, [added, linked, shared]);
    assert.equal(saved.at(-1).pending?.length ?? 0, 0);
});

test("retained drawings stay off the map across reloads and can be restored without losing edits", async () => {
    const {annotations} = privateDrawingController();
    const layer = annotations.model.createLayer();
    const shared = annotations.model.createLayer();
    const original = structuredClone(layer);
    layer.offMap = true;
    annotations.renameDrawing(layer.id, "Recovered wetlands");
    await annotations.savePromise;
    assert.equal(layer.originalName, original.name);
    const document = annotations.model.document();
    annotations.storage.load = async () => readAnnotationLayers(document);
    await annotations.load({sharedLayerIds: [shared.id]});
    assert.equal(annotations.summaryTargets().length, 0);
    assert.deepEqual(annotations.model.layers.filter(item => annotations.isPersonalDrawing(item)), [layer]);
    annotations.restoredLayers = new WeakMap();
    const key = `local:annotation:${layer.id}`;
    annotations.mapLayers = {reorder() {}, snapshots: () => [{key}]};
    await annotations.restoreRemovedLayer({key, local: original, index: 0}, () => true);
    assert.equal(annotations.model.layers.length, 2);
    assert.equal(annotations.model.layer(layer.id).name, "Recovered wetlands");
    assert.equal(annotations.model.layer(layer.id).offMap, undefined);
    assert.equal(annotations.summaryTargets().length, 1);
});

test("publication omits only attached device drawings and editing a linked copy identifies its audience", () => {
    const { annotations, layer } = drawingController();
    const shared = annotations.model.createLayer("Community");
    annotations.model.createLayer("Off the map").offMap = true;
    annotations.sharedLayerIds.add(shared.id);
    annotations.layers.set(shared.id, {});
    annotations.layers.set(layer.id, { setEditingPolygon() {}, setInspectedPolygon() {} });
    layer.visible = false;
    assert.deepEqual(annotations.deviceDrawingNames(), [layer.name]);
    layer.drawingSource = {id: "shared-by-link", canEdit: true};
    assert.deepEqual(annotations.deviceDrawingNames(), []);
    let permissions;
    annotations.editor.render = (...args) => { permissions = args.at(-1); };
    annotations.beginPolygon(layer.id);
    assert.equal(permissions.linked, true);
});

test("Edit geometry picks a visible saved polygon only on entry and leaves the next outline independent", async () => {
    const {annotations, layer} = drawingController();
    const saved = {id: "west", name: "West", note: "", vertices: [[0, 0], [2, 0], [0, 2]]};
    layer.polygons.push(saved);
    const peer = {id: "peer", name: "East"};
    annotations.layers.set(layer.id, {
        setEditingPolygon() {}, setInspectedPolygon() {},
        polygonsAt: ({lng, lat}) => lng === 0.5 && lat === 1 ? [peer, saved] : [peer],
    });
    annotations.beginPolygon(layer.id);
    annotations.addDrawingPoint([0.5, 1]);
    assert.equal(annotations.model.draft.isNew, false);
    assert.equal(annotations.model.draft.polygon.id, saved.id);
    annotations.model.draft.polygon.vertices[0] = [-1, 0];
    assert.deepEqual(saved.vertices[0], [0, 0]);
    annotations.finishPolygon();
    await annotations.savePromise;
    assert.deepEqual(layer.polygons[0].vertices[0], [-1, 0]);
    annotations.beginPolygon(layer.id);
    annotations.addDrawingPoint([3, 4]);
    assert.equal(annotations.model.draft.isNew, true);
    annotations.addDrawingPoint([0.5, 1]);
    annotations.addDrawingPoint([3, 1]);
    annotations.finishPolygon();
    annotations.addDrawingPoint([0.5, 1]);
    assert.deepEqual(annotations.model.draft.polygon.vertices, [[0.5, 1]]);
    assert.equal(annotations.model.draft.isNew, true);
    await annotations.savePromise;
});

test("a filter request returns just one saved polygon and releases the map", async () => {
    const {annotations, calls} = privateDrawingController();
    const results = [];
    const finished = new Promise(resolve => annotations.drawPrivatePolygon(result => {
        results.push(result);
        resolve();
    }));
    [[0, 0], [2, 0], [1, 2]].forEach(point => annotations.addDrawingPoint(point));
    annotations.finishPolygon();
    await finished;
    assert.deepEqual(results, [`local:annotation:${annotations.model.layers[0].id}`]);
    assert.deepEqual(calls.filter(call => call[0] === "editing").at(-1), ["editing", false]);
    assert.equal(annotations.hasUnsavedChanges(), false);
});

test("invalid closure, point undo and redo keep the outline editable without persisting it", async () => {
    const {annotations, layer} = drawingController();
    annotations.beginPolygon(layer.id);
    const crossing = [[0, 0], [3, 3], [0, 3], [3, 0]];
    crossing.forEach(point => annotations.addDrawingPoint(point));
    assert.throws(() => annotations.finishPolygon(), /edges cross/);
    assert.deepEqual(annotations.model.draft.polygon.vertices, crossing);
    annotations.changeLastPoint(false);
    annotations.changeLastPoint(true);
    assert.deepEqual(annotations.model.draft.polygon.vertices, crossing);
    annotations.changeLastPoint(false);
    annotations.addDrawingPoint([-1, 2]);
    annotations.changeLastPoint(true);
    assert.equal(layer.polygons.length, 0);
    annotations.finishPolygon();
    annotations.finishPolygon();
    await annotations.savePromise;
    assert.equal(layer.polygons.length, 1);
    assert.deepEqual(layer.polygons[0].vertices.at(-1), [-1, 2]);
});

test("after closing a contribution, loss of permission protects the saved polygon", async () => {
    const {annotations, layer, calls} = drawingController();
    const sharing = {contributors: [], polygons: [], canContribute: true};
    annotations.shared.set(layer.id, sharing);
    annotations.beginPolygon(layer.id);
    [[0, 0], [2, 0], [1, 2]].forEach(point => annotations.addDrawingPoint(point));
    annotations.finishPolygon();
    await annotations.savePromise;
    assert.deepEqual(calls.at(-1), ["status", "Sharing…", ""]);
    sharing.canContribute = false;
    annotations.changePolygonText("Changed", "Unsaved");
    assert.throws(() => annotations.commitReviewText(), /Join this layer/);
    assert.throws(() => annotations.undoClose(), /Join this layer/);
    assert.throws(() => annotations.addDrawingPoint([2, 3]), /Join this layer/);
    assert.equal(layer.polygons[0].name, "Polygon 1");
    assert.equal(annotations.model.draft, null);
});

test("private layer creation preserves an existing draft and creates no extra layer", async () => {
    const { annotations, calls } = privateDrawingController();
    annotations.drawPrivatePolygon();
    await annotations.savePromise;
    annotations.model.updateDraftText("Keep this", "Unfinished notes");
    annotations.model.addVertex([2, 3]);
    const before = structuredClone(annotations.model.draft);
    const beforeLayers = annotations.model.document();
    annotations.drawPrivatePolygon();
    assert.deepEqual(annotations.model.draft, before);
    assert.deepEqual(annotations.model.document(), beforeLayers);
    assert.match(calls.filter(call => call[0] === "render").at(-1)[3], /Finish or cancel/);
    assert.equal(calls.filter(call => call[0] === "attach").length, 1);
});

test("private drawing cannot replace polygons while device storage is unavailable", async () => {
    const { annotations } = privateDrawingController();
    annotations.loaded = false;
    annotations.storage.load = async () => { throw new Error("Cannot open database"); };
    let writes = 0;
    annotations.storage.save = async () => { writes++; };
    await annotations.load();
    annotations.drawPrivatePolygon();
    assert.equal(annotations.drawButton.disabled, true);
    assert.equal(annotations.model.layers.length, 0);
    assert.equal(annotations.model.draft, null);
    assert.equal(writes, 0);
    assert.match(annotations.status.textContent, /Cannot open database/);
});

/** Resolve a simulated IndexedDB read once the storage adapter has attached a handler.
 * @param {Object|undefined} result Database or current record.
 * @return {Object} Pending read request.
 */
function storageRead(result) {
    const pending = {result};
    queueMicrotask(() => pending.onsuccess());
    return pending;
}

test("opening another tab after reset leaves Undo reset writable until a genuine edit", async () => {
    let saved;
    const database = {open: () => storageRead({
        /** Start a read or revision-checked write. @return {Object} Simulated transaction. */
        transaction() {
            const transaction = {
                objectStore: () => ({
                    get: () => storageRead(structuredClone(saved)),
                    /** Commit the browser's record. @param {Object} value Saved layers and revision. @return {void} */
                    put(value) {
                        saved = structuredClone(value);
                        queueMicrotask(() => transaction.oncomplete());
                    },
                }),
                /** Notify the writer that its revision was stale. @return {void} */
                abort() { queueMicrotask(() => transaction.onabort()); },
            };
            return transaction;
        },
    })};
    const original = new AnnotationStorage(database), other = new AnnotationStorage(database);
    const drawings = new AnnotationModel();
    const layer = drawings.createLayer();
    await original.load();
    await original.save(new AnnotationModel().document(), [layer]);
    assert.deepEqual(saved.resetDrawings, [layer]);
    assert.deepEqual(await other.load(), []);
    assert.equal(saved.resetDrawings, undefined);
    await original.save(drawings.document());
    assert.deepEqual(saved.document.layers, [layer]);
    await assert.rejects(other.save(new AnnotationModel().document()), /another tab/);
    await assert.rejects(original.save(new AnnotationModel().document(), [], () => false), /changed/);
    assert.deepEqual(saved.document.layers, [layer]);
});

test("a missing layer position preserves the entire stored document and explains the disabled drawing controls", async () => {
    const {annotations} = privateDrawingController();
    const source = new AnnotationModel();
    source.createLayer(); source.createLayer();
    const original = source.document();
    original.layers[0].position = 7;
    original.layers[0].filter = {corrupt: true};
    delete original.layers[1].position;
    const record = {revision: 3, document: original}, before = structuredClone(record);
    const modes = [];
    annotations.storage = new AnnotationStorage({open: () => storageRead({
        transaction(_store, mode = "readonly") {
            modes.push(mode);
            assert.equal(mode, "readonly", "opening this unsupported record must not rewrite its filter or position");
            return {objectStore: () => ({get: () => storageRead(record)})};
        },
    })});
    annotations.loaded = false;
    await annotations.load();
    assert.equal(annotations.loaded, false);
    assert.equal(annotations.drawButton.disabled, true);
    assert.equal(annotations.storageStatus.hidden, false);
    assert.match(annotations.storageStatus.textContent, /position in Map layers/);
    assert.match(annotations.storageStatus.textContent, /stored on this device/);
    assert.deepEqual(modes, ["readonly"]);
    assert.deepEqual(record, before);
});

test("a new private drawing survives a failed device save and can retry without losing the draft", async () => {
    const { annotations } = privateDrawingController();
    annotations.storage.save = async () => { throw new Error("Storage full"); };
    annotations.drawPrivatePolygon();
    annotations.model.updateDraftText("Keep this polygon", "Keep these notes");
    annotations.model.addVertex([2, 3]);
    await annotations.savePromise;
    const before = structuredClone(annotations.model.draft);
    assert.equal(annotations.model.layers.length, 1);
    assert.equal(annotations.dirty, true);
    assert.equal(annotations.retryButton.hidden, false);
    assert.match(annotations.status.textContent, /Not saved: Storage full/);
    const saved = [];
    annotations.storage.save = async document => saved.push(document);
    await annotations.save();
    assert.equal(annotations.dirty, false);
    assert.deepEqual(annotations.model.draft, before);
    assert.equal(saved[0].layers[0].id, before.layerId);
    assert.deepEqual(saved[0].layers[0].polygons, []);
});

/** @return {Object} Real annotation owner/model with observable panel, hit and highlight boundaries. */
function inspectionController() {
    const annotations = controller();
    const layer = annotations.model.createLayer("Habitats");
    layer.name = "Habitats";
    annotations.model.beginPolygon(layer.id);
    for (const vertex of [[0, 0], [2, 0], [1, 2]]) annotations.model.addVertex(vertex);
    const own = annotations.model.savePolygon();
    const peer = { ...own, id: "peer-0", name: "A neighbour's polygon", contributor: "Maria" };
    annotations.shared.set(layer.id, { contributors: [{ own: true, name: "Lee" }], polygons: [peer], canContribute: true });
    const controls = { inspection: { scrollIntoView() {} }, clearPolygonInspection() { this.hit = null; },
        showPolygonInspection(hit, matches, select) { Object.assign(this, { hit, matches, select }); }, setCollaboration() {} };
    const rendering = { polygonsAt: () => annotations.displayLayer(layer).polygons.slice().reverse(),
        setInspectedPolygon(id) { this.highlight = id; }, refresh() {} };
    annotations.layers.set(layer.id, rendering); annotations.controls.set(layer.id, controls);
    annotations.mapLayers = { render() {} };
    return { annotations, layer, own, peer, controls, rendering };
}

test("click selects the topmost peer read-only and offers the author's own polygon without changing ownership", () => {
    const h = inspectionController();
    assert.equal(h.annotations.inspectAt({ lat: 0.5, lng: 1 }), true);
    assert.equal(h.controls.hit.polygon.id, h.peer.id);
    assert.equal(h.controls.hit.canEdit, false);
    assert.equal(h.rendering.highlight, h.peer.id);
    assert.equal(h.annotations.panel.selectedKey, `local:annotation:${h.layer.id}`);
    h.controls.select(1);
    assert.equal(h.controls.hit.polygon.id, h.own.id);
    assert.equal(h.controls.hit.canEdit, true);
    assert.equal(h.rendering.highlight, h.own.id);
    h.annotations.shared.get(h.layer.id).canContribute = false;
    h.annotations.refreshInspection();
    assert.equal(h.controls.hit.canEdit, false, "a membership change removes editing actions");
});

test("removing a local drawing offers a download without deleting its only copy", () => {
    const {layer} = inspectionController();
    const document = new FakeRasterControlDocument();
    document.body = document.createElement("body");
    let removed = 0, downloads = 0;
    const controls = new AnnotationLayerControls(document, layer, {
        open() {}, editGeometry() {}, filter() {}, share() {}, exportGeoJSON() { downloads++; },
    });
    const remove = () => removed++;
    controls.requestRemoval?.(remove);
    const dialog = document.body.children[0];
    assert.ok(dialog?.open, "confirmation must precede removal");
    assert.match(dialog.children[1].textContent, /on this device/);
    assert.equal(dialog.children[2].children[1].textContent, "Download");
    dialog.children[2].children[1].dispatchEvent(new Event("click"));
    assert.equal(downloads, 1);
    assert.equal(removed, 0);
    controls.requestRemoval(remove);
    document.body.children[0].children[2].children[0].dispatchEvent(new Event("click"));
    assert.equal(removed, 0);
    controls.requestRemoval(remove);
    document.body.children[0].children[2].children[2].dispatchEvent(new Event("click"));
    assert.equal(removed, 1);
    layer.drawingSource = {pending: false};
    controls.requestRemoval(remove);
    assert.equal(removed, 2);
    delete layer.drawingSource;
    controls.collaborating = true;
    controls.requestRemoval(remove);
    assert.equal(removed, 3);
    controls.collaborating = false;
    layer.polygons = [];
    controls.requestRemoval(remove);
    assert.equal(removed, 4);
});

test("contributor refresh follows the focused person's zoom action without taking focus from another control", () => {
    const document = new FakeRasterControlDocument();
    const layer = new AnnotationModel().createLayer("Water");
    const visits = [];
    const noAction = () => {};
    const controls = new AnnotationLayerControls(document, layer, {
        open: noAction, editGeometry: noAction, filter: noAction, share: noAction, exportGeoJSON: noAction,
        zoomToContributor: id => visits.push(id),
    });
    const me = { own: true, id: "me", name: "Ali", color: "#009999", polygonCount: 1 };
    const peer = { id: "peer", name: "Jun", color: "#332266", polygonCount: 2 };
    controls.setCollaboration({ contributors: [me, peer] }, []);
    controls.members.open = true;
    controls.memberList.querySelectorAll("button")[1].focus();
    const renamed = { ...peer, name: "Jun Li" };
    controls.setCollaboration({ contributors: [renamed, me] }, []);
    assert.equal(document.activeElement, controls.memberList.querySelector("button"));
    assert.match(document.activeElement.getAttribute("aria-label"), /Jun Li/);
    document.activeElement.click();
    assert.deepEqual(visits, ["peer"]);

    controls.setCollaboration({ contributors: [{ ...renamed, polygonCount: 0 }, me] }, []);
    assert.equal(document.activeElement, controls.memberList.querySelectorAll("button")[1]);
    controls.setCollaboration({ contributors: [] }, []);
    assert.equal(document.activeElement, controls.members.querySelector("summary"));
    controls.draw.focus();
    controls.setCollaboration({ contributors: [me, peer] }, []);
    assert.equal(document.activeElement, controls.draw);
});

test("the layer sheet edits the drawing's own appearance without replacing an inspected polygon", () => {
    const h = inspectionController();
    h.annotations.inspectAt({lat: 0.5, lng: 1});
    const selected = h.annotations.inspectedPolygon;
    const key = `local:annotation:${h.layer.id}`;
    const document = new FakeRasterControlDocument();
    const edits = [];
    const noAction = () => {};
    const controls = new AnnotationLayerControls(document, h.layer, {
        open: noAction, editGeometry: noAction, filter: noAction, share: noAction, exportGeoJSON: noAction,
        color: color => edits.push(["contributor", color]), change: () => edits.push(["view", h.layer.style.outline]),
        opacity: value => edits.push(["opacity", value]),
    });
    h.annotations.controls.set(h.layer.id, controls);
    h.annotations.mapLayers.getRecord = requested => requested === key ? {state: h.layer} : null;
    const appearance = h.annotations.appearanceFor(key);
    assert.equal(appearance, controls.appearance);
    assert.equal(controls.root.contains(appearance), false, "the right drawing editor does not duplicate the style form");
    assert.equal(h.annotations.appearanceFor('data-vector'), null);
    const originalKey = h.annotations.panel.selectedKey;
    const host = document.createElement("section");
    host.append(appearance);
    const outline = controls.styleInputs.outline;
    outline.value = "#763498";
    outline.dispatchEvent(new Event("change"));
    controls.setCollaboration({canContribute: true, contributors: [{own: true, id: 'me', name: 'Lee', color: '#123456'}]}, []);
    const fill = controls.styleInputs.color;
    fill.value = "#339933";
    fill.dispatchEvent(new Event("change"));
    const shared = {canContribute: true, contributors: [{own: true, id: 'me', name: 'Lee', color: '#339933'}]};
    controls.setCollaboration({...shared, colorStatus: "pending"}, []);
    const feedback = controls.colorStatus;
    assert.ok(controls.sharedAppearance.contains(feedback));
    assert.equal(feedback.hidden, false);
    assert.equal(fill.getAttribute("aria-describedby"), feedback.id);
    assert.match(feedback.textContent, /Saving/);
    controls.setCollaboration({...shared, colorStatus: "retrying", status: "Offline", error: true}, []);
    assert.equal(fill.value, "#339933");
    assert.match(feedback.textContent, /retry/);
    assert.equal(outline.value, "#763498");
    controls.setCollaboration({...shared, colorStatus: null, status: "Polygon conflict", error: true}, []);
    assert.equal(feedback.hidden, true);
    assert.equal(feedback.textContent, "");
    assert.equal(controls.sharedStatus.textContent, "Polygon conflict");
    assert.equal(controls.resumeSharing.hidden, true);
    controls.setCollaboration({...shared, canRecover: true}, []);
    assert.equal(controls.resumeSharing.hidden, false);
    controls.setCollaboration({canContribute: false, contributors: []}, []);
    assert.equal(controls.resumeSharing.hidden, true);
    assert.equal(controls.sharedAppearance.hidden, true);
    assert.equal(controls.localAppearance.hidden, false);
    assert.equal(controls.opacity.max, "100");
    assert.equal(controls.styleInputs.fillOpacity.max, "100");
    controls.opacity.value = '55';
    controls.opacity.dispatchEvent(new Event('change'));
    assert.deepEqual(edits, [["view", "#763498"], ["contributor", "#339933"], ["opacity", 0.55]]);
    assert.equal(controls.opacity.getAttribute("aria-valuetext"), "55%");
    controls.styleInputs.fillOpacity.value = "12.5";
    controls.styleInputs.fillOpacity.dispatchEvent(new Event("change"));
    assert.equal(h.layer.style.fillOpacity, 0.125);
    assert.equal(h.annotations.panel.selectedKey, originalKey);
    assert.equal(h.annotations.inspectedPolygon, selected);
    assert.equal(h.rendering.highlight, h.peer.id);
    h.annotations.setStyleEditingEnabled(false);
    assert.equal(appearance.hidden, true);
    outline.value = "#000000";
    outline.dispatchEvent(new Event("change"));
    assert.equal(h.layer.style.outline, "#763498");
});

test("Inspect point lists drawings with vector hits and opens the chosen polygon's details", () => {
    const h = inspectionController(), doc = new FakeRasterControlDocument();
    const page = new PointInspectionView(doc, {getAttributes: () => []});
    const position = {lat: 0.5, lng: 1};
    const drawings = doc.querySelector("#point-drawing-results"), status = doc.querySelector("#point-feature-status");
    h.own.name = "Audit marsh"; h.own.note = "Seasonal wetland";
    h.annotations.onInspectedPolygonsChange = (position, hits) => page.setDrawingHits(position, hits);
    page.setAvailability({rasterValues: false, featurePicking: true});
    page.begin(position, false);
    h.annotations.inspectAt(position, {activate: false});
    assert.equal(h.annotations.panel.open, false);
    assert.equal(drawings.children.length, 2);
    assert.equal(status.hidden, true);
    page.setFeatureSample({method: "click", position, state: "ready", failedLayers: 0,
        observations: [{sourceId: "parcels", layerLabel: "Parcels", properties: {}, geometryKind: "polygon"}]});
    assert.equal(doc.querySelector("#point-feature-count").textContent, "1 vector feature");
    const row = drawings.children[1];
    assert.match(row.children[0].textContent, /Audit marsh/);
    row.children[1].dispatchEvent(new Event("click"));
    assert.equal(h.controls.hit.polygon.note, "Seasonal wetland");
    assert.equal(h.controls.hit.canEdit, true);
    assert.equal(h.annotations.panel.selectedKey, "local:annotation:" + h.layer.id);
    h.layer.visible = false;
    h.annotations.refreshInspection();
    assert.equal(drawings.children.length, 0);
    assert.equal(doc.querySelector("#point-feature-results").children.length, 1);
});

test("hiding, filtering, deleting, drawing and empty clicks cannot retain stale polygon details", () => {
    const h = inspectionController();
    const click = () => h.annotations.inspectAt({ lat: 0.5, lng: 1 });
    click(); h.layer.visible = false; h.annotations.refreshInspection();
    assert.equal(h.controls.hit, null); assert.equal(h.rendering.highlight, null);
    assert.equal(click(), false);
    h.layer.visible = true; click();
    h.layer.filter = { enabled: true, match: "all", rules: [{ field: "name", operator: "eq", value: "no match" }] };
    h.annotations.refreshInspection();
    assert.equal(h.controls.hit, null);
    h.layer.filter = structuredClone(EMPTY_VECTOR_FILTER); click(); h.annotations.shared.get(h.layer.id).polygons = []; h.annotations.refreshInspection();
    assert.equal(h.controls.hit, null);
    click(); h.layer.polygons = []; h.annotations.refreshInspection();
    assert.equal(h.controls.hit, null);
    h.layer.polygons = [h.own]; h.annotations.model.beginPolygon(h.layer.id);
    assert.equal(click(), false);
    h.annotations.model.cancelPolygon(); h.layer.opacity = 0;
    assert.equal(click(), false);
});

test("layer order decides overlapping hits and background updates do not reopen or focus the panel", () => {
    const h = inspectionController();
    const upper = h.annotations.model.createLayer("Upper layer");
    upper.name = "Upper layer";
    upper.position = 0; h.layer.position = 1;
    h.annotations.layers.set(upper.id, { polygonsAt: () => [h.peer] });
    assert.deepEqual(h.annotations.polygonsAt({ lat: 0.5, lng: 1 }).map(hit => hit.layerName), ["Upper layer", "Habitats", "Habitats"]);
    h.annotations.layers.delete(upper.id);
    h.annotations.inspectAt({ lat: 0.5, lng: 1 }); h.controls.select(1);
    h.annotations.panel.open = false;
    h.own.note = "Updated note"; h.annotations.refreshInspection();
    assert.equal(h.controls.hit.polygon.note, "Updated note");
    assert.equal(h.annotations.panel.open, false);
});

test("replacing a peer contribution clears its selection instead of selecting a reused positional ID", () => {
    const h = inspectionController();
    h.annotations.inspectAt({ lat: 0.5, lng: 1 });
    const collection = exportAnnotationGeoJSON(h.layer);
    collection.features[0].id = h.peer.id;
    collection.features[0].properties.contributor = "Maria";
    h.annotations.updateSharedLayer(h.layer.id, { contributors: [], collections: [collection], canContribute: true });
    assert.equal(h.controls.hit, null);
    assert.equal(h.rendering.highlight, null);
});

test("closing commits once, then the next click saves any name and notes and places point one", async () => {
    const { annotations, layer } = drawingController();
    let writes = 0, shares = 0;
    annotations.storage.save = async () => { writes++; };
    annotations.onCommittedChange = () => { shares++; };
    annotations.beginPolygon(layer.id);
    annotations.model.updateDraftText("River corridor", "Connect habitats");
    [[0, 0], [2, 0], [1, 2]].forEach(point => annotations.model.addVertex(point));
    assert.equal(layer.polygons.length, 0);
    assert.equal(writes, 0); assert.equal(shares, 0);
    assert.equal(annotations.hasUnsavedChanges(), true);
    annotations.finishPolygon();
    await annotations.savePromise;
    assert.equal(writes, 1); assert.equal(shares, 1);
    assert.equal(annotations.sharableLayers()[0].collection.features[0].properties.name, "River corridor");
    assert.equal(layer.polygons[0].note, "Connect habitats");
    assert.equal(annotations.hasUnsavedChanges(), false);
    annotations.changePolygonText("West corridor", "Wet meadow");
    annotations.addDrawingPoint([3, 4]);
    await annotations.savePromise;
    assert.equal(writes, 2);
    assert.equal(layer.polygons[0].name, "West corridor");
    assert.equal(layer.polygons[0].note, "Wet meadow");
    assert.equal(annotations.model.draft.isNew, true);
    assert.equal(annotations.model.draft.layerId, layer.id);
    assert.equal(annotations.model.draft.polygon.note, "");
    assert.deepEqual(annotations.model.draft.polygon.vertices, [[3, 4]]);
    assert.equal(annotations.model.draft.polygon.name, "Polygon 2");
});

test("undo close withdraws just the last polygon, keeping its points and text for correction", async () => {
    const {annotations, layer} = drawingController();
    annotations.beginPolygon(layer.id);
    const vertices = [[0, 0], [2, 0], [1, 2]];
    vertices.forEach(point => annotations.addDrawingPoint(point));
    annotations.finishPolygon();
    annotations.changePolygonText("West slope", "Check boundaries");
    const savedId = layer.polygons[0].id;
    annotations.undoClose();
    await annotations.savePromise;
    assert.equal(layer.polygons.length, 0);
    assert.equal(annotations.sharableLayers()[0].collection.features.length, 0);
    assert.deepEqual(annotations.model.draft.polygon, {id: savedId, vertices, name: "West slope", note: "Check boundaries"});
    annotations.addDrawingPoint([-1, 1]);
    annotations.finishPolygon();
    await annotations.savePromise;
    assert.equal(layer.polygons.length, 1);
    assert.equal(layer.polygons[0].vertices.length, 4);
});

test("Cancel discards new geometry and text, and restores existing geometry and text together", async () => {
    const { annotations, layer } = drawingController();
    annotations.beginPolygon(layer.id);
    annotations.model.updateDraftText("Unsaved", "Private note");
    [[0, 0], [2, 0], [1, 2]].forEach(point => annotations.model.addVertex(point));
    annotations.model.cancelPolygon(); annotations.updateEditor();
    assert.equal(layer.polygons.length, 0);
    annotations.beginPolygon(layer.id);
    [[0, 0], [2, 0], [1, 2]].forEach(point => annotations.model.addVertex(point));
    annotations.finishPolygon(); await annotations.savePromise;
    const before = annotations.model.document();
    let writes = 0; annotations.storage.save = async () => { writes++; };
    annotations.beginPolygon(layer.id, layer.polygons[0].id, "note");
    annotations.model.updateDraftText("Changed", "New note");
    annotations.model.draft.polygon.vertices[0] = [-1, 0];
    await annotations.save(); // Unrelated appearance saves cannot publish draft data.
    assert.deepEqual(annotations.model.document(), before);
    assert.equal(annotations.sharableLayers()[0].collection.features[0].properties.note, "");
    annotations.model.cancelPolygon(); annotations.updateEditor();
    assert.deepEqual(annotations.model.document(), before);
    assert.equal(writes, 1, "Cancel must not save");
    assert.equal(annotations.hasUnsavedChanges(), false);
});

test("editing an existing polygon saves geometry and text once with no second phase", async () => {
    const { annotations, layer, calls } = drawingController();
    annotations.beginPolygon(layer.id);
    [[0, 0], [2, 0], [1, 2]].forEach(point => annotations.model.addVertex(point));
    annotations.finishPolygon(); await annotations.savePromise;
    const polygon = layer.polygons[0];
    annotations.beginPolygon(layer.id, polygon.id, "note");
    assert.ok(calls.some(call => call[0] === "focus" && call[1] === "note"));
    annotations.model.updateDraftText("Wetland", "Complete note");
    annotations.model.draft.polygon.vertices[0] = [-1, 0];
    let writes = 0, shares = 0;
    annotations.storage.save = async () => { writes++; };
    annotations.onCommittedChange = () => { shares++; };
    annotations.finishPolygon(); await annotations.savePromise;
    assert.equal(annotations.model.draft, null);
    assert.equal(writes, 1); assert.equal(shares, 1);
    assert.equal(polygon.name, "Wetland"); assert.equal(polygon.note, "Complete note");
    assert.deepEqual(polygon.vertices[0], [-1, 0]);
    assert.deepEqual(calls.filter(call => call[0] === "editing").at(-1), ["editing", false]);
});

test("switching polygons preserves the open draft; returning to it only focuses the requested field", () => {
    const { annotations, layer, calls } = drawingController();
    annotations.beginPolygon(layer.id);
    annotations.model.updateDraftText("Private name", "Private note");
    const draft = annotations.model.draft;
    annotations.beginPolygon(layer.id, "another");
    assert.equal(annotations.model.draft, draft);
    assert.match(calls.filter(call => call[0] === "render").at(-1)[3], /Finish or cancel/);
    annotations.beginPolygon(layer.id, draft.polygon.id, "note");
    assert.equal(annotations.model.draft, draft);
    assert.deepEqual(calls.at(-1), ["focus", "note"]);
});

test("invalid geometry and lost edit permission preserve the entire draft for correction or cancel", () => {
    const { annotations, layer } = drawingController();
    annotations.beginPolygon(layer.id);
    annotations.model.updateDraftText("Keep this name", "Keep this note");
    annotations.model.addVertex([0, 0]);
    assert.throws(() => annotations.finishPolygon(), /at least 3 points/);
    assert.equal(annotations.model.draft.polygon.name, "Keep this name");
    assert.equal(layer.polygons.length, 0);
    annotations.shared.set(layer.id, { canContribute: false });
    assert.throws(() => annotations.finishPolygon(), /Join this layer/);
    assert.ok(annotations.model.draft);
});

test("a failed persistence attempt retains the whole committed polygon for the existing Retry action", async () => {
    const { annotations, layer } = drawingController();
    annotations.storage.save = async () => { throw new Error("Storage full"); };
    annotations.beginPolygon(layer.id);
    annotations.model.updateDraftText("Keep this", "Unsaved notes");
    [[0, 0], [2, 0], [1, 2]].forEach(point => annotations.model.addVertex(point));
    annotations.finishPolygon(); await annotations.savePromise;
    assert.equal(annotations.dirty, true);
    assert.match(annotations.status.textContent, /Storage full/);
    assert.equal(layer.polygons[0].note, "Unsaved notes");
    assert.equal(layer.polygons[0].vertices.length, 3);
    annotations.storage.save = async () => {};
    await annotations.save();
    assert.equal(annotations.dirty, false);
    annotations.deletePolygon(layer.id, layer.polygons[0].id);
    assert.equal(layer.polygons.length, 0);
});

test("contributor colors update rendering and legends without changing summary geometry or edit ownership", () => {
    const annotations = controller(); const layer = annotations.model.createLayer();
    annotations.model.beginPolygon(layer.id);
    [[0, 0], [2, 0], [1, 2]].forEach(point => annotations.model.addVertex(point)); annotations.model.savePolygon();
    const peer = exportAnnotationGeoJSON(layer); peer.features[0].id = "peer";
    peer.features[0].properties.contributorId = "other"; peer.features[0].properties.contributor = "Maria";
    annotations.shared = new Map(); annotations.controls = new Map([[layer.id, { setCollaboration() {} }]]);
    let redraws = 0; annotations.layers = new Map([[layer.id, { refresh() { redraws++; } }]]); annotations.mapLayers = { render() {} };
    const data = { collections: [peer], contributors: [{ id: "me", name: "Rich", own: true, color: "#FFBE0B" }, { id: "other", name: "Maria", color: "#FB5607" }] };
    annotations.updateSharedLayer(layer.id, structuredClone(data));
    data.contributors[1].color = "#FF006E";
    assert.equal(annotations.updateSharedLayer(layer.id, data), false, "color changes must not rerun summary calculations");
    assert.equal(redraws, 2);
    assert.deepEqual(annotations.displayLayer(layer).polygons.map(p => p.contributorColor), ["#FFBE0B", "#FF006E"]);
    assert.deepEqual(annotations.layerLegend(layer).entries.map(e => [e.label, e.symbol.fill]), [["Rich (you)", "#FFBE0B"], ["Maria", "#FF006E"]]);
    assert.equal(layer.polygons.length, 1); assert.throws(() => annotations.model.beginPolygon(layer.id, "peer"));
});

test("restoring a shared label preference saves it on this device", async () => {
    const annotations = controller();
    const layer = annotations.model.createLayer();
    const changes = [];
    annotations.mapLayers = { setVisible: (...args) => changes.push(args), setOpacity: (...args) => changes.push(args) };
    annotations.refreshLayer = () => {};
    let document;
    annotations.storage.save = async value => { document = value; };
    const appearance = { outline: "#202020", weight: 1, fillOpacity: 0.25, labels: false };
    for (const labels of [false, true]) {
        annotations.restoreMapAppearance(layer.id, { visible: true, opacity: 0.5, appearance: { ...appearance, labels } });
        await annotations.savePromise;
        assert.equal(readAnnotationLayers(document)[0].style.labels, labels);
        assert.equal("notes" in document.layers[0].style, false);
    }
    assert.equal(changes.length, 4);
});

test("draft rendering receives current contributor names without writing them into the draft", () => {
    const annotations = controller();
    const layer = annotations.model.createLayer();
    annotations.model.beginPolygon(layer.id);
    const before = structuredClone(annotations.model.draft);
    const calls = [];
    annotations.editor = { render: (...args) => calls.push(args) };
    annotations.shared.set(layer.id, { contributors: [{ own: true, name: "Rich" }] });
    annotations.renderEditor();
    assert.equal(calls.at(-1)[4], "Rich");
    annotations.shared.get(layer.id).contributors[0].name = "Richard";
    annotations.renderEditor();
    assert.equal(calls.at(-1)[4], "Richard");
    annotations.shared.clear();
    annotations.renderEditor();
    assert.equal(calls.at(-1)[4], null, "an imported draft must not inherit the previous shared contributor");
    assert.deepEqual(annotations.model.draft, before);
});

test("combined shared polygons are filterable summary inputs but never become editable or uploaded as mine", async () => {
    const annotations = controller();
    const layer = annotations.model.createLayer();
    annotations.model.beginPolygon(layer.id);
    [[0, 0], [2, 0], [1, 2]].forEach(point => annotations.model.addVertex(point));
    annotations.model.savePolygon();
    const peer = exportAnnotationGeoJSON(layer);
    peer.features[0].id = "peer-polygon";
    peer.features[0].geometry.coordinates = [[[30, 40], [33, 40], [31, 42], [30, 40]]];
    peer.features[0].properties = { name: "Maria's polygon", note: "River", contributor: "Maria" };
    let rendered = 0;
    annotations.shared = new Map();
    annotations.controls = new Map([[layer.id, { setCollaboration() {} }]]);
    annotations.layers = new Map([[layer.id, { refresh() { rendered++; } }]]);
    annotations.mapLayers = { render() {} };
    const data = { collections: [peer], contributors: [], status: "Saved" };
    assert.equal(annotations.updateSharedLayer(layer.id, data), true);
    assert.equal(annotations.updateSharedLayer(layer.id, data), false);
    assert.equal(rendered, 1, "status polling does not rebuild unchanged polygons");
    assert.equal(annotations.summaryTargets()[0].polygons.length, 2);
    assert.match(annotations.filterTarget(`local:annotation:${layer.id}`).status, /2 of 2/);
    assert.equal(layer.polygons.length, 1);
    assert.throws(() => annotations.model.beginPolygon(layer.id, "peer-polygon"));
    await annotations.save();
    assert.equal(annotations.sharableLayers()[0].collection.features.length, 1);
    layer.filter = { enabled: true, match: "all", rules: [{ field: "name", operator: "contains", value: "Maria" }] };
    const key = `local:annotation:${layer.id}`;
    const target = annotations.filterTarget(key);
    assert.match(target.status, /1 of 2/);
    annotations.leaflet = {latLngBounds: () => {
        const latitudes = [], longitudes = [];
        return {extend: ([lat, lng]) => { latitudes.push(lat); longitudes.push(lng); }, isValid: () => latitudes.length > 0,
            getWest: () => Math.min(...longitudes), getSouth: () => Math.min(...latitudes),
            getEast: () => Math.max(...longitudes), getNorth: () => Math.max(...latitudes)};
    }};
    assert.deepEqual(target.getFilteredExtent(), {matched: 1, bbox: [30, 40, 33, 42]});
    assert.equal(annotations.exportVectorLayer(key).features.length, 2);
    Object.defineProperty(layer.polygons[0], "vertices", {get() { throw Error("Picker read drawing geometry"); }});
    const [description] = annotations.describeVectorLayers();
    assert.equal(description.key, key);
    assert.deepEqual(description.featureCounts, {matched: 1, total: 2});
    assert.equal("polygons" in description, false);
});

test("rejoining restores own polygons with safe local identities without retaining supplied IDs", async () => {
    const annotations = controller();
    annotations.attachLayer = () => {};
    const source = { type: "FeatureCollection", name: "Shared", features: [{ type: "Feature", id: 'untrusted"id',
        properties: { name: "Mine", note: "Keep this" }, geometry: { type: "Polygon", coordinates: [[[0, 0], [2, 0], [1, 2], [0, 0]]] } }] };
    const id = await annotations.restoreSharedContribution("Shared", source);
    const restored = annotations.model.layer(id);
    assert.equal(restored.polygons[0].note, "Keep this");
    assert.notEqual(restored.polygons[0].id, source.features[0].id);
    assert.equal(annotations.sharableLayers()[0].collection.features.length, 1);
});

test("storage failure reveals Retry saving without discarding unsaved annotation data", async () => {
    const annotations = controller();
    annotations.model.createLayer();
    const before = annotations.model.document();
    annotations.storage.save = async () => { throw new Error("Device storage is full"); };
    await annotations.save();
    assert.equal(annotations.panel.open, true);
    assert.equal(annotations.retryButton.hidden, false);
    assert.equal(annotations.dirty, true);
    assert.match(annotations.status.textContent, /Not saved: Device storage is full/);
    assert.deepEqual(annotations.model.document(), before);
    annotations.panel.open = false;
    annotations.storage.save = async () => {};
    await annotations.save();
    assert.equal(annotations.panel.open, false, "successful autosave does not force tools open");
    assert.equal(annotations.dirty, false);
    assert.equal(annotations.retryButton.hidden, true);
});

test("startup retains storage failure in the closed editor and clears it after a successful load", async () => {
    const annotations = controller();
    annotations.loaded = false;
    annotations.storage.load = async () => { throw new Error("Cannot open database"); };
    await annotations.load();
    assert.equal(annotations.panel.open, false);
    assert.equal(annotations.loaded, false);
    assert.equal(annotations.drawButton.disabled, true);
    assert.equal(annotations.status.textContent, "Cannot open saved polygons: Cannot open database");
    await assert.rejects(annotations.saveForSharing(), /Cannot open database/);
    annotations.storage.load = async () => [];
    await annotations.load();
    assert.equal(annotations.panel.open, false);
    assert.equal(annotations.status.textContent, "");
    assert.equal(annotations.loaded, true);
    assert.equal(annotations.drawButton.disabled, false);
});

test("empty polygon storage keeps the editor closed in every startup mode", async () => {
    for (const attachSavedLayers of [true, false]) {
        const annotations = controller();
        annotations.loaded = false;
        await annotations.load({ attachSavedLayers });
        assert.equal(annotations.loaded, true);
        assert.equal(annotations.panel.open, false);
        assert.equal(annotations.status.textContent, "");
    }
});

test("invalid saved drawings stay in the closed editor without overwriting stored layers in every startup mode", async () => {
    const model = new AnnotationModel();
    model.createLayer();
    const saved = model.document();
    saved.layers[0].polygons.push({ id: "invalid-polygon", name: "Preserve this drawing", note: "", vertices: [[0, 0], [1, 1]] });
    const original = structuredClone(saved);
    for (const attachSavedLayers of [true, false]) {
        const annotations = controller();
        annotations.loaded = false;
        annotations.storage.load = async () => readAnnotationLayers(saved);
        let writes = 0;
        annotations.storage.save = async () => { writes++; };
        await annotations.load({ attachSavedLayers });
        assert.equal(annotations.panel.open, false);
        assert.equal(annotations.loaded, false);
        assert.equal(annotations.drawButton.disabled, true);
        assert.match(annotations.status.textContent, /invalid polygon/);
        await assert.rejects(annotations.restoreSharedContribution("Shared layer", { type: "FeatureCollection", features: [] }),
            /Cannot open saved polygons: Saved polygons contain an invalid polygon/);
        await annotations.save();
        assert.equal(writes, 0);
        assert.deepEqual(saved, original);
    }
});

test("recovered filter notices belong to their layers and clear when a filter is applied", async () => {
    const model = new AnnotationModel();
    const affected = model.createLayer(), unchanged = model.createLayer();
    affected.filter = "";
    const saved = model.document();
    for (const attachSavedLayers of [true, false]) {
        const annotations = controller();
        annotations.loaded = false;
        annotations.storage.load = async onFilterCleared => readAnnotationLayers(saved, onFilterCleared);
        annotations.attachLayer = layer => annotations.layers.set(layer.id, {});
        annotations.refreshLayer = () => {};
        await annotations.load({ attachSavedLayers });
        assert.equal(annotations.loaded, true);
        assert.equal(annotations.panel.open, false);
        assert.equal(annotations.drawButton.disabled, false);
        assert.equal(annotations.status.textContent, "");
        assert.deepEqual([...annotations.clearedFilterLayerIds], [affected.id]);
        assert.deepEqual(annotations.model.layer(unchanged.id), unchanged);
        annotations.filterTarget(`local:annotation:${affected.id}`).apply(EMPTY_VECTOR_FILTER);
        assert.equal(annotations.clearedFilterLayerIds.size, 0);
        await annotations.savePromise;
    }
});

test("action and download errors open the panel while draft errors stay in the map editor", async () => {
    const annotations = controller();
    annotations.perform(() => { throw new Error("Layer limit reached"); });
    assert.equal(annotations.panel.open, true);
    assert.equal(annotations.status.textContent, "Layer limit reached");
    annotations.panel.open = false;
    await annotations.exportGeoJSONFile("missing-layer");
    assert.equal(annotations.panel.open, true);
    assert.equal(annotations.fileStatus.textContent, "Couldn’t download polygons as GeoJSON. This polygon layer no longer exists.");
    annotations.panel.open = false;
    const layer = annotations.model.createLayer();
    annotations.model.beginPolygon(layer.id);
    let editorMessage;
    annotations.renderEditor = message => { editorMessage = message; };
    annotations.perform(() => annotations.model.savePolygon());
    assert.match(editorMessage, /at least 3 points/);
    assert.equal(annotations.panel.open, false);
    assert.ok(annotations.model.draft);
});

test("GeoJSON downloads identify shared layers across browsers and maps while preserving saved polygon contents", async t => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: new Date("2026-11-10T18:45:12.123Z") });
    const blobs = [];
    const downloads = [];
    const revoked = [];
    t.mock.method(URL, "createObjectURL", blob => { blobs.push(blob); return `blob:export-${blobs.length}`; });
    t.mock.method(URL, "revokeObjectURL", url => revoked.push(url));
    const annotations = controller();
    annotations.document = {
        body: { append() {} },
        createElement: () => ({ click() { downloads.push({ name: this.download, url: this.href }); }, remove() {} }),
    };
    const layer = annotations.model.createLayer("Condition layer");
    layer.name = "Condition layer";
    annotations.model.beginPolygon(layer.id);
    [[0, 0], [2, 0], [1, 2]].forEach(point => annotations.model.addVertex(point));
    annotations.model.updateDraftText("Saved polygon", "Keep this note");
    annotations.model.savePolygon();
    layer.filter = { enabled: true, match: "all", rules: [{ field: "name", operator: "eq", value: "Matches nothing" }] };
    await annotations.exportGeoJSONFile(layer.id);
    assert.equal(downloads[0].name, `Condition-layer_${layer.id.replaceAll("-", "").slice(0, 12)}_2026-11-10T184512.123Z.geojson`);

    const peer = exportAnnotationGeoJSON(layer);
    peer.features[0].id = "peer-polygon";
    Object.assign(peer.features[0].properties, { name: "Peer polygon", contributor: "Maria", contributorId: "peer" });
    annotations.controls.set(layer.id, { setCollaboration() {} });
    annotations.layers.set(layer.id, { refresh() {} });
    annotations.mapLayers = { render() {} };
    const data = { sessionId: "a1b2c3d4-e5f6-4789-8123-456789abcdef", collections: [peer], canContribute: true,
        code: "PRIVATE-JOIN-CODE", contributors: [{ id: "me", name: "Rich", own: true, color: "#FFBE0B" },
            { id: "peer", name: "Maria", color: "#FB5607" }] };
    annotations.updateSharedLayer(layer.id, data);
    annotations.model.beginPolygon(layer.id, layer.polygons[0].id);
    annotations.model.updateDraftText("Unfinished edit", "Do not export this draft");
    annotations.mapSlug = "maui-restoration";
    t.mock.timers.tick(1);
    await annotations.exportGeoJSONFile(layer.id);
    assert.equal(downloads[1].name, "maui-restoration_Condition-layer_a1b2c3d4e5f6_2026-11-10T184512.124Z.geojson");
    const shared = JSON.parse(await blobs[1].text());
    assert.deepEqual(shared.features.map(feature => feature.properties.name), ["Saved polygon", "Peer polygon"]);
    assert.deepEqual(shared.features.map(feature => feature.properties.contributor), ["Rich", "Maria"]);
    assert.equal(shared.features[0].properties.note, "Keep this note");
    assert.equal(shared.features[1].properties.contributorColor, "#FB5607");
    assert.doesNotMatch(await blobs[1].text(), /PRIVATE-JOIN-CODE/);

    annotations.model.savePolygon();
    t.mock.timers.tick(1);
    await annotations.exportGeoJSONFile(layer.id);
    assert.equal(downloads[2].name, "maui-restoration_Condition-layer_a1b2c3d4e5f6_2026-11-10T184512.125Z.geojson");
    assert.equal(JSON.parse(await blobs[2].text()).features[0].properties.name, "Unfinished edit");
    annotations.mapSlug = "oahu-restoration";
    await annotations.exportGeoJSONFile(layer.id);
    assert.equal(downloads[3].name, "oahu-restoration_Condition-layer_a1b2c3d4e5f6_2026-11-10T184512.125Z.geojson");

    const otherBrowser = controller();
    otherBrowser.document = annotations.document;
    otherBrowser.mapSlug = "oahu-restoration";
    const otherLocalLayer = otherBrowser.model.createLayer("Condition layer");
    otherLocalLayer.name = "Condition layer";
    assert.notEqual(otherLocalLayer.id, layer.id);
    otherBrowser.shared.set(otherLocalLayer.id, { ...data, polygons: [], contributors: [] });
    await otherBrowser.exportGeoJSONFile(otherLocalLayer.id);
    assert.equal(downloads[4].name, downloads[3].name, "the shared identity is independent of local layer IDs and contributor names");
    t.mock.timers.tick(1000);
    assert.deepEqual(revoked, downloads.map(download => download.url));
});

test("polygon deletion opens the panel so its existing Undo action remains discoverable", () => {
    const annotations = controller();
    const layer = annotations.model.createLayer();
    annotations.model.beginPolygon(layer.id);
    [[0, 0], [2, 0], [1, 2]].forEach(point => annotations.model.addVertex(point));
    const polygon = annotations.model.savePolygon();
    annotations.updateEditor = () => {};
    annotations.refreshLayer = () => {};
    annotations.save = async () => {};
    annotations.deletePolygon(layer.id, polygon.id);
    assert.equal(annotations.panel.open, true);
    assert.equal(annotations.model.deleted.polygon.id, polygon.id);
});

test("filename choices defer downloads, cancel cleanly and retain the polygon snapshot while the dialog is open", async t => {
    const annotations = controller();
    const layer = annotations.model.createLayer();
    layer.name = "Condition layer";
    const blobs = [];
    const downloads = [];
    const choices = [];
    let resolveFilename;
    annotations.downloadDialog = { choose(filename, name) {
        choices.push({ filename, name });
        return new Promise(resolve => { resolveFilename = resolve; });
    } };
    annotations.document = { body: { append() {} }, createElement: () => ({
        click() { downloads.push(this.download); }, remove() {},
    }) };
    t.mock.method(URL, "createObjectURL", blob => { blobs.push(blob); return "blob:confirmed-export"; });
    t.mock.method(URL, "revokeObjectURL", () => {});
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: new Date("2026-11-10T18:45:12.123Z") });
    const cancelled = annotations.exportGeoJSONFile(layer.id);
    assert.equal(choices.length, 1);
    assert.equal(choices[0].name, "Condition layer");
    assert.match(choices[0].filename, /^Condition-layer_.*_2026-11-10T184512\.123Z\.geojson$/);
    await annotations.exportGeoJSONFile(layer.id);
    assert.equal(choices.length, 1, "a second export cannot open another dialog or schedule another download");
    assert.equal(blobs.length, 0, "opening the dialog creates no download resources");
    resolveFilename(null);
    await cancelled;
    assert.deepEqual(downloads, []);
    assert.equal(blobs.length, 0);
    assert.equal(annotations.exportInProgress, false);
    assert.equal(layer.name, "Condition layer");

    t.mock.timers.tick(1);
    const confirmed = annotations.exportGeoJSONFile(layer.id);
    assert.match(choices[1].filename, /2026-11-10T184512\.124Z\.geojson$/);
    layer.name = "Name changed while choosing";
    resolveFilename("Workshop polygons.geojson");
    await confirmed;
    assert.deepEqual(downloads, ["Workshop polygons.geojson"]);
    assert.equal(JSON.parse(await blobs[0].text()).name, "Condition layer", "download retains the snapshot captured with its default name");
    assert.match(annotations.fileStatus.textContent, /“Condition layer”/);
    assert.equal(layer.name, "Name changed while choosing", "choosing a filename does not rename the layer");
    assert.equal(annotations.exportInProgress, false);
    t.mock.timers.tick(1000);
});

test("callers awaiting a coalesced save wait for the final document, including the restored layer", async () => {
    const annotations = controller();
    let release;
    const documents = [];
    annotations.storage.save = async document => {
        documents.push(document);
        if (documents.length === 1) await new Promise(resolve => { release = resolve; });
    };
    const first = annotations.save();
    const layer = annotations.model.createLayer();
    let finished = false;
    const second = annotations.save().then(() => { finished = true; });
    await Promise.resolve();
    assert.equal(finished, false);
    release();
    await Promise.all([first, second]);
    assert.equal(documents.length, 2);
    assert.equal(documents[1].layers[0].id, layer.id);
    assert.equal(annotations.dirty, false);
});

test("sharing waits for storage loading and existing saves without writing clean layers", async () => {
    const annotations = controller();
    annotations.loaded = false;
    annotations.status.textContent = "Opening local polygons…";
    let finishLoading;
    annotations.storage.load = () => new Promise(resolve => { finishLoading = resolve; });
    const loading = annotations.load();
    await assert.rejects(annotations.saveForSharing(), /Opening local polygons/);
    finishLoading([]);
    await loading;
    let writes = 0, finishSaving;
    annotations.storage.save = () => { writes++; return new Promise(resolve => { finishSaving = resolve; }); };
    await annotations.saveForSharing();
    assert.equal(writes, 0);
    const saving = annotations.save();
    let ready = false;
    const sharing = annotations.saveForSharing().then(() => { ready = true; });
    await Promise.resolve();
    assert.equal(ready, false);
    finishSaving();
    await Promise.all([saving, sharing]);
    assert.equal(writes, 1);
    annotations.storage.save = async () => { throw new Error("Storage full"); };
    await annotations.save();
    await assert.rejects(annotations.saveForSharing(), /Storage full/);
    annotations.storage.save = async () => {};
    await annotations.saveForSharing();
    assert.equal(annotations.dirty, false);
});

test("failed Undo persistence can retry without overwriting the restored annotation's edits", async () => {
    const annotations = controller();
    annotations.restoredLayers = new WeakMap();
    annotations.layers = new Map(); annotations.controls = new Map();
    annotations.attachLayer = () => {};
    annotations.mapLayers = { reorder() {}, snapshots: () => annotations.model.layers };
    const layer = annotations.model.createLayer();
    const snapshot = { local: structuredClone(layer), key: `local:annotation:${layer.id}`, index: 0 };
    annotations.model.layers = [];
    annotations.storage.save = async () => { throw new Error("Device storage is full"); };
    await assert.rejects(annotations.restoreRemovedLayer(snapshot, () => true), /Device storage is full/);
    const restored = annotations.model.layer(layer.id);
    restored.name = "Edited after restoring";
    annotations.storage.save = async () => {};
    await annotations.restoreRemovedLayer(snapshot, () => true);
    assert.equal(annotations.model.layer(layer.id), restored);
    assert.equal(restored.name, "Edited after restoring");
    annotations.model.layers = [structuredClone(restored)];
    await assert.rejects(annotations.restoreRemovedLayer(snapshot, () => true), /already on the map/);
    await assert.rejects(annotations.restoreRemovedLayer(snapshot, () => false), /superseded/);
});

test("sharing reads the last device-saved polygons while a new save is pending or fails", async () => {
    const annotations = controller();
    const layer = annotations.model.createLayer();
    await annotations.save();
    const saved = annotations.sharableLayers();
    let release;
    annotations.storage.save = () => new Promise(resolve => { release = resolve; });
    layer.name = "Changed layer";
    const saving = annotations.save();
    assert.deepEqual(annotations.sharableLayers(), saved);
    release(); await saving;
    assert.equal(annotations.sharableLayers()[0].collection.name, "Changed layer");
    annotations.storage.save = async () => { throw new Error("Storage full"); };
    layer.name = "Unsaved layer";
    await annotations.save();
    assert.equal(annotations.sharableLayers()[0].collection.name, "Changed layer");
});

test("recovery keeps my filtered local drawing off the map and replaces only my contribution after device save", async () => {
    const annotations = controller();
    const layer = annotations.model.createLayer();
    layer.name = "Watersheds";
    layer.filter = {enabled: true, match: "all", rules: [{field: "name", operator: "contains", value: "Marsh"}]};
    layer.polygons.push({id: "mine", name: "Ridge", note: "Local note", vertices: [[0,0],[2,0],[1,2]]});
    const original = structuredClone(layer);
    const peer = {id: "peer", name: "Marsh", contributor: "Jo"};
    annotations.layers.set(layer.id, {});
    annotations.shared.set(layer.id, {canContribute: true, polygons: [peer]});
    annotations.refreshLayer = () => {};
    annotations.undoButton = {};
    await annotations.save();
    const server = exportAnnotationGeoJSON(layer);
    server.features[0].properties.note = "Shared note";
    annotations.model.beginPolygon(layer.id);
    await assert.rejects(annotations.recoverSharedContribution(layer.id, server, () => true), /Finish or cancel/);
    assert.ok(annotations.model.draft);
    annotations.model.cancelPolygon();
    annotations.storage.save = async () => { throw new Error("Storage full"); };
    await assert.rejects(annotations.recoverSharedContribution(layer.id, server, () => true), /Storage full/);
    assert.deepEqual(annotations.model.layers, [original]);
    let persisted;
    annotations.storage.save = async document => {
        assert.deepEqual(annotations.model.layers, [original], "the displayed drawing stays intact until saved");
        persisted = structuredClone(document);
    };
    await annotations.recoverSharedContribution(layer.id, server, () => true);
    const [copy, restored] = readAnnotationLayers(persisted);
    assert.ok(annotations.isPersonalDrawing(copy));
    assert.equal(copy.offMap, true);
    assert.notEqual(copy.id, layer.id);
    assert.match(copy.name, /Watersheds/);
    assert.deepEqual(copy.polygons, original.polygons);
    assert.deepEqual(copy.filter, original.filter);
    assert.deepEqual(restored.filter, original.filter);
    assert.equal(restored.id, layer.id);
    assert.equal(layer.polygons[0].note, "Shared note");
    assert.notEqual(layer.polygons[0].id, "mine");
    assert.deepEqual(annotations.shared.get(layer.id).polygons, [peer]);
    assert.deepEqual(annotations.sharableLayers().find(saved => saved.id === layer.id).collection, exportAnnotationGeoJSON(layer));
});

for (const deviceSave of ["pending", "failed"]) {
    test(`retrying a recovery bookmark preserves a private note with a ${deviceSave} device save`, async t => {
        const annotations = controller();
        const layer = annotations.model.createLayer();
        layer.polygons = [{id: "ridge", name: "Ridge", note: "First local note", vertices: [[0,0],[2,0],[1,2]]}];
        annotations.layers.set(layer.id, {});
        annotations.shared.set(layer.id, {canContribute: true, polygons: []});
        annotations.refreshLayer = () => {};
        const documents = [];
        annotations.storage.save = async document => { documents.push(document); };
        await annotations.save();
        const shared = exportAnnotationGeoJSON(layer);
        shared.features[0].properties.note = "Latest shared note";
        const sessionId = "11111111-1111-4111-8111-111111111111";
        let bookmarks = JSON.stringify([{localId: layer.id, sessionId, contributorId: "me", revision: 5}]);
        const uploads = [], messages = [];
        const sessions = new AnnotationSessionsController({
            document: {}, getLayers: () => annotations.sharableLayers(),
            saveLocalLayers: () => annotations.saveForSharing(),
            recoverLayer: (...args) => annotations.recoverSharedContribution(...args),
            isLayerOnMap: id => annotations.isLayerOnMap(id), present() {}, revealLayer() {},
            createView: () => ({open() {}, busy() {}, connected() {}, message: text => messages.push(text)}),
            storage: {getItem: () => bookmarks, setItem: (_key, value) => { bookmarks = value; }},
            api: {request: async (path, method, body) => {
                if (method === "PUT") {
                    uploads.push([body.revision, body.collection.features[0].properties.note]);
                    if (body.revision === 5) throw Object.assign(new Error("Stale"), {status: 409});
                    return {revision: 7};
                }
                if (path.includes("/contributors/")) return {revision: 6, collection: shared};
                return {id: sessionId, name: layer.name, contributorId: "me", contributors: [{id: "me"}],
                    layers: [{layerId: sessionId, contributorId: "me", revision: 6, polygonCount: 1}]};
            }},
        });
        t.after(() => sessions.destroy());
        await sessions.start();
        const saveBookmark = sessions.storage.setItem;
        sessions.storage.setItem = () => { throw new Error("Bookmark full"); };
        sessions.requestRecovery(layer.id);
        await sessions.recover(layer.id);
        assert.match(messages.at(-1), /saved.*device.*try again/);
        sessions.storage.setItem = saveBookmark;

        const saveDocument = annotations.storage.save;
        const hold = Promise.withResolvers();
        annotations.storage.save = async document => {
            if (deviceSave === "failed") throw new Error("Device full");
            await hold.promise;
            await saveDocument(document);
        };
        layer.polygons[0].note = "Private while paused";
        const saving = annotations.save();
        if (deviceSave === "failed") await saving;
        sessions.requestRecovery(layer.id);
        const retry = sessions.recover(layer.id);
        await new Promise(setImmediate);
        const beforeSave = JSON.parse(bookmarks)[0];
        hold.resolve();
        await Promise.all([saving, retry]);
        annotations.storage.save = saveDocument;
        if (deviceSave === "failed") await annotations.save();
        await sessions.refresh();
        assert.deepEqual(uploads, [[5, "First local note"]]);
        assert.equal(beforeSave.conflict, true);
        assert.equal(beforeSave.revision, 5);
        assert.equal(JSON.parse(bookmarks)[0].conflict, true);
        assert.match(messages.at(-1), deviceSave === "failed" ? /Device full/ : /drawing changed/);

        sessions.requestRecovery(layer.id);
        await sessions.recover(layer.id);
        await sessions.refresh();
        const reopened = readAnnotationLayers(documents.at(-1));
        assert.deepEqual(reopened.map(item => item.polygons[0].note),
            ["Private while paused", "First local note", "Latest shared note"]);
        assert.ok(reopened.slice(0, 2).every(item => item.offMap));
        assert.equal(JSON.parse(bookmarks)[0].revision, 6);
        assert.deepEqual(uploads, [[5, "First local note"]]);
    });
}

for (const action of ["rename and add the copy", "delete the copy", "save a private note in another tab",
    "receive conflicting saves in two tabs", "change color between two rejected saves", "load drawings after another tab pauses",
    "receive a delayed rejection after another tab resumes sharing", "edit after another tab uploads an unsent drawing",
    "retry a failed refresh with a color change", "load a recovered drawing with a paused startup bookmark",
    "load a recovered drawing with an unpaused startup bookmark"]) {
    test(`a bookmark retry checks the device copy after I ${action}`, async t => {
        const model = new AnnotationModel();
        const colorDuringUpload = action === "change color between two rejected saves";
        const simultaneous = action === "receive conflicting saves in two tabs" || colorDuringUpload;
        const delayedLoad = action === "load drawings after another tab pauses";
        const lateRejection = action === "receive a delayed rejection after another tab resumes sharing";
        const retryColor = action === "retry a failed refresh with a color change";
        const latestEdit = action === "edit after another tab uploads an unsent drawing" || retryColor;
        const pausedStartup = action === "load a recovered drawing with a paused startup bookmark";
        const activeStartup = action === "load a recovered drawing with an unpaused startup bookmark";
        if (simultaneous || lateRejection || pausedStartup || activeStartup) for (let i = 0; i < 30; i++) model.createLayer();
        const original = model.createLayer();
        const otherTab = action === "save a private note in another tab";
        original.polygons = [{id: "local", name: "Ridge", note: otherTab ? "First note" : "Same note", vertices: [[0,0],[2,0],[1,2]]}];
        let document = model.document();
        let revision = 0;
        const shared = exportAnnotationGeoJSON(original);
        shared.features[0].id = "other-tab";
        shared.features[0].properties.note = latestEdit ? "Before upload" : "Same note";
        let sharedRevision = latestEdit ? 5 : 6;
        const sessionId = "11111111-1111-4111-8111-111111111111";
        let bookmarks = JSON.stringify([{localId: original.id, sessionId, contributorId: "me", revision: 5}]);
        let blocked = false;
        const uploads = [], displays = [];
        /** Read the bookmark, load device drawings and reopen the shared map reference in startup order.
         * @param {Object} [options] Delays to reproduce overlapping browser operations.
         * @param {Promise<void>} [options.beforeUpload] Hold this tab's polygon request.
         * @param {Promise<void>} [options.beforeLoad] Hold the device read after loading this tab's bookmarks.
         * @param {Promise<void>} [options.beforeColor] Hold this tab's color response while another tab resumes.
         * @param {(annotations:AnnotationController)=>Promise<void>} [options.beforeRefresh] Wait before returning membership to an attached tab.
         * @return {Promise<{annotations:AnnotationController,sessions:AnnotationSessionsController}>} Restored owners.
         * @throws {Error} If the shared map reference cannot be opened.
         */
        async function reopen({beforeUpload, beforeLoad, beforeColor, beforeRefresh} = {}) {
            const annotations = controller();
            annotations.storage.load = async () => {
                await beforeLoad;
                annotations.storage.revision = revision;
                return readAnnotationLayers(document);
            };
            annotations.storage.save = async (saved, _reset, isCurrent) => {
                if (annotations.storage.revision !== revision) throw new Error("Polygons changed in another tab.");
                if (isCurrent && !isCurrent()) throw new Error("Stale recovery");
                document = saved;
                annotations.storage.revision = ++revision;
            };
            annotations.refreshLayer = () => {};
            annotations.attachLayer = layer => annotations.layers.set(layer.id, {});
            annotations.mapLayers = {forgetUnavailableRemoval() {}};
            annotations.shared.set(original.id, {canContribute: true, polygons: []});
            const sessions = new AnnotationSessionsController({
                document: {}, getLayers: () => annotations.sharableLayers(),
                saveLocalLayers: () => annotations.saveForSharing(),
                createLayer: (...args) => annotations.restoreSharedContribution(...args),
                recoverLayer: (...args) => annotations.recoverSharedContribution(...args),
                isLayerOnMap: id => annotations.isLayerOnMap(id), present: (_id, state) => displays.push(state), revealLayer() {},
                createView: () => ({open() {}, busy() {}, connected() {}, message() {}}),
                storage: {getItem: () => bookmarks, setItem: (_key, value) => {
                    if (blocked) throw new Error("Bookmark full");
                    bookmarks = value;
                }},
                api: {request: async (path, method, body) => {
                    if (method === "PATCH") { await beforeColor; return body; }
                    if (method === "PUT") {
                        uploads.push({body, sessions});
                        await beforeUpload;
                        if (body.revision === sharedRevision) {
                            shared.features = structuredClone(body.collection.features);
                            return {revision: ++sharedRevision};
                        }
                        throw Object.assign(new Error("Stale"), {status: 409});
                    }
                    if (path.includes("/contributors/")) return {revision: sharedRevision, collection: shared};
                    if (path === `/${sessionId}`) await beforeRefresh?.(annotations);
                    return {id: sessionId, name: original.name, joinCode: "ABCDEFGH", contributorId: "me", contributors: [{id: "me"}],
                        layers: [{layerId: sessionId, contributorId: "me", revision: sharedRevision, polygonCount: 1}]};
                }},
            });
            t.after(() => sessions.destroy());
            await sessions.start({restoreBindings: false, refreshImmediately: false});
            await annotations.load({sharedLayerIds: sessions.bookmarkedLayerIds()});
            await sessions.openMapReference({id: sessionId, joinCode: "ABCDEFGH"});
            return {annotations, sessions};
        }
        if (pausedStartup || activeStartup) {
            const upload = Promise.withResolvers(), load = Promise.withResolvers();
            const first = reopen({beforeUpload: upload.promise});
            await new Promise(setImmediate);
            if (pausedStartup) { upload.resolve(); await first; }
            const opening = reopen({beforeLoad: load.promise});
            await new Promise(setImmediate);
            upload.resolve();
            const {sessions, annotations} = await first;
            sessions.requestRecovery(original.id);
            await sessions.recover(original.id);
            if (pausedStartup) {
                annotations.model.layer(original.id).polygons[0].note = "Shared after recovery";
                await annotations.save();
                await sessions.refresh();
            }
            const resumed = JSON.parse(bookmarks)[0];
            assert.equal(resumed.revision, pausedStartup ? 7 : 6);
            load.resolve();
            await opening;
            assert.equal(displays.at(-1).confirmed, true);
            assert.deepEqual(JSON.parse(bookmarks)[0], resumed);
            await reopen();
            assert.equal(displays.at(-1).confirmed, true);
            assert.equal(uploads.length, pausedStartup ? 2 : 1);
            assert.equal(document.layers.length, 32);
            return;
        }
        if (latestEdit) {
            const upload = Promise.withResolvers(), attached = Promise.withResolvers(), refresh = Promise.withResolvers();
            const first = reopen({beforeUpload: upload.promise});
            await new Promise(setImmediate);
            let offline = retryColor;
            const second = reopen({beforeRefresh: async annotations => {
                attached.resolve(annotations);
                if (offline) throw new Error("Offline");
                await refresh.promise;
            }});
            const editing = await attached.promise;
            if (retryColor) await second;
            upload.resolve();
            await first;
            assert.equal(JSON.parse(bookmarks)[0].revision, 6);
            editing.model.layer(original.id).polygons[0].note = "Newer device edit";
            await editing.save();
            refresh.resolve();
            const {sessions} = await second;
            if (retryColor) {
                offline = false;
                await sessions.setContributorColor(original.id, "#123456");
            }
            assert.equal(displays.at(-1).canRecover, true);
            editing.model.layer(original.id).polygons[0].note = "Private after rejection";
            await editing.save();
            const retry = await reopen();
            assert.deepEqual(uploads.map(({body}) => [body.revision, body.collection.features[0].properties.note]),
                [[5, "Same note"], [5, "Newer device edit"]]);
            assert.equal(displays.at(-1).canRecover, true);
            retry.sessions.requestRecovery(original.id);
            await retry.sessions.recover(original.id);
            assert.deepEqual(document.layers.map(item => item.polygons[0].note), ["Private after rejection", "Same note"]);
            assert.equal(uploads.length, 2);
            return;
        }
        if (lateRejection) {
            const lateReply = Promise.withResolvers();
            const stale = reopen({beforeUpload: lateReply.promise});
            await new Promise(setImmediate);
            const current = await reopen();
            assert.equal(uploads.length, 2);
            current.sessions.requestRecovery(original.id);
            await current.sessions.recover(original.id);
            const resumed = JSON.parse(bookmarks)[0];
            assert.equal(resumed.revision, 6);
            lateReply.resolve();
            await stale;
            assert.deepEqual(JSON.parse(bookmarks)[0], resumed, "an obsolete rejection cannot pause the recovered drawing");
            await reopen();
            assert.equal(uploads.length, 2);
            assert.equal(document.layers.length, 32);
            return;
        }
        if (simultaneous || delayedLoad) {
            const firstReply = Promise.withResolvers(), secondWait = Promise.withResolvers();
            const oldColorReply = Promise.withResolvers();
            const firstOpening = reopen({beforeUpload: firstReply.promise, beforeColor: colorDuringUpload ? oldColorReply.promise : undefined});
            await new Promise(setImmediate);
            const secondOpening = reopen(simultaneous ? {beforeUpload: secondWait.promise} : {beforeLoad: secondWait.promise});
            await new Promise(setImmediate);
            assert.equal(uploads.length, simultaneous ? 2 : 1);
            firstReply.resolve();
            const first = await firstOpening;
            const colorSave = colorDuringUpload ? uploads[1].sessions.setContributorColor(original.id, "#123456") : null;
            if (simultaneous) secondWait.resolve();
            const recovering = simultaneous ? await secondOpening : first;
            await colorSave;
            recovering.sessions.requestRecovery(original.id);
            blocked = true;
            await recovering.sessions.recover(original.id);
            blocked = false;
            assert.equal(JSON.parse(bookmarks)[0].recoveryDeviceRevision, undefined);
            const copyId = document.layers[0].id;
            assert.equal(document.layers[0].offMap, true);
            if (delayedLoad) {
                recovering.annotations.model.layer(original.id).polygons[0].note = "Private while paused";
                await recovering.annotations.save();
                secondWait.resolve();
            }
            const oldColorSave = colorDuringUpload ? first.sessions.setContributorColor(original.id, "#005599") : null;
            if (oldColorSave) await new Promise(setImmediate);
            const retry = delayedLoad ? await secondOpening : await reopen();
            assert.deepEqual(uploads.map(({body}) => body.collection.features[0].properties.note),
                simultaneous ? ["Same note", "Same note"] : ["Same note"], "opening a paused drawing must send no polygons");
            retry.sessions.requestRecovery(original.id);
            await retry.sessions.recover(original.id);
            await retry.sessions.refresh();
            assert.equal(JSON.parse(bookmarks)[0].revision, 6, "recovery must use the saved copy when the device is full");
            const recoveredRevision = revision;
            assert.equal(JSON.parse(bookmarks)[0].recoveryDeviceRevision, recoveredRevision);
            assert.equal(uploads.length, simultaneous ? 2 : 1);
            if (simultaneous) {
                assert.equal(document.layers.length, 32);
                assert.equal(document.layers[0].id, copyId);
            } else {
                assert.deepEqual(document.layers.map(item => item.polygons[0].note),
                    ["Private while paused", "Same note", "Same note"]);
            }
            retry.annotations.model.layer(original.id).polygons[0].note = "Shared after recovery";
            await retry.annotations.save();
            await retry.sessions.refresh();
            assert.equal(uploads.at(-1).body.collection.features[0].properties.note, "Shared after recovery");
            const latest = JSON.parse(bookmarks)[0];
            assert.equal(latest.revision, 7);
            assert.equal(latest.recoveryDeviceRevision, recoveredRevision);
            if (simultaneous) {
                oldColorReply.resolve();
                await (oldColorSave ?? first.sessions.setContributorColor(original.id, "#005599"));
                assert.deepEqual(JSON.parse(bookmarks)[0], latest, "saving a color must not restore the earlier pause");
                await reopen();
                assert.equal(uploads.length, 3);
                assert.equal(document.layers.length, 32);
                assert.equal(document.layers[0].id, copyId);
                assert.equal(document.layers[1].polygons[0].note, "Shared after recovery");
            }
            return;
        }
        const first = await reopen();
        first.sessions.destroy();
        const {annotations, sessions} = await reopen();
        sessions.requestRecovery(original.id);
        blocked = true;
        await sessions.recover(original.id);
        assert.equal(document.layers.length, 2, "equal names, notes and geometry do not prove a copy exists");
        const [copy, restored] = readAnnotationLayers(document);
        assert.equal(copy.offMap, true);
        assert.deepEqual(copy.polygons, original.polygons);
        assert.ok(copy.recoveryId);
        assert.equal(restored.id, original.id);
        assert.equal(restored.recoveryId, undefined);
        assert.deepEqual(sessions.getMapReference(original.id), {id: sessionId, joinCode: "ABCDEFGH"});
        assert.deepEqual(exportAnnotationGeoJSON(copy), {...exportAnnotationGeoJSON(original), name: copy.name});
        if (otherTab) {
            blocked = false;
            const newer = await reopen();
            newer.annotations.model.layer(original.id).polygons[0].note = "Private in another tab";
            await newer.annotations.save();
            await newer.sessions.setContributorColor(original.id, "#123456");
            await sessions.recover(original.id);
            assert.equal(JSON.parse(bookmarks)[0].conflict, true, "the stale tab cannot resume the newer drawing");
            newer.sessions.destroy();
        } else if (action === "rename and add the copy") {
            annotations.renameDrawing(copy.id, "My renamed backup");
            await annotations.saveForSharing();
            annotations.addPersonalDrawing(annotations.model.layer(copy.id));
            await annotations.saveForSharing();
        } else {
            annotations.model.layers = annotations.model.layers.filter(layer => layer.id !== copy.id);
            await annotations.save();
        }
        sessions.destroy();
        blocked = false;
        const retry = await reopen();
        retry.sessions.requestRecovery(original.id);
        await retry.sessions.recover(original.id);
        assert.equal(JSON.parse(bookmarks)[0].revision, 6);
        assert.equal(uploads.length, 1);
        if (otherTab) {
            assert.deepEqual(readAnnotationLayers(document).map(item => item.polygons[0].note),
                ["Private in another tab", "First note", "Same note"]);
            return;
        }
        assert.equal(document.layers.length, 2);
        const [personal] = readAnnotationLayers(document);
        if (action === "rename and add the copy") {
            assert.equal(personal.id, copy.id);
            assert.equal(personal.name, "My renamed backup");
            assert.equal(personal.offMap, undefined);
            retry.sessions.destroy();
            sharedRevision++;
            const conflict = await reopen();
            conflict.sessions.destroy();
            const later = await reopen();
            later.sessions.requestRecovery(original.id);
            await later.sessions.recover(original.id);
            const [newCopy, oldCopy] = readAnnotationLayers(document);
            assert.equal(document.layers.length, 3, "a different conflict needs its own copy");
            assert.notEqual(newCopy.recoveryId, oldCopy.recoveryId);
            assert.equal(oldCopy.id, copy.id);
        } else {
            assert.notEqual(personal.id, copy.id);
            assert.equal(personal.offMap, true);
        }
    });
}

test("restoring a shared contribution exposes it only after successful device saving", async () => {
    const annotations = controller();
    annotations.savedSharingLayers = [];
    annotations.attachLayer = () => {};
    const events = []; let release;
    annotations.onCommittedChange = () => events.push(["saved", annotations.sharableLayers().map(layer => layer.id)]);
    annotations.storage.save = () => new Promise(resolve => { release = resolve; });
    const collection = { type: "FeatureCollection", features: [] };
    const restoring = annotations.restoreSharedContribution("Shared", collection);
    assert.deepEqual(events, []);
    assert.deepEqual(annotations.sharableLayers(), []);
    release(); const id = await restoring;
    assert.deepEqual(events, [["saved", [id]]]);
    annotations.storage.save = async () => { throw new Error("Storage full"); };
    await assert.rejects(annotations.restoreSharedContribution("Unsaved", collection), /Storage full/);
    assert.deepEqual(annotations.sharableLayers().map(layer => layer.id), [id]);
});


test("successful local saves clear the transient status instead of retaining a success paragraph", async () => {
    const annotations = controller();
    let finish;
    annotations.storage.save = () => new Promise(resolve => { finish = resolve; });
    const saving = annotations.save();
    assert.match(annotations.status.textContent, /Saving/);
    finish(); await saving;
    assert.equal(annotations.status.textContent, "");
    assert.equal(annotations.panel.open, false);
});

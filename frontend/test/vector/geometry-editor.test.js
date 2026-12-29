import assert from "node:assert/strict";
import test from "node:test";
import {FakeRasterControlDocument} from "../../test-support/raster/fake-controls-document.js";
import {PolygonGeometryEditor} from "../../src/vector/geometry-editor.js";

test("Delete outside the map leaves a hovered geometry vertex intact", () => {
    const removed = [];
    const editor = {session:{draft:{}}, hovered:1, container:{contains: target => target.onMap},
        removeVertex: vertex => removed.push(vertex)};
    const event = {key:"Delete", target:{onMap:false}, preventDefault(){}, stopPropagation(){}};
    PolygonGeometryEditor.prototype.handleKey.call(editor, event);
    assert.deepEqual(removed, []);
    event.target.onMap = true;
    PolygonGeometryEditor.prototype.handleKey.call(editor, event);
    assert.deepEqual(removed, [1]);
});

test("the editor explains the scope and lifetime of the copy before saving", () => {
    const container = new FakeRasterControlDocument().createElement("div");
    const map = {getContainer: () => container, on() {}, once() {}};
    const leaflet = {layerGroup() {}, DomEvent: {disableClickPropagation() {}, disableScrollPropagation() {}}};
    const editor = new PolygonGeometryEditor({map, leaflet, onEditingChange() {}});
    assert.match(editor.notice.textContent, /whole layer on the server for 7 days/);
    assert.match(editor.notice.textContent, /Only this browser can open it in Your uploads/);
});

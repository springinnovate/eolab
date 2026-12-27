import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { MapLayerStyleEditor } from '../../src/map-layers/style-editor.js';
import { VectorFilterControls } from '../../src/vector/filter-controls.js';
import { EMPTY_VECTOR_FILTER } from '../../src/vector/filter.js';
import { describeVectorLabels, normalizeVectorStyle, vectorStyleLegend } from '../../src/vector/style.js';
import { MapInspectionController } from '../../src/map-inspection-controller.js';
import { FakeRasterControlDocument } from '../../test-support/raster/fake-controls-document.js';

/** Build connected style and histogram panels with inspectable layer edits.
 * @param {()=>boolean} [canEditStyle] Current map's user style setting.
 * @param {(key:string)=>void} [onFilterRequested] Open the named map copy's filter.
 * @return {Object} Editor, inspection dock, map layers and observed actions.
 */
function fixture(canEditStyle = () => true, onFilterRequested) {
    const doc = new FakeRasterControlDocument();
    const root = doc.mountLayerStyleSheet();
    doc.querySelector('#app').append(root);
    const histogram = doc.querySelector('#map-histogram-panel');
    histogram.hidden = true;
    doc.mountOpenViews(readFileSync(new URL('../../index.html', import.meta.url), 'utf8'), 'map-inspection-tabs');
    doc.querySelector('#vector-feature-inspector').hidden = true;
    doc.querySelector('#vector-time-series').hidden = true;
    doc.querySelector('#vector-feature-profile').hidden = true;
    doc.querySelector('#vector-filter-panel').hidden = true;
    doc.querySelector('#models-panel').hidden = true;
    doc.querySelector('#planning-panel').hidden = true;
    doc.querySelector('#settings-panel').hidden = true;
    doc.querySelector('#annotations-panel').hidden = true;
    doc.querySelector('#raster-series').hidden = true;
    const surface = doc.querySelector('#map-inspection');
    histogram.append(doc.querySelector('#close-map-histogram'));
    surface.append(histogram);
    const inspection = new MapInspectionController({ documentContext: doc });
    let layers = [{ key: 'a', label: 'a.tif', visible: true, opacity: 0.4 },
        { key: 'b', label: 'b.gpkg', visible: true, opacity: 1 }];
    const styleButtons = ['a', 'b'].map(key => {
        const button = doc.createElement('button');
        button.dataset = { layerKey: key };
        return button;
    });
    const querySelectorAll = doc.querySelectorAll.bind(doc);
    doc.querySelectorAll = selector => selector === '[data-layer-action="style"]'
        ? styleButtons.filter(button => layers.some(layer => layer.key === button.dataset.layerKey))
        : querySelectorAll(selector);
    const edits = [];
    const vectorStyleEvents = [];
    const openedTargets = [];
    const rasterTargets = [];
    const drawings = new Map();
    const vectorTarget = {key: 'b', style: {label: null}};
    const editor = new MapLayerStyleEditor({ documentContext: doc, canEditStyle, describeVectorLabels,
        onTargetChange: key => openedTargets.push(key), onFilterRequested,
        getDrawingAppearance: key => drawings.get(key) ?? null,
        mapLayers: {
            snapshots: () => layers,
            setOpacity(key, value) { layers.find(layer => layer.key === key).opacity = value; edits.push([key, value]); },
        },
        rasterViewer: {
            openStyle(key) { rasterTargets.push(key); return key === 'a'; },
            closeStyle() { rasterTargets.push(null); },
            refreshStyle() {},
        },
        vectorStyleControls: {
            show(target) { vectorStyleEvents.push(["show", target.key]); },
            hide() { vectorStyleEvents.push(["hide"]); },
        },
        getVectorStyleTarget: key => key === 'b' ? vectorTarget : null,
    });
    return { doc, root, histogram, surface, inspection, layers, styleButtons, edits, editor,
        vectorStyleEvents, openedTargets, rasterTargets, drawings, vectorTarget,
        setLayers(value) { layers = value; } };
}

test('a raster swatch opens a visible sheet when Catalog just hid the histogram or its placement controls', () => {
    const h = fixture();
    h.layers[0].datasetKind = 'raster';
    const mapLayerController = {snapshots: () => h.layers};
    const main = readFileSync(new URL('../../src/main.js', import.meta.url), 'utf8');
    const binding = main.slice(main.indexOf('mapLayerController.onStyle ='), main.indexOf('/** Keep the histogram and header'));
    new Function('document', 'mapInspection', 'mapLayerController', 'layerStyleEditor', `
        const histogramHeaders = new Set(["histogram", "histogram-placement"]);
        let activeSamplingTool;
        mapInspection.subscribeActiveTool(tool => { activeSamplingTool = tool; });
        ${binding}
    `)(h.doc, h.inspection, mapLayerController, h.editor);
    let width = 360;
    h.surface.getBoundingClientRect = () => ({width});
    for (const [sample, slot] of [[false, '#placement-style'], [true, '#inspected-style']]) {
        width = 360;
        h.inspection.inspectAreaHistogram(sample);
        mapLayerController.onStyle('a');
        assert.equal(h.root.parentElement, h.doc.querySelector(slot));
        width = 0;
        mapLayerController.onStyle('a');
        assert.equal(h.editor.docked, false, 'the swatch must work before the next resize notification');
        assert.equal(h.root.hidden, false);
        assert.equal(h.doc.activeElement, h.doc.querySelector('#close-layer-style'));
    }
    h.editor.destroy();
    h.inspection.destroy();
});

test('following the current raster leaves a dismissed style editor closed', () => {
    const h = fixture();
    const host = h.doc.createElement('div');
    h.editor.inspect('a', host, {openIfClosed: true});
    assert.equal(h.root.hidden, false);
    h.editor.close();
    h.editor.inspect('a', host);
    assert.equal(h.root.hidden, true);
    h.editor.open('a', {host, focus: false});
    assert.equal(h.root.hidden, false);
    const separate = fixture();
    separate.editor.open('b');
    separate.editor.close();
    separate.editor.inspect('a', separate.doc.createElement('div'));
    assert.equal(separate.root.hidden, true, 'Changing rows must not reopen a dismissed standalone editor');
});

test('one editor keeps its layer identity through reorder and persists opacity on close', () => {
    const h = fixture();
    h.editor.open('a');
    assert.equal(h.root.hidden, false);
    assert.deepEqual(h.openedTargets, ['a']);
    assert.equal(h.doc.activeElement, h.editor.closeButton);
    h.setLayers([...h.layers].reverse());
    h.editor.refresh();
    assert.equal(h.editor.title.textContent, 'a.tif');
    h.editor.opacity.focus();
    h.editor.opacity.value = '65';
    h.editor.opacity.dispatchEvent(new Event('input'));
    assert.deepEqual(h.edits, [['a', 0.65]]);
    assert.equal(h.editor.opacityValue.textContent, '65%');
    assert.equal(h.editor.opacity.getAttribute('aria-valuetext'), '65 percent', 'standalone input refresh does not require composition');
    const escape = new Event('keydown', { cancelable: true });
    Object.defineProperty(escape, 'key', { value: 'Escape' });
    h.doc.dispatchEvent(escape);
    assert.equal(h.root.hidden, true);
    assert.deepEqual(h.openedTargets, ['a', null]);
    assert.equal(h.doc.activeElement, h.styleButtons[0]);
    h.editor.open('a');
    assert.equal(h.editor.opacity.value, '65');
    h.editor.destroy();
});

test('opening a histogram keeps the sheet and revoking style permission releases its target', () => {
    let enabled = true;
    const h = fixture(() => enabled);
    h.editor.open('a');
    h.inspection.showHistogram(1);
    assert.equal(h.inspection.activeTool, 'histogram');
    assert.equal(h.root.hidden, false);
    assert.equal(h.editor.key, 'a');
    assert.equal(h.editor.title.textContent, 'a.tif');
    assert.equal(h.editor.rasterControls.hidden, false);
    assert.equal(h.editor.opacity.value, '40');
    enabled = false;
    h.editor.opacity.value = '95';
    h.editor.opacity.dispatchEvent(new Event('input'));
    h.editor.refresh();
    h.editor.open('a');
    h.editor.open('b');
    assert.equal(h.root.hidden, true);
    assert.equal(h.editor.key, null);
    assert.deepEqual(h.edits, []);
    assert.equal(h.inspection.activeTool, 'histogram');
    enabled = true;
    h.editor.open('b');
    assert.equal(h.inspection.activeTool, 'histogram');
    assert.equal(h.editor.title.textContent, 'b.gpkg');
    h.editor.destroy();
    h.inspection.destroy();
});

test('renaming a layer updates its sheet without changing the active tool or keyboard focus', () => {
    const h = fixture();
    h.editor.open('a');
    h.inspection.showHistogram(1);
    const activeTool = h.inspection.activeTool;
    const focused = h.doc.activeElement;
    h.layers[0].label = 'Human impact';
    h.editor.refresh();
    assert.equal(h.editor.title.textContent, 'Human impact');
    assert.equal(h.inspection.activeTool, activeTool);
    assert.equal(h.doc.activeElement, focused);
    h.editor.open('b');
    h.layers[1].label = 'Restoration sites with an extended label that wraps across multiple lines · copy 2';
    h.editor.refresh();
    assert.equal(h.editor.title.textContent, h.layers[1].label);
    assert.equal(h.editor.title.title, h.layers[1].label);
    h.editor.open('a');
    assert.equal(h.editor.title.title, '');
    h.editor.destroy();
});

test('vector preview uses actual category colors, opacity and label field, and closes after removal', () => {
    const h = fixture();
    h.layers[1].opacity = 0.5;
    const label = {field: 'class_code', fontFamily: 'Monospaced', fontSize: 18, fontWeight: 'bold',
        fontColor: '#342811', haloColor: '#ffeecc', haloWidth: 2, placement: 'center', minimumZoom: 14};
    h.vectorTarget.style = normalizeVectorStyle({geometryKind: 'polygon', fillColor: '#245634', strokeColor: '#101010',
        fillOpacity: 0.6, strokeOpacity: 1, strokeWidth: 2, label, categorical: {field: 'class_code', limit: 2, rules: [
            {value: {kind: 'string', value: 'FOR'}, label: 'Tree cover', color: '#245634'},
            {value: {kind: 'string', value: 'WTR'}, label: 'Water', color: '#289ace'},
        ], otherColor: null, missingColor: null}});
    h.layers[1].legend = vectorStyleLegend(h.vectorTarget.style);
    h.editor.open('b');
    assert.equal(h.editor.rasterControls.hidden, true);
    const preview = h.doc.querySelector('#vector-style-preview');
    assert.equal(preview.hidden, false);
    const polygons = preview.querySelectorAll('polygon');
    assert.deepEqual(polygons.map(shape => shape.getAttribute('fill')), ['#245634', '#289ace']);
    assert.notEqual(polygons[0].getAttribute('points'), polygons[1].getAttribute('points'));
    const marks = preview.querySelectorAll('svg').map(svg => svg.parentElement);
    const labels = marks.map(mark => mark.querySelector('span'));
    assert.deepEqual(labels.map(text => text.textContent), ['FOR', 'WTR']);
    assert.deepEqual(marks.map(mark => mark.parentElement.querySelector('figcaption').textContent), ['Tree cover', 'Water']);
    assert.equal(marks[0].style.opacity, '0.5', 'whole-layer opacity also applies to the label');
    assert.equal(polygons[0].getAttribute('fill-opacity'), '0.6');
    assert.equal(labels[0].style.fontFamily, 'monospace');
    assert.equal(labels[0].style.fontSize, '18px');
    assert.equal(labels[0].style.fontWeight, 'bold');
    assert.equal(labels[0].style.color, '#342811');
    assert.equal(labels[0].style.webkitTextStroke, '4px #ffeecc');
    assert.match(preview.querySelector('small').textContent, /class_code.*zoom 14/i);
    h.vectorTarget.style = {...h.vectorTarget.style, label: {...label, field: 'site_name', placement: 'above'}};
    h.editor.refresh();
    assert.equal(preview.querySelector('svg').parentElement.querySelector('span').textContent, 'site_name');
    assert.equal(preview.querySelector('svg').parentElement.dataset.placement, 'above');
    assert.match(preview.querySelector('small').textContent, /field name.*sample text/i);
    assert.deepEqual(h.vectorStyleEvents.at(-1), ["show", "b"]);
    h.setLayers([h.layers[0]]);
    h.editor.refresh();
    assert.equal(h.root.hidden, true);
    assert.equal(h.editor.key, null);
    assert.equal(h.doc.activeElement, h.doc.querySelector('#map-layers-heading'));
    h.editor.destroy();
});

test('catalog and details shortcuts preserve hidden layer state and receive focus on close', () => {
    for (const key of ['a', 'b']) {
        const h = fixture();
        const layer = h.layers.find(layer => layer.key === key);
        layer.visible = false;
        const before = structuredClone(h.layers);
        const shortcut = h.doc.createElement();
        shortcut.isConnected = true;
        shortcut.focus();
        h.editor.open(key);
        assert.equal(h.editor.key, key);
        assert.equal(h.editor.title.textContent, layer.label);
        h.editor.close();
        assert.equal(h.doc.activeElement, shortcut);
        assert.deepEqual(h.layers, before);
        assert.deepEqual(h.edits, []);
        h.editor.destroy();
    }
});

test('the style samples preserve point size, line ranges and missing labels without fabricating feature values', () => {
    const h = fixture();
    const preview = h.doc.querySelector('#vector-style-preview');
    const show = style => {
        h.vectorTarget.style = normalizeVectorStyle(style);
        h.layers[1].legend = vectorStyleLegend(h.vectorTarget.style);
        h.editor.open('b');
    };
    show({geometryKind: 'point', fillColor: '#55cc77', fillOpacity: 0.7, strokeColor: '#112233',
        strokeOpacity: 0.8, strokeWidth: 8, pointSize: 36});
    const circle = preview.querySelector('circle');
    assert.equal(circle.getAttribute('r'), '18');
    assert.equal(circle.getAttribute('stroke-width'), '8');
    assert.ok(parseFloat(preview.querySelector('svg').parentElement.style.minWidth) >= 44,
        'The entire point and outline must fit beside the caption');
    assert.equal(preview.querySelector('small'), null);

    const label = {field: 'length_km', fontFamily: 'Serif', fontSize: 16, fontWeight: 'normal', fontColor: '#203014',
        haloColor: '#fafafa', haloWidth: 1, placement: 'follow-line', minimumZoom: 0};
    const line = {geometryKind: 'line', strokeColor: '#244124', strokeOpacity: 0.7, strokeWidth: 7, label};
    const graduated = {field: 'length_km', method: 'percentile-interval', classCount: 2, palette: 'blue-yellow-red',
        rules: [{minimum: null, maximum: 4, color: '#331166'}, {minimum: 4, maximum: null, color: '#226622'}],
        missingColor: null};
    show({...line, graduated});
    const paths = preview.querySelectorAll('path');
    assert.deepEqual(paths.map(path => path.getAttribute('stroke')), ['#331166', '#226622']);
    assert.equal(paths[0].getAttribute('stroke-width'), '7');
    assert.equal(paths[0].getAttribute('vector-effect'), 'non-scaling-stroke');
    const lineMarks = preview.querySelectorAll('svg').map(svg => svg.parentElement);
    assert.deepEqual(lineMarks.map(mark => mark.parentElement.querySelector('figcaption').textContent), ['≤ 4', '> 4']);
    assert.deepEqual(lineMarks.map(mark => mark.querySelector('span').textContent), ['length_km', 'length_km']);
    assert.equal(lineMarks[0].dataset.placement, 'follow-line');
    assert.equal(lineMarks[0].querySelector('span').style.fontFamily, 'Georgia, serif');
    assert.doesNotMatch(preview.querySelector('small').textContent, /zoom/i);
    show({...line, graduated: {...graduated, rules: [], missingColor: '#999999'}});
    const nullSample = preview.querySelector('svg').parentElement;
    assert.equal(nullSample.parentElement.querySelector('figcaption').textContent, 'No value');
    assert.equal(nullSample.querySelector('span'), null);
    h.editor.destroy();
    h.inspection.destroy();
});

test('closing falls back when a shortcut was removed, hidden, disabled, or in a collapsed pane', () => {
    for (const reason of ['removed', 'hidden', 'disabled', 'collapsed']) {
        const h = fixture();
        const shortcut = h.doc.createElement();
        shortcut.isConnected = true;
        shortcut.focus();
        h.editor.open('a');
        if (reason === 'removed') shortcut.isConnected = false;
        if (reason === 'hidden') shortcut.hidden = true;
        if (reason === 'disabled') shortcut.disabled = true;
        // Native focus is a no-op when a CSS-collapsed ancestor hides a control.
        if (reason === 'collapsed') shortcut.focus = () => {};
        h.editor.close();
        assert.equal(h.doc.activeElement, h.styleButtons[0]);
        h.editor.destroy();
    }
});

test('only a swatch toggles its sheet; reopening retains the draft until another layer is selected', () => {
    const h = fixture();
    h.inspection.showHistogram(2);
    h.styleButtons[0].focus();
    h.editor.toggle('a');
    h.editor.toggle('a');
    assert.equal(h.root.hidden, true);
    assert.equal(h.doc.activeElement, h.styleButtons[0]);
    assert.deepEqual(h.rasterTargets, ['a'], 'hiding must leave a pending edit attached to this key');
    h.editor.toggle('a');
    const shortcut = h.doc.createElement('button');
    shortcut.focus();
    h.editor.open('a');
    assert.equal(h.root.hidden, false, 'an explicit Style shortcut opens its target even if it is already on screen');
    assert.deepEqual(h.rasterTargets, ['a']);
    h.styleButtons[1].focus();
    h.editor.toggle('b');
    assert.deepEqual(h.rasterTargets, ['a', null, 'b']);
    assert.equal(h.editor.title.textContent, 'b.gpkg');
    h.editor.closeButton.click();
    assert.equal(h.doc.activeElement, h.styleButtons[1]);
    assert.equal(h.inspection.activeTool, 'histogram');
    assert.equal(h.histogram.hidden, false);
    h.editor.destroy();
    h.inspection.destroy();
});

test('Filter features leaves the vector sheet and keeps the same copy ready to style again', () => {
    const mapLayerController = {};
    const h = fixture(undefined, key => mapLayerController.onFilter(key));
    h.root.append(h.editor.filterButton);
    const filter = new VectorFilterControls({
        documentContext: h.doc, inspection: h.inspection,
        getTarget: key => key === 'b' ? {label: 'b.gpkg', fields: [], filter: EMPTY_VECTOR_FILTER, status: ''} : null,
    });
    const main = readFileSync(new URL('../../src/main.js', import.meta.url), 'utf8');
    const binding = main.slice(main.indexOf('mapLayerController.onEditFieldDisplay ='), main.indexOf('mapLayerController.onZoomFiltered ='));
    new Function('mapLayerController', 'layerStyleEditor', 'vectorFilterControls', binding)(mapLayerController, h.editor, filter);
    h.styleButtons[1].isConnected = true;
    h.styleButtons[1].focus();
    h.editor.toggle('b');
    h.editor.opacity.value = '65';
    h.editor.opacity.dispatchEvent(new Event('input'));
    h.editor.filterButton.focus();
    h.editor.filterButton.click();
    assert.equal(h.inspection.activeTool, 'filter');
    assert.equal(filter.title.textContent, 'b.gpkg');
    assert.equal(h.root.hidden, true, 'the style popover must not cover the active filter');
    assert.equal(h.openedTargets.at(-1), null);
    filter.close();
    assert.equal(h.doc.activeElement, h.styleButtons[1]);
    h.editor.toggle('b');
    assert.equal(h.editor.opacity.value, '65');
    assert.deepEqual(h.rasterTargets, ['b'], 'the same style target was retained');
    const menuFilter = h.doc.createElement('button');
    menuFilter.isConnected = true;
    menuFilter.focus();
    mapLayerController.onFilter('b');
    assert.equal(h.root.hidden, true, 'the layer menu must also reveal the filter');
    filter.close();
    assert.equal(h.doc.activeElement, menuFilter, 'Esc returns to the menu command that opened the filter');
    h.editor.open('a', {host: h.histogram});
    mapLayerController.onFilter('b');
    assert.equal(h.root.hidden, false, 'docked raster controls do not cover the filter');
    filter.destroy();
    h.editor.destroy();
    h.inspection.destroy();
});

test('a drawing keeps its own controls and unfinished fields while the separate right editor is open', () => {
    const h = fixture();
    h.layers.push({key: 'drawing', label: 'Habitat notes', opacity: 0.8, visible: true});
    const form = h.doc.createElement('div');
    const outline = h.doc.createElement('input');
    form.append(outline);
    h.drawings.set('drawing', form);
    h.inspection.showHistogram();
    h.editor.toggle('drawing');
    assert.equal(h.editor.drawingHost.firstElementChild, form);
    assert.equal(h.editor.opacity.closest('label').hidden, true);
    outline.value = '#423730';
    h.editor.refresh();
    h.editor.toggle('drawing');
    h.editor.toggle('drawing');
    assert.equal(h.editor.drawingHost.firstElementChild, form);
    assert.equal(outline.value, '#423730');
    h.editor.toggle('b');
    assert.equal(h.editor.drawingHost.firstElementChild, null);
    assert.equal(h.inspection.activeTool, 'histogram');
    h.editor.destroy();
    h.inspection.destroy();
});

test('paired colors open in the sheet without opening a histogram or offering ordinary opacity', () => {
    const h = fixture();
    h.layers[0].opacityLocked = true;
    h.layers[0].effectiveOpacity = 1;
    h.editor.open('a');
    assert.equal(h.root.hidden, false);
    assert.equal(h.editor.key, 'a');
    assert.equal(h.histogram.hidden, true);
    assert.equal(h.editor.pairedHost.hidden, false);
    assert.equal(h.editor.rasterControls.hidden, true);
    assert.equal(h.editor.opacity.closest('label').hidden, true);
    h.editor.opacity.dispatchEvent(new Event('input'));
    assert.deepEqual(h.edits, []);
    h.editor.destroy();
});

test('entering and leaving 2D updates the open sheet and restores the individual opacity', () => {
    const h = fixture();
    h.editor.open('a');
    h.layers[0].opacityLocked = true;
    h.editor.refresh();
    assert.equal(h.root.hidden, false);
    assert.equal(h.editor.pairedHost.hidden, false);
    assert.equal(h.histogram.hidden, true);
    h.layers[0].opacityLocked = false;
    h.editor.refresh();
    assert.equal(h.editor.pairedHost.hidden, true);
    assert.equal(h.root.hidden, false);
    assert.equal(h.editor.opacity.disabled, false);
    assert.equal(h.editor.opacity.value, '40');
    h.editor.destroy();
});

test('Escape closes only the focused map tool while its neighbour stays usable', () => {
    const h = fixture();
    h.editor.open('a');
    h.inspection.showHistogram();
    /** Dispatch Escape and report whether a panel consumed it.
     * @return {boolean} True if the browser's default action was cancelled.
     */
    const escape = () => {
        const event = new Event('keydown', { cancelable: true });
        Object.defineProperty(event, 'key', { value: 'Escape' });
        h.doc.dispatchEvent(event);
        return event.defaultPrevented;
    };
    for (const panel of [h.root, h.histogram]) {
        const select = h.doc.createElement('SELECT');
        const option = h.doc.createElement('OPTION');
        select.append(option);
        panel.append(select);
        option.focus();
        assert.equal(escape(), false, 'Escape belongs to the open palette picker');
        assert.equal(panel.hidden, false);
    }
    h.doc.querySelector('#close-map-histogram').focus();
    escape();
    assert.equal(h.histogram.hidden, true);
    assert.equal(h.root.hidden, false);
    assert.equal(h.editor.key, 'a');
    assert.equal(h.surface.popoverOpen, true);
    h.inspection.showHistogram();
    h.editor.opacity.focus();
    escape();
    assert.equal(h.histogram.hidden, false);
    assert.equal(h.root.hidden, true);
    assert.equal(h.surface.popoverOpen, true);
    h.editor.destroy();
    h.inspection.destroy();
});

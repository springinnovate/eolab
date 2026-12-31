import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import { MapInteractionTools } from '../src/map-interaction-tools.js';
import { readSelectedFeatures } from '../src/vector/lasso.js';
import { resolveVisitorControls } from '../src/visitor-controls.js';

const mapMarkup = readFileSync(new URL('../index.html', import.meta.url), 'utf8');

/** Minimal native-event control used by the production map-tool component. */
class Control extends EventTarget {
    /** Create an empty native-event control. */
    constructor() { super(); this.hidden=false; this.disabled=false; this.value=''; this.dataset={}; this.attributes={}; this.children=[]; this.classList={toggle(){}}; }
    /** Record an accessible attribute.
     * @param {string} name Attribute name.
     * @param {string} value Attribute value.
     * @return {void}
     */
    setAttribute(name,value) { this.attributes[name]=value; }
    /** Clear an unavailable shortcut.
     * @param {string} name Attribute to remove.
     * @return {void}
     */
    removeAttribute(name) { delete this.attributes[name]; }
    /** Read a control's shortcut from the rendered markup.
     * @param {string} name Attribute name.
     * @return {string|null} Attribute value when present.
     */
    getAttribute(name) { return this.attributes[name] ?? null; }
    /** Replace select options and select the first choice.
     * @param {...Control} children New options.
     * @return {void}
     */
    replaceChildren(...children) { this.children=children; this.value=children[0]?.value??''; }
}

/** Build independent map, controls and source choices around the real tool component.
 * @param {Function} [selectFeatures] Source API supplied by composition.
 * @param {import('../src/map-interaction-tools.js').MapToolAvailability} [availability] Effective visitor choices.
 * @param {(mode:import('../src/map-interaction-tools.js').MapMode)=>void|false} [onModeRequested] Let a tool select its own pointer.
 * @return {Object} Tool and observable map/control boundaries.
 */
function fixture(selectFeatures=async()=>({matched:2,featureIds:['1','9007199254740993'],geometry:{type:'FeatureCollection',features:[]}}),
    availability=resolveVisitorControls(), onModeRequested) {
    const select=new Control(),status=new Control(),clear=new Control(),lassoPage=new Control(),container=new Control();
    const modeStatus=new Control(),resume=new Control(),filterContext=new Control();
    const modeButtons = [];
    for (const [markup, mode, contents] of mapMarkup.matchAll(/<button\b[^>]*\sdata-task-mode="([^"]+)"[^>]*>([\s\S]*?)<\/button>/g)) {
        const button = new Control();
        button.id = markup.match(/id="([^"]+)"/)?.[1] ?? "";
        const shortcut = markup.match(/aria-keyshortcuts="([^"]+)"/)?.[1];
        if (shortcut) button.setAttribute('aria-keyshortcuts', shortcut);
        button.title = markup.match(/title="([^"]+)"/)?.[1] ?? "";
        const label = markup.match(/aria-label="([^"]+)"/)?.[1];
        if (label) button.setAttribute('aria-label', label);
        button.textContent = markup.match(/aria-label="([^"]+)"/)?.[1] ?? contents.match(/<strong>([^<]+)<\/strong>/)?.[1] ?? markup.match(/title="([^"]+)"/)?.[1] ?? contents.trim();
        button.dataset.taskMode = mode;
        modeButtons.push(button);
    }
    const directoryButtons = [...modeButtons.filter(button => button.id.startsWith('task-')),
        modeButtons.find(button => button.id === 'sampler-pan')];
    const document=new Control();document.querySelectorAll=()=>modeButtons;
    document.body = new Control();
    document.body.closest = () => null;
    document.activeElement = document.body;
    document.defaultView = new EventTarget();
    document.hasFocus = () => true;
    container.closest = selector => selector === '[data-map-shortcuts]' ? container : null;
    container.focus=()=>{document.activeElement=container; document.dispatchEvent(new Event('focusin'));};
    const nodes={'#map-interaction-status':modeStatus,'#lasso-task-page':lassoPage,'#lasso-layer':select,'#lasso-selection-status':status,
        '#clear-lasso-selection':clear,'#resume-lasso-mode':resume,'#lasso-filter-context':filterContext,'#draw-another-lasso':new Control()};
    for (const id of ['layer-name','layer-icon','layer-palette','instruction','rule','result','count','report','display-note',
        'replace','add','remove','undo','redo']) nodes['#lasso-' + id] = new Control();
    for (const id of ['inspect-lasso-feature','zoom-lasso-selection','show-lasso-layer','clear-lasso-results','show-lasso-selection']) nodes['#' + id] = new Control();
    document.querySelector=selector=>nodes[selector];document.createElement=()=>new Control();
    const capture=new Set();container.setPointerCapture=id=>capture.add(id);container.hasPointerCapture=id=>capture.has(id);container.releasePointerCapture=id=>capture.delete(id);
    const attached = new Set();
    const map={dragEnabled:true,getContainer:()=>container,dragging:{enabled:()=>map.dragEnabled,disable:()=>{map.dragEnabled=false;},enable:()=>{map.dragEnabled=true;}},
        hasLayer:layer=>attached.has(layer),removeLayer:layer=>layer.remove(),
        on(){},off(){},mouseEventToContainerPoint:event=>({x:event.clientX,y:event.clientY}),
        containerPointToLatLng:point=>({lng:point.x/10,lat:point.y/10})};
    const layers=[];
    const layer=()=>({addTo(){attached.add(this);layers.push(this);return this;},remove(){attached.delete(this);this.removed=true;},points:[],addLatLng({lat,lng}){this.points.push([lat,lng]);}});
    const leaflet = {
        polyline: () => layer(),
        polygon: (_points, options) => Object.assign(layer(), {type:'polygon', options}),
        geoJSON: (geometry, options) => Object.assign(layer(), {geometry, options}),
        canvas: layer,
        featureGroup: strokes => Object.assign(layer(), {geometry: strokes[0].geometry, strokes, on(){}}),
        circleMarker: () => layer(),
    };
    let targets=[{key:'hidden-view',label:'Filtered sites',visible:false,filterSummary:'kind matches forest',selection:{collectionId:'vectors',itemId:'sites',assetKey:'data',layerName:'sites',filter:{enabled:true,match:'any',rules:[{field:'kind',operator:'eq',value:'forest'}]}}}];
    const actions=[], inspectionRequests=[], activations=[], markers=[];
    let currentLayerKey = null;
    const tools=new MapInteractionTools({documentContext:document,map,leaflet,getTargets:()=>targets,
        availability,onActionsChange:active=>actions.push(active),onClearSelection:()=>{},
        getCurrentLayerKey:()=>currentLayerKey, getSelectedLassoKey:()=>tools.display?.key,
        onActivateLasso:target=>activations.push(target.key),
        layerKey:()=>null,onLassoTarget:(key,counts)=>markers.push({key,counts}),navigateSelection(){},showLayer(){},inspectFeature(){},
        onModeRequested:mode=>{ inspectionRequests.push(mode); return onModeRequested?.(mode); },
        selectFeatures:async(target,area,signal,operation)=>{
            const result=await selectFeatures(target.selection,area,signal,operation);
            if (!signal.aborted) tools.setSelectionDisplay({key:target.key,polygon:area,geometry:result.geometry,count:result.matched,label:target.label});
        }});
    return {tools,select,status,clear,lassoPage,resume,modeStatus,filterContext,directoryButtons,inspectionRequests,container,document,map,layers,attached,actions,setTargets:next=>{targets=next;},getTargets:()=>targets,
        modeButtons, activations, markers, setCurrent:key=>{currentLayerKey=key;}};
}

/** Return one primary pointer event in the fake map's screen coordinates.
 * @param {number} x Screen x.
 * @param {number} y Screen y.
 * @param {string} [ancestorSelector] Selector matching an ancestor of the hit element.
 * @return {Pick<PointerEvent, 'clientX'|'clientY'|'pointerId'|'pointerType'|'button'|'isPrimary'|'preventDefault'|'stopImmediatePropagation'>
 *     & {target:{closest:(selector:string)=>object|null}}} Primary pointer input for the map.
 */
const pointer = (x, y, ancestorSelector) => ({
    clientX: x, clientY: y, pointerId: 1, pointerType: 'mouse', button: 0, isPrimary: true,
    target: { closest(selector) { return selector === ancestorSelector ? this : null; } },
    preventDefault() {},
    stopImmediatePropagation() {},
});
const polygon={type:'Polygon',coordinates:[[[0,0],[2,0],[1,2],[0,0]]]};

/** Send a shortcut as it bubbles up from a map or panel control.
 * @param {Control} document Test document with a body.
 * @param {string} key KeyboardEvent key.
 * @param {KeyboardEventInit} [options] Modifiers and repeat state.
 * @param {string[]} [ancestors] Selectors matching the target and its ancestors.
 * @return {Event} Event after the sampler has had a chance to handle it.
 */
function pressKey(document, key, options = {}, ancestors = ['[data-map-shortcuts]']) {
    const event = Object.assign(new Event('keydown', {cancelable:true}), {key, ...options});
    document.activeElement = {
        closest: selector => selector.split(/,\s*/).some(part => ancestors.includes(part)) ? document.body : null,
    };
    document.dispatchEvent(new Event('focusin'));
    Object.defineProperty(event, 'target', {value:document.activeElement});
    // The test controls have no DOM tree. Deliver document capture before body bubbling.
    document.dispatchEvent(event);
    document.body.dispatchEvent(event);
    document.dispatchEvent(new Event('keyup'));
    return event;
}

test('sampler keys request the same tasks as their buttons and backtick gives the map focus', () => {
    const h = fixture();
    for (const [key, mode] of [['2','box'], ['1','pixel'], ['3','lasso'], ['`','pan']]) {
        for (const button of h.modeButtons.filter(button => button.dataset.taskMode === mode)) {
            assert.equal(button.getAttribute('aria-keyshortcuts'), key);
        }
        assert.equal(pressKey(h.document, key).defaultPrevented, true);
        assert.equal(h.tools.mode, mode);
        assert.equal(h.map.dragEnabled, mode !== 'lasso');
    }
    assert.deepEqual(h.inspectionRequests, ['box','pixel','lasso','pan']);
    assert.equal(h.document.activeElement, h.container);
    h.tools.dispose();
    assert.equal(pressKey(h.document, '1').defaultPrevented, false);
});

test('toolbar hints and key handling follow focus, overlays, keyboard state and visitor access', () => {
    const h = fixture();
    const histogram = h.modeButtons.find(button => button.dataset.taskMode === 'box');
    /** @return {string[]} Shortcuts announced by the toolbar and directory. */
    const hints = () => h.modeButtons.map(button => button.getAttribute('aria-keyshortcuts')).filter(Boolean);
    assert.equal(pressKey(h.document, '2', {}, ['input', '[data-map-shortcuts]']).defaultPrevented, false);
    assert.deepEqual(hints(), []);
    assert.equal(histogram.title, 'Raster histogram');
    h.container.focus();
    assert.equal(histogram.title, 'Raster histogram (2)');
    const query = h.document.querySelector;
    h.document.querySelector = selector => selector.includes('dialog[open]') || query(selector);
    h.document.dispatchEvent(new Event('toggle'));
    assert.deepEqual(hints(), []);
    assert.equal(pressKey(h.document, '2').defaultPrevented, false);
    h.document.querySelector = query;
    h.document.dispatchEvent(new Event('toggle'));
    assert.equal(hints().length, 8);
    h.document.dispatchEvent(new Event('compositionstart'));
    assert.deepEqual(hints(), []);
    assert.equal(pressKey(h.document, '2').defaultPrevented, false);
    h.document.dispatchEvent(new Event('compositionend'));
    h.document.dispatchEvent(Object.assign(new Event('keydown'), {key:'Shift', shiftKey:true}));
    assert.deepEqual(hints(), []);
    h.document.dispatchEvent(new Event('keyup'));
    assert.equal(hints().length, 8);
    h.tools.setEditing(true);
    assert.deepEqual(hints(), []);
    h.tools.setEditing(false);
    h.tools.setAvailability({...resolveVisitorControls(), histogramBox:false});
    assert.equal(hints().includes('2'), false);
    assert.equal(pressKey(h.document, '2').defaultPrevented, false);
    assert.equal(pressKey(h.document, '3').defaultPrevented, true);
    assert.equal(pressKey(h.document, 'Escape').defaultPrevented, false);
    assert.deepEqual(h.inspectionRequests, ['lasso']);
    h.tools.dispose();
    assert.deepEqual(hints(), []);
});

test('a parcel pick owns one click and cannot be restored by a visit or a stale map handler', () => {
    const h = fixture(), picks = [];
    assert.equal(h.actions.at(-1).pickParcel, undefined);
    h.tools.requestMode('lasso');
    const cancel = h.tools.requestParcelPick('Winter planting', position => picks.push(position));
    const {pickParcel, ...otherActions} = h.actions.at(-1);
    assert.deepEqual(otherActions, {rasterValues:false, featurePicking:false, histogramBox:false});
    assert.equal(h.map.dragEnabled, true);
    assert.equal(h.document.activeElement, h.container);
    assert.match(h.modeStatus.textContent, /parcel.*Esc.*Winter planting/);
    pickParcel([12,5]);
    assert.equal(h.tools.mode, 'pan');
    assert.equal(h.actions.at(-1).pickParcel, undefined);
    assert.equal(h.tools.restoreMode('parcel'), false);
    h.tools.requestParcelPick('Summer planting', position => picks.push(position));
    cancel();
    pickParcel([13,6]);
    assert.match(h.modeStatus.textContent, /Summer planting/);
    assert.deepEqual(picks, [[12,5]]);
    assert.equal(pressKey(h.document, 'Escape').defaultPrevented, true);
    assert.equal(h.tools.mode, 'pan');
    assert.deepEqual(h.inspectionRequests, ['lasso']);
    assert.deepEqual(picks, [[12,5], null]);
    h.tools.requestParcelPick('Spring', position => picks.push(position));
    h.tools.requestMode('pixel');
    assert.equal(h.actions.at(-1).featurePicking, true);
    assert.equal(picks.length, 3);
    h.tools.setEditing(true);
    assert.equal(h.tools.requestParcelPick('Winter', () => {}), null);
    h.tools.setEditing(false);
    h.tools.setPanOnly(true);
    assert.equal(h.tools.requestParcelPick('Winter', () => {}), null);
});

test('inspection focus explains the active gesture without changing the chosen area or pointer', () => {
    for (const [requested, pointer, hasBox, label, gesture] of [
        ['pixel', 'pixel', false, 'Inspect point', /[Cc]lick the map/],
        ['box', 'box', false, 'Raster histogram', /place the sampling box/],
        ['box', 'box', true, 'Raster histogram', /move the sampling box/],
        ['box', 'pan', false, 'Raster histogram', /polygon/],
    ]) {
        const h = fixture(undefined, undefined, mode => {
            if (mode === 'box') {
                h.tools.restoreMode(pointer);
                return false;
            }
        });
        assert.equal(h.tools.requestMode(requested), true);
        const changes = h.actions.length;
        h.tools.focusInspection(requested, hasBox);
        assert.equal(h.document.activeElement, h.container);
        assert.equal(h.modeStatus.textContent.startsWith(label), true);
        assert.match(h.modeStatus.textContent, gesture);
        if (pointer === 'pan') assert.doesNotMatch(h.modeStatus.textContent, /[Cc]lick|sampling box/);
        assert.equal(h.tools.mode, pointer);
        assert.equal(h.actions.length, changes);
        h.tools.dispose();
    }
});

test('sampler keys leave typing, menus, modified keys, repeats and drawing edits alone', () => {
    const h = fixture();
    for (const flag of ['ctrlKey','metaKey','altKey','shiftKey','repeat','isComposing']) {
        assert.equal(pressKey(h.document, '3', {[flag]:true}).defaultPrevented, false);
    }
    for (const target of ['input','textarea','select','[contenteditable]','dialog','[role="menu"]','.leaflet-control']) {
        assert.equal(pressKey(h.document, 'Escape', {}, [target,'[data-map-shortcuts]']).defaultPrevented, false);
        assert.equal(pressKey(h.document, '2', {}, [target,'[data-map-shortcuts]']).defaultPrevented, false);
    }
    assert.equal(pressKey(h.document, '3', {}, []).defaultPrevented, false);
    h.tools.setEditing(true);
    assert.equal(h.modeStatus.textContent, 'Editing geometry · Point inspection, sampling and lasso are paused.');
    assert.equal(pressKey(h.document, '2').defaultPrevented, false);
    assert.deepEqual(h.inspectionRequests, []);
    h.tools.setEditing(false);
    assert.match(h.modeStatus.textContent, /Click the map to inspect features/);
});

test('map modes coordinate through callbacks and restore panning after lasso and drawing edits',()=>{
    const h=fixture();
    assert.equal(h.tools.mode,'pixel');assert.equal(h.resume.hidden,false);
    h.tools.restoreMode('lasso');assert.equal(h.map.dragEnabled,false);assert.equal(h.resume.hidden,true);
    assert.equal(h.modeStatus.hidden, false);
    assert.match(h.modeStatus.textContent, /Lasso · Filtered sites · Replace/);
    assert.match(h.filterContext.textContent, /kind matches forest/);
    assert.deepEqual(h.actions.at(-1),{rasterValues:false,featurePicking:false,histogramBox:false});
    h.tools.setEditing(true);assert.equal(h.map.dragEnabled,true);
    assert.equal(h.modeStatus.hidden, false);
    assert.match(h.modeStatus.textContent, /Editing geometry.*paused/);
    assert.equal(h.tools.requestMode('pixel'), false);
    assert.equal(h.tools.requestMode('box'), false);
    assert.deepEqual(h.actions.at(-1),{rasterValues:false,featurePicking:false,histogramBox:false});
    for (const button of h.directoryButtons) {
        assert.equal(button.disabled, true);
        button.dispatchEvent(new Event('click'));
    }
    assert.deepEqual(h.inspectionRequests, []);
    assert.equal(h.tools.mode, 'lasso');
    assert.equal(h.tools.restoreMode('box'), true);
    assert.match(h.modeStatus.textContent, /Editing geometry.*paused/);
    assert.deepEqual(h.actions.at(-1), {rasterValues:false,featurePicking:false,histogramBox:false},
        'Returning to a page must leave an unfinished polygon in control of the pointer');
    h.tools.setEditing(false);
    assert.match(h.modeStatus.textContent, /Click to sample/);
    assert.deepEqual(h.actions.at(-1), {rasterValues:false,featurePicking:false,histogramBox:true});
    assert.equal(h.tools.requestMode('lasso'), true);
    assert.match(h.modeStatus.textContent, /Lasso · Filtered sites .*Drag around/);
    assert.equal(h.map.dragEnabled,false);
    const pan = h.directoryButtons.find(button => button.dataset.taskMode === 'pan');
    assert.ok(pan, 'A person can leave lasso for Pan from Choose a tool');
    pan.dispatchEvent(new Event('click'));
    assert.equal(h.document.activeElement, h.container);
    assert.equal(h.modeStatus.textContent, 'Drag to move the map.');
    assert.equal(h.map.dragEnabled, true);
    assert.deepEqual(h.actions.at(-1), {rasterValues:false, featurePicking:false, histogramBox:false});
    h.tools.requestMode('lasso');
    const showPixels=new Event('keydown',{cancelable:true});Object.defineProperty(showPixels,'key',{value:'p'});
    h.document.dispatchEvent(showPixels);
    assert.equal(h.tools.mode,'pixel','The existing P shortcut must return to pixel inspection');
    assert.equal(h.map.dragEnabled,true);
    assert.deepEqual(h.actions.at(-1),{rasterValues:true,featurePicking:true,histogramBox:false});
    h.tools.dispose();
});

test('toolbar, layer names, dropdown and the next stroke use the same copy without clearing a set', async () => {
    const h = fixture();
    const sites = {...h.getTargets()[0], visible:true, geometryKind:'point'};
    const basins = {...sites, key:'basins', label:'River basins', geometryKind:'polygon'};
    h.setTargets([sites, basins]);
    h.setCurrent(basins.key);
    h.tools.refresh();
    const lasso = h.modeButtons.filter(button => button.dataset.taskMode === 'lasso');
    assert.equal(lasso.length, 2);
    lasso[0].dispatchEvent(new Event('click'));
    assert.equal(h.select.value, basins.key);
    assert.equal(h.markers.at(-1).key, basins.key);
    assert.ok(lasso.every(button => button.attributes['aria-pressed'] === 'true'));
    h.document.querySelector('#lasso-add').dispatchEvent(new Event('click'));
    assert.match(h.modeStatus.textContent, /River basins · Add/);
    h.tools.followCurrentLayer(sites.key);
    assert.equal(h.select.value, sites.key);
    assert.match(h.modeStatus.textContent, /Filtered sites · Replace/);
    await h.tools.select(sites, polygon);
    h.tools.setLassoNavigation({lassoCounts:{[sites.key]:2}});
    h.tools.beginStroke(pointer(1,1));
    h.select.value = basins.key;
    h.select.dispatchEvent(new Event('change'));
    assert.equal(h.tools.stroke, null);
    assert.equal(h.markers.at(-1).key, basins.key);
    assert.equal(h.markers.at(-1).counts.get(sites.key), '2 points selected');
    assert.equal(h.document.querySelector('#show-lasso-selection').hidden, true);
    h.tools.followCurrentLayer(sites.key);
    assert.equal(h.document.querySelector('#show-lasso-selection').hidden, false);
    assert.deepEqual(h.activations, [basins.key, sites.key, basins.key, sites.key]);
    h.tools.followCurrentLayer('raster');
    assert.equal(h.document.querySelector('#lasso-result').hidden, true, 'A raster hides the previous selection key and report');
    assert.equal(h.select.value, '');
    assert.equal(h.markers.at(-1).key, null);
    assert.match(h.modeStatus.textContent, /Choose a vector layer/);
    assert.equal(h.document.querySelector('#show-lasso-selection').hidden, true);
    assert.equal(h.document.querySelector('#lasso-layer-name').textContent, 'Choose a vector layer');
    h.tools.beginStroke(pointer(1,1));
    assert.equal(h.tools.stroke, null, 'A raster cannot redirect the gesture to the previous vector');
    h.tools.followCurrentLayer(sites.key);
    h.setTargets([basins]);
    h.tools.refresh();
    h.tools.setSelectionDisplay(null);
    assert.equal(h.select.value, '');
    assert.match(h.status.textContent, /Choose a vector layer/, 'Removing the target keeps the prompt after its results clear');
    assert.equal(h.modeStatus.textContent, h.status.textContent);
    h.tools.followCurrentLayer(basins.key);
    assert.equal(h.document.querySelector('#lasso-result').hidden, false);
    h.setTargets([sites, basins]);
    h.tools.refresh();
    h.tools.requestMode('pan');
    h.tools.followCurrentLayer(sites.key);
    assert.equal(h.select.value, basins.key, 'Outside Lasso, browsing layers leaves the selection alone');
    h.tools.setAvailability(resolveVisitorControls({version:1,choices:{inspectAndSelect:false}}));
    assert.ok(lasso.every(button => button.hidden && button.disabled));
});

test('lasso starts on a visible layer and respects an explicit hidden choice during refresh', () => {
    const h = fixture();
    const hidden = h.getTargets()[0];
    const roads = {...hidden, key:'roads', label:'Major roads', visible:true};
    h.setTargets([hidden, roads]);
    h.tools.refresh();
    h.tools.requestMode('lasso');
    assert.equal(h.select.value, roads.key);
    const restoring = fixture();
    restoring.tools.requestMode('lasso');
    restoring.setTargets([hidden, roads]);
    restoring.tools.refresh();
    assert.equal(restoring.select.value, roads.key, 'Visible layers can finish loading after Lasso opens');
    h.tools.chooseLassoTarget(hidden.key);
    h.tools.refresh();
    assert.equal(h.select.value, hidden.key);
    assert.equal(h.document.querySelector('#show-lasso-layer').hidden, false);
});

test('release closes a freehand polygon and preserves the chosen hidden view and Match any filter',async()=>{
    let request;
    const h=fixture(async(selection,area,signal)=>{request={selection,area,signal};return {matched:2,featureIds:[1,3],geometry:{type:'FeatureCollection',features:[]}};});
    const original=structuredClone(h.getTargets()[0].selection);
    h.getTargets()[0].readFeatures = async () => ({features: []});
    h.tools.requestMode('lasso');
    const closePress = pointer(10, 10, '.leaflet-control');
    h.tools.beginStroke(closePress);
    assert.equal(h.container.hasPointerCapture(closePress.pointerId), false,
        'Lasso must let the Leaflet control receive the click');

    h.tools.beginStroke(pointer(10,10));
    const drawing = h.layers.at(-1);
    h.tools.setSelectionDisplay(null); // A different, previously selected source disappeared.
    h.tools.moveStroke(pointer(30,10));
    assert.deepEqual(drawing.points, [[1,1],[1,3]]);
    assert.match(h.status.textContent, /Release to select/);
    h.tools.moveStroke(pointer(20,30));h.tools.finishStroke(pointer(10,10));
    await new Promise(setImmediate);
    assert.deepEqual(request.selection,original);assert.deepEqual(h.getTargets()[0].selection,original);
    const ring=request.area.coordinates[0];assert.deepEqual(ring[0],ring.at(-1));
    assert.equal(request.area.type,'Polygon');assert.match(h.status.textContent,/2 features selected in Filtered sites/);
    assert.ok(h.tools.highlight);assert.equal(h.lassoPage.attributes['aria-busy'],'false');
    assert.equal(h.attached.size, 0, 'Completing a lasso on a hidden view leaves the map clear');
});

test('only feature highlights remain after a lasso finishes or its layer is shown again', async () => {
    const geometry = {type:'FeatureCollection', features:[{type:'Feature', id:3, geometry:polygon, properties:{}}]};
    let finish, reads = 0;
    const h = fixture(() => {
        reads++;
        return new Promise(resolve => { finish = () => resolve({matched:1, geometry}); });
    });
    const source = h.getTargets()[0];
    source.visible = true;
    const other = {...source, key:'another-view'};
    h.setTargets([source, other]);
    h.tools.refresh();
    h.tools.requestMode('lasso');
    const first = h.tools.select(source, polygon);
    assert.deepEqual([...h.attached].map(layer => layer.geometry), [polygon]);
    assert.equal(h.layers.at(-1).options.style.fill, false);
    finish();
    await first;
    const highlights = [...h.attached];
    assert.deepEqual(highlights.map(layer => layer.geometry), [geometry]);
    assert.match(h.status.textContent, /1 feature selected/);
    h.select.value = other.key;
    other.visible = false;
    h.tools.refresh();
    assert.deepEqual([...h.attached], highlights, 'The other view has the same source and label');
    source.visible = false;
    h.tools.refresh();
    assert.equal(h.attached.size, 0, 'Hiding the selected layer removes its highlights');
    assert.equal(h.clear.hidden, false);
    source.visible = true;
    h.tools.refresh();
    assert.deepEqual([...h.attached], highlights, 'Showing the layer restores the same highlights');
    assert.equal(reads, 1);

    h.tools.setPanOnly(true);
    assert.equal(h.map.dragEnabled, true);
    assert.equal(h.tools.mode, 'pan');
    assert.deepEqual(h.actions.at(-1), {rasterValues:false, featurePicking:false, histogramBox:false});
    for (const key of ['1', '2', '3', '`', 'Escape']) assert.equal(pressKey(h.document, key).defaultPrevented, false);
    h.document.dispatchEvent(Object.assign(new Event('keydown'), {key:'p'}));
    h.tools.requestMode('lasso');
    assert.deepEqual(h.inspectionRequests, ['lasso'], 'No other tool opened during pan-only navigation');
    h.tools.setAvailability(resolveVisitorControls());
    h.tools.refresh();
    assert.equal(h.attached.size, 0, 'Refreshing layers leaves the selection hidden');
    h.tools.setPanOnly(false);
    assert.equal(h.tools.mode, 'pan');
    assert.deepEqual([...h.attached], highlights, 'Restore the selected features without reading again');
    h.tools.requestMode('lasso');
    h.select.value = source.key;
    h.tools.refresh();
    const second = h.tools.select(source, polygon);
    assert.deepEqual([...h.attached].map(layer => layer.geometry), [geometry, polygon],
        'The next outline appears alongside the selection while the read runs');
    source.visible = false;
    h.tools.refresh();
    assert.equal(h.attached.size, 0);
    finish();
    await second;
    assert.equal(h.attached.size, 0, 'The reply respects the current visibility');
    source.visible = true;
    h.tools.refresh();
    assert.deepEqual([...h.attached].map(layer => layer.geometry), [geometry]);
    source.visible = false;
    h.tools.refresh();
    h.clear.dispatchEvent(new Event('click'));
    source.visible = true;
    h.tools.refresh();
    assert.equal(h.attached.size, 0, 'Clearing a hidden selection prevents it from reappearing');
    assert.equal(reads, 2);
});

test('an open drag previews the shaded polygon that release selects', () => {
    let submitted;
    const h = fixture(async (_selection, area) => {
        submitted = area;
        return {matched:0, geometry:null};
    });
    h.tools.requestMode('lasso');
    h.tools.beginStroke(pointer(10,10));
    h.tools.moveStroke(pointer(30,10));
    h.tools.moveStroke(pointer(20,30));
    const preview = h.layers.at(-1);
    assert.equal(preview.type, 'polygon', 'The closing edge should be visible before release');
    assert.ok(preview.options.fillOpacity > 0 && preview.options.fillOpacity < 1);
    assert.equal(preview.options.interactive, false);
    assert.deepEqual(preview.points, [[1,1],[1,3],[3,2]]);
    assert.equal(submitted, undefined);

    h.tools.finishStroke(pointer(20,30));
    assert.deepEqual(submitted, {type:'Polygon', coordinates:[[[1,1],[3,1],[2,3],[1,1]]]});
    assert.equal(preview.removed, true);
});

for (const {gesture, samples, end, expected} of [
    {
        gesture:'one movement crosses two earlier edges',
        samples:[[0,0],[0,40],[20,40],[20,10],[40,10],[40,25]], end:[-10,25],
        expected:[[2,2.5],[2,1],[4,1],[4,2.5],[2,2.5]],
    },
    {
        gesture:'touching an earlier vertex',
        samples:[[0,0],[20,0],[40,0],[40,20],[20,20]], end:[20,0],
        expected:[[2,0],[4,0],[4,2],[2,2],[2,0]],
    },
    {
        gesture:'approaching an earlier edge along its direction',
        samples:[[0,10],[20,10],[20,25],[40,25],[40,10]], end:[10,10],
        expected:[[2,1],[2,2.5],[4,2.5],[4,1],[2,1]],
    },
    {
        gesture:'crossing less than three pixels after a sample',
        samples:[[10,0],[30,0],[30,20],[20,20],[20,1]], end:[20,-1],
        expected:[[2,0],[3,0],[3,2],[2,2],[2,0.1],[2,0]],
    },
]) {
    test(`lasso selects the first loop on contact: ${gesture}`, () => {
        const submissions = [];
        const h = fixture(async (_source, area) => {
            submissions.push(area);
            return {matched:1, geometry:null};
        });
        h.tools.requestMode('lasso');
        h.tools.beginStroke(pointer(...samples[0]));
        for (const sample of samples.slice(1)) h.tools.moveStroke(pointer(...sample));
        assert.equal(submissions.length, 0);
        h.tools.moveStroke(pointer(...end));
        assert.deepEqual(submissions, [{type:'Polygon', coordinates:[expected]}]);
        assert.equal(h.container.hasPointerCapture(1), false);
        h.tools.moveStroke(pointer(55,55));
        h.tools.finishStroke(pointer(60,60));
        assert.equal(submissions.length, 1);
    });
}

test('releasing a straight stroke or tracing it back across an earlier edge selects no area', () => {
    let submissions = 0;
    const h = fixture(async () => { submissions++; return {matched:0, geometry:null}; });
    h.tools.requestMode('lasso');
    for (const end of [[60,0],[5,0]]) {
        h.tools.beginStroke(pointer(0,0));
        h.tools.moveStroke(pointer(20,0));
        h.tools.moveStroke(pointer(40,0));
        h.tools.finishStroke(pointer(...end));
        assert.equal(submissions, 0);
        assert.match(h.status.textContent, /Drag around an area/);
        assert.equal(h.container.hasPointerCapture(1), false);
    }
});

test('published map choices govern inspection from the directory and keyboard', () => {
    const choices = {inspectAndSelect:false, rasterValues:true, histogramBox:true, lasso:true};
    const h = fixture(undefined, resolveVisitorControls({version:1, choices}));
    const actions = {rasterValues:false, featurePicking:false, histogramBox:false};
    assert.equal(h.tools.mode, 'pan');
    assert.deepEqual(h.actions, [actions]);
    assert.equal(h.map.dragEnabled, true);
    const visibleLabels = () => h.directoryButtons.filter(button => !button.hidden).map(button => button.textContent);
    assert.deepEqual(visibleLabels(), ['Pan map']);
    for (const key of ['1','2','3']) assert.equal(pressKey(h.document, key).defaultPrevented, false);
    for (const button of h.directoryButtons.filter(button => button.dataset.taskMode !== 'pan')) {
        assert.equal(button.disabled, true);
        button.dispatchEvent(new Event('click'));
        assert.equal(h.tools.mode, "pan");
    }
    assert.deepEqual(h.inspectionRequests, []);
    const key = Object.assign(new Event('keydown', {cancelable:true}), {key:'P'});
    h.document.dispatchEvent(key);
    assert.equal(key.defaultPrevented, false);
    assert.equal(h.tools.mode, 'pan');
    assert.deepEqual(h.actions, [actions]);

    h.tools.setAvailability(resolveVisitorControls({version:1, choices:{...choices, inspectAndSelect:true}}));
    assert.equal(h.tools.mode, 'pan');
    assert.deepEqual(visibleLabels(), ['Inspect point', 'Raster histogram', 'Lasso features', 'Pan map']);
    for (const button of h.directoryButtons) {
        assert.equal(button.disabled, false);
        button.dispatchEvent(new Event('click'));
        assert.equal(h.tools.mode, button.dataset.taskMode);
    }
    assert.deepEqual(h.inspectionRequests, ['pixel', 'box', 'lasso', 'pan']);
    h.document.dispatchEvent(key);
    assert.equal(h.tools.mode, 'pixel');
    assert.deepEqual(h.actions.at(-1), {...actions, rasterValues:true});
    h.tools.setAvailability(resolveVisitorControls({version:1, choices:{inspectAndSelect:true, featurePicking:true}}));
    assert.equal(h.tools.mode, 'pixel');
    assert.deepEqual(visibleLabels(), ['Inspect point', 'Pan map']);
    const box = h.directoryButtons.find(button => button.dataset.taskMode === 'box');
    box.dispatchEvent(new Event('click'));
    assert.deepEqual(h.inspectionRequests, ['pixel', 'box', 'lasso', 'pan', 'pixel']);
    assert.equal(h.tools.mode, 'pixel');
    assert.deepEqual(h.actions.at(-1), {...actions, featurePicking:true});
});

test('disabling Lasso releases captured pointers and rejects late replacements of the completed result', async () => {
    const h = fixture();
    h.getTargets()[0].visible = true;
    h.tools.requestMode('lasso');
    await h.tools.select(h.getTargets()[0], polygon);
    const previous = h.tools.highlight;
    const none = resolveVisitorControls({version:1, choices:{}});
    h.tools.beginStroke(pointer(10,10));
    assert.equal(h.container.hasPointerCapture(1), true);
    h.tools.setAvailability(none);
    assert.equal(h.container.hasPointerCapture(1), false);
    assert.equal(h.tools.mode, 'pan');
    assert.equal(h.map.dragEnabled, true);

    h.tools.setAvailability(resolveVisitorControls());
    h.tools.requestMode('lasso');
    let finish, signal;
    h.tools.selectFeatures = (_source, _polygon, abort) => {
        signal = abort;
        return new Promise(resolve => { finish = resolve; });
    };
    const pending = h.tools.select(h.getTargets()[0], polygon);
    h.tools.setAvailability(none);
    assert.equal(signal.aborted, true);
    assert.equal(h.lassoPage.attributes['aria-busy'], 'false');
    finish({matched:99, geometry:null});
    await pending;
    assert.deepEqual([...h.attached], [previous]);
    assert.equal(h.tools.highlight, previous);
    h.tools.setAvailability(resolveVisitorControls());
    h.tools.requestMode('lasso');
    assert.match(h.status.textContent, /2 features selected/);
});

test('clear and source replacement cancel reads and reject a late successful response',async()=>{
    let finish,signal;
    const h=fixture((_source,_polygon,abort)=>{signal=abort;return new Promise(resolve=>{finish=resolve;});});
    h.getTargets()[0].visible = true;
    h.tools.requestMode('lasso');
    const pending=h.tools.select(h.getTargets()[0],polygon);
    h.tools.clear();assert.equal(signal.aborted,true);
    finish({matched:9,featureIds:['1'],geometry:{type:'FeatureCollection',features:[]}});await pending;
    assert.equal(h.tools.highlight,null);assert.match(h.status.textContent,/Selection cleared/);
    const second=h.tools.select(h.getTargets()[0],polygon);
    const targets=structuredClone(h.getTargets());targets[0].selection.filter.rules[0].value='grass';h.setTargets(targets);h.tools.refresh();
    assert.equal(signal.aborted,true);finish({matched:9,geometry:null});await second;
    assert.doesNotMatch(h.status.textContent,/9 features/);assert.equal(h.attached.size,0);
});

test('clearing Features or revisiting history during a drag releases the pointer without submitting it', async () => {
    let submissions = 0;
    const h = fixture(async () => { submissions++; return {matched:0, geometry:null}; });
    h.tools.requestMode('lasso');
    for (const display of [null, {key:h.getTargets()[0].key, polygon, geometry:null, count:2, label:'Earlier selection'}]) {
        h.tools.beginStroke(pointer(10,10));
        h.tools.moveStroke(pointer(30,10));
        h.tools.setSelectionDisplay(display, {cancelGesture:true});
        assert.equal(h.container.hasPointerCapture(1), false);
        h.tools.finishStroke(pointer(20,30));
    }
    await new Promise(setImmediate);
    assert.equal(submissions, 0);
    assert.match(h.status.textContent, /2 features selected in Earlier selection/);
});

test('Escape and pan-only navigation cancel pending work and keep the last completed selection',async()=>{
    const h=fixture();h.tools.requestMode('lasso');await h.tools.select(h.getTargets()[0],polygon);
    const previous=h.tools.highlight;
    h.tools.beginStroke(pointer(10,10));h.tools.moveStroke(pointer(30,10));
    const preview = h.layers.at(-1);
    const event=pressKey(h.document, 'Escape');
    assert.equal(h.tools.mode, 'lasso', 'Escape cancels the stroke without leaving Lasso');
    assert.equal(h.map.dragEnabled, false);
    assert.equal(h.container.hasPointerCapture(1), false);
    assert.equal(preview.removed, true);
    assert.equal(h.tools.stroke,null);assert.equal(h.tools.highlight,previous);assert.equal(event.defaultPrevented,true);
    assert.match(h.status.textContent,/2 features selected/);
    assert.equal(h.status.className, 'visually-hidden', 'Keep one visible selection count after cancelling the stroke');
    pressKey(h.document, '`');
    assert.equal(h.tools.mode, 'pan');
    assert.equal(h.map.dragEnabled, true);
    let finish,signal;h.tools.selectFeatures=(_s,_p,abort)=>{signal=abort;return new Promise(resolve=>{finish=resolve;});};
    h.tools.requestMode('lasso');
    const pending=h.tools.select(h.getTargets()[0],polygon);
    pressKey(h.document, 'Escape');
    assert.equal(h.tools.mode, 'lasso', 'Escape cancels a pending read without leaving Lasso');
    assert.equal(signal.aborted, true);
    assert.match(h.status.textContent, /2 features selected/);
    pressKey(h.document, '`');
    assert.equal(h.tools.mode, 'pan');
    finish({matched:99,geometry:null});await pending;
    assert.equal(h.tools.highlight,previous);assert.doesNotMatch(h.status.textContent,/99/);
    h.tools.requestMode('lasso');
    const replacement = h.tools.select(h.getTargets()[0], polygon);
    h.tools.setPanOnly(true);
    assert.equal(signal.aborted, true);
    finish({matched:42, geometry:null});
    await replacement;
    h.tools.setPanOnly(false);
    assert.equal(h.tools.highlight, previous);
    assert.match(h.status.textContent, /2 features selected/);
});

test('counts stay exact without a highlight and zero matches clear earlier highlighted features',async()=>{
    const h=fixture(async()=>({matched:1900,featureIds:[],geometry:null}));
    h.getTargets()[0].visible = true;
    h.tools.requestMode('lasso');
    await h.tools.select(h.getTargets()[0],polygon);assert.match(h.status.textContent,/1,900 features selected/);assert.match(h.status.textContent,/highlights are unavailable/);
    assert.equal(h.attached.size, 0, 'Unavailable highlights leave no lasso on the map');
    const geometry = {type:'FeatureCollection', simplified:true, features:[{type:'Feature', id:1, properties:{}, geometry:polygon}]};
    h.tools.setSelectionDisplay({key:h.getTargets()[0].key, polygon, geometry, count:1, label:'Filtered sites'});
    assert.equal(h.tools.highlight.geometry, geometry);
    assert.match(h.status.textContent, /1 feature selected in Filtered sites/);
    assert.match(h.status.textContent, /simplified shapes or points/);
    h.tools.selectFeatures=async()=>h.tools.setSelectionDisplay({key:h.getTargets()[0].key,polygon,geometry:null,count:0,label:'Filtered sites'});
    await h.tools.select(h.getTargets()[0],polygon);assert.match(h.status.textContent,/0 features selected/);
    assert.equal(h.attached.size, 0, 'An empty result clears both the outline and the previous highlights');
});

test('removing the chosen source and switching modes release active pointer work',()=>{
    const h=fixture();h.tools.requestMode('lasso');h.tools.beginStroke(pointer(10,10));h.setTargets([]);h.tools.refresh();
    assert.equal(h.tools.stroke,null);assert.equal(h.select.disabled,true);assert.match(h.status.textContent,/Add a vector layer/);
    h.tools.requestMode('pan');assert.equal(h.map.dragEnabled,true);
});

test('losing native pointer capture cancels the draft and preserves the last completed selection',async()=>{
    const h=fixture();h.tools.requestMode('lasso');await h.tools.select(h.getTargets()[0],polygon);
    const previous=h.tools.highlight;
    h.tools.beginStroke(pointer(10,10));h.tools.moveStroke(pointer(30,10));
    h.container.dispatchEvent(new Event('lostpointercapture'));
    assert.equal(h.tools.stroke,null);assert.equal(h.tools.highlight,previous);
    assert.match(h.status.textContent,/2 features selected/);
});

test('selection transport preserves native IDs and sends both private owner headers',async t=>{
    const featureIds=['-9007199254740993','9007199254740993'];
    let request;t.mock.method(globalThis,'fetch',async(url,options)=>{request={url,options};return Response.json({matched:2,featureIds,geometry:null,features:featureIds.map(id=>({id,properties:{}}))});});
    const h=fixture(),source=h.getTargets()[0].selection,abort=new AbortController();
    const result=await readSelectedFeatures(source,polygon,abort.signal);
    assert.equal(request.url,'/api/vector-sampling/lasso');assert.deepEqual(JSON.parse(request.options.body),{selection:source,polygon});
    assert.equal(request.options.headers['X-EOLab-Uploads'],'1');assert.equal(request.options.headers['X-EOLab-Processing'],'1');assert.equal(request.options.signal,abort.signal);assert.equal(result.matched,2);
    assert.deepEqual(result.featureIds,featureIds);
    t.mock.method(globalThis,'fetch',async()=>Response.json({detail:[]},{status:422}));
    await assert.rejects(readSelectedFeatures(source,polygon,abort.signal),/does not cross itself/);
});

test('the active lasso reports one target and reuses its map renderer across gestures', async () => {
    const modes = [];
    const polygon = {type:"Polygon", coordinates:[[[0,0],[3,0],[3,3],[0,0]]]};
    const h = fixture(async (_selection, _area, _signal, operation) => {
        modes.push(operation);
        return {matched:2, geometry:{type:'FeatureCollection', features:[]}};
    });
    const target = {...h.getTargets()[0], geometryKind:'line', label:'Major roads', visible:true};
    h.setTargets([target]);
    h.tools.refresh();
    h.tools.requestMode('lasso');
    await h.tools.select(target, polygon);
    const renderer = h.tools.highlight.strokes[0].options.renderer;
    assert.equal(h.tools.mode, 'lasso');
    assert.equal(h.document.querySelector('#lasso-count').textContent, '2 road segments selected');
    for (const mode of ['add','remove']) {
        h.document.querySelector('#lasso-' + mode).dispatchEvent(new Event('click'));
        await h.tools.select(target, polygon);
        const [edge, line] = h.tools.highlight.strokes;
        assert.equal(edge.options.color, '#192332');
        assert.equal(line.options.color, '#ffe12e');
        assert.equal(line.options.fill, false);
        assert.equal(line.options.renderer, renderer);
        assert.deepEqual([...h.attached], [h.tools.highlight]);
    }
    assert.deepEqual(modes, ['replace', 'add', 'remove']);
});

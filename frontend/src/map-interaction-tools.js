/** Present mutually exclusive map modes and capture a transient freehand selection. */

import { findLassoLoop, lassoEnclosesArea } from './lasso-geometry.js';

/** @typedef {"pan"|"pixel"|"box"|"lasso"} MapMode */
/** @typedef {{rasterValues:boolean,featurePicking:boolean,histogramBox:boolean}} MapPointerActions */
/** @typedef {MapPointerActions & {lasso:boolean}} MapToolAvailability */

/** Map-tool controls and lasso drawing, independent of raster and vector implementations. */
export class MapInteractionTools {
    /**
     * Activate an allowed starting mode and connect its controls and gestures.
     * @param {Object} options Map and UI dependencies.
     * @param {Document} options.documentContext Owning document.
     * @param {Object} options.map Leaflet map used to capture geographic positions.
     * @param {Object} options.leaflet Leaflet geometry and display adapter.
     * @param {()=>Array<{key:string,label:string,selection:Object,filterSummary:string}>} options.getTargets Retained vector views and their applied filter labels, including hidden views.
     * @param {Readonly<MapToolAvailability>} options.availability Effective choices for this viewer.
     * @param {boolean} [options.editing=false] Whether a layer editor already owns the map pointer.
     * @param {(actions:Readonly<MapPointerActions>)=>void} options.onActionsChange Active pointer actions after mode and editing state are applied.
     * @param {(target:Object,polygon:Object,signal:AbortSignal)=>Promise<void>} options.selectFeatures Acquisition request passed to the selection owner through composition.
     * @param {(mode:MapMode,fromMap:boolean)=>void} [options.onInspectRequested] Open the chosen inspection from a task or the map strip.
     * @param {()=>void} options.onClearSelection Explicit intent to clear selected features and plots.
     */
    constructor({documentContext, map, leaflet, getTargets, availability, editing = false, onActionsChange, selectFeatures, onClearSelection, onInspectRequested = () => {}}) {
        Object.assign(this, {document:documentContext, map, leaflet, getTargets, availability, onActionsChange, selectFeatures, onClearSelection, onInspectRequested});
        this.root = documentContext.querySelector('#map-interaction-tools');
        this.modeSelect = this.root.querySelector('#map-action');
        this.modeOptions = [...this.modeSelect.options];
        this.directoryButtons = [...documentContext.querySelectorAll('[data-task-mode]')];
        this.lassoPage = documentContext.querySelector('#lasso-task-page');
        this.layerSelect = documentContext.querySelector('#lasso-layer');
        this.filterContext = documentContext.querySelector('#lasso-filter-context');
        this.status = documentContext.querySelector('#lasso-selection-status');
        this.modeStatus = this.root.querySelector('#map-interaction-status');
        this.clearButton = documentContext.querySelector('#clear-lasso-selection');
        this.resumeButton = documentContext.querySelector('#resume-lasso-mode');
        this.container = map.getContainer();
        /** @type {MapMode} */
        this.mode = this.#isModeAvailable('pixel') ? 'pixel' : 'pan';
        this.editing = editing;
        this.generation = 0;
        this.targetSignature = null;
        this.stroke = null;
        this.outline = null;
        this.highlight = null;
        this.abort = null;
        this.dragWasEnabled = null;
        this.selectionMessage = null;
        this.color = documentContext.defaultView?.getComputedStyle(this.root).getPropertyValue('--brand').trim() || '#007ac2';
        this.bindings = [];
        this.listen(this.modeSelect, 'change', () => this.requestMode(this.modeSelect.value, true));
        for (const button of this.directoryButtons) this.listen(button, 'click', () => this.requestMode(button.dataset.taskMode, false));
        this.listen(this.resumeButton, 'click', () => this.requestMode('lasso', false));
        this.listen(documentContext.querySelector('#draw-another-lasso'), 'click', () => this.requestMode('lasso', false));
        this.listen(this.layerSelect, 'change', () => { this.#cancelLassoWork(); this.refresh(); });
        this.listen(this.clearButton, 'click', () => { this.clear(); this.onClearSelection(); });
        this.listen(this.container, 'pointerdown', event => this.beginStroke(event), true);
        this.listen(this.container, 'pointermove', event => this.moveStroke(event), true);
        this.listen(this.container, 'pointerup', event => this.finishStroke(event), true);
        this.listen(this.container, 'pointercancel', () => this.cancelStroke(), true);
        this.listen(this.container, 'lostpointercapture', () => this.cancelStroke(), true);
        this.listen(documentContext, 'keydown', event => {
            if ((event.key === 'p' || event.key === 'P') && !this.editing && this.#isModeAvailable('pixel') &&
                !event.ctrlKey && !event.metaKey && !event.altKey &&
                !event.target?.closest?.('input, textarea, select, [contenteditable]')) {
                event.preventDefault(); this.requestMode('pixel', true); return;
            }
            if (event.key !== 'Escape' || this.mode !== 'lasso' || this.editing) return;
            if (!this.stroke && !this.abort) return;
            event.preventDefault(); event.stopPropagation();
            this.#cancelLassoWork();
            this.status.textContent = 'Lasso cancelled. '+(this.selectionMessage || 'Drag around features to try again.');
        });
        this.onMapMove = () => this.cancelStroke();
        map.on('movestart zoomstart', this.onMapMove);
        this.refresh();
        this.#activateMode(this.mode);
        this.root.hidden = false;
    }

    /** Register an event released when the map closes.
     * @param {EventTarget} target Event owner.
     * @param {string} name Event name.
     * @param {EventListener} handler Listener.
     * @param {boolean} [capture=false] Capture before Leaflet's pointer handlers.
     * @return {void}
     */
    listen(target, name, handler, capture = false) {
        target.addEventListener(name, handler, capture);
        this.bindings.push(() => target.removeEventListener(name, handler, capture));
    }

    /** Choose an available map action while the map is free for navigation and inspection.
     * @param {MapMode} mode Requested map action.
     * @return {void}
     */
    setMode(mode) {
        if (this.editing || !this.#isModeAvailable(mode)) return;
        this.#activateMode(mode);
    }

    /** Arm a mode requested by a person and tell the workspace which inspection was chosen.
     * @param {MapMode} mode Requested map action.
     * @param {boolean} fromMap Whether the request came from the strip or map shortcut.
     * @return {void}
     */
    requestMode(mode, fromMap) {
        if (this.editing || !this.#isModeAvailable(mode)) return;
        this.setMode(mode);
        if (mode !== 'pan') this.onInspectRequested(mode, fromMap);
    }

    /** Apply effective choices and return to Pan if the current mode is no longer available.
     * @param {Readonly<MapToolAvailability>} availability Resolved inspection choices for this viewer.
     * @return {void}
     */
    setAvailability(availability) {
        this.availability = availability;
        this.#activateMode(this.#isModeAvailable(this.mode) ? this.mode : 'pan');
    }

    /** Determine whether a mode has an enabled action.
     * @param {string} mode Requested tool.
     * @return {boolean} True for Pan or an enabled inspection mode.
     */
    #isModeAvailable(mode) {
        switch (mode) {
            case 'pan': return true;
            case 'pixel': return this.availability.rasterValues || this.availability.featurePicking;
            case 'box': return this.availability.histogramBox;
            case 'lasso': return this.availability.lasso;
            default: return false;
        }
    }

    /** Apply the allowed mode to the map and inform composition which actions can run.
     * @param {MapMode} mode Available mode to present, including during drawing suspension.
     * @return {void}
     */
    #activateMode(mode) {
        if (mode !== this.mode || this.editing) this.#cancelLassoWork();
        this.mode = mode;
        const { rasterValues, featurePicking } = this.availability;
        this.resumeButton.hidden = mode === 'lasso' || !this.availability.lasso;
        this.resumeButton.disabled = this.editing;
        this.modeSelect.replaceChildren(...this.modeOptions.filter(option => this.#isModeAvailable(option.value)));
        this.modeSelect.value = mode;
        this.modeSelect.disabled = this.editing;
        for (const button of this.directoryButtons) {
            button.hidden = !this.#isModeAvailable(button.dataset.taskMode);
            button.disabled = this.editing || button.hidden;
        }
        this.container.classList.toggle('is-lasso-active', mode === 'lasso' && !this.editing);
        this.container.classList.toggle('leaflet-crosshair', ['pixel','box','lasso'].includes(mode) && !this.editing);
        if (mode === 'lasso' && !this.editing) {
            if (this.dragWasEnabled === null) this.dragWasEnabled = this.map.dragging.enabled();
            this.map.dragging.disable();
        } else if (this.dragWasEnabled !== null) {
            if (this.dragWasEnabled) this.map.dragging.enable();
            this.dragWasEnabled = null;
        }
        this.status.textContent = this.editing ? 'Finish editing on the map to draw a lasso.' : this.selectionMessage || (this.layerSelect.value
            ? 'Touching a feature selects it. Release or cross your line to finish. Esc cancels.' : 'Add a vector layer to the map to use Lasso.');
        this.modeStatus.hidden = mode === 'lasso';
        this.modeStatus.textContent = mode === 'box' ? 'Move the box over the map. Click to see its histogram.' : 'Drag to move the map.';
        if (mode === 'pixel') {
            this.modeStatus.textContent = [
                rasterValues && 'Point at the map to pick pixel values.',
                featurePicking && 'Click the map to inspect features.',
            ].filter(Boolean).join(' ');
        }
        this.onActionsChange({
            rasterValues: !this.editing && mode === 'pixel' && rasterValues,
            featurePicking: !this.editing && mode === 'pixel' && featurePicking,
            histogramBox: !this.editing && mode === 'box',
        });
    }

    /** Suspend map modes while another owner edits a drawing.
     * @param {boolean} editing Whether the composition root has an active drawing editor.
     * @return {void}
     */
    setEditing(editing) {
        this.editing = editing;
        this.layerSelect.disabled = editing || !this.targets.length;
        this.#activateMode(this.mode);
    }

    /** Refresh choices and invalidate results whose original source or predicate changed.
     * @return {void}
     */
    refresh() {
        const previous = this.layerSelect.value;
        this.targets = this.getTargets();
        const options = this.targets.map(target => {
            const option = this.document.createElement('option'); option.value = target.key; option.textContent = target.label; return option;
        });
        this.layerSelect.replaceChildren(...options);
        if (this.targets.some(target => target.key === previous)) this.layerSelect.value = previous;
        this.layerSelect.disabled = this.editing || !this.targets.length;
        const target = this.targets.find(value => value.key === this.layerSelect.value);
        this.filterContext.hidden = !target;
        this.filterContext.textContent = target ? 'Layer filter · ' + target.filterSummary : '';
        const signature = target ? JSON.stringify([target.key, target.selection]) : null;
        if (this.targetSignature !== signature) {
            this.#cancelLassoWork();
            if (this.mode === 'lasso') this.status.textContent = target ? 'Drag around features. Cross your line or release to select. Esc cancels.' : 'Add a vector layer to the map to use Lasso.';
        }
        this.targetSignature = signature;
    }

    /** Start a shaded preview of the area that releasing the pointer would select.
     * Leaflet controls receive their own pointer input.
     * @param {PointerEvent} event Primary pointer inside the map.
     * @return {void}
     */
    beginStroke(event) {
        if (this.mode !== 'lasso' || this.editing || event.button !== 0 || event.isPrimary === false ||
            event.target.closest('.leaflet-control')) return;
        const target = this.targets.find(value => value.key === this.layerSelect.value);
        if (!target) return;
        event.preventDefault(); event.stopImmediatePropagation();
        this.#cancelLassoWork();
        this.container.setPointerCapture(event.pointerId);
        const preview = this.leaflet.polygon([], {color:this.color, weight:2, dashArray:'6 4', fillOpacity:0.2, interactive:false}).addTo(this.map);
        this.stroke = {pointer:event.pointerId, points:[], target:structuredClone(target), preview};
        this.status.textContent = 'Drawing lasso… Cross your line or release to select. Esc cancels.';
        this.moveStroke(event);
    }

    /** Finish a loop on first contact or extend the shaded preview after three pixels.
     * @param {PointerEvent} event Captured pointer movement.
     * @return {void}
     */
    moveStroke(event) {
        if (!this.stroke || this.stroke.pointer !== event.pointerId) return;
        event.preventDefault(); event.stopImmediatePropagation();
        const points = this.stroke.points;
        const next = this.map.mouseEventToContainerPoint(event);
        const loop = findLassoLoop(points, next);
        if (loop) {
            this.#completeStroke(loop);
            return;
        }
        const last = points.at(-1);
        if (last && Math.hypot(next.x - last.x, next.y - last.y) < 3) return;
        if (points.length >= 2000) {
            this.cancelStroke(); this.status.textContent = 'The outline is too long. Draw a shorter lasso.'; return;
        }
        points.push(next);
        this.stroke.preview.addLatLng(this.map.containerPointToLatLng(next));
    }

    /** Close the captured polygon and begin exact selection against its captured view.
     * @param {PointerEvent} event Captured pointer release.
     * @return {void}
     */
    finishStroke(event) {
        if (!this.stroke || this.stroke.pointer !== event.pointerId) return;
        this.moveStroke(event);
        if (this.stroke) this.#completeStroke(this.stroke.points);
    }

    /** Release the captured pointer and select the area enclosed by these map pixels.
     * @param {import('./lasso-geometry.js').MapPixel[]} points Vertices from the contact or the full open stroke.
     * @return {void}
     */
    #completeStroke(points) {
        const {target} = this.stroke;
        this.cancelStroke();
        if (!lassoEnclosesArea(points)) { this.status.textContent = 'Drag around an area to select features.'; return; }
        const coordinates = points.map(point => {
            const {lng, lat} = this.map.containerPointToLatLng(point);
            return [lng, lat];
        });
        if (coordinates.some(([lng,lat])=>Math.abs(lng)>180 || Math.abs(lat)>85.05112878)) {
            this.status.textContent = 'Draw within the map without crossing the date line.'; return;
        }
        const ring = [...coordinates, coordinates[0]];
        const polygon = {type:'Polygon', coordinates:[ring]};
        void this.select(target, polygon);
    }

    /** Cancel only the unfinished stroke, preserving the last completed selection.
     * @return {void}
     */
    cancelStroke() {
        const stroke = this.stroke;
        if (!stroke) return;
        this.stroke = null;
        if (this.container.hasPointerCapture(stroke.pointer)) this.container.releasePointerCapture(stroke.pointer);
        stroke.preview.remove();
        this.status.textContent = this.selectionMessage || 'Lasso cancelled. Drag around features to try again.';
    }

    /** Release an unfinished Lasso gesture and supersede its read, preserving completed results.
     * @return {void}
     */
    #cancelLassoWork() {
        this.cancelStroke();
        if (!this.abort) return;
        ++this.generation;
        this.pendingOutline.remove();
        this.pendingOutline = null;
        this.abort.abort();
        this.abort = null;
        this.lassoPage.setAttribute('aria-busy','false');
        this.clearButton.hidden = this.selectionMessage === null;
    }

    /** Request a selection from its owner while showing the submitted outline immediately.
     * @param {Object} target Captured view identity, label and source predicate.
     * @param {Object} polygon Closed WGS84 selection polygon.
     * @return {Promise<void>} Selection presentation completion. Read errors appear on the Lasso page.
     */
    async select(target, polygon) {
        if (this.mode !== 'lasso' || this.editing) return;
        this.#cancelLassoWork();
        const generation = ++this.generation;
        const abort = new AbortController(); this.abort = abort;
        this.clearButton.hidden = false;
        this.status.textContent = `Selecting features in ${target.label}…`;
        this.lassoPage.setAttribute('aria-busy','true');
        this.pendingOutline = this.leaflet.geoJSON(polygon, {style:{color:this.color,weight:2,dashArray:'6 4',fillOpacity:.06},interactive:false}).addTo(this.map);
        try {
            await this.selectFeatures(target, polygon, abort.signal);
        } catch (error) {
            if (generation !== this.generation || abort.signal.aborted) return;
            this.status.textContent = error.name === 'AbortError' ? this.selectionMessage || 'Lasso cancelled.' : error.message;
        } finally {
            if (generation === this.generation) {
                this.abort = null;
                this.pendingOutline.remove();
                this.pendingOutline = null;
                this.lassoPage.setAttribute('aria-busy','false');
            }
        }
    }

    /** Display the selection owner's completed Lasso, including history restoration.
     * This presentation carries no feature IDs or analytical state.
     * @param {{polygon:Object,geometry:Object|null,count:number,label:string}|null} display Current Lasso display, or null for another selection or Clear.
     * @param {Object} [options] Gesture handling for explicit user actions.
     * @param {boolean} [options.cancelGesture=false] Clear or history navigation supersedes a drawing or pending selection.
     * @return {void}
     */
    setSelectionDisplay(display, {cancelGesture = false} = {}) {
        if (cancelGesture) this.#cancelLassoWork();
        this.highlight?.remove(); this.highlight = null;
        this.outline?.remove(); this.outline = null;
        this.selectionMessage = null;
        this.clearButton.hidden = display === null;
        if (display === null) {
            if (this.mode === 'lasso' && !this.stroke) this.status.textContent = 'Drag around the features you want to select.';
            return;
        }
        this.outline = this.leaflet.geoJSON(display.polygon, {style:{color:this.color,weight:2,dashArray:'6 4',fillOpacity:.06},interactive:false}).addTo(this.map);
        if (display.geometry) this.highlight = this.leaflet.geoJSON(display.geometry, {
            style:{color:this.color,weight:3,fillOpacity:.22}, interactive:false,
            pointToLayer:(_feature,latlng)=>this.leaflet.circleMarker(latlng,{color:this.color,radius:6,fillOpacity:.7,interactive:false}),
        }).addTo(this.map);
        this.selectionMessage = `${display.count.toLocaleString()} ${display.count===1?'feature':'features'} selected in ${display.label}.` +
            (display.count > 0 ? '' : ' Draw around a feature or choose another layer.') +
            (display.count > 0 && display.geometry === null ? ' Map highlights are unavailable.' : '') +
            (display.geometry?.simplified ? ' Map highlights show simplified shapes or points.' : '');
        if (this.mode === 'lasso' && !this.stroke) this.status.textContent = this.selectionMessage;
    }

    /** Clear the transient selection and cancel obsolete work without changing filters.
     * @return {void}
     */
    clear() {
        this.#cancelLassoWork();
        this.setSelectionDisplay(null);
        this.clearButton.hidden = true; this.lassoPage.setAttribute('aria-busy','false');
        this.status.textContent = 'Selection cleared. Drag around features to select again.';
    }

    /** Release pointer handlers, pending selection work and map-only geometry.
     * @return {void}
     */
    dispose() {
        this.clear(); this.#activateMode('pan');
        this.root.hidden = true;
        this.map.off('movestart zoomstart', this.onMapMove);
        for (const unbind of this.bindings) unbind();
    }
}

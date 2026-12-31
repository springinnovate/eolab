/** Present mutually exclusive map modes and capture a transient freehand selection. */

import { findLassoLoop, lassoEnclosesArea } from './lasso-geometry.js';
import { lassoCount, lassoNames } from './lasso-labels.js';
import { setMapOverlayVisible } from './map.js';

/** @typedef {"pan"|"pixel"|"box"|"lasso"} MapMode */
/** @typedef {{rasterValues:boolean,featurePicking:boolean,histogramBox:boolean,pickParcel?:(position:number[])=>void}} MapPointerActions */
/** @typedef {Omit<MapPointerActions,"pickParcel"> & {lasso:boolean}} MapToolAvailability */
/** @typedef {{key:string,label:string,visible:boolean,selection:Object,identity?:string,geometryKind?:string,filterSummary:string,filtered?:boolean}} LassoTarget A retained vector view and its applied filter. */

/** @type {Record<MapMode,string>} Unmodified keys shared by the toolbar and tool directory. */
const MAP_SHORTCUTS = {pan:'`', pixel:'1', box:'2', lasso:'3'};
const LASSO_EDGE = {color:'#192332', weight:2, dashArray:'6 4', fill:false, interactive:false, className:'lasso-boundary'};
const LAYER_ICONS = {
    polygon: 'M12 2 22 10 18 21H6L2 10Z',
    point: 'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0M14 12a2 2 0 1 1-4 0 2 2 0 1 1 4 0',
    line: 'M8 6h9a3 3 0 0 1 0 6H7a3 3 0 0 0 0 6h9M8 6a2 2 0 1 1-4 0 2 2 0 1 1 4 0m12 12a2 2 0 1 1-4 0 2 2 0 1 1 4 0',
};

/** Map-tool controls and lasso drawing, independent of raster and vector implementations. */
export class MapInteractionTools {
    /** @type {boolean} Keep map navigation available while inspection controls and overlays are hidden. */
    #panOnly = false;

    /** @type {boolean} A modifier is held, including while focus moves between controls. */
    #modified = false;

    /** @type {boolean} An input method owns the keyboard until composition ends. */
    #composing = false;

    /** @type {{name:string,finish:(position:number[]|null)=>void}|null} The participant's one requested click, never restored by Back. */
    #parcelPick = null;

    /**
     * Activate an allowed starting mode and connect the task directory, keyboard shortcuts and map gestures.
     * @param {Object} options Map and UI dependencies.
     * @param {Document} options.documentContext Owning document.
     * @param {Object} options.map Leaflet map used to capture geographic positions.
     * @param {Object} options.leaflet Leaflet geometry and display adapter.
     * @param {()=>LassoTarget[]} options.getTargets Retained vector views, map visibility and applied filter labels.
     * @param {Readonly<MapToolAvailability>} options.availability Effective choices for this viewer.
     * @param {boolean} [options.editing=false] Whether a layer editor already owns the map pointer.
     * @param {(actions:Readonly<MapPointerActions>)=>void} options.onActionsChange Active pointer actions after mode and editing state are applied.
     * @param {(target:LassoTarget,polygon:Object,signal:AbortSignal,operation:'replace'|'add'|'remove')=>Promise<void>} options.selectFeatures Acquisition request passed to the selection owner through composition.
     * @param {(mode:MapMode,fromShortcut:boolean)=>void|false} [options.onModeRequested] Navigate before replacing the pointer. Return false when the task chose its own pointer.
     * @param {(target:LassoTarget)=>void} options.onClearSelection Begin an empty set for this view.
     * @param {()=>string|null} options.getCurrentLayerKey Current map copy when entering Lasso.
     * @param {()=>string|null} options.getSelectedLassoKey Copy behind the feature inspector's Resume and Clear actions.
     * @param {(target:LassoTarget)=>void} options.onActivateLasso Restore this copy's completed selection without adding a history entry.
     * @param {(key:string|null,counts:ReadonlyMap<string,string>)=>void} options.onLassoTarget Mark the target and retained selection counts in Map layers.
     * @param {(key:string)=>HTMLElement|null} options.layerKey Build the current layer palette.
     * @param {(key:string)=>void} options.showLayer Make the selected layer visible.
     * @param {(direction:"previous"|"next")=>void} options.navigateSelection Restore a completed set.
     * @param {(id:string|number)=>void} options.inspectFeature Focus an outline when inspecting.
     */
    constructor({documentContext, map, leaflet, getTargets, availability, editing = false, onActionsChange, selectFeatures, onClearSelection,
        getCurrentLayerKey, getSelectedLassoKey, onActivateLasso, onLassoTarget, layerKey, showLayer, navigateSelection,
        inspectFeature, onModeRequested = () => {}}) {
        Object.assign(this, {getCurrentLayerKey, onActivateLasso});
        Object.assign(this, {document:documentContext, map, leaflet, getTargets, availability, onActionsChange, selectFeatures, onClearSelection, onLassoTarget, layerKey, inspectFeature, onModeRequested});
        this.directoryButtons = [...documentContext.querySelectorAll('[data-task-mode]')];
        this.lassoPage = documentContext.querySelector('#lasso-task-page');
        this.layerSelect = documentContext.querySelector('#lasso-layer');
        this.filterContext = documentContext.querySelector('#lasso-filter-context');
        this.status = documentContext.querySelector('#lasso-selection-status');
        this.modeStatus = documentContext.querySelector('#map-interaction-status');
        this.clearButton = documentContext.querySelector('#clear-lasso-selection');
        this.resumeButton = documentContext.querySelector('#resume-lasso-mode');
        this.container = map.getContainer();
        /** @type {MapMode|"parcel"} The parcel gesture ends on one click or cancellation. */
        this.mode = this.isModeAvailable('pixel') ? 'pixel' : 'pan';
        this.editing = editing;
        this.generation = 0;
        this.targetSignature = null;
        /** @type {string|null} User-picked layer, including an intentionally hidden one. */
        this.chosenLassoKey = null;
        /** @type {boolean} A raster or removed target requires a new vector choice before another stroke. */
        this.awaitingVector = false;
        this.stroke = null;
        /** @type {import("leaflet").FeatureGroup|null} Highlights for the completed selection. */
        this.highlight = null;
        /** @type {{key:string,layer:import("leaflet").Layer}|null} Submitted area awaiting a selection response. */
        this.pendingOutline = null;
        this.abort = null;
        this.dragWasEnabled = null;
        this.selectionMessage = null;
        this.bindings = [];
        this.operation = 'replace';
        /** @type {{key:string,polygon:Object|null,geometry:Object|null,count:number,label:string,report?:string}|null} */
        this.display = null;
        this.navigation = {lassoCounts:{}};
        /** @type {Record<string,HTMLElement>} Layer face, instructions and set editing controls. */
        this.controls = {};
        for (const name of ['layer-name','layer-icon','layer-palette','instruction','rule','result','count','report','display-note',
            'replace','add','remove','undo','redo']) this.controls[name] = documentContext.querySelector('#lasso-' + name);
        this.analyzeButton = documentContext.querySelector('#show-lasso-selection');
        this.inspectButton = documentContext.querySelector('#inspect-lasso-feature');
        this.zoomButton = documentContext.querySelector('#zoom-lasso-selection');
        this.showButton = documentContext.querySelector('#show-lasso-layer');
        this.listen(this.showButton, 'click', () => showLayer(this.layerSelect.value));
        this.listen(this.zoomButton, 'click', () => {
            const bounds = this.highlight?.getBounds();
            if (bounds?.isValid()) this.map.fitBounds(bounds.pad(0.15), {padding:[24,24], maxZoom:14});
        });
        for (const operation of ['replace','add','remove']) this.listen(this.controls[operation], 'click', () => {
            this.operation = operation;
            this.#renderLasso();
        });
        this.listen(this.controls.undo, 'click', () => navigateSelection('previous'));
        this.listen(this.controls.redo, 'click', () => navigateSelection('next'));
        for (const button of this.directoryButtons) this.listen(button, 'click', () => this.requestMode(button.dataset.taskMode));
        this.listen(this.resumeButton, 'click', () => this.requestMode('lasso'));
        this.listen(documentContext.querySelector('#draw-another-lasso'), 'click', () =>
            this.requestMode('lasso', false, getSelectedLassoKey()));
        this.listen(documentContext.querySelector('#clear-lasso-results'), 'click', () => {
            const key = getSelectedLassoKey();
            if (key && this.requestMode('lasso', false, key) && this.layerSelect.value === key) this.clearButton.click();
        });
        this.listen(this.layerSelect, 'change', () => this.chooseLassoTarget(this.layerSelect.value));
        this.listen(this.clearButton, 'click', () => {
            const target = this.targets.find(item => item.key === this.layerSelect.value);
            this.clear();
            if (target) this.onClearSelection(target);
        });
        this.listen(this.container, 'pointerdown', event => this.beginStroke(event), true);
        this.listen(this.container, 'pointermove', event => this.moveStroke(event), true);
        this.listen(this.container, 'pointerup', event => this.finishStroke(event), true);
        this.listen(this.container, 'pointercancel', () => this.cancelStroke(), true);
        this.listen(this.container, 'lostpointercapture', () => this.cancelStroke(), true);
        for (const type of ['focusin', 'focusout', 'toggle']) {
            this.listen(documentContext, type, () => this.#syncShortcuts(), true);
        }
        for (const type of ['keydown', 'keyup']) {
            this.listen(documentContext, type, event => {
                const modified = Boolean(event.ctrlKey || event.metaKey || event.altKey || event.shiftKey);
                if (modified === this.#modified) return;
                this.#modified = modified;
                this.#syncShortcuts();
            }, true);
        }
        for (const type of ['compositionstart', 'compositionend']) {
            this.listen(documentContext, type, () => {
                this.#composing = type === 'compositionstart';
                this.#syncShortcuts();
            }, true);
        }
        this.listen(documentContext.defaultView, 'blur', () => {
            // A key release or composition end in another window will not reach this document.
            this.#modified = this.#composing = false;
            this.#syncShortcuts();
        });
        this.listen(documentContext.defaultView, 'focus', () => this.#syncShortcuts());
        // Let focused controls handle keys first, before document-wide Escape handlers.
        this.listen(documentContext.body, 'keydown', event => this.#handleSamplerKey(event));
        this.listen(documentContext, 'keydown', event => {
            if ((event.key === 'p' || event.key === 'P') && !this.editing && this.isModeAvailable('pixel') &&
                !event.ctrlKey && !event.metaKey && !event.altKey &&
                !event.target?.closest?.('input, textarea, select, [contenteditable]')) {
                event.preventDefault(); this.requestMode('pixel', true);
            }
        });
        this.onMapMove = () => this.cancelStroke();
        map.on('movestart zoomstart', this.onMapMove);
        this.refresh();
        this.#activateMode(this.mode);
    }

    /** Publish the keys available to the focused surface on both copies of each command.
     * The toolbar displays the same attribute that the key handler reads.
     * @param {Element|null} [target] Focused element, or null to withdraw all keys on disposal.
     * @return {boolean} Whether the focused surface accepts map commands, including cancellation.
     */
    #syncShortcuts(target = this.document.activeElement) {
        const enabled = target !== null && this.document.hasFocus() && !this.#modified && !this.#composing &&
            (target === this.document.body || target.closest('[data-map-shortcuts]') !== null) &&
            !target.closest('input, textarea, select, [contenteditable], dialog, [role="dialog"], [role="menu"], .leaflet-control') &&
            !this.document.querySelector('dialog[open], [popover="auto"]:popover-open, [popover=""]:popover-open');
        for (const button of this.directoryButtons) {
            const key = enabled && !button.disabled && !button.hidden ? MAP_SHORTCUTS[button.dataset.taskMode] : null;
            if (button.getAttribute('aria-keyshortcuts') === key) continue;
            if (key) button.setAttribute('aria-keyshortcuts', key);
            else button.removeAttribute('aria-keyshortcuts');
            const label = button.getAttribute('aria-label');
            if (label) button.title = key ? `${label} (${key})` : label;
        }
        return enabled;
    }

    /** Run an advertised map command or cancel an unfinished parcel pick or lasso.
     * @param {KeyboardEvent} event Key pressed on the map or in a sampler.
     * @return {void}
     */
    #handleSamplerKey(event) {
        if (event.defaultPrevented || event.repeat || event.isComposing || event.target !== this.document.activeElement) return;
        const cancelPendingGesture = event.key === 'Escape' && Boolean(this.#parcelPick || this.stroke || this.abort);
        if (!cancelPendingGesture && !Object.values(MAP_SHORTCUTS).includes(event.key)) return;
        // A popover can open or close before its queued toggle event arrives.
        if (!this.#syncShortcuts()) return;
        const button = this.directoryButtons.find(control => control.getAttribute('aria-keyshortcuts') === event.key);
        if (!button && !cancelPendingGesture) return;
        event.preventDefault();
        event.stopPropagation();
        if (button) this.requestMode(button.dataset.taskMode);
        else if (this.#parcelPick) this.#activateMode('pan');
        else this.#cancelLassoWork();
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

    /** Restore an available pointer choice. An unfinished drawing keeps the pointer until editing ends.
     * @param {MapMode} mode Previously selected map action.
     * @return {boolean} Whether this viewer can use that choice.
     */
    restoreMode(mode) {
        if (!this.isModeAvailable(mode)) return false;
        this.#activateMode(mode);
        return true;
    }

    /** Activate a requested map mode, focusing the map for Pan or opening the chosen inspection.
     * @param {MapMode} mode Requested map action.
     * @param {boolean} [fromShortcut=false] Whether the P shortcut requested inspection while another task may be open.
     * @param {string|null} [selectionKey=null] Resume the named Lasso result from its analysis page.
     * @return {boolean} Whether the request reached the tool, including tools that manage their own pointer.
     */
    requestMode(mode, fromShortcut = false, selectionKey = null) {
        if (this.#panOnly || this.editing || !this.isModeAvailable(mode)) return false;
        if (this.onModeRequested(mode, fromShortcut) === false) return true;
        this.#activateMode(mode, selectionKey);
        if (mode === 'pan') this.container.focus({preventScroll: true});
        return true;
    }

    /** Give the next map click to one named scenario without navigating away from the editor.
     * @param {string} name Open scenario to identify in the map prompt.
     * @param {(position:number[]|null)=>void} finish Receive the selected longitude and latitude, or null on cancellation.
     * @return {(()=>void)|null} Cancel just this request, or null when another editor owns the pointer.
     */
    requestParcelPick(name, finish) {
        if (this.#panOnly || this.editing || this.#parcelPick) return null;
        const pick = this.#parcelPick = {name, finish};
        this.#activateMode('parcel');
        this.container.focus({preventScroll:true});
        return () => {
            if (this.#parcelPick === pick) this.#activateMode('pan');
        };
    }

    /** Focus the map and announce the next gesture after an inspection opened from another window.
     * The histogram can retain a sampling box or let the user review polygons while the pointer pans.
     * @param {"pixel"|"box"} requested Inspection that opened, independent of the pointer it selected.
     * @param {boolean} hasBox Whether the histogram reopened a sampled box.
     * @return {void}
     */
    focusInspection(requested, hasBox) {
        if (requested === 'pixel') {
            this.modeStatus.textContent = 'Inspect point · Click the map to inspect a location.';
        } else if (this.mode === 'pan') {
            this.modeStatus.textContent = 'Raster histogram · Review the polygon area in the panel. Drag to move the map.';
        } else {
            const action = hasBox ? 'move' : 'place';
            this.modeStatus.textContent = `Raster histogram · Click the map to ${action} the sampling box. Alt + scroll to resize.`;
        }
        this.container.focus({preventScroll:true});
    }

    /** Apply effective choices and return to Pan if the current mode is no longer available.
     * @param {Readonly<MapToolAvailability>} availability Resolved inspection choices for this viewer.
     * @return {void}
     */
    setAvailability(availability) {
        this.availability = availability;
        this.#activateMode(this.isModeAvailable(this.mode) ? this.mode : 'pan');
    }

    /** Leave the pointer on Pan and hide completed selections while another display owns the map.
     * Switching to Pan cancels an unfinished stroke or selection read.
     * @param {boolean} enabled Whether to suspend inspection gestures and shortcuts.
     * @return {void}
     */
    setPanOnly(enabled) {
        this.#panOnly = enabled;
        this.#activateMode('pan');
        this.#syncOutlineVisibility();
    }

    /** Determine whether a mode has an enabled action.
     * @param {string} mode Requested tool.
     * @return {boolean} True for Pan or an enabled inspection mode.
     */
    isModeAvailable(mode) {
        if (this.#panOnly) return mode === 'pan';
        switch (mode) {
            case 'pan': return true;
            case 'pixel': return this.availability.rasterValues || this.availability.featurePicking;
            case 'box': return this.availability.histogramBox;
            case 'lasso': return this.availability.lasso;
            default: return false;
        }
    }

    /** Show the active map instructions and tell composition which actions can run.
     * An editor keeps the selected mode for later while it owns the pointer.
     * @param {MapMode|"parcel"} mode Available mode to present, including during drawing suspension.
     * @param {string|null} [selectionKey=null] Specific result to resume when returning from selection analysis.
     * @return {void}
     */
    #activateMode(mode, selectionKey = null) {
        const entering = mode === 'lasso' && !this.editing && (mode !== this.mode || selectionKey !== null);
        if (mode !== 'parcel' && this.#parcelPick) {
            const {finish} = this.#parcelPick;
            this.#parcelPick = null;
            finish(null);
        }
        if (mode !== this.mode || this.editing) this.#cancelLassoWork();
        this.mode = mode;
        const pick = this.#parcelPick;
        const { rasterValues, featurePicking } = this.availability;
        this.resumeButton.hidden = mode === 'lasso' || !this.availability.lasso;
        this.resumeButton.disabled = this.editing;
        for (const button of this.directoryButtons) {
            button.hidden = !this.isModeAvailable(button.dataset.taskMode);
            button.setAttribute("aria-pressed", String(!this.editing && button.dataset.taskMode === mode));
            button.disabled = this.#panOnly || this.editing || button.hidden;
        }
        this.#syncShortcuts();
        this.container.classList.toggle('is-lasso-active', mode === 'lasso' && !this.editing);
        this.container.classList.toggle('leaflet-crosshair', ['pixel','box','lasso','parcel'].includes(mode) && !this.editing);
        if (mode === 'lasso' && !this.editing) {
            if (this.dragWasEnabled === null) this.dragWasEnabled = this.map.dragging.enabled();
            this.map.dragging.disable();
        } else if (this.dragWasEnabled !== null) {
            if (this.dragWasEnabled) this.map.dragging.enable();
            this.dragWasEnabled = null;
        }
        this.status.textContent = this.editing ? 'Finish editing on the map to draw a lasso.' : this.selectionMessage || (this.layerSelect.value
            ? 'Touching a feature selects it. Release or cross your line to finish. Esc cancels.' : 'Add a vector layer to the map to use Lasso.');
        this.modeStatus.hidden = false;
        this.layerSelect.disabled = this.editing || mode !== 'lasso' || !this.targets.length;
        if (this.editing) {
            this.modeStatus.textContent = 'Editing geometry · Point inspection, sampling and lasso are paused.';
        } else if (pick) {
            this.modeStatus.textContent = `Click a parcel · Esc to cancel · ${pick.name}`;
        } else if (mode === 'pixel') {
            this.modeStatus.textContent = [
                rasterValues && 'Point at the map to pick pixel values.',
                featurePicking && 'Click the map to inspect features.',
            ].filter(Boolean).join(' ');
        } else {
            this.modeStatus.textContent = mode === 'box' ? 'Click to sample · Alt + scroll to resize' : 'Drag to move the map.';
        }
        this.onActionsChange({
            ...(pick && {pickParcel: position => {
                if (this.#parcelPick !== pick) return;
                this.#parcelPick = null;
                this.#activateMode('pan');
                pick.finish(position);
            }}),
            rasterValues: !this.editing && mode === 'pixel' && rasterValues,
            featurePicking: !this.editing && mode === 'pixel' && featurePicking,
            histogramBox: !this.editing && mode === 'box',
        });
        if (entering) {
            const key = selectionKey ?? this.getCurrentLayerKey();
            const preferred = this.targets.find(item => item.key === key);
            const target = preferred ?? this.targets.find(item => item.key === this.layerSelect.value)
                ?? this.targets.find(item => item.visible) ?? this.targets[0];
            this.awaitingVector = false;
            if (preferred) this.chosenLassoKey = preferred.key;
            this.#presentTarget(target, 'enter');
        } else this.#renderLasso();
    }

    /** Suspend map modes while another owner edits a drawing.
     * @param {boolean} editing Whether the composition root has an active drawing editor.
     * @return {void}
     */
    setEditing(editing) {
        this.editing = editing;
        this.#activateMode(editing && this.#parcelPick ? 'pan' : this.mode);
    }

    /** Refresh the lasso picker as layers load, preserving explicit choices, gestures and results.
     * Prefer a visible default even when a hidden drawing is the first layer restored.
     * @return {void}
     */
    refresh() {
        const previous = this.layerSelect.value;
        this.targets = this.getTargets();
        const options = this.targets.map(target => {
            const option = this.document.createElement('option'); option.value = target.key; option.textContent = target.label; return option;
        });
        this.layerSelect.replaceChildren(...options);
        const retained = this.targets.find(target => target.key === previous);
        if (!retained) this.chosenLassoKey = null;
        if (this.mode === 'lasso' && previous && !retained) this.awaitingVector = true;
        const keepTarget = retained && (retained.visible || retained.key === this.chosenLassoKey ||
            this.display?.count || this.stroke || this.abort);
        const target = this.awaitingVector ? undefined :
            keepTarget ? retained : this.targets.find(item => item.visible) ?? retained ?? this.targets[0];
        this.#presentTarget(target);
    }

    /** Synchronize the picker, active stroke and retained result for a single map copy.
     * @param {LassoTarget|undefined} target Applied map copy, or no eligible choice.
     * @param {'choice'|'enter'|'history'} [source='choice'] Restore a result on entry or target change unless history is already restoring it.
     * @return {void}
     */
    #presentTarget(target, source = 'choice') {
        const signature = target ? JSON.stringify([target.key, target.identity ?? target.selection]) : null;
        const changed = this.targetSignature !== signature;
        const active = this.mode === 'lasso' && !this.editing;
        if (changed) {
            this.#cancelLassoWork();
            this.operation = 'replace';
            this.targetSignature = signature;
        }
        this.layerSelect.value = target?.key ?? '';
        this.layerSelect.disabled = !active || !this.targets.length;
        this.filterContext.hidden = !target?.filtered;
        this.controls['layer-icon'].setAttribute('d', LAYER_ICONS[target?.geometryKind] ?? LAYER_ICONS.polygon);
        const key = target && this.layerKey(target.key);
        this.controls['layer-palette'].replaceChildren(...(key ? [key] : []));
        this.filterContext.textContent = target ? 'Layer filter · ' + target.filterSummary : '';
        if (active && target && source !== 'history' && (changed || source === 'enter')) {
            this.status.textContent = this.display?.key === target.key && this.selectionMessage
                ? this.selectionMessage : 'Release or cross your line to select. Esc cancels.';
            this.onActivateLasso(target);
        }
        this.#syncOutlineVisibility();
        this.#renderLasso();
    }

    /** Follow plain activation in Map layers. Never apply a drag to an unrelated vector when a raster is current.
     * @param {string} key Newly current map copy.
     * @return {void}
     */
    followCurrentLayer(key) {
        if (this.mode !== 'lasso' || this.editing) return;
        if (this.targets.some(target => target.key === key)) this.chooseLassoTarget(key);
        else {
            this.awaitingVector = true;
            this.chosenLassoKey = null;
            this.#presentTarget(undefined);
        }
    }

    /** Choose a retained view through either control without recording or clearing a selection.
     * @param {string} key User-chosen vector copy.
     * @return {void}
     */
    chooseLassoTarget(key) {
        const target = this.targets.find(item => item.key === key);
        if (!target || this.editing || this.mode !== 'lasso') return;
        this.awaitingVector = false;
        this.chosenLassoKey = key;
        this.#presentTarget(target);
    }

    /** Reflect edits on the active copy and the retained counts on all eligible copies.
     * @param {{canUndoLasso:boolean,canRedoLasso:boolean,lassoCounts:Readonly<Record<string,number>>}} navigation Per-copy selection counts and navigation for the current copy.
     * @return {void}
     */
    setLassoNavigation(navigation) {
        this.navigation = navigation;
        this.#renderLasso();
    }

    /** Show the target, next gesture, retained count and most recent operation separately.
     * @return {void}
     */
    #renderLasso() {
        const target = this.targets.find(item => item.key === this.layerSelect.value);
        const current = target && target.key === this.display?.key ? this.display : null;
        const count = current?.count ?? 0;
        const active = this.mode === 'lasso' && !this.editing;
        const prompt = this.targets.length ? 'Choose a vector layer' : 'Add a vector layer';
        this.controls['layer-name'].textContent = target?.label ?? prompt;
        if (active && !target) this.status.textContent = prompt + ' to use Lasso.';
        if (!count && this.operation === 'remove') this.operation = 'replace';
        const counts = new Map();
        if (active) {
            for (const layer of this.targets) {
                const total = this.navigation.lassoCounts[layer.key];
                if (total) counts.set(layer.key, lassoCount(layer, total));
            }
            const operation = {replace:'Replace', add:'Add', remove:'Remove'}[this.operation];
            this.modeStatus.textContent = target
                ? `Lasso · ${target.label} · ${operation} · Drag around ${lassoNames(target).many}`
                : this.status.textContent;
        }
        this.onLassoTarget(active && target ? target.key : null, counts);
        const ui = this.controls;
        const idle = !this.abort && !this.stroke && !this.editing && target;
        this.status.className = idle && (!this.selectionMessage || this.status.textContent === this.selectionMessage) ?
            'visually-hidden' : '';
        this.clearButton.disabled = !count && !this.abort;
        this.clearButton.hidden = !target;
        this.analyzeButton.hidden = this.inspectButton.hidden = !count || !!this.abort || !this.availability.lasso;
        this.showButton.hidden = !target || target.visible;
        this.zoomButton.hidden = !target?.visible || !count || !current.geometry;
        ui.undo.disabled = !active || !target || !!this.abort || !this.navigation.canUndoLasso;
        ui.redo.disabled = !active || !target || !!this.abort || !this.navigation.canRedoLasso;
        for (const mode of ['replace','add','remove']) {
            ui[mode].setAttribute('aria-pressed', String(this.operation === mode));
            ui[mode].disabled = !active || !target || (mode === 'remove' && !count);
        }
        ui.result.hidden = !target;
        if (!target) {
            ui.count.textContent = ui.instruction.textContent = ui.rule.textContent = ui.report.textContent = '';
            ui['display-note'].hidden = true;
            return;
        }
        const {one, many} = lassoNames(target);
        const replace = count ? `replace the ${count.toLocaleString()} selected ${count === 1 ? one : many}` : 'select ' + many;
        const action = this.operation === 'replace' ? replace : this.operation + ' ' + many;
        ui.instruction.textContent = 'Draw to ' + action + '.';
        ui.rule.textContent = target.geometryKind === 'point' ? 'Points inside or on the boundary are selected.' :
            'Any overlap selects the entire ' + one + '.';
        this.lassoPage.dataset.lasso = target.geometryKind ?? 'polygon';
        ui.count.textContent = lassoCount(target, count);
        ui.count.className = count && current.geometry && target.visible ? 'lasso-key' : '';
        ui.report.className = current?.polygon ? 'last-lasso' : '';
        ui.report.textContent = current?.polygon ? 'Last lasso · ' + (current.report ?? count.toLocaleString() + ' matched') :
            'Only ' + many + ' will be selected.';
        const note = !target.visible ? 'Layer hidden on map.' : count && !current.geometry ? 'Map highlights are unavailable.' :
            current?.geometry?.simplified ? 'Map highlights show simplified shapes or points.' : '';
        ui['display-note'].hidden = !note;
        ui['display-note'].textContent = note;
    }

    /** Show selected features and any pending lasso on their respective visible layers.
     * @return {void}
     */
    #syncOutlineVisibility() {
        if (this.highlight) {
            const visible = !this.#panOnly && (this.mode !== 'lasso' || !this.awaitingVector) &&
                this.targets.some(target => target.key === this.display.key && target.visible);
            setMapOverlayVisible(this.map, this.highlight, visible);
        }
        if (this.pendingOutline) {
            const {key, layer} = this.pendingOutline;
            const visible = this.targets.some(target => target.key === key && target.visible);
            setMapOverlayVisible(this.map, layer, visible);
        }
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
        this.container.focus({preventScroll:true});
        this.#cancelLassoWork();
        this.container.setPointerCapture(event.pointerId);
        const preview = this.leaflet.polygon([], {...LASSO_EDGE, fill:true, fillOpacity:0.04}).addTo(this.map);
        this.stroke = {pointer:event.pointerId, points:[], target:{...target, selection:structuredClone(target.selection)}, preview};
        this.status.className = '';
        this.status.textContent = 'Release to select · Esc to cancel';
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
        this.status.textContent = this.selectionMessage || 'Lasso cancelled.';
    }

    /** Release an unfinished Lasso gesture and supersede its read, preserving completed results.
     * @return {void}
     */
    #cancelLassoWork() {
        if (this.stroke) {
            this.cancelStroke();
            this.#renderLasso();
        }
        if (!this.abort) return;
        ++this.generation;
        this.pendingOutline.layer.remove();
        this.pendingOutline = null;
        const abort = this.abort;
        this.abort = null;
        abort.abort();
        this.status.textContent = this.selectionMessage || 'Lasso cancelled.';
        this.lassoPage.setAttribute('aria-busy','false');
        this.#renderLasso();
    }

    /** Request a selection and show the submitted outline while its view is visible.
     * @param {LassoTarget} target View captured when starting the gesture.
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
        this.#renderLasso();
        this.pendingOutline = {key:target.key, layer:this.leaflet.geoJSON(polygon, {style:LASSO_EDGE, interactive:false})};
        this.#syncOutlineVisibility();
        try {
            await this.selectFeatures(target, polygon, abort.signal, this.operation);
        } catch (error) {
            if (generation !== this.generation || abort.signal.aborted) return;
            this.status.textContent = error.name === 'AbortError' ? this.selectionMessage || 'Lasso cancelled.' : error.message;
        } finally {
            if (generation === this.generation) {
                this.abort = null;
                this.pendingOutline.layer.remove();
                this.pendingOutline = null;
                this.lassoPage.setAttribute('aria-busy','false');
                this.#renderLasso();
                if (this.status.textContent !== this.selectionMessage) this.status.className = '';
            }
        }
    }

    /** Show the completed selection's highlights and report, including when restoring history.
     * The submitted polygon identifies the last gesture for the report only.
     * @param {{key:string,polygon:Object|null,geometry:Object|null,count:number,label:string,report?:string}|null} display Source view key and current Lasso display, or null for another selection or Clear.
     * @param {Object} [options] Gesture handling for explicit user actions.
     * @param {boolean} [options.cancelGesture=false] Clear or history navigation supersedes a drawing or pending selection.
     * @return {void}
     */
    setSelectionDisplay(display, {cancelGesture = false} = {}) {
        if (cancelGesture) this.#cancelLassoWork();
        this.highlight?.remove(); this.highlight = null;
        this.display = display;
        if (display && this.layerSelect.value !== display.key && (cancelGesture || this.mode !== 'lasso')) {
            this.awaitingVector = false;
            this.chosenLassoKey = display.key;
            const target = this.targets.find(item => item.key === display.key);
            if (target) this.#presentTarget(target, 'history');
        }
        this.selectionMessage = null;
        if (display === null) {
            if (this.mode === 'lasso' && this.layerSelect.value && !this.stroke) this.status.textContent = 'Drag around the features you want to select.';
            this.#renderLasso();
            return;
        }
        if (display.geometry) {
            // One shared canvas for both strokes keeps large selections out of the SVG DOM.
            this.renderer ??= this.leaflet.canvas();
            const strokes = ['#192332', '#ffe12e'].map((color, index) => {
                const style = {color, weight:index ? 3.5 : 6.5, fill:false, renderer:this.renderer, interactive:!!index};
                return this.leaflet.geoJSON(display.geometry, {
                    ...style,
                    pointToLayer:(_feature, latlng) => this.leaflet.circleMarker(latlng,
                        {...style, radius:index ? 4 : 5, weight:index ? 1 : 2, fill:true, fillOpacity:1}),
                });
            });
            this.highlight = this.leaflet.featureGroup(strokes);
            this.highlight.on('click', event => this.inspectFeature(event.sourceTarget.feature.id));
        }
        this.#syncOutlineVisibility();
        this.selectionMessage = `${display.count.toLocaleString()} ${display.count===1?'feature':'features'} selected in ${display.label}.` +
            (display.count > 0 ? '' : ' Draw around a feature or choose another layer.') +
            (display.count > 0 && display.geometry === null ? ' Map highlights are unavailable.' : '') +
            (display.geometry?.simplified ? ' Map highlights show simplified shapes or points.' : '');
        if (this.mode === 'lasso' && !this.stroke) this.status.textContent = this.selectionMessage;
        this.#renderLasso();
    }

    /** Clear the transient selection and cancel obsolete work without changing filters.
     * @return {void}
     */
    clear() {
        this.#cancelLassoWork();
        this.setSelectionDisplay(null);
        this.clearButton.hidden = true; this.lassoPage.setAttribute('aria-busy','false');
        this.status.textContent = 'Selection cleared.';
    }

    /** Release pointer handlers, pending selection work and map-only geometry.
     * @return {void}
     */
    dispose() {
        this.clear(); this.renderer?.remove(); this.#activateMode('pan');
        this.map.off('movestart zoomstart', this.onMapMove);
        for (const unbind of this.bindings) unbind();
        this.#syncShortcuts(null);
    }
}

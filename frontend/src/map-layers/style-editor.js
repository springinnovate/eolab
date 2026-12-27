import { buildLegendSymbol } from "./legend-view.js";

/**
 * @typedef {Object} LayerLabelPreview Text and typography for a style-sheet sample.
 * @property {string} field Source field used for map labels.
 * @property {number} minimumZoom First map zoom level showing labels.
 * @property {string} placement Position of text relative to the geometry.
 * @property {string} fontFamily CSS family list.
 * @property {number} fontSize Size in pixels.
 * @property {string} fontWeight CSS font weight.
 * @property {string} fontColor Text color.
 * @property {string} haloColor Outline color.
 * @property {number} haloWidth Outline radius in pixels.
 * @property {({text:string,fieldName:boolean}|null)[]} samples Text per symbol, with field-name placeholders identified.
 */

/** One non-modal editor, keyed independently from histogram selection. */
export class MapLayerStyleEditor {
    /**
     * Bind layer editing in the left map panel.
     * @param {Object} dependencies Layer, raster, and presentation adapters.
     * @param {Object} dependencies.mapLayers Retained layer controller.
     * @param {Object} dependencies.rasterViewer Raster styling boundary.
     * @param {(key:string|null)=>void} dependencies.onTargetChange Update the open swatch in the layer list.
     * @param {(key:string)=>HTMLElement|null} dependencies.getDrawingAppearance Get the drawing owner's live form.
     * @param {()=>boolean} [dependencies.canEditStyle] Whether this map allows the user to change appearance.
     * @param {Object} [dependencies.vectorStyleControls] Vector-owned controls.
     * @param {(style:Object,count:number)=>LayerLabelPreview|null} dependencies.describeVectorLabels Prepare a label sample per displayed symbol.
     * @param {(key:string)=>Object|null} [dependencies.getVectorStyleTarget]
     * Composition callback returning one narrow vector style target.
     * @param {(key:string)=>void} [dependencies.onFilterRequested] Open filtering through composition.
     * @param {Document} [dependencies.documentContext=document] Owning document.
     */
    constructor({
        mapLayers,
        rasterViewer,
        onTargetChange, getDrawingAppearance, describeVectorLabels,
        canEditStyle = () => true,
        vectorStyleControls = { show() {}, hide() {} },
        getVectorStyleTarget = () => null,
        onFilterRequested = () => {},
        documentContext = document,
    }) {
        this.mapLayers = mapLayers;
        this.rasterViewer = rasterViewer;
        this.onTargetChange = onTargetChange;
        this.getDrawingAppearance = getDrawingAppearance;
        this.describeVectorLabels = describeVectorLabels;
        this.canEditStyle = canEditStyle;
        this.vectorStyleControls = vectorStyleControls;
        this.getVectorStyleTarget = getVectorStyleTarget;
        this.document = documentContext;
        this.root = documentContext.querySelector("#layer-style-editor");
        this.sheetParent = this.root.parentElement;
        this.pin = documentContext.querySelector("#pin-layer-style");
        this.pin?.addEventListener("click", () => {
            this.pin.setAttribute("aria-pressed", String(this.pin.getAttribute("aria-pressed") !== "true"));
        });
        this.heading = documentContext.querySelector("#layer-style-heading");
        this.title = documentContext.querySelector("#layer-style-title");
        this.opacity = documentContext.querySelector("#layer-style-opacity");
        this.opacityValue = documentContext.querySelector("#layer-style-opacity-value");
        this.note = documentContext.querySelector("#layer-style-note");
        this.rasterControls = documentContext.querySelector("#layer-raster-style");
        this.closeButton = documentContext.querySelector("#close-layer-style");
        this.drawingHost = documentContext.querySelector("#drawing-style-host");
        this.pairedHost = documentContext.querySelector("#paired-style-host");
        this.preview = documentContext.querySelector("#vector-style-preview");
        this.hidePanel = documentContext.querySelector("#collapse-panel");
        this.key = null;
        this.filterButton = documentContext.querySelector("#filter-styled-vector-layer");
        this.onFilter = () => { if (this.key !== null) onFilterRequested(this.key); };
        this.filterButton?.addEventListener("click", this.onFilter);
        this.onClose = () => this.close();
        this.onHidePanel = () => { if (!this.docked) this.close({focusOpener: false}); };
        this.hidePanel.addEventListener("click", this.onHidePanel);
        /** Leave Escape to a focused option so the native picker closes before the editor.
         * @param {KeyboardEvent} event Key pressed in the document.
         * @return {void}
         */
        this.onKeydown = (event) => {
            if (event.key !== "Escape" || this.key === null ||
                this.document.activeElement?.tagName === "OPTION" ||
                !this.root.contains(this.document.activeElement)) return;
            event.preventDefault();
            event.stopImmediatePropagation();
            this.close();
        };
        this.onOpacity = () => {
            if (!this.canEditStyle() || this.key === null || this.opacity.disabled) return;
            this.mapLayers.setOpacity(this.key, Number(this.opacity.value) / 100);
            this.refresh();
        };
        this.closeButton.addEventListener("click", this.onClose);
        this.opacity.addEventListener("input", this.onOpacity);
        documentContext.addEventListener("keydown", this.onKeydown, true);
    }

    /** Toggle appearance from a layer swatch.
     * @param {string} key Retained layer identity.
     * @return {void}
     */
    toggle(key) {
        if (!this.docked && !this.root.hidden && this.key === key) this.close();
        else this.open(key);
    }

    /** Follow the histogram's raster while respecting a dismissed, separate or pinned editor.
     * @param {string|null} key Inspected copy, or null if no style is available.
     * @param {HTMLElement} host Visible inspection slot.
     * @param {Object} [options] How to present the editor when opening the histogram.
     * @param {boolean} [options.openIfClosed=false] Allow opening the editor on entry. Row changes only update it.
     * @return {void}
     */
    inspect(key, host, {openIfClosed = false} = {}) {
        if (this.root.hidden && !openIfClosed) return;
        if (!this.root.hidden && !this.docked) return;
        if (this.pin?.getAttribute("aria-pressed") === "true") key = this.key;
        if (key === null) this.close({focusOpener: false});
        else this.open(key, {host});
    }

    /** Show the retained layer's appearance beside the map panel.
     * @param {string} key Retained layer identity.
     * @param {{host?:HTMLElement|null,focus?:boolean}} [options] Move focus for an explicit style command.
     * Routine inspection docks the editor while retaining layer-list focus.
     * @return {void}
     */
    open(key, {host = null, focus = !host} = {}) {
        if (!this.canEditStyle()) return;
        this.opener = this.document.activeElement;
        if (this.key !== key) {
            this.#releaseTarget(true);
            this.isRaster = this.rasterViewer.openStyle(key);
            this.key = key;
        }
        if (host && !this.docked) this.root.removeAttribute("popover");
        if (!host && this.docked) {
            this.sheetParent.append(this.root);
            this.root.setAttribute("popover", "manual");
            this.pin.setAttribute("aria-pressed", "false");
        }
        this.docked = Boolean(host);
        if (host && this.root.parentElement !== host) host.append(this.root);
        if (this.pin) this.pin.hidden = !host;
        this.root.hidden = false;
        if (!host) this.root.showPopover();
        this.refresh();
        if (this.key === null) return;
        this.onTargetChange(key);
        if (focus) {
            if (host) this.root.scrollIntoView({block: "nearest"});
            this.closeButton.focus({preventScroll: true});
        }
    }

    /** Refresh the displayed style from its owner after appearance, membership or permissions change.
     * @return {void}
     */
    refresh() {
        if (this.key === null) return;
        const layer = this.mapLayers.snapshots().find(layer => layer.key === this.key);
        if (!layer || !this.canEditStyle()) {
            this.close({focusOpener: this.root.contains(this.document.activeElement)});
            this.#releaseTarget();
            return;
        }
        if (this.root.hidden) return;
        const drawing = this.getDrawingAppearance(this.key);
        const vectorTarget = this.isRaster || drawing ? null : this.getVectorStyleTarget(this.key);
        this.title.textContent = layer.label;
        this.title.title = vectorTarget ? layer.label : "";
        this.heading.textContent = this.isRaster ? "Style raster" : drawing ? "Style drawing" : "Style vector";
        if (drawing && this.drawingHost.firstElementChild !== drawing) this.drawingHost.replaceChildren(drawing);
        const locked = layer.opacityLocked === true;
        this.pairedHost.hidden = !this.isRaster || !locked;
        this.opacity.closest("label").hidden = Boolean(drawing) || locked;
        this.opacity.value = String(Math.round((layer.effectiveOpacity ?? layer.opacity ?? 1) * 100));
        this.opacity.disabled = locked;
        this.opacityValue.textContent = `${this.opacity.value}%`;
        this.opacity.setAttribute("aria-valuetext", `${this.opacity.value} percent`);
        this.note.textContent = layer.visible ? "" : "Hidden on the map";
        this.note.hidden = layer.visible;
        this.filterButton.hidden = !vectorTarget || vectorTarget.canFilter === false;
        if (vectorTarget) this.vectorStyleControls.show(vectorTarget);
        this.#renderPreview(layer, vectorTarget);
        this.rasterControls.hidden = !this.isRaster || locked;
        if (this.isRaster) this.rasterViewer.refreshStyle();
    }

    /** Draw schematic samples with the layer's classes, map labels and zoom guidance.
     * @param {import("./layer-stack-view.js").MapLayerStackSnapshot} layer Retained layer snapshot.
     * @param {Object|null} target Current vector appearance target.
     * @return {void}
     */
    #renderPreview(layer, target) {
        this.preview.hidden = !target || !layer.legend;
        if (this.preview.hidden) return;
        const legend = layer.legend;
        const samples = legend.symbol ? [legend] : legend.entries.slice(0, 2);
        const host = this.preview.querySelector("div");
        host.replaceChildren();
        this.preview.hidden = samples.length === 0;
        const label = this.describeVectorLabels(target.style, samples.length);
        let showsFieldName = false;
        for (const [index, sample] of samples.entries()) {
            const entry = this.document.createElement("figure");
            const mark = this.document.createElement("div");
            mark.className = "style-sample-mark";
            mark.style.opacity = String(layer.effectiveOpacity ?? layer.opacity ?? 1);
            if (sample.symbol.shape === "point") {
                const pointBoxSize = sample.symbol.pointSize + sample.symbol.strokeWidth + 8;
                mark.style.minHeight = `${Math.max(44, pointBoxSize)}px`;
                mark.style.minWidth = `${pointBoxSize}px`;
            }
            mark.append(buildLegendSymbol(this.document, sample.symbol, 1, index));
            const example = label?.samples[index];
            if (example) {
                const text = this.document.createElement("span");
                text.className = "style-sample-label";
                text.textContent = example.text;
                mark.dataset.placement = label.placement;
                Object.assign(text.style, {
                    fontFamily: label.fontFamily, fontSize: `${label.fontSize}px`, fontWeight: label.fontWeight,
                    color: label.fontColor, webkitTextStroke: `${2 * label.haloWidth}px ${label.haloColor}`,
                });
                mark.append(text);
                showsFieldName ||= example.fieldName;
            }
            const caption = this.document.createElement("figcaption");
            caption.textContent = sample.label;
            entry.append(mark, caption);
            host.append(entry);
        }
        if (label) {
            const field = this.document.createElement("small");
            const fieldText = showsFieldName ? `Field name “${label.field}” shown as sample text` : `Labels from “${label.field}”`;
            field.textContent = label.minimumZoom > 0 ? `${fieldText} · Zoom ${label.minimumZoom} and closer` : fieldText;
            host.append(field);
        }
    }

    /** Release removed or superseded controls. Clear the key before flushing a raster can trigger a new render.
     * @param {boolean} [switching=false] Flush valid edits before switching to a different layer.
     * @return {void}
     */
    #releaseTarget(switching = false) {
        if (this.key === null) return;
        this.key = null;
        this.rasterViewer.closeStyle();
        this.vectorStyleControls.hide(switching);
        this.drawingHost.replaceChildren();
    }

    /** Make room for a requested panel without closing docked controls.
     * Restore the style opener only when the request came from inside this sheet.
     * @return {void}
     */
    dismissPopover() {
        if (!this.docked) this.close({focusOpener: this.root.contains(this.document.activeElement)});
    }

    /** Hide the sheet while retaining edits and pending work for the same layer.
     * @param {Object} [options] Focus after dismissal.
     * @param {boolean} [options.focusOpener=true] Return focus to the originating control or the surviving layer list.
     * @return {void}
     */
    close({ focusOpener = true } = {}) {
        if (this.root.hidden) return;
        const key = this.key;
        if (!this.docked) this.root.hidePopover();
        this.pin?.setAttribute("aria-pressed", "false");
        this.root.hidden = true;
        this.onTargetChange(null);
        if (!focusOpener) return;
        const replacement = [...this.document.querySelectorAll('[data-layer-action="style"]')]
            .find((element) => element.dataset.layerKey === key);
        // Prefer the originating shortcut; removed or hidden controls cannot
        // receive focus, so try the retained-layer action and disclosure next.
        for (const target of [this.opener, replacement, this.document.querySelector("#map-layers-heading"), this.document.querySelector("#toggle-catalog-workspace"), this.document.querySelector("#open-panel")]) {
            if (!target || target.isConnected === false || target.hidden || target.disabled) continue;
            target.focus();
            if (this.document.activeElement === target) break;
        }
    }

    /** Close this editor and detach its input/keyboard listeners. @return {void} */
    destroy() {
        this.close();
        this.#releaseTarget();
        this.hidePanel.removeEventListener("click", this.onHidePanel);
        this.closeButton.removeEventListener("click", this.onClose);
        this.filterButton?.removeEventListener("click", this.onFilter);
        this.opacity.removeEventListener("input", this.onOpacity);
        this.document.removeEventListener("keydown", this.onKeydown, true);
    }
}

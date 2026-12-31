import { buildLegendSwatch, buildLegendContents } from "./legend-view.js";

import { LayerStyleBrush } from "./style-brush.js";
import { createLayerActionIcon } from "./action-icon.js";
import { getLayerNamesWithSuffix } from "./layer-stack.js";

/**
 * Accessible DOM presentation for the retained map-layer stack.
 *
 * This adapter renders top-first keyed rows and forwards visibility,
 * styling, ordering, and removal intent. It does not publish
 * datasets, enforce state invariants, or manipulate Leaflet layers.
 */

/**
 * @typedef {Object} LegendSymbol
 * @property {"polygon"|"line"|"point"} shape Geometry represented by the key.
 * @property {string|null} fill Fill color; null for lines.
 * @property {number} fillOpacity Fill opacity before whole-layer opacity.
 * @property {string} stroke Outline or line color.
 * @property {number} strokeOpacity Stroke opacity before whole-layer opacity.
 * @property {number} strokeWidth Stroke width in pixels.
 * @property {number|null} [pointSize] Point diameter in pixels.
 *
 * @typedef {Object} LayerLegend
 * @property {"fixed"|"gradient"|"categories"|"graduated"} kind Legend presentation.
 * @property {string} [label] Geometry name, classified field, or raster context.
 * @property {LegendSymbol} [symbol] Fixed symbol.
 * @property {{label:string,symbol:LegendSymbol}[]} [entries] Labeled symbols for categories or individual exceptions to a gradient.
 * @property {string} [gradient] CSS color ramp supplied by the raster owner.
 * @property {Array<number|string>} [labels] Numeric raster stops or complete labels for coincident stops.
 * @property {string} [description] Accessible description of a raster ramp.
 *
 * @typedef {Object} MapLayerStackSnapshot
 * @property {string} key Stable retained-layer identity.
 * @property {string} label Current display name.
 * @property {boolean} isCustom Whether this is a user-created Custom layer rather than an ordinary Catalog layer.
 * @property {"upload"|"catalog"|"runArtifact"|"privatePin"|"sharedPin"} [sourceOrigin] Source owner's origin, independent of Custom presentation.
 * @property {{collection:string,id:string}|null} item Catalog identity, or null for an owner-supplied layer.
 * @property {Object} [informationItem] Catalog metadata for a locally retained temporal observation.
 * @property {string} datasetKind Owner-reported layer type.
 * @property {{calculations:boolean,statistics?:boolean}} [capabilities] Whether the raster supports calculations and statistics.
 * @property {boolean} visible Independent map visibility.
 * @property {number} opacity Whole-layer opacity.
 * @property {number} [effectiveOpacity] Display opacity when the owner locks opacity.
 * @property {LayerLegend|null} legend Owner-supplied legend appearance.
 * @property {boolean} [legendIncluded] Include in the map legend unless false.
 * @property {boolean} [styleEditingEnabled] Whether to offer appearance and clipboard actions.
 * @property {boolean} [opacityLocked] Whether a combined display temporarily owns opacity.
 * @property {{canCopy:boolean,canPaste:boolean,pasting:boolean,pasted?:boolean,pasteReason:string|null}} [styleClipboard] Owner-reported compatibility and pending paste state.
 * @property {string|null} error Visible layer failure, when present.
 * @property {string|null} [sourceName] Current source name for resetting custom names; null for owner-specific editors.
 * @property {string|null} [customName] Editable text chosen for this layer.
 * @property {string} [nameSuffix] Read-only selection details supplied by the layer owner.
 * @property {number} retentionOrder Creation order used to distinguish copies in a rename preview.
 * @property {boolean} [canEditFieldDisplay] This view supplies fields for the units and names editor.
 * @property {boolean} [canShowAsReference] This layer can appear over an alternate map display with independent visibility.
 * @property {boolean} [canFilter] Owner supports filtering.
 * @property {boolean} [canCalculateFields] Owner supports view-owned numeric fields.
 * @property {boolean} [canEditGeometry] Owner supports editing vertices in this duplicate.
 * @property {boolean} [canInfo] Source owner supplies a secondary information action.
 * @property {string} [valueUnit] Raster value display unit.
 * @property {{variableLabel:string,time:string,range?:{id:string,label:string}|null}|null} [timeline] Selected observation or calculated range.
 * @property {Object} [source] Opaque raster source for the current observation or result.
 * @property {boolean} [canAddView] Offer an independent view of the same source.
 * @property {boolean} [addingView] The requested additional view is being prepared.
 * @property {boolean} [downloading] The whole vector layer is being downloaded.
 * @property {boolean} [filterActive] A filter is currently applied.
 * @property {string} [filterStatus] Actionable filter result summary.
 * @property {{label:string,description:string}|null} [roleBadge] Analysis role supplied by the owner.
 * @property {string} [typeLabel] Owner-supplied type or origin label.
 * @property {string} [attribution] Shared-layer provenance.
 * @property {{id:string,label:string,actionLabel?:string}} [group] Owner-supplied grouping and optional composed action; headers follow contiguous drawing order.
 * @property {boolean} [collaborativeDrawing] Whether a layer link invites people to contribute polygons.
 * @property {HTMLElement} [detailsControl] Retained owner action replacing Catalog Info.
 * @property {(remove:()=>void)=>void} [requestRemoval] Let the owner offer a download before removing the layer.
 * @property {()=>boolean} [canRemoveTogether] Whether this owner can skip the individual removal decision.
 * @property {HTMLElement} [primaryControl] Retained owner main action.
 * @property {HTMLElement} [controls] Retained owner controls below the action strip.
 */

/** Describe the layer's origin independently of its name and visibility.
 * A copy keeps the original upload or run as its source. Private rasters
 * already carry a saved-layer label from their owner.
 * @param {MapLayerStackSnapshot} layer Retained layer presentation.
 * @return {{label:string,icon:string}|null} Source text and decorative icon, if known.
 */
export function describeLayerSource(layer) {
    if (layer.sourceOrigin === "privatePin") return null;
    if (layer.sourceOrigin === "sharedPin") return {label: "From published map", icon: "map"};
    if (layer.sourceOrigin === "upload") return {label: "From user upload", icon: "file"};
    if (layer.sourceOrigin === "runArtifact" || layer.group) return {label: "Result of a run", icon: "calculate"};
    if (layer.datasetKind === "annotation") {
        return {label: layer.collaborativeDrawing ? "Shared drawing" : "User drawing", icon: "edit-geometry"};
    }
    if (layer.sourceOrigin === "catalog" || layer.item) {
        return layer.isCustom ? {label: "Copied from catalog", icon: "add-view"} : {label: "From catalog", icon: "catalog"};
    }
    return null;
}

/**
 * Resolve one required stack element.
 *
 * @param {Document} documentContext Application document.
 * @param {string} selector Required selector.
 * @return {Element} Matching element.
 * @throws {Error} If the markup violates the stack view contract.
 */
function requireLayerStackElement(documentContext, selector) {
    const element = documentContext.querySelector(selector);
    if (element === null) {
        throw new Error(`Required map layer-stack element is missing: ${selector}`);
    }
    return element;
}

/**
 * @typedef {Object} LayerDetailsFocus Where to keep or restore focus for one details request.
 * @property {()=>HTMLElement|null} opener Find the initiating control even after a row redraw.
 * @property {boolean} keepFocus Keep focus on the layer name for continued keyboard navigation.
 */

/**
 * @typedef {Object} MapLayerStackViewHandlers
 * @property {(key: string) => void} onStyle Open one retained layer style editor.
 * @property {(key:string,opacity:number)=>void} onOpacity Set one copy's opacity from zero to one.
 * @property {(key: string) => void} [onEditFieldDisplay] Open the units and names editor for this layer.
 * @property {(key: string) => void} [onFilter] Open an adapter-supported filter editor.
 * @property {(key:string,report:(message:string,cancel:(()=>void)|null)=>void)=>void} onZoomFiltered Fit the map to this entry's matches and report progress at its button.
 * @property {(key: string) => void} [onCalculateFields] Open the vector field calculator through composition.
 * @property {(key: string) => void} [onEditGeometry] Open the selected layer's polygon editor.
 * @property {(key: string) => void} [onDownload] Download a vector layer or review raster download options.
 * @property {(key: string) => void} [onCalculate] Open raster summarization through composition.
 * @property {(key: string) => void} [onAddView] Add an independent view of the same source.
 * @property {(key: string) => void} onZoom Fit the map to one retained layer.
 * @property {(key: string) => void} onSourceInfo Open the source owner for a local result or upload.
 * @property {(layer: MapLayerStackSnapshot, focus: LayerDetailsFocus) => void} onInfo Show this copy's details from the specified control.
 * @property {(layer: MapLayerStackSnapshot) => void} [onShareLayer] Share this catalog view or drawing with another person's map.
 * @property {(id:string)=>void} [onGroupAction] Open the owner-supplied group action through composition.
 * @property {(key:string)=>MapLayerStackSnapshot[]|null} onCopyStyle Copy a style and return current targets, or null on failure.
 * @property {()=>MapLayerStackSnapshot[]} onExitStyleBrush Discard the copy and return ordinary layer rows.
 * @property {(key:string)=>Promise<boolean>} onPasteStyle Apply the copied appearance and report success.
 * @property {(key: string, visible: boolean) => void} onVisibility Change
 * map visibility.
 * @property {(key:string,included:boolean)=>void} onLegendInclusion Include a layer in the on-map legend.
 * @property {(visible: boolean) => void} onAllVisibility Show or hide every
 * retained layer.
 * @property {(key: string, targetIndex: number) => void} onReorder Move one
 * layer to a zero-based top-first position.
 * @property {(order:"name-ascending"|"name-descending"|"visible-first"|"layer-type")=>void} onSort Sort the drawing stack once.
 * @property {(key:string,name:string|null)=>void} onRename Set a layer's display name or pass null to restore its source name.
 * @property {(key: string) => void} onRemove Remove one retained layer.
 * @property {(keys:string[],focusKey:string)=>void} onRemoveLayers Remove the exact set with one Undo at the initiating row.
 * @property {(removal:LayerRemoval, options?:{focusRestoredLayer?:boolean})=>void} onUndoRemove Restore a removed view, optionally keeping focus with the calling control.
 * @property {(removal:LayerRemoval)=>void} onDismissRemoval Close this card and forget its Undo.
 *
 * @typedef {Object} LayerRemoval
 * @property {{key:string,label:string}} snapshot Identity and name of the removed card.
 * @property {string} [label] Counted description for one recoverable batch.
 * @property {boolean} [batch] Whether several rows share the same recovery card.
 * @property {number} cardIndex Position in the list including other removal cards.
 * @property {string|null} error Source owner's explanation when restoration can be retried.
 * @typedef {{key:string,row:HTMLLIElement,scrollTop:number,name:HTMLSpanElement,undo:HTMLButtonElement,undoLabel:HTMLSpanElement,dismiss:HTMLButtonElement,error:HTMLElement,
 * groupId:string|undefined,detailsExpanded:boolean,legendExpanded:boolean}} RemovalCard
 *
 * @typedef {Object} LayerActions
 * @property {HTMLDivElement} panel Commands for this layer.
 * @property {HTMLButtonElement} name Layer name button.
 * @property {HTMLButtonElement} more More actions button.
 * @property {boolean} expanded Whether the commands are visible.
 */

/** Own the map layer-list elements and their direct event listeners. */
export class MapLayerStackView {
    /** @type {{key:string, timer:ReturnType<typeof setTimeout>}|null} Latest confirmed addition during its brief highlight. */
    #addition = null;

    /**
     * Resolve the layer-stack markup and persistent map filter strip.
     *
     * @param {Document} [documentContext=globalThis.document] Application
     * document.
     * @param {Object} [options] Layer-list presentation options.
     * @param {(names:string[])=>{text:string,context:string}[]} [options.formatNames] Captions and shared headings in layer order, for display only.
     * @param {(layer: MapLayerStackSnapshot)=>void} [options.onCurrentLayerChange] Notify inspectors following the current copy without opening a tool.
     * @param {()=>void} [options.onCloseLayerDetails] Dismiss the visible layer visit and its source from the header.
     * @param {boolean} [options.allowRemoval=true] Offer additional views, removal and Undo.
     */
    constructor(documentContext = globalThis.document, {
        allowRemoval = true, onCurrentLayerChange, onCloseLayerDetails,
        formatNames = names => names.map(text => ({text, context: ""})),
    } = {}) {
        this.allowRemoval = allowRemoval;
        this.formatNames = formatNames;
        this.styleTarget = null;
        /** @type {LayerStyleBrush|null} Active until explicit dismissal, independent of target count. */
        this.styleBrush = null;
        this.onCurrentLayerChange = onCurrentLayerChange;
        /** @type {string|null} Current map copy, independent of the active renderer and inspector subjects. */
        this.currentLayerKey = null;
        /** @type {Set<string>} Listed copies chosen for removal, independent of inspection. */
        this.selectedKeys = new Set();
        /** @type {boolean} Only the default selection from a plain name click follows the current copy. */
        this.selectionFromActivation = false;
        /** @type {string|null} Last unmodified activation or explicitly toggled name. */
        this.selectionAnchor = null;
        this.removeSelected = documentContext.querySelector("#map-layers-remove");
        /** Remove the listed selection from the existing footer. @return {void} */
        this.onRemoveSelected = () => this.#removeSelection();
        if (this.removeSelected) {
            this.removeSelected.hidden = !allowRemoval;
            if (allowRemoval) this.removeSelected.addEventListener("click", this.onRemoveSelected);
        }
        this.search = documentContext.querySelector("#find-map-layer");
        this.visibleOnly = documentContext.querySelector("#visible-layers-only");
        this.filterRows = () => {
            this.list.style.minHeight = "";
            this.#filterRows();
        };
        this.toggleVisibleOnly = () => {
            this.visibleOnly.setAttribute("aria-pressed", String(this.visibleOnly.getAttribute("aria-pressed") !== "true"));
            this.filterRows();
        };
        this.search?.addEventListener("input", this.filterRows);
        this.visibleOnly?.addEventListener("click", this.toggleVisibleOnly);
        /** @type {Map<string,{row:HTMLElement,kind:HTMLElement,label:string,context?:HTMLElement}>} */
        this.layerRows = new Map();
        /** @type {string|null} Copy whose details or source are visible. */
        this.inspectedLayerKey = null;
        this.detailsToggle = /** @type {HTMLButtonElement} */ (requireLayerStackElement(documentContext, "#toggle-layer-details"));
        /** Toggle the current copy's details without making a removal selection. @return {void} */
        this.toggleLayerDetails = () => {
            if (this.inspectedLayerKey !== null) {
                onCloseLayerDetails?.();
                return;
            }
            const current = this.layers.find(layer => layer.key === this.currentLayerKey);
            if (!current) return;
            const listed = !this.layerRows.get(current.key).row.hidden;
            this.handlers?.onInfo(current, {opener: () => this.detailsToggle, keepFocus: listed});
            if (listed) this.#focusName(current.key);
        };
        this.detailsToggle.addEventListener("click", this.toggleLayerDetails);
        this.currentLegend = requireLayerStackElement(documentContext, "#current-layer-legend");
        this.legendTitle = requireLayerStackElement(documentContext, "#current-layer-title");
        this.expandKeys = requireLayerStackElement(documentContext, "#expand-layer-keys");
        /** Expand or collapse only the keys in the filtered list. @return {void} */
        this.toggleListedKeys = () => {
            const listed = this.#listedLegends();
            const expand = listed.some(state => !state.expanded);
            for (const {trigger} of listed) this.#toggleLegend(trigger.dataset.layerKey, expand, false);
            this.#syncKeysButton();
        };
        this.expandKeys.addEventListener("click", this.toggleListedKeys);
        this.showChosenKeys = false;
        this.legendStyle = requireLayerStackElement(documentContext, "#current-layer-style");
        this.legendOpacity = requireLayerStackElement(documentContext, "#current-layer-opacity");
        this.legendPercent = requireLayerStackElement(documentContext, "#current-layer-percent");
        /** Open the same editor as the current copy's swatch. @return {void} */
        this.editCurrentStyle = () => {
            if (!this.currentLegend.hidden && !this.legendStyle.hidden) this.handlers?.onStyle(this.currentLayerKey);
        };
        /** Apply a percentage through the layer owner's normal opacity update. @return {void} */
        this.editCurrentOpacity = () => {
            if (this.currentLegend.hidden || this.legendOpacity.disabled) return;
            this.handlers?.onOpacity(this.currentLayerKey, Number(this.legendOpacity.value) / 100);
        };
        this.legendStyle.addEventListener("click", this.editCurrentStyle);
        this.legendOpacity.addEventListener("input", this.editCurrentOpacity);
        /** @type {Map<string,string>} Persistent change labels supplied for published maps. */
        this.visitorLabels = new Map();
        /** @type {{key:string|null, counts:ReadonlyMap<string,string>}} Active target and retained per-copy selection labels. */
        this.lasso = {key:null, counts:new Map()};
        this.dataRemoval = requireLayerStackElement(documentContext, "#data-removal");
        this.dataUndo = this.dataRemoval.querySelector("button");
        this.dataUndo.title = "Undo within 4 seconds";
        this.dataUndo.addEventListener("click", () => {
            if (this.dataUndo.getAttribute("aria-disabled") !== "true") {
                this.handlers?.onUndoRemove(this.latestRemoval, {focusRestoredLayer: false});
            }
        });
        this.documentContext = documentContext;
        this.filterIndicators = documentContext.querySelector("#map-filter-indicators");
        /** @type {Map<string,{root:HTMLDivElement,label:HTMLElement,summary:HTMLSpanElement,edit:HTMLButtonElement}>} Stable filter controls in the persistent map toolbar. */
        this.filterStrips = new Map();
        this.root = requireLayerStackElement(
            documentContext,
            "#raster-layer-stack"
        );
        this.root.classList.toggle("can-remove-layers", allowRemoval);
        this.list = requireLayerStackElement(
            documentContext,
            "#raster-layer-list"
        );
        this.status = requireLayerStackElement(
            documentContext,
            "#raster-layer-stack-status"
        );
        this.layerCounts = ["#map-layer-counts", "#folded-layer-count"].map(
            selector => requireLayerStackElement(documentContext, selector)
        );
        this.visibilityControls = ["#map-layers", "#map-menu"].map(prefix => ({
            show: requireLayerStackElement(documentContext, `${prefix}-show-all`),
            hide: requireLayerStackElement(documentContext, `${prefix}-hide-all`),
        }));
        for (const {show, hide} of this.visibilityControls) {
            show.addEventListener("click", () => this.handlers?.onAllVisibility(true));
            hide.addEventListener("click", () => this.handlers?.onAllVisibility(false));
        }
        this.sort = requireLayerStackElement(documentContext, "#map-layers-sort");
        this.sortChoices = requireLayerStackElement(documentContext, "#map-layer-sort-choices");
        this.visibleCount = requireLayerStackElement(documentContext, "#map-layer-visible-count");
        for (const choice of this.sortChoices.querySelectorAll("button")) {
            choice.addEventListener("click", () => this.handlers?.onSort(choice.value));
        }
        const actionsMenu = requireLayerStackElement(documentContext, "#map-layer-actions-menu");
        actionsMenu.addEventListener("toggle", event => {
            if (event.newState === "open") {
                const firstAction = Array.from(actionsMenu.querySelectorAll("button:enabled")).find(button => button.checkVisibility());
                firstAction?.focus({preventScroll: true});
            }
        });
        /** @type {Map<LayerRemoval,RemovalCard>} Card shells in display order, detached from source controls. */
        this.removalCards = new Map();
        /** @type {RemovalCard|null} Disclosure state to restore when the source owner reattaches its layer. */
        this.restoringCard = null;
        this.scrollContainer = this.root.parentElement ?? this.list;
        /** @type {MapLayerStackViewHandlers|null} */
        this.handlers = null;
        /** @type {{key:string,sourceIndex:number,targetIndex:number,pointerId:number}|null} */
        this.pointerDrag = null;
        /** @type {{key:string,originIndex:number,setPickedUp:(pickedUp:boolean)=>void}|null} */
        this.keyboardDrag = null;
        /** @type {Map<string,{expanded:boolean,trigger:HTMLButtonElement,panel:HTMLDivElement,contents:HTMLDivElement,include:HTMLLabelElement,preview:HTMLSpanElement|null}>} Presentation-owned legend state and controls. */
        this.legends = new Map();
        /** @type {Map<string,LayerActions>} Commands and disclosure state for each retained layer. */
        this.details = new Map();
        /** @type {{key:string,form:HTMLFormElement,input:HTMLTextAreaElement,error:HTMLParagraphElement,updatePreview:()=>void}|null} Draft and selection preview retained across row refreshes. */
        this.renameEditor = null;
        this.layers = [];
        this.activeKey = null;
        /** @type {HTMLElement|null} Currently visible action explanation. */
        this.actionTooltip = null;
        /** @type {ReturnType<typeof setTimeout>|null} Pending hover explanation. */
        this.actionTooltipTimer = null;
        /** @type {ReturnType<typeof setTimeout>|null} Pending pointer-leave dismissal. */
        this.actionTooltipHideTimer = null;
        /** @type {(event:KeyboardEvent)=>void} Dismiss an action explanation before workspace Escape handling. */
        this.onTooltipKeydown = event => {
            if (event.key !== "Escape" || this.actionTooltip === null && this.actionTooltipTimer === null) return;
            this.#hideActionTooltip();
            event.preventDefault();
            event.stopImmediatePropagation();
        };
        /** @type {(event:Event)=>void} Hide displaced tooltips and release space as the user scrolls above a dismissed card. */
        this.onDocumentScroll = event => {
            this.#hideActionTooltip();
            if (event.target !== this.scrollContainer || !this.list.style.minHeight) return;
            const {scrollTop, scrollHeight, clientHeight} = this.scrollContainer;
            const spareHeight = scrollHeight - clientHeight - scrollTop;
            if (scrollTop === 0) this.list.style.minHeight = "";
            else if (spareHeight >= 1) {
                this.list.style.minHeight = `${Math.max(0, parseFloat(this.list.style.minHeight) - spareHeight)}px`;
            }
        };
        /** @type {()=>void} Dismiss explanations when their viewport geometry changes. */
        this.onTooltipResize = () => this.#hideActionTooltip();
        /** @type {(event:PointerEvent)=>void} Dismiss an explanation when another control is pressed. */
        this.onTooltipPointerdown = event => {
            if (!this.actionTooltip?.contains(event.target)) this.#hideActionTooltip();
        };
        documentContext.addEventListener("keydown", this.onTooltipKeydown, true);
        documentContext.addEventListener("scroll", this.onDocumentScroll, true);
        documentContext.addEventListener("pointerdown", this.onTooltipPointerdown);
        documentContext.defaultView?.addEventListener("resize", this.onTooltipResize);
    }

    /** Check whether the original Undo still owns focus after async restoration.
     * @param {LayerRemoval} removal Pending removal command.
     * @return {boolean} Whether its card can hand focus to the restored name.
     */
    hasRemovalFocus(removal) {
        return this.removalCards.get(removal)?.row.contains(this.documentContext.activeElement) ?? false;
    }

    /**
     * Keep each removed layer's card in place and update its Undo, dismissal and retry controls.
     * @param {LayerRemoval[]} removals Outstanding removals in top-first card order.
     * @param {LayerRemoval|null} restoring Card currently being restored through its source owner.
     * @param {LayerRemoval|undefined} latest Most recently removed layer available to Undo from Add data.
     * @return {void}
     */
    showRemovals(removals, restoring, latest) {
        if (!this.allowRemoval) return;
        this.latestRemoval = latest;
        if (!latest && this.documentContext.activeElement === this.dataUndo) {
            this.documentContext.querySelector("#toggle-catalog-workspace").focus({preventScroll: true});
        }
        this.dataRemoval.hidden = !latest;
        if (latest) {
            const label = latest.label ?? latest.snapshot.label;
            this.dataRemoval.querySelector("span").textContent = latest.error ?? (latest === restoring
                ? `Restoring ${label}…` : `Removed ${label} · Undo within 4 seconds`);
            this.dataUndo.setAttribute("aria-label", `Undo removal of ${label}`);
            this.dataUndo.setAttribute("aria-disabled", String(restoring !== null));
        }
        const cards = new Map();
        for (const removal of removals) {
            const card = this.removalCards.get(removal) ?? this.#createRemovalCard(removal);
            cards.set(removal, card);
            if (removal.label && card.name.textContent !== removal.label) {
                card.name.textContent = card.name.title = removal.label;
                card.row.setAttribute("aria-label", `${removal.label} removed from map`);
                card.undo.setAttribute("aria-label", `Undo removal of ${removal.label}`);
                card.dismiss.setAttribute("aria-label", `Dismiss Undo for ${removal.label}`);
            }
            if (restoring && this.documentContext.activeElement === card.undo) card.dismiss.focus({ preventScroll: true });
            card.undo.disabled = restoring !== null;
            card.undoLabel.textContent = removal === restoring ? "Restoring…" : removal.batch ? "Undo (4 s)" : "Undo";
            card.error.textContent = removal.error === null ? "" : `Could not restore: ${removal.error}`;
            card.error.hidden = removal.error === null;
        }
        for (const [removal, card] of this.removalCards) {
            if (cards.has(removal)) continue;
            const rows = [...this.list.children];
            const index = rows.indexOf(card.row);
            const next = rows.slice(index + 1).find(row => !row.hidden);
            const neighbor = next ?? rows.slice(0, index).reverse().find(row => !row.hidden);
            const transferFocus = card.row.contains(this.documentContext.activeElement);
            const {scrollTop, scrollHeight, clientHeight} = this.scrollContainer;
            // At the bottom, let the next row move up without the browser clamping scrollTop.
            if (next && scrollTop > 0) {
                const spareHeight = scrollHeight - clientHeight - scrollTop;
                if (spareHeight < card.row.getBoundingClientRect().height) {
                    this.list.style.minHeight = `${Math.ceil(this.list.getBoundingClientRect().height - spareHeight)}px`;
                }
            } else if (!next) this.list.style.minHeight = "";
            card.row.remove();
            if (next && scrollTop > 0) this.scrollContainer.scrollTop = scrollTop;
            if (transferFocus) {
                if (restoring === removal && removal.batch) this.scrollContainer.scrollTop = card.scrollTop;
                const target = neighbor?.querySelector('[data-layer-action="name"]') ??
                    neighbor?.querySelector('[data-layer-action="reorder"], [data-layer-action="dismiss-removal"]') ??
                    this.documentContext.querySelector("#map-layers-heading") ?? this.status;
                target.focus({ preventScroll: true });
            }
        }
        this.removalCards = cards;
        this.restoringCard = cards.get(restoring) ?? null;
        this.root.hidden = this.list.children.length === 0;
    }

    /**
     * Show Undo beside a dismiss × at the original remove button's position.
     * Keep the row height and vertical offset, including space used by a group heading.
     * A pointer can dismiss in place. Keyboard removal focuses Undo.
     * @param {LayerRemoval} removal Source snapshot and list slot for this Undo offer.
     * @return {RemovalCard} Stable DOM controls and the original disclosure state.
     */
    #createRemovalCard(removal) {
        const { key } = removal.snapshot;
        const label = removal.label ?? removal.snapshot.label;
        const row = [...this.list.children].find(child => child.dataset.layerKey === key) ??
            this.documentContext.createElement("li");
        const bounds = row.getBoundingClientRect();
        // Keep the viewport from clamping upwards when several bottom rows become one card.
        const {scrollTop, clientHeight} = this.scrollContainer;
        if (scrollTop > 0 && removal.batch) {
            this.list.style.minHeight = `${Math.ceil(scrollTop + clientHeight)}px`;
        }
        const removeButton = row.querySelector('[data-layer-action="remove"]');
        const removeButtonTop = removeButton ? removeButton.getBoundingClientRect().top - bounds.top : 0;
        const focusDismiss = removeButton?.matches(":focus:not(:focus-visible)");
        const hadFocus = row.contains(this.documentContext.activeElement) ||
            (this.removeSelected && this.documentContext.activeElement === this.removeSelected);
        if (bounds.height > 0) row.style.height = `${bounds.height}px`;
        row.style.paddingBlockStart = `${removeButtonTop}px`;
        row.className = "raster-layer-row map-layer-removal";
        delete row.dataset.layerKey;
        delete row.dataset.layerIndex;
        row.setAttribute("aria-label", `${label} removed from map`);
        const message = this.documentContext.createElement("div");
        message.className = "map-layer-identity";
        const name = this.documentContext.createElement("span");
        name.className = "raster-layer-name";
        name.textContent = name.title = label;
        const status = this.documentContext.createElement("span");
        status.className = "map-layer-kind";
        status.textContent = "Removed from map · 4 seconds to undo";
        const error = this.documentContext.createElement("p");
        error.className = "raster-layer-error";
        error.setAttribute("role", "alert");
        message.append(name, status, error);
        const undo = this.#button("", `Undo removal of ${label}`, key, "undo-removal",
            () => this.handlers?.onUndoRemove(removal));
        undo.title = "Undo within 4 seconds";
        const undoLabel = this.documentContext.createElement("span");
        undo.append(undoLabel);
        const dismiss = this.#button("×", `Dismiss Undo for ${label}`, key, "dismiss-removal",
            () => this.handlers?.onDismissRemoval(removal));
        row.replaceChildren(message, undo, dismiss);
        if (hadFocus) (focusDismiss ? dismiss : undo).focus({ preventScroll: true });
        return { key, row, scrollTop, name, undo, undoLabel, dismiss, error, groupId: this.layers.find(layer => layer.key === key)?.group?.id,
            detailsExpanded: this.details.get(key)?.expanded ?? false, legendExpanded: this.legends.get(key)?.expanded ?? false };
    }

    /**
     * Retain the complete interaction contract.
     *
     * @param {MapLayerStackViewHandlers} handlers Stack intent handlers.
     * @return {void}
     * @throws {Error} If handlers are already bound.
     */
    bind(handlers) {
        if (this.handlers !== null) {
            throw new Error("Map layer-stack view is already bound");
        }
        this.handlers = handlers;
    }

    /**
     * Stop forwarding intent after viewer destruction.
     *
     * @return {void}
     */
    unbind() {
        this.expandKeys.removeEventListener("click", this.toggleListedKeys);
        this.legendStyle.removeEventListener("click", this.editCurrentStyle);
        this.legendOpacity.removeEventListener("input", this.editCurrentOpacity);
        this.detailsToggle.removeEventListener("click", this.toggleLayerDetails);
        this.search?.removeEventListener("input", this.filterRows);
        this.removeSelected?.removeEventListener("click", this.onRemoveSelected);
        this.visibleOnly?.removeEventListener("click", this.toggleVisibleOnly);
        this.styleBrush?.destroy();
        this.styleBrush = null;
        this.#hideActionTooltip();
        this.documentContext.removeEventListener("keydown", this.onTooltipKeydown, true);
        this.documentContext.removeEventListener("scroll", this.onDocumentScroll, true);
        this.documentContext.removeEventListener("pointerdown", this.onTooltipPointerdown);
        this.documentContext.defaultView?.removeEventListener("resize", this.onTooltipResize);
        this.pointerDrag = null;
        this.keyboardDrag = null;
        this.handlers = null;
        this.legends.clear();
        this.details.clear();
        this.removalCards.clear();
        this.restoringCard = null;
        this.renameEditor?.form.hidePopover();
        this.renameEditor = null;
    }

    /**
     * Render rows while keeping the visible portion of an unchanged layer order stationary.
     * Restore control focus without scrolling during refreshes and visibility changes;
     * explicit focus after reordering or removal may still bring its target into view.
     * Details and legends retain expansion; focus returns to the visible legend control when
     * its Legend button has been replaced by the full graphic.
     * Keep the active brush target stationary and focusable even when a paste is unavailable.
     * After replacing the entire stack, use its active layer when it matches the filter.
     *
     * @param {MapLayerStackSnapshot[]} layers Owner-supplied layer snapshots and retained controls.
     * @param {string|null} activeKey Active layer key.
     * @param {{key:string,action:string}|null} [requestedFocus=null] Optional
     * focus target after a layer action, such as toggling visibility, reordering or removal.
     * @param {string|null} [opacityKey=null] Existing layer whose opacity alone changed;
     * update its graphics without replacing rows, controls, or disclosure state.
     * @return {void}
     */
    render(layers, activeKey, requestedFocus = null, opacityKey = null) {
        if (opacityKey !== null) {
            this.layers = layers;
            this.#updateOpacity(layers.find(layer => layer.key === opacityKey));
            if (opacityKey === this.currentLayerKey) this.#showCurrentLegend();
            return;
        }
        this.#hideActionTooltip();
        if (this.#addition && !layers.some(layer => layer.key === this.#addition.key)) this.#clearAddition();
        this.layerRows.clear();
        const preserveViewport = (requestedFocus === null || ["visibility", "style-target", "name"].includes(requestedFocus.action)) &&
            layers.length === this.layers.length &&
            layers.every((layer, index) => layer.key === this.layers[index].key);
        const scrollTop = this.scrollContainer.scrollTop;
        const viewportTop = this.scrollContainer.getBoundingClientRect().top;
        const anchor = preserveViewport ? [...this.list.children].find(row =>
            row.dataset.layerKey && row.getBoundingClientRect().bottom > viewportTop
        ) : null;
        const anchorTop = anchor?.getBoundingClientRect().top;
        const retainedKeys = new Set(layers.map(layer => layer.key));
        if (this.currentLayerKey !== null && !retainedKeys.has(this.currentLayerKey)) {
            const previous = this.layers.findIndex(layer => layer.key === this.currentLayerKey);
            const listed = new Set(layers.filter(layer => this.#matchesList(layer)).map(layer => layer.key));
            const nearest = [...this.layers.slice(previous + 1), ...this.layers.slice(0, previous).reverse()];
            this.currentLayerKey = nearest.find(layer => listed.has(layer.key))?.key ?? (listed.has(activeKey) ? activeKey : null);
        } else if (this.currentLayerKey === null && !this.layers.length) {
            this.currentLayerKey = activeKey;
        }
        this.layers = layers;
        this.activeKey = activeKey;
        if (this.renameEditor && !retainedKeys.has(this.renameEditor.key)) this.renameEditor = null;
        for (const key of this.legends.keys()) {
            if (!retainedKeys.has(key)) this.legends.delete(key);
        }
        for (const key of this.details.keys()) {
            if (!retainedKeys.has(key)) this.details.delete(key);
        }
        this.#syncDetailsToggle();
        this.#renderVisibilityActions(layers);
        this.sort.disabled = layers.length < 2;
        this.sortChoices.disabled = this.sort.disabled;
        this.#renderCounts(layers);
        this.#renderFilters(layers);
        if (
            this.keyboardDrag !== null &&
            !layers.some((layer) => layer.key === this.keyboardDrag.key)
        ) {
            this.keyboardDrag = null;
        }
        const focusedControl = this.documentContext.activeElement;
        const retainRemovalFocus = [...this.removalCards.values()].some(card => card.row.contains(focusedControl));
        const retainLocalFocus = !requestedFocus && (this.renameEditor?.form.contains(focusedControl) || layers.some(layer => layer.controls?.contains(focusedControl) || layer.primaryControl?.contains(focusedControl) || layer.detailsControl === focusedControl));
        const retainedFocus = requestedFocus ?? this.#readFocusedAction();
        const focusTargets = new Map();
        const names = new Set(), repeated = new Set();
        for (const {label} of layers) {
            if (names.has(label)) repeated.add(label);
            names.add(label);
        }
        const captions = this.formatNames(layers.map(layer => layer.label));
        const rows = layers.map((layer, index) => this.#buildRow(
            layer,
            index,
            layers.length,
            activeKey,
            focusTargets,
            repeated.has(layer.label), layer.group ? layer.label : captions[index].text
        ));
        rows.forEach((row, index) => {
            const layer = layers[index], caption = captions[index];
            if (layer.group || !caption.context) return;
            const heading = this.documentContext.createElement("strong");
            heading.className = "map-layer-context";
            heading.textContent = caption.context;
            row.prepend(heading);
            this.layerRows.get(layer.key).context = heading;
        });
        this.#showCurrentLegend();
        const display = rows.map((row, index) => ({ row, layer: layers[index], groupId: layers[index].group?.id }));
        for (const [removal, card] of this.removalCards) {
            display.splice(removal.cardIndex, 0, { row: card.row, layer: null, groupId: card.groupId });
        }
        display.forEach(({ row, layer }, index) => {
            if (!layer?.group || display[index - 1]?.groupId === layer.group.id) return;
            const heading = this.documentContext.createElement("strong");
            heading.className = "map-layer-group-heading";
            const name = this.documentContext.createElement("span");
            name.className = "map-layer-group-name";
            name.textContent = layer.group.label; name.title = layer.group.label;
            name.tabIndex = 0;
            name.dataset.layerKey = layer.key; name.dataset.layerAction = "group-name";
            this.#rememberFocusTarget(focusTargets, name);
            heading.inert = Boolean(this.styleBrush);
            heading.append(name);
            if (layer.group.actionLabel && this.allowRemoval) {
                const action = this.#button(layer.group.actionLabel, `${layer.group.actionLabel}: ${layer.group.label}`,
                    layer.key, "group-action", () => this.handlers?.onGroupAction(layer.group.id), focusTargets);
                heading.append(action);
            }
            row.classList.add("has-group-heading");
            row.prepend(heading);
        });
        this.list.replaceChildren(...display.map(card => card.row));
        this.#filterRows();
        // Moving the form into a rebuilt row closes its native popover.
        this.renameEditor?.form.showPopover();
        this.setLassoTarget(this.lasso.key, this.lasso.counts);
        this.root.hidden = display.length === 0;
        if (preserveViewport) {
            const replacement = rows.find(row => row.dataset.layerKey === anchor?.dataset.layerKey);
            if (replacement) {
                const offset = replacement.getBoundingClientRect().top - anchorTop;
                this.scrollContainer.scrollTop += offset;
            } else {
                this.scrollContainer.scrollTop = scrollTop;
            }
        }
        for (const [key, details] of this.details) {
            if (details.expanded) this.#toggleDetails(key, !this.layerRows.get(key).row.hidden);
        }
        if (retainRemovalFocus && !requestedFocus) {
            focusedControl.focus({ preventScroll: true });
            if (!preserveViewport && !this.restoringCard) focusedControl.scrollIntoView?.({block: "nearest"});
        } else if (retainLocalFocus) focusedControl.focus({ preventScroll: true });
        else if (retainedFocus !== null) {
            const action = this.styleBrush ? "style-target" : requestedFocus?.action === "remove" ? "name" : retainedFocus.action;
            let focusTarget = focusTargets.get(`${retainedFocus.key}\u0000${action}`);
            if (!focusTarget || focusTarget.disabled) {
                focusTarget = focusTargets.get(
                    `${retainedFocus.key}\u0000style`
                ) ?? focusTargets.get(`${retainedFocus.key}\u0000visibility`);
            }
            if (focusTarget === undefined && layers.length === 0) {
                focusTarget = this.documentContext.querySelector("#map-layers-heading") ?? this.status;
            }
            const legend = this.legends.get(retainedFocus.key);
            if (legend?.panel.contains(focusTarget)) this.#toggleLegend(retainedFocus.key, true, false);
            const details = this.details.get(retainedFocus.key);
            if (details?.panel.contains(focusTarget)) this.#toggleDetails(retainedFocus.key, true);
            focusTarget?.focus({ preventScroll: preserveViewport || retainedFocus.action === "remove" });
            if (requestedFocus?.action === "remove") focusTarget?.scrollIntoView?.({block: "nearest"});
        }
        this.styleBrush?.refresh();
    }

    /**
     * Show how many layers are visible and keep focus on the available action in the same toolbar or menu.
     *
     * @param {Array<{visible:boolean}>} layers Current retained-layer snapshots.
     * @return {void}
     */
    #renderVisibilityActions(layers) {
        const focused = this.documentContext.activeElement;
        const visibleCount = layers.filter(layer => layer.visible).length;
        this.visibleCount.textContent = `${visibleCount} of ${layers.length} visible`;
        for (const {show, hide} of this.visibilityControls) {
            show.disabled = visibleCount === layers.length;
            hide.disabled = visibleCount === 0;
            if (focused === show && show.disabled && !hide.disabled) hide.focus();
            if (focused === hide && hide.disabled && !show.disabled) show.focus();
        }
    }

    /**
     * Show an error or keyboard instruction below the layer list. Pass an empty string to clear it.
     *
     * @param {string} message Visible feedback, also announced to screen readers.
     * @param {{reveal?: boolean}} [options] Scroll the message into view for an offscreen result.
     * @return {void}
     */
    setStatus(message, {reveal = false} = {}) {
        this.status.classList.remove("visually-hidden");
        this.status.textContent = message;
        if (reveal) this.status.scrollIntoView({block: "nearest"});
    }

    /**
     * Count every retained layer, including hidden layers, in both panel headings.
     *
     * @param {Array<{datasetKind:"raster"|"vector"|"annotation", visible:boolean}>} layers Current layer
     * presentation snapshots supplied by their owning adapters.
     * @return {void}
     */
    #renderCounts(layers) {
        const visible = this.documentContext.querySelector("#visible-layer-count");
        if (visible) visible.textContent = layers.filter(layer => layer.visible).length + " visible";
        for (const count of this.layerCounts) {
            count.textContent = String(layers.length);
            count.title = `${layers.length} map layer${layers.length === 1 ? "" : "s"}`;
        }
    }

    /**
     * Show each visible layer's active filter with actions to edit it and fit its matches.
     * Retain both buttons across count updates and reordering to preserve keyboard focus.
     * @param {MapLayerStackSnapshot[]} layers Neutral retained-layer presentation snapshots.
     * @return {void}
     */
    #renderFilters(layers) {
        const container = this.filterIndicators;
        if (!container) return;
        const active = layers.filter((layer) => layer.visible && layer.filterActive);
        const activeKeys = new Set(active.map(layer => layer.key));
        for (const [key, strip] of this.filterStrips) {
            if (!activeKeys.has(key)) { strip.root.remove(); this.filterStrips.delete(key); }
        }
        active.forEach((layer, index) => {
            let strip = this.filterStrips.get(layer.key);
            if (!strip) {
                const root = this.documentContext.createElement("div");
                root.className = "map-filter-indicator";
                const information = this.documentContext.createElement("div");
                information.className = "map-filter-information";
                const label = this.documentContext.createElement("strong");
                label.className = "map-filter-layer";
                label.id = `map-filter-layer-${encodeURIComponent(layer.key)}`;
                const summary = this.documentContext.createElement("span");
                summary.className = "map-filter-summary";
                const status = this.documentContext.createElement("span");
                status.className = "map-filter-zoom-status";
                status.setAttribute("role", "status");
                information.append(label, summary, status);
                const actions = this.documentContext.createElement("div");
                actions.className = "map-filter-actions";
                const edit = this.documentContext.createElement("button");
                edit.type = "button";
                edit.className = "analysis-panel-action map-filter-edit";
                edit.textContent = "Edit filter";
                edit.addEventListener("click", () => this.handlers?.onFilter?.(layer.key));
                const zoom = this.documentContext.createElement("button");
                zoom.type = "button";
                zoom.className = "analysis-panel-action map-filter-zoom";
                zoom.textContent = "Zoom to filtered features";
                zoom.id = `map-filter-zoom-${encodeURIComponent(layer.key)}`;
                zoom.setAttribute("aria-labelledby", `${zoom.id} ${label.id}`);
                zoom.setAttribute("aria-controls", "map");
                let cancelZoom = null;
                zoom.addEventListener("click", () => {
                    if (cancelZoom) { cancelZoom(); return; }
                    this.handlers?.onZoomFiltered?.(layer.key, (message, cancel) => {
                        cancelZoom = cancel;
                        zoom.textContent = cancel ? "Cancel zoom" : "Zoom to filtered features";
                        status.textContent = message;
                    });
                });
                actions.append(edit, zoom);
                root.append(information, actions);
                strip = {root, label, summary, edit};
                this.filterStrips.set(layer.key, strip);
            }
            strip.label.textContent = layer.label;
            strip.summary.textContent = layer.filterStatus ?? "";
            strip.edit.setAttribute("aria-label", `Edit filter for ${layer.label}`);
            strip.edit.title = `Edit filter for ${layer.label}. Counts cover the whole layer.`;
            if (container.children[index] !== strip.root) {
                const focused = this.documentContext.activeElement;
                const restoreFocus = strip.root.contains(focused);
                container.insertBefore(strip.root, container.children[index] ?? null);
                if (restoreFocus) focused.focus({preventScroll: true});
            }
        });
        container.hidden = active.length === 0;
    }

    /**
     * Announce a successful state change without retaining visible text.
     *
     * @param {string} message Polite assistive-technology announcement.
     * @return {void}
     */
    announceStatus(message) {
        this.status.classList.add("visually-hidden");
        this.status.textContent = message;
    }

    /**
     * Construct a compact Catalog or Custom layer row in the existing drawing order.
     * Keep the rename control or its active text field beside the layer's other
     * actions, preserving owner controls and each action's focus identity.
     *
     * @param {MapLayerStackSnapshot} layer Layer presentation snapshot.
     * @param {number} index Top-first row index.
     * @param {number} layerCount Total retained layers.
     * @param {string|null} activeKey Active layer key.
     * @param {Map<string,Element>} focusTargets Rendered focus targets.
     * @param {boolean} duplicateName Include the position for layers that share a display name.
     * @param {string} caption Distinguishing words for the narrow name column.
     * @return {HTMLLIElement} Complete accessible row.
     */
    #buildRow(
        layer,
        index,
        layerCount,
        activeKey,
        focusTargets,
        duplicateName,
        caption
    ) {
        const typeLabel = layer.datasetKind === "annotation" ? "Polygons" :
            layer.typeLabel ?? ({ raster: "Raster", vector: "Vector" }[layer.datasetKind] ?? "Layer");
        const accessibleName = duplicateName ? `${layer.label} (layer ${index + 1})` : layer.label;
        const row = this.documentContext.createElement("li");
        row.className = "raster-layer-row";
        row.classList.toggle("has-layer-group", Boolean(layer.group));
        row.dataset.layerKey = layer.key;
        row.dataset.layerIndex = String(index);
        row.classList.toggle("is-hidden", !layer.visible);
        row.classList.toggle("is-current", this.currentLayerKey === layer.key);
        if (layer.key === this.inspectedLayerKey) this.#markInspected(row);
        row.classList.toggle("is-just-added", !this.styleBrush && this.#addition?.key === layer.key);
        row.setAttribute("aria-label", accessibleName);
        const reorder = this.#buildReorderHandle(
            layer,
            index,
            layerCount,
            accessibleName,
            row,
            focusTargets
        );
        const visibility = this.documentContext.createElement("input");
        visibility.type = "checkbox";
        visibility.className = "layer-eye";
        visibility.checked = layer.visible;
        visibility.dataset.layerKey = layer.key;
        visibility.dataset.layerAction = "visibility";
        visibility.setAttribute("aria-label", `${accessibleName} visible`);
        visibility.title = `${layer.visible ? "Hide" : "Show"} ${layer.label} on the map`;
        visibility.addEventListener("change", () => this.handlers?.onVisibility(layer.key, visibility.checked));
        this.#rememberFocusTarget(focusTargets, visibility);
        const details = this.#buildDetails(layer, focusTargets, accessibleName);
        if (caption !== layer.label) {
            details.name.textContent = caption;
            details.name.title = accessibleName;
        }
        const title = this.documentContext.createElement("div");
        title.className = "map-layer-title";
        title.append(details.name);
        const metadata = this.documentContext.createElement("span");
        metadata.className = "map-layer-metadata";
        const kind = this.documentContext.createElement("span");
        kind.className = "map-layer-kind";
        kind.textContent = typeLabel;
        kind.classList.toggle("is-private-pin", layer.sourceOrigin === "privatePin");
        metadata.append(kind);
        const origin = describeLayerSource(layer);
        if (origin) {
            const sourceLabel = this.documentContext.createElement("span");
            sourceLabel.className = "map-layer-source";
            sourceLabel.textContent = origin.label;
            sourceLabel.prepend(createLayerActionIcon(this.documentContext, origin.icon));
            metadata.append(sourceLabel);
        }
        visibility.setAttribute("aria-description", origin ? `${typeLabel} · ${origin.label}` : typeLabel);
        const canRename = layer.item !== null || Boolean(layer.sourceName);
        if (this.renameEditor?.key === layer.key) {
            this.renameEditor.updatePreview();
            title.replaceChildren(this.renameEditor.form);
            this.#rememberFocusTarget(focusTargets, this.renameEditor.input);
        } else if (canRename) {
            const pencil = this.#button("", `Rename ${accessibleName}`, layer.key, "rename",
                () => this.#openRenameEditor(layer), focusTargets);
            pencil.title = "Rename layer";
            title.append(pencil);
        }
        if (layer.roleBadge !== null && layer.roleBadge !== undefined) {
            const roleBadge = this.documentContext.createElement("span");
            roleBadge.className = "map-layer-role-badge";
            roleBadge.textContent = layer.roleBadge.label;
            roleBadge.title = layer.roleBadge.description;
            roleBadge.setAttribute("aria-label", layer.roleBadge.description);
            title.append(roleBadge);
        }
        const layerActions = details.panel;
        const subject = this.documentContext.createElement("header");
        subject.textContent = accessibleName;
        const source = this.documentContext.createElement("small");
        source.textContent = visibility.getAttribute("aria-description");
        subject.append(source);
        layerActions.append(subject);
        const stylePreview = this.buildLegendKey(layer.legend, layer.effectiveOpacity ?? layer.opacity);
        const zoom = this.#button("", `Zoom to ${accessibleName}`, layer.key, "zoom",
            () => this.handlers?.onZoom(layer.key), focusTargets);
        const informationLabel = "Layer details";
        layerActions.append(this.#button(informationLabel, `${informationLabel} for ${accessibleName}`,
            layer.key, "info", () => {
                this.#toggleDetails(layer.key, false);
                this.handlers?.onInfo(layer, {opener: () => this.details.get(layer.key)?.more ?? null, keepFocus: false});
            }, focusTargets));
        if (this.handlers?.onShareLayer && (layer.item || layer.sourceOrigin === "catalog" || layer.datasetKind === "annotation")) {
            const share = this.#button("Share layer link", `Share layer link for ${layer.label}`,
                layer.key, "share", () => this.handlers.onShareLayer(layer), focusTargets);
            if (layer.datasetKind === "annotation") {
                share.title = "Anyone with the link can read all saved polygons, including hidden ones. " +
                    (layer.collaborativeDrawing ? "They can join and edit their own polygons." : "Only the creating browser can edit this drawing.");
                share.setAttribute("aria-description", share.title);
            }
            layerActions.append(share);
        }
        if (layer.item === null && layer.canInfo && !layer.detailsControl) {
            const sourceLabel = layer.sourceOrigin === "upload" ? "Manage upload" :
                layer.sourceOrigin === "runArtifact" || layer.group ? "View run" : "Dataset details";
            layerActions.append(this.#button(sourceLabel, `${sourceLabel} for ${layer.label}`,
                layer.key, "source-info", () => this.handlers?.onSourceInfo(layer.key), focusTargets));
        }
        if (canRename) {
            layerActions.append(this.#button("Rename layer", `Rename layer: ${accessibleName}`, layer.key, "menu-rename",
                () => this.#openRenameEditor(layer), focusTargets, "rename"));
            if (layer.customName) {
                layerActions.append(this.#button("Restore original name", `Restore original name: ${layer.sourceName}`,
                    layer.key, "reset-name", () => {
                        if (this.renameEditor?.key === layer.key) this.renameEditor = null;
                        this.#toggleDetails(layer.key, false);
                        this.handlers?.onRename(layer.key, null);
                    }, focusTargets));
            }
        }
        const legend = this.#buildLegend(layer, focusTargets, stylePreview);
        const filter = layer.canFilter ? this.#button(
            "Filter", `Filter ${accessibleName}${layer.filterActive ? ", edit active filter" : ""}`,
            layer.key, "filter", () => this.handlers?.onFilter?.(layer.key), focusTargets,
        ) : null;
        if (filter) {
            filter.classList.add("map-layer-filter-action");
            filter.classList.toggle("has-active-filter", Boolean(layer.filterActive));
        }
        if (layer.detailsControl) {
            this.#decorateOwnerCommand(layer.detailsControl);
            layerActions.append(layer.detailsControl);
        }
        if (filter) layerActions.append(filter);
        if (layer.canEditFieldDisplay && layer.styleEditingEnabled !== false) {
            const edit = this.#button("Edit units and field names", `Edit units and field names for ${accessibleName}`,
                layer.key, "edit-field-display", () => this.handlers?.onEditFieldDisplay?.(layer.key), focusTargets);
            edit.setAttribute("aria-haspopup", "dialog");
            layerActions.append(edit);
        }
        const vector = layer.datasetKind === "vector";
        if (vector || layer.capabilities?.calculations) {
            const filteredLabel = vector && layer.filterActive ? "Download whole layer" : null;
            const label = layer.downloading ? "Downloading…" : filteredLabel ?? "Download";
            const name = filteredLabel ?? (vector ? "Download vector" : "Download raster");
            const download = this.#button(
                label, `${name}: ${accessibleName}`, layer.key,
                "download", () => {
                    if (layer.downloading) return;
                    if (!vector) this.#toggleDetails(layer.key, false);
                    this.handlers?.onDownload?.(layer.key);
                }, focusTargets,
            );
            if (vector) {
                download.setAttribute("aria-busy", String(Boolean(layer.downloading)));
                download.setAttribute("aria-disabled", String(Boolean(layer.downloading)));
            } else {
                download.setAttribute("aria-haspopup", "dialog");
                download.setAttribute("aria-expanded", "false");
            }
            layerActions.append(download);
        }
        if (this.allowRemoval && layer.canAddView) {
            const actionLabel = "Duplicate layer";
            const addView = this.#button(
                layer.addingView ? "Duplicating…" : actionLabel,
                `${actionLabel}: ${accessibleName}`, layer.key, "add-view",
                () => {
                    this.#toggleDetails(layer.key, false);
                    this.handlers?.onAddView(layer.key);
                }, focusTargets,
            );
            addView.disabled = layer.addingView === true;
            layerActions.append(addView);
        }
        if (this.allowRemoval && layer.canEditGeometry) {
            layerActions.append(this.#button(
                "Edit geometry", `Edit geometry: ${accessibleName}`, layer.key,
                "edit-geometry", () => this.handlers?.onEditGeometry?.(layer.key), focusTargets,
            ));
        }
        if (this.allowRemoval && layer.datasetKind === "vector") {
            const enabled = layer.isCustom && layer.canCalculateFields;
            const help = !layer.isCustom ? "Duplicate this layer to calculate fields."
                : enabled ? "Field calculator" : "Field calculator is unavailable for this vector.";
            const calculator = this.#button(
                "Field calculator", `Field calculator for ${layer.label}`, layer.key, "field-calculator",
                () => {
                    if (enabled) {
                        this.#hideActionTooltip();
                        this.handlers?.onCalculateFields?.(layer.key);
                    }
                }, focusTargets,
            );
            calculator.setAttribute("aria-disabled", String(!enabled));
            layerActions.append(calculator, this.#buildActionTooltip(calculator, help, 100));
        }
        layerActions.append(
            ...(layer.capabilities?.calculations ? [this.#button(
                "Statistics for visible rasters",
                "Statistics for visible rasters — " + accessibleName + " menu", layer.key,
                "calculate", () => {
                    this.#toggleDetails(layer.key, false);
                    this.handlers?.onCalculate?.(layer.key);
                }, focusTargets,
            )] : []),
        );
        if (legend) {
            title.prepend(legend.trigger);
            layerActions.append(legend.include);
        }
        if (layer.primaryControl) {
            for (const button of layer.primaryControl.querySelectorAll("[data-layer-command-icon]")) {
                this.#decorateOwnerCommand(button);
            }
            details.panel.append(layer.primaryControl);
        }
        row.append(reorder, visibility, zoom, title);
        if (layer.styleEditingEnabled !== false) {
            this.#appendStyleActions(layer, accessibleName, stylePreview, focusTargets, row, details.panel);
        } else if (stylePreview) {
            row.append(stylePreview);
        }
        row.append(details.more);
        if (layer.controls) details.panel.append(layer.controls);
        if (this.allowRemoval) {
            /** Remove this map view and offer Undo in its row. @return {void} */
            const removeFromMap = () => this.#removeOne(layer);
            row.append(this.#button("×", `Remove ${layer.label} from map`, layer.key,
                "remove", removeFromMap, focusTargets));
            const menuRemove = this.#button("Remove from map", `Remove from map: ${accessibleName}`, layer.key,
                "menu-remove", removeFromMap, focusTargets);
            menuRemove.classList.add("layer-remove-action");
            details.panel.append(menuRemove);
        }
        row.append(details.panel);
        if (legend) row.append(legend.panel);
        title.append(metadata);
        this.layerRows.set(layer.key, {row, kind, label:kind.textContent});
        this.#appendVisitorLabel(layer.key, kind);
        if (layer.filterStatus) {
            const filterStatus = this.#button(
                layer.filterStatus, `Edit filter for ${accessibleName}: ${layer.filterStatus}`,
                layer.key, "filter-status", () => this.handlers?.onFilter?.(layer.key), focusTargets,
            );
            filterStatus.classList.add("map-layer-filter-status");
            row.append(filterStatus);
        }
        if (layer.error) {
            const error = this.documentContext.createElement("p");
            error.className = "raster-layer-error";
            error.textContent = layer.error;
            row.append(error);
        }
        if (this.styleBrush) {
            const source = layer.key === this.styleBrush.source.key;
            if (source || layer.styleClipboard.pasted) {
                kind.textContent += source ? " · Style copied" : " · Style pasted";
                kind.classList.add(source ? "is-style-source" : "is-style-pasted");
            }
            const brush = this.styleBrush;
            const target = brush.addTarget(layer, row, accessibleName, async () => {
                if (await this.handlers.onPasteStyle(layer.key) && brush === this.styleBrush) {
                    this.layerRows.get(layer.key)?.row.querySelector(".map-layer-color-key")?.classList.add("is-freshly-pasted");
                }
            });
            this.#rememberFocusTarget(focusTargets, target);
        }
        return row;
    }

    /** Activate the brush after copying succeeds, or leave the menu open to show the error.
     * @param {MapLayerStackSnapshot} layer Source layer at copy time.
     * @param {PointerEvent} event Activation of Copy style.
     * @return {void}
     */
    #copyStyle(layer, event) {
        const layers = this.handlers?.onCopyStyle(layer.key);
        if (!layers) return;
        this.#toggleDetails(layer.key, false);
        this.styleBrush = new LayerStyleBrush(this.documentContext, this.list, layer, event, () => {
            const focus = this.#readFocusedAction();
            this.styleBrush.destroy();
            this.styleBrush = null;
            this.render(this.handlers.onExitStyleBrush(), this.activeKey,
                focus?.action === "style-target" ? {key: focus.key, action: "name"} : null);
        });
        this.render(layers, this.activeKey, {key: layer.key, action: "style-target"});
    }

    /**
     * Use the swatch to open the appearance editor, or show “Style” when no swatch is available.
     * Offer Copy style in More actions for layers with an exportable appearance.
     * @param {MapLayerStackSnapshot} layer Layer and clipboard compatibility.
     * @param {string} accessibleName Layer name and type used by action labels.
     * @param {HTMLElement|null} stylePreview Decorative legend key for the Style button.
     * @param {Map<string,HTMLElement>} focusTargets Keyboard destinations after the card refreshes.
     * @param {HTMLElement} row Row containing the visible swatch.
     * @param {HTMLElement} details Menu containing Copy and its explanation.
     * @return {void}
     */
    #appendStyleActions(layer, accessibleName, stylePreview, focusTargets, row, details) {
        const style = this.#button(stylePreview ? "" : "Style", `Style ${accessibleName}`, layer.key, "style",
            () => this.handlers?.onStyle(layer.key), focusTargets, null);
        style.classList.add("map-layer-style-action");
        if (stylePreview) {
            stylePreview.title = `Style ${layer.label} · ${stylePreview.title}`;
            style.append(stylePreview);
        }
        style.setAttribute("aria-controls", "layer-style-editor");
        style.setAttribute("aria-expanded", String(layer.key === this.styleTarget));
        const canCopy = layer.styleClipboard?.canCopy;
        row.append(style);
        const copyStyle = this.#button("Copy style", `Copy style from ${accessibleName}`, layer.key, "copy-style",
            event => { if (canCopy) this.#copyStyle(layer, event); }, focusTargets);
        copyStyle.setAttribute("aria-disabled", String(!canCopy));
        details.append(copyStyle, this.#buildActionTooltip(copyStyle, canCopy
            ? `Copy style and opacity from ${layer.label}.` : "Copying styles is unavailable for this layer."));
    }

    /** Keep shared wording on the first matching row without modifying map visibility or sample membership.
     * @return {void}
     */
    #filterRows() {
        const listed = new Set();
        let previousContext = "";
        for (const layer of this.layers) {
            const {row, context} = this.layerRows.get(layer.key);
            row.hidden = !this.#matchesList(layer);
            if (row.hidden && this.details.get(layer.key)?.expanded) this.#toggleDetails(layer.key, false);
            if (row.hidden) continue;
            listed.add(layer.key);
            if (context) {
                context.hidden = context.textContent === previousContext;
                row.classList.toggle("has-group-heading", !context.hidden);
            }
            previousContext = context?.textContent ?? "";
        }
        for (const key of this.selectedKeys) {
            if (!listed.has(key)) this.selectedKeys.delete(key);
        }
        if (!listed.has(this.selectionAnchor)) this.selectionAnchor = null;
        this.#showSelection();
        this.#syncKeysButton();
        const empty = this.documentContext.querySelector("#no-matching-layers");
        if (empty) empty.hidden = !this.layers.length || listed.size > 0;
    }

    /** Check inclusion in the list independently of map drawing and scroll position.
     * @param {MapLayerStackSnapshot} layer Retained copy.
     * @return {boolean} Whether list commands can reach this row.
     */
    #matchesList(layer) {
        const visibleOnly = this.visibleOnly?.getAttribute("aria-pressed") === "true";
        return (!visibleOnly || layer.visible) && this.#matchesSearch(layer);
    }

    /** Check the Find a layer text separately so a reveal can preserve a matching search.
     * @param {MapLayerStackSnapshot} layer Retained copy.
     * @returns {boolean} Whether the layer matches the current text or the field is empty.
     */
    #matchesSearch(layer) {
        const term = this.search?.value?.trim().toLowerCase();
        return !term || [layer.label, layer.group?.label, layer.typeLabel, this.details.get(layer.key)?.name.textContent]
            .join(" ").toLowerCase().includes(term);
    }

    /** Update membership cues without rebuilding the list or notifying scientific tools.
     * @return {void}
     */
    #showSelection() {
        if (!this.allowRemoval) return;
        const count = this.selectedKeys.size;
        this.list.classList.toggle("has-multiple-selected-layers", count > 1);
        for (const [key, entry] of this.details) {
            const selected = this.selectedKeys.has(key);
            entry.name.setAttribute("aria-pressed", String(selected));
            this.layerRows.get(key).row.classList.toggle("is-selected", selected);
        }
        if (this.removeSelected) {
            this.removeSelected.disabled = count === 0;
            this.removeSelected.textContent = count ? `Remove ${count}` : "Remove";
            this.removeSelected.setAttribute("aria-label", count
                ? `Remove ${count} selected layer${count === 1 ? "" : "s"} from map` : "Remove selected layers from map");
        }
    }

    /** Forget temporary membership when leaving the workspace or pressing Escape.
     * @return {void}
     */
    clearLayerSelection() {
        this.selectedKeys.clear();
        this.selectionFromActivation = false;
        this.selectionAnchor = null;
        this.#showSelection();
    }

    /** Request the owner's individual confirmation for the original copy.
     * @param {MapLayerStackSnapshot} layer Chosen map copy.
     * @return {void}
     */
    #removeOne(layer) {
        /** Forward the original key only while the copy remains present. @return {void} */
        const remove = () => {
            if (this.layerRows.has(layer.key)) this.handlers?.onRemove(layer.key);
        };
        if (layer.requestRemoval) layer.requestRemoval(remove);
        else remove();
    }

    /** Send only the listed selection to removal and preserve individual owner decisions.
     * @param {string} [focusKey] Selected name that received Delete.
     * @return {void}
     */
    #removeSelection(focusKey) {
        if (!this.allowRemoval || this.keyboardDrag || this.pointerDrag || this.renameEditor) return;
        const selected = this.layers.filter(layer => this.selectedKeys.has(layer.key) && this.#matchesList(layer));
        if (!selected.length || selected.length !== this.selectedKeys.size) return;
        if (selected.length === 1) return this.#removeOne(selected[0]);
        const protectedLayer = selected.find(layer => layer.requestRemoval && !layer.canRemoveTogether?.());
        if (protectedLayer) {
            this.setStatus(`Remove ${protectedLayer.label} individually to review its download options. No layers removed.`, {reveal: true});
            return;
        }
        const top = this.scrollContainer.getBoundingClientRect().top;
        const anchor = focusKey ?? selected.find(layer =>
            this.layerRows.get(layer.key).row.getBoundingClientRect().top >= top)?.key ?? selected.at(-1).key;
        this.handlers?.onRemoveLayers(selected.map(layer => layer.key), anchor);
    }

    /** Toggle one copy or select a range without activating its endpoint.
     * @param {MapLayerStackSnapshot} layer Clicked or keyboard endpoint.
     * @param {MouseEvent|KeyboardEvent} event Gesture carrying range and additive modifiers.
     * @return {void}
     */
    #selectLayer(layer, event) {
        if (!this.allowRemoval) return;
        this.selectionFromActivation = false;
        const key = layer.key;
        if (event.shiftKey) {
            const keys = this.layers.filter(item => !this.layerRows.get(item.key).row.hidden).map(item => item.key);
            this.selectionAnchor ??= keys.includes(this.currentLayerKey) ? this.currentLayerKey : key;
            const start = keys.indexOf(this.selectionAnchor), end = keys.indexOf(key);
            if (!event.ctrlKey && !event.metaKey) this.selectedKeys.clear();
            for (const member of keys.slice(Math.min(start, end), Math.max(start, end) + 1)) this.selectedKeys.add(member);
        } else {
            this.selectionAnchor = key;
            if (!this.selectedKeys.delete(key)) this.selectedKeys.add(key);
        }
        this.#showSelection();
        this.#focusName(key);
    }

    /** Keep the name in view without scrolling the map or moving the current marker.
     * @param {string} key Endpoint copy.
     * @return {void}
     */
    #focusName(key) {
        const name = this.details.get(key)?.name;
        name?.focus({preventScroll: true});
        name?.scrollIntoView?.({block: "nearest"});
    }

    /** Make a copy current, update visible details and keep focus on its name through redraws.
     * @param {MapLayerStackSnapshot} layer Map copy chosen by name or keyboard.
     * @return {void}
     */
    #makeCurrent(layer) {
        if (this.allowRemoval) {
            this.selectedKeys = new Set([layer.key]);
            this.selectionFromActivation = true;
            this.selectionAnchor = layer.key;
            this.#showSelection();
        }
        for (const [key, entry] of this.details) {
            if (entry.expanded) this.#toggleDetails(key, false);
        }
        this.#markCurrent(layer.key);
        if (this.inspectedLayerKey !== null && this.inspectedLayerKey !== layer.key) {
            this.handlers?.onInfo(layer, {opener: () => this.details.get(layer.key)?.name ?? null, keepFocus: true});
        }
        this.onCurrentLayerChange?.(layer);
        this.#focusName(layer.key);
    }

    /** Reflect the current copy without firing another activation or moving keyboard focus.
     * @param {string} key Retained map copy.
     * @return {void}
     */
    #markCurrent(key) {
        if (key !== this.currentLayerKey && key !== null) this.#toggleLegend(key, true, false);
        this.currentLayerKey = key;
        this.#showCurrentLegend();
        this.#syncKeysButton();
        for (const [id, entry] of this.details) {
            entry.name.setAttribute("aria-current", String(id === key));
            this.layerRows.get(id)?.row.classList.toggle("is-current", id === key);
        }
        this.#syncDetailsToggle();
    }

    /** Apply the saved choice of visible layers to inline keys, independently of map visibility.
     * @param {boolean} expanded Open included visible keys, or close them.
     * @return {void}
     */
    setChosenLegends(expanded) {
        this.showChosenKeys = expanded;
        for (const layer of this.layers) {
            this.#toggleLegend(layer.key, expanded && layer.visible && layer.legendIncluded !== false, false);
        }
        this.#syncKeysButton();
    }

    /** Return only keys reachable under the active layer search and visibility filters.
     * @return {Array<{expanded:boolean,trigger:HTMLButtonElement}>} Displayed legend disclosures.
     */
    #listedLegends() {
        return [...this.legends.values()].filter(({trigger}) =>
            this.layerRows.get(trigger.dataset.layerKey)?.row.hidden === false);
    }

    /** Keep the bulk action consistent with the visible disclosures. @return {void} */
    #syncKeysButton() {
        const listed = this.#listedLegends();
        this.expandKeys.disabled = !listed.length;
        this.expandKeys.textContent = !listed.length || listed.some(state => !state.expanded) ? "Expand keys" : "Collapse keys";
    }

    /** Place the shared opacity and style controls under the current layer's own key.
     * Keep the slider mounted through changes to the same copy's opacity.
     * @return {void}
     */
    #showCurrentLegend() {
        const layer = this.layers.find(item => item.key === this.currentLayerKey);
        this.currentLegend.hidden = !layer?.legend;
        if (!layer?.legend) {
            this.currentLegend.remove();
            this.legendTitle.textContent = "";
            return;
        }
        const unit = layer.valueUnit ? "(" + layer.valueUnit + ")" : "";
        const name = this.details.get(layer.key).name.textContent;
        this.legendTitle.textContent = (layer.visible ? "" : "Hidden · ") + name + (name.includes(unit) ? "" : " " + unit);
        this.legendTitle.title = layer.label + (layer.label.includes(unit) ? "" : " " + unit);
        const opacity = layer.effectiveOpacity ?? layer.opacity;
        const panel = this.legends.get(layer.key).panel;
        if (this.currentLegend.parentElement !== panel) panel.append(this.currentLegend);
        this.legendStyle.hidden = layer.styleEditingEnabled === false;
        this.legendStyle.setAttribute("aria-expanded", String(this.styleTarget === layer.key));
        this.legendStyle.setAttribute("aria-label", "Edit style for " + layer.label);
        this.legendOpacity.disabled = this.legendStyle.hidden || layer.opacityLocked === true || layer.datasetKind === "annotation";
        this.legendOpacity.value = String(Math.round(opacity * 100));
        this.legendOpacity.setAttribute("aria-label", "Layer opacity for " + layer.label);
        this.legendPercent.textContent = this.legendOpacity.value + "%";
        this.legendOpacity.setAttribute("aria-valuetext", this.legendPercent.textContent);
    }

    /** Keep the current layer separate from the copy's More actions disclosure.
     * @param {MapLayerStackSnapshot} layer Retained layer that owns the menu.
     * @param {Map<string,Element>} focusTargets Controls keyed for focus restoration.
     * @param {string} accessibleName Copy name with a position when duplicate labels need disambiguation.
     * @return {LayerActions} Panel, layer name and More actions button.
     */
    #buildDetails(layer, focusTargets, accessibleName) {
        const previous = this.details.get(layer.key);
        const panel = this.documentContext.createElement("div");
        panel.className = "map-layer-details";
        panel.popover = "auto";
        panel.id = `map-layer-details-${encodeURIComponent(layer.key)}`;
        panel.setAttribute("role", "group");
        const label = `More actions for ${accessibleName}`;
        panel.setAttribute("aria-label", label);
        const name = this.#button(layer.label, `Make ${accessibleName} current`, layer.key, "name",
            event => {
                if (event.shiftKey || event.ctrlKey || event.metaKey) this.#selectLayer(layer, event);
                else this.#makeCurrent(layer);
            }, focusTargets);
        name.className = "raster-layer-name";
        name.setAttribute("aria-current", String(this.currentLayerKey === layer.key));
        if (this.allowRemoval) name.setAttribute("aria-keyshortcuts", "Delete Control+Space Meta+Space Shift+ArrowUp Shift+ArrowDown");
        name.addEventListener("keydown", event => {
            if (event.defaultPrevented || event.isComposing || event.altKey || this.keyboardDrag || this.pointerDrag ||
                this.renameEditor || this.documentContext.querySelector("dialog[open]:modal")) return;
            const toggle = event.ctrlKey || event.metaKey;
            if (event.key === "Delete" || event.key === "Escape" || (event.key === " " && toggle)) {
                if (!this.allowRemoval || (event.key !== " " && (toggle || event.shiftKey))) return;
                event.preventDefault();
                event.stopPropagation();
                if (event.repeat) return;
                if (event.key === "Escape") this.clearLayerSelection();
                else if (event.key === " ") this.#selectLayer(layer, event);
                else if (this.selectedKeys.has(layer.key)) this.#removeSelection(layer.key);
                return;
            }
            if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
            if (toggle && !event.shiftKey) return;
            event.preventDefault();
            event.stopPropagation();
            const rows = this.layers.filter(item => !this.layerRows.get(item.key).row.hidden);
            const next = rows[rows.findIndex(item => item.key === layer.key) + (event.key === "ArrowUp" ? -1 : 1)];
            if (!next) return;
            if (event.shiftKey) this.#selectLayer(next, event);
            else this.#makeCurrent(next);
        });
        const more = this.#button("•••", label, layer.key, "details", event => {
            event.preventDefault();
            this.#toggleDetails(layer.key, !state.expanded);
            if (state.expanded) panel.querySelector("button").focus({preventScroll: true});
        }, focusTargets);
        more.popoverTargetElement = panel;
        more.setAttribute("aria-controls", panel.id);
        const state = {
            name, more, panel,
            expanded: previous?.expanded ?? (this.restoringCard?.key === layer.key && this.restoringCard.detailsExpanded),
        };
        this.details.set(layer.key, state);
        more.setAttribute("aria-expanded", String(state.expanded));
        panel.hidden = !state.expanded;
        panel.addEventListener("beforetoggle", event => {
            if (event.newState === "closed" && this.details.get(layer.key) === state) {
                state.expanded = false;
                more.setAttribute("aria-expanded", "false");
                panel.hidden = true;
            }
        });
        more.addEventListener("keydown", event => {
            if (event.key === "Escape" && state.expanded) {
                event.preventDefault();
                event.stopPropagation();
                this.#toggleDetails(layer.key, false);
            } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                event.preventDefault();
                event.stopPropagation();
                this.#toggleDetails(layer.key, true);
                this.#stepAction(panel, event.key === "ArrowDown" ? 1 : -1);
            }
        });
        panel.addEventListener("keydown", event => {
            if (event.defaultPrevented) return;
            if ((event.key === "ArrowDown" || event.key === "ArrowUp") && event.target.matches("button")) {
                event.preventDefault();
                event.stopPropagation();
                this.#stepAction(panel, event.key === "ArrowDown" ? 1 : -1);
            }
            if (event.key === "Escape") {
                event.preventDefault();
                event.stopPropagation();
                this.#toggleDetails(layer.key, false);
                state.more.focus({ preventScroll: true });
            }
        });
        return state;
    }

    /** Move keyboard focus between available commands without activating them.
     * @param {HTMLElement} panel Open actions for a single map copy.
     * @param {number} step Forward or backward by one button.
     * @return {void}
     */
    #stepAction(panel, step) {
        const buttons = [...panel.querySelectorAll("button:enabled")].filter(button => button.getClientRects().length);
        const index = buttons.indexOf(this.documentContext.activeElement);
        const next = index < 0 ? (step > 0 ? 0 : -1) : (index + step) % buttons.length;
        buttons.at(next)?.focus();
    }

    /**
     * Show or hide one layer’s commands and keep both buttons in sync with the panel.
     * @param {string} key Retained layer identity with rendered details.
     * @param {boolean} expanded Whether details and utility actions are visible.
     * @return {void}
     */
    #toggleDetails(key, expanded) {
        const state = this.details.get(key);
        if (!state) return;
        state.expanded = expanded;
        state.more.setAttribute("aria-expanded", String(expanded));
        state.panel.hidden = !expanded;
        if (expanded) {
            for (const [otherKey, other] of this.details) {
                if (otherKey !== key && other.expanded) this.#toggleDetails(otherKey, false);
            }
            const rect = state.more.getBoundingClientRect();
            state.panel.style.setProperty?.("--actions-left", rect.right + 4 + "px");
            state.panel.style.setProperty?.("--actions-top", rect.top + "px");
            state.panel.showPopover({source: state.more});
        } else state.panel.hidePopover();
    }

    /** Build a copy of the current legend key for a layer picker.
     * @param {string} key Retained layer identity.
     * @return {HTMLSpanElement|null} Legend at the same opacity as the map row, if available.
     */
    layerPalette(key) {
        const layer = this.layers.find(item => item.key === key);
        return layer ? this.buildLegendKey(layer.legend, layer.effectiveOpacity ?? layer.opacity) : null;
    }

    /** Match the current marker to Lasso and show the completed count on each map copy.
     * A picker change keeps focus in the picker and never selects the new target for removal.
     * @param {string|null} key Active vector copy, or null when the pointer has no Lasso target.
     * @param {ReadonlyMap<string,string>} counts Geometry-specific labels for copies with retained features.
     * @return {void}
     */
    setLassoTarget(key, counts) {
        const previous = this.lasso;
        const changed = key !== previous.key;
        if (!changed && key === null && !counts.size && !previous.counts.size) return;
        this.lasso = {key, counts};
        if (this.styleBrush) return;
        if (changed && key !== null && this.layerRows.has(key) && this.currentLayerKey !== key) {
            if (this.selectionFromActivation) this.clearLayerSelection();
            this.#markCurrent(key);
            this.#revealRow(key);
        }
        for (const [id, {row, kind, label}] of this.layerRows) {
            const active = key === id;
            const count = counts.get(id);
            if (!active && !count && previous.key !== id && !previous.counts.has(id)) continue;
            row.classList.toggle("is-lasso-target", active);
            const {name} = this.details.get(id);
            const description = [active && "Lasso active", count].filter(Boolean).join(" · ");
            if (description) name.setAttribute("aria-description", description);
            else name.removeAttribute("aria-description");
            if (count) kind.textContent = count;
            else {
                kind.textContent = label;
                this.#appendVisitorLabel(id, kind);
            }
            kind.classList.toggle("has-lasso-count", !!count);
        }
    }

    /** Mark the visitor's additions and edits without rebuilding focused rows or replacing selection counts.
     * @param {(string|null)[]} added Added row keys. Unavailable layers have no row.
     * @param {(string|null)[]} restyled Published row keys with a different style or opacity.
     * @return {void}
     */
    setVisitorChanges(added, restyled) {
        const labels = new Map();
        for (const key of added) if (key !== null) labels.set(key, "Added by you");
        for (const key of restyled) labels.set(key, "Style changed");
        const previous = this.visitorLabels;
        this.visitorLabels = labels;
        for (const [key, {kind, label}] of this.layerRows) {
            if (this.lasso.counts.has(key) || previous.get(key) === labels.get(key)) continue;
            kind.textContent = label;
            this.#appendVisitorLabel(key, kind);
        }
    }

    /** Append the current change label beside the layer type, when applicable.
     * @param {string} key Runtime layer identity.
     * @param {HTMLElement} kind Layer type line outside lasso mode.
     * @return {void}
     */
    #appendVisitorLabel(key, kind) {
        const label = this.visitorLabels.get(key);
        if (!label) return;
        const status = this.documentContext.createElement("span");
        status.className = "visitor-layer-change";
        status.classList.toggle("is-restyled", label === "Style changed");
        status.textContent = label;
        kind.append(" · ", status);
    }

    /** Reflect a visible layer or source visit, including one opened from another row's menu.
     * @return {void}
     */
    #syncDetailsToggle() {
        const open = this.inspectedLayerKey !== null;
        this.detailsToggle.disabled = !open && this.currentLayerKey === null;
        this.detailsToggle.setAttribute("aria-pressed", String(open));
        this.detailsToggle.title = open ? "Close layer details" : "Show details for the current layer";
        if (this.detailsToggle.disabled) {
            this.detailsToggle.title = this.layers.length ? "Choose a layer name first" : "Add a layer to see its details";
        }
    }

    /** Identify the copy being read independently of current and removal markers.
     * @param {string|null} key Copy key, or null when details leave the workspace.
     * @return {void}
     */
    setInspectedLayer(key) {
        const previous = this.layerRows.get(this.inspectedLayerKey)?.row;
        previous?.classList.remove("is-inspected");
        previous?.removeAttribute("aria-description");
        this.inspectedLayerKey = key;
        this.#syncDetailsToggle();
        const next = this.layerRows.get(key)?.row;
        if (next) this.#markInspected(next);
    }

    /** Mark a newly inspected or rebuilt row for visual and screen reader users.
     * @param {HTMLElement} row Row for the inspected map copy.
     * @return {void}
     */
    #markInspected(row) {
        row.classList.add("is-inspected");
        row.setAttribute("aria-description", "Showing layer details");
    }

    /** Reflect which layer has an open appearance sheet, including rows rebuilt during edits.
     * @param {string|null} key Retained layer key, or null after dismissal.
     * @return {void}
     */
    setStyleTarget(key) {
        this.styleTarget = key;
        this.legendStyle.setAttribute("aria-expanded", String(key !== null && key === this.currentLayerKey));
        for (const button of this.list.querySelectorAll('[data-layer-action="style"]')) {
            button.setAttribute("aria-expanded", String(button.dataset.layerKey === key));
        }
    }

    /** Bring a newly added view into sight without taking focus from the source browser.
     * @param {string} key Layer key confirmed by the add action.
     * @return {void}
     */
    markAdded(key) {
        const row = this.layerRows.get(key)?.row;
        if (!row) return;
        this.#clearAddition();
        this.#addition = {key, timer: setTimeout(() => this.#clearAddition(), 6200)};
        row.classList.add("is-just-added");
        row.scrollIntoView({block: "nearest"});
    }

    /** End the latest addition highlight, including when the row has been rebuilt.
     * @return {void}
     */
    #clearAddition() {
        if (!this.#addition) return;
        clearTimeout(this.#addition.timer);
        this.layerRows.get(this.#addition.key)?.row.classList.remove("is-just-added");
        this.#addition = null;
    }

    /** Reveal one retained row, clearing only list filters that hide it.
     * Map visibility, layer order and map bounds stay unchanged.
     * @param {string} key Retained view key, including duplicate and temporal views.
     * @param {boolean} [showActions=false] Expand the layer tools for further editing.
     * @return {void}
     */
    revealLayer(key, showActions = false) {
        const row = this.#revealRow(key);
        if (!row) return;
        if (showActions) this.#toggleDetails(key, true);
        row.querySelector('[data-layer-action="reorder"]').focus({preventScroll: true});
        if (!this.documentContext.defaultView.matchMedia("(prefers-reduced-motion: reduce)").matches) {
            row.animate([{backgroundColor: "var(--surface-selected)"}, {backgroundColor: "transparent"}], {duration: 1300});
        }
    }

    /** Scroll a retained copy into view, lifting only list filters that hide the row.
     * @param {string} key Map copy to reveal without changing map visibility or focus.
     * @return {HTMLElement|undefined} Listed row, if the copy is still present.
     */
    #revealRow(key) {
        const row = this.layerRows.get(key)?.row;
        if (!row) return;
        if (row.hidden) {
            const layer = this.layers.find(candidate => candidate.key === key);
            if (!this.#matchesSearch(layer)) this.search.value = "";
            if (!layer.visible && this.visibleOnly?.getAttribute("aria-pressed") === "true") {
                this.visibleOnly.setAttribute("aria-pressed", "false");
            }
            this.filterRows();
        }
        row.scrollIntoView({block: "nearest"});
        return row;
    }

    /** Return the live command and its persistent row anchor after the actions popover closes.
     * @param {string} key Map view identity, including distinct views of the same raster.
     * @return {{button:HTMLButtonElement,anchor:HTMLButtonElement}|null} Download controls or null if unavailable.
     */
    getDownloadControls(key) {
        const details = this.details.get(key);
        const button = details?.panel.querySelector('[data-layer-action="download"]');
        return button ? {button, anchor: details.more} : null;
    }

    /**
     * Describe an icon action on hover, keyboard focus or touch, including why it is unavailable.
     * Native popovers keep the explanation above the scrolling contents panel. Only one
     * explanation is visible; leaving the trigger briefly permits entering the tooltip.
     * @param {HTMLButtonElement} button Named action, including focusable aria-disabled controls.
     * @param {string} explanation Current owner-supplied action or unavailability explanation.
     * @param {number} [hoverDelay=80] Delay in milliseconds before a pointer hover opens the explanation.
     * @return {HTMLDivElement} Tooltip to append beside the action in the row.
     */
    #buildActionTooltip(button, explanation, hoverDelay = 80) {
        const tooltip = this.documentContext.createElement("div");
        tooltip.className = "map-layer-action-tooltip";
        tooltip.id = `map-layer-tooltip-${encodeURIComponent(button.dataset.layerKey)}-${button.dataset.layerAction}`;
        tooltip.setAttribute("role", "tooltip");
        tooltip.setAttribute("popover", "manual");
        tooltip.hidden = true;
        tooltip.textContent = explanation;
        button.removeAttribute("title");
        button.setAttribute("aria-describedby", tooltip.id);
        /** Show this explanation beside its action without changing keyboard focus. @return {void} */
        const show = () => {
            this.#hideActionTooltip();
            this.actionTooltip = tooltip;
            tooltip.hidden = false;
            tooltip.showPopover();
            const bounds = button.getBoundingClientRect();
            const size = tooltip.getBoundingClientRect();
            const viewport = this.documentContext.defaultView;
            tooltip.style.left = `${Math.max(4, Math.min(bounds.left, viewport.innerWidth - size.width - 4))}px`;
            const above = bounds.top - size.height - 4;
            tooltip.style.top = `${above >= 4 ? above : Math.min(bounds.bottom + 4, viewport.innerHeight - size.height - 4)}px`;
        };
        /** Keep a focused action's explanation, otherwise allow pointer travel before dismissal. @return {void} */
        const leave = () => {
            clearTimeout(this.actionTooltipTimer);
            clearTimeout(this.actionTooltipHideTimer);
            if (this.documentContext.activeElement === button) return;
            this.actionTooltipHideTimer = setTimeout(() => this.#hideActionTooltip(), 80);
        };
        button.addEventListener("pointerenter", () => {
            if (this.documentContext.activeElement === button) { show(); return; }
            this.#hideActionTooltip();
            this.actionTooltipTimer = setTimeout(show, hoverDelay);
        });
        button.addEventListener("pointerleave", leave);
        button.addEventListener("focus", show);
        button.addEventListener("blur", () => this.#hideActionTooltip());
        button.addEventListener("pointerdown", event => {
            if (event.pointerType === "touch") { event.stopPropagation(); show(); }
        });
        button.addEventListener("click", () => {
            if (button.getAttribute("aria-disabled") === "true") show();
        });
        tooltip.addEventListener("pointerenter", () => clearTimeout(this.actionTooltipHideTimer));
        tooltip.addEventListener("pointerleave", leave);
        return tooltip;
    }

    /** Dismiss the current action explanation and cancel pending hover work. @return {void} */
    #hideActionTooltip() {
        clearTimeout(this.actionTooltipTimer);
        clearTimeout(this.actionTooltipHideTimer);
        this.actionTooltipTimer = null;
        this.actionTooltipHideTimer = null;
        if (this.actionTooltip) {
            this.actionTooltip.hidePopover();
            this.actionTooltip.hidden = true;
            this.actionTooltip = null;
        }
    }

    /**
     * Select the full layer name in a wrapping field above the scrolling list.
     * Enter or the check mark saves one name and Escape cancels.
     * Keep the draft and focus across layer updates. Preview selection details and
     * copy numbers separately so only the editable name is saved.
     * @param {MapLayerStackSnapshot} layer Layer whose display name the user wants to change.
     * @return {void}
     */
    #openRenameEditor(layer) {
        const form = this.documentContext.createElement("form");
        form.className = "map-layer-name-editor";
        form.popover = "manual";
        const input = this.documentContext.createElement("textarea");
        input.rows = 1;
        input.value = layer.nameSuffix === undefined ? layer.label : layer.customName ?? layer.sourceName;
        input.dataset.layerKey = layer.key;
        input.dataset.layerAction = "rename";
        input.enterKeyHint = "done";
        input.autocomplete = "off";
        input.setAttribute("aria-label", "Layer name");
        const error = this.documentContext.createElement("p");
        error.id = "map-layer-name-error";
        error.setAttribute("role", "alert");
        error.hidden = true;
        input.setAttribute("aria-describedby", error.id);
        input.addEventListener("input", () => {
            // Keep pasted lines in one name. Only the field's visual wrapping should change.
            if (input.value.includes("\n")) input.value = input.value.replaceAll("\n", " ");
            error.hidden = true;
            error.textContent = "";
            input.removeAttribute("aria-invalid");
        });
        const save = this.documentContext.createElement("button");
        save.type = "submit";
        save.className = "secondary-button";
        save.title = "Save layer name";
        save.setAttribute("aria-label", save.title);
        save.textContent = "✓";
        form.append(input, save, error);
        const preview = this.documentContext.createElement("output");
        /** Show the name the layer will have after saving, including any copy number. @return {void} */
        const updatePreview = () => {
            if (layer.nameSuffix === undefined) return;
            const name = input.value.trim();
            preview.textContent = name ? getLayerNamesWithSuffix(this.layers, {key: layer.key, name}).get(layer.key) : "";
        };
        if (layer.nameSuffix !== undefined) {
            preview.setAttribute("aria-label", "Layer name preview");
            form.append(preview);
            input.addEventListener("input", updatePreview);
        }
        form.addEventListener("submit", event => { event.preventDefault(); this.#saveLayerName(input.value); });
        input.addEventListener("keydown", event => {
            if (event.key === "Enter" && !event.isComposing) {
                event.preventDefault();
                form.requestSubmit();
            }
        });
        form.addEventListener("keydown", event => {
            if (event.key === "Escape" && !event.isComposing) {
                event.preventDefault(); event.stopPropagation(); this.#closeRenameEditor();
            }
        });
        this.#toggleDetails(layer.key, false);
        this.renameEditor = { key: layer.key, form, input, error, updatePreview };
        this.render(this.layers, this.activeKey, {key: layer.key, action: "rename"});
        // The row can be above the visible list after choosing Rename from a scrolled menu.
        this.layerRows.get(layer.key).row.scrollIntoView({block: "nearest"});
        input.select?.();
    }

    /**
     * Submit a name to the layer owner and retain the editor if validation fails.
     * @param {string} name User-entered display name.
     * @return {void}
     */
    #saveLayerName(name) {
        const editor = this.renameEditor;
        if (!editor) return;
        try {
            this.handlers.onRename(editor.key, name);
            this.#closeRenameEditor();
        } catch (error) {
            editor.error.textContent = error.message;
            editor.error.hidden = false;
            editor.input.setAttribute("aria-invalid", "true");
            editor.input.focus();
        }
    }

    /** Restore the layer name and return keyboard focus to its pencil. @return {void} */
    #closeRenameEditor() {
        const key = this.renameEditor?.key;
        this.renameEditor = null;
        this.render(this.layers, this.activeKey, key ? { key, action: "rename" } : null);
    }

    /**
     * Build one pointer- and keyboard-operable layer-order grip.
     *
     * @param {Object} layer Layer presentation snapshot.
     * @param {number} index Current zero-based top-first position.
     * @param {number} layerCount Total retained layer count.
     * @param {string} accessibleName Layer and Catalog identity label.
     * @param {HTMLLIElement} row Owning rendered row.
     * @param {Map<string,Element>} focusTargets Rendered focus targets.
     * @return {HTMLButtonElement} Reorder handle.
     */
    #buildReorderHandle(
        layer,
        index,
        layerCount,
        accessibleName,
        row,
        focusTargets
    ) {
        const handle = this.documentContext.createElement("button");
        handle.type = "button";
        handle.className = "map-layer-drag-handle";
        handle.textContent = "⠿";
        handle.title = "Drag to reorder or press Space, use the arrow keys and press Space to drop.";
        handle.dataset.layerKey = layer.key;
        handle.dataset.layerAction = "reorder";
        /**
         * Show the keyboard action available at this handle's current position.
         *
         * @param {boolean} pickedUp Whether arrow keys move this layer.
         * @return {void}
         */
        const setPickedUp = (pickedUp) => {
            const instruction = pickedUp
                ? "Use arrow keys to move, Space to drop, or Escape to cancel."
                : "Press Space to pick up.";
            handle.setAttribute(
                "aria-label",
                `Reorder ${accessibleName}, position ${index + 1} of ${layerCount}. ${instruction}`
            );
            handle.setAttribute("aria-pressed", String(pickedUp));
            row.classList.toggle("is-dragging", pickedUp);
        };
        const keyboardPickedUp = this.keyboardDrag?.key === layer.key;
        // A move replaces the button that must be released on drop or cancel.
        if (keyboardPickedUp) this.keyboardDrag.setPickedUp = setPickedUp;
        setPickedUp(keyboardPickedUp);
        handle.setAttribute(
            "aria-keyshortcuts",
            "Space Enter ArrowUp ArrowDown Escape"
        );
        handle.addEventListener("pointerdown", (event) =>
            this.#startPointerDrag(event, layer.key, index, row, handle)
        );
        handle.addEventListener("pointermove", (event) =>
            this.#updatePointerDrag(event)
        );
        handle.addEventListener("pointerup", (event) =>
            this.#finishPointerDrag(event, false, handle)
        );
        handle.addEventListener("pointercancel", (event) =>
            this.#finishPointerDrag(event, true, handle)
        );
        handle.addEventListener("lostpointercapture", (event) =>
            this.#finishPointerDrag(event, true, handle)
        );
        handle.addEventListener("keydown", (event) =>
            this.#handleReorderKey(event, layer, index, layerCount, setPickedUp)
        );
        this.#rememberFocusTarget(focusTargets, handle);
        return handle;
    }

    /**
     * Begin one captured pointer reorder without changing domain order.
     *
     * @param {PointerEvent} event Pointer-down event.
     * @param {string} key Stable layer key.
     * @param {number} sourceIndex Initial top-first index.
     * @param {HTMLLIElement} row Owning rendered row.
     * @param {HTMLButtonElement} handle Capturing reorder handle.
     * @return {void}
     */
    #startPointerDrag(event, key, sourceIndex, row, handle) {
        if (event.button !== 0 || event.isPrimary === false) return;
        event.preventDefault();
        this.#endKeyboardDrag();
        this.pointerDrag = {
            key,
            sourceIndex,
            targetIndex: sourceIndex,
            pointerId: event.pointerId,
        };
        row.classList.add("is-dragging");
        this.list.classList.add("is-reordering");
        handle.setAttribute("aria-pressed", "true");
        handle.setPointerCapture?.(event.pointerId);
        handle.focus();
    }

    /**
     * Update the pending destination and insertion marker for a pointer drag.
     *
     * @param {PointerEvent} event Captured pointer-move event.
     * @return {void}
     */
    #updatePointerDrag(event) {
        if (
            this.pointerDrag === null ||
            event.pointerId !== this.pointerDrag.pointerId
        ) {
            return;
        }
        event.preventDefault();
        this.#autoScroll(event.clientY);
        const rows = [...this.list.children].filter(row => row.dataset.layerKey);
        let targetIndex = rows.length - 1;
        for (let index = 0; index < rows.length; index += 1) {
            const bounds = rows[index].getBoundingClientRect();
            if (event.clientY <= bounds.bottom) {
                targetIndex = index;
                break;
            }
        }
        this.pointerDrag.targetIndex = targetIndex;
        this.#showDropTarget(
            rows,
            this.pointerDrag.sourceIndex,
            targetIndex
        );
    }

    /**
     * Complete or cancel one pointer reorder and release its capture.
     *
     * @param {PointerEvent} event Pointer completion event.
     * @param {boolean} cancelled Whether no reorder should be emitted.
     * @param {HTMLButtonElement} handle Capturing reorder handle.
     * @return {void}
     */
    #finishPointerDrag(event, cancelled, handle) {
        const drag = this.pointerDrag;
        if (drag === null || event.pointerId !== drag.pointerId) return;
        this.pointerDrag = null;
        handle.releasePointerCapture?.(event.pointerId);
        handle.setAttribute("aria-pressed", "false");
        this.#clearDragClasses();
        if (!cancelled && drag.targetIndex !== drag.sourceIndex) {
            this.handlers?.onReorder(drag.key, drag.targetIndex);
        }
    }

    /**
     * Release the active keyboard handle without changing the layer order.
     *
     * @return {void}
     */
    #endKeyboardDrag() {
        this.keyboardDrag?.setPickedUp(false);
        this.keyboardDrag = null;
    }

    /**
     * Apply accessible pickup, move, drop, and cancel keyboard semantics.
     *
     * @param {KeyboardEvent} event Reorder-handle key event.
     * @param {Object} layer Layer presentation snapshot.
     * @param {number} index Current zero-based top-first position.
     * @param {number} layerCount Total retained layer count.
     * @param {(pickedUp:boolean)=>void} setPickedUp Update this row and its keyboard instructions.
     * @return {void}
     */
    #handleReorderKey(event, layer, index, layerCount, setPickedUp) {
        const isToggle = event.key === " " || event.key === "Enter";
        const isActive = this.keyboardDrag?.key === layer.key;
        if (isToggle) {
            event.preventDefault();
            this.#endKeyboardDrag();
            if (isActive) {
                this.announceStatus(
                    `${layer.label} dropped at position ${index + 1} of ` +
                    `${layerCount}.`
                );
            } else {
                this.keyboardDrag = { key: layer.key, originIndex: index, setPickedUp };
                setPickedUp(true);
                this.setStatus(
                    `${layer.label} picked up at position ${index + 1} of ` +
                    `${layerCount}. Use Up and Down arrows, then Space to drop.`
                );
            }
            return;
        }
        if (!isActive) return;
        if (event.key === "ArrowUp" || event.key === "ArrowDown") {
            event.preventDefault();
            const targetIndex = Math.max(
                0,
                Math.min(
                    layerCount - 1,
                    index + (event.key === "ArrowUp" ? -1 : 1)
                )
            );
            if (targetIndex !== index) {
                this.handlers?.onReorder(layer.key, targetIndex);
            }
            return;
        }
        if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            const originIndex = this.keyboardDrag.originIndex;
            this.#endKeyboardDrag();
            if (originIndex !== index) {
                this.handlers?.onReorder(layer.key, originIndex);
            }
            this.announceStatus(`${layer.label} reordering cancelled.`);
        }
    }

    /**
     * Mark one prospective insertion edge without changing source order.
     *
     * @param {Element[]} rows Current top-first rendered rows.
     * @param {number} sourceIndex Original row index.
     * @param {number} targetIndex Prospective destination index.
     * @return {void}
     */
    #showDropTarget(rows, sourceIndex, targetIndex) {
        for (const row of rows) {
            row.classList.remove("is-drop-before", "is-drop-after");
        }
        if (sourceIndex === targetIndex) return;
        rows[targetIndex]?.classList.add(
            targetIndex < sourceIndex ? "is-drop-before" : "is-drop-after"
        );
    }

    /** Remove all transient pointer-drag presentation classes. @return {void} */
    #clearDragClasses() {
        this.list.classList.remove("is-reordering");
        for (const row of this.list.children) {
            row.classList.remove(
                "is-dragging",
                "is-drop-before",
                "is-drop-after"
            );
        }
    }

    /**
     * Scroll the bounded map-layer panel when a drag approaches either edge.
     *
     * @param {number} clientY Pointer viewport Y coordinate.
     * @return {void}
     */
    #autoScroll(clientY) {
        if (
            typeof this.scrollContainer.getBoundingClientRect !== "function"
        ) {
            return;
        }
        const bounds = this.scrollContainer.getBoundingClientRect();
        const edgeSize = Math.min(44, bounds.height / 4);
        let delta = 0;
        if (clientY < bounds.top + edgeSize) {
            delta = -Math.ceil((bounds.top + edgeSize - clientY) / 4);
        } else if (clientY > bounds.bottom - edgeSize) {
            delta = Math.ceil((clientY - (bounds.bottom - edgeSize)) / 4);
        }
        if (delta !== 0) this.scrollContainer.scrollTop += delta;
    }

    /**
     * Draw the copy’s current color key for its row or the inspection header.
     * Class keys include every class color; full symbols and labels are in Legend.
     * @param {LayerLegend|null} legend Adapter-owned appearance.
     * @param {number} opacity Effective whole-layer opacity.
     * @return {HTMLSpanElement|null} Visible key, or null when the adapter has no legend.
     */
    buildLegendKey(legend, opacity) {
        if (!legend) return null;
        const key = this.documentContext.createElement("span");
        key.className = "map-layer-color-key";
        key.setAttribute("role", "img");
        const swatch = buildLegendSwatch(this.documentContext, legend, opacity);
        if (!swatch) return null;
        key.append(swatch);
        const description = legend.description ?? (legend.entries
            ? `${legend.label}: ${legend.entries.length} ${legend.entries.length === 1 ? "class" : "classes"}. Expand the layer legend for all values.`
            : `${legend.label}: fill ${legend.symbol?.fill ?? "none"}, outline ${legend.symbol?.stroke}.`);
        key.title = description;
        key.setAttribute("aria-label", description);
        return key;
    }

    /**
     * Build a disclosure beside the layer name and a key directly below the row.
     * Keep the saved map legend inclusion setting in More actions.
     *
     * @param {MapLayerStackSnapshot} layer Layer identity, legend and effective opacity.
     * @param {Map<string,Element>} focusTargets Controls retained across style updates.
     * @param {HTMLSpanElement|null} preview Decorative key inside the retained Style button.
     * @return {{expanded:boolean,trigger:HTMLButtonElement,panel:HTMLDivElement,contents:HTMLDivElement,include:HTMLLabelElement,preview:HTMLSpanElement|null}|null} Legend controls and graphics, or null without a legend.
     */
    #buildLegend(layer, focusTargets, preview) {
        const legend = layer.legend;
        const opacity = layer.effectiveOpacity ?? layer.opacity;
        if (!legend) {
            this.legends.delete(layer.key);
            return null;
        }
        const panel = this.documentContext.createElement("div");
        panel.className = "map-layer-legend";
        panel.id = `map-layer-legend-${encodeURIComponent(layer.key)}`;
        panel.setAttribute("role", "group");
        panel.setAttribute("aria-label", `Legend for ${layer.label}`);
        const trigger = this.#button(
            "", `Legend for ${layer.label}`, layer.key, "legend",
            () => this.#toggleLegend(layer.key, !this.legends.get(layer.key).expanded), focusTargets,
        );
        trigger.className = "map-layer-legend-trigger";
        trigger.setAttribute("aria-controls", panel.id);
        const include = this.documentContext.createElement("label");
        include.className = "map-legend-inclusion";
        const checkbox = this.documentContext.createElement("input");
        checkbox.type = "checkbox";
        checkbox.checked = layer.legendIncluded !== false;
        checkbox.dataset.layerKey = layer.key;
        checkbox.dataset.layerAction = "legend-inclusion";
        checkbox.addEventListener("change", () => this.handlers?.onLegendInclusion(layer.key, checkbox.checked));
        this.#rememberFocusTarget(focusTargets, checkbox);
        const text = this.documentContext.createElement("span");
        text.textContent = "Include in map legend";
        include.append(checkbox, text);
        const contents = buildLegendContents(this.documentContext, legend, opacity, true);
        if (layer.valueUnit && !legend.label?.includes(layer.valueUnit)) {
            const unit = this.documentContext.createElement("span");
            unit.className = "map-layer-key-unit";
            unit.textContent = layer.valueUnit;
            panel.append(unit);
        }
        panel.append(contents);
        /** Close this key from its chevron or controls without closing the workspace.
         * @param {KeyboardEvent} event Key pressed in this disclosure.
         * @return {void}
         */
        const closeKey = event => {
            if (event.key === "Escape" && this.legends.get(layer.key)?.expanded) {
                event.preventDefault();
                event.stopPropagation();
                this.#toggleLegend(layer.key, false);
            }
        };
        trigger.addEventListener("keydown", closeKey);
        panel.addEventListener("keydown", closeKey);
        const initial = this.restoringCard?.key === layer.key ? this.restoringCard.legendExpanded
            : this.showChosenKeys ? layer.visible && layer.legendIncluded !== false : layer.key === this.currentLayerKey;
        const state = {expanded: this.legends.get(layer.key)?.expanded ?? initial, trigger, panel, contents, preview, include};
        this.legends.set(layer.key, state);
        this.#toggleLegend(layer.key, state.expanded, false);
        return state;
    }

    /**
     * Refresh one layer's decorative graphics while retaining every interactive control.
     * The legend shape and labels are unchanged by opacity, so replacement contents
     * preserve layout, scroll position, rename input, and disclosure focus.
     * @param {MapLayerStackSnapshot} layer Retained layer after an opacity-only change.
     * @return {void}
     */
    #updateOpacity(layer) {
        const state = this.legends.get(layer.key);
        if (!state) return;
        const opacity = layer.effectiveOpacity ?? layer.opacity;
        if (state.preview) {
            const preview = this.buildLegendKey(layer.legend, opacity);
            state.preview.replaceChildren(...preview.children);
        }
        const contents = buildLegendContents(this.documentContext, layer.legend, opacity, true);
        state.contents.replaceChildren(...contents.children);
    }

    /**
     * Toggle one inline key without switching the current layer or its visibility.
     * @param {string} key Retained layer identity.
     * @param {boolean} expanded Whether the full legend should be visible.
     * @param {boolean} [moveFocus=true] Return focus to the same disclosure after clicking or pressing Escape.
     * @return {void}
     */
    #toggleLegend(key, expanded, moveFocus = true) {
        const state = this.legends.get(key);
        if (!state) return;
        state.expanded = expanded;
        state.trigger.setAttribute("aria-expanded", String(expanded));
        state.panel.hidden = !expanded;
        if (moveFocus) {
            this.#syncKeysButton();
            state.trigger.focus({preventScroll: true});
        }
    }

    /** Add the declared menu symbol when an owner supplies its own persistent button.
     * @param {HTMLButtonElement} button Action shared with the source editor.
     * @return {void}
     */
    #decorateOwnerCommand(button) {
        if (button.dataset.layerCommandIcon && !button.querySelector("svg")) {
            button.prepend(createLayerActionIcon(this.documentContext, button.dataset.layerCommandIcon));
        }
    }

    /**
     * Create a layer action button with a stable focus identity and an optional icon.
     *
     * @param {string} text Visible short label.
     * @param {string} accessibleName Full accessible name.
     * @param {string} key Stable layer key.
     * @param {string} action Stable focus action.
     * @param {(event:PointerEvent) => void} callback Intent callback.
     * @param {Map<string,Element>} [focusTargets] Register controls that need focus restored after a row rebuild.
     * @param {string|null} [iconAction=action] Action whose icon to display, or null for a label or swatch only.
     * @return {HTMLButtonElement} Configured button.
     */
    #button(text, accessibleName, key, action, callback, focusTargets, iconAction = action) {
        const button = this.documentContext.createElement("button");
        button.type = "button";
        button.className = "secondary-button";
        button.textContent = text;
        const icon = iconAction === null ? null : createLayerActionIcon(this.documentContext, iconAction);
        if (icon) {
            button.classList.add("map-layer-icon-button");
            button.prepend(icon);
        }
        button.title = accessibleName;
        button.setAttribute("aria-label", accessibleName);
        button.dataset.layerKey = key;
        button.dataset.layerAction = action;
        button.addEventListener("click", callback);
        if (focusTargets) this.#rememberFocusTarget(focusTargets, button);
        return button;
    }

    /**
     * Register a rendered control by stable layer/action identity.
     *
     * @param {Map<string,Element>} targets Rendered focus targets.
     * @param {Element} element Focusable stack control.
     * @return {void}
     */
    #rememberFocusTarget(targets, element) {
        targets.set(
            `${element.dataset.layerKey}\u0000${element.dataset.layerAction}`,
            element
        );
    }

    /**
     * Read a stack control's stable focus identity before rebuilding rows.
     *
     * @return {{key:string,action:string}|null} Current stack focus or null.
     */
    #readFocusedAction() {
        const activeElement = this.documentContext.activeElement;
        const key = activeElement?.dataset?.layerKey;
        const action = activeElement?.dataset?.layerAction;
        return typeof key === "string" && typeof action === "string"
            ? { key, action }
            : null;
    }
}

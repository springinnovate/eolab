/**
 * EOMap workspace-sidebar presentation controller.
 *
 * This component owns only workspace availability, the Add data disclosure, the
 * operational-status disclosure, whole-sidebar visibility, shared panel opacity, accessible focus
 * behavior, workbench header sizing, layout classes, and delayed map-size invalidation. It has no
 * knowledge of Catalog Items, map layers, rasters, rendering, APIs, or source
 * data.
 */

/** Delay matching the workspace-sidebar transition. */
export const CONTROL_PANEL_TRANSITION_MILLISECONDS = 455;

/**
 * Resolve one required element from the static EOMap layout contract.
 *
 * @param {Document} documentContext Document containing the EOMap layout.
 * @param {string} selector CSS selector for one required layout element.
 * @return {Element} The matching layout element.
 * @throws {Error} If the required element is absent.
 */
function requireLayoutElement(documentContext, selector) {
    const element = documentContext.querySelector(selector);
    if (element === null) {
        throw new Error(`Required EOMap layout element is missing: ${selector}`);
    }
    return element;
}

/**
 * Keep the workspace panels readable while any panel has hover, keyboard input or a drag.
 * The stylesheet applies the entrance and exit delays to a single shared activity state.
 * @param {Document} doc Map viewer document, including native menus and modal editors.
 * @param {Element} app Workspace root whose data-panels-active attribute drives the fade.
 * @return {() => void} Detach all input listeners and restore the default panel presentation.
 */
function bindPanelActivity(doc, app) {
    const listeners = new AbortController();
    const options = {capture: true, signal: listeners.signal};
    /** @type {Set<number>} Hover-capable pointers currently over a panel. */
    const hovered = new Set();
    /** @type {Map<number, boolean>} Whether each held pointer started on a panel. */
    const pressed = new Map();
    let keyboard = true;
    let focused = false;
    let draggingPanel = false;

    /** @param {EventTarget|null} target Input target. @return {boolean} Whether it belongs to panel UI. */
    function inPanel(target) {
        return Boolean(target?.closest?.("[data-map-panel], .workbench-tools, [popover], .leaflet-control:not(.leaflet-control-attribution), dialog[open]"));
    }
    /** Apply the combined activity, keeping each held pointer with the surface where it started. @return {void} */
    function update() {
        const active = focused || draggingPanel || [...pressed.values()].includes(true) ||
            [...hovered].some(id => !pressed.has(id));
        if (app.getAttribute("data-panels-active") !== String(active)) {
            app.setAttribute("data-panels-active", String(active));
        }
    }
    /** @param {PointerEvent} event Pointer crossing, pressing or releasing a surface. @return {void} */
    function trackPointer(event) {
        const {type, pointerId} = event;
        if (type === "pointermove" && !keyboard && (!pressed.has(pointerId) || event.buttons)) return;
        let target = event.target;
        if (type === "pointerdown" || type === "pointermove") {
            keyboard = false;
            focused = false;
        }
        if (type === "pointerdown") pressed.set(pointerId, inPanel(target));
        if (type === "pointerout") target = event.relatedTarget;
        if (type === "pointerup" || type === "pointercancel") {
            pressed.delete(pointerId);
            target = type === "pointerup" ? doc.elementFromPoint(event.clientX, event.clientY) : null;
        } else if (type === "pointermove" && !event.buttons) {
            pressed.delete(pointerId);
        }
        if (event.pointerType !== "touch" && inPanel(target)) hovered.add(pointerId);
        else hovered.delete(pointerId);
        update();
    }
    for (const type of ["pointerover", "pointerout", "pointerdown", "pointerup", "pointercancel", "pointermove"]) {
        doc.addEventListener(type, trackPointer, options);
    }
    doc.addEventListener("keydown", event => {
        keyboard = true;
        focused = inPanel(event.target);
        update();
    }, options);
    for (const type of ["focusin", "focusout"]) {
        doc.addEventListener(type, event => {
            focused = keyboard && inPanel(type === "focusin" ? event.target : event.relatedTarget);
            update();
        }, options);
    }
    for (const type of ["dragstart", "dragend"]) {
        doc.addEventListener(type, event => {
            draggingPanel = type === "dragstart" && inPanel(event.target);
            update();
        }, options);
    }
    doc.defaultView.addEventListener("blur", () => {
        hovered.clear();
        pressed.clear();
        focused = false;
        draggingPanel = false;
        update();
    }, {signal: listeners.signal});
    update();
    return () => {
        listeners.abort();
        app.removeAttribute("data-panels-active");
    };
}

/**
 * @typedef {Object} WorkspacePanelOptions
 * @property {boolean} allowAddData Expose the Add data workspace for the map's available sources.
 * @property {boolean} allowMapContents Expose the Map layers destination.
 * @property {{catalog:boolean,mapContents:boolean}} [initialState] Initial disclosure
 * choices, independent of availability. Omission retains the current disclosures.
 */

/**
 * @typedef {Object} EomapLayoutDependencies
 * @property {() => void} invalidateMapSize Notifies the map after transitions.
 * @property {(open:boolean)=>void} [onCatalogChange] Coordinate visits when Add data opens or closes.
 * @property {(visible:boolean)=>void} [onPanelVisibility] Position controls that must remain available outside the closed panel.
 * @property {Document} [documentContext=globalThis.document] Layout document.
 * @property {(callback: () => void, delay: number) => *} [schedule]
 * Transition scheduler; defaults to the browser timer.
 * @property {boolean} [allowAddData=true] Expose the Add data workspace for the map's available sources.
 * @property {boolean} [allowMapContents=true] Expose the Map layers destination.
 * @property {{catalog:boolean,mapContents:boolean}} [initialState] Published initial
 * disclosures. When supplied, these take precedence over remembered layout.
 * @property {boolean} [allowOperationalStatus=true] Expose operational diagnostics.
 * @property {{read: () => string|null, write: (value: string) => boolean}|null}
 * [workspaceStorage=null] Optional failure-tolerant storage for panel states.
 */

/** Own the EOMap workspace-sidebar disclosure presentation. */
export class EomapLayoutController {
    /** @type {Map<() => void, Element|null>} Each subscription holds its panel while active. */
    #panelActivitySources = new Map();

    /** @type {ResizeObserver} Keep the map and panels below the workbench as its heading wraps. */
    #commandBarObserver;
    /** @type {number|null} Pending update to the space reserved above the map. */
    #commandHeightFrame = null;

    /**
     * Resolve and bind the static EOMap layout controls.
     *
     * @param {EomapLayoutDependencies} dependencies Injected presentation
     * dependencies.
     * @throws {TypeError} If invalidation or scheduling is not callable.
     * @throws {Error} If the static layout DOM contract is incomplete.
     */
    constructor({
        invalidateMapSize,
        onPanelVisibility,
        onCatalogChange,
        documentContext = globalThis.document,
        schedule = globalThis.setTimeout.bind(globalThis),
        allowAddData = true,
        allowMapContents = true,
        initialState,
        allowOperationalStatus = true,
        workspaceStorage = null,
    }) {
        if (typeof invalidateMapSize !== "function") {
            throw new TypeError("Map-size invalidation must be callable");
        }
        if (typeof schedule !== "function") {
            throw new TypeError("Layout transition scheduling must be callable");
        }
        this.invalidateMapSize = invalidateMapSize;
        this.onPanelVisibility = onPanelVisibility;
        this.onCatalogChange = onCatalogChange;
        this.documentContext = documentContext;
        this.schedule = schedule;
        this.allowAddData = allowAddData;
        this.allowMapContents = allowMapContents;
        this.allowOperationalStatus = allowOperationalStatus;
        this.workspaceStorage = workspaceStorage;
        this.appElement = requireLayoutElement(documentContext, "#app");
        this.mapElement = requireLayoutElement(documentContext, "#map");
        this.controlPanelElement = requireLayoutElement(
            documentContext,
            "#control-panel"
        );
        this.collapsePanelButton = requireLayoutElement(
            documentContext,
            "#collapse-panel"
        );
        this.openPanelButton = requireLayoutElement(
            documentContext,
            "#open-panel"
        );
        this.layerActionsOpener = requireLayoutElement(documentContext, "#open-map-layer-actions");
        this.layerActionsMenu = requireLayoutElement(documentContext, "#map-layer-actions-menu");
        this.operationalRegion = requireLayoutElement(
            documentContext,
            "#eomap-operational-status-region"
        );
        this.dataPanelLocked = false;
        this.workspaceNotice = requireLayoutElement(documentContext, "#workspace-lock-notice");
        this.dataControls = [requireLayoutElement(documentContext, "#eomap-tools-workbench"),
            this.operationalRegion, requireLayoutElement(documentContext, ".panel-footer"), this.layerActionsMenu];
        this.operationalToggle = requireLayoutElement(
            documentContext,
            "#toggle-operational-status"
        );
        this.operationalBody = requireLayoutElement(
            documentContext,
            "#eomap-operational-status-body"
        );
        this.operationalStatusIsExpanded =
            this.operationalToggle.getAttribute("aria-expanded") !== "false";
        this.controlPanelIsCollapsed =
            this.controlPanelElement.classList.contains("is-collapsed");

        this.boundOperationalToggle =
            this.#handleOperationalToggle.bind(this);
        this.boundDocumentKeydown = this.#handleDocumentKeydown.bind(this);
        this.boundCollapsePanel = this.#handleCollapsePanel.bind(this);
        this.boundOpenPanel = this.#handleOpenPanel.bind(this);
        this.operationalToggle.addEventListener(
            "click",
            this.boundOperationalToggle
        );
        this.documentContext.addEventListener(
            "keydown",
            this.boundDocumentKeydown
        );
        this.collapsePanelButton.addEventListener(
            "click",
            this.boundCollapsePanel
        );
        this.openPanelButton.addEventListener("click", this.boundOpenPanel);

        this.catalogToggle = requireLayoutElement(documentContext, "#toggle-catalog-workspace");
        this.closeCatalog = requireLayoutElement(documentContext, "#close-add-data");
        this.catalogRegion = requireLayoutElement(documentContext, "#eomap-catalog-region");
        this.layersHeading = requireLayoutElement(documentContext, "#map-layers-heading");
        this.layersRegion = requireLayoutElement(documentContext, "#eomap-map-layers-region");
        this.catalogOpen = false;
        this.layerInspection = false;
        this.boundCatalogToggle = () => this.#setCatalogOpen(this.catalogRegion.hidden);
        this.boundCloseCatalog = () => this.#setCatalogOpen(false);
        this.catalogToggle.addEventListener("click", this.boundCatalogToggle);
        this.closeCatalog.addEventListener("click", this.boundCloseCatalog);
        this.#applyInitialWorkspace(initialState ?? this.#readWorkspaceChoice());
        if (!allowOperationalStatus) this.operationalStatusIsExpanded = false;
        this.#synchronizeOperationalStatusPresentation();
        this.#synchronizeWorkspacePresentation();
        this.#synchronizeControlPanelPresentation();
        this.stopPanelActivity = bindPanelActivity(documentContext, this.appElement);
        const commands = requireLayoutElement(documentContext, "#workbench-commands");
        const view = documentContext.defaultView;
        this.#commandBarObserver = new view.ResizeObserver(([entry]) => {
            // The panels also observe their sizes. Resize them outside this notification cycle.
            if (this.#commandHeightFrame !== null) view.cancelAnimationFrame(this.#commandHeightFrame);
            const height = `${entry.borderBoxSize[0].blockSize}px`;
            this.#commandHeightFrame = view.requestAnimationFrame(() => {
                this.#commandHeightFrame = null;
                this.appElement.style.setProperty("--command-height", height);
            });
        });
        this.#commandBarObserver.observe(commands, {box: "border-box"});
    }

    /**
     * Apply one map's panel availability and optional initial disclosures before layer restoration.
     * Unavailable panels reject every opening request while retaining disclosure choices.
     * Focus leaves a disabled surface for an available disclosure, the sidebar opener or the map.
     * @param {WorkspacePanelOptions} options Resolved layout choices from browser composition.
     * @return {void}
     */
    setWorkspaceOptions({ allowAddData, allowMapContents, initialState }) {
        this.allowAddData = allowAddData;
        this.allowMapContents = allowMapContents;
        this.#applyInitialWorkspace(initialState);
        this.#synchronizeWorkspacePresentation();
        this.#synchronizeControlPanelPresentation();
        this.#scheduleMapInvalidation();
    }

    /** Cover the data controls and suspend their pointer, keyboard and compact-menu access.
     * The panel header remains usable. Unlocking restores the mounted destination and its controls.
     * @param {boolean} locked Whether the current map display is using the data workspace read-only.
     * @return {void}
     */
    setDataPanelLocked(locked) {
        if (locked === this.dataPanelLocked) return;
        this.dataPanelLocked = locked;
        const focused = this.documentContext.activeElement;
        const moveFocus = locked && this.dataControls.some(element => element.contains(focused));
        if (locked) {
            for (const popover of this.controlPanelElement.querySelectorAll(":popover-open")) popover.hidePopover();
            this.controlPanelElement.setAttribute("aria-describedby", "workspace-lock-notice");
        } else {
            this.controlPanelElement.removeAttribute("aria-describedby");
        }
        for (const element of this.dataControls) element.inert = locked;
        this.workspaceNotice.hidden = !locked;
        this.#synchronizeControlPanelPresentation();
        if (moveFocus) (this.controlPanelIsCollapsed ? this.openPanelButton : this.collapsePanelButton).focus();
    }

    /** Read the preferred panel visibility from this browser's previous map visit.
     * @return {{catalog:boolean,mapContents:boolean}|undefined} Saved panel choices, when available.
     */
    #readWorkspaceChoice() {
        try {
            const saved = JSON.parse(this.workspaceStorage?.read() ?? "null");
            if (typeof saved?.catalogOpen === "boolean" && typeof saved.mapLayersOpen === "boolean") {
                return { catalog: saved.catalogOpen, mapContents: saved.mapLayersOpen };
            }
        } catch { /* An unreadable preference leaves the normal startup destination in place. */ }
    }

    /** Apply the Add data preference and honor a published map's closed initial panel.
     * @param {{catalog:boolean,mapContents:boolean}|undefined} choice Initial or remembered choices.
     * @return {void}
     */
    #applyInitialWorkspace(choice) {
        if (choice) {
            this.catalogOpen = choice.catalog;
            this.controlPanelIsCollapsed = !(this.allowAddData && choice.catalog || this.allowMapContents && choice.mapContents);
        }
        this.catalogOpen = this.allowAddData && (this.catalogOpen || !this.allowMapContents);
    }

    /**
     * Set whether the complete workspace sidebar is visually collapsed.
     *
     * Workspace and operational disclosure states are retained so reopening
     * restores the user's context. A changed state schedules one map
     * invalidation after the layout transition and moves focus to the
     * corresponding persistent disclosure control. With no available workspace,
     * the sidebar stays unavailable and this request has no effect.
     *
     * @param {boolean} isCollapsed Whether the sidebar should be collapsed.
     * @return {void}
     */
    setControlPanelCollapsed(isCollapsed) {
        if (!this.allowAddData && !this.allowMapContents) return;
        if (isCollapsed === this.controlPanelIsCollapsed) {
            return;
        }
        this.controlPanelIsCollapsed = isCollapsed;
        this.#synchronizeControlPanelPresentation();
        this.#scheduleMapInvalidation();
        if (isCollapsed) {
            this.openPanelButton.focus();
        } else {
            this.collapsePanelButton.focus();
        }
    }

    /**
     * Expand one available semantic workspace by its layout-only name.
     *
     * This method lets the browser composition root respond to an explicit
     * feature presentation request without giving this controller feature
     * state or sibling implementation knowledge. Unavailable workspaces ignore
     * the request, including its focus and sidebar-opening effects.
     *
     * @param {"catalog"|"map-layers"} name Workspace name.
     * @param {boolean} [moveFocus=false] Whether its button or heading receives focus.
     * @return {void}
     * @throws {RangeError} If the name is outside the static layout contract.
     */
    showWorkspace(name, moveFocus = false) {
        if (name !== "catalog" && name !== "map-layers") {
            throw new RangeError(`Unknown EOMap workspace: ${name}`);
        }
        const catalog = name === "catalog";
        if (this.dataPanelLocked || !(catalog ? this.allowAddData : this.allowMapContents)) return;
        if (this.controlPanelIsCollapsed) {
            this.controlPanelIsCollapsed = false;
            this.#synchronizeControlPanelPresentation();
            this.#scheduleMapInvalidation();
        }
        if (catalog) this.#setCatalogOpen(true);
        if (moveFocus) (catalog ? this.catalogToggle : this.layersHeading).focus();
    }

    /**
     * Notify the map after a feature-neutral layout allocation changes.
     *
     * The browser composition root uses this boundary for CSS-driven changes,
     * such as the progressive Catalog inspector, without exposing feature
     * identity or state to the layout controller.
     *
     * @return {void}
     */
    notifyLayoutChange() {
        this.#scheduleMapInvalidation();
    }

    /** Reflect map-tool layout on the app shell without inspecting tool contents.
     * CSS retains responsibility for desktop/mobile dimensions. Unchanged values
     * do not rewrite attributes; the existing map ResizeObserver handles resizing.
     * @param {Object} layout Presentation supplied by the browser composition root.
     * @param {boolean} layout.open Whether the map-tool popover is open.
     * @param {boolean} layout.expanded Whether it occupies space for an active panel.
     * @param {boolean} layout.wide Whether its active panel uses the wider layout.
     * @param {boolean} layout.tall Whether the active task needs a taller sheet on a phone.
     * @param {number} layout.toolbarHeight Measured map-tool toolbar height in CSS pixels.
     * @return {void}
     */
    setInspectionLayout({ open, expanded, wide, tall, toolbarHeight }) {
        for (const [name, value] of Object.entries({ open, expanded, wide, tall })) {
            const attribute = `data-inspection-${name}`;
            const text = String(value);
            if (this.appElement.getAttribute(attribute) !== text) {
                this.appElement.setAttribute(attribute, text);
            }
        }
        const height = `${toolbarHeight}px`;
        if (this.appElement.style.getPropertyValue("--map-tools-height") !== height) {
            this.appElement.style.setProperty("--map-tools-height", height);
        }
    }

    /**
     * Keep a panel opaque while any registered interaction is using it.
     * Direct panel input still reveals the whole workspace using the configured timings.
     * @param {Element} panel Workspace surface whose opacity is controlled by the stylesheet.
     * @param {(publish:(active:boolean)=>void)=>()=>void} subscribe Publish current activity
     * immediately and on changes. Return a function that stops publication.
     * @return {()=>void} Disconnect this source and release its contribution to the panel.
     */
    registerPanelActivitySource(panel, subscribe) {
        const sources = this.#panelActivitySources;
        /** Apply this source's state alongside any others that hold the same panel.
         * @param {boolean} active Whether this interaction needs the panel to stay readable.
         * @return {void}
         */
        function publish(active) {
            if (!sources.has(disconnect)) return;
            sources.set(disconnect, active ? panel : null);
            panel.classList.toggle("is-panel-active", [...sources.values()].includes(panel));
        }
        /** Release this binding and ignore subsequent deliveries from its source. @return {void} */
        function disconnect() {
            if (!sources.has(disconnect)) return;
            publish(false);
            sources.delete(disconnect);
            unsubscribe();
        }
        sources.set(disconnect, null);
        const unsubscribe = subscribe(publish);
        return disconnect;
    }

    /**
     * Release panel activity subscriptions, DOM listeners and scheduled input bindings.
     *
     * Already scheduled invalidations still complete, matching browser timer
     * behavior; subsequent layout-control events no longer change state.
     *
     * @return {void}
     */
    destroy() {
        this.#commandBarObserver.disconnect();
        if (this.#commandHeightFrame !== null) {
            this.documentContext.defaultView.cancelAnimationFrame(this.#commandHeightFrame);
        }
        for (const disconnect of this.#panelActivitySources.keys()) disconnect();
        this.stopPanelActivity();
        this.operationalToggle.removeEventListener(
            "click",
            this.boundOperationalToggle
        );
        this.documentContext.removeEventListener(
            "keydown",
            this.boundDocumentKeydown
        );
        this.collapsePanelButton.removeEventListener(
            "click",
            this.boundCollapsePanel
        );
        this.openPanelButton.removeEventListener("click", this.boundOpenPanel);
        this.catalogToggle.removeEventListener("click", this.boundCatalogToggle);
        this.closeCatalog.removeEventListener("click", this.boundCloseCatalog);
    }

    /** Place the inspected copy next to its layer row without changing the saved Add data choice.
     * @param {boolean} visible Whether a layer or its related source is visible.
     * @return {void}
     */
    setLayerInspection(visible) {
        this.layerInspection = visible;
        if (this.catalogOpen) this.#synchronizeWorkspacePresentation();
    }

    /** Set the mounted Catalog aside for point and table comparisons, without
     * closing the search or writing a different workspace preference.
     * @param {string|null} [name] Requested tool or directory.
     * @return {void}
     */
    showTools(name) {
        if ((name === "point" || name === "raster-series") && this.catalogOpen && this.allowMapContents &&
            !this.dataPanelLocked && !this.documentContext.querySelector("#keep-catalog-open")?.checked) {
            this.catalogOpen = false;
            this.#synchronizeWorkspacePresentation();
            this.#scheduleMapInvalidation();
        }
        this.appElement.classList.toggle("is-browsing-catalog", false);
    }

    /** Toggle Add data without replacing the layer list or rebuilding either column.
     * @param {boolean} open Whether to display the source browser.
     * @return {void}
     */
    #setCatalogOpen(open) {
        const catalogVisible = !this.catalogRegion.hidden;
        if (this.dataPanelLocked || !this.allowAddData || open === catalogVisible) return;
        if (!this.allowMapContents && !open) return;
        this.catalogOpen = open;
        this.onCatalogChange?.(open);
        this.#synchronizeWorkspacePresentation();
        this.#scheduleMapInvalidation();
        this.workspaceStorage?.write(JSON.stringify({catalogOpen: open, mapLayersOpen: this.allowMapContents}));
        if (!open && this.documentContext.activeElement !== this.catalogToggle) this.catalogToggle.focus();
    }

    /** Keep permitted layers visible and move focus out of panels that become unavailable.
     * @return {void}
     */
    #synchronizeWorkspacePresentation() {
        const showCatalog = this.catalogOpen && !this.layerInspection;
        const focused = this.documentContext.activeElement;
        const lostFocus = (!this.allowAddData && focused === this.catalogToggle) ||
            (!showCatalog && (this.catalogRegion.contains(focused) || focused === this.closeCatalog)) ||
            (!this.allowMapContents && (this.layersRegion.contains(focused) || focused === this.layersHeading));
        this.catalogToggle.hidden = this.catalogToggle.disabled = !this.allowAddData;
        this.catalogToggle.setAttribute("aria-expanded", String(showCatalog));
        this.closeCatalog.hidden = !showCatalog || !this.allowMapContents;
        this.catalogRegion.inert = !showCatalog;
        this.catalogRegion.hidden = !showCatalog;
        this.catalogRegion.setAttribute("aria-hidden", String(!showCatalog));
        this.layersHeading.hidden = this.layersRegion.hidden = !this.allowMapContents;
        this.layersRegion.setAttribute("aria-hidden", String(!this.allowMapContents));
        this.appElement.classList.toggle("is-expanded-map-layers-workspace", this.allowMapContents);
        this.appElement.classList.toggle("is-expanded-catalog-workspace", showCatalog);
        this.appElement.classList.toggle("is-browsing-catalog", showCatalog);
        if (lostFocus) {
            const target = this.allowAddData ? this.catalogToggle : this.allowMapContents ? this.layersHeading : this.mapElement;
            const showOpener = this.controlPanelIsCollapsed && (this.allowAddData || this.allowMapContents);
            (showOpener ? this.openPanelButton : target).focus();
        }
    }

    /**
     * Apply the expanded/collapsed operational-status presentation.
     *
     * @return {void}
     */
    #synchronizeOperationalStatusPresentation() {
        this.operationalToggle.hidden = !this.allowOperationalStatus;
        this.operationalRegion.hidden = !this.allowOperationalStatus;
        this.operationalRegion.classList.toggle(
            "is-collapsed",
            !this.operationalStatusIsExpanded
        );
        this.operationalToggle.setAttribute(
            "aria-expanded",
            String(this.operationalStatusIsExpanded)
        );
        this.operationalBody.hidden = !this.operationalStatusIsExpanded;
        this.operationalBody.setAttribute(
            "aria-hidden",
            String(!this.operationalStatusIsExpanded)
        );
    }

    /** Show the folded map header when its panel is closed and keep keyboard focus on an available control.
     * @return {void}
     */
    #synchronizeControlPanelPresentation() {
        const focused = this.documentContext.activeElement;
        const unavailable = !this.allowAddData && !this.allowMapContents;
        const collapsed = this.controlPanelIsCollapsed || unavailable;
        this.onPanelVisibility?.(!collapsed);
        const compactLayerActions = collapsed && this.allowMapContents && !this.dataPanelLocked;
        const focusOnLayerActions = this.layerActionsMenu.contains(focused) || focused === this.layerActionsOpener;
        this.layerActionsMenu.hidePopover();
        this.layerActionsOpener.hidden = !compactLayerActions;
        for (const [button, label] of [[this.collapsePanelButton, "Hide panel"], [this.openPanelButton, "Show map panel"]]) {
            button.setAttribute("aria-label", label);
            button.title = label;
        }
        this.controlPanelElement.hidden = unavailable;
        this.appElement.classList.toggle("is-workspace-unavailable", unavailable);
        this.controlPanelElement.classList.toggle(
            "is-collapsed",
            collapsed
        );
        this.appElement.classList.toggle(
            "is-control-panel-collapsed",
            collapsed
        );
        this.controlPanelElement.setAttribute(
            "aria-hidden",
            String(collapsed)
        );
        if (collapsed) {
            this.controlPanelElement.setAttribute("inert", "");
        } else {
            this.controlPanelElement.removeAttribute("inert");
        }
        this.controlPanelElement.inert = collapsed;
        this.collapsePanelButton.setAttribute(
            "aria-expanded",
            String(!collapsed)
        );
        this.openPanelButton.setAttribute(
            "aria-expanded",
            String(!collapsed)
        );
        this.openPanelButton.hidden = unavailable || !collapsed;
        this.openPanelButton.disabled = unavailable;
        if (collapsed && (this.controlPanelElement.contains(focused) ||
            (unavailable && focused === this.openPanelButton) || (focusOnLayerActions && !compactLayerActions))) {
            (unavailable ? this.mapElement : this.openPanelButton).focus();
        } else if (!collapsed && (focused === this.openPanelButton || focusOnLayerActions)) {
            this.collapsePanelButton.focus();
        }
    }

    /** Schedule one map resize after the visual transition. @return {void} */
    #scheduleMapInvalidation() {
        this.schedule(
            this.invalidateMapSize,
            CONTROL_PANEL_TRANSITION_MILLISECONDS
        );
    }

    /** Toggle compact operational-status details. @return {void} */
    #handleOperationalToggle() {
        if (!this.allowOperationalStatus) return;
        this.operationalStatusIsExpanded =
            !this.operationalStatusIsExpanded;
        this.#synchronizeOperationalStatusPresentation();
        this.#scheduleMapInvalidation();
    }

    /**
     * Collapse the closest active layout disclosure when Escape is pressed.
     *
     * Native form controls retain Escape. The focused expanded disclosure
     * closes before the complete sidebar. Nested presentation controls can
     * stop the event before it reaches this document-level handler.
     *
     * @param {KeyboardEvent} keyboardEvent Document keyboard event.
     * @return {void}
     */
    #handleDocumentKeydown(keyboardEvent) {
        if (keyboardEvent.key !== "Escape" || this.documentContext.querySelector("#map-layer-actions-menu:popover-open")) {
            return;
        }
        const focusedElement = this.documentContext.activeElement;
        if (this.#focusOwnsEscape(focusedElement)) {
            return;
        }
        if (
            this.operationalStatusIsExpanded &&
            focusedElement !== null &&
            focusedElement !== undefined &&
            (this.operationalToggle === focusedElement ||
                this.operationalRegion.contains(focusedElement))
        ) {
            keyboardEvent.preventDefault();
            this.operationalStatusIsExpanded = false;
            this.#synchronizeOperationalStatusPresentation();
            this.#scheduleMapInvalidation();
            this.operationalToggle.focus();
            return;
        }
        if (!this.controlPanelIsCollapsed && this.controlPanelElement.contains(focusedElement)) {
            keyboardEvent.preventDefault();
            if (!this.catalogRegion.hidden && this.allowMapContents && !this.dataPanelLocked) this.#setCatalogOpen(false);
            else this.setControlPanelCollapsed(true);
        }
    }

    /**
     * Report whether the focused native input should retain Escape handling.
     *
     * @param {Element|null} focusedElement Current document focus target.
     * @return {boolean} Whether the layout controller must ignore Escape.
     */
    #focusOwnsEscape(focusedElement) {
        if (focusedElement === null || focusedElement === undefined) {
            return false;
        }
        return ["INPUT", "SELECT", "TEXTAREA"].includes(
            focusedElement.tagName
        );
    }

    /** Collapse the complete workspace sidebar. @return {void} */
    #handleCollapsePanel() {
        this.setControlPanelCollapsed(true);
    }

    /** Reopen the complete workspace sidebar. @return {void} */
    #handleOpenPanel() {
        this.setControlPanelCollapsed(false);
    }
}

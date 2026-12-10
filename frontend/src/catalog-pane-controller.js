/**
 * Show catalog results and selected-dataset details in the available screen space.
 *
 * In authoring mode, Catalog search and results remain available. The selected
 * Item opens next to results when space permits. The same inspector opens
 * inside Map layers for a retained view and returns to its originating row.
 * A supplied dialog presents only included-layer metadata in a shared viewer.
 */

/**
 * @typedef {Object} CatalogPaneControls
 * @property {(options?: CatalogPaneFocusOptions) => void} showInspector
 * Reveals the selected Item's metadata on explicit request.
 * @property {(options?: CatalogPaneFocusOptions) => void} showResults Hides
 * the selected-Item inspector and returns to the results presentation.
 * @property {() => boolean} isShowingMapLayer Whether the visible inspector belongs to Map layers.
 * @property {() => boolean} isInspectorVisible Reports whether the selected
 * Item is currently presented.
 */

/**
 * @typedef {Object} CatalogPaneFocusOptions
 * @property {boolean} [moveFocus=false] Whether to move focus to the heading
 * of the pane being shown.
 * @property {HTMLElement|null} [returnFocusTarget=null] Result control to focus
 * when returning from details, if it still exists in the current results.
 * @property {boolean} [fromMapLayers=false] Present details in the retained layer list.
 * @property {() => HTMLElement|null} [getLayerOpener] Find the originating row after a list refresh.
 * @property {() => void} [onDismiss] Notify the caller once when the inspector
 * closes, after any focus restoration.
 */

/**
 * Connect the catalog's results, dataset details and back controls.
 *
 * @param {Document} documentContext Document containing the Catalog workspace.
 * @param {() => void} [onLayoutChange=() => {}] Notifies the composition root
 * when progressive inspector visibility changes the workspace allocation.
 * @param {Object} [options] Presentation options supplied by composition.
 * @param {HTMLDialogElement|null} [options.detailsDialog=null] Present included-layer
 * metadata in this dialog instead of opening the catalog browser.
 * @param {HTMLElement|null} [options.mapLayersPane=null] Workspace that hosts retained layer information.
 * @return {CatalogPaneControls} Controls for opening details or returning to results.
 * @throws {TypeError} When the layout-change notifier is not callable.
 * @throws {Error} When required Catalog pane markup is absent.
 */
export function initializeCatalogPaneControls(
    documentContext = document,
    onLayoutChange = () => {},
    { detailsDialog = null, mapLayersPane = null } = {}
) {
    if (typeof onLayoutChange !== "function") {
        throw new TypeError("Catalog layout-change notifier must be callable");
    }
    const requiredElements = {
        layout: "#catalog-layout",
        resultsPane: "#catalog-results-pane",
        resultsBody: "#catalog-results-body",
        resultsHeading: "#catalog-results-heading",
        inspectorPane: "#catalog-item-inspector",
        inspectorBody: "#catalog-inspector-body",
        inspectorHeading: "#catalog-inspector-heading",
        closeItemDetails: "#close-catalog-item-details"
    };
    const elements = Object.fromEntries(
        Object.entries(requiredElements).map(([key, selector]) => [
            key,
            documentContext.querySelector(selector)
        ])
    );
    const missingElement = Object.entries(elements).find(
        ([, element]) => element === null
    );
    if (missingElement !== undefined) {
        throw new Error(
            `Catalog panes require ${requiredElements[missingElement[0]]}`
        );
    }
    let returnFocusTarget = null;
    let onInspectorDismiss = null;
    let fromMapLayers = false;
    let getLayerOpener = null;
    if (detailsDialog) detailsDialog.append(elements.inspectorPane);

    /**
     * Apply inspector visibility and notify its caller after closing.
     *
     * @param {boolean} isVisible Whether the inspector is presented.
     * @param {CatalogPaneFocusOptions} [options={}] Focus behavior.
     * @return {void}
     */
    function setInspectorVisible(isVisible, { moveFocus = false } = {}) {
        const visibilityChanged = elements.inspectorPane.hidden === isVisible;
        elements.inspectorPane.hidden = !isVisible;
        elements.inspectorPane.setAttribute(
            "aria-hidden",
            String(!isVisible)
        );
        elements.inspectorBody.hidden = !isVisible;
        elements.layout.classList.toggle(
            "is-catalog-inspector-visible",
            isVisible && !fromMapLayers
        );
        elements.layout.classList.toggle(
            "is-catalog-inspector-collapsed",
            !isVisible || fromMapLayers
        );
        elements.inspectorPane.scrollTop = 0;
        elements.inspectorBody.scrollTop = 0;
        if (detailsDialog) {
            if (isVisible && !detailsDialog.open) detailsDialog.showModal();
            if (!isVisible && detailsDialog.open) detailsDialog.close();
        }

        if (!isVisible && fromMapLayers && !detailsDialog) elements.layout.append(elements.inspectorPane);
        if (moveFocus) {
            const opener = getLayerOpener?.() ?? (returnFocusTarget?.isConnected ? returnFocusTarget : null);
            const target = isVisible ? elements.inspectorHeading : opener ??
                (fromMapLayers || detailsDialog ? documentContext.querySelector("#toggle-map-layers") : elements.resultsHeading);
            target.focus();
        }
        if (!isVisible) {
            fromMapLayers = false;
            getLayerOpener = null;
            elements.inspectorPane.classList.toggle("is-retained-layer", false);
        }
        if (visibilityChanged) {
            if (!isVisible) {
                const onDismiss = onInspectorDismiss;
                onInspectorDismiss = null;
                onDismiss?.();
            }
            onLayoutChange();
        }
    }

    /**
     * Returns from the active inspector without closing the Catalog workspace.
     *
     * @param {KeyboardEvent} event Keyboard event dispatched within inspector.
     * @return {void}
     */
    function handleInspectorKeydown(event) {
        if (event.key !== "Escape" || elements.inspectorPane.hidden) {
            return;
        }
        event.preventDefault();
        event.stopPropagation();
        setInspectorVisible(false, { moveFocus: true });
    }

    setInspectorVisible(!elements.inspectorPane.hidden);
    detailsDialog?.addEventListener("cancel", (event) => {
        event.preventDefault();
        setInspectorVisible(false, { moveFocus: true });
    });

    elements.closeItemDetails.addEventListener("click", () => {
        setInspectorVisible(false, { moveFocus: true });
    });
    elements.inspectorPane.addEventListener(
        "keydown",
        handleInspectorKeydown
    );

    return Object.freeze({
        /**
         * Reveal metadata and remember where to return focus and report dismissal.
         *
         * @param {CatalogPaneFocusOptions} [options={}] Focus and dismissal behavior.
         * @return {void}
         */
        showInspector(options = {}) {
            const showMapLayer = options.fromMapLayers === true;
            if (!elements.inspectorPane.hidden && showMapLayer !== fromMapLayers) setInspectorVisible(false);
            fromMapLayers = showMapLayer;
            getLayerOpener = options.getLayerOpener ?? null;
            if (!detailsDialog && mapLayersPane) {
                (fromMapLayers ? mapLayersPane : elements.layout).append(elements.inspectorPane);
            }
            elements.inspectorPane.classList.toggle("is-retained-layer", fromMapLayers);
            const backLabel = fromMapLayers || detailsDialog ? "Back to Map layers" : "Back to catalog results";
            elements.closeItemDetails.setAttribute("aria-label", backLabel);
            elements.closeItemDetails.title = backLabel;
            returnFocusTarget = options.returnFocusTarget ?? null;
            onInspectorDismiss = options.onDismiss ?? null;
            setInspectorVisible(true, options);
        },

        /**
         * Returns to results and optionally focuses their heading.
         *
         * @param {CatalogPaneFocusOptions} [options={}] Focus behavior.
         * @return {void}
         */
        showResults(options = {}) {
            setInspectorVisible(false, options);
        },

        /**
         * Reports the current inspector presentation state.
         *
         * @return {boolean} True when the selected-Item pane is visible.
         */
        isInspectorVisible() {
            return !elements.inspectorPane.hidden;
        },

        /** Whether background catalog updates should leave retained information in place. @return {boolean} */
        isShowingMapLayer() { return fromMapLayers; }
    });
}

/** @typedef {"catalog"|"uploads"|"shared"} AddDataSourceName Source shown in the Add data workspace. */

/** Bind the Add data shortcut and source picker, keeping each source's search and results mounted.
 * @param {Document} doc Map viewer document.
 * @param {(name:AddDataSourceName)=>void} onSelect Reveal the workspace and prepare the chosen source before focusing its search.
 * @return {{open:(name:AddDataSourceName)=>void,setAvailableSources:(sources:Record<AddDataSourceName,boolean>)=>void}}
 * Controls to apply the map's available sources or open one from a layer action.
 */
export function initializeDataSources(doc, onSelect) {
    const bar = doc.querySelector("#add-data-actions");
    const shortcut = doc.querySelector("#toggle-catalog-workspace");
    const picker = doc.querySelector("#choose-data-source");
    const label = doc.querySelector("#data-source-name");
    const menu = doc.querySelector("#data-source-options");
    const choices = Array.from(menu.querySelectorAll("button"));
    const panes = {catalog: doc.querySelector("#catalog-layout"), uploads: doc.querySelector("#source-uploads"),
        shared: doc.querySelector("#source-shared")};
    let availableChoices = [];

    /** Display one source without opening the workspace or moving focus during map startup.
     * @param {string} name Source to show, or an empty string when none are available.
     * @return {void}
     */
    function showPane(name) {
        for (const [key, pane] of Object.entries(panes)) pane.hidden = key !== name;
        for (const choice of choices) {
            const current = choice.value === name;
            choice.setAttribute("aria-current", String(current));
            choice.autofocus = current;
            if (current) label.textContent = choice.textContent;
        }
    }

    /** Select an available source and focus its search after revealing the workspace.
     * @param {AddDataSourceName} name Source requested by the user.
     * @return {void}
     */
    function openSource(name) {
        if (shortcut.disabled || !availableChoices.some(choice => choice.value === name)) return;
        menu.hidePopover();
        showPane(name);
        onSelect(name);
        panes[name].querySelector('input[type="search"]').focus({preventScroll: true});
    }
    // Workspace navigation handles the primary button before its click bubbles to this group.
    bar.addEventListener("click", event => {
        const choice = event.target.closest("button[value]");
        if (choice) openSource(choice.value);
    });
    bar.addEventListener("keydown", event => {
        if (event.target === picker && !picker.hidden && event.key === "ArrowDown") {
            event.preventDefault();
            menu.showPopover({source: picker});
            return;
        }
        if (!menu.matches(":popover-open")) return;
        if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            menu.hidePopover();
            picker.focus();
        } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
            event.preventDefault();
            const step = event.key === "ArrowDown" ? 1 : -1;
            const index = availableChoices.indexOf(doc.activeElement);
            availableChoices[(index + step + availableChoices.length) % availableChoices.length].focus();
        }
    });
    return {
        open: openSource,
        /** Choose the primary Add data destination and the alternatives offered in its menu.
         * @param {Record<AddDataSourceName,boolean>} sources Source availability for this map.
         * @return {void}
         */
        setAvailableSources(sources) {
            menu.hidePopover();
            for (const choice of choices) choice.hidden = !sources[choice.value];
            availableChoices = choices.filter(choice => !choice.hidden);
            picker.hidden = availableChoices.length < 2;
            shortcut.value = availableChoices[0]?.value ?? "";
            shortcut.title = shortcut.value === "uploads" ? "Open your uploads" : "Search catalog";
            showPane(shortcut.value);
        },
    };
}

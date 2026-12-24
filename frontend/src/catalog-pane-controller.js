/** Keep dataset and layer visits beside their originating list, independent of the active map tool. */

/** @typedef {Object} DetailsVisit
 * @property {string} title Subject to show in the heading and Open views.
 * @property {(visible:boolean)=>void} [onVisibility] Mark the originating copy while it or its source is visible.
 * @property {boolean} [keepFocus] Leave keyboard focus in the list while following a layer name.
 * @property {string} context Object type and origin.
 * @property {HTMLElement} content Read-only properties and commands for this exact object.
 * @property {string} destination Named return destination.
 * @property {()=>HTMLElement|null} opener Find the originating control after a list refresh.
 * @property {boolean} [catalogActions] Show the selected Catalog Item's commands.
 * @property {(previous:Object|null)=>Promise<void>} [refreshAccess] Check the current dataset without opening another visit.
 * @property {boolean} [fromCatalog] The visit originated in the Add data search results.
 * @property {string} [layerKey] Retained copy to follow across renames and reordering.
 * @property {(layer:import("./map-layers/layer-stack-view.js").MapLayerStackSnapshot)=>boolean} [matches] Check whether the layer still refers to this result.
 * @property {(layer:import("./map-layers/layer-stack-view.js").MapLayerStackSnapshot,position:number)=>string} [update] Refresh copy properties and return the current type and origin for the heading.
 */

/** Bind the workspace inspector and retain the originating copy while reading its source.
 * @param {Document} doc Workbench document.
 * @param {(title:string|null)=>void} setTitle Publish the retained title to Open views, or null after dismissal.
 * @param {()=>void} showMapPanel Restore the originating list before revealing details and focusing its heading.
 * @returns {{showInspector:(visit:DetailsVisit,related?:boolean)=>AbortSignal,
 * openAfterLookup:(context:AbortSignal,read:(signal:AbortSignal)=>Promise<Object>,open:(item:Object)=>void)=>Promise<void>,
 * close:(moveFocus?:boolean)=>void, suspend:()=>void, closeCatalogResult:()=>void, refreshAccess:(previous:Object|null)=>Promise<void>|undefined,
 * refreshLayer:(layers:import("./map-layers/layer-stack-view.js").MapLayerStackSnapshot[])=>void}} Inspector lifecycle.
 */
export function initializeCatalogPaneControls(doc, setTitle, showMapPanel) {
    const backButton = doc.querySelector("#catalog-details-back");
    const expand = doc.querySelector("#expand-catalog-details");
    const pane = doc.querySelector("#catalog-item-inspector");
    const body = doc.querySelector("#catalog-inspector-body");
    const content = doc.querySelector("#catalog-inspector-content");
    const heading = doc.querySelector("#catalog-inspector-heading");
    const context = doc.querySelector("#catalog-item-context");
    /** @type {DetailsVisit|null} */
    let current = null;
    /** @type {DetailsVisit|null} */
    let parent = null;
    let parentScroll = 0;
    /** @type {AbortController|null} */
    let request = null;
    /** @type {AbortController|null} Pending navigation, separate from reads for the displayed visit. */
    let lookup = null;

    /** Update the subject without replacing the workbench controls. @return {void} */
    function updateHeading() {
        context.textContent = current.context;
        heading.textContent = heading.title = current.title;
        pane.dataset.catalogActions = String(Boolean(current.catalogActions));
        backButton.textContent = backButton.title = "Back to " + current.destination;
        setTitle(current.title);
    }

    /** Change the reading width without expanding a tool or adding a visit.
     * @param {boolean} wide Whether to use the remaining workspace.
     * @returns {void}
     */
    function setExpanded(wide) {
        pane.dataset.expanded = String(wide);
        expand.setAttribute("aria-pressed", String(wide));
        expand.title = wide ? "Restore details width" : "Expand details";
        expand.setAttribute("aria-label", expand.title);
    }

    /** Hide the visit for another task without discarding its content or pending reads. @returns {void} */
    function suspend() {
        if (pane.hidden) return;
        pane.hidden = true;
        (parent ?? current).onVisibility?.(false);
    }

    /** Restore the map panel and visit, keeping focus in the list during layer navigation.
     * @param {boolean} [keepFocus=false] Skip moving focus to the heading.
     * @returns {void}
     */
    function reveal(keepFocus = false) {
        if (pane.hidden) {
            showMapPanel();
            pane.hidden = false;
            (parent ?? current).onVisibility?.(true);
        }
        if (!keepFocus) heading.focus({preventScroll: true});
    }

    /** Restore the logical opener, or the nearest available surface after a refresh.
     * @param {DetailsVisit} visit Dismissed details.
     * @return {void}
     */
    function restoreFocus(visit) {
        const opener = visit.opener();
        if (opener?.isConnected) opener.focus({preventScroll: !visit.layerKey});
        if (!opener || doc.activeElement !== opener) {
            const fallback = current ? heading : doc.querySelector(visit.layerKey ? "#map-layers-heading" : "#catalog-search");
            fallback.focus({preventScroll: true});
            if (doc.activeElement !== fallback) doc.querySelector("#map").focus({preventScroll: true});
        }
    }

    /** Dismiss both levels, cancel source reads and drop the previous object's content.
     * @param {boolean} [moveFocus=false] Return to the originating surface on user dismissal.
     * @return {void}
     */
    function close(moveFocus = false) {
        lookup?.abort();
        if (!current) return;
        const origin = parent ?? current;
        suspend();
        current = parent = null;
        request.abort();
        request = null;
        setTitle(null);
        setExpanded(false);
        heading.textContent = heading.title = context.textContent = "";
        delete pane.dataset.catalogActions;
        content.replaceChildren();
        if (moveFocus) restoreFocus(origin);
    }

    /** Go up one level, keeping the original disclosure state and reading position.
     * @return {void}
     */
    function back() {
        if (!parent) return close(true);
        lookup?.abort();
        const source = current;
        current = parent;
        parent = null;
        updateHeading();
        content.replaceChildren(current.content);
        body.scrollTop = parentScroll;
        restoreFocus(source);
    }

    backButton.addEventListener("click", back);
    expand.addEventListener("click", () => setExpanded(pane.dataset.expanded !== "true"));
    pane.addEventListener("keydown", event => {
        if (event.key !== "Escape" || event.defaultPrevented || event.isComposing || event.repeat) return;
        event.preventDefault();
        event.stopPropagation();
        back();
    });
    doc.querySelector("#map-inspection-tab-details").addEventListener("click", () => reveal());
    doc.querySelector("#close-catalog-item-details").addEventListener("click", () => close(true));
    doc.querySelector("#close-open-details").addEventListener("click", () => close());

    return {
        /** Open the chosen dataset only if no newer visit or map has superseded the lookup.
         * @param {AbortSignal} context Cancel when the originating context ends.
         * @param {(signal:AbortSignal)=>Promise<Object>} read Retrieve the authoritative Catalog Item.
         * @param {(item:Object)=>void} open Select the Item and retain the originating control for Back.
         * @returns {Promise<void>} Completion after opening the dataset or abandoning an obsolete request.
         * @throws {Error} If the current lookup or selection fails.
         */
        async openAfterLookup(context, read, open) {
            lookup?.abort();
            const pending = new AbortController();
            lookup = pending;
            const signal = AbortSignal.any([context, pending.signal]);
            let item;
            try { item = await read(signal); }
            catch (error) {
                if (!signal.aborted) throw error;
                return;
            } finally {
                if (lookup === pending) lookup = null;
            }
            if (!signal.aborted) open(item);
        },
        /** Show one copy or dataset. A related source keeps its originating copy mounted in memory.
         * @param {DetailsVisit} visit New subject.
         * @param {boolean} [related=false] Open a dataset from the inspected layer.
         * @returns {AbortSignal} Cancel pending reads on dismissal or replacement.
         */
        showInspector(visit, related = false) {
            lookup?.abort();
            if (related && current?.layerKey) {
                parent = current;
                parentScroll = body.scrollTop;
                visit.destination = parent.title;
            } else {
                suspend();
                request?.abort();
                request = new AbortController();
                parent = null;
            }
            current = visit;
            updateHeading();
            content.replaceChildren(visit.content);
            reveal(visit.keepFocus);
            body.scrollTop = 0;
            return request.signal;
        },
        close,
        /** Refresh only the dataset still being inspected.
         * @param {Object|null} previous Dataset where a key was entered, if any.
         * @return {Promise<void>|undefined} Completion when the visit has access controls.
         */
        refreshAccess(previous) { return current?.refreshAccess?.(previous); },
        suspend,
        /** Dismiss the search result when Add data closes, retaining visits opened elsewhere.
         * @returns {void}
         */
        closeCatalogResult() {
            if (current?.fromCatalog) close();
        },
        /** Update only the inspected copy. Removal retires its return path and actions.
         * Refresh the name and origin even while reading the copy's source.
         * @param {import("./map-layers/layer-stack-view.js").MapLayerStackSnapshot[]} layers Current drawing order.
         * @return {void}
         */
        refreshLayer(layers) {
            const visit = parent ?? current;
            if (!visit?.layerKey) return;
            const index = layers.findIndex(layer => layer.key === visit.layerKey);
            if (index < 0 || (visit.matches && !visit.matches(layers[index]))) {
                return close(pane.contains(doc.activeElement));
            }
            const layer = layers[index];
            const layerContext = visit.update(layer, index + 1);
            if (visit.title === layer.label && visit.context === layerContext) return;
            visit.context = layerContext;
            visit.title = layer.label;
            if (parent) current.destination = layer.label;
            updateHeading();
        },
    };
}

/** @typedef {"catalog"|"uploads"|"drawings"|"shared"} AddDataSourceName Source shown in the Add data workspace. */

/** Connect Add data and its source menu to the mounted searches and results.
 * Opening the menu reveals the current source without moving focus into its search.
 * @param {Document} doc Map viewer document.
 * @param {(name:AddDataSourceName,uploadId?:string)=>void} onSelect Reveal the workspace and prepare the named source.
 * @return {{open:(name:AddDataSourceName,uploadId?:string)=>void,setAvailableSources:(sources:Record<AddDataSourceName,boolean>)=>void}}
 * Controls to apply the map's available sources or open one from a layer action.
 */
export function initializeDataSources(doc, onSelect) {
    const bar = doc.querySelector("#add-data-actions");
    const shortcut = doc.querySelector("#toggle-catalog-workspace");
    const picker = doc.querySelector("#choose-data-source");
    const label = doc.querySelector("#data-source-name");
    const close = doc.querySelector("#close-add-data");
    const menu = doc.querySelector("#data-source-options");
    const choices = Array.from(menu.querySelectorAll("button"));
    const panes = {catalog: doc.querySelector("#catalog-layout"), uploads: doc.querySelector("#source-uploads"),
        drawings: doc.querySelector("#source-drawings"), shared: doc.querySelector("#source-shared")};
    let availableChoices = [];

    /** Show one source and update its header and menu labels without moving focus.
     * @param {string} name Source to show, or an empty string when none are available.
     * @return {void}
     */
    function showPane(name) {
        for (const [key, pane] of Object.entries(panes)) pane.hidden = key !== name;
        for (const choice of choices) {
            const current = choice.value === name;
            choice.setAttribute("aria-current", String(current));
            choice.autofocus = current;
            if (current) {
                shortcut.value = name;
                label.textContent = choice.textContent;
                picker.setAttribute("aria-label", `${choice.textContent}, choose a data source`);
                close.setAttribute("aria-label", `Hide ${choice.textContent.toLowerCase()}`);
            }
        }
    }

    /** Select an available source and focus its search after revealing the workspace.
     * @param {AddDataSourceName} name Source requested by the user.
     * @param {string} [uploadId] Opaque identity to reveal in Your uploads.
     * @return {void}
     */
    function openSource(name, uploadId) {
        if (shortcut.disabled || !availableChoices.some(choice => choice.value === name)) return;
        menu.hidePopover();
        showPane(name);
        onSelect(name, uploadId);
        panes[name].querySelector('input[type="search"]').focus({preventScroll: true});
    }
    // Both the native button and ArrowDown open this popover. Leave focus in the choices.
    menu.addEventListener("beforetoggle", event => {
        if (event.newState === "open" && !picker.hidden && !shortcut.disabled &&
            shortcut.getAttribute("aria-expanded") === "false") {
            onSelect(shortcut.value);
        }
    });
    // Workspace navigation handles the primary button before its click bubbles to this group.
    bar.addEventListener("click", event => {
        const choice = event.target.closest("button[value]");
        if (choice && (choice !== shortcut || shortcut.getAttribute("aria-expanded") === "true")) {
            openSource(choice.value);
        }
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
        /** Show the first available source and offer a picker only when the map has alternatives.
         * @param {Record<AddDataSourceName,boolean>} sources Source availability for this map.
         * @return {void}
         */
        setAvailableSources(sources) {
            menu.hidePopover();
            for (const choice of choices) choice.hidden = !sources[choice.value];
            availableChoices = choices.filter(choice => !choice.hidden);
            picker.hidden = availableChoices.length < 2;
            if (picker.hidden) shortcut.append(label);
            else picker.prepend(label);
            showPane(availableChoices[0]?.value ?? "");
        },
    };
}

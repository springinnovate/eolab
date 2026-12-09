/** Compact Catalog result rows with independent map and details actions. */
import {createCatalogResultKeyEntry} from "./catalog-result-key.js";

/**
 * Create a text action for a Catalog result or its layer-actions disclosure.
 * @param {Document} doc Owning document.
 * @param {string} className Presentation class for this action.
 * @param {string} label Visible action name.
 * @return {HTMLButtonElement} Native button ready for its row-specific command.
 */
function resultButton(doc, className, label) {
    const button = doc.createElement("button");
    button.type = "button";
    button.className = className;
    button.textContent = label;
    return button;
}

/**
 * Build a search result with direct access to its details and the matching map layer.
 *
 * @param {Object} options Row identity, presentation, and interaction boundaries.
 * @param {Object} options.item Catalog Item represented by the row.
 * @param {ReturnType<typeof import("./catalog-result-presentation.js").buildCatalogResultPresentation>} options.presentation Display name, type and source context.
 * @param {string} options.id Unique DOM ID prefix for this result instance.
 * @param {(item:Object,button:HTMLButtonElement)=>void} options.onDetails Open only this Item's inspector.
 * @param {(item:Object)=>void} options.onMapAction Add/remove this Item without navigation.
 * @param {(block:string,item:Object)=>Promise<void>} options.onUnlock Redeem a key and refresh the result's permissions.
 * @param {(key:string)=>void} options.onReveal Show the topmost matching retained layer in drawing order.
 * @param {(item:Object)=>void} options.onStyle Open the existing editor for this Item.
 * @param {(item:Object)=>void} options.onZoom Fit the map to this Item's bounding box.
 * @param {(item:Object)=>void} options.onPreview Preview the Item footprint.
 * @param {()=>void} options.onClearPreview Clear the transient footprint.
 * @param {Document} [options.documentContext=document] Owning document.
 * @return {{item:Object,element:HTMLDivElement,detailsButton:HTMLButtonElement,showKeyResult:(moveFocus:boolean)=>void,update:(state:import("./catalog-map-actions.js").CatalogMapActionState,canReveal:boolean)=>void}} Row, inspector trigger and actions for the server-authorized Item.
 */
export function createCatalogResultView({
    item, presentation, id, onDetails, onMapAction, onUnlock, onStyle, onZoom, onReveal, onPreview, onClearPreview,
    documentContext = document,
}) {
    const element = documentContext.createElement("div");
    element.className = "catalog-result";
    element.setAttribute("role", "group");
    element.setAttribute("aria-label", presentation.fullTitle);

    const title = documentContext.createElement("strong");
    title.className = "catalog-result-name";
    title.textContent = presentation.filename;
    title.title = presentation.fullTitle;
    element.append(title);
    const access = item.properties?.["eolab:license-access"];
    const keyEntry = access?.view === "key_required" && access.allowed?.view !== true
        ? createCatalogResultKeyEntry(documentContext, id, [presentation.filename, presentation.context].filter(Boolean).join(" · "),
            block => onUnlock(block, item))
        : null;
    let accessLabel;
    if (keyEntry) {
        element.append(keyEntry.label, keyEntry.instructions);
    } else if (access?.view === "disabled" || access?.view === "key_required") {
        accessLabel = documentContext.createElement("small");
        accessLabel.className = "catalog-result-context";
        accessLabel.textContent = access.view === "disabled" ? "Viewing unavailable" : "Unlocked";
        element.append(accessLabel);
    }
    if (presentation.context !== null) {
        const context = documentContext.createElement("span");
        context.className = "catalog-result-context";
        context.textContent = presentation.context;
        element.append(context);
    }
    const actions = documentContext.createElement("div");
    actions.className = "catalog-result-actions";
    if (presentation.datasetType !== null) {
        const type = documentContext.createElement("small");
        type.className = "catalog-result-type";
        type.textContent = presentation.datasetType;
        actions.append(type);
    }
    if (keyEntry) actions.append(keyEntry.entry);
    const onMap = documentContext.createElement("span");
    onMap.className = "catalog-on-map catalog-result-on-map";
    onMap.hidden = true;
    onMap.title = "This Item is on the map, even when its layer is hidden.";
    const checkmark = documentContext.createElement("span");
    checkmark.setAttribute("aria-hidden", "true");
    checkmark.textContent = "✓";
    const onMapLabel = documentContext.createElement("span");
    onMapLabel.textContent = "On map";
    onMap.append(checkmark, onMapLabel);

    const addButton = resultButton(documentContext, "catalog-result-add", "Add to map");
    addButton.setAttribute("aria-describedby", `${id}-status`);
    addButton.addEventListener("click", () => {
        if (addButton.getAttribute("aria-disabled") !== "true") onMapAction(item);
    });

    const reveal = resultButton(documentContext, "catalog-result-reveal", "On map");
    reveal.setAttribute("aria-controls", "eomap-map-layers-region");
    reveal.addEventListener("click", () => onReveal(reveal.dataset.layerKey));

    const layerActions = resultButton(documentContext, "catalog-result-layer-actions", "Layer actions");
    layerActions.setAttribute("aria-label", `Layer actions for ${presentation.fullTitle}`);
    const menu = documentContext.createElement("div");
    menu.id = `${id}-layer-actions`;
    menu.className = "catalog-result-layer-menu";
    menu.popover = "auto";
    menu.setAttribute("role", "group");
    menu.setAttribute("aria-label", `Layer actions for ${presentation.fullTitle}`);
    layerActions.popoverTargetElement = menu;
    layerActions.setAttribute("aria-controls", menu.id);

    const zoomButton = resultButton(documentContext, "catalog-result-zoom", "Zoom to");
    zoomButton.setAttribute("aria-label", `Zoom to: ${presentation.fullTitle}`);
    zoomButton.setAttribute("aria-controls", "map");
    zoomButton.addEventListener("click", () => { menu.hidePopover(); onZoom(item); });

    const styleButton = resultButton(documentContext, "catalog-result-style", "Style");
    styleButton.setAttribute("aria-label", `Style: ${presentation.fullTitle}`);
    styleButton.setAttribute("aria-controls", "layer-style-editor");
    styleButton.addEventListener("click", () => { menu.hidePopover(); onStyle(item); });

    const removeButton = resultButton(documentContext, "catalog-result-remove", "Remove from map");
    removeButton.setAttribute("aria-describedby", `${id}-status`);
    removeButton.addEventListener("click", () => { menu.hidePopover(); onMapAction(item); });
    menu.append(zoomButton, styleButton, removeButton);

    const detailsButton = resultButton(documentContext, "catalog-result-details", "More details");
    detailsButton.setAttribute("aria-label", presentation.accessibleLabel);
    detailsButton.setAttribute("aria-controls", "catalog-item-inspector");
    detailsButton.setAttribute("aria-pressed", "false");
    detailsButton.addEventListener("click", () => onDetails(item, detailsButton));
    actions.append(onMap, reveal, addButton, layerActions, menu, detailsButton);
    actions.addEventListener("keydown", event => {
        if (event.key !== "Escape" || !menu.matches(":popover-open")) return;
        event.preventDefault();
        event.stopPropagation();
        menu.hidePopover();
        layerActions.focus({preventScroll: true});
    });

    const status = documentContext.createElement("p");
    status.id = `${id}-status`;
    status.className = "catalog-result-status visually-hidden";
    status.setAttribute("role", "status");
    status.setAttribute("aria-live", "polite");
    status.setAttribute("aria-atomic", "true");
    element.append(actions, status);

    element.addEventListener("pointerenter", () => onPreview(item));
    element.addEventListener("pointerleave", onClearPreview);
    element.addEventListener("focusin", () => onPreview(item));
    element.addEventListener("focusout", (event) => {
        if (!element.contains(event.relatedTarget)) onClearPreview();
    });

    return {
        item, element, detailsButton,
        /**
         * Report the refreshed Item's view permission after a key was accepted.
         * @param {boolean} moveFocus Restore keyboard focus to the next available action.
         * @returns {void}
         */
        showKeyResult(moveFocus) {
            if (keyEntry) keyEntry.message.textContent = "Key remembered. This layer needs a different key.";
            else if (accessLabel && access?.allowed?.view) {
                accessLabel.textContent = "Access remembered on this browser.";
                status.textContent = accessLabel.textContent;
            }
            if (moveFocus) (keyEntry?.field ?? (!addButton.hidden && !addButton.disabled ? addButton : detailsButton)).focus();
        },
        /**
         * Update the available actions and keep focus in the row when its active control disappears.
         *
         * @param {import("./catalog-map-actions.js").CatalogMapActionState} state Current per-Item map action and removal target.
         * @param {boolean} canReveal The visitor may open Map layers.
         * @return {void}
         */
        update({ supported, retained, removalTarget, canZoom, canStyle, pendingAction, feedback }, canReveal) {
            const focused = documentContext.activeElement;
            const focusInLayerActions = focused === reveal || focused === layerActions || menu.contains(focused);
            onMap.hidden = !retained || canReveal;
            reveal.hidden = !retained || !canReveal;
            if (retained) {
                reveal.dataset.layerKey = removalTarget.key;
                reveal.title = `Show ${removalTarget.label} in Map layers`;
                reveal.setAttribute("aria-label", `On map — ${reveal.title}`);
            } else if (menu.matches(":popover-open")) {
                menu.hidePopover();
            }
            layerActions.hidden = !retained;
            addButton.hidden = retained || !supported || keyEntry !== null;
            addButton.disabled = Boolean(access && !access.allowed?.view);
            // Keep keyboard focus on a pending Add until its On map shortcut becomes available.
            addButton.setAttribute("aria-disabled", String(addButton.disabled || pendingAction !== null));
            addButton.setAttribute("aria-busy", String(pendingAction !== null));
            const addLabel = pendingAction?.buttonText ?? "Add to map";
            addButton.textContent = addLabel.startsWith("Adding") ? "Adding..." : addLabel;
            addButton.setAttribute("aria-label", `${addLabel}: ${presentation.fullTitle}`);
            removeButton.hidden = !supported;
            removeButton.disabled = pendingAction !== null;
            const removalLabel = removalTarget?.count > 1
                ? `Remove topmost: “${removalTarget.label}”` : "Remove from map";
            removeButton.textContent = removalLabel;
            removeButton.setAttribute("aria-label", `${removalLabel}: ${presentation.fullTitle}`);
            styleButton.hidden = !canStyle;
            styleButton.disabled = !canStyle || pendingAction !== null;
            zoomButton.hidden = !retained;
            zoomButton.disabled = pendingAction !== null || !canZoom;
            zoomButton.title = canZoom ? "Zoom to this item's bounding box."
                : "Zoom unavailable: this item has no usable bounding box.";
            if (retained && focused === addButton) {
                (canReveal ? reveal : layerActions).focus({preventScroll: true});
            } else if (!retained && focusInLayerActions) {
                (addButton.hidden || addButton.disabled ? detailsButton : addButton).focus({preventScroll: true});
            } else if (retained && focused === reveal && !canReveal) {
                layerActions.focus({preventScroll: true});
            }
            const message = pendingAction?.statusText ?? feedback?.message ?? "";
            status.classList.toggle("visually-hidden", pendingAction !== null || feedback?.isError !== true);
            if (status.textContent !== message) status.textContent = message;
        },
    };
}

/** Compact Catalog result rows with independent map and details actions. */

/**
 * Create one stable row; state updates never replace its focused controls.
 *
 * @param {Object} options Row identity, presentation, and interaction boundaries.
 * @param {Object} options.item Catalog Item represented by the row.
 * @param {Object} options.presentation Filename and source/layer context.
 * @param {string} options.id Unique DOM ID prefix for this result instance.
 * @param {Function} options.onDetails Open only this Item's inspector.
 * @param {Function} options.onMapAction Add/remove this Item without navigation.
 * @param {(key:string)=>void} options.onReveal Show the topmost matching retained layer in drawing order.
 * @param {Function} options.onStyle Open the existing editor for this Item.
 * @param {Function} options.onZoom Fit the map to this Item's bounding box.
 * @param {Function} options.onPreview Preview the Item footprint.
 * @param {Function} options.onClearPreview Clear the transient footprint.
 * @param {Document} [options.documentContext=document] Owning document.
 * @return {Object} Row element, details control, Item, and state renderer.
 */
export function createCatalogResultView({
    item, presentation, id, onDetails, onMapAction, onStyle, onZoom, onReveal, onPreview, onClearPreview,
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
    if (access && access.allowed?.view !== true) {
        const label = documentContext.createElement("small");
        label.className = "catalog-result-context";
        label.textContent = access.view === "disabled" ? "Viewing unavailable" : "Key required to open";
        element.append(label);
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

    const mapButton = documentContext.createElement("button");
    mapButton.className = "secondary-button catalog-result-map-action";
    mapButton.type = "button";
    mapButton.setAttribute("aria-describedby", `${id}-status`);
    mapButton.addEventListener("click", () => onMapAction(item));

    const reveal = documentContext.createElement("button");
    reveal.type = "button";
    reveal.className = "catalog-result-reveal";
    reveal.textContent = "Show in Map layers";
    reveal.setAttribute("aria-controls", "eomap-map-layers-region");
    reveal.addEventListener("click", () => onReveal(reveal.dataset.layerKey));

    const zoomButton = documentContext.createElement("button");
    zoomButton.className = "secondary-button catalog-result-zoom";
    zoomButton.type = "button";
    zoomButton.textContent = "Zoom to";
    zoomButton.hidden = true;
    zoomButton.setAttribute("aria-label", `Zoom to: ${presentation.fullTitle}`);
    zoomButton.setAttribute("aria-controls", "map");
    zoomButton.addEventListener("click", () => onZoom(item));

    const styleButton = documentContext.createElement("button");
    styleButton.className = "secondary-button catalog-result-style";
    styleButton.type = "button";
    styleButton.textContent = "Style";
    styleButton.hidden = true;
    styleButton.setAttribute("aria-label", `Style: ${presentation.fullTitle}`);
    styleButton.setAttribute("aria-controls", "layer-style-editor");
    styleButton.addEventListener("click", () => onStyle(item));

    const detailsButton = documentContext.createElement("button");
    detailsButton.className = "catalog-result-details";
    detailsButton.type = "button";
    detailsButton.textContent = "More details";
    detailsButton.setAttribute("aria-label", presentation.accessibleLabel);
    detailsButton.setAttribute("aria-controls", "catalog-item-inspector");
    detailsButton.setAttribute("aria-pressed", "false");
    detailsButton.addEventListener("click", () => onDetails(item, detailsButton));
    const controls = documentContext.createElement("div");
    controls.className = "catalog-result-controls";
    controls.append(reveal, mapButton, zoomButton, styleButton, detailsButton);
    actions.append(onMap, controls);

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
         * Mirror this Item's state without selecting it or moving focus.
         *
         * @param {import("./catalog-map-actions.js").CatalogMapActionState} state Current per-Item map action and removal target.
         * @param {boolean} canReveal The visitor may open Map layers.
         * @return {void}
         */
        update({ visualization, supported, retained, removalTarget, canZoom, canStyle, pendingAction, feedback }, canReveal) {
            onMap.hidden = !retained;
            reveal.hidden = !retained || !canReveal;
            if (retained) {
                reveal.dataset.layerKey = removalTarget.key;
                reveal.title = `Show ${removalTarget.label} in Map layers`;
            }
            mapButton.hidden = !supported;
            mapButton.disabled = pendingAction !== null || (!retained && Boolean(access && !access.allowed?.view));
            styleButton.hidden = !canStyle;
            styleButton.disabled = !canStyle || pendingAction !== null;
            zoomButton.hidden = !retained;
            zoomButton.disabled = pendingAction !== null || !canZoom;
            zoomButton.title = canZoom ? "Zoom to this item's bounding box."
                : "Zoom unavailable: this item has no usable bounding box.";
            mapButton.classList.toggle("is-retained", retained);
            mapButton.setAttribute("aria-busy", String(pendingAction !== null));
            const removalLabel = removalTarget?.count > 1
                ? `Remove topmost: “${removalTarget.label}”` : "Remove from map";
            const actionLabel = pendingAction !== null
                ? pendingAction.buttonText
                : retained ? removalLabel : "Add to map";
            mapButton.textContent = pendingAction?.buttonText.startsWith("Adding")
                ? "Adding..." : actionLabel;
            mapButton.setAttribute("aria-label", `${actionLabel}: ${presentation.fullTitle}`);
            const message = pendingAction?.statusText ?? feedback?.message ?? "";
            status.classList.toggle("visually-hidden", pendingAction !== null || feedback?.isError !== true);
            if (status.textContent !== message) status.textContent = message;
        },
    };
}

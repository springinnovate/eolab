/** Project Catalog map-action state into the inspector's existing controls. */

import { formatCatalogVisualizationReason } from "./catalog.js";
import { getCatalogItemKey } from "./catalog-item-identity.js";
import {catalogCopyLabel, catalogMapStatus, catalogMembership} from "./catalog-result-presentation.js";

/**
 * Update inspector controls without replacing nodes or repeating live messages.
 *
 * The caller supplies the currently selected Item and its action state. This
 * view owns no selection, publication, map membership, or event listeners.
 * @param {Object} elements Existing inspector DOM controls.
 * @param {HTMLElement} elements.container Map-action group with busy state.
 * @param {HTMLButtonElement} elements.toggle Add/Remove control.
 * @param {HTMLSelectElement} elements.copy Target for retained layer commands.
 * @param {HTMLButtonElement} elements.style Style shortcut.
 * @param {HTMLButtonElement} elements.zoom Zoom shortcut.
 * @param {HTMLElement} elements.onMap Retained-membership indicator.
 * @param {HTMLElement} elements.actionStatus Accessible action feedback.
 * @param {HTMLElement} elements.layerStatus Reason for the rendering assessment, when available.
 * @param {Object|null} item Currently selected Catalog Item.
 * @param {import("./catalog-map-actions.js").CatalogMapActionState} state Current per-Item action state.
 * @return {void}
 */
export function renderCatalogMapAction(elements, item, state) {
    const {visualization, supported, retained, copies, canRemove, canZoom, canStyle, pendingAction, feedback} = state;
    elements.container.hidden = !supported;
    elements.container.setAttribute("aria-busy", String(pendingAction !== null));
    const access = item?.properties?.["eolab:license-access"];
    const picker = elements.copy;
    const sourceKey = item ? getCatalogItemKey(item) : "";
    // Keep an explicit choice when another copy disappears during inspection.
    const choosing = picker.dataset.sourceKey === sourceKey && !picker.hidden;
    const selected = copies.find(copy => copy.key === picker.value);
    picker.dataset.sourceKey = sourceKey;
    picker.hidden = !retained || (copies.length === 1 && !choosing);
    const target = picker.hidden ? copies[0] : selected;
    if (!picker.hidden) {
        const options = [{key: "", label: "Choose a map layer…"}, ...copies];
        picker.replaceChildren(...options.map(copy => {
            const option = picker.ownerDocument.createElement("option");
            option.value = copy.key;
            option.textContent = copy.key ? catalogCopyLabel(copy) : copy.label;
            return option;
        }));
    }
    picker.value = selected && !picker.hidden ? selected.key : "";
    picker.dataset.layerKey = target?.key ?? "";
    const waiting = pendingAction !== null || (retained && !target);
    elements.toggle.disabled = waiting || (!retained && Boolean(access && !access.allowed?.view));
    elements.toggle.hidden = retained && !canRemove;
    elements.toggle.dataset.action = retained ? "remove" : "add";
    elements.style.hidden = !canStyle;
    elements.style.disabled = !canStyle || waiting;
    elements.zoom.hidden = !retained;
    elements.zoom.disabled = waiting || !canZoom;
    elements.zoom.title = canZoom ? "Zoom to the dataset’s extent."
        : "This dataset has no recorded extent.";
    elements.actionStatus.classList.toggle("visually-hidden", pendingAction === null && feedback?.isError !== true);
    const actionStatus = catalogMapStatus(item, state);
    if (elements.actionStatus.textContent !== actionStatus) {
        elements.actionStatus.textContent = actionStatus;
    }
    elements.onMap.hidden = !retained;
    elements.onMap.textContent = retained && picker.hidden
        ? `${catalogMembership(copies)} · ${target.label}` : catalogMembership(copies);
    elements.toggle.classList.toggle("catalog-add-action", !retained);
    const addLabel = feedback?.retryMap ? "Retry map" : "Add to map";
    elements.toggle.textContent = pendingAction?.buttonText ?? (retained ? "Remove from map" : addLabel);
    elements.layerStatus.textContent = formatCatalogVisualizationReason(item, visualization?.metadata?.reason);
}

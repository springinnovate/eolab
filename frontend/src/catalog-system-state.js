/**
 * Catalog system-state disclosure presentation helpers.
 *
 * The native disclosure owns keyboard and open/close behavior. This module
 * only applies connection state and mirrors changed labels into the dedicated
 * live region so the interactive summary does not also act as a status region.
 * Warnings remain visible outside the collapsed operational-status details.
 */

const CATALOG_STATE_CLASSES = ["is-connected", "is-warning"];

/**
 * Elements updated when the Catalog connection state changes.
 *
 * @typedef {Object} CatalogSystemStateElements
 * @property {HTMLElement} disclosure Catalog details element.
 * @property {HTMLElement} stateText Visible Catalog summary label.
 * @property {HTMLElement} datasetCount Number of matching datasets beside the label.
 * @property {HTMLElement} stateAnnouncement Polite live-status region outside
 * the details; visually hidden except when displaying a warning.
 */

/**
 * Applies one Catalog connection state to its disclosure and live region.
 *
 * @param {CatalogSystemStateElements} elements Catalog state elements.
 * @param {string} statusText Visible Catalog connection state.
 * @param {string|null} [stateClass=null] Optional visual state class.
 * @param {string} [datasetCount=""] Formatted dataset count for a successful search.
 * @return {void}
 */
export function applyCatalogSystemState(
    elements,
    statusText,
    stateClass = null,
    datasetCount = ""
) {
    const changed = elements.stateText.textContent !== statusText ||
        elements.datasetCount.textContent !== datasetCount;
    elements.disclosure.classList.remove(...CATALOG_STATE_CLASSES);
    if (stateClass !== null) {
        elements.disclosure.classList.add(stateClass);
    }
    elements.stateText.textContent = statusText;
    elements.datasetCount.textContent = datasetCount;
    elements.stateAnnouncement.classList.toggle(
        "visually-hidden",
        stateClass !== "is-warning"
    );
    if (changed) {
        elements.stateAnnouncement.textContent = datasetCount ? `${statusText} · ${datasetCount}` : statusText;
    }
}

/**
 * Disclosures coordinated when the mounted-directory scan state changes.
 *
 * @typedef {Object} ScanDisclosureElements
 * @property {HTMLDetailsElement} catalogState Outer Catalog state disclosure.
 * @property {HTMLDetailsElement} scanStatus Nested scan-status disclosure.
 */

/**
 * Reveals a newly running scan without overriding later user choices.
 *
 * @param {ScanDisclosureElements} elements Catalog and scan disclosures.
 * @param {boolean} isRunning Whether the current scan is running.
 * @param {boolean} wasRunning Whether the prior rendered scan was running.
 * @return {void}
 */
export function synchronizeScanDisclosureState(
    elements,
    isRunning,
    wasRunning
) {
    if (isRunning === wasRunning) {
        return;
    }

    elements.scanStatus.open = isRunning;
    if (isRunning) {
        elements.catalogState.open = true;
    }
}

/**
 * Renders the configured user-facing scan directories.
 *
 * @param {HTMLElement} listElement List that owns the scan locations.
 * @param {string[]} scanDisplayPaths User-facing directories scanned recursively.
 * @return {void}
 */
export function renderScanLocations(listElement, scanDisplayPaths) {
    const locationElements = scanDisplayPaths.map((scanDisplayPath) => {
        const locationElement = listElement.ownerDocument.createElement("li");
        locationElement.textContent = scanDisplayPath;
        return locationElement;
    });
    listElement.replaceChildren(...locationElements);
}

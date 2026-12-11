import {forgetCatalogAccess, getBrowserKeyAccess, redeemCatalogKey} from "./catalog-access-client.js";

/** Wire the catalog key dialog to this browser's remembered access.
 * @param {Document} root Map page containing the Catalog and its access dialog.
 * @param {()=>Promise<void>} onAccessChanged Refresh results using the permissions returned by the server.
 * @returns {()=>Promise<void>} Open the shared access dialog and focus key entry.
 */
export function initializeCatalogKeyForm(root, onAccessChanged) {
    const dialog = root.querySelector("#catalog-key-dialog");
    const form = root.querySelector("#catalog-key-form");
    const value = root.querySelector("#catalog-key-value");
    const groups = root.querySelector("#catalog-key-groups");
    const status = root.querySelector("#catalog-key-status");
    const forget = root.querySelector("#catalog-key-forget");

    /** Display the groups that this browser can currently use.
     * @returns {Promise<void>}
     */
    async function showGroups() {
        const access = await getBrowserKeyAccess();
        const names = [...access.groups, ...(access.ask_enabled ? ["Ask EOLabs"] : [])];
        groups.textContent = names.length ? "Active access: " + names.join(", ") : "You can search the entire catalog.";
        forget.hidden = !names.length;
    }

    /** Open key entry from a map action and show active grants. @returns {Promise<void>} */
    async function openKeyDialog() {
        status.textContent = "";
        dialog.showModal();
        value.focus();
        try { await showGroups(); } catch (error) { status.textContent = error.message; }
    }
    root.querySelector("#catalog-key-open").addEventListener("click", openKeyDialog);
    root.querySelector("#catalog-key-close").addEventListener("click", () => dialog.close());
    dialog.addEventListener("close", () => { value.value = ""; });
    /** Apply a catalog access change and refresh the dialog and current results.
     * @param {()=>Promise<void>} change Redeem the pasted key or forget all browser grants.
     * @param {string} message Status to show after a successful change.
     * @returns {Promise<void>}
     */
    async function changeAccess(change, message) {
        try {
            await change();
            value.value = "";
            status.textContent = message;
            await Promise.all([showGroups(), onAccessChanged()]);
        } catch (error) { status.textContent = error.message; }
    }
    form.addEventListener("submit", event => {
        event.preventDefault();
        void changeAccess(() => redeemCatalogKey(value.value), "Access remembered on this browser.");
    });
    forget.addEventListener("click", () => { void changeAccess(forgetCatalogAccess, "Catalog access ended."); });
    return openKeyDialog;
}

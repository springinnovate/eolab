/** Wire the catalog key form to the server-owned browser session.
 * @param {Document} root Map page containing the Catalog and its access dialog.
 * @returns {void}
 */
export function initializeCatalogKeyForm(root) {
    const dialog = root.querySelector("#catalog-key-dialog");
    const form = root.querySelector("#catalog-key-form");
    const value = root.querySelector("#catalog-key-value");
    const groups = root.querySelector("#catalog-key-groups");
    const status = root.querySelector("#catalog-key-status");
    const forget = root.querySelector("#catalog-key-forget");
    const path = "/api/catalog/access-session";

    /** Display the groups that this browser can currently use.
     * @returns {Promise<void>}
     */
    async function showGroups() {
        const response = await fetch(path, { cache: "no-store" });
        if (!response.ok) throw new Error("Catalog access is temporarily unavailable.");
        const names = await response.json();
        groups.textContent = names.length ? "Active groups: " + names.join(", ") : "You can search the entire catalog.";
        forget.hidden = !names.length;
    }

    root.querySelector("#catalog-key-open").addEventListener("click", async () => {
        status.textContent = "";
        dialog.showModal();
        value.focus();
        try { await showGroups(); } catch (error) { status.textContent = error.message; }
    });
    root.querySelector("#catalog-key-close").addEventListener("click", () => dialog.close());
    dialog.addEventListener("close", () => { value.value = ""; });
    /** Redeem a pasted key or end this browser's access.
     * @param {"POST"|"DELETE"} method Session operation.
     * @returns {Promise<void>}
     */
    async function changeAccess(method) {
        try {
            const response = await fetch(path, {
                method, cache: "no-store",
                headers: { "Content-Type": "application/json", "X-EOLab-Catalog": "1" },
                body: method === "POST" ? JSON.stringify({ block: value.value }) : undefined,
            });
            if (!response.ok) throw new Error((await response.json()).detail || "Could not change catalog access.");
            value.value = "";
            await showGroups();
            status.textContent = method === "POST" ? "Access key accepted for this browser session." : "Catalog access ended.";
            root.dispatchEvent(new Event("eolab-catalog-access-changed"));
        } catch (error) { status.textContent = error.message; }
    }
    form.addEventListener("submit", event => { event.preventDefault(); void changeAccess("POST"); });
    forget.addEventListener("click", () => { void changeAccess("DELETE"); });
}

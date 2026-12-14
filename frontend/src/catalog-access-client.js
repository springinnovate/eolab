/** Redeem and forget catalog keys using the private cookie owned by the server. */
const sessionPath = "/api/catalog/access-session";
let pendingChange = Promise.resolve();

/**
 * Send catalog cookie changes in order across same-origin tabs or, without Web Locks, within this page.
 * @param {string} path Same-origin catalog session endpoint.
 * @param {"POST"|"DELETE"} method Requested change.
 * @param {string} [block] Complete pasted key for redemption.
 * @returns {Promise<string|null|undefined>} Redeemed group, null for an Ask-only key or undefined for other changes.
 * @throws {Error} If the server rejects the request or cannot be reached.
 */
function changeCatalogAccess(path, method, block) {
    /** Apply a queued change. @returns {Promise<string|null|undefined>} Accepted group for key redemption only. */
    async function sendChange() {
        const response = await fetch(path, {
            method, cache: "no-store",
            headers: {"X-EOLab-Catalog": "1", ...(block === undefined ? {} : {"Content-Type": "application/json"})},
            body: block === undefined ? undefined : JSON.stringify({block}),
        });
        if (!response.ok) {
            const error = await response.json().catch(() => null);
            throw new Error(typeof error?.detail === "string" ? error.detail : "Couldn’t change Catalog access.");
        }
        if (block !== undefined) return (await response.json()).group;
    }
    const locks = globalThis.navigator?.locks;
    if (locks) return locks.request("eolab-catalog-access", sendChange);
    const change = pendingChange.then(sendChange);
    pendingChange = change.catch(() => {});
    return change;
}

/**
 * Redeem the pasted key so the dialog can check the accepted permission.
 * @param {string} block Complete key including the BEGIN and END lines.
 * @returns {Promise<string|null>} Accepted folder group, or null for an Ask-only key.
 * @throws {Error} If redemption fails.
 */
export function redeemCatalogKey(block) {
    return changeCatalogAccess(sessionPath, "POST", block);
}

/**
 * Renew existing access when the visitor opens EOLab.
 * @returns {Promise<void>} Completion after the server checks the browser's cookie.
 * @throws {Error} If the request fails.
 */
export function rememberCatalogAccess() {
    return changeCatalogAccess(sessionPath + "/remember", "POST");
}

/**
 * End access from all catalog keys remembered in this browser.
 * @returns {Promise<void>} Completion after the server removes its grants and cookie.
 * @throws {Error} If the request fails.
 */
export function forgetCatalogAccess() {
    return changeCatalogAccess(sessionPath, "DELETE");
}

/**
 * Read the folder groups and Ask EOLab permission currently available to this browser.
 * @returns {Promise<{groups:string[],ask_enabled:boolean}>} Active key grants.
 * @throws {Error} If the groups cannot be retrieved.
 */
export async function getBrowserKeyAccess() {
    const response = await fetch(sessionPath + "/permissions", {cache: "no-store"});
    if (!response.ok) throw new Error("Catalog access is temporarily unavailable.");
    return response.json();
}

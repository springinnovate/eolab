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
 * Redeem a pasted key and confirm the specific grant on a separate browser request.
 * @param {string} block Complete key including the BEGIN and END lines.
 * @returns {Promise<{access:{groups:string[],ask_enabled:boolean}|null,warning:string|null}>}
 * Active browser permissions, or null if the confirmation failed, with guidance for unconfirmed access.
 * @throws {Error} If the initial key exchange fails.
 */
export async function redeemCatalogKey(block) {
    const group = await changeCatalogAccess(sessionPath, "POST", block);
    const access = await getBrowserKeyAccess().catch(() => null);
    if (!access) return {access, warning: "Key accepted. Couldn’t check which permissions this browser saved."};
    const confirmed = group === null ? access.ask_enabled : access.groups.includes(group);
    return {access, warning: confirmed ? null :
        "Couldn’t confirm access in this browser. Allow cookies for this site, then enter the key again."};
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

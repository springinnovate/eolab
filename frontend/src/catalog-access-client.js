/** Manage browser keys and the Catalog permissions of retained items. */
import { getCatalogItemKey } from "./catalog-item-identity.js";

const sessionPath = "/api/catalog/access-session";
let pendingChange = Promise.resolve();

/** Keep the current session's analysis choices for retained Catalog items. */
export class CatalogAnalysisAccess {
    /** @type {WeakMap<object, object|null>} Latest permission summary for each retained item. */
    #access = new WeakMap();
    /** @type {AbortController} Cancel lookups when the session changes. */
    #request = new AbortController();
    /** @type {Map<string,Promise<Object>>} Concurrent views share one Catalog lookup per dataset. */
    #pending = new Map();

    /** Describe analysis availability across every dataset used by a raster.
     * @param {Object|null} item Retained Catalog item, absent for derived or local data.
     * @param {{collection:string,id:string}[]} [contributors] Catalog identities retained with the source.
     * @return {{available?:false,analysisRestriction?:string}} Restrictions for a model input, empty when allowed.
     */
    choice(item, contributors = []) {
        for (const source of item ? [item, ...contributors] : contributors) {
            const access = this.#access.has(source) ? this.#access.get(source) :
                source === item ? item.properties?.["eolab:license-access"] : {};
            if (!access || access.allowed?.analyze) continue;
            const analysisRestriction = access.analyze === "disabled" ? "Analysis disabled" :
                access.analyze === "key_required" ? "Access key required for analysis" : "Analysis unavailable";
            return {available: false, analysisRestriction};
        }
        return {};
    }

    /** Check newly retained dataset references without interrupting other map inputs.
     * @param {{collection:string,id:string}[]} items Original datasets of retained rasters.
     * @param {(item:Object,signal:AbortSignal)=>Promise<Object>} read Fetch current Catalog metadata.
     * @return {Promise<void>|null} Completion of new lookups, or null when all references were checked.
     */
    checkNewItems(items, read) {
        const added = items.filter(item => !this.#access.has(item));
        return added.length ? this.#check(added, read) : null;
    }

    /** Recheck guarded items and contributing datasets after a key change.
     * Pending or failed checks leave the affected item unavailable for analysis.
     * @param {Iterable<Object|null>} items Retained Catalog items and original dataset identities.
     * @param {(item:Object, signal:AbortSignal)=>Promise<Object>} read Fetch current Catalog metadata.
     * @return {Promise<void>} Completion after all current choices have been updated.
     */
    async refresh(items, read) {
        this.#request.abort();
        this.#request = new AbortController();
        this.#pending.clear();
        this.#access = new WeakMap();
        const guarded = [...items].filter(item => item && (!item.properties || item.properties["eolab:license-access"]));
        await this.#check(guarded, read);
    }

    /** Keep each item unavailable until its current Catalog lookup succeeds.
     * @param {Object[]} items Guarded Catalog items or contributing dataset identities.
     * @param {(item:Object,signal:AbortSignal)=>Promise<Object>} read Fetch current Catalog metadata.
     * @return {Promise<void>} Completion after all selected datasets have been checked.
     */
    async #check(items, read) {
        const {signal} = this.#request;
        await Promise.all(items.map(async item => {
            this.#access.set(item, {});
            const key = getCatalogItemKey(item);
            try {
                if (!this.#pending.has(key)) this.#pending.set(key, read(item, signal));
                const current = await this.#pending.get(key);
                if (!signal.aborted) this.#access.set(item, current.properties["eolab:license-access"] ?? null);
            } catch {
                // Keep a failed lookup unavailable until the next Catalog refresh.
            } finally {
                if (!signal.aborted) this.#pending.delete(key);
            }
        }));
    }
}

/**
 * Send catalog cookie changes in order across same-origin tabs or, without Web Locks, within this page.
 * @param {string} path Same-origin catalog session endpoint.
 * @param {"POST"|"DELETE"} method Requested change.
 * @param {string} [block] Complete pasted key for redemption.
 * @returns {Promise<string|null|undefined>} Redeemed group, null for an AskEO-only key or undefined for other changes.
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
 * Read the folder groups and AskEO permission currently available to this browser.
 * @returns {Promise<{groups:string[],ask_enabled:boolean}>} Active key grants.
 * @throws {Error} If the groups cannot be retrieved.
 */
export async function getBrowserKeyAccess() {
    const response = await fetch(sessionPath + "/permissions", {cache: "no-store"});
    if (!response.ok) throw new Error("Catalog access is temporarily unavailable.");
    return response.json();
}

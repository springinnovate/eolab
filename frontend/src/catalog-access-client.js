/** Manage browser keys and the Catalog permissions of retained items. */
import { getCatalogItemKey } from "./catalog-item-identity.js";
import {catalogPermission} from "./catalog-permissions.js";

const sessionPath = "/api/catalog/access-session";
let pendingChange = Promise.resolve();

/** One active key's public ID, permissions and optional expiration, without the pasted secret.
 * @typedef {{id:string, group_name:string|null, ask_enabled:boolean, expires_at:string|null}} BrowserKey
 */

/** All keys remembered by this browser and the combined permissions they provide.
 * @typedef {{keys:BrowserKey[], groups:string[], ask_enabled:boolean}} BrowserKeyAccess
 */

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
     * @return {{available?:false,analysisRestriction?:string,analysisKeyRequired?:true,analysisCheckFailed?:true,analysisAccessPending?:true}} Restrictions for a model input, empty when allowed.
     */
    choice(item, contributors = []) {
        let restriction = {};
        for (const source of item ? [item, ...contributors] : contributors) {
            const access = this.#access.has(source) ? this.#access.get(source) :
                source === item ? item.properties?.["eolab:license-access"] : {};
            const state = catalogPermission(access, "analyze");
            if (state === "disabled") return {available: false, analysisRestriction: "Analysis disabled"};
            if (state === "unknown") restriction = access.pending
                ? {available: false, analysisRestriction: "Checking access…", analysisAccessPending: true}
                : {available: false, analysisRestriction: "Analysis unavailable", analysisCheckFailed: true};
            if (state === "key" && !restriction.analysisRestriction) {
                restriction = {available: false, analysisRestriction: "Access key required for analysis", analysisKeyRequired: true};
            }
        }
        return restriction;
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
            this.#access.set(item, {pending: true});
            const key = getCatalogItemKey(item);
            try {
                if (!this.#pending.has(key)) this.#pending.set(key, read(item, signal));
                const current = await this.#pending.get(key);
                if (!signal.aborted) this.#access.set(item, current.properties["eolab:license-access"] ?? null);
            } catch {
                if (!signal.aborted) this.#access.set(item, {});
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
 * @returns {Promise<Response>} Successful response after the browser processes any cookie change.
 * @throws {Error} If the server rejects the request or cannot be reached.
 */
function changeCatalogAccess(path, method, block) {
    /** Apply a queued change.
     * @returns {Promise<Response>} Successful session response.
     * @throws {Error} If the server rejects the request or cannot be reached.
     */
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
        return response;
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
 * @returns {Promise<{keyId:string, access:BrowserKeyAccess|null, warning:string|null}>}
 * Accepted ID and active permissions, or null permissions if the confirmation failed, with recovery guidance.
 * @throws {Error} If the initial key exchange fails.
 */
export async function redeemCatalogKey(block) {
    const response = await changeCatalogAccess(sessionPath, "POST", block);
    const {id:keyId} = await response.json();
    const access = await getBrowserKeyAccess().catch(() => null);
    if (!access) return {keyId, access, warning: "Key accepted. Couldn’t check which permissions this browser saved."};
    const confirmed = access.keys.some(key => key.id === keyId);
    return {keyId, access, warning: confirmed ? null :
        "Couldn’t confirm access in this browser. Allow cookies for this site, then enter the key again."};
}

/**
 * Renew existing access when the visitor opens EOLab.
 * @returns {Promise<void>} Completion after the server checks the browser's cookie.
 * @throws {Error} If the request fails.
 */
export async function rememberCatalogAccess() {
    await changeCatalogAccess(sessionPath + "/remember", "POST");
}

/**
 * End access from all catalog keys remembered in this browser.
 * @returns {Promise<void>} Completion after the server removes its grants and cookie.
 * @throws {Error} If the request fails.
 */
export async function forgetCatalogAccess() {
    await changeCatalogAccess(sessionPath, "DELETE");
}

/**
 * Forget one key in this browser, leaving its other keys and all other browsers alone.
 * @param {string} keyId Public ID from this browser's active keys.
 * @returns {Promise<BrowserKeyAccess>} Remaining keys and permissions after removal.
 * @throws {Error} If the change fails or the remaining permissions cannot be read.
 */
export async function forgetBrowserKey(keyId) {
    const response = await changeCatalogAccess(sessionPath + "/keys/" + encodeURIComponent(keyId), "DELETE");
    return response.json();
}

/**
 * Read this browser's active keys and combined Catalog and AskEO permissions.
 * @returns {Promise<BrowserKeyAccess>} Active key grants.
 * @throws {Error} If the permissions cannot be retrieved.
 */
export async function getBrowserKeyAccess() {
    const response = await fetch(sessionPath + "/permissions", {cache: "no-store"});
    if (!response.ok) throw new Error("Catalog access is temporarily unavailable.");
    return response.json();
}

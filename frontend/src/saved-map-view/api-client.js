/** Same-site publication, retrieval and editing of named maps. */
import { parseSavedMapView, MAX_SAVED_MAP_VIEW_BYTES, validateLinkedLayer } from "./model.js";

export const MAP_LINK_NAME_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const MAP_EDIT_TOKEN_PATTERN = /^[0-9a-f]{64}$/;
const LAYER_LINK_ID_PATTERN = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

/**
 * Published settings to show when replacing a map without loading its layers.
 * @typedef {Object} PublishedMapSettings
 * @property {string} slug Fixed URL ending.
 * @property {string} title Published heading before replacement.
 * @property {string} subtitle Published subtitle, possibly empty.
 * @property {import("../visitor-controls.js").VisitorControls} [visitorControls] Current visitor settings.
 */

/**
 * A destination verified through its private edit link.
 * @typedef {Object} ReplacementTarget
 * @property {PublishedMapSettings} settings Visitor choices, heading and fixed URL for the form.
 * @property {boolean} passwordProtected Whether the reviewed revision has a password.
 * @property {(candidate:Object)=>Promise<Object>} replace Save against the checked revision and return the saved map and private token.
 */

/**
 * Suggest a readable URL name while leaving the creator free to edit it.
 * @param {string} title Creator's map title.
 * @return {string} Lowercase ASCII URL name, possibly empty.
 */
export function suggestMapLinkName(title) {
    return title.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase()
        .replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 80).replace(/-$/, "");
}

/**
 * Identify a named-map route without allowing a malformed name to become authoring mode.
 * @param {string} pathname Current URL path.
 * @return {string|null} Candidate link name (validated before fetching), or null outside /maps/.
 */
export function namedMapSlugFromPath(pathname) {
    return pathname.startsWith("/maps/") ? pathname.slice(6).replace(/\/$/, "") : null;
}

/**
 * Identify the authenticated editor route without accepting a query-string mode switch.
 * @param {string} pathname Current URL path.
 * @return {string|null} Map URL name, or null outside the admin editor.
 */
export function editableMapSlugFromPath(pathname) {
    return /^\/admin-eolab\/maps\/([^/]+)\/edit\/?$/.exec(pathname)?.[1] ?? null;
}

/**
 * Read a private editor URL. The fragment is available to the browser without
 * appearing in the HTTP request for the page.
 * @param {Pick<Location, "pathname"|"hash">} location Current browser location.
 * @return {{slug:string,token:string}|null} Private editor target and token, or null
 * for other routes. An absent fragment yields an empty token.
 */
export function privateMapEditFromLocation({ pathname, hash }) {
    const match = /^\/maps\/([^/]+)\/edit\/?$/.exec(pathname);
    return match ? { slug: match[1], token: hash.slice(1) } : null;
}

/**
 * Validate publication labels at the browser/API boundary.
 * @param {Object} fields Title, optional subtitle and URL name.
 * @return {{title:string,subtitle:string,slug:string}} Trimmed metadata.
 * @throws {Error} If a label is absent, too long or not a valid link name.
 */
export function validateMapPublication(fields) {
    const { title, subtitle = "", slug } = fields;
    if (typeof title !== "string" || !title.trim() || title.trim().length > 160) {
        throw new Error("Map title must contain 1–160 characters.");
    }
    if (typeof subtitle !== "string" || subtitle.trim().length > 240) {
        throw new Error("Map subtitle must be 240 characters or fewer.");
    }
    validateLinkName(slug);
    return { title: title.trim(), subtitle: subtitle.trim(), slug };
}

/**
 * Reject ambiguous URL names before constructing an API path.
 * @param {unknown} slug Candidate link name.
 * @return {void}
 * @throws {Error} If it contains unsupported characters or exceeds 80 characters.
 */
function validateLinkName(slug) {
    if (typeof slug !== "string" || slug.length > 80 || !MAP_LINK_NAME_PATTERN.test(slug)) {
        throw new Error("Link name must use 1–80 lowercase letters, numbers and single hyphens.");
    }
}

/** Read, publish and edit maps without contacting their layer sources. */
export class SavedMapApiClient {
    /** @type {string|null} Private credential used exclusively by editor requests. */
    #editToken;

    /**
     * Configure the existing same-site API transport.
     * @param {typeof fetch} [fetchImplementation] HTTP request implementation.
     * @param {string|null} [editToken=null] Fragment from a private editor URL.
     * Null uses the administrator API for editor requests. An empty string is
     * treated as a missing credential on a private editor URL.
     */
    constructor(fetchImplementation = globalThis.fetch, editToken = null) {
        this.fetch = (url, options) => fetchImplementation(url, options);
        this.#editToken = editToken;
    }

    /**
     * Save a new named map; a taken name never overwrites another map.
     * @param {Object} candidate Publication labels, captured view and any required sharing confirmation.
     * @return {Promise<{slug:string,title:string,subtitle:string,view:Object,editToken:string}>}
     * Stored map and the credential for its private edit link.
     * @throws {Error} For invalid input, duplicate name, capacity or transport failure.
     */
    async create(candidate) {
        const fields = validateMapPublication(candidate);
        const view = parseSavedMapView(JSON.stringify(candidate.view));
        return this.#request("/api/saved-maps", {
            method: "POST", headers: { "Content-Type": "application/json", "X-EOLab-Saved-Maps": "1" },
            body: JSON.stringify({ ...fields, view, sharing: candidate.sharing }),
        }, fields.slug, "publication");
    }

    /**
     * Retrieve a named map from this site without changing it.
     * @param {string} slug Exact URL name.
     * @return {Promise<Object>} Validated saved title, subtitle and view.
     * @throws {Error} If the name is invalid, missing, unavailable or malformed.
     */
    async get(slug) {
        validateLinkName(slug);
        return this.#request(`/api/saved-maps/${slug}`, { method: "GET" }, slug);
    }

    /**
     * Save a single layer's settings and return its reusable link identifier.
     * @param {Object} layer Detached source reference and presentation.
     * @return {Promise<string>} Opaque same-site link ID.
     * @throws {Error} If sharing is unavailable, denied, or returns an invalid link.
     */
    async createLayerLink(layer) {
        const result = await this.#postMapSharing("/api/saved-maps/layers", {layer: validateLinkedLayer(layer)});
        if (!LAYER_LINK_ID_PATTERN.test(result?.id)) throw new Error("The site could not create a layer link.");
        return result.id;
    }

    /**
     * Read one shared view using the recipient's own catalog permissions.
     * @param {string} id Opaque identifier from the addLayer URL parameter.
     * @return {Promise<Readonly<Object>>} Validated settings for exactly one layer.
     * @throws {Error} If the link is invalid, unavailable or access is denied.
     */
    async getLinkedLayer(id) {
        if (!LAYER_LINK_ID_PATTERN.test(id)) throw new Error("This layer link is incomplete. Ask the sender for the full link.");
        const result = await this.#readResponse(`/api/saved-maps/layers/${id}`, {method: "GET", redirect: "error"});
        return validateLinkedLayer(result?.layer);
    }

    /**
     * Look up licenses and viewer permissions for the captured map.
     * @param {Object} view Captured map including layers initially switched off.
     * @return {Promise<Object>} Review identifying datasets, blocking terms and password requirements.
     * @throws {Error} If the service cannot review the current catalog records.
     */
    review(view) {
        return this.#postMapSharing("/api/saved-maps/review", view);
    }

    /**
     * Exchange the map password for access in this browser.
     * @param {string} slug Published map name.
     * @param {string} password Password entered to open the shared map.
     * @return {Promise<null>} Completes when the server sets the session cookie.
     * @throws {Error} If the password is rejected or the map is unavailable.
     */
    unlock(slug, password) {
        validateLinkName(slug);
        return this.#postMapSharing(`/api/saved-maps/${slug}/unlock`, { password });
    }

    /**
     * Send a same-origin map sharing request without retaining the request or following redirects.
     * @param {string} path Layer link, dataset review or map unlock endpoint.
     * @param {Object} body Layer settings, map view or password form.
     * @return {Promise<Object|null>} Link identifier, license review or empty unlock acknowledgement.
     * @throws {Error} If the service rejects the request.
     */
    async #postMapSharing(path, body) {
        const response = await this.fetch(path, {
            method: "POST", credentials: "same-origin", redirect: "error", cache: "no-store",
            headers: { "Content-Type": "application/json", "X-EOLab-Saved-Maps": "1" },
            body: JSON.stringify(body), signal: AbortSignal.timeout(15000),
        });
        if (response.status === 204) return null;
        const result = await response.json();
        if (!response.ok) throw new Error(typeof result.detail === "string" ? result.detail : "The map request failed.");
        return result;
    }

    /**
     * Load a published map and its revision with the current editor's credentials.
     * @param {string} slug Fixed map URL name.
     * @return {Promise<Object>} Validated map with its revision and current password requirement.
     * @throws {Error} If unauthorized, absent, unavailable or malformed.
     */
    async getForEditing(slug) {
        validateLinkName(slug);
        return this.#requestEdit(slug, { method: "GET" });
    }

    /**
     * Verify a pasted edit link without changing the credentials of the open page.
     * Only a private editor for this site can supply a replacement destination.
     * @param {string} link Complete private edit URL from the publisher.
     * @param {string} origin Current EOLab origin.
     * @return {Promise<ReplacementTarget>} Destination settings and a save operation bound to this link and revision.
     * @throws {Error} If the link is invalid, inaccessible or no longer active.
     */
    async openEditLink(link, origin) {
        const url = URL.parse(link);
        const target = url && privateMapEditFromLocation(url);
        if (!target || url.origin !== origin || url.username || url.password || url.search) {
            throw new Error("Paste the full private edit link from this EOLab site.");
        }
        const {slug, token} = target;
        const editor = new SavedMapApiClient(this.fetch, token);
        const {title, subtitle, passwordProtected, view, revision} = await editor.getForEditing(slug);
        return {
            settings: {slug, title, subtitle, visitorControls: view.visitorControls},
            passwordProtected,
            replace: async candidate => ({
                ...await editor.update(slug, {...candidate, revision}), editToken: token,
            }),
        };
    }

    /**
     * Save a replacement configuration only against the revision opened for editing.
     * @param {string} slug Fixed URL name.
     * @param {Object} candidate Map labels, view, opened revision and any required sharing confirmation.
     * @return {Promise<Object>} Updated map with its new revision and password requirement.
     * @throws {Error} If validation, authorization, revision matching or storage fails.
     */
    async update(slug, candidate) {
        const fields = validateMapPublication({ ...candidate, slug });
        if (!Number.isSafeInteger(candidate.revision) || candidate.revision < 1) throw new Error("Reload the map before editing.");
        const view = parseSavedMapView(JSON.stringify(candidate.view));
        return this.#requestEdit(slug, {
            method: "PUT", headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ ...fields, view, revision: candidate.revision, sharing: candidate.sharing }),
        });
    }

    /**
     * Delete the confirmed revision using only the map's private edit link.
     * @param {string} slug Published map's fixed URL name.
     * @param {number} revision Revision last opened or saved by this editor.
     * @return {Promise<void>} Resolves once the map is unavailable to visitors.
     * @throws {Error} If the link or revision is invalid or the server cannot confirm deletion.
     */
    async deletePublishedMap(slug, revision) {
        validateLinkName(slug);
        if (!Number.isSafeInteger(revision) || revision < 1) throw new Error("Reload the map before deleting it.");
        await this.#readResponse(`/api/saved-maps/${slug}/edit?revision=${revision}`, {
            method: "DELETE", redirect: "error", headers: { Authorization: this.#privateAuthorization() },
        });
    }

    /**
     * Build the Authorization header for a private map editor request.
     * @return {string} Bearer credential from the private URL fragment.
     * @throws {Error} If the link has no valid private credential.
     */
    #privateAuthorization() {
        if (!MAP_EDIT_TOKEN_PATTERN.test(this.#editToken)) {
            throw new Error("This private edit link is incomplete. Open the full link or ask a site administrator for a new one.");
        }
        return `Bearer ${this.#editToken}`;
    }

    /**
     * Use the editor endpoint and credential selected by the page's URL.
     * @param {string} slug Validated map name.
     * @param {RequestInit} options Read or revision-checked update.
     * @return {Promise<Object>} Validated map, revision and password requirement.
     * @throws {Error} If the private token is malformed or the request fails.
     */
    async #requestEdit(slug, options) {
        if (this.#editToken === null) {
            const headers = options.method === "PUT"
                ? { ...options.headers, "X-EOLab-Admin": "1" } : options.headers;
            return this.#request(`/api/admin/saved-maps/${slug}`, { ...options, headers }, slug, "edit");
        }
        return this.#request(`/api/saved-maps/${slug}/edit`, {
            ...options, redirect: "error",
            headers: { ...options.headers, Authorization: this.#privateAuthorization() },
        }, slug, "edit");
    }

    /**
     * Fetch a bounded saved-map response and validate its identity and document.
     * @param {string} path Same-site API path.
     * @param {RequestInit} options Request method and optional JSON body.
     * @param {string} slug Expected record identity.
     * @param {"map"|"publication"|"edit"} [responseType="map"] Whether to read
     * an ordinary map, a newly issued private token, or its editing revision.
     * @return {Promise<Object>} Canonical labels and view, with the publication token or editing
     * revision and password status when requested.
     * @throws {Error} For HTTP, timeout, size, JSON or response-contract failures.
     */
    async #request(path, options, slug, responseType = "map") {
        const record = await this.#readResponse(path, options);
        const fields = validateMapPublication(record);
        if (fields.slug !== slug) throw new Error("Saved-map service returned a different map.");
        if (responseType === "edit" && (!Number.isSafeInteger(record.revision) || record.revision < 1)) {
            throw new Error("Saved-map service returned an invalid revision. Reload before editing.");
        }
        if (responseType === "edit" && typeof record.passwordProtected !== "boolean") {
            throw new Error("Couldn’t check whether this map has a password. Reload before editing.");
        }
        if (responseType === "publication" &&
            (typeof record.editToken !== "string" || !MAP_EDIT_TOKEN_PATTERN.test(record.editToken))) {
            throw new Error("The map was published, but its private edit link could not be read. Ask a site administrator for a new link.");
        }
        return { ...fields, view: parseSavedMapView(JSON.stringify(record.view)),
            ...(responseType === "edit" ? { revision: record.revision, passwordProtected: record.passwordProtected } : {}),
            ...(responseType === "publication" ? { editToken: record.editToken } : {}) };
    }

    /**
     * Read a bounded saved-map response or confirm an empty deletion response.
     * @param {string} path Map or layer endpoint.
     * @param {RequestInit} options Request method, headers and optional body.
     * @return {Promise<Object|void>} Decoded JSON or no value after a confirmed deletion.
     * @throws {Error} For HTTP, timeout, size or JSON failures.
     */
    async #readResponse(path, options) {
        const response = await this.fetch(path, {
            ...options, cache: "no-store", credentials: "same-origin", signal: AbortSignal.timeout(15000),
        });
        if (options.method === "DELETE" && response.ok) {
            if (response.status !== 204) throw new Error("Couldn’t confirm deletion. Reload the map to check.");
            return;
        }
        if (!response.body) throw new Error("Saved-map service returned an empty response.");
        const reader = response.body.getReader();
        const chunks = []; let size = 0;
        try {
            while (true) {
                const { done, value } = await reader.read();
                if (done) break;
                size += value.byteLength;
                if (size > MAX_SAVED_MAP_VIEW_BYTES + 4096) throw new Error("Saved map response exceeds its size limit.");
                chunks.push(value);
            }
        } finally {
            await reader.cancel();
            reader.releaseLock();
        }
        let record;
        try { record = JSON.parse(await new Blob(chunks).text()); }
        catch { throw new Error("Saved-map service returned an unreadable response."); }
        if (!response.ok) {
            throw Object.assign(new Error(typeof record?.detail === "string" ? record.detail : `Saved-map request failed (${response.status}).`), { status: response.status });
        }
        return record;
    }
}

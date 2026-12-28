/** Show and edit the access keys remembered in this browser from Settings. */
import {forgetBrowserKey, getBrowserKeyAccess, redeemCatalogKey, reviewKeyRemoval} from "./catalog-access-client.js";

/** @typedef {import("./catalog-access-client.js").BrowserKey} BrowserKey */
/** @typedef {import("./catalog-access-client.js").KeyRemoval} KeyRemoval */

/** Explain which permissions the other active keys will still provide.
 * @param {KeyRemoval} review Selected key and permissions at risk.
 * @returns {string} Consequences to show before asking for confirmation.
 */
function removalEffect(review) {
    const {key, losesGroup, losesAsk} = review;
    const lost = [];
    const kept = [];
    if (key.group_name) (losesGroup ? lost : kept).push(key.group_name);
    if (key.ask_enabled) (losesAsk ? lost : kept).push("AskEO");
    const effects = [];
    if (lost.length) effects.push("You’ll need a key to use " + lost.join(" and ") + " again.");
    if (kept.length) effects.push("You’ll still have access to " + kept.join(" and ") + " through other keys.");
    if (losesAsk) effects.push("This also clears your AskEO conversation in this tab, including any unsent question. Reload other tabs to clear their conversations.");
    return effects.join(" ");
}

/** Bind the Settings disclosure to the current browser session.
 * @param {Document} doc Map page containing Settings.
 * @param {(change:{lostAsk:boolean})=>void} onAccessChanged Refresh affected tools after a successful write.
 * @param {()=>Promise<void>} checkToolAccess Recheck retained inputs when the visitor checks for changes made outside this browser.
 * @returns {{setActive:(active:boolean)=>void, refresh:()=>Promise<void>}} Show or hide Settings and recheck after changes elsewhere.
 */
export function initializeBrowserKeySettings(doc, onAccessChanged, checkToolAccess) {
    const details = doc.querySelector("#settings-access-keys");
    const count = doc.querySelector("#settings-key-count");
    const list = doc.querySelector("#settings-key-list");
    const status = doc.querySelector("#settings-key-status");
    const retry = doc.querySelector("#settings-key-retry");
    const confirm = doc.querySelector("#settings-key-confirm");
    const question = doc.querySelector("#settings-key-question");
    const effect = doc.querySelector("#settings-key-effect");
    const remove = doc.querySelector("#settings-key-remove");
    const keep = doc.querySelector("#settings-key-keep");
    const enter = doc.querySelector("#settings-key-enter");
    const form = doc.querySelector("#settings-key-form");
    const value = doc.querySelector("#settings-key-value");
    const cancel = doc.querySelector("#settings-key-cancel");
    const use = doc.querySelector("#settings-key-use");
    let active = false;
    let changing = false;
    let revision = 0;
    /** @type {BrowserKey[]} */
    let keys = [];
    /** @type {{review:KeyRemoval, button:HTMLButtonElement, ref:string}|null} */
    let selection = null;

    /** Discard any pasted key and close the inline confirmation.
     * @param {boolean} [restoreFocus] Return focus to the control that opened the action.
     * @returns {void}
     */
    function closeKeyAction(restoreFocus = false) {
        const button = selection?.button ?? enter;
        button.hidden = false;
        selection = null;
        confirm.hidden = form.hidden = true;
        enter.hidden = false;
        value.value = "";
        if (restoreFocus) {
            status.textContent = "";
            button.focus();
        }
    }

    /** Offer an empty key field on entry or after a rejected key.
     * @param {string} [message] Guidance for correcting a failed submission.
     * @returns {void}
     */
    function openKeyForm(message = "") {
        closeKeyAction();
        status.textContent = message;
        enter.hidden = true;
        form.hidden = false;
        value.focus();
    }

    /** Build a row for an active key, extending the short ID if two keys share a prefix.
     * @param {BrowserKey} key Active public key metadata.
     * @param {boolean} reviewAgain Whether the removal effects changed after confirmation.
     * @returns {HTMLLIElement} Permissions, expiry and a browser-only removal action.
     */
    function createKeyRow(key, reviewAgain) {
        const row = doc.createElement("li");
        const icon = doc.createElementNS("http://www.w3.org/2000/svg", "svg");
        icon.setAttribute("class", "map-panel-icon");
        icon.setAttribute("aria-hidden", "true");
        const symbol = doc.createElementNS(icon.namespaceURI, "use");
        symbol.setAttribute("href", "#access-key-icon");
        icon.append(symbol);
        const description = doc.createElement("div");
        const name = doc.createElement("strong");
        name.textContent = [key.group_name, key.ask_enabled && "AskEO"].filter(Boolean).join(" + ");
        const detail = doc.createElement("small");
        let length = 4;
        while (keys.some(other => other.id !== key.id && other.id.startsWith(key.id.slice(0, length)))) length++;
        const ref = key.id.slice(0, length).toUpperCase();
        const expiration = key.expires_at
            ? "Expires " + new Date(key.expires_at).toLocaleDateString(undefined, {dateStyle:"medium"})
            : "No expiration";
        detail.textContent = "Key " + ref + " · " + expiration;
        description.append(name, detail);
        const button = doc.createElement("button");
        button.type = "button";
        button.className = "settings-key-remove";
        button.textContent = "Remove";
        button.setAttribute("aria-label", "Remove " + name.textContent + " key " + ref);
        row.append(icon, description, button);

        /** Show the current removal consequences on this row without changing access.
         * @param {boolean} changed Whether the original confirmation no longer covers these effects.
         * @returns {void}
         */
        function showRemoval(changed) {
            closeKeyAction();
            selection = {review: reviewKeyRemoval(key, keys), button, ref};
            button.hidden = true;
            status.textContent = "";
            question.textContent = (changed ? "Access changed. " : "") + "Remove key " + ref + " from this browser?";
            effect.textContent = removalEffect(selection.review);
            row.append(confirm);
            confirm.hidden = false;
        }
        button.addEventListener("click", () => {
            showRemoval(false);
            keep.focus();
        });
        if (reviewAgain) showRemoval(true);
        return row;
    }

    /** Replace the list with current server results or offer a fresh read if access is unknown.
     * @param {BrowserKey[]|null} current Active keys, or null after a failed check.
     * @param {string} [message] Feedback about the preceding change.
     * @param {string} [reviewId] Key requiring a fresh decision while Settings remains open.
     * @returns {void}
     */
    function showKeys(current, message = "", reviewId) {
        if (selection) closeKeyAction();
        keys = current ?? [];
        count.textContent = current ? keys.length + " active in this browser" : "";
        list.replaceChildren(...keys.map(key => createKeyRow(key, details.open && key.id === reviewId)));
        list.hidden = !keys.length;
        retry.hidden = current !== null;
        status.textContent = message || (keys.length ? "" : "No active access keys in this browser.");
    }

    /** Check visible Settings without letting a stale read overwrite a subsequent key change.
     * @param {()=>Promise<void>} [recheck] Start an independent check for tools. Key writes already refresh them.
     * @returns {Promise<void>} Completion after showing the list or retry action.
     */
    async function refresh(recheck) {
        if (!active || changing) return;
        const request = ++revision;
        void recheck?.();
        status.textContent = "Checking access…";
        retry.hidden = true;
        try {
            const access = await getBrowserKeyAccess();
            if (request === revision) showKeys(access.keys);
        } catch {
            if (request === revision) showKeys(null, "Couldn’t check access in this browser.");
        }
    }

    /** Submit a pasted key or remove a key if the confirmed loss of permissions still applies.
     * Finish an accepted change even if Settings closes during the request.
     * @returns {Promise<void>} Completion after updating other tools and the visible list.
     */
    async function changeAccess() {
        if (changing) return;
        const request = ++revision;
        const removal = selection;
        const index = removal ? keys.indexOf(removal.review.key) : -1;
        const block = value.value;
        closeKeyAction();
        changing = enter.disabled = true;
        list.inert = true;
        retry.hidden = true;
        status.textContent = "Checking access…";
        try {
            if (removal) {
                const {outcome, access} = await forgetBrowserKey(removal.review);
                if (outcome === "removed") onAccessChanged({lostAsk: removal.review.key.ask_enabled && !access.ask_enabled});
                else void checkToolAccess?.();
                if (request !== revision) return;
                if (outcome === "changed") {
                    showKeys(access.keys, "No key was removed. Review the updated permissions.", removal.review.key.id);
                } else if (outcome === "missing") {
                    showKeys(access.keys, "Key " + removal.ref + " is no longer active in this browser.");
                } else showKeys(access.keys, "Removed key " + removal.ref + " from this browser.");
            } else {
                const {access, keyId, warning} = await redeemCatalogKey(block);
                onAccessChanged({lostAsk:false});
                if (request !== revision) return;
                const duplicate = keys.some(key => key.id === keyId);
                const message = duplicate ? "This key is already active." : "Key added to this browser.";
                showKeys(access?.keys ?? null, warning ?? message);
            }
        } catch (error) {
            if (request !== revision) return;
            if (!removal && details.open && !(error instanceof TypeError)) {
                openKeyForm(error.message);
                return;
            }
            status.textContent = error instanceof TypeError
                ? "Couldn’t change access. Check your connection and try again."
                : error.message;
            retry.hidden = false;
        } finally {
            changing = enter.disabled = false;
            list.inert = false;
            if (request !== revision) void refresh();
            else if (details.open && form.hidden && (doc.activeElement === doc.body ||
                form.contains(doc.activeElement) || confirm.contains(doc.activeElement))) {
                const next = removal && list.children[Math.min(index, keys.length - 1)];
                (selection ? keep : next?.querySelector("button") ?? enter).focus();
            }
        }
    }

    enter.addEventListener("click", () => openKeyForm());
    form.addEventListener("submit", event => {
        event.preventDefault();
        void changeAccess();
    });
    value.addEventListener("keydown", event => {
        if (event.key !== "Enter" || event.shiftKey || event.isComposing) return;
        event.preventDefault();
        form.requestSubmit(use);
    });
    remove.addEventListener("click", () => void changeAccess());
    keep.addEventListener("click", () => closeKeyAction(true));
    cancel.addEventListener("click", () => closeKeyAction(true));
    retry.addEventListener("click", () => void refresh(checkToolAccess));
    details.addEventListener("keydown", event => {
        if (event.key !== "Escape" || (form.hidden && !selection)) return;
        event.preventDefault();
        event.stopPropagation();
        closeKeyAction(true);
    });
    details.addEventListener("toggle", () => {
        if (!details.open) closeKeyAction();
        else void refresh(checkToolAccess);
    });

    /** Read the count when Settings opens and discard private input when leaving.
     * @param {boolean} visible Whether Settings is the active map tool.
     * @returns {void}
     */
    function setActive(visible) {
        if (active === visible) return;
        active = visible;
        if (active) void refresh(checkToolAccess);
        else {
            revision++;
            details.open = false;
            closeKeyAction();
            keys = [];
            count.textContent = "";
            list.replaceChildren();
        }
    }
    return {setActive, refresh};
}

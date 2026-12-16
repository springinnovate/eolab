import {forgetCatalogAccess, getBrowserKeyAccess, redeemCatalogKey} from "./catalog-access-client.js";

/** Let people manage this browser's Catalog and AskEO keys from AskEO.
 * @param {Document} root Map page containing the access dialog.
 * @param {(change:{forgotten:boolean})=>Promise<{enabled:boolean,authorized:boolean}|null>} onAccessChanged Refresh Catalog access and return the latest AskEO access check, if available.
 * @returns {(focusQuestion:()=>void)=>Promise<void>} Open the key dialog and return focus to the question once AskEO confirms access.
 */
export function initializeCatalogKeyForm(root, onAccessChanged) {
    const dialog = root.querySelector("#catalog-key-dialog");
    const form = root.querySelector("#catalog-key-form");
    const value = root.querySelector("#catalog-key-value");
    const groups = root.querySelector("#catalog-key-groups");
    const status = root.querySelector("#catalog-key-status");
    const forget = root.querySelector("#catalog-key-forget");
    const forgetHelp = root.querySelector("#catalog-key-forget-help");
    const recheck = root.querySelector("#catalog-key-recheck");
    /** @type {()=>void} */
    let focusQuestion;
    let latestRevision = 0;

    /** Display this browser's grants unless a newer action has replaced the request.
     * @param {number} revision Identifies the dialog opening or key change that requested these grants.
     * @param {import("./catalog-access-client.js").BrowserKeyAccess} [confirmed] Permissions already read after key redemption.
     * @returns {Promise<import("./catalog-access-client.js").BrowserKeyAccess|null>} Displayed permissions, or null for a stale reply.
     */
    async function showBrowserAccess(revision, confirmed) {
        const access = confirmed ?? await getBrowserKeyAccess();
        if (!dialog.open || revision !== latestRevision) return null;
        const names = [...access.groups, ...(access.ask_enabled ? ["AskEO"] : [])];
        groups.textContent = names.length ? "Active access: " + names.join(", ") : "";
        forgetHelp.hidden = forget.hidden = !names.length;
        return access;
    }

    /** Open AskEO key entry and show this browser's active permissions.
     * @param {()=>void} onAskUnlocked Return focus to the question after AskEO confirms access.
     * @returns {Promise<void>} Completion after loading the active grants.
     */
    async function openKeyDialog(onAskUnlocked) {
        const revision = ++latestRevision;
        focusQuestion = onAskUnlocked;
        value.value = "";
        groups.textContent = "";
        recheck.hidden = forgetHelp.hidden = forget.hidden = true;
        status.textContent = "";
        dialog.showModal();
        value.focus();
        await checkAccess(revision);
    }

    /** Return from the key dialog to a question after Ask confirms access.
     * @param {{enabled:boolean,authorized:boolean}|null} ask Current AskEO access check.
     * @returns {boolean} Whether the dialog closed and focus returned to Ask.
     */
    function returnToQuestion(ask) {
        if (!ask?.enabled || !ask.authorized) return false;
        dialog.close();
        focusQuestion();
        return true;
    }

    /** Read current grants without sending a key again.
     * @param {number} revision Dialog request to update if it is still current.
     * @param {boolean} [retry] Refresh affected views after an explicit retry.
     * @returns {Promise<void>} Completion after showing access or offering another check.
     */
    async function checkAccess(revision, retry = false) {
        recheck.hidden = true;
        status.textContent = "Checking access…";
        try {
            const access = await showBrowserAccess(revision);
            if (!access) return;
            if (retry) {
                const ask = await onAccessChanged({forgotten: false});
                if (revision !== latestRevision || !dialog.open || returnToQuestion(ask)) return;
                value.focus();
            }
            status.textContent = forget.hidden ? "No active access keys in this browser." : "";
        } catch {
            if (revision !== latestRevision || !dialog.open) return;
            status.textContent = "Couldn’t check access in this browser.";
            recheck.hidden = false;
        }
    }
    recheck.addEventListener("click", () => void checkAccess(++latestRevision, true));
    root.querySelector("#catalog-key-close").addEventListener("click", () => dialog.close());
    dialog.addEventListener("close", () => { if (!dialog.open) value.value = ""; });

    /** Refresh browser access after a key change and return to Ask only when authorized.
     * @param {string|null} block Pasted key, or null to forget all browser grants.
     * @returns {Promise<void>}
     */
    async function changeAccess(block) {
        const revision = ++latestRevision;
        recheck.hidden = true;
        status.textContent = "Checking access…";
        try {
            const redemption = block === null ? null : await redeemCatalogKey(block);
            if (block === null) await forgetCatalogAccess();
            if (revision === latestRevision) value.value = "";
            const ask = await onAccessChanged({forgotten: block === null});
            if (!dialog.open || revision !== latestRevision) return;
            if (block === null) {
                groups.textContent = "";
                forgetHelp.hidden = forget.hidden = true;
                status.textContent = "Access keys forgotten in this browser.";
                return;
            }
            if (!redemption.access) {
                status.textContent = redemption.warning;
                recheck.hidden = false;
                return;
            }
            if (returnToQuestion(ask)) return;
            const access = await showBrowserAccess(revision, redemption.access);
            if (!access) return;
            if (redemption.warning) {
                status.textContent = redemption.warning;
                value.focus();
            } else if (!ask) status.textContent = "Could not check AskEO access. Close this dialog and choose Check access again.";
            else if (!ask.enabled) status.textContent = "AskEO is not enabled on this site.";
            else if (!access.ask_enabled && access.groups.length) {
                status.textContent = "This key does not include AskEO. Ask your administrator for a key with “Allow AskEO” selected.";
                value.focus();
            } else {
                status.textContent = "Could not confirm AskEO access. Check that this site can save cookies.";
            }
        } catch (error) {
            if (revision === latestRevision) status.textContent = error.message;
        }
    }
    form.addEventListener("submit", event => {
        event.preventDefault();
        void changeAccess(value.value);
    });
    forget.addEventListener("click", () => void changeAccess(null));
    return openKeyDialog;
}

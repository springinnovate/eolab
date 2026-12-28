/** Apply one browser's workspace choice to personal settings and private additions to shared maps. */

/**
 * @typedef {{read:()=>string|null, write:(value:string)=>boolean, clear:()=>boolean}} WorkspaceStore
 * @typedef {{map:WorkspaceStore, panels:WorkspaceStore, fading:WorkspaceStore, placeSearch:WorkspaceStore}} WorkspaceStores
 * @typedef {WorkspaceStores & {decision:WorkspaceStore & {key:string}, visitorMap:WorkspaceStore|null,
 *   clearVisitorMaps:()=>boolean}} WorkspacePreferences
 */

/**
 * Explain cookies and offer to remember a personal edit or a visitor's first added layer. Published
 * links use the same decision but never restore personal map or panel settings.
 *
 * @param {Document} document Application page, for the lifetime of the map.
 * @param {WorkspacePreferences|null} stores Browser preferences, or null for an editor or missing link.
 * @param {()=>void} openSettings Reveal the tools panel's Settings page.
 * @return {({map:WorkspaceStore} & Partial<WorkspaceStores>)|null} Personal stores, only this link's additions, or no storage.
 */
export function bindWorkspaceMemory(document, stores, openSettings) {
    const question = document.querySelector("#workspace-question");
    const cookies = document.querySelector("#cookie-info");
    const settings = document.querySelector("#cookie-settings");
    document.querySelector("#version-cookie-info").addEventListener("click", () => {
        settings.hidden = stores === null;
        cookies.showModal();
    });
    for (const selector of ["#settings-cookie-info", "#prompt-cookie-info"]) {
        document.querySelector(selector).addEventListener("click", () => {
            settings.hidden = true;
            cookies.showModal();
        });
    }
    if (stores === null) return null;

    const browser = document.defaultView;
    const toggle = document.querySelector("#remember-workspace");
    const effect = document.querySelector("#workspace-effect");
    const outcome = document.querySelector("#workspace-outcome");
    const result = document.querySelector("#workspace-result");
    const {decision, visitorMap, clearVisitorMaps, ...preferences} = stores;
    const map = visitorMap ?? preferences.map;
    if (visitorMap) {
        document.querySelector("#workspace-summary").textContent =
            "Keep the layers you add to each shared map in this browser. Other visitors will still see the published map.";
        document.querySelector("#workspace-privacy").textContent =
            "This also saves your personal workspace. Anyone using this browser profile can reopen saved layers if they have access.";
        document.querySelector("#workspace-help").textContent =
            "Save your personal workspace and the layers you add to each shared map in this browser. Reset to base map removes your additions from this map only.";
    }
    /** Latest serialized values in this tab, including edits made before opting in.
     * @type {Map<WorkspaceStore, string>}
     */
    const current = new Map();
    let choice = decision.read();
    /** @type {number|undefined} */
    let noticeTimer;
    document.querySelector("#workspace-choice").hidden = false;

    /** Reflect a local choice or one from another tab without changing the open map.
     * @param {string} [message] Feedback for the last Settings action.
     * @return {void}
     */
    function renderChoice(message = "") {
        toggle.checked = choice === "yes";
        effect.textContent = message || (toggle.checked
            ? "Turning this off removes your saved workspace and your saved additions to all shared maps. Your open map stays as it is."
            : "");
        outcome.hidePopover();
    }

    /** Show a brief confirmation with a shortcut back to Settings.
     * @param {string} message Result to announce.
     * @return {void}
     */
    function showNotice(message) {
        browser.clearTimeout(noticeTimer);
        outcome.showPopover();
        result.textContent = message;
        noticeTimer = browser.setTimeout(() => {
            if (!outcome.matches(":focus-within")) outcome.hidePopover();
        }, 8000);
    }

    /** Recheck permission at write time, including before a delayed map save.
     * @return {boolean} Whether this tab and the stored choice both allow saving.
     */
    function canRemember() {
        return choice === "yes" && decision.read() === "yes";
    }

    /** Revoke permission before removing each optional copy, even if one operation fails.
     * @return {boolean} Whether all changes reached browser storage.
     */
    function forgetWorkspace() {
        choice = "no";
        let success = decision.write(choice);
        if (!success) decision.clear();
        for (const store of Object.values(preferences)) {
            if (!store.clear()) success = false;
        }
        if (!clearVisitorMaps()) success = false;
        return success;
    }

    /** Save the current preferences or remove only their stored copies.
     * @param {boolean} remember Whether the person opted in.
     * @param {boolean} [fromPrompt] Show a confirmation when the first question closes.
     * @return {void}
     */
    function choose(remember, fromPrompt = false) {
        let success;
        if (remember) {
            choice = "yes";
            // Clear untouched preferences so an old copy cannot resurface on the next visit.
            const activeStores = visitorMap ? [visitorMap] : Object.values(preferences);
            success = decision.write(choice) && activeStores.every(store =>
                current.has(store) ? store.write(current.get(store)) : store.clear());
            if (!success) forgetWorkspace();
        } else {
            success = forgetWorkspace();
        }
        const error = success ? "" : "This browser couldn’t update your saved workspace. Check your site storage settings.";
        const drawings = visitorMap ? "" : " Personal drawings left on the map will reopen in this browser.";
        renderChoice(error || (!remember && !fromPrompt ? "Saved copy removed. Your open map is unchanged." + drawings : ""));
        if (fromPrompt) {
            const confirmation = visitorMap ? "Your added layers will reopen in this browser."
                : "Your workspace will reopen next time you use this browser.";
            showNotice(error || (remember ? confirmation : "Workspace saving is off." + drawings));
        }
    }

    /** Let each preference owner keep using its existing format and update schedule.
     * @param {WorkspaceStore} store One optional browser preference.
     * @return {WorkspaceStore} The same interface with reads and changes gated by the saved choice.
     */
    function gateStorage(store) {
        return {
            /** @return {string|null} A previously saved value only after opt-in. */
            read() {
                if (!canRemember()) return null;
                const value = store.read();
                if (value !== null) current.set(store, value);
                return value;
            },
            /** @param {string} value Serialized preference. @return {boolean} Whether persisted. */
            write(value) {
                current.set(store, value);
                if (store === map && choice === null && browser.navigator.userActivation?.hasBeenActive !== false
                    && !document.querySelector("dialog[open]")) {
                    question.showModal();
                }
                if (!canRemember()) return false;
                if (store.write(value)) return true;
                showNotice("This browser couldn’t save your changes. Check your site storage settings.");
                return false;
            },
            /** @return {boolean} Whether the saved value was removed. */
            clear() {
                current.delete(store);
                return canRemember() && store.clear();
            },
        };
    }

    settings.addEventListener("click", () => {
        cookies.close();
        openSettings();
    });
    outcome.addEventListener("focusout", () => outcome.hidePopover());
    document.querySelector("#review-workspace-choice").addEventListener("click", () => {
        outcome.hidePopover();
        openSettings();
    });
    question.addEventListener("close", () => {
        if (choice === null) choose(question.returnValue === "yes", true);
    });
    toggle.addEventListener("change", () => choose(toggle.checked));
    browser.addEventListener("storage", event => {
        if (event.key !== decision.key && event.key !== null) return;
        choice = decision.read() ?? "no";
        if (question.open) question.close();
        renderChoice();
    });
    renderChoice();
    if (visitorMap) return {map: gateStorage(visitorMap)};
    return {
        map: gateStorage(preferences.map),
        panels: gateStorage(preferences.panels),
        fading: gateStorage(preferences.fading),
        placeSearch: gateStorage(preferences.placeSearch),
    };
}

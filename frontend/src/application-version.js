/** Keep an open map from using controls built for a previous server version. */

const VERSION_CHECK_MS = 30000;
const PREVIOUS_VERSION_KEY = "eolab.version-before-reload";

/**
 * Read the deployed version without renewing startup cookies or using a cached response.
 * @param {Window} browser Map window.
 * @param {AbortSignal} visible Aborted when the tab leaves the foreground.
 * @return {Promise<string|null>} EOLab version, or null if the server could not confirm it.
 */
async function readServerVersion(browser, visible) {
    try {
        const response = await browser.fetch("/healthz", {
            cache: "no-store",
            signal: AbortSignal.any([visible, AbortSignal.timeout(10000)]),
        });
        if (!response.ok) return null;
        const health = await response.json();
        if (health?.status === "ok" && health.service === "eolab" && typeof health.version === "string") {
            return health.version.trim() || null;
        }
    } catch {
        // A deployment can temporarily interrupt requests without changing the version.
    }
    return null;
}

/**
 * Confirm a version change once, after the browser reloads and reads the new settings.
 * @param {Window} browser Map window after startup.
 * @param {Storage|null} storage Tab storage when available.
 * @param {string} appVersion Version actually loaded by this tab.
 * @return {void}
 */
function confirmVersionChange(browser, storage, appVersion) {
    let previousVersion;
    try {
        previousVersion = storage?.getItem(PREVIOUS_VERSION_KEY);
        if (previousVersion) storage.removeItem(PREVIOUS_VERSION_KEY);
    } catch {
        return;
    }
    if (!previousVersion || previousVersion === appVersion) return;
    if (browser.performance.getEntriesByType("navigation")[0]?.type !== "reload") return;
    /** @type {HTMLElement} */
    const notice = browser.document.querySelector("#application-reloaded");
    notice.querySelector("bdi").textContent = appVersion;
    notice.showPopover();
    browser.setTimeout(() => notice.hidePopover(), 2000);
}

/**
 * Require a reload when the server version differs from the one that opened this map.
 * Check every 30 seconds while visible and immediately when the tab returns.
 * @param {string} appVersion Version supplied by the map's startup configuration.
 * @param {Storage|null} storage Tab storage for the one-time reload confirmation.
 * @param {Window} [browser=window] Map window that owns the dialog and request lifetime.
 * @return {void}
 */
export function watchApplicationVersion(appVersion, storage, browser = window) {
    const page = browser.document;
    /** @type {HTMLDialogElement} */
    const dialog = page.querySelector("#application-update");
    confirmVersionChange(browser, storage, appVersion);

    // Capture before document shortcuts such as Escape to cancel drawing.
    browser.addEventListener("keydown", event => {
        if (dialog.open) event.stopImmediatePropagation();
    }, true);
    dialog.addEventListener("cancel", event => event.preventDefault());
    dialog.querySelector("button").addEventListener("click", () => browser.location.reload());

    /** @type {AbortController|null} Current period of visible map use. */
    let active = null;
    /** @type {number|undefined} Next scheduled check. */
    let timer;

    /** Cancel pending work and ignore late responses from this visibility period.
     * @return {void}
     */
    function pauseChecks() {
        browser.clearTimeout(timer);
        active?.abort();
        active = null;
    }

    /** Block further map interaction only after a confirmed version change.
     * @param {AbortSignal} visible Lifetime of the current foreground period.
     * @return {Promise<void>} Resolves after showing the dialog or scheduling the next check.
     */
    async function checkVersion(visible) {
        const version = await readServerVersion(browser, visible);
        if (visible.aborted) return;
        if (!version || version === appVersion) {
            timer = browser.setTimeout(() => checkVersion(visible), VERSION_CHECK_MS);
            return;
        }
        pauseChecks();
        try {
            storage?.setItem(PREVIOUS_VERSION_KEY, appVersion);
        } catch {
            // Storage restrictions must not prevent a reload.
        }
        dialog.querySelector("bdi").textContent = version;
        dialog.showModal();
        // Delayed results can otherwise open another dialog above the reload button.
        browser.addEventListener("beforetoggle", event => {
            if (event.newState === "open") event.preventDefault();
        }, true);
    }

    /** Resume immediately after a hidden or cached page returns, avoiding duplicate checks.
     * @return {void}
     */
    function syncVersionChecks() {
        if (page.hidden) {
            pauseChecks();
        } else if (!active && !dialog.open) {
            active = new AbortController();
            void checkVersion(active.signal);
        }
    }

    page.addEventListener("visibilitychange", syncVersionChecks);
    browser.addEventListener("pagehide", pauseChecks);
    browser.addEventListener("pageshow", syncVersionChecks);
    if (!page.hidden) {
        // Startup just returned the current version.
        active = new AbortController();
        const {signal} = active;
        timer = browser.setTimeout(() => checkVersion(signal), VERSION_CHECK_MS);
    }
}

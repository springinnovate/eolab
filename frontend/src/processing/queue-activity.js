/** Display the shared job counts in the map toolbar and its Data tools menu.
 * Refresh every ten seconds after a completed request while this document is visible.
 * @param {Document} page Map document that owns both labels and the polling lifetime.
 * @param {import("./api.js").ProcessingApiClient} api Source of shared queue snapshots.
 * @return {void}
 */
export function showQueueActivity(page, api) {
    const labels = page.querySelectorAll("[data-queue-activity]");
    let timer;
    let active;

    /** Update both copies of the same queue snapshot.
     * @param {string} text User-facing counts or loading state.
     * @return {void}
     */
    function display(text) {
        for (const label of labels) label.textContent = text;
    }

    /** Read one snapshot and schedule the next read if the page is still visible.
     * @param {AbortSignal} visible Aborted when the current visibility period ends.
     * @return {Promise<void>} Resolves after displaying the counts or their availability.
     */
    async function refresh(visible) {
        try {
            const signal = AbortSignal.any([visible, AbortSignal.timeout(10000)]);
            const {running, queued} = await api.readQueueActivity(signal);
            if (!visible.aborted) display(running || queued ? `${running} running · ${queued} queued` : "Idle");
        } catch {
            if (!visible.aborted) display("Queue unavailable");
        }
        if (!visible.aborted) timer = setTimeout(() => refresh(visible), 10000);
    }

    /** Pause in the background and request a fresh snapshot when the map returns.
     * @return {void}
     */
    function updateVisibility() {
        clearTimeout(timer);
        active?.abort();
        if (page.hidden) return;
        active = new AbortController();
        display("Checking queue…");
        void refresh(active.signal);
    }

    page.addEventListener("visibilitychange", updateVisibility);
    updateVisibility();
}

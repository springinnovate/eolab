import { formatDownloadBytes } from "./presentation.js";

/** Format a queue wait or sample age in whole seconds, minutes and hours.
 * @param {number} seconds Elapsed time at the database snapshot.
 * @return {string} Duration with explicit units.
 */
function formatQueueTime(seconds) {
    const elapsed = Math.floor(seconds);
    if (elapsed < 60) return `${elapsed} s`;
    const minutes = Math.floor(elapsed / 60);
    if (minutes < 60) return `${minutes} min ${elapsed % 60} s`;
    return `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}

/** Show slot occupancy separately from the workers that have checked in.
 * @param {Document} page Map document containing System status.
 * @param {import("./api.js").QueueActivity} sample Current shared queue and worker readings.
 * @return {string} Warning for both the disclosure and the closed footer, or an empty string.
 */
function displayProcessingStatus(page, sample) {
    const {capacity, running, cancelling, queued, processing, workers, interactiveOnly} = sample;
    const executing = running - cancelling;
    const calculating = processing.running - processing.cancelling;
    const counts = [
        calculating, processing.cancelling, processing.queued,
        executing - calculating, cancelling - processing.cancelling, queued - processing.queued,
    ];
    page.querySelectorAll("#processing-status tbody td").forEach((cell, i) => {
        cell.textContent = String(counts[i]);
    });
    const slots = Array.from({length: capacity}, (_, i) => {
        const slot = page.createElement("span");
        slot.className = i < executing ? "running" : i < running ? "cancelling" : interactiveOnly ? "reserved" : "";
        return slot;
    });
    page.getElementById("processing-slots").replaceChildren(...slots);
    const occupied = capacity === 1 ? (running ? "1 slot in use" : "1 slot free") : `${running} of ${capacity} slots in use`;
    const summary = `${occupied} · ${queued} queued`;
    const current = workers !== null && workers.reporting !== null;
    let warning = "";
    if (!workers) warning = "No worker report yet";
    else if (!current) warning = "Worker report overdue";
    else if (workers.reporting < capacity) {
        const missing = capacity - workers.reporting;
        warning = missing === 1 ? "1 worker hasn’t reported in 15 s" : `${missing} workers haven’t reported in 15 s`;
    }
    const details = [];
    if (warning) details.push(`${summary}.`);
    if (interactiveOnly) details.push("1 slot is reserved for interactive requests.");
    if (cancelling) details.push("Cancelling jobs keep their slots until they stop.");
    page.getElementById("processing-headline").textContent = warning || (running || queued ? summary : "Idle");
    page.getElementById("processing-slot-detail").textContent = details.join(" ");
    page.getElementById("processing-wait").textContent = queued ? formatQueueTime(sample.oldestQueuedSeconds) : "None";
    page.getElementById("processing-report-age").textContent = workers ? `Report age ${formatQueueTime(workers.ageSeconds)}` : "";
    page.getElementById("processing-worker-warning").hidden = current;
    page.getElementById("processing-usage").hidden = !current;
    if (current) {
        page.getElementById("processing-reporting").textContent = `${workers.reporting} of ${capacity}`;
        page.getElementById("processing-memory").textContent = workers.memoryBytes === null ?
            "Unavailable" : formatDownloadBytes(workers.memoryBytes);
        const cores = workers.cpuCores === null ? null : Number(workers.cpuCores.toFixed(2));
        page.getElementById("processing-cpu").textContent = cores === null ? "Unavailable" :
            `${cores} ${cores === 1 ? "core" : "cores"}`;
    }
    const checked = page.getElementById("processing-checked");
    checked.dateTime = sample.observedAt;
    checked.textContent = new Date(sample.observedAt).toISOString().slice(11, 19) + " UTC";
    return warning;
}

/** Share one queue snapshot between Data tools and the Processing disclosure.
 * Wait two seconds after each response before polling again while the page is visible.
 * @param {Document} page Map document that owns the queue labels and their polling lifetime.
 * @param {import("./api.js").ProcessingApiClient} api Source of shared queue snapshots.
 * @return {void}
 */
export function showQueueActivity(page, api) {
    const labels = page.querySelectorAll("[data-queue-activity]");
    let timer;
    let active;

    /** Keep fresh counts visible even when worker measurements are missing.
     * @param {import("./api.js").QueueActivity|null} sample Latest reading, or null while loading or unavailable.
     * @param {boolean} [loading] Whether the first request after becoming visible is pending.
     * @return {void}
     */
    function display(sample, loading = false) {
        let text = loading ? "Checking queue…" : "Queue unavailable";
        let warning = loading ? "" : "Status unavailable";
        if (sample) {
            const {running, cancelling, queued} = sample;
            const stopping = cancelling ? ` · ${cancelling} cancelling` : "";
            text = running || queued ? `${running - cancelling} running${stopping} · ${queued} queued` : "Idle";
            warning = displayProcessingStatus(page, sample);
        } else {
            page.getElementById("processing-headline").textContent = loading ? text : warning;
        }
        for (const label of labels) label.textContent = text;
        page.getElementById("processing-snapshot").hidden = !sample;
        page.getElementById("processing-unavailable").hidden = loading || Boolean(sample);
        const status = page.getElementById("processing-status");
        status.classList.toggle("is-warning", Boolean(warning));
        status.classList.toggle("is-connected", Boolean(sample && !warning));
        const notice = page.getElementById("processing-notice");
        notice.hidden = !warning;
        notice.textContent = warning ? `Processing · ${warning}` : "";
        const announcement = page.getElementById("processing-state-announcement");
        const message = notice.textContent || "Processing workers reporting";
        if (!loading && announcement.textContent !== message) announcement.textContent = message;
    }

    /** Read one snapshot and schedule the next read if the page is still visible.
     * @param {AbortSignal} visible Aborted when the current visibility period ends.
     * @return {Promise<void>} Resolves after displaying the counts or their availability.
     */
    async function refresh(visible) {
        try {
            const signal = AbortSignal.any([visible, AbortSignal.timeout(10000)]);
            const snapshot = await api.readQueueActivity(signal);
            if (!visible.aborted) display(snapshot);
        } catch {
            if (!visible.aborted) display(null);
        }
        if (!visible.aborted) timer = setTimeout(() => refresh(visible), 2000);
    }

    /** Pause in the background and request a fresh snapshot when the map returns.
     * @return {void}
     */
    function updateVisibility() {
        clearTimeout(timer);
        active?.abort();
        if (page.hidden) return;
        active = new AbortController();
        display(null, true);
        void refresh(active.signal);
    }

    page.addEventListener("visibilitychange", updateVisibility);
    updateVisibility();
}

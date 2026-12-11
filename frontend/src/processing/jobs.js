/** Refresh this browser session's Processing jobs for model and calculation views. */
export const ACTIVE_JOB_STATES = new Set(["queued", "running", "cancelling"]);

/** Share job history, status updates and cancellation or deletion responses across views. */
export class ProcessingJobs {
    /** @param {Object} api Processing transport. @param {Object} [clock=globalThis] Timer provider. */
    constructor(api, clock = globalThis) {
        Object.assign(this, { api, clock });
        this.jobs = [];
        this.error = "";
        this.listeners = new Set();
        this.tracked = new Set();
        this.views = new Map();
        /** @type {Set<string>|null} Jobs changed locally during the current refresh. */
        this.jobsChangedDuringRefresh = null;
        this.refreshing = null;
        this.timer = null;
        this.destroyed = false;
        this.stopEvents = null;
        this.eventRevision = 0;
    }
    /** Observe shared history. @param {Function} listener Receives store. @return {Function} Unsubscribe. */
    subscribe(listener) { this.listeners.add(listener); return () => this.listeners.delete(listener); }
    /** Follow an owned calculation for the lifetime of a view, outside saved run history.
     * Status reads also renew the server's lease while the result is displayed.
     * @param {Object} job Initial owned job snapshot.
     * @param {(job:Object|null)=>void} listener Receives updates, or null when access ends.
     * @return {()=>void} Stop observing and renewing this handle.
     */
    observeView(job, listener) {
        this.views.set(job.jobId, {job, listener});
        this.schedule();
        return () => {
            this.jobsChangedDuringRefresh?.add(job.jobId);
            this.views.delete(job.jobId);
            this.schedule();
        };
    }
    /** Send the latest job list and refresh error to subscribed views. @return {void} */
    notify() { if (!this.destroyed) for (const listener of this.listeners) listener(this); }
    /** Keep a submission or action response when an older status read is pending.
     * Other jobs in that read can still update normally.
     * @param {Object} job Job snapshot returned by submission, cancellation, or deletion.
     * @return {void}
     */
    accept(job) {
        this.jobsChangedDuringRefresh?.add(job.jobId);
        const view = this.views.get(job.jobId);
        if (view) {
            view.job = job;
            view.listener(job);
            this.schedule();
            return;
        }
        this.jobs = [job, ...this.jobs.filter(item => item.jobId !== job.jobId)];
        this.notify();
        this.schedule();
    }
    /** Refresh tracked and active jobs together, preserving newer local changes.
     * Idle refreshes recover recent history. Active refreshes query only the IDs
     * needed by this observer and retain unrelated history already displayed.
     * @return {Promise<void>} The existing in-flight read, or a new refresh.
     */
    refresh() {
        if (this.refreshing) return this.refreshing;
        const changedJobs = new Set();
        this.jobsChangedDuringRefresh = changedJobs;
        const eventRevision = this.eventRevision;
        const requested = new Set([...this.tracked,
            ...this.jobs.filter(job => ACTIVE_JOB_STATES.has(job.status)).map(job => job.jobId)]);
        const refreshHistory = requested.size === 0 &&
            ![...this.views.values()].some(view => ACTIVE_JOB_STATES.has(view.job.status));
        const viewIds = new Set(this.views.keys());
        for (const id of viewIds) requested.add(id);
        this.refreshing = (async () => {
            try {
                const [history, {jobs, unavailableJobIds}] = await Promise.all([
                    refreshHistory ? this.api.listJobs() : [],
                    requested.size ? this.api.readJobStatuses([...requested]) : {jobs: [], unavailableJobIds: []},
                ]);
                if (!this.destroyed) {
                    for (const job of jobs) {
                        const view = this.views.get(job.jobId);
                        if (view && !changedJobs.has(job.jobId)) { view.job = job; view.listener(job); }
                    }
                    const accepted = [...history, ...jobs].filter(job => !viewIds.has(job.jobId) && !changedJobs.has(job.jobId));
                    this.jobs = [...this.jobs.filter(job => changedJobs.has(job.jobId) ||
                        (!refreshHistory && !requested.has(job.jobId))), ...accepted];
                    for (const id of unavailableJobIds) if (viewIds.has(id)) this.views.get(id)?.listener(null);
                    const unavailable = unavailableJobIds.filter(id => !viewIds.has(id) && !changedJobs.has(id));
                    this.error = unavailable.length ? "A requested processing job is unavailable. Retry the calculation." : "";
                    for (const id of unavailable) this.tracked.delete(id);
                }
            } catch (error) {
                this.error = `Processing history unavailable: ${error.message}`;
            }
        })().finally(() => {
            this.jobsChangedDuringRefresh = null;
            this.refreshing = null; this.notify(); this.schedule();
            // An event arriving during a read may describe a newer commit than
            // that read saw. Coalesce the burst into exactly one subsequent read.
            if (!this.destroyed && eventRevision !== this.eventRevision) void this.refresh();
        });
        return this.refreshing;
    }
    /** Schedule progress/expiry updates. @return {void} */
    schedule() {
        this.clock.clearTimeout(this.timer);
        const active = this.jobs.some(job => ACTIVE_JOB_STATES.has(job.status)) || this.tracked.size ||
            [...this.views.values()].some(view => ACTIVE_JOB_STATES.has(view.job.status));
        if (!this.destroyed && active && !this.stopEvents) this.stopEvents = this.api.watchJobs?.(() => {
            if (this.destroyed) return;
            this.eventRevision += 1;
            void this.refresh();
        }) ?? null;
        if ((!active || this.destroyed) && this.stopEvents) { this.stopEvents(); this.stopEvents = null; }
        if (!this.destroyed) {
            const delay = active ? 2000 : 30000;
            this.timer = this.clock.setTimeout(() => void this.refresh(), delay);
        }
    }
    /** Mutate one owned job and refresh. @param {string} id Job ID. @param {string} action Cancel or delete. @return {Promise<Object|undefined>} Updated job. */
    async action(id, action) {
        const job = action === "cancel" ? await this.api.cancelJob(id) : await this.api.deleteJob(id);
        if (job?.jobId) this.accept(job);
        await this.refresh();
        return job;
    }
    /** Stop the shared poller. @return {void} */
    destroy() {
        this.destroyed = true; this.clock.clearTimeout(this.timer); this.listeners.clear(); this.views.clear();
        this.stopEvents?.(); this.stopEvents = null;
    }
}

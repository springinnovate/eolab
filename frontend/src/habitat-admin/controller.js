/** Prepare named Catalog areas and observe administrator-owned Habitat jobs. */
import { ACTIVE_PREPARATION_STATES, RETRY_ALL_OPERATION, canRetryPreparation, preparationStatus } from "./api.js";
import { interpolationInput } from "../habitat-interpolation.js";
import { validateVectorSelection } from "../selected-area.js";
import { EMPTY_VECTOR_FILTER, normalizeVectorFilter, vectorFilterSummary } from "../vector/filter.js";

const PENDING_KEY = "eolab.habitatAdmin.pending.v1";

/** One exact saved area/year and its independent preparation and cache snapshots.
 * @typedef {Object} HabitatAreaStatus
 * @property {string} key Canonical Catalog source/filter and assessment year identity.
 * @property {string} name Latest attempt's display name; never used for grouping.
 * @property {number} year Assessment year.
 * @property {Object} selection Validated immutable Catalog source and predicate.
 * @property {Object} latest Most recently requested attempt, regardless of outcome.
 * @property {Object[]} previous Earlier attempts in newest-first request order.
 * @property {{cachedTiles:number,missingTiles:number,requiredTiles:number}|null} coverage Last explicitly requested current-cache snapshot.
 * @property {string|null} checkedAt Browser timestamp for that successful cache read.
 * @property {string} coverageError Latest cache-read failure; prior coverage stays visible.
 * @property {boolean} checking Whether this row has an explicit cache read in progress.
 */

/** Identify one exact Catalog predicate and assessment year, independently of its label.
 * @param {Object} selection Validated immutable Catalog selection.
 * @param {number} year Assessment year.
 * @param {Record<string,string>} [interpolation] Source overrides for this stack.
 * @returns {string} Stable local queue identity, never a server source locator.
 */
function preparationKey(selection, year, interpolation = {}) {
    return JSON.stringify([selection, year, ...Object.entries(interpolation).sort(([a], [b]) => a.localeCompare(b))]);
}

/** Own explicit cache inventory/coverage reads, recoverable submissions and preparation history. */
export class HabitatAdminController {
    /** Connect the Habitat admin view to existing source and job APIs.
     * @param {Object} dependencies Feature-local dependencies.
     * @param {import("./api.js").HabitatAdminApi} dependencies.api Authenticated admin transport.
     * @param {{bind:(handlers:Object)=>void,render:(state:Object)=>void,renderHistoryProgress:(state:Object)=>void,destroy?:()=>void}} dependencies.view Presentation boundary with a lightweight history-progress update.
     * @param {Document} [dependencies.documentContext=globalThis.document] Visibility event source.
     * @param {Window} [dependencies.windowContext=globalThis.window] Page lifecycle event source.
     * @param {{setTimeout:Function,clearTimeout:Function}} [dependencies.clock=globalThis] Polling scheduler.
     * @param {()=>string} [dependencies.newId] Generate stable command and local area identities.
     * @param {Storage|null} [dependencies.storage] Browser storage for exact uncertain commands; defaults to this window's localStorage, excluding credentials.
     */
    constructor({ api, view, documentContext = globalThis.document, windowContext = globalThis.window,
        clock = globalThis, newId = () => globalThis.crypto.randomUUID().replaceAll("-", ""), storage }) {
        Object.assign(this, { api, view, clock, newId, storage });
        this.document = documentContext; this.window = windowContext;
        if (storage === undefined) {
            try { this.storage = windowContext?.localStorage ?? null; } catch { this.storage = null; }
        }
        this.state = { options: null, sources: [], searching: false, searchError: "", nextSearch: null,
            areas: [], years: [], coverageRows: [], checking: false, submissions: [], jobs: [], areaRows: [], bulkJobs: [], expiredJobs: [],
            inventory: null, inventoryLoading: false, inventoryError: "", inventoryCheckedAt: null,
            historyLoading: false, historyComplete: false, historyReadCount: 0, historyCheckedAt: null,
            historyError: "", error: "", submitting: false, canPrepare: false };
        this.jobs = new Map(); this.jobMutations = new Map(); this.mutationRevision = 0;
        this.failureLogs = new Map(); this.savedCoverage = new Map();
        this.readControllers = new Set(); this.mutationControllers = new Set();
        this.searchRevision = 0; this.coverageRevision = 0; this.historyRevision = 0; this.inventoryRevision = 0;
        this.started = false; this.destroyed = false; this.pageHidden = false; this.yearsEdited = false;
        this.historyHead = null; this.timer = null; this.query = "";
        this.onVisibility = () => this.isVisible() ? this.resume() : this.suspend();
        this.onPageHide = () => { this.pageHidden = true; this.suspend(); };
        this.onPageShow = () => { this.pageHidden = false; this.resume(); };
        view.bind({ search: query => this.search(query), searchMore: () => this.searchMore(),
            addArea: (name, key, filter) => this.addArea(name, key, filter), removeArea: id => this.removeArea(id),
            setYears: years => this.setYears(years), check: () => this.check(), prepare: () => this.prepare(),
            recover: key => this.recover(key), refreshHistory: () => this.refreshHistory(), checkSavedArea: key => this.checkSavedArea(key),
            cancel: id => this.cancel(id), retry: id => this.retry(id), retryAll: () => this.retryAll(), refreshInventory: () => this.refreshInventory(),
            openFailureLog: id => this.openFailureLog(id), closeFailureLog: id => this.closeFailureLog(id) });
    }

    /** Restore uncertain commands without posting them and load visible metadata/history.
     * @returns {Promise<void>} Resolves after initial visible reads settle.
     */
    async start() {
        if (this.started || this.destroyed) return;
        this.started = true; this.restorePending();
        this.document?.addEventListener("visibilitychange", this.onVisibility);
        this.window?.addEventListener("pagehide", this.onPageHide);
        this.window?.addEventListener("pageshow", this.onPageShow);
        this.render();
        await this.resume();
    }

    /** Determine whether browser-owned reads should run.
     * @returns {boolean} True while the page is visible and has not been disposed.
     */
    isVisible() { return !this.destroyed && !this.pageHidden && this.document?.visibilityState !== "hidden" && !this.document?.hidden; }

    /** Refresh after visibility returns without resubmitting accepted or uncertain work.
     * @returns {Promise<void>} Resolves when current options and history reads settle.
     */
    async resume() {
        if (!this.started || !this.isVisible()) return;
        await Promise.all([this.state.options ? Promise.resolve() : this.loadOptions(), this.readHistory()]);
    }

    /** Stop page-owned reads and timers while leaving server jobs and saved commands intact.
     * @returns {void}
     */
    suspend() {
        this.clock.clearTimeout(this.timer); this.timer = null;
        for (const controller of this.readControllers) controller.abort();
        this.readControllers.clear();
        for (const [id, log] of this.failureLogs) if (log.controller) this.failureLogs.delete(id);
        for (const snapshot of this.savedCoverage.values()) { snapshot.controller = null; snapshot.checking = false; }
        this.searchRevision++; this.coverageRevision++; this.historyRevision++; this.inventoryRevision++;
        this.searchRequest = null; this.coverageRequest = null; this.historyRequest = null; this.optionsRequest = null; this.inventoryRequest = null;
        this.state.searching = this.state.checking = this.state.historyLoading = this.state.inventoryLoading = false;
        this.render();
    }

    /** Read available tile or saved-area failures after the administrator expands a report.
     * @param {string} id Preparation whose report supplies tile-download or saved-area failures.
     * @returns {Promise<void>} Resolves after the log, a read error or cancellation.
     */
    async openFailureLog(id) {
        const job = this.jobs.get(id), current = this.failureLogs.get(id);
        if (!this.isVisible() || !(job?.result?.failedTileCount || job?.result?.failedCount) || preparationStatus(job) !== "ready" ||
            current?.controller || current?.failures) return;
        const controller = new AbortController();
        const log = {sha256: job.result.sha256, controller, failures: null, error: ""};
        this.failureLogs.set(id, log); this.readControllers.add(controller); this.render();
        try {
            const failures = await (job.operation === RETRY_ALL_OPERATION
                ? this.api.retryAllFailures(job.result, controller.signal) : this.api.failureLog(job.result, controller.signal));
            if (!controller.signal.aborted) log.failures = failures;
        } catch (error) {
            if (!controller.signal.aborted) log.error = error.message;
        } finally {
            this.readControllers.delete(controller);
            if (this.failureLogs.get(id) === log) { log.controller = null; this.render(); }
        }
    }

    /** Cancel an unfinished report read when its disclosure closes.
     * @param {string} id Preparation whose log was closed.
     * @returns {void}
     */
    closeFailureLog(id) {
        const log = this.failureLogs.get(id);
        if (!log?.controller) return;
        this.failureLogs.delete(id); log.controller.abort(); this.render();
    }

    /** Read a cache-wide snapshot only after an explicit Refresh action.
     * Existing snapshots remain visible on a read failure. Hiding the page aborts
     * the read; returning to the page never schedules another inventory request.
     * @returns {Promise<void>} Resolves after the current snapshot or error is shown.
     */
    async refreshInventory() {
        if (!this.isVisible() || this.inventoryRequest) return;
        const revision = ++this.inventoryRevision, controller = new AbortController();
        this.inventoryRequest = controller; this.readControllers.add(controller);
        this.state.inventoryLoading = true; this.state.inventoryError = ""; this.render();
        try {
            const rows = await this.api.inventory(controller.signal);
            if (this.destroyed || controller.signal.aborted || revision !== this.inventoryRevision) return;
            this.state.inventory = rows; this.state.inventoryCheckedAt = new Date().toISOString();
        } catch (error) {
            if (!this.destroyed && !controller.signal.aborted && revision === this.inventoryRevision) this.state.inventoryError = error.message;
        } finally {
            this.readControllers.delete(controller);
            if (this.inventoryRequest === controller) {
                this.inventoryRequest = null; this.state.inventoryLoading = false; this.render();
            }
        }
    }

    /** Read packaged scientific choices without initiating coverage or acquisition.
     * @returns {Promise<void>} Resolves after choices or an actionable error are shown.
     */
    async loadOptions() {
        if (this.optionsRequest) { await this.optionsPromise.catch(() => {}); return; }
        const controller = new AbortController(); this.readControllers.add(controller); this.optionsRequest = controller;
        try {
            const options = await (this.optionsPromise = this.api.getOptions(controller.signal));
            if (this.destroyed || controller.signal.aborted || this.optionsRequest !== controller) return;
            this.state.options = options;
            if (!this.yearsEdited && !this.state.years.length) this.state.years = [options.defaultYear];
            this.rebuildRows();
        } catch (error) {
            if (!this.destroyed && !controller.signal.aborted) this.state.error = `Available Habitat years could not be loaded: ${error.message}`;
        } finally {
            this.readControllers.delete(controller);
            if (this.optionsRequest === controller) this.optionsRequest = null;
            this.render();
        }
    }

    /** Search Catalog area metadata after an explicit user action.
     * @param {string} query User's Catalog search text.
     * @returns {Promise<void>} Resolves after current search results or error are displayed.
     */
    search(query) { this.query = query.trim(); return this.searchPage(false); }

    /** Request the next page of the current Catalog search.
     * @returns {Promise<void>} Resolves after another result page, or immediately without a next page.
     */
    searchMore() { return this.state.nextSearch && !this.state.searching ? this.searchPage(true) : Promise.resolve(); }

    /** Replace or append Catalog choices, discarding obsolete search responses.
     * @param {boolean} more Whether to follow the current continuation link.
     * @returns {Promise<void>} Resolves once the current search request settles.
     */
    async searchPage(more) {
        if (!this.isVisible()) return;
        this.searchRequest?.abort();
        const revision = ++this.searchRevision, controller = new AbortController();
        this.searchRequest = controller; this.readControllers.add(controller);
        this.state.searching = true; this.state.searchError = ""; this.render();
        try {
            const page = await this.api.searchAreas(this.query, more ? this.state.nextSearch : null, controller.signal);
            if (revision !== this.searchRevision || controller.signal.aborted || this.destroyed) return;
            this.state.sources = [...new Map([...(more ? this.state.sources : []), ...page.sources].map(source => [source.key, source])).values()];
            this.state.nextSearch = page.next;
        } catch (error) {
            if (revision === this.searchRevision && !this.destroyed && !controller.signal.aborted) this.state.searchError = error.message;
        } finally {
            this.readControllers.delete(controller);
            if (this.searchRequest === controller) { this.searchRequest = null; this.state.searching = false; this.render(); }
        }
    }

    /** Capture a named Catalog predicate without reading geometry or checking coverage.
     * @param {string} name Administrator's readable area name.
     * @param {string} sourceKey Catalog choice supplied by the search API.
     * @param {Object} [filter=EMPTY_VECTOR_FILTER] Explicit portable filter draft.
     * @returns {boolean} Whether a new immutable area was added.
     */
    addArea(name, sourceKey, filter = EMPTY_VECTOR_FILTER) {
        if (this.destroyed) return false;
        try {
            const source = this.state.sources.find(value => value.key === sourceKey);
            if (!source) throw new Error("Choose a Catalog polygon layer before adding an area.");
            const label = name.trim();
            if (!label || [...label].length > 80) throw new Error("Name this area using between 1 and 80 characters.");
            const selection = validateVectorSelection({ ...source.selection, filter: normalizeVectorFilter(filter, source.fields) });
            if (this.state.areas.some(area => JSON.stringify(area.selection) === JSON.stringify(selection))) throw new Error("This Catalog area and filter have already been added.");
            this.state.areas.push({ id: this.newId(), name: label, selection, filterSummary: vectorFilterSummary(selection.filter) });
            this.state.error = ""; this.invalidateCoverage(); return true;
        } catch (error) { this.state.error = error.message; this.render(); return false; }
    }

    /** Remove one draft area without cancelling accepted server work.
     * @param {string} id Local area identity.
     * @returns {void}
     */
    removeArea(id) { if (!this.destroyed) { this.state.areas = this.state.areas.filter(area => area.id !== id); this.invalidateCoverage(); } }

    /** Choose supported numeric years and invalidate advisory coverage after changes.
     * @param {number[]} years Assessment years selected in the view.
     * @returns {void}
     */
    setYears(years) {
        if (this.destroyed) return;
        try {
            const options = this.state.options;
            if (!options) throw new Error("Wait for the available assessment years to load.");
            if (years.some(year => !Number.isInteger(year) || year < options.minimumYear || year > options.maximumYear)) throw new Error("Choose assessment years supported by the Habitat inputs.");
            this.yearsEdited = true; this.state.years = [...new Set(years)].sort((a, b) => a - b);
            this.state.error = ""; this.invalidateCoverage();
        } catch (error) { this.state.error = error.message; this.render(); }
    }

    /** Discard obsolete coverage and cancel an exact polygon check after draft edits.
     * @returns {void}
     */
    invalidateCoverage() {
        this.coverageRevision++; this.coverageRequest?.abort(); this.coverageRequest = null;
        this.state.checking = false; this.rebuildRows(); this.render();
    }

    /** Expand the chosen areas and years into independent advisory coverage rows.
     * @returns {void}
     */
    rebuildRows() {
        this.state.coverageRows = this.state.areas.flatMap(area => this.state.years.map(year => ({ key: preparationKey(area.selection, year, this.state.options.interpolation),
            ...interpolationInput(this.state.options.interpolation),
            name: area.name, selection: area.selection, year, coverage: null, checkedAt: null, error: "" })));
    }

    /** Check current coverage only after an explicit request, continuing independent row failures.
     * @returns {Promise<void>} Resolves after checks complete or become obsolete.
     */
    async check() {
        if (!this.isVisible() || this.state.checking) return;
        const revision = ++this.coverageRevision, controller = new AbortController();
        this.coverageRequest = controller; this.readControllers.add(controller);
        this.state.checking = true; this.render();
        try {
            for (const row of this.state.coverageRows) {
                try {
                    const coverage = await this.api.coverage(row.selection, row.year, controller.signal, row.interpolation);
                    if (this.destroyed || revision !== this.coverageRevision || controller.signal.aborted) return;
                    row.coverage = coverage; row.checkedAt = new Date().toISOString(); row.error = "";
                    this.savedCoverage.set(row.key, {coverage, checkedAt: row.checkedAt, error: "", checking: false, controller: null});
                } catch (error) {
                    if (this.destroyed || revision !== this.coverageRevision || controller.signal.aborted) return;
                    row.error = error.message;
                }
                this.render();
            }
        } finally {
            this.readControllers.delete(controller);
            if (this.coverageRequest === controller) { this.coverageRequest = null; this.state.checking = false; this.render(); }
        }
    }

    /** Check a saved area/year against the current cache without starting preparation.
     * Keep the previous timestamped snapshot on failure. Hiding the page cancels
     * this read; neither polling nor a completed preparation repeats it.
     * @param {string} key Canonical selection/year identity from the status table.
     * @returns {Promise<void>} Resolves after the snapshot, error or cancellation is shown.
     */
    async checkSavedArea(key) {
        const row = this.state.areaRows.find(value => value.key === key);
        if (!this.isVisible() || !row || this.savedCoverage.get(key)?.checking) return;
        const controller = new AbortController();
        const snapshot = {...this.savedCoverage.get(key), checking: true, error: "", controller};
        this.savedCoverage.set(key, snapshot); this.readControllers.add(controller); this.render();
        try {
            const coverage = await this.api.coverage(row.selection, row.year, controller.signal, row.interpolation);
            if (!controller.signal.aborted && !this.destroyed) Object.assign(snapshot, {coverage, checkedAt: new Date().toISOString()});
        } catch (error) {
            if (!controller.signal.aborted && !this.destroyed) snapshot.error = error.message;
        } finally {
            this.readControllers.delete(controller);
            if (this.savedCoverage.get(key) === snapshot) { snapshot.controller = null; snapshot.checking = false; this.render(); }
        }
    }

    /** Queue each requested area/year once; a coverage snapshot is never required.
     * @returns {Promise<void>} Resolves after independently accepted or failed admissions.
     */
    async prepare() {
        if (this.destroyed || this.state.submitting) return;
        const rows = this.state.coverageRows.filter(row => !this.state.submissions.some(item => item.key === row.key && item.status !== "failed"));
        const submissions = rows.map(row => ({ key: row.key, name: row.name, year: row.year, kind: "prepare",
            status: "submitting", request: { requestId: this.newId(), name: row.name, selection: row.selection, year: row.year, ...interpolationInput(row.interpolation) }, jobId: null, error: "" }));
        this.state.submissions = [...this.state.submissions.filter(item => !submissions.some(row => row.key === item.key)), ...submissions];
        await this.sendSubmissions(submissions);
    }

    /** Recover one uncertain command using its saved body and original request ID.
     * @param {string} key Local preparation or retry-command identity.
     * @returns {Promise<void>} Resolves after acceptance, definite rejection or another uncertain response.
     */
    async recover(key) {
        const row = this.state.submissions.find(item => item.key === key);
        if (!this.destroyed && !this.state.submitting && row?.status === "uncertain") await this.sendSubmissions([row]);
    }

    /** Persist commands before POSTing, preserving uncertain outcomes independently.
     * @param {Object[]} rows Captured individual preparation, explicit retry or durable bulk commands.
     * @returns {Promise<void>} Resolves after all current commands settle or the page is destroyed.
     */
    async sendSubmissions(rows) {
        if (!rows.length) return;
        this.state.submitting = true; this.state.error = "";
        for (const row of rows) { row.status = "submitting"; row.error = ""; }
        try { this.persistPending(); }
        catch (error) {
            for (const row of rows) { row.status = "failed"; row.error = error.message; }
            this.state.submitting = false; this.render(); return;
        }
        this.render();
        try {
            for (const row of rows) {
                if (this.destroyed) return;
                const controller = new AbortController(); this.mutationControllers.add(controller);
                try {
                    const job = row.kind === "retryAll" ? await this.api.retryAll(row.request.requestId, controller.signal) :
                        row.kind === "retry" ? await this.api.retry(row.sourceJobId, row.request.requestId, controller.signal) : await this.api.submit(row.request, controller.signal);
                    if (this.destroyed) return;
                    row.status = "accepted"; row.jobId = job.jobId; row.error = ""; this.mergeJob(job, true);
                } catch (error) {
                    if (this.destroyed) return;
                    const uncertain = typeof error.uncertain === "boolean" ? error.uncertain : error.name === "AbortError" || error.status == null || error.status >= 500;
                    row.status = uncertain ? "uncertain" : "failed";
                    row.error = error.message;
                } finally { this.mutationControllers.delete(controller); }
                try { this.persistPending(); } catch { /* The retained original IDs still recover the same accepted commands. */ }
                this.render();
            }
        } finally { if (!this.destroyed) { this.state.submitting = false; this.render(); this.schedule(); } }
    }

    /** Store only exact unresolved commands, excluding passwords and all accepted job state.
     * @returns {void}
     * @throws {Error} If browser storage cannot preserve a recoverable admission.
     */
    persistPending() {
        if (!this.storage) throw new Error("Enable browser storage to submit recoverable input preparations.");
        const rows = this.state.submissions.filter(row => ["uncertain", "submitting"].includes(row.status));
        if (rows.length) this.storage.setItem(PENDING_KEY, JSON.stringify(rows.map(({ key, name, year, kind, sourceJobId, request }) => ({ key, name, year, kind, sourceJobId, request }))));
        else this.storage.removeItem(PENDING_KEY);
    }

    /** Restore saved commands as uncertain rows without initiating any mutation.
     * @returns {void}
     */
    restorePending() {
        try {
            const saved = JSON.parse(this.storage?.getItem(PENDING_KEY) ?? "[]");
            if (!Array.isArray(saved)) throw new Error("Invalid saved preparation commands.");
            this.state.submissions = saved.map(row => {
                if (!row || !["prepare", "retry", "retryAll"].includes(row.kind) || typeof row.name !== "string" ||
                    (row.kind === "retryAll" ? row.year !== null : !Number.isInteger(row.year)) ||
                    !/^[A-Za-z0-9_-]{16,80}$/.test(row.request?.requestId)) throw new Error("Invalid saved preparation command.");
                let request, key;
                if (row.kind === "prepare") {
                    const keys = Object.keys(row.request).sort().join();
                    if (!["name,requestId,selection,year", "interpolation,name,requestId,selection,year"].includes(keys) ||
                        (row.request.interpolation !== undefined && (row.request.interpolation === null ||
                            typeof row.request.interpolation !== "object" || Array.isArray(row.request.interpolation) ||
                            !Object.values(row.request.interpolation).every(method => ["nearest", "bilinear", "bicubic"].includes(method)))) ||
                        typeof row.request.name !== "string" ||
                        !row.request.name.trim() || [...row.request.name].length > 80 || !Number.isInteger(row.request.year) || row.request.selection?.uploadId !== undefined) throw new Error("Invalid saved preparation inputs.");
                    const selection = validateVectorSelection(row.request.selection);
                    request = { ...row.request, selection }; key = preparationKey(selection, request.year, request.interpolation);
                } else if (row.kind === "retry") {
                    if (!/^[a-f0-9]{32}$/.test(row.sourceJobId) || Object.keys(row.request).join() !== "requestId") throw new Error("Invalid saved preparation retry.");
                    request = { requestId: row.request.requestId }; key = `retry:${row.sourceJobId}`;
                } else {
                    if (Object.keys(row.request).join() !== "requestId") throw new Error("Invalid saved bulk preparation request.");
                    request = {requestId: row.request.requestId}; key = `retryAll:${request.requestId}`;
                }
                return { key, name: row.name, year: row.year, kind: row.kind, sourceJobId: row.sourceJobId, request,
                    status: "uncertain", jobId: null, error: "Recover this submission to check whether it was accepted." };
            });
        } catch (error) { this.state.error = "Saved pending preparations could not be read. Check server history before starting them again."; }
    }

    /** Retain authoritative job state without allowing an older read to undo a mutation.
     * @param {Object} job Validated admin job snapshot.
     * @param {boolean} [mutation=false] Whether submission, cancellation or retry returned it.
     * @param {number} [readRevision=this.mutationRevision] Mutation revision captured before a history read.
     * @returns {void}
     */
    mergeJob(job, mutation = false, readRevision = this.mutationRevision) {
        if (!mutation && (this.jobMutations.get(job.jobId) ?? 0) > readRevision) return;
        if (mutation) this.jobMutations.set(job.jobId, ++this.mutationRevision);
        const current = this.jobs.get(job.jobId);
        if (!current || current.updatedAt <= job.updatedAt) this.jobs.set(job.jobId, job);
    }

    /** Explicitly reread every retained history page and reconcile removed attempts.
     * @returns {Promise<void>} Resolves after history refresh settles.
     */
    refreshHistory() { return this.readHistory(true); }

    /** Load complete retained history initially, then poll new entries and known active jobs.
     * The first page exposes recent attempts; later pages update the loading count
     * without rebuilding prior rows. Completion, failure and suspension reconcile
     * every received attempt through the ordinary full render.
     *
     * Polling follows pages back to the prior newest entry so a burst of more than
     * one page cannot hide new work. Full refreshes discard removed history while
     * preserving mutations acknowledged after the read began. Failed or aborted
     * initial/full reads remain explicitly incomplete and restart on the next read.
     * @param {boolean} [forceFullRefresh=false] Request all retained pages, as on explicit refresh.
     * @returns {Promise<void>} The current or newly started history read.
     */
    readHistory(forceFullRefresh = false) {
        if (!this.isVisible()) return Promise.resolve();
        if (this.historyRequest) return this.historyPromise;
        const loadAllHistory = forceFullRefresh || !this.state.historyComplete;
        const controller = new AbortController(), revision = ++this.historyRevision, mutations = this.mutationRevision;
        const active = [...this.jobs.values()].filter(job => ACTIVE_PREPARATION_STATES.has(job.status)).map(job => job.jobId);
        const listed = new Set(), previousHead = this.historyHead;
        this.historyRequest = controller; this.readControllers.add(controller);
        if (loadAllHistory) this.state.historyComplete = false;
        this.state.historyReadCount = 0;
        this.state.historyLoading = true; this.state.historyError = ""; this.view.renderHistoryProgress(this.state);
        this.historyPromise = (async () => {
            try {
                let cursor = null, newest = null;
                do {
                    const page = await this.api.list({cursor, limit: 50, signal: controller.signal});
                    if (revision !== this.historyRevision || controller.signal.aborted || this.destroyed) return;
                    const firstPage = cursor === null;
                    if (firstPage) newest = page.jobs[0] ?? null;
                    for (const job of page.jobs) { listed.add(job.jobId); this.mergeJob(job, false, mutations); }
                    this.state.historyReadCount = listed.size;
                    if (firstPage) this.render();
                    else this.view.renderHistoryProgress(this.state);
                    const reachedPrevious = previousHead && page.jobs.some(job => job.createdAt < previousHead.createdAt ||
                        job.createdAt === previousHead.createdAt && job.jobId <= previousHead.jobId);
                    cursor = !loadAllHistory && reachedPrevious ? null : page.nextCursor;
                } while (cursor !== null);
                if (loadAllHistory) for (const id of this.jobs.keys()) {
                    if (!listed.has(id) && (this.jobMutations.get(id) ?? 0) <= mutations) this.jobs.delete(id);
                }
                for (const id of active.filter(id => !listed.has(id))) {
                    if (loadAllHistory && !this.jobs.has(id)) continue;
                    try {
                        const job = await this.api.get(id, controller.signal);
                        if (revision !== this.historyRevision || controller.signal.aborted || this.destroyed) return;
                        this.mergeJob(job, false, mutations);
                    } catch (error) {
                        if (error.status !== 404) throw error;
                        if ((this.jobMutations.get(id) ?? 0) <= mutations) this.jobs.delete(id);
                    }
                }
                this.historyHead = newest; this.state.historyComplete = true;
                this.state.historyCheckedAt = new Date().toISOString();
            } catch (error) {
                if (revision === this.historyRevision && !controller.signal.aborted && !this.destroyed) this.state.historyError = `Preparation history could not be refreshed: ${error.message}`;
            } finally {
                this.readControllers.delete(controller);
                if (this.historyRequest === controller) { this.historyRequest = null; this.state.historyLoading = false; this.render(); this.schedule(); }
            }
        })();
        return this.historyPromise;
    }

    /** Cancel one job through its existing server lifecycle and retain the response over older reads.
     * @param {string} id Public preparation handle.
     * @returns {Promise<void>} Resolves after cancellation acknowledgement or an actionable error.
     */
    async cancel(id) {
        if (this.destroyed || this.state.submitting) return;
        const controller = new AbortController(); this.mutationControllers.add(controller); this.state.submitting = true; this.render();
        try {
            const job = await this.api.cancel(id, controller.signal);
            if (!this.destroyed) { this.mergeJob(job, true); this.state.error = ""; }
        } catch (error) { if (!this.destroyed) this.state.error = `${error.message} Refresh history to check the cancellation.`; }
        finally { this.mutationControllers.delete(controller); if (!this.destroyed) { this.state.submitting = false; this.render(); this.schedule(); } }
    }

    /** Capture a recoverable explicit retry without modifying or reviving the original job.
     * @param {string} id Retryable preparation handle, including a report with failed tiles.
     * @returns {Promise<void>} Resolves after retry acceptance or an independent error.
     */
    async retry(id) {
        if (this.destroyed || this.state.submitting) return;
        const job = this.jobs.get(id), key = `retry:${id}`;
        if (job?.metadataExpiresAt && Date.parse(job.metadataExpiresAt) <= Date.now()) {
            this.state.error = "This preparation's saved inputs have expired. Choose the area and year again."; this.render(); return;
        }
        if (!job?.inputs || !canRetryPreparation(job)) { this.state.error = "Choose a preparation with missing tiles or an expired report and saved inputs."; this.render(); return; }
        const previous = this.state.submissions.find(row => row.key === key);
        if (previous && previous.status !== "failed") return;
        const row = { key, kind: "retry", sourceJobId: id, name: job.inputs.name, year: job.inputs.year,
            request: { requestId: this.newId() }, status: "submitting", jobId: null, error: "" };
        this.state.submissions = [...this.state.submissions.filter(value => value.key !== key), row];
        await this.sendSubmissions([row]);
    }

    /** Hand all saved-area checks and missing-input preparation to one durable server job.
     * Save the exact request ID before sending; leaving the page never cancels
     * accepted work, and an unknown response can be recovered with the same ID.
     * @returns {Promise<void>} Resolves after acceptance, definite rejection or an uncertain response.
     */
    async retryAll() {
        if (!this.isVisible() || this.state.submitting) return;
        if ([...this.jobs.values()].some(job => job.operation === RETRY_ALL_OPERATION && ACTIVE_PREPARATION_STATES.has(job.status))) return;
        if (this.state.submissions.some(row => ["uncertain", "submitting"].includes(row.status))) {
            this.state.error = "Use Recover submission in Requests from this visit to check unknown results before retrying all."; this.render(); return;
        }
        const request = {requestId: this.newId()};
        const row = {key: `retryAll:${request.requestId}`, name: "Retry all missing inputs", year: null, kind: "retryAll",
            status: "submitting", request, jobId: null, error: ""};
        this.state.submissions.push(row);
        await this.sendSubmissions([row]);
    }

    /** Schedule status polling using the existing active and idle Processing cadence.
     * @returns {void}
     */
    schedule() {
        this.clock.clearTimeout(this.timer); this.timer = null;
        if (this.started && this.isVisible()) this.timer = this.clock.setTimeout(() => this.readHistory(),
            [...this.jobs.values()].some(job => ACTIVE_PREPARATION_STATES.has(job.status)) ? 2000 : 30000);
    }

    /** Present a stable snapshot without starting coverage or server mutations.
     * @returns {void}
     */
    render() {
        if (this.destroyed) return;
        for (const [id, log] of this.failureLogs) {
            const job = this.jobs.get(id);
            if (!job?.result || job.result.sha256 !== log.sha256 || preparationStatus(job) !== "ready") {
                this.failureLogs.delete(id); log.controller?.abort();
            }
        }
        this.state.failureLogs = new Map([...this.failureLogs].map(([id, {controller, failures, error}]) =>
            [id, {loading: Boolean(controller), failures, error}]));
        this.state.jobs = [...this.jobs.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.jobId.localeCompare(a.jobId));
        const areas = new Map(); this.state.bulkJobs = []; this.state.expiredJobs = [];
        for (const job of this.state.jobs) {
            if (job.operation === RETRY_ALL_OPERATION) { this.state.bulkJobs.push(job); continue; }
            const inputs = job.metadataExpiresAt != null && Date.parse(job.metadataExpiresAt) <= Date.now() ? null : job.inputs;
            if (!inputs) { this.state.expiredJobs.push(job); continue; }
            const key = preparationKey(inputs.selection, inputs.year, inputs.interpolation);
            if (!areas.has(key)) {
                const snapshot = this.savedCoverage.get(key);
                areas.set(key, {key, name: inputs.name, year: inputs.year, selection: inputs.selection, ...interpolationInput(inputs.interpolation), latest: job, previous: [],
                    coverage: snapshot?.coverage ?? null, checkedAt: snapshot?.checkedAt ?? null,
                    coverageError: snapshot?.error ?? "", checking: snapshot?.checking ?? false});
            } else areas.get(key).previous.push(job);
        }
        this.state.areaRows = [...areas.values()];
        this.state.canPrepare = !this.state.submitting && this.state.coverageRows.some(row => !this.state.submissions.some(item => item.key === row.key && item.status !== "failed"));
        this.view.render(this.state);
    }

    /** Release page-owned work and listeners without cancelling accepted server jobs.
     * @returns {void}
     */
    destroy() {
        if (this.destroyed) return;
        this.destroyed = true; this.suspend();
        this.document?.removeEventListener("visibilitychange", this.onVisibility);
        this.window?.removeEventListener("pagehide", this.onPageHide);
        this.window?.removeEventListener("pageshow", this.onPageShow);
        for (const controller of this.mutationControllers) controller.abort();
        this.mutationControllers.clear(); this.view.destroy?.();
    }
}

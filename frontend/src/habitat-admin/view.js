/** Present current Habitat cache storage, selected-area coverage and preparation history. */
import { interpolationLabels } from "../habitat-interpolation.js";
import { VectorFilterControls } from "../vector/filter-controls.js";
import { EMPTY_VECTOR_FILTER, vectorFilterSummary } from "../vector/filter.js";
import { ACTIVE_PREPARATION_STATES, RETRY_ALL_OPERATION, canRetryPreparation, preparationStatus } from "./api.js";

const VISIBLE_TILE_FAILURES = 50;

/** Format a retained server timestamp without inventing an unfinished job's deadline.
 * @param {string|null|undefined} value Server timestamp.
 * @return {string} Local date and time, or an unfinished-lifetime label.
 */
function timeLabel(value) { return value ? new Date(value).toLocaleString() : "After completion"; }

/** Distinguish completed bulk checks from individual download totals and progress.
 * @param {Object} job Administrator job snapshot.
 * @param {string} status Effective status after applying the report deadline.
 * @return {string} Readable status, without estimating overall tile coverage.
 */
function jobStatus(job, status) {
    if (job.operation === RETRY_ALL_OPERATION) {
        if (status === "ready" && job.result) {
            const {queuedCount, cachedCount, activeCount, failedCount} = job.result;
            return `Checks completed · ${queuedCount} preparations queued · ${cachedCount} already cached · ${activeCount} already being prepared · ${failedCount} failed`;
        }
        if (job.progress?.unit === "areas" && job.progress.completed !== null && job.progress.total !== null) {
            const label = status === "cancelling" ? "Stopping checks…" : ACTIVE_PREPARATION_STATES.has(status) ? "Checking saved areas and years" :
                ({cancelled: "Checks stopped", failed: "Checks failed", interrupted: "Checks interrupted", expired: "Check report expired"})[status] ?? status;
            return `${label} · ${job.progress.completed} of ${job.progress.total} area/year combinations checked`;
        }
        return ({queued: "Queued for checking", running: "Checking saved areas and years", cancelling: "Stopping checks…",
            cancelled: "Checks stopped", failed: "Checks failed", interrupted: "Checks interrupted", expired: "Check report expired"})[status] ?? status;
    }
    if (status === "ready" && job.result) {
        const {tileCount, requiredTileCount, failedTileCount} = job.result;
        if (failedTileCount === 0) return `Completed · ${tileCount} of ${requiredTileCount} tiles prepared`;
        if (tileCount === 0) return `No tiles prepared · ${failedTileCount} of ${requiredTileCount} tiles failed`;
        return `Partial coverage · ${tileCount} of ${requiredTileCount} tiles prepared · ${failedTileCount} failed`;
    }
    const labels = {queued: "Queued", running: "Preparing inputs", cancelling: "Cancelling…", ready: "Completed",
        failed: "Failed", cancelled: "Cancelled", interrupted: "Interrupted", expired: "Finished; report expired"};
    const progress = job.progress;
    const prefix = ACTIVE_PREPARATION_STATES.has(status) ? "" : "Last reported: ";
    return `${labels[status] ?? status}${progress?.completed != null && progress.total != null
        ? ` · ${prefix}${progress.completed} of ${progress.total} tiles prepared` : ""}`;
}

/** Describe observed download work without treating cache reuse or heartbeats as downloads.
 * @param {Object} job Validated administrator preparation snapshot.
 * @param {string} status Effective lifecycle status.
 * @return {string} Counts, last completion age and sample-based estimates, or an empty string.
 */
function downloadActivity(job, status) {
    const progress = job.progress, measured = progress?.details;
    if (!measured || job.operation === RETRY_ALL_OPERATION) return "";
    const remaining = progress.total - progress.completed - measured.failedTiles;
    const active = status === "running" || status === "cancelling";
    const remainingLabel = active ? "awaiting download" : "not completed in this attempt";
    const counts = `${active ? "" : "Last reported: "}${measured.cachedTiles} reused from cache · ${measured.downloadedTiles} downloaded during this preparation · ${remaining} ${remainingLabel}`;
    const failures = measured.failedTiles ? ` · ${measured.failedTiles} failed${active ? " (retry needed)" : " in this attempt"}` : "";
    if (!measured.downloadedTiles) {
        return `${counts}${failures}. ${remaining ? active ? "No downloads completed yet; size and speed estimates will appear after the first tile." : "No downloads completed in this attempt." : measured.failedTiles ? "No downloads completed." : "No download was needed."}`;
    }
    const ageSeconds = Math.max(0, (Date.now() - Date.parse(measured.lastDownloadAt)) / 1000);
    const age = ageSeconds < 60 ? "less than a minute ago" : ageSeconds < 3600
        ? new Intl.RelativeTimeFormat(undefined, {numeric: "always"}).format(-Math.floor(ageSeconds / 60), "minute")
        : new Intl.RelativeTimeFormat(undefined, {numeric: "always"}).format(-Math.floor(ageSeconds / 3600), "hour");
    const elapsed = measured.elapsedSeconds + (active ? Math.max(0, (Date.now() - Date.parse(measured.observedAt)) / 1000) : 0);
    const rate = elapsed > 0 ? ` Average ${(60 * measured.downloadedTiles / elapsed).toFixed(1)} downloaded tiles/min${active ? " so far" : " at last progress update"}.` : "";
    const estimate = active && remaining ? ` About ${(remaining * measured.downloadedBytes / measured.downloadedTiles / 1e6).toLocaleString(undefined, {maximumFractionDigits: 1})} MB awaiting download, estimated from ${measured.downloadedTiles} downloaded tiles.` : "";
    return `${counts}${failures}. Last tile downloaded ${timeLabel(measured.lastDownloadAt)} (${age}).${rate}${estimate}`;
}

/** Own the standalone page's controls and stable rows without map dependencies. */
export class HabitatAdminView {
    /** Build administrator controls in the protected page's existing root.
     * @param {Document} [documentContext=globalThis.document] Owning page document.
     */
    constructor(documentContext = globalThis.document) {
        this.document = documentContext;
        this.root = documentContext.querySelector("#habitat-admin");
        this.listeners = []; this.cards = new Map(); this.yearControls = new Map();
        this.filter = structuredClone(EMPTY_VECTOR_FILTER); this.sourceKey = ""; this.sources = [];
        this.error = this.element("p", "", "habitat-error"); this.error.setAttribute("role", "alert");
        this.root.append(this.error);
        const inventory = this.section("Cache inventory");
        inventory.append(this.element("p", "Completed input tiles across all configurations and years. Some source datasets may still contain missing values (NoData)."));
        this.refreshInventory = this.button("Refresh cache inventory", () => this.handlers.refreshInventory());
        this.inventoryStatus = this.element("p"); this.inventoryStatus.setAttribute("role", "status");
        this.inventoryError = this.element("p", "", "habitat-error"); this.inventoryError.setAttribute("role", "alert");
        this.inventoryScroll = this.element("div", "", "table-scroll habitat-inventory-scroll");
        this.inventoryScroll.tabIndex = 0; this.inventoryScroll.setAttribute("role", "region");
        this.inventoryScroll.setAttribute("aria-label", "Completed cached input tiles");
        this.inventoryTable = this.element("table");
        this.inventoryTable.append(this.element("caption", "Completed cached input tiles"));
        const inventoryHead = this.element("thead"), inventoryHeaders = this.element("tr");
        for (const title of ["Scientific configuration", "Assessment year", "Completed tiles", "Stored tile bytes"]) {
            const heading = this.element("th", title); heading.setAttribute("scope", "col"); inventoryHeaders.append(heading);
        }
        inventoryHead.append(inventoryHeaders); this.inventoryRows = this.element("tbody");
        this.inventoryTable.append(inventoryHead, this.inventoryRows); this.inventoryScroll.append(this.inventoryTable);
        inventory.append(this.refreshInventory, this.inventoryStatus, this.inventoryError, this.inventoryScroll);
        const selection = this.section("Choose areas and assessment years");
        selection.append(this.element("p", "Choose Catalog polygon layers and optional attribute conditions. Choosing inputs never starts a download."));
        this.searchForm = this.element("form", "", "habitat-inline");
        this.query = this.element("input"); this.query.type = "search";
        this.searchButton = this.button("Search polygon layers", () => this.handlers.search(this.query.value));
        this.searchForm.append(this.field("habitat-query", "Find polygon layers", this.query), this.searchButton);
        selection.append(this.searchForm);
        this.searchStatus = this.element("p"); this.searchStatus.setAttribute("role", "status"); selection.append(this.searchStatus);
        this.source = this.element("select");
        this.searchMore = this.button("Load more polygon layers", () => this.handlers.searchMore());
        selection.append(this.field("habitat-source", "Polygon layer", this.source), this.searchMore);
        this.name = this.element("input"); this.name.type = "text"; this.name.maxLength = 80;
        selection.append(this.field("habitat-area-name", "Area name (1–80 characters)", this.name));
        this.filterSummary = this.element("p");
        this.editFilter = this.button("Choose area conditions", () => this.openFilter());
        this.filterHost = this.element("div"); this.filterHost.id = "habitat-area-filter";
        this.addArea = this.button("Add area", () => this.handlers.addArea(this.name.value.trim(), this.sourceKey, structuredClone(this.filter)));
        selection.append(this.filterSummary, this.editFilter, this.filterHost, this.addArea);
        this.areas = this.element("div", "", "habitat-cards"); selection.append(this.areas);
        this.years = this.element("fieldset", "", "habitat-years"); this.years.append(this.element("legend", "Assessment years"));
        this.interpolationControls = new Map();
        this.interpolationGroup = this.element("details");
        this.interpolationGroup.append(this.element("summary", "Source interpolation"),
            this.element("p", "Choose how continuous source values are sampled onto the prepared grid. Counts, classes and masks use nearest neighbor."));
        selection.append(this.years, this.interpolationGroup);
        const actions = this.element("div", "", "habitat-actions");
        this.check = this.button("Check cached inputs", () => this.handlers.check());
        this.prepare = this.button("Prepare inputs", () => this.handlers.prepare()); actions.append(this.check, this.prepare); selection.append(actions);
        const coverage = this.section("Checked area coverage");
        coverage.append(this.element("p", "Coverage is a snapshot for these areas and years, not a complete cache inventory. Cached tiles do not guarantee valid observations in every dataset."));
        this.coverageStatus = this.element("p"); this.coverageStatus.setAttribute("role", "status");
        this.coverage = this.element("div", "", "habitat-cards"); coverage.append(this.coverageStatus, this.coverage);
        this.preparationSection = this.section("Requests from this visit");
        const preparation = this.element("details"); this.submissionDetails = preparation;
        preparation.append(this.element("summary", "Submission receipts and recovery")); this.preparationSection.append(preparation);
        this.submissionStatus = this.element("p"); this.submissionStatus.setAttribute("role", "status");
        this.submissions = this.element("div", "", "habitat-cards"); preparation.append(this.submissionStatus, this.submissions);
        const history = this.section("Area and year status");
        history.append(this.element("p", "Each row shows the latest preparation for one exact area and year. Preparation results describe that attempt; Check cache reads current availability without starting a download."));
        this.refresh = this.button("Refresh saved preparations", () => this.handlers.refreshHistory());
        this.retryAll = this.button("Retry all missing inputs", () => this.handlers.retryAll());
        this.retryAllHelp = this.element("p", "Ask the server to check all areas and years still saved in preparation history and prepare missing current inputs. Once accepted, checks and preparation continue after you leave this page. Cached tiles and work already in progress are reused.");
        this.retryAllHelp.id = "habitat-retry-all-help"; this.retryAll.setAttribute("aria-describedby", this.retryAllHelp.id);
        this.retryAllStatus = this.element("p"); this.retryAllStatus.setAttribute("role", "status");
        this.historyStatus = this.element("p"); this.historyStatus.setAttribute("role", "status");
        this.tableScroll = this.element("div", "", "table-scroll habitat-status-scroll");
        this.tableScroll.tabIndex = 0; this.tableScroll.setAttribute("role", "region"); this.tableScroll.setAttribute("aria-label", "Area and year preparation status");
        this.statusTable = this.element("table", "", "habitat-status-table");
        this.statusTable.append(this.element("caption", "Saved areas and assessment years"));
        const head = this.element("thead"), headings = this.element("tr");
        for (const label of ["Area and year", "Latest preparation", "Current cached inputs"]) {
            const cell = this.element("th", label); cell.setAttribute("scope", "col"); headings.append(cell);
        }
        head.append(headings); this.history = this.element("tbody"); this.statusTable.append(head, this.history); this.tableScroll.append(this.statusTable);
        this.expiredDetails = this.element("details"); this.expiredSummary = this.element("summary");
        this.expiredHistory = this.element("div", "", "habitat-cards"); this.expiredDetails.append(this.expiredSummary, this.expiredHistory);
        history.append(this.refresh, this.historyStatus, this.tableScroll, this.expiredDetails);
        const checks = this.section("Checks for all saved areas");
        this.bulkHistory = this.element("div", "", "habitat-cards");
        checks.append(this.retryAll, this.retryAllHelp, this.retryAllStatus, this.bulkHistory);
        this.root.insertBefore(history, selection); this.root.insertBefore(checks, selection);
        this.listen(this.source, "change", () => this.changeSource());
        this.listen(this.name, "input", () => this.updateAreaControls());
        this.listen(this.searchForm, "submit", event => { event.preventDefault(); this.handlers.search(this.query.value); });
    }

    /** Create an element using text content only.
     * @param {string} tag Element tag.
     * @param {string} [text=""] Visible text.
     * @param {string} [className=""] Scoped presentation class.
     * @return {HTMLElement} New element.
     */
    element(tag, text = "", className = "") {
        const node = this.document.createElement(tag); node.textContent = text; node.className = className; return node;
    }

    /** Append a named section to the page.
     * @param {string} title Section heading.
     * @return {HTMLElement} Section ready for its controls.
     */
    section(title) { const section = this.element("section"); section.append(this.element("h2", title)); this.root.append(section); return section; }

    /** Label a stable input control.
     * @param {string} id Unique input ID.
     * @param {string} title Visible label.
     * @param {HTMLElement} control Labelled control.
     * @return {HTMLElement} Label containing the control.
     */
    field(id, title, control) { control.id = id; const label = this.element("label", title); label.htmlFor = id; label.append(control); return label; }

    /** Bind a DOM listener that teardown can release.
     * @param {HTMLElement} node Event target.
     * @param {string} event Event name.
     * @param {Function} callback User action.
     * @return {void}
     */
    listen(node, event, callback) { node.addEventListener(event, callback); this.listeners.push([node, event, callback]); }

    /** Make an explicit action button.
     * @param {string} label Visible action.
     * @param {Function} callback User action.
     * @return {HTMLButtonElement} Bound button.
     */
    button(label, callback) { const button = this.element("button", label); button.type = "button"; this.listen(button, "click", callback); return button; }

    /** Connect controls to the owning controller's semantic actions.
     * @param {Object<string,Function>} handlers Search, selection, coverage and job actions.
     * @return {void}
     */
    bind(handlers) { this.handlers = handlers; }

    /** Reset the predicate and suggest a valid name when the area name is blank.
     * Use the last nonempty part of a Catalog label, limited to 80 Unicode characters.
     * Preserve names already entered in the form and the original Catalog source identity.
     * @return {void}
     */
    changeSource() {
        this.filterControls?.destroy(); this.filterControls = null; this.filterHost.replaceChildren(); this.editingFilter = false;
        this.sourceKey = this.source.value; this.filter = structuredClone(EMPTY_VECTOR_FILTER);
        const source = this.sources.find(source => source.key === this.sourceKey);
        if (!this.name.value.trim() && source) {
            const label = source.label.split(/[\\/]/).map(part => part.trim()).filter(Boolean).at(-1) || "Area";
            this.name.value = [...label].slice(0, 80).join("");
        }
        this.updateAreaControls();
    }

    /** Enable area admission only for a named source with no unapplied editor draft.
     * @return {void}
     */
    updateAreaControls() {
        const selected = this.sources.some(source => source.key === this.sourceKey);
        this.addArea.disabled = !selected || !this.name.value.trim() || this.editingFilter || this.busy;
        this.editFilter.disabled = !selected || this.busy;
        this.filterSummary.textContent = vectorFilterSummary(this.filter);
    }

    /** Edit a Catalog predicate with the existing feature-rule controls.
     * Applying only stores the predicate in this form; it does not inspect or download data.
     * @return {void}
     */
    openFilter() {
        const source = this.sources.find(source => source.key === this.sourceKey);
        if (!source) return;
        this.filterControls?.destroy(); this.editingFilter = true; this.updateAreaControls();
        const target = {label: source.label, fields: source.fields, source: source.selection, filter: this.filter};
        this.filterControls = new VectorFilterControls({host: this.filterHost, documentContext: this.document,
            getTarget: key => key === source.key ? target : null});
        this.filterControls.open(source.key, {filter: this.filter,
            apply: async filter => filter,
            complete: filter => { this.filter = structuredClone(filter); this.editingFilter = false; this.updateAreaControls(); },
            cancel() {}, onClose: () => { this.editingFilter = false; this.updateAreaControls(); },
            applyLabel: "Use these area conditions", filterLabel: "Area conditions",
            help: "Save these conditions for the area you will add. This does not check cached inputs or start preparation."});
    }

    /** Keep keyed cards and their focused controls stable during status updates.
     * @param {string} group Row category.
     * @param {HTMLElement} host Card container.
     * @param {Object[]} values Current rows.
     * @param {(value:Object)=>string} key Row identity.
     * @param {(value:Object)=>Object} create Construct a card and its controls.
     * @param {(card:Object,value:Object)=>void} update Refresh existing text and state.
     * @param {boolean} [prune=true] Remove absent cards; false when a group spans several hosts.
     * @return {void}
     */
    renderCards(group, host, values, key, create, update, prune = true) {
        const retained = new Set();
        for (const [index, value] of values.entries()) {
            const id = `${group}:${key(value)}`; retained.add(id);
            let card = this.cards.get(id);
            if (!card) { card = create(value); this.cards.set(id, card); host.append(card.root); }
            const focused = this.document.activeElement;
            if (host.children[index] !== card.root) {
                host.insertBefore(card.root, host.children[index] ?? null);
                if (card.root.contains(focused)) focused.focus();
            }
            update(card, value);
            if (card.root.contains(focused) && (focused.hidden || focused.disabled)) (card.focusTarget ?? card.title).focus();
        }
        if (prune) this.pruneCards(group, retained);
    }

    /** Remove cards absent from a complete rendered group, releasing their listeners.
     * @param {string} group Card identity prefix.
     * @param {Set<string>} retained Full card identities still represented in the view.
     * @return {void}
     */
    pruneCards(group, retained) {
        for (const [id, card] of this.cards) if (id.startsWith(`${group}:`) && !retained.has(id)) {
            if (card.root.contains(this.document.activeElement)) this.refresh.focus();
            this.listeners = this.listeners.filter(([node, event, callback]) => {
                if (!card.root.contains(node)) return true;
                node.removeEventListener(event, callback); return false;
            });
            card.root.remove(); this.cards.delete(id);
        }
    }

    /** Create a text card for a selected area, coverage snapshot or submission.
     * @return {Object} Card elements ready for content and optional actions.
     */
    textCard() {
        const root = this.element("article", "", "habitat-card"), title = this.element("h3"), detail = this.element("p"), error = this.element("p", "", "habitat-error");
        title.tabIndex = -1; root.append(title, detail, error); return {root, title, detail, error};
    }

    /** Create a job card whose buttons remain stable while progress changes.
     * @param {Object} job Administrator job with a fixed public ID.
     * @return {Object} Card elements and bound lifecycle actions.
     */
    jobCard(job) {
        const card = this.textCard(); card.times = this.element("p", "", "habitat-times");
        card.bulkNote = this.element("p");
        card.activity = this.element("p");
        card.cancel = this.button("Cancel", () => this.handlers.cancel(job.jobId));
        card.retry = this.button("Retry missing inputs", () => this.handlers.retry(job.jobId));
        card.report = this.element("a", "Download report"); card.provenance = this.element("a", "Download provenance");
        const actions = this.element("div", "", "habitat-actions"); actions.append(card.cancel, card.retry);
        card.details = this.element("details"); card.details.append(this.element("summary", "Progress, reports and failure details"));
        card.log = this.element("details");
        card.logSummary = this.element("summary", "View tile failure log");
        card.logStatus = this.element("p"); card.logStatus.setAttribute("role", "status");
        card.logRows = this.element("ul");
        this.listen(card.log, "toggle", () => {
            if (card.log.open && !card.log.hidden) this.handlers.openFailureLog(job.jobId);
            else this.handlers.closeFailureLog(job.jobId);
        });
        card.log.append(card.logSummary, card.logStatus, card.logRows);
        const downloads = this.element("div", "", "habitat-actions"); downloads.append(card.report, card.provenance);
        card.details.append(card.activity, card.times, card.log, downloads);
        card.root.append(card.bulkNote, actions, card.details); return card;
    }

    /** Show tile or saved-area failures without replacing the focused log disclosure.
     * Explain empty source images in plain language and retain the provider's technical details.
     * @param {Object} card Preparation card from jobCard.
     * @param {string} label Area and year for the disclosure's accessible name.
     * @param {Object|null} report Unexpired report metadata, if the job produced one.
     * @param {{loading:boolean,failures:Object[]|null,error:string}|undefined} log Explicit report read state.
     * @param {boolean} bulk Whether this report contains area checks rather than tile downloads.
     * @return {void}
     */
    renderFailureLog(card, label, report, log, bulk) {
        const kind = bulk ? "area" : "tile";
        card.log.hidden = !((bulk ? report?.failedCount : report?.failedTileCount) > 0);
        if (card.log.hidden) {
            if (card.log.contains(this.document.activeElement)) (card.focusTarget ?? card.title).focus();
            card.log.open = false;
        }
        card.logSummary.textContent = `View ${kind} failure log`;
        card.logSummary.setAttribute("aria-label", `View ${kind} failure log for ${label}`);
        const failures = card.log.hidden ? null : log?.failures;
        card.logStatus.textContent = log?.loading ? `Loading ${kind} failure log…` : log?.error
            ? `Could not load the ${kind} failure log. ${log.error} Close and reopen the log to try again.`
            : !failures ? "Open the log again to read it."
            : failures.length > VISIBLE_TILE_FAILURES
                ? `Showing the first ${VISIBLE_TILE_FAILURES} of ${failures.length} ${kind} failures. Download the report for the full log.` : "";
        card.logStatus.hidden = !card.logStatus.textContent;
        if (card.failures !== failures) {
            card.failures = failures;
            card.logRows.replaceChildren();
            for (const failure of failures?.slice(0, VISIBLE_TILE_FAILURES) ?? []) {
                const stage = failure.stage === "download" ? "Download" : failure.stage;
                const status = failure.httpStatus === null ? "" : ` · HTTP ${failure.httpStatus}`;
                const row = this.element("li");
                row.append(this.element("strong", bulk ? `${failure.name} · ${failure.year}` : `Tile column ${failure.column}, row ${failure.row} · ${stage}${status}`));
                for (const [alias, method] of Object.entries(failure.interpolation ?? {})) {
                    const label = this.datasetLabels?.get(alias) ?? alias;
                    row.append(this.element("p", `${label}: ${interpolationLabels[method]}`));
                }
                if (!bulk && failure.code === "earth_engine_empty_image") {
                    row.append(this.element("p", "A source calculation returned no image data, so this tile could not be prepared. Ask the administrator to check the source data and calculation for the selected year."),
                        this.element("p", `Technical details: ${failure.detail}`));
                } else row.append(this.element("p", failure.detail));
                card.logRows.append(row);
            }
        }
        card.logRows.hidden = !failures;
    }

    /** Present the latest explicitly requested inventory without combining configurations.
     * @param {{inventory:Object[]|null,inventoryLoading:boolean,inventoryError:string,inventoryCheckedAt:string|null}} state Snapshot and independent read feedback.
     * @return {void}
     */
    renderInventory(state) {
        this.refreshInventory.disabled = state.inventoryLoading;
        this.refreshInventory.textContent = state.inventoryLoading ? "Reading cache inventory…" : "Refresh cache inventory";
        this.inventoryScroll.setAttribute("aria-busy", String(state.inventoryLoading));
        this.inventoryError.textContent = state.inventoryError; this.inventoryError.hidden = !state.inventoryError;
        this.inventoryStatus.textContent = state.inventoryLoading ? "Reading completed cached input tiles…" :
            state.inventory === null ? "Refresh to read the completed tiles currently stored in the cache." :
                `${state.inventory.length ? "Snapshot refreshed" : "No completed cached input tiles. Refreshed"} ${timeLabel(state.inventoryCheckedAt)}.${state.inventoryError ? " The previous snapshot is shown." : ""}`;
        this.inventoryScroll.hidden = state.inventory === null || !state.inventory.length;
        const signature = JSON.stringify(state.inventory);
        if (signature !== this.inventorySignature) {
            this.inventorySignature = signature;
            this.inventoryRows.replaceChildren(...(state.inventory ?? []).map(entry => {
                const row = this.element("tr"), configuration = this.element("td", "", "habitat-inventory-configuration");
                configuration.append(this.element("span", entry.year === null ? "Unknown configuration" : entry.configurationSha256));
                if (entry.year === null) configuration.append(this.element("small", entry.configurationSha256));
                row.append(configuration, this.element("td", entry.year === null ? "Unknown" : String(entry.year)),
                    this.element("td", entry.cachedTiles.toLocaleString()), this.element("td", entry.storedBytes.toLocaleString()));
                return row;
            }));
        }
    }

    /** Refresh state without replacing active form edits or focused history controls.
     * @param {Object} state Controller snapshot with sources, selected areas, checks and jobs.
     * @return {void}
     */
    render(state) {
        this.renderInventory(state);
        this.busy = Boolean(state.submitting); this.sources = state.sources;
        this.error.textContent = state.error; this.error.hidden = !state.error;
        const choices = [["", "Choose a polygon layer…"], ...state.sources.map(source => [source.key, source.label])];
        const signature = JSON.stringify(choices);
        if (signature !== this.sourceSignature) {
            this.sourceSignature = signature;
            this.source.replaceChildren(...choices.map(([value, label]) => { const option = this.element("option", label); option.value = value; return option; }));
            this.source.value = this.sourceKey;
        }
        this.searchButton.disabled = Boolean(state.searching); this.searchMore.hidden = !state.nextSearch; this.searchMore.disabled = Boolean(state.searching);
        this.searchStatus.textContent = state.searchError || (state.searching ? "Searching polygon layers…" : `${state.sources.length} polygon layers available.`);
        this.updateAreaControls();
        this.renderCards("area", this.areas, state.areas, area => area.id, area => {
            const card = this.textCard(); card.remove = this.button("Remove area", () => this.handlers.removeArea(area.id)); card.root.append(card.remove); return card;
        }, (card, area) => { card.title.textContent = area.name; card.detail.textContent = area.filterSummary; card.error.hidden = true; card.remove.disabled = this.busy; });
        if (state.options && !this.yearControls.size) for (let year = state.options.minimumYear; year <= state.options.maximumYear; year++) {
            const input = this.element("input"); input.type = "checkbox"; input.value = String(year);
            this.listen(input, "change", () => this.handlers.setYears([...this.yearControls].filter(([, control]) => control.checked).map(([value]) => value)));
            this.yearControls.set(year, input); this.years.append(this.field(`habitat-year-${year}`, String(year), input));
        }
        for (const [year, input] of this.yearControls) { input.checked = state.years.includes(year); input.disabled = this.busy; }
        if (state.options && !this.interpolationControls.size) {
            this.datasetLabels = new Map(state.options.datasets.map(dataset => [dataset.id, dataset.label]));
            for (const dataset of state.options.datasets) {
                if (!state.options.interpolation?.[dataset.id]) continue;
                const select = this.element("select");
                for (const [method, label] of Object.entries(interpolationLabels)) {
                    const option = this.element("option", label); option.value = method; select.append(option);
                }
                this.listen(select, "change", () => this.handlers.setInterpolation(dataset.id, select.value));
                this.interpolationControls.set(dataset.id, select);
                this.interpolationGroup.append(this.field(`habitat-interpolation-${dataset.id}`, dataset.label, select));
            }
        }
        this.interpolationGroup.hidden = !state.options;
        if (state.options) for (const [alias, select] of this.interpolationControls) {
            select.value = state.interpolation[alias] ?? state.options.interpolation[alias];
            select.disabled = this.busy;
        }
        this.check.disabled = !state.areas.length || !state.years.length || state.checking || this.busy;
        this.check.textContent = state.checking ? "Checking cached inputs…" : "Check cached inputs";
        const bulkSubmission = state.submissions.findLast(row => row.kind === "retryAll");
        this.prepare.disabled = !state.canPrepare || this.busy; this.prepare.textContent = this.busy && bulkSubmission?.status !== "submitting" ? "Submitting preparations…" : "Prepare inputs";
        this.coverageStatus.textContent = state.checking ? "Checking selected areas and years…" : state.coverageRows.length ? "Last checks for selected areas and years" : "No cache checks yet.";
        this.renderCards("coverage", this.coverage, state.coverageRows, row => row.key, () => this.textCard(), (card, row) => {
            card.title.textContent = `${row.name} · ${row.year}`;
            card.detail.textContent = row.coverage ? `${row.coverage.cachedTiles} cached · ${row.coverage.missingTiles} missing · ${row.coverage.requiredTiles} required tiles. Checked ${timeLabel(row.checkedAt)}.` : "Not checked yet.";
            card.error.textContent = row.error || ""; card.error.hidden = !row.error;
        });
        this.preparationSection.hidden = !state.submissions.length;
        if (state.submissions.some(row => row.status !== "accepted")) this.submissionDetails.open = true;
        this.submissionStatus.textContent = `${state.submissions.filter(row => row.status === "accepted").length} requests accepted during this visit. This counts submissions, not finished downloads.`;
        this.renderCards("submission", this.submissions, state.submissions, row => row.key, row => {
            const card = this.textCard(); card.recover = this.button("Recover submission", () => this.handlers.recover(row.key)); card.root.append(card.recover); return card;
        }, (card, row) => {
            card.title.textContent = row.kind === "retryAll" ? row.name : `${row.name} · ${row.year}`;
            card.detail.textContent = ({submitting: "Submitting…", uncertain: "The submission result is unknown. Recover it using the original request.",
                accepted: row.kind === "retryAll" ? "Request accepted. Checks and preparation continue after you leave this page; follow Checks for all saved areas." : "Accepted; see Area and year status for progress.",
                failed: row.kind === "retry" ? "Submission failed. Address the error, then use Retry missing inputs on the original job." :
                    row.kind === "retryAll" ? "Request failed. Address the error, then use Retry all missing inputs to try again." : "Submission failed. Address the error, then use Prepare inputs to try again."})[row.status] ?? row.status;
            card.error.textContent = row.error || ""; card.error.hidden = !row.error;
            card.recover.hidden = row.status !== "uncertain"; card.recover.disabled = this.busy;
        });
        this.renderHistoryProgress(state);
        const pending = state.submissions.some(row => ["uncertain", "submitting"].includes(row.status));
        const bulkActive = state.jobs.some(job => job.operation === RETRY_ALL_OPERATION && ACTIVE_PREPARATION_STATES.has(job.status));
        this.retryAll.disabled = this.busy || pending || bulkActive;
        this.retryAll.textContent = bulkSubmission?.status === "submitting" ? "Sending retry request…" : "Retry all missing inputs";
        this.retryAllStatus.textContent = state.submissions.some(row => row.status === "uncertain")
            ? "Use Recover submission in Requests from this visit to check unknown results before retrying all."
            : bulkActive ? "Checking saved areas and years. Any preparations queued run separately in Area and year status. You can leave this page."
            : bulkSubmission?.status === "accepted" ? "Request accepted. Check results appear below; download progress appears in Area and year status." : "";
        this.retryAllStatus.hidden = !this.retryAllStatus.textContent;
        this.renderStatusTable(state);
    }

    /** Update history loading feedback without revisiting job cards or form controls.
     * @param {{historyError:string,historyComplete:boolean,historyLoading:boolean,historyReadCount:number,historyCheckedAt:string|null,areaRows:Object[]}} state Controller-owned history progress and last reconciled area rows.
     * @return {void}
     */
    renderHistoryProgress(state) {
        this.historyStatus.textContent = state.historyError ? `Could not refresh preparation status. ${state.historyComplete ? "Displayed progress may be out of date." : "History is incomplete; more saved areas may exist."} ${state.historyError}` :
            state.historyLoading ? state.historyComplete ? "Refreshing preparation status…" : `Loading all saved preparations… ${state.historyReadCount} read so far. More areas may appear.` :
                !state.historyComplete ? "History is incomplete. Refresh saved preparations to finish loading." :
                    `${state.areaRows.length} saved area/year entries. Status refreshed ${timeLabel(state.historyCheckedAt)}. Current cache coverage requires a separate check.`;
        this.refresh.disabled = Boolean(state.historyLoading);
        this.tableScroll.setAttribute("aria-busy", String(state.historyLoading));
    }

    /** Build one stable table row with independent coverage and earlier-attempt controls.
     * @param {import("./controller.js").HabitatAreaStatus} row Controller-owned area/year entry with its canonical key.
     * @return {Object} Row cells, disclosure and explicit cache-check button.
     */
    statusRow(row) {
        const root = this.element("tr"), heading = this.element("th"); heading.setAttribute("scope", "row");
        const title = this.element("h3"), source = this.element("small"); title.tabIndex = -1;
        const previous = this.element("details"), previousSummary = this.element("summary"), previousHost = this.element("div", "", "habitat-cards");
        previous.append(previousSummary, previousHost); heading.append(title, source, previous);
        const latestHost = this.element("td"), cache = this.element("td");
        const coverage = this.element("p"), checkedAt = this.element("p", "", "habitat-times"), error = this.element("p", "", "habitat-error");
        error.setAttribute("role", "status");
        const check = this.button("Check cache", () => this.handlers.checkSavedArea(row.key));
        cache.append(coverage, checkedAt, error, check); root.append(heading, latestHost, cache);
        return {root, title, source, previous, previousSummary, previousHost, latestHost, coverage, checkedAt, error, check};
    }

    /** Present one latest attempt per source/year, retaining older and bulk work separately.
     * Every job keeps its existing controls when it moves into an earlier-attempt
     * disclosure. Grouping and history completeness remain controller-owned.
     * @param {Object} state Snapshot containing areaRows, bulkJobs, expiredJobs and failureLogs.
     * @return {void}
     */
    renderStatusTable(state) {
        this.tableScroll.hidden = !state.areaRows.length;
        this.renderCards("status", this.history, state.areaRows, row => row.key, row => this.statusRow(row), (card, row) => {
            card.title.textContent = `${row.name} · ${row.year}`;
            card.source.textContent = `${row.selection.itemId} · ${vectorFilterSummary(row.selection.filter)}`;
            for (const [alias, method] of Object.entries(row.interpolation ?? {})) {
                const label = this.datasetLabels?.get(alias) ?? alias;
                card.source.textContent += ` · ${label}: ${interpolationLabels[method]}`;
            }
            const active = row.previous.filter(job => ACTIVE_PREPARATION_STATES.has(job.status)).length;
            card.previousSummary.textContent = `Earlier attempts (${row.previous.length}${active ? `; ${active} still active` : ""})`;
            card.previous.hidden = !row.previous.length;
            card.coverage.textContent = row.coverage ? `${row.coverage.cachedTiles} cached · ${row.coverage.missingTiles} missing · ${row.coverage.requiredTiles} required tiles` : "Not checked";
            card.checkedAt.textContent = row.checkedAt ? `Checked ${timeLabel(row.checkedAt)}. This snapshot does not update automatically.` : "";
            card.error.textContent = row.coverageError ? `Cache check failed: ${row.coverageError}${row.coverage ? " The previous snapshot is shown." : ""}` : "";
            card.error.hidden = !row.coverageError;
            card.check.disabled = row.checking; card.check.textContent = row.checking ? "Checking cache…" : "Check cache";
            card.check.setAttribute("aria-label", `${row.checking ? "Checking" : "Check"} cached inputs for ${row.name} ${row.year}`);
            card.check.setAttribute("aria-busy", String(row.checking));
            this.renderCards("job", card.latestHost, [row.latest], job => job.jobId, job => this.jobCard(job), (controls, job) => {
                this.renderJob(controls, job, state, card.title);
            }, false);
            if (!card.previous.open && row.previous.some(job => this.cards.get(`job:${job.jobId}`)?.root.contains(this.document.activeElement))) card.title.focus();
            this.renderCards("job", card.previousHost, row.previous, job => job.jobId, job => this.jobCard(job),
                (controls, job) => this.renderJob(controls, job, state), false);
        }, false);
        this.renderCards("job", this.bulkHistory, state.bulkJobs, job => job.jobId, job => this.jobCard(job),
            (card, job) => this.renderJob(card, job, state), false);
        this.expiredDetails.hidden = !state.expiredJobs.length;
        this.expiredSummary.textContent = `Attempts with expired area details (${state.expiredJobs.length})`;
        if (!this.expiredDetails.open && state.expiredJobs.some(job => this.cards.get(`job:${job.jobId}`)?.root.contains(this.document.activeElement))) this.expiredSummary.focus();
        this.renderCards("job", this.expiredHistory, state.expiredJobs, job => job.jobId, job => this.jobCard(job),
            (card, job) => this.renderJob(card, job, state), false);
        this.pruneCards("job", new Set(state.jobs.map(job => `job:${job.jobId}`)));
        this.pruneCards("status", new Set(state.areaRows.map(row => `status:${row.key}`)));
    }

    /** Refresh one attempt's status, retained reports and existing lifecycle actions.
     * @param {Object} card Stable controls created by jobCard.
     * @param {Object} job Administrator job snapshot.
     * @param {Object} state Page snapshot containing submissions and loaded failure logs.
     * @param {HTMLElement|null} [focusTarget=null] Visible area heading for the latest attempt, or the card's own heading when omitted.
     * @return {void}
     */
    renderJob(card, job, state, focusTarget = null) {
            const bulk = job.operation === RETRY_ALL_OPERATION;
            const inputs = job.metadataExpiresAt != null && Date.parse(job.metadataExpiresAt) <= Date.now() ? null : job.inputs;
            const status = preparationStatus(job), report = status === "ready" ? job.result : null;
            const label = bulk ? "Retry all missing inputs" : inputs ? `${inputs.name} · ${inputs.year}` : "Preparation details expired";
            card.title.textContent = label; card.title.hidden = Boolean(focusTarget); card.focusTarget = focusTarget ?? card.title;
            card.detail.className = "habitat-job-status";
            card.root.setAttribute("data-status", status === "ready" && (report?.failedTileCount || report?.failedCount) ? "partial" : status);
            card.detail.textContent = jobStatus(job, status); card.error.textContent = job.error?.detail ?? ""; card.error.hidden = !job.error;
            card.activity.textContent = downloadActivity(job, status); card.activity.hidden = !card.activity.textContent;
            const times = [`Requested ${timeLabel(job.createdAt)}`, `Status updated ${timeLabel(job.updatedAt)}`];
            if (report) times.push(`Report expires ${timeLabel(job.expiresAt)}`);
            if (job.metadataExpiresAt) times.push(`Saved inputs expire ${timeLabel(job.metadataExpiresAt)}`);
            card.times.textContent = times.join(" · ");
            card.bulkNote.hidden = !bulk;
            card.bulkNote.textContent = !bulk ? "" : ACTIVE_PREPARATION_STATES.has(status)
                ? "You can leave this page. Stopping these checks leaves any preparations already queued running."
                : "Queued preparations run separately; see Area and year status for download progress.";
            this.renderFailureLog(card, label, report, state.failureLogs.get(job.jobId), bulk);
            card.cancel.hidden = !ACTIVE_PREPARATION_STATES.has(job.status); card.cancel.disabled = this.busy || job.status === "cancelling";
            card.cancel.textContent = bulk ? "Stop checking" : "Cancel";
            card.cancel.setAttribute("aria-label", bulk ? "Stop checking saved areas and years" : `Cancel preparation for ${inputs?.name ?? "this area"} ${inputs?.year ?? ""}`.trim());
            const retryCommand = state.submissions.find(row => row.kind === "retry" && row.sourceJobId === job.jobId && ["accepted", "uncertain", "submitting"].includes(row.status));
            const retryLabel = retryCommand ? ({accepted: "Retry requested", uncertain: "Retry needs recovery", submitting: "Submitting retry…"})[retryCommand.status] : "Retry missing inputs";
            card.retry.hidden = !inputs || !canRetryPreparation(job); card.retry.disabled = this.busy || Boolean(retryCommand);
            card.retry.textContent = retryLabel;
            card.retry.setAttribute("aria-label", `${retryLabel} for ${inputs?.name ?? "this area"} ${inputs?.year ?? ""}`.trim());
            card.report.setAttribute("aria-label", bulk ? "Download saved-area check report" : `Download report for ${inputs?.name ?? "this preparation"} ${inputs?.year ?? ""}`.trim());
            card.provenance.setAttribute("aria-label", bulk ? "Download saved-area check provenance" : `Download provenance for ${inputs?.name ?? "this preparation"} ${inputs?.year ?? ""}`.trim());
            card.report.hidden = card.provenance.hidden = !report;
            if (report) { card.report.href = report.url; card.provenance.href = report.provenanceUrl; }
    }

    /** Release filter suggestions and every view-owned action listener.
     * @return {void}
     */
    destroy() {
        this.filterControls?.destroy();
        for (const [node, event, callback] of this.listeners) node.removeEventListener(event, callback);
        this.listeners = [];
    }
}

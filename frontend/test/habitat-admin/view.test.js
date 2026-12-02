import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { HabitatAdminView } from "../../src/habitat-admin/view.js";
import { HabitatAdminController } from "../../src/habitat-admin/controller.js";
import { SummaryControlDocument } from "../../test-support/processing/summary-document.js";

const markup = readFileSync(new URL("../../../src/eolab_app/annotation_sessions/admin.habitat.html", import.meta.url), "utf8");
const selection = {collectionId: "vectors", itemId: "areas", assetKey: "data", layerName: "polygons",
    filter: {enabled: true, match: "all", rules: []}};
/** Dispatch an explicit user click.
 * @param {EventTarget} node Button.
 * @return {void}
 */
function click(node) { node.dispatchEvent(new Event("click")); }

/** Compose the actual page and view using the established small DOM fixture.
 * @return {Object} View, state, actions and owning document.
 */
function fixture() {
    const document = new SummaryControlDocument(markup), actions = [];
    const template = document.querySelector("#vector-filter-panel");
    template.cloneNode = () => {
        const root = document.createElement("section"), controls = new Map();
        for (const [, id] of markup.matchAll(/\sid="([^"]+)"/g)) if (id !== "habitat-admin" && id !== "vector-filter-panel") {
            const control = document.createElement(id.includes("match") ? "select" : id.includes("enabled") ? "input" : "button");
            control.id = id; controls.set(`#${id}`, control); root.append(control);
        }
        const query = root.querySelector.bind(root);
        root.querySelector = selector => controls.get(selector) ?? query(selector);
        return root;
    };
    const view = new HabitatAdminView(document);
    view.bind(Object.fromEntries(["search", "searchMore", "addArea", "removeArea", "setYears", "setInterpolation", "check", "prepare", "recover", "refreshHistory", "checkSavedArea", "cancel", "retry", "retryAll", "refreshInventory", "openFailureLog", "closeFailureLog"]
        .map(name => [name, (...args) => actions.push([name, ...args])])));
    const renderView = view.render.bind(view);
    const presenter = new HabitatAdminController({api: {}, view: {bind() {}, render() {}, renderHistoryProgress() {}},
        documentContext: null, windowContext: null, storage: null});
    view.render = snapshot => {
        if (snapshot.areaRows) return renderView(snapshot);
        presenter.state = {...snapshot}; presenter.jobs = new Map(snapshot.jobs.map(value => [value.jobId, value]));
        presenter.view.render = derived => renderView({...derived, failureLogs: snapshot.failureLogs});
        presenter.render();
    };
    const state = {options: {minimumYear: 2017, maximumYear: 2019, datasets: [{id: "era5_daily", label: "ERA5 daily"}],
        interpolation: {era5_daily: "bilinear"}}, interpolation: {}, sources: [{key: "areas", label: "Country polygons", selection,
        fields: [{name: "code", type: "int"}]}], searching: false, searchError: "", nextSearch: null,
        areas: [], years: [2018], coverageRows: [], checking: false, submissions: [], jobs: [],
        inventory: null, inventoryLoading: false, inventoryError: "", inventoryCheckedAt: null,
        historyLoading: false, historyComplete: true, historyReadCount: 0, historyCheckedAt: "2026-11-13T20:00:00Z",
        historyError: "", error: "", submitting: false, canPrepare: false, failureLogs: new Map()};
    view.render(state);
    return {view, state, actions, document, presenter};
}

/** Create one retained administrator job with overridable lifecycle state.
 * @param {Object} [changes={}] Snapshot overrides.
 * @return {Object} Path-free preparation job.
 */
function job(changes = {}) {
    return {jobId: "a".repeat(32), inputs: {name: "Northern area", year: 2018, selection}, status: "running",
        progress: ["ready", "expired"].includes(changes.status) ? {phase: "ready", completed: null, total: null, unit: null} :
            {phase: "fetching_habitat_tiles", completed: 2, total: 6, unit: "tiles"},
        createdAt: "2026-11-03T08:00:00Z", updatedAt: "2026-11-03T08:00:00Z", expiresAt: "2099-11-04T08:00:00Z", metadataExpiresAt: "2099-11-10T08:00:00Z", error: null, result: null, ...changes};
}

test("long Catalog labels can be added with their suggested names and original source identity", async t => {
    const labels = [
        ["corridor_precontext_resistance_shapefiles/India_CentralIndia_corridor_precontext_resistance.shp",
            "India_CentralIndia_corridor_precontext_resistance.shp"],
        [`project\\${"🌍".repeat(85)}.shp`, "🌍".repeat(80)],
    ];
    for (const [label, suggestedName] of labels) {
        const h = fixture(), original = structuredClone(h.state.sources[0]); original.label = label;
        original.selection.collectionId = "eolab-mounted-vectors";
        const controller = new HabitatAdminController({view: h.view, documentContext: h.document,
            windowContext: new EventTarget(), storage: null,
            api: {getOptions: async () => ({...h.state.options, defaultYear: 2018}),
                list: async () => ({jobs: [], nextCursor: null}),
                searchAreas: async () => ({sources: [original], next: null}),
                coverage: async () => assert.fail("Adding an area must not check coverage"),
                submit: async () => assert.fail("Adding an area must not prepare inputs")}});
        t.after(() => controller.destroy());
        await controller.start(); await controller.search("");
        h.view.source.value = original.key; h.view.source.dispatchEvent(new Event("change"));
        assert.equal(h.view.name.value, suggestedName);
        assert.match(h.view.name.parentNode.textContent, /Area name \(1–80 characters\)/);
        assert.equal(h.view.addArea.disabled, false);
        click(h.view.addArea);
        assert.equal(controller.state.error, "");
        assert.equal(controller.state.areas.length, 1);
        assert.equal(controller.state.areas[0].name, suggestedName);
        assert.deepEqual(controller.state.areas[0].selection, original.selection);
        assert.equal(original.label, label);
        assert.equal(h.view.source.children[1].textContent, label);
        assert.equal(h.view.check.disabled, false); assert.equal(h.view.prepare.disabled, false);
        controller.destroy();
    }
});

test("choosing another Catalog layer preserves an entered area name", () => {
    const h = fixture();
    h.state.sources.push({...h.state.sources[0], key: "other", label: "Folder/Other polygons.shp"});
    h.view.render(h.state);
    h.view.name.value = "Central India corridor"; h.view.name.dispatchEvent(new Event("input"));
    h.view.source.value = "other"; h.view.source.dispatchEvent(new Event("change"));
    assert.equal(h.view.name.value, "Central India corridor");
    click(h.view.addArea);
    assert.deepEqual(h.actions.at(-1), ["addArea", "Central India corridor", "other", selection.filter]);
    h.view.destroy();
});

test("area predicates and multiple years use explicit actions without checking or preparing", async () => {
    const h = fixture();
    h.view.source.value = "areas"; h.view.source.dispatchEvent(new Event("change"));
    h.view.name.value = "Selected district"; h.view.name.dispatchEvent(new Event("input"));
    click(h.view.editFilter);
    assert.equal(h.view.addArea.disabled, true);
    const editor = h.view.filterControls;
    assert.ok(editor, "the administrator template supports the shared filter editor");
    assert.equal(editor.zoomButton.hidden, true, "inline area editing has no map zoom action");
    assert.equal(editor.cancelZoomButton.hidden, true);
    click(editor.add);
    const input = editor.rules.children[0].children[2];
    input.value = "7"; input.dispatchEvent(new Event("input"));
    assert.equal(h.actions.length, 0);
    click(editor.applyButton); await new Promise(resolve => setImmediate(resolve));
    assert.equal(h.view.addArea.disabled, false);
    click(h.view.addArea);
    assert.deepEqual(h.actions[0], ["addArea", "Selected district", "areas", {enabled: true, match: "all", rules: [{field: "code", operator: "eq", value: 7}]}]);
    h.view.yearControls.get(2019).checked = true; h.view.yearControls.get(2019).dispatchEvent(new Event("change"));
    assert.deepEqual(h.actions.at(-1), ["setYears", [2018, 2019]]);
    assert.equal(h.actions.some(([action]) => ["check", "prepare"].includes(action)), false);
    h.state.areas = [{id: "district", name: "Selected district", selection, filterSummary: "code equals 7"}]; h.state.canPrepare = true; h.view.render(h.state);
    click(h.view.check); click(h.view.prepare);
    assert.deepEqual(h.actions.slice(-2), [["check"], ["prepare"]]);
    h.view.destroy();
});

test("coverage snapshots stay separate from historical completion and job counts", () => {
    const h = fixture();
    h.state.coverageRows = [{key: "north:2018", name: "Northern area", year: 2018, coverage: {requiredTiles: 6, cachedTiles: 4, missingTiles: 2}, checkedAt: "2026-11-03T08:00:00Z", error: ""},
        {key: "south:2018", name: "Overlapping area", year: 2018, coverage: {requiredTiles: 6, cachedTiles: 4, missingTiles: 2}, checkedAt: "2026-11-03T08:00:00Z", error: ""}];
    h.state.jobs = [job({status: "ready"})]; h.state.submissions = [{key: "accepted", status: "accepted", name: "Northern area", year: 2018}];
    h.view.render(h.state);
    assert.match(h.view.cards.get("coverage:north:2018").detail.textContent, /^4 cached · 2 missing · 6 required tiles/);
    assert.match(h.view.cards.get("coverage:south:2018").detail.textContent, /^4 cached · 2 missing · 6 required tiles/);
    assert.equal(h.view.submissionStatus.textContent, "1 requests accepted during this visit. This counts submissions, not finished downloads.");
    assert.equal(h.view.cards.get(`job:${"a".repeat(32)}`).detail.textContent, "Completed");
    assert.match(markup, /Habitat cached inputs/); assert.match(markup, /\/assets\/habitat-admin\.js/);
    h.view.destroy();
});

test("history actions respect retained inputs and preserve focus during progress refresh", () => {
    const h = fixture(), running = job(); h.state.jobs = [running]; h.view.render(h.state);
    const card = h.view.cards.get(`job:${running.jobId}`);
    assert.match(card.detail.textContent, /2 of 6 tiles/); assert.equal(card.cancel.hidden, false); assert.equal(card.retry.hidden, true);
    card.cancel.focus(); running.progress.completed = 3; h.view.render(h.state);
    assert.equal(h.document.activeElement, card.cancel); assert.equal(h.view.cards.get(`job:${running.jobId}`), card);
    click(card.cancel); assert.deepEqual(h.actions.at(-1), ["cancel", running.jobId]);
    for (const status of ["failed", "cancelled", "interrupted", "expired"]) {
        running.status = status; h.view.render(h.state); assert.equal(card.retry.hidden, false); assert.equal(card.cancel.hidden, true);
    }
    assert.equal(h.document.activeElement, card.focusTarget);
    click(card.retry); assert.deepEqual(h.actions.at(-1), ["retry", running.jobId]);
    running.inputs = null; h.view.render(h.state); assert.equal(card.retry.hidden, true);
    assert.equal(card.title.textContent, "Preparation details expired");
    h.view.destroy();
});

test("stopped preparation history retains measured tile counts without inventing missing measurements", () => {
    const h = fixture(), current = job({progress: {phase: "fetching_habitat_tiles", completed: 3, total: 8, unit: "tiles"}});
    h.state.jobs = [current];
    for (const [status, label] of [["failed", "Failed"], ["interrupted", "Interrupted"], ["cancelling", "Cancelling…"], ["cancelled", "Cancelled"]]) {
        current.status = status; h.view.render(h.state);
        const progress = status === "cancelling" ? "3 of 8" : "Last reported: 3 of 8";
        assert.equal(h.view.cards.get(`job:${current.jobId}`).detail.textContent, `${label} · ${progress} tiles prepared`);
    }
    current.progress.completed = 0; h.view.render(h.state);
    assert.equal(h.view.cards.get(`job:${current.jobId}`).detail.textContent, "Cancelled · Last reported: 0 of 8 tiles prepared");
    current.progress.completed = null; h.view.render(h.state);
    assert.equal(h.view.cards.get(`job:${current.jobId}`).detail.textContent, "Cancelled");
    current.progress.completed = 3; current.progress.total = null; h.view.render(h.state);
    assert.equal(h.view.cards.get(`job:${current.jobId}`).detail.textContent, "Cancelled");
    h.view.destroy();
});

test("reports, partial failures and uncertain submissions retain distinct visible actions", () => {
    const h = fixture(), ready = job({status: "ready", result: {url: "/api/admin/habitat/input-preparations/a/report",
        provenanceUrl: "/api/admin/habitat/input-preparations/a/provenance", tileCount: 6, requiredTileCount: 6, failedTileCount: 0}});
    h.state.jobs = [ready]; h.state.submissions = [{key: "north:2018", name: "Northern area", year: 2018, status: "uncertain", error: "Connection lost"},
        {key: "south:2018", name: "Southern area", year: 2018, status: "failed", error: "Catalog source unavailable"}];
    h.view.render(h.state);
    const card = h.view.cards.get(`job:${ready.jobId}`), uncertain = h.view.cards.get("submission:north:2018");
    assert.equal(card.detail.textContent, "Completed · 6 of 6 tiles prepared");
    assert.equal(card.log.hidden, true); assert.equal(card.retry.hidden, true);
    assert.equal(card.report.hidden, false); assert.equal(card.report.href, ready.result.url); assert.equal(card.provenance.href, ready.result.provenanceUrl);
    assert.match(uncertain.detail.textContent, /unknown/); assert.equal(uncertain.error.textContent, "Connection lost");
    assert.match(h.view.submissionStatus.textContent, /0 requests accepted during this visit/);
    click(uncertain.recover); assert.deepEqual(h.actions.at(-1), ["recover", "north:2018"]);
    assert.equal(h.view.cards.get("submission:south:2018").error.textContent, "Catalog source unavailable");
    assert.equal(h.view.cards.get("submission:south:2018").recover.hidden, true);
    assert.match(h.view.cards.get("submission:south:2018").detail.textContent, /use Prepare inputs/);
    ready.expiresAt = "2000-01-01T00:00:00Z"; h.view.render(h.state); assert.equal(card.report.hidden, true);
    h.state.submitting = true; h.view.render(h.state); assert.equal(uncertain.recover.disabled, true); assert.equal(h.view.prepare.disabled, true);
    h.view.destroy();
});

test("partial and empty reports retain retry and an accessible on-demand failure log until expiry", () => {
    const h = fixture(), partial = job({status: "ready", result: {url: "/report", provenanceUrl: "/provenance",
        tileCount: 2, requiredTileCount: 3, failedTileCount: 1}});
    h.state.jobs = [partial]; h.view.render(h.state);
    const card = h.view.cards.get(`job:${partial.jobId}`);
    assert.equal(card.detail.textContent, "Partial coverage · 2 of 3 tiles prepared · 1 failed");
    assert.equal(card.retry.hidden, false); assert.equal(card.log.hidden, false);
    assert.match(card.times.textContent, /Report expires .* · Saved inputs expire /);
    assert.equal(card.logSummary.getAttribute("aria-label"), "View tile failure log for Northern area · 2018");
    assert.equal(h.actions.length, 0);
    card.details.open = true; card.logSummary.focus(); card.log.open = true; card.log.dispatchEvent(new Event("toggle"));
    assert.deepEqual(h.actions.at(-1), ["openFailureLog", partial.jobId]);
    h.state.failureLogs.set(partial.jobId, {loading: true}); h.view.render(h.state);
    assert.match(card.logStatus.textContent, /Loading/);
    h.state.failureLogs.set(partial.jobId, {error: "Could not reach EOLab."}); h.view.render(h.state);
    assert.match(card.logStatus.textContent, /Close and reopen the log/);
    h.state.failureLogs.set(partial.jobId, {failures: [{column: 7, row: -5, stage: "download",
        detail: "Access to a source dataset was denied.", httpStatus: 403}]}); h.view.render(h.state);
    assert.equal(h.document.activeElement, card.logSummary);
    assert.equal(card.logStatus.hidden, true);
    assert.deepEqual(card.logRows.children[0].children.map(node => node.textContent),
        ["Tile column 7, row -5 · Download · HTTP 403", "Access to a source dataset was denied."]);
    const tile = card.logRows.children[0]; h.view.render(h.state);
    assert.equal(card.logRows.children[0], tile);
    card.log.open = false; card.log.dispatchEvent(new Event("toggle"));
    assert.deepEqual(h.actions.at(-1), ["closeFailureLog", partial.jobId]);
    partial.result = {...partial.result, tileCount: 0, failedTileCount: 3}; h.view.render(h.state);
    assert.equal(card.detail.textContent, "No tiles prepared · 3 of 3 tiles failed");
    click(card.retry); assert.deepEqual(h.actions.at(-1), ["retry", partial.jobId]);
    partial.expiresAt = "2000-01-01T00:00:00Z"; h.view.render(h.state);
    assert.equal(card.log.hidden, true); assert.equal(card.report.hidden, true); assert.equal(card.retry.hidden, false);
    assert.equal(h.document.activeElement, card.focusTarget);
    assert.equal(card.focusTarget.hidden, false);
    assert.equal(card.title.hidden, true);
    assert.doesNotMatch(card.times.textContent, /Report expires/);
    h.view.destroy();
});

test("an empty-image failure explains the problem and retains the provider details as text", () => {
    const h = fixture(), retained = job({status: "ready", result: {url: "/report", provenanceUrl: "/provenance",
        tileCount: 0, requiredTileCount: 1, failedTileCount: 1}});
    const detail = "Image.select: Band pattern 'snow_count' was applied to an Image with no bands. <script>provider text</script>";
    h.state.jobs = [retained];
    h.state.failureLogs.set(retained.jobId, {failures: [{column: 56, row: 6, stage: "download",
        code: "earth_engine_empty_image", detail, httpStatus: 400}]});
    h.view.render(h.state);
    const card = h.view.cards.get(`job:${retained.jobId}`);
    const row = card.logRows.children[0];
    assert.deepEqual(row.children.map(node => node.textContent), [
        "Tile column 56, row 6 · Download · HTTP 400",
        "A source calculation returned no image data, so this tile could not be prepared. Ask the administrator to check the source data and calculation for the selected year.",
        `Technical details: ${detail}`,
    ]);
    assert.equal(row.children[2].children.length, 0);
    assert.equal(card.retry.hidden, false);
    assert.equal(card.report.href, retained.result.url);
    h.view.destroy();
});

test("a large failure log previews the first fifty rows and retains the full report link", () => {
    const h = fixture(), retained = job({status: "ready", result: {url: "/report", provenanceUrl: "/provenance",
        tileCount: 0, requiredTileCount: 51, failedTileCount: 51}});
    const failures = Array.from({length: 51}, (_, column) => ({column, row: -5, stage: "download",
        detail: "Earth Engine quota exceeded.", httpStatus: 429}));
    h.state.jobs = [retained]; h.state.failureLogs.set(retained.jobId, {failures}); h.view.render(h.state);
    const card = h.view.cards.get(`job:${retained.jobId}`);
    assert.equal(card.logRows.children.length, 50);
    assert.match(card.logStatus.textContent, /first 50 of 51 tile failures.*Download the report for the full log/);
    assert.equal(card.report.hidden, false); assert.equal(card.report.href, retained.result.url);
    assert.equal(failures.length, 51);
    h.view.destroy();
});

test("bulk receipt and recovery wording make it clear when the administrator can leave", () => {
    const h = fixture();
    assert.equal(h.view.retryAll.textContent, "Retry all missing inputs");
    assert.equal(h.view.retryAll.getAttribute("aria-describedby"), h.view.retryAllHelp.id);
    assert.match(h.view.retryAllHelp.textContent, /Once accepted.*continue after you leave/);
    click(h.view.retryAll); assert.deepEqual(h.actions.at(-1), ["retryAll"]);
    const submission = {key: "bulk-request", kind: "retryAll", name: "Retry all missing inputs", year: null, status: "submitting"};
    h.state.submissions = [submission]; h.state.submitting = true; h.view.render(h.state);
    assert.equal(h.view.retryAll.disabled, true); assert.equal(h.view.retryAll.textContent, "Sending retry request…");
    assert.equal(h.view.prepare.textContent, "Prepare inputs"); assert.doesNotMatch(h.view.retryAllStatus.textContent, /accepted|Recover submission/);
    submission.status = "uncertain"; h.state.submitting = false; h.view.render(h.state);
    assert.match(h.view.retryAllStatus.textContent, /Use Recover submission in Requests from this visit/);
    assert.equal(h.view.cards.get("submission:bulk-request").recover.disabled, false);
    const receipt = job({operation: "habitat.retry-missing-inputs.v1", inputs: {areaCount: 4}, status: "queued"});
    submission.status = "accepted"; submission.jobId = receipt.jobId; h.state.jobs = [receipt]; h.view.render(h.state);
    assert.equal(h.view.cards.get("submission:bulk-request").title.textContent, "Retry all missing inputs");
    assert.match(h.view.cards.get("submission:bulk-request").detail.textContent, /Request accepted.*continue after you leave/);
    assert.match(h.view.retryAllStatus.textContent, /Checking saved areas and years.*You can leave/);
    assert.equal(h.view.retryAll.disabled, true);
    const card = h.view.cards.get(`job:${receipt.jobId}`);
    assert.equal(card.title.textContent, "Retry all missing inputs"); assert.equal(card.detail.textContent, "Queued for checking");
    assert.equal(card.cancel.textContent, "Stop checking"); assert.equal(card.cancel.getAttribute("aria-label"), "Stop checking saved areas and years");
    assert.match(card.bulkNote.textContent, /Stopping these checks leaves any preparations already queued running/);
    assert.equal(card.retry.hidden, true); click(card.cancel); assert.deepEqual(h.actions.at(-1), ["cancel", receipt.jobId]);
    h.view.destroy();
});

test("completed bulk checks show separate download progress and retained per-area failures", () => {
    const h = fixture(), receipt = job({operation: "habitat.retry-missing-inputs.v1", inputs: {areaCount: 5}, status: "ready",
        result: {url: "/bulk-report", provenanceUrl: "/bulk-provenance", areaCount: 5, queuedCount: 2, cachedCount: 1, activeCount: 1, failedCount: 1}});
    const child = job({jobId: "b".repeat(32)});
    h.state.jobs = [receipt, child]; h.view.render(h.state);
    const card = h.view.cards.get(`job:${receipt.jobId}`);
    assert.equal(card.detail.textContent, "Checks completed · 2 preparations queued · 1 already cached · 1 already being prepared · 1 failed");
    assert.match(card.bulkNote.textContent, /run separately.*download progress/);
    assert.equal(h.view.retryAll.disabled, false, "completed checks allow a fresh request while ordinary preparations run");
    assert.equal(card.cancel.hidden, true); assert.equal(card.retry.hidden, true);
    assert.equal(h.view.cards.get(`job:${child.jobId}`).cancel.textContent, "Cancel");
    assert.equal(card.log.hidden, false); assert.equal(card.logSummary.textContent, "View area failure log");
    card.log.open = true; card.log.dispatchEvent(new Event("toggle"));
    assert.deepEqual(h.actions.at(-1), ["openFailureLog", receipt.jobId]);
    h.state.failureLogs.set(receipt.jobId, {failures: [{name: "North", year: 2018, detail: "<script>source unavailable</script>"}]});
    h.view.render(h.state);
    assert.deepEqual(card.logRows.children[0].children.map(node => node.textContent), ["North · 2018", "<script>source unavailable</script>"]);
    assert.equal(card.logRows.children[0].children[1].children.length, 0);
    assert.equal(card.report.href, "/bulk-report"); assert.equal(card.report.getAttribute("aria-label"), "Download saved-area check report");
    receipt.expiresAt = "2000-01-01T00:00:00Z"; h.view.render(h.state);
    assert.equal(card.log.hidden, true); assert.equal(card.report.hidden, true); assert.equal(card.detail.textContent, "Check report expired");
    h.view.destroy();
});

test("a newer attempt keeps one area row and moves focused older work into a closed disclosure safely", () => {
    const h = fixture(), older = job(), newer = job({jobId: "b".repeat(32)});
    h.state.jobs = [older]; h.view.render(h.state);
    const olderCard = h.view.cards.get(`job:${older.jobId}`); olderCard.cancel.focus();
    h.state.jobs = [newer, older]; h.view.render(h.state);
    const row = [...h.view.cards].find(([key]) => key.startsWith("status:"))[1];
    assert.equal(h.view.history.children.length, 1);
    assert.equal(row.latestHost.children[0], h.view.cards.get(`job:${newer.jobId}`).root);
    assert.equal(row.previousHost.children[0], olderCard.root);
    assert.equal(Boolean(row.previous.open), false); assert.equal(h.document.activeElement, row.title);
    assert.match(row.previousSummary.textContent, /Earlier attempts \(1; 1 still active\)/);
    row.previous.open = true; olderCard.cancel.focus(); h.view.render(h.state);
    assert.equal(row.previous.open, true); assert.equal(h.document.activeElement, olderCard.cancel);
    h.state.jobs = [newer]; h.view.render(h.state);
    assert.equal(h.view.cards.has(`job:${older.jobId}`), false); assert.equal(h.document.activeElement, h.view.refresh);
    const before = h.actions.length; click(olderCard.cancel); assert.equal(h.actions.length, before);
    h.view.destroy();
});

test("history progress updates preserve cards, open disclosures and focused controls", () => {
    const h = fixture(), latest = job(), older = job({jobId: "b".repeat(32), createdAt: "2026-11-02T08:00:00Z"});
    h.state.jobs = [latest, older]; h.view.render(h.state);
    const row = [...h.view.cards.entries()].find(([key]) => key.startsWith("status:"))[1];
    const card = h.view.cards.get(`job:${older.jobId}`);
    row.previous.open = true; card.cancel.focus();
    h.view.renderStatusTable = () => assert.fail("Loading counts must not revisit history cards");
    h.view.renderHistoryProgress({...h.state, historyLoading: true, historyComplete: false, historyReadCount: 100});
    assert.match(h.view.historyStatus.textContent, /100 read so far/);
    assert.equal(h.view.refresh.disabled, true);
    assert.equal(h.view.tableScroll.getAttribute("aria-busy"), "true");
    assert.equal(row.previous.open, true); assert.equal(h.document.activeElement, card.cancel);
    assert.equal(h.view.cards.get(`job:${older.jobId}`), card);
    h.view.destroy();
});

test("only a report that exists has a report-retention deadline", () => {
    const h = fixture(), current = job({metadataExpiresAt: null, expiresAt: "2000-01-01T00:00:00Z"});
    h.state.jobs = [current];
    for (const status of ["queued", "running", "cancelling", "failed"]) {
        current.status = status; h.view.render(h.state);
        assert.doesNotMatch(h.view.cards.get(`job:${current.jobId}`).times.textContent, /Report expires/);
    }
    current.status = "ready"; current.expiresAt = "2099-11-04T08:00:00Z";
    current.result = {tileCount: 6, requiredTileCount: 6, failedTileCount: 0};
    current.progress = {phase: "ready", completed: null, total: null, unit: null};
    current.metadataExpiresAt = "2099-11-10T08:00:00Z"; h.view.render(h.state);
    assert.match(h.view.cards.get(`job:${current.jobId}`).times.textContent, /Report expires .* · Saved inputs expire /);
    h.view.destroy();
});

test("loaded history follows report and saved-input deadlines before another server read", () => {
    const h = fixture(), retained = job({status: "ready", expiresAt: "2000-01-01T00:00:00Z"});
    h.state.jobs = [retained]; h.view.render(h.state);
    const card = h.view.cards.get(`job:${retained.jobId}`);
    assert.equal(card.detail.textContent, "Finished; report expired"); assert.equal(card.report.hidden, true);
    assert.equal(card.retry.hidden, false); click(card.retry);
    assert.deepEqual(h.actions.at(-1), ["retry", retained.jobId]);
    card.retry.focus();
    retained.metadataExpiresAt = "2000-01-08T00:00:00Z"; h.view.render(h.state);
    assert.notEqual(retained.inputs, null); assert.equal(card.retry.hidden, true);
    assert.equal(card.title.textContent, "Preparation details expired");
    assert.equal(h.view.history.children.length, 0);
    assert.equal(h.view.expiredHistory.children[0], card.root);
    assert.equal(Boolean(h.view.expiredDetails.open), false);
    assert.equal(h.document.activeElement, h.view.expiredSummary);
    h.view.destroy();
});

test("the area overview precedes setup and preserves separate area/year and bulk status", () => {
    const h = fixture(), current = job(), other = job({jobId: "b".repeat(32),
        inputs: {...current.inputs, year: 2019}});
    h.state.jobs = [current, other]; h.view.render(h.state);
    const headings = h.view.root.children.map(section => section.children[0]?.textContent);
    assert.ok(headings.indexOf("Area and year status") < headings.indexOf("Choose areas and assessment years"));
    assert.ok(headings.indexOf("Checks for all saved areas") < headings.indexOf("Choose areas and assessment years"));
    assert.equal(h.view.history.children.length, 2);
    assert.equal(h.view.statusTable.children[0].textContent, "Saved areas and assessment years");
    assert.equal(h.view.tableScroll.getAttribute("role"), "region"); assert.equal(h.view.tableScroll.tabIndex, 0);
    const row = [...h.view.cards].find(([key]) => key.startsWith("status:"))[1];
    assert.equal(row.root.children[0].getAttribute("scope"), "row");
    assert.equal(row.coverage.textContent, "Not checked");
    assert.equal(h.view.preparationSection.hidden, true);
    assert.equal(Boolean(h.view.cards.get(`job:${current.jobId}`).details.open), false);
    assert.match(h.view.historyStatus.textContent, /2 saved area\/year entries.*Current cache coverage requires a separate check/);
    h.view.destroy();
});

test("a saved-row cache check has independent busy, timestamp and error presentation", async () => {
    const h = fixture(), expired = job({status: "expired"}); h.state.jobs = [expired]; h.view.render(h.state);
    const entry = h.presenter.state.areaRows[0], row = h.view.cards.get(`status:${entry.key}`);
    click(row.check); assert.deepEqual(h.actions.at(-1), ["checkSavedArea", entry.key]);
    let finish;
    h.presenter.api.coverage = () => new Promise(resolve => { finish = resolve; });
    row.check.focus(); const checking = h.presenter.checkSavedArea(entry.key);
    assert.equal(row.check.disabled, true); assert.equal(row.check.getAttribute("aria-busy"), "true");
    assert.match(row.check.getAttribute("aria-label"), /^Checking cached inputs for Northern area 2018$/);
    finish({cachedTiles: 6, missingTiles: 0, requiredTiles: 6}); await checking;
    assert.match(row.coverage.textContent, /^6 cached · 0 missing · 6 required tiles$/);
    assert.match(row.checkedAt.textContent, /^Checked .*This snapshot does not update automatically/);
    assert.equal(row.check.disabled, false);
    assert.equal(h.view.cards.get(`job:${expired.jobId}`).detail.textContent, "Finished; report expired");
    const checkedAt = row.checkedAt.textContent;
    h.presenter.api.coverage = async () => { throw new Error("Connection lost"); };
    await h.presenter.checkSavedArea(entry.key);
    assert.equal(row.checkedAt.textContent, checkedAt);
    assert.match(row.error.textContent, /Cache check failed: Connection lost.*previous snapshot is shown/);
    assert.equal(row.coverage.textContent, "6 cached · 0 missing · 6 required tiles");
    h.view.destroy();
});

test("incomplete history never describes the first page as a complete area inventory", () => {
    const h = fixture(); h.state.jobs = [job()]; h.state.historyComplete = false;
    h.state.historyLoading = true; h.state.historyReadCount = 50; h.view.render(h.state);
    assert.match(h.view.historyStatus.textContent, /Loading all saved preparations.*50 read so far.*More areas may appear/);
    assert.equal(h.view.refresh.disabled, true);
    h.state.historyLoading = false; h.state.historyError = "Connection lost"; h.view.render(h.state);
    assert.match(h.view.historyStatus.textContent, /History is incomplete; more saved areas may exist/);
    assert.equal(h.view.refresh.disabled, false);
    h.state.historyError = ""; h.view.render(h.state);
    assert.match(h.view.historyStatus.textContent, /History is incomplete.*finish loading/);
    h.view.destroy();
});

test("bulk area-check counts stay separate from downloads and preserve stopping state", () => {
    const h = fixture(), receipt = job({operation: "habitat.retry-missing-inputs.v1", inputs: {areaCount: 8},
        progress: {phase: "checking_habitat_areas", completed: 0, total: 8, unit: "areas", details: null}});
    h.state.jobs = [receipt]; h.view.render(h.state);
    const card = h.view.cards.get(`job:${receipt.jobId}`);
    assert.equal(h.view.history.children.length, 0); assert.equal(h.view.bulkHistory.children[0], card.root);
    assert.equal(card.detail.textContent, "Checking saved areas and years · 0 of 8 area/year combinations checked");
    receipt.progress.completed = 3; receipt.status = "cancelling"; h.view.render(h.state);
    assert.equal(card.detail.textContent, "Stopping checks… · 3 of 8 area/year combinations checked");
    receipt.status = "cancelled"; h.view.render(h.state);
    assert.equal(card.detail.textContent, "Checks stopped · 3 of 8 area/year combinations checked");
    assert.doesNotMatch(card.bulkNote.textContent, /checks are finished/);
    assert.match(card.bulkNote.textContent, /Queued preparations run separately/);
    assert.equal(card.activity.hidden, true);
    h.view.destroy();
});

test("an original job explains its existing retry while recovery stays on the saved command", () => {
    const h = fixture(), original = job({status: "failed"}); h.state.jobs = [original];
    const retry = {key: `retry:${original.jobId}`, kind: "retry", sourceJobId: original.jobId,
        name: original.inputs.name, year: original.inputs.year, status: "uncertain", error: "Connection lost"};
    h.state.submissions = [retry]; h.view.render(h.state);
    const card = h.view.cards.get(`job:${original.jobId}`), submission = h.view.cards.get(`submission:${retry.key}`);
    assert.equal(card.retry.disabled, true); assert.equal(card.retry.textContent, "Retry needs recovery");
    assert.equal(submission.recover.hidden, false); click(submission.recover);
    assert.deepEqual(h.actions.at(-1), ["recover", retry.key]);
    retry.status = "submitting"; h.view.render(h.state);
    assert.equal(card.retry.disabled, true); assert.equal(card.retry.textContent, "Submitting retry…");
    retry.status = "accepted"; h.view.render(h.state);
    assert.equal(card.retry.disabled, true); assert.equal(card.retry.textContent, "Retry requested");
    retry.status = "failed"; h.view.render(h.state);
    assert.equal(card.retry.disabled, false); assert.equal(card.retry.textContent, "Retry missing inputs");
    h.view.destroy();
});

test("refresh keeps source/name drafts and teardown detaches actions", () => {
    const h = fixture(); h.view.source.value = "areas"; h.view.source.dispatchEvent(new Event("change"));
    h.view.name.value = "Unsubmitted area"; h.view.name.focus(); h.view.query.value = "district";
    h.state.historyLoading = true; h.state.error = "<script>private failure</script>"; h.view.render(h.state);
    assert.equal(h.document.activeElement, h.view.name); assert.equal(h.view.name.value, "Unsubmitted area");
    assert.equal(h.view.source.value, "areas"); assert.equal(h.view.error.textContent, h.state.error);
    h.state.historyLoading = false; h.view.render(h.state); click(h.view.refresh);
    assert.deepEqual(h.actions.at(-1), ["refreshHistory"]);
    const before = h.actions.length; h.view.destroy(); click(h.view.refresh); click(h.view.searchButton);
    assert.equal(h.actions.length, before);
});


test("cache-wide inventory has an explicit refresh and preserves separate configurations and error snapshots", () => {
    const h = fixture();
    assert.equal(h.view.inventoryScroll.hidden, true);
    assert.match(h.view.inventoryStatus.textContent, /Refresh to read/);
    click(h.view.refreshInventory); assert.deepEqual(h.actions.at(-1), ["refreshInventory"]);
    h.state.inventory = [{configurationSha256: "a".repeat(64), year: 2018, cachedTiles: 12, storedBytes: 12345678},
        {configurationSha256: "b".repeat(64), year: null, cachedTiles: 1, storedBytes: 1000},
        {configurationSha256: "c".repeat(64), year: 2018, cachedTiles: 3, storedBytes: 2000}];
    h.state.inventoryCheckedAt = "2026-11-04T12:00:00Z"; h.view.render(h.state);
    assert.equal(h.view.inventoryScroll.hidden, false);
    assert.equal(h.view.inventoryRows.children.length, 3);
    assert.equal(h.view.inventoryRows.children[0].children[0].children[0].textContent, "a".repeat(64));
    assert.equal(h.view.inventoryRows.children[2].children[1].textContent, "2018");
    assert.equal(h.view.inventoryRows.children[2].children[2].textContent, "3");
    assert.match(h.view.inventoryRows.children[0].children[1].textContent, /2018/);
    assert.match(h.view.inventoryRows.children[1].children[0].children[0].textContent, /Unknown configuration/);
    assert.equal(h.view.inventoryRows.children[1].children[1].textContent, "Unknown");
    assert.equal(h.view.inventoryRows.children[0].children[2].textContent, (12).toLocaleString());
    assert.equal(h.view.inventoryRows.children[0].children[3].textContent, (12345678).toLocaleString());
    const originalRow = h.view.inventoryRows.children[0];
    h.view.refreshInventory.focus(); h.state.inventoryLoading = true; h.view.render(h.state);
    assert.equal(h.view.inventoryRows.children[0], originalRow);
    assert.equal(h.view.refreshInventory.disabled, true);
    assert.equal(h.view.inventoryScroll.getAttribute("aria-busy"), "true");
    h.state.inventoryLoading = false; h.state.inventoryError = "The cache could not be read."; h.view.render(h.state);
    assert.equal(h.view.inventoryError.hidden, false);
    assert.match(h.view.inventoryStatus.textContent, /previous snapshot/);
    assert.equal(h.view.inventoryRows.children[0], originalRow);
    h.state.inventory = []; h.state.inventoryError = ""; h.view.render(h.state);
    assert.equal(h.view.inventoryScroll.hidden, true);
    assert.match(h.view.inventoryStatus.textContent, /No completed cached input tiles/);
    assert.equal(h.state.coverageRows.length, 0); assert.equal(h.state.jobs.length, 0);
    h.view.destroy();
});


test("download activity distinguishes cached and failed tiles and ages a stalled rate", t => {
    const h = fixture(), observed = "2026-11-13T20:00:00Z";
    t.mock.method(Date, "now", () => Date.parse(observed));
    const current = job({progress: {phase: "fetching_habitat_tiles", completed: 73, total: 96, unit: "tiles",
        details: {cachedTiles: 68, downloadedTiles: 5, failedTiles: 1, downloadedBytes: 5e6,
            elapsedSeconds: 120, observedAt: observed, lastDownloadAt: observed}}});
    h.state.jobs = [current]; h.view.render(h.state);
    const card = h.view.cards.get(`job:${current.jobId}`);
    assert.match(card.activity.textContent, /68 reused from cache · 5 downloaded during this preparation · 22 awaiting download · 1 failed/);
    assert.match(card.activity.textContent, /Average 2.5 downloaded tiles\/min so far/);
    assert.match(card.activity.textContent, /About 22 MB awaiting download, estimated from 5 downloaded tiles/);
    card.cancel.focus();
    Date.now.mock.mockImplementation(() => Date.parse(observed) + 600000);
    current.updatedAt = new Date(Date.now()).toISOString(); h.view.render(h.state);
    assert.match(card.activity.textContent, /10 minutes ago/);
    assert.match(card.activity.textContent, /Average 0.4 downloaded tiles\/min so far/);
    assert.equal(h.document.activeElement, card.cancel);
    current.status = "cancelled"; h.view.render(h.state);
    assert.match(card.activity.textContent, /Average 2.5 downloaded tiles\/min at last progress update/);
    assert.match(card.activity.textContent, /22 not completed in this attempt · 1 failed in this attempt/);
    assert.doesNotMatch(card.activity.textContent, /awaiting download|MB|retry needed/);
    h.state.historyError = "Connection lost"; h.view.render(h.state);
    assert.match(h.view.historyStatus.textContent, /Displayed progress may be out of date/);
    h.view.destroy();
});

test("download activity avoids invented estimates before any download or for bulk checks", () => {
    const h = fixture(), current = job({progress: {phase: "fetching_habitat_tiles", completed: 6, total: 6, unit: "tiles",
        details: {cachedTiles: 6, downloadedTiles: 0, failedTiles: 0, downloadedBytes: 0,
            elapsedSeconds: 0, observedAt: "2026-11-13T20:00:00Z", lastDownloadAt: null}}});
    h.state.jobs = [current]; h.view.render(h.state);
    const card = h.view.cards.get(`job:${current.jobId}`);
    assert.match(card.activity.textContent, /No download was needed/);
    assert.doesNotMatch(card.activity.textContent, /tiles\/min|MB|Last tile/);
    current.progress.total = 8; h.view.render(h.state);
    assert.match(card.activity.textContent, /2 awaiting download.*No downloads completed yet/);
    current.progress.details.failedTiles = 2; h.view.render(h.state);
    assert.match(card.activity.textContent, /2 failed.*No downloads completed/);
    assert.doesNotMatch(card.activity.textContent, /No download was needed/);
    current.operation = "habitat.retry-missing-inputs.v1"; h.view.render(h.state);
    assert.equal(card.activity.hidden, true);
    h.view.destroy();
});

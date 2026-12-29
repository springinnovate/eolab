import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { ModelsView, calculationSourceRoles } from "../../src/models/view.js";
import { createSourceDatasets, loadSourceDatasets } from "../../src/provenance.js";
import { CatalogAnalysisAccess } from "../../src/catalog-access-client.js";
import { createAnalysisAccessControls } from "../../src/catalog-result-key.js";
import { SummaryControlDocument, SUMMARY_MARKUP } from "../../test-support/processing/summary-document.js";
import { ModelsController } from "../../src/models/controller.js";
import { getModelInputHandler } from "../../src/models/input-handlers.js";
import { VectorFilterControls } from "../../src/vector/filter-controls.js";
import { createVectorMapLayerAdapter } from "../../src/vector/map-layer-adapter.js";
import { FakeRasterControlDocument } from "../../test-support/raster/fake-controls-document.js";
import { ProcessingJobs } from "../../src/processing/jobs.js";
import { ProcessingRequestError } from "../../src/processing/api.js";
import { captureModelSubmission, createModelDraft, modelSourceKey, modelViewportArea } from "../../src/models/inputs.js";
import { model, raster, area, invocation, selection, job, clipModel, seriesModel, timeSeriesResult, fileManifest, runRasterLayer, previewText } from "../../test-support/models/fixtures.js";

/** Compose the real controller and observer with controllable boundary responses.
 * @param {Object} [overrides={}] API behavior replacements.
 * @param {Object|null} [viewOverride=null] Optional real view for boundary tests.
 * @param {Object} [visitorOptions={}] Published-map model choices and tab recovery scope.
 * @return {Object} Component and recorded user-visible effects.
 */
function fixture(overrides = {}, viewOverride = null, visitorOptions = {}) {
    const values = new Map(); const submitted = []; const cancelled = []; const filterRequests = []; const mapFilters = [];
    const api = {discoverModels: async () => [model], listModelRuns: async () => ({jobs: [], nextCursor: null}),
        getJob: async () => job(), readModelInvocation: async () => structuredClone(invocation),
        submitModelRun: async value => { submitted.push(value); return job(); },
        cancelJob: async id => { cancelled.push(id); return job({status: "cancelled"}); },
        readJobStatuses: async () => ({jobs: [job({status: "cancelled"})], unavailableJobIds: []}), listJobs: async () => [], ...overrides};
    const clock = {setTimeout: () => 1, clearTimeout: () => {}};
    const jobs = new ProcessingJobs(api, clock);
    const context = {rasters: [structuredClone(raster)], area: structuredClone(area)};
    let sequence = 0; let handlers;
    const view = viewOverride ?? {bind: value => { handlers = value; }, render: () => {}, focusPage: () => {}, destroy: () => {}, getVectorFilterHost: () => ({id: "inline-host"})};
    const storage = {getItem: key => values.get(key), setItem: (key, value) => values.set(key, value), removeItem: key => values.delete(key)};
    const tabContext = { label: "" };
    const controller = new ModelsController({api, jobs, view, storage, clock, ...visitorOptions, getContext: () => ({...context, vectors: context.vectors?.map(value => ({geometryKind: "polygon", ...value}))}),
        onPageLocation: (page, setup) => { tabContext.label = page.label; tabContext.page = page; tabContext.setup = setup; },
        getCatalogItem: source => api.getCatalogItem(source),
        loadTemporalTimes: (...args) => api.loadTemporalTimes(...args),
        prepareVector: async source => ({selection: {...selection, filter: source.filter}, matched: 3, total: 8}), editVectorFilter: async request => { filterRequests.push(request); },
        closeVectorFilter: () => filterRequests.at(-1)?.close(),
        applyMapFilter: async (source, checkedArea) => {
            const filter = checkedArea.selection.filter;
            mapFilters.push({source, filter});
            context.vectors.find(value => value.key === source.key).filter = filter;
            controller.refreshMapLayers();
            return filter;
        }, onOpen: () => controller.setActive(true),
        onClose: () => controller.setActive(false), newId: () => String(++sequence).padStart(32, "0")});
    return {controller, api, jobs, context, storage, values, submitted, cancelled, filterRequests, mapFilters, handlers, tabContext};
}

test("a tool recommendation opens the available version for editing and rechecks published choices", async t => {
    const recipes = [model, clipModel];
    const h = fixture({discoverModels: async () => recipes}, null, {allowedModelIds: [model.id]});
    t.after(() => h.controller.destroy());
    await assert.rejects(h.controller.openRecipeVersion(clipModel.id, clipModel.version), /unavailable/);
    assert.equal(h.controller.state.active, false);
    await h.controller.openRecipeVersion(model.id, model.version);
    assert.equal(h.controller.state.page, "setup");
    assert.equal(h.controller.state.draft.model.version, model.version);
    recipes.splice(recipes.indexOf(model), 1);
    await assert.rejects(h.controller.openRecipeVersion(model.id, model.version), /unavailable/);
    assert.deepEqual(h.submitted, []);
});

test("changing tools asks before losing a named formula, including when returning from another view", async t => {
    const view = new ModelsView(new SummaryControlDocument());
    const nextVersion = {...model, version: "2.0.0", definitionSha256: "b".repeat(64)};
    const recipes = [model, clipModel, nextVersion];
    const h = fixture({discoverModels: async () => recipes}, view);
    t.after(() => h.controller.destroy());
    await h.controller.openRecipeVersion(clipModel.id, clipModel.version);
    await h.controller.openRecipeVersion(model.id, model.version);
    const setup = view.setup;
    setup.label.value = "Heat exposure in Gabon";
    setup.label.dispatchEvent(new Event("input"));
    setup.parameters.summary.value = "mean(a)";
    setup.parameters.summary.dispatchEvent(new Event("input"));
    await h.controller.openRecipeVersion(model.id, model.version);
    assert.equal(view.setup.label.value, "Heat exposure in Gabon");
    assert.equal(view.setup.parameters.summary.value, "mean(a)");
    await h.controller.openRecipeVersion(clipModel.id, clipModel.version);
    assert.equal(view.setup.label.value, "Heat exposure in Gabon");
    const dialog = view.elements["replace-dialog"];
    assert.equal(dialog.open, true);
    assert.equal(view.document.activeElement, view.elements["keep-setup"]);
    assert.match(view.elements["replace-warning"].textContent, /Heat exposure in Gabon/);
    assert.ok(view.elements["replace-warning"].textContent.includes(clipModel.title));
    dialog.dispatchEvent(new Event("cancel", {cancelable: true}));
    assert.equal(dialog.open, false);
    view.elements.close.click();
    await h.controller.openRecipeVersion(model.id, model.version);
    assert.equal(view.setup.parameters.summary.value, "mean(a)");
    await h.controller.openRecipeVersion(model.id, nextVersion.version);
    assert.match(view.elements["replace-warning"].textContent, /2\.0\.0/);
    view.elements["keep-setup"].click();
    assert.equal(h.controller.state.draft.model.version, model.version);
    await h.controller.showRun(job().jobId);
    view.run.duplicate.click();
    assert.equal(dialog.open, true);
    view.elements["keep-setup"].click();
    h.controller.navigate("library");
    const clip = view.elements["library-items"].querySelectorAll("button")
        .find(button => button.getAttribute("aria-label") === clipModel.title);
    clip.click();
    assert.equal(dialog.open, true);
    assert.equal(view.setup.parameters.summary.value, "mean(a)");
    view.elements["discard-setup"].click();
    assert.equal(dialog.open, false);
    assert.equal(h.controller.state.draft.model.id, clipModel.id);
    assert.equal(view.document.activeElement, view.elements["setup-heading"]);
    assert.deepEqual(h.submitted, []);
});

test("an earlier recommendation cannot replace a later edit, tool choice or restricted target", async t => {
    const view = new ModelsView(new SummaryControlDocument());
    const recipes = [model, clipModel];
    const h = fixture({discoverModels: async () => recipes}, view);
    t.after(() => h.controller.destroy());
    await h.controller.openRecipeVersion(model.id, model.version);
    let release;
    h.api.discoverModels = () => new Promise(resolve => { release = resolve; });
    const stale = h.controller.openRecipeVersion(clipModel.id, clipModel.version);
    view.setup.parameters.summary.value = "mean(";
    view.setup.parameters.summary.dispatchEvent(new Event("input"));
    release(recipes);
    await stale;
    assert.equal(h.controller.state.draft.model.id, model.id);
    assert.equal(view.setup.parameters.summary.value, "mean(");
    const first = h.controller.openRecipeVersion(clipModel.id, clipModel.version);
    const last = h.controller.openRecipeVersion(model.id, model.version);
    release(recipes);
    await Promise.all([first, last]);
    assert.equal(view.setup.parameters.summary.value, "mean(");
    assert.ok(!view.elements["replace-dialog"].open);
    const switching = h.controller.openRecipeVersion(clipModel.id, clipModel.version);
    release(recipes);
    await switching;
    assert.equal(view.elements["replace-dialog"].open, true);
    h.controller.setAllowedModelIds([model.id]);
    assert.equal(view.elements["replace-dialog"].open, false);
    view.elements["discard-setup"].click();
    assert.equal(view.setup.parameters.summary.value, "mean(");
    assert.deepEqual(h.submitted, []);
});

test("published model choices govern search, retained setup and duplication while accepted runs stay accessible", async t => {
    const newer = {...model, version: "2.0.0", title: "New summary", definitionSha256: "b".repeat(64)};
    const recipes = [model, clipModel, newer];
    const view = new ModelsView(new SummaryControlDocument());
    const h = fixture({discoverModels: async () => recipes}, view, {allowedModelIds: [model.id], recoveryScope: "survey"});
    t.after(() => h.controller.destroy());
    let finishDiscovery;
    h.api.discoverModels = () => new Promise(resolve => { finishDiscovery = resolve; });
    const opening = h.controller.open();
    await h.controller.showRun(job().jobId);
    assert.equal(view.run.duplicate.disabled, true, "a linked run must wait for its recipe to be checked");
    await h.controller.duplicateRun();
    assert.equal(view.elements.error.textContent, "");
    finishDiscovery(recipes);
    await opening;
    assert.equal(view.run.duplicate.disabled, false);
    h.controller.navigate("library");
    h.api.discoverModels = async () => recipes;
    const libraryTitles = () => view.elements["library-items"].querySelectorAll("strong").map(title => title.textContent);
    assert.deepEqual(libraryTitles(), [model.title, newer.title]);
    const startTool = view.document.querySelector("#open-models");
    const resumeSetup = view.document.querySelector("#resume-model-setup");
    const viewRuns = view.document.querySelector("#open-model-runs");
    assert.equal(startTool.hidden, false);
    assert.equal(resumeSetup.hidden, true);
    recipes.push(seriesModel);
    await h.controller.loadLibrary();
    view.elements.query.value = clipModel.title;
    view.elements.query.dispatchEvent(new Event("input"));
    assert.deepEqual(libraryTitles(), []);
    view.elements.query.value = "";
    view.elements.query.dispatchEvent(new Event("input"));
    assert.deepEqual(libraryTitles(), [model.title, newer.title]);
    view.elements["library-items"].querySelectorAll("button")[1].click();
    const previousRunButton = view.setup.run;
    assert.equal(resumeSetup.hidden, false);
    assert.match(view.resumeLabel.textContent, /New summary/);
    h.controller.setAllowedModelIds([]);
    assert.equal(h.controller.state.page, "library");
    assert.equal(resumeSetup.hidden, true);
    assert.equal(view.document.activeElement, view.elements.heading);
    assert.match(view.elements["library-status"].textContent, /no data tools/);
    assert.equal(startTool.hidden, true);
    assert.equal(viewRuns.hidden, false);
    viewRuns.dispatchEvent(new Event("click"));
    assert.equal(h.controller.state.page, "runs");
    previousRunButton.dispatchEvent(new Event("click"));
    h.controller.chooseModel(newer);
    h.controller.navigate("setup");
    await h.controller.submit();
    assert.equal(h.submitted.length, 0);
    const openingRun = h.controller.showRun(job().jobId);
    assert.equal(view.run.duplicate.hidden, true, "a restricted map waits for the run's identity before offering duplication");
    await openingRun;
    assert.equal(view.run.title.textContent, job().name);
    assert.equal(view.run.duplicate.hidden, true);
    await h.controller.duplicateRun();
    assert.equal(h.controller.state.page, "run");
    await h.controller.cancelRun();
    assert.deepEqual(h.cancelled, [job().jobId]);
    h.controller.setAllowedModelIds([model.id, "retired-tool"]);
    assert.match(view.elements["library-status"].textContent, /data tools is unavailable/);
    assert.equal(view.run.duplicate.hidden, false);
    await h.controller.duplicateRun();
    assert.equal(h.controller.state.draft.model.version, model.version);
    await h.controller.submit();
    assert.deepEqual(h.submitted.map(request => request.model.id), [model.id]);

    h.controller.navigate("library");
    const previousVersionButton = view.elements["library-items"].querySelectorAll("button")[1];
    previousVersionButton.dispatchEvent(new Event("click"));
    h.controller.setActive(false);
    recipes.splice(recipes.indexOf(newer), 1);
    await h.controller.open();
    assert.equal(h.controller.state.page, "library", "reopening Data tools leaves setup for a version the site removed");
    assert.match(view.elements.error.textContent, /no longer available/i);
    previousVersionButton.dispatchEvent(new Event("click"));
    await h.controller.submit();
    assert.equal(resumeSetup.hidden, true);
    assert.equal(h.submitted.length, 1);
});

test("reopening Data tools clears recovered discovery and history errors on their respective pages", async t => {
    const view = new ModelsView(new SummaryControlDocument());
    const h = fixture({discoverModels: async () => { throw new Error("Service offline"); },
        listModelRuns: async () => { throw new Error("History offline"); }}, view, {allowedModelIds: [model.id]});
    t.after(() => h.controller.destroy());
    await h.controller.open();
    assert.match(view.elements.error.textContent, /Service offline/);
    h.controller.setActive(false);
    h.api.discoverModels = async () => [model];
    await h.controller.open();
    assert.equal(view.elements["library-items"].querySelector("strong").textContent, model.title);
    assert.equal(view.elements.error.textContent, "");
    h.controller.navigate("runs");
    await new Promise(resolve => setImmediate(resolve));
    assert.match(view.elements.error.textContent, /History offline/);
    const finished = job({status: "ready"});
    h.api.listModelRuns = async () => ({jobs: [finished], nextCursor: null});
    await h.controller.loadRuns();
    assert.equal(view.elements["runs-list"].children.length, 1);
    assert.equal(view.elements.error.textContent, "");
    const expired = job({jobId: "2".repeat(32), status: "expired"});
    h.jobs.accept(expired);
    h.api.listModelRuns = async () => ({jobs: [], nextCursor: null});
    h.api.readJobStatuses = async () => { throw new Error("Status offline"); };
    view.elements["refresh-runs"].click(); await new Promise(setImmediate);
    assert.equal(view.elements["runs-list"].children.length, 2, "a failed check cannot remove either row");
    assert.match(view.elements.error.textContent, /Status offline/);
    const statusReads = [];
    h.api.readJobStatuses = async ids => {
        statusReads.push(ids);
        return {jobs: [{...finished, status: "deleted"}], unavailableJobIds: [expired.jobId]};
    };
    view.elements["refresh-runs"].click(); await new Promise(setImmediate);
    h.jobs.notify();
    assert.equal(view.elements["runs-list"].children.length, 0, "a refresh removes runs deleted or pruned in another tab");
    assert.match(view.elements["runs-status"].textContent, /No runs in this browser/);
    assert.deepEqual(statusReads.map(ids => ids.sort()), [[finished.jobId, expired.jobId]]);
    view.elements["refresh-runs"].click(); await new Promise(setImmediate);
    assert.equal(statusReads.length, 1, "an already-current history needs no additional status read");
});

test("a delayed history refresh preserves a new submission and a newer local run update", async t => {
    const retained = job({status: "expired"}), pruned = job({jobId: "2".repeat(32), status: "expired"});
    const h = fixture({listModelRuns: async () => ({jobs: [retained, pruned], nextCursor: null})});
    t.after(() => h.controller.destroy());
    await h.controller.loadRuns();
    const list = Promise.withResolvers(), statuses = Promise.withResolvers(), checkedIds = [];
    h.api.listModelRuns = () => list.promise;
    h.api.readJobStatuses = ids => { checkedIds.push(...ids); return statuses.promise; };
    const refreshing = h.controller.loadRuns("refresh");
    const submitted = job({jobId: "3".repeat(32), status: "queued"});
    h.jobs.accept(submitted);
    list.resolve({jobs: [], nextCursor: null}); await new Promise(setImmediate);
    assert.deepEqual(checkedIds.sort(), [retained.jobId, pruned.jobId]);
    const restored = {...retained, status: "ready", updatedAt: "2026-10-09T00:00:00Z"};
    h.jobs.accept(restored);
    statuses.resolve({jobs: [], unavailableJobIds: [retained.jobId, pruned.jobId]});
    await refreshing;
    h.jobs.notify();
    assert.deepEqual(h.controller.state.runs.map(run => run.jobId).sort(), [retained.jobId, submitted.jobId]);
    assert.equal(h.controller.runSnapshots.get(retained.jobId), restored);
});

test("a map recovers only eligible retries and other maps can submit independently in the same tab", async t => {
    const options = {allowedModelIds: [model.id], recoveryScope: "survey"};
    const first = fixture({submitModelRun: async () => { throw new TypeError("Connection lost"); }}, null, options);
    t.after(() => first.controller.destroy());
    first.controller.chooseModel(model);
    await first.controller.submit();
    const captured = structuredClone(first.controller.state.pending);
    const view = new ModelsView(new SummaryControlDocument());
    const second = fixture({}, view, {allowedModelIds: [model.id], recoveryScope: "field-trip"});
    t.after(() => second.controller.destroy());
    second.controller.storage = first.storage;
    second.controller.start();
    assert.equal(view.elements.recovery.hidden, true);
    await second.controller.submit(true);
    assert.equal(second.submitted.length, 0);
    second.controller.chooseModel(model);
    await second.controller.submit();
    assert.equal(second.submitted.length, 1);
    const reopened = fixture({}, null, {...options, allowedModelIds: [clipModel.id]});
    t.after(() => reopened.controller.destroy());
    reopened.controller.storage = first.storage;
    reopened.controller.start();
    await reopened.controller.submit(true);
    assert.deepEqual(reopened.submitted, []);
    reopened.controller.chooseModel(clipModel);
    await reopened.controller.submit();
    first.storage.setItem(`eolab.models.pending.v1.survey.${clipModel.id}`, "{");
    reopened.controller.setAllowedModelIds([clipModel.id, model.id]);
    assert.deepEqual(reopened.controller.state.pending, captured, "an unreadable retry must not hide the next model's request");
    await reopened.controller.submit(true);
    assert.equal(reopened.submitted[0].model.id, clipModel.id);
    assert.deepEqual(reopened.submitted[1], captured);
});

test("Models navigation retains an unfinished setup and focuses actual model and run names", async t => {
    const saved = job({status: "cancelled"});
    const doc = new SummaryControlDocument(), view = new ModelsView(doc);
    const h = fixture({listModelRuns: async () => ({jobs: [saved], nextCursor: null}), getJob: async () => saved}, view);
    t.after(() => h.controller.destroy());
    await h.controller.open();
    const openers = {library: doc.querySelector("#open-models"), setup: doc.querySelector("#resume-model-setup"),
        runs: doc.querySelector("#open-model-runs")};
    assert.equal(openers.setup.hidden, true);
    assert.equal(h.tabContext.setup, null);
    openers.runs.click();
    assert.equal(h.controller.state.page, "runs");
    assert.equal(doc.activeElement, view.elements.heading);
    openers.library.click();
    view.elements["library-items"].querySelector("button").click();
    const draft = h.controller.state.draft, setup = view.setup, setupVisit = h.tabContext.page;
    assert.equal(view.elements["setup-heading"].textContent, model.title);
    assert.equal(h.tabContext.label, model.title);
    assert.equal(doc.activeElement, view.elements["setup-heading"]);
    assert.equal(setup.fields.getAttribute("aria-labelledby"), "models-setup-heading");
    setup.label.value = "My unfinished analysis"; setup.label.dispatchEvent(new Event("input"));
    setup.parameters.summary.value = "mean(a)"; setup.parameters.summary.dispatchEvent(new Event("input"));
    for (const page of ["runs", "library", "setup"]) {
        openers[page].click();
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(h.controller.state.page, page);
        assert.equal(h.tabContext.label, { library: "Data tools", setup: model.title, runs: "Runs" }[page]);
        assert.equal(doc.activeElement, page === "setup" ? view.elements["setup-heading"] : view.elements.heading);
        assert.equal(openers.setup.hidden, false);
        assert.equal(h.tabContext.setup.key, setupVisit.key);
        assert.match(h.tabContext.setup.detail, /My unfinished analysis/);
        assert.equal(h.controller.state.draft, draft);
        assert.equal(view.setup, setup);
        assert.equal(setup.label.value, "My unfinished analysis");
        assert.equal(setup.parameters.summary.value, "mean(a)");
    }
    const {panel} = view.elements;
    doc.defaultView.requestAnimationFrame = queueMicrotask;
    panel.getBoundingClientRect = () => ({top: 20, bottom: 380, height: 360});
    let labelTop = 440;
    setup.label.getBoundingClientRect = () => ({top: labelTop - panel.scrollTop, height: 28, bottom: labelTop - panel.scrollTop + 28});
    panel.scrollTop = 200;
    setup.label.focus();
    view.elements.setup.dispatchEvent(new Event("focusin"));
    openers.runs.click();
    panel.scrollTop = 0;
    openers.setup.click();
    await Promise.resolve();
    assert.equal(panel.scrollTop, 200, "Resume restores the setup independently of View runs");
    assert.equal(doc.activeElement, setup.label);

    openers.library.click();
    view.elements["library-items"].querySelector("button").click();
    assert.equal(view.setup.label.value, "My unfinished analysis", "Choosing an open tool resumes its inputs");
    assert.equal(view.setup.parameters.summary.value, "mean(a)");
    view.document.querySelector("#open-model-runs").click();
    await new Promise(resolve => setImmediate(resolve));
    view.runCards.get(saved.jobId).button.dispatchEvent(new Event("click"));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(h.controller.state.page, "run");
    assert.equal(view.elements.page.getAttribute("aria-label"), "Run details");
    assert.equal(view.elements.back.hidden, false);
    assert.equal(doc.activeElement, view.run.title);
    assert.equal(view.run.title.textContent, saved.name);
    assert.equal(h.tabContext.label, saved.label);
    assert.equal(view.run.title.tabIndex, -1);
    const runVisit = h.tabContext.page;
    panel.scrollTop = 5;
    labelTop += 48; // Narrower panel wraps the instructions above the run name.
    setupVisit.restore();
    view.elements["setup-heading"].focus();
    await Promise.resolve();
    assert.equal(panel.scrollTop, 248, "Open views restores the field at its earlier offset");
    assert.equal(doc.activeElement, setup.label);
    assert.equal(h.controller.state.draft, draft);
    assert.equal(view.setup, setup);
    assert.equal(draft.label, "My unfinished analysis");
    assert.equal(draft.parameters.summary, "mean(a)");

    openers.library.click();
    openers.setup.click();
    setup.parameters.summary.focus();
    await Promise.resolve();
    assert.equal(doc.activeElement, setup.parameters.summary, "An explicit focus change takes precedence");

    panel.scrollTop = 0;
    panel.dispatchEvent(new Event("scroll"));
    openers.library.click();
    panel.scrollTop = 60;
    openers.setup.click();
    await Promise.resolve();
    assert.equal(panel.scrollTop, 0);
    assert.equal(doc.activeElement, view.elements["setup-heading"], "An editor scrolled out of view stays behind");
    runVisit.restore();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(h.controller.state.selectedRun, saved.jobId);
    assert.equal(view.run.title.textContent, saved.name);
    h.controller.chooseModel(model);
    await Promise.resolve();
    assert.equal(panel.scrollTop, 0);
    assert.equal(doc.activeElement, view.elements["setup-heading"]);
    assert.equal(setupVisit.available(), false, "Choosing a new setup must retire the earlier draft");
    assert.equal(runVisit.available(), true);
    openers.library.click();
    view.elements.close.click();
    assert.equal(h.tabContext.setup, null);
    assert.equal(h.controller.state.page, "library");
    assert.equal(h.submitted.length, 0);
});

test("saved formulas distinguish reversed bindings and masks no longer on the map", async t => {
    const view = new ModelsView(new SummaryControlDocument());
    const first = {kind: "uploadedRaster", uploadId: "75bdc2b7-dcc1-420a-b9b1-ed9db35e789d"};
    const second = {kind: "uploadedRaster", uploadId: "a2bdc2b7-dcc1-420a-b9b1-ed9db35e7881"};
    const dataset = {collectionId: "canopy", itemId: "canopy-2020"};
    const definition = {...model, id: "raster-calculator", title: "Raster calculator", parameters: {},
        inputs: {calculation: {type: "raster_formula", label: "Input rasters"},
            mask: {type: "optional_raster", label: "Output mask"}}};
    const saved = {model: {...definition, definition}, datasets: [["canopy", "canopy-2020"]], parameters: {}, inputs: {
        calculation: {expression: "b - a", grid: {kind: "match", alias: "a"}, layers: [
            {alias: "a", source: dataset, resampling: "nearest"}, {alias: "b", source: first, resampling: "mean"}]},
        mask: second}};
    const uploads = [{kind: "raster", id: first.uploadId, name: "Wetlands", created_at: "2026-12-01T00:00:00Z"},
        {kind: "raster", id: second.uploadId, name: "Forests", created_at: "2026-12-02T00:00:00Z"}];
    const reads = [];
    const h = fixture({readModelInvocation: async () => structuredClone(saved)}, view, {
        listUploads: async signal => { reads.push(signal); return {uploads}; },
    });
    t.after(() => h.controller.destroy());
    const main = readFileSync(new URL("../../src/main.js", import.meta.url), "utf8");
    const start = main.indexOf("    async function showLayerProvenance(");
    const bindings = {document: view.document, processingApi: h.api, processingJobs: h.jobs,
        models: h.controller, modelsView: view, getCatalogItem: h.controller.getCatalogItem,
        loadSourceDatasets, createSourceDatasets, calculationSourceRoles,
        sourceActions: {describe: item => ({filename: item.id}), available: () => false, action: () => null}};
    const showLayer = new Function(...Object.keys(bindings), "let layerSources;" +
        main.slice(start, main.indexOf("\n    }", start) + 6) + "return showLayerProvenance;")(...Object.values(bindings));
    /** Read the visible calculation settings without opening the run.
     * @param {AbortSignal} [signal] Lifetime of the open layer details.
     * @return {Promise<string>} Layer provenance.
     */
    const layerSummary = async (signal = new AbortController().signal) => {
        const section = view.document.createElement("section");
        await showLayer(section, job().jobId, null, signal);
        return previewText(section);
    };
    const {signal} = new AbortController();
    assert.match(await layerSummary(signal), /b = Wetlands.*Output mask.*Forests/s);
    assert.equal(reads.length, 1, "Both masks come from one browser-owned inventory");
    assert.equal(reads[0], signal);
    const summary = async () => {
        await h.controller.showRun(job().jobId);
        await new Promise(resolve => setImmediate(resolve));
        return view.run.inputsBody.children[0].children.map(node => node.textContent).join(" ");
    };
    const original = await summary();
    assert.match(original, /b - a.*Match the grid of a.*a = canopy \/ canopy-2020.*b = Wetlands.*Output mask.*Forests/);
    assert.ok(!original.includes(first.uploadId));
    const [a, b] = saved.inputs.calculation.layers;
    [a.source, b.source] = [b.source, a.source];
    assert.match(await summary(), /a = Wetlands.*b = canopy \/ canopy-2020/);
    uploads[1].name = uploads[0].name;
    const duplicates = await layerSummary();
    assert.ok(duplicates.includes(`a = Wetlands · uploaded ${new Date(uploads[0].created_at).toLocaleString()}`));
    assert.ok(duplicates.includes(`Output mask · Wetlands · uploaded ${new Date(uploads[1].created_at).toLocaleString()}`));
    uploads[1].created_at = uploads[0].created_at;
    uploads.reverse();
    for (const text of [await layerSummary(), await summary()]) {
        assert.match(text, /a = Wetlands · uploaded .*?\(1\).*Output mask · Wetlands · uploaded .*?\(2\)/s);
    }
    uploads.shift();
    assert.match(await layerSummary(), /a = Wetlands.*Output mask · Mask ending in b35e7881/s);
    h.controller.listUploads = async () => { throw new Error("Unavailable"); };
    assert.match(await layerSummary(), /a = Mask ending in b35e789d.*Output mask.*Mask ending in b35e7881/s);
    const missing = await summary();
    assert.match(missing, /a = Mask ending in b35e789d.*Output mask.*Mask ending in b35e7881/);
    assert.ok(!missing.includes("Wetlands"));
    h.api.getCatalogItem = async source => {
        assert.deepEqual(source, dataset);
        return {properties: {title: "Canopy cover in 2020"}};
    };
    assert.match(await summary(), /b = Canopy cover in 2020/);
});

test("Raster calculator restores each saved raster by its own identity even when the names match", async t => {
    const calculator = {...model, id: "raster-calculator", parameters: {}, inputs: {
        calculation: {type: "raster_formula", label: "Input rasters"},
        area: {type: "explicit_area", label: "Analysis area"},
    }};
    const originals = ["a", "b"].map(letter => ({kind: "pinnedRaster", pinId: letter.repeat(32)}));
    const calculation = {expression: "b - a", grid: {kind: "match", alias: "a"},
        layers: originals.map((source, index) => ({alias: index ? "b" : "a", source, resampling: "nearest"}))};
    const saved = {...invocation, model: {...calculator, definition: calculator}, parameters: {}, inputs: {calculation, area}};
    const view = new ModelsView(new SummaryControlDocument());
    const h = fixture({discoverModels: async () => [calculator], readModelInvocation: async () => saved}, view);
    t.after(() => h.controller.destroy());
    const [first, second] = originals.map(source => ({...source, label: "Rainfall", visible: false}));
    h.context.rasters = [second, first, {...first}];
    await h.controller.loadLibrary();
    await h.controller.showRun(job().jobId);
    const settings = previewText(view.run.inputsBody);
    await h.controller.duplicateRun();
    const capture = () => captureModelSubmission(h.controller.state.draft, "saved-raster-request").inputs.calculation;
    assert.deepEqual(capture(), calculation);
    assert.equal(h.controller.state.draft.sources.length, 2);
    assert.deepEqual(h.controller.state.draft.sources.map(source => source.label), ["Rainfall (2)", "Rainfall (1)"]);
    const rows = view.setup.inputs.calculation.rows;
    assert.equal(rows.get("a").label.textContent, "Rainfall (1)");
    assert.equal(rows.get("b").label.textContent, "Rainfall (2)");
    assert.match(settings, /a = Rainfall \(1\)/);
    assert.match(settings, /b = Rainfall \(2\)/);
    h.context.rasters = [first, second, {...raster, label: "Rainfall (1)"}];
    h.controller.refreshMapLayers();
    assert.deepEqual(h.controller.state.draft.sources.map(source => source.label),
        ["Rainfall (2)", "Rainfall (3)", "Rainfall (1)"]);
    assert.equal(rows.get("a").label.textContent, "Rainfall (2)");
    assert.equal(rows.get("b").label.textContent, "Rainfall (3)");
    assert.deepEqual(capture(), calculation);
    h.context.rasters = [first, {...first, label: "West", sourceName: "Rainfall"}, {...second, label: "West · Rainfall"}];
    h.controller.refreshMapLayers();
    assert.equal(rows.get("a").label.textContent, "West · Rainfall");
    assert.equal(rows.get("b").label.textContent, "“West · Rainfall”");
    assert.deepEqual(capture(), calculation);
    h.context.rasters = [second];
    h.controller.refreshMapLayers();
    assert.throws(capture, /Raster a is unavailable/);
    h.context.rasters.push({...first, label: "January"});
    h.controller.refreshMapLayers();
    assert.deepEqual(capture(), calculation);
    h.context.rasters = [];
    await h.controller.showRun(job().jobId);
    const absent = previewText(view.run.inputsBody);
    assert.match(absent, /a = Saved raster ending in aaaaaaaa/);
    assert.match(absent, /b = Saved raster ending in bbbbbbbb/);
});

const calculator = {...model, id: "raster-calculator", title: "Raster calculator", parameters: {},
    outputs: {raster: {source: "calculate.raster", role: "result", presentation: "map"}},
    outputFiles: {raster: {label: "Calculated raster", mediaType: "image/tiff", multipleFiles: false}}, inputs: {
    calculation: {type: "raster_formula", label: "Input rasters"},
    area: {type: "explicit_area", label: "Analysis area"},
}};

test("Directory search uses available Data tools, opens the filtered library and preserves a renamed setup", async t => {
    const doc = new SummaryControlDocument(), view = new ModelsView(doc);
    let discoveries = 0;
    const h = fixture({discoverModels: async () => {
        discoveries++;
        return [calculator, clipModel, {...model, inputs: {source: {type: "unknown"}}}];
    }}, view);
    t.after(() => h.controller.destroy());
    h.context.rasters = [];
    const queries = ["calculator", "Raster calculator", "Combine layers with a formula"];
    assert.deepEqual(await Promise.all(queries.map(query => h.controller.findToolNames(query))),
        queries.map(() => ["Raster calculator"]));
    assert.deepEqual(await h.controller.findToolNames("Raster summary"), []);
    assert.deepEqual(await h.controller.findToolNames("unrelated"), []);
    assert.equal(discoveries, 1);
    assert.equal(h.controller.state.draft, null);
    view.openLibrarySearch("Raster calculator");
    await h.controller.libraryRead;
    assert.equal(view.elements.query.value, "Raster calculator");
    assert.equal(doc.activeElement, view.elements.heading);
    const results = view.elements["library-items"];
    assert.deepEqual(results.querySelectorAll("strong").map(title => title.textContent), ["Raster calculator"]);
    results.querySelector("button").click();
    h.controller.editDraft({label: "Forest changes"});
    const draft = h.controller.state.draft;
    assert.equal(draft.model.id, calculator.id);
    assert.deepEqual(await h.controller.findToolNames("calculator"), ["Raster calculator"]);
    assert.deepEqual(await h.controller.findToolNames("Raster clip"), ["Raster clip"]);
    view.openLibrarySearch("Raster clip");
    await h.controller.libraryRead;
    assert.equal(h.controller.state.page, "library");
    assert.deepEqual(results.querySelectorAll("strong").map(title => title.textContent), ["Raster clip"]);
    assert.equal(h.controller.state.draft, draft);
    assert.equal(draft.label, "Forest changes");
    assert.deepEqual(h.submitted, []);
    h.controller.setAllowedModelIds([calculator.id]);
    assert.deepEqual(await h.controller.findToolNames("Raster clip"), []);
    assert.deepEqual(await h.controller.findToolNames("calculator"), ["Raster calculator"]);
    h.controller.setAllowedModelIds([]);
    assert.deepEqual(await h.controller.findToolNames("calculator"), []);
});

test("Raster calculator assigns search results in choice order and resumes with the live viewport", async t => {
    const doc = new SummaryControlDocument(), view = new ModelsView(doc);
    const h = fixture({discoverModels: async () => [calculator]}, view);
    t.after(() => h.controller.destroy());
    const sources = ["june", "july", "august"].map(itemId => ({...raster, itemId,
        label: "Monthly precipitation anomaly for the lower floodplain in 2025 · " + itemId}));
    const reference = {...sources[1], sourceName: sources[1].label, label: "Reference"};
    const archive = {...reference, label: "Archive", visible: false};
    h.context.rasters = [sources[0], reference, archive, sources[2]];
    h.context.viewportBounds = {west: -10, south: -5, east: 10, north: 5};
    await h.controller.open();
    h.controller.chooseModel(calculator);
    const heading = view.elements["setup-heading"];
    const diagram = heading.querySelector(".models-diagram");
    assert.ok(diagram, "the calculator heading shows its tool diagram");
    assert.equal(diagram.getAttribute("aria-hidden"), "true");
    assert.match(diagram.querySelector("use").getAttribute("href"), /#raster-calculator$/);
    assert.equal(heading.textContent, calculator.title);
    const editor = view.setup.inputs.calculation;
    editor.find.click();
    assert.equal(doc.activeElement, editor.search);
    /** Filter the live picker and return its result buttons in map order.
     * @param {string} name Dataset or map layer name to look for.
     * @return {HTMLButtonElement[]} Current results.
     */
    const search = name => {
        editor.search.value = name;
        editor.search.dispatchEvent(new Event("input"));
        return editor.matches.children;
    };
    /** Verify that either copy and the dataset identify one July input.
     * @return {void}
     */
    const checkJuly = () => {
        for (const name of ["july", "Reference", "Archive"]) {
            const matches = search(name);
            assert.deepEqual(matches.map(button => button.value), [modelSourceKey(sources[1])], name);
            assert.ok(previewText(matches[0]).includes(sources[1].label));
            assert.ok(previewText(matches[0]).includes(name), "Show the matching name for " + name);
            assert.match(previewText(matches[0]), /Archive, Reference · “Monthly precipitation/);
            assert.match(previewText(matches[0]), /2 on map · 1 visible/);
        }
    };
    checkJuly();
    const [june, july] = search("JU");
    assert.equal(editor.matches.children.length, 2);
    july.click();
    june.click();
    editor.find.click();
    assert.equal(doc.activeElement, editor.find);
    const julyName = `Archive, Reference · “${sources[1].label}”`;
    assert.equal(editor.rows.get("a").label.textContent, julyName);
    assert.equal(editor.grid.querySelectorAll("option").find(option => option.value === "a").textContent, "Match a · " + julyName);
    assert.equal(editor.rows.get("b").source.value, modelSourceKey(sources[0]));
    editor.formula.value = "max(0, a - b) * (a >= 4e-2)";
    editor.formula.dispatchEvent(new Event("input"));
    editor.formula.selectionStart = 7;
    editor.grid.value = "b";
    editor.grid.dispatchEvent(new Event("change"));
    h.controller.chooseArea("area", "viewport");
    const row = editor.rows.get("a");
    row.method.value = "bilinear";
    row.method.dispatchEvent(new Event("change"));
    /** Capture the calculation exactly as Run tool would submit it.
     * @return {Object} Formula, grid and input rasters.
     * @throws {Error} If the draft is incomplete or no longer eligible.
     */
    const capture = () => captureModelSubmission(h.controller.state.draft, "copy-check").inputs.calculation;
    const before = capture();
    assert.equal(before.layers[0].resampling, "bilinear");
    assert.match(row.metadata.textContent, /2 on map · 1 visible/);
    h.context.rasters = [sources[0], archive, reference, sources[2]];
    h.controller.refreshMapLayers();
    assert.equal(row.label.textContent, julyName);
    assert.equal(row.source.value, modelSourceKey(sources[1]));
    assert.match(row.metadata.textContent, /2 on map · 1 visible/);
    assert.equal(row.method.value, "bilinear");
    assert.deepEqual(capture(), before);
    editor.find.click();
    checkJuly();
    reference.label = "Baseline";
    reference.visible = false;
    h.controller.refreshMapLayers();
    assert.equal(search("Reference").length, 0);
    assert.equal(search("Baseline")[0].disabled, false);
    assert.equal(row.label.textContent, `Archive, Baseline · “${sources[1].label}”`);
    assert.match(row.metadata.textContent, /2 on map · 0 visible/);
    assert.deepEqual(capture(), before);
    archive.visible = true;
    h.controller.refreshMapLayers();
    assert.match(row.metadata.textContent, /2 on map · 1 visible/);
    h.context.rasters = [sources[0], archive, sources[2]];
    h.controller.refreshMapLayers();
    assert.equal(search("Baseline").length, 0);
    assert.equal(search("july")[0].value, modelSourceKey(archive));
    assert.equal(search("Archive")[0].value, modelSourceKey(archive));
    assert.doesNotMatch(row.metadata.textContent, /2 on map|Hidden on map/);
    assert.deepEqual(capture(), before);
    editor.find.click();
    const visit = h.tabContext.setup;
    h.controller.setActive(false);
    h.context.rasters = [sources[2], {...sources[0], label: "June", visible: false}, sources[1]];
    h.context.viewportBounds = {west: 1, south: 2, east: 3, north: 4};
    h.controller.setActive(true);
    visit.restore();
    assert.deepEqual(heading.querySelectorAll(".models-diagram"), [diagram]);
    assert.equal(view.setup.inputs.calculation, editor);
    assert.equal(editor.formula.selectionStart, 7);
    assert.match(editor.rows.get("b").metadata.textContent, /Hidden on map/);
    assert.equal(h.submitted.length, 0);
    h.context.viewportBounds.west = 0;
    await h.controller.submit();
    assert.equal(h.submitted.length, 1);
    const {calculation, area: submittedArea} = h.submitted[0].inputs;
    assert.deepEqual(calculation.layers.map(({alias, source}) => [alias, source.itemId]), [["a", "july"], ["b", "june"]]);
    assert.deepEqual(calculation.grid, {kind: "match", alias: "b"});
    assert.equal(calculation.expression, "max(0, a - b) * (a >= 4e-2)");
    assert.deepEqual(submittedArea, {kind: "selectedArea", selectedBounds: h.context.viewportBounds});
});

test("Raster calculator keeps formula aliases and captures the chosen output grid", async t => {
    const doc = new SummaryControlDocument(), view = new ModelsView(doc);
    const h = fixture({discoverModels: async () => [calculator]}, view);
    t.after(() => h.controller.destroy());
    const second = {...raster, itemId: "canopy-2020", label: "Canopy cover 2020"};
    h.context.rasters.push(second);
    await h.controller.open();
    h.controller.chooseModel(calculator);
    const editor = view.setup.inputs.calculation;
    const change = (control, value, event = "change") => {
        control.value = value;
        control.dispatchEvent(new Event(event));
    };
    change(editor.rows.get("a").source, modelSourceKey(raster));
    editor.add.dispatchEvent(new Event("click"));
    change(editor.rows.get("b").source, modelSourceKey(second));
    change(editor.rows.get("b").method, "mean");
    change(editor.formula, "max(0, b - a)", "input");
    const capture = () => captureModelSubmission(h.controller.state.draft, "calculator-request").inputs.calculation;
    assert.deepEqual(capture().grid, {kind: "match", alias: "a"});
    assert.deepEqual(capture().layers.map(({alias, resampling}) => [alias, resampling]), [["a", "nearest"], ["b", "mean"]]);
    const lessThan = editor.root.querySelectorAll("button").find(button => button.textContent === "<");
    assert.equal(lessThan?.getAttribute("aria-label"), "Less than");
    change(editor.formula, "a < 25", "input");
    assert.equal(capture().expression, "a < 25");
    const normalizedDifference = "a/area_max(a) - b/area_max(b)";
    change(editor.formula, normalizedDifference, "input");
    assert.equal(capture().expression, normalizedDifference);
    const differenceOfRanges = "(area_max(a) - area_min(a)) - (area_max(b) - area_min(b))";
    change(editor.formula, differenceOfRanges, "input");
    assert.equal(capture().expression, differenceOfRanges);
    const standardized = "(a - area_mean(a)) / area_stdev(a) + area_sum(b) / area_count(b)";
    change(editor.formula, standardized, "input");
    assert.equal(capture().expression, standardized);
    for (const partial of ["a +", "max(a, )", "(a - b", "a - b)"]) {
        change(editor.formula, partial, "input");
        assert.equal(view.setup.run.disabled, true, partial);
        assert.equal(editor.formula.getAttribute("aria-invalid"), "true");
        assert.equal(editor.formula.value, partial);
    }
    change(editor.formula, standardized, "input");
    assert.equal(editor.formula.getAttribute("aria-invalid"), "false");
    change(editor.grid, "custom-grid");
    change(editor.crs, "EPSG:6933", "input");
    change(editor.cellWidth, "0", "input");
    assert.equal(editor.cellWidth.getAttribute("aria-invalid"), "true");
    assert.equal(view.setup.run.disabled, true);
    change(editor.cellWidth, "-30", "input");
    change(editor.grid, "a");
    assert.equal(view.setup.run.disabled, false);
    assert.equal(editor.cellWidth.disabled, true, "a hidden invalid number must not block native form submission");
    change(editor.grid, "custom-grid");
    assert.equal(editor.cellWidth.disabled, false);
    assert.equal(editor.cellWidth.value, "-30");
    assert.equal(view.setup.run.disabled, true);
    change(editor.cellWidth, "30", "input");
    change(editor.cellHeight, "60", "input");
    assert.deepEqual(capture().grid, {kind: "custom", crs: "EPSG:6933", pixelSize: [30, 60]});
    editor.rows.get("b").remove.dispatchEvent(new Event("click"));
    assert.match(editor.status.textContent, /unknown variable, b/);
    assert.equal(editor.formula.value, standardized);
    assert.equal(editor.formula.getAttribute("aria-invalid"), "true");
    assert.equal(view.setup.run.disabled, true);
    editor.add.dispatchEvent(new Event("click"));
    assert.deepEqual([...editor.rows.keys()], ["a", "c"]);
    change(editor.rows.get("c").source, modelSourceKey(second));
    change(editor.formula, "min(a, c)^2", "input");
    assert.equal(view.setup.run.disabled, false);
    const {fields, label, run} = view.setup;
    const names = fields.children.at(-2);
    assert.equal(fields.children.at(-1), run);
    assert.equal(names.contains(label), true);
    assert.equal(names.querySelector("label").textContent, "Run name");
    label.focus();
    for (const invalid of ["   ", "🌳".repeat(81)]) {
        change(label, invalid, "input");
        assert.equal(run.disabled, true);
        assert.equal(label.getAttribute("aria-invalid"), "true");
    }
    change(label, "🌳".repeat(80), "input");
    assert.equal(run.disabled, false);
    assert.equal(previewText(names.querySelector("code")), "raster_model-run_[date_time].tif");
    change(label, "  Café / biomass: 2021  ", "input");
    assert.equal(previewText(names.querySelector("code")), "raster_cafe-biomass-2021_[date_time].tif");
    names.querySelectorAll("button").find(button => button.textContent === "Use tool name").dispatchEvent(new Event("click"));
    assert.equal(label.value, "Raster calculator");
    assert.equal(doc.activeElement, label);
    change(label, " Sabah biomass gain ", "input");
    assert.match(previewText(names), /Calculated raster · Sabah biomass gain · \[date and time\]/);
    assert.equal(previewText(names.querySelector("code")), "raster_sabah-biomass-gain_[date_time].tif");
    await h.controller.submit();
    assert.equal(h.submitted[0].label, "Sabah biomass gain");
    assert.equal(h.submitted[0].inputs.calculation.expression, "min(a, c)^2");
    assert.deepEqual(h.submitted[0].inputs.calculation.layers.map(row => row.alias), ["a", "c"]);
    const saved = structuredClone(h.submitted[0].inputs.calculation);
    saved.layers[0].resampling = "overview";
    const handler = getModelInputHandler(calculator.inputs.calculation);
    const description = handler.describe(saved, calculator.inputs.calculation, {describeRaster: source => source.itemId});
    assert.match(description, /a = population \(Raster pyramid\)/);
    const lines = handler.describe(saved, calculator.inputs.calculation,
        {describeRaster: source => source.itemId, multiline: true}).split("\n");
    assert.equal(lines[0], saved.expression);
    assert.equal(lines[2], "a = population (Raster pyramid)");
    assert.match(lines[3], /^c = /);
    const restored = handler.createDraft(calculator.inputs.calculation, h.context);
    handler.restore(restored, saved);
    editor.render(restored);
    assert.equal(editor.rows.get("a").method.value, "overview");
    assert.deepEqual(handler.capture(restored), saved);
    saved.expression = "sum_available((a<=110.6),(c>=0.6213))";
    handler.restore(restored, saved);
    assert.deepEqual(handler.capture(restored), saved);
    const dates = ["01", "02"].map(month => ({collectionId: "weather", itemId: "rain", variable: "total",
        time: `2025-${month}-01T00:00:00Z`}));
    handler.refresh(restored, calculator.inputs.calculation, {rasters: dates});
    saved.layers.forEach((layer, index) => { layer.source = dates[index]; });
    handler.restore(restored, saved);
    assert.deepEqual(handler.capture(restored), saved);
});

for (const type of ["raster", "raster_formula"]) test(`${type} rechecks analysis when a key changes during setup`, async t => {
    const document = new SummaryControlDocument();
    const view = new ModelsView(document, {analysisControls: id => createAnalysisAccessControls(document, id,
        async () => { await permissions.refresh([item], async () => unlocked); h.controller.refreshMapLayers(); return null; },
        () => refresh())});
    const h = fixture({}, view);
    t.after(() => { h.controller.destroy(); h.jobs.destroy(); });
    const access = {analyze: "disabled", downloads: "disabled", allowed: {view: true, analyze: false}};
    const permissions = new CatalogAnalysisAccess();
    const item = {collection: raster.collectionId, id: raster.itemId, properties: {"eolab:license-access": access}};
    h.controller.getContext = () => ({...h.context, rasters: [{...raster, ...permissions.choice(item)}]});
    let finish;
    const refresh = async () => {
        const update = permissions.refresh([item], () => new Promise(resolve => { finish = resolve; }));
        h.controller.refreshMapLayers();
        await update;
        h.controller.refreshMapLayers();
    };
    h.controller.setActive(true);
    h.controller.chooseModel({...model, parameters: {}, inputs: {
        source: {type, label: "Input raster"}, area: {type: "explicit_area", label: "Analysis area"},
    }});
    const editor = view.setup.inputs.source;
    const control = type === "raster_formula" ? editor.rows.get("a").source : editor.source;
    const option = () => control.querySelectorAll("option").find(value => value.value === modelSourceKey(raster));
    assert.equal(control.value, "", "Do not suggest a restricted raster");
    assert.equal(option().disabled, true);
    assert.match(option().textContent, /Analysis disabled/);
    if (type === "raster_formula") {
        editor.find.click();
        assert.equal(editor.matches.children[0].disabled, true);
    }

    const grant = refresh();
    const unlocked = {properties: {"eolab:license-access": {...access, allowed: {view: true, analyze: true, downloads: false}}}};
    finish(unlocked);
    await grant;
    assert.equal(option().disabled, false);
    if (type === "raster_formula") assert.equal(editor.matches.children[0].disabled, false);
    control.value = modelSourceKey(raster);
    control.dispatchEvent(new Event("change"));
    assert.equal(view.setup.run.disabled, false);

    const previous = refresh();
    const late = finish;
    assert.equal(view.setup.run.disabled, true);
    const revoke = refresh();
    finish({properties: {"eolab:license-access": access}});
    await revoke;
    late(unlocked);
    await previous;
    assert.equal(option().disabled, true);
    if (type === "raster_formula") assert.equal(editor.matches.children[0].disabled, true);
    assert.equal(view.setup.run.disabled, true);
    assert.throws(() => captureModelSubmission(h.controller.state.draft, "revoked"));
    assert.equal(permissions.choice(item).analysisKeyRequired, undefined);
    const guarded = refresh();
    finish({properties: {"eolab:license-access": {...access, analyze: "key_required"}}});
    await guarded;
    assert.equal(permissions.choice(item).analysisKeyRequired, true);
    assert.equal(control.value, modelSourceKey(raster));
    if (type === "raster_formula") {
        const panel = editor.access.element.querySelector("details");
        assert.match(panel.querySelector("summary").textContent, /Enter analysis key/);
        editor.formula.value = "a * 2";
        editor.formula.dispatchEvent(new Event("input"));
        const field = panel.querySelector("textarea");
        field.value = "example";
        panel.open = true;
        field.focus();
        const renamed = {...raster, sourceName: raster.label, ...permissions.choice(item)};
        h.controller.getContext = () => ({...h.context, rasters: [{...renamed, label: "Valley"}, {...renamed, label: "Hill"}]});
        h.controller.refreshMapLayers();
        assert.equal(document.activeElement, field);
        assert.equal(panel.open, true);
        assert.equal(field.value, "example");
        assert.equal(panel.querySelector("summary").textContent, "Enter analysis key · Hill, Valley · Population");
        assert.equal(field.getAttribute("aria-label"), "Access key for Hill, Valley · Population");
        assert.equal(panel.querySelectorAll("p")[1].textContent, "Could you send me a catalog key to analyze “Population”?");
        assert.match(option().textContent, /^Hill, Valley · Population .*key/i);
        h.controller.getContext = () => ({...h.context, rasters: [{...raster, ...permissions.choice(item)}]});
        panel.querySelector("form").dispatchEvent(new Event("submit", {cancelable: true}));
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(field.value, "");
        assert.equal(editor.formula.value, "a * 2");
        assert.equal(editor.access.element.querySelector("details"), null);
        assert.match(editor.access.element.firstElementChild.textContent, /Analysis allowed/);
    } else {
        const restore = refresh();
        finish(unlocked);
        await restore;
    }
    assert.equal(view.setup.inputs.source, editor);
    assert.equal(control.value, modelSourceKey(raster));
    assert.equal(view.setup.run.disabled, false);
});

test("a restored raster rechecks analysis on all contributing datasets after their views are removed", async t => {
    const view = new ModelsView(new SummaryControlDocument());
    const h = fixture({}, view);
    t.after(() => { h.controller.destroy(); h.jobs.destroy(); });
    const permissions = new CatalogAnalysisAccess();
    const items = [{collection: "climate", id: "wind"}, {collection: "climate", id: "rain"}];
    const layer = {kind: "pinnedRaster", pinId: "f".repeat(32), visible: false, label: "Storms"};
    h.controller.getContext = () => ({...h.context, rasters: [{...layer, ...permissions.choice(null, items)}]});
    const reads = [];
    let restricted = true;
    const read = async item => {
        reads.push(item.id);
        const analyze = item.id === "wind" || !restricted;
        return {properties: {"eolab:license-access": {allowed: {view: true, analyze, downloads: false},
            analyze: analyze ? "public" : "key_required"}}};
    };
    const initial = permissions.checkNewItems(items, read);
    const otherView = [{...items[1]}];
    const concurrent = permissions.checkNewItems(otherView, read);
    assert.equal(permissions.choice(null, items).available, false);
    await Promise.all([initial, concurrent]);
    assert.equal(permissions.checkNewItems(items, read), null);
    assert.equal(permissions.choice(null, otherView).available, false);
    h.controller.setActive(true);
    h.controller.chooseModel(model);
    const control = view.setup.inputs.raster.source;
    const choice = () => control.querySelectorAll("option").find(value => value.value === modelSourceKey(layer));
    assert.equal(choice().disabled, true);
    assert.match(choice().textContent, /Access key required for analysis/);
    assert.deepEqual(reads, ["wind", "rain"]);
    restricted = false;
    await permissions.refresh(items, read);
    h.controller.refreshMapLayers();
    assert.equal(choice().disabled, false);
    control.value = modelSourceKey(layer);
    control.dispatchEvent(new Event("change"));
    assert.equal(view.setup.run.disabled, false);
    restricted = true;
    await permissions.refresh(items, read);
    h.controller.refreshMapLayers();
    assert.equal(view.setup.run.disabled, true);
    assert.throws(() => captureModelSubmission(h.controller.state.draft, "denied-input"), /Access key required/);
    restricted = false;
    await permissions.refresh(items, read);
    h.controller.refreshMapLayers();
    assert.equal(control.value, modelSourceKey(layer));
    assert.equal(view.setup.run.disabled, false);
    await permissions.refresh(items, async () => { throw new Error("Catalog unavailable"); });
    h.controller.refreshMapLayers();
    assert.equal(view.setup.run.disabled, true);
    assert.match(choice().textContent, /Analysis unavailable/);
    assert.equal(permissions.choice(null, items).analysisCheckFailed, true);
});

for (const type of ["raster", "raster_formula"]) test(`${type} observes deletion of a selected completed-run input`, async t => {
    const recipe = {...model, parameters: {}, inputs: {
        source: {type, label: "Input raster"}, area: {type: "explicit_area", label: "Analysis area"},
    }};
    const completed = job({status: "ready", expiresAt: "2099-01-01T00:00:00Z", artifacts: fileManifest()});
    const selected = runRasterLayer(completed);
    const deleted = {...completed, status: "deleted", updatedAt: "2098-01-01T00:00:00Z"};
    const reads = [], view = new ModelsView(new SummaryControlDocument());
    const h = fixture({
        listModelRuns: async () => ({jobs: [completed], nextCursor: null}),
        readJobStatuses: async ids => { reads.push(ids); return {jobs: [deleted], unavailableJobIds: []}; },
    }, view);
    t.after(() => { h.controller.destroy(); h.jobs.destroy(); });
    h.context.rasters.push(selected);
    h.controller.setActive(true);
    await h.controller.loadRuns();
    h.controller.chooseModel(recipe);
    const editor = view.setup.inputs.source;
    const control = type === "raster_formula" ? editor.rows.get("a").source : editor.source;
    assert.deepEqual(control.querySelectorAll("option").map(option => option.value), ["", modelSourceKey(raster), modelSourceKey(selected)]);
    const choose = source => { control.value = modelSourceKey(source); control.dispatchEvent(new Event("change")); };
    choose(selected);
    assert.equal(view.setup.run.disabled, false);
    choose(raster);
    assert.equal(h.jobs.tracked.has(completed.jobId), false, "available but unselected files need no observation");
    choose(selected);
    await h.jobs.refresh();
    assert.deepEqual(reads, [[completed.jobId]], "the observer must request this run's authoritative status");
    assert.equal(h.controller.runSnapshots.get(completed.jobId).status, "deleted");
    assert.equal(view.setup.run.disabled, true);
    assert.throws(() => captureModelSubmission(h.controller.state.draft, "deleted-input"), /unavailable|no longer available/);
    if (type === "raster_formula") {
        assert.match(editor.status.textContent, /Raster a is unavailable/);
        assert.equal(editor.formula.value, "a", "status refresh preserves the formula");
    }
});

const periodModel = {...model, id: "regional-period-statistic", parameters: {}, inputs: {
    weather: {type: "temporal_interval", label: "Dataset and period"},
    region: {type: "summary_area", label: "Analysis area"},
    statistic: {type: "temporal_reduction", label: "Statistic"},
}, steps: [{id: "calculate", operation: "another.period-implementation.v2", inputs: {
    precipitation: {value: {inputUnit: "kg m**-2 s**-1", outputUnit: "mm", factor: 1}},
}}]};
const temporalDataset = {collectionId: "eolab-temporal-datasets", itemId: "observations", label: "Weather observations"};
const temporalItem = {collection: temporalDataset.collectionId, id: temporalDataset.itemId, properties: {
    title: "Weather observations", "cube:variables": {
        temperature: {description: "Air temperature", unit: "K", "eolab:time_support": "instantaneous"},
        rain: {description: "Rainfall rate", unit: "mm/day", "eolab:time_support": "mean_rate"},
    },
}};
const temporalChoices = {months: ["2000-01", "2000-03"], month: "2000-01",
    times: ["2000-01-01T00:00:00Z", "2000-01-02T12:30:00Z"]};

/** Open a temporal draft through the real controller with controlled Catalog replies.
 * @param {Object} [overrides={}] Catalog or Processing API replacements.
 * @param {Object|null} [view=null] Optional real view for user-input and submission tests.
 * @return {Promise<Object>} Existing controller fixture with a loaded temporal source.
 */
async function periodFixture(overrides = {}, view = null) {
    const h = fixture({getCatalogItem: async () => structuredClone(temporalItem),
        loadTemporalTimes: async () => structuredClone(temporalChoices), ...overrides}, view);
    h.context.rasters = [];
    h.context.temporalDatasets = [temporalDataset, {...temporalDataset, itemId: "second-dataset"}];
    h.controller.chooseModel(periodModel);
    await h.controller.chooseTemporalDataset(modelSourceKey(temporalDataset));
    return h;
}

/** Edit one exact UTC boundary through its date and time controls.
 * @param {Object} controls Temporal model controls.
 * @param {"start"|"end"} boundary Boundary to edit.
 * @param {string} value Date and time without a timezone suffix.
 * @param {string} [event="input"] Event completing the edit.
 * @return {void}
 */
function editExactTime(controls, boundary, value, event = "input") {
    const [date, time] = value.split("T");
    controls.period[`${boundary}Date`].value = date;
    controls.period[`${boundary}Time`].value = time;
    controls.period[`${boundary}Time`].dispatchEvent(new Event(event));
}

test("calendar controls capture whole years, months and inclusive days as the existing UTC interval", async () => {
    const view = new ModelsView(new SummaryControlDocument());
    const h = await periodFixture({}, view), controls = view.setup.temporal, draft = h.controller.state.draft;
    await h.controller.chooseTemporalVariable("temperature");
    assert.equal(controls.period.periodMode.value, "month");
    controls.period.periodMode.value = "year"; controls.period.periodMode.dispatchEvent(new Event("change"));
    controls.period.selectedYear.value = "2000"; controls.period.selectedYear.dispatchEvent(new Event("input"));
    assert.deepEqual(captureModelSubmission(draft, "e".repeat(32)).inputs.weather,
        {collectionId: temporalDataset.collectionId, itemId: temporalDataset.itemId, variable: "temperature",
            startTime: "2000-01-01T00:00:00.000Z", endTime: "2001-01-01T00:00:00.000Z"});
    controls.period.periodMode.value = "month"; controls.period.periodMode.dispatchEvent(new Event("change"));
    for (const [month, start, end] of [
        ["2000-02", "2000-02-01T00:00:00.000Z", "2000-03-01T00:00:00.000Z"],
        ["2000-12", "2000-12-01T00:00:00.000Z", "2001-01-01T00:00:00.000Z"],
    ]) {
        controls.period.selectedYear.value = month.slice(0, 4); controls.period.selectedMonth.value = month.slice(5);
        controls.period.selectedMonth.dispatchEvent(new Event("input"));
        const request = captureModelSubmission(draft, "e".repeat(32), -420);
        assert.deepEqual(request.inputs.weather, {collectionId: temporalDataset.collectionId, itemId: temporalDataset.itemId,
            variable: "temperature", startTime: start, endTime: end});
    }
    controls.period.periodMode.value = "days"; controls.period.periodMode.dispatchEvent(new Event("change"));
    for (const [first, last, end] of [
        ["2000-02-29", "2000-02-29", "2000-03-01T00:00:00.000Z"],
        ["2024-03-10", "2024-03-11", "2024-03-12T00:00:00.000Z"],
    ]) {
        controls.period.firstDay.value = first; controls.period.lastDay.value = last;
        controls.period.lastDay.dispatchEvent(new Event("input"));
        const request = captureModelSubmission(draft, "e".repeat(32), -420);
        assert.equal(request.inputs.weather.startTime, `${first}T00:00:00.000Z`);
        assert.equal(request.inputs.weather.endTime, end);
    }
    const expected = captureModelSubmission(draft, "e".repeat(32)).inputs;
    controls.period.periodMode.value = "times"; controls.period.periodMode.dispatchEvent(new Event("change"));
    assert.equal(controls.period.startDate.value, "2024-03-10"); assert.equal(controls.period.startTime.value, "00:00");
    assert.equal(controls.period.endDate.value, "2024-03-12"); assert.equal(controls.period.endTime.value, "00:00");
    assert.deepEqual(captureModelSubmission(draft, "e".repeat(32)).inputs, expected);
    editExactTime(controls, "start", "2024-03-10T12:30");
    editExactTime(controls, "end", "2024-03-11T05:15");
    controls.period.periodMode.value = "days"; controls.period.periodMode.dispatchEvent(new Event("change"));
    assert.equal(controls.period.firstDay.value, "2024-03-10"); assert.equal(controls.period.lastDay.value, "2024-03-11");
    assert.deepEqual(captureModelSubmission(draft, "e".repeat(32)).inputs, expected);
    assert.equal(h.submitted.length, 0);
    await h.controller.submit();
    assert.deepEqual(h.submitted[0].inputs, expected);
    h.controller.destroy();
});

test("typed years and ISO dates keep partial edits and reject invalid calendar days before submission", async () => {
    const view = new ModelsView(new SummaryControlDocument());
    const h = await periodFixture({}, view), period = view.setup.temporal.period, draft = h.controller.state.draft;
    await h.controller.chooseTemporalVariable("temperature");
    period.periodMode.value = "year"; period.periodMode.dispatchEvent(new Event("change"));
    period.selectedYear.focus(); period.selectedYear.value = "20"; period.selectedYear.dispatchEvent(new Event("input"));
    view.render(h.controller.state);
    assert.equal(period.selectedYear.value, "20"); assert.equal(draft.temporal.startTime, "");
    assert.match(period.selectedYear.validationMessage, /four-digit year/); assert.equal(view.setup.run.disabled, true);
    period.selectedYear.value = "2000"; period.selectedYear.dispatchEvent(new Event("input"));
    assert.equal(period.selectedYear.validationMessage, ""); assert.equal(view.setup.run.disabled, false);
    period.periodMode.value = "days"; period.periodMode.dispatchEvent(new Event("change"));
    period.firstDay.focus();
    for (const value of ["2000-0", "2000-02-31", "1900-02-29", "01/02/2000"]) {
        period.firstDay.value = value; period.firstDay.dispatchEvent(new Event("input"));
        view.render(h.controller.state);
        assert.equal(period.firstDay.value, value); assert.equal(view.document.activeElement, period.firstDay);
        assert.equal(draft.temporal.startTime, ""); assert.equal(view.setup.run.disabled, true);
        assert.match(period.firstDay.validationMessage, /valid date as YYYY-MM-DD/);
    }
    period.firstDay.value = "2000-02-29"; period.firstDay.dispatchEvent(new Event("input"));
    assert.equal(draft.temporal.startTime, "2000-02-29T00:00"); assert.equal(period.firstDay.validationMessage, "");
    assert.equal(view.setup.run.disabled, false);
    period.lastDayPicker.value = "2000-03-01"; period.lastDayPicker.dispatchEvent(new Event("change"));
    assert.equal(period.lastDay.value, "2000-03-01"); assert.equal(draft.temporal.endTime, "2000-03-02T00:00");
    assert.equal(period.lastDayPicker.getAttribute("aria-label"), "Choose last day (included) from calendar");
    period.periodMode.value = "times"; period.periodMode.dispatchEvent(new Event("change"));
    period.endDate.focus(); period.endDate.value = "2000-02-31"; period.endDate.dispatchEvent(new Event("input"));
    assert.equal(draft.temporal.endTime, ""); assert.equal(period.endDate.value, "2000-02-31");
    assert.equal(view.setup.run.disabled, true);
    period.endDatePicker.value = "2000-03-31"; period.endDatePicker.dispatchEvent(new Event("change"));
    assert.equal(draft.temporal.endTime, "2000-03-31T00:00"); assert.equal(view.setup.run.disabled, false);
    assert.equal(h.submitted.length, 0);
    h.controller.destroy();
});

test("month year edits preserve June through incomplete input, blur and final submission", async t => {
    const view = new ModelsView(new SummaryControlDocument());
    const h = await periodFixture({}, view), period = view.setup.temporal.period;
    t.after(() => h.controller.destroy());
    await h.controller.chooseTemporalVariable("temperature");
    period.selectedYear.value = "2020"; period.selectedMonth.value = "06";
    period.selectedMonth.dispatchEvent(new Event("input"));
    for (const value of ["", "2", "20", "202", "0000"]) {
        period.selectedYear.focus(); period.selectedYear.value = value;
        period.selectedYear.dispatchEvent(new Event("input"));
        assert.equal(view.document.activeElement, period.selectedYear);
        period.selectedMonth.focus(); period.selectedYear.dispatchEvent(new Event("blur"));
        h.controller.render();
        assert.equal(period.selectedYear.value, value);
        assert.equal(period.selectedMonth.value, "06");
        assert.equal(period.selectedYear.getAttribute("aria-invalid"), String(Boolean(value)));
        assert.equal(view.setup.run.disabled, true);
        await h.controller.submit();
        assert.equal(h.submitted.length, 0);
    }
    period.selectedYear.focus(); period.selectedYear.value = "2021";
    period.selectedYear.dispatchEvent(new Event("input"));
    assert.equal(period.selectedMonth.value, "06");
    assert.equal(period.selectedYear.validationMessage, "");
    assert.equal(view.setup.run.disabled, false);
    await h.controller.submit();
    assert.deepEqual(h.submitted[0].inputs.weather, {collectionId: temporalDataset.collectionId,
        itemId: temporalDataset.itemId, variable: "temperature", startTime: "2021-06-01T00:00:00.000Z",
        endTime: "2021-07-01T00:00:00.000Z"});
});

test("exact date edits retain both times and accept explicit calendar, preset and restored periods", async t => {
    const view = new ModelsView(new SummaryControlDocument());
    const h = await periodFixture({}, view), controls = view.setup.temporal, period = controls.period;
    t.after(() => h.controller.destroy());
    await h.controller.chooseTemporalVariable("temperature");
    period.periodMode.value = "times"; period.periodMode.dispatchEvent(new Event("change"));
    editExactTime(controls, "start", "2020-06-01T13:45");
    editExactTime(controls, "end", "2020-07-01T18:15");
    for (const boundary of ["start", "end"]) {
        const input = period[boundary + "Date"], time = period[boundary + "Time"];
        const expectedTime = time.value, replacement = boundary === "start" ? "2020-06-02" : "2020-07-02";
        for (const value of ["2020-02-31", "", ...Array.from(replacement, (_, index) => replacement.slice(0, index + 1))]) {
            input.focus(); input.value = value; input.dispatchEvent(new Event("input"));
            assert.equal(view.document.activeElement, input);
            time.focus(); input.dispatchEvent(new Event("blur")); h.controller.render();
            assert.equal(input.value, value); assert.equal(time.value, expectedTime);
            if (value !== replacement) {
                assert.equal(view.setup.run.disabled, true);
                assert.equal(input.getAttribute("aria-invalid"), String(Boolean(value)));
                await h.controller.submit(); assert.equal(h.submitted.length, 0);
            }
        }
    }
    const expected = captureModelSubmission(h.controller.state.draft, "e".repeat(32));
    assert.equal(expected.inputs.weather.startTime, "2020-06-02T13:45:00.000Z");
    assert.equal(expected.inputs.weather.endTime, "2020-07-02T18:15:00.000Z");
    period.startDatePicker.value = "2020-06-03"; period.startDatePicker.dispatchEvent(new Event("change"));
    assert.equal(period.startDate.value, "2020-06-03"); assert.equal(period.startTime.value, "13:45");
    period.startTime.focus(); period.startTime.value = ""; period.startTime.dispatchEvent(new Event("input"));
    h.controller.render();
    assert.equal(period.startDate.value, "2020-06-03"); assert.equal(view.setup.run.disabled, true);
    period.startTime.value = "14:45"; period.startTime.dispatchEvent(new Event("input"));
    period.startDate.focus(); period.startDate.value = "2020-"; period.startDate.dispatchEvent(new Event("input"));
    h.controller.editDraft({temporal: {...h.controller.state.draft.temporal,
        startTime: "2020-06-04T12:30", endTime: "2020-07-04T16:20"}});
    assert.equal(period.startDate.value, "2020-06-04"); assert.equal(period.startTime.value, "12:30");
    assert.equal(period.endDate.value, "2020-07-04"); assert.equal(period.endTime.value, "16:20");
    assert.equal(period.startDate.validationMessage, ""); assert.equal(view.setup.run.disabled, false);
    period.periodMode.value = "month"; period.periodMode.dispatchEvent(new Event("change"));
    assert.equal(period.selectedMonth.value, "06");
    assert.equal(period.selectedYear.value, "2020");
    period.selectedYear.focus(); period.selectedYear.value = "2"; period.selectedYear.dispatchEvent(new Event("input"));
    controls.useMonth.dispatchEvent(new Event("click"));
    assert.equal(period.selectedYear.value, "2000"); assert.equal(period.selectedMonth.value, "01");
    assert.equal(period.selectedYear.validationMessage, ""); assert.equal(view.setup.run.disabled, false);
    h.controller.state.library = [periodModel];
    h.controller.state.invocation = {...expected, model: periodModel};
    await h.controller.duplicateRun();
    const restored = view.setup.temporal.period;
    assert.equal(restored.periodMode.value, "times");
    assert.equal(restored.startDate.value, "2020-06-02"); assert.equal(restored.startTime.value, "13:45:00.000");
    assert.equal(restored.endDate.value, "2020-07-02"); assert.equal(restored.endTime.value, "18:15:00.000");
    await h.controller.submit(); assert.deepEqual(h.submitted[0].inputs, expected.inputs);
});

test("temporal setup captures typed inputs in UTC without raster publication or automatic jobs", async () => {
    const h = await periodFixture(), draft = h.controller.state.draft;
    assert.equal(draft.inputs.raster, undefined);
    assert.equal(draft.temporal.variable, "");
    await h.controller.chooseTemporalVariable("temperature");
    h.handlers.onTemporalEdit({periodMode: "times", startTime: "2000-01-01T00:00", endTime: "2000-01-02T13:00"});
    h.controller.editDraft({reduction: {reducer: "percentile", percentile: 95}});
    assert.equal(h.submitted.length, 0);
    const request = captureModelSubmission(draft, "e".repeat(32), -420);
    assert.deepEqual(request.inputs.weather, {collectionId: temporalDataset.collectionId, itemId: temporalDataset.itemId,
        variable: "temperature", startTime: "2000-01-01T00:00:00.000Z", endTime: "2000-01-02T13:00:00.000Z"});
    assert.deepEqual(request.inputs.statistic, {reducer: "percentile", percentile: 95});
    assert.deepEqual(request.inputs.region, area);
    await h.controller.submit();
    assert.equal(h.submitted.length, 1);
    h.context.temporalDatasets[0] = {...temporalDataset, time: "2000-03-01T00:00:00Z", variable: "rain", visible: false};
    h.controller.refreshMapLayers();
    assert.deepEqual(h.submitted[0].inputs, request.inputs);
    h.controller.destroy();
});

test("refresh and map changes preserve the analysis interval; Use this month replaces it explicitly", async () => {
    let item = structuredClone(temporalItem), dates = structuredClone(temporalChoices);
    const view = new ModelsView(new SummaryControlDocument());
    const h = await periodFixture({getCatalogItem: async () => structuredClone(item), loadTemporalTimes: async () => structuredClone(dates)}, view);
    await h.controller.chooseTemporalVariable("temperature");
    const draft = h.controller.state.draft;
    const controls = view.setup.temporal;
    const names = () => controls.dataset.children.slice(1).map(option => option.textContent);
    assert.deepEqual(names(), ["Weather observations (1)", "Weather observations (2)"]);
    h.context.temporalDatasets[0] = {...temporalDataset, mapNames: ["Upland, west", "Ridge", "Ridge"]};
    h.context.temporalDatasets[1].mapNames = ["Meadow"];
    h.context.temporalDatasets.reverse();
    h.controller.refreshMapLayers();
    await h.controller.loadTemporalDates(undefined, true);
    assert.deepEqual(names(), ["Meadow · Weather observations", "Ridge, “Upland, west” · Weather observations"]);
    assert.equal(controls.dataset.value, modelSourceKey(temporalDataset));
    h.context.temporalDatasets.reverse();
    h.context.temporalDatasets[1] = {...h.context.temporalDatasets[1], available: false, analysisRestriction: "Access key required for analysis"};
    h.controller.refreshMapLayers();
    assert.equal(controls.dataset.children[2].disabled, true);
    assert.match(controls.dataset.children[2].textContent, /Access key required for analysis/);
    controls.period.periodMode.value = "times";
    controls.period.periodMode.dispatchEvent(new Event("change"));
    editExactTime(controls, "start", "2000-01-01T01:15");
    editExactTime(controls, "end", "2000-03-04T20:00");
    dates = {months: ["2000-03"], month: "2000-03", times: ["2000-03-12T00:00:00Z"]};
    h.context.temporalDatasets[0] = {...temporalDataset, variable: "rain", visible: false};
    h.controller.refreshMapLayers();
    await h.controller.loadTemporalDates(undefined, true);
    assert.equal(draft.temporal.variable, "temperature");
    assert.equal(draft.temporal.startTime, "2000-01-01T01:15");
    assert.equal(draft.temporal.endTime, "2000-03-04T20:00");
    h.controller.useTemporalMonth();
    assert.equal(draft.temporal.startTime, "2000-03-01T00:00");
    assert.equal(draft.temporal.endTime, "2000-04-01T00:00");
    assert.equal(draft.temporal.periodMode, "month");
    assert.equal(h.submitted.length, 0);
    const end = "2025-01-01T00:00:00.000Z";
    item.properties["eolab:time_labels"] = "calendar_year";
    dates = {months: ["2024-12"], month: "2024-12", times: [end]};
    await h.controller.loadTemporalDates(undefined, true);
    assert.equal(controls.coverage.textContent, "1 observation · 2024");
    assert.equal(controls.useMonth.textContent, "Use this period");
    controls.useMonth.dispatchEvent(new Event("click"));
    assert.equal(draft.temporal.periodMode, "year");
    let weather = captureModelSubmission(draft, "e".repeat(32)).inputs.weather;
    assert.equal(weather.startTime, "2024-01-01T00:00:00.000Z");
    assert.equal(weather.endTime, end);
    item.properties["eolab:time_labels"] = "explicit";
    dates.interval_starts = {[end]: "2024-10-12T06:30:07.000Z"};
    await h.controller.loadTemporalDates(undefined, true);
    h.controller.useTemporalMonth();
    weather = captureModelSubmission(draft, "e".repeat(32)).inputs.weather;
    assert.equal(weather.startTime, dates.interval_starts[end]);
    assert.equal(weather.endTime, end);
    Object.assign(item.properties["cube:variables"].temperature, {unit: "kg m**-2 s**-1", "eolab:time_support": "mean_rate"});
    await h.controller.loadTemporalDates(undefined, true);
    controls.statistic.value = "precipitation_total"; controls.statistic.dispatchEvent(new Event("change"));
    assert.equal(view.setup.run.disabled, false);
    assert.equal(controls.useMonth.disabled, true);
    assert.match(controls.availabilityHelp.textContent, /whole UTC hours/);
    dates.interval_starts[end] = "2024-10-12T06:00:00.000Z";
    await h.controller.loadTemporalDates(undefined, true);
    assert.equal(controls.useMonth.disabled, false);
    controls.useMonth.dispatchEvent(new Event("click"));
    assert.equal(view.setup.run.disabled, false);
    delete item.properties["cube:variables"].temperature;
    await h.controller.loadTemporalDates(undefined, true);
    assert.equal(draft.temporal.variable, "temperature");
    assert.throws(() => captureModelSubmission(draft, "e".repeat(32)), /Choose a variable/);
    h.context.temporalDatasets = [];
    h.controller.refreshMapLayers();
    assert.equal(draft.temporal.item, null);
    assert.throws(() => captureModelSubmission(draft, "e".repeat(32)), /Add a temporal dataset from Catalog/);
    h.controller.destroy();
});

test("availability replies preserve typed dates and cannot change a later model draft", async () => {
    const h = await periodFixture();
    await h.controller.chooseTemporalVariable("temperature");
    let finishDates;
    h.api.loadTemporalTimes = () => new Promise(resolve => { finishDates = resolve; });
    const pending = h.controller.loadTemporalDates("2000-03");
    h.handlers.onTemporalEdit({periodMode: "times", startTime: "2000-03-01T00:00", endTime: "2000-03-15T00:00"});
    finishDates(temporalChoices); await pending;
    assert.equal(h.controller.state.draft.temporal.loading, false);
    assert.equal(h.controller.state.draft.temporal.endTime, "2000-03-15T00:00");
    const obsolete = h.controller.loadTemporalDates();
    h.controller.chooseModel(model);
    finishDates(temporalChoices); await obsolete;
    assert.equal(h.controller.state.draft.temporal, null);
    assert.equal(h.controller.state.draft.model.id, model.id);
    h.controller.destroy();
});

test("failed dataset and date requests retry the same month without changing the analysis period", async t => {
    const view = new ModelsView(new SummaryControlDocument());
    const h = await periodFixture({getCatalogItem: async () => { throw new Error("Offline"); }}, view);
    t.after(() => h.controller.destroy());
    const controls = view.setup.temporal;
    assert.equal(controls.retryDataset.hidden, false);
    assert.equal(controls.retryDates.hidden, true);
    h.api.getCatalogItem = async () => structuredClone(temporalItem);
    controls.retryDataset.click();
    await new Promise(setImmediate);
    assert.equal(controls.retryDataset.hidden, true);
    await h.controller.chooseTemporalVariable("temperature");
    controls.period.periodMode.value = "times";
    controls.period.periodMode.dispatchEvent(new Event("change"));
    editExactTime(controls, "start", "2000-01-15T01:00");
    editExactTime(controls, "end", "2000-01-17T12:00");
    const {startTime, endTime} = h.controller.state.draft.temporal;
    const months = [];
    h.api.loadTemporalTimes = async (_item, _variable, month) => {
        months.push(month);
        if (months.length === 1) throw new Error("Offline");
        return {...temporalChoices, month, times: ["2000-03-03T12:00:00Z"]};
    };
    await h.controller.loadTemporalDates("2000-03");
    assert.equal(controls.retryDates.hidden, false);
    controls.retryDates.click();
    assert.equal(controls.retryDates.hidden, true);
    await new Promise(setImmediate);
    assert.deepEqual(months, ["2000-03", "2000-03"]);
    assert.equal(controls.month.value, "2000-03");
    assert.equal(controls.retryDates.hidden, true);
    assert.equal(h.controller.state.draft.temporal.startTime, startTime);
    assert.equal(h.controller.state.draft.temporal.endTime, endTime);
    assert.equal(h.submitted.length, 0);
});

test("period maps accept ordinary statistics for every observation type and date guidance does not authorize work", async () => {
    const item = structuredClone(temporalItem);
    item.properties["cube:variables"].energy = {description: "Stored energy", unit: "J m-2", "eolab:time_support": "accumulation"};
    const view = new ModelsView(new SummaryControlDocument());
    const h = await periodFixture({getCatalogItem: async () => structuredClone(item)}, view), draft = h.controller.state.draft;
    const controls = view.setup.temporal, statistics = ["mean", "sum", "min", "max", "median", "percentile", "stdev"];
    controls.period.periodMode.value = "times"; controls.period.periodMode.dispatchEvent(new Event("change"));
    editExactTime(controls, "start", "2000-01-01T00:10");
    editExactTime(controls, "end", "2000-02-01T00:20");
    for (const variable of ["temperature", "rain", "energy"]) {
        await h.controller.chooseTemporalVariable(variable);
        assert.deepEqual(controls.statistic.children.map(option => option.value), statistics);
        for (const reducer of statistics) {
            controls.statistic.value = reducer; controls.statistic.dispatchEvent(new Event("change"));
            const request = captureModelSubmission(draft, "e".repeat(32));
            assert.equal(request.inputs.weather.variable, variable);
            assert.equal(request.inputs.weather.startTime, "2000-01-01T00:10:00.000Z");
            assert.equal(request.inputs.weather.endTime, "2000-02-01T00:20:00.000Z");
            assert.deepEqual(request.inputs.statistic, reducer === "percentile" ? {reducer, percentile: 90} : {reducer});
        }
    }
    h.api.loadTemporalTimes = async () => { throw new Error("Offline"); };
    await h.controller.chooseTemporalVariable("temperature");
    assert.match(draft.temporal.datesError, /You can still enter a period/);
    assert.doesNotThrow(() => captureModelSubmission(draft, "e".repeat(32)));
    editExactTime(controls, "end", "2000-01-01T00:10");
    assert.throws(() => captureModelSubmission(draft, "e".repeat(32)), /end must be later/);
    editExactTime(controls, "end", "2000-02-01T00:00");
    h.controller.editDraft({reduction: {reducer: "percentile", percentile: 101}});
    assert.throws(() => captureModelSubmission(draft, "e".repeat(32)), /percentile from 0 to 100/);
    h.controller.editDraft({reduction: {reducer: "mean", percentile: 101}});
    assert.deepEqual(captureModelSubmission(draft, "e".repeat(32)).inputs.statistic, {reducer: "mean"});
    h.controller.destroy();
});

test("copying a temporal run preserves its original period, statistic and fixed area", async () => {
    const h = await periodFixture();
    const saved = {model: periodModel, label: "Original period", parameters: {}, inputs: {
        weather: {collectionId: temporalDataset.collectionId, itemId: temporalDataset.itemId, variable: "temperature",
            startTime: "2000-01-01T00:00:00Z", endTime: "2000-01-03T00:00:00Z"},
        statistic: {reducer: "percentile", percentile: 75}, region: area,
    }};
    h.controller.state.library = [periodModel]; h.controller.state.invocation = saved;
    await h.controller.duplicateRun();
    const draft = h.controller.state.draft;
    assert.equal(draft.inputs.region.areaMode, "captured");
    assert.equal(draft.temporal.periodMode, "times");
    h.context.area = {kind: "wholeRaster"};
    h.controller.refreshMapArea();
    const request = captureModelSubmission(draft, "e".repeat(32));
    assert.equal(request.inputs.weather.endTime, "2000-01-03T00:00:00.000Z");
    assert.deepEqual(request.inputs.statistic, saved.inputs.statistic);
    assert.deepEqual(request.inputs.region, area);
    assert.equal(h.submitted.length, 0);
    h.controller.destroy();
});

test("only selecting Precipitation total rounds UTC hours and submits those dates without changing the area", async () => {
    const item = structuredClone(temporalItem);
    item.properties["cube:variables"].water_flux = {description: "Precipitation rate", unit: "kg m**-2 s**-1", "eolab:time_support": "mean_rate"};
    const doc = new SummaryControlDocument(), view = new ModelsView(doc);
    const h = await periodFixture({getCatalogItem: async () => structuredClone(item)}, view);
    const draft = h.controller.state.draft, controls = view.setup.temporal;
    controls.period.periodMode.value = "times"; controls.period.periodMode.dispatchEvent(new Event("change"));
    await h.controller.chooseTemporalVariable("temperature");
    editExactTime(controls, "start", "2000-01-31T23:30");
    editExactTime(controls, "end", "2000-02-01T01:10");
    controls.period.startTime.focus();
    await h.controller.chooseTemporalVariable("water_flux");
    assert.equal(draft.reduction.reducer, "mean");
    assert.equal(draft.temporal.startTime, "2000-01-31T23:30");
    assert.equal(draft.temporal.endTime, "2000-02-01T01:10");
    assert.doesNotThrow(() => captureModelSubmission(draft, "e".repeat(32)));
    assert.deepEqual(controls.statistic.children.map(option => option.value),
        ["mean", "sum", "min", "max", "median", "percentile", "stdev", "precipitation_total"]);
    controls.statistic.value = "precipitation_total"; controls.statistic.dispatchEvent(new Event("change"));
    assert.equal(controls.period.startDate.value, "2000-02-01");
    assert.equal(controls.period.startTime.value, "00:00");
    assert.equal(controls.period.endTime.value, "01:00");
    assert.equal(draft.reduction.reducer, "precipitation_total");
    editExactTime(controls, "start", "2000-02-01T00:10");
    assert.throws(() => captureModelSubmission(draft, "e".repeat(32)), /whole UTC hours/);
    await h.controller.loadTemporalDates(undefined, true);
    assert.equal(controls.period.startTime.value, "00:10");
    assert.equal(draft.temporal.startTime, "2000-02-01T00:10");
    controls.period.startTime.dispatchEvent(new Event("blur"));
    assert.equal(controls.period.startTime.value, "00:00");
    assert.equal(draft.temporal.startTime, `${controls.period.startDate.value}T${controls.period.startTime.value}`);
    controls.period.endTime.focus(); editExactTime(controls, "end", "2000-02-01T00:20");
    controls.period.endTime.dispatchEvent(new Event("blur"));
    assert.equal(controls.period.endTime.value, "00:00");
    assert.match(controls.status.textContent, /end must be later/);
    assert.equal(view.setup.run.disabled, true);
    assert.throws(() => captureModelSubmission(draft, "e".repeat(32)), /end must be later/);
    editExactTime(controls, "end", "2000-02-01T00:30");
    controls.period.endTime.dispatchEvent(new Event("change"));
    assert.equal(controls.period.endTime.value, "01:00");
    assert.equal(view.setup.run.disabled, false);
    controls.statistic.value = "mean"; controls.statistic.dispatchEvent(new Event("change"));
    assert.equal(draft.reduction.reducer, "mean");
    editExactTime(controls, "start", "2000-02-01T00:10");
    controls.period.startTime.dispatchEvent(new Event("change")); controls.period.startTime.dispatchEvent(new Event("blur"));
    assert.equal(draft.temporal.startTime, "2000-02-01T00:10");
    assert.deepEqual(captureModelSubmission(draft, "e".repeat(32)).inputs.statistic, {reducer: "mean"});
    controls.statistic.value = "precipitation_total"; controls.statistic.dispatchEvent(new Event("change"));
    const expected = captureModelSubmission(draft, "e".repeat(32));
    assert.equal(expected.inputs.weather.startTime, `${controls.period.startDate.value}T${controls.period.startTime.value}:00.000Z`);
    assert.equal(expected.inputs.weather.endTime, `${controls.period.endDate.value}T${controls.period.endTime.value}:00.000Z`);
    assert.equal(h.submitted.length, 0);
    await h.controller.submit();
    assert.deepEqual(h.submitted[0].inputs, expected.inputs);
    assert.deepEqual(h.submitted[0].inputs.region, area);
    h.controller.destroy();
});

test("partial precipitation dates retain companion hours and round only completed edits", async t => {
    const item = structuredClone(temporalItem);
    item.properties["cube:variables"].water_flux = {description: "Precipitation rate", unit: "kg m**-2 s**-1", "eolab:time_support": "mean_rate"};
    const view = new ModelsView(new SummaryControlDocument());
    const h = await periodFixture({getCatalogItem: async () => item}, view), controls = view.setup.temporal, period = controls.period;
    t.after(() => h.controller.destroy());
    await h.controller.chooseTemporalVariable("water_flux");
    period.periodMode.value = "times"; period.periodMode.dispatchEvent(new Event("change"));
    editExactTime(controls, "start", "2020-06-01T13:45"); editExactTime(controls, "end", "2020-07-01T18:15");
    controls.statistic.value = "precipitation_total"; controls.statistic.dispatchEvent(new Event("change"));
    assert.equal(period.startTime.value, "14:00"); assert.equal(period.endTime.value, "18:00");
    period.startDate.focus(); period.startDate.value = "2020-06-"; period.startDate.dispatchEvent(new Event("input"));
    period.startTime.focus(); period.startDate.dispatchEvent(new Event("blur")); h.controller.render();
    assert.equal(period.startDate.value, "2020-06-"); assert.equal(period.startTime.value, "14:00");
    assert.equal(view.setup.run.disabled, true);
    period.startDate.value = "2020-06-02"; period.startDate.dispatchEvent(new Event("input"));
    period.startTime.value = "13:45"; period.startTime.dispatchEvent(new Event("input"));
    assert.equal(view.setup.run.disabled, true, "unfinished rounding cannot submit fractional precipitation hours");
    period.startTime.dispatchEvent(new Event("blur"));
    assert.equal(period.startTime.value, "14:00"); assert.equal(view.setup.run.disabled, false);
    await h.controller.submit();
    assert.equal(h.submitted[0].inputs.weather.startTime, "2020-06-02T14:00:00.000Z");
    assert.equal(h.submitted[0].inputs.weather.endTime, "2020-07-01T18:00:00.000Z");
});

test("a sole precipitation variable defaults to Mean and copied totals preserve their exact period and area", async () => {
    const item = structuredClone(temporalItem);
    item.properties["cube:variables"] = {water_flux: {description: "Precipitation rate", unit: "kg m**-2 s**-1", "eolab:time_support": "mean_rate"}};
    const h = await periodFixture({getCatalogItem: async () => structuredClone(item)});
    assert.equal(h.controller.state.draft.temporal.variable, "water_flux");
    assert.equal(h.controller.state.draft.reduction.reducer, "mean");
    const saved = {model: periodModel, label: "Rainfall", parameters: {}, inputs: {
        weather: {collectionId: temporalDataset.collectionId, itemId: temporalDataset.itemId, variable: "water_flux",
            startTime: "2000-01-31T23:00:00.000Z", endTime: "2000-02-01T01:00:00.000Z"},
        statistic: {reducer: "precipitation_total"}, region: area,
    }};
    h.controller.state.library = [periodModel]; h.controller.state.invocation = saved;
    await h.controller.duplicateRun();
    h.context.area = {kind: "wholeRaster"}; h.controller.refreshMapArea();
    await h.controller.loadTemporalDates(undefined, true);
    const request = captureModelSubmission(h.controller.state.draft, "e".repeat(32));
    assert.deepEqual(request.inputs, saved.inputs);
    assert.equal(h.controller.state.draft.inputs.region.areaMode, "captured");
    assert.equal(h.submitted.length, 0);
    h.controller.destroy();
});

test("recipe units add a precipitation total without restricting ordinary statistics or adding conversion settings to requests", async () => {
    const recipe = structuredClone(periodModel);
    recipe.steps[0].inputs.precipitation.value = {inputUnit: "mm/hour", outputUnit: "cm", factor: 1 / 36000};
    const item = structuredClone(temporalItem);
    item.properties["cube:variables"].rain.unit = "mm/hour";
    item.properties["cube:variables"].water_flux = {description: "Another precipitation rate", unit: "kg m**-2 s**-1", "eolab:time_support": "mean_rate"};
    const doc = new SummaryControlDocument(), view = new ModelsView(doc);
    const h = fixture({getCatalogItem: async () => structuredClone(item),
        loadTemporalTimes: async () => structuredClone(temporalChoices)}, view);
    h.context.temporalDatasets = [temporalDataset, {...temporalDataset, itemId: "second-dataset"}];
    h.controller.chooseModel(recipe);
    await h.controller.chooseTemporalDataset(modelSourceKey(temporalDataset));
    const controls = view.setup.temporal;
    controls.period.periodMode.value = "times"; controls.period.periodMode.dispatchEvent(new Event("change"));
    await h.controller.chooseTemporalVariable("water_flux");
    assert.deepEqual(controls.statistic.children.map(option => option.value), ["mean", "sum", "min", "max", "median", "percentile", "stdev"]);
    await h.controller.chooseTemporalVariable("rain");
    assert.equal(controls.variable.children.find(option => option.value === "rain").disabled, false);
    assert.equal(controls.variable.children.find(option => option.value === "water_flux").disabled, false);
    assert.equal(controls.statistic.children.at(-1).textContent, "Total precipitation (cm)");
    controls.statistic.value = "precipitation_total"; controls.statistic.dispatchEvent(new Event("change"));
    assert.match(controls.reductionHelp.textContent, /rate in mm\/hour.*converted to cm/);
    editExactTime(controls, "start", "2000-01-01T00:10", "change");
    editExactTime(controls, "end", "2000-01-01T02:30", "change");
    await h.controller.submit();
    assert.deepEqual(h.submitted[0].inputs, {weather: {collectionId: temporalDataset.collectionId, itemId: temporalDataset.itemId,
        variable: "rain", startTime: "2000-01-01T00:00:00.000Z", endTime: "2000-01-01T03:00:00.000Z"},
        region: area, statistic: {reducer: "precipitation_total"}});
    assert.deepEqual(h.submitted[0].parameters, {});
    h.controller.destroy();
});

test("area-series controls accept every observation type and capture scalar statistics without rounding dates", async () => {
    const item = structuredClone(temporalItem);
    item.properties["cube:variables"].energy = {description: "Stored energy", unit: "J m-2", "eolab:time_support": "accumulation"};
    const view = new ModelsView(new SummaryControlDocument());
    const h = fixture({discoverModels: async () => [model, seriesModel],
        getCatalogItem: async () => structuredClone(item), loadTemporalTimes: async () => structuredClone(temporalChoices)}, view);
    h.context.rasters = [];
    h.context.temporalDatasets = [temporalDataset, {...temporalDataset, itemId: "second-dataset"}];
    await h.controller.loadLibrary();
    h.controller.chooseModel(h.controller.state.library.find(recipe => recipe.id === seriesModel.id));
    await h.controller.chooseTemporalDataset(modelSourceKey(temporalDataset));
    const controls = view.setup.temporal, draft = h.controller.state.draft;
    controls.period.periodMode.value = "times"; controls.period.periodMode.dispatchEvent(new Event("change"));
    editExactTime(controls, "start", "2000-01-31T23:30:15.250");
    editExactTime(controls, "end", "2000-02-01T01:10:22.500");
    for (const variable of ["temperature", "rain", "energy"]) {
        await h.controller.chooseTemporalVariable(variable);
        assert.equal(controls.variable.children.find(option => option.value === variable).disabled, false);
        assert.deepEqual(controls.statistic.children.map(option => option.value), ["mean", "sum", "min", "max", "stdev", "count"]);
        for (const input of [controls.period.startTime, controls.period.endTime]) {
            input.dispatchEvent(new Event("change")); input.dispatchEvent(new Event("blur"));
        }
        for (const statistic of ["mean", "sum", "min", "max", "stdev", "count"]) {
            controls.statistic.value = statistic; controls.statistic.dispatchEvent(new Event("change"));
            const request = captureModelSubmission(draft, "e".repeat(32));
            assert.equal(request.inputs.statistic, statistic);
            assert.equal(request.inputs.source.variable, variable);
            assert.equal(request.inputs.source.startTime, "2000-01-31T23:30:15.250Z");
            assert.equal(request.inputs.source.endTime, "2000-02-01T01:10:22.500Z");
            assert.deepEqual(request.inputs.area, area);
            assert.deepEqual(request.parameters, {});
        }
        assert.equal(controls.period.startTime.step, "any"); assert.equal(controls.period.endTime.step, "any");
        assert.equal(controls.percentileField.hidden, true);
        assert.equal(view.setup.run.disabled, false);
    }
    assert.equal(h.submitted.length, 0);
    await h.controller.submit();
    assert.equal(h.submitted[0].inputs.statistic, "count");
    assert.equal(h.submitted[0].inputs.source.variable, "energy");
    h.controller.destroy();
});

test("copying an area series preserves its scalar statistic, exact period and area through refresh", async () => {
    const saved = {model: {...seriesModel, definition: seriesModel}, label: "Original series", parameters: {}, inputs: {
        source: {collectionId: temporalDataset.collectionId, itemId: temporalDataset.itemId, variable: "rain",
            startTime: "2000-01-31T23:30:15.250Z", endTime: "2000-02-01T01:10:22.500Z"},
        statistic: "stdev", area,
    }};
    const run = job({model: seriesModel, status: "ready", result: timeSeriesResult, expiresAt: "2099-01-01T00:00:00Z"});
    const view = new ModelsView(new SummaryControlDocument());
    const h = fixture({discoverModels: async () => [seriesModel], getJob: async () => run,
        readModelInvocation: async () => structuredClone(saved), getCatalogItem: async () => structuredClone(temporalItem),
        loadTemporalTimes: async () => structuredClone(temporalChoices)}, view);
    h.context.temporalDatasets = [temporalDataset];
    await h.controller.loadLibrary(); await h.controller.showRun(run.jobId); await h.controller.duplicateRun();
    assert.equal(h.controller.state.page, "setup");
    h.context.area = {kind: "wholeRaster"}; h.controller.refreshMapArea();
    await h.controller.loadTemporalDates(undefined, true);
    const draft = h.controller.state.draft;
    const controls = view.setup.temporal;
    assert.equal(controls.period.periodMode.value, "times");
    assert.equal(controls.period.startDate.value, "2000-01-31"); assert.equal(controls.period.startTime.value, "23:30:15.250");
    assert.equal(controls.period.endDate.value, "2000-02-01"); assert.equal(controls.period.endTime.value, "01:10:22.500");
    assert.equal(draft.inputs.area.areaMode, "captured");
    assert.deepEqual(captureModelSubmission(draft, "e".repeat(32)).inputs, saved.inputs);
    assert.equal(h.submitted.length, 0);
    h.controller.destroy();
});

test("model setup supports temporal input types and omits unknown controls while retaining run history", async () => {
    const temporal = {...model, id: "temporal-period-map", inputs: {
        source: {type: "temporal_interval", label: "Dataset and period"},
        area: model.inputs.area,
        reduction: {type: "temporal_reduction", label: "Statistic"},
    }};
    const unknown = {...model, id: "future-recipe", inputs: {unknown: {type: "unknown_input", label: "Unknown"}}};
    const customVector = {...model, id: "raw-vector", inputs: {sites: {type: "optional_vector", label: "Reference sites"}}};
    const run = job({model: unknown, status: "ready", expiresAt: "2099-01-01T00:00:00Z", result: timeSeriesResult});
    const saved = {...invocation, model: {...unknown, definition: unknown}, parameters: {}, inputs: {unknown: "Original input"}};
    const view = new ModelsView(new SummaryControlDocument());
    const h = fixture({discoverModels: async () => [model, temporal, clipModel, seriesModel, unknown, customVector],
        getJob: async () => run, readModelInvocation: async () => saved,
        listModelRuns: async () => ({jobs: [run], nextCursor: null})}, view);
    await h.controller.loadLibrary();
    await h.controller.loadRuns();
    assert.deepEqual(h.controller.state.library.map(value => value.id), [model.id, temporal.id, clipModel.id, seriesModel.id]);
    assert.deepEqual(h.controller.state.runs[0], run);
    await h.controller.showRun(run.jobId);
    assert.equal(view.run.duplicate.hidden, true, "installed tools without a setup cannot be duplicated");
    await h.controller.duplicateRun();
    assert.equal(h.controller.state.error,
        "This tool version is not available in setup. Its YAML remains available until metadata expires.");
    assert.equal(h.controller.state.page, "run");
    assert.equal(h.submitted.length, 0);
    h.controller.chooseModel(model);
    assert.equal(h.controller.state.page, "setup");
    h.controller.destroy();
});

test("published results become explicit model choices only when added to Map layers", async () => {
    const artifacts = fileManifest(), parent = job({status: "ready", expiresAt: artifacts.expiresAt, artifacts});
    const h = fixture({listModelRuns: async () => ({jobs: [parent], nextCursor: null})});
    h.context.rasters = [];
    await h.controller.loadRuns();
    const recipe = {...model, inputs: {habitat: {type: "raster", label: "Habitat"}, area: model.inputs.area}};
    h.controller.chooseModel(recipe);
    const draft = h.controller.state.draft;
    assert.equal(draft.inputs.habitat.raster, null);
    assert.deepEqual(draft.sources, []);
    h.context.rasters.push(runRasterLayer(parent), runRasterLayer(parent, 1));
    h.controller.refreshMapLayers();
    assert.equal(draft.sources.length, 2);
    assert.ok(draft.sources.every(source => source.kind === "runArtifact"));
    h.controller.editInput("habitat", {raster: draft.sources[1]});
    const request = captureModelSubmission(draft, "request-private-result");
    assert.deepEqual(request.inputs.habitat, {kind: "runArtifact", jobId: parent.jobId, artifactId: artifacts.files[1].artifactId});
    assert.deepEqual(request.inputs.area, area);
    const removed = h.context.rasters.pop();
    h.controller.refreshMapLayers();
    assert.equal(draft.inputs.habitat.raster.available, false);
    assert.throws(() => captureModelSubmission(draft, "removed-result"), /no longer available/);
    h.context.rasters.push(removed);
    h.controller.refreshMapLayers();
    assert.deepEqual(captureModelSubmission(draft, "restored-result").inputs, request.inputs);
    h.controller.rememberRun({...parent, status: "expired", artifacts: {...artifacts, availability: "unavailable", files: []}});
    h.controller.refreshMapLayers();
    assert.equal(draft.inputs.habitat.raster.available, false);
    assert.throws(() => captureModelSubmission(draft, "request-expired-result"), /no longer available/);
});

test("renewal updates the shared observer and all run consumers without resubmitting", async () => {
    const artifacts = fileManifest(), ready = job({status: "ready", expiresAt: artifacts.expiresAt, artifacts});
    const renewed = {...ready, expiresAt: "2099-02-01T00:00:00Z", updatedAt: "2026-10-10T00:00:00Z"};
    const view = new ModelsView(new SummaryControlDocument());
    const h = fixture({getJob: async () => ready, renewModelRun: async () => renewed}, view);
    const changes = []; h.controller.onRunChange = value => changes.push(value);
    await h.controller.showRun(ready.jobId);
    await h.controller.renewRun();
    assert.equal(h.controller.runSnapshots.get(ready.jobId), renewed);
    assert.equal(h.jobs.jobs[0], renewed); assert.equal(changes.at(-1), renewed);
    assert.match(view.run.feedback.textContent, /Results kept until/);
    h.controller.rememberRun(ready);
    assert.equal(h.controller.runSnapshots.get(ready.jobId), renewed);
    assert.equal(h.submitted.length, 0);
});

test("renaming an active run refreshes its consumers and duplicates the name without the old timestamp", async () => {
    const original = job({status: "running"}), renamed = job({status: "running", name: "Cuba biomass", updatedAt: "2026-10-09T00:00:00Z"});
    const requests = [], changes = [];
    const view = new ModelsView(new SummaryControlDocument());
    const h = fixture({getJob: async () => original, renameModelRun: async (...args) => { requests.push(args); return renamed; }}, view);
    h.controller.onRunChange = value => changes.push(value);
    await h.controller.loadLibrary(); await h.controller.showRun(original.jobId);
    assert.equal(await h.controller.renameRun(" Cuba biomass "), true);
    assert.deepEqual(requests, [[original.jobId, "Cuba biomass"]]);
    assert.equal(h.jobs.jobs[0], renamed); assert.equal(changes.at(-1), renamed);
    assert.equal(h.controller.state.invocation.label, renamed.name);
    assert.equal(h.controller.state.runs[0].nameTimestamp, original.nameTimestamp);
    h.controller.rememberRun(original); assert.equal(h.controller.state.runs[0], renamed);
    h.controller.state.invocation = {...h.controller.state.invocation, label: original.name};
    await h.controller.duplicateRun();
    assert.equal(h.controller.state.draft.label, "Cuba biomass");
    assert.equal(view.setup.label.value, "Cuba biomass");
    assert.equal(previewText(view.setup.fields.querySelector("code")), "statistics_cuba-biomass_[date_time].csv");
    assert.deepEqual(h.submitted, []); assert.deepEqual(h.cancelled, []);
});

test("a rename failure preserves the run and a late rename does not edit a different run's inputs", async () => {
    const view = new ModelsView(new SummaryControlDocument());
    const original = job(), h = fixture({getJob: async () => original,
        renameModelRun: async () => { throw new Error("Connection lost"); }}, view);
    await h.controller.showRun(original.jobId);
    assert.equal(await h.controller.renameRun("New name"), false);
    assert.equal(h.controller.state.runs[0], original); assert.match(view.elements.error.textContent, /Could not rename.*Connection lost/);
    assert.equal(view.run.rename.disabled, false);
    let finish;
    h.api.renameModelRun = () => new Promise(resolve => { finish = resolve; });
    const pending = h.controller.renameRun("New name");
    const second = job({jobId: "2".repeat(32), name: "Other run"});
    h.api.getJob = async () => second; h.api.readModelInvocation = async () => ({...invocation, label: second.name});
    await h.controller.showRun(second.jobId);
    finish(job({name: "New name", updatedAt: "2026-10-09T00:00:00Z"})); await pending;
    assert.equal(h.controller.state.selectedRun, second.jobId);
    assert.equal(h.controller.state.invocation.label, second.name);
});

test("deletion needs confirmation and removes captured inputs and choices after success", async () => {
    const artifacts = fileManifest(), ready = job({status: "ready", expiresAt: artifacts.expiresAt, artifacts});
    const deleted = {...ready, status: "deleted", artifacts: {files: []}, updatedAt: "2026-10-10T00:00:00Z"};
    let calls = 0;
    const h = fixture({getJob: async () => ready, deleteModelRun: async () => { calls++; return deleted; },
        readJobStatuses: async () => ({jobs: [ready], unavailableJobIds: []})});
    await h.controller.showRun(ready.jobId);
    await h.controller.deleteRun(); assert.equal(calls, 0);
    h.controller.requestRunDeletion(); assert.equal(calls, 0);
    await h.controller.deleteRun();
    assert.equal(calls, 1); assert.equal(h.controller.state.deleteConfirmation, null);
    assert.equal(h.controller.state.invocation, null);
    assert.equal(h.controller.runSnapshots.get(ready.jobId).status, "deleted");
    assert.deepEqual(h.controller.state.runs, []);
    assert.equal(h.controller.state.page, "runs");
    assert.equal(h.controller.state.selectedRun, null);
    h.controller.rememberRun(ready);
    await h.controller.showRun(ready.jobId);
    assert.deepEqual(h.controller.state.runs, []);
    assert.equal(h.controller.state.page, "runs");
});

test("clearing finished runs counts older pages and retries only unconfirmed deletions", async t => {
    const doc = new SummaryControlDocument(), view = new ModelsView(doc);
    const runs = ["queued", "running", "cancelling", "ready", "failed", "cancelled", "expired", "interrupted"]
        .map((status, index) => job({jobId: String(index + 1).repeat(32), status}));
    const deleted = [], mapOutputs = new Set([runs[3].jobId]);
    let failOnce = true;
    const h = fixture({
        listModelRuns: async cursor => {
            const older = runs.slice(3).filter(run => run.status !== "deleted");
            return cursor ? {jobs: older, nextCursor: null} : {jobs: runs.slice(0, 3), nextCursor: older.length ? "older" : null};
        },
        deleteModelRun: async (id, options) => {
            assert.deepEqual(options, {offerUndo: false});
            deleted.push(id);
            if (id === runs[4].jobId && failOnce) { failOnce = false; throw new Error("Offline"); }
            const index = runs.findIndex(run => run.jobId === id);
            runs[index] = {...runs[index], status: "deleted", updatedAt: "2026-10-09T00:00:00Z"};
            return runs[index];
        },
    }, view, {onRunChange: run => { if (run.status === "deleted") mapOutputs.delete(run.jobId); }});
    t.after(() => h.controller.destroy());
    h.controller.setActive(true); h.controller.navigate("runs"); await new Promise(setImmediate);
    const controls = view.elements;
    assert.equal(controls["clear-runs"].disabled, false, "older pages can contain finished runs");
    controls["clear-runs"].click();
    h.controller.setActive(false); // The modal hides the inspector while history is loading.
    await new Promise(setImmediate);
    assert.equal(controls["clear-dialog"].open, true);
    assert.equal(doc.activeElement, controls["keep-runs"]);
    assert.equal(controls["clear-progress"].textContent, "5 finished runs will be deleted.");
    assert.deepEqual(deleted, []);

    runs[1] = {...runs[1], status: "ready", updatedAt: "2026-10-09T00:00:00Z"};
    controls["confirm-clear"].click(); controls["confirm-clear"].click(); await new Promise(setImmediate);
    assert.deepEqual(deleted, runs.slice(3).map(run => run.jobId));
    assert.equal(mapOutputs.size, 0);
    assert.equal(controls["clear-progress"].textContent, "Deleted 4 of 5 finished runs.");
    assert.match(controls["clear-error"].textContent, /Offline/);
    assert.equal(controls["clear-dialog"].open, true);
    assert.equal(controls["confirm-clear"].textContent, "Retry deletion");
    controls["confirm-clear"].click(); await new Promise(setImmediate);
    assert.deepEqual(deleted.slice(5), [runs[4].jobId]);
    assert.equal(controls["clear-dialog"].open, false);
    h.controller.setActive(true);
    assert.equal(controls["runs-status"].textContent, "Deleted 5 finished runs and their results.");
    assert.deepEqual(h.controller.state.runs.map(run => run.status).sort(), ["cancelling", "queued", "ready"]);
    assert.equal(controls.more.hidden, true);
    assert.deepEqual([...h.controller.deletions], []);
});

test("Keep, Escape and an incomplete history read send no deletions", async t => {
    const doc = new SummaryControlDocument(), view = new ModelsView(doc), ready = job({status: "ready"});
    let deletes = 0;
    const h = fixture({listModelRuns: async () => ({jobs: [ready], nextCursor: null}),
        deleteModelRun: async () => { deletes++; return {...ready, status: "deleted"}; }}, view);
    t.after(() => h.controller.destroy());
    h.controller.setActive(true); h.controller.navigate("runs"); await new Promise(setImmediate);
    const controls = view.elements;
    controls["clear-runs"].click(); await new Promise(setImmediate);
    controls["keep-runs"].click();
    assert.equal(controls["clear-dialog"].open, false);
    assert.equal(doc.activeElement, controls["clear-runs"]);

    const leavingHistory = view.handlers.onClearRuns();
    h.controller.setActive(false);
    h.controller.navigate("library");
    await leavingHistory;
    assert.equal(controls["clear-dialog"].open, false);
    await view.handlers.onConfirmClearRuns();
    assert.equal(deletes, 0);

    h.controller.setActive(true);
    h.controller.navigate("runs");
    await new Promise(setImmediate);
    const older = Promise.withResolvers();
    h.api.listModelRuns = async cursor => cursor ? older.promise : {jobs: [ready], nextCursor: "older"};
    const checking = view.handlers.onClearRuns(); await new Promise(setImmediate);
    h.controller.setActive(false);
    assert.equal(controls["clear-dialog"].open, true);
    assert.equal(controls["confirm-clear"].disabled, true);
    await view.handlers.onConfirmClearRuns();
    controls["clear-dialog"].dispatchEvent(new Event("cancel", {cancelable: true}));
    older.resolve({jobs: [], nextCursor: null}); await checking;
    assert.equal(controls["clear-dialog"].open, false);
    assert.equal(doc.activeElement, controls["clear-runs"]);
    h.controller.setActive(true);
    h.api.listModelRuns = async cursor => {
        if (cursor) throw new Error("History unavailable");
        return {jobs: [ready], nextCursor: "older"};
    };
    await view.handlers.onClearRuns(); await view.handlers.onConfirmClearRuns();
    assert.equal(controls["clear-dialog"].open, false);
    assert.match(controls.error.textContent, /Couldn’t list all finished runs.*History unavailable/);
    assert.equal(deletes, 0);
    assert.deepEqual(h.controller.state.runs, [ready]);

    // Another tab deleted one run. The server has already pruned the other.
    const pruned = job({jobId: "7".repeat(32), status: "expired"});
    h.jobs.accept(pruned);
    h.api.listModelRuns = async () => ({jobs: [], nextCursor: null});
    h.api.readJobStatuses = async ids => {
        assert.deepEqual(ids.sort(), [ready.jobId, pruned.jobId]);
        return {jobs: [{...ready, status: "deleted"}], unavailableJobIds: [pruned.jobId]};
    };
    const emptyHistory = view.handlers.onClearRuns();
    h.controller.setActive(false);
    await emptyHistory;
    assert.equal(doc.activeElement, controls.heading);
    h.jobs.notify();
    assert.equal(controls["runs-status"].textContent, "There are no finished runs to delete.");
    assert.deepEqual(h.controller.state.runs, []);
    assert.equal(controls["clear-runs"].disabled, true);
    assert.equal(deletes, 0);
});

test("inline deletion returns focus on Keep or Escape and keeps a failed confirmation available", async () => {
    const doc = new SummaryControlDocument(), view = new ModelsView(doc);
    const ready = job({status: "ready", expiresAt: "2099-01-01T00:00:00Z"});
    let rejectDeletion, calls = 0;
    const h = fixture({getJob: async () => ready, deleteModelRun: () => {
        calls++; return new Promise((_resolve, reject) => { rejectDeletion = reject; });
    }}, view);
    h.controller.setActive(true);
    await h.controller.showRun(ready.jobId);
    const remove = view.run.remove;
    remove.focus(); remove.dispatchEvent(new Event("click"));
    assert.equal(doc.activeElement, view.run.keep); assert.equal(calls, 0);
    view.run.keep.dispatchEvent(new Event("click"));
    assert.equal(h.controller.state.deleteConfirmation, null); assert.equal(doc.activeElement, remove);
    assert.equal(view.run.confirmation.hidden, true); assert.equal(calls, 0);

    remove.dispatchEvent(new Event("click"));
    const escape = new Event("keydown", {cancelable: true});
    Object.defineProperty(escape, "key", {value: "Escape"});
    view.run.confirmation.dispatchEvent(escape);
    assert.equal(escape.defaultPrevented, true);
    assert.equal(h.controller.state.deleteConfirmation, null); assert.equal(doc.activeElement, remove);
    assert.equal(calls, 0);

    remove.dispatchEvent(new Event("click")); view.run.confirm.focus();
    const confirmation = view.run.confirmation, confirm = view.run.confirm;
    const pending = h.controller.deleteRun();
    const busyEscape = new Event("keydown", {cancelable: true});
    Object.defineProperty(busyEscape, "key", {value: "Escape"});
    confirmation.dispatchEvent(busyEscape);
    assert.equal(h.controller.state.deleteConfirmation, ready.jobId);
    assert.equal(h.controller.state.runs[0].jobId, ready.jobId);
    rejectDeletion(new Error("Offline")); await pending;
    assert.equal(calls, 1); assert.equal(view.run.confirmation, confirmation);
    assert.equal(view.run.confirm, confirm); assert.equal(confirm.disabled, false);
    assert.equal(doc.activeElement, confirm); assert.match(view.elements.error.textContent, /Offline/);
    assert.equal(confirmation.hidden, false);

    h.api.deleteModelRun = async () => ({...ready, status: "deleted", updatedAt: "2026-10-10T00:00:00Z"});
    await h.controller.deleteRun();
    assert.equal(h.controller.state.page, "runs"); assert.deepEqual(h.controller.state.runs, []);
    assert.ok(doc.activeElement === view.elements.heading, "deleting the open run focuses the runs heading");
    assert.equal(view.elements.heading.hidden, false);
    assert.equal(view.elements.heading.textContent, "View runs");
    assert.equal(view.elements.run.hidden, true);
});

test("expired focused Undo notices return to visible list navigation", async t => {
    for (const [page, action] of [["library", "undo"], ["runs", "dismiss"]]) {
        const doc = new SummaryControlDocument(), view = new ModelsView(doc);
        const h = fixture({}, view);
        t.after(() => h.controller.destroy());
        await h.controller.navigate(page);
        let expireNotice;
        h.controller.clock.setTimeout = callback => { expireNotice = callback; return 1; };
        const deleted = job({status: "deleted", deletionUndo: {
            deletionId: "d".repeat(32), expiresAt: new Date(Date.now() + 4000).toISOString(),
        }});
        h.controller.rememberRun(deleted);
        h.controller.render();
        view.deletionNotices.get(deleted.deletionUndo.deletionId)[action].focus();
        h.controller.deletions.get(deleted.jobId).expiresAt = new Date(Date.now() - 1).toISOString();
        expireNotice();
        assert.equal(view.deletionNotices.size, 0);
        assert.equal(h.controller.state.page, page);
        assert.equal(doc.activeElement, view.elements.heading);
        assert.equal(view.elements.heading.hidden, false);
        assert.equal(view.elements.heading.textContent, page === "runs" ? "View runs" : "Data tools");
        h.controller.render();
        assert.equal(doc.activeElement, view.elements.heading, "subsequent rendering retains visible focus");
    }
});

test("Undo restores its run and captured displays without extending expiry or changing the user's setup", async () => {
    const ready = job({status: "ready", expiresAt: "2099-01-01T00:00:00Z"});
    const deletionUndo = {deletionId: "d".repeat(32), expiresAt: new Date(Date.now() + 4000).toISOString()};
    const deleted = {...ready, status: "deleted", updatedAt: "2098-01-01T00:00:00Z", deletionUndo};
    const restored = {...ready, updatedAt: "2098-01-01T00:00:01Z"};
    const requests = [], layers = [{key: "hidden", visible: false}, {key: "visible", opacity: 0.4}];
    const h = fixture({getJob: async () => ready, deleteModelRun: async () => deleted,
        undoModelDeletion: async (...args) => { requests.push(args); return restored; }});
    h.controller.captureRunLayers = id => { assert.equal(id, ready.jobId); return layers; };
    h.controller.restoreRunLayers = async (snapshots, isCurrent) => { assert.equal(snapshots, layers); assert.ok(isCurrent()); };
    await h.controller.showRun(ready.jobId); h.controller.requestRunDeletion(); await h.controller.deleteRun();
    assert.equal(h.controller.deletions.size, 1); assert.equal(h.controller.state.runs.length, 0);
    const notice = h.controller.deletions.get(ready.jobId);
    h.controller.rememberRun(deleted); assert.equal(h.controller.deletions.get(ready.jobId), notice);
    h.controller.chooseModel(model); const draft = h.controller.state.draft;
    await h.controller.resolveDeletion(ready.jobId, true);
    assert.deepEqual(requests, [[ready.jobId, deletionUndo.deletionId]]);
    assert.equal(h.controller.state.runs[0].expiresAt, ready.expiresAt);
    assert.equal(h.controller.state.draft, draft); assert.equal(h.controller.state.page, "setup");
    assert.equal(h.controller.deletions.size, 0); assert.equal(h.values.size, 0);
    h.controller.rememberRun(deleted); assert.equal(h.controller.state.runs[0].status, "ready");
});

test("deletion notices survive reload, isolate dismissal, expire and retain retry on failure", async () => {
    const deletionUndo = {deletionId: "d".repeat(32), expiresAt: new Date(Date.now() + 4000).toISOString()};
    const first = job({status: "deleted", deletionUndo}), second = {...first, jobId: "2".repeat(32),
        deletionUndo: {...deletionUndo, deletionId: "e".repeat(32)}};
    const h = fixture(); h.controller.rememberRun(first); h.controller.rememberRun(second);
    const next = fixture({readJobStatuses: async ids => {
        assert.deepEqual(ids, [first.jobId, second.jobId]); return {jobs: [first, second], unavailableJobIds: []};
    }});
    next.controller.storage = h.storage; await next.controller.recoverDeletions();
    assert.equal(next.controller.deletions.size, 2); assert.equal(next.controller.state.runs.length, 0);
    next.api.dismissModelDeletion = async () => { throw new Error("Offline"); };
    await next.controller.resolveDeletion(first.jobId, false);
    assert.equal(next.controller.deletions.get(first.jobId).busy, false); assert.match(next.controller.state.error, /Offline/);
    next.api.dismissModelDeletion = async (id, deletionId) => {
        assert.equal(id, first.jobId); assert.equal(deletionId, deletionUndo.deletionId);
        return {...first, updatedAt: "2098-01-01T00:00:00Z", deletionUndo: null};
    };
    await next.controller.resolveDeletion(first.jobId, false);
    assert.equal(next.controller.deletions.size, 1); assert.ok(next.controller.deletions.has(second.jobId));
    next.controller.deletions.get(second.jobId).expiresAt = new Date(Date.now() - 1).toISOString();
    next.controller.scheduleDeletions(); assert.equal(next.controller.deletions.size, 0);
    assert.equal(h.values.size, 0);
});

test("deletion failure preserves the visible run and never offers Undo", async () => {
    const ready = job({status: "ready", expiresAt: "2099-01-01T00:00:00Z"});
    const view = new ModelsView(new SummaryControlDocument());
    const h = fixture({getJob: async () => ready, deleteModelRun: async () => { throw new Error("Offline"); }}, view);
    await h.controller.showRun(ready.jobId); h.controller.requestRunDeletion(); await h.controller.deleteRun();
    assert.equal(h.controller.state.runs.length, 1); assert.equal(h.controller.deletions.size, 0);
    assert.equal(h.controller.state.selectedRun, ready.jobId); assert.match(view.elements.error.textContent, /Offline/);
});

test("navigation during confirmation never deletes another run", async () => {
    const artifacts = fileManifest(), ready = job({status: "ready", expiresAt: artifacts.expiresAt, artifacts});
    let calls = 0;
    const h = fixture({getJob: async id => ({...ready, jobId: id}), deleteModelRun: async () => { calls++; return ready; }});
    await h.controller.showRun(ready.jobId); h.controller.requestRunDeletion();
    await h.controller.showRun("2".repeat(32)); await h.controller.deleteRun();
    assert.equal(calls, 0);
});

test("displayed run rasters are deduplicated and reloading history preserves the chosen input", async () => {
    const artifacts = fileManifest(), parent = job({status: "ready", expiresAt: artifacts.expiresAt, artifacts});
    const h = fixture({listModelRuns: async () => ({jobs: [parent], nextCursor: null})});
    const layer = {...runRasterLayer(parent), label: "Displayed result", visible: false};
    h.context.rasters.push(layer, {...layer});
    h.controller.chooseModel(model);
    const draft = h.controller.state.draft;
    assert.deepEqual(draft.sources, [raster, layer], "A restored map can precede its history page");
    await h.controller.loadRuns();
    assert.deepEqual(draft.sources.map(modelSourceKey), [raster, layer].map(modelSourceKey),
        "Loading history must not add the other output of the same run");
    assert.equal(draft.sources[1].label, layer.label);
    assert.equal(draft.sources[1].visible, false);
    assert.equal(draft.sources[1].expiresAt, parent.expiresAt);
    h.controller.editInput("raster", {raster: draft.sources[1]});
    await h.controller.loadRuns();
    assert.equal(draft.inputs.raster.raster.artifactId, artifacts.files[0].artifactId);
    h.api.listModelRuns = async () => ({jobs: [], nextCursor: null});
    h.api.readJobStatuses = async () => ({jobs: [], unavailableJobIds: [parent.jobId]});
    await h.controller.loadRuns("refresh");
    assert.deepEqual(draft.sources, [raster], "A run confirmed unavailable cannot be offered through a lingering layer");
    assert.equal(draft.inputs.raster.raster.available, false);
});

test("multiple visible rasters require a choice and suggestions come from the map", () => {
    const hidden = {...raster, itemId: "hidden", visible: false};
    let draft = createModelDraft(model, {rasters: [raster, {...raster, itemId: "second"}, hidden]}, "draft");
    assert.equal(draft.inputs.raster.raster, null); assert.equal(draft.sources.length, 3);
    draft = createModelDraft(model, {rasters: [raster], selectedRaster: hidden}, "draft");
    assert.equal(draft.inputs.raster.raster.itemId, "population"); assert.equal(draft.sources.length, 1);
    const factors = {...model, inputs: {dem: model.inputs.raster, erosivity: model.inputs.raster}};
    draft = createModelDraft(factors, {rasters: [raster, hidden]}, "sdr");
    assert.equal(draft.inputs.dem.raster.itemId, "population");
    assert.equal(draft.inputs.erosivity.raster, null);
});

test("a hidden copy never changes the suggested raster or the chosen source on reorder", async t => {
    const doc = new SummaryControlDocument(), view = new ModelsView(doc);
    const h = fixture({}, view);
    t.after(() => h.controller.destroy());
    const reference = {...raster, sourceName: raster.label, label: "Reference"};
    const archive = {...reference, label: "Archive", visible: false};
    const rainfall = {...raster, itemId: "rainfall", label: "Rainfall"};
    h.context.rasters = [rainfall, reference, archive];
    await h.controller.loadLibrary();
    h.controller.chooseModel(model);
    const {source, reason} = view.setup.inputs.raster;
    assert.equal(source.value, "", "Two different datasets are visible");
    source.value = modelSourceKey(reference);
    source.dispatchEvent(new Event("change"));
    const draft = h.controller.state.draft;
    const expected = captureModelSubmission(draft, "summary").inputs;
    assert.deepEqual(expected.raster, {collectionId: raster.collectionId, itemId: raster.itemId});
    source.focus();
    for (const copies of [[reference, archive], [archive, reference]]) {
        h.context.rasters = [rainfall, ...copies];
        h.controller.refreshMapLayers();
        assert.equal(doc.activeElement, source);
        assert.equal(source.value, modelSourceKey(reference));
        assert.equal(draft.inputs.raster.raster.label, "Population");
        assert.equal(source.querySelectorAll("option").find(option => option.value === source.value).textContent,
            "Archive, Reference · Population");
        assert.equal(reason.textContent, "2 on map · 1 visible · Archive, Reference");
        assert.deepEqual(captureModelSubmission(draft, "summary").inputs, expected);
    }
    h.context.rasters = [rainfall, {...reference, visible: false}, archive];
    h.controller.refreshMapLayers();
    assert.match(reason.textContent, /2 on map · 0 visible/);
    assert.deepEqual(captureModelSubmission(draft, "summary").inputs, expected);
    h.context.rasters = [rainfall, archive];
    h.controller.refreshMapLayers();
    assert.equal(reason.hidden, true);
    assert.equal(draft.inputs.raster.raster.label, "Archive");
    assert.deepEqual(captureModelSubmission(draft, "summary").inputs, expected);
});

test("named raster and vector controls preserve distinct inputs through refresh, submission and duplication", async () => {
    const recipe = {...model, inputs: {
        observed: {type: "raster", label: "Observed values"}, expected: {type: "raster", label: "Expected values"},
        study: {type: "summary_area", label: "Study area"}, reference: {type: "summary_area", label: "Reference area"},
    }};
    const doc = new SummaryControlDocument(), view = new ModelsView(doc), h = fixture({discoverModels: async () => [recipe]}, view);
    h.context.rasters.push({...raster, itemId: "expected", label: "Expected values"});
    h.context.vectors = ["study", "reference"].map(name => ({...selection,
        key: `view:${name}`, label: `${name} basins`, fields: [{name: "BASIN", type: "str"}]}));
    h.controller.prepareVector = async source => ({selection: {...selection, filter: source.filter},
        matched: source.filter.rules[0].value === "North" ? 3 : 1, total: 8});
    await h.controller.loadLibrary(); h.controller.chooseModel(recipe);
    const controls = view.setup.inputs;
    for (const [name, index] of [["observed", 0], ["expected", 1]]) {
        controls[name].source.value = modelSourceKey(h.context.rasters[index]);
        controls[name].source.dispatchEvent(new Event("change"));
    }
    for (const [name, value, count] of [["study", "North", 3], ["reference", "South", 1]]) {
        controls[name].source.value = `vector:view:${name}`; controls[name].source.dispatchEvent(new Event("change"));
        await new Promise(resolve => setImmediate(resolve));
        controls[name].editFilter.dispatchEvent(new Event("click"));
        await new Promise(resolve => setImmediate(resolve));
        const editing = h.filterRequests.at(-1), filter = structuredClone(selection.filter);
        assert.equal(editing.host, controls[name].filterHost);
        filter.rules[0].value = value;
        await editing.apply(filter); editing.complete();
        assert.equal(controls[name].selectedCount.textContent, `${count} of 8 features selected`);
    }
    assert.notEqual(controls.study.filterHost.id, controls.reference.filterHost.id);
    assert.notEqual(controls.observed.source.id, controls.expected.source.id);
    controls.expected.source.focus(); h.controller.refreshMapLayers(); h.controller.refreshMapArea();
    assert.equal(doc.activeElement, controls.expected.source);
    const expected = {observed: {collectionId: raster.collectionId, itemId: raster.itemId},
        expected: {collectionId: raster.collectionId, itemId: "expected"},
        study: {kind: "catalogSelection", selection}, reference: {kind: "catalogSelection", selection: {...selection,
            filter: {...selection.filter, rules: [{...selection.filter.rules[0], value: "South"}]}}}};
    assert.deepEqual(captureModelSubmission(h.controller.state.draft, "independent-inputs").inputs, expected);
    h.api.readModelInvocation = async () => ({...h.submitted[0], model: {...recipe, definition: recipe}});
    await h.controller.submit();
    assert.deepEqual(h.submitted[0].inputs, expected);
    await h.controller.duplicateRun();
    h.context.vectors[0].filter = {enabled: false, match: "all", rules: []};
    h.context.area = {kind: "wholeRaster"}; h.controller.refreshMapLayers(); h.controller.refreshMapArea();
    assert.deepEqual(captureModelSubmission(h.controller.state.draft, "duplicate-inputs").inputs, expected);
    assert.equal(view.setup.inputs.study.source.value, "captured");
    assert.equal(view.setup.inputs.reference.source.value, "captured");
    assert.match(view.setup.inputs.study.areaDescription.textContent, /BASIN equals "North"/);
    assert.match(view.setup.inputs.reference.areaDescription.textContent, /BASIN equals "South"/);
    for (const name of ["observed", "expected"]) {
        assert.equal(view.setup.inputs[name].reason.hidden, false);
        assert.match(view.setup.inputs[name].reason.textContent, /From the original run/);
    }
    view.setup.inputs.observed.source.value = modelSourceKey(h.context.rasters[1]);
    view.setup.inputs.observed.source.dispatchEvent(new Event("change"));
    h.controller.refreshMapLayers();
    assert.equal(view.setup.inputs.observed.reason.hidden, true);
    assert.equal(view.setup.inputs.observed.reason.textContent, "");
    assert.match(view.setup.inputs.expected.reason.textContent, /From the original run/);
    assert.equal(h.submitted.length, 1);
    h.controller.destroy();
});

test("vector reads finish, cancel and fail independently for each named area", async () => {
    const h = fixture(), recipe = {...model, inputs: {raster: model.inputs.raster,
        study: model.inputs.area, reference: model.inputs.area}};
    h.context.vectors = ["study", "reference"].map(name => ({...selection, key: `view:${name}`, label: "Basins"})); h.controller.chooseModel(recipe);
    const pending = [];
    h.controller.prepareVector = (source, signal) => new Promise((resolve, reject) => pending.push({source, signal, resolve, reject}));
    const north = structuredClone(selection.filter), south = structuredClone(north); south.rules[0].value = "South";
    for (const name of ["study", "reference"]) h.controller.chooseArea(name, "vector");
    const study = h.controller.selectVectorFeatures("study", "view:study", north);
    const reference = h.controller.selectVectorFeatures("reference", "view:reference", south);
    assert.equal(pending[0].signal.aborted, false);
    pending[1].resolve({selection: {...selection, filter: pending[1].source.filter}, matched: 1, total: 8}); await reference;
    assert.equal(h.controller.state.draft.inputs.study.selecting, true);
    pending[0].resolve({selection: {...selection, filter: pending[0].source.filter}, matched: 3, total: 8}); await study;
    const inputs = h.controller.state.draft.inputs;
    assert.equal(inputs.study.vectorInfo.matched, 3); assert.equal(inputs.reference.vectorInfo.matched, 1);
    assert.deepEqual(inputs.study.area.selection.filter, north); assert.deepEqual(inputs.reference.area.selection.filter, south);
    const cancelled = h.controller.selectVectorFeatures("study", "view:study", south);
    const replacement = h.controller.selectVectorFeatures("reference", "view:reference", north);
    h.controller.chooseArea("study", "whole");
    assert.equal(pending[2].signal.aborted, true); assert.equal(pending[3].signal.aborted, false);
    pending[2].resolve({selection: {...selection, filter: south}, matched: 1, total: 8}); await cancelled;
    pending[3].resolve({selection: {...selection, filter: north}, matched: 3, total: 8}); await replacement;
    const failed = h.controller.selectVectorFeatures("reference", "view:reference", south);
    pending[4].reject(new Error("Could not read features"));
    await assert.rejects(failed, /Could not read features/);
    assert.deepEqual(inputs.study.area, {kind: "wholeRaster"}); assert.equal(inputs.study.selectionError, "");
    assert.deepEqual(inputs.reference.area.selection.filter, north); assert.equal(inputs.reference.vectorInfo.matched, 3);
    assert.match(inputs.reference.selectionError, /previous selection is unchanged/);
    h.controller.destroy();
});

test("each named raster input offers the same sources and keeps its own selection", async () => {
    const view = new ModelsView(new SummaryControlDocument()), h = fixture({}, view), artifacts = fileManifest();
    const parent = job({status: "ready", expiresAt: artifacts.expiresAt, artifacts});
    const recipe = {...model, inputs: {original: {type: "raster", label: "Original raster"},
        processed: {type: "raster", label: "Processed raster"}, area: model.inputs.area}};
    const upload = {kind: "uploadedRaster", uploadId: "75bdc2b7-dcc1-420a-b9b1-ed9db35e789d", label: "Uploaded mask", visible: false};
    h.context.rasters.push(upload, runRasterLayer(parent));
    h.controller.rememberRun(parent); h.controller.chooseModel(recipe);
    const controls = view.setup.inputs, draft = h.controller.state.draft;
    assert.equal(controls.original.source.children[0].value, "");
    assert.deepEqual(controls.original.source.children[1].children.map(option => option.value), [modelSourceKey(raster)]);
    for (const field of [controls.original, controls.processed]) {
        assert.deepEqual(field.source.children.slice(1).map(group => group.label), ["Map layers", "Your uploads", "Completed runs"]);
    }
    const source = draft.sources.find(value => value.kind === "runArtifact");
    controls.processed.source.value = modelSourceKey(source); controls.processed.source.dispatchEvent(new Event("change"));
    assert.deepEqual(captureModelSubmission(draft, "mixed-inputs").inputs, {
        original: {collectionId: raster.collectionId, itemId: raster.itemId},
        processed: {kind: "runArtifact", jobId: source.jobId, artifactId: source.artifactId}, area});
    controls.original.source.value = modelSourceKey(upload); controls.original.source.dispatchEvent(new Event("change"));
    assert.deepEqual(captureModelSubmission(draft, "uploaded-input").inputs.original, {kind: "uploadedRaster", uploadId: upload.uploadId});
    controls.original.source.value = ""; controls.original.source.dispatchEvent(new Event("change"));
    assert.equal(view.setup.run.disabled, true); assert.equal(draft.inputs.processed.raster.artifactId, source.artifactId);
    controls.original.source.value = modelSourceKey(raster); controls.original.source.dispatchEvent(new Event("change"));
    assert.equal(view.setup.run.disabled, false);
    h.context.rasters = []; h.controller.refreshMapLayers();
    assert.equal(draft.inputs.original.raster, null); assert.equal(draft.inputs.processed.raster.artifactId, source.artifactId);
    assert.equal(controls.original.source.querySelectorAll("option").length, 1, "Only the original field's placeholder remains");
    assert.equal(controls.processed.source.querySelectorAll("option").find(option => option.value === modelSourceKey(source)).disabled, true);
    assert.equal(view.setup.run.disabled, true);
    h.controller.destroy();
});

test("Run captures the current box while later map edits and closing leave accepted work unchanged", async () => {
    const h = fixture(); h.controller.chooseModel(model);
    h.context.area.selectedBounds.west = -10; h.context.rasters[0].label = "Renamed layer";
    await h.controller.submit();
    assert.equal(h.submitted[0].inputs.raster.itemId, "population"); assert.equal(h.submitted[0].inputs.area.selectedBounds.west, -10);
    h.context.area.selectedBounds.west = -20; h.controller.refreshMapArea();
    assert.equal(h.submitted[0].inputs.area.selectedBounds.west, -10);
    h.handlers.onClose(); h.controller.navigate("library"); h.controller.destroy();
    assert.deepEqual(h.cancelled, []); assert.equal(h.values.size, 0);
});

test("run sending and uncertain recovery name the original request through reload and retry", async t => {
    let loseResponse;
    const view = new ModelsView(new SummaryControlDocument());
    const h = fixture({submitModelRun: () => new Promise((_, reject) => { loseResponse = reject; })}, view);
    t.after(() => h.controller.destroy());
    h.controller.chooseModel(model); h.controller.editDraft({label: "KAZA 2018"});
    const sending = h.controller.submit();
    assert.equal(view.setup.run.textContent, "Starting run…");
    assert.equal(view.elements["recovery-message"].textContent, "Starting run “KAZA 2018”…");
    assert.match(SUMMARY_MARKUP, /id="models-recovery-message"[^>]*role="status"/);
    assert.match(SUMMARY_MARKUP, /id="models-submission-elapsed"[^>]*role="timer"[^>]*aria-live="off"/);
    assert.equal(view.elements.error.hidden, true);
    assert.equal(view.elements.recover.hidden, true);
    loseResponse(new TypeError("Connection lost")); await sending;
    const captured = structuredClone(h.controller.state.pending); assert.ok(captured);
    assert.equal(captured.utcOffsetMinutes, 0 - new Date().getTimezoneOffset());
    assert.equal(captured.label, "KAZA 2018");
    assert.equal(view.elements.error.textContent, "Connection lost");
    assert.match(view.elements["recovery-message"].textContent, /Couldn’t confirm whether “KAZA 2018” started/);
    assert.match(view.elements["recovery-message"].textContent, /Check run resends the same inputs.*opens the existing run or starts it/);
    assert.equal(view.elements.recover.hidden, false);
    assert.match(SUMMARY_MARKUP, /id="models-recover"[^>]*>Check run</);
    h.controller.chooseModel(model); h.controller.editDraft({label: "Different draft"});
    assert.match(view.elements["recovery-message"].textContent, /KAZA 2018/);
    const nextView = new ModelsView(new SummaryControlDocument());
    let acceptRetry, loseRetry;
    const next = fixture({submitModelRun: value => {
        next.submitted.push(value);
        return new Promise((resolve, reject) => { acceptRetry = resolve; loseRetry = reject; });
    }}, nextView); t.after(() => next.controller.destroy());
    next.controller.storage = h.storage; next.controller.start();
    assert.equal(nextView.elements.error.hidden, true);
    assert.match(nextView.elements["recovery-message"].textContent, /Couldn’t confirm whether “KAZA 2018” started/);
    const retry = nextView.elements.recover;
    retry.focus();
    const retrying = next.controller.submit(true);
    assert.equal(nextView.elements["recovery-message"].textContent, "Confirming whether “KAZA 2018” started…");
    assert.equal(retry.hidden, false);
    assert.equal(retry.disabled, false, "native disabled would remove keyboard focus");
    assert.equal(retry.getAttribute("aria-disabled"), "true");
    retry.dispatchEvent(new Event("click"));
    assert.equal(next.submitted.length, 1, "repeated activation cannot submit again while waiting");
    loseRetry(new TypeError("Connection lost again"));
    await retrying;
    assert.equal(nextView.document.activeElement, retry);
    assert.equal(retry.hidden, false);
    assert.equal(retry.getAttribute("aria-disabled"), "false");
    assert.equal(nextView.elements.error.textContent, "Connection lost again");
    assert.match(nextView.elements["recovery-message"].textContent, /Couldn’t confirm whether “KAZA 2018” started/);
    const completing = next.controller.submit(true);
    acceptRetry(job()); await completing;
    assert.deepEqual(next.submitted, [captured, captured]); assert.equal(next.controller.state.pending, null);
    assert.equal(next.controller.state.page, "run");
    assert.equal(nextView.elements.recovery.hidden, true);
    assert.equal(nextView.elements["recovery-message"].textContent, "");
});

test("captured timezone offsets survive the recovery storage JSON round trip", () => {
    const draft = createModelDraft(model, {rasters: [raster], area}, "timezone-recovery");
    for (const offset of [-420, 0, -0, 330]) {
        const captured = captureModelSubmission(draft, "timezone-request", offset);
        assert.deepEqual(JSON.parse(JSON.stringify(captured)), captured);
    }
});

test("run names count Unicode characters consistently when capturing a submission", () => {
    const draft = createModelDraft(model, {rasters: [raster], area}, "unicode-name");
    draft.label = "🌳".repeat(80);
    assert.equal(captureModelSubmission(draft, "unicode-request", -420).label, draft.label);
    draft.label += "🌳";
    assert.throws(() => captureModelSubmission(draft, "unicode-request", -420), /1–80 characters/);
});

test("definite rejection leaves the draft editable and does not silently retry", async () => {
    const h = fixture({submitModelRun: async () => { throw new ProcessingRequestError("Invalid formula", 422); }});
    h.controller.chooseModel(model); await h.controller.submit();
    assert.equal(h.controller.state.pending, null); assert.match(h.controller.state.error, /Invalid formula/); assert.equal(h.values.size, 0);
});

test("late submission and saved-input replies cannot replace a newly selected draft", async t => {
    const view = new ModelsView(new SummaryControlDocument());
    let accept; const h = fixture({submitModelRun: () => new Promise(resolve => { accept = resolve; })}, view);
    t.after(() => h.controller.destroy());
    h.controller.chooseModel(model); const pending = h.controller.submit();
    h.controller.chooseModel(model); const current = h.controller.state.draft.id;
    accept(job()); await pending;
    assert.equal(h.controller.state.page, "setup"); assert.equal(h.controller.state.draft.id, current); assert.equal(h.controller.state.runs.length, 1);
    const running = job({jobId: "2".repeat(32), status: "running",
        progress: {description: "Sampling raster", completed: 2, total: 4, unit: "blocks"}});
    h.api.getJob = async () => running;
    const savedInputs = Promise.withResolvers();
    h.api.readModelInvocation = () => savedInputs.promise;
    const reading = h.controller.showRun(running.jobId);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(view.run.status.textContent, "Sampling raster · 2 of 4 blocks");
    assert.equal(view.run.cancel.hidden, false);
    assert.equal(view.run.inputsBody.textContent, "Loading inputs…");
    assert.equal(view.run.duplicate.disabled, true);
    h.controller.chooseModel(model); savedInputs.resolve(invocation); await reading;
    assert.equal(h.controller.state.page, "setup"); assert.equal(h.controller.state.invocation, null);
});

test("progress observation preserves setup and explicit cancellation targets just its run", async () => {
    const view = new ModelsView(new SummaryControlDocument()), h = fixture({}, view);
    h.controller.chooseModel(model); const draft = h.controller.state.draft;
    h.jobs.accept(job({status: "running", progress: {phase: "calculating", completed: 2, total: 4, unit: "blocks"}}));
    assert.equal(h.controller.state.draft, draft); assert.equal(h.controller.state.page, "setup");
    await h.controller.showRun(job().jobId); await h.controller.cancelRun();
    assert.deepEqual(h.cancelled, [job().jobId]); assert.equal(h.controller.state.runs[0].status, "cancelled");

    const first = job({jobId: "2".repeat(32), name: "North basin", status: "running"});
    const second = job({jobId: "3".repeat(32), name: "South basin", status: "running"});
    const pending = new Map(), requests = [];
    h.api.getJob = async id => id === first.jobId ? first : second;
    h.api.cancelJob = id => new Promise((resolve, reject) => {
        requests.push(id); pending.set(id, {resolve, reject});
    });
    h.api.readJobStatuses = async () => ({jobs: [first, {...second, status: "cancelling"}], unavailableJobIds: []});
    await h.controller.showRun(first.jobId);
    view.run.cancel.dispatchEvent(new Event("click"));
    await h.controller.cancelRun();
    assert.deepEqual(requests, [first.jobId], "another action on this run must wait");
    await h.controller.showRun(second.jobId);
    assert.equal(view.run.cancel.disabled, false, "the other run can be cancelled immediately");
    view.run.cancel.dispatchEvent(new Event("click"));
    assert.deepEqual(requests, [first.jobId, second.jobId]);
    assert.match(view.run.feedback.textContent, /requesting cancellation/i);
    pending.get(first.jobId).reject(new Error("North basin service unavailable"));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(view.run.cancel.disabled, true, "the second request is still pending");
    assert.equal(view.elements.error.hidden, true);
    await h.controller.showRun(first.jobId);
    assert.equal(view.run.cancel.disabled, false);
    assert.match(view.elements.error.textContent, /North basin service unavailable/);
    pending.get(second.jobId).resolve({...second, status: "cancelling"});
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(h.jobs.jobs.find(run => run.jobId === second.jobId).status, "cancelling");
    h.controller.destroy();
});

test("browsing Runs preserves unfinished setup and only adds inputs through Map layers", async () => {
    const cursors = [], statusReads = [], artifacts = fileManifest();
    const result = job({status: "ready", expiresAt: artifacts.expiresAt, artifacts});
    const recent = job({jobId: "2".repeat(32), name: "Recent", createdAt: "2026-10-09T00:00:00Z", updatedAt: "2026-10-09T00:00:00Z"});
    const older = job({jobId: "3".repeat(32), name: "Older"});
    const view = new ModelsView(new SummaryControlDocument());
    const h = fixture({listModelRuns: async cursor => {
        cursors.push(cursor);
        return {jobs: cursor ? [older, result] : [recent], nextCursor: cursor ? null : "older"};
    }, readJobStatuses: async ids => {
        statusReads.push(ids);
        return {jobs: [older, result].filter(run => ids.includes(run.jobId)), unavailableJobIds: []};
    }}, view);
    h.controller.setActive(true);
    h.controller.chooseModel(model);
    const draft = h.controller.state.draft;
    h.controller.editDraft({label: "Unfinished summary", parameters: {summary: "mean(a)"}});
    h.controller.navigate("runs"); await new Promise(resolve => setImmediate(resolve));
    view.elements.more.dispatchEvent(new Event("click")); await new Promise(resolve => setImmediate(resolve));
    view.elements["refresh-runs"].dispatchEvent(new Event("click")); await new Promise(resolve => setImmediate(resolve));
    h.controller.navigate("setup");
    assert.deepEqual(cursors, [null, "older", null]);
    assert.deepEqual(statusReads.map(ids => ids.sort()), [[result.jobId, older.jobId].sort()],
        "only the explicit refresh checks the older rows absent from the first page");
    assert.deepEqual([...h.jobs.tracked].sort(), [recent.jobId, older.jobId]);
    assert.equal(h.controller.state.draft, draft); assert.equal(h.controller.state.page, "setup");
    assert.equal(view.setup.label.value, "Unfinished summary");
    assert.equal(view.setup.parameters.summary.value, "mean(a)");

    const history = h.controller.state.runs;
    const changedRuns = [];
    h.controller.onRunChange = run => changedRuns.push(run);
    view.setup.label.focus();
    view.setup.label.value = "Updated summary";
    view.setup.label.dispatchEvent(new Event("input"));
    assert.deepEqual(changedRuns, [], "typing a run name must not announce changes to saved runs");
    assert.equal(h.controller.state.runs, history);
    assert.equal(draft.label, "Updated summary");
    assert.equal(view.document.activeElement, view.setup.label);

    assert.deepEqual(draft.sources, [raster], "Loading older runs must not populate the picker");
    const source = runRasterLayer(result);
    h.context.rasters.push(source);
    h.controller.refreshMapLayers();
    assert.ok(view.setup.inputs.raster.source.querySelectorAll("option").some(option => option.value === modelSourceKey(source)));
    view.setup.inputs.raster.source.value = modelSourceKey(source);
    view.setup.inputs.raster.source.dispatchEvent(new Event("change"));
    assert.deepEqual(captureModelSubmission(draft, "older-result-input").inputs.raster,
        {kind: "runArtifact", jobId: result.jobId, artifactId: artifacts.files[0].artifactId});
    assert.equal(h.jobs.tracked.has(result.jobId), true);
    h.controller.navigate("library");
    assert.equal(h.jobs.tracked.has(result.jobId), false);
    h.controller.navigate("setup");
    assert.equal(h.jobs.tracked.has(result.jobId), true);
    view.setup.inputs.raster.source.value = modelSourceKey(h.context.rasters[0]);
    view.setup.inputs.raster.source.dispatchEvent(new Event("change"));
    assert.equal(h.jobs.tracked.has(result.jobId), false);
    assert.deepEqual(changedRuns, []);
    assert.equal(h.controller.state.runs, history);

    const cancelled = job({jobId: recent.jobId, name: recent.name, createdAt: recent.createdAt,
        updatedAt: "2026-10-10T00:00:00Z", status: "cancelled"});
    h.jobs.accept(cancelled);
    assert.deepEqual(changedRuns, [cancelled]);
    assert.deepEqual([...h.jobs.tracked], [older.jobId]);
    assert.equal(h.controller.state.runs.find(run => run.jobId === recent.jobId).status, "cancelled");
    assert.equal(h.controller.state.draft, draft);
    assert.equal(view.setup.label.value, "Updated summary");
    h.controller.navigate("runs");
    assert.equal(view.elements.runs.hidden, false);
    assert.match(view.runCards.get(recent.jobId).status.textContent, /^Cancelled/);
    assert.deepEqual(Array.from(view.elements["runs-list"].querySelectorAll("button"), button => button.textContent),
        [recent.name, older.name, result.name]);
    h.controller.navigate("setup");
    view.setup.inputs.raster.source.value = modelSourceKey(source);
    view.setup.inputs.raster.source.dispatchEvent(new Event("change"));
    assert.equal(h.jobs.tracked.has(result.jobId), true);
    h.controller.setAllowedModelIds([]);
    assert.deepEqual([...h.jobs.tracked], [older.jobId], "closing a restricted setup releases its finished input and keeps active runs");
    assert.equal(h.submitted.length, 0);
    h.controller.destroy();
});

test("choice parameter defaults, submission and duplication preserve configured string values", async t => {
    const recipe = {...model, id: "configured-choice-example", parameters: {...model.parameters,
        detail: {type: "choice", label: "Output detail", choices: [{value: "1", label: "Quick overview"}, {value: "2", label: "Detailed output"}], default: "1"}}};
    const view = new ModelsView(new SummaryControlDocument()), requests = [];
    let saved;
    const h = fixture({discoverModels: async () => [recipe], getJob: async () => job({model: recipe}),
        submitModelRun: async request => {
            requests.push(structuredClone(request));
            saved = {...structuredClone(request), model: {...recipe, definition: recipe}};
            return job({model: recipe});
        }, readModelInvocation: async () => structuredClone(saved)}, view);
    t.after(() => h.controller.destroy());
    await h.controller.loadLibrary(); h.controller.chooseModel(recipe);
    assert.equal(captureModelSubmission(h.controller.state.draft, "choice-default").parameters.detail, "1");
    const control = view.setup.parameters.detail;
    control.value = "2"; control.dispatchEvent(new Event("change"));
    await h.controller.submit();
    assert.equal(h.controller.state.error, "");
    assert.equal(requests.length, 1);
    assert.deepEqual(requests[0].parameters, {summary: "sum(a)", detail: "2"});
    assert.ok(view.run.inputsBody.querySelectorAll("dd").some(value => value.textContent === "Detailed output"));
    await h.controller.duplicateRun();
    assert.equal(view.setup.parameters.detail.value, "2");
    assert.deepEqual(captureModelSubmission(h.controller.state.draft, "choice-repeat").parameters, requests[0].parameters);
    view.setup.parameters.detail.value = "1"; view.setup.parameters.detail.dispatchEvent(new Event("change"));
    assert.equal(h.controller.state.invocation.parameters.detail, "2");
    assert.equal(requests.length, 1, "Duplicating and editing must not submit another run");
});

test("choice capture rejects missing, undeclared and nonstring values", () => {
    const recipe = {...model, parameters: {mode: {type: "choice", label: "Output mode",
        choices: [{value: "1", label: "Overview"}, {value: "full", label: "Full detail"}], default: "1"}}};
    const draft = createModelDraft(recipe, {rasters: [raster], area}, "choice-validation");
    for (const value of [undefined, null, "", "unknown", 1, false, {}, ["1"]]) {
        draft.parameters.mode = value;
        assert.throws(() => captureModelSubmission(draft, "choice-invalid"), /Choose an available option for Output mode/);
    }
    draft.parameters.mode = "full";
    const captured = captureModelSubmission(draft, "choice-valid");
    draft.parameters.mode = "1";
    assert.deepEqual(captured.parameters, {mode: "full"});
});

test("saved raster inputs use the exact Catalog title even after a map rename", async t => {
    const view = new ModelsView(new SummaryControlDocument());
    const saved = structuredClone(invocation);
    saved.inputs.raster.itemId = "geotiff-48b9b007bef32741cfc022f5";
    saved.datasets = [[saved.inputs.raster.collectionId, saved.inputs.raster.itemId]];
    const h = fixture({readModelInvocation: async () => saved,
        getCatalogItem: async source => {
            assert.deepEqual(source, saved.inputs.raster);
            return {properties: {title: "Population 2020"}};
        }}, view);
    t.after(() => h.controller.destroy());
    h.context.rasters = [{...saved.inputs.raster, label: "Renamed layer"}];
    await h.controller.loadLibrary();
    await h.controller.showRun(job().jobId);
    await new Promise(resolve => setImmediate(resolve));
    const labels = view.run.inputsBody.children[0].children.map(node => node.textContent);
    assert.ok(labels.includes("Population 2020"), labels.join(" "));
    assert.equal(view.run.duplicate.hidden, false);
    await h.controller.duplicateRun();
    assert.deepEqual(captureModelSubmission(h.controller.state.draft, "retry-key-1234567").inputs, saved.inputs);
});

test("saved temporal raster statistics explain where to repeat the calculation", async t => {
    const view = new ModelsView(new SummaryControlDocument());
    const recipe = {...model, id: "temporal-raster-stack", inputs: {
        metrics: {type: "temporal_stack_metrics", label: "Statistics and clicked point"},
    }};
    const saved = {...invocation, model: {...recipe, definition: recipe}, inputs: {metrics: {calculations: []}}};
    const h = fixture({discoverModels: async () => [recipe], getJob: async () => job({model: recipe}),
        readModelInvocation: async () => saved}, view);
    t.after(() => h.controller.destroy());
    await h.controller.loadLibrary();
    await h.controller.showRun(job().jobId);
    assert.equal(view.run.duplicate.hidden, true);
    assert.match(view.run.repeatHelp.textContent, /Raster statistics/);
    assert.equal(view.run.repeatHelp.hidden, false);
    h.controller.setAllowedModelIds([]);
    assert.equal(view.run.repeatHelp.hidden, true);
});

test("duplicate uses the saved recipe and inputs without submitting or changing its source run", async () => {
    const h = fixture(); await h.controller.loadLibrary(); await h.controller.showRun(job().jobId);
    await h.controller.duplicateRun();
    const draft = h.controller.state.draft;
    assert.deepEqual(captureModelSubmission(draft, "retry-key-1234567").inputs, invocation.inputs);
    draft.parameters.summary = "mean(a)";
    assert.equal(h.controller.state.invocation.parameters.summary, "sum(a)"); assert.equal(h.submitted.length, 0);
    h.controller.state.library = []; h.controller.state.page = "run";
    await h.controller.duplicateRun(); assert.match(h.controller.state.error, /not available in setup/);
});

test("a late vector preparation cannot overwrite a newer area choice", async () => {
    const h = fixture();
    h.context.vectors = [{key: modelSourceKey(selection), collectionId: selection.collectionId, itemId: selection.itemId, label: "Basins", filter: selection.filter}];
    h.controller.chooseModel(model); const draft = h.controller.state.draft;
    let resolve; h.controller.prepareVector = () => new Promise(done => { resolve = done; });
    h.controller.chooseArea("area", "vector"); const reading = h.controller.chooseVector("area", JSON.stringify([selection.collectionId, selection.itemId]));
    h.controller.chooseArea("area", "whole"); resolve({selection, matched: 3, total: 8}); await reading;
    assert.deepEqual(draft.inputs.area.area, {kind: "wholeRaster"}); assert.equal(draft.inputs.area.selecting, false);
});

test("model modules do not import sibling controllers, rendering or map state", () => {
    const files = readdirSync(new URL("../../src/models/", import.meta.url)).filter(file => file.endsWith(".js"));
    for (const file of files) {
        const source = readFileSync(new URL(`../../src/models/${file}`, import.meta.url), "utf8");
        assert.doesNotMatch(source, /from ["'][^"']*(?:summary-statistics|raster-clips|raster\/|map-layers|vector\/|main\.js)/);
        assert.doesNotMatch(source, /beforeunload|pagehide|cancelOnClose/);
    }
});


test("captured map and run areas do not guess a live view from matching source predicates", async () => {
    const h = fixture();
    h.context.area = {kind: "catalogSelection", catalogSelection: selection};
    h.context.vectors = ["first", "second"].map(key => ({...selection, key: `view:${key}`, label: key}));
    let prepared = 0; h.controller.prepareVector = async () => { prepared += 1; return {selection, matched: 3, total: 8}; };
    h.controller.chooseModel(model);
    assert.equal(h.controller.state.draft.inputs.area.areaMode, "captured");
    assert.equal(h.controller.state.draft.inputs.area.vectorKey, "");
    assert.deepEqual(h.controller.state.draft.inputs.area.area.selection, selection);
    await h.controller.loadLibrary(); await h.controller.showRun(job().jobId); await h.controller.duplicateRun();
    await Promise.resolve();
    assert.equal(prepared, 0); assert.deepEqual(h.controller.state.draft.inputs.area.area, invocation.inputs.area);
    h.controller.chooseArea("area", "whole"); h.controller.chooseArea("area", "captured");
    assert.deepEqual(h.controller.state.draft.inputs.area.area, invocation.inputs.area);
});


test("visible map area follows map changes and Run captures the latest viewport", async () => {
    const h = fixture(); h.context.area = null;
    h.context.viewportBounds = {west: -10, south: -5, east: 10, north: 5};
    h.controller.chooseModel(model); h.controller.chooseArea("area", "viewport");
    assert.deepEqual(h.controller.state.draft.inputs.area.area, {kind: "selectedArea", selectedBounds: h.context.viewportBounds});
    h.context.viewportBounds.west = -20; h.controller.refreshMapArea();
    assert.equal(h.controller.state.draft.inputs.area.area.selectedBounds.west, -20);
    // Submission also reads the latest bounds if it precedes moveend.
    h.context.viewportBounds.west = -25;
    await h.controller.submit();
    assert.equal(h.submitted.length, 1); assert.equal(h.submitted[0].inputs.area.selectedBounds.west, -25);
    h.context.viewportBounds.west = -30; h.controller.refreshMapArea();
    assert.equal(h.submitted[0].inputs.area.selectedBounds.west, -25);
});

test("map box follows clicks and resizing; a cleared selection cannot run the previous box", async () => {
    const h = fixture(); h.controller.chooseModel(model);
    assert.equal(h.controller.state.draft.inputs.area.areaMode, "samplingArea");
    h.context.area.selectedBounds.west = -10; h.controller.refreshMapArea();
    assert.equal(h.controller.state.draft.inputs.area.area.selectedBounds.west, -10);
    h.context.area.selectedBounds.east = 10; h.controller.refreshMapArea();
    assert.equal(h.controller.state.draft.inputs.area.area.selectedBounds.east, 10);
    h.context.area = null; h.controller.refreshMapArea();
    assert.equal(h.controller.state.draft.inputs.area.area, null);
    assert.match(h.controller.state.draft.inputs.area.selectionError, /Click the map/);
    assert.match(h.controller.state.draft.inputs.area.selectionError, /Histogram.*Sampling box.*Click the map.*Tools.*Resume tool setup/);
    await h.controller.submit(); assert.equal(h.submitted.length, 0);
    h.context.area = structuredClone(area); h.controller.refreshMapArea();
    assert.equal(h.controller.state.draft.inputs.area.selectionError, "");
    await h.controller.submit(); assert.equal(h.submitted.length, 1);
});

test("map changes preserve duplicate areas, model vector filters and recoverable submissions", async () => {
    const h = fixture(); await h.controller.loadLibrary(); await h.controller.showRun(job().jobId);
    await h.controller.duplicateRun();
    h.context.area.selectedBounds.west = -10; h.controller.refreshMapArea();
    assert.deepEqual(h.controller.state.draft.inputs.area.area, invocation.inputs.area);
    await h.controller.submit(); assert.deepEqual(h.submitted[0].inputs.area, invocation.inputs.area);
    h.controller.chooseModel(model); h.controller.chooseArea("area", "vector");
    const draft = h.controller.state.draft; draft.inputs.area.area = {kind: "catalogSelection", selection};
    h.controller.refreshMapArea(); assert.deepEqual(draft.inputs.area.area, {kind: "catalogSelection", selection});
    h.controller.chooseArea("area", "samplingArea");
    h.api.submitModelRun = async () => { throw new TypeError("Connection lost"); };
    await h.controller.submit(); const pending = structuredClone(h.controller.state.pending);
    h.context.area.selectedBounds.west = -20; h.controller.refreshMapArea();
    assert.deepEqual(h.controller.state.pending, pending);
    assert.deepEqual(draft.inputs.area.area, pending.inputs.area);
});

test("a raster summary opened for picked polygons submits the same original IDs after another map selection", async t => {
    const view = new ModelsView(new SummaryControlDocument());
    const h = fixture({}, view);
    t.after(() => h.controller.destroy());
    const selected = {...selection, filter: {...selection.filter, featureIds: ["17", "9007199254740993"]}};
    const source = {key: "view:basins", label: "Basins · Point pick · 2 features", geometryKind: "polygon",
        selection: structuredClone(selected), allSelection: structuredClone(selected), filter: selection.filter,
        scalarFields: [], numericFields: [], featureCounts: {matched: 2, total: 2}};
    view.elements.query.value = "Raster calculator";
    view.elements.query.dispatchEvent(new Event("input"));
    await h.controller.openForSelection(source);
    assert.equal(view.elements.query.value, "", "compatible tools start without a previous library search");
    assert.equal(view.elements["library-items"].querySelector("strong").textContent, model.title);
    const chooserVisit = h.tabContext.page;
    h.controller.chooseModel(model);
    const setupVisit = h.tabContext.page;
    chooserVisit.restore();
    assert.equal(view.selectionSource.textContent, source.label);
    assert.equal(h.tabContext.page.key, chooserVisit.key);
    setupVisit.restore();
    assert.equal(h.controller.state.page, "setup");
    view.setup.label.value = "Northern basins";
    view.setup.label.dispatchEvent(new Event("input"));
    await h.controller.openForSelection(source, model.id);
    assert.equal(h.controller.state.page, "setup");
    assert.equal(view.setup.label.value, "Northern basins");
    const different = structuredClone(source);
    different.selection.filter.featureIds = ["17", "42"];
    await h.controller.openForSelection(different, model.id);
    assert.equal(view.elements["replace-dialog"].open, true);
    view.elements["keep-setup"].click();
    setupVisit.restore();
    assert.equal(view.setup.label.value, "Northern basins");
    assert.match(view.setup.inputs.area.areaDescription.textContent, /Basins · Point pick · 2 features/);
    const selectedOption = view.setup.inputs.area.source.children.find(option => option.value === "captured");
    assert.equal(selectedOption.textContent, "Selected polygons (2)");

    const replacement = {...selection, filter: {...selection.filter, featureIds: ["42"]}};
    source.selection.filter.featureIds = ["42"];
    h.context.area = {kind: "catalogSelection", catalogSelection: replacement};
    h.context.vectors = [{...source, selection: replacement, allSelection: replacement}];
    h.controller.refreshMapLayers();
    h.controller.refreshMapArea();
    assert.equal(h.controller.state.page, "setup");
    assert.equal(view.setup.run.disabled, false);
    await h.controller.submit();
    assert.deepEqual(h.submitted.map(request => request.inputs.area), [{kind: "catalogSelection", selection: selected}]);
});

test("map-linked setup refreshes after navigation and an invalid viewport clears its old bounds", () => {
    const h = fixture(); h.controller.chooseModel(model);
    h.controller.navigate("library"); h.context.area.selectedBounds.west = -5;
    h.controller.navigate("setup"); assert.equal(h.controller.state.draft.inputs.area.area.selectedBounds.west, -5);
    h.context.viewportBounds = {west: -10, south: -5, east: 10, north: 5}; h.controller.chooseArea("area", "viewport");
    h.context.viewportBounds = null; h.controller.refreshMapArea();
    assert.equal(h.controller.state.draft.inputs.area.area, null); assert.match(h.controller.state.draft.inputs.area.selectionError, /unavailable/);
    h.context.viewportBounds = {west: -20, south: -5, east: 10, north: 5}; h.controller.setActive(true);
    assert.equal(h.controller.state.draft.inputs.area.area.selectedBounds.west, -20);
});

test("viewport capture excludes blank world margins and rejects unavailable or empty bounds", () => {
    assert.deepEqual(modelViewportArea({west: -240, south: -95, east: 240, north: 95}),
        {kind: "selectedArea", selectedBounds: {west: -180, south: -90, east: 180, north: 90}});
    assert.throws(() => modelViewportArea(null), /unavailable/);
    assert.throws(() => modelViewportArea({west: 0, east: 0, south: 0, north: 10}), /no visible area/);
    assert.throws(() => modelViewportArea({west: NaN, south: 0, east: 20, north: 10}), /unavailable/);
    assert.throws(() => modelViewportArea({west: 190, south: 0, east: 200, north: 10}), /inside the world/);
    const h = fixture(); h.controller.chooseModel(model); h.controller.chooseArea("area", "viewport");
    assert.equal(h.controller.state.draft.inputs.area.area, null); assert.match(h.controller.state.draft.inputs.area.selectionError, /unavailable/);
});


test("model filtering checks features then updates the map through composition without submitting a run", async () => {
    const h = fixture();
    h.context.vectors = [{key: modelSourceKey(selection), collectionId: selection.collectionId, itemId: selection.itemId, label: "Basins", filter: structuredClone(selection.filter)}];
    h.controller.prepareVector = async source => ({selection: {...selection, filter: structuredClone(source.filter)}, matched: source.filter.rules[0]?.value === "South" ? 1 : 3, total: 8});
    h.controller.chooseModel(model); h.controller.chooseArea("area", "vector");
    await h.controller.chooseVector("area", JSON.stringify([selection.collectionId, selection.itemId]));
    const doc = new FakeRasterControlDocument();
    const controls = new VectorFilterControls({documentContext: doc,
        getTarget: () => ({label: "Basins", fields: [{name: "BASIN", type: "str"}], filter: selection.filter,
            apply: () => assert.fail("Composition must own the map update"), cancelPending: () => assert.fail("Model filter must not cancel map work")}),
        inspection: {showFilter() {}, hideFilter() {}, updateFilterName() {}},
        setTimer: () => assert.fail("Model filter must require explicit application"), clearTimer() {},
    });
    h.controller.editVectorFilter = value => { controls.open(value.source.key, {...value, applyLabel: "Apply filter", filterLabel: "Selected features", onClose: value.close, help: "Choose features for this model."}); };
    h.controller.closeVectorFilter = () => controls.close();
    await h.controller.openVectorFilter("area");
    assert.equal(controls.key, h.context.vectors[0].key); assert.equal(controls.applyButton.textContent, "Apply filter");
    assert.match(controls.applied.textContent, /^Selected features:/); assert.equal(controls.help.textContent, "Choose features for this model.");
    const input = controls.rules.children[0].children[2]; input.value = "South"; input.dispatchEvent(new Event("input"));
    assert.equal(h.controller.state.draft.inputs.area.area.selection.filter.rules[0].value, "North");
    controls.applyButton.dispatchEvent(new Event("click")); await new Promise(resolve => setImmediate(resolve));
    assert.equal(h.controller.state.draft.inputs.area.area.selection.filter.rules[0].value, "South");
    assert.equal(h.controller.state.draft.inputs.area.vectorInfo.matched, 1); assert.equal(controls.key, null);
    assert.equal(h.context.vectors[0].filter.rules[0].value, "South"); assert.equal(h.submitted.length, 0);
    await h.controller.openVectorFilter("area");
    controls.rules.children[0].children[2].value = "West"; controls.rules.children[0].children[2].dispatchEvent(new Event("input"));
    controls.close(); assert.equal(h.controller.state.draft.inputs.area.area.selection.filter.rules[0].value, "South");
    await h.controller.openVectorFilter("area");
    h.controller.prepareVector = (_source, signal) => new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(new DOMException("Closed", "AbortError"))));
    controls.applyButton.dispatchEvent(new Event("click")); controls.close(); await new Promise(resolve => setImmediate(resolve));
    assert.equal(h.controller.state.draft.inputs.area.area.selection.filter.rules[0].value, "South");
    assert.equal(h.controller.state.draft.inputs.area.selecting, false);
    await h.controller.submit(); assert.equal(h.submitted[0].inputs.area.selection.filter.rules[0].value, "South");
    assert.equal(h.context.vectors[0].filter.rules[0].value, "South"); controls.destroy();
});

for (const source of [
    {collectionId: selection.collectionId, itemId: selection.itemId},
    {uploadId: "75bdc2b7-dcc1-420a-b9b1-ed9db35e789d", layerName: "basins"},
]) test(`model choices keep ${source.uploadId ? "uploaded" : "Catalog"} vector views and their filters separate`, async () => {
    const view = new ModelsView(new SummaryControlDocument());
    const h = fixture({}, view);
    const north = structuredClone(selection.filter), south = structuredClone(selection.filter), west = structuredClone(selection.filter);
    south.rules[0].value = "South"; west.rules[0].value = "West";
    h.context.vectors = [
        {...source, key: "view:north", label: "Northern basins", sourceOrigin: source.uploadId ? "upload" : "catalog", filter: north},
        {...source, key: "view:south", label: "Southern basins", sourceOrigin: source.uploadId ? "upload" : "catalog", filter: south},
    ];
    const selectedSource = source.uploadId ? source : selection;
    h.controller.prepareVector = async value => ({selection: {...selectedSource, filter: structuredClone(value.filter)}, matched: 1, total: 8});
    await h.controller.loadLibrary(); h.controller.chooseModel(model); h.controller.editInput("raster", {raster});
    const controls = view.setup.inputs.area;
    assert.deepEqual(controls.source.querySelectorAll("option").filter(option => option.value.startsWith("vector:"))
        .map(option => [option.value, option.textContent]), [
        ["vector:view:north", "Northern basins · Polygons"], ["vector:view:south", "Southern basins · Polygons"],
    ]);
    controls.source.value = "vector:view:south"; controls.source.dispatchEvent(new Event("change"));
    await new Promise(resolve => setImmediate(resolve));
    const input = h.controller.state.draft.inputs.area;
    assert.equal(input.vectorKey, "view:south");
    assert.equal(input.vectorInfo.label, "Southern basins");
    assert.deepEqual(input.area.selection.filter, south);
    controls.editFilter.dispatchEvent(new Event("click"));
    await new Promise(resolve => setImmediate(resolve));
    const editing = h.filterRequests.at(-1);
    assert.equal(editing.source.key, "view:south");
    await editing.apply(west); editing.complete();
    h.context.vectors.reverse(); h.controller.refreshMapLayers();
    assert.equal(controls.source.value, "vector:view:south");
    assert.deepEqual(input.vectors.find(value => value.key === "view:north").filter, north);
    assert.deepEqual(h.context.vectors.find(value => value.key === "view:north").filter, north);
    assert.deepEqual(input.area.selection.filter, west);
    await h.controller.submit();
    assert.deepEqual(h.submitted[0].inputs.area.selection, {...selectedSource, filter: west});
    assert.doesNotMatch(JSON.stringify(h.submitted[0].inputs), /view:north|view:south/);

    h.context.vectors = h.context.vectors.filter(value => value.key === "view:north");
    h.controller.refreshMapLayers();
    assert.equal(input.vectorKey, "");
    assert.equal(input.area, null);
    h.context.vectors.push({...source, key: "view:south", label: "Southern basins", filter: south});
    h.api.readModelInvocation = async () => ({...h.submitted[0], model: {...model, definition: model}});
    await h.controller.showRun(job().jobId); await h.controller.duplicateRun();
    const copied = h.controller.state.draft.inputs.area;
    assert.equal(copied.vectorKey, "");
    assert.equal(copied.areaMode, "captured");
    assert.deepEqual(copied.area.selection.filter, west);
    assert.deepEqual(copied.vectors[0].filter, north);
    assert.deepEqual(copied.vectors[1].filter, south);
    assert.deepEqual(h.context.vectors[0].filter, north);
    assert.deepEqual(captureModelSubmission(h.controller.state.draft, "another-request-id").inputs, h.submitted[0].inputs);
});

test("failed and cancelled filter reads preserve the prior reviewed vector selection", async () => {
    const h = fixture(); h.context.vectors = [{key: modelSourceKey(selection), collectionId: selection.collectionId, itemId: selection.itemId, filter: selection.filter}];
    h.controller.chooseModel(model); h.controller.chooseArea("area", "vector");
    await h.controller.chooseVector("area", JSON.stringify([selection.collectionId, selection.itemId]));
    const previous = structuredClone(h.controller.state.draft.inputs.area.area);
    await h.controller.openVectorFilter("area"); const action = h.filterRequests[0];
    h.controller.prepareVector = async () => { throw Error("No polygons match"); };
    await assert.rejects(action.apply(selection.filter), /No polygons match/);
    assert.deepEqual(h.controller.state.draft.inputs.area.area, previous); assert.match(h.controller.state.draft.inputs.area.selectionError, /unchanged/);
    h.controller.prepareVector = (_source, signal) => new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(new DOMException("Cancelled", "AbortError"))));
    const pending = action.apply(selection.filter); action.cancel(); assert.equal(await pending, null);
    assert.deepEqual(h.controller.state.draft.inputs.area.area, previous); assert.equal(h.controller.state.draft.inputs.area.selecting, false);
    assert.equal(h.submitted.length, 0); assert.deepEqual(h.cancelled, []);
});

test("old filter actions and late selection replies cannot change a newer model area", async () => {
    const h = fixture(); h.context.vectors = [{key: modelSourceKey(selection), collectionId: selection.collectionId, itemId: selection.itemId, filter: selection.filter}];
    h.controller.chooseModel(model); h.controller.chooseArea("area", "vector");
    const key = JSON.stringify([selection.collectionId, selection.itemId]); await h.controller.chooseVector("area", key);
    await h.controller.openVectorFilter("area"); const action = h.filterRequests[0];
    let finish; h.controller.prepareVector = () => new Promise(resolve => { finish = resolve; });
    const pending = action.apply(selection.filter); h.controller.chooseArea("area", "whole");
    finish({selection, matched: 3, total: 8}); assert.equal(await pending, null);
    assert.deepEqual(h.controller.state.draft.inputs.area.area, {kind: "wholeRaster"});
    assert.throws(() => action.apply(selection.filter), /setup changed/);
    h.controller.chooseArea("area", "vector"); await h.controller.chooseVector("area", "");
    assert.equal(h.controller.state.draft.inputs.area.vectorKey, ""); assert.equal(h.controller.state.draft.inputs.area.area, null);
});

test("duplicated vector runs retain their original filter until a live view is chosen", async () => {
    const saved = structuredClone(invocation); saved.inputs.area = {kind: "catalogSelection", selection: structuredClone(selection)};
    const h = fixture({readModelInvocation: async () => saved});
    h.context.vectors = [{key: modelSourceKey(selection), collectionId: selection.collectionId, itemId: selection.itemId, filter: selection.filter}];
    await h.controller.loadLibrary(); await h.controller.showRun(job().jobId); await h.controller.duplicateRun();
    assert.equal(h.controller.state.draft.inputs.area.areaMode, "captured");
    await h.controller.openVectorFilter("area"); assert.equal(h.filterRequests.length, 0);
    assert.deepEqual(captureModelSubmission(h.controller.state.draft, "another-request-id").inputs, saved.inputs);
    const changed = structuredClone(selection.filter); changed.rules[0].value = "South";
    h.context.vectors[0].filter = changed; h.controller.refreshMapLayers();
    assert.deepEqual(h.controller.state.draft.inputs.area.area.selection.filter, selection.filter);
    h.controller.chooseArea("area", "vector");
    await h.controller.chooseVector("area", h.context.vectors[0].key);
    assert.deepEqual(h.controller.state.draft.inputs.area.area.selection.filter, changed);
    assert.equal(h.submitted.length, 0);
});

for (const recipe of [model, clipModel]) test(`${recipe.title} preserves uploaded choices and filters through selection and run duplication`, async () => {
    let saved;
    const h = fixture({discoverModels: async () => [recipe], readModelInvocation: async () => saved});
    const uploads = ["75bdc2b7-dcc1-420a-b9b1-ed9db35e789d", "bc3e4f52-1477-44f4-a4d5-a36f74158028"];
    h.context.vectors = uploads.map((uploadId, index) => ({geometryKind: "polygon", uploadId, key: `local:upload:${uploadId}`,
        label: `Uploaded basins ${index + 1}`, filter: structuredClone(selection.filter), fields: [{name: "BASIN", type: "str"}]}));
    const uploaded = {uploadId: uploads[1], layerName: "basins", filter: structuredClone(selection.filter)};
    h.context.area = {kind: "catalogSelection", catalogSelection: uploaded};
    h.controller.prepareVector = async source => ({selection: {uploadId: source.uploadId, layerName: "basins", filter: source.filter}, matched: 1, total: 3});
    await h.controller.loadLibrary(); h.controller.chooseModel(recipe); await new Promise(resolve => setImmediate(resolve));
    assert.notEqual(modelSourceKey(h.context.vectors[0]), modelSourceKey(h.context.vectors[1]));
    assert.equal(h.controller.state.draft.inputs.area.areaMode, "captured");
    assert.equal(h.controller.state.draft.inputs.area.vectorKey, "");
    assert.deepEqual(h.controller.state.draft.inputs.area.area.selection, uploaded);
    h.controller.chooseArea("area", "vector");
    await h.controller.chooseVector("area", h.context.vectors[1].key);
    const filter = structuredClone(uploaded.filter); filter.rules[0].value = "South";
    await h.controller.selectVectorFeatures("area", h.context.vectors[1].key, filter);
    assert.equal(h.mapFilters[0].source.key, h.context.vectors[1].key);
    assert.deepEqual(h.context.vectors[0].filter, selection.filter);
    const submitted = captureModelSubmission(h.controller.state.draft, "uploaded-request");
    assert.deepEqual(submitted.inputs.area.selection, {...uploaded, filter});
    saved = {...submitted, model: {...recipe, definition: recipe}};
    await h.controller.submit();
    assert.deepEqual(h.submitted[0].inputs, submitted.inputs);
    h.context.vectors[1].filter = structuredClone(selection.filter);
    await h.controller.duplicateRun();
    const duplicate = h.controller.state.draft;
    assert.deepEqual(duplicate.inputs.area.vectors[1], h.context.vectors[1]);
    assert.equal(duplicate.inputs.area.areaMode, "captured");
    assert.deepEqual(captureModelSubmission(duplicate, "duplicate-upload").inputs, submitted.inputs);
    h.context.vectors.pop(); h.controller.refreshMapLayers();
    assert.deepEqual(captureModelSubmission(duplicate, "removed-upload-view").inputs, submitted.inputs);
});


test("late catalog metadata cannot open a filter after the Models panel closes", async () => {
    const h = fixture(); h.context.vectors = [{key: modelSourceKey(selection), collectionId: selection.collectionId, itemId: selection.itemId, filter: selection.filter}];
    h.controller.chooseModel(model); h.controller.chooseArea("area", "vector");
    await h.controller.chooseVector("area", JSON.stringify([selection.collectionId, selection.itemId]));
    h.controller.setActive(true); let release; let opened = false;
    h.controller.editVectorFilter = async request => { await new Promise(resolve => { release = resolve; }); opened = request.isCurrent(); };
    const opening = h.controller.openVectorFilter("area"); h.controller.setActive(false); release(); await opening;
    assert.equal(opened, false); assert.equal(h.controller.state.draft.inputs.area.filterOpening, false);
});


test("cancelling a replacement filter read preserves the last reviewed selection", async () => {
    const h = fixture(); h.context.vectors = [{key: modelSourceKey(selection), collectionId: selection.collectionId, itemId: selection.itemId, filter: selection.filter}];
    h.controller.chooseModel(model); h.controller.chooseArea("area", "vector");
    await h.controller.chooseVector("area", JSON.stringify([selection.collectionId, selection.itemId]));
    const previous = structuredClone(h.controller.state.draft.inputs.area.area); await h.controller.openVectorFilter("area");
    const replies = []; h.controller.prepareVector = () => new Promise(resolve => replies.push(resolve));
    const action = h.filterRequests[0]; const first = action.apply(selection.filter); const second = action.apply(selection.filter);
    action.cancel(); replies[1]({selection, matched: 3, total: 8}); assert.equal(await second, null);
    replies[0]({selection, matched: 3, total: 8}); assert.equal(await first, null);
    assert.deepEqual(h.controller.state.draft.inputs.area.area, previous); assert.equal(h.controller.state.draft.inputs.area.selecting, false);
});

test("model filter edits become the view filter used after switching areas", async () => {
    const h = fixture(); const source = {key: modelSourceKey(selection), collectionId: selection.collectionId, itemId: selection.itemId, filter: selection.filter};
    h.context.vectors = [source]; h.controller.chooseModel(model); h.controller.chooseArea("area", "vector");
    const key = JSON.stringify([selection.collectionId, selection.itemId]); await h.controller.chooseVector("area", key);
    const edited = structuredClone(selection.filter); edited.rules[0].value = "South";
    h.controller.prepareVector = async value => ({selection: {...selection, filter: value.filter}, matched: 1, total: 8});
    await h.controller.openVectorFilter("area"); await h.filterRequests[0].apply(edited);
    h.controller.refreshMapLayers();
    h.controller.chooseArea("area", "whole"); h.controller.chooseArea("area", "vector"); await h.controller.chooseVector("area", key);
    assert.equal(h.controller.state.draft.inputs.area.area.selection.filter.rules[0].value, "South");
    assert.equal(h.context.vectors[0].filter.rules[0].value, "South");
});

test("live inputs using one vector view share edits while submitted recipes stay fixed", async () => {
    const recipe = {...model, inputs: {raster: model.inputs.raster, study: model.inputs.area, reference: model.inputs.area}};
    const h = fixture({discoverModels: async () => [recipe]}, new ModelsView(new SummaryControlDocument()));
    h.context.vectors = [{...selection, key: "view:basins", label: "Basins", fields: [{name: "BASIN", type: "str"}]}];
    h.controller.prepareVector = async source => ({selection: {...selection, filter: source.filter},
        matched: source.filter.rules[0].value === "North" ? 3 : 1, total: 8});
    const publication = {layerName: "eolab:basins", style: {geometryKind: "polygon", fillColor: "#123456", fillOpacity: 1,
        strokeColor: "#000000", strokeOpacity: 1, strokeWidth: 1, pointSize: null, categorical: null, graduated: null, label: null}};
    const item = {collection: selection.collectionId, id: selection.itemId,
        properties: {"table:columns": [{name: "BASIN", type: "str"}]}};
    const adapter = createVectorMapLayerAdapter({leaflet: {}, leafletMap: {}, wmsUrl: "/wms", onTileError() {},
        filter: async (_source, filter) => ({layerName: "eolab:filtered-basins", filter}),
        countFilter: async () => ({matched: 3, total: 8, complete: true}),
        onFilterChange: () => {
            h.context.vectors[0].filter = adapter.describeFilter(record).filter;
            h.controller.refreshMapLayers();
        }});
    const record = {entry: {key: "view:basins", item}, publication,
        state: adapter.createState({item, publication, source: {restore: {filter: selection.filter}}})};
    h.controller.applyMapFilter = (source, area) => {
        h.mapFilters.push({source, filter: area.selection.filter});
        return adapter.applyCheckedFilter(record, area.selection.filter, {matched: area.matched, total: area.total, complete: true});
    };
    await h.controller.loadLibrary(); h.controller.chooseModel(recipe);
    for (const name of ["study", "reference"]) {
        h.controller.chooseArea(name, "vector"); await h.controller.chooseVector(name, "view:basins");
    }
    const south = structuredClone(selection.filter); south.rules[0].value = "South";
    await h.controller.openVectorFilter("study");
    const editor = h.filterRequests.at(-1); await editor.apply(south); editor.complete();
    await new Promise(resolve => setImmediate(resolve));
    const inputs = h.controller.state.draft.inputs;
    for (const name of ["study", "reference"]) {
        assert.deepEqual(inputs[name].area.selection.filter, south);
        assert.equal(inputs[name].vectorInfo.matched, 1);
    }
    assert.equal(h.mapFilters.length, 1, "reading another input does not apply the filter again");
    assert.deepEqual(adapter.describeFilter(record).filter, south);
    assert.match(adapter.describeFilter(record).status, /1 of 8 features match/);
    await h.controller.submit();
    const submitted = structuredClone(h.submitted[0]);
    await adapter.applyFilterState(record, selection.filter);
    await new Promise(resolve => setImmediate(resolve));
    for (const name of ["study", "reference"]) {
        assert.deepEqual(inputs[name].area.selection.filter, selection.filter);
        assert.equal(inputs[name].vectorInfo.matched, 3);
    }
    assert.deepEqual(h.submitted[0], submitted);
    h.controller.destroy();
});

test("changed view filters cancel stale reads and cannot leave an older model area runnable", async () => {
    const h = fixture();
    h.context.vectors = [{...selection, key: "view:basins", label: "Basins"}];
    h.controller.chooseModel(model); h.controller.chooseArea("area", "vector");
    await h.controller.chooseVector("area", "view:basins");
    const requests = [];
    h.controller.prepareVector = (source, signal) => new Promise((resolve, reject) => requests.push({source, signal, resolve, reject}));
    const south = structuredClone(selection.filter); south.rules[0].value = "South";
    h.context.vectors[0].filter = south; h.controller.refreshMapLayers();
    h.controller.refreshMapLayers();
    assert.equal(requests.length, 1, "unchanged view notifications do not restart the same read");
    const west = structuredClone(south); west.rules[0].value = "West";
    h.context.vectors[0].filter = west; h.controller.refreshMapLayers();
    assert.equal(requests[0].signal.aborted, true);
    requests[0].resolve({selection: {...selection, filter: south}, matched: 1, total: 8});
    requests[1].reject(new Error("Could not read selected features"));
    await new Promise(resolve => setImmediate(resolve));
    const input = h.controller.state.draft.inputs.area;
    assert.equal(input.area, null);
    assert.equal(input.selecting, false);
    assert.throws(() => captureModelSubmission(h.controller.state.draft, "failed"), /Could not read selected features/);
    assert.deepEqual(h.context.vectors[0].filter, west);
    h.controller.destroy();
});


test("live model areas follow formula-only edits while captured areas keep their definitions", async t => {
    const recipe = {...model, inputs: {raster: model.inputs.raster, live: model.inputs.area, captured: model.inputs.area}};
    const h = fixture(); t.after(() => h.controller.destroy());
    const original = {...selection, filter: {enabled: true, match: "all", rules: [{field: "computed", operator: "gt", value: 5}]},
        calculatedFields: [{version: 1, name: "computed", expression: "10", numericText: false}]};
    h.context.vectors = [{...original, key: "view:computed", selection: original}];
    h.context.area = {kind: "catalogSelection", catalogSelection: original};
    const reads = [];
    h.controller.prepareVector = async source => {
        reads.push(source);
        return {selection: {...source.selection, filter: source.filter, calculatedFields: source.calculatedFields}, matched: 3, total: 8};
    };
    h.controller.chooseModel(recipe); h.controller.editInput("raster", {raster});
    h.controller.chooseArea("live", "vector"); await h.controller.chooseVector("live", "view:computed");
    const changed = [{...original.calculatedFields[0], expression: "20"}];
    h.context.vectors[0] = {...h.context.vectors[0], calculatedFields: changed, selection: {...original, calculatedFields: changed}};
    h.controller.refreshMapLayers(); h.controller.refreshMapLayers();
    assert.equal(reads.length, 2, "one formula change starts one replacement selection");
    assert.equal(h.controller.state.draft.inputs.live.area, null, "obsolete arithmetic cannot remain runnable during the read");
    await new Promise(resolve => setImmediate(resolve));
    const submitted = captureModelSubmission(h.controller.state.draft, "updated-formula");
    assert.deepEqual(submitted.inputs.live.selection.calculatedFields, changed);
    assert.deepEqual(submitted.inputs.captured.selection.calculatedFields, original.calculatedFields);
    assert.equal(h.controller.state.draft.inputs.captured.areaMode, "captured");
});

test("failed formula changes cannot restore an older live model area", async t => {
    const h = fixture(); t.after(() => h.controller.destroy());
    const original = {...selection, calculatedFields: [{version: 1, name: "computed", expression: "10", numericText: false}]};
    h.context.vectors = [{...original, key: "view:computed", selection: original}];
    h.controller.prepareVector = async source => ({selection: source.selection, matched: 3, total: 8});
    h.controller.chooseModel(model); h.controller.chooseArea("area", "vector");
    await h.controller.chooseVector("area", "view:computed");
    const changed = [{...original.calculatedFields[0], expression: "0"}];
    h.context.vectors[0] = {...h.context.vectors[0], calculatedFields: changed, selection: {...original, calculatedFields: changed}};
    h.controller.prepareVector = async () => { throw new Error("No polygons match this filter"); };
    h.controller.refreshMapLayers();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(h.controller.state.draft.inputs.area.area, null);
    assert.throws(() => captureModelSubmission(h.controller.state.draft, "failed-formula"), /No polygons match/);
});

test("an edited filter may preserve its prior area only while the calculated definitions match", async t => {
    const h = fixture(); t.after(() => h.controller.destroy());
    const original = {...selection, calculatedFields: [{version: 1, name: "computed", expression: "10", numericText: false}]};
    h.context.vectors = [{...original, key: "view:computed", selection: original}];
    h.controller.prepareVector = async source => ({selection: source.selection, matched: 3, total: 8});
    h.controller.chooseModel(model); h.controller.chooseArea("area", "vector");
    await h.controller.chooseVector("area", "view:computed");
    const input = h.controller.state.draft.inputs.area;
    input.vectors[0].calculatedFields = [{...original.calculatedFields[0], expression: "0"}];
    h.controller.prepareVector = async () => { throw new Error("No polygons match this filter"); };
    await assert.rejects(h.controller.selectVectorFeatures("area", "view:computed", selection.filter), /No polygons match/);
    assert.equal(input.area, null);
    assert.doesNotMatch(input.selectionError, /previous selection is unchanged/);
});


test("removed raster and vector inputs must be added to Map contents again before Run", async () => {
    const h = fixture(); h.controller.chooseModel(model);
    h.context.rasters = []; h.controller.refreshMapLayers();
    assert.equal(h.controller.state.draft.inputs.raster.raster, null);
    await h.controller.submit(); assert.equal(h.submitted.length, 0); assert.match(h.controller.state.error, /Map layers/);
    h.context.rasters = [raster]; h.controller.refreshMapLayers(); h.controller.editInput("raster", {raster});
    h.context.vectors = [{key: modelSourceKey(selection), collectionId: selection.collectionId, itemId: selection.itemId, filter: selection.filter}];
    h.controller.refreshMapLayers(); h.controller.chooseArea("area", "vector");
    await h.controller.chooseVector("area", JSON.stringify([selection.collectionId, selection.itemId]));
    h.context.vectors = []; h.controller.refreshMapLayers();
    assert.equal(h.controller.state.draft.inputs.area.area, null); assert.equal(h.controller.state.draft.inputs.area.vectorKey, "");
    await h.controller.submit(); assert.equal(h.submitted.length, 0);
});

test("duplication preserves a captured vector area without adding its view to Map contents", async () => {
    const saved = structuredClone(invocation); saved.inputs.area = {kind: "catalogSelection", selection};
    const h = fixture({readModelInvocation: async () => saved}); h.context.rasters = [];
    await h.controller.loadLibrary(); await h.controller.showRun(job().jobId); await h.controller.duplicateRun();
    assert.equal(h.controller.state.draft.inputs.raster.raster, null);
    assert.deepEqual(h.controller.state.draft.inputs.area.area, saved.inputs.area);
    assert.deepEqual(h.controller.state.draft.sources, []); assert.deepEqual(h.controller.state.draft.inputs.area.vectors, []);
    assert.equal(h.controller.state.draft.inputs.area.areaMode, "captured");
});


test("filters can be edited during initial selection; closing before Apply leaves that check running", async () => {
    const h = fixture(); h.context.vectors = [{key: modelSourceKey(selection), collectionId: selection.collectionId, itemId: selection.itemId, filter: selection.filter}];
    h.controller.chooseModel(model); h.controller.chooseArea("area", "vector");
    let finish, signal;
    h.controller.prepareVector = (_source, abort) => { signal = abort; return new Promise(resolve => { finish = resolve; }); };
    const pending = h.controller.chooseVector("area", JSON.stringify([selection.collectionId, selection.itemId]));
    await h.controller.openVectorFilter("area");
    assert.equal(h.filterRequests.length, 1); assert.equal(h.controller.state.draft.inputs.area.filterEditing, true);
    h.filterRequests[0].close(); assert.equal(signal.aborted, false);
    finish({selection, matched: 3, total: 8}); await pending;
    assert.equal(h.controller.state.draft.inputs.area.vectorInfo.matched, 3); assert.equal(h.controller.state.draft.inputs.area.filterEditing, false);
});

test("applying while the original check runs cancels it and ignores its late reply", async () => {
    const h = fixture(); h.context.vectors = [{key: modelSourceKey(selection), collectionId: selection.collectionId, itemId: selection.itemId, filter: selection.filter}];
    h.controller.chooseModel(model); h.controller.chooseArea("area", "vector");
    const requests = [];
    h.controller.prepareVector = (source, signal) => new Promise(resolve => requests.push({source, signal, resolve}));
    const pending = h.controller.chooseVector("area", JSON.stringify([selection.collectionId, selection.itemId]));
    await h.controller.openVectorFilter("area"); const action = h.filterRequests[0];
    const changed = structuredClone(selection.filter); changed.rules[0].value = "South";
    const applying = action.apply(changed); assert.equal(requests[0].signal.aborted, true);
    requests[1].resolve({selection: {...selection, filter: changed}, matched: 1, total: 8}); await applying; action.complete();
    requests[0].resolve({selection, matched: 3, total: 8}); await pending;
    assert.equal(h.controller.state.draft.inputs.area.vectorInfo.matched, 1);
    assert.equal(h.context.vectors[0].filter.rules[0].value, "South");
    assert.equal(h.mapFilters.length, 1); assert.equal(h.submitted.length, 0);
});

test("map filter failures do not prevent a checked model selection from running", async () => {
    const h = fixture(); h.context.vectors = [{key: modelSourceKey(selection), collectionId: selection.collectionId, itemId: selection.itemId, filter: selection.filter}];
    h.controller.applyMapFilter = async () => { throw new Error("Map service unavailable"); };
    h.controller.chooseModel(model); h.controller.chooseArea("area", "vector");
    await h.controller.chooseVector("area", JSON.stringify([selection.collectionId, selection.itemId]));
    await h.controller.openVectorFilter("area"); const action = h.filterRequests[0];
    await action.apply(selection.filter); action.complete();
    assert.match(h.controller.state.draft.inputs.area.mapFilterMessage, /Could not update the map filter: Map service unavailable/);
    await h.controller.submit(); assert.equal(h.submitted.length, 1);
});

test("late map filter feedback cannot overwrite a newer setup", async () => {
    const h = fixture(); h.context.vectors = [{key: modelSourceKey(selection), collectionId: selection.collectionId, itemId: selection.itemId, filter: selection.filter}];
    let finish; h.controller.applyMapFilter = () => new Promise(resolve => { finish = resolve; });
    h.controller.chooseModel(model); h.controller.chooseArea("area", "vector");
    await h.controller.chooseVector("area", JSON.stringify([selection.collectionId, selection.itemId]));
    await h.controller.openVectorFilter("area"); await h.filterRequests[0].apply(selection.filter);
    h.controller.chooseModel(model); finish(selection.filter); await new Promise(resolve => setImmediate(resolve));
    assert.equal(h.controller.state.draft.inputs.area.mapFilterMessage, undefined);
});


test("choosing or clearing a raster immediately refreshes Run availability", () => {
    const view = new ModelsView(new SummaryControlDocument()); const h = fixture({}, view);
    h.context.rasters.push({...raster, itemId: "second"}); h.controller.chooseModel(model);
    assert.equal(view.setup.run.disabled, true);
    view.setup.inputs.raster.source.value = JSON.stringify([raster.collectionId, raster.itemId]);
    view.setup.inputs.raster.source.dispatchEvent(new Event("change"));
    assert.equal(view.setup.run.disabled, false);
    view.setup.inputs.raster.source.value = ""; view.setup.inputs.raster.source.dispatchEvent(new Event("change"));
    assert.equal(view.setup.run.disabled, true);
});


test("clip setup defaults to the visible map when the current area is unsupported", () => {
    const context = {rasters: [raster], area: {kind: "wholeRaster"}, viewportBounds: {west: 1, south: 2, east: 3, north: 4}};
    const draft = createModelDraft(clipModel, context, "clip");
    assert.equal(draft.inputs.area.areaMode, "viewport"); assert.deepEqual(draft.inputs.area.area.selectedBounds, context.viewportBounds);
    assert.deepEqual(captureModelSubmission(draft, "request").parameters, {});
    draft.inputs.area.area = {kind: "wholeRaster"}; assert.throws(() => captureModelSubmission(draft, "request"), /supported by this tool/);
    const unavailable = createModelDraft(clipModel, {rasters: [raster]}, "no-view");
    assert.equal(unavailable.inputs.area.area, null); assert.match(unavailable.inputs.area.selectionError, /visible map area is unavailable/);
});

test("clip run duplication preserves its exact area and has no summary parameter", async () => {
    const saved = {...invocation, model: {...clipModel, definition: clipModel}, parameters: {}};
    const h = fixture({discoverModels: async () => [clipModel], readModelInvocation: async () => saved});
    await h.controller.loadLibrary(); await h.controller.showRun(job().jobId); await h.controller.duplicateRun();
    h.context.area.selectedBounds.west = -20; h.controller.refreshMapArea();
    assert.deepEqual(h.controller.state.draft.inputs.area.area, saved.inputs.area);
    assert.deepEqual(h.controller.state.draft.parameters, {});
    assert.equal(h.tabContext.setup.label, clipModel.title);
    await h.controller.submit(); assert.deepEqual(h.submitted[0].inputs, saved.inputs);
    assert.equal(h.submitted[0].model.id, "raster-clip");
    assert.equal(h.tabContext.setup, null, "Accepted runs leave the open panel list");
});


test("summary and clip models capture the geodesic box independently of later map edits", () => {
    for (const definition of [model, clipModel]) {
        const box = {kind: "samplingBox", samplingBox: {center: {longitude: 0, latitude: 60}, sideLengthKm: 600}};
        const draft = createModelDraft(definition, {rasters: [raster], area: box}, "box-draft");
        assert.equal(draft.inputs.area.areaMode, "samplingArea");
        box.samplingBox.center.latitude = 0;
        const request = captureModelSubmission(draft, "a".repeat(32), 0);
        assert.deepEqual(request.inputs.area, {kind: "samplingBox", samplingBox: {center: {longitude: 0, latitude: 60}, sideLengthKm: 600}});
        draft.inputs.area.area.samplingBox.sideLengthKm = 100;
        assert.equal(request.inputs.area.samplingBox.sideLengthKm, 600);
        assert.equal(Object.hasOwn(request.inputs.area, "selectedBounds"), false);
    }
});
